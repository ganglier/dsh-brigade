/**
 * Governance checks: resource locks, the E_IMPACT_REQUIRED obligation, the
 * L0/L1/L2 policy gate, the M-* metrics command, and container auto-done.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

import { planTools } from '../lib/tools-plan.js';
import { workTools } from '../lib/tools-work.js';
import { mergeTools } from '../lib/tools-merge.js';
import { postTools } from '../lib/tools-post.js';
import { installCommands } from '../lib/commands.js';
import { evaluateWrite } from '../lib/guard.js';
import { writeInbox } from '../lib/comms.js';
import { runtimeIdentity } from '../lib/runtime.js';
import { loadOperations, loadPolicy, loadRegistry, saveNode } from '../lib/store.js';

const repo = mkdtempSync(join(tmpdir(), 'brigade-governance-'));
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
git('config', 'user.name', 'brigade governance test');
writeFileSync(join(repo, 'README.md'), '# governance fixture\n');
git('add', '-A');
git('commit', '-m', 'init');
mkdirSync(join(repo, 'src', 'gov'), { recursive: true });

const config = { acTimeoutMs: 60_000 };
const root = { agent: { id: 'sess-root', session: { header: { cwd: repo } } } };
const child = (id) => ({ agent: { id, session: { header: { cwd: repo, parentSession: 'sess-root' } } } });
const tools = new Map();
for (const definition of [
  ...planTools({ resolveMainRoot: () => repo, config, host: { isSessionLive: () => false, hasMemory: () => true } }),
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
  assert.equal(result.code, code, JSON.stringify(result));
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
async function runCommand(rawInput) {
  const result = await command.handler({ rawInput, agent: root.agent });
  assert.equal(result.kind, 'success', result.text);
  return result.text;
}
const accepted = { id: 'AC-1', cmd: 'node -e "process.exit(0)"', expect: 'exit 0' };
const planOne = (fields) =>
  call('brigade_plan', { mode: 'direct', nodes: [{ accept: [accepted], flow: 'full', ...fields }] }, root);
const approve = (id) => runCommand(`approve ${id}`);
const claim = async (id, agent, sessionId) => {
  const current = loadRegistry(repo).get(id);
  if (current?.status === 'planned' && current.approval?.by !== 'human') await approve(id);
  const reserved = await call('brigade_claim', { task_id: id, reserve_only: true, agent_target: agent }, root);
  const exec = child(sessionId);
  await call(
    'brigade_claim',
    {
      task_id: id,
      reserve_token: reserved.reserve_token,
      understanding: { goal: `work on ${id} without touching the boundary`, not_do: '不碰 docs/ 目录', done: [{ id: 'AC-1', expect: 'exit 0' }] },
    },
    exec,
  );
  return exec;
};

// ── mid-project baseline ────────────────────────────────────────────────────
step('baseline: uncommitted owned paths refuse the claim; /brigade bootstrap fixes it');
mkdirSync(join(repo, 'src', 'gov'), { recursive: true });
writeFileSync(join(repo, 'src', 'gov', 'dirty.txt'), 'not committed yet\n');
const dirtyPlan = await planOne({
  title: 'dirty baseline probe',
  intent: 'write a file that already exists untracked in the main tree',
  scope: { in: ['src/gov'], out: ['不改 docs/'] },
  owned_paths: { write: ['src/gov/dirty.txt'], read_only_none_reason: 'fixture' },
  flow: 'fast',
  agent_target: 'dev-dirty',
});
const dirtyId = dirtyPlan.created[0].task_id;
await approve(dirtyId);
await expectError('brigade_claim', { task_id: dirtyId, reserve_only: true, agent_target: 'dev-dirty' }, root, 'E_BASELINE_REQUIRED');
const bootstrapped = await runCommand('bootstrap --commit "baseline before governance"');
assert.match(bootstrapped, /baseline committed/);
const dirtyReserved = await call('brigade_claim', { task_id: dirtyId, reserve_only: true, agent_target: 'dev-dirty' }, root);
assert.ok(dirtyReserved.reserve_token, JSON.stringify(dirtyReserved));
writeFileSync(join(repo, '.gitignore'), 'ignored/\n');
await runCommand('bootstrap --commit "ignore rules"');

// ── resource locks ──────────────────────────────────────────────────────────
step('resources: a live port lock blocks a second node');
const lockA = await planOne({
  title: 'port owner',
  intent: 'hold the build port for the governance fixture',
  scope: { in: ['src/gov'], out: ['不改 docs/'] },
  owned_paths: { write: ['src/gov/a.txt'], read_only_none_reason: 'fixture' },
  resources: ['port:9999'],
  agent_target: 'dev-gov-a',
});
const lockB = await planOne({
  title: 'port rival',
  intent: 'ask for the same build port after the first node claims it',
  scope: { in: ['src/gov'], out: ['不改 docs/'] },
  owned_paths: { write: ['src/gov/b.txt'], read_only_none_reason: 'fixture' },
  resources: ['port:9998'],
  agent_target: 'dev-gov-b',
});
const lockAId = lockA.created[0].task_id;
const lockBId = lockB.created[0].task_id;
const lockC = await planOne({
  title: 'port rival',
  intent: 'ask for the build port after the first node has claimed it',
  scope: { in: ['src/gov'], out: ['不改 docs/'] },
  owned_paths: { write: ['src/gov/c2.txt'], read_only_none_reason: 'fixture' },
  resources: ['port:9999'],
  agent_target: 'dev-gov-c',
});
const lockCId = lockC.created[0].task_id;
await approve(lockCId);
await approve(lockAId);
await approve(lockBId);
const execA = await claim(lockAId, 'dev-gov-a', 'sess-gov-a');
await expectError('brigade_claim', { task_id: lockCId, reserve_only: true, agent_target: 'dev-gov-c' }, root, 'E_OVERLAP');

// ── E_IMPACT_REQUIRED ───────────────────────────────────────────────────────
step('impact: an adjacent occupied node demands a post-write record');
const execB = await claim(lockBId, 'dev-gov-b', 'sess-gov-b');
const worktreeA = join(repo, '.worktrees', 'dev-gov-a');
mkdirSync(join(worktreeA, 'src', 'gov'), { recursive: true });
writeFileSync(join(worktreeA, 'src', 'gov', 'a.txt'), 'a\n');
await call('brigade_update', { task_id: lockAId, patch: { notes: [{ kind: 'decision', one_line: 'port A fixture' }] } }, execA);
await runCommand('tier L1 impact-record tier');
await expectError('brigade_close', { task_id: lockAId, summary: 'close A' }, execA, 'E_IMPACT_REQUIRED');
await call(
  'brigade_post',
  { kind: 'impact', paths: ['src/gov/a.txt'], predicted_change: 'the sibling fixture file appears next to B' },
  execA,
);
const closedA = await call('brigade_close', { task_id: lockAId, summary: 'close A' }, execA);
assert.equal(closedA.status, 'merging');

// ── tier gate ───────────────────────────────────────────────────────────────
step('tier: L0 turns the assessment obligation off, L2 restores it');
await runCommand('tier L0 test downgrade');
assert.equal(loadPolicy(repo).tier, 'L0');
const tierPlan = await planOne({
  title: 'tier probe',
  intent: 'prove the obligation layer follows the policy tier',
  scope: { in: ['src/gov'], out: ['不改 docs/'] },
  owned_paths: { write: ['src/gov/c.txt'], read_only: ['docs/contracts/none.md'] },
  agent_target: 'dev-tier',
});
const tierId = tierPlan.created[0].task_id;
assert.ok(tierPlan.warnings.some((warning) => warning.code === 'W_TIER'));
await approve(tierId);
const tierExec = await claim(tierId, 'dev-tier', 'sess-tier');
const tierDenied = evaluateWrite(
  { agent: tierExec.agent, name: 'write', arguments: { file_path: join(repo, '.worktrees', 'dev-tier', 'src', 'gov', 'c.txt') } },
  { mainRoot: repo },
);
assert.equal(tierDenied, undefined, 'L0 must not demand an assessment');
await runCommand('tier L2 restore');
assert.equal(loadPolicy(repo).tier, 'L2');
const tierDenied2 = evaluateWrite(
  { agent: tierExec.agent, name: 'write', arguments: { file_path: join(repo, '.worktrees', 'dev-tier', 'src', 'gov', 'c.txt') } },
  { mainRoot: repo },
);
assert.ok(String(tierDenied2).includes('E_ASSESSMENT_REQUIRED'), String(tierDenied2));

// ── temp grant ──────────────────────────────────────────────────────────────
step('grant: a human temporary grant widens the boundary without widening assess');
await runCommand('grant ' + tierId + ' src/other 1');
const granted = evaluateWrite(
  { agent: tierExec.agent, name: 'write', arguments: { file_path: join(repo, '.worktrees', 'dev-tier', 'src', 'other', 'x.js') } },
  { mainRoot: repo },
);
assert.equal(granted, undefined, String(granted));
const outsideGrant = evaluateWrite(
  { agent: tierExec.agent, name: 'write', arguments: { file_path: join(repo, '.worktrees', 'dev-tier', 'src', 'other2', 'x.js') } },
  { mainRoot: repo },
);
assert.ok(String(outsideGrant).includes('E_OUT_OF_DOMAIN'), String(outsideGrant));

// ── E_STEP_TOO_BIG ──────────────────────────────────────────────────────────
step('size: a >3-file checkpoint is refused, patched, and the worktree reset');
const manyPlan = await planOne({
  title: 'too many files',
  intent: 'prove the cumulative file threshold stops the checkpoint before commit',
  scope: { in: ['src/many'], out: ['不改 docs/'] },
  owned_paths: { write: ['src/many'], read_only_none_reason: 'fixture' },
  agent_target: 'dev-many',
});
const manyId = manyPlan.created[0].task_id;
await approve(manyId);
const manyExec = await claim(manyId, 'dev-many', 'sess-many');
const manyWt = join(repo, '.worktrees', 'dev-many');
mkdirSync(join(manyWt, 'src', 'many'), { recursive: true });
for (const name of ['a', 'b', 'c', 'd']) writeFileSync(join(manyWt, 'src', 'many', name + '.txt'), name + '\n');
await call('brigade_update', { task_id: manyId, patch: { notes: [{ kind: 'decision', one_line: 'size fixture' }] } }, manyExec);
const tooBig = await tools.get('brigade_close').execute({ task_id: manyId, summary: 'too big' }, manyExec);
assert.equal(tooBig.ok, false);
assert.equal(tooBig.code, 'E_STEP_TOO_BIG');
assert.ok(tooBig.patch_ref && readFileSync(tooBig.patch_ref, 'utf8').includes('src/many/a.txt'), String(tooBig.patch_ref));
assert.equal(loadRegistry(repo).get(manyId).node_head, null, 'nothing was committed');

step('size: a declared max_files is the plan-time ceiling, the default stays three');
const fourDecl = await planOne({
  title: 'four declared files',
  intent: 'prove max_files participates in the plan-time ceiling instead of being read only at close',
  scope: { in: ['src/four'], out: ['不改 docs/'] },
  owned_paths: { write: ['src/four/a.txt', 'src/four/b.txt', 'src/four/c.txt', 'src/four/d.txt'], read_only_none_reason: 'fixture' },
  max_files: 4,
  agent_target: 'dev-four',
});
assert.equal(loadRegistry(repo).get(fourDecl.created[0].task_id).max_files, 4, 'the declaration is accepted');
const fourDefault = await expectError('brigade_plan', {
  mode: 'direct',
  nodes: [{
    title: 'four default files',
    intent: 'prove the undeclared ceiling is still three files',
    scope: { in: ['src/four'], out: ['不改 docs/'] },
    owned_paths: { write: ['src/four/a.txt', 'src/four/b.txt', 'src/four/c.txt', 'src/four/e.txt'], read_only_none_reason: 'fixture' },
    accept: [accepted],
  }],
}, root, 'E_STEP_TOO_BIG');
assert.match(fourDefault.message, /\(limit 3\)/);

// ── F-stall ──────────────────────────────────────────────────────────────────
step('stall: three identical evidence rounds block the node with F-stall');
for (let round = 0; round < 3; round += 1) {
  if (round === 1) {
    await call('brigade_update', { task_id: manyId, patch: { notes: [{ kind: 'decision', one_line: 'another note must not reset the stall counter' }] } }, manyExec);
  }
  const result = await tools.get('brigade_evidence').execute({ task_id: manyId }, manyExec);
  if (round < 2) assert.equal(result.ok, true, JSON.stringify(result));
  else {
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, 'E_NO_PROGRESS');
  }
}
const stalledNode = loadRegistry(repo).get(manyId);
assert.equal(stalledNode.status, 'blocked');
assert.equal(stalledNode.blocked_reason, 'F-stall');

// ── abandon (and lossless JSON) ─────────────────────────────────────────────
step('abandon: a fast node with no commit is retired and its worktree removed');
const abandonPlan = await planOne({
  title: 'abandon probe',
  intent: 'prove abandon retires a fast candidate without a commit',
  scope: { in: ['src/abandon'], out: ['不改 docs/'] },
  owned_paths: { write: ['src/abandon'], read_only_none_reason: 'fixture' },
  flow: 'fast',
  agent_target: 'dev-abandon',
});
const abandonId = abandonPlan.created[0].task_id;
await approve(abandonId);
await claim(abandonId, 'dev-abandon', 'sess-abandon');
const abandoned = await call('brigade_update', { task_id: abandonId, patch: { status: 'abandoned' } }, root);
assert.equal(abandoned.status, 'abandoned');
assert.deepEqual(JSON.parse(JSON.stringify(abandoned)), abandoned, 'tool result must be lossless JSON (no undefined fields)');
const abandonedNode = loadRegistry(repo).get(abandonId);
const abandonedPath = join(repo, abandonedNode.isolation.path);
assert.equal(existsSync(abandonedPath), false, 'the ephemeral worktree is removed');
assert.equal(loadRegistry(repo).get(abandonId).status, 'abandoned');

// ── handoff of a dead owner ──────────────────────────────────────────────────
step('handoff: a blocked node owned by a gone session is re-armed, not lost forever');
const stalledBefore = loadRegistry(repo).get(manyId);
assert.equal(stalledBefore.status, 'blocked');
const refused = await tools
  .get('brigade_claim')
  .execute({ task_id: manyId, reserve_only: true, agent_target: 'dev-many' }, root);
assert.equal(refused.ok, false, JSON.stringify(refused));
assert.equal(refused.code, 'E_SESSION_RECOVERY_REQUIRED');
const handed = await call(
  'brigade_claim',
  { task_id: manyId, reserve_only: true, agent_target: 'dev-many', handoff: true },
  root,
);
assert.equal(handed.handoff?.from_session, 'sess-many', JSON.stringify(handed.handoff));
assert.equal(loadRegistry(repo).get(manyId).status, 'ready', 'handoff re-arms the node');
assert.equal(loadRegistry(repo).get(manyId).root_session_id, 'sess-root', 'handoff transfers the workflow root');
assert.ok(existsSync(manyWt), 'handoff preserves the existing worktree');
const handoffExec = child('sess-many-2');
await call(
  'brigade_claim',
  {
    task_id: manyId,
    reserve_token: handed.reserve_token,
    understanding: { goal: 'continue the fixture work after the owning session vanished', not_do: '不碰 docs/ 目录', done: [{ id: 'AC-1', expect: 'exit 0' }] },
  },
  handoffExec,
);
assert.equal(loadRegistry(repo).get(manyId).status, 'doing');
assert.ok(
  (loadRegistry(repo).get(manyId).notes ?? []).some((note) => /handoff/.test(note.one_line)),
  'the handoff is recorded as a note',
);

// ── main-tree edits are diagnosed, not just "nothing changed" ───────────────
step('adoption: edits stranded in the main tree are named with the migration steps');
const strandedPlan = await planOne({
  title: 'stranded in main',
  intent: 'prove the host names main-tree edits instead of returning a bare empty checkpoint',
  scope: { in: ['src/stranded'], out: ['不改 docs/'] },
  owned_paths: { write: ['src/stranded'], read_only_none_reason: 'fixture' },
  flow: 'fast',
  agent_target: 'dev-stranded',
});
const strandedId = strandedPlan.created[0].task_id;
await approve(strandedId);
const strandedExec = await claim(strandedId, 'dev-stranded', 'sess-stranded');
mkdirSync(join(repo, 'src', 'stranded'), { recursive: true });
writeFileSync(join(repo, 'src', 'stranded', 'x.txt'), 'written in the wrong tree\n');
await call('brigade_update', { task_id: strandedId, patch: { notes: [{ kind: 'trap', one_line: 'edited main by mistake' }] } }, strandedExec);
const strandedClose = await tools.get('brigade_close').execute({ task_id: strandedId, summary: 'stranded' }, strandedExec);
assert.equal(strandedClose.ok, false, JSON.stringify(strandedClose));
assert.equal(strandedClose.code, 'E_NO_NEW_CHANGES');
assert.deepEqual(strandedClose.main_tree_changes, ['src/stranded/x.txt'], JSON.stringify(strandedClose.main_tree_changes));
assert.match(String(strandedClose.fix), /MAIN tree/, String(strandedClose.fix));
assert.match(String(strandedClose.fix), /main\.patch/, String(strandedClose.fix));
rmSync(join(repo, 'src', 'stranded'), { recursive: true, force: true });

// ── loaded-code identity ────────────────────────────────────────────────────
step('runtime: the loaded entry is identifiable even under a junction mount');
const identity = runtimeIdentity();
assert.match(identity.version, /^\d+\.\d+\.\d+$/, JSON.stringify(identity));
assert.match(String(identity.entry_sha256), /^[0-9a-f]{12}$/, JSON.stringify(identity));
const providers = await call('brigade_query', { view: 'providers' }, root);
assert.equal(providers.runtime?.version, identity.version);
assert.equal(providers.runtime?.entry_sha256, identity.entry_sha256);
const doctorText = await runCommand('doctor');
assert.match(doctorText, new RegExp(`plugin=dsh-brigade@${identity.version.replaceAll('.', '\\.')}`), doctorText);

step('ignored: a write domain under .gitignore is warned and cannot become a commit');
const ignoredPlan = await planOne({
  title: 'ignored deliverable',
  intent: 'write evidence into an ignored directory and see the host refuse the checkpoint',
  scope: { in: ['ignored'], out: ['不改 docs/'] },
  owned_paths: { write: ['ignored/note.txt'], read_only_none_reason: 'fixture' },
  flow: 'fast',
  agent_target: 'dev-ignored',
});
assert.ok(ignoredPlan.warnings.some((warning) => warning.code === 'W_IGNORED_WRITE'), JSON.stringify(ignoredPlan.warnings));
const ignoredId = ignoredPlan.created[0].task_id;
const ignoredExec = await claim(ignoredId, 'dev-ignored', 'sess-ignored');
const ignoredWt = join(repo, loadRegistry(repo).get(ignoredId).isolation.path);
mkdirSync(join(ignoredWt, 'ignored'), { recursive: true });
writeFileSync(join(ignoredWt, 'ignored', 'note.txt'), 'evidence only\n');
await call('brigade_update', { task_id: ignoredId, patch: { notes: [{ kind: 'trap', one_line: 'only ignored files changed' }] } }, ignoredExec);
const ignoredClose = await tools.get('brigade_close').execute({ task_id: ignoredId, summary: 'ignored only' }, ignoredExec);
assert.equal(ignoredClose.ok, false, JSON.stringify(ignoredClose));
assert.equal(ignoredClose.code, 'E_NO_NEW_CHANGES');
assert.match(String(ignoredClose.fix), /ignored/, JSON.stringify(ignoredClose));

// ── intent archive ──────────────────────────────────────────────────────────
step('operations: finished intents leave operations/ and are archived as derived');
const pendingOps = loadOperations(repo).filter((op) => op.phase !== 'completed');
assert.equal(pendingOps.length, 0, JSON.stringify(pendingOps.map((op) => op.op_id)));
assert.ok(existsSync(join(repo, 'brigade', '.derived', 'operations-done')), 'completed intents are archived');

// ── metrics ─────────────────────────────────────────────────────────────────
step('metrics: the M-* snapshot is produced from the registry');
await call('brigade_post', { kind: 'board', topic: 'gov-notice', board_kind: 'notice', body: 'one line about the fixture', refs: ['src/gov'] }, root);
await runCommand('resolve 1 smoke');
mkdirSync(join(repo, 'brigade', 'inbox', 'root__to__sess-many'), { recursive: true });
writeFileSync(join(repo, 'brigade', 'inbox', 'root__to__sess-many', 'request.ack.json'), '{"by":"human"}\n');
const metrics = await runCommand('metrics');
assert.match(metrics, /M-success/);
assert.match(metrics, /M-reuse/);
assert.match(metrics, /M-consumed/);
assert.match(metrics, /M-consumed=\d+\/\d+\/\d+\/1\/\d+ \(delivered\/presented\/read\/acked\/resolved\)/);
assert.match(metrics, /tier=L2/);

// ── container auto-done ─────────────────────────────────────────────────────
step('cascade: a container becomes done when every child is done');
const container = await call(
  'brigade_plan',
  {
    mode: 'expand',
    nodes: [
      {
        task_id: 'T-901',
        title: 'container',
        intent: 'container that completes when both children are done',
        scope: { in: ['src/gov'], out: [] },
        owned_paths: { write: ['src/gov'], read_only_none_reason: 'fixture container' },
        kind: 'container',
        level: 3,
      },
      {
        task_id: 'T-901.1',
        parent_id: 'T-901',
        title: 'child one',
        intent: 'first child of the container fixture',
        scope: { in: ['src/gov'], out: ['不改 docs/'] },
        owned_paths: { write: ['src/gov/one.txt'], read_only_none_reason: 'fixture' },
        accept: [accepted],
        flow: 'fast',
      },
      {
        task_id: 'T-901.2',
        parent_id: 'T-901',
        title: 'child two',
        intent: 'second child of the container fixture',
        scope: { in: ['src/gov'], out: ['不改 docs/'] },
        owned_paths: { write: ['src/gov/two.txt'], read_only_none_reason: 'fixture' },
        accept: [accepted],
        flow: 'fast',
      },
    ],
  },
  root,
);
assert.equal(container.blocked.length, 0, JSON.stringify(container.blocked));
assert.deepEqual(
  [...(loadRegistry(repo).get('T-901').children ?? [])].sort(),
  ['T-901.1', 'T-901.2'],
  'a batch plan must retain every child on the parent, not just the last one',
);
for (const id of ['T-901.1', 'T-901.2']) {
  const node = loadRegistry(repo).get(id);
  saveNode(repo, { ...node, status: 'done', node_base: 'x', node_head: 'y' });
}
const parent = loadRegistry(repo).get('T-901');
await call('brigade_update', { task_id: 'T-901', patch: { notes: [{ kind: 'decision', one_line: 'cascade trigger' }] } }, root);
assert.equal(loadRegistry(repo).get('T-901').status, 'done', JSON.stringify(parent.status));

// Same-length ids sort the parent after its children when compared as strings.
step('cascade: a batch with same-length parent/child ids keeps every child on the parent');
const sameLength = await call(
  'brigade_plan',
  {
    mode: 'expand',
    nodes: [
      {
        task_id: 'T-929',
        title: 'same-length parent',
        intent: 'container whose id sorts after its children',
        scope: { in: ['src/gov'], out: [] },
        owned_paths: { write: ['src/gov'], read_only_none_reason: 'fixture container' },
        kind: 'container',
        level: 3,
      },
      {
        task_id: 'T-927',
        parent_id: 'T-929',
        title: 'same-length child one',
        intent: 'child saved before the parent at the same id length',
        scope: { in: ['src/gov'], out: ['不改 docs/'] },
        owned_paths: { write: ['src/gov/same-1.txt'], read_only_none_reason: 'fixture' },
        accept: [accepted],
        flow: 'fast',
      },
      {
        task_id: 'T-928',
        parent_id: 'T-929',
        title: 'same-length child two',
        intent: 'second child saved before the parent at the same id length',
        scope: { in: ['src/gov'], out: ['不改 docs/'] },
        owned_paths: { write: ['src/gov/same-2.txt'], read_only_none_reason: 'fixture' },
        accept: [accepted],
        flow: 'fast',
      },
    ],
  },
  root,
);
assert.equal(sameLength.blocked.length, 0, JSON.stringify(sameLength.blocked));
assert.deepEqual(
  [...(loadRegistry(repo).get('T-929').children ?? [])].sort(),
  ['T-927', 'T-928'],
  'persisting parents before children must not depend on id length',
);

// A wait-for ring is a deadlock, not slow work: the edge that closes it is refused.
writeInbox(repo, { from: 'dev-600', to: 'root', task_id: 'T-900', kind: 'request', body: 'need a grant' });
assert.throws(
  () => writeInbox(repo, { from: 'root', to: 'dev-600', task_id: 'T-900', kind: 'request', body: 'need an ack' }),
  (error) => error.code === 'E_WAIT_CYCLE' && error.cycle.join(' -> ') === 'dev-600 -> root',
  'the reverse request closes a wait-for ring and must be refused',
);
const ringDir = join(repo, 'brigade', 'inbox', 'root__to__dev-600');
mkdirSync(ringDir, { recursive: true });
writeFileSync(join(ringDir, 'ring.md'), '---\nfrom: root\nto: dev-600\ncreated_at: 2026-12-09T00:00:00.000Z\ntask_id: T-900\nkind: request\n---\nring fixture\n');
const doctorWait = await runCommand('doctor');
assert.match(doctorWait, /wait-for=cycle dev-600 -> root/, doctorWait);
steps.push('wait-for ring refused at write; doctor names the standing cycle');

console.log(`\nGOVERNANCE OK — ${steps.length} phases; repo ${repo}`);
