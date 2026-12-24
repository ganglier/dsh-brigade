/**
 * Optional bench/statistics matrix for dsh-brigade (not part of `npm test`).
 *
 * Usage: node test/bench.mjs [--out <results.json>]
 *
 * Measures on this host: A11 registry numbers (cold rebuild / cached load /
 * write / overlap scan) at 1000 nodes, cold-load scale 100..2000, fixed per-call
 * overhead, panel/query/prompt at 1000 nodes, and task-id allocation past 999.
 * Results go to JSON (default: OS temp) and stdout prints one compact line per
 * group so the caller can read the summary without reading raw output.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ensureLayout, loadRegistry, overlappingNodes, renderTree, saveNode } from '../lib/store.js';
import { ensureRepoExcludes, repoContext } from '../lib/git.js';
import { ctxFor, invalidateRepoContext } from '../lib/toolkit.js';
import { panelSnapshot, renderPanel } from '../lib/panel.js';
import { brigadePromptFor, protocolSection } from '../lib/inject.js';
import { workTools } from '../lib/tools-work.js';
import { planTools } from '../lib/tools-plan.js';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));
const config = { acTimeoutMs: 60_000 };
const host = { isSessionLive: () => false };

const round = (value) => Math.round(value * 100) / 100;
const stat = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    median: round(sorted[Math.floor(sorted.length / 2)]),
    min: round(sorted[0]),
    max: round(sorted[sorted.length - 1]),
    rounds: values.length,
  };
};
const measure = (fn, rounds = 3) => {
  const values = [];
  for (let i = 0; i < rounds; i += 1) {
    const start = performance.now();
    fn(i);
    values.push(performance.now() - start);
  }
  return stat(values);
};
const measureAsync = async (fn, rounds = 3) => {
  const values = [];
  for (let i = 0; i < rounds; i += 1) {
    const start = performance.now();
    await fn(i);
    values.push(performance.now() - start);
  }
  return stat(values);
};

const rootExec = (repo) => ({ agent: { id: 'sess-root', session: { header: { cwd: repo } } } });
const rootAgent = (repo) => ({ id: 'sess-root', session: { header: { cwd: repo } } });

function freshGitRepo(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'bench@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'bench'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), '# bench\n');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'a.js'), 'export const a = 1;\n');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

function makeNodes(n, rootSessionId = 'sess-root') {
  const nodes = [];
  for (let i = 1; i <= n; i += 1) {
    const id = i <= 999 ? `T-${String(i).padStart(3, '0')}` : `T-999.${i - 999}`;
    nodes.push({
      task_id: id,
      parent_id: null,
      title: `bench node ${i}`,
      intent: `fixture node ${i} for bench measurement`,
      scope: { in: [], out: [] },
      owned_paths: { write: [`src/mod${i % 100}/file${i}.js`], read_only: [], shared: [] },
      status: i % 3 === 0 ? 'doing' : 'planned',
      kind: 'step',
      flow: 'full',
      level: 4,
      children: [],
      depends_on: [],
      serial_after: [],
      contracts: [],
      accept: [{ id: 'AC-1', cmd: 'true', expect: 'exit 0' }],
      evidence: [],
      notes: [],
      assessments: [],
      impacts: [],
      board_refs: [],
      resources: [],
      rev: 0,
      root_session_id: rootSessionId,
    });
  }
  return nodes;
}

function nodeRepo(n, prefix) {
  const repo = freshGitRepo(prefix);
  ensureLayout(repo);
  ensureRepoExcludes(repo);
  const nodes = makeNodes(n);
  const start = performance.now();
  for (const node of nodes) saveNode(repo, node);
  return { repo, writeMsPerNode: (performance.now() - start) / n };
}

function buildTools(repo) {
  const resolveMainRoot = () => repo;
  const work = workTools({ resolveMainRoot, config });
  const tools = new Map();
  for (const def of [
    ...planTools({ resolveMainRoot, config, host }),
    work.query,
    work.update,
    work.evidence,
    work.close,
  ]) {
    tools.set(def.name, def);
  }
  return tools;
}

let gitHead = null;
try {
  gitHead = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: join(here, '..', '..', '..'),
    encoding: 'utf8',
  }).trim();
} catch {
  gitHead = null;
}

const results = {
  generated_at: new Date().toISOString(),
  plugin_version: pkg.version,
  git_head: gitHead,
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  metrics: {},
};

const group = async (name, fn) => {
  try {
    results.metrics[name] = await fn();
  } catch (error) {
    results.metrics[name] = { error: String(error?.message ?? error) };
  }
};

await group('a11_1000', () => {
  const { repo, writeMsPerNode } = nodeRepo(1000, 'brigade-bench-a11-');
  const cold = measure(() => loadRegistry(repo, { fresh: true }), 5);
  const cached = measure(() => loadRegistry(repo), 5);
  const registry = loadRegistry(repo);
  const scan = measure(
    () => overlappingNodes(registry, ['src/mod7/file7.js', 'src/mod8/file8.js', 'src/mod9/file9.js']),
    15,
  );
  return {
    write_ms_per_node: round(writeMsPerNode),
    cold_rebuild: cold,
    cached_load: cached,
    overlap_scan: scan,
    rss_mb: round(process.memoryUsage().rss / 1048576),
  };
});

await group('scale', () => {
  const rows = [];
  for (const n of [100, 500, 1000, 2000]) {
    const { repo, writeMsPerNode } = nodeRepo(n, `brigade-bench-scale${n}-`);
    const cold = measure(() => loadRegistry(repo, { fresh: true }), 3);
    const tree = measure(() => renderTree(repo), 3);
    rows.push({
      nodes: n,
      write_ms_per_node: round(writeMsPerNode),
      cold_rebuild_ms: cold.median,
      render_tree_ms: tree.median,
    });
  }
  return rows;
});

await group('fixed_overhead', () => {
  const baseline = freshGitRepo('brigade-bench-gitbase-');
  const gitBase = measure(
    () => execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: baseline, stdio: 'ignore' }),
    5,
  );
  const rcRepo = freshGitRepo('brigade-bench-rc-');
  const rc = measure(() => repoContext(rcRepo), 3);

  const ctxRepo = freshGitRepo('brigade-bench-ctx-');
  ensureLayout(ctxRepo);
  invalidateRepoContext();
  let start = performance.now();
  ctxFor(rootExec(ctxRepo));
  const ctxFirst = round(performance.now() - start);
  start = performance.now();
  ctxFor(rootExec(ctxRepo));
  const ctxSecond = round(performance.now() - start);
  const ctxWarm = measure(() => ctxFor(rootExec(ctxRepo)), 5);
  return {
    git_rev_parse: gitBase,
    repo_context: rc,
    ctx_first_ms: ctxFirst,
    ctx_second_ms: ctxSecond,
    ctx_warm: ctxWarm,
  };
});

await group('empty_repo', async () => {
  const repo = freshGitRepo('brigade-bench-empty-');
  ensureLayout(repo);
  ensureRepoExcludes(repo);
  const tools = buildTools(repo);
  const exec = rootExec(repo);
  const queryTree = await measureAsync(() => tools.get('brigade_query').execute({ view: 'tree' }, exec), 3);
  const queryPanel = await measureAsync(() => tools.get('brigade_query').execute({ view: 'panel' }, exec), 3);
  const snap = measure(() => panelSnapshot(repo, config), 5);
  const render = measure(() => renderPanel(repo, config), 5);
  const prompt = measure(() => brigadePromptFor(repo, rootAgent(repo)), 5);
  return {
    query_tree_ms: queryTree.median,
    query_panel_ms: queryPanel.median,
    panel_snapshot_ms: snap.median,
    render_panel_ms: render.median,
    prompt_ms: prompt.median,
    prompt_chars: brigadePromptFor(repo, rootAgent(repo)).length,
  };
});

await group('tools_1000', async () => {
  const { repo } = nodeRepo(1000, 'brigade-bench-tools1000-');
  const tools = buildTools(repo);
  const exec = rootExec(repo);
  const queryTree = await measureAsync(() => tools.get('brigade_query').execute({ view: 'tree' }, exec), 5);
  const queryPanel = await measureAsync(() => tools.get('brigade_query').execute({ view: 'panel' }, exec), 5);
  const snap = measure(() => panelSnapshot(repo, config), 5);
  const render = measure(() => renderPanel(repo, config), 5);
  const tree = measure(() => renderTree(repo), 5);
  const prompt = brigadePromptFor(repo, rootAgent(repo));
  const promptMs = measure(() => brigadePromptFor(repo, rootAgent(repo)), 5);
  return {
    query_tree_ms: queryTree.median,
    query_panel_ms: queryPanel.median,
    panel_snapshot_ms: snap.median,
    render_panel_ms: render.median,
    render_tree_ms: tree.median,
    prompt_ms: promptMs.median,
    prompt_chars: prompt.length,
    protocol_chars: protocolSection().length,
  };
});

await group('plan_1000', async () => {
  const { repo } = nodeRepo(999, 'brigade-bench-plan-');
  const tools = buildTools(repo);
  const exec = rootExec(repo);
  const start = performance.now();
  const res = await tools.get('brigade_plan').execute(
    {
      mode: 'direct',
      nodes: [
        {
          title: 'bench boundary step',
          intent: 'verify task id allocation beyond 999',
          scope: { in: [], out: ['bench/out'] },
          owned_paths: { write: ['bench/one.txt'], read_only: ['README.md'] },
          accept: [{ id: 'AC-1', cmd: 'true', expect: 'exit 0' }],
          flow: 'full',
        },
      ],
    },
    exec,
  );
  const taskId = res?.created?.[0]?.task_id ?? res?.task_id ?? null;
  return {
    ok: res?.ok === true,
    task_id: taskId,
    id_ok: taskId === 'T-1000',
    error_code: res?.ok === false ? res?.code : null,
    ms: round(performance.now() - start),
  };
});

const outFlag = process.argv.indexOf('--out');
const outPath = outFlag >= 0 && process.argv[outFlag + 1]
  ? resolve(process.argv[outFlag + 1])
  : join(tmpdir(), `brigade-bench-${pkg.version}.json`);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(results, null, 2)}\n`);

const m = results.metrics;
const fmt = (x) => (x && typeof x === 'object' ? `${x.median}ms [${x.min}-${x.max}]` : `${x}ms`);
console.log(`bench dsh-brigade ${pkg.version} on ${results.platform}, node ${results.node}`);
console.log(`out: ${outPath}`);
if (m.a11_1000?.error) console.log(`a11: ERROR ${m.a11_1000.error}`);
else if (m.a11_1000) console.log(`a11: write=${m.a11_1000.write_ms_per_node}ms/node cold-rebuild=${fmt(m.a11_1000.cold_rebuild)} cached-load=${fmt(m.a11_1000.cached_load)} overlap-scan=${fmt(m.a11_1000.overlap_scan)} rss=${m.a11_1000.rss_mb}MB`);
if (Array.isArray(m.scale)) console.log(`scale: ${m.scale.map((r) => `${r.nodes}n cold=${r.cold_rebuild_ms}ms tree=${r.render_tree_ms}ms write=${r.write_ms_per_node}ms/node`).join(' | ')}`);
if (m.fixed_overhead?.error) console.log(`fixed: ERROR ${m.fixed_overhead.error}`);
else if (m.fixed_overhead) { const f = m.fixed_overhead; console.log(`fixed: git=${fmt(f.git_rev_parse)} repoContext=${fmt(f.repo_context)} ctxFirst=${f.ctx_first_ms}ms ctxSecond=${f.ctx_second_ms}ms ctxWarm=${fmt(f.ctx_warm)}`); }
if (m.empty_repo?.error) console.log(`empty: ERROR ${m.empty_repo.error}`);
else if (m.empty_repo) { const e = m.empty_repo; console.log(`empty: queryTree=${fmt(e.query_tree_ms)} queryPanel=${fmt(e.query_panel_ms)} panelSnapshot=${fmt(e.panel_snapshot_ms)} renderPanel=${fmt(e.render_panel_ms)} prompt=${fmt(e.prompt_ms)}/${e.prompt_chars}ch`); }
if (m.tools_1000?.error) console.log(`tools1000: ERROR ${m.tools_1000.error}`);
else if (m.tools_1000) { const t = m.tools_1000; console.log(`tools1000: queryTree=${fmt(t.query_tree_ms)} queryPanel=${fmt(t.query_panel_ms)} panelSnapshot=${fmt(t.panel_snapshot_ms)} renderPanel=${fmt(t.render_panel_ms)} renderTree=${fmt(t.render_tree_ms)} prompt=${fmt(t.prompt_ms)}/${t.prompt_chars}ch`); }
if (m.plan_1000?.error) console.log(`plan1000: ERROR ${m.plan_1000.error}`);
else if (m.plan_1000) console.log(`plan1000: ok=${m.plan_1000.ok} id_ok=${m.plan_1000.id_ok} task_id=${m.plan_1000.task_id} error=${m.plan_1000.error_code ?? 'none'} ms=${m.plan_1000.ms}`);
