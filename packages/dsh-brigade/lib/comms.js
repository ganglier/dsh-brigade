/**
 * The three communication channels (v3 §L2) plus the write-before-assess
 * obligation. The affected set is always computed here — the model only supplies
 * one sentence of predicted change.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentSlug, clip, isWithin, nextSeqId, nowIso, parentOf, readJson, sha1, writeJsonAtomic } from './util.js';
import { brigadePaths, isOccupying, loadRegistry, nodesAdjacent, nodesUsingContract, saveNode } from './store.js';

const RECEIPT_STATES = new Set(['delivered', 'presented', 'read', 'resolved']);

/** Board metadata lists historically round-tripped as bare comma strings. */
function asList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item)).filter(Boolean);
  if (typeof value !== 'string') return [];
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Content hash of the paths a receipt covers. A receipt is invalidated by the
 * CONTENT it was taken at, not by the registry `rev` (v3.3 Q2).
 */
export function contentHash(mainRoot, paths) {
  const parts = [];
  for (const rel of paths) {
    try {
      parts.push(`${rel}:${sha1(readFileSync(join(mainRoot, rel), 'utf8'))}`);
    } catch {
      parts.push(`${rel}:missing`);
    }
  }
  return sha1(parts.join('|'));
}

/** A receipt is usable only while the content it recorded is unchanged. */
export function receiptFresh(mainRoot, receipt) {
  if (!receipt || typeof receipt.content_hash !== 'string' || !Array.isArray(receipt.paths)) return false;
  return contentHash(mainRoot, receipt.paths) === receipt.content_hash;
}

/** Parsed frontmatter + body for board and inbox markdown files. */
export function parseMarkdownDoc(file) {
  const text = readFileSync(file, 'utf8');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) return { data: {}, body: text };
  const data = {};
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z_][\w-]*):\s?(.*)$/.exec(line);
    if (!pair) continue;
    const [, key, raw] = pair;
    let value = raw.trim();
    if (value.startsWith('[') && value.endsWith(']')) {
      value = value
        .slice(1, -1)
        .split(',')
        .map((item) => item.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
    } else {
      value = value.replace(/^["']|["']$/g, '');
    }
    data[key] = value;
  }
  return { data, body: match[2] ?? '' };
}

/** All broadcast records, oldest first. */
export function listBroadcasts(mainRoot) {
  const dir = brigadePaths(mainRoot).broadcast;
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((name) => /^B-\d+\.json$/.test(name));
  return files
    .map((name) => readJson(join(dir, name)))
    .filter(Boolean)
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

/** Append one receipt state; states only move forward, never rewound. */
export function appendReceipt(mainRoot, broadcastId, receipt) {
  if (!RECEIPT_STATES.has(receipt.state)) return undefined;
  const paths = brigadePaths(mainRoot);
  mkdirSync(paths.receipts, { recursive: true });
  const file = join(paths.receipts, `${broadcastId}.jsonl`);
  const line = JSON.stringify({ ...receipt, at: receipt.at ?? nowIso() });
  writeFileSync(file, `${existsSync(file) ? readFileSync(file, 'utf8') : ''}${line}\n`);
  return file;
}

/** Read every receipt for one broadcast, folded to the latest state per node. */
export function readReceipts(mainRoot, broadcastId) {
  const file = join(brigadePaths(mainRoot).broadcast, 'receipts', `${broadcastId}.jsonl`);
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  const byTask = new Map();
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      // Appended states only move forward; the last line per task is the state.
      byTask.set(entry.task_id, entry);
    } catch {
      /* one damaged line must not hide the rest */
    }
  }
  return [...byTask.values()];
}

/** Persist one broadcast and deliver it to currently occupying affected nodes. */
export function writeBroadcast(mainRoot, input) {
  const paths = brigadePaths(mainRoot);
  mkdirSync(paths.broadcast, { recursive: true });
  const existing = listBroadcasts(mainRoot).map((entry) => entry.id);
  const id = nextSeqId('B', existing);
  const record = {
    id,
    origin_task: input.origin_task,
    origin_agent: input.origin_agent,
    paths: input.paths ?? [],
    predicted_change: input.predicted_change ?? '',
    affected: input.affected ?? [],
    evidence: input.evidence,
    auto: input.auto !== false,
    receipts: `broadcast/receipts/${id}.jsonl`,
    at: nowIso(),
  };
  writeJsonAtomic(join(paths.broadcast, `${id}.json`), record);
  const delivered = [];
  for (const affected of record.affected) {
    const node = loadRegistry(mainRoot).get(affected.task_id);
    if (!node || node.task_id === record.origin_task) continue;
    appendReceipt(mainRoot, id, {
      task_id: affected.task_id,
      state: 'delivered',
      ref: record.receipts,
    });
    delivered.push(affected.task_id);
    if (isOccupying(node)) {
      writeInbox(mainRoot, {
        from: record.origin_agent ?? record.origin_task,
        to: affected.task_id,
        task_id: record.origin_task,
        kind: 'notice',
        body: `[broadcast ${id}] ${record.predicted_change}\n需要你：${affected.action_required ?? '知悉并判断是否受影响'}\n路径：${record.paths.join(', ')}`,
        broadcast: id,
      });
    }
  }
  return { record, delivered };
}

/** Derived affected set: directory adjacency ∪ contract-version join. */
export function computeAffected(nodes, paths, originTask) {
  const exclude = new Set([originTask]);
  const adjacent = nodesAdjacent(nodes, paths, exclude);
  const contractHit = new Map();
  for (const path of paths) {
    for (const node of nodesUsingContract(nodes, path)) {
      if (exclude.has(node.task_id)) continue;
      contractHit.set(node.task_id, node);
    }
  }
  const merged = new Map();
  for (const node of adjacent) merged.set(node.task_id, { node, why: '目录相邻' });
  for (const [id, node] of contractHit) {
    if (!merged.has(id)) merged.set(id, { node, why: '契约版本 join' });
  }
  return [...merged.values()].map(({ node, why }) => ({
    task_id: node.task_id,
    title: node.title,
    action_required: why === '契约版本 join' ? '声明了该契约的旧版本，确认并升级调用' : '写域相邻，确认是否受到影响',
    why,
  }));
}

/** Point-to-point inbox entry. Directory name uses slugs; headers use ids. */
export function writeInbox(mainRoot, input) {
  const paths = brigadePaths(mainRoot);
  const fromSlug = agentSlug(input.from);
  const toSlug = agentSlug(input.to);
  if ((input.kind ?? 'notice') === 'request') {
    const cycle = findWaitForCycle(waitForEdges(mainRoot), fromSlug, toSlug);
    if (cycle) {
      const error = new Error(`wait-for cycle: ${cycle.join(' -> ')}; both sides are waiting on each other's ack`);
      error.code = 'E_WAIT_CYCLE';
      error.cycle = cycle;
      throw error;
    }
  }
  const dir = join(paths.inbox, `${fromSlug}__to__${toSlug}`);
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let seq = 1;
  while (existsSync(join(dir, `${stamp}-${seq}.md`))) seq += 1;
  const file = join(dir, `${stamp}-${seq}.md`);
  const body = [
    '---',
    `from: ${input.from}`,
    `to: ${input.to}`,
    `created_at: ${nowIso()}`,
    `task_id: ${input.task_id ?? ''}`,
    `kind: ${input.kind ?? 'notice'}`,
    input.broadcast ? `broadcast: ${input.broadcast}` : undefined,
    '---',
    clip(input.body ?? '', 2000),
    '',
  ]
    .filter((line) => line !== undefined)
    .join('\n');
  writeFileSync(file, body);
  return { file, rel: `brigade/inbox/${fromSlug}__to__${toSlug}/${stamp}-${seq}.md` };
}

/** One agent's inbox, optionally only entries without an ack. */
export function listInbox(mainRoot, agentId, { unackedOnly = true } = {}) {
  const paths = brigadePaths(mainRoot);
  const slug = agentSlug(agentId);
  const result = [];
  if (!existsSync(paths.inbox)) return result;
  for (const dirName of readdirSync(paths.inbox)) {
    if (!dirName.endsWith(`__to__${slug}`)) continue;
    const dir = join(paths.inbox, dirName);
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.md')) continue;
      const file = join(dir, name);
      const ackFile = `${file.replace(/\.md$/, '')}.ack.json`;
      const acked = existsSync(ackFile);
      if (unackedOnly && acked) continue;
      const doc = parseMarkdownDoc(file);
      result.push({ file, rel: `brigade/inbox/${dirName}/${name}`, ackFile, acked, ...doc });
    }
  }
  return result.sort((a, b) => String(a.data.created_at).localeCompare(String(b.data.created_at)));
}

/** Acknowledge (or reply to) one inbox entry. */
export function ackInbox(entry, by, action = 'ack', note = '') {
  writeJsonAtomic(entry.ackFile, { by, at: nowIso(), action, note });
  return entry.ackFile;
}

/** Whether a `request`-kind inbox entry is still unacked for an agent. */
export function unackedRequests(mainRoot, agentId) {
  return listInbox(mainRoot, agentId, { unackedOnly: true }).filter((entry) => entry.data.kind === 'request');
}

/**
 * Directed wait-for edges: `from -> to` means `from` has an unacked `request`
 * sitting in `to`'s inbox, i.e. `from` is waiting on `to`'s ack.
 */
export function waitForEdges(mainRoot) {
  const paths = brigadePaths(mainRoot);
  const edges = [];
  if (!existsSync(paths.inbox)) return edges;
  for (const dirName of readdirSync(paths.inbox)) {
    if (!dirName.includes('__to__')) continue;
    const [from, to] = dirName.split('__to__');
    const dir = join(paths.inbox, dirName);
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.md')) continue;
      const file = join(dir, name);
      if (existsSync(`${file.replace(/\.md$/, '')}.ack.json`)) continue;
      const doc = parseMarkdownDoc(file);
      if (doc.data.kind === 'request') edges.push({ from, to, file });
    }
  }
  return edges;
}

/**
 * The cycle an extra `from -> to` edge would close, as an ordered agent-slug
 * path (`A -> B` means A waits on B), or undefined when no ring forms.
 */
export function findWaitForCycle(edges, from, to) {
  const graph = new Map();
  for (const edge of edges) {
    if (edge.from === from && edge.to === to) continue;
    if (!graph.has(edge.from)) graph.set(edge.from, []);
    graph.get(edge.from).push(edge.to);
  }
  // If `from` is reachable from `to` today, `from -> to` closes the ring.
  const parent = new Map([[to, null]]);
  const queue = [to];
  while (queue.length > 0) {
    const at = queue.shift();
    if (at === from) {
      const path = [];
      for (let cursor = at; cursor !== null; cursor = parent.get(cursor)) path.push(cursor);
      return path.reverse();
    }
    for (const next of graph.get(at) ?? []) {
      if (parent.has(next)) continue;
      parent.set(next, at);
      queue.push(next);
    }
  }
  return undefined;
}

/** Create a board entry (`notice` with TTL, `freeze` until explicitly resolved). */
export function createBoardEntry(mainRoot, input) {
  const paths = brigadePaths(mainRoot);
  mkdirSync(paths.board, { recursive: true });
  const existing = readdirSync(paths.board).filter((name) => /^\d+-.*\.md$/.test(name));
  let seq = 1;
  for (const name of existing) seq = Math.max(seq, Number(name.split('-')[0]) + 1);
  const topic = String(input.topic ?? 'topic').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 60);
  const kind = input.board_kind === 'freeze' ? 'freeze' : 'notice';
  const file = join(paths.board, `${seq}-${topic}.md`);
  const ttlHours = Number(input.ttl ?? 72);
  const expires = kind === 'notice' ? new Date(Date.now() + ttlHours * 3600_000).toISOString() : undefined;
  const lines = [
    '---',
    `topic: ${topic}`,
    `kind: ${kind}`,
    `from: ${input.from}`,
    `created_at: ${nowIso()}`,
    expires ? `expires_at: ${expires}` : undefined,
    `tags: [${(input.tags ?? []).map(String).join(', ')}]`,
    `refs: [${(input.refs ?? []).map(String).join(', ')}]`,
    `events: board/${seq}-${topic}.events.jsonl`,
    '---',
    ...String(input.body ?? '').split(/\r?\n/).slice(0, 10),
    '',
  ].filter((line) => line !== undefined);
  writeFileSync(file, lines.join('\n'));
  return { file, seq, topic, kind, expires_at: expires };
}

/** All board entries with their effective state. */
export function listBoard(mainRoot) {
  const paths = brigadePaths(mainRoot);
  if (!existsSync(paths.board)) return [];
  const now = Date.now();
  return readdirSync(paths.board)
    .filter((name) => /^\d+-.*\.md$/.test(name))
    .map((name) => {
      const file = join(paths.board, name);
      const { data, body } = parseMarkdownDoc(file);
      const eventsFile = join(paths.board, `${name.replace(/\.md$/, '')}.events.jsonl`);
      let resolved = false;
      if (existsSync(eventsFile)) {
        for (const line of readFileSync(eventsFile, 'utf8').split(/\r?\n/).filter(Boolean)) {
          try {
            if (JSON.parse(line).action === 'resolve') resolved = true;
          } catch {
            /* ignore a damaged event line */
          }
        }
      }
      const expired = data.kind === 'notice' && data.expires_at ? new Date(data.expires_at).getTime() < now : false;
      return {
        seq: Number(name.split('-')[0]),
        topic: data.topic,
        kind: data.kind,
        from: data.from,
        created_at: data.created_at,
        expires_at: data.expires_at,
        refs: asList(data.refs),
        tags: asList(data.tags),
        file,
        eventsFile,
        resolved,
        expired,
        effective: !resolved && !expired,
        body,
      };
    })
    .sort((a, b) => a.seq - b.seq);
}

/** Resolve a freeze/notice: original publisher or a human, never a model alone. */
export function resolveBoardEntry(mainRoot, seq, by, reason, viaHuman = false) {
  const entry = listBoard(mainRoot).find((item) => item.seq === seq);
  if (!entry) return undefined;
  if (!viaHuman && entry.from !== by) {
    const error = new Error(
      `only the original publisher (${entry.from}) or a human may resolve board ${seq}; "${by}" is neither`,
    );
    error.code = 'E_BOARD_FROZEN';
    throw error;
  }
  mkdirSync(brigadePaths(mainRoot).board, { recursive: true });
  const line = JSON.stringify({ action: 'resolve', by, at: nowIso(), reason });
  writeFileSync(entry.eventsFile, `${existsSync(entry.eventsFile) ? readFileSync(entry.eventsFile, 'utf8') : ''}${line}\n`);
  return entry;
}

/** A freeze whose `refs[]` contain the path blocks every writer, root included. */
export function freezeFor(mainRoot, path) {
  return listBoard(mainRoot).find((entry) => {
    if (!entry.effective || entry.kind !== 'freeze') return false;
    if (!Array.isArray(entry.refs)) return false;
    return entry.refs.some((ref) => isWithin(path, ref) || isWithin(ref, path) || ref === path);
  });
}

/** Write one assessment onto the node, plus its broadcast and inboxes. */
export function recordAssessment(mainRoot, node, input) {
  const nodes = loadRegistry(mainRoot);
  const affected = input.affected ?? computeAffected(nodes, input.paths ?? [], node.task_id);
  const paths = brigadePaths(mainRoot);
  mkdirSync(paths.derived, { recursive: true });
  const ids = [];
  for (const other of nodes.values()) {
    for (const item of other.assessments ?? []) ids.push(item.id);
  }
  const id = nextSeqId('A', ids);
  const { record } = writeBroadcast(mainRoot, {
    origin_task: node.task_id,
    origin_agent: node.isolation?.agent,
    paths: input.paths,
    predicted_change: input.predicted_change,
    affected,
    auto: input.auto !== false,
  });
  const assessment = {
    id,
    phase: 'prewrite',
    paths: input.paths,
    predicted_change: input.predicted_change,
    affected,
    broadcast: record.id,
    receipts: input.receipts ?? [],
    auto: input.auto === true,
    at: nowIso(),
  };
  const next = { ...node, assessments: [...(node.assessments ?? []), assessment] };
  saveNode(mainRoot, next);
  return { assessment, broadcast: record, node: next };
}

/**
 * Effective read receipt: same task, same session, covering every path, and the
 * content hash it was taken at. A receipt is invalidated by content, not by rev.
 */
export function loadReceipt(mainRoot, receiptId) {
  const file = join(brigadePaths(mainRoot).receiptsDerived, `${receiptId}.json`);
  return readJson(file, undefined);
}

export function saveReceipt(mainRoot, receipt) {
  const paths = brigadePaths(mainRoot);
  mkdirSync(paths.receiptsDerived, { recursive: true });
  writeJsonAtomic(join(paths.receiptsDerived, `${receipt.id}.json`), receipt);
  return receipt;
}

/** Does any receipt from this session cover all the given paths, still fresh? */
export function receiptsCover(mainRoot, sessionId, paths) {
  const dir = brigadePaths(mainRoot).receiptsDerived;
  if (!existsSync(dir)) return [];
  const wanted = paths.map((path) => path.toLowerCase());
  const covering = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const receipt = readJson(join(dir, name));
    if (!receipt || receipt.session !== sessionId) continue;
    if (!receiptFresh(mainRoot, receipt)) continue;
    const covered = new Set((receipt.paths ?? []).map((path) => path.toLowerCase()));
    if (wanted.every((path) => [...covered].some((c) => isWithin(path, c) || c === path))) covering.push(receipt);
  }
  return covering;
}

export { parentOf, statSync };
