/**
 * Crash recovery for the durable intents in `brigade/operations/`.
 *
 * The rule this module follows: an intent proves *what* was attempted and
 * *which* commits/worktrees belong to it; it never proves success. So every
 * "finish" path below first re-derives the identity from Git and from the
 * registry — parents, tree, message, evidence, ancestry — and anything it cannot
 * prove is left pending, which keeps every new mutation refused
 * (`E_RECOVERY_REQUIRED`) instead of guessing.
 *
 * Automatic rebase of unowned commits is deliberately NOT here: that case stays
 * `E_MERGE_UNOWNED_COMMITS` and is resolved by a human with salvage.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { brigadeError, isWithin, nowIso } from './util.js';
import {
  commitPaths,
  diffNames,
  fastForward,
  gitRaw,
  hasGitTransaction,
  headOf,
  isAncestor,
  mainBranchOf,
  patchIdOfCommit,
  removeWorktree,
  revList,
  revParse,
  tryRevParse,
} from './git.js';
import {
  cascadeContainerDone,
  loadAgentLedger,
  loadOperations,
  loadRegistry,
  saveAgentLedger,
  saveNode,
} from './store.js';
import { abortOperation, completeOperation } from './coordinator.js';
import { closeEvidenceOk } from './toolkit.js';
import { withinDomain } from './tools-work.js';

/** Current, all-green merge evidence for an integration candidate P. */
function mergeEvidenceOk(node, p) {
  const current = (node.evidence ?? []).filter(
    (item) => item.phase === 'merge' && item.status !== 'superseded' && item.commit === p,
  );
  const green = current.filter((item) => item.passed).map((item) => item.ac);
  return current.length > 0 && (node.accept ?? []).every((ac) => green.includes(ac.id));
}

function parentsOf(cwd, commit) {
  return gitRaw(cwd, ['rev-list', '--parents', '-n', '1', commit]).stdout.trim().split(/\s+/).filter(Boolean);
}

function subjectOf(cwd, commit) {
  return gitRaw(cwd, ['log', '-1', '--format=%s', commit]).stdout.trim();
}

function treeOfCommit(cwd, commit) {
  return gitRaw(cwd, ['rev-parse', `${commit}^{tree}`]).stdout.trim();
}

function branchHead(mainRoot, ref) {
  return tryRevParse(mainRoot, ref);
}

/**
 * Prove which commit a checkpoint intent produced.
 *
 * The strict identity (parent, tree, message, ancestry) is checked first. If the
 * commit was rewritten by a rebase or cherry-pick, parent and tree change but
 * the patch does not, so the `patch_id` recorded at intent time is the fallback:
 * exactly one commit on the recorded ref, with the recorded message, may match.
 * Anything ambiguous stays unproven so the intent keeps blocking mutations.
 */
function proveCheckpoint(mainRoot, op) {
  const named = op.publish_head ? tryRevParse(mainRoot, op.publish_head) : undefined;
  if (named) {
    const parents = parentsOf(mainRoot, named);
    const identityOk =
      parents.length === 2 &&
      parents[1] === op.pre_head &&
      treeOfCommit(mainRoot, named) === op.expected_tree &&
      subjectOf(mainRoot, named) === op.message;
    const refHead = op.ref ? tryRevParse(mainRoot, op.ref) : undefined;
    if (identityOk) {
      if (op.ref && refHead && !isAncestor(mainRoot, named, refHead)) {
        return { error: `checkpoint commit is not on ${op.ref}` };
      }
      return { commit: named, matched_by: 'identity' };
    }
  }
  if (op.patch_id) {
    const ref = op.ref ?? op.path;
    const head = ref ? tryRevParse(mainRoot, ref) : undefined;
    if (head) {
      const mainHead = tryRevParse(mainRoot, mainBranchOf(mainRoot));
      const range = mainHead ? [head, '--not', mainHead] : [head];
      const matches = revList(mainRoot, range).filter(
        (candidate) =>
          subjectOf(mainRoot, candidate) === op.message && patchIdOfCommit(mainRoot, candidate) === op.patch_id,
      );
      if (matches.length === 1) return { commit: matches[0], matched_by: 'patch-id' };
      if (matches.length > 1) return { error: `${matches.length} commits on ${ref} share patch-id ${op.patch_id}; refusing to guess` };
    }
  }
  if (named) {
    return { error: 'the checkpoint commit does not match the recorded pre_head/tree/message; refusing to adopt it' };
  }
  return {};
}

/** Finish a fast publish that is (or becomes) provable. */
function finishFast(mainRoot, op, node) {
  const f = op.publish_head;
  const done = saveNode(mainRoot, {
    ...node,
    status: 'done',
    merge: { commit: f, merged_at: nowIso(), flow: 'fast' },
    assigned_agent: { ...node.assigned_agent, session_id: null, reserved_until: null },
  });
  commitPaths(mainRoot, ['brigade'], `[brigade] recovery: fast publish ${node.task_id}`);
  const worktree = node.isolation?.path ? join(mainRoot, node.isolation.path) : undefined;
  if (worktree && existsSync(worktree)) removeWorktree(mainRoot, worktree);
  if (node.isolation?.branch) gitRaw(mainRoot, ['branch', '-D', node.isolation.branch]);
  completeOperation(mainRoot, op);
  cascadeContainerDone(mainRoot);
  return { op_id: op.op_id, kind: op.kind, action: 'marked done (identity + evidence + ancestry verified)', node: done.task_id };
}

/** Finish a full merge whose candidate P is proven and reachable. */
function finishMerge(mainRoot, op, nodes, p, { publishedBefore }) {
  if (!publishedBefore) {
    const ff = fastForward(mainRoot, p);
    if (ff.code !== 0) {
      throw new brigadeError('E_RECOVERY_REQUIRED', `fast-forward to proven candidate ${p.slice(0, 8)} failed: ${ff.stderr.trim()}`, 'The main branch moved; rebuild the integration candidate instead of forcing the old one.');
    }
  }
  const order = [...nodes.values()].filter((node) => node.status === 'done').length + 1;
  for (const id of op.nodes ?? []) {
    const node = nodes.get(id);
    if (!node || node.status === 'done') continue;
    saveNode(mainRoot, {
      ...node,
      status: 'done',
      merge: { commit: p, merged_at: nowIso(), order, nodes: op.nodes, conflicts: [] },
      assigned_agent: { ...node.assigned_agent, session_id: null, reserved_until: null },
    });
  }
  commitPaths(mainRoot, ['brigade'], `[brigade] recovery: merge ${(op.nodes ?? []).join(', ')} → ${p.slice(0, 8)}`);
  cleanupIntegration(mainRoot, op);
  completeOperation(mainRoot, op);
  cascadeContainerDone(mainRoot);
  return { op_id: op.op_id, kind: op.kind, action: publishedBefore ? 'published before crash; done/merge state re-applied' : 'prepared candidate fast-forwarded and done', nodes: op.nodes, P: p };
}

function cleanupIntegration(mainRoot, op) {
  if (op.path && existsSync(join(mainRoot, op.path))) {
    try {
      removeWorktree(mainRoot, join(mainRoot, op.path));
    } catch {
      /* disposable */
    }
  }
  if (op.ref) gitRaw(mainRoot, ['branch', '-D', op.ref]);
}

/**
 * Recover every unfinished intent it can prove; leave the rest pending.
 * @returns {{recovered: object[], unresolved: object[]}}
 */
export function recoverOperations(mainRoot) {
  const ops = loadOperations(mainRoot).filter((op) => op.phase !== 'completed');
  const recovered = [];
  const unresolved = [];
  const note = (entry) => recovered.push(entry);
  const stuck = (op, reason) => unresolved.push({ op_id: op.op_id, kind: op.kind, phase: op.phase, reason });

  for (const op of ops) {
    const nodes = loadRegistry(mainRoot);
    const node = op.task_id ? nodes.get(op.task_id) : undefined;
    try {
      switch (op.kind) {
        case 'full-claim': {
          const worktree = op.path ? join(mainRoot, op.path) : undefined;
          if (!worktree || !existsSync(worktree)) {
            if (op.task_id && (branchHead(mainRoot, op.ref) !== undefined)) {
              stuck(op, `worktree ${op.path} is gone but ${op.ref} still exists; clean the orphan branch by hand`);
            } else {
              abortOperation(mainRoot, op, 'no worktree was created');
              note({ op_id: op.op_id, kind: op.kind, action: 'nothing was created; intent retired' });
            }
            break;
          }
          const onBranch = gitRaw(worktree, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim();
          if (op.ref && onBranch && onBranch !== op.ref) {
            stuck(op, `worktree ${op.path} is on ${onBranch}, not the registered ${op.ref}`);
            break;
          }
          completeOperation(mainRoot, op);
          note({ op_id: op.op_id, kind: op.kind, action: 'worktree exists as registered; intent completed (claim can be retried)' });
          break;
        }
        case 'claim-sync': {
          if (!node) {
            stuck(op, `node ${op.task_id} is gone`);
            break;
          }
          const worktree = op.path ? join(mainRoot, op.path) : undefined;
          if (!worktree || !existsSync(worktree)) {
            stuck(op, `worktree ${op.path} is missing`);
            break;
          }
          if (hasGitTransaction(worktree)) {
            const inMerge = existsSync(join(worktree, '.git', 'MERGE_HEAD')) || gitRaw(worktree, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']).code === 0;
            if (!inMerge) {
              stuck(op, 'the worktree has a Git transaction that this operation did not start');
              break;
            }
            gitRaw(worktree, ['merge', '--abort']);
            abortOperation(mainRoot, op, 'sync merge aborted during recovery');
            note({ op_id: op.op_id, kind: op.kind, action: 'aborted this operation\'s own claim-sync merge; re-claim' });
            break;
          }
          const head = headOf(worktree);
          if (head === op.base) {
            abortOperation(mainRoot, op, 'no sync commit was created');
            note({ op_id: op.op_id, kind: op.kind, action: 'no merge happened; intent retired' });
            break;
          }
          const parents = parentsOf(worktree, head);
          const subject = subjectOf(worktree, head);
          const isOwnSync = parents.length === 3 && parents[1] === op.base && /^\[brigade-sync\] /.test(subject);
          if (!isOwnSync) {
            stuck(op, `HEAD ${head.slice(0, 8)} is not a [brigade-sync] merge of ${String(op.base).slice(0, 8)}`);
            break;
          }
          const slug = op.agent_slug ?? node.isolation?.agent_slug;
          const ledger = loadAgentLedger(mainRoot, slug);
          if (ledger) {
            saveAgentLedger(mainRoot, slug, { ...ledger, sync_commits: [...new Set([...(ledger.sync_commits ?? []), parents[0]])] });
          }
          if (!node.node_base) {
            saveNode(mainRoot, { ...node, node_base: head, isolation: { ...(node.isolation ?? {}), path: op.path } });
          }
          completeOperation(mainRoot, op);
          note({ op_id: op.op_id, kind: op.kind, action: `registered sync commit ${parents[0].slice(0, 8)}; node_base=${head.slice(0, 8)}` });
          break;
        }
        case 'fast-claim': {
          const worktree = op.path ? join(mainRoot, op.path) : undefined;
          const refHead = branchHead(mainRoot, op.ref);
          if ((!worktree || !existsSync(worktree)) && refHead === undefined) {
            abortOperation(mainRoot, op, 'nothing was created');
            note({ op_id: op.op_id, kind: op.kind, action: 'no candidate worktree/ref; intent retired' });
            break;
          }
          if (!worktree || !existsSync(worktree)) {
            stuck(op, `candidate ref ${op.ref} exists without its worktree`);
            break;
          }
          const head = headOf(worktree);
          if (head !== op.base) {
            stuck(op, `candidate HEAD ${head.slice(0, 8)} is not the recorded base ${String(op.base).slice(0, 8)}`);
            break;
          }
          completeOperation(mainRoot, op);
          note({ op_id: op.op_id, kind: op.kind, action: 'candidate worktree matches its base; intent completed (claim can be retried)' });
          break;
        }
        case 'checkpoint': {
          if (!node) {
            stuck(op, `node ${op.task_id} is gone`);
            break;
          }
          const proven = proveCheckpoint(mainRoot, op);
          if (proven.error) {
            stuck(op, proven.error);
            break;
          }
          if (proven.commit) {
            if (node.node_head && node.node_head !== proven.commit) {
              stuck(op, `node_head already recorded as ${String(node.node_head).slice(0, 8)}`);
              break;
            }
            saveNode(mainRoot, { ...node, node_head: proven.commit, status: node.status === 'merging' ? 'merging' : 'doing' });
            completeOperation(mainRoot, op, { recovered: true, matched_by: proven.matched_by });
            note({
              op_id: op.op_id,
              kind: op.kind,
              action: `node_head=${proven.commit.slice(0, 8)} (matched by ${proven.matched_by}); the node still needs brigade_close({mode:"reverify"})`,
              node: node.task_id,
            });
            break;
          }
          // No commit matched the intent: only safe when HEAD never moved.
          const worktree = node.isolation?.path ? join(mainRoot, node.isolation.path) : undefined;
          const head = worktree && existsSync(worktree) ? headOf(worktree) : undefined;
          if (head === op.pre_head) {
            abortOperation(mainRoot, op, 'no commit was created');
            note({ op_id: op.op_id, kind: op.kind, action: 'no commit happened; intent retired' });
          } else {
            stuck(op, 'a checkpoint was attempted but no commit matches its parent/tree/message/patch-id');
          }
          break;
        }
        case 'full-integration': {
          const p = op.publish_head ?? op.candidate;
          if (op.phase === 'candidate' || op.phase === 'candidate-merged') {
            // The candidate was never accepted: nothing publishable happened, so
            // only this operation's temporary worktree/ref is removed.
            cleanupIntegration(mainRoot, op);
            abortOperation(mainRoot, op, 'candidate was not verified');
            note({ op_id: op.op_id, kind: op.kind, action: `candidate phase (${op.phase}); temporary integration worktree/ref removed, main untouched` });
            break;
          }
          if (!p || !tryRevParse(mainRoot, p)) {
            cleanupIntegration(mainRoot, op);
            abortOperation(mainRoot, op, 'no verified candidate');
            note({ op_id: op.op_id, kind: op.kind, action: 'no candidate commit was verified; temporary integration worktree/ref removed' });
            break;
          }
          const parents = parentsOf(mainRoot, p);
          if (parents.length !== 3 || parents[1] !== op.base || parents[2] !== op.h) {
            stuck(op, `candidate ${p.slice(0, 8)} is not the recorded two-parent M,H merge`);
            break;
          }
          const snapshotOk = (op.nodes ?? []).every((id) => {
            const entry = nodes.get(id);
            return entry && mergeEvidenceOk(entry, p);
          });
          if (!snapshotOk) {
            stuck(op, `candidate ${p.slice(0, 8)} exists but not every snapshot node has current, all-green merge evidence for it`);
            break;
          }
          const publishedBefore = isAncestor(mainRoot, p, headOf(mainRoot));
          if (publishedBefore) {
            // Main already contains P: the node commits ride along, but only if
            // every snapshot node's commit is really inside main too.
            const hLanded = (op.nodes ?? []).every((id) => {
              const entry = nodes.get(id);
              return !entry || !entry.node_head || isAncestor(mainRoot, entry.node_head, headOf(mainRoot));
            });
            if (!hLanded) {
              stuck(op, `main contains ${p.slice(0, 8)} but not every snapshot node's commits — investigate before recording`);
              break;
            }
            note(finishMerge(mainRoot, op, nodes, p, { publishedBefore: true }));
            break;
          }
          if (op.phase === 'published') {
            stuck(op, `phase says published but ${p.slice(0, 8)} is not an ancestor of main`);
            break;
          }
          if (headOf(mainRoot) !== op.base) {
            stuck(op, `main moved from ${String(op.base).slice(0, 8)} to ${headOf(mainRoot).slice(0, 8)}; the prepared candidate is stale`);
            break;
          }
          note(finishMerge(mainRoot, op, nodes, p, { publishedBefore: false }));
          break;
        }
        case 'fast-publish': {
          if (!node) {
            stuck(op, `node ${op.task_id} is gone`);
            break;
          }
          const f = op.publish_head;
          const base = op.base;
          if (!f || node.node_head !== f || node.node_base !== base) {
            stuck(op, 'the recorded candidate/base no longer match the node');
            break;
          }
          if (!closeEvidenceOk(node, f)) {
            stuck(op, `node ${node.task_id} has no current all-green close evidence for ${f.slice(0, 8)}`);
            break;
          }
          const outOfScope = diffNames(mainRoot, base, f).filter((path) => !withinDomain(node, path));
          if (outOfScope.length > 0) {
            stuck(op, `candidate writes outside the domain: ${outOfScope.join(', ')}`);
            break;
          }
          if (isAncestor(mainRoot, f, headOf(mainRoot))) {
            note(finishFast(mainRoot, op, node));
            break;
          }
          if (headOf(mainRoot) !== base) {
            stuck(op, `main moved from ${String(base).slice(0, 8)} to ${headOf(mainRoot).slice(0, 8)}; the candidate must be rebased and reverified`);
            break;
          }
          note(finishFast(mainRoot, op, node));
          break;
        }
        default:
          stuck(op, `unknown operation kind "${op.kind}"`);
      }
    } catch (error) {
      if (error instanceof brigadeError && error.code === 'E_RECOVERY_REQUIRED') {
        stuck(op, error.message);
      } else {
        stuck(op, `recovery failed unexpectedly: ${String(error?.message ?? error)}`);
      }
    }
  }
  return { recovered, unresolved };
}
