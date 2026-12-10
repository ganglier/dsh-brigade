/**
 * Holds the repository mutation lock from a SECOND live process, so the parent
 * can prove that registry writes fail closed instead of racing the holder.
 *
 * Usage: node test/lock-holder.mjs <repo>
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const repo = process.argv[2];
writeFileSync(join(repo, '.brigade.lock'), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
process.stdout.write('holding\n');
// Long enough for the parent to try several writes; the parent kills us after.
setTimeout(() => process.exit(0), 20_000);
