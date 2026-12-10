/**
 * Review verdicts — the rework gate.
 *
 * A review that cannot send work back is just a comment. One real run put the
 * independent review *after* every node was merged, so the reviewer's H-level
 * findings (a non-computable core criterion, missing governance propositions)
 * could only be recorded, never acted on. This module makes a `rework` verdict
 * a host-side veto: `brigade_close` and `brigade_merge` refuse the target until a
 * later `pass` verdict supersedes it.
 *
 * Verdicts are append-only: the newest record for a task wins. Severity is
 * recorded for humans and for `/brigade metrics`-style reporting; the gate
 * itself is binary (pass/rework), because a host cannot judge "how bad".
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { nowIso, nextSeqId, writeJsonAtomic } from './util.js';
import { brigadePaths } from './store.js';

const reviewDir = (mainRoot) => join(brigadePaths(mainRoot).root, 'reviews');

function readAll(mainRoot) {
  const dir = reviewDir(mainRoot);
  if (!existsSync(dir)) return [];
  const records = [];
  for (const name of readdirSync(dir)) {
    if (!/^R-\d+\.json$/.test(name)) continue;
    try {
      const record = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (record && typeof record.id === 'string') records.push(record);
    } catch {
      /* a damaged record must not hide the rest */
    }
  }
  return records.sort((a, b) => a.id.localeCompare(b.id));
}

/** The verdict that currently governs a task, or undefined. */
export function latestReview(mainRoot, taskId) {
  const matches = readAll(mainRoot).filter((record) => record.target_task === taskId);
  return matches[matches.length - 1];
}

/** A task with an unsuperseded `rework` verdict may not close or merge. */
export function openRework(mainRoot, taskId) {
  const latest = latestReview(mainRoot, taskId);
  return latest?.verdict === 'rework' ? latest : undefined;
}

/** Append one verdict and return it. */
export function postReview(mainRoot, { target_task, verdict, severity, body, by, scores, citations }) {
  const dir = reviewDir(mainRoot);
  mkdirSync(dir, { recursive: true });
  const existing = existsSync(dir) ? readdirSync(dir).map((name) => name.replace(/\.json$/, '')) : [];
  const record = {
    id: nextSeqId('R', existing),
    target_task: String(target_task),
    verdict: verdict === 'pass' ? 'pass' : 'rework',
    severity: ['H', 'M', 'L'].includes(severity) ? severity : 'M',
    body: String(body ?? '').slice(0, 2000),
    by: String(by ?? 'unknown'),
    at: nowIso(),
  };
  const normalizedScores = normalizeScores(scores);
  if (normalizedScores) record.scores = normalizedScores;
  const normalizedCitations = normalizeCitations(citations);
  if (normalizedCitations) record.citations = normalizedCitations;
  writeJsonAtomic(join(dir, `${record.id}.json`), record);
  return record;
}

/** Optional 0–5 rubric row; unknown keys are dropped, so two reviewers stay comparable. */
function normalizeScores(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const out = {};
  for (const key of ['focus', 'framework', 'evidence', 'design', 'structure']) {
    if (raw[key] === undefined) continue;
    const value = Number(raw[key]);
    if (Number.isFinite(value) && value >= 0 && value <= 5) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Optional citation-audit tally; both strict and lenient counts can be recorded. */
function normalizeCitations(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const out = {};
  for (const key of ['checked', 'hit', 'partial', 'miss']) {
    if (raw[key] === undefined) continue;
    const value = Number(raw[key]);
    if (Number.isInteger(value) && value >= 0) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
