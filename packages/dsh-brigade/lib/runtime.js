/**
 * Loaded-code identity.
 *
 * A junction-mounted plugin has no version lock: `package.json` may say one
 * version while the running process loaded last week's files (the review found
 * exactly this: 0.8.2 declared, code changing after the number was written). The
 * host cannot fix that, but it can make the loaded code provable: report the
 * entry path, a hash of the loaded entry, and the load time wherever a human or
 * agent needs to trust "which build answered".
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function sha256(file) {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex');
  } catch {
    return undefined;
  }
}

const pkg = readJsonSafe(join(here, '..', 'package.json'), {});
const entry = join(here, 'index.js');
const identity = Object.freeze({
  name: typeof pkg.name === 'string' ? pkg.name : 'dsh-brigade',
  version: typeof pkg.version === 'string' ? pkg.version : 'unknown',
  entry,
  entry_sha256: sha256(entry)?.slice(0, 12),
  package_sha256: sha256(join(here, '..', 'package.json'))?.slice(0, 12),
  loaded_at: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
});

/** A fresh copy, so callers can serialize it without mutating the frozen identity. */
export function runtimeIdentity() {
  return { ...identity };
}

/** One-line form for `/brigade doctor`: `dsh-brigade@0.9.0 loaded=… entry=index.js#abc123`. */
export function runtimeLine() {
  return `${identity.name}@${identity.version} loaded=${identity.loaded_at} entry=index.js#${identity.entry_sha256 ?? 'unknown'} node=${identity.node}`;
}
