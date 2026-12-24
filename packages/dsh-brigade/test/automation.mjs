/**
 * Automation-lease checks: a human enables a bounded machine-approval window;
 * plans inside it auto-approve, everything outside stays human-gated, main-
 * branch writes need `--merge`, and revoking or leaving the lease returns the
 * node to `E_APPROVAL_REQUIRED`.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

import { planTools } from '../lib/tools-plan.js';
import { workTools } from '../lib/tools-work.js';
import { mergeTools } from '../lib/tools-merge.js';
import { postTools } from '../lib/tools-post.js';
import { installCommands } from '../lib/commands.js';
import { describeAutomation } from '../lib/automation.js';
import { loadPolicy, loadRegistry } from '../lib/store.js';

const repo = mkdtempSync(join(tmpdir(), 'brigade-automation-'));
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
git('config', 'user.name', 'brigade automation test');
writeFileSync(join(repo, 'README.md'), '# automation fixture\n');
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
  call('brigade_plan', { mode: 'direct', nodes: [{ accept: [accepted], flow: 'fast', scope: { in: ['src'], out: ['不改 docs/'] }, ...fields }] }, root);
const findWarning = (result, code) => result.warnings?.find?.((warning) => warning.code === code);

function autoPlan(fields) {
  return planOne({ owned_paths: { write: ['src/auto/a.txt'], read_only_none_reason: 'flexible' }, max_files: 1, agent_target: 'dev-auto', ...fields });
}
function bindAndWrite(id, exec) {
  const node = loadRegistry(repo).get(id);
  const worktree = join(repo, node.isolation.path);
  const target = node.owned_paths.write[0];
  mkdirSync(join(worktree, target.includes('/') ? target.slice(0, target.lastIndexOf('/')) : '.'), { recursive: true });
  writeFileSync(join(worktree, target), 'fixture\n');
}
async function reserveBind(id, agent, sessionId) {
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
  await call('brigade_update', { task_id: id, patch: { notes: [{ kind: 'decision', one_line: 'automation fixture note' }] } }, exec);
  return exec;
}

step('no lease: a plan stays planned and claim refuses');
const human = await autoPlan({ title: 'human-only step', intent: 'write a fixture file without any lease' });
const humanId = human.created[0].task_id;
assert.equal(loadRegistry(repo).get(humanId).status, 'planned');
assert.ok(findWarning(human, 'W_APPROVAL_PENDING'), JSON.stringify(human.warnings));
const refused = await expectError('brigade_claim', { task_id: humanId, reserve_only: true, agent_target: 'dev-human' }, root, 'E_APPROVAL_REQUIRED');
assert.match(refused.fix, /automate on/, 'approval refusal mentions the bounded lease option');

step('lease on: an existing planned step stays human-gated unless --approve-planned is given');
const noAdoptText = await runCommand('automate on --hours 24 --paths src/auto --max-files 2 --prefix T-');
assert.match(noAdoptText, /stay human-gated/, noAdoptText);
assert.equal(loadRegistry(repo).get(humanId).status, 'planned');
assert.equal(loadRegistry(repo).get(humanId).approval ?? null, null);
await runCommand('automate off');

step('lease on: plans inside the lease auto-approve, and --approve-planned adopts an existing one');
const leaseText = await runCommand('automate on --hours 24 --merge --paths src/auto --max-files 2 --prefix T- --approve-planned');
assert.match(leaseText, /automation on G-/);
assert.match(leaseText, /existing planned: approved 1 inside the lease/, leaseText);
const adopted = loadRegistry(repo).get(humanId);
assert.equal(adopted.status, 'ready');
assert.equal(adopted.approval?.by, 'delegate');
assert.equal(loadPolicy(repo).automation?.allow_merge, true);
assert.match(describeAutomation(loadPolicy(repo).automation), /automation G-[0-9a-f]+/);
const auto = await autoPlan({ title: 'leased step', intent: 'write a fixture file inside the lease' });
const autoId = auto.created[0].task_id;
assert.ok(findWarning(auto, 'W_AUTO_APPROVED'), JSON.stringify(auto.warnings));
assert.equal(loadRegistry(repo).get(autoId).approval?.by, 'delegate');
const autoExec = await reserveBind(autoId, 'dev-auto', 'sess-auto');
bindAndWrite(autoId, autoExec);
const closed = await call('brigade_close', { task_id: autoId, summary: 'leased fast step' }, autoExec);
assert.equal(closed.status, 'done', JSON.stringify(closed));
assert.equal(loadRegistry(repo).get(autoId).status, 'done');

step('outside the lease: still human-gated (paths and max_files)');
const outside = await planOne({
  title: 'outside lease',
  intent: 'write a fixture file outside the leased paths',
  owned_paths: { write: ['src/other/b.txt'], read_only_none_reason: 'flexible' },
  agent_target: 'dev-outside',
});
assert.ok(findWarning(outside, 'W_APPROVAL_PENDING'), JSON.stringify(outside.warnings));
assert.match(String(findWarning(outside, 'W_APPROVAL_PENDING')?.reason), /outside lease paths/);
await expectError('brigade_claim', { task_id: outside.created[0].task_id, reserve_only: true, agent_target: 'dev-outside' }, root, 'E_APPROVAL_REQUIRED');
const tooMany = await planOne({
  title: 'too many files',
  intent: 'write three fixture files when the lease caps at two',
  owned_paths: { write: ['src/auto/1.txt', 'src/auto/2.txt', 'src/auto/3.txt'], read_only_none_reason: 'flexible' },
  max_files: 3,
  agent_target: 'dev-many',
});
assert.ok(findWarning(tooMany, 'W_APPROVAL_PENDING'), JSON.stringify(tooMany.warnings));
assert.match(String(findWarning(tooMany, 'W_APPROVAL_PENDING')?.reason), /max_files/);

step('revoke: a leased plan returns to human approval');
const leaked = await autoPlan({ title: 'revoked step', intent: 'write a fixture file whose lease is revoked' });
const offText = await runCommand('automate off');
assert.match(offText, /revoked/);
assert.equal(loadPolicy(repo).automation ?? null, null);
await expectError('brigade_claim', { task_id: leaked.created[0].task_id, reserve_only: true, agent_target: 'dev-revoked' }, root, 'E_APPROVAL_REQUIRED');

step('merge without --merge is refused; a human approval still merges');
await runCommand('automate on --hours 24 --paths src/merge --max-files 1');
const noMerge = await autoPlan({
  title: 'full step without merge right',
  intent: 'write a full-flow fixture file but keep main protected',
  owned_paths: { write: ['src/merge/m.txt'], read_only_none_reason: 'flexible' },
  flow: 'full',
  agent_target: 'dev-nomerge',
});
const noMergeId = noMerge.created[0].task_id;
const noMergeExec = await reserveBind(noMergeId, 'dev-nomerge', 'sess-nomerge');
bindAndWrite(noMergeId, noMergeExec);
await call('brigade_close', { task_id: noMergeId, summary: 'full checkpoint' }, noMergeExec);
await expectError('brigade_merge', { task_id: noMergeId }, root, 'E_AUTOMATION_DENIED');
await runCommand(`approve ${noMergeId}`);
const merged = await call('brigade_merge', { task_id: noMergeId }, root);
assert.equal(loadRegistry(repo).get(noMergeId).status, 'done', JSON.stringify(merged));

step('lease with --merge: unattended full publish');
await runCommand('automate on --hours 24 --merge --paths src/auto2 --max-files 1');
const fullAuto = await autoPlan({
  title: 'leased full step',
  intent: 'write a full-flow fixture file inside a merge-capable lease',
  owned_paths: { write: ['src/auto2/f.txt'], read_only_none_reason: 'flexible' },
  flow: 'full',
  agent_target: 'dev-full-auto',
});
const fullAutoId = fullAuto.created[0].task_id;
const fullExec = await reserveBind(fullAutoId, 'dev-full-auto', 'sess-full-auto');
bindWrite: {
  const node = loadRegistry(repo).get(fullAutoId);
  const worktree = join(repo, node.isolation.path);
  mkdirSync(join(worktree, 'src', 'auto2'), { recursive: true });
  writeFileSync(join(worktree, 'src', 'auto2', 'f.txt'), 'fixture\n');
}
await call('brigade_close', { task_id: fullAutoId, summary: 'leased full checkpoint' }, fullExec);
await call('brigade_merge', { task_id: fullAutoId }, root);
assert.equal(loadRegistry(repo).get(fullAutoId).status, 'done');

console.log(`AUTOMATION OK — ${steps.length} phases`);
