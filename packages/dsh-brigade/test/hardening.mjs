/**
 * Hardening regression suite for the post-review fixes:
 *  1. non-ASCII paths survive close/merge (git core.quotePath);
 *  2. reserve recomputes affinity and reuses the host-ranked agent;
 *  3. judge-based acceptance checks count bytes the shell cannot;
 *  4. a `rework` review veto blocks close and merge until a pass lands;
 *  5. the write guard can be switched off for a deployment.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

import { planTools } from '../lib/tools-plan.js';
import { workTools } from '../lib/tools-work.js';
import { mergeTools } from '../lib/tools-merge.js';
import { postTools } from '../lib/tools-post.js';
import { installCommands } from '../lib/commands.js';
import { evaluateWrite, installGuard } from '../lib/guard.js';
import { childShellDenial, shellWriteTargets } from '../lib/guard.js';
import { brigadePaths, loadRegistry, saveNode } from '../lib/store.js';
import { protocolFull, protocolSection, unboundSection } from '../lib/inject.js';
import { createBoardEntry, freezeFor, listBoard } from '../lib/comms.js';

const repo = mkdtempSync(join(tmpdir(), 'brigade-hardening-'));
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
git('config', 'user.name', 'brigade hardening test');
writeFileSync(join(repo, 'README.md'), '# hardening fixture\n');
git('add', '-A');
git('commit', '-m', 'init');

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
  if (result.ok === false) throw new Error(`${name}: ${result.code} ${result.message} ${result.fix}`);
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
const approveAll = () => command.handler({ rawInput: 'approve --all', agent: root.agent });
const claim = async (id, agent, sessionId) => {
  const current = loadRegistry(repo).get(id);
  if (current?.status === 'planned' && current.approval?.by !== 'human') await approveAll();
  const reserved = await call('brigade_claim', { task_id: id, reserve_only: true, agent_target: agent }, root);
  assert.equal('context_spec' in reserved, false, 'reserve replies are compact by default');
  const exec = child(sessionId);
  await call(
    'brigade_claim',
    {
      task_id: id,
      reserve_token: reserved.reserve_token,
      understanding: { goal: `complete ${id} without crossing the declared boundary`, not_do: '不动 README.md 与只读区域', done: [{ id: 'AC-1', expect: 'exit 0' }] },
    },
    exec,
  );
  return { exec, reserved };
};
const accepted = { id: 'AC-1', cmd: 'node -e "process.exit(0)"', expect: 'exit 0' };
const planOne = (fields) =>
  call('brigade_plan', { mode: 'direct', nodes: [{ accept: [accepted], flow: 'full', ...fields }] }, root);

// ── 1. non-ASCII paths survive close + merge ────────────────────────────────
step('utf8: a Chinese deliverable path passes close, merge and the domain check');
const cn = await planOne({
  title: '中文交付物',
  intent: 'write a Chinese-named deliverable and publish it through the full merge path',
  scope: { in: ['src/中文'], out: ['不改 README.md'] },
  owned_paths: { write: ['src/中文'], read_only: ['README.md'] },
  agent_target: 'dev-cn',
  affinity_key: 'src/中文',
});
const cnId = cn.created[0].task_id;
await approveAll();
const cnExec = (await claim(cnId, 'dev-cn', 'sess-cn')).exec;
const cnWt = join(repo, '.worktrees', 'dev-cn');
mkdirSync(join(cnWt, 'src', '中文'), { recursive: true });
writeFileSync(join(cnWt, 'src', '中文', '说明.md'), '# 中文说明\n\n内容。\n');
await call('brigade_update', { task_id: cnId, patch: { notes: [{ kind: 'decision', one_line: '中文路径 fixture' }] } }, cnExec);
const cnClosed = await call('brigade_close', { task_id: cnId, summary: '中文交付' }, cnExec);
assert.equal(cnClosed.status, 'merging');
assert.equal(loadRegistry(repo).get(cnId).last_summary, '中文交付', 'close persists the handoff summary for the next reader');
const cnMerged = await call('brigade_merge', { task_id: cnId }, root);
assert.deepEqual(cnMerged.status, ['done'], JSON.stringify(cnMerged));
assert.ok(existsSync(join(repo, 'src', '中文', '说明.md')), 'the non-ASCII file reached the main tree');
assert.equal(loadRegistry(repo).get(cnId).status, 'done');

// ── 2. reserve recomputes affinity ──────────────────────────────────────────
step('recall: reserve picks the host-ranked reuse candidate when no target is given');
const recallPlan = await planOne({
  title: '续作节点',
  intent: 'reserve without an explicit agent and let the host rank the affine agent',
  scope: { in: ['src/中文'], out: ['不改 README.md'] },
  owned_paths: { write: ['src/中二'], read_only: ['README.md'] },
  affinity_key: 'src/中文',
});
const recallId = recallPlan.created[0].task_id;
await approveAll();
const recalled = await call('brigade_claim', { task_id: recallId, reserve_only: true, include_context: true }, root);
assert.ok(recalled.context_spec?.main_tree, 'include_context:true explicitly returns the full brief');
assert.equal(recalled.affinity.source, 'host-recall', JSON.stringify(recalled.affinity));
assert.equal(recalled.affinity.selected, 'dev-cn', JSON.stringify(recalled.affinity));
assert.equal(recalled.isolation.path, '.worktrees/dev-cn');
assert.equal(recalled.affinity.selected_session_id, 'sess-cn', 'reserve exposes the selected agent host session for reuse');
assert.ok(
  (recalled.affinity.candidates ?? []).some((candidate) => candidate.agent === 'dev-cn' && candidate.session_id === 'sess-cn'),
  'reuse candidates carry the latest bound session id',
);

// ── 3. judge acceptance ─────────────────────────────────────────────────────
step('judge: host-side acceptance counts Han characters, rows and citations');
const judgePlan = await call(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: '结构判据交付物',
        intent: 'write a document that satisfies a host-side judge rather than a shell exit code',
        scope: { in: ['docs/out'], out: ['不改 README.md'] },
        owned_paths: { write: ['docs/out'], read_only: ['README.md'] },
        flow: 'fast',
        agent_target: 'dev-judge',
        accept: [
          {
            id: 'AC-1',
            judge: { file: 'docs/out/方案.md', min_han: 20, min_rows: 2, must_cite: ['P001'], must_contain: ['可信度'] },
          },
        ],
      },
    ],
  },
  root,
);
const judgeId = judgePlan.created[0].task_id;
const judgeExec = (await claim(judgeId, 'dev-judge', 'sess-judge')).exec;
const judgeFile = join(repo, loadRegistry(repo).get(judgeId).isolation.path, 'docs', 'out', '方案.md');
mkdirSync(join(repo, loadRegistry(repo).get(judgeId).isolation.path, 'docs', 'out'), { recursive: true });
writeFileSync(judgeFile, '短。\n');
await call('brigade_update', { task_id: judgeId, patch: { notes: [{ kind: 'decision', one_line: '判据 fixture' }] } }, judgeExec);
const failed = await expectError('brigade_close', { task_id: judgeId, summary: '过于简短' }, judgeExec, 'E_AC_FAILED');
assert.match(String(failed.message), /Chinese characters/, JSON.stringify(failed));
writeFileSync(
  judgeFile,
  ['# 方案', '', '可信度与时效。P001 是语料中的一篇。'.repeat(2), '', '| 列 | 值 |', '|---|---|', '| a | b |', '| c | d |', ''].join('\n'),
);
const passed = await call('brigade_close', { task_id: judgeId, summary: '判据通过' }, judgeExec);
assert.equal(passed.status, 'done', JSON.stringify(passed));

// ── 4. rework veto ──────────────────────────────────────────────────────────
step('review: a rework verdict blocks close and merge until a pass lands');
const reviewPlan = await planOne({
  title: '返工门',
  intent: 'prove a reviewer can veto close and merge until the finding is re-checked',
  scope: { in: ['src/review'], out: ['不改 README.md'] },
  owned_paths: { write: ['src/review'], read_only: ['README.md'] },
  agent_target: 'dev-review',
});
const reviewId = reviewPlan.created[0].task_id;
await approveAll();
const reviewExec = (await claim(reviewId, 'dev-review', 'sess-review')).exec;
const reviewWt = join(repo, '.worktrees', 'dev-review');
mkdirSync(join(reviewWt, 'src', 'review'), { recursive: true });
writeFileSync(join(reviewWt, 'src', 'review', 'out.md'), 'ok\n');
await call('brigade_update', { task_id: reviewId, patch: { notes: [{ kind: 'decision', one_line: 'review fixture' }] } }, reviewExec);
const rework = await call('brigade_post', { kind: 'review', target_task: reviewId, verdict: 'rework', severity: 'H', body: '结论不可计算' }, root);
assert.equal(rework.review.verdict, 'rework');
const closeBlocked = await expectError('brigade_close', { task_id: reviewId, summary: 'x' }, reviewExec, 'E_REVIEW_REWORK');
assert.match(String(closeBlocked.message), /rework/i);
await call('brigade_post', { kind: 'review', target_task: reviewId, verdict: 'pass', body: '已补充可计算定义' }, root);
const closed = await call('brigade_close', { task_id: reviewId, summary: 'fixed' }, reviewExec);
assert.equal(closed.status, 'merging');
await call('brigade_post', { kind: 'review', target_task: reviewId, verdict: 'rework', severity: 'H', body: '二次评审未通过' }, root);
await expectError('brigade_merge', { task_id: reviewId }, root, 'E_REVIEW_REWORK');
await call('brigade_post', { kind: 'review', target_task: reviewId, verdict: 'pass', body: '二次复核通过' }, root);
const merged = await call('brigade_merge', { task_id: reviewId }, root);
assert.deepEqual(merged.status, ['done'], JSON.stringify(merged));

// ── 5. guard can be switched off ────────────────────────────────────────────
step('guard: enforceGuard:false installs no pre-write denial');
{
  const registered = [];
  const ctx = {
    effect: (factory) => {
      const dispose = factory();
      return typeof dispose === 'function' ? dispose : () => {};
    },
    tools: { guard: (fn) => (registered.push(fn), () => {}) },
  };
  installGuard(ctx, () => repo, {});
  assert.equal(registered.length, 1, 'default deployment keeps the guard');
  const off = [];
  const ctxOff = {
    effect: (factory) => {
      const dispose = factory();
      return typeof dispose === 'function' ? dispose : () => {};
    },
    tools: { guard: (fn) => (off.push(fn), () => {}) },
  };
  installGuard(ctxOff, () => repo, { enforceGuard: false });
  assert.equal(off.length, 0, 'enforceGuard:false must not install the guard');
}

// ── 6. judge upper bound ────────────────────────────────────────────────────
step('judge: max_han rejects an over-long deliverable');
const capPlan = await call(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: '字数上限',
        intent: 'write a document capped by a host-side maximum character count',
        scope: { in: ['docs/cap'], out: ['不改 README.md'] },
        owned_paths: { write: ['docs/cap'], read_only: ['README.md'] },
        flow: 'fast',
        agent_target: 'dev-cap',
        accept: [{ id: 'AC-1', judge: { file: 'docs/cap/短.md', max_han: 10 } }],
      },
    ],
  },
  root,
);
const capId = capPlan.created[0].task_id;
const capExec = (await claim(capId, 'dev-cap', 'sess-cap')).exec;
const capFile = join(repo, loadRegistry(repo).get(capId).isolation.path, 'docs', 'cap', '短.md');
mkdirSync(join(repo, loadRegistry(repo).get(capId).isolation.path, 'docs', 'cap'), { recursive: true });
writeFileSync(capFile, '这是一段明显超过十个汉字的文字内容，用来触发上限判据。\n');
await call('brigade_update', { task_id: capId, patch: { notes: [{ kind: 'decision', one_line: '上限 fixture' }] } }, capExec);
const tooLong = await expectError('brigade_close', { task_id: capId, summary: 'over cap' }, capExec, 'E_AC_FAILED');
assert.match(String(tooLong.message), /max_han|> 10|> 10/, JSON.stringify(tooLong));
writeFileSync(capFile, '短句。\n');
const capClosed = await call('brigade_close', { task_id: capId, summary: 'within cap' }, capExec);
assert.equal(capClosed.status, 'done', JSON.stringify(capClosed));

// ── 7. max_files raises the checkpoint ceiling ──────────────────────────────
step('max_files: a revision node may change four files when the plan declares it');
const multiPlan = await call(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: '多文件修订',
        intent: 'change four files in one checkpoint under an explicit max_files ceiling',
        scope: { in: ['src/multi'], out: ['不改 README.md'] },
        owned_paths: { write: ['src/multi'], read_only: ['README.md'] },
        accept: [accepted],
        flow: 'full',
        max_files: 4,
        agent_target: 'dev-multi',
      },
    ],
  },
  root,
);
const multiId = multiPlan.created[0].task_id;
assert.ok(multiPlan.warnings.some((warning) => warning.code === 'W_STEP_SIZE_RAISED'), JSON.stringify(multiPlan.warnings));
await approveAll();
const multiExec = (await claim(multiId, 'dev-multi', 'sess-multi')).exec;
const multiWt = join(repo, '.worktrees', 'dev-multi');
mkdirSync(join(multiWt, 'src', 'multi'), { recursive: true });
for (const name of ['a', 'b', 'c', 'd']) writeFileSync(join(multiWt, 'src', 'multi', name + '.txt'), `${name}\n`);
await call('brigade_update', { task_id: multiId, patch: { notes: [{ kind: 'decision', one_line: 'four-file fixture' }] } }, multiExec);
const multiClosed = await call('brigade_close', { task_id: multiId, summary: 'four files' }, multiExec);
assert.equal(multiClosed.status, 'merging', JSON.stringify(multiClosed));
const multiMerged = await call('brigade_merge', { task_id: multiId }, root);
assert.deepEqual(multiMerged.status, ['done'], JSON.stringify(multiMerged));

// ── 8. reuse threshold ──────────────────────────────────────────────────────
step('recall: low-tier candidates do not win by default; reuseMinTier changes that');
const lowPlan = await call(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: '低亲和节点',
        intent: 'reserve a node whose only candidates are low-affinity agents',
        scope: { in: ['src/low'], out: ['不改 README.md'] },
        owned_paths: { write: ['src/low'], read_only: ['README.md'] },
        accept: [accepted],
        flow: 'fast',
        affinity_key: 'unrelated/key',
      },
    ],
  },
  root,
);
const lowId = lowPlan.created[0].task_id;
await approveAll();
const lowReserved = await call('brigade_claim', { task_id: lowId, reserve_only: true }, root);
assert.equal(lowReserved.affinity.source, 'spawn-below-reuseMinTier', JSON.stringify(lowReserved.affinity));
assert.equal(lowReserved.affinity.selected, `dev-${lowId.toLowerCase()}`);
{
  const permissive = planTools({ resolveMainRoot: () => repo, config: { reuseMinTier: 'low' }, host: { isSessionLive: () => false, hasMemory: () => true } });
  const lowPlan2 = await call(
    'brigade_plan',
    {
      mode: 'direct',
      nodes: [
        {
          title: '低亲和节点二',
          intent: 'reserve a node that accepts a low-affinity agent under a permissive threshold',
          scope: { in: ['src/low2'], out: ['不改 README.md'] },
          owned_paths: { write: ['src/low2'], read_only: ['README.md'] },
          accept: [accepted],
          flow: 'fast',
          affinity_key: 'unrelated/key2',
        },
      ],
    },
    root,
  );
  void permissive;
  const low2Id = lowPlan2.created[0].task_id;
  await approveAll();
  const permissiveTools = new Map([...tools]);
  for (const definition of permissive) permissiveTools.set(definition.name, definition);
  const low2 = await permissiveTools.get('brigade_claim').execute({ task_id: low2Id, reserve_only: true }, root);
  assert.equal(low2.ok, true, JSON.stringify(low2));
  assert.equal(low2.affinity.source, 'host-recall', JSON.stringify(low2.affinity));
}

// ── 9. review rubric row ────────────────────────────────────────────────────
step('review: scores and citation tallies are recorded in one fixed shape');
const scored = await call(
  'brigade_post',
  {
    kind: 'review',
    target_task: cnId,
    verdict: 'pass',
    severity: 'L',
    body: 'scores fixture',
    scores: { focus: 5, framework: 4, evidence: 4, design: 3, structure: 5 },
    citations: { checked: 12, hit: 10, partial: 1, miss: 1 },
  },
  root,
);
assert.deepEqual(scored.review.scores, { focus: 5, framework: 4, evidence: 4, design: 3, structure: 5 });
assert.deepEqual(scored.review.citations, { checked: 12, hit: 10, partial: 1, miss: 1 });

// ── 10. approval freshness, status panel, injection budget ─────────────────
step('approval: a stale signature refuses the claim until /brigade approve refreshes it');
const stalePlan = await call(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        title: 'stale approval probe',
        intent: 'prove an approval older than approvalTtlHours refuses the claim',
        scope: { in: ['src/stale'], out: ['不改 README.md'] },
        owned_paths: { write: ['src/stale'], read_only: ['README.md'] },
        accept: [accepted],
        flow: 'fast',
      },
    ],
  },
  root,
);
const staleId = stalePlan.created[0].task_id;
await approveAll();
const approvedNode = loadRegistry(repo).get(staleId);
saveNode(repo, { ...approvedNode, approval: { ...approvedNode.approval, at: '2000-01-01T00:00:00.000Z' } });
const staleClaim = await tools.get('brigade_claim').execute({ task_id: staleId, reserve_only: true, agent_target: 'dev-stale' }, root);
assert.equal(staleClaim.ok, false, JSON.stringify(staleClaim));
assert.equal(staleClaim.code, 'E_APPROVAL_STALE');
await approveAll();
const refreshed = await tools.get('brigade_claim').execute({ task_id: staleId, reserve_only: true, agent_target: 'dev-stale' }, root);
assert.equal(refreshed.ok, true, JSON.stringify(refreshed));

step('approval: a signature does not survive a plan change');
const digestPlan = await tools.get('brigade_plan').execute({
  mode: 'direct',
  nodes: [{
    title: 'digest probe',
    intent: 'prove that editing the plan after approval invalidates the signature',
    scope: { in: ['src/digest'], out: ['不改 README.md'] },
    owned_paths: { write: ['src/digest'], read_only_none_reason: 'greenfield probe' },
    accept: [accepted],
    flow: 'full',
  }],
}, root);
assert.ok(digestPlan.ok, JSON.stringify(digestPlan));
const digestId = digestPlan.created[0].task_id;await command.handler({ rawInput: `approve ${digestId}`, agent: root.agent });
const digestNode = loadRegistry(repo).get(digestId);
saveNode(repo, { ...digestNode, owned_paths: { ...digestNode.owned_paths, write: ['src/digest-renamed'] } });
const digestClaim = await tools.get('brigade_claim').execute({ task_id: digestId, reserve_only: true, agent_target: 'dev-digest' }, root);
assert.equal(digestClaim.ok, false, JSON.stringify(digestClaim));
assert.equal(digestClaim.code, 'E_APPROVAL_STALE');

step('plan: a duplicate task_id is refused instead of silently overwriting');
const duplicate = await tools.get('brigade_plan').execute({
  mode: 'direct',
  nodes: [{
    task_id: staleId,
    title: 'duplicate',
    intent: 'x',
    scope: { in: [], out: [] },
    owned_paths: { write: ['src/dup'], read_only_none_reason: 'duplicate probe' },
    accept: [accepted],
    flow: 'fast',
  }],
}, root);
assert.equal(duplicate.ok, false, JSON.stringify(duplicate));
assert.equal(duplicate.code, 'E_ID_CONFLICT');

step('approve: an unknown id is reported, not silently ignored');
const unknown = await command.handler({ rawInput: 'approve T-999', agent: root.agent });
assert.match(String(unknown.text ?? unknown.message ?? ''), /no such node/);

step('panel: query and /brigade panel render progress, approvals and the next command');const queryPanel = await tools.get('brigade_query').execute({ view: 'panel' }, root);
assert.match(queryPanel.text, /brigade panel · main /);
assert.match(queryPanel.text, /progress /);
const panelResult = await command.handler({ rawInput: 'panel', agent: root.agent });
assert.equal(panelResult.kind, 'success', panelResult.text);
assert.match(panelResult.text, /next /);

step('query: compact tree/node are the default and the full view is opt-in');
const compactNode = await call('brigade_query', { view: 'node', task_id: cnId }, root);
const fullNode = await call('brigade_query', { view: 'node', task_id: cnId, compact: false }, root);
for (const field of ['affinity', 'lessons_used', 'notes', 'evidence', 'assessments', 'impacts']) {
  assert.equal(compactNode.node[field], undefined, `compact node omits ${field}`);
}
assert.equal('memory' in compactNode, false, 'compact node omits branch memory');
assert.ok('memory' in fullNode, 'compact:false returns branch memory');
assert.ok(JSON.stringify(compactNode).length < JSON.stringify(fullNode).length, 'compact node is smaller');
const compactTree = await call('brigade_query', { view: 'tree' }, root);
const fullTree = await call('brigade_query', { view: 'tree', compact: false }, root);
const compactRow = compactTree.nodes.find((node) => node.task_id === cnId);
const fullRow = fullTree.nodes.find((node) => node.task_id === cnId);
assert.deepEqual(Object.keys(compactRow).sort(), ['flow', 'kind', 'status', 'task_id', 'title']);
assert.ok(Array.isArray(fullRow.write), 'compact:false tree carries write domains');

step('injection: the compact protocol stays under budget and points at the full one');
assert.ok(protocolSection().length <= 1800, `compact protocol ${protocolSection().length} chars`);
assert.match(protocolSection(), /brigade_query.*help/s);
assert.match(protocolSection(), /Short reports.*≤6 lines/);
assert.match(protocolFull(), /full protocol/);
assert.match(protocolFull(), /compact:false/);
assert.match(protocolFull(), /≤6 lines/);
assert.match(protocolFull(), /refused payload/);
assert.ok(protocolFull().length > protocolSection().length);

step('guard: quoted code is not a redirect; a child cannot push or rewrite main');
assert.deepEqual(shellWriteTargets('node -e "const f = (a) => a"'), [], '=> inside -e is code');
assert.deepEqual(shellWriteTargets('node -e "process.stdout.write(\'x\')"'), []);
assert.deepEqual(shellWriteTargets('echo hi > out.txt'), ['out.txt'], 'a real redirect is still caught');
assert.equal(childShellDenial('git push origin main', repo).code, 'E_SHELL_FORBIDDEN');
assert.equal(childShellDenial(`git -C ${repo} reset --hard`, repo).code, 'E_SHELL_FORBIDDEN');
assert.equal(childShellDenial(`git -C ${repo} status`, repo), undefined, 'read-only -C is allowed');

step('inject: an unbound child learns why a write fails');
const unbound = unboundSection();
assert.match(unbound, /E_NOT_CLAIMED/);
assert.match(unbound, /brigade_claim/);
assert.match(unbound, /≤6 lines/);
assert.match(unbound, /refused content/);

step('guard: a forward-slash main root (Git on Windows) is not a symlink escape');
const insideFile = join(repo, 'src', 'probe.txt');
mkdirSync(join(repo, 'src'), { recursive: true });
writeFileSync(insideFile, 'probe\n');
git('add', '-A');
git('commit', '-m', 'probe fixture');
const fwdRoot = repo.replace(/\\/g, '/');
assert.equal(
  evaluateWrite({ name: 'edit', arguments: { file_path: insideFile }, agent: { id: 'sess-probe', session: { header: { cwd: fwdRoot } } } }, { mainRoot: fwdRoot }),
  undefined,
  'an absolute write inside a forward-slash root must pass, not read as a symlink escape',
);

step('merge: container cascade is committed with the merge metadata');
const cascadePlan = await call(
  'brigade_plan',
  {
    mode: 'expand',
    nodes: [
      {
        task_id: 'T-925',
        title: 'merge cascade container',
        intent: 'container whose children are merged and whose auto-done state is committed',
        scope: { in: ['src/mc'], out: ['不改 README.md'] },
        owned_paths: { write: ['src/mc'], read_only_none_reason: 'container fixture' },
        kind: 'container',
        level: 3,
      },
      {
        task_id: 'T-923',
        parent_id: 'T-925',
        title: 'merge cascade child a',
        intent: 'first child merged through the full flow',
        scope: { in: ['src/mc'], out: ['不改 README.md'] },
        owned_paths: { write: ['src/mc/a.txt'], read_only: ['README.md'] },
        accept: [accepted],
        flow: 'full',
        agent_target: 'dev-mc-a',
      },
      {
        task_id: 'T-924',
        parent_id: 'T-925',
        title: 'merge cascade child b',
        intent: 'second child merged through the full flow',
        scope: { in: ['src/mc'], out: ['不改 README.md'] },
        owned_paths: { write: ['src/mc/b.txt'], read_only: ['README.md'] },
        accept: [accepted],
        flow: 'full',
        agent_target: 'dev-mc-b',
      },
    ],
  },
  root,
);
assert.equal(cascadePlan.blocked.length, 0, JSON.stringify(cascadePlan.blocked));
assert.deepEqual(
  [...(loadRegistry(repo).get('T-925').children ?? [])].sort(),
  ['T-923', 'T-924'],
  'the batch must retain both children on the same-length parent',
);
for (const [id, file, agent] of [
  ['T-923', 'a.txt', 'dev-mc-a'],
  ['T-924', 'b.txt', 'dev-mc-b'],
]) {
  await approveAll();
  const { exec } = await claim(id, agent, `sess-${id}`);
  const worktree = join(repo, loadRegistry(repo).get(id).isolation.path);
  mkdirSync(join(worktree, 'src', 'mc'), { recursive: true });
  writeFileSync(join(worktree, 'src', 'mc', file), 'fixture\n');
  await call('brigade_update', { task_id: id, patch: { notes: [{ kind: 'decision', one_line: 'merge cascade fixture' }] } }, exec);
  await call('brigade_close', { task_id: id, summary: 'merge cascade fixture' }, exec);
  await call('brigade_merge', { task_id: id }, root);
  assert.equal(loadRegistry(repo).get(id).status, 'done');
}
assert.equal(loadRegistry(repo).get('T-925').status, 'done', 'the container should be done after both merges');
assert.equal(
  git('status', '--porcelain', '--', 'brigade/registry/T-925.json'),
  '',
  'container auto-done must be part of the merge commit, not left uncommitted',
);
assert.match(git('show', 'HEAD:brigade/registry/T-925.json'), /"status": "done"/);

step('plan: containers need no read_only declaration; steps still do');
const containerPlan = await call(
  'brigade_plan',
  {
    mode: 'expand',
    nodes: [
      {
        task_id: 'T-940',
        title: 'container without read-only',
        intent: 'container that declares only the write domain it groups',
        scope: { in: ['src/ro'], out: ['不改 docs/'] },
        owned_paths: { write: ['src/ro'] },
        kind: 'container',
        level: 3,
      },
      {
        task_id: 'T-941',
        parent_id: 'T-940',
        title: 'read-only child a',
        intent: 'first step under the container without a read-only declaration',
        scope: { in: ['src/ro'], out: ['不改 docs/'] },
        owned_paths: { write: ['src/ro/a.txt'], read_only_none_reason: 'fixture' },
        accept: [accepted],
        flow: 'fast',
      },
      {
        task_id: 'T-942',
        parent_id: 'T-940',
        title: 'read-only child b',
        intent: 'second step under the container without a read-only declaration',
        scope: { in: ['src/ro'], out: ['不改 docs/'] },
        owned_paths: { write: ['src/ro/b.txt'], read_only_none_reason: 'fixture' },
        accept: [accepted],
        flow: 'fast',
      },
    ],
  },
  root,
);
assert.equal(containerPlan.blocked.length, 0, JSON.stringify(containerPlan.blocked));
assert.equal(loadRegistry(repo).get('T-940').owned_paths.read_only?.length ?? 0, 0);
const bareStep = await expectError(
  'brigade_plan',
  {
    mode: 'direct',
    nodes: [
      {
        task_id: 'T-943',
        title: 'step without read-only',
        intent: 'a step must still declare its assumed interfaces or why there are none',
        scope: { in: ['src/ro'], out: ['不改 docs/'] },
        owned_paths: { write: ['src/ro/c.txt'] },
        accept: [accepted],
        flow: 'fast',
      },
    ],
  },
  root,
  'E_INVALID_PATH',
);
assert.match(bareStep.message, /read_only/);

step('guard: a foreign root and child keep their own workflow in the same repo');
assert.equal(loadRegistry(repo).get('T-941').root_session_id, 'sess-root');
const otherRoot = { agent: { id: 'sess-other', session: { header: { cwd: repo } } } };
const otherChild = { agent: { id: 'sess-other-child', session: { header: { cwd: repo, parentSession: 'sess-other' } } } };
assert.equal(
  evaluateWrite(
    { agent: otherRoot.agent, name: 'write', arguments: { file_path: join(repo, 'src', 'ro', 'a.txt') } },
    { mainRoot: repo },
  ),
  undefined,
  'another root may write a path owned by a different root\'s planned step',
);
assert.equal(
  evaluateWrite(
    { agent: otherChild.agent, name: 'write', arguments: { file_path: join(repo, 'src', 'free', 'x.txt') } },
    { mainRoot: repo },
  ),
  undefined,
  'another root\'s unbound child must not be forced to claim a node',
);
assert.equal(
  evaluateWrite(
    { agent: otherChild.agent, name: 'pwsh', arguments: { command: 'git push origin main' } },
    { mainRoot: repo },
  ),
  undefined,
  'another root\'s child keeps its own shell workflow',
);
const activeChild = { agent: { id: 'sess-active-child', session: { header: { cwd: repo, parentSession: 'sess-root' } } } };
assert.match(
  String(evaluateWrite(
    { agent: activeChild.agent, name: 'pwsh', arguments: { command: 'git push origin main' } },
    { mainRoot: repo },
  )),
  /E_SHELL_FORBIDDEN/,
  'an active root\'s child still cannot push',
);
const rootLogDir = brigadePaths(repo).rootLog;
const rootLogText = existsSync(rootLogDir)
  ? readdirSync(rootLogDir).map((file) => readFileSync(join(rootLogDir, file), 'utf8')).join('\n')
  : '';
assert.ok(!rootLogText.includes('"session":"sess-other"'), 'a foreign root write must not be logged by this run');

step('board: legacy empty refs stay a list and an effective freeze is enforced');
const boardDir = join(repo, 'brigade', 'board');
mkdirSync(boardDir, { recursive: true });
writeFileSync(
  join(boardDir, '950-legacy-empty.md'),
  [
    '---',
    'topic: legacy-empty',
    'kind: notice',
    'from: root',
    'created_at: 2026-01-01T00:00:00.000Z',
    'expires_at: 2999-01-01T00:00:00.000Z',
    'tags: ',
    'refs: ',
    'events: board/950-legacy-empty.events.jsonl',
    '---',
    'fixture',
    '',
  ].join('\n'),
);
const legacyEntry = listBoard(repo).find((entry) => entry.topic === 'legacy-empty');
assert.ok(legacyEntry, 'legacy board entry is loaded');
assert.deepEqual(legacyEntry.refs, []);
assert.deepEqual(legacyEntry.tags, []);

step('board: legacy string refs do not crash close; notes use E_INVALID_INPUT');
const closePlan = await planOne({
  task_id: 'T-950',
  title: 'board ref regression',
  intent: 'prove an effective board entry with legacy string refs cannot crash close',
  scope: { in: ['src/boardfix'], out: ['不改 README.md'] },
  owned_paths: { write: ['src/boardfix'], read_only: ['README.md'] },
  flow: 'fast',
});
const closeId = closePlan.created[0].task_id;
const closeClaim = await claim(closeId, 'dev-board', 'sess-board');
const badNote = await tools.get('brigade_update').execute(
  { task_id: closeId, patch: { notes: [{ kind: 'decision' }] } },
  closeClaim.exec,
);
assert.equal(badNote.code, 'E_INVALID_INPUT', JSON.stringify(badNote));
assert.match(badNote.message, /one_line/);
await call('brigade_update', { task_id: closeId, patch: { notes: [{ one_line: 'board ref fixture' }] } }, closeClaim.exec);
const closeResult = await tools.get('brigade_close').execute({ task_id: closeId, summary: 'board ref fixture' }, closeClaim.exec);
assert.notEqual(closeResult.code, 'E_INTERNAL', JSON.stringify(closeResult));
assert.equal(closeResult.code, 'E_NO_NEW_CHANGES', JSON.stringify(closeResult));

step('board: a freeze with refs is listed as an array and blocks its path');
const freezeInfo = createBoardEntry(repo, {
  board_kind: 'freeze',
  from: 'root',
  topic: 'legacy-freeze',
  refs: ['src/legacy-freeze'],
  tags: ['audit'],
  body: 'freeze fixture',
});
const freezeEntry = listBoard(repo).find((entry) => entry.topic === 'legacy-freeze');
assert.deepEqual(freezeEntry.refs, ['src/legacy-freeze']);
assert.deepEqual(freezeEntry.tags, ['audit']);
assert.equal(freezeFor(repo, 'src/legacy-freeze/file.js')?.seq, freezeInfo.seq);

step('understanding: a Chinese paraphrase passes while a verbatim echo still fails');
const zhIntent = 'prove Chinese boundary paraphrase is accepted while echo stays rejected';
const zhPlan = await planOne({
  task_id: 'T-960',
  title: 'Chinese boundary paraphrase',
  intent: zhIntent,
  scope: { in: ['src/zh'], out: ['不改其它页面或能力镜像', '不改后端源码'] },
  owned_paths: { write: ['src/zh'], read_only: ['README.md'] },
  flow: 'fast',
});
const zhId = zhPlan.created[0].task_id;
await approveAll();
const zhReserve = await call('brigade_claim', { task_id: zhId, reserve_only: true, agent_target: 'dev-zh' }, root);
const zhExec = child('sess-zh');
const zhEcho = await tools.get('brigade_claim').execute(
  {
    task_id: zhId,
    reserve_token: zhReserve.reserve_token,
    understanding: {
      goal: zhIntent,
      not_do: '不改其它页面或能力镜像；不改后端源码',
      done: [{ id: 'AC-1', expect: 'exit 0' }],
    },
  },
  zhExec,
);
assert.equal(zhEcho.code, 'E_UNDERSTANDING_AMBIGUOUS', JSON.stringify(zhEcho));
const zhClaim = await call(
  'brigade_claim',
  {
    task_id: zhId,
    reserve_token: zhReserve.reserve_token,
    understanding: {
      goal: '把中文边界检查修好并验证它能识别同义表达',
      not_do: '不改后端/其它页面/能力镜像；不写范围外文件；不在主树 commit',
      done: [{ id: 'AC-1', expect: 'exit 0' }],
    },
  },
  zhExec,
);
assert.equal(loadRegistry(repo).get(zhId).status, 'doing');
assert.ok(zhClaim.node?.task_id === zhId || zhClaim.task_id === zhId, 'claim returns the bound node');

step('claim: a legacy worktree on another branch is refused at reserve and bind');
const legacyPlan = await planOne({
  task_id: 'T-970',
  title: 'legacy worktree branch collision',
  intent: 'prove a stale .worktrees/<slug> from the cowork era is never reused across branches',
  scope: { in: ['src/collision'], out: ['不改 README.md'] },
  owned_paths: { write: ['src/collision'], read_only: ['README.md'] },
  agent_target: 'dev-t-001',
});
const legacyId = legacyPlan.created[0].task_id;
await approveAll();
const legacyWt = join(repo, '.worktrees', 'dev-t-001');
const legacyBranch = 'cowork/agent/dev-t-001';
git('worktree', 'add', '-b', legacyBranch, legacyWt, 'HEAD');
git('-C', legacyWt, 'sparse-checkout', 'set', '--no-cone', '/*', '!/cowork/');
const legacyReserveBlocked = await tools.get('brigade_claim').execute(
  { task_id: legacyId, reserve_only: true, agent_target: 'dev-t-001' },
  root,
);
assert.equal(legacyReserveBlocked.code, 'E_WORKTREE_BRANCH_MISMATCH', JSON.stringify(legacyReserveBlocked));
assert.match(legacyReserveBlocked.message, /cowork\/agent\/dev-t-001/);
assert.match(legacyReserveBlocked.message, /brigade\/agent\/dev-t-001/);
git('worktree', 'remove', '--force', legacyWt);
git('branch', '-D', legacyBranch);

const legacyReserve = await call(
  'brigade_claim',
  { task_id: legacyId, reserve_only: true, agent_target: 'dev-t-001' },
  root,
);
assert.equal(legacyReserve.isolation.branch, 'brigade/agent/dev-t-001');
git('worktree', 'add', '-b', legacyBranch, legacyWt, 'HEAD');
const legacyExec = child('sess-legacy-collision');
const legacyBindArgs = {
  task_id: legacyId,
  reserve_token: legacyReserve.reserve_token,
  understanding: {
    goal: 'complete the legacy worktree collision claim without crossing the boundary',
    not_do: '不动 README.md 与只读区域',
    done: [{ id: 'AC-1', expect: 'exit 0' }],
  },
};
const legacyBindBlocked = await tools.get('brigade_claim').execute(legacyBindArgs, legacyExec);
assert.equal(legacyBindBlocked.code, 'E_WORKTREE_BRANCH_MISMATCH', JSON.stringify(legacyBindBlocked));
assert.equal(git('-C', legacyWt, 'branch', '--show-current'), legacyBranch, 'the stale checkout is untouched');
assert.equal(loadRegistry(repo).get(legacyId).status, 'ready', 'a refused bind does not claim the node');
git('worktree', 'remove', '--force', legacyWt);
git('branch', '-D', legacyBranch);
const legacyClaim = await call('brigade_claim', legacyBindArgs, legacyExec);
assert.equal(legacyClaim.task_id, legacyId);
assert.equal(loadRegistry(repo).get(legacyId).status, 'doing');
assert.equal(
  git('-C', join(repo, '.worktrees', 'dev-t-001'), 'branch', '--show-current'),
  'brigade/agent/dev-t-001',
  'after cleanup, the claim creates the worktree on its recorded branch',
);

console.log(`\nHARDENING OK — ${steps.length} phases; repo ${repo}`);
