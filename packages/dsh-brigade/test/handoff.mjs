/**
 * Handoff and communication regression checks: registry-backed digest,
 * persisted close summary, request/ack by task_id, and compact tool output.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

import { workTools } from '../lib/tools-work.js';
import { postTools } from '../lib/tools-post.js';
import { ensureLayout, renderMemory, saveNode } from '../lib/store.js';
import { handoffLines } from '../lib/handoff.js';
import { contextSpec } from '../lib/toolkit.js';
import { buildNodeInjection } from '../lib/inject.js';

const repo = mkdtempSync(join(tmpdir(), 'brigade-handoff-'));
const steps = [];
const step = (name) => {
  steps.push(name);
  console.log(`• ${name}`);
};
function git(...args) {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}
git('init', '-b', 'main');
git('config', 'user.email', 'brigade@example.test');
git('config', 'user.name', 'brigade handoff test');
writeFileSync(join(repo, 'README.md'), '# handoff fixture\n');
git('add', '-A');
git('commit', '-m', 'init');
ensureLayout(repo);

const config = { acTimeoutMs: 60_000 };
const root = { agent: { id: 'sess-root', session: { header: { cwd: repo } } } };
const child = (id, slug) => ({
  agent: { id: `sess-${id}`, session: { header: { cwd: repo, parentSession: 'sess-root' } } },
  slug,
});
const execA = child('a', 'agent-a');
const execB = child('b', 'agent-b');
const tools = new Map();
const work = workTools({ resolveMainRoot: () => repo, config });
for (const definition of [...postTools({ resolveMainRoot: () => repo }), work.query]) {
  tools.set(definition.name, definition);
}
async function call(name, args, exec = root) {
  const result = await tools.get(name).execute(args, exec);
  if (result.ok === false) throw new Error(`${name}: ${result.code} ${result.message} ${result.fix}`);
  return result;
}
async function expectError(name, args, exec, code) {
  const result = await tools.get(name).execute(args, exec);
  assert.equal(result.ok, false, `${name} should fail with ${code}`);
  assert.equal(result.code, code, JSON.stringify(result));
  return result;
}

const nodeA = {
  task_id: 'T-001',
  parent_id: null,
  tree_path: 'T-001',
  title: 'handoff node',
  intent: 'produce the handoff fixture',
  kind: 'step',
  level: 4,
  flow: 'fast',
  status: 'doing',
  owned_paths: { write: ['src/a.txt'] },
  depends_on: [],
  accept: [{ id: 'AC-1', cmd: 'node -e "process.exit(0)"', expect: 'exit 0' }],
  notes: [
    { kind: 'decision', one_line: 'chose registry digest over reading _memory.md' },
    { kind: 'trap', one_line: 'docs list must not duplicate the full body' },
  ],
  evidence: [{ id: 'EV-000001', ac: 'AC-1', phase: 'close', exit: 0, passed: true, commit: 'abcdef1234567890' }],
  last_summary: 'handoff A done; next step is B',
  isolation: { kind: 'agent-worktree', agent: 'agent-a', agent_slug: 'agent-a', path: '.worktrees/agent-a' },
  assigned_agent: { agent: 'agent-a', session_id: 'sess-a' },
  memory_scope: { l2b: 'brigade/branches/agent-a/_memory.md' },
};
const nodeB = {
  ...nodeA,
  task_id: 'T-002',
  tree_path: 'T-002',
  title: 'recipient node',
  intent: 'receive the request',
  isolation: { kind: 'agent-worktree', agent: 'agent-b', agent_slug: 'agent-b', path: '.worktrees/agent-b' },
  assigned_agent: { agent: 'agent-b', session_id: 'sess-b' },
  memory_scope: {},
};
saveNode(repo, nodeA);
saveNode(repo, nodeB);
mkdirSync(join(repo, 'brigade', 'branches', 'agent-a', 'docs'), { recursive: true });
writeFileSync(join(repo, 'brigade', 'branches', 'agent-a', 'docs', 'handoff-1.md'), '# handoff notes\n');
writeFileSync(join(repo, 'brigade', 'branches', 'agent-a', 'docs', 'handoff-2.md'), '# more notes\n');

step('handoff: digest uses registry state and lists branch docs');
const lines = handoffLines(repo, nodeA);
assert.ok(lines.some((line) => line.startsWith('[last] handoff A done')), JSON.stringify(lines));
assert.ok(lines.some((line) => line.startsWith('[note] decision:')), JSON.stringify(lines));
assert.ok(lines.some((line) => line.startsWith('[docs]') && line.includes('handoff-1.md')), JSON.stringify(lines));
assert.ok(lines.some((line) => line.includes('handoff-2.md')), JSON.stringify(lines));

step('injection: no raw brief read; last summary and docs fit the 2KB budget');
const injection = buildNodeInjection(repo, nodeA, { sessionId: 'sess-a' });
assert.match(injection, /\[last\] handoff A done/);
assert.match(injection, /\[docs\].*handoff-2\.md/);
assert.ok(Buffer.byteLength(injection, 'utf8') <= 2048, `injection is ${Buffer.byteLength(injection, 'utf8')} bytes`);

step('context_spec: handoff digest replaces the duplicated injection block');
const spec = contextSpec(repo, nodeA, new Map([[nodeA.task_id, nodeA]]));
assert.equal('injection' in spec, false, 'context_spec no longer carries a second full injection');
assert.ok(Array.isArray(spec.handoff), 'context_spec carries the compact handoff lines');
assert.ok(spec.rules.includes('final report ≤6 lines'));
assert.equal('lines' in spec.brief, false, 'context_spec no longer duplicates brief lines');

step('memory: last_summary and branch docs are rendered into _memory.md');
const memory = renderMemory(repo, nodeA, nodeA.evidence, ['src/a.txt']);
const text = readFileSync(memory.file, 'utf8');
assert.match(text, /## 最后交接/);
assert.match(text, /handoff A done; next step is B/);
assert.match(text, /## 分支文档/);
assert.match(text, /brigade\/branches\/agent-a\/docs\/handoff-1\.md/);

step('comms: request targets task_id, unread is compact, ack is recipient-only');
const sent = await call('brigade_post', { kind: 'request', to: 'T-002', body: `please answer this ${'x'.repeat(900)}` }, execA);
assert.equal(sent.to, 'agent-b');
assert.match(sent.inbox, /agent-a__to__agent-b/);
const unread = await call('brigade_query', { view: 'unread', limit: 1 }, execB);
assert.equal(unread.inbox.length, 1);
assert.match(unread.inbox[0].rel, /agent-a__to__agent-b/);
assert.ok(unread.inbox[0].body.length <= 600, 'compact unread clips the body');
assert.equal(unread.remaining.inbox, 0);

const acked = await call('brigade_post', { kind: 'ack', inbox: unread.inbox[0].rel }, execB);
assert.equal(acked.acked, unread.inbox[0].rel);
const afterAck = await call('brigade_query', { view: 'unread', limit: 1 }, execB);
assert.equal(afterAck.inbox.length, 0);

await expectError('brigade_post', { kind: 'ack', inbox: unread.inbox[0].rel }, execA, 'E_NOT_FOUND');
await expectError('brigade_post', { kind: 'request', to: 'T-001', body: 'self ping' }, execA, 'E_INVALID_INPUT');

step('render: tool output is compact JSON, not pretty-printed');
const rendered = tools.get('brigade_query').output.render({}, { ok: true, a: 1 });
assert.equal(rendered[0].text, '{"ok":true,"a":1}');
console.log(`handoff: ${steps.length} checks passed`);
