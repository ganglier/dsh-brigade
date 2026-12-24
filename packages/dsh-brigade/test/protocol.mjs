/**
 * Protocol-level checks that complement smoke (happy path) and faults (crash
 * recovery):
 *
 *   1. recipe template fills the read-only assumption face;
 *   2. a tree receipt is invalidated by CONTENT, not by `rev`;
 *   3. a node's own `shared` area still needs a write-before-assess;
 *   4. a broadcast is only `resolved` when the affected node cites it at close;
 *   5. same-agent serial chaining writes `serial_after[]` and merges the chain
 *      as one atomic snapshot;
 *   6. the injection block carries the `[level]` line.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

import { planTools } from '../lib/tools-plan.js';
import { workTools } from '../lib/tools-work.js';
import { mergeTools } from '../lib/tools-merge.js';
import { postTools } from '../lib/tools-post.js';
import { installCommands } from '../lib/commands.js';
import { evaluateWrite } from '../lib/guard.js';
import { buildNodeInjection } from '../lib/inject.js';
import { brigadePaths, loadRegistry, saveNode } from '../lib/store.js';

const repo = mkdtempSync(join(tmpdir(), 'brigade-protocol-'));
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
git('config', 'user.name', 'brigade protocol test');
mkdirSync(join(repo, 'docs', 'contracts'), { recursive: true });
writeFileSync(join(repo, 'docs', 'contracts', 'auth.md'), '# auth contract v3\n');
writeFileSync(join(repo, 'README.md'), '# protocol fixture\n');
git('add', '-A');
git('commit', '-m', 'init');

const config = { acTimeoutMs: 60_000 };
const root = { agent: { id: 'sess-root', session: { header: { cwd: repo } } } };
const child = (id) => ({ agent: { id, session: { header: { cwd: repo, parentSession: 'sess-root' } } } });
const tools = new Map();
for (const definition of [
  ...planTools({ resolveMainRoot: () => repo, config, host: { isSessionLive: () => false } }),
  ...(() => {
    const work = workTools({ resolveMainRoot: () => repo, config });
    return [work.query, work.update, work.evidence, work.close];
  })(),
  ...mergeTools({ resolveMainRoot: () => repo, config }),
  ...postTools({ resolveMainRoot: () => repo }),
]) {
  tools.set(definition.name, definition);
}
async function call(name, args, exec = root) {
  const result = await tools.get(name).execute(args, exec);
  if (result.ok === false) throw new Error(`${name}: ${result.code} ${result.message}`);
  return result;
}
async function expectError(name, args, exec, code) {
  const result = await tools.get(name).execute(args, exec);
  assert.equal(result.ok, false, `${name} should fail with ${code}`);
  assert.equal(result.code, code);
  return result;
}

let command;
const fakeCtx = {
  effect: (factory) => {
    const dispose = factory();
    return typeof dispose === 'function' ? dispose : () => {};
  },
  inject: (_names, factory) => factory(fakeCtx),
  commands: { register: (definition) => ((command = definition), () => {}) },
};
installCommands(fakeCtx, () => repo);

const accepted = { id: 'AC-1', cmd: 'node -e "process.exit(0)"', expect: 'exit 0' };
const approval = async (id) => {
  const result = await command.handler({ rawInput: `approve ${id}`, agent: root.agent });
  assert.equal(result.kind, 'success', result.text);
};

// ── 1. recipe template ───────────────────────────────────────────────────────
step('recipe: api:contract fills the read-only contract face');
const recipePlan = await call(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: 'contract consumer',
        intent: 'consume the auth contract and assert compatibility by command',
        scope: { in: ['src/contracts'], out: ['不改 migrations'] },
        owned_paths: { write: ['src/contracts'] },
        accept: [accepted],
        flow: 'full',
        template: 'api:contract',
        agent_target: 'dev-contract',
      },
    ],
  },
  root,
);
const recipeId = recipePlan.created[0].task_id;
const recipeNode = loadRegistry(repo).get(recipeId);
assert.ok(recipeNode.owned_paths.read_only.includes('docs/contracts'), JSON.stringify(recipeNode.owned_paths));
assert.equal(recipeNode.template, 'api:contract');

step('plan: a level-1 executable step is rejected');
await expectError(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: 'stage as step',
        intent: 'this is a stage-sized unit incorrectly registered as a level-1 step',
        scope: { in: ['src/bad'], out: [] },
        owned_paths: { write: ['src/bad'], read_only_none_reason: 'fixture' },
        accept: [accepted],
        flow: 'fast',
        kind: 'step',
        level: 1,
      },
    ],
  },
  root,
  'E_LEVEL_KIND',
);

step('plan: a directory prefix with four existing files is rejected');
mkdirSync(join(repo, 'src', 'wide'), { recursive: true });
for (const name of ['a', 'b', 'c', 'd']) writeFileSync(join(repo, 'src', 'wide', `${name}.py`), `# ${name}\n`);
git('add', '-A');
git('commit', '-m', 'wide fixture');
await expectError(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: 'wide existing directory',
        intent: 'this directory already contains four files and must be split before planning',
        scope: { in: ['src/wide'], out: [] },
        owned_paths: { write: ['src/wide'], read_only_none_reason: 'fixture' },
        accept: [accepted],
        flow: 'fast',
      },
    ],
  },
  root,
  'E_STEP_TOO_BIG',
);

step('plan: a fast step cannot have dependents');
await expectError(
  'brigade_plan',
  {
    mode: 'expand',
    nodes: [
      {
        task_id: 'T-950',
        title: 'fast dependency fixture',
        intent: 'container fixture for an invalid fast predecessor',
        kind: 'container',
        level: 1,
        owned_paths: { write: ['src/fastdep'], read_only_none_reason: 'fixture' },
        scope: { in: ['src/fastdep'], out: [] },
      },
      {
        task_id: 'T-950.1',
        parent_id: 'T-950',
        title: 'fast predecessor',
        intent: 'fast predecessor must not have a dependent',
        kind: 'step',
        level: 4,
        flow: 'fast',
        owned_paths: { write: ['src/fastdep/p.txt'], read_only_none_reason: 'fixture' },
        scope: { in: ['src/fastdep/p.txt'], out: [] },
        accept: [accepted],
      },
      {
        task_id: 'T-950.2',
        parent_id: 'T-950',
        title: 'dependent step',
        intent: 'this full step depends on the fast predecessor',
        kind: 'step',
        level: 4,
        flow: 'full',
        depends_on: ['T-950.1'],
        owned_paths: { write: ['src/fastdep/d.txt'], read_only_none_reason: 'fixture' },
        scope: { in: ['src/fastdep/d.txt'], out: ['不改 fixture'] },
        accept: [accepted],
      },
    ],
  },
  root,
  'E_FAST_HAS_DEPENDENTS',
);

step('guard: root must delegate a planned step');
const rootDenied = evaluateWrite(
  { agent: root.agent, name: 'write', arguments: { file_path: join(repo, 'src/contracts/root.js') } },
  { mainRoot: repo },
);
assert.match(String(rootDenied), /E_DELEGATE_REQUIRED/, String(rootDenied));
const rootOutside = evaluateWrite(
  { agent: root.agent, name: 'write', arguments: { file_path: join(repo, 'README.md') } },
  { mainRoot: repo },
);
assert.equal(rootOutside, undefined, String(rootOutside));

// ── 2. receipt freshness ────────────────────────────────────────────────────
step('receipts: content change invalidates a tree_receipt');
const protoPlan = await call(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: 'proto feature',
        intent: 'write a proto module that assumes the auth contract at v3',
        scope: { in: ['src/proto'], out: ['不改 migrations'] },
        owned_paths: { write: ['src/proto', 'src/shared'], read_only: ['docs/contracts/auth.md'], shared: ['src/shared'] },
        accept: [accepted],
        flow: 'full',
        agent_target: 'dev-proto',
      },
    ],
  },
  root,
);
const protoId = protoPlan.created[0].task_id;
await approval(protoId);
const protoReserved = await call('brigade_claim', { task_id: protoId, reserve_only: true, agent_target: 'dev-proto' }, root);
const protoExec = child('sess-proto');
await call(
  'brigade_claim',
  {
    task_id: protoId,
    reserve_token: protoReserved.reserve_token,
    understanding: { goal: 'add the proto module behind the v3 contract', not_do: '不碰 migrations', done: [{ id: 'AC-1', expect: 'exit 0' }] },
  },
  protoExec,
);
step('guard: root must leave a claimed step alone');
const rootActiveDenied = evaluateWrite(
  { agent: root.agent, name: 'write', arguments: { file_path: join(repo, 'src/proto/root.js') } },
  { mainRoot: repo },
);
assert.match(String(rootActiveDenied), /E_DELEGATE_REQUIRED/, String(rootActiveDenied));

const firstReceipt = (await call('brigade_query', { view: 'node', task_id: protoId, receipt: true }, protoExec)).tree_receipt;
assert.ok(firstReceipt?.id, 'receipt issued');
const assess1 = await call(
  'brigade_post',
  { kind: 'assess', paths: ['src/shared/proto.js'], predicted_change: 'proto helper is exported from the shared area', receipts: [firstReceipt.id] },
  protoExec,
);
assert.ok(assess1.broadcast);

step('receipts: the same receipt is refused after the contract file changes');
writeFileSync(join(repo, 'docs', 'contracts', 'auth.md'), '# auth contract v4\n');
git('add', '-A');
git('commit', '-m', 'auth contract v4');
await expectError(
  'brigade_post',
  { kind: 'assess', paths: ['src/shared/proto.js'], predicted_change: 'second attempt with a stale receipt', receipts: [firstReceipt.id] },
  protoExec,
  'E_RECEIPT_REQUIRED',
);

step('guard: a repo-root session may name its own worktree relatively');
const relativeWorktreePath = `${protoReserved.isolation.path}/src/proto/relative.js`;
const relativeAllowed = evaluateWrite(
  { agent: protoExec.agent, name: 'write', arguments: { file_path: relativeWorktreePath } },
  { mainRoot: repo },
);
assert.equal(relativeAllowed, undefined, String(relativeAllowed));

step('guard: own shared area needs an assessment even with a fresh receipt');
const secondReceipt = (await call('brigade_query', { view: 'node', task_id: protoId, receipt: true }, protoExec)).tree_receipt;
const freshDenied = evaluateWrite(
  { agent: protoExec.agent, name: 'write', arguments: { file_path: join(repo, '.worktrees', 'dev-proto', 'src', 'shared', 'other.js') } },
  { mainRoot: repo },
);
assert.ok(String(freshDenied).includes('E_ASSESSMENT_REQUIRED'), String(freshDenied));
await call(
  'brigade_post',
  { kind: 'assess', paths: ['src/shared/other.js'], predicted_change: 'a second shared module joins the area', receipts: [secondReceipt.id] },
  protoExec,
);
const allowed = evaluateWrite(
  { agent: protoExec.agent, name: 'write', arguments: { file_path: join(repo, '.worktrees', 'dev-proto', 'src', 'shared', 'other.js') } },
  { mainRoot: repo },
);
assert.equal(allowed, undefined, String(allowed));

// ── 3. resolved receipt ─────────────────────────────────────────────────────
step('resolved: a broadcast affecting this node is resolved only at close');
const bridgePlan = await call(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: 'bridge helper',
        intent: 'announce a change that the proto node has to acknowledge',
        scope: { in: ['src/proto-bridge'], out: ['不改 docs/'] },
        owned_paths: { write: ['src/proto-bridge'], read_only_none_reason: 'bridge has no upstream assumption' },
        accept: [accepted],
        flow: 'fast',
        agent_target: 'dev-bridge',
      },
    ],
  },
  root,
);
const bridgeId = bridgePlan.created[0].task_id;
await approval(bridgeId);
const bridgeReserved = await call('brigade_claim', { task_id: bridgeId, reserve_only: true, agent_target: 'dev-bridge' }, root);
const bridgeExec = child('sess-bridge');
await call(
  'brigade_claim',
  {
    task_id: bridgeId,
    reserve_token: bridgeReserved.reserve_token,
    understanding: { goal: 'publish an impact record the proto node must read', not_do: '不碰 docs/ 目录', done: [{ id: 'AC-1', expect: 'exit 0' }] },
  },
  bridgeExec,
);
const impact = await call(
  'brigade_post',
  { kind: 'assess', paths: ['src/proto/x.js'], predicted_change: 'the proto module signature will change' },
  bridgeExec,
);
assert.ok(
  impact.affected.some((entry) => entry.task_id === protoId),
  `proto node should be affected: ${JSON.stringify(impact.affected)}`,
);

const protoWorktree = join(repo, '.worktrees', 'dev-proto');
mkdirSync(join(protoWorktree, 'src', 'shared'), { recursive: true });
mkdirSync(join(protoWorktree, 'src', 'proto'), { recursive: true });
writeFileSync(join(protoWorktree, 'src', 'shared', 'proto.js'), 'export const proto = 1;\n');
writeFileSync(join(protoWorktree, 'src', 'proto', 'x.js'), 'export const x = 1;\n');
await call(
  'brigade_update',
  {
    task_id: protoId,
    patch: { notes: [{ kind: 'decision', one_line: 'accepted the signature impact', refs: [impact.broadcast] }] },
  },
  protoExec,
);
const protoClosed = await call('brigade_close', { task_id: protoId, summary: `accepted ${impact.broadcast}` }, protoExec);
assert.deepEqual(protoClosed.resolved, [impact.broadcast]);
const receiptsFile = join(brigadePaths(repo).receipts, `${impact.broadcast}.jsonl`);
const states = readFileSync(receiptsFile, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
assert.ok(
  states.some((entry) => entry.task_id === protoId && entry.state === 'resolved'),
  JSON.stringify(states),
);
await call('brigade_merge', { task_id: protoId }, root);

// ── 4. serial chain ─────────────────────────────────────────────────────────
step('serial: same-agent chain records serial_after and merges atomically');
const chainA = await call(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: 'chain one',
        intent: 'write the first half of the chained feature in src/chain',
        scope: { in: ['src/chain'], out: ['不改 migrations'] },
        owned_paths: { write: ['src/chain'], read_only_none_reason: 'chain has no upstream assumption' },
        accept: [accepted],
        flow: 'full',
        agent_target: 'dev-chain',
      },
    ],
  },
  root,
);
const chainB = await call(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: 'chain two',
        intent: 'write the second half of the chained feature in src/chain',
        scope: { in: ['src/chain'], out: ['不改 migrations'] },
        owned_paths: { write: ['src/chain'], read_only_none_reason: 'chain has no upstream assumption' },
        accept: [accepted],
        flow: 'full',
        agent_target: 'dev-chain',
      },
    ],
  },
  root,
);
const first = chainA.created[0].task_id;
const second = chainB.created[0].task_id;
await approval(first);
await approval(second);
const chainExec = child('sess-chain');
const firstReserved = await call('brigade_claim', { task_id: first, reserve_only: true, agent_target: 'dev-chain' }, root);
await call(
  'brigade_claim',
  {
    task_id: first,
    reserve_token: firstReserved.reserve_token,
    understanding: { goal: 'land the first chained commit', not_do: '不碰 migrations', done: [{ id: 'AC-1', expect: 'exit 0' }] },
  },
  chainExec,
);
mkdirSync(join(repo, '.worktrees', 'dev-chain', 'src', 'chain'), { recursive: true });
writeFileSync(join(repo, '.worktrees', 'dev-chain', 'src', 'chain', 'one.txt'), 'one\n');
await call('brigade_update', { task_id: first, patch: { notes: [{ kind: 'decision', one_line: 'first chained node' }] } }, chainExec);
await call('brigade_close', { task_id: first, summary: 'chain one' }, chainExec);
assert.equal(loadRegistry(repo).get(first).status, 'merging');

const secondReserved = await call('brigade_claim', { task_id: second, reserve_only: true, agent_target: 'dev-chain' }, root);
const secondBound = await call(
  'brigade_claim',
  {
    task_id: second,
    reserve_token: secondReserved.reserve_token,
    understanding: { goal: 'land the second chained commit on top of the first', not_do: '不碰 migrations', done: [{ id: 'AC-1', expect: 'exit 0' }] },
  },
  chainExec,
);
assert.deepEqual(loadRegistry(repo).get(second).serial_after, [first]);
assert.equal(secondBound.node_base, loadRegistry(repo).get(first).node_head);
writeFileSync(join(repo, '.worktrees', 'dev-chain', 'src', 'chain', 'two.txt'), 'two\n');
await call('brigade_update', { task_id: second, patch: { notes: [{ kind: 'decision', one_line: 'second chained node' }] } }, chainExec);
await call('brigade_close', { task_id: second, summary: 'chain two' }, chainExec);

const chainMerged = await call('brigade_merge', { task_id: second }, root);
assert.deepEqual(chainMerged.nodes.sort(), [first, second].sort());
assert.deepEqual(chainMerged.status, ['done', 'done']);
assert.ok(readFileSync(join(repo, 'src', 'chain', 'one.txt'), 'utf8').includes('one'));
assert.ok(readFileSync(join(repo, 'src', 'chain', 'two.txt'), 'utf8').includes('two'));

step('injection: the level line is present');
const injection = buildNodeInjection(repo, loadRegistry(repo).get(first));
assert.match(injection, /\[level\] 4 /, injection);

step('fast: bind pins the current main, not the reserve-time base');
const basePlan = await call(
  'brigade_plan',
  {
    mode: 'expand',
    nodes: [
      {
        task_id: 'T-960',
        title: 'fast base fixture',
        intent: 'two fast reservations that outlive a main commit',
        kind: 'container',
        level: 1,
        owned_paths: { write: ['src/basecheck'], read_only_none_reason: 'fixture' },
        scope: { in: ['src/basecheck'], out: [] },
      },
      {
        task_id: 'T-960.1',
        parent_id: 'T-960',
        title: 'first fast reservation',
        intent: 'reserve a fast node before the main branch moves',
        kind: 'step',
        level: 4,
        flow: 'fast',
        owned_paths: { write: ['src/basecheck/one.txt'], read_only_none_reason: 'fixture' },
        scope: { in: ['src/basecheck/one.txt'], out: ['不改 fixture'] },
        accept: [accepted],
      },
      {
        task_id: 'T-960.2',
        parent_id: 'T-960',
        title: 'second fast reservation',
        intent: 'bind a fast node after the main branch moved',
        kind: 'step',
        level: 4,
        flow: 'fast',
        owned_paths: { write: ['src/basecheck/two.txt'], read_only_none_reason: 'fixture' },
        scope: { in: ['src/basecheck/two.txt'], out: ['不改 fixture'] },
        accept: [accepted],
      },
    ],
  },
  root,
);
assert.equal(basePlan.created.length, 3, JSON.stringify(basePlan));
await approval('T-960.1');
await approval('T-960.2');
const firstBaseToken = await call('brigade_claim', { task_id: 'T-960.1', reserve_only: true, agent_target: 'dev-base' }, root);
const secondBaseToken = await call('brigade_claim', { task_id: 'T-960.2', reserve_only: true, agent_target: 'dev-base' }, root);
writeFileSync(join(repo, 'marker.txt'), 'main moved after reservation\n');
git('add', 'marker.txt');
git('commit', '-m', 'move main after fast reservation');
const movedHead = git('rev-parse', 'HEAD');
assert.notEqual(movedHead, firstBaseToken.isolation.base_commit, 'fixture must move main');
await call(
  'brigade_claim',
  {
    task_id: 'T-960.2',
    reserve_token: secondBaseToken.reserve_token,
    understanding: { goal: 'prove the candidate uses the current main after a commit', not_do: '不修改 fixture 文件', done: [{ id: 'AC-1', expect: 'exit 0' }] },
  },
  child('sess-base'),
);
assert.equal(loadRegistry(repo).get('T-960.2').node_base, movedHead, 'bind must use current main');
await call('brigade_update', { task_id: 'T-960.2', patch: { status: 'abandoned' } }, root);

console.log(`\nPROTOCOL OK — ${steps.length} phases; repo ${repo}`);
