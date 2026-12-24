/**
 * `brigade_merge`: the full-flow publish kernel.
 *
 * Verification object == published object: the integration candidate P(M,H) is
 * the exact merge result, every snapshot node's acceptance checks run again on
 * P, and the main branch only ever receives P by fast-forward. Any failure
 * leaves the main tree untouched.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { brigadeError, fail, isWithin, nowIso, opId } from './util.js';
import {
  addBranchWorktree,
  diffNames,
  fastForward,
  gitRaw,
  headOf,
  isAncestor,
  revList,
  revParse,
  removeWorktree,
  sourceClean,
  statusNames,
  commitPaths,
} from './git.js';
import {
  cascadeContainerDone,
  loadAgentLedger,
  loadRegistry,
  saveNode,
} from './store.js';
import { openRework } from './reviews.js';
import {
  approvalProblem,
  closeEvidenceOk,
  ctxFor,
  invalidateRepoContext,
  recordEvidence,
  refreshed,
  runAcceptance,
  sessionOf,
  supersedeEvidence,
  wrap,
} from './toolkit.js';
import { withAgentQueue, withMainBarrier, abortOperation, beginOperation, completeOperation, faultPoint, markOperation } from './coordinator.js';
import { withinDomain } from './tools-work.js';
import { syncAfterPublish } from './ignored.js';
import { loadAutomation } from './automation.js';

const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
};

export function mergeTools({ resolveMainRoot, config }) {
  const timeoutMs = config?.acTimeoutMs ?? 300_000;
  const merge = {
    name: 'brigade_merge',
    description:
      'Publish merging branches (root only): fix H + snapshot, validate deps/approval/evidence/scope, build and verify the integration candidate, fast-forward main, mark done. A failure never touches main.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string', description: 'Any node of the agent; its agent defines the snapshot' },
        agent: { type: 'string', description: 'Logical agent id, when no task_id is given' },
      },
      anyOf: [{ required: ['task_id'] }, { required: ['agent'] }],
    },
    output,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      return wrap(async () => {
        const { mainRoot, mainBranch } = ctxFor(exec);
        const session = sessionOf(exec);
        if (!session.isRoot) {
          fail('E_NOT_CLAIMED', 'brigade_merge is an orchestrator tool', 'The root session publishes; a subagent only closes.');
        }
        const nodes = loadRegistry(mainRoot);
        const anchor = args.task_id ? nodes.get(String(args.task_id)) : undefined;
        if (args.task_id && !anchor) fail('E_PARENT_MISSING', `node ${args.task_id} is not registered`, 'Check the id.');
        const agentId = args.agent ?? anchor?.isolation?.agent;
        const slug = anchor?.isolation?.agent_slug;
        if (!slug && !agentId) {
          const slugs = new Set(
            [...nodes.values()].filter((node) => node.status === 'merging').map((node) => node.isolation?.agent_slug),
          );
          if (slugs.size > 1) {
            fail(
              'E_MERGE_ORDER',
              `several agents have merging nodes (${[...slugs].join(', ')})`,
              'Name the agent (or one of its task_ids) so the snapshot never mixes agents.',
            );
          }
        }
        let snapshot = [...nodes.values()].filter(
          (node) => node.status === 'merging' && (slug ? node.isolation?.agent_slug === slug : agentId ? node.isolation?.agent === agentId : true),
        );
        if (snapshot.length === 0) {
          const merging = [...nodes.values()].filter((node) => node.status === 'merging');
          if (merging.length > 1 && !slug && !agentId) {
            fail(
              'E_MERGE_ORDER',
              `several agents have merging nodes (${[...new Set(merging.map((node) => node.isolation?.agent_slug))].join(', ')})`,
              'Name the agent (or one of its task_ids) so the snapshot never mixes agents.',
            );
          }
          fail('E_NOT_MERGING', `${args.task_id ?? agentId ?? 'the repository'} has no merging nodes`, 'brigade_close (full) first; done only follows a successful merge.');
        }
        snapshot.sort((a, b) => (a.merge?.order ?? 0) - (b.merge?.order ?? 0) || a.task_id.localeCompare(b.task_id));
        const agentSlug = snapshot[0].isolation?.agent_slug;
        if (!agentSlug) fail('E_NOT_MERGING', 'the snapshot has no agent slug', 'Re-claim the node to record isolation.');
        snapshot = snapshot.filter((node) => node.isolation?.agent_slug === agentSlug);
        const branch = snapshot[0].isolation?.branch;
        if (!branch) fail('E_NOT_MERGING', 'the snapshot has no agent branch', 'Re-claim the node to create brigade/agent/<slug>.');
        const ledger = loadAgentLedger(mainRoot, agentSlug);
        const syncCommits = new Set(ledger?.sync_commits ?? []);

        // ① dependencies, approval, current close evidence, scope, reachability.
        for (const node of snapshot) {
          const rework = openRework(mainRoot, node.task_id);
          if (rework) {
            fail(
              'E_REVIEW_REWORK',
              `${node.task_id} has an open rework verdict ${rework.id} (${rework.severity}): ${rework.body || 'no body'}`,
              `Fix the finding, then brigade_post({kind:"review", target_task:"${node.task_id}", verdict:"pass", body:"what was re-checked"}).`,
              { review: rework.id },
            );
          }
          const automation = loadAutomation(mainRoot);
          const approvalCode = approvalProblem(node, config.approvalTtlHours, automation);
          if (approvalCode) {
            fail(
              approvalCode,
              `${node.task_id} cannot publish without a current approval`,
              approvalCode === 'E_AUTOMATION_DENIED' || approvalCode === 'E_AUTOMATION_EXPIRED'
                ? `The automation lease is revoked or expired; a human runs /brigade automate on … or /brigade approve ${node.task_id}.`
                : approvalCode === 'E_APPROVAL_STALE'
                  ? `The approval no longer matches the plan (or is older than ${Number(config.approvalTtlHours) > 0 ? config.approvalTtlHours : 24}h); a human re-runs /brigade approve ${node.task_id}.`
                  : `A human runs /brigade approve ${node.task_id}.`,
            );
          }
          if (node.approval?.by === 'delegate' && automation?.allow_merge !== true) {
            fail(
              'E_AUTOMATION_DENIED',
              `${node.task_id} is inside the automation lease, but the lease does not allow merge (allow_merge=false)`,
              'A human runs /brigade automate on … --merge, or /brigade approve the node.',
            );
          }
          for (const depId of node.depends_on ?? []) {
            const dep = nodes.get(depId);
            if (!dep || dep.status !== 'done') {
              fail('E_DEP_NOT_MERGED', `${node.task_id} depends on ${depId} (${dep?.status ?? 'missing'})`, 'Merge the upstream first; only done releases a dependent.');
            }
          }
          for (const predId of node.serial_after ?? []) {
            const pred = nodes.get(predId);
            const inSnapshot = pred && snapshot.some((item) => item.task_id === predId);
            if (!pred || (pred.status !== 'done' && !inSnapshot)) {
              fail('E_SERIAL_PREDECESSOR', `serial predecessor ${predId} of ${node.task_id} is not done and not in this snapshot`, 'Merge the predecessor in the same snapshot, or wait for done.');
            }
            if (inSnapshot && pred.node_head && !isAncestor(mainRoot, pred.node_head, node.node_base)) {
              fail('E_SERIAL_PREDECESSOR', `${predId}.node_head is not an ancestor of ${node.task_id}.node_base`, 'The predecessor was reset; salvage and reverify.');
            }
          }
          if (!node.node_base || !node.node_head) {
            fail('E_EVIDENCE_MISSING', `${node.task_id} has no node_base/node_head`, 'A full node must be closed (checkpoint) before it can merge.');
          }
          if (!closeEvidenceOk(node, node.node_head)) {
            fail('E_EVIDENCE_MISSING', `${node.task_id} has no current, all-green close evidence for ${String(node.node_head).slice(0, 8)}`, 'Run brigade_close (or mode="reverify") so the evidence matches node_head.');
          }
          const changed = diffNames(mainRoot, node.node_base, node.node_head);
          const outOfScope = changed.filter((path) => !withinDomain(node, path));
          if (outOfScope.length > 0) {
            fail('E_MERGE_OUT_OF_SCOPE', `${node.task_id} writes outside its domain: ${outOfScope.join(', ')}`, 'Correct the node, or obtain a temp grant; the merge never absorbs out-of-domain paths.');
          }
          if (!isAncestor(mainRoot, node.node_head, revParse(mainRoot, branch))) {
            fail('E_MERGE_HEAD_UNREACHABLE', `${node.task_id}.node_head is not reachable from ${branch}`, 'Salvage or reopen the node; an unreachable head must never be marked done.');
          }
        }

        const h = revParse(mainRoot, branch);
        const snapIds = snapshot.map((node) => node.task_id);
        const nodeRanges = snapshot.map((node) => ({ id: node.task_id, base: node.node_base, head: node.node_head }));
        const opKey = opId();
        const integrationPath = join(mainRoot, '.worktrees', '.integration', opKey);
        const integrationBranch = `brigade/integration/${opKey}`;
        let m;
        let p;
        let failure;
        let published = false;
        let op;
        let syncedIgnored = [];

        try {
          await withAgentQueue(mainRoot, agentSlug, async () => {
            op = beginOperation(mainRoot, {
              kind: 'full-integration',
              task_id: snapIds[0],
              agent: agentSlug,
              agent_slug: agentSlug,
              nodes: snapIds,
              h,
              path: integrationPath,
              ref: integrationBranch,
              phase: 'candidate',
            });
            // ④ main barrier: prove a clean base. Root source is never
            // auto-committed and no pre-merge metadata commit is written: the
            // publish adds only the integration merge and one metadata commit.
            m = await withMainBarrier(mainRoot, async () => {
              if (!sourceClean(mainRoot, ['brigade'])) {
                fail('E_MAIN_DIRTY', `main source is dirty: ${statusNames(mainRoot, ['.', ':(exclude)brigade']).join(', ')}`, 'Commit or discard root source; merge never commits it.');
              }
              const base = headOf(mainRoot);
              const unowned = revList(mainRoot, [h, '--not', base]).filter(
                (commit) =>
                  !syncCommits.has(commit) &&
                  !nodeRanges.some((range) => isAncestor(mainRoot, commit, range.head) && !isAncestor(mainRoot, commit, range.base)),
              );
              if (unowned.length > 0) {
                fail(
                  'E_MERGE_UNOWNED_COMMITS',
                  `${unowned.length} commit(s) on ${branch} belong to no snapshot node and no registered sync: ${unowned.map((c) => c.slice(0, 8)).join(', ')}`,
                  'Drop them with a controlled rebase and reverify, or salvage; merging them would smuggle unreviewed work into main.',
                );
              }
              return base;
            }, { ignore: [op.op_id] });
            markOperation(mainRoot, op, 'candidate', { base: m });

            // ⑤ integration candidate P(M,H): always a real two-parent merge.
            addBranchWorktree(mainRoot, integrationPath, m, integrationBranch);
            const merged = gitRaw(integrationPath, ['merge', '--no-ff', h, '--no-edit', '-m', `[brigade] integration of ${snapIds.join(', ')}`]);
            if (merged.code !== 0) {
              const conflicts = gitRaw(integrationPath, ['diff', '--name-only', '--diff-filter=U']).stdout.split(/\r?\n/).filter(Boolean);
              gitRaw(integrationPath, ['merge', '--abort']);
              const attribution = attributeConflicts(nodes, conflicts);
              fail(
                'E_MERGE_CONFLICT',
                `merging ${branch} into ${m.slice(0, 8)} conflicts in: ${conflicts.join(', ') || '(unknown paths)'}`,
                'The main tree is untouched. Resolve by changing the nodes (upstream contract, domain split or root overwrite), then rebuild the candidate.',
                { conflicts, attribution },
              );
            }
            p = headOf(integrationPath);
            const parents = gitRaw(integrationPath, ['rev-list', '--parents', '-n', '1', p]).stdout.trim().split(/\s+/);
            if (parents.length !== 3 || parents[1] !== m || parents[2] !== h) {
              fail('E_RECOVERY_REQUIRED', `the integration commit ${p.slice(0, 8)} is not a two-parent M,H merge`, 'Inspect the Git history; the publish snapshot cannot be proven.');
            }
            markOperation(mainRoot, op, 'candidate-merged', { candidate: p });
            faultPoint('merge-after-candidate');

            // ⑦ re-run every snapshot node's checks ON P.
            const allResults = [];
            for (const node of snapshot) {
              const results = await runAcceptance(node, integrationPath, { phase: 'merge', commit: p, timeoutMs });
              allResults.push({ node, results });
            }
            if (headOf(integrationPath) !== p) {
              fail('E_AC_HEAD_MOVED', 'the integration HEAD moved during acceptance', 'An acceptance command changed the candidate; the evidence is void.');
            }
            if (!sourceClean(integrationPath, ['brigade'])) {
              fail('E_AC_DIRTY', `integration acceptance left source changes: ${statusNames(integrationPath, ['.', ':(exclude)brigade']).join(', ')}`, 'Make tests write only ignored paths.');
            }
            const failed = allResults.flatMap((entry) => entry.results.filter((result) => !result.passed).map((result) => ({ ...result, node: entry.node.task_id })));
            // Record merge evidence on each node either way.
            for (const entry of allResults) {
              const current = loadRegistry(mainRoot).get(entry.node.task_id);
              const evidence = supersedeEvidence(structuredClone(current.evidence ?? []), ['merge']);
              const { evidence: updated } = recordEvidence(mainRoot, { ...current, evidence }, entry.results, { phase: 'merge', commit: p });
              saveNode(mainRoot, { ...current, evidence: updated });
            }
            if (failed.length > 0) {
              failure = {
                code: 'E_INTEGRATION_FAILED',
                message: `integration candidate ${p.slice(0, 8)} failed: ${failed.map((result) => `${result.node}/${result.ac} exit ${result.exit}`).join(', ')}`,
                fix: 'Main is unchanged. Fix the semantic conflict in the contributing nodes, rebuild the candidate and re-run; no node is done on a failed integration.',
                P: p,
              };
              // The candidate ref is retained for diagnosis; the intent is retired
              // because nothing publishable happened and retrying rebuilds anyway.
              abortOperation(mainRoot, op, 'E_INTEGRATION_FAILED', { publish_head: p });
              return;
            }
            markOperation(mainRoot, op, 'prepared', { publish_head: p });
            faultPoint('merge-after-prepared');

            // ⑧ re-acquire the barrier and publish only if nothing moved.
            await withMainBarrier(mainRoot, async () => {
              const moved = headOf(mainRoot) !== m;
              if (moved) {
                fail('E_MAIN_BASE_MOVED', `main moved from ${m.slice(0, 8)} to ${headOf(mainRoot).slice(0, 8)} while the candidate was verified`, 'Rebuild the integration candidate on the new base and re-run every check.');
              }
              if (revParse(mainRoot, branch) !== h) {
                fail('E_AGENT_BUSY', 'the agent branch moved while the candidate was verified', 'Nothing was published; re-run merge on the new H.');
              }
              if (diffNames(mainRoot, m, p).some((path) => path === 'brigade' || path.startsWith('brigade/'))) {
                fail('E_MERGE_OUT_OF_SCOPE', 'the candidate changes brigade/ metadata', 'Metadata is committed separately; a candidate never carries it.');
              }
              const ff = fastForward(mainRoot, p);
              if (ff.code !== 0) {
                fail('E_MAIN_BASE_MOVED', `fast-forward to ${p.slice(0, 8)} refused: ${ff.stderr.trim()}`, 'Rebuild the candidate on the current main.');
              }
              published = true;
              markOperation(mainRoot, op, 'published');
              faultPoint('merge-after-publish');
              for (const node of snapshot) {
                try {
                  const path = join(mainRoot, node.isolation.path);
                  if (existsSync(path)) syncedIgnored = syncedIgnored.concat(syncAfterPublish(mainRoot, path, node.task_id));
                } catch {
                  /* ignored deliverables are best-effort copies */
                }
              }
              const order = ownOrder(mainRoot);
              for (const node of snapshot) {
                const current = loadRegistry(mainRoot).get(node.task_id);
                saveNode(mainRoot, {
                  ...current,
                  status: 'done',
                  merge: { commit: p, merged_at: nowIso(), order, nodes: snapIds, conflicts: [] },
                  assigned_agent: { ...current.assigned_agent, session_id: null, reserved_until: null },
                });
              }
              // Cascade before the metadata commit so the container's auto-done
              // state is part of this commit, not an uncommitted registry edit.
              cascadeContainerDone(mainRoot);
              commitPaths(mainRoot, ['brigade'], `[brigade] merge ${snapIds.join(', ')} → ${p.slice(0, 8)}`);
            }, { ignore: [op.op_id] });
            cleanupIntegration(mainRoot, integrationPath, integrationBranch);
            completeOperation(mainRoot, op);
            invalidateRepoContext();
          });
        } catch (error) {
          if (published) {
            // Main already advanced to P: reporting a bare failure would make the
            // caller re-run merge and see "nothing to merge", losing the fact that
            // the publish happened. Say so; /brigade recover finishes the metadata
            // under the same op_id, idempotently.
            return {
              ok: false,
              code: 'E_PUBLISHED_UNRECORDED',
              message: `main advanced to ${String(p).slice(0, 8)} but recording the result failed: ${String(error?.message ?? error)}`,
              fix: 'Run /brigade recover; the durable intent finishes done/merge metadata without touching main again.',
              P: p,
              M: m,
            };
          }
          // Nothing was published: retire the intent and drop only this op's
          // temporary integration worktree/branch.
          try {
            if (op) abortOperation(mainRoot, op, String(error?.code ?? error?.message ?? error).slice(0, 160));
          } catch {
            /* the intent is still the more useful record */
          }
          cleanupIntegration(mainRoot, integrationPath, integrationBranch);
          throw error;
        }

        if (failure) {
          refreshed(mainRoot);
          return { ...failure, ok: false, code: failure.code };
        }
        refreshed(mainRoot);
        const done = snapIds.map((id) => loadRegistry(mainRoot).get(id)?.status);
        return {
          agent: agentSlug,
          nodes: snapIds,
          H: h,
          M: m,
          P: p,
          status: done,
          note: 'verification object == published object: main received P by fast-forward only.',
          synced_ignored: syncedIgnored,
        };
      }, { label: 'brigade_merge' })(args, exec);
    },
  };

  return [merge];
}

function cleanupIntegration(mainRoot, path, branch) {
  try {
    if (existsSync(path)) removeWorktree(mainRoot, path);
  } catch {
    /* the candidate directory is disposable */
  }
  gitRaw(mainRoot, ['branch', '-D', branch]);
}

function ownOrder(mainRoot) {
  const dir = join(mainRoot, 'brigade', 'registry');
  try {
    const nodes = loadRegistry(mainRoot);
    return [...nodes.values()].filter((node) => node.status === 'done').length + 1;
  } catch {
    return 1;
  }
}

/** Explain a merge conflict against the registry (v3-05 §8). */
function attributeConflicts(nodes, paths) {
  const result = [];
  for (const path of paths) {
    const owners = [...nodes.values()].filter((node) => (node.owned_paths?.write ?? []).some((root) => isWithin(path, root)));
    const contracts = [...nodes.values()].filter((node) => (node.contracts ?? []).some((c) => c.path === path));
    let cause = '计划域划错或未声明依赖';
    if (contracts.length > 0) cause = '上游契约变更';
    if (path === 'brigade' || path.startsWith('brigade/')) cause = '元数据被候选修改（不应发生）';
    result.push({ path, owners: owners.map((node) => node.task_id), contracts: contracts.map((node) => node.task_id), cause });
  }
  return result;
}
