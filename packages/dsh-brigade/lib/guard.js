/**
 * L1 write guard: the synchronous, order-independent denial the spec asks for.
 *
 * It sees tool calls only — never the inside of a shell — which is why the
 * checkpoint commit and the merge/close range checks remain the backstop. What
 * it can see, it refuses before the write happens, and every refusal names the
 * code, the fix and the three exits (`resolved[]`).
 */
import { appendFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { brigadeError, isbrigadePath, isWithin, localDay, normalizeRel, nowIso, parentOf } from './util.js';
import { activeWorkflowFor, brigadePaths, isOccupying, loadPolicy, loadRegistry, saveNode } from './store.js';
import { computeAffected, freezeFor, receiptsCover, writeBroadcast } from './comms.js';
import { mainBusy } from './coordinator.js';
import { cwdFor } from './context.js';

/** Tool names that carry a single target path. */
const PATH_TOOLS = new Set(['write', 'edit', 'multi_edit', 'apply_patch', 'create_file', 'replace_in_file', 'notebook_edit']);
const SHELL_TOOLS = new Set(['pwsh', 'powershell', 'bash', 'sh', 'shell', 'terminal']);

/** Extra shared contract roots from plugin config (`sharedPaths`). */
let extraSharedRoots = [];
export function setSharedRoots(roots) {
  extraSharedRoots = Array.isArray(roots) ? roots.map(normalizeRel).filter(Boolean) : [];
}

/** The three exits every refusal must name (v3-05 §5). */
export function exitsFor(mainRoot, node) {
  const domain = (node?.owned_paths?.write ?? []).join(', ') || '(none declared)';
  return [
    `stay inside your own write domain: ${domain}`,
    `ask the owner of the path for a handoff, or open a node that owns it`,
    `ask a human for a temporary grant (brigade_post({kind:"grant_request"}))`,
  ];
}

function denied(code, message, fix, extra = {}) {
  const error = new brigadeError(code, message, fix, extra);
  return `brigade guard: [${error.code}] ${message}\nfix: ${fix}${extra.resolved ? `\nresolved: ${extra.resolved.join(' | ')}` : ''}`;
}

/** Session facts the guard needs, read from the runtime instead of the model. */
export function agentFacts(exec) {
  const agent = exec?.agent;
  const header = agent?.session?.header;
  const cwd = cwdFor(agent);
  const sessionId = String(agent?.id ?? '');
  const parentSession = header?.parentSession;
  return { cwd, sessionId, isRoot: parentSession === undefined, parentSession };
}

/** Registry reads for the guard, cached briefly because the guard is sync. */
const cache = new Map();
function cachedNodes(mainRoot) {
  const key = mainRoot.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 750) return hit.nodes;
  const nodes = loadRegistry(mainRoot);
  cache.set(key, { at: Date.now(), nodes });
  return nodes;
}
export function invalidateGuardCache() {
  cache.clear();
}

/** The node a session is bound to; an active node outranks a merging one. */
export function bindingOf(nodes, sessionId) {
  if (!sessionId) return undefined;
  const matches = [];
  for (const node of nodes.values()) {
    if (node.assigned_agent?.session_id === sessionId) matches.push(node);
  }
  if (matches.length <= 1) return matches[0];
  const rank = { doing: 0, blocked: 1, merging: 2 };
  return matches.sort(
    (a, b) => (rank[a.status] ?? 3) - (rank[b.status] ?? 3) || String(b.updated_at).localeCompare(String(a.updated_at)),
  )[0];
}

/** The raw path a PATH tool names, even when it is absolute. */
export function rawTargetOf(exec) {
  const args = exec?.arguments ?? {};
  const raw = args.file_path ?? args.path ?? args.file ?? args.target;
  return typeof raw === 'string' ? raw : undefined;
}

/** Resolve an existing path; resolve the nearest existing ancestor for new files. */
function canonicalPath(value) {
  try {
    return realpathSync.native(value).replace(/\\/g, '/').toLowerCase();
  } catch {
    return String(value).replace(/\\/g, '/').toLowerCase();
  }
}

function insideReal(value, root) {
  return value === canonicalPath(root) || value.startsWith(`${canonicalPath(root)}/`);
}

/** Repo-relative target of a tool call, stripped of an agent worktree prefix. */
export function targetPathOf(exec, mainRoot, worktreePath) {
  const args = exec?.arguments ?? {};
  let raw = args.file_path ?? args.path ?? args.file ?? args.target;
  if (typeof raw !== 'string') return undefined;
  let value = raw.replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(value) || value.startsWith('/')) {
    const norm = value.toLowerCase();
    const base = String(worktreePath ?? '').replace(/\\/g, '/').toLowerCase();
    const main = String(mainRoot).replace(/\\/g, '/').toLowerCase();
    if (base && norm.startsWith(`${base}/`)) value = value.slice(worktreePath.replace(/\\/g, '/').length + 1);
    else if (norm.startsWith(`${main}/`)) value = value.slice(mainRoot.replace(/\\/g, '/').length + 1);
    else return undefined;
  }
  return normalizeRel(value);
}

/** R1–R4: the paths where a write needs an assessment first. */
export function sensitivityOf(mainRoot, path, nodes, selfTaskId) {
  const hits = [];
  for (const node of nodes.values()) {
    if (node.task_id === selfTaskId) continue;
    if (!isOccupying(node)) continue;
    if ((node.owned_paths?.read_only ?? []).some((root) => isWithin(path, root))) {
      hits.push({ rule: 'R1', reason: `${node.task_id} declares this path read_only` });
    }
    if ((node.owned_paths?.shared ?? []).some((root) => isWithin(path, root))) {
      hits.push({ rule: 'R1', reason: `${node.task_id} declares this path shared` });
    }
  }
  const sharedRoots = ['docs/contracts', 'src/shared', 'migrations', ...extraSharedRoots];
  if (sharedRoots.some((root) => isWithin(path, root))) hits.push({ rule: 'R2', reason: 'shared contract space' });
  const parent = parentOf(path);
  if (parent) {
    for (const node of nodes.values()) {
      if (node.task_id === selfTaskId || !isOccupying(node)) continue;
      if ((node.owned_paths?.write ?? []).some((root) => parentOf(root) === parent)) {
        hits.push({ rule: 'R3', reason: `${node.task_id} works in the same parent directory` });
      }
    }
  }
  if (/\.proto$/i.test(path) || /(^|\/)schema[^/]*$/i.test(path) || isWithin(path, 'migrations')) {
    hits.push({ rule: 'R4', reason: 'contract or migration file' });
  }
  const seen = new Set();
  return hits.filter((hit) => {
    const key = `${hit.rule}:${hit.reason}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Does an assessment on `node` cover this path? (shared by guard and close.) */
export function assessmentCovers(node, path) {
  return (node?.assessments ?? []).some((assessment) =>
    (assessment.paths ?? []).some((declared) => isWithin(path, declared)),
  );
}

/** Candidate repo paths named by a shell command (best effort, by design). */
export function shellWriteTargets(command) {
  const text = String(command);
  // A `>` inside a quoted program (node -e "a => a", PowerShell -Command "...")
  // is code, not a redirection. Strip quoted runs before the redirect test, but
  // keep the raw text for the cmdlet names, which may themselves be quoted.
  const unquoted = text.replace(/'(?:[^']|'')*'|"(?:[^"\\]|\\.)*"/g, ' ');
  const looksLikeWrite =
    /(^|\s)(Set-Content|Add-Content|Out-File|New-Item|Copy-Item|Move-Item|Remove-Item|Rename-Item|robocopy|tar|tee|sed\s+-i|dd|rm|mv|cp)\b/.test(text) ||
    /(^|[^>])>{1,2}(?!&)/.test(unquoted) ||
    /\bgit\s+(checkout|restore|apply)\b/.test(text);
  if (!looksLikeWrite) return [];
  const targets = new Set();
  const quoted = /['"]([^'"]{1,200})['"]/g;
  let match;
  while ((match = quoted.exec(text)) !== null) {
    const candidate = normalizeRel(match[1]);
    if (candidate) targets.add(candidate);
  }
  const bare = /(?:>|>>|Set-Content|Out-File|tee|New-Item|Copy-Item|Move-Item|-Destination|apply)\s*([^\s|;&<>"']{1,200})/gi;
  while ((match = bare.exec(text)) !== null) {
    const candidate = normalizeRel(match[1]);
    if (candidate) targets.add(candidate);
  }
  // cp/mv/rm/sed -i name their targets as bare words, not after a known cmdlet
  // (TEST P0-7). Best-effort: skip flags, take the last non-flag argument for
  // cp/mv/sed and every argument for rm.
  const wordy = /(^|[;&|]\s*)(cp|mv|rm|sed\s+-i|install)\s+([^\n;|&]+)/gi;
  while ((match = wordy.exec(text)) !== null) {
    const command = match[2].toLowerCase().replace(/\s+/g, ' ');
    const words = match[3].split(/\s+/).filter((w) => w !== '' && !w.startsWith('-') && !/[|;&]/.test(w));
    const picked = command === 'rm' ? words : words.slice(-1);
    for (const word of picked) {
      const candidate = normalizeRel(word);
      if (candidate) targets.add(candidate);
    }
  }
  return [...targets];
}

/** A child may not publish or rewrite the orchestrator's main tree through a shell. */
export function childShellDenial(text, mainRoot) {
  const norm = String(text).replace(/\\/g, '/');
  if (/\bgit\s+push\b/i.test(norm)) {
    return {
      code: 'E_SHELL_FORBIDDEN',
      message: 'a child never pushes; publication is the orchestrator\'s brigade_merge',
      fix: 'Commit in your worktree, then brigade_close and let the orchestrator merge. If a push is truly required, a human runs it.',
    };
  }
  const main = String(mainRoot).replace(/\\/g, '/').replace(/\/+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const againstMain = new RegExp(
    `git\\s+-C\\s+["']?${main}/?["']?\\s+(push|reset|checkout|merge|rebase|clean|commit|add|rm|mv|stash|apply)\\b`,
    'i',
  );
  // `cd <main> && git commit` was the obvious bypass left open (TEST P0-7).
  const cdThenMain = new RegExp(`(^|[;&|]\\s*)cd\\s+["']?${main}/?["']?\\s*(&&|;|\\|)`, 'i');
  const gitWrite = /\bgit\s+(reset|checkout|merge|rebase|clean|commit|add|rm|mv|stash|apply)\b/i;
  if (againstMain.test(norm) || (cdThenMain.test(norm) && gitWrite.test(norm))) {
    return {
      code: 'E_SHELL_FORBIDDEN',
      message: 'a child may not rewrite or commit the main working tree',
      fix: 'Work only in your agent worktree; the orchestrator owns main. Read files from main if you must, without writing.',
    };
  }
  return undefined;
}

function recordWrite(mainRoot, node, tool, paths, summary) {
  const pathsObj = brigadePaths(mainRoot);
  mkdirSync(pathsObj.writes, { recursive: true });
  appendFileSync(
    join(pathsObj.writes, `${node.task_id}.jsonl`),
    `${JSON.stringify({ at: nowIso(), tool, paths, summary })}\n`,
  );
}

function recordRootLog(mainRoot, tool, paths, summary, sessionId) {
  const pathsObj = brigadePaths(mainRoot);
  mkdirSync(pathsObj.rootLog, { recursive: true });
  appendFileSync(
    join(pathsObj.rootLog, `${localDay()}.jsonl`),
    `${JSON.stringify({ at: nowIso(), tool, paths, diff_stat: paths.length, summary, session: sessionId })}\n`,
  );
}

/** Root writes that land in an occupying node's domain notify, but never block. */
function notifyRootOverlap(mainRoot, nodes, paths, sessionId) {
  const affected = [];
  for (const node of nodes.values()) {
    if (!isOccupying(node)) continue;
    if ((node.owned_paths?.write ?? []).some((root) => paths.some((path) => isWithin(path, root)))) {
      affected.push({ task_id: node.task_id, title: node.title, action_required: '根 agent 正在写你的写域，确认是否被覆盖' });
    }
  }
  if (affected.length === 0) return;
  writeBroadcast(mainRoot, {
    origin_task: 'root',
    origin_agent: 'root',
    paths,
    predicted_change: `root 写入了占用节点写域：${paths.join(', ')}`,
    affected,
    auto: true,
  });
}

/**
 * Evaluate one tool call. Returns a denial string, or undefined to let it run.
 * Pure with respect to the call: the only side effects are the audit records.
 */
export function evaluateWrite(exec, options = {}) {
  const facts = agentFacts(exec);
  const { mainRoot } = options;
  if (!mainRoot) return undefined;
  const name = String(exec?.name ?? '');
  const nodes = cachedNodes(mainRoot);
  const node = bindingOf(nodes, facts.sessionId);
  const scope = activeWorkflowFor(nodes, facts);
  const worktree = node?.isolation?.path ? join(mainRoot, node.isolation.path) : undefined;

  // 1. Not a write: allowed.
  let targets = [];
  if (PATH_TOOLS.has(name)) {
    const rawTarget = rawTargetOf(exec);
    const rawPath = targetPathOf(exec, mainRoot, worktree);
    if (!rawPath) {
      // An absolute path outside the repo is NOT "not a write" — it is a write
      // outside the tree the guard can reason about. Fail closed (TEST P0-7).
      if (rawTarget && isAbsolute(rawTarget)) {
        return denied(
          'E_OUT_OF_DOMAIN',
          `target ${rawTarget} is outside the repository`,
          'Write inside the repo or your worktree; an absolute path outside it is out of domain.',
          { resolved: exitsFor(mainRoot, node) },
        );
      }
      return undefined;
    }
    // A session started in the repository root may name its own worktree
    // relatively (`.worktrees/<slug>/src/x`); strip that registered prefix so the
    // logical domain check sees `src/x`. Any OTHER worktree stays outside.
    let path = rawPath;
    const isolationRel = String(node?.isolation?.path ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (isolationRel && (path === isolationRel || path.startsWith(`${isolationRel}/`))) {
      path = path.slice(isolationRel.length + 1);
    }
    targets = [path];
  } else if (SHELL_TOOLS.has(name)) {
    const command = exec?.arguments?.command;
    if (typeof command !== 'string' || command === '') return undefined;
    if (!facts.isRoot && (node || scope.steps.length > 0)) {
      const denial = childShellDenial(command, mainRoot);
      if (denial) return denied(denial.code, denial.message, denial.fix, { resolved: exitsFor(mainRoot, node) });
    }
    targets = shellWriteTargets(command);
    if (targets.length === 0) return undefined;
  } else {
    return undefined;
  }

  // 2. A symlink must not smuggle a write outside the session's tree. For a file
  // that does not exist yet, resolve the nearest existing ancestor: a symlinked
  // DIRECTORY plus a new file was previously treated as "new file → allowed".
  for (const path of targets) {
    if (isAbsolute(path)) continue;
    const abs = join(facts.cwd ?? mainRoot, path);
    let probe = abs;
    const tail = [];
    while (!existsSync(probe)) {
      const next = dirname(probe);
      if (next === probe) break;
      tail.unshift(basename(probe));
      probe = next;
    }
    const real = tail.length === 0 ? canonicalPath(probe) : [canonicalPath(probe), ...tail].join('/');
    const inside =
      insideReal(real, mainRoot) || (worktree && insideReal(real, worktree));
    if (!inside) {
      return denied(
        'E_OUT_OF_DOMAIN',
        `target ${path} resolves outside the repo through a symlink (${real})`,
        'Write the real path inside your worktree; a symlink escape is out of domain.',
        { resolved: exitsFor(mainRoot, node) },
      );
    }
  }

  // 3. `brigade/` belongs to the tools, root included.
  for (const path of targets) {
    if (isbrigadePath(path)) {
      return denied(
        'E_READONLY',
        `brigade/ is written only through brigade_* tools (${path})`,
        'Use brigade_plan / brigade_post / brigade_update / brigade_close; _memory.md and docs/ are rendered by tools.',
        { resolved: exitsFor(mainRoot, node) },
      );
    }
  }

  // 4. An effective freeze blocks everybody, root included.
  for (const path of targets) {
    const freeze = freezeFor(mainRoot, path);
    if (freeze) {
      return denied(
        'E_BOARD_FROZEN',
        `board ${freeze.seq} (${freeze.topic}) is frozen for ${path}`,
        'The original publisher or a human must resolve it; a model may not lift its own freeze.',
      );
    }
  }

  // 5. A non-root agent with no bound node has nothing to write inside — but
  // only while it is a child of a running brigade root. Other sessions in the
  // same repository (the old all-repo binding gate) keep their own workflow.
  if (!facts.isRoot && !node) {
    if (scope.steps.length === 0) return undefined;
    return denied(
      'E_NOT_CLAIMED',
      `session ${facts.sessionId || '(unknown)'} is not bound to a node`,
      'Call brigade_claim (with the reserve_token from the orchestrator) before writing.',
      { resolved: ['ask the orchestrator for brigade_claim(reserve_only)'] },
    );
  }

  // 6. Root is the orchestrator: it may write outside planned work, but a ready
  // or planned executable step must be delegated. Without this gate the observed
  // long task planned eight stages and then implemented them in the root session,
  // so no subagent ever claimed a node.
  if (facts.isRoot) {
    // A root with no active step of its own is another session's workflow:
    // no root log, barrier wait, or sensitivity bookkeeping on its writes.
    if (scope.steps.length === 0) return undefined;
    if (options.config?.enforceRootDelegation !== false) {
      const pending = scope.steps.filter((candidate) =>
        (candidate.owned_paths?.write ?? []).some((root) => targets.some((path) => isWithin(path, root))),
      );
      if (pending.length > 0) {
        return denied(
          'E_DELEGATE_REQUIRED',
          `root is implementing ${pending.map((candidate) => candidate.task_id).join(', ')} directly; a planned step must be delegated`,
          `brigade_claim({task_id:"${pending[0].task_id}", reserve_only:true}) then spawn a subagent; reuse affinity.selected_session_id when returned. Set enforceRootDelegation:false only for an explicit root-owned task.`,
          { nodes: pending.map((candidate) => candidate.task_id) },
        );
      }
    }
    if (mainBusy()) {
      return denied('E_MERGE_BUSY', 'the main barrier is held by a merge or fast publish', 'Retry after the publish finishes.');
    }
    recordRootLog(mainRoot, name, targets, `${targets.length} path(s)`, facts.sessionId);
    notifyRootOverlap(mainRoot, nodes, targets, facts.sessionId);
    for (const path of targets) {
      const hits = sensitivityOf(mainRoot, path, nodes, 'root');
      if (hits.length > 0) {
        // Host-side obligation for the root agent: record the assessment itself.
        const registryRoot = [...nodes.values()].find((n) => n.task_id === 'root');
        const affected = computeAffected(nodes, [path], 'root');
        if (registryRoot) {
          const next = {
            ...registryRoot,
            assessments: [
              ...(registryRoot.assessments ?? []),
              {
                id: `A-root-${Date.now()}`,
                phase: 'prewrite',
                paths: [path],
                predicted_change: 'root 写入敏感路径（宿主代记）',
                affected,
                auto: true,
                at: nowIso(),
              },
            ],
          };
          saveNode(mainRoot, next);
          nodes.set(next.task_id, next);
          writeBroadcast(mainRoot, {
            origin_task: 'root',
            origin_agent: 'root',
            paths: [path],
            predicted_change: `root 写入敏感路径（宿主代记）: ${hits.map((hit) => hit.rule).join(',')}`,
            affected,
            auto: true,
          });
        }
      }
    }
    return undefined;
  }

  // 6. Domain boundary (`isWithin`, never a bare startsWith).
  const write = node.owned_paths?.write ?? [];
  for (const path of targets) {
    const inDomain = write.some((root) => isWithin(path, root));
    if (inDomain) continue;
    const granted = (node.temp_grants ?? []).some(
      (grant) =>
        new Date(grant.expires_at).getTime() > Date.now() && (grant.paths ?? []).some((root) => isWithin(path, root)),
    );
    if (granted) continue;
    return denied(
      'E_OUT_OF_DOMAIN',
      `${path} is outside ${node.task_id}'s write domain`,
      'There are three exits; pick one instead of widening the domain silently.',
      { resolved: exitsFor(mainRoot, node) },
    );
  }

  // 7. Sensitive paths need a prior assessment and a covering read receipt.
  //    The policy tier decides how much of the obligation layer is active
  //    (`06` §8): L0 registration only, L1 contract hard-block, L2 all R1–R4.
  const tier = loadPolicy(mainRoot).tier ?? 'L2';
  const obligationActive = (hits) => {
    if (tier === 'L0') return false;
    if (tier === 'L1') return hits.some((hit) => hit.rule === 'R2' || hit.rule === 'R4');
    return hits.length > 0;
  };
  const readOnlyAndContracts = [
    ...(node.owned_paths?.read_only ?? []),
    ...(node.contracts ?? []).map((contract) => contract.path).filter(Boolean),
  ];
  for (const path of targets) {
    const hits = sensitivityOf(mainRoot, path, nodes, node.task_id);
    // A node's own `shared` area always carries the impact obligation (02 §5.3).
    const ownShared = (node.owned_paths?.shared ?? []).some((root) => isWithin(path, root));
    if (ownShared) hits.push({ rule: 'R2', reason: 'path is in this node\'s own shared area' });
    if (!obligationActive(hits)) continue;
    if (!assessmentCovers(node, path)) {
      return denied(
        'E_ASSESSMENT_REQUIRED',
        `${path} is sensitive (${hits.map((hit) => hit.rule).join(',')}): ${hits[0].reason}`,
        'Call brigade_post({kind:"assess", paths:[...], predicted_change:"one sentence"}) before writing.',
        { resolved: exitsFor(mainRoot, node) },
      );
    }
    if (readOnlyAndContracts.length > 0 && receiptsCover(mainRoot, facts.sessionId, readOnlyAndContracts).length === 0) {
      return denied(
        'E_RECEIPT_REQUIRED',
        'the assessment must cite a tree receipt covering read_only/contracts',
        'Call brigade_query({view:"node", task_id, receipt:true}) first, then pass its id in receipts[].',
      );
    }
  }

  // 8. Allowed: leave the audit trail.
  recordWrite(mainRoot, node, name, targets, `${targets.length} path(s)`);
  return undefined;
}

/** Register the guard with the tool registry. */
export function installGuard(ctx, resolveMainRoot, config = {}) {
  setSharedRoots(config.sharedPaths);
  // `enforceGuard:false` turns the write guard off for this deployment. The
  // checkpoint/merge backstops still run; only the pre-write denial is skipped.
  // Needed when the plugin is installed machine-wide but a non-brigade workflow
  // must keep writing in a Git worktree (a real baseline run was blocked).
  if (config.enforceGuard === false) return;
  ctx.effect(
    () =>
      ctx.tools.guard((exec) => {
        const mainRoot = resolveMainRoot(exec);
        if (!mainRoot) return undefined;
        try {
          return evaluateWrite(exec, { mainRoot, config });
        } catch (error) {
          // A guard must never throw into the tool pipeline.
          return `brigade guard: internal error while checking ${exec?.name}: ${String(error?.message ?? error)}`;
        }
      }),
    'brigade: write-domain guard',
  );
}
