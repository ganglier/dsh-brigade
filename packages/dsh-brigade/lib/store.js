/**
 * The registry is the source of truth (L3): one JSON file per node under
 * `brigade/registry/`, plus the agent affinity ledger and the durable operation
 * intents. `_memory.md`, `TREE.md` and `.derived/index.json` are projections
 * that can be deleted and rebuilt at any time.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brigadeError, nowIso, readJson, stableStringify, writeJsonAtomic, sha1, localDay } from './util.js';
import { branchDocs, branchSlug } from './handoff.js';

/** Directory map for one canonical repository. */
export function brigadePaths(mainRoot) {
  const root = join(mainRoot, 'brigade');
  return {
    root,
    tree: join(root, 'TREE.md'),
    policy: join(root, 'policy.json'),
    registry: join(root, 'registry'),
    operations: join(root, 'operations'),
    branches: join(root, 'branches'),
    inbox: join(root, 'inbox'),
    rejected: join(root, 'rejected'),
    salvage: join(root, 'salvage'),
    broadcast: join(root, 'broadcast'),
    receipts: join(root, 'broadcast', 'receipts'),
    board: join(root, 'board'),
    agents: join(root, 'agents'),
    rootLog: join(root, 'root-log'),
    derived: join(root, '.derived'),
    writes: join(root, '.derived', 'writes'),
    denied: join(root, '.derived', 'denied'),
    receiptsDerived: join(root, '.derived', 'receipts'),
    worktrees: join(mainRoot, '.worktrees'),
    lock: join(mainRoot, '.brigade.lock'),
  };
}

/** Create every directory the tools may write into. */
export function ensureLayout(mainRoot) {
  const paths = brigadePaths(mainRoot);
  for (const dir of [
    paths.root,
    paths.registry,
    paths.operations,
    paths.branches,
    paths.inbox,
    paths.rejected,
    paths.salvage,
    paths.broadcast,
    paths.receipts,
    paths.board,
    paths.agents,
    paths.rootLog,
    paths.derived,
    paths.writes,
    paths.denied,
    paths.receiptsDerived,
    paths.worktrees,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  if (!existsSync(paths.policy)) {
    writeJsonAtomic(paths.policy, defaultPolicy());
  }
  return paths;
}

/** Policy: obligation tier plus provider choices; humans change the tier. */
export function defaultPolicy() {
  return {
    obligation: 'write_before_assess',
    tier: 'L2',
    providers: {},
    updated_at: nowIso(),
    changed_by: 'default',
  };
}

export function loadPolicy(mainRoot) {
  return readJson(brigadePaths(mainRoot).policy, defaultPolicy());
}

/** Persist repository policy (tier, providers, automation lease). */
export function savePolicy(mainRoot, policy) {
  const paths = brigadePaths(mainRoot);
  mkdirSync(paths.root, { recursive: true });
  const next = { ...policy, updated_at: nowIso() };
  writeJsonAtomic(paths.policy, next);
  return next;
}

/** Read one registry file. */
function readNodeFile(file) {
  const node = readJson(file);
  if (node && typeof node.task_id === 'string') return node;
  return undefined;
}

/** All nodes, keyed by id. Missing directories mean an empty registry. */
const registryCache = new Map(); // mainRoot(lower) -> { stamp, nodes }

export function invalidateRegistry(mainRoot) {
  registryCache.delete(mainRoot.toLowerCase());
}

function registryStamp(dir) {
  try {
    return statSync(dir).mtimeMs;
  } catch {
    return 0;
  }
}

export function loadRegistry(mainRoot, { fresh = false } = {}) {
  const dir = brigadePaths(mainRoot).registry;
  const key = mainRoot.toLowerCase();
  const stamp = registryStamp(dir);
  if (!fresh) {
    const cached = registryCache.get(key);
    if (cached && cached.stamp === stamp) return new Map(cached.nodes);
  }
  const nodes = new Map();
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json') || name.endsWith('.tmp') || name.includes('.tmp-')) continue;
      const node = readNodeFile(join(dir, name));
      if (node) nodes.set(node.task_id, node);
    }
  }
  registryCache.set(key, { stamp: registryStamp(dir), nodes });
  return new Map(nodes);
}

/** Synchronous registry read for the write guard (it cannot await). */
export function loadRegistrySync(mainRoot) {
  return loadRegistry(mainRoot);
}

const registryFile = (mainRoot, taskId) => join(brigadePaths(mainRoot).registry, `${taskId}.json`);

/** Persist one node and bump `rev`. */
export function saveNode(mainRoot, node, { bumpRev = true } = {}) {
  const next = { ...node };
  if (bumpRev) next.rev = Number(node.rev ?? 0) + 1;
  next.updated_at = nowIso();
  if (!next.created_at) next.created_at = next.updated_at;
  writeJsonAtomic(registryFile(mainRoot, next.task_id), next);
  invalidateRegistry(mainRoot);
  return next;
}

/** Load-modify-save with an `expected_rev` fence. */
export function updateNode(mainRoot, taskId, expectedRev, mutate) {
  const nodes = loadRegistry(mainRoot);
  const current = nodes.get(taskId);
  if (!current) {
    throw new brigadeError('E_PARENT_MISSING', `node ${taskId} is not in the registry`, 'brigade_plan it first.');
  }
  if (expectedRev !== undefined && Number(expectedRev) !== Number(current.rev)) {
    throw new brigadeError(
      'E_REV_CONFLICT',
      `${taskId} is at rev ${current.rev}, not ${expectedRev}`,
      'Re-read the node with brigade_query, then retry with the current rev.',
    );
  }
  let draft = structuredClone(current);
  const replace = mutate(draft) ?? draft;
  draft = replace;
  const saved = saveNode(mainRoot, draft);
  nodes.set(saved.task_id, saved);
  return saved;
}

// The fence error above is the only reason this module imports brigadeError.

/** Agent ledger (`brigade/agents/<slug>.json`). */
export function loadAgentLedger(mainRoot, slug) {
  return readJson(join(brigadePaths(mainRoot).agents, `${slug}.json`), undefined);
}

export function saveAgentLedger(mainRoot, slug, ledger) {
  const next = { ...ledger, rev: Number(ledger.rev ?? 0) + 1, updated_at: nowIso() };
  writeJsonAtomic(join(brigadePaths(mainRoot).agents, `${slug}.json`), next);
  return next;
}

export function loadAllAgents(mainRoot) {
  const dir = brigadePaths(mainRoot).agents;
  const result = [];
  if (!existsSync(dir)) return result;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const ledger = readJson(join(dir, name));
    if (ledger?.agent_id) result.push(ledger);
  }
  return result;
}

/** Durable operation intents. Written before every Git mutation. */
export function loadOperations(mainRoot) {
  const dir = brigadePaths(mainRoot).operations;
  const result = [];
  if (!existsSync(dir)) return result;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const op = readJson(join(dir, name));
    if (op?.op_id) result.push(op);
  }
  return result;
}

export function writeOperation(mainRoot, op) {
  const paths = brigadePaths(mainRoot);
  mkdirSync(paths.operations, { recursive: true });
  const next = { ...op, updated_at: nowIso() };
  writeJsonAtomic(join(paths.operations, `${next.op_id}.json`), next);
  return next;
}

/** Re-read one intent from disk (the caller's snapshot may be several phases old). */
export function loadOperation(mainRoot, opId) {
  return readJson(join(brigadePaths(mainRoot).operations, `${opId}.json`), undefined);
}

export function finishOperation(mainRoot, op, phase = 'completed') {
  return writeOperation(mainRoot, { ...op, phase });
}

/** Remove a completed intent after keeping an audit copy in `.derived/`. */
export function dropOperation(mainRoot, op) {
  const file = join(brigadePaths(mainRoot).operations, `${op.op_id}.json`);
  if (!existsSync(file)) return;
  const paths = brigadePaths(mainRoot);
  const doneDir = join(paths.derived, 'operations-done');
  mkdirSync(doneDir, { recursive: true });
  writeFileSync(join(doneDir, `${op.op_id}.json`), `${JSON.stringify(op, null, 2)}\n`);
  rmSync(file, { force: true });
}

/** `T-001`, `T-001.2`, … allocation below a parent. */
export function allocTaskId(nodes, parentId) {
  const siblings = [...nodes.values()].filter((node) => (node.parent_id ?? null) === (parentId ?? null));
  if (!parentId) {
    let max = 0;
    for (const node of nodes.values()) {
      const match = /^T-(\d+)$/.exec(node.task_id);
      if (match) max = Math.max(max, Number(match[1]));
    }
    return `T-${String(max + 1).padStart(3, '0')}`;
  }
  const parent = nodes.get(parentId);
  if (!parent) return undefined;
  const prefix = `${parentId}.`;
  let max = 0;
  for (const node of nodes.values()) {
    if (!node.task_id.startsWith(prefix)) continue;
    const rest = node.task_id.slice(prefix.length);
    if (/^\d+$/.test(rest)) max = Math.max(max, Number(rest));
  }
  for (const child of parent.children ?? []) {
    if (!child.startsWith(prefix)) continue;
    const rest = child.slice(prefix.length);
    if (/^\d+$/.test(rest)) max = Math.max(max, Number(rest));
  }
  return `${prefix}${max + 1}`;
}

/** Ancestor ids from the root down to `taskId`. */
export function treePathOf(nodes, taskId) {
  const path = [];
  let current = nodes.get(taskId);
  let guard = 0;
  while (current && guard < 64) {
    path.unshift(current.task_id);
    current = current.parent_id ? nodes.get(current.parent_id) : undefined;
    guard += 1;
  }
  return path;
}

/** Reserved, in progress, blocked-with-unmerged-work, merging and recovery. */
export function isOccupying(node, now = Date.now()) {
  if (!node) return false;
  if (node.status === 'doing' || node.status === 'merging') return true;
  if (node.status === 'blocked' && (node.node_base || node.node_head)) return true;
  if (node.status === 'ready' && node.assigned_agent?.reserved_until) {
    return new Date(node.assigned_agent.reserved_until).getTime() > now;
  }
  return false;
}

/**
 * Executable steps of a running brigade workflow. Containers are rollups only;
 * a workflow whose steps are all done must stop affecting the repository.
 */
export function activeWorkflowFor(nodes, facts) {
  const active = [...nodes.values()].filter(
    (node) => node.kind === 'step' && !['done', 'abandoned'].includes(node.status),
  );
  const key = facts.isRoot ? facts.sessionId : facts.parentSession;
  return {
    active: active.length > 0,
    steps: active.filter((node) => !node.root_session_id || (key && node.root_session_id === key)),
  };
}

/** Nodes whose write domains overlap the given paths. */
export function overlappingNodes(nodes, paths, options = {}) {
  const exclude = new Set(options.exclude ?? []);
  const now = options.now ?? Date.now();
  const result = [];
  for (const node of nodes.values()) {
    if (exclude.has(node.task_id)) continue;
    if (!isOccupying(node, now) && !options.includeNonOccupying) continue;
    const write = node.owned_paths?.write ?? [];
    if (write.some((root) => paths.some((path) => overlapsRel(path, root)))) result.push(node);
  }
  return result;
}

function overlapsRel(a, b) {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

/** All nodes with `contracts` pointing at `path` (the contract join). */
export function nodesUsingContract(nodes, path) {
  return [...nodes.values()].filter((node) =>
    (node.contracts ?? []).some((contract) => contract.path?.toLowerCase() === path.toLowerCase()),
  );
}

/** Directory adjacency: same write root or same parent directory. */
export function nodesAdjacent(nodes, paths, exclude = new Set()) {
  const result = [];
  for (const node of nodes.values()) {
    if (exclude.has(node.task_id)) continue;
    if (node.status === 'done' || node.status === 'abandoned') continue;
    const write = node.owned_paths?.write ?? [];
    if (write.some((root) => paths.some((path) => overlapsRel(path, root)))) result.push(node);
    else if (write.some((root) => paths.some((path) => sameParent(path, root)))) result.push(node);
  }
  return result;
}

function sameParent(a, b) {
  const pa = a.includes('/') ? a.slice(0, a.lastIndexOf('/')) : '';
  const pb = b.includes('/') ? b.slice(0, b.lastIndexOf('/')) : '';
  return pa !== '' && pa === pb;
}

/** Containers become `done` once every child is done; no model call. */
export function cascadeContainerDone(mainRoot) {
  const nodes = loadRegistry(mainRoot);
  let changed = 0;
  let pass = 0;
  do {
    changed = 0;
    for (const node of nodes.values()) {
      if (node.kind !== 'container' || node.status === 'done' || node.status === 'abandoned') continue;
      const children = (node.children ?? []).map((id) => nodes.get(id)).filter(Boolean);
      if (children.length > 0 && children.every((child) => child.status === 'done' || child.status === 'abandoned')) {
        const saved = saveNode(mainRoot, { ...node, status: 'done' });
        nodes.set(saved.task_id, saved);
        changed += 1;
        pass += 1;
      }
    }
  } while (changed > 0 && pass < 64);
  return nodes;
}

/** Rewrite the derived TREE.md (≤4KB, folded when larger). */
export function renderTree(mainRoot) {
  const nodes = loadRegistry(mainRoot);
  const paths = brigadePaths(mainRoot);
  const roots = [...nodes.values()].filter((node) => !node.parent_id).sort(byOrder);
  const lines = ['# brigade tree', ''];
  const counts = {};
  for (const node of nodes.values()) counts[node.status] = (counts[node.status] ?? 0) + 1;
  lines.push(`nodes=${nodes.size} ${Object.entries(counts).map(([k, v]) => `${k}:${v}`).join(' ')}`);
  lines.push('');
  const walk = (node, depth) => {
    const indent = '  '.repeat(depth);
    const domain = (node.owned_paths?.write ?? []).join(',');
    lines.push(`${indent}- ${node.task_id} [${node.status}] ${node.title ?? ''}${domain ? ` {${domain}}` : ''}`);
    if (depth >= 6) return;
    for (const childId of (node.children ?? []).sort()) {
      const child = nodes.get(childId);
      if (child) walk(child, depth + 1);
    }
  };
  for (const root of roots) walk(root, 0);
  let text = `${lines.join('\n')}\n`;
  if (text.length > 4096) {
    const open = [...nodes.values()]
      .filter((node) => node.status === 'doing' || node.status === 'merging' || node.status === 'blocked')
      .map((node) => `- ${node.task_id} [${node.status}] ${node.title ?? ''}`);
    text = ['# brigade tree', '', `nodes=${nodes.size} [truncated]`, '', '## active', ...open, ''].join('\n');
  }
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(paths.tree, text);
  return text;
}

const byOrder = (a, b) => Number(a.order ?? 0) - Number(b.order ?? 0) || a.task_id.localeCompare(b.task_id);

/** Render `_memory.md` for a branch (≤60 lines, from registry + notes + evidence). */
export function renderMemory(mainRoot, node, evidence = [], diffStat = []) {
  const paths = brigadePaths(mainRoot);
  const slug = branchSlug(node);
  const dir = join(paths.branches, slug);
  mkdirSync(join(dir, 'docs'), { recursive: true });
  mkdirSync(join(dir, 'evidence'), { recursive: true });
  const notes = (node.notes ?? []).filter((note) => note.kind !== 'revoked');
  const docs = branchDocs(mainRoot, node);
  const lines = [
    `# 分支简报：${node.task_id} · ${node.title ?? ''}`,
    '',
    '## 目标与边界',
    `- 做什么：${node.intent ?? ''}`,
    `- 不做什么：${(node.scope?.out ?? []).join('；') || '（未声明）'}`,
    '',
    '## 最后交接',
    ...(node.last_summary ? [`- ${String(node.last_summary).replace(/\s+/g, ' ').trim().slice(0, 300)}`] : ['- 尚无']),
    '',
    '## 独占写域（与注册表一致，冲突以注册表为准）',
    ...(node.owned_paths?.write ?? []).map((path) => `- ${path}`),
    '',
    '## 依赖指针（读取而非复制）',
    ...((node.depends_on ?? []).length > 0 ? node.depends_on.map((id) => `- ${id}`) : ['- 无']),
    ...((node.contracts ?? []).length > 0
      ? node.contracts.map((c) => `- ${c.path}${c.version ? ` ${c.version}` : ''}${c.hash ? ` ${c.hash}` : ''}`)
      : []),
    '',
    '## 验收',
    ...(node.accept ?? []).map((ac) => `- ${ac.id}: \`${ac.cmd}\` → ${ac.expect}`),
    '',
    '## 决策与坑（最近 8 条）',
    ...notes.slice(-8).map((note) => `- [${note.kind}] ${note.one_line}`),
    ...(notes.length === 0 ? ['- 无'] : []),
    '',
    '## 分支文档（读取而非复制）',
    ...(docs.length > 0 ? docs.slice(-4).map((doc) => `- ${doc}`) : ['- 无']),
    '',
    '## 证据（最近 4 条）',
    ...evidence.slice(-4).map((ev) => `- ${ev.ac} ${ev.phase} exit=${ev.exit} commit=${String(ev.commit ?? '').slice(0, 8)}`),
    ...(evidence.length === 0 ? ['- 尚无'] : []),
    '',
    '## 对外影响',
    ...(node.impacts ?? []).slice(-2).map((impact) => `- ${impact.predicted_change ?? ''}`),
    ...(node.assessments ?? []).slice(-2).map((assessment) => `- assess ${assessment.id}: ${assessment.predicted_change ?? ''}`),
    ...((node.impacts ?? []).length === 0 && (node.assessments ?? []).length === 0 ? ['- 无'] : []),
    '',
    '## diff 统计',
    ...(diffStat.length > 0 ? diffStat.slice(0, 6).map((file) => `- ${file}`) : ['- 无']),
    '',
  ];
  const clipped = lines.slice(0, 60);
  const file = join(dir, '_memory.md');
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${clipped.join('\n')}\n`);
  return { file, rel: `brigade/branches/${slug}/_memory.md` };
}

/** Append a root agent action record (append-only, no read-modify-write). */
export function appendRootLog(mainRoot, record) {
  const paths = brigadePaths(mainRoot);
  mkdirSync(paths.rootLog, { recursive: true });
  const file = join(paths.rootLog, `${localDay()}.jsonl`);
  appendFileSync(file, `${JSON.stringify(record)}\n`);
}

/** Registry digest, stable across formatting: used by read receipts. */
export function registryDigest(nodes) {
  const payload = [...nodes.values()].map((node) => ({
    task_id: node.task_id,
    rev: node.rev,
    status: node.status,
    owned: node.owned_paths,
    contracts: node.contracts,
  }));
  payload.sort((a, b) => a.task_id.localeCompare(b.task_id));
  return sha1(stableStringify(payload));
}

/** Touch a file to prove it exists (used by tests and recovery diagnostics). */
export const fileMtime = (file) => {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
};
