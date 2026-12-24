/**
 * `brigade_post`: the single write entry for communication and branch documents.
 *
 * assess / impact / notice / board / grant_request / planner_edit / doc. The
 * affected set is host-computed; the model supplies at most one sentence.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { agentSlug, clip, fail, isWithin, localDay, normalizeRel, nowIso, sha1 } from './util.js';
import { loadRegistry, saveNode, appendRootLog, brigadePaths } from './store.js';
import {
  ackInbox,
  createBoardEntry,
  computeAffected,
  listInbox,
  receiptsCover,
  resolveBoardEntry,
  writeBroadcast,
  writeInbox,
  listBoard,
} from './comms.js';
import { boundNode, ctxFor, recordEvidence, refreshed, sessionOf, wrap } from './toolkit.js';
import { renderMemory } from './store.js';
import { postReview } from './reviews.js';

const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
};

export function postTools({ resolveMainRoot }) {
  const post = {
    name: 'brigade_post',
    description:
      'Shared state: notice, request (needs ack), ack, assess, impact, board (notice/freeze/resolve), grant_request, planner_edit, doc (≤80 lines).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', enum: ['assess', 'impact', 'notice', 'request', 'ack', 'board', 'grant_request', 'planner_edit', 'doc', 'review'] },
        paths: { type: 'array', items: { type: 'string' } },
        predicted_change: { type: 'string', description: 'One sentence: what changes for others' },
        target_task: { type: 'string', description: 'review: the task this verdict governs' },
        verdict: { type: 'string', enum: ['pass', 'rework'], description: 'review: rework blocks close/merge until a pass lands' },
        severity: { type: 'string', enum: ['H', 'M', 'L'], description: 'review: finding severity (recorded, not used as a threshold)' },
        scores: {
          type: 'object',
          additionalProperties: false,
          description: 'review: optional 0–5 rubric row (same shape for every arm)',
          properties: {
            focus: { type: 'number' },
            framework: { type: 'number' },
            evidence: { type: 'number' },
            design: { type: 'number' },
            structure: { type: 'number' },
          },
        },
        citations: {
          type: 'object',
          additionalProperties: false,
          description: 'review: optional citation-audit tally',
          properties: {
            checked: { type: 'number' },
            hit: { type: 'number' },
            partial: { type: 'number' },
            miss: { type: 'number' },
          },
        },
        receipts: { type: 'array', items: { type: 'string' }, description: 'tree_receipt ids covering read_only/contracts' },
        to: { type: 'string', description: 'Recipient task_id or agent id (notice/request)' },
        inbox: { type: 'string', description: 'ack: inbox rel path from brigade_query unread' },
        reason: { type: 'string' },
        ttl: { type: 'number', description: 'Hours (notice default 72; grant expiry)' },
        title: { type: 'string' },
        body: { type: 'string' },
        topic: { type: 'string' },
        board_kind: { type: 'string', enum: ['notice', 'freeze'] },
        refs: { type: 'array', items: { type: 'string' } },
        action: { type: 'string', enum: ['create', 'resolve'] },
        seq: { type: 'number', description: 'Board sequence (action=resolve)' },
      },
      required: ['kind'],
    },
    output,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      return wrap(async () => {
        const { mainRoot } = ctxFor(exec);
        const session = sessionOf(exec);
        const nodes = loadRegistry(mainRoot);
        const { node } = boundNode(exec);
        const taskId = node?.task_id ?? 'root';
        const agent = node?.isolation?.agent ?? (session.isRoot ? 'root' : session.id);
        const kind = args.kind;
        const resolveRecipient = (to) => {
          const target = nodes.get(String(to));
          if (!target) return String(to);
          if (!target.isolation?.agent) fail('E_NOT_CLAIMED', `node ${to} is not bound to an agent`, 'Wait until it is claimed, or use the agent id.');
          return target.isolation.agent;
        };
        if (kind === 'assess') {
          const paths = (args.paths ?? []).map(normalizeRel).filter(Boolean);
          if (paths.length === 0) fail('E_INVALID_PATH', 'assess needs paths', 'Name the sensitive paths you are about to write.');
          if (!args.predicted_change) fail('E_AC_UNDECIDABLE', 'assess needs predicted_change (one sentence)', 'Say what changes for the nodes that depend on it.');
          if (!node) {
            fail('E_NOT_CLAIMED', 'only a bound node can file an assessment', 'The root agent gets host-side assessments automatically; a subagent must claim first.');
          }
          const wanted = [...(node.owned_paths?.read_only ?? []), ...(node.contracts ?? []).map((contract) => contract.path)].filter(Boolean);
          if (wanted.length > 0 && receiptsCover(mainRoot, session.id, wanted).length === 0) {
            fail('E_RECEIPT_REQUIRED', 'the assessment must cite a tree_receipt covering read_only/contracts', 'Call brigade_query({view:"node", task_id, receipt:true}) first.');
          }
          const ids = (args.receipts ?? []).filter(Boolean);
          const computed = computeAffected(nodes, paths, taskId);
          const { record } = writeBroadcast(mainRoot, {
            origin_task: taskId,
            origin_agent: agent,
            paths,
            predicted_change: args.predicted_change,
            affected: computed,
            auto: true,
          });
          const id = `A-${Date.now().toString(36)}`;
          const current = loadRegistry(mainRoot).get(node.task_id);
          const saved = saveNode(mainRoot, {
            ...current,
            assessments: [
              ...(current.assessments ?? []),
              {
                id,
                phase: 'prewrite',
                paths,
                predicted_change: args.predicted_change,
                affected: computed,
                broadcast: record.id,
                receipts: ids,
                at: nowIso(),
              },
            ],
          });
          refreshed(mainRoot);
          return {
            assessment_id: id,
            broadcast: record.id,
            affected: computed,
            node_rev: saved.rev,
            next: 'Write now; the guard accepts these paths because an assessment covers them.',
          };
        }
        if (kind === 'impact') {
          const paths = (args.paths ?? []).map(normalizeRel).filter(Boolean);
          if (paths.length === 0) fail('E_INVALID_PATH', 'impact needs paths', 'Name what you changed.');
          const current = node ? loadRegistry(mainRoot).get(taskId) : undefined;
          const computed = computeAffected(nodes, paths, taskId);
          const { record } = writeBroadcast(mainRoot, {
            origin_task: taskId,
            origin_agent: agent,
            paths,
            predicted_change: args.predicted_change ?? '未说明的接口/行为变更',
            affected: computed,
            auto: true,
          });
          const impact = { id: `I-${Date.now().toString(36)}`, paths, predicted_change: args.predicted_change, affected: computed, broadcast: record.id, auto: true, at: nowIso() };
          if (current) saveNode(mainRoot, { ...current, impacts: [...(current.impacts ?? []), impact] });
          refreshed(mainRoot);
          return { impact_id: impact.id, broadcast: record.id, affected: computed };
        }
        if (kind === 'notice' || kind === 'request') {
          if (!args.to) fail('E_INVALID_INPUT', `${kind} needs a recipient (to)`, 'Use a task_id or agent id; board is for "someone should know".');
          const target = resolveRecipient(args.to);
          if (target === agent) fail('E_INVALID_INPUT', `${kind} to yourself is noise`, 'Message another node; record your own state with brigade_update notes.');
          const message = args.body ?? args.predicted_change ?? '';
          if (kind === 'request' && String(message).trim() === '') {
            fail('E_AC_UNDECIDABLE', 'request needs a one-line body', 'Say what you need answered; notices may be context only.');
          }
          let written;
          try {
            written = writeInbox(mainRoot, {
              from: agent,
              to: target,
              task_id: taskId,
              kind,
              body: message,
            });
          } catch (error) {
            if (error?.code !== 'E_WAIT_CYCLE') throw error;
            fail('E_WAIT_CYCLE', error.message, 'Both sides are waiting on each other; a human resolves the deadlock, then ack or re-plan.');
          }
          return {
            inbox: written.rel,
            to: target,
            kind,
            ...(kind === 'request' ? { next: 'The recipient must brigade_post({kind:"ack", inbox}) before it can close.' } : {}),
          };
        }
        if (kind === 'ack') {
          if (!args.inbox) fail('E_INVALID_INPUT', 'ack needs inbox', 'Use the rel path from brigade_query({view:"unread"}) or the injection line.');
          const entries = listInbox(mainRoot, agent, { unackedOnly: false });
          const entry = entries.find((item) => item.rel === args.inbox || item.file === args.inbox);
          if (!entry) fail('E_NOT_FOUND', `inbox ${args.inbox} is not in ${agent}'s inbox`, 'Read brigade_query({view:"unread", compact:false}) for valid rel paths.');
          if (entry.acked) return { acked: entry.rel, by: agent, already: true };
          ackInbox(entry, agent, 'ack', args.reason ?? '');
          return { acked: entry.rel, by: agent, next: 'request cleared; close can proceed' };
        }
        if (kind === 'board') {
          if (args.action === 'resolve') {
            const seq = Number(args.seq ?? 0);
            if (!seq) fail('E_INVALID_INPUT', 'resolve needs the board seq', 'Read brigade_query({view:"tree"}).board or the board files.');
            const by = node?.isolation?.agent ?? 'root';
            // A model may only resolve what it published; lifting anyone else's
            // freeze is a human action through /brigade resolve.
            const resolved = resolveBoardEntry(mainRoot, seq, by, args.reason ?? 'resolved', false);
            if (!resolved) fail('E_NOT_FOUND', `board ${seq} does not exist`, 'Check the sequence.');
            return { resolved: seq, by };
          }
          if (!args.topic) fail('E_AC_UNDECIDABLE', 'board needs a topic', 'One topic per entry.');
          const refs = (args.refs ?? []).map(normalizeRel).filter(Boolean);
          if (args.board_kind === 'freeze' && refs.length === 0) {
            fail('E_AC_UNDECIDABLE', 'a freeze must name refs[] and a resolution condition', 'Freeze without paths freezes nothing; name what is blocked.');
          }
          const entry = createBoardEntry(mainRoot, {
            from: node?.isolation?.agent ?? 'root',
            topic: args.topic,
            board_kind: args.board_kind ?? 'notice',
            body: args.body ?? args.predicted_change ?? '',
            ttl: args.ttl,
            refs,
            tags: args.paths ?? [],
          });
          refreshed(mainRoot);
          return { board: { seq: entry.seq, topic: entry.topic, kind: entry.kind, expires_at: entry.expires_at }, note: entry.kind === 'freeze' ? 'freeze must be resolved explicitly by its publisher or a human' : 'notice expires automatically' };
        }
        if (kind === 'grant_request') {
          if (!args.reason || !args.ttl) fail('E_AC_UNDECIDABLE', 'grant_request needs reason and ttl (hours)', 'Say why the boundary must move and for how long.');
          const paths = (args.paths ?? []).map(normalizeRel).filter(Boolean);
          let written;
          try {
            written = writeInbox(mainRoot, {
              from: agent,
              to: 'root',
              task_id: taskId,
              kind: 'request',
              body: `[grant_request] paths: ${paths.join(', ')} | ttl: ${args.ttl}h\nreason: ${args.reason}`,
            });
          } catch (error) {
            if (error?.code !== 'E_WAIT_CYCLE') throw error;
            const cycle = error.cycle ?? [];
            for (const node of loadRegistry(mainRoot).values()) {
              if (!node.isolation?.agent) continue;
              if (!cycle.includes(agentSlug(node.isolation.agent))) continue;
              if (!['planned', 'ready', 'doing', 'blocked'].includes(node.status)) continue;
              saveNode(mainRoot, { ...node, status: 'blocked', blocked_reason: 'F-wait-cycle' });
            }
            refreshed(mainRoot);
            fail('E_WAIT_CYCLE', error.message, 'Both sides are blocked (F-wait-cycle); a human resolves the deadlock (/brigade resolve), then re-plan or ack the other request.');
          }
          return {
            inbox: written.rel,
            next: `A human (or the root session with human consent) runs: /brigade grant ${taskId} ${paths.join(',')} ${args.ttl}`,
          };
        }
        if (kind === 'planner_edit') {
          if (!session.isRoot) fail('E_NOT_CLAIMED', 'planner_edit records root overreach only', 'Subagents change their node with brigade_update.');
          const paths = (args.paths ?? []).map(normalizeRel).filter(Boolean);
          appendRootLog(mainRoot, {
            at: nowIso(),
            tool: 'brigade_post',
            paths,
            diff_stat: paths.length,
            summary: `planner_edit: ${args.predicted_change ?? args.reason ?? ''}`,
            session: session.id,
          });
          return { recorded: true, paths };
        }
        if (kind === 'doc') {
          if (!node) fail('E_NOT_CLAIMED', 'branch docs belong to a claimed node', 'brigade_claim first; docs/ is not writable directly.');
          const slug = node.isolation?.agent_slug ?? 'branch';
          const dir = join(brigadePaths(mainRoot).branches, slug, 'docs');
          mkdirSync(dir, { recursive: true });
          const title = String(args.title ?? args.topic ?? 'note').replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, '-').slice(0, 60);
          const file = join(dir, `${title}-${Date.now().toString(36)}.md`);
          const lines = String(args.body ?? '').split(/\r?\n/).slice(0, 80);
          writeFileSync(file, `# ${args.title ?? title}\n\n${lines.join('\n')}\n`);
          return { doc: relative(mainRoot, file).replace(/\\/g, '/'), lines: lines.length };
        }
        if (kind === 'review') {
          const target = String(args.target_task ?? '');
          if (!nodes.has(target)) fail('E_PARENT_MISSING', `review target ${target} is not registered`, 'Name an existing task_id.');
          if (!['pass', 'rework'].includes(args.verdict)) {
            fail('E_AC_UNDECIDABLE', 'review needs verdict pass|rework', 'A verdict is binary; put the reasoning in body.');
          }
          if (!session.isRoot && !node) {
            fail('E_NOT_CLAIMED', 'only the root or a claimed reviewer may post a verdict', 'Claim a review node first, or post from the orchestrator.');
          }
          if (args.verdict === 'pass' && (!args.body || String(args.body).trim() === '')) {
            fail('E_AC_UNDECIDABLE', 'a pass verdict needs a one-line body naming what was checked', 'Silence is not evidence.');
          }
          const record = postReview(mainRoot, {
            target_task: target,
            verdict: args.verdict,
            severity: args.severity,
            body: args.body,
            by: session.id,
            scores: args.scores,
            citations: args.citations,
          });
          refreshed(mainRoot);
          return {
            review: record,
            next: record.verdict === 'rework'
              ? `${target} can no longer close or merge until a pass verdict supersedes ${record.id}.`
              : `${target} rework veto cleared (${record.id}).`,
          };
        }
        fail('E_INVALID_INPUT', `unknown kind "${kind}"`, 'Use assess/impact/notice/request/ack/board/grant_request/planner_edit/doc/review.');
      }, { label: 'brigade_post' })(args, exec);
    },
  };
  return [post];
}

export { sha1, isWithin, clip, localDay, renderMemory, recordEvidence };
