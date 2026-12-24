# Changelog

## 0.19.0

针对「交接与跨子代理沟通成本高、效果弱」的机制修正：交接信息改由注册表投影，不再依赖子代理自行读取 worktree 里的 `_memory.md`；跨节点请求改为可闭环的 request/ack。

- **交接摘要来自注册表**：新增 `lib/handoff.js`，从节点字段、notes、证据与 `branches/<slug>/docs/` 生成 `[goal]/[last]/[note]/[ev]/[docs]`；`brigade_close(summary)` 持久化 `last_summary`；bind 的 `context_spec.handoff`、系统注入与 `_memory.md` 共用这份摘要，`context_spec` 不再携带重复的 `injection` / `brief.lines`。
- **请求可闭环**：`brigade_post({kind:"request", to:"T-…"})` 接受 task_id 或 agent id，写入接收方未确认 inbox；`brigade_query({view:"unread"})` 返回 `ack` 路径并默认只给每类 5 条、body 截 600；`brigade_post({kind:"ack", inbox:"<rel>"})` 只允许收件方确认自己的条目，确认后 close 的 `E_INBOX_UNACKED` 才解除。
- **降低工具返回体积**：`brigade_*` 工具结果改为紧凑 JSON；unread 结构改为紧凑摘要 + `remaining`；schema 同步补入 request/ack 字段后，8 个工具 parameters 8,707 → 6,974 字符，完整定义 10,687 → 8,954。
- **注入与预算**：紧凑协议 1,798 字符（预算 ≤1,800），全文 5,480 字符按需经 `help` 获取；节点注入按 `[goal]/[last]/[note]/[ev]/[docs]/[inbox]/[board]/[impact]/[accept]` 条目降级。
- **测试**：新增 `test/handoff.mjs`（6 项）；`hardening` 断言 close 持久化 summary；`npm test` 11 个套件全部通过。

## 0.18.1

- **worktree 分支复用防错**：已有 `.worktrees/<slug>` 的分支与节点 `isolation.branch` 不一致时，reserve 与 bind 返回 `E_WORKTREE_BRANCH_MISMATCH`，不切换、不覆盖旧 checkout；`test/hardening.mjs` 增加回归（27 阶段）。
- **文档归档与口径更新**：旧设计稿、审计报告、未实现设计和旧打包产物移入仓库根 `historyresource/`；活跃文档更新版本号、schema 实测、已知边界、完整模块/测试清单，并移除指向旧 `docs/` 的失效引用。

## 0.18.0

对 `~/.dsh` 全部 841 个会话做 dsh-brigade 实际使用审计（85 个直接会话、823 次插件调用）后修复。

- **guard 不再影响同仓其它任务**：plan 把当前 root 的 `root_session_id` 写进 step，handoff 时转给新 root；guard 只拦截绑定节点、该 root 的未绑定子会话与委派门，无活跃 step 的 root 与同仓其他 root 树不受影响。旧节点缺该字段时保持全仓行为。审计中 67 个会话共 154 次 guard 拒绝，其中 15 个会话自身从未调用过插件工具，却被 `E_NOT_CLAIMED` 拦住。
- **提示注入按活跃 run 收缩**：无活跃 step 的 root 只注入 171 字符的可用提示；非 Git 不再注入；未绑定子会话段只给本 run 的子会话；绑定节点块不变。历史 262 个会话出现过协议/绑定注入，而真正调用过工具的只有 85 个。紧凑协议 1,786 字符，全文 4,997 字符。
- **中文理解门可用**：`not_do` 的 token 重叠改为包含汉字 bigram，不再因为只有 ASCII 分词把中文改写判成“没有引用边界”；逐字复述仍然拒绝。审计里 39 次 `E_UNDERSTANDING_AMBIGUOUS` 有 31 次是中文改写没有 ASCII token 重叠。
- **board refs 修复**：旧文件里的 `refs:` 空值/单个字符串/逗号列表一律归一化为数组，新条目写成数组；freeze 真正生效，close 不再因 `refs.some` 抛 `E_INTERNAL`。真实会话 T-314 曾因此连续失败三次。
- **notes 错误码与 schema**：缺 `one_line` 返回 `E_INVALID_INPUT`，不再是 `E_AC_UNDECIDABLE`；update schema 里补了 note 形状说明。
- **测试**：adoption 15 阶段（无活动提示 / 活跃 root 树 / 非 Git 不注入）、hardening 26 阶段（guard 作用域、board 列表与 freeze、中文理解门）；其余套件见 README。

## 0.17.1

继续处理 2026-12-15 效率评估报告暴露的剩余摩擦。

- **容器不再索要 read_only**：`read_only` / `read_only_none_reason` 只约束会执行的 step；容器不执行，声明写域即可。目标会话 T-310 因容器缺该理由连续失败；step 缺只读面仍返回 `E_INVALID_PATH`。
- **复用链路可续会话**：亲和候选带该 agent 最近一次绑定的 `session_id`；reserve 返回 `affinity.selected_session_id`，next 直接说明是续用旧子代理还是新建。compact/full 协议与 README 不再示例传 `agent_target`，仅在明确固定 agent 时传。目标会话 9 个成功 claim 全部显式传了 `agent_target`，子代理也全部新建——该参数会跳过宿主召回；是否真有可复用候选仍取决于 ledger 与亲和门槛。
- **审批拒绝提示租约**：`E_APPROVAL_REQUIRED` 的 fix 同时给出 `/brigade automate on --hours N [--merge]`，不再只给 `/brigade approve`。
- **注入预算**：compact 协议 1,786 字符（预算 ≤1,800），full 协议 4,898 字符。
- **测试**：hardening 21 阶段（新增容器无 read_only、step 仍要求、session_id 续用断言）；automation 7 阶段增加修复提示断言。

## 0.17.0

按 2026-12-15 两份实操报告继续压缩上下文成本与 Git 噪音。

- **查询默认 compact**：`brigade_query({view:"tree"|"node"})` 默认省略历史明细：node 去掉 notes / evidence / assessments / impacts / lessons / affinity，tree 去掉写域；任务定义（scope、accept、owned_paths 等）保留。需要完整节点与分支 memory 时传 `compact:false`。
- **reserve 不重复返回简报**：`brigade_claim({reserve_only:true})` 不再返回 `context_spec`（子代理 bind 时仍收到完整简报），仅在显式 `include_context:true` 时附回；`context_spec` 同时去掉与 node 重复的 guard / accept 顶层字段。
- **回传纪律**：协议、节点注入、未绑定段与 reserve 的 next 统一要求最终报告 ≤6 行（node | status | artifacts | risks），长文写文件只回路径，不发中间消息；写被 guard 拒绝时只回错误码与目标路径，不把被拒内容贴回。这是宿主 splice 到根上下文的来源。本轮 review-api 子代理回报 3 行，Host splice relay 921 + settled notice 197 = 1,118 字符；未绑定写入探针触发 `E_NOT_CLAIMED` 时正文 132 字符（relay 191 + notice 197 = 388），未贴回 payload。目标会话基线 56 条 agent-message/settled 中位数 235、P90 4,705、最大 27,279 字符，4 条 >7,000 的拒绝消息均为整份粘贴（两个样本无对照实验）。
- **full 发布压缩提交**：不再自动提交根会话源码，根树 dirty 直接 `E_MAIN_DIRTY`；同时删除合并前的元数据提交，一次 full merge 只新增 integration 与发布元数据两个首父提交（连同分支 checkpoint 共 3 个可达提交）；fast 保持 2 个首父提交。
- **真实会话回放**：session-5cb18a2b 中 10 次 `view:node` 查询按新 compact 视图复算，33,472→18,377 字符（-45.1%）；3 次 `view:tree` 12,694→6,292（-50.4%）；13 次 reserve 的 39,380 字符里有 30,720 字符是 `context_spec`（78.0%），现在默认省掉。
- **测试**：smoke 增加 compact 字段集 / include_context / 提交数 / full+fast 脏主树拒绝与 fast reverify 断言；hardening 增加 compact/reserve 断言与协议回传纪律（20 阶段）；协议与 hardening 夹具改为显式提交，避免依赖旧的自动提交行为。

## 0.16.1

修复 2026-12-15 两份实操报告暴露的流程摩擦。

- **计划批次不再丢子节点**：`brigade_plan` 的批量持久化按父子深度排序。之前按任务号长度/字典序落盘，`T-329` 这类父节点排在等长任务号之后，最后一次写入会用旧的 `children: []` 覆盖刚登记的 `T-327`、`T-328`。现在同长 ID 的父子不会互相覆盖，新增回归用例。
- **容器 done 随发布提交**：merge、fast 发布和 recover 都在写入元数据提交前执行容器级联，`done` 与发布记录落在同一提交；不再像 T-329 那样把容器状态改完却没提交。
- **已有 planned step 可由租约主动采纳**：`/brigade automate on ... --approve-planned` 只在租约边界内把已存在的 planned step 写成 `delegate` 审批并转 ready，其余节点保持人工待批并返回原因；不带选项时行为不变，只提示有多少计划节点仍待批。`W_APPROVAL_PENDING` 现在带 `reason`，不再只有一个待批信号。
- **worktree 本地环境补链**：默认继承 `node_modules`、`.venv`、`venv`（再叠加 `brigade/bootstrap.json` 的 links/copies）；已有 worktree 在再次 claim 时自动重新 bootstrap，主树后装的依赖不再需要手动建 junction。
- **测试**：governance 18 / hardening 19 / automation 7 阶段；其余套件见 README。

## 0.16.0

无人值守：人一次授权一个有界租约，之后整条计划可以没有人工点击地跑完，但只在租约边界内、且每一步都可审计、可撤销。

- **自动化租约**：`/brigade automate on --hours N [--merge] [--paths a,b] [--max-files N] [--prefix T-]` 把审批权临时交给机器（`brigade/policy.json.automation`，`G-` grant id，最长 90 天）。租约内新建的 step 写入 `approval.by=delegate` 并直接 `planned→ready`，warnings 带 `W_AUTO_APPROVED`；写域必须在 `--paths` 内，`max_files` 不得超过租约上限，任务号必须匹配 `--prefix`，容器与 `.git`/`.worktrees`/`brigade` 永久拒绝。
- **主线保护**：`--merge` 才允许 fast 发布与 `brigade_merge` 快进主线；没有它就返回 `E_AUTOMATION_DENIED`，节点仍可按人类审批后照常发布。
- **失效与撤销**：`/brigade automate off` 撤销租约并把所有 delegate 审批清空、`ready→planned`；租约过期 → `E_AUTOMATION_EXPIRED`，计划内容变化（`plan_hash`）→ `E_APPROVAL_STALE`。reserve/bind、fast 发布、merge 都复核同一 `approvalProblem`。
- **可追溯**：每次 enable/disable、自动批准、自动拒绝都追加 `brigade/automation.log`；文本面板与 Web 面板显示 `automation <grant> · <剩余时间> · paths · max_files · merge 许可`。
- 命令面新增 `automate`（15 个动词）；面板节点行的审批标签区分 `auto (merge ok)` / `auto (no merge)` / `lease expired` / `lease revoked`。
- **测试**：10 套件全绿（smoke 12 / faults 11 / protocol 14 / governance 17 / perf / concurrency 7 / automation 6 / adoption 14 / hardening 18 / ui 14）；新增 `test/automation.mjs` 覆盖 paths/max_files/prefix 边界、自动审批、撤销、无 `--merge` 拒绝与租约内 full 发布。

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
