/**
 * `/brigade` — the human-only half of the protocol.
 *
 * Approval, overrides and temporary grants can only be written here, because a
 * command is typed by a person; the tools deliberately have no `via` field. This
 * is the same split the spec draws between `brigade_plan` and the host.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureRepoExcludes, gitRaw, headOf, removeWorktree } from './git.js';
import { repoContext } from './git.js';
import { fail, normalizeRel, nowIso, writeJsonAtomic } from './util.js';
import { brigadePaths, dropOperation, loadAllAgents, loadOperations, loadPolicy, loadRegistry, saveNode, writeOperation } from './store.js';
import { recoverOperations } from './recovery.js';
import { resolveBoardEntry } from './comms.js';
import { ackInbox, unackedRequests, waitForEdges } from './comms.js';
import { invalidateGuardCache } from './guard.js';
import { withRepoWrite } from './coordinator.js';
import { cwdFor } from './context.js';
import { renderPanel } from './panel.js';
import { approveSteps } from './approve.js';
import { describeAutomation, disableAutomation, enableAutomation, loadAutomation, delegateApproval, logEvent, policyAllows } from './automation.js';
import { planDigest } from './toolkit.js';
import { runtimeLine } from './runtime.js';

const USAGE = [
  '/brigade approve <task_id…>   write approval.by=human (required before any step can be claimed)',
  '/brigade approve --all        approve every planned step',
  '/brigade panel               status panel: progress, nodes, pending approvals, unfinished operations',
  '/brigade override <task_id>   let this node exceed the 3-file step limit (recorded, human-only)',
  '/brigade grant <task_id> <path[,path…]> <hours>   temporary boundary waiver (never waives assess/impact)',
  '/brigade recover             finish publishable operations after a crash, or report what must be resolved by hand',
  '/brigade automate on --hours N [--merge] [--paths a,b] [--max-files N] [--prefix T-] [--approve-planned]   enable a bounded machine-approval lease',
  '/brigade automate off        revoke the lease and clear every delegate approval it wrote',
  '/brigade automate status     show the current lease',
  '/brigade abandon <task_id>   retire a stuck node (not done): fails its unfinished operations and prints the cleanup that remains',
  '/brigade ack <task_id>       acknowledge the unread request inbox of a node\'s agent (close would block on them)',
  '/brigade resolve <seq> [reason]   a HUMAN resolves a board freeze/notice (a model may not lift its own)',
  '/brigade tier [L0|L1|L2] [reason]  show or set the obligation tier (human-only; L2 is the default)',
  '/brigade metrics                   observational M-* snapshot; never tightens a rule by itself',
  '/brigade doctor                    preflight: repo / git / worktree / tier / unfinished operations',
  '/brigade bootstrap [--commit "msg"]  mid-project enablement: git init if needed, excludes, optional baseline commit',
  '/brigade status              registry counts and unfinished operations',
].join('\n');

export function installCommands(ctx, resolveMainRoot, config = {}) {
  ctx.effect(
    () =>
      ctx.commands.register({
        name: 'brigade',
        description: 'Human-only brigade decisions: approve a step, enable or revoke an automation lease, override the step-size limit, grant a temporary path, recover unfinished operations, show the status panel.',
        input: { hint: 'approve --all | automate on --hours 24 [--merge] | panel | override T-001 | grant T-001 src/x 24 | recover | status' },
        async handler(invocation) {
          const cwd = cwdFor(invocation.agent);
          const [verb, ...rest] = String(invocation.rawInput ?? '').trim().split(/\s+/).filter(Boolean);
          if (verb === 'doctor') {
            return { kind: 'success', text: doctor(cwd, ctx) };
          }
          if (verb === 'bootstrap') {
            return { kind: 'success', text: bootstrap(cwd, rest) };
          }
          let mainRoot;
          try {
            mainRoot = repoContext(cwd).mainRoot;
          } catch (error) {
            return { kind: 'error', text: `brigade: ${String(error.message ?? error)}\nRun \`/brigade doctor\` for the enable steps.` };
          }
          // Human commands write the registry and policy, so they take the same
          // single-writer gate as the tools (a second live process still wins).
          // `recover` and `abandon` are the designated escape hatches for a
          // pending operation: the gate would otherwise block the very command
          // that resolves it, so their own operations are ignored here.
          const intentional = verb === 'recover' || verb === 'abandon'
            ? loadOperations(mainRoot)
              .filter((op) => op.phase !== 'completed' && op.phase !== 'failed')
              .map((op) => op.op_id)
            : [];
          try {
            return await withRepoWrite(mainRoot, async () => {
              try {
                if (!verb || verb === 'help') return { kind: 'success', text: USAGE };
                if (verb === 'panel') return { kind: 'success', text: renderPanel(mainRoot, config) };
                if (verb === 'approve') return { kind: 'success', text: approve(mainRoot, rest) };
                if (verb === 'override') return { kind: 'success', text: override(mainRoot, rest) };
                if (verb === 'grant') return { kind: 'success', text: grant(mainRoot, rest) };
                if (verb === 'recover') return { kind: 'success', text: recover(mainRoot) };
                if (verb === 'abandon') return { kind: 'success', text: abandon(mainRoot, rest) };
                if (verb === 'automate') return { kind: 'success', text: automate(mainRoot, rest) };
                if (verb === 'ack') return { kind: 'success', text: ack(mainRoot, rest) };
                if (verb === 'resolve') return { kind: 'success', text: resolveBoard(mainRoot, rest) };
                if (verb === 'tier') return { kind: 'success', text: tier(mainRoot, rest) };
                if (verb === 'metrics') return { kind: 'success', text: metrics(mainRoot) };
                if (verb === 'status') return { kind: 'success', text: status(mainRoot) };
                return { kind: 'error', text: `brigade: unknown subcommand "${verb}"\n${USAGE}` };
              } catch (error) {
                return { kind: 'error', text: `brigade: ${error.code ? `[${error.code}] ` : ''}${String(error.message ?? error)}` };
              }
            }, { ignore: intentional });
          } catch (error) {
            return { kind: 'error', text: `brigade: ${error.code ? `[${error.code}] ` : ''}${String(error.message ?? error)}` };
          }
        },
      }),
    'brigade: /brigade command',
  );
}

function approve(mainRoot, rest) {
  const all = rest.includes('--all');
  const ids = rest.filter((item) => item.startsWith('T-'));
  if (!all && ids.length === 0) fail('E_PARENT_MISSING', 'name the nodes to approve, or pass --all', USAGE);
  // Every flow needs the human signature: a fast step publishes straight to
  // main, so it is the least safe place to auto-approve.
  const { notes } = approveSteps(mainRoot, { all, ids, note: '/brigade approve' });
  if (notes.length === 0) return 'nothing to approve (only planned steps are approvable).';
  return notes.join('\n');
}

function adoptPlannedSteps(mainRoot, automation) {
  const nodes = loadRegistry(mainRoot, { fresh: true });
  const adopted = [];
  const skipped = [];
  for (const node of nodes.values()) {
    if (node.kind !== 'step' || node.status !== 'planned') continue;
    const lease = policyAllows(node, automation);
    if (!lease.ok) {
      skipped.push({ task_id: node.task_id, reason: lease.reason });
      continue;
    }
    saveNode(mainRoot, {
      ...node,
      approval: delegateApproval(automation, planDigest(node)),
      status: 'ready',
    });
    logEvent(mainRoot, {
      event: 'auto_approve',
      task_id: node.task_id,
      grant: automation.grant_id,
      paths: node.owned_paths?.write ?? [],
      adopted_existing: true,
    });
    adopted.push(node.task_id);
  }
  return { adopted, skipped };
}

function automate(mainRoot, rest) {
  const sub = rest[0] ?? 'status';
  if (sub === 'status') return describeAutomation(loadAutomation(mainRoot));
  if (sub === 'off') {
    const cleared = disableAutomation(mainRoot);
    return `automation off: lease revoked, ${cleared} delegate approval${cleared === 1 ? '' : 's'} cleared.`;
  }
  if (sub !== 'on') fail('E_INVALID_INPUT', `unknown automate mode "${sub}"`, USAGE);
  const options = { hours: null, allowMerge: false, paths: [], maxFiles: null, prefix: null, approvePlanned: false };
  for (let i = 1; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--merge') {
      options.allowMerge = true;
      continue;
    }
    if (arg === '--approve-planned') {
      options.approvePlanned = true;
      continue;
    }
    if (['--hours', '--max-files', '--prefix', '--paths'].includes(arg)) {
      const value = rest[i + 1];
      if (value === undefined) fail('E_INVALID_INPUT', `${arg} needs a value`, USAGE);
      i += 1;
      if (arg === '--hours') options.hours = Number(value);
      if (arg === '--max-files') options.maxFiles = Number(value);
      if (arg === '--prefix') options.prefix = value;
      if (arg === '--paths') options.paths = String(value).split(',').map((path) => path.trim()).filter(Boolean);
      continue;
    }
    fail('E_INVALID_INPUT', `unknown automate option "${arg}"`, USAGE);
  }
  if (!Number.isFinite(options.hours) || options.hours <= 0) {
    fail('E_INVALID_INPUT', '--hours is required (e.g. --hours 24)', USAGE);
  }
  const automation = enableAutomation(mainRoot, options);
  const planned = [...loadRegistry(mainRoot, { fresh: true }).values()].filter(
    (node) => node.kind === 'step' && node.status === 'planned',
  );
  const lines = [
    `automation on ${automation.grant_id} until ${automation.expires_at}`,
    `scope: paths ${automation.paths.join(',') || '*'} · max_files ${automation.max_files ?? '*'} · prefix ${automation.task_prefix ?? '*'}`,
    automation.allow_merge
      ? 'merge to main: allowed (the integration candidate and acceptance checks still run)'
      : 'merge to main: still needs /brigade approve on each node',
    'every auto decision is appended to brigade/automation.log; /brigade automate off revokes it',
  ];
  if (options.approvePlanned) {
    const { adopted, skipped } = adoptPlannedSteps(mainRoot, automation);
    lines.push(`existing planned: approved ${adopted.length} inside the lease, left ${skipped.length} for human approval`);
    if (skipped.length > 0) {
      const sample = skipped.slice(0, 5).map((entry) => `${entry.task_id} (${entry.reason})`).join('; ');
      lines.push(`still human-gated: ${sample}${skipped.length > 5 ? `; +${skipped.length - 5} more` : ''}`);
    }
  } else if (planned.length > 0) {
    lines.push(`${planned.length} step(s) were already planned and stay human-gated; re-run with --approve-planned to adopt the ones inside this lease`);
  }
  return lines.join('\n');
}

function override(mainRoot, rest) {
  const id = rest.find((item) => item.startsWith('T-'));
  if (!id) fail('E_PARENT_MISSING', 'name the node to override', USAGE);
  const node = loadRegistry(mainRoot).get(id);
  if (!node) fail('E_PARENT_MISSING', `node ${id} is not registered`, 'Check the id.');
  if (node.kind !== 'step') fail('E_STATE_INVALID', `${id} is a container; only steps carry a checkpoint limit`, 'Override a step, not a container.');
  invalidateGuardCache();
  const saved = saveNode(mainRoot, { ...node, override: { by: 'human', at: nowIso(), note: '/brigade override' } });
  return `${saved.task_id}: human override recorded; the 3-file checkpoint limit will warn instead of resetting this node.`;
}

function grant(mainRoot, rest) {
  const [id, pathsArg, hoursArg] = rest;
  if (!id || !pathsArg || !hoursArg) fail('E_PARENT_MISSING', 'usage: /brigade grant <task_id> <path[,path…]> <hours>', USAGE);
  const node = loadRegistry(mainRoot).get(id);
  if (!node) fail('E_PARENT_MISSING', `node ${id} is not registered`, 'Check the id.');
  const paths = pathsArg.split(',').map(normalizeRel).filter(Boolean);
  if (paths.length === 0) fail('E_INVALID_PATH', 'no legal path in the grant', 'Use repo-relative paths without "..".');
  const hours = Number(hoursArg);
  if (!Number.isFinite(hours) || hours <= 0) fail('E_INVALID_PATH', 'hours must be a positive number', USAGE);
  const grant = { paths, expires_at: new Date(Date.now() + hours * 3600_000).toISOString(), by: 'human', reason: '/brigade grant', at: nowIso() };
  invalidateGuardCache();
  const saved = saveNode(mainRoot, { ...node, temp_grants: [...(node.temp_grants ?? []), grant] });
  return `${saved.task_id}: temporary grant for ${paths.join(', ')} until ${grant.expires_at} (boundary only; assess/impact still required).`;
}

/** Human escape hatch: retire a node that recovery cannot prove (never a done node). */
function abandon(mainRoot, rest) {
  const id = rest.find((item) => item.startsWith('T-'));
  if (!id) fail('E_PARENT_MISSING', 'name the node to abandon: /brigade abandon T-001', USAGE);
  const nodes = loadRegistry(mainRoot);
  const node = nodes.get(id);
  if (!node) fail('E_PARENT_MISSING', `node ${id} is not registered`, 'Check the id.');
  if (node.status === 'done') fail('E_STATE_INVALID', `node ${id} is already done; abandon never rewrites published history`, 'Leave it, or revert the merge first.');
  const lines = [];
  const ops = loadOperations(mainRoot).filter((op) => op.task_id === id && op.phase !== 'completed' && op.phase !== 'failed');
  for (const op of ops) {
    const failed = { ...op, phase: 'failed', error: 'abandoned by human (/brigade abandon)', failed_at: nowIso() };
    writeOperation(mainRoot, failed);
    // Archive it out of operations/ so every pending-operation gate is clear;
    // the .derived copy keeps the audit trail.
    dropOperation(mainRoot, failed);
    lines.push(`✗ ${op.op_id} (${op.kind}/${op.phase}) failed and archived — abandoned`);
  }
  const isolation = node.isolation;
  if (isolation?.path && existsSync(join(mainRoot, isolation.path))) {
    try {
      removeWorktree(mainRoot, join(mainRoot, isolation.path));
      lines.push(`worktree ${isolation.path} removed`);
    } catch (error) {
      lines.push(`worktree ${isolation.path} could not be removed: ${String(error.message ?? error)}`);
    }
  } else if (isolation?.branch) {
    try {
      gitRaw(mainRoot, ['worktree', 'prune']);
      gitRaw(mainRoot, ['branch', '-D', isolation.branch]);
      lines.push(`orphan branch ${isolation.branch} deleted (if it existed)`);
    } catch (error) {
      lines.push(`branch cleanup skipped: ${String(error.message ?? error)}`);
    }
  }
  const saved = saveNode(mainRoot, { ...node, status: 'abandoned', isolation: null, assigned_agent: null, updated_at: nowIso() });
  lines.unshift(`${saved.task_id}: abandoned (was ${node.status}); its events stay in the log for the table.`);
  return lines.join('\n');
}

/** A human acknowledges a node agent's request inbox so close stops blocking on it. */
function ack(mainRoot, rest) {
  const id = rest.find((item) => item.startsWith('T-'));
  if (!id) fail('E_PARENT_MISSING', 'name the node whose agent inbox to acknowledge: /brigade ack T-001', USAGE);
  const node = loadRegistry(mainRoot).get(id);
  if (!node) fail('E_PARENT_MISSING', `node ${id} is not registered`, 'Check the id.');
  const entries = unackedRequests(mainRoot, node.isolation?.agent ?? node.task_id);
  if (entries.length === 0) return `${id}: no unacked requests (nothing to do)`;
  for (const entry of entries) ackInbox(entry, 'human', 'ack', 'via /brigade ack');
  return `${id}: acked ${entries.length} request(s): ${entries.map((entry) => entry.file).join(', ')}`;
}

/** Finish operations that can be proven; leave the rest pending (fail closed). */
function recover(mainRoot) {
  const { recovered, unresolved } = recoverOperations(mainRoot);
  const lines = [];
  for (const entry of recovered) lines.push(`✓ ${entry.op_id} (${entry.kind}): ${entry.action}`);
  for (const entry of unresolved) lines.push(`✗ ${entry.op_id} (${entry.kind}/${entry.phase}): ${entry.reason}`);
  if (lines.length === 0) return 'no unfinished operations.';
  if (unresolved.length > 0) {
    lines.push('', 'unresolved operations stay pending: every new mutation is refused until a human resolves them (E_RECOVERY_REQUIRED). Salvage/abandon is the intended path.');
  }
  return lines.join('\n');
}

/** Human-only board resolution: the only path that may lift someone else's freeze. */
function resolveBoard(mainRoot, rest) {
  const seq = Number(rest[0]);
  if (!Number.isInteger(seq) || seq <= 0) fail('E_BOARD_FROZEN', 'usage: /brigade resolve <seq> [reason]', USAGE);
  const reason = rest.slice(1).join(' ') || 'resolved by human';
  const entry = resolveBoardEntry(mainRoot, seq, 'human', reason, true);
  if (!entry) fail('E_BOARD_FROZEN', `board ${seq} does not exist`, 'Check the sequence with /brigade status or the board files.');
  return `board ${seq} (${entry.topic}) resolved by human: ${reason}`;
}

/** Human-only tier switch (`06` §8): downgrades reduce communication, never the kernel. */
function tier(mainRoot, rest) {
  const policy = loadPolicy(mainRoot);
  const wanted = rest[0];
  if (!wanted) return `tier=${policy.tier ?? 'L2'} obligation=${policy.obligation} changed_by=${policy.changed_by ?? 'default'} (set with /brigade tier L0|L1|L2 [reason])`;
  const value = String(wanted).toUpperCase();
  if (!['L0', 'L1', 'L2'].includes(value)) fail('E_INVALID_PATH', `unknown tier "${wanted}"`, 'Use L0 (registration + guard + merge), L1 (+contract obligation), or L2 (+affinity/handoff).');
  const reason = rest.slice(1).join(' ') || '(no reason given)';
  invalidateGuardCache();
  writeJsonAtomic(brigadePaths(mainRoot).policy, {
    ...policy,
    tier: value,
    changed_by: 'human',
    change_reason: reason,
    updated_at: nowIso(),
  });
  return `tier=${value} (human: ${reason}). full merge / fast publish / durable intent / done stay active at every tier.`;
}

/** Observational M-* snapshot; never changes a rule. */
function metrics(mainRoot) {
  const nodes = loadRegistry(mainRoot);
  const all = [...nodes.values()];
  const ledgers = loadAllAgents(mainRoot);
  const paths = brigadePaths(mainRoot);
  const list = (dir, pred = () => true) => (existsSync(dir) ? readdirSync(dir).filter(pred) : []);
  const broadcasts = list(paths.broadcast, (name) => /^B-\d+\.json$/.test(name));
  const boards = list(paths.board, (name) => /^\d+-.*\.md$/.test(name));
  const inboxDirs = list(paths.inbox);
  let inbox = 0;
  for (const dir of inboxDirs) inbox += list(join(paths.inbox, dir), (name) => name.endsWith('.md')).length;
  let writes = 0;
  for (const file of list(paths.writes, (name) => name.endsWith('.jsonl'))) {
    writes += readFileSync(join(paths.writes, file), 'utf8').split(/\r?\n/).filter(Boolean).length;
  }
  // An inbox ack is the "read + acted" receipt for a request; M-consumed counts
  // it as its own bucket so ack traffic is visible instead of invisible.
  let acked = 0;
  for (const dir of inboxDirs) acked += list(join(paths.inbox, dir), (name) => name.endsWith('.ack.json')).length;
  const states = { delivered: 0, presented: 0, read: 0, resolved: 0 };
  for (const file of list(paths.receipts, (name) => name.endsWith('.jsonl'))) {
    for (const line of readFileSync(join(paths.receipts, file), 'utf8').split(/\r?\n/).filter(Boolean)) {
      try {
        const entry = JSON.parse(line);
        if (entry.state in states) states[entry.state] += 1;
      } catch {
        /* one damaged line */
      }
    }
  }
  const steps = all.filter((node) => node.kind === 'step');
  const done = all.filter((node) => node.status === 'done').length;
  const abandoned = all.filter((node) => node.status === 'abandoned').length;
  const claimed = all.filter((node) => node.assigned_agent?.session_id || node.node_base).length;
  const reused = ledgers.filter((ledger) => (ledger.nodes ?? []).length > 1).length;
  const spawned = ledgers.filter((ledger) => (ledger.nodes ?? []).length === 1).length;
  const lessonHit = steps.filter((node) => (node.lessons_used ?? []).length > 0).length;
  const assessments = all.reduce((sum, node) => sum + (node.assessments ?? []).length, 0);
  const impacts = all.reduce((sum, node) => sum + (node.impacts ?? []).length, 0);
  const approvals = all.filter((node) => node.approval?.by === 'human').length;
  const overrides = all.filter((node) => node.override?.by === 'human').length;
  const grants = all.reduce((sum, node) => sum + (node.temp_grants ?? []).length, 0);
  const ratio = (numerator, denominator) => (denominator > 0 ? `${((numerator / denominator) * 100).toFixed(1)}%` : 'n/a');
  return [
    `tier=${loadPolicy(mainRoot).tier ?? 'L2'} nodes=${all.length} steps=${steps.length}`,
    `M-success(done/(done+abandoned))=${ratio(done, done + abandoned)} (done=${done}, abandoned=${abandoned})`,
    `M-reuse(reuse/spawn)=${reused}/${spawned} = ${ratio(reused, reused + spawned)}`,
    `M-abandon(abandoned/claimed)=${abandoned}/${claimed} = ${ratio(abandoned, claimed)}`,
    `M-noise(comms/node)=${((broadcasts + boards + inbox) / (all.length || 1)).toFixed(2)} (broadcast=${broadcasts.length}, board=${boards.length}, inbox=${inbox})`,
    `M-lesson-hit(steps with lessons)=${lessonHit}/${steps.length} = ${ratio(lessonHit, steps.length)}`,
    `M-impact-ratio(assess+impact / source writes)=${assessments + impacts}/${writes} = ${ratio(assessments + impacts, writes)}`,
    `M-consumed=${states.delivered}/${states.presented}/${states.read}/${acked}/${states.resolved} (delivered/presented/read/acked/resolved)`,
    `M-human(approvals+overrides+grants)=${approvals}+${overrides}+${grants}`,
    `M-rework / M-total-cost / M-wall-clock = unknown (no host telemetry yet)`,
  ].join('\n');
}


/** Preflight, including the non-git case where every tool would refuse. */
/** First wait-for ring over the standing request edges, as `A -> B -> A`. */
function findExistingWaitCycle(edges) {
  const graph = new Map();
  for (const edge of edges) {
    if (!graph.has(edge.from)) graph.set(edge.from, []);
    graph.get(edge.from).push(edge.to);
  }
  const color = new Map();
  const stack = [];
  const visit = (at) => {
    color.set(at, 1);
    stack.push(at);
    for (const next of graph.get(at) ?? []) {
      if (color.get(next) === 1) return [...stack.slice(stack.indexOf(next)), next];
      if (!color.has(next)) {
        const found = visit(next);
        if (found) return found;
      }
    }
    stack.pop();
    color.set(at, 2);
    return undefined;
  };
  for (const at of graph.keys()) {
    if (color.has(at)) continue;
    const found = visit(at);
    if (found) return found;
  }
  return undefined;
}

function doctor(cwd, ctx) {
  const lines = [`cwd=${cwd}`, `plugin=${runtimeLine()}`];
  const inside = gitRaw(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
    lines.push('repo=no  → every brigade tool returns E_NOT_REPO here');
    lines.push('enable: cd <project root>; git init; git add -A; git commit -m init');
    lines.push('then: /brigade doctor  (worktrees live under .worktrees/, metadata under brigade/)');
    return lines.join('\n');
  }
  try {
    const repo = repoContext(cwd);
    lines.push(`repo=yes top=${repo.mainRoot}`);
    lines.push(`mainBranch=${repo.mainBranch} head=${String(headOf(repo.mainRoot)).slice(0, 8)}`);
  } catch (error) {
    lines.push(`repo=yes but ${error.code ?? 'error'}: ${String(error.message ?? error)}`);
    lines.push('fix: check out a branch in the main worktree; detached HEAD cannot sync or publish.');
    return lines.join('\n');
  }
  const gitVersion = gitRaw(cwd, ['--version']).stdout.trim();
  lines.push(`git=${gitVersion}`);
  const worktrees = gitRaw(cwd, ['worktree', 'list', '--porcelain']).stdout.split(/\r?\n/).filter((line) => line.startsWith('worktree ')).length;
  lines.push(`worktrees=${worktrees}`);
  const policy = loadPolicy(cwd);
  lines.push(`tier=${policy.tier ?? 'L2'} obligation=${policy.obligation ?? 'write_before_assess'}`);
  const pending = loadOperations(cwd).filter((op) => op.phase !== 'completed');
  const nodes = loadRegistry(cwd);
  lines.push(`nodes=${nodes.size} unfinishedOperations=${pending.length}`);
  const waitEdges = waitForEdges(cwd);
  if (waitEdges.length > 0) {
    const cycle = findExistingWaitCycle(waitEdges);
    lines.push(`wait-for=${cycle ? `cycle ${cycle.join(' -> ')}` : `${waitEdges.length} open request(s), acyclic`}`);
    if (cycle) lines.push('fix: a human acks one side (/brigade ack <task_id>) or re-plans the blocked nodes; the ring is a deadlock, not slow work.');
  }
  if (pending.length > 0) lines.push(`recover first: /brigade recover  (${pending.map((op) => op.op_id).join(', ')})`);
  const porcelain = gitRaw(cwd, ['status', '--porcelain']).stdout.split(/\r?\n/).filter(Boolean);
  const untracked = porcelain.filter((line) => line.startsWith('??')).length;
  lines.push(`baseline=${porcelain.length > 0 ? `dirty (tracked=${porcelain.length - untracked}, untracked=${untracked})` : 'clean'}`);
  if (porcelain.length > 0) lines.push('prepare: /brigade bootstrap --commit "baseline before brigade"');
  lines.push(`bootstrap_manifest=${existsSync(join(cwd, 'brigade', 'bootstrap.json')) ? 'present' : 'none'}`);
  const memory = ['mnemon', 'memory'].some((name) => {
    try {
      return Boolean(ctx?.get?.(name));
    } catch {
      return false;
    }
  });
  lines.push(`l2a=${memory ? 'scoped recall available' : 'hints only (scoped recall not implemented)'}`);
  lines.push(`verdict=${pending.length === 0 ? 'ready' : 'recovery-required'}`);
  return lines.join('\n');
}

/** Mid-project enablement: make the directory a usable brigade repository. */
function bootstrap(cwd, rest) {
  const commitIndex = rest.indexOf('--commit');
  const message = commitIndex >= 0 ? rest.slice(commitIndex + 1).join(' ') || 'baseline before brigade' : null;
  const lines = ['brigade bootstrap'];
  const inside = gitRaw(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
    const init = gitRaw(cwd, ['init']);
    if (init.code !== 0) return lines.concat([`git init failed: ${init.stderr.trim()}`]).join('\n');
    lines.push('git init: created');
  } else {
    lines.push('git: existing repository');
  }
  const top = gitRaw(cwd, ['rev-parse', '--show-toplevel']).stdout.trim();
  if (!top) return lines.concat(['error: cannot resolve the work-tree root']).join('\n');
  ensureRepoExcludes(top);
  const porcelain = gitRaw(top, ['status', '--porcelain']).stdout.split(/\r?\n/).filter(Boolean);
  const untracked = porcelain.filter((line) => line.startsWith('??')).length;
  lines.push(`root=${top}`);
  lines.push(`pending changes=${porcelain.length} (tracked=${porcelain.length - untracked}, untracked=${untracked})`);
  if (message !== null) {
    gitRaw(top, ['add', '-A']);
    const commit = gitRaw(top, ['commit', '--no-verify', '-m', `[brigade] baseline ${message}`]);
    if (commit.code !== 0) {
      lines.push(`baseline commit failed: ${commit.stderr.trim() || commit.stdout.trim()}`);
      lines.push('hint: set a git identity (git config user.name / user.email) and retry');
    } else {
      const head = gitRaw(top, ['rev-parse', '--short', 'HEAD']).stdout.trim();
      lines.push(`baseline committed: ${head} ([brigade] baseline ${message})`);
    }
  } else if (porcelain.length > 0) {
    lines.push(`next: /brigade bootstrap --commit "baseline before brigade" (or commit these ${porcelain.length} paths yourself)`);
  }
  lines.push('bootstrap manifest (optional): brigade/bootstrap.json { "links": [".venv", "data"], "copies": [".env"] }');
  lines.push('next: /brigade doctor, then brigade_plan');
  return lines.join('\n');
}

function status(mainRoot) {
  const nodes = loadRegistry(mainRoot);
  const counts = {};
  for (const node of nodes.values()) counts[node.status] = (counts[node.status] ?? 0) + 1;
  const pending = loadOperations(mainRoot).filter((op) => op.phase !== 'completed');
  return [
    `tier=${loadPolicy(mainRoot).tier ?? 'L2'}`,
    `nodes=${nodes.size} ${Object.entries(counts).map(([key, value]) => `${key}:${value}`).join(' ') || '(empty)'}`,
    `unfinished operations=${pending.length}`,
    `head=${headOf(mainRoot).slice(0, 8)}`,
  ].join('\n');
}
