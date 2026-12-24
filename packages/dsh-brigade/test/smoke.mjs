/**
 * End-to-end smoke test for dsh-brigade against a throwaway Git repository.
 *
 * It drives the registered tool definitions directly with stub agent contexts,
 * which is exactly the shape the Host passes at runtime:
 *   { agent: { id, session: { header: { cwd, parentSession? } } } }
 *
 * Covered: plan → human approval → reserve → bind → worktree write → notes →
 * close (checkpoint + AC on node_head) → merge (integration P + AC + ff) → done,
 * plus the fast candidate flow, the write guard's segment boundary, and the
 * overlap refusal.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

import { installCommands } from '../lib/commands.js';
import { planTools } from '../lib/tools-plan.js';
import { workTools } from '../lib/tools-work.js';
import { mergeTools } from '../lib/tools-merge.js';
import { postTools } from '../lib/tools-post.js';
import { evaluateWrite } from '../lib/guard.js';

const repo = mkdtempSync(join(tmpdir(), 'brigade-smoke-'));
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
mkdirSync(join(repo, 'src'), { recursive: true });

const root = (cwd = repo) => ({ agent: { id: 'sess-root', session: { header: { cwd } } } });
const child = (id, cwd) => ({ agent: { id, session: { header: { cwd, parentSession: 'sess-root' } } } });

const config = { acTimeoutMs: 60_000 };
const tools = new Map();
for (const definition of [
  ...planTools({ resolveMainRoot: () => repo, config }),
  workTools({ resolveMainRoot: () => repo, config }).query,
  workTools({ resolveMainRoot: () => repo, config }).update,
  workTools({ resolveMainRoot: () => repo, config }).evidence,
  workTools({ resolveMainRoot: () => repo, config }).close,
  ...mergeTools({ resolveMainRoot: () => repo, config }),
  ...postTools({ resolveMainRoot: () => repo }),
]) {
  tools.set(definition.name, definition);
}
const call = async (name, args, exec) => {
  const result = await tools.get(name).execute(args, exec);
  if (result.ok === false) throw new Error(`${name} failed: ${result.code} ${result.message}`);
  return result;
};

let command;
const fakeCtx = {
  effect: (factory) => {
    const dispose = factory();
    return typeof dispose === 'function' ? dispose : () => {};
  },
  inject: (_names, factory) => factory(fakeCtx),
  commands: { register: (definition) => ((command = definition), () => {}) },
};
installCommands(fakeCtx, () => repo, config);
const approveAll = async () => {
  const result = await command.handler({ rawInput: 'approve --all', agent: root().agent });
  assert.equal(result.kind, 'success', result.text);
  return result.text;
};

const accepted = {
  id: 'AC-1',
  cmd: 'node -e "process.exit(0)"',
  expect: 'exit 0',
};

step('plan: a single full step');
const planned = await call(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: 'add greeter',
        intent: 'add src/greeter.js exporting greet(name), covered by an exit-code check',
        scope: { in: ['src'], out: ['不要修改 docs/'] },
        owned_paths: { write: ['src'], read_only_none_reason: 'greenfield module; no upstream assumption' },
        accept: [accepted],
        flow: 'full',
        agent_target: 'dev-a',
      },
    ],
  },
  root(),
);
const fullId = planned.created[0].task_id;
assert.equal(planned.created[0].status, 'planned', 'full steps start planned until a human approves');

step('human approval via /brigade approve');
const registry = await import('../lib/store.js');
await approveAll();
assert.equal(registry.loadRegistry(repo).get(fullId).status, 'ready');

step('reserve + bind (full)');
const reserved = await call('brigade_claim', { task_id: fullId, reserve_only: true, agent_target: 'dev-a' }, root());
assert.ok(reserved.reserve_token);
const bound = await call(
  'brigade_claim',
  {
    task_id: fullId,
    reserve_token: reserved.reserve_token,
    understanding: { goal: 'write the greeter module', not_do: '不改 docs/', done: [{ id: 'AC-1', expect: 'exit 0' }] },
  },
  child('sess-child-a', repo),
);
assert.equal(bound.isolation.kind, 'agent-worktree');
assert.equal('context_spec' in reserved, false, 'reserve reply omits context_spec');
assert.ok(bound.context_spec?.rules?.includes('final report ≤6 lines'), 'the bound child receives the delivery rule');
assert.ok(Array.isArray(bound.context_spec?.handoff), 'the bound child receives the compact handoff digest');
const compactView = await call('brigade_query', { view: 'node', task_id: fullId }, root());
const fullView = await call('brigade_query', { view: 'node', task_id: fullId, compact: false }, root());
for (const field of ['affinity', 'lessons_used', 'notes', 'evidence', 'assessments', 'impacts']) {
  assert.equal(compactView.node[field], undefined, `compact node omits ${field}`);
}
assert.equal('memory' in compactView, false, 'compact node omits branch memory');
assert.ok(Array.isArray(compactView.node.accept), 'compact node keeps the task definition');
assert.ok('memory' in fullView, 'compact:false returns branch memory');
assert.ok('notes' in fullView.node);
assert.ok(JSON.stringify(compactView).length < JSON.stringify(fullView).length, 'compact node is smaller');
const compactTree = await call('brigade_query', { view: 'tree' }, root());
const fullTree = await call('brigade_query', { view: 'tree', compact: false }, root());
assert.deepEqual(
  Object.keys(compactTree.nodes[0]).sort(),
  ['flow', 'kind', 'status', 'task_id', 'title'],
  'compact tree carries only the scan fields',
);
assert.equal('write' in compactTree.nodes[0], false, 'compact tree omits write domains');
assert.deepEqual(fullTree.nodes[0].write, ['src']);
const worktree = join(repo, reserved.isolation.path);
assert.ok(existsSync(worktree), 'agent worktree exists');

step('guard: segment boundary and not-claimed');
const childExec = child('sess-child-a', worktree);
assert.equal(evaluateWrite({ agent: childExec.agent, name: 'write', arguments: { file_path: join(worktree, 'src/greeter.js') } }, { mainRoot: repo }), undefined);
const outside = evaluateWrite({ agent: childExec.agent, name: 'write', arguments: { file_path: join(worktree, 'src-old/x.js') } }, { mainRoot: repo });
assert.ok(String(outside).includes('E_OUT_OF_DOMAIN'), 'src-old must not match src');
const unclaimed = evaluateWrite({ agent: child('sess-unknown', worktree).agent, name: 'write', arguments: { file_path: join(repo, 'src/x.js') } }, { mainRoot: repo });
assert.ok(String(unclaimed).includes('E_NOT_CLAIMED'));
const brigadeWrite = evaluateWrite({ agent: childExec.agent, name: 'write', arguments: { file_path: join(worktree, 'brigade/registry/x.json') } }, { mainRoot: repo });
assert.ok(String(brigadeWrite).includes('E_READONLY'), 'brigade/ is tools-only');

step('agent writes in its worktree, records a note, runs a precheck');
mkdirSync(join(worktree, 'src'), { recursive: true });
writeFileSync(join(worktree, 'src', 'greeter.js'), 'export const greet = (name) => `hi ${name}`;\n');
const noteUpdate = await call(
  'brigade_update',
  { task_id: fullId, patch: { notes: [{ kind: 'decision', one_line: 'greet(name) keeps a single argument' }] } },
  childExec,
);
assert.equal(noteUpdate.ok, true);
const precheck = await call('brigade_evidence', { task_id: fullId }, childExec);
assert.equal(precheck.results[0].passed, true);

step('close: checkpoint commit and AC on node_head');
const closed = await call('brigade_close', { task_id: fullId, summary: 'greeter added' }, childExec);
assert.equal(closed.status, 'merging');
assert.ok(closed.node_head);

step('merge: dirty root source is refused, then publish adds two commits');
const mainBeforeMerge = sh(repo, 'rev-parse', 'HEAD');
writeFileSync(join(repo, 'root-dirty.txt'), 'not committed\n');
const refusedMerge = await tools.get('brigade_merge').execute({ task_id: fullId }, root());
assert.equal(refusedMerge.ok, false, 'full merge refuses a dirty main source');
assert.equal(refusedMerge.code, 'E_MAIN_DIRTY');
assert.equal(sh(repo, 'rev-parse', 'HEAD'), mainBeforeMerge, 'the failed merge did not commit root source');
unlinkSync(join(repo, 'root-dirty.txt'));
const merged = await call('brigade_merge', { task_id: fullId }, root());
assert.deepEqual(merged.status, ['done']);
assert.equal(sh(repo, 'rev-list', '--parents', '-n', '1', merged.P).split(' ').length, 3, 'P has two parents');
assert.ok(readFileSync(join(repo, 'src', 'greeter.js'), 'utf8').includes('greet'), 'code is in the main tree');
assert.equal(sh(repo, 'rev-list', '--first-parent', '--count', `${mainBeforeMerge}..HEAD`), '2', 'full merge adds only integration + one metadata commit');
assert.equal(sh(repo, 'rev-list', '--count', `${mainBeforeMerge}..HEAD`), '3', 'the agent checkpoint is the third reachable commit');

step('plan: fast leaf');
const fastPlanned = await call(
  'brigade_plan',
  {
    nodes: [
      {
        title: 'add fast note',
        intent: 'add src/fast.txt through the ephemeral candidate flow',
        scope: { in: ['src'], out: ['不改 docs/'] },
        owned_paths: { write: ['src/fast.txt'], read_only_none_reason: 'greenfield marker; no upstream assumption' },
        accept: [accepted],
        flow: 'fast',
      },
    ],
  },
  root(),
);
const fastId = fastPlanned.created[0].task_id;
assert.equal(fastPlanned.created[0].status, 'planned', 'every step waits for a human approval, fast included');
await approveAll();

step('fast: reserve, bind, write, close publishes and marks done');
const fastReserved = await call(
  'brigade_claim',
  { task_id: fastId, reserve_only: true, agent_target: 'dev-fast', include_context: true },
  root(),
);
assert.ok(fastReserved.context_spec?.main_tree, 'include_context:true keeps the opt-in full brief');
const fastBound = await call(
  'brigade_claim',
  {
    task_id: fastId,
    reserve_token: fastReserved.reserve_token,
    understanding: { goal: 'write the fast marker file', not_do: '不碰 docs/ 目录', done: [{ id: 'AC-1', expect: 'exit 0' }] },
  },
  child('sess-child-fast', repo),
);
const fastWorktree = join(repo, fastBound.isolation.path);
assert.equal(fastBound.isolation.kind, 'ephemeral-worktree');
mkdirSync(join(fastWorktree, 'src'), { recursive: true });
writeFileSync(join(fastWorktree, 'src', 'fast.txt'), 'fast\n');
await call('brigade_update', { task_id: fastId, patch: { notes: [{ kind: 'decision', one_line: 'fast leaf is safe' }] } }, child('sess-child-fast', fastWorktree));
const fastMainBefore = sh(repo, 'rev-parse', 'HEAD');
writeFileSync(join(repo, 'fast-dirty.txt'), 'not committed\n');
const refusedFast = await tools
  .get('brigade_close')
  .execute({ task_id: fastId, summary: 'fast marker' }, child('sess-child-fast', fastWorktree));
assert.equal(refusedFast.ok, false, 'fast close refuses a dirty main source');
assert.equal(refusedFast.code, 'E_MAIN_DIRTY');
assert.equal(sh(repo, 'rev-parse', 'HEAD'), fastMainBefore, 'the failed fast close did not commit or publish root source');
unlinkSync(join(repo, 'fast-dirty.txt'));
const fastClosed = await call(
  'brigade_close',
  { task_id: fastId, summary: 'fast marker', mode: 'reverify' },
  child('sess-child-fast', fastWorktree),
);
assert.equal(fastClosed.status, 'done', JSON.stringify(fastClosed));
assert.ok(existsSync(join(repo, 'src', 'fast.txt')), 'fast candidate published to main');
assert.equal(sh(repo, 'rev-list', '--first-parent', '--count', `${fastMainBefore}..HEAD`), '2', 'fast publish stays at checkpoint + metadata');
assert.equal(sh(repo, 'rev-list', '--count', `${fastMainBefore}..HEAD`), '2');

step('overlap: a second agent cannot claim the same domain while occupied');
const secondPlan = await call(
  'brigade_plan',
  {
    nodes: [
      {
        title: 'conflicting domain',
        intent: 'try to write the same directory while dev-a still owns it',
        scope: { in: ['src'], out: ['不改 docs/'] },
        owned_paths: { write: ['src'], read_only_none_reason: 'greenfield module; no upstream assumption' },
        accept: [accepted],
        flow: 'fast',
      },
    ],
  },
  root(),
);
// The first node is done, so this one is legal; occupy it through a claim and
// then probe a *third* node to prove occupancy blocks a different agent.
assert.equal(secondPlan.blocked.length, 0);
const secondId = secondPlan.created[0].task_id;
await approveAll();
const secondReserved = await call('brigade_claim', { task_id: secondId, reserve_only: true, agent_target: 'dev-b' }, root());
const thirdPlan = await call(
  'brigade_plan',
  {
    nodes: [
      {
        title: 'overlapping',
        intent: 'this write domain is owned by an occupied reservation',
        scope: { in: ['src'], out: ['不改 docs/'] },
        owned_paths: { write: ['src/fast.txt'], read_only_none_reason: 'greenfield marker; no upstream assumption' },
        accept: [accepted],
        flow: 'fast',
      },
    ],
  },
  root(),
);
assert.equal(thirdPlan.blocked[0]?.code, 'E_OVERLAP');
// Release the reservation so the repository is left clean.
const secondNode = registry.loadRegistry(repo).get(secondId);
registry.saveNode(repo, { ...secondNode, status: 'abandoned', assigned_agent: { ...secondNode.assigned_agent, reserved_until: null } });
void secondReserved;

step('sub-session loss: blocked + occupied, no automatic rebind');
const lostPlan = await call(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: 'lost session',
        intent: 'prove a lost child session keeps its node blocked and its domain occupied',
        scope: { in: ['src'], out: ['不改 docs/'] },
        owned_paths: { write: ['src/lost.txt'], read_only_none_reason: 'fixture has no upstream assumption' },
        accept: [accepted],
        flow: 'fast',
        agent_target: 'dev-lost',
      },
    ],
  },
  root(),
);
const lostId = lostPlan.created[0].task_id;
await approveAll();
const lostReserved = await call('brigade_claim', { task_id: lostId, reserve_only: true, agent_target: 'dev-lost' }, root());
await call(
  'brigade_claim',
  {
    task_id: lostId,
    reserve_token: lostReserved.reserve_token,
    understanding: { goal: 'hold the node for a session that will disappear', not_do: '不碰 docs/ 目录', done: [{ id: 'AC-1', expect: 'exit 0' }] },
  },
  child('sess-lost', repo),
);
await call('brigade_update', { task_id: lostId, patch: { status: 'blocked' } }, root());
const rebind = await tools.get('brigade_claim').execute({ task_id: lostId, reserve_only: true, agent_target: 'dev-other' }, root());
assert.equal(rebind.ok, false, 'a lost owner session must not be silently rebound');
assert.equal(rebind.code, 'E_SESSION_RECOVERY_REQUIRED');
assert.equal(registry.loadRegistry(repo).get(lostId).status, 'blocked', 'the node keeps its blocked state and its domain');

step('post: assessment writes broadcast + inbox for the affected node');
const poster = await call(
  'brigade_post',
  { kind: 'board', graph: undefined, topic: 'smoke-notice', board_kind: 'notice', body: 'one line only', refs: ['src'] },
  root(),
);
assert.equal(poster.board.kind, 'notice');

console.log(`\nSMOKE OK — ${log.length} phases, repo ${repo}`);
console.log(sh(repo, 'log', '--oneline', '--max-count=6'));
