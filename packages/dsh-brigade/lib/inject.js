/**
 * Memory and context injection (L2).
 *
 * Three timings, one implementation: the section text is a function, so it is
 * evaluated on every assembly — first turn, claim, and after every compaction.
 * Claim also returns the same summary as a value, because claim is mandatory and
 * saves the agent one file read.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendReceipt, listBoard, listBroadcasts, listInbox, readReceipts } from './comms.js';
import { bindingOf } from './guard.js';
import { loadRegistry, renderTree } from './store.js';
import { isWithin } from './util.js';

const MAX_BYTES = 2048;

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
  const brief = readBrief(mainRoot, node);
  const impacts = broadcasts.slice(-2).map((entry) => `[impact] ${entry.id}: ${entry.predicted_change}`);
  const childLine = levelLine(mainRoot, node);
  const core = [
    `${reInjected ? '[re-injected] ' : ''}[node] ${node.task_id} ${node.title ?? ''} | status=${node.status} | flow=${node.flow ?? '?'} | level=${node.level ?? '?'} ${node.kind ?? ''}`,
    childLine,
    `[write] ${write} | read_only: ${readOnly}`,
    `[isolation] ${node.isolation?.path ?? '(none)'} base=${String(node.node_base ?? '').slice(0, 8)} | agent=${node.isolation?.agent ?? '?'}`,
    `[rule] Edit ONLY inside ${node.isolation?.path ?? 'your agent worktree'} (that is the tree close commits). The main working tree is read-only for you: edits made there are invisible to brigade_close and will end as E_NO_NEW_CHANGES.`,
    `[unread] board ${board.length} / inbox ${inbox.length} / impact ${broadcasts.length}`,
    `[scope] l2a=${(scope.l2a_keys ?? []).join(',') || 'none'} | l2b=${scope.l2b ?? 'none'} | l2c=${(scope.l2c_refs ?? []).join(',') || 'none'}`,
  ];
  const acceptLines = (node.accept ?? []).map((ac) =>
    ac.judge
      ? `  ${ac.id}: judge ${ac.judge.file} (${describeJudge(ac.judge)})`
      : `  ${ac.id}: ${ac.cmd} → ${ac.expect}`,
  );
  const assemble = (shownBrief, shownImpacts, shownAccepts) => {
    const more = acceptLines.length > shownAccepts ? [`  … +${acceptLines.length - shownAccepts} more: brigade_query({view:"node"})`] : [];
    return [
      ...core,
      ...(shownBrief > 0 && brief.length > 0 ? ['[brief]', ...brief.slice(0, shownBrief)] : []),
      ...impacts.slice(0, shownImpacts),
      '[first] 简报摘要已注入；全文用 brigade_query({view:"node", task_id, receipt:true})，不要直接读 brigade/',
      '[accept]',
      ...acceptLines.slice(0, shownAccepts),
      ...more,
    ].join('\n');
  };
  // Shed detail in a fixed order, and always keep [write]/[isolation]/[rule]:
  // a hard newline cut used to swallow whichever lines happened to be at 2KB.
  const fits = (value) => Buffer.byteLength(value, 'utf8') <= MAX_BYTES;
  let text = assemble(12, impacts.length, acceptLines.length);
  if (!fits(text)) text = assemble(4, 0, acceptLines.length);
  if (!fits(text)) text = assemble(0, 0, 6);
  if (!fits(text)) text = assemble(0, 0, 2);
  if (!fits(text)) text = `${core.join('\n')}\n[accept] ${acceptLines.length} checks: see brigade_query({view:"node"})`;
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

/** First ≤12 lines of the branch brief (it exists only after a close). */
function readBrief(mainRoot, node) {
  const scope = node.memory_scope ?? {};
  if (!scope.l2b) return [];
  const rel = String(scope.l2b).replace(/\\/g, '/').replace(/^\/+/, '');
  if (rel === '' || rel.split('/').some((part) => part === '..' || part === '')) return [];
  try {
    const text = readFileSync(join(mainRoot, rel), 'utf8');
    return text.split(/\r?\n/).filter((line) => line.trim() !== '').slice(0, 12);
  } catch {
    return [];
  }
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
    '- **Root orchestrates, never implements**: plan, then `brigade_claim({task_id, reserve_only:true})` and spawn the subagent. A root write into a planned step\'s domain → `E_DELEGATE_REQUIRED`.',
    '- **Every step needs the human**: the user runs `/brigade approve <task_id…>` (or `--all`). Approval is re-checked at publish and expires (default 24h). Claiming a `planned` step → `E_APPROVAL_REQUIRED`.',
    '- The subagent binds with `brigade_claim({task_id, reserve_token, understanding:{goal,not_do,done}})`; echoing the intent gets rejected.',
    '- `brigade_evidence` runs checks for real; `brigade_close` commits a checkpoint and must pass every acceptance item; `brigade_merge` verifies the integration candidate, then fast-forwards main. `flow:"fast"` skips only the candidate stage.',
    '- `brigade_post` writes docs/board/inbox; sensitive paths need `kind:"assess"` first.',
    '- Status: `/brigade panel` (human) or `brigade_query({view:"panel"})`. Full protocol: `brigade_query({view:"help"})`.',
  ].join('\n');
}

/** The full protocol, fetched on demand: same rules, with the operating detail. */
export function protocolFull() {
  return [
    '## brigade — registry-driven collaboration (full protocol)',
    '',
    'This repository has a `brigade/` registry. Nodes are registered with `brigade_plan`, reserved and bound with `brigade_claim`, worked in `.worktrees/<agent_slug>`, and completed with `brigade_close` + `brigade_merge`.',
    '',
    '- `brigade_plan({nodes:[...], mode:"direct|expand"})` registers nodes. Containers need ≥2 children; only `step` nodes execute; a step has 1–2 acceptance checks with `cmd` + `expect` (exit code). A leaf docs/single-file step should use `flow:"fast"` (it skips the integration candidate, not the human approval); every step waits for a human.',
    '- **Write inside the agent worktree only** (`.worktrees/<slug>/`, returned as `isolation.path`). The main working tree is the orchestrator\'s; an edit there is invisible to `brigade_close` and ends as `E_NO_NEW_CHANGES`. If you already edited the main tree, move the changes into the worktree before closing. The guard returns `E_OUT_OF_DOMAIN` for paths outside `[write]`.',
    '- `brigade_claim({task_id, reserve_only:true, agent_target})` reserves a step and returns a 30-minute `reserve_token`. The subagent you start calls `brigade_claim({task_id, reserve_token, understanding:{goal,not_do,done}})` itself — the understanding gate is structural and `not_do` must come from `scope.out`.',
    '- A node owned by a session that is no longer live stays locked unless the orchestrator re-reserves it with `brigade_claim({task_id, reserve_only:true, handoff:true})`; handoff preserves the worktree and `node_head`, and is refused while the owner is still live.',
    '- **Root is the orchestrator, not the implementer**: after planning, reserve each ready step and spawn a subagent; do not write a planned/ready/doing step\'s domain yourself. The guard returns `E_DELEGATE_REQUIRED` if you try (set `enforceRootDelegation:false` only for an explicit root-owned task). Steps are level 4–5; levels 1–3 are containers. A step whose write domain is a broad directory must be split before claiming: close measures the actual cumulative diff and rejects >3 files.',
    '- **Claiming**: write `goal`/`not_do` in your own words, not a verbatim copy of `intent`/`scope.out`; the gate rejects echo. After `brigade_evidence`, omit `expected_rev` on `brigade_close` or re-read the node (evidence advances rev). Use file-write tools for candidate paths/parent directories; shell directory creation can be outside an exact file write domain.',
    '- **Every step needs a human approval**: the user runs `/brigade approve <task_id>` (or `/brigade approve --all`). Never claim a step that is still `planned`; the approval is re-checked at publish and expires after `approvalTtlHours` (default 24; 0 disables).',
    '- `/brigade panel` (or `brigade_query({view:"panel"})`) is the status view: progress, node rows, pending approvals with the exact command, and unfinished operations. `/brigade recover` finishes a crashed publish.',
    '- `brigade_close` commits a checkpoint and runs the acceptance commands in the agent worktree; full nodes go to `merging`. `brigade_merge` builds an integration candidate from the fixed `{H, M}`, re-runs every node\'s checks on it, and only then fast-forwards the main branch and marks `done`.',
    '- `brigade_post` is the only way to write `brigade/branches/<slug>/docs/`, the board, inbox and impact records. Sensitive paths need `brigade_post({kind:"assess"})` before writing.',
    '',
    'A session that is not bound to a node cannot write source files; the guard refuses it. Read `brigade_query({view:"tree"})` before planning.',
  ].join('\n');
}

/** Why the tools are inert here, and the exact commands that would enable them. */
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
  ].join('\n');
}

/** The exact text one agent should see; exported so tests can assert it directly. */
export function brigadePromptFor(mainRoot, agent) {
  if (!mainRoot) return nonGitSection();
  const nodes = loadRegistry(mainRoot);
  const sessionId = agent ? String(agent.id) : '';
  const bound = sessionId ? bindingOf(nodes, sessionId) : undefined;
  if (bound) return buildNodeInjection(mainRoot, bound, { sessionId });
  const isRoot = !agent || agent.session?.header?.parentSession === undefined;
  if (isRoot) return protocolSection();
  return unboundSection();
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
