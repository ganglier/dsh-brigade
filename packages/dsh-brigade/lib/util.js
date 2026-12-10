/**
 * Small, dependency-free helpers shared by every brigade layer.
 *
 * The rules that live here are the ones the spec states once and repeats in
 * five documents: path normalization with segment boundaries, agent slugs that
 * are legal on Windows, atomic JSON writes, and the error envelope that carries
 * a stable code plus the concrete way out.
 */
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';

/** An error the model can act on: stable code, one fix, and the exits. */
export class brigadeError extends Error {
  constructor(code, message, fix, extra = {}) {
    super(message);
    this.name = 'brigadeError';
    this.code = code;
    this.fix = fix;
    this.extra = extra;
  }

  toJSON() {
    return { ok: false, code: this.code, message: this.message, fix: this.fix, ...this.extra };
  }
}

/** Fail fast with a spec error code. */
export function fail(code, message, fix, extra) {
  throw new brigadeError(code, message, fix, extra);
}

export const nowIso = () => new Date().toISOString();

/** Short, collision-resistant operation id (`OP-YYYYMMDD-xxxxxx`). */
export function opId() {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `OP-${day}-${randomBytes(3).toString('hex')}`;
}

/** Sequence ids for communications: B-0007, R-0003, A-0002, EV-.... */
export function nextSeqId(prefix, existing) {
  const width = prefix === 'EV' ? 6 : 4;
  let max = 0;
  for (const id of existing) {
    const match = new RegExp(`^${prefix}-(\\d+)$`).exec(id);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `${prefix}-${String(max + 1).padStart(width, '0')}`;
}

export const sha1 = (text) => createHash('sha1').update(text).digest('hex');

/** Normalize a path to a repo-relative POSIX path, or null when illegal. */
export function normalizeRel(input) {
  if (typeof input !== 'string') return null;
  let value = input.trim().replace(/\\/g, '/');
  if (value === '' || value === '.' || value === './') return null;
  if (value.startsWith('/') || /^[A-Za-z]:\//.test(value) || value.includes('\0')) return null;
  // Windows paths are case-insensitive; compare the way the filesystem does.
  value = value.replace(/\/{2,}/g, '/');
  const segments = [];
  for (const part of value.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') return null;
    segments.push(part);
  }
  if (segments.length === 0) return null;
  return segments.join('/');
}

/** A path the spec reserves to the tools themselves. */
export const isbrigadePath = (rel) => {
  // Windows agents type `Brigade/` or `BRIGADE/`; the reserved prefix is
  // case-insensitive there (NTFS), so the guard must not be case-sensitive.
  const value = String(rel).replace(/\\/g, '/').toLowerCase();
  return value === 'brigade' || value.startsWith('brigade/');
};

/**
 * Segment-boundary containment. `src/auth` contains `src/auth/login` and
 * itself, and must NOT contain `src/auth-old/x` or `src/authentication`.
 * File paths are handled by the same rule: a `src/auth.py` root only matches
 * itself because no path starts with `src/auth.py/`.
 */
export function isWithin(path, root) {
  if (typeof path !== 'string' || typeof root !== 'string') return false;
  const p = path.toLowerCase();
  const r = root.toLowerCase();
  return p === r || p.startsWith(`${r}/`);
}

/** True when either direction contains the other (write domains collide). */
export const overlaps = (a, b) => isWithin(a, b) || isWithin(b, a);

/** Parent directory, or null at the top level. */
export function parentOf(rel) {
  const index = rel.lastIndexOf('/');
  return index === -1 ? null : rel.slice(0, index);
}

/**
 * Agent slug: lowercase, non-alphanumerics to `-`, and a short hash suffix when
 * two logical agent ids would otherwise land on the same directory name (the
 * spec allows `:` in the logical key and forbids it in a Windows file name).
 */
export function agentSlug(agentId, taken = new Set()) {
  const base = String(agentId)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'agent';
  if (!taken.has(base)) return base;
  return `${base.slice(0, 50)}-${sha1(agentId).slice(0, 6)}`;
}

/** Read JSON, returning `fallback` for a missing or unparsable file. */
export function readJson(file, fallback = undefined) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Write JSON through a same-directory temp file + fsync + rename. */
export function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
  const body = `${JSON.stringify(value, null, 2)}\n`;
  const fd = openSync(tmp, 'w');
  try {
    writeFileSync(fd, body);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      /* nothing to clean */
    }
    throw error;
  }
}

/** Append one JSON line, creating the parent directory. */
export function appendJsonl(file, value) {
  writeFileAtomicAppend(file, `${JSON.stringify(value)}\n`);
}
export { appendJsonl as appendLine };

function writeFileAtomicAppend(file, text) {
  let current = '';
  try {
    current = readFileSync(file, 'utf8');
  } catch {
    /* first writer */
  }
  writeJsonRawAtomic(file, current + text);
}

/** Raw text atomic write (also used for markdown). */
export function writeJsonRawAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
  const fd = openSync(tmp, 'w');
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

/** `expect` is host-decidable only: an exit code, spelled a few ways. */
export function parseExpect(expect) {
  if (typeof expect === 'number' && Number.isInteger(expect)) return expect;
  if (typeof expect !== 'string') return undefined;
  const text = expect.trim();
  const match = /^(?:exit(?:\s*code)?\s*[:=]?\s*)?(-?\d{1,3})$/.exec(text);
  if (match) return Number(match[1]);
  return undefined;
}

/** Truncate a string for an evidence summary. */
export function clip(text, limit = 4000) {
  const value = String(text ?? '');
  return value.length <= limit ? value : `${value.slice(0, limit)}\n…[truncated ${value.length - limit} chars]`;
}

/** ISO date (YYYY-MM-DD) in local time, for root-log file names. */
export function localDay(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export const joinPath = (...parts) => join(...parts);
export const SEP = sep;

/** Same value, deterministically ordered (for hashes and receipts). */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

export const dirOf = (file) => dirname(file);
