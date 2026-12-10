/**
 * The one implementation of "a human signs off on steps".
 *
 * Two entry points share it so approval can never mean two different things:
 * - `/brigade approve` (the human typing a command in the GUI);
 * - `POST /brigade/approve` (the Web UI panel: clicking Approve is the human act).
 */
import { invalidateGuardCache } from './guard.js';
import { loadRegistry, saveNode } from './store.js';
import { planDigest } from './toolkit.js';
import { nowIso } from './util.js';

/**
 * A human signature can start a step, re-arm a stale one, renew any step that is
 * already running, and re-sign a merging node whose plan changed before publish.
 * Containers are approved through their steps.
 */
export const APPROVABLE_STATUSES = new Set(['planned', 'ready', 'doing', 'blocked', 'merging']);

/**
 * @param {string} mainRoot
 * @param {object} options
 * @param {boolean} options.all — every approvable step
 * @param {string[]} options.ids — explicit task ids
 * @param {string} options.note — where the signature came from
 * @returns {{signed: string[], notes: string[]}} signed ids in registry order, plus per-node lines
 */
export function approveSteps(mainRoot, { all = false, ids = [], note = '/brigade approve' } = {}) {
  const nodes = loadRegistry(mainRoot);
  const byId = ids.map((id) => nodes.get(id)).filter(Boolean);
  const missing = ids.filter((id) => !nodes.has(id));
  const targets = all
    ? [...nodes.values()].filter((node) => node.kind === 'step' && APPROVABLE_STATUSES.has(node.status))
    : byId;
  const signed = [];
  const notes = missing.map((id) => `${id}: no such node`);
  for (const node of targets) {
    if (node.kind !== 'step') {
      notes.push(`${node.task_id}: containers are approved through their steps`);
      continue;
    }
    invalidateGuardCache();
    const approvedNode = saveNode(mainRoot, {
      ...node,
      approval: { by: 'human', at: nowIso(), note, plan_hash: planDigest(node) },
      status: node.status === 'planned' ? 'ready' : node.status,
    });
    signed.push(approvedNode.task_id);
    notes.push(`${approvedNode.task_id}: approval.by=human → ${approvedNode.status}`);
  }
  return { signed, notes };
}
