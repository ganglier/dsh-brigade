# 实现真源（v0.15.2）

> 本文件按**当前代码**重写：每条行为都能在 `lib/` 与 `test/` 找到落点。`docs/v3-*.md` 是历史设计稿（保留作对照），与代码不一致时以本文件与代码为准。逐条差异清单见 `docs/audit/design-vs-impl.md`。

## 1. 模块地图

| 文件 | 职责 |
|---|---|
| `lib/store.js` | L0 目录、registry 读写（一节点一文件）、`_memory.md`/`TREE.md` 投影、operation 生命周期 |
| `lib/coordinator.js` | 单写协调：仓库级串行链、`.brigade.lock`（pid 判活）、main barrier、agent 队列 |
| `lib/git.js` | Git 封装（`core.quotePath=false`）、worktree 建/删、commit/patch-id/ff/rebase、`commitPaths`（不含 `.derived`） |
| `lib/guard.js` | 写前拦截：PATH_TOOLS/SHELL_TOOLS、R1–R4 敏感路径、board freeze、root 委派门、shell 发布禁令、symlink 逃逸 |
| `lib/tools-plan.js` | plan / claim（reserve + bind）/ handoff |
| `lib/tools-work.js` | update / evidence / close（checkpoint、reverify、fast publish）/ query |
| `lib/tools-merge.js` | merge：H + 快照 M、集成候选 P、P 上重跑 AC、ff、done |
| `lib/tools-post.js` | post：assess / impact / notice / board / grant_request / planner_edit / doc / review |
| `lib/recovery.js` | durable intent 恢复：checkpoint patch-id、merge 身份、fast 发布身份 |
| `lib/reviews.js` | 评审记录与 rework 门 |
| `lib/inject.js` | 系统提示注入：协议段（紧凑 1,485 字符 / 全文 3,482）、节点块（条目截断 ≤2KB）、未绑定子会话段 |
| `lib/panel.js` | 状态面板：文本与结构化快照同源 |
| `lib/http.js` | Web UI：`GET /brigade/panel`、`GET /brigade/roots`、`POST /brigade/approve`（loopback + same-origin + token + JSON） |
| `lib/client.js` | 右侧栏面板（client bundle），显示进度、节点、待批与审批按钮 |
| `lib/commands.js` | `/brigade` 14 个动词（人裁面） |
| `lib/approve.js` | 审批写入的唯一实现（命令与 HTTP 共用） |

## 2. 工具面（8 个）

`brigade_plan`、`brigade_claim`、`brigade_update`、`brigade_evidence`、`brigade_close`、`brigade_query`、`brigade_merge`、`brigade_post`。

- 可见性：非 Git 工作区全部隐藏（`lib/gate.js`）；`brigade_plan`/`brigade_merge` 仅根会话可见（`ROOT_ONLY`）。
- 所有写工具经 `withRepoWrite`；close/merge/evidence 的 AC 期间持有仓库锁。
- schema 压缩：8 个工具 parameters 8,089 → 6,480 字符（-20%，0.15.2 实测；含名称与描述的完整定义 10,589 → 8,980），只删描述不动字段/枚举/约束（`lib/compact.js`）。

## 3. 状态机与硬门槛

`planned → ready → doing → merging → done`；另有 `blocked`、`abandoned`。

- **plan**：容器 ≥2 子（`E_CONTAINER_ONE_CHILD`）；step 1–2 条 AC（`cmd`+`expect` 或 `judge`）；同级写域重叠对节点置 `blocked/E_OVERLAP`；深度 ≤5（`E_DEPTH_EXCEEDED`）。
- **审批**：每个 step 创建即 `planned` + `approval=null`，`W_APPROVAL_PENDING`，`needs_human` 列出每个 step。`approval.by` 只能是 `'human'`（`/brigade approve` 或 Web 面板按钮），无工具通道。TTL 默认 24h（`approvalTtlHours`，0 关闭）；过期 → `E_APPROVAL_STALE`，未批 → `E_APPROVAL_REQUIRED`。claim 的 reserve 与 bind、fast 发布、merge 都复核。
- **claim**：`reserve_only` 返回 30 分钟 token + 隔离计划；bind 需要 `understanding{goal,not_do,done}`，`not_do` 覆盖 `scope.out`、`done` 覆盖 AC；改判/复述/含糊 → `E_UNDERSTANDING_*`/`E_PLAN_VAGUE`。
- **close**：checkpoint 提交在 worktree，累计 diff ≤ `max_files`（默认 3，1–10；超限 `E_STEP_TOO_BIG`，除非该节点有 human `override` → 只告警）；无新变更 `E_NO_NEW_CHANGES`；非尾部 `E_CLOSE_NOT_TAIL`；rework 未清 `E_REVIEW_REWORK`；board 未引用 `E_BOARD_UNCONSUMED`。
- **F-stall**：`brigade_evidence`/`brigade_close` 连续 3 次指纹（HEAD + 工作区状态）不变 → `blocked` + `F-stall`；notes 数不计入指纹，写 note 不会清零。
- **fast 发布**：`publishFastOnce`——主树必须干净、`main==node_base`、无 dependents、候选不碰 `brigade/`、写域检查、ff 后写 `done` + 元数据。ff 成功后记录失败返回 `E_PUBLISHED_UNRECORDED`（而不是普通失败，避免重试打出 `E_MAIN_BASE_MOVED`）。
- **merge**：快照按 `order` 串行；H 身份、证据（P 上重跑全部 AC）、写域、可达性、依赖、审批、rework 门；P 双亲 `M,H`；ff 后 done；主树移动 → `E_MAIN_BASE_MOVED`；用户未批 → `E_APPROVAL_REQUIRED`。
- **recover**：`/brigade recover` 忽略自身的 pending operation；checkpoint 先按严格身份（父/树/消息/在 ref 上）证明，失败再用 `patch_id` 在 `op.ref` 上找唯一同消息提交；证明不了保持 pending。`/brigade abandon <id>`：done 拒绝，未完成 operation 标 failed + 归档到 `.derived/operations-done/`，清 worktree/branch，节点 `abandoned`。
- **容器**：子节点全 done 后由 publish/merge 触发 cascade 置 done；未经过这两个工具则等下一次 mutation。

## 4. `/brigade` 命令（人裁面）

`help | status | doctor | bootstrap | approve | panel | override | grant | recover | abandon | ack | resolve | tier | metrics`

- `approve [--all] [T-…]`：只批 `planned` step，写 `approval.by=human`，`planned→ready`。
- `panel`：文本面板（与 Web 面板同一 `panelSnapshot`）。
- `override`：只接受 step（容器拒绝），close 超 3 文件转告警。
- `grant`：临时放宽边界（不豁免 assess/impact）。
- `abandon`：退役卡死节点。
- `ack <task_id>`：为节点 agent 的 request 收件箱写 ack，解除 close 的 `E_INBOX_UNACKED`；request 写入若会让双方互相等待则返回 `E_WAIT_CYCLE` 并把涉事节点置 `blocked:F-wait-cycle`，`doctor` 报告现有环。
- `resolve <seq>`：只有人能解 freeze/notice。
- `tier [L0|L1|L2]`：义务层开关（merge/done 内核不降级）。

## 5. 注入预算

- 根会话：紧凑协议 1,485 字符（实测），`brigade_query({view:"help"})` 返回全文 3,482 字符。
- 绑定子会话：节点块，字段 `[node]/[write]/[isolation]/[rule]/[unread]/[scope]/[brief]/[accept]`；超 2KB 时按“brief → impacts → accept 条数”顺序降级，**不**再从任意换行处硬截断。
- 未绑定非根子会话：`unboundSection()` 说明 `E_NOT_CLAIMED` 与 `brigade_claim` 用法（不再是空串）。
- 非 Git 工作区：启用说明（216 字符）。

## 6. 并发与恢复

- `.brigade.lock`：pid 文件（O_EXCL 语义），15 分钟过期；不是内核锁。
- main barrier：merge / fast ff 期间持有；AC 与 rebase 在屏障外。
- agent 队列：同一 agent 的 checkpoint/reverify 串行。
- durable intent：`full-claim`、`claim-sync`、`fast-claim`、`checkpoint`、`full-integration`、`fast-publish` 先写 `brigade/operations/*.json`，状态落盘后才 completed。
- 崩溃注入：`test/faults.mjs` 11 阶段（含 commit 后、intent 记录前；命令级 `/brigade recover`；`/brigade abandon`）。

## 7. Web 面板

- `GET /brigade/panel`（loopback host）：返回 `panelSnapshot` + `token`；`POST /brigade/approve` 需要 same-origin、`x-brigade-token`、`application/json`，否则 403/415。
- `GET /brigade/roots`：只回 `{count,last:最后一段目录名}`，不泄露绝对路径。
- 面板行：`T-xxx status flow paths ACn evN [needs approve|approval stale]`；`next` 给出下一条命令（recover > approve > claim > merge）。

## 8. 已知边界（发布说明必须保留）

1. **不是内核锁**：pid 文件 + 进程内队列，跨机/共享目录 fail closed；Git 子进程没有 Job 监督。
2. **shell 写检测是启发式**：只认 `PATH_TOOLS`/`SHELL_TOOLS` 名称与命令文本；引号内的 `>` 已不再误判，但 `node -e` 直接写 `brigade/` 之类无法看见；symlink 逃逸用 `realpathSync` 兜底（目标已存在时）。
3. **judge 只做词法计数**：`min_han/max_han/min_rows/must_cite/must_contain`，不判语义。
4. **没有自动 rebase**：检出 unowned commit 只 `E_MERGE_UNOWNED_COMMITS`，需人工 salvage。
5. **`E_PROVIDER_CONFLICT`、`M-impact-used`、`M-rework`、弱模型套件、M3–M5 对照**：设计里有，代码未实现；文档不再声称已实现。
6. **`.derived/` 是投影**：已从提交中排除（`.gitignore` + `commitPaths` 排除），可随时重建。
7. **`collapse` 模式已删除**：容器必须 ≥2 子，单子折叠用 `direct` 建 step 即可；`ack` 已实现（`/brigade ack`）。

## 9. 测试矩阵

| 套件 | 阶段 | 覆盖重点 |
|---|---|---|
| smoke | 12 | full/fast 两条发布路径、写域反例、未绑定、重叠、board |
| faults | 11 | 崩溃注入、patch-id 恢复、命令级 recover、abandon |
| protocol | 14 | 模板、收据、shared、resolved、serial_after、注入 |
| governance | 17 | 资源锁、基线、bootstrap、ignored、档位、grant、max_files 声明、F-stall、handoff、metrics(acked)、容器、wait-for 环 |
| perf | 1 | 1000 节点重建 30.6ms、写域扫描 0.2ms |
| concurrency | 7 | 第二进程持锁、粘滞 busy、fast 自动 rebase/相交拒绝 |
| adoption | 14 | 非 Git 指引、doctor、bootstrap、gate、schema 预算、L5 审批 |
| hardening | 14 | 中文路径、judge、rework 门、stale 审批、面板、注入预算、shell 禁令、未绑定段 |
| ui | 13 | 面板/审批路由鉴权、token、roots 脱敏、client bundle |

复现：`cd packages/dsh-brigade && npm test`（九个套件）。

## 10. 错误码（分组）

- 计划：`E_PLAN_VAGUE` `E_AC_UNDECIDABLE` `E_INVALID_PATH` `E_ID_CONFLICT` `E_PARENT_MISSING` `E_DEP_MISSING` `E_CYCLE` `E_OVERLAP` `E_CONTAINER_ONE_CHILD` `E_CONTAINER_NOT_EXECUTABLE` `E_LEVEL_KIND` `E_DEPTH_EXCEEDED` `E_STEP_TOO_BIG`
- 审批/理解：`E_APPROVAL_REQUIRED` `E_APPROVAL_STALE` `E_UNDERSTANDING_MISSING` `E_UNDERSTANDING_AMBIGUOUS`
- claim/隔离：`E_NOT_CLAIMED` `E_STATE_INVALID` `E_WORKTREE_MISSING` `E_WORKTREE_STALE` `E_BASELINE_REQUIRED` `E_SESSION_RECOVERY_REQUIRED` `E_AGENT_BUSY`
- 写保护：`E_OUT_OF_DOMAIN` `E_READONLY` `E_ASSESSMENT_REQUIRED` `E_IMPACT_REQUIRED` `E_RECEIPT_REQUIRED` `E_DELEGATE_REQUIRED` `E_BOARD_FROZEN` `E_BOARD_UNCONSUMED` `E_SHELL_FORBIDDEN` `E_INBOX_UNACKED` `E_WAIT_CYCLE`
- close/发布：`E_NO_NEW_CHANGES` `E_CLOSE_NOT_TAIL` `E_EVIDENCE_MISSING` `E_AC_FAILED` `E_AC_DIRTY` `E_AC_HEAD_MOVED` `E_REVIEW_REWORK` `E_NO_PROGRESS` `E_ABANDON_NOT_TAIL` `E_ALREADY_DONE` `E_ALREADY_MERGING`
- merge/recovery：`E_NOT_MERGING` `E_DEP_NOT_MERGED` `E_FAST_HAS_DEPENDENTS` `E_FAST_UNAVAILABLE` `E_MAIN_BASE_MOVED` `E_MAIN_DIRTY` `E_MAIN_DETACHED` `E_MERGE_HEAD_UNREACHABLE` `E_MERGE_OUT_OF_SCOPE` `E_MERGE_UNOWNED_COMMITS` `E_MERGE_CONFLICT` `E_MERGE_ORDER` `E_INTEGRATION_FAILED` `E_RECOVERY_REQUIRED` `E_PUBLISHED_UNRECORDED` `E_REV_CONFLICT` `E_GIT_FAILED` `E_COORDINATOR_REQUIRED` `E_MERGE_BUSY` `E_INTERNAL`
- 输入：`E_INVALID_INPUT` `E_NOT_FOUND`
- 环境：`E_NOT_REPO`

告警：`W_APPROVAL_PENDING` `W_MAIN_DIRTY` `W_OWNED_UNTRACKED` `W_FLOW_FAST` `W_STEP_SIZE_RAISED` `W_IGNORED_WRITE` `W_INTENT_VAGUE` `W_TIER` `W_NO_OUT`
