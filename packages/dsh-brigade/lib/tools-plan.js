/**
 * `brigade_plan` and `brigade_claim`: registering nodes and handing one to a
 * session. Planning is where the host, not the model, decides whether a step is
 * too big, whether a container is a shell, and whether two write domains meet.
 */
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  brigadeError,
  agentSlug,
  fail,
  isWithin,
  nextSeqId,
  normalizeRel,
  nowIso,
  readJson,
  sha1,
  writeJsonAtomic,
} from './util.js';
import {
  addBranchWorktree,
  checkedOutBranch,
  gitRaw,
  addDetachedWorktree,
  bootstrapWorktree,
  headOf,
  isAncestor,
  isIgnored,
  mainBranchOf,
  removeWorktree,
  revList,
  sourceClean,
  statusNames,
} from './git.js';
import {
  allocTaskId,
  cascadeContainerDone,
  isOccupying,
  loadAgentLedger,
  loadPolicy,
  loadRegistry,
  renderTree,
  saveAgentLedger,
  saveNode,
  treePathOf,
} from './store.js';
import {
  affinityCandidates,
  approvalProblem,
  boundNode,
  contextSpec,
  invalidateRepoContext,
  mainTreeDiagnostics,
  ctxFor,
  dependentsOf,
  planDigest,
  refreshed,
  sessionOf,
  wrap,
} from './toolkit.js';
import { bindingOf } from './guard.js';
import { delegateApproval, loadAutomation, logEvent, policyAllows } from './automation.js';
import {
  abortOperation,
  beginOperation,
  completeOperation,
  faultPoint,
  markOperation,
  withAgentQueue,
} from './coordinator.js';

const TASK_ID = /^T-\d{3,}(\.\d+)*$/;
const MAX_DEPTH = 5;
/** Recipe library (04 §7): structure to copy, not a substitute for an AC. */
const RECIPES = {
  'schema:migration': { read_only: ['migrations'], scope_in: ['schema migration'], hint: 'migration reversibility + old-data read' },
  'api:contract': { read_only: ['docs/contracts'], scope_in: ['api contract'], hint: 'contract hash + compatibility assertion' },
  'feature:handler': { read_only: [], scope_in: [], hint: 'target command + exit code' },
  'refactor:rename': { read_only: [], scope_in: [], hint: 'repository-wide reference count is 0' },
  'docs:spec': { read_only: [], scope_in: [], hint: 'link and count checks' },
};

const VAGUE = /(优化一下|完善一下|搞一下|处理一下|improve it|refactor it)/i;

/** The one fix line every approval refusal prints. */
function approvalFix(code, taskId, config) {
  if (code === 'E_AUTOMATION_DENIED' || code === 'E_AUTOMATION_EXPIRED') {
    return `The automation lease is revoked or expired; a human runs /brigade automate on … or /brigade approve ${taskId}.`;
  }
  if (code === 'E_APPROVAL_STALE') {
    const hours = Number(config.approvalTtlHours) > 0 ? config.approvalTtlHours : 24;
    return `The approval no longer matches (plan or lease changed, or older than ${hours}h); a human re-runs /brigade approve ${taskId}.`;
  }
  return `A human runs /brigade approve ${taskId} or enables /brigade automate on --hours N [--merge] (the model cannot approve itself).`;
}

const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
};

/** Allocate or keep the slug for a logical agent id. */
function slugFor(mainRoot, agentId) {
  const ledger = loadAgentLedger(mainRoot, agentSlug(agentId));
  if (ledger?.agent_id === agentId) return ledger.slug ?? agentSlug(agentId);
  const taken = new Set();
  const dir = join(mainRoot, 'brigade', 'agents');
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const entry = readJson(join(dir, name));
      if (entry?.agent_id && entry.agent_id !== agentId) taken.add(entry.slug ?? name.replace(/\.json$/, ''));
    }
  } catch {
    /* no ledger yet */
  }
  return agentSlug(agentId, taken);
}

/** Upsert the agent ledger after a reservation/binding. */
function touchAgent(mainRoot, agentId, slug, node, patch = {}) {
  const existing = loadAgentLedger(mainRoot, slug) ?? {
    agent_id: agentId,
    slug,
    status: 'active',
    session_ids: [],
    nodes: [],
    domains: [],
    contracts: [],
    sync_commits: [],
    active_mutation: null,
    history: { turns: 0, tokens_est: 0, compactions: 0, source: 'est' },
    rev: 0,
  };
  const domains = new Set([...(existing.domains ?? []), ...(node.owned_paths?.write ?? [])]);
  const nodes = existing.nodes?.includes(node.task_id) ? existing.nodes : [...(existing.nodes ?? []), node.task_id];
  const sessionIds = new Set(existing.session_ids ?? []);
  if (node.assigned_agent?.session_id) sessionIds.add(node.assigned_agent.session_id);
  return saveAgentLedger(mainRoot, slug, {
    ...existing,
    ...patch,
    status: patch.status ?? 'active',
    nodes,
    domains: [...domains],
    session_ids: [...sessionIds],
    last_seen_at: nowIso(),
  });
}

/** Structural understanding gate (v3.2): shape only, never semantics. */
function assertUnderstanding(node, understanding) {
  if (!understanding || typeof understanding !== 'object') {
    fail(
      'E_UNDERSTANDING_MISSING',
      'brigade_claim needs understanding{goal, not_do, done}',
      'Restate the goal, what you must NOT do (from scope.out), and the acceptance ids with their expected results.',
    );
  }
  const goal = String(understanding.goal ?? '').trim();
  const notDo = String(understanding.not_do ?? '').trim();
  const done = understanding.done;
  if (goal === '' || notDo === '' || !Array.isArray(done) || done.length === 0) {
    fail(
      'E_UNDERSTANDING_MISSING',
      'understanding.goal, understanding.not_do and understanding.done are all required',
      'goal: one sentence; not_do: from scope.out; done: [{id, expect}] for every acceptance check.',
    );
  }
  const scopeOut = node.scope?.out ?? [];
  if (scopeOut.length === 0) {
    fail(
      'E_UNDERSTANDING_AMBIGUOUS',
      `${node.task_id} has an empty scope.out, so "not doing" cannot be stated`,
      'Ask the user (ask_user_question) what is out of scope, then brigade_update the node with scope.out.',
    );
  }
  const joined = scopeOut.join('；').toLowerCase();
  const normalizedNotDo = notDo.toLowerCase();
  const scopeTokens = new Set(scopeOut.flatMap(tokenize));
  const sharedTokens = tokenize(notDo).filter((token) => scopeTokens.has(token));
  const fromScope =
    scopeOut.some((item) => normalizedNotDo.includes(String(item).toLowerCase())) ||
    joined.includes(normalizedNotDo) ||
    normalizedNotDo.includes(joined) ||
    sharedTokens.length > 0;
  if (!fromScope) {
    fail(
      'E_UNDERSTANDING_AMBIGUOUS',
      `not_do is not drawn from scope.out (${scopeOut.join(' | ')})`,
      'Copy the boundary you are not allowed to cross from scope.out, in your own words but naming it.',
    );
  }
  const intent = String(node.intent ?? '').trim().toLowerCase();
  if (goal.toLowerCase() === intent || normalizedNotDo === joined) {
    fail(
      'E_UNDERSTANDING_AMBIGUOUS',
      'goal/not_do are a verbatim echo of intent/scope.out',
      'Say what you are actually going to do; an echo proves nothing and is rejected.',
    );
  }
  if (VAGUE.test(node.intent ?? '')) {
    fail(
      'E_UNDERSTANDING_AMBIGUOUS',
      `intent looks vague: "${node.intent}"`,
      'Ask the user for a decidable target before claiming, then update intent.',
    );
  }
  const acceptIds = new Set((node.accept ?? []).map((ac) => ac.id));
  const reported = done.filter((item) => item && acceptIds.has(item.id));
  if (reportedlyMissing(acceptIds, done)) {
    fail(
      'E_UNDERSTANDING_MISSING',
      `understanding.done must name every acceptance id (${[...acceptIds].join(', ')})`,
      'List each acceptance id with the exit code you expect it to produce.',
    );
  }
  if (reported.length !== done.length) {
    fail('E_UNDERSTANDING_MISSING', 'understanding.done names an acceptance id that is not on this node', 'Use the ids from brigade_query({view:"node"}).');
  }
}

function reportedlyMissing(acceptIds, done) {
  const named = new Set(done.map((item) => item?.id));
  return [...acceptIds].some((id) => !named.has(id));
}

/** Bigrams too generic to prove that a Chinese boundary came from scope.out. */
const UNDERSTANDING_STOP_BIGRAMS = new Set([
  '不改', '不做', '不动', '不写', '不碰', '不要', '不能', '不得', '文件', '内容',
  '任何', '其它', '其他', '范围', '发生',
]);

/** Path-like tokens and CJK bigrams shared between the stated boundary and scope.out. */
function tokenize(text) {
  const lower = String(text).toLowerCase();
  const tokens = new Set(
    (lower.match(/[a-z0-9_@.\-/]{2,}/g) ?? []).filter((token) => token.length >= 2),
  );
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let i = 0; i + 1 < run.length; i += 1) {
      const gram = run.slice(i, i + 2);
      if (!UNDERSTANDING_STOP_BIGRAMS.has(gram)) tokens.add(gram);
    }
  }
  return [...tokens];
}

/** Threshold check for a step: files, AC count, domains, level/kind. */
function checkStepSize(node, mainRoot) {
  // Level 1–3 are containers (board / sub-board / feature block); only level 4–5
  // is an executable step. The observed failure mode was a level-1 "step" whose
  // directory domains hid a stage-sized unit, so the plan was never executable.
  if (node.level < 4) {
    fail(
      'E_LEVEL_KIND',
      `${node.task_id} is kind=step at level ${node.level}; steps must be level 4–5`,
      'Register a container at level 1–3 and put executable steps at level 4 (or 5) under it.',
    );
  }
  // `max_files` is the step's declared ceiling, not just a close-time knob: a
  // plan that declares a bigger step is accepted here and only flagged as
  // W_STEP_SIZE_RAISED, while a plan that stays at the default is still held to
  // three files. Without this, a >3-file step could be planned (max_files=8) but
  // fail at plan time on the undeclared count — the audit's "two ceilings".
  const declared = Number(node.max_files ?? 3);
  const limit = Number.isInteger(declared) && declared >= 1 && declared <= 10 ? declared : 3;
  const files = (node.owned_paths?.write ?? []).filter((path) => /\.[A-Za-z0-9]+$/.test(path));
  if (files.length > limit) {
    fail(
      'E_STEP_TOO_BIG',
      `${node.task_id} declares ${files.length} files (limit ${limit})`,
      `Expand it into ≥2 smaller steps, each with its own acceptance check and one write domain, or declare max_files up to ${files.length} (max 10).`,
    );
  }
  if ((node.accept ?? []).length > 2) {
    fail('E_STEP_TOO_BIG', `${node.task_id} declares ${node.accept.length} acceptance checks (>2)`, 'Split it into steps with 1–2 checks each.');
  }
  // A directory prefix hides its real size until close. If the repository
  // already has more than three files under the declared roots, this is a
  // stage-sized unit and must be split before it can ever close.
  const write = node.owned_paths?.write ?? [];
  if (write.length > 0 && mainRoot) {
    const existing = new Set();
    for (const path of write) {
      const tracked = gitRaw(mainRoot, ['ls-files', '--', path]);
      for (const item of String(tracked.stdout ?? '').split(/\r?\n/).filter(Boolean)) existing.add(item);
    }
    for (const item of statusNames(mainRoot, write)) existing.add(item);
    if (existing.size > limit) {
      fail(
        'E_STEP_TOO_BIG',
        `${node.task_id} covers ${existing.size} existing files (limit ${limit}) under ${write.join(', ')}`,
        `Expand the step by directory/file, or declare max_files up to ${Math.min(existing.size, 10)}; a step must be able to close within its declared ceiling.`,
      );
    }
  }
}

/** Normalize one incoming node into a registry record. */
/**
 * Host-side acceptance criterion. A shell command can only prove "the command
 * exited 0"; a document gate needs countable facts. `judge` turns those facts
 * into a decidable check the host evaluates on the checkpoint commit:
 *   {file, min_han?, min_rows?, must_cite?, must_contain?}
 * (A real run passed `s.length>6000` while the document had 5263 Chinese
 * characters; that is exactly the gap this closes.)
 */
function normalizeJudge(ac, taskId, write) {
  const raw = ac.judge ?? {};
  const file = normalizeRel(raw.file ?? '');
  if (!file) {
    fail('E_AC_UNDECIDABLE', `${taskId}: ${ac.id} judge needs a repo-relative file`, 'judge:{file:"deliverables/x.md", min_han:6000}');
  }
  if (!(write ?? []).some((root) => isWithin(file, root) || isWithin(root, file))) {
    fail(
      'E_AC_UNDECIDABLE',
      `${taskId}: ${ac.id} judge.file ${file} is outside the declared write domain`,
      'The checked file must be inside owned_paths.write, or the step could never produce it.',
    );
  }
  const judge = { file };
  for (const key of ['min_han', 'max_han', 'min_rows']) {
    if (raw[key] === undefined) continue;
    const value = Number(raw[key]);
    if (!Number.isInteger(value) || value <= 0) {
      fail('E_AC_UNDECIDABLE', `${taskId}: ${ac.id} judge.${key} must be a positive integer`, 'Count to a whole number, e.g. min_han:6000 / max_han:9000.');
    }
    judge[key] = value;
  }
  if (judge.min_han !== undefined && judge.max_han !== undefined && judge.min_han > judge.max_han) {
    fail('E_AC_UNDECIDABLE', `${taskId}: ${ac.id} judge.min_han > judge.max_han`, 'A range must have a lower bound no larger than its upper bound.');
  }
  for (const key of ['must_cite', 'must_contain']) {
    if (raw[key] === undefined) continue;
    if (!Array.isArray(raw[key])) {
      fail('E_AC_UNDECIDABLE', `${taskId}: ${ac.id} judge.${key} must be an array`, 'List the required tokens/substrings.');
    }
    const values = raw[key].map((item) => String(item).trim()).filter(Boolean);
    if (values.length > 0) judge[key] = values;
  }
  if (Object.keys(judge).length === 1) {
    fail('E_AC_UNDECIDABLE', `${taskId}: ${ac.id} judge has no criterion`, 'Add at least one of min_han / max_han / min_rows / must_cite / must_contain.');
  }
  return judge;
}

function normalizeInput(input, { mainRoot, nodes, batchIds, mode }) {
  const parentId = input.parent_id ?? null;
  const parentNode = parentId ? nodes.get(parentId) ?? batchIds.get(parentId) : undefined;
  if (parentId && !parentNode) {
    fail('E_PARENT_MISSING', `parent ${parentId} is not registered`, 'Register the parent first (brigade_plan).');
  }
  const taskId = input.task_id ?? allocTaskId(new Map([...nodes, ...batchIds]), parentId);
  if (typeof taskId !== 'string' || !TASK_ID.test(taskId)) {
    fail('E_ID_CONFLICT', `task_id "${taskId}" does not match ^T-\\d{3,}(\\.\\d+)*$`, 'Use T-001, T-001.2, …');
  }
  if (nodes.has(taskId) || batchIds.has(taskId)) {
    fail('E_ID_CONFLICT', `task_id ${taskId} is already registered`, 'IDs are never reused: pick a new id, or update the existing node.');
  }
  if (parentId === taskId) fail('E_PARENT_MISSING', 'a node cannot be its own parent', 'Pick a different parent.');
  const write = (input.owned_paths?.write ?? []).map(normalizeRel);
  if (write.length === 0 || write.some((path) => path === null)) {
    fail('E_INVALID_PATH', `${taskId}: owned_paths.write must be non-empty repo-relative paths without '..'`, 'Declare the directory prefix or complete files you will write.');
  }
  const recipe = RECIPES[input.template] ?? undefined;
  // The 3-file checkpoint limit is a step-size guard, not a universal law: a
  // revision node legitimately touches report + references + checklist + log.
  // A node may declare a higher ceiling (1–10); >3 is flagged to the planner and
  // still counted by the host at close.
  const maxFiles = input.max_files === undefined ? 3 : Number(input.max_files);
  if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 10) {
    fail('E_STEP_TOO_BIG', `${taskId}: max_files must be an integer 1–10`, 'Keep a step small; 3 is the default.');
  }
  const kind = input.kind ?? (input.accept ? 'step' : 'container');
  const readOnly = (input.owned_paths?.read_only ?? recipe?.read_only ?? []).map(normalizeRel);
  if (readOnly.some((path) => path === null)) {
    fail('E_INVALID_PATH', `${taskId}: owned_paths.read_only contains an illegal path`, 'Use repo-relative paths without "..".');
  }
  // Containers never execute; only a step needs to name the interfaces it assumes.
  if (kind === 'step' && readOnly.length === 0 && !input.owned_paths?.read_only_none_reason) {
    fail('E_INVALID_PATH', `${taskId}: owned_paths.read_only must be non-empty or carry read_only_none_reason`, 'Name the interface you assume, or say why there is none.');
  }
  const parent = parentId ? nodes.get(parentId) ?? batchIds.get(parentId) : undefined;
  // Steps are level 4–5; containers are level 1–3. A step without an explicit
  // level defaults to 4 (a child under a deeper container may be level 5), so a
  // plain `brigade_plan({nodes:[{accept:...}]})` is executable without a trap.
  const level = Number(
    input.level ??
      (kind === 'step'
        ? Math.max(4, parent ? (parent.level ?? 1) + 1 : 4)
        : mode === 'direct'
          ? 1
          : parent
            ? (parent.level ?? 1) + 1
            : 1),
  );
  if (level > MAX_DEPTH) {
    fail('E_DEPTH_EXCEEDED', `${taskId} would sit at level ${level} (max ${MAX_DEPTH})`, 'Stop splitting and ask a human; L5 needs an explicit human decision.');
  }
  const seenAc = new Set();
  const accept = (input.accept ?? []).map((ac, index) => {
    const id = String(ac.id ?? `AC-${index + 1}`).trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) {
      fail('E_AC_UNDECIDABLE', `${taskId}: acceptance id "${id}" is not a safe path token`, 'Use 1–32 characters of letters, digits, _ or - (it names the evidence file).');
    }
    if (seenAc.has(id)) fail('E_AC_UNDECIDABLE', `${taskId}: duplicate acceptance id ${id}`, 'Give each check a unique id.');
    seenAc.add(id);
    return {
      id,
      ...(ac.judge ? { judge: normalizeJudge(ac, taskId, write) } : { cmd: ac.cmd, expect: ac.expect }),
    };
  });
  const scope = { in: input.scope?.in ?? recipe?.scope_in ?? [], out: input.scope?.out ?? [] };  const intent = String(input.intent ?? input.title ?? '');
  const record = {
    task_id: taskId,
    parent_id: parentId,
    root_session_id: null,
    tree_path: [],
    title: input.title ?? taskId,
    intent,
    scope,
    branch_path: `brigade/branches/${slugFor(mainRoot, input.agent_target ?? taskId.toLowerCase())}`,
    owned_paths: { write, read_only: readOnly, shared: (input.owned_paths?.shared ?? []).map(normalizeRel).filter(Boolean) },
    isolation: { kind: null, agent: null, agent_slug: null, path: null, base_commit: null },
    node_base: null,
    node_head: null,
    assigned_agent: null,
    affinity: {
      key: input.affinity_key ?? write[0]?.split('/').slice(0, 2).join('/') ?? null,
      tier: 'low',
      candidates: [],
    },
    status: 'planned',
    level,
    kind,
    flow: kind === 'step' ? input.flow ?? 'full' : null,
    order: Number(input.order ?? 0),
    children: [],
    depends_on: input.depends_on ?? [],
    serial_after: [],
    contracts: (input.contracts ?? [])
      .map((contract) => ({
        path: normalizeRel(contract?.path),
        hash: contract?.hash ?? null,
        assert: contract?.assert ?? null,
      }))
      .filter((contract) => contract.path),
    resources: (input.resources ?? []).map(String).filter(Boolean),
    memory_scope: {
      l2a_keys: input.memory_scope?.l2a_keys ?? [],
      l2b: null,
      l2c_refs: [],
    },
    accept,
    max_files: maxFiles,
    evidence: [],
    assessments: [],
    impacts: [],
    board_refs: [],
    approval: null,
    notes: [],
    lessons_used: [],
    merge: null,
    handoff: null,
    template: input.template ?? null,
    recipe_hint: recipe?.hint ?? null,
    created_at: nowIso(),
    updated_at: nowIso(),
    rev: 0,
  };
  if (kind === 'step') {
    if (accept.length < 1 || accept.length > 2) {
      fail('E_AC_UNDECIDABLE', `${taskId}: a step needs 1–2 acceptance checks`, 'Give each check a host command and an exit-code expectation.');
    }
    for (const ac of accept) {
      if (ac.judge) continue;
      if (!ac.cmd) fail('E_AC_UNDECIDABLE', `${taskId}: ${ac.id} has no cmd`, 'A text assertion cannot replace a command; add cmd + expect, or a host-side judge:{file,min_han,…}.');
      const parseExpect = parseExpectLocal;
      if (parseExpect(ac.expect) === undefined) {
        fail('E_AC_UNDECIDABLE', `${taskId}: ${ac.id} expect "${ac.expect}" is not an exit code`, 'Write it as "exit 0" (or another integer exit code).');
      }
    }
    if (!['full', 'fast'].includes(record.flow)) {
      fail('E_AC_UNDECIDABLE', `${taskId}: flow must be "full" or "fast"`, 'Publish-through-merge is full; leaf-only ephemeral is fast.');
    }
    if (record.flow === 'full' && scope.out.length === 0) {
      fail('E_UNDERSTANDING_AMBIGUOUS', `${taskId}: a full step needs a non-empty scope.out`, 'State what is out of scope; the understanding gate depends on it.');
    }
    if (intent.trim().length < 8) {
      fail('E_AC_UNDECIDABLE', `${taskId}: intent is too short to be decidable`, 'Write one sentence stating the measurable target.');
    }
    if (VAGUE.test(intent)) {
      fail('E_PLAN_VAGUE', `${taskId}: intent "${intent}" has no measurable target`, 'Replace it with a decidable outcome, e.g. "failed logins ≤ 5 per hour".');
    }
    checkStepSize(record, mainRoot);
  } else {
    if (accept.length > 0) {
      fail('E_AC_UNDECIDABLE', `${taskId}: containers do not carry acceptance checks`, 'Give the checks to the steps; the container completes when they are all done.');
    }
    if (level >= 4) {
      fail('E_LEVEL_KIND', `${taskId}: a container cannot sit at level ${level}`, 'Containers are level 1–3; executable steps are level 4–5.');
    }
    record.flow = null;
  }
  return record;
}

function parseExpectLocal(expect) {
  if (typeof expect === 'number' && Number.isInteger(expect)) return expect;
  if (typeof expect !== 'string') return undefined;
  const match = /^(?:exit(?:\s*code)?\s*[:=]?\s*)?(-?\d{1,3})$/.exec(expect.trim());
  return match ? Number(match[1]) : undefined;
}

/** Create the step / container tools. */
export function planTools({ resolveMainRoot, config, host }) {
  /**
   * Mid-project adoption gate: a worktree is created from HEAD, so uncommitted
   * or untracked changes under the node's own write/read-only surface would be
   * invisible to the agent and the acceptance checks. Refuse with the exact
   * baseline command instead of starting a doomed run.
   */
  function assertBaselineClean(mainRoot, node) {
    const changed = statusNames(mainRoot).filter((path) => !(path === 'brigade' || path.startsWith('brigade/')));
    const domains = [
      ...(node.owned_paths?.write ?? []),
      ...(node.owned_paths?.read_only ?? []),
      ...(node.contracts ?? []).map((contract) => contract.path).filter(Boolean),
    ];
    const hits = changed.filter((path) => domains.some((domain) => isWithin(path, domain) || isWithin(domain, path)));
    if (hits.length === 0) return;
    fail(
      'E_BASELINE_REQUIRED',
      `${node.task_id} 的写域/只读面在主树有未提交改动：${hits.join(', ')}`,
      `the agent worktree is created from HEAD and would not see these changes. Commit a baseline first: /brigade bootstrap --commit "baseline before ${node.task_id}" (or commit these paths yourself), then claim again.`,
      { paths: hits },
    );
  }

  /** A node with history belongs to the session that produced it. */
  function assertSessionRecoverable(node, session) {
    const owner = node.assigned_agent?.session_id;
    if (!owner || owner === session.id) return;
    if (!node.node_base && !node.node_head) return;
    const live = host?.isSessionLive?.(owner) === true;
    fail(
      'E_SESSION_RECOVERY_REQUIRED',
      live
        ? `${node.task_id} is still owned by live session ${owner}`
        : `${node.task_id} was owned by session ${owner}, which is no longer running, and this host offers no provable same-session resume`,
      'Keep the node blocked and its domain/worktree reserved; a human chooses salvage and reopens it as a new node. Automatic rebinding is refused.',
    );
  }

  const plan = {
    name: 'brigade_plan',
    description:
      'Register a slice of the plan (one registry file per node) with host pre-checks: parent, write-domain/resource overlap, cycles, container ≥2 children, step size, decidable checks. mode=direct|expand. Every created step stays planned until a human runs /brigade approve; accept[] items are cmd+expect or a host judge.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: { type: 'string', enum: ['direct', 'expand'], description: 'direct = the task is a step; expand = its children are the steps' },
        nodes: {
          type: 'array',
          description: 'Nodes to register, in parent-before-child order',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              task_id: { type: 'string', description: 'T-001 / T-001.2; allocated when omitted' },
              parent_id: { type: 'string', description: 'Parent task id; null/omitted for a root node' },
              title: { type: 'string' },
              intent: { type: 'string', description: 'Decidable goal, ≥8 chars' },
              scope: {
                type: 'object',
                additionalProperties: false,
                properties: { in: { type: 'array', items: { type: 'string' } }, out: { type: 'array', items: { type: 'string' } } },
              },
              owned_paths: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  write: { type: 'array', items: { type: 'string' }, description: 'Directory prefix or complete file paths' },
                  read_only: { type: 'array', items: { type: 'string' } },
                  shared: { type: 'array', items: { type: 'string' } },
                  read_only_none_reason: { type: 'string', description: 'Only when read_only is empty' },
                },
                required: ['write'],
              },
              depends_on: { type: 'array', items: { type: 'string' } },
              resources: {
                type: 'array',
                items: { type: 'string' },
                description: 'Exclusive resource locks, e.g. "port:5173" or "db:test"; overlapping live locks block the claim',
              },
              accept: {
                type: 'array',
                description: '1–2 checks, each with a host command and an exit-code expectation',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    id: { type: 'string' },
                    cmd: { type: 'string' },
                    expect: { type: 'string' },
                    judge: {
                      type: 'object',
                      additionalProperties: false,
                      description: 'Host-side check on a file instead of (or without) a shell command: counts and required tokens.',
                      properties: {
                        file: { type: 'string', description: 'Repo-relative path inside the write domain' },
                        min_han: { type: 'number', description: 'Minimum Chinese characters' },
                        max_han: { type: 'number', description: 'Maximum Chinese characters (upper bound)' },
                        min_rows: { type: 'number', description: 'Minimum markdown table rows' },
                        must_cite: { type: 'array', items: { type: 'string' }, description: 'Tokens that must appear, e.g. P114' },
                        must_contain: { type: 'array', items: { type: 'string' }, description: 'Substrings that must appear' },
                      },
                      required: ['file'],
                    },
                  },
                },
              },
              flow: { type: 'string', enum: ['full', 'fast'] },
              max_files: { type: 'number', description: 'Changed-file ceiling at close (default 3; 1–10)' },
              kind: { type: 'string', enum: ['container', 'step'] },
              level: { type: 'number', description: '1 板块 / 2 小板块 / 3 功能块 / 4 步骤 / 5 子步骤' },
              order: { type: 'number' },
              template: { type: 'string', enum: ['schema:migration', 'api:contract', 'feature:handler', 'refactor:rename', 'docs:spec'] },
              agent_target: { type: 'string', description: 'Pin an existing agent; omit to let reserve recall and reuse a candidate' },
              affinity_key: { type: 'string' },
              contracts: { type: 'array', items: { type: 'object', additionalProperties: true } },
              memory_scope: { type: 'object', additionalProperties: true },
            },
            required: ['title'],
          },
        },
      },
      required: ['nodes'],
    },
    output,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      return wrap(async () => {
        const { mainRoot } = ctxFor(exec);
        const mode = args.mode ?? 'expand';
        const inputs = Array.isArray(args.nodes) ? args.nodes : [];
        if (inputs.length === 0) fail('E_PARENT_MISSING', 'nodes[] is empty', 'Pass at least one node.');
        if (mode === 'direct' && inputs.length > 1) {
          fail('E_PLAN_VAGUE', 'mode="direct" accepts exactly one node', 'Use mode="expand" for a container plus its children.');
        }
        const nodes = loadRegistry(mainRoot);
        const batch = new Map();
        const created = [];
        const warnings = [];
        const blocked = [];
        for (const input of inputs) {
          const record = normalizeInput(input, { mainRoot, nodes, batchIds: batch, mode });
          record.root_session_id = sessionOf(exec).id || null;
          record.tree_path = [...(record.parent_id ? [record.parent_id] : []), record.task_id];
          // Pre-check ①: write-domain overlap against occupying nodes.
          // Containers never execute or claim, so their rollup domain is not a lock.
          const collisions = record.kind !== 'step' ? [] : [...nodes.values()].filter(
            (other) =>
              isOccupying(other) &&
              (other.owned_paths?.write ?? []).some((root) => record.owned_paths.write.some((path) => isWithin(path, root) || isWithin(root, path))),
          );
          if (collisions.length > 0) {
            blocked.push({ task_id: record.task_id, code: 'E_OVERLAP', with: collisions.map((node) => node.task_id) });
            continue;
          }
          // Pre-check ②: dependency existence.
          const missingDep = (record.depends_on ?? []).filter((id) => !nodes.has(id) && !batch.has(id));
          if (missingDep.length > 0) {
            blocked.push({ task_id: record.task_id, code: 'E_DEP_MISSING', missing: missingDep });
            continue;
          }
          batch.set(record.task_id, record);
        }
        // Structural checks over the whole batch plus the existing registry.
        const all = new Map([...nodes, ...batch]);
        for (const record of batch.values()) {
          if (record.kind === 'container') {
            const children = [...all.values()].filter((node) => node.parent_id === record.task_id);
            const existingParent = nodes.get(record.task_id);
            const total = children.length || (existingParent?.children ?? []).length;
            if (total < 2) {
              blocked.push({ task_id: record.task_id, code: 'E_CONTAINER_ONE_CHILD', fix: '折叠或补第二块' });
            }
          }
          if (record.kind === 'step' && !record.flow) {
            blocked.push({ task_id: record.task_id, code: 'E_AC_UNDECIDABLE' });
          }
          if (record.flow === 'fast' && dependentsOf(all, record.task_id).length > 0) {
            fail(
              'E_FAST_HAS_DEPENDENTS',
              `${record.task_id} is fast but has dependents: ${dependentsOf(all, record.task_id).map((node) => node.task_id).join(', ')}`,
              'Use flow=full for a predecessor with dependents, or remove the dependency.',
            );
          }
          const resourceClash = [...nodes.values()].filter(
            (other) =>
              other.task_id !== record.task_id &&
              isOccupying(other) &&
              (other.resources ?? []).some((resource) => record.resources.includes(resource)),
          );
          if (resourceClash.length > 0) {
            blocked.push({
              task_id: record.task_id,
              code: 'E_OVERLAP',
              resources: resourceClash.flatMap((other) => (other.resources ?? []).filter((r) => record.resources.includes(r))),
              with: resourceClash.map((other) => other.task_id),
            });
          }
        }
        // Cycle check over depends_on (the only edge a model may declare).
        const cycle = findCycle(all);
        if (cycle) fail('E_CYCLE', `depends_on cycle: ${cycle.join(' → ')}`, 'Break the cycle; a dependency graph must be a DAG.');
        // Memory loop + affinity are L2 features (`06` §8): below L2 the plan is
        // registration only, so recall and candidate ranking are skipped.
        const tier = loadPolicy(mainRoot).tier ?? 'L2';
        const automation = loadAutomation(mainRoot);
        const mainDirty = gitRaw(mainRoot, ['status', '--porcelain']).stdout.split(/\r?\n/).filter(Boolean).length;
        const degradedMemory = host?.hasMemory?.() === false;
        for (const record of batch.values()) {
          if (record.kind !== 'step' && record.flow !== 'full') continue;
          record.lessons_used = tier === 'L2' ? recallLessons(all, record) : [];
          record.affinity.candidates = tier === 'L2' ? affinityCandidates(mainRoot, record).slice(0, 3) : [];
          if (record.affinity.candidates[0]?.tier === 'high') record.affinity.tier = 'high';
          record.memory_scope.degraded = degradedMemory;
          if (mode === 'direct') record.level = record.level ?? 4;
          if (record.scope.out.length === 0) warnings.push({ task_id: record.task_id, code: 'W_NO_OUT' });
          const ignoredWrites = record.owned_paths.write.filter((path) => isIgnored(mainRoot, path));
          if (ignoredWrites.length > 0) {
            warnings.push({
              task_id: record.task_id,
              code: 'W_IGNORED_WRITE',
              paths: ignoredWrites,
              note: 'ignored by .gitignore: these changes are never committed or merged; name a tracked deliverable or add the file to brigade/bootstrap.json sync_after_publish',
            });
          }
          const missingFromHead = mainTreeDiagnostics(mainRoot, record).missing;
          if (missingFromHead.length > 0) {
            warnings.push({
              task_id: record.task_id,
              code: 'W_OWNED_UNTRACKED',
              paths: missingFromHead,
              note: 'these owned paths exist only in the main working tree, not in HEAD; the agent worktree will start without them',
            });
          }
          if (mainDirty > 0) {
            warnings.push({
              task_id: record.task_id,
              code: 'W_MAIN_DIRTY',
              dirty: mainDirty,
              note: 'the agent worktree is created from HEAD; uncommitted changes in the main tree are NOT visible to this node until committed',
            });
          }
          const docsOnly = record.owned_paths.write.every((path) => path === 'docs' || path.startsWith('docs/'));
          const tiny = record.owned_paths.write.length === 1 && !/\.[a-z0-9]+$/i.test(record.owned_paths.write[0]);
          if (record.flow === 'full' && (docsOnly || tiny) && dependentsOf(all, record.task_id).length === 0) {
            warnings.push({
              task_id: record.task_id,
              code: 'W_FLOW_FAST',
              note: 'a leaf docs/single-file step can use flow:"fast": verified candidate then ff publish (the human approval stays mandatory)',
            });
          }
          if (record.intent.length < 12) warnings.push({ task_id: record.task_id, code: 'W_INTENT_VAGUE' });
          if (record.max_files > 3) {
            warnings.push({
              task_id: record.task_id,
              code: 'W_STEP_SIZE_RAISED',
              max_files: record.max_files,
              note: 'this step may change more than the default 3 files; close counts the cumulative diff',
            });
          }
          if (tier !== 'L2') warnings.push({ task_id: record.task_id, code: 'W_TIER', tier, note: 'affinity/lessons are L2 features' });
          if (degradedMemory) warnings.push({ task_id: record.task_id, code: 'W_L2A_HINTS', note: 'l2a keys are hints only; scoped recall is not implemented' });
          // Every step starts planned. A human signature flips it to ready; the
          // only other writer is an automation lease the human enabled with
          // `/brigade automate`, and even then only inside the lease's bounds.
          record.status = 'planned';
          record.approval = null;
          const lease = automation ? policyAllows(record, automation) : { ok: false, reason: 'no automation lease' };
          if (automation && lease.ok) {
            record.approval = delegateApproval(automation, planDigest(record));
            record.status = 'ready';
            logEvent(mainRoot, {
              event: 'auto_approve',
              task_id: record.task_id,
              grant: automation.grant_id,
              paths: record.owned_paths.write,
            });
            warnings.push({
              task_id: record.task_id,
              code: 'W_AUTO_APPROVED',
              grant: automation.grant_id,
              note: automation.allow_merge
                ? 'inside the automation lease; merge also allowed'
                : 'inside the automation lease; merge still needs a human (allow_merge=false)',
            });
          } else {
            if (automation) {
              logEvent(mainRoot, {
                event: 'auto_denied',
                task_id: record.task_id,
                grant: automation.grant_id,
                reason: lease.reason,
              });
            }
            warnings.push({
              task_id: record.task_id,
              code: 'W_APPROVAL_PENDING',
              ...(automation ? { reason: lease.reason } : {}),
              fix: `/brigade approve ${record.task_id} (or --all to release every planned step)`,
            });
          }
        }
        // Persist parents before children so `children[]` is never dangling.
        // Sort by parent-chain depth, not id: same-length ids such as
        // T-329 (parent) / T-327 (child) made the id sort save the parent last
        // and overwrite the children that had just been appended.
        const depthOf = (record, seen) => {
          const parent = record.parent_id ? (batch.get(record.parent_id) ?? all.get(record.parent_id)) : undefined;
          if (!parent || seen.has(record.task_id)) return 0;
          seen.add(record.task_id);
          return 1 + depthOf(parent, seen);
        };
        const ordered = [...batch.values()]
          .map((record, index) => ({ record, index, depth: depthOf(record, new Set()) }))
          .sort((a, b) => a.depth - b.depth || a.index - b.index)
          .map((entry) => entry.record);
        for (const record of ordered) {
          // Use the live parent record: batch children are persisted one at a
          // time, and `all` still holds the pre-batch snapshot. Reading `all`
          // here would overwrite children with only the last child.
          const parent = record.parent_id ? (nodes.get(record.parent_id) ?? all.get(record.parent_id)) : undefined;
          if (parent) {
            const parentChildren = [...new Set([...(parent.children ?? []), record.task_id])];
            const savedParent = saveNode(mainRoot, { ...parent, children: parentChildren });
            nodes.set(savedParent.task_id, savedParent);
            all.set(savedParent.task_id, savedParent);
          }
          const saved = saveNode(mainRoot, { ...record, tree_path: treePathOf(all, record.task_id) });
          nodes.set(saved.task_id, saved);
          created.push({ task_id: saved.task_id, status: saved.status, kind: saved.kind, flow: saved.flow });
        }
        for (const record of batch.values()) {
          if (record.kind === 'step') {
            saveNode(mainRoot, { ...nodes.get(record.task_id), tree_path: treePathOf(nodes, record.task_id) });
          }
        }
        cascadeContainerDone(mainRoot);
        refreshed(mainRoot);
        const needsHuman = created
          .filter((entry) => entry.kind === 'step' && entry.status === 'planned' && nodes.get(entry.task_id)?.approval?.by !== 'delegate')
          .map((entry) => ({
            task_id: entry.task_id,
            action: `/brigade approve ${entry.task_id}`,
            reason: 'no step is claimable until a human (or an automation lease) writes approval',
          }));
        return { created, blocked, warnings, mode, tier, needs_human: needsHuman, main_tree: { dirty: mainDirty } };
      }, { label: 'brigade_plan' })(args, exec);
    },
  };

  const claim = {
    name: 'brigade_claim',
    description:
      'Two-phase claim: reserve_only=true (root) returns a 30-minute token and the isolation plan; the subagent binds with it plus understanding{goal,not_do,done}, gets its worktree and context_spec.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        reserve_only: { type: 'boolean' },
        reserve_token: { type: 'string' },
        handoff: {
          type: 'boolean',
          description: 'Re-reserve a blocked/doing node whose owning session the host reports as no longer live; keeps the worktree and node_head. Refused while the owner is still live.',
        },
        agent_target: { type: 'string', description: 'Logical agent id, e.g. dev-api:auth' },
        kind: { type: 'string', enum: ['reuse', 'spawn'] },
        include_context: { type: 'boolean', description: 'Also return context_spec on reserve (default false; the bound child receives it)' },
        understanding: {
          type: 'object',
          additionalProperties: false,
          properties: {
            goal: { type: 'string' },
            not_do: { type: 'string' },
            done: { type: 'array', items: { type: 'object', additionalProperties: true, properties: { id: { type: 'string' }, expect: { type: 'string' } }, required: ['id'] } },
          },
          required: ['goal', 'not_do', 'done'],
        },
      },
      required: ['task_id'],
    },
    output,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      return wrap(async () => {
        const { mainRoot, mainBranch } = ctxFor(exec);
        const session = sessionOf(exec);
        const nodes = loadRegistry(mainRoot);
        const node = nodes.get(String(args.task_id));
        if (!node) fail('E_PARENT_MISSING', `node ${args.task_id} is not registered`, 'brigade_plan it first.');
        if (node.kind === 'container') {
          fail('E_CONTAINER_NOT_EXECUTABLE', `${node.task_id} is a container`, 'Only kind=step executes; register a step under it.');
        }
        if (node.status === 'done' || node.status === 'abandoned') {
          fail('E_NOT_CLAIMED', `${node.task_id} is ${node.status}`, 'Open a new node for new work.');
        }
        if (args.reserve_only === true) {
          return reserve(node, nodes, { mainRoot, exec, args, session });
        }
        return bind(node, nodes, { mainRoot, mainBranch, exec, args, session });
      }, { label: 'brigade_claim' })(args, exec);
    },
  };

  async function reserve(node, nodes, { mainRoot, args, session }) {
    if (!session.isRoot) {
      fail('E_NOT_CLAIMED', 'reserve is an orchestrator step', 'A subagent binds with the reserve_token it was given; only the root session reserves.');
    }
    const handoff = args.handoff === true ? handoffNode(mainRoot, node, nodes, session) : undefined;
    if (handoff) node = nodes.get(node.task_id);
    assertSessionRecoverable(node, session);
    const approvalCode = approvalProblem(node, config.approvalTtlHours, loadAutomation(mainRoot));
    if (approvalCode) {
      fail(approvalCode, `${node.task_id} needs a current approval before claim`, approvalFix(approvalCode, node.task_id, config));
    }
    if (node.status !== 'ready') {
      fail('E_NOT_CLAIMED', `${node.task_id} is ${node.status}, not ready`, 'Wait for the pre-check to pass and the approval to land.');
    }
    assertBaselineClean(mainRoot, node);
    for (const depId of node.depends_on ?? []) {
      const dep = nodes.get(depId);
      if (!dep) fail('E_DEP_MISSING', `dependency ${depId} is missing`, 'Fix depends_on.');
      if (dep.status === 'merging') fail('E_DEP_NOT_MERGED', `dependency ${depId} is still merging`, 'Run brigade_merge for the upstream agent first.');
      if (dep.status !== 'done' && dep.status !== 'abandoned') {
        fail('E_DEP_MISSING', `dependency ${depId} is ${dep.status}, not done`, 'Only a published (done) dependency releases a claim.');
      }
    }
    if (node.flow === 'fast') {
      const dependents = dependentsOf(nodes, node.task_id).filter((other) => other.status !== 'done' && other.status !== 'abandoned');
      if (dependents.length > 0) {
        fail('E_FAST_HAS_DEPENDENTS', `${node.task_id} is fast but has dependents: ${dependents.map((other) => other.task_id).join(', ')}`, 'Use flow=full, or remove the dependency first.');
      }
    }
    // The agent is decided first: the same-agent serial exception is about who
    // owns the predecessor, so it cannot be evaluated before the target exists.
    // Recompute affinity at reserve time. Plan-time candidates are a snapshot:
    // a node planned before its siblings finish would otherwise never see them,
    // so the "default recall" path silently fell back to `dev-<task>`. The host
    // decides the candidate; the model still chooses to accept it or override.
    const recalled = handoff || args.agent_target ? [] : affinityCandidates(mainRoot, node).slice(0, 5);
    // Recall must not silently take a low-affinity agent just because it exists:
    // a real long run reused the layout agent for the integration step (low) and
    // for the revision step (medium). `reuseMinTier` (default medium) makes the
    // threshold explicit; below it the host spawns a clean `dev-<task>` instead.
    const tierRank = { high: 3, medium: 2, low: 1 };
    const reuseMinTier = ['high', 'medium', 'low'].includes(config.reuseMinTier) ? config.reuseMinTier : 'medium';
    const eligible = recalled.filter((candidate) => candidate.decision === 'reuse' && tierRank[candidate.tier] >= tierRank[reuseMinTier]);
    const recalledPick = eligible[0];
    const belowThreshold = !recalledPick && recalled.length > 0;
    const agentId = String(
      (handoff && node.isolation?.agent) || args.agent_target || recalledPick?.agent || `dev-${node.task_id.toLowerCase()}`,
    );
    const slug = slugFor(mainRoot, agentId);
    const collisions = [...nodes.values()].filter(
      (other) =>
        other.task_id !== node.task_id &&
        isOccupying(other) &&
        overlapsDomains(other.owned_paths?.write ?? [], node.owned_paths.write),
    );
    if (collisions.length > 0) {
      const sameAgentSerial = node.flow === 'full' &&
        collisions.every(
          (other) =>
            other.isolation?.agent === agentId &&
            other.status === 'merging' &&
            Boolean(other.node_head),
        );
      if (!sameAgentSerial) {
        fail(
          'E_OVERLAP',
          `write domain overlaps ${collisions.map((other) => `${other.task_id}(${other.status})`).join(', ')}`,
          'Wait for release, narrow the domain, or use the same-agent serial_after exception (predecessor must be merging with a committed node_head).',
        );
      }
    }
    const resourceClash = [...nodes.values()].filter(
      (other) =>
        other.task_id !== node.task_id &&
        isOccupying(other) &&
        (other.resources ?? []).some((resource) => (node.resources ?? []).includes(resource)),
    );
    if (resourceClash.length > 0) {
      fail(
        'E_OVERLAP',
        `resource lock already held: ${resourceClash
          .map((other) => `${other.task_id}(${(other.resources ?? []).join(',')})`)
          .join(', ')}`,
        'A build port/database is exclusive; wait for release or change the resource name.',
      );
    }
    const nonce = sha1(`${node.task_id}:${nowIso()}`).slice(0, 6);
    const branch = `brigade/agent/${slug}`;
    // A handoff must keep the original worktree/branch/base: creating a new
    // isolation plan would silently strand the work already on disk.
    const isolation =
      handoff && node.isolation
        ? { ...node.isolation, agent: agentId, agent_slug: node.isolation.agent_slug ?? slug }
        : node.flow === 'fast'
        ? {
            kind: 'ephemeral-worktree',
            agent: agentId,
            agent_slug: slug,
            path: `.worktrees/.fast/${node.task_id.toLowerCase()}-${nonce}`,
            branch: `brigade/fast/${node.task_id.toLowerCase()}-${nonce}`,
            base_commit: headOf(mainRoot),
          }
        : {
            kind: 'agent-worktree',
            agent: agentId,
            agent_slug: slug,
            path: `.worktrees/${slug}`,
            branch,
            base_commit: headOf(mainRoot),
          };
    assertWorktreeBranch(mainRoot, isolation);
    const token = sha1(`${node.task_id}:${session.id}:${nowIso()}:${Math.random()}`).slice(0, 24);
    const reservedUntil = new Date(Date.now() + 30 * 60_000).toISOString();
    const next = {
      ...node,
      isolation,
      assigned_agent: {
        target: agentId,
        kind: args.kind ?? (node.affinity?.tier === 'high' ? 'reuse' : 'spawn'),
        session_id: null,
        reserved_until: reservedUntil,
        reserve_token: token,
      },
      affinity: {
        ...(node.affinity ?? {}),
        key: node.affinity?.key ?? agentId,
        tier: recalledPick?.tier ?? node.affinity?.tier ?? 'low',
        candidates: recalled.length > 0 ? recalled : (node.affinity?.candidates ?? []),
      },
    };
    const saved = saveNode(mainRoot, next);
    nodes.set(saved.task_id, saved);
    touchAgent(mainRoot, agentId, slug, saved, { affinity_key: saved.affinity.key });
    refreshed(mainRoot);
    // A handoff must open a new session; a normal reserve can resume the
    // selected agent's latest host session instead of paying for a cold start.
    const priorSession = handoff
      ? undefined
      : recalledPick?.session_id ?? (loadAgentLedger(mainRoot, slug)?.session_ids ?? []).filter(Boolean).at(-1);
    // The root reserved the node; the bound child receives context_spec from
    // brigade_claim (bind). Repeating the whole brief in the reserve reply just
    // pays for it twice and bloats the root's context.
    const spec = args.include_context === true ? contextSpec(mainRoot, saved, nodes) : undefined;
    const bindCall = `brigade_claim({task_id:"${saved.task_id}", reserve_token:"${token}", understanding:{goal,not_do,done}})`;
    return {
      task_id: saved.task_id,
      reserve_token: token,
      expires_at: reservedUntil,
      isolation: saved.isolation,
      ...(handoff ? { handoff } : {}),
      affinity: {
        selected: agentId,
        source: handoff
          ? 'handoff'
          : args.agent_target
            ? 'explicit'
            : recalledPick
              ? 'host-recall'
              : belowThreshold
                ? 'spawn-below-reuseMinTier'
                : 'default',
        ...(priorSession ? { selected_session_id: priorSession } : {}),
        reuse_min_tier: reuseMinTier,
        tier: recalledPick?.tier,
        reasons: recalledPick?.reasons,
        need_delta: recalledPick?.need_delta,
        candidates: recalled.slice(0, 3),
      },
      ...(spec ? { context_spec: spec } : {}),
      next: `${handoff
        ? `Handoff armed for ${agentId}: start a NEW agent session and have it call ${bindCall}. It continues in the existing worktree (${saved.isolation?.path}), base and node_head unchanged.`
        : priorSession
          ? `Reuse agent ${agentId} (host session ${priorSession}): send this step to that existing agent; it calls ${bindCall}.`
          : `Start agent ${agentId}; it calls ${bindCall}.`} `
        + 'Final report: ≤6 lines (node | status | artifacts | risks); long findings in a file, no pasted bodies or interim messages.',
    };
  }

  /**
   * Handoff is a host fact, not a model claim: the registered owner must be
   * present in this process's live-agent list. An absent owner is what a restart
   * leaves behind — the long-task interruption that used to block a node forever.
   * The old worktree, node_base and node_head stay exactly where they were.
   */
  function handoffNode(mainRoot, node, nodes, session) {
    const owner = node.assigned_agent?.session_id;
    if (!owner || owner === session.id) return undefined;
    if (!['blocked', 'doing'].includes(node.status)) {
      fail(
        'E_NOT_CLAIMED',
        `${node.task_id} is ${node.status}; handoff applies only to blocked/doing`,
        'A merging node is finished by brigade_merge; a planned/ready node has no dead owner to displace.',
      );
    }
    if (host?.isSessionLive?.(owner) === true) {
      fail(
        'E_SESSION_RECOVERY_REQUIRED',
        `${node.task_id} is still owned by live session ${owner}`,
        'A live owner is never displaced; wait for it to finish, or ask a human to abandon/reopen the node.',
      );
    }
    const ids = [];
    for (const other of nodes.values()) for (const note of other.notes ?? []) ids.push(note.id);
    const saved = saveNode(mainRoot, {
      ...node,
      status: 'ready',
      blocked_reason: null,
      progress: { fingerprint: null, count: 0 },
      handoff: { from_session: owner, to_session: session.id, at: nowIso() },
      root_session_id: session.id,
      assigned_agent: { ...node.assigned_agent, session_id: null, reserved_until: null, reserve_token: null },
      notes: [
        ...(node.notes ?? []),
        {
          id: nextSeqId('N', ids),
          kind: 'decision',
          one_line: `handoff: session ${String(owner).slice(0, 8)} is gone; re-reserved by ${String(session.id).slice(0, 8)} with worktree, node_base and node_head preserved`,
          refs: [],
          status: 'draft',
          source: { task_id: node.task_id, agent: node.isolation?.agent ?? 'root', at: nowIso() },
          verified_by: null,
        },
      ],
    });
    nodes.set(saved.task_id, saved);
    refreshed(mainRoot);
    return { from_session: owner, to_session: session.id, at: saved.handoff.at, preserved: Boolean(node.isolation?.path) };
  }

  async function bind(node, nodes, { mainRoot, mainBranch, exec, args, session }) {
    if (!args.reserve_token || node.assigned_agent?.reserve_token !== args.reserve_token) {
      fail('E_NOT_CLAIMED', 'reserve_token does not match this node', 'Ask the orchestrator for a fresh brigade_claim({reserve_only:true}).');
    }
    if (node.assigned_agent?.reserved_until && new Date(node.assigned_agent.reserved_until).getTime() < Date.now()) {
      fail('E_NOT_CLAIMED', 'the reservation expired (30 minutes, lazy expiry)', 'Reserve again; the isolation plan is unchanged.');
    }
    const bound = bindingOf(nodes, session.id);
    const agentSlugForNode = node.assigned_agent?.agent_slug ?? slugFor(mainRoot, node.assigned_agent?.target ?? '');
    if (bound && bound.task_id !== node.task_id) {
      // Same-agent continuation: the same session closes into `merging` and
      // immediately takes the next chained node (02 §6 serial exception).
      const continuation = bound.status === 'merging' && bound.isolation?.agent_slug === agentSlugForNode;
      if (!continuation) {
        fail('E_OVERLAP', `this session is already bound to ${bound.task_id}`, 'Close it first; one session works one node at a time, unless the predecessor is merging for the same agent.');
      }
    }
    assertSessionRecoverable(node, session);
    assertUnderstanding(node, args.understanding);
    const approvalCode = approvalProblem(node, config.approvalTtlHours, loadAutomation(mainRoot));
    if (approvalCode) {
      fail(approvalCode, `${node.task_id} needs a current approval before claim`, approvalFix(approvalCode, node.task_id, config));
    }
    assertBaselineClean(mainRoot, node);
    const agentId = node.assigned_agent?.target;
    const slug = node.assigned_agent?.agent_slug ?? slugFor(mainRoot, agentId);
    const isolation = { ...(node.isolation ?? {}) };
    isolation.path = isolation.path ?? `.worktrees/${slug}`;
    isolation.agent = agentId;
    isolation.agent_slug = slug;
    let nodeBase = node.node_base ?? null;
    let syncCommit;

    await withAgentQueue(mainRoot, slug, async () => {
      const ops = [];
      try {
        if (node.flow === 'full') {
          const worktree = join(mainRoot, isolation.path);
          if (!isolation.branch) isolation.branch = `brigade/agent/${slug}`;
          assertWorktreeBranch(mainRoot, isolation);
          if (!tryExists(worktree)) {
            const op = beginOperation(mainRoot, {
              kind: 'full-claim',
              task_id: node.task_id,
              agent: agentId,
              agent_slug: slug,
              base: isolation.base_commit ?? headOf(mainRoot),
              path: isolation.path,
              ref: isolation.branch,
              phase: 'creating',
            });
            ops.push(op);
            mkdirSync(join(mainRoot, '.worktrees'), { recursive: true });
            addBranchWorktree(mainRoot, worktree, isolation.base_commit ?? headOf(mainRoot), isolation.branch);
            invalidateRepoContext();
            markOperation(mainRoot, op, 'created');
            faultPoint('claim-worktree-after-create');
          }
          // An existing worktree may predate the main tree's node_modules or
          // .venv (deps installed later); re-run bootstrap so each claim sees them.
          bootstrapWorktree(worktree, mainRoot);
          if (!nodeBase && !node.node_head) {
            // Only a node with no history syncs; a resumed node keeps its base.
            if (!sourceClean(worktree, ['brigade'])) {
              fail('E_WORKTREE_STALE', `agent worktree ${isolation.path} is dirty`, 'Commit or discard the worktree changes; a claim never syncs over dirty state.');
            }
            const syncOp = beginOperation(mainRoot, {
              kind: 'claim-sync',
              task_id: node.task_id,
              agent: agentId,
              agent_slug: slug,
              base: headOf(worktree),
              expected_base: mainBranch,
              path: isolation.path,
              ref: isolation.branch,
              phase: 'merging',
            });
            ops.push(syncOp);
            const merge = await mergeMain(worktree, mainBranch, agentId);
            syncCommit = merge.commit;
            nodeBase = headOf(worktree);
            markOperation(mainRoot, syncOp, 'merged', { publish_head: syncCommit ?? nodeBase });
            faultPoint('claim-sync-after-merge');
          } else {
            nodeBase = node.node_base;
          }
        } else {
          const worktree = join(mainRoot, isolation.path);
          // A fast reservation may sit behind a prior fast publish. Pin the
          // candidate to the CURRENT main at bind, not to the reserve-time base;
          // otherwise every later reservation is born stale (observed: alpha
          // publishes, beta/gamma then E_MAIN_BASE_MOVED).
          const fastBase = headOf(mainRoot);
          const created = !tryExists(worktree);
          assertWorktreeBranch(mainRoot, isolation);
          if (created) {
            const op = beginOperation(mainRoot, {
              kind: 'fast-claim',
              task_id: node.task_id,
              agent: agentId,
              agent_slug: slug,
              base: fastBase,
              path: isolation.path,
              ref: isolation.branch,
              phase: 'creating',
            });
            ops.push(op);
            mkdirSync(join(mainRoot, '.worktrees', '.fast'), { recursive: true });
            try {
              addBranchWorktree(mainRoot, worktree, fastBase, isolation.branch);
            } catch (error) {
              fail('E_FAST_UNAVAILABLE', `could not create the temporary candidate worktree: ${String(error.message ?? error)}`, 'Repair Git, or use flow=full; inplace is not allowed.');
            }
            invalidateRepoContext();
            markOperation(mainRoot, op, 'created');
            faultPoint('fast-claim-after-create');
          }
          bootstrapWorktree(worktree, mainRoot);
          if (created) {
            isolation.base_commit = fastBase;
            nodeBase = fastBase;
          } else {
            nodeBase = node.node_base ?? headOf(worktree);
            isolation.base_commit = isolation.base_commit ?? nodeBase;
          }
        }
        const ledger = loadAgentLedger(mainRoot, slug);
        // Same-agent serial chaining (`02` §6): only a `merging` predecessor whose
        // node_head is an ancestor of this node_base may be continued, and the
        // host (never the model) records serial_after[].
        const serialAfter = [];
        if (node.flow === 'full') {
          const predecessors = [...nodes.values()].filter(
            (other) =>
              other.task_id !== node.task_id &&
              other.isolation?.agent_slug === slug &&
              other.status === 'merging' &&
              other.node_head &&
              overlapsDomains(other.owned_paths?.write ?? [], node.owned_paths.write),
          );
          for (const predecessor of predecessors) {
            if (!isAncestor(mainRoot, predecessor.node_head, nodeBase)) {
              fail(
                'E_SERIAL_PREDECESSOR',
                `${predecessor.task_id}.node_head is not an ancestor of this node_base`,
                'The predecessor was reset or the worktree diverged; salvage and reverify instead of chaining.',
              );
            }
            serialAfter.push(predecessor.task_id);
          }
        }
        if (syncCommit) {
          touchAgent(mainRoot, agentId, slug, node, {
            sync_commits: [...new Set([...(ledger?.sync_commits ?? []), syncCommit])],
          });
        }
        const next = {
          ...node,
          isolation,
          node_base: nodeBase,
          status: 'doing',
          serial_after: [...new Set([...(node.serial_after ?? []), ...serialAfter])],
          assigned_agent: { ...node.assigned_agent, session_id: session.id, reserved_until: null, reserve_token: null },
          affinity: { ...(node.affinity ?? {}), key: agentId },
          memory_scope: { ...(node.memory_scope ?? {}), l2b: `brigade/branches/${slug}/_memory.md` },
          branch_path: `brigade/branches/${slug}`,
        };
        const saved = saveNode(mainRoot, next);
        nodes.set(saved.task_id, saved);
        touchAgent(mainRoot, agentId, slug, saved, { status: 'active' });
        for (const op of ops) completeOperation(mainRoot, op, { session: session.id });
        refreshed(mainRoot);
      } catch (error) {
        // The worktree is retained; only the intent is retired so the next claim
        // is not blocked by an operation that changed no publishable state.
        for (const op of ops) abortOperation(mainRoot, op, String(error?.code ?? error?.message ?? error).slice(0, 160));
        throw error;
      }
    });

    const saved = loadRegistry(mainRoot).get(node.task_id);
    const spec = contextSpec(mainRoot, saved, nodes);
    return {
      task_id: saved.task_id,
      node_base: saved.node_base,
      isolation: saved.isolation,
      context_spec: spec,
      next: `Work only inside ${saved.isolation.path} (your cwd). Run brigade_evidence for a precheck, then brigade_close with a summary and at least one note.`,
    };
  }

  return [plan, claim];
}

function tryExists(path) {
  return existsSync(path);
}

/** Never reuse `.worktrees/<slug>` when it is checked out on another branch. */
function assertWorktreeBranch(mainRoot, isolation) {
  if (!isolation?.path || !isolation?.branch) return;
  const worktree = join(mainRoot, isolation.path);
  if (!tryExists(worktree)) return;
  const actual = checkedOutBranch(worktree);
  if (actual === isolation.branch) return;
  fail(
    'E_WORKTREE_BRANCH_MISMATCH',
    `existing worktree ${isolation.path} is on ${actual || 'a detached or unreadable HEAD'}, expected ${isolation.branch}`,
    `Remove or relocate ${isolation.path} (git worktree remove --force <path>) or use another agent_target; a claim never reuses a worktree on a different branch.`,
  );
}

/** Two write domains meet when either contains the other (segment boundary). */
function overlapsDomains(a, b) {
  return a.some((left) => b.some((right) => isWithin(left, right) || isWithin(right, left)));
}

/** Merge the main branch into an agent worktree; conflicts abort and refuse. */
async function mergeMain(worktree, mainBranch, agentId) {
  const before = headOf(worktree);
  const result = gitRaw(worktree, ['merge', mainBranch, '-m', `[brigade-sync] ${agentId}`, '--no-edit']);
  if (result.code !== 0) {
    gitRaw(worktree, ['merge', '--abort']);
    
    throw new brigadeError(
      'E_WORKTREE_STALE',
      `syncing ${mainBranch} into the agent worktree conflicted; the merge was aborted`,
      'Never hand-resolve a claim sync: salvage + rebase + reverify is the only way to absorb new main.',
    );
  }
  const after = headOf(worktree);
  return { commit: after === before ? undefined : after };
}

function findCycle(nodes) {
  const state = new Map();
  const stack = [];
  const visit = (id) => {
    if (state.get(id) === 'done') return undefined;
    if (state.get(id) === 'visiting') {
      const index = stack.indexOf(id);
      return [...stack.slice(index), id];
    }
    const node = nodes.get(id);
    if (!node) return undefined;
    state.set(id, 'visiting');
    stack.push(id);
    for (const dep of [...(node.depends_on ?? []), ...(node.serial_after ?? [])]) {
      const cycle = visit(dep);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(id, 'done');
    return undefined;
  };
  for (const id of nodes.keys()) {
    const cycle = visit(id);
    if (cycle) return cycle;
  }
  return undefined;
}

function recallLessons(nodes, record) {
  const hits = [];
  for (const node of nodes.values()) {
    for (const note of node.notes ?? []) {
      if (note.status !== 'verified' || note.kind === 'revoked') continue;
      const refs = note.refs ?? [];
      const pathHit = refs.some((ref) => record.owned_paths.write.some((path) => isWithin(path, ref) || isWithin(ref, path)));
      const keyHit = record.affinity?.key && node.affinity?.key === record.affinity.key;
      if (pathHit || keyHit) hits.push(note.id);
    }
  }
  return [...new Set(hits)].slice(0, 5);
}

export { mergeMain, slugFor, touchAgent };
