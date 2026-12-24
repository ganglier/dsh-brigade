/**
 * Compact handoff digest shared by the per-request injection and context_spec.
 *
 * Handoff information comes from the registry (last_summary, notes, evidence),
 * not from re-reading `_memory.md`: the rendered brief is a human projection,
 * and reading it again for every prompt costs tokens without adding facts.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const flat = (value, limit) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
};

export function branchSlug(node) {
  return node.isolation?.agent_slug
    ?? node.isolation?.agent?.replace(/[^a-z0-9]+/gi, '-').toLowerCase()
    ?? 'branch';
}

/** Relative POSIX paths of the branch docs, oldest first. */
export function branchDocs(mainRoot, node) {
  const dir = join(mainRoot, 'brigade', 'branches', branchSlug(node), 'docs');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.md'))
    .map((name) => {
      const file = join(dir, name);
      let mtime = 0;
      try {
        mtime = statSync(file).mtimeMs;
      } catch {
        // A doc that vanishes between readdir and stat is simply skipped.
      }
      return { name, mtime };
    })
    .sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name))
    .map(({ name }) => `brigade/branches/${branchSlug(node)}/docs/${name}`);
}

/**
 * High-signal handoff lines, each already prefixed (`[goal]`, `[last]`, ...).
 * Callers decide how many lines fit their own budget.
 */
export function handoffLines(mainRoot, node, { maxNotes = 2, maxDocs = 4, includeGoal = true } = {}) {
  const lines = [];
  if (includeGoal && node.intent) lines.push(`[goal] ${flat(node.intent, 160)}`);
  if (node.last_summary) lines.push(`[last] ${flat(node.last_summary, 240)}`);
  const notes = (node.notes ?? []).filter((note) => note.kind !== 'revoked');
  for (const note of notes.slice(-maxNotes)) {
    lines.push(`[note] ${note.kind}: ${flat(note.one_line, 120)}`);
  }
  if (notes.length > maxNotes) lines.push(`[notes] ${notes.length} total; older ones are in the full brief`);
  const evidence = (node.evidence ?? []).slice(-1);
  for (const item of evidence) {
    lines.push(`[ev] ${item.ac} ${item.phase} exit=${item.exit} commit=${String(item.commit ?? '').slice(0, 8)}`);
  }
  const docs = branchDocs(mainRoot, node);
  if (docs.length > 0) {
    const shown = docs.slice(-maxDocs);
    lines.push(`[docs] ${shown.join(', ')}${docs.length > maxDocs ? ` (+${docs.length - maxDocs})` : ''}`);
  }
  return lines;
}
