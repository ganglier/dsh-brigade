/**
 * One step of a real flow, executed in its own process so a fault can kill it.
 *
 * Usage: node test/runner.mjs <repo> <claim|note|write|close|reverify|merge|fast-write> <task_id> [--reverify]
 * Faults are selected with brigade_FAULT (see coordinator.faultPoint).
 *
 * The registry is the only state carried between processes, exactly as in a real
 * crash: the runner re-reads it, never a parent's memory.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { planTools } from '../lib/tools-plan.js';
import { workTools } from '../lib/tools-work.js';
import { mergeTools } from '../lib/tools-merge.js';
import { postTools } from '../lib/tools-post.js';
import { loadRegistry } from '../lib/store.js';

const [repo, mode, taskId] = process.argv.slice(2);
const config = { acTimeoutMs: 60_000 };
const resolveMainRoot = () => repo;
const host = { isSessionLive: () => false };
const tools = new Map();
for (const definition of [
  ...planTools({ resolveMainRoot, config, host }),
  ...(() => {
    const work = workTools({ resolveMainRoot, config });
    return [work.query, work.update, work.evidence, work.close];
  })(),
  ...mergeTools({ resolveMainRoot, config }),
  ...postTools({ resolveMainRoot }),
]) {
  tools.set(definition.name, definition);
}

const rootExec = { agent: { id: 'sess-root', session: { header: { cwd: repo } } } };
const childExec = (id) => ({ agent: { id, session: { header: { cwd: repo, parentSession: 'sess-root' } } } });

async function call(name, args, exec = rootExec) {
  const result = await tools.get(name).execute(args, exec);
  if (result.ok === false) {
    process.stderr.write(`${name}: ${result.code} ${result.message}\n`);
    process.exit(3);
  }
  return result;
}

const node = loadRegistry(repo).get(taskId);
if (!node) {
  process.stderr.write(`unknown node ${taskId}\n`);
  process.exit(4);
}

if (mode === 'claim') {
  const token = node.assigned_agent?.reserve_token;
  if (!token) {
    process.stderr.write('no reserve token on the node\n');
    process.exit(5);
  }
  await call(
    'brigade_claim',
    {
      task_id: taskId,
      reserve_token: token,
      understanding: {
        goal: 'produce the fixture file this node exists for',
        not_do: '不碰 docs/ 目录',
        done: [{ id: 'AC-1', expect: 'exit 0' }],
      },
    },
    childExec('sess-child'),
  );
  process.stdout.write(`${JSON.stringify({ task_id: taskId, status: 'doing' })}\n`);
} else if (mode === 'write' || mode === 'fast-write') {
  const worktree = join(repo, node.isolation.path);
  mkdirSync(join(worktree, 'src'), { recursive: true });
  writeFileSync(join(worktree, 'src', mode === 'write' ? 'fault-full.txt' : 'fault-fast.txt'), 'fixture\n');
  process.stdout.write(`${JSON.stringify({ wrote: node.isolation.path })}\n`);
} else if (mode === 'write-unrecorded') {
  // A path of its own: reusing an already-merged path would make the checkpoint
  // empty and close would fail before the fault point.
  const worktree = join(repo, node.isolation.path);
  mkdirSync(join(worktree, 'unrecorded'), { recursive: true });
  writeFileSync(join(worktree, 'unrecorded', 'fault-unrecorded.txt'), 'fixture\n');
  process.stdout.write(`${JSON.stringify({ wrote: node.isolation.path })}\n`);
} else if (mode === 'note') {
  await call('brigade_update', { task_id: taskId, patch: { notes: [{ kind: 'decision', one_line: 'fault fixture note' }] } }, childExec('sess-child'));
  process.stdout.write(`${JSON.stringify({ ok: true })}\n`);
} else if (mode === 'close') {
  const result = await call('brigade_close', { task_id: taskId, summary: 'fault fixture close' }, childExec('sess-child'));
  process.stdout.write(`${JSON.stringify(result)}\n`);
} else if (mode === 'reverify') {
  const result = await call('brigade_close', { task_id: taskId, summary: 'fault fixture reverify', mode: 'reverify' }, childExec('sess-child'));
  process.stdout.write(`${JSON.stringify(result)}\n`);
} else if (mode === 'merge') {
  const result = await call('brigade_merge', { task_id: taskId }, rootExec);
  process.stdout.write(`${JSON.stringify(result)}\n`);
} else {
  process.stderr.write(`unknown mode ${mode}\n`);
  process.exit(6);
}
