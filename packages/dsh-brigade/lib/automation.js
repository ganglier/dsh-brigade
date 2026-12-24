/**
 * Automation leases: unattended operation without losing the human signature.
 *
 * The human signs ONE decision — a lease with scope, limits and an expiry —
 * stored in `brigade/policy.json` under `automation`. Within that lease the
 * plugin may write `approval.by='delegate'` on matching steps, so a headless
 * pipeline (CI, cron, a remote runner) can plan → claim → evidence → close →
 * merge without a person present at every step.
 *
 * The lease cannot do more than a human could:
 * - it only auto-approves steps whose write domain is inside `paths`, whose
 *   `max_files` fits, and whose id matches `task_prefix`;
 * - `.git/`, `.worktrees/` and `brigade/` are never in scope;
 * - publishing to main still needs `allow_merge: true` in the lease, and the
 *   acceptance checks / integration candidate run exactly as before;
 * - it expires; `/brigade automate off` revokes it and clears every delegate
 *   approval it ever wrote;
 * - every decision is appended to `brigade/automation.log`.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import { brigadePaths, loadPolicy, loadRegistry, saveNode } from './store.js';
import { invalidateGuardCache } from './guard.js';
import { normalizeRel, nowIso, sha1, stableStringify, writeJsonAtomic } from './util.js';

const DENY_ROOTS = ['.git', '.worktrees', 'brigade'];

/** The policy fields a lease binds; changing any of them invalidates its hash. */
export function policyFields(automation) {
  return {
    task_prefix: automation?.task_prefix ?? null,
    paths: [...(automation?.paths ?? [])].sort(),
    max_files: automation?.max_files ?? null,
    allow_merge: automation?.allow_merge === true,
    expires_at: automation?.expires_at ?? null,
  };
}

export function policyDigest(automation) {
  return sha1(stableStringify(policyFields(automation)));
}

/** The active lease, or undefined when the human never enabled one. */
export function loadAutomation(mainRoot) {
  const automation = loadPolicy(mainRoot).automation;
  if (!automation || automation.enabled !== true) return undefined;
  return automation;
}

function saveAutomation(mainRoot, automation) {
  const policy = loadPolicy(mainRoot);
  mkdirSync(brigadePaths(mainRoot).root, { recursive: true });
  writeJsonAtomic(brigadePaths(mainRoot).policy, {
    ...policy,
    automation: automation ?? null,
    updated_at: nowIso(),
    changed_by: 'human:/brigade automate',
  });
}

function normalizePath(path) {
  const rel = normalizeRel(path);
  if (!rel) return null;
  return rel.replace(/\\/g, '/').replace(/\/+$/, '');
}

function underDenyRoot(path) {
  return DENY_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));
}

/** Would this step be inside the lease's bounds? (Checked at plan time.) */
export function policyAllows(node, automation) {
  if (node.kind !== 'step') return { ok: false, reason: 'containers are approved through their steps' };
  const expires = Date.parse(automation.expires_at ?? '');
  if (!Number.isFinite(expires) || expires <= Date.now()) return { ok: false, reason: 'lease expired' };
  if (automation.task_prefix && !String(node.task_id).startsWith(automation.task_prefix)) {
    return { ok: false, reason: `task id ${node.task_id} is outside prefix ${automation.task_prefix}` };
  }
  const writes = node.owned_paths?.write ?? [];
  if (!Array.isArray(writes) || writes.length === 0) return { ok: false, reason: 'no write domain' };
  const denied = writes.filter(underDenyRoot);
  if (denied.length > 0) return { ok: false, reason: `reserved path: ${denied.join(', ')}` };
  if ((automation.paths ?? []).length > 0) {
    const roots = automation.paths.map((path) => path.replace(/\\/g, '/').replace(/\/+$/, ''));
    const outside = writes.filter(
      (path) => !roots.some((root) => path === root || path.startsWith(`${root}/`)),
    );
    if (outside.length > 0) return { ok: false, reason: `outside lease paths: ${outside.join(', ')}` };
  }
  const declared = Number(node.max_files ?? 3);
  if (automation.max_files && declared > automation.max_files) {
    return { ok: false, reason: `declares max_files ${declared} > lease ${automation.max_files}` };
  }
  if ((node.accept ?? []).length === 0) return { ok: false, reason: 'no acceptance check' };
  return { ok: true };
}

/**
 * Turn a lease into the approval record the pipeline already understands.
 * `planHash` is passed in by the caller (toolkit's planDigest) so this module
 * never imports toolkit — no import cycle.
 */
export function delegateApproval(automation, planHash) {
  return {
    by: 'delegate',
    at: nowIso(),
    grant: automation.grant_id,
    plan_hash: planHash,
    policy_hash: automation.policy_hash,
    expires_at: automation.expires_at,
  };
}

/** Enable a lease (human command). Returns the stored automation record. */
export function enableAutomation(mainRoot, { hours, allowMerge = false, paths = [], maxFiles = null, prefix = null } = {}) {
  const duration = Number(hours);
  if (!Number.isFinite(duration) || duration <= 0 || duration > 24 * 90) {
    throw Object.assign(new Error('--hours must be a positive number of hours (max 2160)'), { code: 'E_INVALID_INPUT' });
  }
  const writes = (Array.isArray(paths) ? paths : String(paths ?? '').split(',').filter(Boolean))
    .map((path) => normalizePath(path))
    .filter(Boolean);
  const denied = writes.filter(underDenyRoot);
  if (denied.length > 0) {
    throw Object.assign(new Error(`refusing reserved paths in the lease: ${denied.join(', ')}`), { code: 'E_INVALID_INPUT' });
  }
  const files = maxFiles === null || maxFiles === undefined ? null : Number(maxFiles);
  if (files !== null && (!Number.isInteger(files) || files < 1 || files > 10)) {
    throw Object.assign(new Error('--max-files must be an integer 1..10'), { code: 'E_INVALID_INPUT' });
  }
  const automation = {
    enabled: true,
    grant_id: `G-${randomBytes(4).toString('hex')}`,
    by: 'human',
    at: nowIso(),
    expires_at: new Date(Date.now() + duration * 3_600_000).toISOString(),
    task_prefix: prefix || null,
    paths: writes,
    max_files: files,
    allow_merge: allowMerge === true,
    policy_hash: null,
  };
  automation.policy_hash = policyDigest(automation);
  saveAutomation(mainRoot, automation);
  logEvent(mainRoot, {
    event: 'enable',
    grant: automation.grant_id,
    expires_at: automation.expires_at,
    allow_merge: automation.allow_merge,
    paths: automation.paths,
    max_files: automation.max_files,
    task_prefix: automation.task_prefix,
  });
  return automation;
}

/** Revoke the lease and clear every delegate approval it wrote. */
export function disableAutomation(mainRoot) {
  const nodes = loadRegistry(mainRoot, { fresh: true });
  let cleared = 0;
  for (const node of nodes.values()) {
    if (node.approval?.by !== 'delegate') continue;
    invalidateGuardCache();
    saveNode(mainRoot, {
      ...node,
      approval: null,
      status: node.status === 'ready' ? 'planned' : node.status,
      blocked_reason: null,
    });
    cleared += 1;
  }
  const previous = loadPolicy(mainRoot).automation;
  saveAutomation(mainRoot, null);
  logEvent(mainRoot, { event: 'disable', cleared, grant: previous?.grant_id ?? null });
  return cleared;
}

/** One line for the panel / status views. */
export function describeAutomation(automation) {
  if (!automation) return 'automation off (every step needs /brigade approve)';
  const remaining = Math.max(0, (Date.parse(automation.expires_at ?? '') - Date.now()) / 3_600_000);
  const scope = automation.paths.length > 0 ? automation.paths.join(',') : '*';
  return `automation ${automation.grant_id} · ${remaining.toFixed(1)}h left · paths ${scope} · max_files ${automation.max_files ?? '*'}` +
    `${automation.allow_merge ? ' · merge allowed' : ' · merge needs a human'} · prefix ${automation.task_prefix ?? '*'}`;
}

/** Append-only audit trail; never read back by any decision. */
export function logEvent(mainRoot, event) {
  try {
    const paths = brigadePaths(mainRoot);
    mkdirSync(paths.root, { recursive: true });
    appendFileSync(join(paths.root, 'automation.log'), `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
  } catch {
    // Logging must never fail the pipeline; the registry still records approval.
  }
}
