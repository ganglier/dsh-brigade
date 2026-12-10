/**
 * R0-4 fault-injection suite.
 *
 * Every crash below kills a real child process at a durable-operation boundary
 * (`brigade_FAULT`), then a fresh process runs recovery against the registry that
 * is actually on disk. Nothing is simulated in memory: the assertions read the
 * same files and Git state a later session would.
 *
 * Covered crash points:
 *   1. full claim, after the agent worktree was created
 *   2. checkpoint, after the commit but before the acceptance run / node state
 *   2b. checkpoint, after the commit but before the intent records its head
 *   3. full merge, after the integration candidate P was created
 *   4. full merge, after P was verified (prepared) but before publication
 *   5. fast publish, after the fast-forward but before `done`
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

import { planTools } from '../lib/tools-plan.js';
import { workTools } from '../lib/tools-work.js';
import { mergeTools } from '../lib/tools-merge.js';
import { postTools } from '../lib/tools-post.js';
import { installCommands } from '../lib/commands.js';
import { recoverOperations } from '../lib/recovery.js';
import { loadAgentLedger, loadOperations, loadRegistry } from '../lib/store.js';
import { beginOperation } from '../lib/coordinator.js';
import { headOf, isAncestor, revParse } from '../lib/git.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = join(HERE, 'runner.mjs');
const repo = mkdtempSync(join(tmpdir(), 'brigade-fault-'));
const phases = [];
const step = (name) => {
  phases.push(name);
  console.log(`• ${name}`);
};

function git(...args) {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

git('init', '-b', 'main');
git('config', 'user.email', 'brigade@example.test');
git('config', 'user.name', 'brigade fault test');
writeFileSync(join(repo, 'README.md'), '# fault fixture\n');
git('add', '-A');
git('commit', '-m', 'init');
mkdirSync(join(repo, 'src'), { recursive: true });

const config = { acTimeoutMs: 60_000 };
const resolveMainRoot = () => repo;
const rootExec = { agent: { id: 'sess-root', session: { header: { cwd: repo } } } };
const tools = new Map();
for (const definition of [
  ...planTools({ resolveMainRoot, config, host: { isSessionLive: () => false } }),
  ...(() => {
    const work = workTools({ resolveMainRoot, config });
    return [work.query, work.update, work.evidence, work.close];
  })(),
  ...mergeTools({ resolveMainRoot, config }),
  ...postTools({ resolveMainRoot }),
]) {
  tools.set(definition.name, definition);
}

async function call(name, args, exec = rootExec) {
  const result = await tools.get(name).execute(args, exec);
  if (result.ok === false) throw new Error(`${name}: ${result.code} ${result.message}`);
  return result;
}

/** Run one step in a child process, optionally dying at a fault point. */
function run(mode, taskId, fault) {
  const env = { ...process.env };
  delete env.brigade_FAULT;
  if (fault) env.brigade_FAULT = fault;
  const result = spawnSync(process.execPath, [RUNNER, repo, mode, taskId], { encoding: 'utf8', env, windowsHide: true });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function pending() {
  return loadOperations(repo).filter((op) => op.phase !== 'completed');
}

function recover() {
  return recoverOperations(repo);
}

function node(id) {
  return loadRegistry(repo).get(id);
}

// ── human approval through the real command handler ──────────────────────────
step('approve T-001 through /brigade (not by writing the registry)');
let command;
const fakeCtx = {
  effect: (factory) => {
    const dispose = factory();
    return typeof dispose === 'function' ? dispose : () => {};
  },
  inject: (_names, factory) => factory(fakeCtx),
  commands: {
    register: (definition) => {
      command = definition;
      return () => {};
    },
  },
};
installCommands(fakeCtx, resolveMainRoot);
assert.ok(command, 'the /brigade command registered');

const fullPlan = await call(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: 'fault full step',
        intent: 'exercise the full flow under crash injection at every durable boundary',
        scope: { in: ['src'], out: ['不要修改 docs/'] },
        owned_paths: { write: ['src'], read_only_none_reason: 'fixture has no upstream assumption' },
        accept: [{ id: 'AC-1', cmd: 'node -e "process.exit(0)"', expect: 'exit 0' }],
        flow: 'full',
        agent_target: 'dev-fault',
      },
    ],
  },
  rootExec,
);
const fullId = fullPlan.created[0].task_id;
assert.equal(node(fullId).status, 'planned');
const approval = await command.handler({ rawInput: `approve ${fullId}`, agent: rootExec.agent });
assert.equal(approval.kind, 'success', approval.text);
assert.equal(node(fullId).status, 'ready');
assert.equal(node(fullId).approval.by, 'human');

// ── fault 1: claim crashes right after the worktree exists ───────────────────
step('fault: claim crashes after worktree creation');
const reserved = await call('brigade_claim', { task_id: fullId, reserve_only: true, agent_target: 'dev-fault' }, rootExec);
const crash1 = run('claim', fullId, 'claim-worktree-after-create');
assert.equal(crash1.code, 97, crash1.stderr);
assert.equal(pending().length, 1);
assert.equal(pending()[0].kind, 'full-claim');
assert.ok(existsSync(join(repo, reserved.isolation.path)), 'worktree survived the crash');
const rec1 = recover();
assert.equal(rec1.unresolved.length, 0, JSON.stringify(rec1.unresolved));
assert.equal(rec1.recovered[0].kind, 'full-claim');
assert.equal(pending().length, 0);
assert.equal(node(fullId).status, 'ready', 'claim recovery never binds a session by itself');

// The human command is the documented escape hatch and must not be blocked by
// the very operation it is meant to resolve.
step('fault: /brigade recover runs while an operation is pending');
const cmdPlan = await call(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: 'recover through the command',
        intent: 'a second node so the command-level recovery is exercised on a fresh crash',
        scope: { in: ['lib'], out: ['不要修改 docs/'] },
        owned_paths: { write: ['lib'], read_only_none_reason: 'fixture has no upstream assumption' },
        accept: [{ id: 'AC-1', cmd: 'node -e "process.exit(0)"', expect: 'exit 0' }],
        flow: 'full',
        agent_target: 'dev-cmd',
      },
    ],
  },
  rootExec,
);
const cmdId = cmdPlan.created[0]?.task_id;
if (!cmdId) throw new Error(`plan failed: ${JSON.stringify(cmdPlan)}`);
await command.handler({ rawInput: `approve ${cmdId}`, agent: rootExec.agent });
await call('brigade_claim', { task_id: cmdId, reserve_only: true, agent_target: 'dev-cmd' }, rootExec);
const crashCmd = run('claim', cmdId, 'claim-worktree-after-create');
assert.equal(crashCmd.code, 97, crashCmd.stderr);
assert.equal(pending().length, 1, 'the crash left an intent');
const recCmd = await command.handler({ rawInput: 'recover', agent: rootExec.agent });
assert.equal(recCmd.kind, 'success', recCmd.text);
assert.ok(recCmd.text.includes('✓'), recCmd.text);
assert.equal(pending().length, 0);

// ── happy claim, then fault 2: crash inside checkpoint after the commit ──────
step('fault: checkpoint crashes after commit, before acceptance');
const claimOk = run('claim', fullId);
assert.equal(claimOk.code, 0, claimOk.stderr);
assert.equal(node(fullId).status, 'doing');
assert.equal(node(fullId).assigned_agent.session_id, 'sess-child');
assert.equal(run('write', fullId).code, 0);
assert.equal(run('note', fullId).code, 0);
const crash2 = run('close', fullId, 'close-after-commit');
assert.equal(crash2.code, 97, crash2.stderr);
assert.equal(node(fullId).node_head, null, 'the crash left node_head unrecorded');
assert.equal(pending()[0].kind, 'checkpoint');
const branchHead = revParse(repo, node(fullId).isolation.branch);
assert.equal(pending()[0].publish_head, branchHead, 'the intent records the real commit');
const rec2 = recover();
assert.equal(rec2.unresolved.length, 0, JSON.stringify(rec2.unresolved));
assert.equal(node(fullId).node_head, branchHead, 'recovery adopted the proven checkpoint commit');
assert.equal(node(fullId).status, 'doing', 'a checkpoint recovery may not promote the node');
assert.equal(pending().length, 0);

step('reverify the adopted checkpoint, then reach merging');
const reverified = run('reverify', fullId);
assert.equal(reverified.code, 0, reverified.stderr);
assert.equal(node(fullId).status, 'merging');

// ── fault 3: crash after the integration candidate exists ────────────────────
step('fault: full merge crashes after candidate P, before verification');
const crash3 = run('merge', fullId, 'merge-after-candidate');
assert.equal(crash3.code, 97, crash3.stderr);
assert.equal(pending()[0].kind, 'full-integration');
assert.equal(pending()[0].phase, 'candidate-merged');
const candidate = pending()[0].candidate;
assert.ok(candidate && isAncestor(repo, candidate, revParse(repo, 'HEAD')) === false, 'candidate is not published');
const candidateOpId = pending()[0].op_id;
const rec3 = recover();
assert.equal(rec3.unresolved.length, 0, JSON.stringify(rec3.unresolved));
assert.equal(node(fullId).status, 'merging', 'an unverified candidate never marks the node done');
assert.equal(pending().length, 0);
assert.equal(existsSync(join(repo, '.worktrees', '.integration', candidateOpId)), false, "only this operation's temporary worktree is removed");

// ── fault 4: crash after P verified (prepared), before the fast-forward ──────
step('fault: full merge crashes after P is verified/prepared');
const crash4 = run('merge', fullId, 'merge-after-prepared');
assert.equal(crash4.code, 97, crash4.stderr);
const preparedOp = pending()[0];
assert.equal(preparedOp.phase, 'prepared');
const preparedP = preparedOp.publish_head;
assert.equal(node(fullId).status, 'merging');
assert.equal(isAncestor(repo, preparedP, revParse(repo, 'HEAD')), false, 'main did not move');
const rec4 = recover();
assert.equal(rec4.unresolved.length, 0, JSON.stringify(rec4.unresolved));
assert.equal(node(fullId).status, 'done', 'prepared candidate was published and the node marked done');
assert.ok(isAncestor(repo, preparedP, revParse(repo, 'HEAD')), 'P is on main');
const mergeEvidence = (node(fullId).evidence ?? []).filter((item) => item.phase === 'merge' && item.commit === preparedP);
assert.ok(mergeEvidence.length > 0 && mergeEvidence.every((item) => item.passed), 'merge evidence for P is current and green');
assert.equal(pending().length, 0);

// ── fault 5: fast publish crashes after the fast-forward ─────────────────────
step('fault: fast publish crashes after ff, before done');
const fastPlan = await call(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: 'fault fast step',
        intent: 'exercise the fast publish durable-intent boundary',
        scope: { in: ['src'], out: ['不改 docs/'] },
        owned_paths: { write: ['src/fault-fast.txt'], read_only_none_reason: 'fixture has no upstream assumption' },
        accept: [{ id: 'AC-1', cmd: 'node -e "process.exit(0)"', expect: 'exit 0' }],
        flow: 'fast',
        agent_target: 'dev-fast',
      },
    ],
  },
  rootExec,
);
const fastId = fastPlan.created[0].task_id;
await command.handler({ rawInput: 'approve --all', agent: rootExec.agent });
await call('brigade_claim', { task_id: fastId, reserve_only: true, agent_target: 'dev-fast' }, rootExec);
const fastClaim = run('claim', fastId);
assert.equal(fastClaim.code, 0, fastClaim.stderr);
const fastWrite = run('fast-write', fastId);
assert.equal(fastWrite.code, 0, fastWrite.stderr);
const fastNote = run('note', fastId);
assert.equal(fastNote.code, 0, fastNote.stderr);
const crash5 = run('close', fastId, 'fast-after-publish');
assert.equal(crash5.code, 97, crash5.stderr);
assert.equal(node(fastId).status, 'doing', 'the crash happened before done was written');
assert.equal(pending()[0].kind, 'fast-publish');
assert.equal(pending()[0].phase, 'published');
const rec5 = recover();
assert.equal(rec5.unresolved.length, 0, JSON.stringify(rec5.unresolved));
assert.equal(node(fastId).status, 'done');
assert.equal(pending().length, 0);
assert.ok(existsSync(join(repo, 'src', 'fault-fast.txt')), 'the fast candidate is in the main tree');

// ── fault 4b: crash after the commit but before the intent records it ────────
// This is the T-400 gap: `publish_head` was never written, so recovery used to
// strand the node ("no matching commit can be proven"). The patch id, recorded
// before the commit, must prove it instead.
step('fault: checkpoint commit is never recorded on the intent');
const unrecordedPlan = await call(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: 'fault unrecorded step',
        intent: 'a durable commit whose intent never learned its own head',
        scope: { in: ['unrecorded'], out: ['不要修改 docs/'] },
        owned_paths: { write: ['unrecorded'], read_only_none_reason: 'fixture has no upstream assumption' },
        accept: [{ id: 'AC-1', cmd: 'node -e "process.exit(0)"', expect: 'exit 0' }],
        flow: 'full',
        agent_target: 'dev-unrecorded',
      },
    ],
  },
  rootExec,
);
const unrecordedId = unrecordedPlan.created[0].task_id;
const unrecordedApproval = await command.handler({ rawInput: `approve ${unrecordedId}`, agent: rootExec.agent });
assert.equal(unrecordedApproval.kind, 'success', unrecordedApproval.text);
await call('brigade_claim', { task_id: unrecordedId, reserve_only: true, agent_target: 'dev-unrecorded' }, rootExec);
assert.equal(run('claim', unrecordedId).code, 0);
assert.equal(run('write-unrecorded', unrecordedId).code, 0);
assert.equal(run('note', unrecordedId).code, 0);
const crash4b = run('close', unrecordedId, 'close-commit-unrecorded');
assert.equal(crash4b.code, 97, crash4b.stderr);
assert.equal(node(unrecordedId).node_head, null, 'the crash left node_head unrecorded');
assert.equal(pending()[0].kind, 'checkpoint');
assert.equal(pending()[0].publish_head, undefined, 'the intent never learned its commit');
assert.ok(pending()[0].patch_id, 'the intent carries the patch id recorded before the commit');
const rec4b = recover();
assert.equal(rec4b.unresolved.length, 0, JSON.stringify(rec4b.unresolved));
assert.equal(rec4b.recovered[0].kind, 'checkpoint');
const unrecordedHead = revParse(repo, node(unrecordedId).isolation.branch);
assert.equal(node(unrecordedId).node_head, unrecordedHead, 'recovery proved the commit by patch-id');
assert.equal(node(unrecordedId).status, 'doing');
assert.equal(pending().length, 0);

// ── abandon: the human escape hatch retires a stuck node ─────────────────────
step('abandon: a stuck node is retired, its intent failed, its worktree removed');
const abandonPlan = await call(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: 'abandon me',
        intent: 'a node whose crash leaves a pending intent that only a human may retire',
        scope: { in: ['tests'], out: ['不要修改 docs/'] },
        owned_paths: { write: ['tests'], read_only_none_reason: 'fixture has no upstream assumption' },
        accept: [{ id: 'AC-1', cmd: 'node -e "process.exit(0)"', expect: 'exit 0' }],
        flow: 'full',
        agent_target: 'dev-abandon',
      },
    ],
  },
  rootExec,
);
const abandonId = abandonPlan.created[0].task_id;
// A crashed claim leaves a pending intent and the node still planned/doing.
beginOperation(repo, {
  kind: 'full-claim',
  task_id: abandonId,
  agent: 'dev-abandon',
  agent_slug: 'dev-abandon',
  path: '.worktrees/dev-abandon',
  ref: 'brigade/agent/dev-abandon',
  phase: 'prepared',
});
assert.equal(pending().length, 1, 'the intent is pending');
const abandonedCmd = await command.handler({ rawInput: `abandon ${abandonId}`, agent: rootExec.agent });
assert.equal(abandonedCmd.kind, 'success', abandonedCmd.text);
assert.equal(node(abandonId).status, 'abandoned');
assert.equal(pending().length, 0, 'abandon failed the stuck intent');
assert.equal(node(abandonId).isolation, null, 'isolation plan is cleared');

// ── negative: ancestry alone must not finish an unproven operation ───────────
step('negative: a fast-publish intent whose node_head does not match is refused');
beginOperation(repo, {
  kind: 'fast-publish',
  task_id: fullId,
  base: headOf(repo),
  publish_head: headOf(repo),
  phase: 'published',
});
const negative = recover();
assert.equal(negative.unresolved.length, 1, 'mismatched identity must stay pending');
assert.match(negative.unresolved[0].reason, /no longer match|no current all-green close evidence/);
assert.equal(pending().length, 1, 'the bogus intent stays pending and keeps mutations refused');

console.log(`\nFAULT SUITE OK — ${phases.length} phases; repo ${repo}`);
