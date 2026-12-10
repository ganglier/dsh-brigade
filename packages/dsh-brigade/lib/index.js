/**
 * dsh-brigade — the v3 registry-driven collaboration plugin for DeepSeek Harness.
 *
 * One host plugin owns the whole kernel: the eight tools, the synchronous write
 * guard, the three communication channels, per-agent prompt injection and the
 * human-only `/brigade` command. It is anchored on the canonical main worktree of
 * the repository containing the session cwd; `brigade/` has exactly one copy
 * there, and every agent worktree hides it via sparse-checkout.
 *
 * Design constraints, from the spec:
 * - the registry on disk is the only source of truth, no in-memory authority;
 * - a full node is `done` only after `brigade_merge` fast-forwards the verified
 *   integration candidate; a fast node only after its verified candidate is
 *   fast-forwarded; `done` never precedes publication;
 * - the model supplies judgement (a sentence of predicted change, three lines of
 *   understanding); the host computes what can be computed (affected sets, file
 *   counts, evidence, ownership, reachability).
 */
import { repoContext } from './git.js';
import { installGuard } from './guard.js';
import { installInjection } from './inject.js';
import { planTools } from './tools-plan.js';
import { workTools } from './tools-work.js';
import { mergeTools } from './tools-merge.js';
import { postTools } from './tools-post.js';
import { installCommands } from './commands.js';
import { withRepoWrite } from './coordinator.js';
import { cwdFor, setCwdResolver } from './context.js';
import { makeRepoGate } from './gate.js';
import { compactTool } from './compact.js';
import { installPanelRoutes, noteRoot } from './http.js';

export const name = 'brigade';
export const inject = ['tools', 'systemPrompt'];

/** The canonical main worktree for whatever the calling agent is. */
function resolveMainRoot(anything) {
  try {
    const agent = anything?.agent ?? anything;
    const mainRoot = repoContext(cwdFor(agent)).mainRoot;
    noteRoot(mainRoot);
    return mainRoot;
  } catch {
    return undefined;
  }
}

const isRootAgent = (context) => context?.agent?.session?.header?.parentSession === undefined;

/** Orchestrator-only tools: a subagent must not extend the tree or publish. */
const ROOT_ONLY = new Set(['brigade_plan', 'brigade_merge']);

/**
 * Root delegation is the default. A root session may plan and publish, but it
 * must not implement a planned step itself: the observed failure mode was eight
 * planned stages executed entirely by the root, with zero brigade claims. Set
 * `enforceRootDelegation: false` only for an explicitly root-owned task.
 */

export function apply(ctx, config = {}) {
  setCwdResolver((agent) => {
    try {
      return ctx.get('workingDirectory')?.get(agent.session);
    } catch {
      return undefined;
    }
  });
  installGuard(ctx, (exec) => resolveMainRoot(exec), config);
  installInjection(ctx, (agent) => resolveMainRoot(agent));
  installPanelRoutes(ctx, config);

  // Sub-session recovery gate: "is that session still alive?" is a host fact, not
  // a model claim. Unknown fails closed into E_SESSION_RECOVERY_REQUIRED.
  const host = {
    isSessionLive(sessionId) {
      try {
        const agents = ctx.get('agents');
        if (!agents) return false;
        return agents.list().some((agent) => String(agent.id) === String(sessionId));
      } catch {
        return false;
      }
    },
    hasMemory() {
      try {
        return ['mnemon', 'memory'].some((name) => Boolean(ctx.get(name)));
      } catch {
        return false;
      }
    },
  };

  const repoGate = makeRepoGate(resolveMainRoot);
  const rootOnly = config.rootOnly === true;

  const work = workTools({ resolveMainRoot, config });
  const all = [
    ...planTools({ resolveMainRoot, config, host }),
    work.query,
    work.update,
    work.evidence,
    work.close,
    ...mergeTools({ resolveMainRoot, config }),
    ...postTools({ resolveMainRoot }),
  ];

  for (const definition of all) {
    const compacted = compactTool(definition);
    const options = {
      when: (context) => (!rootOnly || isRootAgent(context)) && (!ROOT_ONLY.has(compacted.name) || isRootAgent(context)) && repoGate(context),
    };
    // Every mutating tool goes through the single-writer coordinator, including
    // plan/update/post/evidence. `brigade_query` stays callable concurrently: it
    // only reads the registry and files a derived receipt.
    const registered =
      compacted.name === 'brigade_query'
        ? compacted
        : {
            ...compacted,
            async execute(args, exec) {
              const mainRoot = resolveMainRoot(exec);
              if (!mainRoot) return compacted.execute(args, exec);
              try {
                return await withRepoWrite(mainRoot, () => compacted.execute(args, exec));
              } catch (error) {
                return {
                  ok: false,
                  code: error?.code ?? 'E_INTERNAL',
                  message: String(error?.message ?? error),
                  fix: error?.fix ?? 'The mutation was refused by the single-writer coordinator; retry after the other writer stops.',
                  ...(error?.extra ?? {}),
                };
              }
            },
          };
    ctx.effect(
      () => ctx.tools.register(registered, options),
      `brigade: ${compacted.name}`,
    );
  }

  ctx.inject(['commands'], (commandCtx) => {
    installCommands(commandCtx, resolveMainRoot, config);
  });
}

export default { name, inject, apply };
