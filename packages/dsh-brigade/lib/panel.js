/**
 * A compact status panel: the one view a human (or the root model) reads to see
 * where the pipeline stands and what the next decision is.
 *
 * Two consumers share this module so the panel cannot drift:
 * - text — `brigade_query({view:"panel"})` for the model, `/brigade panel` for the human;
 * - structured — the Web UI tab (`GET /brigade/panel`), which renders `panelSnapshot`.
 *
 * It never writes, and every pending item names the exact command that clears it,
 * so the panel cannot become a second source of truth.
 */
import { headOf, mainBranchOf } from './git.js';
import { loadOperations, loadPolicy, loadRegistry } from './store.js';
import { approvalProblem } from './toolkit.js';
import { describeAutomation, loadAutomation } from './automation.js';

const BAR = 20;
const NODE_ROWS = 40;
const MAX_PATHS_TEXT = 34;

function shortPaths(list) {
  const text = (list ?? []).join(' ');
  return text.length > MAX_PATHS_TEXT ? `${text.slice(0, MAX_PATHS_TEXT - 3)}...` : text;
}

function evidenceCount(node) {
  return (node.evidence ?? []).filter((item) => item.status !== 'superseded').length;
}

function approvalTag(node, ttl, automation) {
  if (node.status === 'done' || node.status === 'abandoned') return '';
  if (node.approval?.by === 'delegate') {
    const problem = approvalProblem(node, ttl, automation);
    if (problem === 'E_AUTOMATION_EXPIRED') return 'lease expired';
    if (problem === 'E_AUTOMATION_DENIED') return 'lease revoked';
    if (problem === 'E_APPROVAL_STALE') return 'approval stale';
    return automation?.allow_merge ? 'auto (merge ok)' : 'auto (no merge)';
  }
  const problem = approvalProblem(node, ttl);
  if (problem === 'E_APPROVAL_REQUIRED') return 'needs approve';
  if (problem === 'E_APPROVAL_STALE') return 'approval stale';
  return '';
}

function nextAction(steps, pendingApproval, ops) {
  if (ops.length > 0) return '/brigade recover';
  const planned = pendingApproval.filter((node) => node.status === 'planned');
  if (planned.length > 0) return `/brigade approve ${planned.map((node) => node.task_id).join(' ')}`;
  const stale = pendingApproval.filter((node) => node.status !== 'planned');
  if (stale.length > 0) return `/brigade approve ${stale.map((node) => node.task_id).join(' ')}`;
  const ready = steps.filter((node) => node.status === 'ready' && !node.assigned_agent?.reserved_until);
  if (ready.length > 0) return `brigade_claim({task_id:"${ready[0].task_id}"})`;
  const reserved = steps.filter((node) => node.status === 'ready' && node.assigned_agent?.reserved_until);
  if (reserved.length > 0) {
    return `reserved: ${reserved.map((node) => `${node.task_id} (${node.assigned_agent?.agent ?? '?'})`).join(', ')} — bind with the reserve token`;
  }
  if (steps.some((node) => node.status === 'merging')) return 'brigade_merge()';
  const doing = steps.filter((node) => node.status === 'doing');
  if (doing.length > 0) return `waiting: ${doing.map((node) => `${node.task_id} (${node.isolation?.agent ?? '?'})`).join(', ')}`;
  return undefined;
}

/**
 * The structured form of the panel, consumed by the Web UI tab.
 * Field names match `renderPanel`'s wording so both stay one concept.
 */
export function panelSnapshot(mainRoot, config = {}) {
  const registry = loadRegistry(mainRoot);
  const nodes = [...registry.values()].sort((a, b) => a.task_id.localeCompare(b.task_id));
  const steps = nodes.filter((node) => node.kind === 'step');
  const counts = {};
  for (const node of steps) counts[node.status] = (counts[node.status] ?? 0) + 1;
  const total = steps.length;
  const done = counts.done ?? 0;
  const filled = total === 0 ? 0 : Math.round((done / total) * BAR);
  const ttl = config.approvalTtlHours ?? 24;
  const automation = loadAutomation(mainRoot);
  const pendingApproval = steps.filter(
    (node) => !['done', 'abandoned'].includes(node.status) && approvalProblem(node, ttl, automation) !== undefined,
  );
  const ops = loadOperations(mainRoot).filter((op) => op.phase !== 'completed');

  let head = 'no-commit';
  try {
    head = headOf(mainRoot).slice(0, 8);
  } catch {
    // Unborn branch: the panel still renders so the user can run bootstrap.
  }
  let branch = '?';
  try {
    branch = mainBranchOf(mainRoot) ?? '?';
  } catch {
    // Same as above.
  }

  return {
    main: head,
    branch,
    tier: loadPolicy(mainRoot).tier ?? 'L2',
    approval_enabled: config.panelApproval === true,
    progress: { total, done, filled, bar: BAR, counts },
    approvals: {
      pending: pendingApproval.map((node) => ({
        task_id: node.task_id,
        status: node.status,
        stale: approvalProblem(node, ttl, automation) === 'E_APPROVAL_STALE',
      })),
      command: pendingApproval.length > 1 ? '/brigade approve --all' : `/brigade approve ${pendingApproval[0]?.task_id ?? ''}`,
    },
    automation: automation
      ? {
        grant: automation.grant_id,
        expires_at: automation.expires_at,
        allow_merge: automation.allow_merge === true,
        paths: automation.paths ?? [],
        max_files: automation.max_files ?? null,
        task_prefix: automation.task_prefix ?? null,
      }
      : null,
    operations: ops.slice(0, 20).map((op) => ({ op_id: op.op_id, kind: op.kind, phase: op.phase })),
    nodes: steps.slice(0, NODE_ROWS).map((node) => ({
      task_id: node.task_id,
      status: node.status,
      flow: node.flow ?? '',
      title: node.title ?? '',
      paths: shortPaths(node.owned_paths?.write),
      accepts: node.accept?.length ?? 0,
      evidence: evidenceCount(node),
      approval: approvalTag(node, ttl, automation),
    })),
    truncated: Math.max(0, steps.length - NODE_ROWS),
    next: nextAction(steps, pendingApproval, ops) ?? null,
  };
}

export function renderPanel(mainRoot, config = {}) {
  const panel = panelSnapshot(mainRoot, config);
  const { counts } = panel.progress;
  const summary = Object.entries(counts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}:${value}`)
    .join(' · ');

  const lines = [];
  lines.push(`brigade panel · main ${panel.main} · ${panel.branch} · tier ${panel.tier}`);
  lines.push(
    `progress  [${'#'.repeat(panel.progress.filled)}${'-'.repeat(panel.progress.bar - panel.progress.filled)}] ${panel.progress.done}/${panel.progress.total} done · ${summary || 'empty'}`,
  );
  lines.push(`automation  ${describeAutomation(loadAutomation(mainRoot))}`);

  const pending = panel.approvals.pending;
  if (pending.length === 0) {
    lines.push('approvals none pending');
  } else {
    const stale = pending.filter((node) => node.stale);
    lines.push(
      `approvals ${pending.length} pending${stale.length ? ` (${stale.length} stale)` : ''}: ${pending
        .map((node) => node.task_id)
        .join(', ')}`,
    );
    lines.push(`          → ${pending.length > 1 ? '/brigade approve --all' : `/brigade approve ${pending[0].task_id}`}`);
  }

  lines.push(
    panel.operations.length === 0
      ? 'operations none unfinished'
      : `operations ${panel.operations.length} unfinished: ${panel.operations
        .slice(0, 4)
        .map((op) => `${op.op_id} ${op.kind}/${op.phase}`)
        .join(', ')} → /brigade recover`,
  );

  lines.push('nodes');
  if (panel.nodes.length === 0) lines.push('  (none planned yet — brigade_plan creates the slice)');
  for (const node of panel.nodes) {
    lines.push(
      `  ${node.task_id.padEnd(7)} ${String(node.status).padEnd(8)} ${String(node.flow).padEnd(4)} ${node.paths.padEnd(34)} AC${node.accepts} ev${node.evidence}${node.approval ? `  ${node.approval}` : ''}`,
    );
  }
  if (panel.truncated > 0) lines.push(`  … ${panel.truncated} more`);

  if (panel.next) lines.push(`next      ${panel.next}`);
  return lines.join('\n');
}
