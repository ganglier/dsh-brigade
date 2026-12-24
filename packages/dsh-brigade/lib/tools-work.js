/**
 * `brigade_query`, `brigade_update`, `brigade_evidence`, `brigade_close`.
 *
 * Close is the only place a full node becomes `merging` and the only place a
 * fast node becomes `done`: the checkpoint commit, the cumulative file count,
 * the acceptance re-run on the exact commit, and the fast fast-forward publish
 * all happen here, under the agent's serial mutation queue.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  brigadeError,
  clip,
  fail,
  isWithin,
  localDay,
  nextSeqId,
  normalizeRel,
  nowIso,
  sha1,
} from './util.js';
import {
  addAll,
  commitAllMain,
  commitPaths,
  commitStaged,
  diffNames,
  fastForward,
  gitRaw,
  headOf,
  patchIdBetween,
  removeWorktree,
  resetAndClean,
  revList,
  revParse,
  sourceClean,
  stagedDiffNames,
  stagedPatch,
  statusNames,
  treeOf,
  tryRevParse,
} from './git.js';
import {
  cascadeContainerDone,
  isOccupying,
  loadAgentLedger,
  loadPolicy,
  loadRegistry,
  nodesAdjacent,
  renderMemory,
  saveNode,
  treePathOf,
} from './store.js';
import {
  affinityCandidates,
  approvalProblem,
  approved,
  boundNode,
  closeEvidenceOk,
  contextSpec,
  contentHash,
  ctxFor,
  declaredFiles,
  dependentsOf,
  invalidateRepoContext,
  nextEvidenceId,
  recordEvidence,
  refreshed,
  runAcceptance,
  sessionOf,
  supersedeEvidence,
  wrap,
} from './toolkit.js';
import { assessmentCovers, bindingOf, sensitivityOf } from './guard.js';
import { loadAutomation } from './automation.js';
import { ignoredDeliverables, syncAfterPublish } from './ignored.js';
import { protocolFull } from './inject.js';
import { renderPanel } from './panel.js';
import { runtimeIdentity } from './runtime.js';
import { openRework } from './reviews.js';
import {
  ackInbox,
  appendReceipt,
  computeAffected,
  listBoard,
  listBroadcasts,
  listInbox,
  loadReceipt,
  receiptsCover,
  saveReceipt,
  unackedRequests,
} from './comms.js';
import {
  abortOperation,
  beginOperation,
  completeOperation,
  faultPoint,
  markOperation,
  withAgentQueue,
  withMainBarrier,
} from './coordinator.js';

const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
};

const worktreeOf = (mainRoot, node) => join(mainRoot, node.isolation?.path ?? '');
const branchOf = (node) => node.isolation?.branch;

/**
 * No-progress detection (`04` §8): the fingerprint is the worktree HEAD plus its
 * porcelain status. Three consecutive close/evidence calls with an unchanged
 * fingerprint mean the agent is spinning, so the node goes `blocked` with
 * attribution `F-stall` instead of burning more rounds. Notes are deliberately
 * NOT part of the fingerprint: "write a note about the round" must not clear a
 * stall, or the counter resets on every round and never fires.
 */
function stallCheck(mainRoot, nodeId, worktree) {
  const node = loadRegistry(mainRoot).get(nodeId);
  if (!node || !existsSync(worktree)) return undefined;
  const fingerprint = sha1(
    `${tryRevParse(worktree, 'HEAD') ?? ''}|${gitRaw(worktree, ['status', '--porcelain', '--untracked-files=normal']).stdout}`,
  );
  const previous = node.progress ?? { fingerprint: null, count: 0 };
  const next = previous.fingerprint === fingerprint ? { fingerprint, count: previous.count + 1 } : { fingerprint, count: 0 };
  if (next.count >= 2) {
    const saved = saveNode(mainRoot, { ...node, status: 'blocked', blocked_reason: 'F-stall', progress: next });
    return { node: saved, fingerprint };
  }
  saveNode(mainRoot, { ...node, progress: next });
  return undefined;
}

/** Read the root action log, newest last. */
function readRootLog(mainRoot, limit = 20) {
  const dir = join(mainRoot, 'brigade', 'root-log');
  if (!existsSync(dir)) return [];
  const entries = [];
  for (const name of readdirSync(dir).sort().slice(-3)) {
    const file = join(dir, name);
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)) {
      try {
        entries.push(JSON.parse(line));
      } catch {
        /* skip a damaged line */
      }
    }
  }
  return entries.slice(-limit);
}

/** Public view of a registry node (derived fields included). */
function publicNode(node) {
  return {
    task_id: node.task_id,
    parent_id: node.parent_id,
    tree_path: node.tree_path,
    title: node.title,
    intent: node.intent,
    scope: node.scope,
    status: node.status,
    kind: node.kind,
    level: node.level,
    flow: node.flow,
    owned_paths: node.owned_paths,
    depends_on: node.depends_on,
    serial_after: node.serial_after,
    contracts: node.contracts,
    accept: node.accept,
    approval: node.approval,
    isolation: node.isolation,
    node_base: node.node_base,
    node_head: node.node_head,
    assigned_agent: node.assigned_agent
      ? { ...node.assigned_agent, reserve_token: node.assigned_agent.reserve_token ? '(redacted)' : null }
      : null,
    affinity: node.affinity,
    merge: node.merge,
    lessons_used: node.lessons_used,
    notes: node.notes,
    evidence: (node.evidence ?? []).slice(-6),
    assessments: (node.assessments ?? []).slice(-4),
    impacts: (node.impacts ?? []).slice(-4),
    board_refs: node.board_refs,
    rev: node.rev,
  };
}

/** Compact node view: the task definition and state, without the history tables.
 *  `compact:false` on brigade_query returns the full publicNode plus branch memory. */
function compactNode(node) {
  return {
    task_id: node.task_id,
    parent_id: node.parent_id,
    tree_path: node.tree_path,
    title: node.title,
    intent: node.intent,
    scope: node.scope,
    status: node.status,
    kind: node.kind,
    level: node.level,
    flow: node.flow,
    owned_paths: node.owned_paths,
    depends_on: node.depends_on,
    serial_after: node.serial_after,
    contracts: node.contracts,
    accept: node.accept,
    approval: node.approval,
    isolation: node.isolation,
    node_base: node.node_base,
    node_head: node.node_head,
    assigned_agent: node.assigned_agent
      ? { ...node.assigned_agent, reserve_token: node.assigned_agent.reserve_token ? '(redacted)' : null }
      : null,
    merge: node.merge,
    board_refs: node.board_refs,
    rev: node.rev,
  };
}

export function workTools({ resolveMainRoot, config }) {
  const timeoutMs = config?.acTimeoutMs ?? 300_000;

  const query = {
    name: 'brigade_query',
    description:
      'Read-only views: tree, node, reuse, unread, root, providers, panel (status), help (full protocol). tree/node are compact by default; receipts go to brigade/.derived/.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        view: { type: 'string', enum: ['tree', 'node', 'reuse', 'unread', 'root', 'providers', 'panel', 'help'] },
        task_id: { type: 'string' },
        paths: { type: 'array', items: { type: 'string' }, description: 'For view=reuse without a node' },
        compact: { type: 'boolean', description: 'Compact tree/node/unread (default true); false returns full node/memory/inbox bodies' },
        receipt: { type: 'boolean', description: 'File a tree_receipt for the returned content' },
        limit: { type: 'number', description: 'Max rows for unread/root (unread default 5, max 20)' },
      },
      required: ['view'],
    },
    output,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      return wrap(async () => {
        const { mainRoot } = ctxFor(exec);
        const session = sessionOf(exec);
        const nodes = loadRegistry(mainRoot);
        const view = args.view;
        const compact = args.compact !== false;
        if (view === 'tree') {
          const rows = [...nodes.values()].sort((a, b) => a.task_id.localeCompare(b.task_id));
          const counts = {};
          for (const node of rows) counts[node.status] = (counts[node.status] ?? 0) + 1;
          const value = {
            counts,
            nodes: rows.map((node) => ({
              task_id: node.task_id,
              title: node.title,
              status: node.status,
              kind: node.kind,
              flow: node.flow,
              ...(compact ? {} : { write: node.owned_paths?.write ?? [] }),
            })),
            board: listBoard(mainRoot)
              .filter((entry) => entry.effective)
              .map((entry) => ({ seq: entry.seq, topic: entry.topic, kind: entry.kind })),
          };
          return args.receipt ? { ...value, tree_receipt: fileReceipt(mainRoot, session, null, rows.flatMap((node) => node.owned_paths?.write ?? [])) } : value;
        }
        if (view === 'node') {
          const node = nodes.get(String(args.task_id ?? ''));
          if (!node) fail('E_PARENT_MISSING', `node ${args.task_id} is not registered`, 'brigade_query({view:"tree"}) to list ids.');
          let value;
          if (compact) {
            value = { node: compactNode(node) };
          } else {
            const slug = node.isolation?.agent_slug;
            let memory = '';
            if (slug) {
              try {
                memory = readFileSync(join(mainRoot, 'brigade', 'branches', slug, '_memory.md'), 'utf8');
              } catch {
                memory = '';
              }
            }
            value = { node: publicNode(node), memory };
          }
          if (args.receipt) {
            const paths = [...(node.owned_paths?.read_only ?? []), ...(node.contracts ?? []).map((c) => c.path), ...(node.owned_paths?.write ?? [])].filter(Boolean);
            value.tree_receipt = fileReceipt(mainRoot, session, node.task_id, paths);
          }
          return value;
        }
        if (view === 'reuse') {
          const node = args.task_id ? nodes.get(String(args.task_id)) : undefined;
          const synthetic = node ?? {
            task_id: 'adhoc',
            parent_id: null,
            owned_paths: { write: (args.paths ?? []).map(normalizeRel).filter(Boolean) },
            affinity: { key: (args.paths ?? [])[0] },
          };
          const candidates = affinityCandidates(mainRoot, synthetic);
          return { candidates, note: 'Candidates are ranked, not mandatory; a spawn needs no justification.' };
        }
        if (view === 'unread') {
          const bound = bindingOf(nodes, session.id);
          const agentId = bound?.isolation?.agent ?? (session.isRoot ? 'root' : session.id);
          const wanted = Math.max(1, Math.min(20, Number.isFinite(Number(args.limit)) && Number(args.limit) > 0 ? Math.floor(Number(args.limit)) : 5));
          const inboxAll = listInbox(mainRoot, agentId, { unackedOnly: true });
          const broadcastAll = listBroadcasts(mainRoot).filter((entry) =>
            (entry.affected ?? []).some((affected) => affected.task_id === bound?.task_id),
          );
          const boardAll = listBoard(mainRoot).filter((entry) => entry.effective);
          const inbox = inboxAll.slice(0, wanted);
          const broadcasts = broadcastAll.slice(-wanted);
          const board = boardAll.slice(-wanted);
          // Returned entries are a `read` receipt, never merely `presented`.
          if (bound) {
            for (const entry of broadcasts) {
              appendReceipt(mainRoot, entry.id, { task_id: bound.task_id, state: 'read', ref: session.id });
            }
          }
          const body = (entry) => (compact ? String(entry.body ?? '').slice(0, 600) : String(entry.body ?? ''));
          return {
            agent: agentId,
            limit: wanted,
            remaining: {
              inbox: Math.max(0, inboxAll.length - inbox.length),
              broadcasts: Math.max(0, broadcastAll.length - broadcasts.length),
              board: Math.max(0, boardAll.length - board.length),
            },
            inbox: inbox.map((entry) => ({
              rel: entry.rel,
              file: entry.file,
              acked: entry.acked,
              from: entry.data.from,
              task_id: entry.data.task_id,
              kind: entry.data.kind,
              body: body(entry),
            })),
            broadcasts: broadcasts.map((entry) => compact
              ? {
                  id: entry.id,
                  from: entry.origin_task,
                  change: String(entry.predicted_change ?? '').slice(0, 240),
                  paths: (entry.paths ?? []).slice(0, 3),
                }
              : entry),
            board: board.map((entry) => ({
              seq: entry.seq,
              topic: entry.topic,
              kind: entry.kind,
              from: entry.from,
              ...(compact ? { body: String(entry.body ?? '').slice(0, 240) } : { body: entry.body ?? '' }),
            })),
          };
        }
        if (view === 'root') {
          return { entries: readRootLog(mainRoot, args.limit ?? 20) };
        }
        if (view === 'providers') {
          return {
            runtime: runtimeIdentity(),
            policy: { obligation: 'write_before_assess', tier: loadPolicy(mainRoot).tier ?? 'L2' },
            slots: {
              isolation: { provider: 'host-git', detail: 'agent worktree + ephemeral candidate worktree' },
              sharedState: { provider: 'repository', detail: 'brigade/registry/*.json' },
              memory: { provider: 'files', detail: 'branches/<slug>/_memory.md (L2b); l2a keys are hints only' },
            },
            conflicts: [],
          };
        }
        if (view === 'panel') {
          return { text: renderPanel(mainRoot, config) };
        }
        if (view === 'help') {
          return { text: protocolFull() };
        }
        fail('E_PARENT_MISSING', `unknown view "${view}"`, 'Use tree/node/reuse/unread/root/providers/panel/help.');
      }, { label: 'brigade_query' })(args, exec);
    },
  };

  function fileReceipt(mainRoot, session, taskId, paths) {
    const dir = join(mainRoot, 'brigade', '.derived', 'receipts');
    mkdirSync(dir, { recursive: true });
    const existing = readdirSync(dir).filter((name) => /^R-\d+\.json$/.test(name));
    const id = nextSeqId('R', existing.map((name) => name.replace(/\.json$/, '')));
    const receipt = {
      id,
      session: session.id,
      task_id: taskId,
      paths: [...new Set(paths)],
      content_hash: contentHash(mainRoot, [...new Set(paths)]),
      at: nowIso(),
    };
    saveReceipt(mainRoot, receipt);
    return receipt;
  }

  const update = {
    name: 'brigade_update',
    description:
      'Field update with expected_rev fence. Notes append-only; status only blocked/ready/abandoned. owned_paths/resources/depends_on changes need revalidate:true.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        expected_rev: { type: 'number' },
        revalidate: { type: 'boolean' },
        patch: {
          type: 'object',
          additionalProperties: false,
          properties: {
            scope: { type: 'object', additionalProperties: true },
            owned_paths: { type: 'object', additionalProperties: true },
            resources: { type: 'array', items: { type: 'string' }, description: 'Exclusive resource locks (port/db); changing them revalidates occupancy' },
            depends_on: { type: 'array', items: { type: 'string' } },
            contracts: { type: 'array', items: { type: 'object', additionalProperties: true } },
            memory_scope: { type: 'object', additionalProperties: true },
            notes: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: true,
                description: 'Each note needs one_line (the decision, trap, or rejected route); kind: decision|trap|rejected|revoked.',
              },
            },
            board_refs: { type: 'array', items: { type: 'string' } },
            board_none_reason: { type: 'string', description: 'Why no effective board entry applies; required instead of refs by close' },
            status: { type: 'string', enum: ['blocked', 'ready', 'abandoned'] },
            intent: { type: 'string' },
            title: { type: 'string' },
          },
        },
      },
      required: ['task_id', 'patch'],
    },
    output,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      return wrap(async () => {
        const { mainRoot } = ctxFor(exec);
        const session = sessionOf(exec);
        const nodes = loadRegistry(mainRoot);
        const node = nodes.get(String(args.task_id));
        if (!node) fail('E_PARENT_MISSING', `node ${args.task_id} is not registered`, 'brigade_plan it first.');
        if (args.expected_rev !== undefined && Number(args.expected_rev) !== Number(node.rev)) {
          fail(
            'E_REV_CONFLICT',
            `${node.task_id} is at rev ${node.rev}, not ${args.expected_rev}`,
            'Re-read with brigade_query and retry, or omit expected_rev: evidence/notes/status updates already advance rev.',
            { current_rev: node.rev },
          );
        }
        if (node.status === 'done' || node.assigned_agent?.session_id && node.assigned_agent.session_id !== session.id && !session.isRoot) {
          fail('E_NOT_CLAIMED', 'this session does not own the node', 'Only the bound session (or the root orchestrator) may update it.');
        }
        const patch = args.patch ?? {};
        const next = structuredClone(node);
        if (patch.title) next.title = String(patch.title);
        if (patch.intent) next.intent = String(patch.intent);
        if (patch.scope) {
          if (args.revalidate !== true) {
            fail('E_INVALID_PATH', 'changing scope requires revalidate:true', 'Pass revalidate:true so the overlap/dependency pre-checks run again.');
          }
          if (!Array.isArray(patch.scope.in) || !Array.isArray(patch.scope.out)) {
            fail('E_INVALID_PATH', 'scope needs both in and out arrays', 'A scope change that only clears half the contract hides the non-goal.');
          }
          next.scope = { in: patch.scope.in, out: patch.scope.out };
        }
        if (patch.memory_scope) {
          const l2b = patch.memory_scope.l2b;
          if (l2b !== undefined && l2b !== null) {
            const rel = normalizeRel(String(l2b));
            if (!rel) fail('E_INVALID_PATH', 'memory_scope.l2b must stay inside the repository', 'Use a repo-relative file path without "..".');
            patch.memory_scope = { ...patch.memory_scope, l2b: rel };
          }
          next.memory_scope = { ...(next.memory_scope ?? {}), ...patch.memory_scope };
        }
        if (patch.contracts) next.contracts = patch.contracts;
        if (patch.owned_paths) {
          if (args.revalidate !== true) {
            fail('E_INVALID_PATH', 'changing owned_paths requires revalidate:true', 'Pass revalidate:true so the overlap/dependency pre-checks run again.');
          }
          const write = (patch.owned_paths.write ?? []).map(normalizeRel);
          const readOnly = (patch.owned_paths.read_only ?? []).map(normalizeRel);
          if (write.length === 0 || write.some((path) => !path)) fail('E_INVALID_PATH', 'owned_paths.write must stay non-empty', 'Name the directory prefix or files.');
          next.owned_paths = {
            write,
            read_only: readOnly.filter(Boolean),
            shared: (patch.owned_paths.shared ?? next.owned_paths?.shared ?? []).map(normalizeRel).filter(Boolean),
          };
          const collisions = [...nodes.values()].filter(
            (other) =>
              other.task_id !== node.task_id &&
              isOccupying(other) &&
              (other.owned_paths?.write ?? []).some((root) => write.some((path) => isWithin(path, root) || isWithin(root, path))),
          );
          if (collisions.length > 0) {
            fail('E_OVERLAP', `new write domain overlaps ${collisions.map((other) => other.task_id).join(', ')}`, 'Narrow the domain or wait for release.');
          }
        }
        if (Array.isArray(patch.resources)) {
          if (args.revalidate !== true) {
            fail('E_OVERLAP', 'changing resource locks requires revalidate:true', 'Pass revalidate:true so live resource holders are re-checked.');
          }
          const clash = [...nodes.values()].filter(
            (other) =>
              other.task_id !== node.task_id &&
              isOccupying(other) &&
              (other.resources ?? []).some((resource) => patch.resources.includes(resource)),
          );
          if (clash.length > 0) {
            fail('E_OVERLAP', `resource lock already held: ${clash.map((other) => other.task_id).join(', ')}`, 'Wait for release or rename the resource.');
          }
          next.resources = patch.resources.map(String);
        }
        if (patch.depends_on) {
          if (args.revalidate !== true) {
            fail('E_DEP_MISSING', 'changing depends_on requires revalidate:true', 'Pass revalidate:true so cycles and missing nodes are re-checked.');
          }
          const missing = patch.depends_on.filter((id) => !nodes.has(id));
          if (missing.length > 0) fail('E_DEP_MISSING', `missing dependencies: ${missing.join(', ')}`, 'Register them first.');
          const probe = new Map(nodes);
          probe.set(node.task_id, { ...next, depends_on: patch.depends_on });
          if (hasCycle(probe)) fail('E_CYCLE', 'the new depends_on would create a cycle', 'Break the cycle.');
          next.depends_on = patch.depends_on;
        }
        if (patch.board_none_reason) next.board_none_reason = String(patch.board_none_reason);
        if (Array.isArray(patch.board_refs) && patch.board_refs.length > 0) {
          next.board_refs = [...new Set([...(next.board_refs ?? []), ...patch.board_refs.map(String)])];
        }
        if (Array.isArray(patch.notes) && patch.notes.length > 0) {
          const ids = [];
          for (const other of nodes.values()) for (const note of other.notes ?? []) ids.push(note.id);
          for (const note of patch.notes) {
            if (!note.one_line) fail('E_INVALID_INPUT', 'a note needs one_line', 'One line: the decision, the trap, or the rejected route.');
            const kind = ['decision', 'trap', 'rejected', 'revoked'].includes(note.kind) ? note.kind : 'decision';
            const id = nextSeqId('N', ids);
            ids.push(id);
            next.notes = [
              ...(next.notes ?? []),
              {
                id,
                kind,
                one_line: String(note.one_line),
                refs: note.refs ?? [],
                status: note.kind === 'revoked' ? 'revoked' : 'draft',
                source: { task_id: node.task_id, agent: node.isolation?.agent ?? 'root', at: nowIso() },
                verified_by: note.verified_by ?? null,
                reason: note.reason,
              },
            ];
          }
        }
        if (patch.status) {
          if (patch.status === 'abandoned') {
            return await abandon(mainRoot, next, nodes, session, args);
          }
          if (['blocked', 'ready'].includes(patch.status)) next.status = patch.status;
          else fail('E_NOT_CLAIMED', `status ${patch.status} may not be set by brigade_update`, 'Only blocked/ready/abandoned.');
        }
        const saved = saveNode(mainRoot, next);
        cascadeContainerDone(mainRoot);
        refreshed(mainRoot);
        return { task_id: saved.task_id, rev: saved.rev, status: saved.status };
      }, { label: 'brigade_update' })(args, exec);
    },
  };

  async function abandon(mainRoot, node, nodes, session, args) {
    if (!session.isRoot) {
      fail('E_NOT_CLAIMED', 'only the orchestrator abandons a node (a human confirms it)', 'Ask the user, then run it from the root session.');
    }
    // A planned/ready node has no isolation path yet. `worktreeOf` would collapse
    // to mainRoot; never let abandonment touch (or try to remove) the main tree.
    if (!node.isolation?.path) {
      const saved = saveNode(mainRoot, { ...node, status: 'abandoned' });
      refreshed(mainRoot);
      return { task_id: saved.task_id, status: 'abandoned', note: 'no worktree/isolation; registry-only abandon' };
    }
    if (node.flow === 'fast') {
      const worktree = worktreeOf(mainRoot, node);
      let salvage;
      if (existsSync(worktree) && node.node_head) {
        salvage = `refs/brigade/salvage/${node.task_id}-${Date.now()}`;
        gitRaw(mainRoot, ['update-ref', salvage, node.node_head]);
      }
      if (existsSync(worktree)) removeWorktree(mainRoot, worktree);
      const saved = saveNode(mainRoot, { ...node, status: 'abandoned', salvage_ref: salvage });
      refreshed(mainRoot);
      return { task_id: saved.task_id, status: 'abandoned', salvage_ref: salvage };
    }
    const worktree = worktreeOf(mainRoot, node);
    const branch = branchOf(node);
    if (!existsSync(worktree)) {
      // Nothing was created: a registry-only transition, safe without Git.
      const saved = saveNode(mainRoot, { ...node, status: 'abandoned' });
      refreshed(mainRoot);
      return { task_id: saved.task_id, status: 'abandoned', note: 'no worktree existed; registry-only abandon' };
    }
    if (node.node_head) {
      const after = revList(worktree, [`${node.node_head}..HEAD`]);
      if (after.length > 0) {
        fail(
          'E_ABANDON_NOT_TAIL',
          `${node.task_id} is not the branch tail (${after.length} later commit(s))`,
          'Only the tail unmerged node can be abandoned; salvage + rebase and reverify the later nodes first.',
        );
      }
    }
    const salvage = node.node_head ? `refs/brigade/salvage/${node.task_id}-${Date.now()}` : undefined;
    if (salvage) gitRaw(mainRoot, ['update-ref', salvage, node.node_head]);
    if (node.node_base) resetAndClean(worktree, node.node_base);
    const saved = saveNode(mainRoot, { ...node, status: 'abandoned', salvage_ref: salvage });
    refreshed(mainRoot);
    return { task_id: saved.task_id, status: 'abandoned', salvage_ref: salvage, branch: branch ?? null };
  }

  const evidence = {
    name: 'brigade_evidence',
    description:
      'Run an acceptance precheck in the node worktree and record the real exit code. Not the close check: only brigade_close writes phase=close.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        ac: { type: 'string', description: 'Acceptance id; omit to run every check' },
      },
      required: ['task_id'],
    },
    output,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      return wrap(async () => {
        const { mainRoot } = ctxFor(exec);
        const session = sessionOf(exec);
        const nodes = loadRegistry(mainRoot);
        let node = nodes.get(String(args.task_id));
        if (!node) fail('E_PARENT_MISSING', `node ${args.task_id} is not registered`, 'brigade_plan it first.');
        const bound = bindingOf(nodes, session.id);
        if (!session.isRoot && bound?.task_id !== node.task_id) {
          fail('E_NOT_CLAIMED', 'this session is not bound to the node', 'brigade_claim it first.');
        }
        const worktree = worktreeOf(mainRoot, node);
        // A precheck still runs commands in the agent worktree, so it belongs to
        // the same agent mutation queue as close: it must never race a checkpoint.
        return withAgentQueue(mainRoot, node.isolation?.agent_slug ?? 'agent', async () => {
        if (!existsSync(worktree)) fail('E_WORKTREE_MISSING', `no worktree at ${node.isolation?.path}`, 'Re-claim the node to create it.');
        const stalled = stallCheck(mainRoot, node.task_id, worktree);
        if (stalled) {
          fail(
            'E_NO_PROGRESS',
            `${node.task_id} has had three identical evidence rounds (F-stall); it is now blocked`,
            'Write a change, record a note, or explain the blocker to the user; repeating the same check cannot pass.',
          );
        }
        // stallCheck persisted the counter; reload so the later save cannot wipe it.
        node = loadRegistry(mainRoot).get(node.task_id);
        const checks = args.ac ? (node.accept ?? []).filter((ac) => ac.id === args.ac) : node.accept ?? [];
        if (checks.length === 0) fail('E_AC_UNDECIDABLE', `no acceptance check ${args.ac ?? ''} on ${node.task_id}`, 'Check the node accept[] list.');
        const startHead = tryRevParse(worktree, 'HEAD');
        const results = await runAcceptance({ ...node, accept: checks }, worktree, {
          phase: 'precheck',
          commit: startHead,
          timeoutMs,
        });
        if (tryRevParse(worktree, 'HEAD') !== startHead) {
          fail('E_AC_HEAD_MOVED', 'the precheck moved HEAD; its results cannot be attributed to the node', 'Restore the worktree and rerun the check.');
        }
        const { evidence: all } = recordEvidence(mainRoot, node, results, { phase: 'precheck', commit: startHead });
        const saved = saveNode(mainRoot, { ...node, evidence: all });
        nodes.set(saved.task_id, saved);
        return {
          task_id: node.task_id,
          results: results.map((result) => ({
            ac: result.ac,
            exit: result.exit,
            expected: result.expect,
            passed: result.passed,
            summary: result.stdout.slice(0, 300) || result.stderr.slice(0, 300),
          })),
          phase: 'precheck',
          note: 'precheck only; brigade_close re-runs these on the checkpoint commit and writes the authoritative evidence.',
        };
        });
      }, { label: 'brigade_evidence' })(args, exec);
    },
  };

  const close = {
    name: 'brigade_close',
    description:
      'Checkpoint close: commit the worktree, enforce the ≤3-file cumulative diff (E_STEP_TOO_BIG), re-run AC on node_head, write phase=close. full ⇒ merging; fast ⇒ ff-publish ⇒ done. mode=reverify re-checks node_head without a new commit.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        expected_rev: { type: 'number' },
        summary: { type: 'string' },
        notes_confirm: { type: 'boolean', description: 'Only legal when the node already has notes' },
        mode: { type: 'string', enum: ['checkpoint', 'reverify'] },
      },
      required: ['task_id', 'summary'],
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
        if (args.expected_rev !== undefined && Number(args.expected_rev) !== Number(node.rev)) {
          fail(
            'E_REV_CONFLICT',
            `${node.task_id} is at rev ${node.rev}, not ${args.expected_rev}`,
            'Re-read and retry, or omit expected_rev: brigade_evidence and brigade_update advance rev before close reads it.',
            { current_rev: node.rev },
          );
        }
        const bound = bindingOf(nodes, session.id);
        if (bound?.task_id !== node.task_id) {
          fail('E_NOT_CLAIMED', 'only the session bound to this node may close it', 'The agent that claimed it must call close.');
        }
        if (node.status === 'done') {
          fail('E_ALREADY_DONE', `${node.task_id} is already done`, 'Nothing to close; open a new node for follow-up work.');
        }
        if (node.status === 'merging' && args.mode !== 'reverify') {
          fail('E_ALREADY_MERGING', `${node.task_id} is merging`, 'The orchestrator runs brigade_merge; re-sign with /brigade approve if the plan changed since approval.');
        }
        if (!['doing', 'blocked'].includes(node.status) && !(node.status === 'merging' && args.mode === 'reverify')) {
          fail('E_NOT_CLAIMED', `${node.task_id} is ${node.status}`, 'Only doing/blocked (or merging with mode=reverify) can close.');
        }
        if ((node.notes ?? []).filter((note) => note.kind !== 'revoked').length === 0 && args.notes_confirm === true) {
          fail('E_EVIDENCE_MISSING', 'notes_confirm is only legal when the node already has notes', 'Add one line first: the decision, the trap, or the rejected route.');
        }
        if ((node.notes ?? []).filter((note) => note.kind !== 'revoked').length === 0 && args.notes_confirm !== true) {
          fail('E_EVIDENCE_MISSING', 'close needs at least one note', 'Add one line: the decision, the trap, or the rejected route.');
        }
        // A review that can send work back must actually stop the train. The
        // verdict gate lives here and in brigade_merge; `reverify` stays possible
        // because producing fresh evidence is how a rework gets fixed — but it
        // must not bypass an OPEN finding (TEST P0-5).
        {
          const rework = openRework(mainRoot, node.task_id);
          if (rework) {
            fail(
              'E_REVIEW_REWORK',
              `${node.task_id} has an open rework verdict ${rework.id} (${rework.severity}): ${rework.body || 'no body'}`,
              `Address the finding, then brigade_post({kind:"review", target_task:"${node.task_id}", verdict:"pass", body:"what was re-checked"}).`,
              { review: rework.id },
            );
          }
        }
        // Board consumption: every effective notice/freeze touching this node must be referenced.
        const boards = listBoard(mainRoot).filter((entry) => entry.effective);
        const related = boards.filter((entry) =>
          (entry.refs ?? []).some((ref) => (node.owned_paths?.write ?? []).some((path) => isWithin(path, ref) || isWithin(ref, path))),
        );
        const missingBoard = related.filter((entry) => !(node.board_refs ?? []).includes(String(entry.seq)));
        if (missingBoard.length > 0 && !node.board_none_reason) {
          fail(
            'E_BOARD_UNCONSUMED',
            `effective board entries not referenced: ${missingBoard.map((entry) => `${entry.seq}:${entry.topic}`).join(', ')}`,
            'Add them to brigade_update({patch:{board_refs:[...]}}), or say why none applies in the summary.',
          );
        }
        const requests = unackedRequests(mainRoot, node.isolation?.agent ?? node.task_id);
        if (requests.length > 0) {
          fail('E_INBOX_UNACKED', `unacked request inbox: ${requests.map((entry) => entry.file).join(', ')}`, 'Ack it (the recipient) or ask a human to waive it; a model cannot self-waive.');
        }
        if (args.mode === 'reverify') {
          // reverify checks out node_head and re-runs AC, so it takes the same
          // agent queue as a checkpoint instead of running beside one.
          return await withAgentQueue(mainRoot, node.isolation?.agent_slug ?? 'agent', () =>
            reverify(mainRoot, node, nodes, { config, timeoutMs, mainBranch }),
          );
        }
        return await checkpoint(mainRoot, mainBranch, node, nodes, { session, summary: args.summary, timeoutMs });
      }, { label: 'brigade_close' })(args, exec);
    },
  };

  /** Close step 1–3: tail proof, cumulative count, checkpoint commit. */
  async function checkpoint(mainRoot, mainBranch, node, nodes, { session, summary, timeoutMs }) {
    const slug = node.isolation?.agent_slug ?? 'agent';
    let outcome;
    await withAgentQueue(mainRoot, slug, async () => {
      const worktree = worktreeOf(mainRoot, node);
      if (!existsSync(worktree)) fail('E_WORKTREE_MISSING', `no worktree at ${node.isolation?.path}`, 'Re-claim the node.');
      const stalled = stallCheck(mainRoot, node.task_id, worktree);
      if (stalled) {
        fail(
          'E_NO_PROGRESS',
          `${node.task_id} has had three identical close attempts (F-stall); it is blocked`,
          'Change something, record a note, or escalate the blocker; an unchanged retry will not pass.',
        );
      }
      // stallCheck persisted the counter; reload so the checkpoint save cannot wipe it.
      node = loadRegistry(mainRoot).get(node.task_id);
      const branch = branchOf(node);
      // Tail protection: nothing after this node on its own branch.
      if (node.node_head) {
        const after = revList(worktree, [`${node.node_head}..HEAD`]);
        if (after.length > 0) {
          fail(
            'E_CLOSE_NOT_TAIL',
            `${node.task_id} is not the branch tail (${after.length} commit(s) after node_head)`,
            'Do not reset other nodes\' work; run brigade_close(mode="reverify") for this node or finish the later node first.',
          );
        }
      }
      const otherLive = [...nodes.values()].filter(
        (other) =>
          other.task_id !== node.task_id &&
          other.isolation?.agent_slug === slug &&
          ['doing', 'merging'].includes(other.status) &&
          other.node_base &&
          node.node_head &&
          isDescendant(worktree, other.node_base, node.node_head),
      );
      if (otherLive.length > 0) {
        fail('E_CLOSE_NOT_TAIL', `later node(s) already recorded: ${otherLive.map((other) => other.task_id).join(', ')}`, 'Close them first; a checkpoint never rewinds their base.');
      }
      addAll(worktree);
      const names = stagedDiffNames(worktree, node.node_base);
      if (names.length === 0) {
        const ignored = ignoredDeliverables(worktree, node.owned_paths?.write ?? []);
        const ignoredHint = ignored.length > 0
          ? ` These changes exist only in ignored files and can never be committed: ${ignored.join(', ')}. Name a tracked deliverable, or add the path to brigade/bootstrap.json sync_after_publish.`
          : '';
        // The dominant adoption failure (5/6 abandoned nodes in the real review):
        // the model edited the main working tree, so the agent worktree is clean.
        // Detect it here and hand back the exact migration instead of "write something".
        const stranded = mainTreeDomainEdits(mainRoot, node);
        const strandedHint = stranded.length > 0
          ? ` ${stranded.length} change(s) exist in the MAIN tree, not this worktree: ${stranded.join(', ')}. Move them into ${node.isolation?.path ?? 'the agent worktree'} before closing: (1) tracked files: git -C "${mainRoot}" diff -- ${stranded.map((path) => `"${path}"`).join(' ')} > main.patch, then git -C "${worktree}" apply "<absolute path of main.patch>"; (2) untracked files: copy them in with the file tools (git diff does not carry them); (3) restore the main tree (git -C "${mainRoot}" checkout -- <tracked paths>, delete the untracked copies). Then close again.`
          : '';
        if (node.node_head) {
          fail('E_NO_NEW_CHANGES', 'the checkpoint would be empty and node_head already exists', 'Use brigade_close({mode:"reverify"}) instead of manufacturing an empty commit.' + ignoredHint + strandedHint, { ignored, main_tree_changes: stranded });
        }
        fail('E_NO_NEW_CHANGES', 'nothing changed since node_base', 'Write inside the agent worktree, or abandon the node.' + ignoredHint + strandedHint, { ignored, main_tree_changes: stranded });
      }
      const maxFiles = Number(node.max_files ?? 3);
      if (names.length > maxFiles && node.override?.by !== 'human') {
        const patch = stagedPatch(worktree, node.node_base);
        const dir = join(mainRoot, 'brigade', 'rejected');
        mkdirSync(dir, { recursive: true });
        const file = join(dir, `${node.task_id}-${Date.now()}.patch`);
        writeFileSync(file, patch);
        resetAndClean(worktree, node.node_base);
        const saved = saveNode(mainRoot, { ...node, status: 'doing' });
        nodes.set(saved.task_id, saved);
        fail(
          'E_STEP_TOO_BIG',
          `${node.task_id} changes ${names.length} files (limit ${maxFiles}): ${names.join(', ')}`,
          `The full patch is at ${file}; expand the node into ≥2 steps and replay it with git apply --include=<child write domain>. Nothing was committed and the worktree is reset (git clean -fd, no -x).`,
          { patch_ref: file, files: names.length, limit: maxFiles },
        );
      }
      // The guard sees single writes; close re-checks the WHOLE cumulative diff so
      // an out-of-band write cannot reach the checkpoint without an assessment.
      // The active obligation follows the policy tier (`06` §8).
      const closeTier = loadPolicy(mainRoot).tier ?? 'L2';
      const unassessed = names.filter((path) => {
        if (closeTier === 'L0') return false;
        const shared = (node.owned_paths?.shared ?? []).some((root) => isWithin(path, root));
        const hits = sensitivityOf(mainRoot, path, nodes, node.task_id);
        const active = closeTier === 'L1' ? shared || hits.some((hit) => hit.rule === 'R2' || hit.rule === 'R4') : shared || hits.length > 0;
        return active && !assessmentCovers(node, path);
      });
      if (unassessed.length > 0) {
        fail(
          'E_ASSESSMENT_REQUIRED',
          `${node.task_id} would checkpoint sensitive paths without an assessment: ${unassessed.join(', ')}`,
          'Call brigade_post({kind:"assess", paths:[...]}) for each; a guard bypass (shell, test) does not exempt the checkpoint.',
          { unassessed },
        );
      }
      // Non-R1–R4 writes that touch a different agent's occupied domain still owe
      // an impact record at L1/L2; close is the last host-side check.
      const impactMissing = closeTier === 'L0' ? [] : names.filter((path) => {
        const interfered = nodesAdjacent(nodes, [path], new Set([node.task_id])).filter(
          (other) => other.isolation?.agent !== node.isolation?.agent && isOccupying(other),
        );
        if (interfered.length === 0) return false;
        return ![...(node.assessments ?? []), ...(node.impacts ?? [])].some((record) =>
          (record.paths ?? []).some((declared) => isWithin(path, declared) || isWithin(declared, path)),
        );
      });
      if (impactMissing.length > 0) {
        fail(
          'E_IMPACT_REQUIRED',
          `${node.task_id} changes paths that another occupied node depends on, without an impact record: ${impactMissing.join(', ')}`,
          'Call brigade_post({kind:"impact", paths:[...], predicted_change:"…"}); the affected node will see it.',
          { paths: impactMissing },
        );
      }
      const message = `[brigade] ${node.task_id} ${String(summary).slice(0, 120)}`;
      const preHead = headOf(worktree);
      const expectedTree = treeOf(worktree);
      const op = beginOperation(mainRoot, {
        kind: 'checkpoint',
        task_id: node.task_id,
        agent: slug,
        agent_slug: slug,
        expected_base: node.node_base,
        phase: 'committing',
        pre_head: preHead,
        expected_tree: expectedTree,
        // The patch survives a rebase/cherry-pick; parent+tree do not. Recovery
        // falls back to this id when `publish_head` was never persisted.
        patch_id: patchIdBetween(worktree, preHead, expectedTree),
        message,
        ref: branch,
        path: node.isolation.path,
      });
      const nodeHead = commitStaged(worktree, message);
      // A real crash can land between the commit and `markOperation` below; the
      // intent then has no `publish_head` and only `patch_id` can prove it.
      faultPoint('close-commit-unrecorded');
      // The intent stays open until the acceptance run and the node state are
      // persisted: `completed` is exactly what recovery trusts.
      markOperation(mainRoot, op, 'committed', { publish_head: nodeHead });
      faultPoint('close-after-commit');

      const results = await runAcceptance(node, worktree, { phase: 'close', commit: nodeHead, timeoutMs });
      const afterHead = headOf(worktree);
      if (afterHead !== nodeHead) {
        fail('E_AC_HEAD_MOVED', `HEAD moved during acceptance: ${nodeHead} → ${afterHead}`, 'An acceptance command changed the repository. Restore it and reverify; the checkpoint intent stays open for recovery.');
      }
      if (!sourceClean(worktree, ['brigade'])) {
        fail('E_AC_DIRTY', `acceptance left tracked/untracked source changes: ${statusNames(worktree, ['.', ':(exclude)brigade']).join(', ')}`, 'Make tests write only ignored paths, then rerun close.');
      }
      const allPassed = results.every((result) => result.passed);
      const { evidence: withEvidence, added } = recordEvidence(mainRoot, node, results, { phase: 'close', commit: nodeHead });
      let saved = saveNode(mainRoot, {
        ...node,
        node_head: nodeHead,
        status: allPassed ? (node.flow === 'fast' ? 'doing' : 'merging') : 'doing',
        evidence: withEvidence,
        notes: markNotesVerified(node, allPassed),
        last_summary: String(summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) || node.last_summary,
      });
      nodes.set(saved.task_id, saved);
      completeOperation(mainRoot, op, { failed: !allPassed });
      const resolved = allPassed ? resolveImpacts(mainRoot, saved, summary, nodeHead) : [];
      outcome = { added, allPassed, worktree, nodeHead, results, resolved };
      if (!allPassed) {
        const failed = results.filter((result) => !result.passed);
        outcome.error = {
          code: 'E_AC_FAILED',
          message: `acceptance failed on ${failed
            .map((result) => `${result.ac} (exit ${result.exit}, expected ${result.expect}${result.stdout ? `: ${String(result.stdout).slice(0, 200)}` : ''})`)
            .join(', ')}`,
          fix: 'Fix the cause in the worktree and close again; the evidence records the real exit codes.',
          failed: failed.map((result) => ({ ac: result.ac, exit: result.exit, expected: result.expect })),
        };
        return;
      }
      // Render the branch brief from the registry, notes, evidence and diff.
      // Handoff rendering is an L2 feature (`06` §8); L0/L1 skip it.
      if ((loadPolicy(mainRoot).tier ?? 'L2') === 'L2') {
        renderMemory(
          mainRoot,
          loadRegistry(mainRoot).get(node.task_id),
          (loadRegistry(mainRoot).get(node.task_id).evidence ?? []).slice(-6),
          diffNames(worktree, node.node_base, nodeHead),
        );
      }
      if (node.flow === 'fast') {
        outcome.publish = await publishFast(mainRoot, mainBranch, { ...saved, evidence: withEvidence }, nodes, { timeoutMs });
        if (outcome.publish.done) {
          saved = loadRegistry(mainRoot).get(node.task_id);
          nodes.set(saved.task_id, saved);
        }
      }
      refreshed(mainRoot);
    });
    if (outcome.error) {
      fail(outcome.error.code, outcome.error.message, outcome.error.fix, { failed: outcome.error.failed });
    }
    if (outcome.publish && !outcome.publish.done) {
      fail(outcome.publish.code, outcome.publish.message, outcome.publish.fix, { evidence: outcome.added });
    }
    const saved = loadRegistry(mainRoot).get(node.task_id);
    return {
      task_id: saved.task_id,
      status: saved.status,
      node_head: saved.node_head,
      evidence: (saved.evidence ?? []).filter((item) => item.phase === 'close' && item.commit === saved.node_head).map((item) => ({ id: item.id, ac: item.ac, exit: item.exit, passed: item.passed })),
      resolved: outcome.resolved ?? [],
      ignored_deliverables: ignoredDeliverables(worktreeOf(mainRoot, saved), saved.owned_paths?.write ?? []),
      next: saved.status === 'merging' ? 'brigade_merge (orchestrator) publishes it; the node is not done until the integration candidate passes.' : saved.status === 'done' ? 'published' : 'see next',
      ...(outcome.publish ?? {}),
    };
  }

  /** Fast publish: main still at node_base, candidate verified, ff only. */
  async function publishFast(mainRoot, mainBranch, node, nodes, { timeoutMs }) {
    let current = node;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const outcome = await withMainBarrier(mainRoot, () => publishFastOnce(mainRoot, current, nodes));
      if (!outcome?.rebased) return outcome;
      // Rebase and re-verify OUTSIDE the barrier: acceptance can take minutes,
      // and holding the global lock through it would serialize every publish.
      const rebased = await rebaseOntoMain(mainRoot, current, nodes, { target: outcome.rebased, timeoutMs });
      if (rebased.failed) {
        return {
          code: 'E_AC_FAILED',
          message: `the candidate was rebased onto ${outcome.rebased.slice(0, 8)} but acceptance failed: ${rebased.failed.join(', ')}`,
          fix: 'Fix the cause in the worktree, then brigade_close({mode:"reverify"}).',
        };
      }
      if (!rebased.node) return outcome.refusal;
      current = rebased.node;
    }
    return {
      code: 'E_MAIN_BASE_MOVED',
      message: 'main kept moving during the fast publish',
      fix: 'Rebase the candidate onto the current main, update node_base/node_head, then brigade_close(mode="reverify").',
    };
  }

  /** One publish attempt under the main barrier; a movable base is reported, not refused. */
  async function publishFastOnce(mainRoot, node, nodes) {
    // A fast step publishes straight to main, so the approval gates the publish
    // itself, not only the claim — and it must still be current.
    const automation = loadAutomation(mainRoot);
    const approvalCode = approvalProblem(node, config.approvalTtlHours, automation);
    if (approvalCode) {
      return {
        code: approvalCode,
        message: `${node.task_id} cannot publish without a current approval`,
        fix: approvalCode === 'E_AUTOMATION_DENIED' || approvalCode === 'E_AUTOMATION_EXPIRED'
          ? `The automation lease is revoked or expired; a human runs /brigade automate on … or /brigade approve ${node.task_id}.`
          : approvalCode === 'E_APPROVAL_STALE'
            ? `A human re-runs /brigade approve ${node.task_id}; the earlier approval expired.`
            : `A human runs /brigade approve ${node.task_id}.`,
      };
    }
    if (node.approval?.by === 'delegate' && automation?.allow_merge !== true) {
      return {
        code: 'E_AUTOMATION_DENIED',
        message: `${node.task_id} is inside the automation lease, but the lease does not allow merge (allow_merge=false)`,
        fix: 'A human runs /brigade automate on … --merge, or /brigade approve the node.',
      };
    }
    const base = node.node_base;
    const f = node.node_head;
    const op = beginOperation(mainRoot, {
      kind: 'fast-publish',
      task_id: node.task_id,
      agent: node.isolation?.agent,
      agent_slug: node.isolation?.agent_slug,
      base,
      publish_head: f,
      ref: node.isolation?.branch,
      path: node.isolation?.path,
      phase: 'prepared',
    });
    const refuse = (code, message, fix) => {
      abortOperation(mainRoot, op, code);
      return { code, message, fix };
    };
    // Never auto-commit root source here: committing would move M and make the
    // fast candidate base stale (observed as E_MAIN_BASE_MOVED after a root
    // source commit). The host must commit/discard root source, then rebase the
    // candidate and reverify. brigade metadata may stay dirty until after ff.
    const sourceDirty = statusNames(mainRoot, ['.', ':(exclude)brigade']);
    if (sourceDirty.length > 0) {
      return refuse(
        'E_MAIN_DIRTY',
        `the main source tree is dirty: ${sourceDirty.join(', ')}`,
        'Commit or discard root source before fast publish; auto-committing it would advance M past node_base. Then rebase the candidate and brigade_close(mode="reverify").',
      );
    }
    if (!sourceClean(mainRoot, ['brigade'])) {
      return refuse('E_MAIN_DIRTY', 'the main tree still has source changes', 'Commit or discard them; a fast publish only accepts a clean source tree.');
    }
    const m = headOf(mainRoot);
    if (m !== base) {
      const refusal = {
        code: 'E_MAIN_BASE_MOVED',
        message: `main is ${m.slice(0, 8)}, node_base is ${String(base).slice(0, 8)}`,
        fix: 'Rebase the candidate onto the current main, update node_base/node_head, then brigade_close(mode="reverify").',
      };
      abortOperation(mainRoot, op, 'E_MAIN_BASE_MOVED');
      // Disjoint change sets rebase without conflicts, so the kernel can do it
      // itself and re-verify; an overlap is a real conflict and stays a refusal.
      const movedPaths = diffNames(mainRoot, base, m);
      const candidatePaths = diffNames(mainRoot, base, f);
      const overlap = movedPaths.filter((path) => candidatePaths.includes(path));
      if (overlap.length === 0) return { rebased: m, refusal };
      return { ...refusal, message: `${refusal.message}; overlapping paths: ${overlap.slice(0, 6).join(', ')}` };
    }
    const brigadeChanged = diffNames(mainRoot, base, f).filter((path) => path === 'brigade' || path.startsWith('brigade/'));
    if (brigadeChanged.length > 0) {
      return refuse('E_MERGE_OUT_OF_SCOPE', `the fast candidate changes brigade/: ${brigadeChanged.join(', ')}`, 'A candidate never edits metadata; move it out of the worktree changes.');
    }
    const changed = diffNames(mainRoot, base, f);
    const outOfScope = changed.filter((path) => !withinDomain(node, path));
    if (outOfScope.length > 0) {
      return refuse('E_MERGE_OUT_OF_SCOPE', `the candidate writes outside the domain: ${outOfScope.join(', ')}`, 'Stay inside owned_paths.write, or request a temp grant.');
    }
    const ff = fastForward(mainRoot, f);
    if (ff.code !== 0) {
      return refuse('E_MAIN_BASE_MOVED', `fast-forward refused: ${ff.stderr.trim()}`, 'Rebase the candidate and reverify.');
    }
    markOperation(mainRoot, op, 'published');
    let synced;
    try {
      synced = syncAfterPublish(mainRoot, worktreeOf(mainRoot, node), node.task_id);
      faultPoint('fast-after-publish');
      const published = saveNode(mainRoot, {
        ...node,
        status: 'done',
        merge: { commit: f, merged_at: nowIso(), flow: 'fast' },
        assigned_agent: { ...node.assigned_agent, session_id: null, reserved_until: null },
      });
      nodes.set(published.task_id, published);
      // Cascade before the metadata commit so a container that just became
      // done is persisted in this commit, not left dirty in the registry.
      cascadeContainerDone(mainRoot);
      // Metadata after the publish, so repeated reverify cannot move the base.
      commitPaths(mainRoot, ['brigade'], `[brigade] fast publish ${node.task_id}`);
      const worktree = worktreeOf(mainRoot, node);
      if (existsSync(worktree)) removeWorktree(mainRoot, worktree);
      if (node.isolation?.branch) gitRaw(mainRoot, ['branch', '-D', node.isolation.branch]);
      invalidateRepoContext();
      completeOperation(mainRoot, op);
    } catch (error) {
      // Main already advanced to f. Do not report a bare failure: the caller would
      // retry and see a moved base. The durable intent finishes the metadata.
      return {
        code: 'E_PUBLISHED_UNRECORDED',
        message: `main advanced to ${f.slice(0, 8)} but recording it failed: ${String(error?.message ?? error)}`,
        fix: 'Run /brigade recover; the durable intent finishes done/metadata without touching main again.',
      };
    }
    return { done: true, merge_commit: f, flow: 'fast', synced_ignored: synced };
  }

  /**
   * Rebase a fast candidate onto a newer main when the change sets are disjoint.
   *
   * Disjointness makes the rebase conflict-free; acceptance still re-runs,
   * because a check can depend on files the rebase brought in even when no hunk
   * collides. Evidence is rebound to the new commit, never carried over.
   */
  async function rebaseOntoMain(mainRoot, node, nodes, { target, timeoutMs }) {
    const worktree = worktreeOf(mainRoot, node);
    if (!existsSync(worktree)) return { node: undefined };
    if (headOf(worktree) !== node.node_head) return { node: undefined };
    if (!sourceClean(worktree, ['brigade'])) return { node: undefined };
    const rebase = gitRaw(worktree, ['rebase', target]);
    if (rebase.code !== 0) {
      gitRaw(worktree, ['rebase', '--abort']);
      return { node: undefined };
    }
    const head = headOf(worktree);
    if (head === node.node_head) return { node: undefined };
    const raw = await runAcceptance(node, worktree, { phase: 'close', commit: head, timeoutMs });
    if (headOf(worktree) !== head) fail('E_AC_HEAD_MOVED', 'HEAD left the rebased commit during acceptance', 'An acceptance command changed the repository.');
    if (!sourceClean(worktree, ['brigade'])) fail('E_AC_DIRTY', 'the rebased acceptance run left source changes', 'Make tests write only ignored paths.');
    const evidence = supersedeEvidence(structuredClone(node.evidence ?? []), ['close', 'merge']);
    const recorded = recordEvidence(mainRoot, { ...node, evidence }, raw, { phase: 'close', commit: head });
    const allPassed = raw.every((result) => result.passed);
    const saved = saveNode(mainRoot, {
      ...node,
      node_base: target,
      node_head: head,
      evidence: recorded.evidence,
      notes: markNotesVerified(node, allPassed),
    });
    nodes.set(saved.task_id, saved);
    refreshed(mainRoot);
    if (!allPassed) return { node: undefined, failed: raw.filter((result) => !result.passed).map((result) => result.ac) };
    return { node: saved };
  }

  /** Reverify: detached worktree at node_head, no new commit, old evidence superseded. */
  async function reverify(mainRoot, node, nodes, { timeoutMs, mainBranch }) {
    const worktree = worktreeOf(mainRoot, node);
    const commit = node.node_head;
    if (!commit) fail('E_EVIDENCE_MISSING', 'reverify needs an existing node_head', 'Run a normal close first.');
    if (!existsSync(worktree)) fail('E_WORKTREE_MISSING', `no worktree at ${node.isolation?.path}`, 'Re-claim the node.');
    const current = headOf(worktree);
    if (current !== commit) {
      const checkout = gitRaw(worktree, ['checkout', '--detach', commit]);
      if (checkout.code !== 0) fail('E_RECOVERY_REQUIRED', `could not check out ${commit.slice(0, 8)}: ${checkout.stderr.trim()}`, 'Resolve the Git state by hand; verification is never done on a different HEAD.');
    }
    const raw = await runAcceptance(node, worktree, { phase: 'close', commit, timeoutMs });
    if (headOf(worktree) !== commit) fail('E_AC_HEAD_MOVED', 'HEAD left node_head during reverify', 'An acceptance command changed the repository.');
    if (!sourceClean(worktree, ['brigade'])) fail('E_AC_DIRTY', 'reverify left source changes', 'Make tests write only ignored paths.');
    const evidence = structuredClone(node.evidence ?? []);
    const superseded = supersedeEvidence(evidence, ['close', 'merge']);
    const allPassed = raw.every((result) => result.passed);
    const recorded = recordEvidence(mainRoot, { ...node, evidence }, raw, { phase: 'close', commit });
    const saved = saveNode(mainRoot, {
      ...node,
      evidence: recorded.evidence,
      status: allPassed ? (node.flow === 'fast' ? 'doing' : 'merging') : 'doing',
      notes: markNotesVerified(node, allPassed),
    });
    nodes.set(saved.task_id, saved);
    refreshed(mainRoot);
    if (!allPassed) {
      fail('E_AC_FAILED', `reverify failed: ${raw.filter((r) => !r.passed).map((r) => r.ac).join(', ')}`, 'Fix the cause, then reverify again.');
    }
    if (node.flow === 'fast') {
      // A fast candidate has no separate merge tool; a successful reverify must
      // resume publication. Without this, the recovery path dead-ends at
      // E_NO_NEW_CHANGES when the orchestrator retries close.
      const published = await publishFast(mainRoot, mainBranch, { ...saved, evidence: recorded.evidence }, nodes, { timeoutMs });
      if (!published.done) fail(published.code, published.message, published.fix);
      const done = loadRegistry(mainRoot).get(saved.task_id);
      return {
        task_id: done.task_id,
        status: done.status,
        superseded,
        evidence: recorded.added.map((item) => ({ id: item.id, ac: item.ac, exit: item.exit, commit: item.commit })),
        publish: published,
        note: 'fast candidate re-verified and published',
      };
    }
    return {
      task_id: saved.task_id,
      status: saved.status,
      superseded,
      evidence: recorded.added.map((item) => ({ id: item.id, ac: item.ac, exit: item.exit, commit: item.commit })),
      note: 'merging; run brigade_merge',
    };
  }

  return { query, update, evidence, close, __internal: { publishFast, fileReceipt } };
}

/**
 * Uncommitted main-tree changes inside this node's write domain. They will never
 * reach `brigade_close`, so they are the difference between "the agent did the
 * work" and "the checkpoint is empty".
 */
function mainTreeDomainEdits(mainRoot, node) {
  try {
    const domain = node.owned_paths?.write ?? [];
    return statusNames(mainRoot).filter(
      (path) =>
        !(path === 'brigade' || path.startsWith('brigade/')) &&
        domain.some((root) => isWithin(path, root) || isWithin(root, path)),
    );
  } catch {
    return [];
  }
}

/** Within the node's write domain or a live temp grant? */
export function withinDomain(node, path) {
  if ((node.owned_paths?.write ?? []).some((root) => isWithin(path, root))) return true;
  return (node.temp_grants ?? []).some(
    (grant) => new Date(grant.expires_at).getTime() > Date.now() && (grant.paths ?? []).some((root) => isWithin(path, root)),
  );
}

function isDescendant(cwd, ancestor, descendant) {
  const result = gitRaw(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
  return result.code === 0;
}

function hasCycle(nodes) {
  const state = new Map();
  const visit = (id) => {
    if (state.get(id) === 'done') return false;
    if (state.get(id) === 'visiting') return true;
    const node = nodes.get(id);
    if (!node) return false;
    state.set(id, 'visiting');
    for (const dep of node.depends_on ?? []) {
      if (visit(dep)) return true;
    }
    state.set(id, 'done');
    return false;
  };
  for (const id of nodes.keys()) if (visit(id)) return true;
  return false;
}

/** Notes with supporting evidence become `verified`; the rest stay draft. */
function markNotesVerified(node, allPassed) {
  return (node.notes ?? []).map((note) => {
    if (note.kind === 'revoked') return note;
    if (allPassed && note.status === 'draft') return { ...note, status: 'verified', verified_by: note.verified_by ?? 'evidence' };
    return note;
  });
}

/**
 * A broadcast becomes `resolved` only when the affected node closes and actually
 * cites the impact (its assessment/impact id, a note ref, or the summary). Being
 * injected is `presented`; being read is `read`; neither is resolution.
 */
function resolveImpacts(mainRoot, node, summary, commit) {
  const broadcasts = listBroadcasts(mainRoot);
  const refs = new Set();
  for (const assessment of node.assessments ?? []) if (assessment.broadcast) refs.add(assessment.broadcast);
  for (const impact of node.impacts ?? []) if (impact.broadcast) refs.add(impact.broadcast);
  for (const note of node.notes ?? []) {
    for (const ref of note.refs ?? []) if (/^B-\d+$/.test(String(ref))) refs.add(String(ref));
  }
  for (const match of String(summary).matchAll(/B-\d+/g)) refs.add(match[0]);
  const resolved = [];
  for (const id of refs) {
    const broadcast = broadcasts.find((entry) => entry.id === id);
    if (!broadcast) continue;
    if (!(broadcast.affected ?? []).some((affected) => affected.task_id === node.task_id)) continue;
    appendReceipt(mainRoot, id, { task_id: node.task_id, state: 'resolved', ref: commit });
    resolved.push(id);
  }
  return resolved;
}
