/**
 * Single-writer coordination (v3.7).
 *
 * One canonical repository has one logical writer. In this process that is an
 * in-memory set of queues: one per agent branch and one global main barrier.
 * A second, live process on the same repository is refused rather than raced,
 * which is the fail-closed half of `E_COORDINATOR_REQUIRED`; a dead holder's
 * lock file is reclaimed because the OS process is gone.
 */
import { closeSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { brigadeError, nowIso, opId } from './util.js';
import { brigadePaths, dropOperation, loadOperation, loadOperations, writeOperation } from './store.js';

const live = new Set();
const repoLocks = new Map();
const mutationScope = new AsyncLocalStorage();

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** A best-effort OS-visible lock: an exclusively created file naming the owner. */
function takeRepoLock(mainRoot) {
  const key = mainRoot.toLowerCase();
  const depth = repoLocks.get(key) ?? 0;
  if (depth > 0) {
    repoLocks.set(key, depth + 1);
    return () => {
      const next = (repoLocks.get(key) ?? 1) - 1;
      if (next <= 0) repoLocks.delete(key);
      else repoLocks.set(key, next);
    };
  }
  const paths = brigadePaths(mainRoot);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(paths.lock, 'wx');
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: nowIso() }));
      closeSync(fd);
      repoLocks.set(key, 1);
      return () => {
        const next = (repoLocks.get(key) ?? 1) - 1;
        if (next > 0) {
          repoLocks.set(key, next);
          return;
        }
        repoLocks.delete(key);
        try {
          rmSync(paths.lock, { force: true });
        } catch {
          /* a stale file is harmless: ownership is the exclusive create */
        }
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let holder;
      try {
        holder = JSON.parse(readFileSync(paths.lock, 'utf8'));
      } catch {
        holder = undefined;
      }
      if (holder && holder.pid !== process.pid && processAlive(holder.pid)) {
        throw new brigadeError(
          'E_COORDINATOR_REQUIRED',
          `another live brigade writer (pid ${holder.pid}) owns ${paths.lock}`,
          'Finish or stop that session; concurrent writers on one canonical repo are refused rather than raced.',
        );
      }
      // The exclusive create is followed by a write; a reader racing that window
      // sees an empty file. Never reclaim a lock that is still being written.
      if (!holder) {
        let ageMs = Infinity;
        try {
          ageMs = Date.now() - statSync(paths.lock).mtimeMs;
        } catch {
          /* the holder may already be gone */
        }
        if (ageMs < 30_000) {
          throw new brigadeError(
            'E_COORDINATOR_REQUIRED',
            `another brigade writer is creating ${paths.lock}`,
            'Retry in a moment; a half-written empty lock is never reclaimed.',
          );
        }
      }
      try {
        rmSync(paths.lock, { force: true });
      } catch {
        /* retry below */
      }
    }
  }
  throw new brigadeError(
    'E_COORDINATOR_REQUIRED',
    'could not take the brigade coordination lock',
    'Check `.brigade.lock` in the repository root and retry.',
  );
}

/** Refuse any new mutation while an unfinished durable intent exists. */
export function assertNoPendingOperation(mainRoot, ignore = new Set()) {
  const pending = loadOperations(mainRoot).filter((op) => op.phase !== 'completed' && op.phase !== 'failed' && !ignore.has(op.op_id));
  if (pending.length > 0) {
    throw new brigadeError(
      'E_RECOVERY_REQUIRED',
      `unfinished operations need recovery first: ${pending.map((op) => `${op.op_id}(${op.kind}/${op.phase})`).join(', ')}`,
      'Run `/brigade recover` (or re-run the interrupted tool) before any new mutation; state is never guessed.',
      { operations: pending.map((op) => ({ op_id: op.op_id, kind: op.kind, phase: op.phase })) },
    );
  }
}

/**
 * In-process serialization for every registry/Git mutation.
 *
 * The repo lock file only excludes OTHER processes; two asynchronous tool calls
 * in this process would otherwise interleave at their first `await`. The chain
 * below is the single writer: top-level calls queue on it, and a nested call
 * (merge's main barrier inside its agent queue) re-enters instead of waiting on
 * itself.
 */
const chains = new Map();

async function serialized(mainRoot, fn, options = {}) {
  const key = mainRoot.toLowerCase();
  const scope = mutationScope.getStore();
  if (scope && scope.key === key) {
    // Re-entry from the SAME top-level mutation (merge's main barrier inside its
    // agent queue). A different top-level call for the same repo must still queue,
    // even while this one is awaiting (TEST P0-8).
    assertNoPendingOperation(mainRoot, new Set(options.ignore ?? []));
    return await fn();
  }
  const prior = chains.get(key) ?? Promise.resolve();
  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  const tail = prior.then(() => gate);
  chains.set(key, tail);
  await prior;
  let unlock;
  try {
    unlock = takeRepoLock(mainRoot);
    assertNoPendingOperation(mainRoot, new Set(options.ignore ?? []));
    return await mutationScope.run({ key }, fn);
  } finally {
    if (unlock) unlock();
    releaseGate();
    if (chains.get(key) === tail) chains.delete(key);
  }
}

/** Run `fn` as the only mutation for this agent; a live one is `E_AGENT_BUSY`. */
export async function withAgentQueue(mainRoot, agentKey, fn, options = {}) {
  const key = `${mainRoot.toLowerCase()}::${agentKey}`;
  if (live.has(key)) {
    throw new brigadeError(
      'E_AGENT_BUSY',
      `agent ${agentKey} already has a mutation in flight`,
      'Wait for it to finish. There is no TTL takeover; a crashed coordinator is recovered from operations/.',
    );
  }
  return serialized(mainRoot, async () => {
    // The live key is taken only after the repo lock is held, so a lock failure
    // (another live process) cannot leave this process permanently "busy".
    live.add(key);
    try {
      return await fn();
    } finally {
      live.delete(key);
    }
  }, options);
}

/** Run `fn` holding the global main barrier; a live one is `E_MERGE_BUSY`. */
export async function withMainBarrier(mainRoot, fn, options = {}) {
  const key = `${mainRoot.toLowerCase()}::__main__`;
  if (live.has(key)) {
    throw new brigadeError(
      'E_MERGE_BUSY',
      'the global main barrier is held by another merge or fast publish',
      'Retry after the current publish finishes.',
    );
  }
  return serialized(mainRoot, async () => {
    live.add(key);
    try {
      return await fn();
    } finally {
      live.delete(key);
    }
  }, options);
}

/**
 * Serialize a plain registry/communication write that is not a Git mutation
 * (plan, update, post, human commands). Same repo lock and same pending-operation
 * gate as the Git queues, so a second process cannot bypass either.
 */
export async function withRepoWrite(mainRoot, fn, options = {}) {
  return serialized(mainRoot, fn, options);
}

/**
 * Start a durable intent before any Git mutation touches the repository.
 *
 * The operation is the proof that recovery is allowed to look at a partial
 * state: `kind` says what was being done, `phase` says how far it got, and the
 * identity fields (`base`, `h`, `candidate`, `publish_head`, `path`, `ref`)
 * say which commits and which worktree belong to this operation and to no other.
 */
export function beginOperation(mainRoot, fields) {
  const op = writeOperation(mainRoot, {
    op_id: fields.op_id ?? opId(),
    kind: fields.kind,
    task_id: fields.task_id,
    agent: fields.agent,
    agent_slug: fields.agent_slug,
    expected_base: fields.expected_base,
    phase: fields.phase ?? 'prepared',
    nodes: fields.nodes ?? [],
    base: fields.base,
    h: fields.h,
    candidate: fields.candidate,
    publish_head: fields.publish_head,
    pre_head: fields.pre_head,
    expected_tree: fields.expected_tree,
    patch_id: fields.patch_id,
    message: fields.message,
    path: fields.path,
    ref: fields.ref,
    at: nowIso(),
  });
  return op;
}

/** Advance an intent's phase (and identity fields) without finishing it. */
export function markOperation(mainRoot, op, phase, extra = {}) {
  if (!op) return undefined;
  const current = loadOperation(mainRoot, op.op_id) ?? op;
  return writeOperation(mainRoot, { ...current, ...extra, phase });
}

/**
 * Finish an intent. Call this only after the state it records has actually been
 * persisted: an operation marked completed is exactly what recovery trusts, so
 * closing it before the acceptance run would hide the crash window it exists for.
 */
export function completeOperation(mainRoot, op, extra = {}) {
  if (!op) return undefined;
  const current = loadOperation(mainRoot, op.op_id) ?? op;
  const done = writeOperation(mainRoot, { ...current, ...extra, phase: 'completed', completed_at: nowIso() });
  dropOperation(mainRoot, done);
  return done;
}

/** Finish an intent that changed nothing and needs no recovery. */
export function abortOperation(mainRoot, op, reason, extra = {}) {
  if (!op) return undefined;
  const current = loadOperation(mainRoot, op.op_id) ?? op;
  const done = writeOperation(mainRoot, {
    ...current,
    ...extra,
    phase: 'completed',
    aborted_reason: reason,
    completed_at: nowIso(),
  });
  dropOperation(mainRoot, done);
  return done;
}

/**
 * Test-only crash point. A fault-injection run sets `brigade_FAULT` to one or
 * more of these names; the process dies exactly there, without unwinding, which
 * is what a real crash looks like from the repository's point of view.
 */
export function faultPoint(point) {
  const configured = process.env.brigade_FAULT;
  if (!configured) return;
  if (!configured.split(',').map((item) => item.trim()).includes(point)) return;
  process.stderr.write(`[brigade-fault] ${point}\n`);
  process.exit(97);
}

/** Whether any live writer currently exists in this process. */
export function busyAgents() {
  return [...live].filter((key) => !key.endsWith('::__main__')).map((key) => key.split('::').pop());
}

export function mainBusy() {
  return [...live].some((key) => key.endsWith('::__main__'));
}

export { repoLocks };
