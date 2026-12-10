/**
 * P1 regression suite for the single-writer coordinator.
 *
 *  1. a second LIVE process holding `.brigade.lock` makes update / post / the
 *     approve command fail with E_COORDINATOR_REQUIRED (fail closed);
 *  2. after the holder dies, the same calls succeed — the in-process `live`
 *     keys were never polluted by the failed lock acquisition;
 *  3. an agent queue and the main barrier refuse a concurrent second mutation
 *     with E_AGENT_BUSY / E_MERGE_BUSY, and release normally.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, openSync, readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

import { planTools } from '../lib/tools-plan.js';
import { workTools } from '../lib/tools-work.js';
import { mergeTools } from '../lib/tools-merge.js';
import { postTools } from '../lib/tools-post.js';
import { installCommands } from '../lib/commands.js';
import { withAgentQueue, withMainBarrier, withRepoWrite, busyAgents, mainBusy } from '../lib/coordinator.js';
import { loadRegistry } from '../lib/store.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const repo = mkdtempSync(join(tmpdir(), 'brigade-concurrency-'));
const steps = [];
const step = (name) => {
  steps.push(name);
  console.log(`• ${name}`);
};
function git(...args) {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}
git('init', '-b', 'main');
git('config', 'user.email', 'brigade@example.test');
git('config', 'user.name', 'brigade concurrency test');
writeFileSync(join(repo, 'README.md'), '# concurrency fixture\n');
git('add', '-A');
git('commit', '-m', 'init');

const config = { acTimeoutMs: 60_000 };
const root = { agent: { id: 'sess-root', session: { header: { cwd: repo } } } };
const child = (id) => ({ agent: { id, session: { header: { cwd: repo, parentSession: 'sess-root' } } } });
const raw = new Map();
for (const definition of [
  ...planTools({ resolveMainRoot: () => repo, config, host: { isSessionLive: () => false, hasMemory: () => true } }),
  ...(() => {
    const work = workTools({ resolveMainRoot: () => repo, config });
    return [work.query, work.update, work.evidence, work.close];
  })(),
  ...mergeTools({ resolveMainRoot: () => repo, config }),
  ...postTools({ resolveMainRoot: () => repo }),
]) {
  raw.set(definition.name, definition);
}
// Reproduce the registration wrapper from lib/index.js: every mutating tool takes
// the repository write gate, brigade_query does not.
const tools = new Map();
for (const [name, definition] of raw) {
  tools.set(
    name,
    name === 'brigade_query'
      ? definition
      : {
          ...definition,
          async execute(args, exec) {
            try {
              return await withRepoWrite(repo, () => definition.execute(args, exec));
            } catch (error) {
              return { ok: false, code: error.code ?? 'E_INTERNAL', message: String(error.message), fix: error.fix };
            }
          },
        },
  );
}
let command;
const fakeCtx = {
  effect: (factory) => {
    const dispose = factory();
    return typeof dispose === 'function' ? dispose : () => {};
  },
  inject: (_names, factory) => factory(fakeCtx),
  commands: { register: (definition) => ((command = definition), () => {}) },
};
installCommands(fakeCtx, () => repo);

const node = await (async () => {
  const planned = await tools.get('brigade_plan').execute(
    {
      mode: 'direct',
      nodes: [
        {
          title: 'concurrency probe',
          intent: 'hold a claimed node while another process owns the repository lock',
          scope: { in: ['src'], out: ['不改 docs/'] },
          owned_paths: { write: ['src/probe.txt'], read_only_none_reason: 'fixture' },
          accept: [{ id: 'AC-1', cmd: 'node -e "process.exit(0)"', expect: 'exit 0' }],
          flow: 'fast',
          agent_target: 'dev-concurrency',
        },
      ],
    },
    root,
  );
  const id = planned.created[0].task_id;
  await command.handler({ rawInput: 'approve --all', agent: root.agent });
  const reserved = await tools.get('brigade_claim').execute({ task_id: id, reserve_only: true, agent_target: 'dev-concurrency' }, root);
  await tools.get('brigade_claim').execute(
    {
      task_id: id,
      reserve_token: reserved.reserve_token,
      understanding: { goal: 'prove fail-closed registry writes', not_do: '不碰 docs/ 目录', done: [{ id: 'AC-1', expect: 'exit 0' }] },
    },
    child('sess-concurrency'),
  );
  return loadRegistry(repo).get(id);
})();
const taskId = node.task_id;

/** Spawn the lock holder and wait until it announces ownership. */
const holder = spawn(process.execPath, [join(HERE, 'lock-holder.mjs'), repo], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('lock holder did not start')), 10_000);
  holder.stdout.on('data', (chunk) => {
    if (String(chunk).includes('holding')) {
      clearTimeout(timer);
      resolve();
    }
  });
  holder.on('error', reject);
});

step('a second live process owns the lock: update fails closed');
const updateDenied = await tools.get('brigade_update').execute({ task_id: taskId, patch: { notes: [{ kind: 'trap', one_line: 'contended write' }] } }, child('sess-concurrency'));
assert.equal(updateDenied.ok, false, JSON.stringify(updateDenied));
assert.equal(updateDenied.code, 'E_COORDINATOR_REQUIRED');

step('post and the human approve command fail closed too');
const postDenied = await tools.get('brigade_post').execute({ kind: 'board', topic: 'contended', body: 'should fail' }, child('sess-concurrency'));
assert.equal(postDenied.ok, false);
assert.equal(postDenied.code, 'E_COORDINATOR_REQUIRED');
const approveDenied = await command.handler({ rawInput: 'approve --all', agent: root.agent });
assert.equal(approveDenied.kind, 'error');
assert.match(approveDenied.text, /E_COORDINATOR_REQUIRED/);

step('a failed lock acquisition leaves no sticky busy state');
assert.deepEqual(busyAgents(), []);
assert.equal(mainBusy(), false);

step('after the holder dies the same write succeeds');
holder.kill();
await new Promise((resolve) => holder.on('exit', resolve));
const updateOk = await tools.get('brigade_update').execute({ task_id: taskId, patch: { notes: [{ kind: 'trap', one_line: 'after the holder died' }] } }, child('sess-concurrency'));
assert.equal(updateOk.ok, true, JSON.stringify(updateOk));

step('the agent queue and main barrier refuse a concurrent mutation');
let release;
const held = withAgentQueue(repo, 'dev-concurrency', () => new Promise((resolve) => {
  release = resolve;
}));
await new Promise((resolve) => setTimeout(resolve, 20));
const busy = await withAgentQueue(repo, 'dev-concurrency', async () => 'should not run').then(
  () => 'ran',
  (error) => error.code,
);
assert.equal(busy, 'E_AGENT_BUSY');
release();
await held;
const mainHeld = withMainBarrier(repo, () => new Promise((resolve) => {
  release = resolve;
}));
await new Promise((resolve) => setTimeout(resolve, 20));
const mainBusyCode = await withMainBarrier(repo, async () => 'should not run').then(
  () => 'ran',
  (error) => error.code,
);
assert.equal(mainBusyCode, 'E_MERGE_BUSY');
release();
await mainHeld;
assert.deepEqual(busyAgents(), []);
assert.equal(mainBusy(), false);

step('a fast candidate rebases onto a moved main when change sets are disjoint');
const fastWorktree = join(repo, node.isolation.path);
mkdirSync(join(fastWorktree, 'src'), { recursive: true });
writeFileSync(join(fastWorktree, 'src', 'probe.txt'), 'probe\n');
// Root-side commit that touches nothing the candidate touches: the kernel must
// rebase + re-verify itself instead of refusing with E_MAIN_BASE_MOVED.
writeFileSync(join(repo, 'ROOT.md'), 'root moved\n');
git('add', 'ROOT.md');
git('commit', '-m', 'root moves main');
const movedMain = git('rev-parse', 'HEAD');
const closed = await tools.get('brigade_close').execute({ task_id: taskId, summary: 'auto rebase probe' }, child('sess-concurrency'));
assert.equal(closed.ok, true, JSON.stringify(closed));
const closedNode = loadRegistry(repo).get(taskId);
assert.equal(closedNode.status, 'done', 'the rebased candidate was published');
assert.equal(closedNode.merge.flow, 'fast');
assert.equal(git('rev-parse', `${closedNode.merge.commit}^`), movedMain, 'the published commit sits directly on the moved main');
assert.match(readFileSync(join(repo, 'src', 'probe.txt'), 'utf8'), /probe/);
assert.match(readFileSync(join(repo, 'ROOT.md'), 'utf8'), /root moved/);

step('an overlapping fast candidate still refuses instead of rebasing');
const overlapPlan = await tools.get('brigade_plan').execute(
  {
    mode: 'direct',
    nodes: [
      {
        title: 'overlap probe',
        intent: 'prove an overlapping rebase is still a refusal',
        scope: { in: ['src'], out: ['不改 docs/'] },
        owned_paths: { write: ['src/overlap.txt'], read_only_none_reason: 'fixture' },
        accept: [{ id: 'AC-1', cmd: 'node -e "process.exit(0)"', expect: 'exit 0' }],
        flow: 'fast',
        agent_target: 'dev-overlap',
      },
    ],
  },
  root,
);
const overlapId = overlapPlan.created[0].task_id;
await command.handler({ rawInput: 'approve --all', agent: root.agent });
const overlapReserved = await tools.get('brigade_claim').execute({ task_id: overlapId, reserve_only: true, agent_target: 'dev-overlap' }, root);
await tools.get('brigade_claim').execute(
  {
    task_id: overlapId,
    reserve_token: overlapReserved.reserve_token,
    understanding: { goal: 'prove overlap refuses', not_do: '不碰 docs/ 目录', done: [{ id: 'AC-1', expect: 'exit 0' }] },
  },
  child('sess-overlap'),
);
await tools.get('brigade_update').execute(
  { task_id: overlapId, patch: { notes: [{ kind: 'decision', one_line: 'overlap probe' }] } },
  child('sess-overlap'),
);
const overlapWorktree = join(repo, loadRegistry(repo).get(overlapId).isolation.path);
mkdirSync(join(overlapWorktree, 'src'), { recursive: true });
writeFileSync(join(overlapWorktree, 'src', 'overlap.txt'), 'candidate\n');
writeFileSync(join(repo, 'src', 'overlap.txt'), 'root moved the same path\n');
git('add', 'src/overlap.txt');
git('commit', '-m', 'root moves the same path');
const overlapClose = await tools.get('brigade_close').execute({ task_id: overlapId, summary: 'overlap probe' }, child('sess-overlap'));
assert.equal(overlapClose.ok, false, JSON.stringify(overlapClose));
assert.equal(overlapClose.code, 'E_MAIN_BASE_MOVED');
assert.match(overlapClose.message, /overlapping paths: src\/overlap\.txt/);
assert.equal(loadRegistry(repo).get(overlapId).status, 'doing', 'the node stays open for a human resolution');

console.log(`\nCONCURRENCY OK — ${steps.length} phases; repo ${repo}`);
void openSync;
void readFileSync;
void child;
