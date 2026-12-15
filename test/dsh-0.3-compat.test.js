import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { apply, slugify } from '../index.js';

function contextOf({ connection, registerRoute, cwd }) {
	const listeners = new Map();
	return {
		listeners,
		ctx: {
			on: (name, listener) => listeners.set(name, listener),
			effect: (effect) => effect(),
			workingDirectory: { ensure: async () => cwd },
			connection,
			webServer: {
				register: (route) => {
					registerRoute?.(route);
					return () => {};
				},
			},
			configEditor: {},
			logger: {
				info() {},
				warn(message, error) { throw error ?? new Error(message); },
			},
		},
	};
}

function requestOf({ url = '/auto-memory/api/status', body = '{}' } = {}) {
	const req = Readable.from([Buffer.from(body)]);
	req.method = 'POST';
	req.url = url;
	req.headers = { 'content-type': 'application/json' };
	return req;
}

function responseOf() {
	const out = { status: 0, headers: null, body: '' };
	return {
		out,
		get statusCode() { return out.status; },
		set statusCode(value) { out.status = value; },
		writeHead(status, headers) { out.status = status; out.headers = headers; },
		end(chunk = '') { out.body += String(chunk); },
	};
}

async function waitForModified(file) {
	const deadline = Date.now() + 2000;
	for (;;) {
		const text = await readFile(file, 'utf8');
		if (/^modified: /m.test(text)) return text;
		if (Date.now() > deadline) throw new Error('timed out waiting for modified frontmatter');
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

test('auto-memory API route requires auth on new and old DSH connection shapes', async (t) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'auto-memory-auth-'));
	t.after(() => rm(root, { recursive: true, force: true }));

	let route;
	const { ctx } = contextOf({ connection: {}, registerRoute: (value) => { route = value; } });
	apply(ctx, { mode: 'claude', claudeConfigDir: root });
	assert.equal(route.auth, 'required');

	// DSH 0.2.3+ / 0.3: no requestRejection; WebServer admits the route before the handler.
	const res = responseOf();
	await route.handler(requestOf(), res);
	assert.equal(res.out.status, 200);
	const payload = JSON.parse(res.out.body);
	assert.equal(payload.ok, true);
	assert.equal(payload.data.mode, 'claude');

	// DSH 0.2.2-rc.x: the route has no host admission, so the handler still rejects.
	let rejections = 0;
	let rejection = 401;
	let oldRoute;
	const old = contextOf({
		connection: { requestRejection: () => { rejections += 1; return rejection; } },
		registerRoute: (value) => { oldRoute = value; },
	});
	apply(old.ctx, { mode: 'dsh' });
	const oldRes = responseOf();
	await oldRoute.handler(requestOf(), oldRes);
	assert.equal(rejections, 1);
	assert.equal(oldRes.out.status, 401);
	assert.equal(oldRes.out.body, '');

	rejection = undefined;
	const admitted = responseOf();
	await oldRoute.handler(requestOf(), admitted);
	assert.equal(rejections, 2);
	assert.equal(admitted.out.status, 200);
});

test('apply_patch and write post-execute hooks cover memory files and the index limit', async (t) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'auto-memory-hooks-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const cwd = path.join(root, 'project');
	await mkdir(path.join(cwd, '.git'), { recursive: true });

	const { ctx, listeners } = contextOf({ connection: {}, registerRoute: () => {}, cwd });
	apply(ctx, { mode: 'claude', claudeConfigDir: root });
	const agent = {
		id: 'main-session',
		session: { header: {} },
		ctx: {
			effect: (effect) => effect(),
			systemPrompt: { section: () => () => {}, context: () => () => {} },
		},
	};
	await listeners.get('agent/created')({ agent });
	const dir = path.join(root, 'projects', slugify(cwd), 'memory');
	const note = path.join(dir, 'note.md');
	const index = path.join(dir, 'MEMORY.md');
	const noteBody = '---\nname: note\ndescription: test\nmetadata:\n  type: project\n---\nbody\n';
	await writeFile(note, noteBody);
	await writeFile(index, 'line\n'.repeat(180));

	const postExecute = listeners.get('tools/post-execute');
	const next = async () => ({ kind: 'accept' });
	const patchResult = {
		isError: false,
		content: [{ type: 'text', text: 'patched' }],
		value: { phase: 'commit', cancelled: false, affectedPaths: [note, index] },
	};

	const near = await postExecute(
		{ name: 'apply_patch', arguments: { input: '...' }, agent: { id: 'main-session' } },
		patchResult,
		next,
	);
	assert.equal(near.kind, 'accept');
	assert.ok(near.content.some((block) => block.type === 'text' && block.text.includes('close to its read limit')));
	assert.match(await waitForModified(note), /^modified: /m);

	const accept = { kind: 'accept' };
	const missingPaths = await postExecute(
		{ name: 'apply_patch', arguments: { input: '...' }, agent: { id: 'main-session' } },
		{ isError: false, content: [], value: {} },
		async () => accept,
	);
	assert.equal(missingPaths, accept);

	await writeFile(index, 'line\n'.repeat(201));
	const over = await postExecute(
		{ name: 'apply_patch', arguments: { input: '...' }, agent: { id: 'main-session' } },
		patchResult,
		next,
	);
	assert.equal(over.kind, 'block');
	assert.ok(over.feedback[0].text.includes('over its read limit'));

	const writeNote = path.join(dir, 'write-note.md');
	await writeFile(writeNote, noteBody);
	const written = await postExecute(
		{ name: 'write', arguments: { file_path: writeNote }, agent: { id: 'main-session' } },
		{ isError: false, content: [{ type: 'text', text: 'written' }], value: {} },
		next,
	);
	assert.equal(written.kind, 'accept');
	assert.match(await waitForModified(writeNote), /^modified: /m);

	const editNote = path.join(dir, 'edit-note.md');
	await writeFile(editNote, noteBody);
	const edited = await postExecute(
		{ name: 'edit', arguments: { file_path: editNote }, agent: { id: 'main-session' } },
		{ isError: false, content: [{ type: 'text', text: 'edited' }], value: {} },
		next,
	);
	assert.equal(edited.kind, 'accept');
	assert.match(await waitForModified(editNote), /^modified: /m);
});
