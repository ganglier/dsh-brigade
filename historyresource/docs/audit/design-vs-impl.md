# 设计 ↔ 实现 · 发布前总表

范围：`docs/v3-01`~`v3-09`、`IMPLEMENTATION.md`、`CHANGELOG.md`、两份 README 声明的设计 ↔ `packages/dsh-brigade/lib` 与 `test` 的实际实现。
方法：四个只读子代理分区取证（A 存储/注册表、B 记忆/通信/注入/面板、C 调度/计划/复用、D 隔离/合并/验收），主控对头部结论做源码/真机复核；行号以当前工作树为准。
明细矩阵：`docs/audit/matrix/{a-store-registry,b-memory-comms,c-scheduling-plan,d-isolation-merge}.md`。

## 1. 统计

| 矩阵 | 域 | 行数 | 一致 | 部分一致 | 不符/未实现/偏差 |
|---|---|---|---|---|---|
| A | L0 存储与 L3 注册表 | 24 | 7 | 6 | 11 |
| B | L2 记忆、通信、注入、面板 | 24 | 6 | 7 | 11 |
| C | 调度、计划分层、复用 | 21 | 4 | 7 | 10 |
| D | L1 隔离、合并、验收 | 24 | 8 | 10 | 6 |
| **合计** | | **93** | **25 (27%)** | **30 (32%)** | **38 (41%)** |

读法：41% 的设计条目要么代码里没有、要么实现与文档相反；32% 只兑现了一部分（多为"机制在、语义不对"）。"一致"的 25 条集中在恢复证明、checkpoint 身份、审批 TTL、freeze 拦截、merge 证据绑定这些后期补过的路径。

## 2. 跨域系统性缺陷（93 行里反复出现的 5 个模式）

1. **文档先行**：`collapse`、`abandon`、`ack`、`W_LEVEL5_HUMAN`、`index.json`、`W_MEMORY_DEGRADED`、`W_DOMAIN_WIDE`、`E_PROVIDER_CONFLICT` 等在设计/错误码表里存在，lib 中 0 命中；`CHANGELOG.md:110`、`IMPLEMENTATION.md:98` 还声称 L5 人裁"已实现"。
2. **测试固化实现而非需求**：`faults.mjs:92` 直接调 `recoverOperations()`，从不经过 `/brigade recover` 命令层，所以"恢复不可达"在全绿测试里看不见；`adoption.mjs:303-324` 只断言 schema ≤9000，不断言注释里的压缩率；`ui.mjs` 只测正常路径，无鉴权/跨站负例。
3. **守卫是启发式**：`guard.js` 正则把 `>`、`=>` 当重定向，拒绝只读命令（本轮 A/B/C/D 四个子代理全部撞上 `E_NOT_CLAIMED`）；同时 `git push`、`git -C 主树 reset --hard`、`node -e` 写注册表全部放行；绝对路径剥前缀无 realpath，隔离可绕。
4. **数字型承诺没有测量**：schema 压缩 10,052→8,126（实测 10,065→8,456）、协议段 3,145→1,485（实测 1,509）、注入 ≤2KB（实测 2,851）、"OS 内核锁"（实为 pid 文件锁）、崩溃点 5/9/6+1（实为 9）、"复用率提升"（指标口径不是复用率）。（0.14.0 已改为实测口径：parameters 8,031→6,422、protocolSection 1,485、faultPoint 10，见 §6。）
5. **失败语义矛盾**：发布/合并已推进后工具抛错（`tools-work.js:997-1017`、`tools-merge.js:294`），调用方按失败重试得到 `E_NOT_CLAIMED`/`E_NO_NEW_CHANGES`；崩溃恢复入口本身被 `assertNoPendingOperation` 挡死，卡住的 intent 没有 abandon 出口。

## 3. 言不符实清单（按严重度）

判定：`不符` = 文档说 A 代码做 B；`未实现` = 文档承诺代码没有；`部分` = 机制在但语义/边界不对。

| # | 级别 | 设计承诺 | 现实 | 证据 | 判定 |
|---|---|---|---|---|---|
| 1 | P0 | `/brigade approve <task_id>` 是唯一写入 `approval.by=human` 的路径（README:39、v3-07:35） | `POST /brigade/approve` 无鉴权、无 Origin 校验、`text/plain` 可发；`GET /brigade/roots` 直接泄露根路径（本轮实测 200） | `lib/http.js:89-112`、`lib/approve.js:42` | 不符（可绕过） |
| 2 | P0 | 崩溃后先恢复 operations 再服务（v3-01:177） | `/brigade recover` 在 `withRepoWrite` 内先过 `assertNoPendingOperation`，有 pending intent 时永远到不了 `recover()`；且无 abandon 命令 | `lib/commands.js:63`、`lib/coordinator.js:119,137`；本轮合并失败后真机复现 `E_RECOVERY_REQUIRED` | 不符 |
| 3 | P0 | 未绑定子代理首轮即见 `agent/created` 注入（v3-03:34） | `brigadePromptFor` 对未绑定非根会话返回 `''`；且其任何写盘被 `E_NOT_CLAIMED` 全局拒绝（不只写域），审计子代理全部撞上 | `lib/inject.js:174-182`、`lib/guard.js:262-268` | 不符（静默失效） |
| 4 | P0 | 合并/发布顺序保证"done 不先于记账"（v3-05:96、v3-09:73） | ff 后先 `markOperation(published)`、再 `commitPaths(['brigade'])`；中间失败即主树已前进、节点已 done、工具抛错，只能靠 recovery 补账 | `lib/tools-work.js:997-1017`、`lib/tools-merge.js:281-298`、`lib/recovery.js:124,152` | 部分（窗口真实） |
| 5 | P1 | 单子容器登记被拒（v3-09:21/119、v3-06:31） | 只 push `blocked[]`，仍 `saveNode` 落盘 `planned`；`approve` 只批 step，该容器无批准/折叠出口；`:731` 三元是自反 no-op | `lib/tools-plan.js:619-620,724-738,746-752`、`lib/approve.js:36`（主控复核） | 不符 |
| 6 | P1 | 注入固定 ≤2KB，超限截断（v3-03:38,51） | 截断循环删一行就 `break`；40 条 AC 实测 2,851 bytes 仍带 `[truncated at 2KB]` | `lib/inject.js:28-29,56-60` | 不符（伪截断） |
| 7 | P1 | 步骤 ≤3 文件，`max_files` 可抬高上限（v3-09:68/73） | plan 对声明文件数硬编码 `>3` 即 fail，`max_files:4` 只换来警告；目录下"已有文件数 >3"是文档未写的第二口径；close 才是第三口径 | `lib/tools-plan.js:227-234,241-256,700-707`、`lib/tools-work.js:745-747` | 不符 |
| 8 | P1 | 面板：待批列表、进度条、单步/全部 Approve（README:48/56） | 已修：待批排除 done/abandoned；进度条为 CSS 元素（`lib/client.js:31-32,85-88`）；Approve all 只列 planned | `lib/panel.js`、`lib/client.js`、`lib/approve.js` | 已修 |
| 9 | P1 | 读后 ack、request 未 ack 阻断、wait-for 环（v3-03:69/153/154、v3-07:294） | 已实现：`/brigade ack <task_id>`、request 未 ack 阻断 close、`brigade_post` 的 request 写入在成环时拒绝（`E_WAIT_CYCLE`，双方置 `blocked:F-wait-cycle`）、`/brigade doctor` 报告现有环、`M-consumed` 的 acked 桶 | `lib/commands.js`、`lib/comms.js`、`lib/tools-post.js`、`lib/tools-work.js` | 已修 |
| 10 | P1 | `collapse` 单子折叠、L5 必须人裁（v3-06:30、v3-09:85-86） | 已改为删形态：`collapse` 从 plan 移除（容器必须 ≥2 子，单子用 `direct`）；L5 由「每步必批」统一覆盖 | `lib/tools-plan.js`、`lib/tools-plan.js:664` | 已修（删形态） |
| 11 | P1 | `.derived/` 可删可重建（v3-02:30,49） | 已修：根 `.gitignore` 忽略 `brigade/.derived/`，`commitPaths` 用 pathspec `:(exclude)brigade/.derived`；历史已入库的文件随下次 metadata 提交清理 | `lib/git.js`、根 `.gitignore` | 已修 |
| 12 | P1 | F-stall：连续 3 轮无进展置 blocked（v3-04:117-119） | 指纹含 notes 条数，close 的 fix 文案又要求"写下本轮没变化"，加一条 note 即清零；T-005 现场记录即此 | `lib/tools-work.js:115-128,563`；`brigade/registry/T-005.json` | 部分 |
| 13 | P2 | 错误码表 51 个（v3-06:120-165） | 文档有代码无：`E_PROVIDER_CONFLICT`；代码有文档无 12+ 个（`E_APPROVAL_STALE`、`E_REVIEW_REWORK`、`E_GIT_FAILED`、`E_CONTAINER_ONE_CHILD`…） | 主控 grep：仅文档 `E_PROVIDER_CONFLICT`；仅代码 12 个大写码 | 不符 |
| 14 | P2 | 协调器用 OS 内核锁，死亡由 OS 释放（v3-02:244、v3-05:97） | `openSync(lock,'wx')` + pid 文件；释放是 `rmSync` 不看 owner；pid 复用窗口可误清 | `lib/coordinator.js:27-84` | 不符 |
| 15 | P2 | schema/协议段数字（README:126/127） | 0.14.0 实测：8 个工具 parameters 8,031→6,422（-20%），完整定义 10,520→8,911；`protocolSection()` 1,485 字符、`protocolFull()` 3,482 | `lib/compact.js:7`、`lib/inject.js` | 已改为实测口径 |
| 16 | P2 | 崩溃点覆盖（IMPLEMENTATION） | 代码实为 10 个 `faultPoint`；文档统一以代码计数为准 | `lib/tools-plan.js`、`lib/tools-work.js`、`lib/recovery.js` | 已统一 |
| 17 | P2 | 关闭时"在 summary 说明 none 也可"（v3-03:143） | 代码只认注册表字段 `board_none_reason`，summary 写了仍 `E_BOARD_UNCONSUMED` | `lib/tools-work.js:662-668` | 文档误导 |
| 18 | P2 | L0/L2/L3 目录分层、`.derived/index.json` 缓存（v3-02） | 14 个落点平铺在 `brigade/`；无 index.json，每次全量 readdir+readFile | `lib/store.js:12-36,91-101` | 未实现 |
| 19 | P2 | 复用率、首轮命中、返工率可度量（v3-04） | `M-reuse` 是"节点数 >1 的 agent 数 /=1"，不是复用决策率；`M-first-round`/`M-rework` 显式 `unknown` | `lib/commands.js:198-199,217` | 部分 |
| 20 | P2 | guard 按写域判写、worktree 物理隔离（v3-05:61-65） | 正则启发式：`>`/箭头误伤只读；`git push`、`git -C 主树 reset`、`node -e` 放行；绝对路径剥前缀无 realpath | `lib/guard.js:81-95,141-161` | 部分 |

## 4. 修复建议（按优先级）

| 优先级 | 动作 | 涉及点 | 量级 |
|---|---|---|---|
| P0-1 | 面板/HTTP 审批加 origin 校验 + 一次性 token，`/brigade/roots` 只回 localhost 且不泄露路径；或发布前移除 HTTP 审批 | `http.js`、`approve.js` | 0.5 天 |
| P0-2 | `recover` 走专用闸门（带 `ignore:[op_id]` 或 force），补 `/brigade abandon <op_id>`；恢复失败时返回可操作提示而非笼统 `E_RECOVERY_REQUIRED` | `commands.js:63`、`coordinator.js` | 1 天 |
| P0-3 | 发布/合并顺序改为"先记账后 ff"或失败后幂等重试（同 op_id 重入）；窗口内失败不再返回"失败"而返回 `published_unrecorded` 状态 | `tools-work.js:997-1017`、`tools-merge.js:281-298` | 1–2 天 |
| P0-4 | 未绑定 child 首轮注入最小 5 行（`[node] unassigned / colleague_plan → claim`），并让 guard 对"未绑定 child 写 docs/audit/**"这类元级产出放行（或给出 `brigade_claim` 提示而不是拒绝） | `inject.js:174-182`、`guard.js:262` | 0.5 天 |
| P1 | plan 三口径归一（`max_files` 参与声明校验、目录口径文档化）、单子容器不落盘、2KB 硬截断、面板待批集合、`.derived` 不再 `add -f` | 见 §3 #5–#12 | 2–3 天 |
| P2 | 以代码为真源重写错误码表/锁描述/体积数字；未实现项要么补实现要么标"未实现" | 文档 | 1 天 |

## 5. 复核边界

- 四个矩阵均为只读静态取证；头部结论（#1/#2/#5/#11）由主控当场复核，其余以文件:行为准，未逐条运行复现。
- 跨站 POST 未在真实浏览器复现（会改状态）；`/brigade/roots` 泄露已用只读 GET 复现。
- 测试未重跑（本次只读）；`faults.mjs` 绕过命令层的问题由静态调用链确认。

## 6. 修复状态（0.14.0）

修复按 §4 顺序落地；测试证据在 `packages/dsh-brigade/test/`（九套件全绿，见 CHANGELOG 0.14.0）。

| 项 | 状态 | 落点 | 证据 |
|---|---|---|---|
| P0-1 面板/HTTP 鉴权 | 已修 | `lib/http.js`、`lib/approve.js` | `test/ui.mjs` 13 项（token / same-origin / 415 / roots 脱敏） |
| P0-2 recover / abandon | 已修 | `lib/commands.js`、`lib/recovery.js` | `test/faults.mjs` 11 阶段（命令级 recover、abandon） |
| P0-3 published_unrecorded | 已修 | `lib/tools-merge.js`、`lib/tools-work.js` | faults 重入语义；ff 后记录失败不再误报 base moved |
| P0-4 shell 守卫 / 未绑定注入 | 已修 | `lib/guard.js`、`lib/inject.js` | `test/hardening.mjs`（引号 `>`、`git push`、`git -C`） |
| #5 plan 口径 | 已修 | `lib/tools-plan.js` | `contracts` 已保存、`needs_human` 只列 step、`max_files` 参与 plan 校验（默认 3、1–10），close 按声明上限判文件数 |
| #7 2KB 硬截断 | 已修 | `lib/inject.js` | hardening「注入预算」 |
| #8 面板待批 | 已修 | `lib/panel.js`、`lib/client.js` | hardening「panel」 |
| #9 ack | 已修 | `lib/commands.js`、`lib/comms.js` | `/brigade ack`、`M-consumed` acked 桶、wait-for 环检测（写 request 时拒绝成环 + doctor 报告） |
| #10 collapse / L5 | 已修（删形态） | `lib/tools-plan.js` | 容器必须 ≥2 子；L5 由「每步必批」覆盖 |
| #11 `.derived` 入库 | 已修 | `lib/git.js`、根 `.gitignore` | 提交路径排除 |
| #12 F-stall | 已修 | `lib/tools-work.js` | 指纹 = HEAD + 工作区状态，notes 不计入；governance 回归在轮次中加 note 仍第 3 次阻塞 |
| #13–#20 | 部分/未修 | 见 §3 | guard 假阴（`node -e` 仍不可见）、M-* 未补、L0/L2/L3 未分层、错误码表已按代码重写 |

未修项保持 §3 记录；发布说明按 `IMPLEMENTATION.md` §8「已知边界」披露，不再声称已实现。
