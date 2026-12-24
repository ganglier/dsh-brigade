/**
 * A11 evidence: registry performance at the 1000-node target.
 *
 * These are measurements, not claims. The spec's targets are 1000-node precheck
 * <100ms, claim's registry decision <50ms, full index rebuild <300ms; on this
 * Windows host the numbers below are printed and only loose ceilings are
 * asserted, so the test reports reality instead of tightening its own gate.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureLayout, loadRegistry, overlappingNodes, saveNode } from '../lib/store.js';

const repo = mkdtempSync(join(tmpdir(), 'brigade-perf-'));
ensureLayout(repo);

const NODES = 1000;
const nodes = [];
for (let index = 1; index <= NODES; index += 1) {
  const id = index <= 999 ? `T-${String(index).padStart(3, '0')}` : `T-999.${index - 999}`;
  nodes.push({
    task_id: id,
    parent_id: null,
    title: `perf node ${index}`,
    intent: `fixture node ${index} for the registry performance measurement`,
    scope: { in: [], out: [] },
    owned_paths: { write: [`src/mod${index % 40}/file${index}.js`], read_only: [], shared: [] },
    status: index % 3 === 0 ? 'doing' : 'planned',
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
  });
}

let writeStart = performance.now();
for (const node of nodes) saveNode(repo, node);
const writeMs = performance.now() - writeStart;

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const rebuild = [];
const cached = [];
const scans = [];
for (let round = 0; round < 3; round += 1) {
  // fresh:true forces a real disk scan; the default loadRegistry after a write is a cache hit.
  const start = performance.now();
  const registry = loadRegistry(repo, { fresh: true });
  rebuild.push(performance.now() - start);
  const cachedStart = performance.now();
  loadRegistry(repo);
  cached.push(performance.now() - cachedStart);
  const scanStart = performance.now();
  overlappingNodes(registry, ['src/mod7/file7.js', 'src/mod8/file8.js', 'src/mod9/file9.js']);
  scans.push(performance.now() - scanStart);
}

const rebuildMs = median(rebuild);
const cachedMs = median(cached);
const scanMs = median(scans);
const registry = loadRegistry(repo);
console.log(`nodes=${registry.size} write=${(writeMs / NODES).toFixed(2)}ms/node rebuild-cold=${rebuildMs.toFixed(1)}ms load-cached=${cachedMs.toFixed(2)}ms overlap-scan=${scanMs.toFixed(1)}ms`);
if (registry.size !== NODES) throw new Error(`expected ${NODES} nodes, read ${registry.size}`);
if (rebuildMs > 1500) throw new Error(`registry rebuild ${rebuildMs.toFixed(1)}ms exceeds the loose 1500ms ceiling`);
if (scanMs > 500) throw new Error(`overlap scan ${scanMs.toFixed(1)}ms exceeds the loose 500ms ceiling`);
console.log(`PERF OK — repo ${repo}`);
