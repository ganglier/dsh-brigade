/**
 * Shared machinery for the eight tools: repository resolution, the structured
 * result envelope, acceptance execution, evidence records, affinity ranking and
 * the `context_spec` an agent is started with.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brigadeError, clip, fail, isWithin, nowIso, nextSeqId, parseExpect, sha1, stableStringify } from './util.js';
import { gitRaw, runShell, repoContext, ensureRepoExcludes, sourceClean, headOf, revParse, tryRevParse } from './git.js';
import {
  brigadePaths,
  ensureLayout,
  loadAllAgents,
  loadRegistry,
  renderTree,
} from './store.js';
import { handoffLines } from './handoff.js';
import { invalidateGuardCache } from './guard.js';
import { contentHash, listBoard, listBroadcasts, listInbox } from './comms.js';
import { policyDigest } from './automation.js';
import { cwdFor } from './context.js';

/** Structured tool envelope: every tool answers `{ok}` and never throws bare. */
export function wrap(handler, { label }) {
  return async (args, exec) => {
    try {
      const value = await handler(args ?? {}, exec);
      // The Host requires lossless JSON: `JSON.stringify` drops `undefined`
      // fields, which is exactly the normalization a tool result needs.
      const safe = value === undefined ? {} : JSON.parse(JSON.stringify(value));
      return { ok: true, ...safe };
    } catch (error) {
      if (error instanceof brigadeError) {
        const payload = { ok: false, code: error.code, message: error.message, fix: error.fix, ...error.extra };
        return JSON.parse(JSON.stringify(payload));
      }
      return {
        ok: false,
        code: 'E_INTERNAL',
        message: `${label}: ${String(error?.message ?? error)}`,
        fix: 'Inspect the brigade registry and operations/ directory; the on-disk state is authoritative.',
      };
    }
  };
}

/** Repo context for one tool call, with layout guaranteed. */
const repoCache = new Map(); // cwd(lower) -> { at, repo }
const excludesEnsured = new Set();

export function invalidateRepoContext() {
  repoCache.clear();
}

export function ctxFor(exec) {
  const cwd = cwdFor(exec?.agent);
  const key = String(cwd).toLowerCase();
  const cached = repoCache.get(key);
  let repo;
  if (cached && Date.now() - cached.at < 750) {
    repo = cached.repo;
  } else {
    repo = repoContext(cwd);
    repoCache.set(key, { at: Date.now(), repo });
  }
  const paths = ensureLayout(repo.mainRoot);
  if (!excludesEnsured.has(repo.mainRoot.toLowerCase())) {
    ensureRepoExcludes(repo.mainRoot);
    excludesEnsured.add(repo.mainRoot.toLowerCase());
  }
  return { ...repo, paths, cwd };
}

/** Session facts for one call. */
export function sessionOf(exec) {
  const agent = exec?.agent;
  const header = agent?.session?.header;
  return {
    id: String(agent?.id ?? ''),
    isRoot: header?.parentSession === undefined,
    cwd: header?.cwd ?? process.cwd(),
  };
}

/** The node bound to this session, if any. */
export function boundNode(exec) {
  const nodes = loadRegistry(ctxFor(exec).mainRoot);
  const session = sessionOf(exec);
  for (const node of nodes.values()) {
    if (node.assigned_agent?.session_id === session.id) return { node, nodes };
  }
  return { node: undefined, nodes };
}

/** A tool-level failure with the standard envelope. */
export function toolFail(code, message, fix, extra) {
  return { ok: false, code, message, fix, ...extra };
}

/** Pick the next evidence id for a node. */
export function nextEvidenceId(node) {
  return nextSeqId('EV', (node.evidence ?? []).map((item) => item.id));
}

/** Count Chinese characters in a document. */
export function countHan(text) {
  return (String(text).match(/[\u4e00-\u9fff]/g) ?? []).length;
}

/** Data rows of a markdown table (separator and header excluded). */
export function countTableRows(text) {
  const lines = String(text).split(/\r?\n/).filter((line) => line.trim().startsWith('|'));
  const data = lines.filter((line) => !/^\|?[\s:|-]+\|?$/.test(line.trim()));
  return Math.max(0, data.length - 1);
}

/**
 * Evaluate a host-side `judge` criterion on the checkpoint worktree. Returns
 * `{pass, summary}`; the caller maps that to exit 0/1 so the evidence format,
 * recovery and merge snapshot stay unchanged.
 */
export function judgeAcceptance(cwd, judge) {
  let text;
  try {
    text = readFileSync(join(cwd, judge.file), 'utf8');
  } catch {
    return { pass: false, summary: `${judge.file} does not exist in the checkpoint worktree` };
  }
  const failures = [];
  const facts = [];
  if (judge.min_han !== undefined) {
    const han = countHan(text);
    facts.push(`han=${han}`);
    if (han < judge.min_han) failures.push(`Chinese characters ${han} < ${judge.min_han}`);
  }
  if (judge.max_han !== undefined) {
    const han = countHan(text);
    facts.push(`han=${han}`);
    if (han > judge.max_han) failures.push(`Chinese characters ${han} > ${judge.max_han}`);
  }
  if (judge.min_rows !== undefined) {
    const rows = countTableRows(text);
    facts.push(`rows=${rows}`);
    if (rows < judge.min_rows) failures.push(`markdown data rows ${rows} < ${judge.min_rows}`);
  }
  for (const token of judge.must_cite ?? []) {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const hit = new RegExp(`(^|[^A-Za-z0-9])${escaped}([^0-9]|$)`).test(text);
    if (!hit) failures.push(`missing citation token "${token}"`);
  }
  for (const needle of judge.must_contain ?? []) {
    if (!text.includes(needle)) failures.push(`missing required text "${needle}"`);
  }
  return {
    pass: failures.length === 0,
    summary: failures.length === 0 ? `judge ok (${judge.file}; ${facts.join(', ')})` : `${judge.file}: ${failures.join('; ')}`,
  };
}

/** Run every acceptance check of a node in `cwd` and return the raw results. */
export async function runAcceptance(node, cwd, { phase, commit, timeoutMs }) {
  const results = [];
  for (const ac of node.accept ?? []) {
    if (ac.judge) {
      const verdict = judgeAcceptance(cwd, ac.judge);
      results.push({
        ac: ac.id,
        cmd: `judge ${ac.judge.file}`,
        expect: 0,
        exit: verdict.pass ? 0 : 1,
        passed: verdict.pass,
        stdout: verdict.summary,
        stderr: '',
        phase,
        commit,
      });
      continue;
    }
    const expected = parseExpect(ac.expect);
    if (expected === undefined) {
      fail('E_AC_UNDECIDABLE', `${node.task_id} ${ac.id}: expect "${ac.expect}" is not an exit code`, 'Write the expectation as an exit code, e.g. "exit 0".');
    }
    const outcome = await runShell(ac.cmd, cwd, timeoutMs);
    results.push({
      ac: ac.id,
      cmd: ac.cmd,
      expect: expected,
      exit: outcome.exit,
      passed: outcome.exit === expected,
      stdout: clip(outcome.stdout),
      stderr: clip(outcome.stderr),
      phase,
      commit,
    });
  }
  return results;
}

/** Persist acceptance results as evidence records on the node. */
export function recordEvidence(mainRoot, node, results, { phase, commit }) {
  const paths = brigadePaths(mainRoot);
  const evidence = [...(node.evidence ?? [])];
  const added = [];
  for (const result of results) {
    const id = nextSeqId('EV', evidence.map((item) => item.id));
    const slug = node.isolation?.agent_slug ?? 'branch';
    const acSafe = String(result.ac).replace(/[^A-Za-z0-9._-]/g, '_');
    const rel = `brigade/branches/${slug}/evidence/${acSafe}-${id}.json`;
    const file = join(mainRoot, rel);
    mkdirSync(join(mainRoot, 'brigade', 'branches', slug, 'evidence'), { recursive: true });
    const record = {
      id,
      ac: result.ac,
      cmd: result.cmd,
      exit: result.exit,
      expect: result.expect,
      passed: result.passed,
      at: nowIso(),
      phase,
      commit,
      status: 'current',
      ref: rel,
      summary: (result.stdout || result.stderr || '').slice(0, 600),
    };
    mkdirSync(join(paths.root, 'branches', slug, 'evidence'), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ ...record, stdout: result.stdout, stderr: result.stderr }, null, 2)}\n`);
    evidence.push(record);
    added.push(record);
  }
  return { evidence, added };
}

/** Mark older close/merge evidence superseded by the new set. */
export function supersedeEvidence(evidence, phases = ['close']) {
  const superseded = [];
  for (const item of evidence) {
    if (!phases.includes(item.phase) || item.status === 'superseded') continue;
    if (item.passed) {
      item.status = 'superseded';
      superseded.push(item.id);
    }
  }
  return superseded;
}

/** Does the node carry a current, all-green close evidence set for this commit? */
export function closeEvidenceOk(node, commit) {
  const current = (node.evidence ?? []).filter(
    (item) => item.phase === 'close' && item.status !== 'superseded' && item.commit === commit,
  );
  if (current.length === 0) return false;
  const green = current.filter((item) => item.passed).map((item) => item.ac);
  return (node.accept ?? []).every((ac) => green.includes(ac.id));
}

/** A step node needs a human approval; only the `/brigade approve` command writes one. */
export function approved(node) {
  return node.approval?.by === 'human';
}

/**
 * What blocks a node, approval-wise? Returns the brigade error code or undefined.
 *
 * - E_APPROVAL_REQUIRED: no approval record at all.
 * - E_APPROVAL_STALE: approved, but older than `approvalTtlHours` (default 24
 *   hours; 0 disables expiry), or its plan/policy changed since it was signed.
 * - E_AUTOMATION_DENIED / E_AUTOMATION_EXPIRED: a delegate (machine) approval
 *   whose lease was revoked or has run out. A lease is the human's signature on
 *   a bounded scope, so it can expire; it can never outlive its grant.
 * Callers pass the automation lease (or undefined) when the node may carry a
 * delegate approval; human approvals ignore it.
 */
export function approvalProblem(node, ttlHours = 24, automation) {
  if (node.approval?.by === 'delegate') {
    if (!automation || automation.enabled !== true) return 'E_AUTOMATION_DENIED';
    const expected = policyDigest(automation);
    if (automation.policy_hash !== expected || node.approval.policy_hash !== expected) return 'E_APPROVAL_STALE';
    const expires = Date.parse(node.approval.expires_at ?? automation.expires_at ?? '');
    if (!Number.isFinite(expires) || Date.now() > expires) return 'E_AUTOMATION_EXPIRED';
    if (!node.approval.plan_hash || node.approval.plan_hash !== planDigest(node)) return 'E_APPROVAL_STALE';
    return undefined;
  }
  if (!approved(node)) return 'E_APPROVAL_REQUIRED';
  // An approval binds the plan it was given for (TEST P0-4). Adding a write
  // domain, an acceptance check or changing dependencies invalidates it.
  const expected = node.approval?.plan_hash;
  if (!expected || expected !== planDigest(node)) return 'E_APPROVAL_STALE';
  const at = Date.parse(node.approval?.at ?? '');
  const hours = Number(ttlHours);
  if (!Number.isFinite(at)) return 'E_APPROVAL_STALE';
  if (Number.isFinite(hours) && hours > 0 && Date.now() - at > hours * 3_600_000) return 'E_APPROVAL_STALE';
  return undefined;
}

/** What the human approved: a digest over the plan's executable content. */
export function planDigest(node) {
  const payload = {
    task_id: node.task_id,
    parent_id: node.parent_id ?? null,
    kind: node.kind ?? null,
    level: node.level ?? null,
    flow: node.flow ?? null,
    owned_paths: node.owned_paths ?? {},
    accept: node.accept ?? [],
    depends_on: node.depends_on ?? [],
    scope: node.scope ?? {},
    max_files: node.max_files ?? null,
    resources: node.resources ?? [],
  };
  return sha1(stableStringify(payload));
}

/**
 * Owned paths that exist only in the main working tree (untracked), so the agent
 * worktree — created from HEAD — will not contain them. This is the exact trap a
 * real session hit: 32 tracked + 77 untracked files, then a claim that could not
 * reproduce the baseline.
 */
export function mainTreeDiagnostics(mainRoot, node) {
  const missing = [];
  for (const path of node.owned_paths?.write ?? []) {
    const inHead = gitRaw(mainRoot, ['cat-file', '-e', `HEAD:${path}`]).code === 0;
    if (!inHead && existsSync(join(mainRoot, path))) missing.push(path);
  }
  return { missing };
}

/** Context spec: everything a started agent needs, and nothing more. */
export function contextSpec(mainRoot, node, nodes) {
  const slug = node.isolation?.agent_slug ?? '';
  const briefFile = join(mainRoot, 'brigade', 'branches', slug, '_memory.md');
  const broadcasts = listBroadcasts(mainRoot).filter((entry) =>
    (entry.affected ?? []).some((affected) => affected.task_id === node.task_id),
  );
  const board = listBoard(mainRoot).filter((entry) => entry.effective);
  const inbox = node.isolation?.agent ? listInbox(mainRoot, node.isolation.agent, { unackedOnly: true }) : [];
  return {
    node: {
      task_id: node.task_id,
      title: node.title,
      intent: node.intent,
      status: node.status,
      flow: node.flow,
      owned_paths: node.owned_paths,
      depends_on: node.depends_on ?? [],
      accept: node.accept ?? [],
    },
    // The same digest is injected on every request (once, not twice at bind).
    handoff: handoffLines(mainRoot, node, { maxNotes: 3, maxDocs: 4, includeGoal: false }),
    brief: {
      path: briefFile,
      hint: 'full brief: brigade_query({view:"node", compact:false}); do not read brigade/ directly',
    },
    facts: node.memory_scope?.l2a_keys ?? [],
    comms: {
      board: board.slice(-5).map((entry) => ({ seq: entry.seq, topic: entry.topic, kind: entry.kind })),
      broadcasts: broadcasts.slice(-5).map((entry) => ({ id: entry.id, change: entry.predicted_change })),
      inbox: inbox.slice(-5).map((entry) => ({ rel: entry.rel, kind: entry.data.kind, from: entry.data.from, task_id: entry.data.task_id })),
    },
    isolation: node.isolation,
    main_tree: (() => {
      try {
        const dirty = gitRaw(mainRoot, ['status', '--porcelain']).stdout.split(/\r?\n/).filter(Boolean).length;
        const { missing } = mainTreeDiagnostics(mainRoot, node);
        return {
          dirty,
          missing_from_head: missing,
          note: dirty > 0
            ? 'this worktree starts from HEAD; main-tree uncommitted changes are not visible until committed'
            : 'clean',
        };
      } catch {
        return { dirty: 0, note: 'unknown' };
      }
    })(),
    rules: 'Edit only isolation.path; final report ≤6 lines; long findings → file; cross-node blocker/handoff → one brigade_post notice/request; no host interim messages.',
  };
}

/**
 * Post-order affinity candidates for a planned node (`04` §2–§4).
 *
 * §3 gives the tree/key tier; §4 then intersects it with time × drift. A row the
 * matrix marks "new" is filtered out of the candidate pool rather than offered
 * with a caveat, because reusing a stale context is worse than a clean start.
 */
export function affinityCandidates(mainRoot, node) {
  const nodes = loadRegistry(mainRoot);
  const ledgers = loadAllAgents(mainRoot);
  const write = node.owned_paths?.write ?? [];
  const candidates = [];
  for (const ledger of ledgers) {
    if (ledger.status === 'retired') continue;
    const done = (ledger.nodes ?? []).map((id) => nodes.get(id)).filter((item) => item && item.status === 'done');
    if (done.length === 0) continue;
    const last = done[done.length - 1];
    const overlap = (ledger.domains ?? []).some((domain) => write.some((path) => overlapsPath(path, domain)));
    const sameKey = ledger.affinity_key && ledger.affinity_key === node.affinity?.key;
    const sameParent = last.parent_id === node.parent_id;
    let tier = 'low';
    const reasons = [];
    if (overlap && (sameParent || sameKey)) {
      tier = 'high';
      reasons.push(sameParent ? '同父兄弟叶且写域前缀重叠' : '同 lineage 前序叶且写域前缀重叠');
    } else if (sameKey || overlap) {
      tier = 'medium';
      reasons.push(sameKey ? 'affinity.key 相同' : '写域前缀重叠但不满足高亲和条件');
    } else {
      reasons.push('树距离远且键不同');
    }
    const dTime = timeBucket(ledger.last_seen_at ?? ledger.updated_at);
    const drift = driftOf(mainRoot, ledger);
    const decision = decisionFor(tier, dTime, drift);
    if (decision.verdict === 'spawn') {
      reasons.push(`§4 矩阵判定新建（${dTime} × ${drift.level}）`);
      continue;
    }
    const needDelta = decision.needDelta;
    const sessionId = (ledger.session_ids ?? []).filter(Boolean).at(-1);
    candidates.push({
      agent: ledger.agent_id,
      agent_slug: ledger.slug,
      ...(sessionId ? { session_id: sessionId } : {}),
      tier: decision.tier,
      reasons,
      lifecycle: ledger.status,
      last_done: last.task_id,
      need_delta: needDelta,
      decision: 'reuse',
      drift: drift.degraded ? 'degraded' : drift.level,
      d_time: dTime,
    });
  }
  const weight = { high: 0, medium: 1, low: 2 };
  return candidates.sort((a, b) => weight[a.tier] - weight[b.tier] || a.agent.localeCompare(b.agent));
}

/** `<6h` / `6h–7d` / `>7d` since that agent's last close. */
function timeBucket(iso) {
  if (!iso) return '>7d';
  const hours = (Date.now() - new Date(iso).getTime()) / 3_600_000;
  if (!Number.isFinite(hours)) return '>7d';
  if (hours < 6) return '<6h';
  if (hours <= 24 * 7) return '6h-7d';
  return '>7d';
}

/** D_change: files since `last_commit` that fall in the agent's domains, plus contracts. */
function driftOf(mainRoot, ledger) {
  try {
    if (!ledger.last_commit) return { level: 'unknown', degraded: true };
    const changed = gitRaw(mainRoot, ['diff', '--name-only', `${ledger.last_commit}..HEAD`]).stdout.split(/\r?\n/).filter(Boolean);
    const domains = ledger.domains ?? [];
    const inDomain = changed.filter((path) => domains.some((domain) => isWithin(path, domain) || isWithin(domain, path)));
    const contractChanged = changed.some((path) => (ledger.contracts ?? []).some((contract) => contract.path === path));
    const level = inDomain.length > 30 ? 'large' : inDomain.length > 5 || contractChanged ? 'medium' : 'small';
    return { level, files: inDomain.length, contractChanged, degraded: false };
  } catch {
    return { level: 'unknown', degraded: true };
  }
}

/** The 04 §4 matrix, reduced to what the host can actually observe. */
function decisionFor(tier, dTime, drift) {
  if (drift.degraded) {
    // No drift measurement: force a brief re-read and never right-shift the time.
    return { verdict: 'reuse', tier: tier === 'high' ? 'medium' : tier, needDelta: true };
  }
  if (drift.level === 'large' || drift.contractChanged) {
    return { verdict: 'spawn', tier: 'low', needDelta: false };
  }
  if (dTime === '>7d') {
    return drift.level === 'small' ? { verdict: 'spawn', tier: 'low', needDelta: false } : { verdict: 'spawn', tier: 'low', needDelta: false };
  }
  if (drift.level === 'small') {
    return dTime === '<6h'
      ? { verdict: 'reuse', tier: 'high', needDelta: false }
      : { verdict: 'reuse', tier: 'medium', needDelta: true };
  }
  // medium drift
  return dTime === '<6h'
    ? { verdict: 'reuse', tier: 'medium', needDelta: true }
    : { verdict: 'reuse', tier: 'medium', needDelta: true };
}

function overlapsPath(a, b) {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

/** Refresh the derived TREE.md after a mutation that changes shape or status. */
export function refreshed(mainRoot) {
  invalidateGuardCache();
  try {
    renderTree(mainRoot);
  } catch {
    /* derived */
  }
}

/** Does any node depend on this one? (fast may not be a dependency.) */
export function dependentsOf(nodes, taskId) {
  return [...nodes.values()].filter((node) => (node.depends_on ?? []).includes(taskId));
}

/** Host-side file count of a directory-prefix domain (the plan-time threshold). */
export function declaredFiles(node) {
  return (node.owned_paths?.write ?? []).filter((path) => /\.[A-Za-z0-9]+$/.test(path));
}

/** Read receipt content hash (re-exported so tools share one definition). */
export { contentHash };

export { existsSync, statSync, sourceClean, headOf, revParse, tryRevParse, nowIso };
