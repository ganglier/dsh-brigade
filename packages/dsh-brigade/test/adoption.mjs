/**
 * Adoption checks driven by the real pdftion session (2026-12-01):
 * the eight tools were visible, but the root protocol section never reached the
 * model because it was registered per `agent.ctx` and the text resolved the wrong
 * cwd. These tests pin the registration path and the non-git diagnostics.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

import { availableSection, brigadePromptFor, installInjection, nonGitSection, protocolSection } from '../lib/inject.js';
import { makeRepoGate } from '../lib/gate.js';
import { compactTool } from '../lib/compact.js';
import { sensitivityOf, setSharedRoots } from '../lib/guard.js';
import { planTools as planFactory } from '../lib/tools-plan.js';
import { workTools as workFactory } from '../lib/tools-work.js';
import { mergeTools as mergeFactory } from '../lib/tools-merge.js';
import { postTools as postFactory } from '../lib/tools-post.js';
import { installCommands } from '../lib/commands.js';
import { setCwdResolver } from '../lib/context.js';
import { addBranchWorktree, bootstrapWorktree, removeWorktree, repoContext } from '../lib/git.js';
import { syncAfterPublish } from '../lib/ignored.js';
import { ensureLayout, saveNode } from '../lib/store.js';
import { planTools } from '../lib/tools-plan.js';
import { contextSpec } from '../lib/toolkit.js';
import { loadRegistry } from '../lib/store.js';

const steps = [];
const step = (name) => {
  steps.push(name);
  console.log(`• ${name}`);
};

const repo = mkdtempSync(join(tmpdir(), 'brigade-adoption-repo-'));
const plain = mkdtempSync(join(tmpdir(), 'brigade-adoption-plain-'));
function git(...args) {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}
git('init', '-b', 'main');
git('config', 'user.email', 'brigade@example.test');
git('config', 'user.name', 'brigade adoption test');
writeFileSync(join(repo, 'README.md'), '# adoption fixture\n');
git('add', '-A');
git('commit', '-m', 'init');
ensureLayout(repo);

const rootAgent = { id: 'sess-root', session: { header: { cwd: repo } } };
const plainAgent = { id: 'sess-plain', session: { header: { cwd: plain } } };

// The host resolves cwd through its workingDirectory service; in tests the
// session header is that source.
setCwdResolver((agent) => agent?.session?.header?.cwd);
const resolveMainRoot = (agent) => {
  // Never fall back to process.cwd(): the suite itself may run inside a Git
  // checkout, which would silently turn "no agent" into "a repo".
  const cwd = agent?.session?.header?.cwd;
  if (!cwd) return undefined;
  try {
    return repoContext(cwd).mainRoot;
  } catch {
    return undefined;
  }
};

step('prompt: a Git workspace with no active run gets the short pointer');
assert.equal(brigadePromptFor(repo, rootAgent), availableSection());
assert.match(brigadePromptFor(repo, rootAgent), /No brigade plan is active/);
assert.match(protocolSection(), /brigade_plan/);

step('prompt: a non-git workspace pays no prompt section');
assert.equal(brigadePromptFor(undefined, plainAgent), '');
assert.match(nonGitSection(), /git init/);

step('prompt: a bound agent gets the node injection block');
const node = {
  task_id: 'T-001',
  parent_id: null,
  root_session_id: 'sess-root',
  title: 'adoption probe',
  intent: 'prove the node injection block is produced for a bound session',
  scope: { in: ['src'], out: [] },
  owned_paths: { write: ['src/probe.txt'], read_only: [], shared: [] },
  isolation: { kind: 'agent-worktree', agent: 'dev-adoption', agent_slug: 'dev-adoption', path: '.worktrees/dev-adoption', branch: 'brigade/agent/dev-adoption' },
  assigned_agent: { target: 'dev-adoption', session_id: 'sess-child' },
  status: 'doing',
  kind: 'step',
  level: 4,
  flow: 'full',
  accept: [{ id: 'AC-1', cmd: 'true', expect: 'exit 0' }],
  children: [],
  evidence: [],
  notes: [],
  assessments: [],
  impacts: [],
  board_refs: [],
  depends_on: [],
  serial_after: [],
  contracts: [],
  memory_scope: {},
  rev: 0,
};
saveNode(repo, node);
const childAgent = { id: 'sess-child', session: { header: { cwd: repo, parentSession: 'sess-root' } } };
const boundText = brigadePromptFor(repo, childAgent);
assert.match(boundText, /\[node\] T-001/);
assert.match(boundText, /\[accept\]/);

step('prompt: another root in the same repository is not fed this run');
const otherRootAgent = { id: 'sess-other', session: { header: { cwd: repo } } };
const otherChildAgent = { id: 'sess-other-child', session: { header: { cwd: repo, parentSession: 'sess-other' } } };
assert.equal(brigadePromptFor(repo, otherRootAgent), '');
assert.equal(brigadePromptFor(repo, otherChildAgent), '');

step('registration: the installed global section resolves the current agent');
function fakeHost(agent, cwd) {
  let captured;
  const ctx = {
    effect: (factory) => {
      factory();
      return () => {};
    },
    systemPrompt: {
      section: (definition) => {
        captured = definition;
        return () => {};
      },
    },
    get: (name) =>
      name === 'agents'
        ? { currentInitiator: () => agent, list: () => [agent] }
        : undefined,
    commands: {
      register: (definition) => {
        ctx.__command = definition;
        return () => {};
      },
    },
    inject: (_names, factory) => factory(ctx),
  };
  void cwd;
  return { ctx, text: () => captured?.text?.() };
}
const gitHost = fakeHost(rootAgent, repo);
installInjection(gitHost.ctx, resolveMainRoot);
assert.equal(typeof gitHost.text, 'function');
assert.match(gitHost.text(), /registry-driven collaboration/);
const plainHost = fakeHost(plainAgent, plain);
installInjection(plainHost.ctx, resolveMainRoot);
assert.equal(plainHost.text(), '');

step('/brigade doctor: reports the non-git state with enable steps');
const plainCtx = fakeHost(plainAgent, plain).ctx;
installCommands(plainCtx, resolveMainRoot);
const plainDoctor = await plainCtx.__command.handler({ rawInput: 'doctor', agent: plainAgent });
assert.equal(plainDoctor.kind, 'success', plainDoctor.text);
assert.match(plainDoctor.text, /repo=no/);
assert.match(plainDoctor.text, /git init/);

step('/brigade doctor: reports a ready repository');
const readyCtx = fakeHost(rootAgent, repo).ctx;
installCommands(readyCtx, resolveMainRoot);
const readyDoctor = await readyCtx.__command.handler({ rawInput: 'doctor', agent: rootAgent });
assert.equal(readyDoctor.kind, 'success', readyDoctor.text);
assert.match(readyDoctor.text, /repo=yes/);
assert.match(readyDoctor.text, /mainBranch=main/);
assert.match(readyDoctor.text, /verdict=ready/);



step('plan: full nodes surface the exact human approval and the dirty-tree caveat');
writeFileSync(join(repo, 'dirty-untracked.txt'), 'uncommitted\n');
const planDef = planTools({ resolveMainRoot, config: {}, host: { isSessionLive: () => false, hasMemory: () => true } })[0];
const planned = await planDef.execute(
  {
    mode: 'direct',
    nodes: [
      {
        title: 'docs brief close-out',
        intent: 'write a single docs brief and check it with a command',
        scope: { in: ['docs'], out: ['不改 README.md'] },
        owned_paths: { write: ['docs/brief.md'], read_only_none_reason: 'docs only' },
        accept: [{ id: 'AC-1', cmd: 'node -e "process.exit(0)"', expect: 'exit 0' }],
        flow: 'full',
        agent_target: 'dev-docs',
      },
    ],
  },
  { agent: rootAgent },
);
assert.equal(planned.ok, true, JSON.stringify(planned));
const codes = planned.warnings.map((warning) => warning.code);
assert.ok(codes.includes('W_MAIN_DIRTY'), String(codes));
assert.ok(codes.includes('W_FLOW_FAST'), String(codes));
assert.ok(planned.needs_human.some((entry) => entry.action === `/brigade approve ${planned.created[0].task_id}`), JSON.stringify(planned.needs_human));
const plannedNode = loadRegistry(repo).get(planned.created[0].task_id);
const spec = contextSpec(repo, plannedNode);
assert.ok(spec.main_tree.dirty >= 1, JSON.stringify(spec.main_tree));
assert.match(spec.main_tree.note, /not visible/);


step('plan: owned paths that exist only as untracked main-tree files are flagged');
mkdirSync(join(repo, 'docs'), { recursive: true });
writeFileSync(join(repo, 'docs', 'untracked-note.md'), 'only on disk\n');
const untrackedPlanned = await planDef.execute(
  {
    mode: 'direct',
    nodes: [
      {
        title: 'untracked owned file',
        intent: 'append a section to a docs file that is not committed yet',
        scope: { in: ['docs'], out: ['不改 README.md'] },
        owned_paths: { write: ['docs/untracked-note.md'], read_only_none_reason: 'docs only' },
        accept: [{ id: 'AC-1', cmd: 'node -e "process.exit(0)"', expect: 'exit 0' }],
        flow: 'fast',
      },
    ],
  },
  { agent: rootAgent },
);
assert.equal(untrackedPlanned.ok, true, JSON.stringify(untrackedPlanned));
assert.ok(untrackedPlanned.warnings.some((warning) => warning.code === 'W_OWNED_UNTRACKED'), JSON.stringify(untrackedPlanned.warnings));
const untrackedNode = loadRegistry(repo).get(untrackedPlanned.created[0].task_id);
const untrackedSpec = contextSpec(repo, untrackedNode);
assert.ok(untrackedSpec.main_tree.missing_from_head.includes('docs/untracked-note.md'), JSON.stringify(untrackedSpec.main_tree));

step('bootstrap: a plain directory becomes a brigade repository, and a manifest links local state');
const fresh = mkdtempSync(join(tmpdir(), 'brigade-fresh-'));
const freshCtx = fakeHost({ id: 'sess-fresh', session: { header: { cwd: fresh } } }, fresh).ctx;
installCommands(freshCtx, () => {
  try {
    return repoContext(fresh).mainRoot;
  } catch {
    return undefined;
  }
});
const initText = await freshCtx.__command.handler({ rawInput: 'bootstrap', agent: { id: 'sess-fresh', session: { header: { cwd: fresh } } } });
assert.equal(initText.kind, 'success', initText.text);
assert.match(initText.text, /git init: created/);
spawnSync('git', ['config', 'user.email', 'brigade@example.test'], { cwd: fresh, windowsHide: true });
spawnSync('git', ['config', 'user.name', 'brigade adoption test'], { cwd: fresh, windowsHide: true });
writeFileSync(join(fresh, 'a.txt'), 'baseline\n');
const commitText = await freshCtx.__command.handler({
  rawInput: 'bootstrap --commit "fresh baseline"',
  agent: { id: 'sess-fresh', session: { header: { cwd: fresh } } },
});
assert.equal(commitText.kind, 'success', commitText.text);
assert.match(commitText.text, /baseline committed/);

mkdirSync(join(repo, 'data'), { recursive: true });
writeFileSync(join(repo, 'data', 'seed.txt'), 'linked state\n');
writeFileSync(join(repo, 'brigade', 'bootstrap.json'), JSON.stringify({ links: ['data'] }, null, 2));
const worktree = mkdtempSync(join(tmpdir(), 'brigade-adoption-wt-'));
addBranchWorktree(repo, join(worktree, 'wt'), git('rev-parse', 'HEAD'), 'brigade/test/bootstrap');
assert.ok(existsSync(join(worktree, 'wt', 'data', 'seed.txt')), 'manifest link should expose main-tree data');
mkdirSync(join(repo, '.venv'), { recursive: true });
writeFileSync(join(repo, '.venv', 'marker.txt'), 'python env\n');
bootstrapWorktree(join(worktree, 'wt'), repo);
assert.ok(existsSync(join(worktree, 'wt', '.venv', 'marker.txt')), '.venv should be inherited without a manifest entry');
removeWorktree(repo, join(worktree, 'wt'));

step('ignored: sync_after_publish copies the allow-listed local evidence back');
writeFileSync(
  join(repo, 'brigade', 'bootstrap.json'),
  JSON.stringify({ links: ['data'], sync_after_publish: ['logs/append.log'] }, null, 2),
);
const syncSource = mkdtempSync(join(tmpdir(), 'brigade-sync-wt-'));
mkdirSync(join(syncSource, 'logs'), { recursive: true });
writeFileSync(join(syncSource, 'logs', 'append.log'), 'from worktree\n');
const synced = syncAfterPublish(repo, syncSource, 'T-sync');
assert.equal(synced.length, 1, JSON.stringify(synced));
assert.equal(readFileSync(join(repo, 'logs', 'append.log'), 'utf8').trim(), 'from worktree');

step('config: sharedPaths extends the shared-contract rule, L5 fast waits for approval');
setSharedRoots(['custom/shared']);
const sharedHits = sensitivityOf(repo, 'custom/shared/api.ts', new Map(), 'T-none');
assert.ok(sharedHits.some((hit) => hit.rule === 'R2'), JSON.stringify(sharedHits));
setSharedRoots([]);
const level5 = await planDef.execute(
  {
    mode: 'direct',
    nodes: [
      {
        title: 'L5 sub-step',
        intent: 'prove an L5 fast sub-step cannot skip the human decision',
        scope: { in: ['docs'], out: ['不改 README.md'] },
        owned_paths: { write: ['docs/l5.md'], read_only_none_reason: 'docs only' },
        accept: [{ id: 'AC-1', cmd: 'node -e "process.exit(0)"', expect: 'exit 0' }],
        flow: 'fast',
        level: 5,
      },
    ],
  },
  { agent: rootAgent },
);
assert.equal(level5.ok, true, JSON.stringify(level5));
assert.equal(level5.created[0].status, 'planned', JSON.stringify(level5.created));
assert.ok(level5.warnings.some((warning) => warning.code === 'W_APPROVAL_PENDING'), JSON.stringify(level5.warnings));

step('gate: brigade tools are hidden outside a Git work tree and visible inside one');
let lookups = 0;
const gate = makeRepoGate((agent) => {
  lookups += 1;
  return agent?.session?.header?.cwd === repo ? repo : undefined;
});
assert.equal(gate({ agent: rootAgent }), true);
assert.equal(gate({ agent: plainAgent }), false);
const afterFirst = lookups;
assert.equal(gate({ agent: rootAgent }), true);
assert.equal(lookups, afterFirst, 'the second lookup inside the TTL is cached');

step('schema: compaction keeps every field and cuts the measured payload');
const cfg = {};
const work = workFactory({ config: cfg });
const defs = [
  ...planFactory({ config: cfg }),
  work.query,
  work.update,
  work.evidence,
  work.close,
  ...mergeFactory({ config: cfg }),
  ...postFactory({}),
];
let total = 0;
for (const definition of defs) {
  const compacted = compactTool(definition);
  total += JSON.stringify({ name: compacted.name, description: compacted.description, parameters: compacted.parameters }).length;
}
// Budget grew by the host-side `judge` acceptance shape, `max_files` and the
// review rubric row (~1,200 chars ≈ 300 tokens over the 0.8 baseline of 7,645).
assert.ok(total <= 9000, `compacted schema total ${total} exceeds 9000 chars`);
assert.equal(defs.length, 8);
assert.ok(defs.every((definition) => definition.parameters?.type === 'object'));
assert.ok(defs.every((definition) => JSON.stringify(definition).includes('"description"')), 'compaction leaves the registered definition untouched');

step('tool error: E_NOT_REPO carries the enable commands');
const plan = planTools({ resolveMainRoot, config: {}, host: { isSessionLive: () => false, hasMemory: () => true } })[0];
const denied = await plan.execute({ mode: 'direct', nodes: [{ title: 'x', intent: 'y', scope: { in: [], out: [] }, owned_paths: { write: ['src/x'] }, accept: [{ cmd: 'true', expect: 'exit 0' }], flow: 'fast' }] }, { agent: plainAgent });
assert.equal(denied.ok, false);
assert.equal(denied.code, 'E_NOT_REPO');
assert.match(String(denied.message), /not inside a Git work tree/);
assert.match(String(denied.fix), /git init/);

console.log(`\nADOPTION OK — ${steps.length} phases`);
