/**
 * Every Git call the brigade kernel makes, in one place.
 *
 * Nothing here decides policy: the callers pass a fixed commit (never a
 * mutable branch name where the spec requires a snapshot) and get back exit
 * codes and porcelain text. Git is spawned directly, never through a shell.
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { brigadeError, fail } from './util.js';

const GIT_ENV = {
  ...process.env,
  // Byte-stable porcelain output, in the tool's own language.
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
  LANG: 'C',
};

/**
 * Never let Git octal-escape non-ASCII paths. `core.quotePath=true` (the Git
 * default) turns `review/文献.md` into `"review/\346\226\207..."`, which breaks
 * every path check that compares against a domain prefix — a real merge failed
 * with E_MERGE_OUT_OF_SCOPE on three Chinese-named deliverables. Passing the
 * option on every invocation overrides any user/repo config.
 */
const NO_QUOTE = ['-c', 'core.quotePath=false'];

/** Run git and return `{code, stdout, stderr}` without throwing on failure. */
export function gitRaw(cwd, args, options = {}) {
  const result = spawnSync('git', [...NO_QUOTE, ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: GIT_ENV,
    timeout: options.timeoutMs ?? 120_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) {
    return { code: -1, stdout: '', stderr: String(result.error.message ?? result.error) };
  }
  return { code: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** Run git and require exit code 0. */
export function git(cwd, args, options = {}) {
  const result = gitRaw(cwd, args, options);
  if (result.code !== 0) {
    throw new brigadeError(
      'E_GIT_FAILED',
      `git ${args.join(' ')} failed (${result.code}): ${result.stderr.trim() || result.stdout.trim()}`,
      'Inspect the repository state; the operation did not change the main tree.',
      { args, exit: result.code },
    );
  }
  return result.stdout.trim();
}

/** Whether a directory is inside a Git work tree. */
export function isGitRepo(cwd) {
  return gitRaw(cwd, ['rev-parse', '--is-inside-work-tree']).stdout.trim() === 'true';
}

/** The worktree containing `cwd` (`--show-toplevel`). */
export function topLevel(cwd) {
  const result = gitRaw(cwd, ['rev-parse', '--show-toplevel']);
  if (result.code !== 0) {
    fail(
      'E_NOT_REPO',
      `not inside a Git work tree: ${cwd}`,
      'brigade needs Git for agent worktrees, evidence binding and merge. In the project root run: git init && git add -A && git commit -m init; then /brigade doctor. `.worktrees/` and `.brigade.lock` are excluded automatically, `brigade/` stays tracked.',
    );
  }
  return result.stdout.trim();
}

/** Parsed `git worktree list --porcelain`. */
export function worktreeList(cwd) {
  const out = gitRaw(cwd, ['worktree', 'list', '--porcelain']).stdout;
  const entries = [];
  let current = undefined;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { path: line.slice('worktree '.length).trim(), head: undefined, branch: undefined, detached: false };
    } else if (current && line.startsWith('HEAD ')) {
      current.head = line.slice(5).trim();
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice(7).trim();
    } else if (current && line === 'detached') {
      current.detached = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

/**
 * The canonical main worktree: `git worktree list` prints it first, and that is
 * the only tree that carries `brigade/`. Never use the session cwd when it is an
 * agent worktree.
 */
export function mainRootOf(cwd) {
  const top = topLevel(cwd);
  const entries = worktreeList(top);
  const first = entries[0]?.path;
  if (!first) fail('E_NOT_REPO', 'Git reported no worktree', 'Repair the repository and retry.');
  return first;
}

/** The branch the main worktree is on; detached is refused, never guessed. */
export function mainBranchOf(mainRoot) {
  const result = gitRaw(mainRoot, ['symbolic-ref', '--short', 'HEAD']);
  const branch = result.stdout.trim();
  if (result.code !== 0 || branch === '') {
    fail(
      'E_MAIN_DETACHED',
      'the main worktree HEAD is detached, so there is no <main-branch> to sync or publish onto',
      'Check out a branch in the main worktree, then retry. The tool does not guess "main".',
    );
  }
  return branch;
}

/** Global repository context used by almost every tool. */
export function repoContext(cwd) {
  const sessionTop = topLevel(cwd);
  const mainRoot = mainRootOf(cwd);
  const entries = worktreeList(cwd);
  const mainEntry = entries.find((entry) => entry.path === mainRoot) ?? entries[0];
  return { sessionTop, mainRoot, mainBranch: mainBranchOf(mainRoot), branch: mainEntry?.branch, head: mainEntry?.head };
}

export const revParse = (cwd, ref) => git(cwd, ['rev-parse', ref]);
export function tryRevParse(cwd, ref) {
  const result = gitRaw(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return result.code === 0 ? result.stdout.trim() : undefined;
}
export const isAncestor = (cwd, ancestor, descendant) =>
  gitRaw(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]).code === 0;

export const revList = (cwd, args) => git(cwd, ['rev-list', ...args]).split(/\r?\n/).filter(Boolean);

/** `git status --porcelain` names, optionally limited to a pathspec. */
export function statusNames(cwd, pathspec = []) {
  const out = git(cwd, ['status', '--porcelain', '--untracked-files=all', '--', ...pathspec]);
  return out
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      let path = line.slice(3).trim();
      if (path.includes(' -> ')) path = path.split(' -> ').pop();
      return path.replace(/^"|"$/g, '');
    });
}

/** Working tree clean, ignoring the metadata directory the main tree owns. */
export function sourceClean(cwd, exclude = ['brigade']) {
  const pathspec = exclude.length > 0 ? ['.', ...exclude.map((dir) => `:(exclude)${dir}`)] : ['.'];
  return statusNames(cwd, pathspec).length === 0;
}

/** `git diff --name-only A B` (commit ranges only). */
export function diffNames(cwd, from, to) {
  return git(cwd, ['diff', '--name-only', from, to]).split(/\r?\n/).filter(Boolean);
}

/**
 * Stable patch-id of a diff. A checkpoint rewritten by `git rebase` or
 * `cherry-pick` changes its parent and its tree, but not the patch itself, so
 * this is the only identity that survives a rewrite. `git patch-id` strips the
 * `index` lines, which is exactly why a re-created tree still matches.
 */
function patchIdOfText(text) {
  if (!String(text).trim()) return undefined;
  const result = spawnSync('git', ['patch-id', '--stable'], {
    encoding: 'utf8',
    windowsHide: true,
    env: GIT_ENV,
    input: text,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) return undefined;
  const [id] = String(result.stdout ?? '').trim().split(/\s+/);
  return id || undefined;
}

/** Patch-id of the diff between two commits (or a commit and a tree). */
export function patchIdBetween(cwd, from, to) {
  const diff = gitRaw(cwd, ['diff', '--no-color', '--no-ext-diff', from, to]);
  if (diff.code !== 0) return undefined;
  return patchIdOfText(diff.stdout);
}

/** Patch-id of one commit's own (first-parent) diff. */
export function patchIdOfCommit(cwd, commit) {
  const diff = gitRaw(cwd, ['diff-tree', '-p', '--no-color', '--no-ext-diff', '--no-commit-id', '--root', commit]);
  if (diff.code !== 0) return undefined;
  return patchIdOfText(diff.stdout);
}

/** Name list of the staged tree against a commit, the cumulative baseline. */
export function stagedDiffNames(cwd, base) {
  return git(cwd, ['diff', '--cached', '--name-only', base]).split(/\r?\n/).filter(Boolean);
}

/** Full binary patch text of the staged tree against a commit. */
export function stagedPatch(cwd, base) {
  return gitRaw(cwd, ['diff', '--cached', '--binary', base]).stdout;
}

export function addAll(cwd) {
  git(cwd, ['add', '-A', '--', '.']);
}

export function headOf(cwd) {
  return revParse(cwd, 'HEAD');
}

export function treeOf(cwd) {
  return git(cwd, ['write-tree']);
}

/** Commit everything staged; refuses an empty commit. */
export function commitStaged(cwd, message) {
  git(cwd, ['commit', '--no-verify', '-m', message]);
  return headOf(cwd);
}

/** `[brigade-root]` commits the main tree's source changes before a publish. */
export function commitAllMain(cwd, message) {
  addAll(cwd);
  if (sourceClean(cwd, ['brigade']) && gitRaw(cwd, ['diff', '--cached', '--quiet']).code === 0) return undefined;
  git(cwd, ['commit', '--no-verify', '-m', message]);
  return headOf(cwd);
}

/** Commit ONLY source in the main tree; `brigade/` metadata stays dirty. */
export function commitSourceMain(cwd, message) {
  git(cwd, ['add', '-A', '--', '.', ':(exclude)brigade']);
  if (gitRaw(cwd, ['diff', '--cached', '--quiet']).code === 0) return undefined;
  git(cwd, ['commit', '--no-verify', '-m', message]);
  return headOf(cwd);
}

/** Commit only metadata paths (never source); `-f` because a repo may gitignore `brigade/`. */
export function commitPaths(cwd, paths, message) {
  // `.derived/` is a rebuildable projection (panel/TREE receipts), not a ledger;
  // committing it every close bloated diffs and recorded the same fact twice.
  git(cwd, ['add', '-f', '--', ...paths, ':(exclude)brigade/.derived']);
  const staged = gitRaw(cwd, ['diff', '--cached', '--quiet']).code !== 0;
  if (!staged) return undefined;
  git(cwd, ['commit', '--no-verify', '-m', message]);
  return headOf(cwd);
}

/** No MERGE_HEAD / rebase / cherry-pick in flight. */
export function hasGitTransaction(cwd) {
  const dir = git(cwd, ['rev-parse', '--git-dir']);
  const absolute = dir.startsWith('/') || /^[A-Za-z]:/.test(dir) ? dir : join(cwd, dir);
  return ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG'].some((name) =>
    existsSync(join(absolute, name)),
  ) || existsSync(join(absolute, 'rebase-merge')) || existsSync(join(absolute, 'rebase-apply'));
}

/** Branch currently checked out at a worktree; empty for detached or unreadable HEAD. */
export function checkedOutBranch(worktree) {
  const result = gitRaw(worktree, ['branch', '--show-current']);
  return result.code === 0 ? result.stdout.trim() : '';
}

/** Best-effort sparse checkout that hides `brigade/` from an agent worktree. */
function hideMetadata(worktree) {
  const result = gitRaw(worktree, ['sparse-checkout', 'set', '--no-cone', '/*', '!/brigade/']);
  return result.code === 0;
}

/**
 * Per-repository bootstrap manifest: `brigade/bootstrap.json` with
 * `{ "links": ["data", ".venv"], "copies": [".env", "config/local"] }`.
 * A mid-project repository usually needs more than node_modules and .env; the
 * manifest is how it tells the host what an isolated worktree must inherit.
 */
function readBootstrapManifest(mainRoot) {
  try {
    const config = JSON.parse(readFileSync(join(mainRoot, 'brigade', 'bootstrap.json'), 'utf8'));
    return {
      links: Array.isArray(config.links) ? config.links.filter((item) => typeof item === 'string') : [],
      copies: Array.isArray(config.copies) ? config.copies.filter((item) => typeof item === 'string') : [],
    };
  } catch {
    return { links: [], copies: [] };
  }
}

/**
 * Junction dirs and copy files/dirs so acceptance commands can run.
 * `node_modules` and the common Python virtualenv directories are inherited by
 * default; the manifest adds project-specific paths. Re-running is safe and is
 * also how an existing worktree picks up dependencies installed after creation.
 */
export function bootstrapWorktree(worktree, mainRoot) {
  const manifest = readBootstrapManifest(mainRoot);
  for (const rel of new Set(['node_modules', '.venv', 'venv', ...manifest.links])) {
    const source = join(mainRoot, rel);
    const target = join(worktree, rel);
    if (!existsSync(source) || existsSync(target)) continue;
    try {
      // stat (not lstat) follows a virtualenv or node_modules that is itself a
      // junction in the main tree; the new worktree link points at the same dir.
      if (statSync(source).isDirectory()) {
        mkdirSync(join(target, '..'), { recursive: true });
        symlinkSync(source, target, 'junction');
      } else {
        copyFileSync(source, target);
      }
    } catch {
      /* a missing bootstrap is reported by the AC itself, not by us */
    }
  }
  for (const rel of new Set(['.env', '.env.local', ...manifest.copies])) {
    const source = join(mainRoot, rel);
    const target = join(worktree, rel);
    if (!existsSync(source) || existsSync(target)) continue;
    try {
      mkdirSync(join(target, '..'), { recursive: true });
      if (statSync(source).isDirectory()) cpSync(source, target, { recursive: true });
      else copyFileSync(source, target);
    } catch {
      /* same */
    }
  }
}

/** Is this repo-relative path ignored by .gitignore? */
export function isIgnored(cwd, rel) {
  return gitRaw(cwd, ['check-ignore', '-q', '--', rel]).code === 0;
}

/** Ensure `.worktrees/`, `.brigade.lock` and bootstrap files stay untracked. */
export function ensureRepoExcludes(mainRoot) {
  const result = gitRaw(mainRoot, ['rev-parse', '--git-path', 'info/exclude']);
  const file = result.stdout.trim();
  if (!file) return;
  const absolute = file.startsWith('/') || /^[A-Za-z]:/.test(file) ? file : join(mainRoot, file);
  let current = '';
  try {
    current = readFileSync(absolute, 'utf8');
  } catch {
    current = '';
  }
  const needed = ['.worktrees/', '.brigade.lock', 'brigade/operations/', 'brigade/.derived/'];
  const missing = needed.filter((line) => !current.split(/\r?\n/).includes(line));
  if (missing.length === 0) return;
  mkdirSync(join(absolute, '..'), { recursive: true });
  appendFileSync(absolute, `${current.endsWith('\n') || current === '' ? '' : '\n'}${missing.join('\n')}\n`);
}

/** Create a retained agent worktree at `path` from `base`. */
export function addDetachedWorktree(mainRoot, path, base) {
  mkdirSync(join(path, '..'), { recursive: true });
  git(mainRoot, ['worktree', 'add', '--detach', path, base]);
  hideMetadata(path);
  bootstrapWorktree(path, mainRoot);
  return path;
}

/** Create a temporary worktree on a new branch. */
export function addBranchWorktree(mainRoot, path, base, branch) {
  mkdirSync(join(path, '..'), { recursive: true });
  git(mainRoot, ['worktree', 'add', '-b', branch, path, base]);
  hideMetadata(path);
  bootstrapWorktree(path, mainRoot);
  return path;
}

/** Remove a worktree; a missing directory is already clean. */
export function removeWorktree(mainRoot, path) {
  if (!existsSync(path)) return;
  gitRaw(mainRoot, ['worktree', 'remove', '--force', path]);
  gitRaw(mainRoot, ['worktree', 'prune']);
}

/** Hard reset plus a NON-`-x` clean (ignored files such as `.env` survive). */
export function resetAndClean(cwd, base) {
  git(cwd, ['reset', '--hard', base]);
  git(cwd, ['clean', '-fd']);
}

/** `git merge --ff-only <ref>` in the main tree. */
export function fastForward(cwd, ref) {
  return gitRaw(cwd, ['merge', '--ff-only', ref]);
}

/** Run one acceptance command through the platform shell. */
export function runShell(command, cwd, timeoutMs = 300_000) {
  const CAP = 1_000_000; // 1MB of captured output per stream, then stop appending
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      env: process.env,
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const append = (current, chunk) => {
      if (current.length >= CAP) return current;
      return current + String(chunk).slice(0, CAP - current.length);
    };
    const killTree = () => {
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
        else process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killTree();
      resolve({ exit: -1, stdout, stderr: `${stderr}\n[brigade] acceptance command timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = append(stderr, chunk);
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exit: -1, stdout, stderr: `${stderr}${String(error.message)}` });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exit: code ?? -1, stdout, stderr });
    });
  });
}
