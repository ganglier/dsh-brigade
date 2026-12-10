# Changelog

## 0.15.2

修复两份外部报告（TEST-REPORT / PERF-REPORT 0.15.1）的问题。

- **P0 安全/正确性**
  - 面板审批默认关闭：`panelApproval: true` 才签发 token；默认 GET 不再返回任何可签字凭据，POST 直接 403。GET/POST 都校验真实回环地址（`socket.remoteAddress`），token 用 `timingSafeEqual`，body 上限 64KB，审批必须显式携带 `root`（不再回退“最后活跃仓库”），并走 `withRepoWrite` 协调锁。
  - 审批与计划内容绑定：approval 记录 `plan_hash`，节点内容（写域/验收/依赖/scope…）被改后签名即失效（`E_APPROVAL_STALE`）。
  - 绝对路径指向仓外一律 `E_OUT_OF_DOMAIN`；符号链接检查解析“最近存在祖先”，主树 `realpath` 两侧统一；`Brigade/` 大小写变体也按元数据目录拦；子会话 `cd 主树 && git commit/reset/…` 与 `git -C 主树/（尾斜杠）`、stash/apply 被拒。
  - `checkpoint` 恢复不再把 `merging` 节点降为 `doing`；`full`/`fast` 的“已发布”分支要求快照各节点 commit 确实在主树里（fast 仍复核写域）。
  - plan 重复 `task_id` 抛 `E_ID_CONFLICT` 而不是覆盖已 done 节点；`AC id` 仅允许 `[A-Za-z0-9_-]{1,32}`，judge.file 必须在写域内。
  - close 对 done/merging 节点返回 `E_ALREADY_DONE`/`E_ALREADY_MERGING`；`reverify` 同样受 review rework 约束；`notes_confirm` 只在节点已有 notes 时合法。
  - 协调器重入改为 `AsyncLocalStorage`（按主树，不再按“进程内任意任务”）；空锁 <30s 视为正在创建，不再被抢占。
- **P1**
  - `brigade_query view:node` 不再泄露 `reserve_token`；`memory_scope.l2b` 不接受 `..`；审批对 `merging` 节点可用；`merge()` 无参数且存在多个 merging 分支时返回 `E_MERGE_ORDER`；`full` 发布后也执行 `sync_after_publish`。
  - wait-for 环修复 `Map` 遍历崩溃；`notice` 缺 `to`、`board resolve` 缺 `seq`、未知 `kind` 都返回 `E_INVALID_INPUT`。
  - 锁创建写“持有者”后再判活；registry 读取带 mtime 缓存（`loadRegistry` 支持 `fresh`）；`repoContext` 750ms 缓存 + exclude 只写一次；root 日志改 append。
  - `runShell` 超时杀进程树（Windows `taskkill /t`），输出每流上限 1MB。
  - `compactTool` 不再修改入参定义（副本返回）。
- **测试**：9 套件全绿（smoke 12 / faults 11 / protocol 14 / governance 17 / perf / concurrency 7 / adoption 14 / hardening 17 / ui 14）；新增：计划哈希失效、重复 id、面板默认关闭、真实回环校验路径。

## 0.15.1

- fix: Windows 下 git worktree 输出正斜杠路径，写域 guard 的符号链接越界检查误判（E_OUT_OF_DOMAIN 拒绝所有已存在文件）；比较前先统一分隔符与大小写。

## 0.15.0

- **改名**：`dsh-cowork` → `dsh-brigade`（npm 上 `dsh-cowork` 已被占用）。包名、插件 id、工具前缀 `brigade_*`、命令 `/brigade`、运行时元数据目录 `brigade/`、锁文件 `.brigade.lock`、面板路由 `/brigade/*` 与右栏标签全部同步；`packages/dsh-cowork` 目录更名为 `packages/dsh-brigade`。
- 历史运行时目录 `cowork/` 保留在本地并被 git 忽略，不再被读取；新运行写入 `brigade/`。
- 本地 desktop profile 的依赖、bundles 与 node_modules junction 已迁移到 `dsh-brigade`。

## 0.14.0

- **P0**（对照 `docs/audit/design-vs-impl.md`）：
  - Web 面板与审批路由要求 same-origin + `x-brigade-token` + `application/json`；
    `/brigade/roots` 只回目录数与本机末段名。
  - `/brigade recover` 不再被自己的 pending operation 挡住；新增 `/brigade abandon` 退役卡死节点。
  - 集成/快速发布在 ff 之后记录失败时返回 `E_PUBLISHED_UNRECORDED`（可重入，不再误报 `E_MAIN_BASE_MOVED`）。
  - shell 守卫：引号内的 `>` 不再误判；子会话 `git push` 与指向主树的 `git -C … reset/clean` 被拒（`E_SHELL_FORBIDDEN`）。
  - 未绑定的非根子会话注入说明段（不再空白）。
- **P1**：节点注入按条目降级（brief → impacts → accept 条数），不再 2KB 硬截断；
  面板待批排除 done；`.derived/` 不再入库；plan 持久化 `contracts`；`needs_human` 只列 step；
  `override` 拒绝容器；新增 `/brigade ack <id>`；删除 `collapse` 模式；守卫用 `realpath` 拦 symlink 逃逸。
- **P1 收尾**：F-stall 指纹去掉 notes 计数（写 note 不再清零）；
  plan 以 `max_files` 作声明上限（默认 3、上限 10，超限才拆分）；`M-consumed` 增加 acked 桶。
- **wait-for 环检测**：新 request 会让双方互相等待时拒绝写入（`E_WAIT_CYCLE`），
  双方节点置 `blocked:F-wait-cycle`；`/brigade doctor` 报告现有环。
- **P2**：`IMPLEMENTATION.md` 按代码重写；`docs/v3-*.md` 顶部加历史稿横幅。

## 0.13.1

- Open-source readiness: SECURITY.md, CONTRIBUTING.md, GitHub Actions CI,
  root README/LICENSE, package metadata (repository/bugs/homepage), root
  `.gitignore`, and the audit/design docs under `docs/audit/**` and `docs/design/**`.
- `lib/git.js`: metadata commits use `git add -f` — a repo may gitignore `brigade/`,
  which previously broke the pre-merge metadata commit (`E_GIT_FAILED`).
- Tests: the adoption suite no longer falls back to `process.cwd()` when no agent is
  given, so running the suite inside a Git checkout cannot mask the non-git path.

## 0.13.0

- Web UI panel: the host exposes the panel snapshot on the GUI's own origin
  (`GET /brigade/panel?root=`, `POST /brigade/approve`, `GET /brigade/roots`) and ships
  `lib/client.js`, a right-sidebar tab with a progress bar, node rows, per-step Approve /
  Approve-all buttons and 3s polling. The button and `/brigade approve` share one
  implementation (`lib/approve.js`), so they cannot diverge. Hosts without `webServer`
  degrade to the text panel.
- `package.json`: declares `dsh.client` (web platform, sidebar slots) and exports `./client`.
- Tests: `ui` (11 checks) covers the three routes, 404/400 refusals, approval writes, route
  disposal and the client bundle's tab registration.

## 0.12.0

- Human consent on every step: `brigade_plan` no longer self-approves `fast` nodes. Every step
  is created `planned` with `W_APPROVAL_PENDING` and stays unclaimable until a human runs
  `/brigade approve <id>` (or `--all`). The approval is re-checked at publish and expires after
  `approvalTtlHours` (default 24, `0` disables) with `E_APPROVAL_STALE`; `/brigade approve`
  refreshes ready/doing/blocked steps too, not just planned ones.
- Status panel: `/brigade panel` and `brigade_query({view:"panel"})` render progress, node rows,
  pending/stale approvals, unfinished recovery intents and the exact next command; read-only.
- Injection budget: the session protocol section drops from 3,145 to 1,485 characters; the full
  lifecycle text moves to `brigade_query({view:"help"})`. Tool schemas shrink from 10,052 to
  8,126 characters.
- Tests: `hardening` grows to 12 phases (expired approval, panel, protocol budget); every suite
  updated to the "all steps need a human" model.

## 0.11.1

- Recovery: a checkpoint intent now records `patch_id` (stable `git patch-id` of the staged
  diff) at `beginOperation`. A crash between `commitStaged` and the `publish_head` write used to
  strand the node forever ("no matching commit can be proven"); recovery now also matches by
  patch-id when the strict parent/tree/message identity no longer holds (a rebase/cherry-pick
  rewrites both). Ambiguous matches still stay pending.
- Fast publish: when main advanced past `node_base` and the moved paths are disjoint from the
  candidate's, the kernel rebases the candidate onto the new main, re-runs acceptance on the
  rebased commit, rebinds evidence and publishes — instead of failing `E_MAIN_BASE_MOVED` and
  handing the recovery back to the orchestrator. Overlapping paths still refuse, with the
  overlapping paths named in the message. Rebase + acceptance run outside the main barrier.
- Tests: `faults` adds a crash between commit and intent-record (9 phases); `concurrency` adds
  a disjoint rebase publish and an overlapping refusal (7 phases).

## 0.11.0

- `judge.max_han`: host-side upper bound for a document; a 17,598-character report that
  overshot a 9,000-character brief now fails `E_AC_FAILED` like an undersized one.
- `max_files` (plan node, default 3, 1–10): a revision step may legitimately change report +
  references + checklist + log in one checkpoint; the ceiling is explicit and warned
  (`W_STEP_SIZE_RAISED`), and close still counts the cumulative diff.
- `reuseMinTier` (plugin config, default `medium`): a low-affinity candidate no longer wins a
  default recall; below the threshold the host spawns `dev-<task>`. `affinity.source` reports
  `host-recall` vs `spawn-below-reuseMinTier`.
- Review records accept an optional fixed rubric row (`scores`) and citation tally
  (`citations`) so two reviewers stay comparable; both are validated and stored verbatim.
- Tests: `hardening` grows to 9 phases; schema budget 8,600 → 9,000 chars.

## 0.10.1

- Prompt injection renders a `judge` acceptance item as `judge <file> (≥N 汉字 / ≥M 表格行 …)`
  instead of `AC-1: undefined → undefined`.

## 0.10.0

- Paths: every git call passes `-c core.quotePath=false`; non-ASCII deliverables no longer fail
  `E_MERGE_OUT_OF_SCOPE` (three Chinese-named files were blocked by the octal-escape quoting).
- Reuse loop: `brigade_claim` recomputes affinity at reserve time when no `agent_target` is given,
  selects the host-ranked `reuse` candidate, and returns `affinity.{source,selected,tier,reasons}`.
- Acceptance: an `accept[]` item may be `judge:{file,min_han,min_rows,must_cite,must_contain}`
  instead of a shell command; the host evaluates it on the checkpoint commit and the evidence
  records a real exit code. `E_AC_FAILED` now quotes the failing criterion.
- Rework gate: `brigade_post({kind:"review", target_task, verdict:"rework"|"pass"})` writes an
  append-only verdict under `brigade/reviews/`; an open `rework` makes `brigade_close` and
  `brigade_merge` refuse with `E_REVIEW_REWORK` until a later `pass` supersedes it.
- Guard: `enforceGuard:false` (plugin config) installs no pre-write denial, so a machine-wide
  install no longer blocks non-brigade agents from writing in a Git worktree.
- Tests: new `test/hardening.mjs` covers all five fixes; schema budget raised to 8,600 chars.

## 0.9.0

- Handoff: `brigade_claim({task_id, reserve_only:true, handoff:true})` re-arms a blocked/doing
  node whose owning session the host reports as gone; the worktree, `node_base` and
  `node_head` are preserved and a `handoff` note is written. A live owner is still refused.
- Adoption: `E_NO_NEW_CHANGES` now detects edits stranded in the MAIN working tree inside the
  node's write domain and returns `main_tree_changes` plus the exact diff/apply/restore steps.
  The node injection and protocol now state the worktree-only rule up front.
- Traceability: new `lib/runtime.js` records the actually loaded entry (version, entry path,
  sha256 of entry/package, load time, node/platform); exposed as `runtime` in
  `brigade_query({view:"providers"})` and as `plugin=` in `/brigade doctor`.
- `E_REV_CONFLICT` now returns `current_rev` and explains that evidence/notes advance rev, so
  `expected_rev` can simply be omitted.

## 0.8.1

- Packaging: remove `private`, add LICENSE/CHANGELOG, ship tests with the package.
- Config: implement `rootOnly` and `sharedPaths` (previously documented but ignored).
- Lifecycle: completed/aborted durable intents are archived under `brigade/.derived/operations-done/`
  instead of accumulating in `brigade/operations/`.
- Planning: an L5 sub-step in the fast flow now waits for human approval (`W_LEVEL5_HUMAN`).

## 0.8.0

- Non-Git deliverables: `W_IGNORED_WRITE`, ignored-only `E_NO_NEW_CHANGES` hint, and
  `brigade/bootstrap.json` `sync_after_publish` copy-back.
- Real full-flow closure on the multimodal repository (baseline bootstrap, P(M,H), ff publish).

## 0.7.0

- Mid-project enablement: `/brigade bootstrap [--commit]`, `E_BASELINE_REQUIRED`,
  `brigade/bootstrap.json` `links`/`copies` worktree bootstrap, doctor baseline section.

## 0.6.x

- Prompt injection pinned to the current agent; `/brigade doctor`; non-Git workspace guidance;
  workspace-gated tool registration; schema compaction; lossless-JSON tool results.

## 0.5.0

- Single-writer coverage for every mutation, evidence/reverify queueing, effective cwd,
  relative worktree guard fix, concurrency suite, real Host fast flow.

## 0.1.0 – 0.4.0

- Registry, 8 tools, agent worktrees, guard, evidence/close/merge, three channels,
  fast publish, durable intents and fault-injection recovery, tiers/metrics/F-stall,
  resource locks.
