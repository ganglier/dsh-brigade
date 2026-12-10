/**
 * Web-UI data channel: the panel snapshot route and the approve route.
 *
 * The routes are exercised in-process with a stub `webServer`, a fake request
 * (an async iterable, like Node's http.IncomingMessage) and a fake response.
 * No browser and no live GUI are involved; what matters is the wire contract the
 * client bundle consumes.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

import { planTools } from '../lib/tools-plan.js';
import { loadRegistry } from '../lib/store.js';
import { noteRoot, registerbrigadeRoutes } from '../lib/http.js';

const repo = mkdtempSync(join(tmpdir(), 'brigade-ui-'));
const log = [];
const step = (name) => {
  log.push(name);
  console.log(`• ${name}`);
};

function sh(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

sh(repo, 'init', '-b', 'main');
sh(repo, 'config', 'user.email', 'brigade@example.test');
sh(repo, 'config', 'user.name', 'brigade test');
writeFileSync(join(repo, 'README.md'), '# fixture\n');
sh(repo, 'add', '-A');
sh(repo, 'commit', '-m', 'init');

const root = (cwd = repo) => ({ agent: { id: 'sess-root', session: { header: { cwd } } } });
const config = { acTimeoutMs: 60_000 };
const tools = new Map();
for (const definition of planTools({ resolveMainRoot: () => repo, config })) {
  tools.set(definition.name, definition);
}
const call = async (name, args, exec = root()) => {
  const result = await tools.get(name).execute(args, exec);
  if (result.ok === false) throw new Error(`${name} failed: ${result.code} ${result.message}`);
  return result;
};

/** A stub web server that records the route spec and returns a dispose. */
function stubServer() {
  let spec;
  return {
    register(next) {
      spec = next;
      return () => {
        spec = undefined;
      };
    },
    get spec() {
      return spec;
    },
  };
}

/** A fake IncomingMessage; `body` is JSON for POST, absent for GET. */
function fakeRequest(method, url, body, extra = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
  return {
    method,
    url,
    headers: { host: '127.0.0.1:50404', ...extra },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

const ORIGIN = 'http://127.0.0.1:50404';

function fakeResponse() {
  const out = { status: 0, headers: {}, body: undefined };
  return {
    out,
    writeHead(status, headers) {
      out.status = status;
      out.headers = headers ?? {};
    },
    end(text) {
      out.body = text;
    },
  };
}

async function invoke(handler, request) {
  const response = fakeResponse();
  await handler(request, response);
  const body = response.out.body === undefined ? undefined : JSON.parse(response.out.body);
  return { status: response.out.status, body };
}

step('plan: one step, awaiting approval');
const planned = await call('brigade_plan', {
  mode: 'direct',
  nodes: [
    {
      title: 'add greeter',
      intent: 'add src/greeter.js exporting greet(name)',
      scope: { in: ['src'], out: ['不要修改 docs/'] },
      owned_paths: { write: ['src'], read_only_none_reason: 'greenfield module' },
      accept: [{ id: 'AC-1', cmd: 'node -e "process.exit(0)"', expect: 'exit 0' }],
      flow: 'full',
      agent_target: 'dev-a',
    },
  ],
});
const nodeId = planned.created[0].task_id;

const server = stubServer();
const dispose = registerbrigadeRoutes(server, { ...config, panelApproval: true });
assert.equal(typeof server.spec?.handler, 'function', 'the route spec must carry a handler');
const handler = server.spec.handler;

step('GET /brigade/panel renders the same snapshot as the text panel');
const panel = await invoke(handler, fakeRequest('GET', `/brigade/panel?root=${encodeURIComponent(repo)}`));
assert.equal(panel.status, 200);
assert.equal(panel.body.ok, true);
assert.equal(panel.body.root, repo);
assert.equal(panel.body.panel.progress.total, 1);
assert.equal(panel.body.panel.progress.done, 0);
assert.deepEqual(panel.body.panel.approvals.pending.map((item) => item.task_id), [nodeId]);
assert.ok(panel.body.text.includes('progress'), 'text panel is the fallback for non-UI clients');
assert.ok(panel.body.panel.nodes[0].task_id === nodeId);

step('GET /brigade/panel without an explicit root uses the repository seen by the tools');
noteRoot(repo);
const fallback = await invoke(handler, fakeRequest('GET', '/brigade/panel'));
assert.equal(fallback.status, 200, fallback.body?.message);

step('GET /brigade/panel for a non-brigade directory is 404');
const missing = await invoke(handler, fakeRequest('GET', `/brigade/panel?root=${encodeURIComponent(tmpdir())}`));
assert.equal(missing.status, 404);
assert.equal(missing.body.ok, false);

step('GET /brigade/panel hands out the approve token only when panelApproval is enabled');
const token = panel.body.token;
assert.equal(typeof token, 'string');
assert.ok(token.length >= 16, 'token must be unguessable');
assert.equal(panel.body.panel.approval_enabled, true);

step('panel approval is off by default: no token, approve refuses');
const offServer = stubServer();
registerbrigadeRoutes(offServer, { ...config });
const offHandler = offServer.spec.handler;
const offPanel = await invoke(offHandler, fakeRequest('GET', `/brigade/panel?root=${encodeURIComponent(repo)}`));
assert.equal(offPanel.status, 200);
assert.equal(offPanel.body.token, undefined, 'an anonymous local caller must not receive a signing token by default');
assert.equal(offPanel.body.panel.approval_enabled, false);
const offApprove = await invoke(offHandler, fakeRequest('POST', '/brigade/approve', { root: repo, ids: [nodeId] }, {
  origin: ORIGIN,
  'x-brigade-token': 'anything',
  'content-type': 'application/json',
}));
assert.equal(offApprove.status, 403);
assert.equal(loadRegistry(repo).get(nodeId).status, 'planned');

const approveRequest = (body, extra = {}) => fakeRequest('POST', '/brigade/approve', body, {
  origin: ORIGIN,
  'x-brigade-token': token,
  'content-type': 'application/json',
  ...extra,
});

step('POST /brigade/approve refuses cross-origin, missing token, and non-JSON bodies');
const crossSite = await invoke(handler, approveRequest({ root: repo, ids: [nodeId] }, { origin: 'http://evil.example' }));
assert.equal(crossSite.status, 403, crossSite.body?.message);
const noOrigin = await invoke(handler, approveRequest({ root: repo, ids: [nodeId] }, { origin: undefined }));
assert.equal(noOrigin.status, 403);
const noToken = await invoke(handler, approveRequest({ root: repo, ids: [nodeId] }, { 'x-brigade-token': '' }));
assert.equal(noToken.status, 403);
const wrongType = await invoke(handler, approveRequest({ root: repo, ids: [nodeId] }, { 'content-type': 'text/plain' }));
assert.equal(wrongType.status, 415);
assert.equal(loadRegistry(repo).get(nodeId).status, 'planned', 'nothing was signed by the rejected calls');

step('POST /brigade/approve without targets is refused');
const empty = await invoke(handler, approveRequest({ root: repo }));
assert.equal(empty.status, 400);

step('POST /brigade/approve signs a human approval');
const signed = await invoke(handler, approveRequest({ root: repo, ids: [nodeId] }));
assert.equal(signed.status, 200, signed.body?.message);
assert.deepEqual(signed.body.signed, [nodeId]);
assert.equal(signed.body.panel.approvals.pending.length, 0);
assert.equal(signed.body.panel.nodes[0].status, 'ready');
const node = loadRegistry(repo).get(nodeId);
assert.equal(node.approval?.by, 'human');
assert.equal(node.status, 'ready');

step('POST /brigade/approve renews a stale signature via all:true');
const fresh = await invoke(handler, approveRequest({ root: repo, all: true }));
assert.equal(fresh.status, 200, fresh.body?.message);

step('GET /brigade/roots shows counts and the last repository name, not absolute paths');
const roots = await invoke(handler, fakeRequest('GET', '/brigade/roots'));
assert.equal(roots.status, 200);
assert.equal(roots.body.roots, undefined, 'absolute paths must not leak');
assert.equal(roots.body.count, 1);
assert.equal(roots.body.last, repo.split(/[\\/]/).pop());

step('routes can be disposed');
dispose();
assert.equal(server.spec, undefined);

step('unknown route is a clean 404 JSON');
const other = stubServer();
registerbrigadeRoutes(other, config);
const unknown = await invoke(other.spec.handler, fakeRequest('GET', '/brigade/nope'));
assert.equal(unknown.status, 404);
assert.equal(unknown.body.ok, false);

step('client bundle registers the right-tab type and the pane');
let loaded;
globalThis.window = { __ModuleLoader__: { load: (spec) => (loaded = spec) } };
try {
  await import(new URL('../lib/client.js', import.meta.url).href);
} finally {
  delete globalThis.window;
}
assert.equal(loaded.id, 'dsh-brigade');
const reactStub = { createElement: () => ({}) };
const exportsModule = loaded.factory(() => reactStub);
assert.equal(typeof exportsModule.apply, 'function');
assert.ok(Array.isArray(exportsModule.inject) && exportsModule.inject.includes('sidebarRightTabs'));
const registrations = [];
globalThis.document = {
  querySelector: () => null,
  createElement: () => ({ dataset: {}, textContent: '' }),
  head: { append: () => {} },
};
const clientCtx = {
  effect: (factory) => {
    factory();
    return () => {};
  },
  inject: (_names, factory) => factory(clientCtx),
  slots: { inject: (_name, factory) => factory(), register: (spec) => (registrations.push(spec), () => {}) },
  sidebarRightTabs: { register: (spec) => (registrations.push(spec), () => {}) },
};
exportsModule.apply(clientCtx);
delete globalThis.document;
assert.ok(registrations.some((item) => item.id === 'brigade-panel'), 'tab type registered');
assert.ok(registrations.some((item) => item.key === 'brigade-panel' && item.name === 'sidebar.right.pane.tab'), 'pane registered');

console.log(`\n${log.length} ui checks passed`);
