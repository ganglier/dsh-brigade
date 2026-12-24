/**
 * Memory and context injection (L2).
 *
 * Three timings, one implementation: the section text is a function, so it is
 * evaluated on every assembly — first turn, claim, and after every compaction.
 * Claim also returns the same summary as a value, because claim is mandatory and
 * saves the agent one file read.
 */
import { appendReceipt, listBoard, listBroadcasts, listInbox, readReceipts } from './comms.js';
import { bindingOf } from './guard.js';
import { handoffLines } from './handoff.js';
import { activeWorkflowFor, loadRegistry, renderTree } from './store.js';

const MAX_BYTES = 2048;
const flat = (value, limit) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
};

/** Unread communication counts for one node. */
function commsSummary(mainRoot, node) {
  const broadcasts = listBroadcasts(mainRoot).filter((entry) =>
    (entry.affected ?? []).some((affected) => affected.task_id === node.task_id),
  );
  const board = listBoard(mainRoot).filter((entry) => entry.effective);
  const inbox = listInbox(mainRoot, node.isolation?.agent ?? node.task_id, { unackedOnly: true });
  return { broadcasts, board, inbox };
}

/** Build the fixed ≤2KB injection block for one node. */
export function buildNodeInjection(mainRoot, node, { reInjected = false, sessionId } = {}) {
  const { broadcasts, board, inbox } = commsSummary(mainRoot, node);
  const write = (node.owned_paths?.write ?? []).join(', ');
  const readOnly = (node.owned_paths?.read_only ?? []).join(', ') || 'none';
  const scope = node.memory_scope ?? {};
  const handoff = handoffLines(mainRoot, node, { maxNotes: 2, maxDocs: 3 });
  const impacts = broadcasts.slice(-2).map((entry) => `[impact] ${entry.id}: ${flat(entry.predicted_change, 160)}`);
  const inboxLines = inbox.slice(0, 3).map((entry) => {
    const hint = entry.data.kind === 'request' && entry.rel
      ? ` · ack: brigade_post({kind:"ack",inbox:"${entry.rel}"})`
      : '';
    return `[inbox] ${entry.data.kind} from ${entry.data.from}: ${flat(entry.body, 140)}${hint}`;
  });
  const boardLines = board.slice(0, 2).map((entry) => `[board] ${entry.seq} ${entry.kind}: ${flat(entry.topic, 80)}`);
  const childLine = levelLine(mainRoot, node);
  const core = [
    `${reInjected ? '[re-injected] ' : ''}[node] ${node.task_id} ${node.title ?? ''} | status=${node.status} | flow=${node.flow ?? '?'} | level=${node.level ?? '?'} ${node.kind ?? ''}`,
    childLine,
    `[write] ${write} | read_only: ${readOnly}`,
    `[isolation] ${node.isolation?.path ?? '(none)'} base=${String(node.node_base ?? '').slice(0, 8)} head=${String(node.node_head ?? '').slice(0, 8)} | agent=${node.isolation?.agent ?? '?'}`,
    `[rule] Edit ONLY inside ${node.isolation?.path ?? 'your agent worktree'} (that is the tree close commits). The main working tree is read-only for you: edits made there are invisible to brigade_close and will end as E_NO_NEW_CHANGES.`,
    '[deliver] Final report ≤6 lines (node | status | artifacts | risks). Long findings → file; only a cross-node blocker/handoff → one brigade_post({kind:"notice"|"request",to}); no host interim messages. Guard refusal → code+fix, never the refused payload.',
    `[unread] board ${board.length} / inbox ${inbox.length} / impact ${broadcasts.length}`,
    `[scope] l2a=${(scope.l2a_keys ?? []).join(',') || 'none'} | l2b=${scope.l2b ?? 'none'} | l2c=${(scope.l2c_refs ?? []).join(',') || 'none'}`,
  ];
  const acceptLines = (node.accept ?? []).map((ac) =>
    ac.judge
      ? `  ${ac.id}: judge ${ac.judge.file} (${describeJudge(ac.judge)})`
      : `  ${ac.id}: ${ac.cmd} → ${ac.expect}`,
  );
  const assemble = (shownHandoff, shownImpacts, shownAccepts, shownInbox, shownBoard) => {
    const more = acceptLines.length > shownAccepts ? [`  … +${acceptLines.length - shownAccepts} more: brigade_query({view:"node", compact:false})`] : [];
    return [
      ...core,
      ...handoff.slice(0, shownHandoff),
      ...inboxLines.slice(0, shownInbox),
      ...boardLines.slice(0, shownBoard),
      ...impacts.slice(0, shownImpacts),
      '[first] 完整简报：brigade_query({view:"node", compact:false})，不要直接读 brigade/',
      '[accept]',
      ...acceptLines.slice(0, shownAccepts),
      ...more,
    ].join('\n');
  };
  // Shed detail in a fixed order, and always keep [write]/[isolation]/[rule]:
  // a hard newline cut used to swallow whichever lines happened to be at 2KB.
  const fits = (value) => Buffer.byteLength(value, 'utf8') <= MAX_BYTES;
  let text = assemble(handoff.length, impacts.length, acceptLines.length, inboxLines.length, boardLines.length);
  if (!fits(text)) text = assemble(Math.min(handoff.length, 4), 0, acceptLines.length, Math.min(inboxLines.length, 1), Math.min(boardLines.length, 1));
  if (!fits(text)) text = assemble(Math.min(handoff.length, 2), 0, Math.min(acceptLines.length, 6), 0, 0);
  if (!fits(text)) text = assemble(0, 0, Math.min(acceptLines.length, 2), 0, 0);
  if (!fits(text)) text = `${core.join('\n')}\n[accept] ${acceptLines.length} checks: see brigade_query({view:"node", compact:false})`;
  // Delivery bookkeeping: injection only ever means `presented`.
  if (sessionId) {
    for (const entry of broadcasts.slice(0, 3)) {
      const states = readReceipts(mainRoot, entry.id);
      const current = states.find((state) => state.task_id === node.task_id);
      if (!current || current.state === 'delivered') {
        try {
          appendReceipt(mainRoot, entry.id, { task_id: node.task_id, state: 'presented', ref: sessionId });
        } catch {
          /* a prompt must never fail because a receipt did */
        }
      }
    }
  }
  return text;
}

/** Human-readable summary of a host-side `judge` acceptance criterion. */
function describeJudge(judge) {
  const parts = [];
  if (judge.min_han !== undefined) parts.push(`≥${judge.min_han} 汉字`);
  if (judge.max_han !== undefined) parts.push(`≤${judge.max_han} 汉字`);
  if (judge.min_rows !== undefined) parts.push(`≥${judge.min_rows} 表格行`);
  if ((judge.must_cite ?? []).length > 0) parts.push(`cite ${judge.must_cite.join(',')}`);
  if ((judge.must_contain ?? []).length > 0) parts.push(`contain ${judge.must_contain.join(',')}`);
  return parts.join(' / ') || 'host check';
}

const LEVEL_NAMES = { 1: '板块', 2: '小板块', 3: '功能块', 4: '步骤', 5: '子步骤' };

/** `[level] 3 功能块 · 2/5 步骤完成` (v3-09 §10). */
function levelLine(mainRoot, node) {
  const name = LEVEL_NAMES[Number(node.level)] ?? `L${node.level ?? '?'}`;
  if (!node.children || node.children.length === 0) {
    return `[level] ${node.level ?? '?'} ${name} · ${node.kind}${node.kind === 'step' ? '' : ' · 无子节点（应折叠）'}`;
  }
  try {
    const nodes = loadRegistry(mainRoot);
    const children = node.children.map((id) => nodes.get(id)).filter(Boolean);
    const done = children.filter((child) => child.status === 'done').length;
    return `[level] ${node.level ?? '?'} ${name} · ${done}/${children.length} 子节点完成`;
  } catch {
    return `[level] ${node.level ?? '?'} ${name}`;
  }
}

/** A short pointer for a Git repo that has no active brigade run. */
export function availableSection() {
  return [
    '## brigade — available (use only when the user asks for it)',
    'No brigade plan is active in this session. Start with `brigade_plan`; workflow: `brigade_query({view:"help"})`.',
  ].join('\n');
}

/**
 * Compact protocol for the root agent: the rules that keep a run correct, not
 * the full manual. The long form (node lifecycle, handoff, step-size, merge
 * internals) is served on demand by `brigade_query({view:"help"})`, because this
 * text is paid on every request of every root turn.
 */
export function protocolSection() {
  return [
    '## brigade — registry-driven collaboration (only when the user asks for it)',
    'Plan → human approve → implement in a subagent → evidence → close → publish.',
    '',
    '- `brigade_plan({nodes:[...]})` registers the slice. Only `step` nodes execute; each step has 1–2 acceptance checks (`cmd` + `expect`, exit code) and a write domain.',
    '- **Write inside your agent worktree only** (`.worktrees/<slug>/`, `isolation.path`). Main-tree edits are invisible to `brigade_close` → `E_NO_NEW_CHANGES`; files outside the domain → `E_OUT_OF_DOMAIN`.',
    '- **Root orchestrates, never implements**: plan, then `brigade_claim({task_id, reserve_only:true})` (no `agent_target`) and start the subagent; reuse `affinity.selected_session_id` when returned. A root write into a planned step\'s domain → `E_DELEGATE_REQUIRED`.',
    '- **Approval is the human\'s**: the user runs `/brigade approve <task_id…>` (or `--all`), or enables a bounded `/brigade automate on --hours N [--merge]` lease for unattended runs. Approval is re-checked at publish and expires (default 24h); a `planned` step without one → `E_APPROVAL_REQUIRED`.',
    '- The subagent binds with `brigade_claim({task_id, reserve_token, understanding:{goal,not_do,done}})`; echoing the intent gets rejected.',
    '- `brigade_evidence` runs checks for real; `brigade_close` commits a checkpoint and must pass every acceptance item; `brigade_merge` verifies the integration candidate, then fast-forwards main. `flow:"fast"` skips only the candidate stage.',
    '- `brigade_post` writes docs/board/inbox/request/ack; assess sensitive paths first.',
    '- **Short reports**: final report ≤6 lines; long findings → file; a cross-node blocker/handoff → one brigade_post notice/request; no host interim messages.',
    '- Status: `/brigade panel` or `brigade_query({view:"panel"})`; help: `brigade_query({view:"help"})`.',
  ].join('\n');
}

/** The full protocol, fetched on demand: same rules, with the operating detail. */
export function protocolFull() {
  return [
    '## brigade — registry-driven collaboration (full protocol)',
    '',
    'This repository has a `brigade/` registry. Nodes are registered with `brigade_plan`, reserved and bound with `brigade_claim`, worked in `.worktrees/<agent_slug>`, and completed with `brigade_close` + `brigade_merge`.',
    '',
    '- `brigade_plan({nodes:[...], mode:"direct|expand"})` registers nodes. Containers need ≥2 children; only `step` nodes execute; a step has 1–2 acceptance checks with `cmd` + `expect` (exit code). A leaf docs/single-file step should use `flow:"fast"` (it skips the integration candidate, not approval); without a covering lease, every step waits for a human.',
    '- **Write inside the agent worktree only** (`.worktrees/<slug>/`, returned as `isolation.path`). The main working tree is the orchestrator\'s; an edit there is invisible to `brigade_close` and ends as `E_NO_NEW_CHANGES`. If you already edited the main tree, move the changes into the worktree before closing. The guard returns `E_OUT_OF_DOMAIN` for paths outside `[write]`.',
    '- `brigade_claim({task_id, reserve_only:true})` reserves a step and returns a 30-minute `reserve_token`. Omit `agent_target` unless pinning an agent: reserve recalls reuse candidates and, when the selected agent has a prior host session, returns `affinity.selected_session_id` — continue that existing agent instead of starting a fresh session. The subagent calls `brigade_claim({task_id, reserve_token, understanding:{goal,not_do,done}})` itself — the understanding gate is structural and `not_do` must come from `scope.out`.',
    '- A node owned by a session that is no longer live stays locked unless the orchestrator re-reserves it with `brigade_claim({task_id, reserve_only:true, handoff:true})`; handoff preserves the worktree and `node_head`, and is refused while the owner is still live.',
    '- **Root is the orchestrator, not the implementer**: after planning, reserve each ready step and spawn a subagent; do not write a planned/ready/doing step\'s domain yourself. The guard returns `E_DELEGATE_REQUIRED` if you try (set `enforceRootDelegation:false` only for an explicit root-owned task). Steps are level 4–5; levels 1–3 are containers. A step whose write domain is a broad directory must be split before claiming: close measures the actual cumulative diff and rejects >3 files.',
    '- **Claiming**: write `goal`/`not_do` in your own words, not a verbatim copy of `intent`/`scope.out`; the gate rejects echo. After `brigade_evidence`, omit `expected_rev` on `brigade_close` or re-read the node (evidence advances rev). Use file-write tools for candidate paths/parent directories; shell directory creation can be outside an exact file write domain.',
    '- **Delivery**: a node\'s final reply is ≤6 lines: node id | status | artifact paths or command:exit codes | risks. Long findings → file; never paste file/log bodies. A guard refusal reports code+fix, never the refused payload. Do not use Host interim messages: if another node needs a finding, send one concise `brigade_post({kind:"notice"|"request", to:"<task_id>"})`; a `request` appears in the recipient\'s next injection with its inbox path, and the recipient clears it with `brigade_post({kind:"ack", inbox:"<path>"})` before close. No broadcast chatter.',
    '- **Communication**: `brigade_query({view:"unread"})` returns compact unacked inbox/impact/board items (default limit 5; `compact:false` for full bodies). `to` accepts a task_id or agent id; `ack` clears a request so `E_INBOX_UNACKED` does not block close.',
    '- **Query size**: `brigade_query` tree/node are compact by default; pass `compact:false` only when the full node (evidence, notes, branch memory) is actually needed. Reserve returns no `context_spec`; the bound child receives it.',
    '- **Approval comes from a human — or from a bounded lease the human granted**: the user runs `/brigade approve <task_id>` (or `--all`), or enables `/brigade automate on --hours N [--merge] [--paths …] [--max-files N] [--prefix T-] [--approve-planned]` for an unattended run. A `delegate` approval is only valid while its lease matches the plan and the node stays inside the lease\'s paths; `--approve-planned` adopts existing planned steps inside the lease, while new plans are adopted by default. Every auto decision is appended to `brigade/automation.log`, and `/brigade automate off` revokes it. Never claim a step that is still `planned`; approval is re-checked at publish and expires after `approvalTtlHours` (default 24; 0 disables).',
    '- `/brigade panel` (or `brigade_query({view:"panel"})`) is the status view: progress, node rows, pending approvals with the exact command, and unfinished operations. `/brigade recover` finishes a crashed publish.',
    '- `brigade_close` commits a checkpoint and runs the acceptance commands in the agent worktree; full nodes go to `merging`. `brigade_merge` builds an integration candidate from the fixed `{H, M}`, re-runs every node\'s checks on it, and only then fast-forwards the main branch and marks `done`.',
    '- `brigade_post` is the only way to write `brigade/branches/<slug>/docs/`, the board, inbox and impact records: `notice`/`request` target `to`, `ack` clears an inbox entry by `inbox`, and `doc` keeps long findings out of replies. Sensitive paths need `brigade_post({kind:"assess"})` before writing.',
    '',
    'Within an active brigade run, a child session that is not bound to a node cannot write source files; the guard refuses it. Other sessions in the same repository keep their own workflow. Read `brigade_query({view:"tree"})` before planning.',
  ].join('\n');
}

/**
 * Why the tools are inert here, and the exact commands that would enable them.
 * Kept for diagnostics and tests; normal prompt assembly stays silent outside
 * Git so unrelated workspaces do not pay for a brigade section.
 */
export function nonGitSection() {
  return [
    '## brigade is off here (this workspace is not a Git repository)',
    '',
    'Its tools are hidden because every one of them would return `E_NOT_REPO`.',
    'Enable: `git init && git add -A && git commit -m init`; then `/brigade doctor`.',
  ].join('\n');
}

/** A child that is not bound to a node still needs to know why writes fail. */
export function unboundSection() {
  return [
    '## brigade (this repo is under brigade)',
    '',
    'You are not bound to a node. A source write is refused with `E_NOT_CLAIMED` until you bind: `brigade_claim({task_id, reserve_token, understanding:{goal,not_do,done}})`. Use the token your dispatcher gave you; do not invent one.',
    'If nothing was dispatched to you, read the tree with `brigade_query({view:"tree"})` and report what should be claimed instead of writing.',
    'Keep any report to the dispatcher ≤6 lines; put long content in a file and cite its path. Do not paste PRDs, designs, logs, or send interim messages. If a guard refuses your write, return the code and intended path — do not paste the refused content.',
  ].join('\n');
}

/** The exact text one agent should see; exported so tests can assert it directly. */
export function brigadePromptFor(mainRoot, agent) {
  if (!mainRoot) return '';
  const nodes = loadRegistry(mainRoot);
  const sessionId = agent ? String(agent.id) : '';
  const bound = sessionId ? bindingOf(nodes, sessionId) : undefined;
  if (bound) return buildNodeInjection(mainRoot, bound, { sessionId });
  const parentSession = agent?.session?.header?.parentSession;
  const isRoot = !agent || parentSession === undefined;
  const scope = activeWorkflowFor(nodes, { isRoot, sessionId, parentSession });
  if (isRoot) {
    if (!scope.active) return availableSection();
    return scope.steps.length > 0 ? protocolSection() : '';
  }
  return scope.steps.length > 0 ? unboundSection() : '';
}

/**
 * One global prompt section resolves the agent being assembled at call time
 * (`agents.currentInitiator()`), so it works for the root session, every child,
 * and after `working_directory` changes. Registering on `agent.ctx` looked
 * correct but produced no section at runtime: the root protocol never reached
 * the model in the real pdftion session.
 */
export function installInjection(ctx, resolveMainRoot) {
  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: 'brigade:session',
        order: 124,
        text: () => {
          try {
            const agents = ctx.get('agents');
            const agent =
              agents?.currentInitiator?.() ??
              agents?.list?.().find((candidate) => candidate.session?.header?.parentSession === undefined);
            const mainRoot = resolveMainRoot(agent) ?? resolveMainRoot();
            return brigadePromptFor(mainRoot, agent);
          } catch {
            return '';
          }
        },
      }),
    'brigade: session prompt',
  );
}

/** Refresh the derived tree after a mutation that changes the shape. */
export function refreshTree(mainRoot) {
  try {
    renderTree(mainRoot);
  } catch {
    /* a derived view must never fail a tool */
  }
}

export { commsSummary };
