/**
 * Per-step admission gate for the brigade tools.
 *
 * Registering ten kilobytes of JSON schema in workspaces that cannot run brigade
 * (a plain folder, an Obsidian plugin directory, any non-Git tree) is pure token
 * cost: the tool can only ever answer `E_NOT_REPO`. The gate hides the whole
 * family there and keeps it visible where the registry can actually work.
 *
 * `when` runs for every tool at every step; the short cache collapses the eight
 * lookups into one `git rev-parse` per step.
 */
import { cwdFor } from './context.js';

export function makeRepoGate(resolveMainRoot, { ttlMs = 4000, maxEntries = 64 } = {}) {
  const cache = new Map();
  return function repoGate(context) {
    const agent = context?.agent;
    if (!agent) return false;
    const cwd = cwdFor(agent);
    const key = `${String(agent.id)}|${cwd}`;
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && now - hit.at < ttlMs) return hit.ok;
    let ok = false;
    try {
      ok = Boolean(resolveMainRoot(agent));
    } catch {
      ok = false;
    }
    cache.set(key, { at: now, ok });
    if (cache.size > maxEntries) {
      for (const [entryKey, entry] of cache) {
        if (now - entry.at > ttlMs * 4) cache.delete(entryKey);
      }
    }
    return ok;
  };
}
