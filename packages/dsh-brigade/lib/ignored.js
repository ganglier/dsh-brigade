/**
 * Deliverables that live outside Git.
 *
 * Real projects keep append-only evidence in ignored files (for example
 * `docs/process/prd/*.journal.jsonl`). A worktree sees its own copy, and a Git
 * merge cannot carry it back: the file is never committed. The plugin therefore
 * does two things:
 *
 * - detect them (plan warning, close result) so nobody believes a silent ignore
 *   is a delivered change;
 * - copy an explicit allow-list back to the main tree after a successful
 *   publish, when `brigade/bootstrap.json` names it under `sync_after_publish`.
 *
 * The allow-list is explicit on purpose: blindly copying ignored files (data,
 * databases, secrets) on publish would be a foot-gun.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gitRaw } from './git.js';

/** Read the per-repository sync allow-list from brigade/bootstrap.json. */
export function readSyncList(mainRoot) {
  try {
    const config = JSON.parse(readFileSync(join(mainRoot, 'brigade', 'bootstrap.json'), 'utf8'));
    return Array.isArray(config.sync_after_publish)
      ? config.sync_after_publish.filter((item) => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

/**
 * Ignored files inside the node's write domains that currently exist in the
 * worktree. These are the changes Git will never publish.
 */
export function ignoredDeliverables(worktree, domains) {
  const result = [];
  if (!existsSync(worktree) || domains.length === 0) return result;
  const status = gitRaw(worktree, ['status', '--porcelain', '--ignored', '--untracked-files=all']).stdout;
  for (const line of status.split(/\r?\n/)) {
    if (!line.startsWith('!! ')) continue;
    const path = line.slice(3).trim().replace(/\\/g, '/');
    if (domains.some((domain) => path === domain || path.startsWith(`${domain}/`))) result.push(path);
  }
  return result;
}

/**
 * Copy the allow-listed files from a node worktree back to the main tree after
 * the publish succeeded. Returns what was copied, for the tool result.
 */
export function syncAfterPublish(mainRoot, worktree, taskId) {
  const synced = [];
  for (const rel of readSyncList(mainRoot)) {
    const source = join(worktree, rel);
    const target = join(mainRoot, rel);
    if (!existsSync(source)) continue;
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    synced.push({ path: rel, task_id: taskId });
  }
  return synced;
}
