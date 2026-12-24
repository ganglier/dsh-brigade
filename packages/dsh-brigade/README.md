# dsh-brigade

DeepSeek Harness Host 插件（当前实现以 `IMPLEMENTATION.md` 和代码为准；历史设计稿已归档到仓库根 `historyresource/`）：注册表真源 + agent 级 worktree 隔离 + 写域 guard + 证据化收口 + integration 候选验证后发布 + board / inbox / broadcast 三通道。

## 安装

从 GitHub 源码安装（npm 尚未发布）：

```bash
dsh plugin --profile <profile> add github:ganglier/dsh-brigade#path:/packages/dsh-brigade
```

或用本地包（开发/试用）：

```js
plugin_manager({ action: "install_bundle", target: "<本包目录绝对路径>" })
```

安装后新开会话，先跑 `/brigade doctor` 检查仓库、Git、tier 与未完成操作。常见就绪流程：
`/brigade bootstrap --commit "baseline before brigade"` → `brigade_plan` → `/brigade approve` → 子代理 `brigade_claim` → `brigade_close` → `brigade_merge`。

宿主侧插件与右栏面板是同一个包：把 `dsh-brigade` 加进 profile 的 `dsh.profile.bundles` 后重启 DSH，右栏会出现「brigade」页签（进度条 + 节点列表 + Approve 按钮，3 秒轮询）。面板只是 `/brigade panel` 同一份快照的视图，按钮写入的也是 `/brigade approve` 的同一实现（`lib/approve.js`），不构成第二个真源。

八个 `brigade_*` 工具对根会话可见；`brigade_plan` / `brigade_merge` 仅根会话可见，子代理只能用执行档工具。

## 快速上手

```bash
# 目标仓库必须本身是 Git 仓库，且主工作树在一个分支上（detached ⇒ E_MAIN_DETACHED）
cd <repo>

# 1) 计划：任务不大就直写一个 step；full 需人类批准
brigade_plan({ mode: "direct", nodes: [{
  title: "登录失败锁定",
  intent: "连续 5 次失败后锁定 15 分钟，并有一条退出码可判定的检查",
  scope: { in: ["src/auth"], out: ["不改 docs/contracts"] },
  owned_paths: { write: ["src/auth"], read_only: ["docs/contracts/auth.md"] },
  accept: [{ id: "AC-1", cmd: "python -m pytest -q tests/auth/test_lock.py", expect: "exit 0" }],
  flow: "full",
  affinity_key: "src/auth"
}]})

# 2) 人类批准（模型无法自批；每一步都要，fast 也不例外；claim 与发布都会复验，过期需重批）
#    无人值守时改开有界租约：/brigade automate on --hours 24 [--merge]
/brigade approve T-001

# 3) 主控占域（返回 reserve_token 与 isolation；不传 agent_target，
#    能复用时 affinity.selected_session_id 给出可续用的已有子代理会话）
brigade_claim({ task_id: "T-001", reserve_only: true })

# 4) 子代理自己绑定（理解门：goal / not_do 来自 scope.out / done 覆盖全部 AC）
brigade_claim({ task_id: "T-001", reserve_token: "<token>",
  understanding: { goal: "…", not_do: "…", done: [{ id: "AC-1", expect: "exit 0" }] } })

# 5) 子代理在 .worktrees/<agent_slug> 内工作 → 预检 → 加一条 note → 收口
brigade_evidence({ task_id: "T-001" })
brigade_update({ task_id: "T-001", patch: { notes: [{ kind: "decision", one_line: "…" }] } })
brigade_close({ task_id: "T-001", summary: "…" })     # full → merging；fast → 发布 → done

# 6) 主控发布（integration P 上重跑全部 AC，再 ff 主树，最后 done）
brigade_merge({ task_id: "T-001" })
```

常用人类命令：

```
/brigade approve <task_id…> | --all     # 写 approval.by=human（所有 flow；可刷新过期审批）
/brigade panel                          # 状态面板：进度 / 待批 / 未完成 recovery / 下一步命令
/brigade override <task_id>             # 人裁放行 >3 文件步骤（记在节点上）
/brigade grant <task_id> <path[,path]> <hours>   # 临时许可（只豁免边界，不豁免 assess）
/brigade recover                        # 恢复可证明的未完成 operation（父提交/树/消息或 patch-id）；证明不了就保持 pending 并拒绝新写
/brigade doctor                         # 预检：repo / git / worktree / tier / 未完成 operation
/brigade status
```

## 无人值守（自动化租约）

人不在场时，把"批准"临时交给机器，但只在一个有界窗口里：

```
/brigade automate on --hours 24 --merge --paths src,packages --max-files 3 --prefix T- [--approve-planned]
/brigade automate status   # 剩余时间、边界、是否允许写主线
/brigade automate off      # 撤租约，并清空它写的 delegate 审批
```

租约内新建的 step 自动拿到 `approval.by=delegate`：写域必须落在 `--paths`、`max_files` 不超过租约上限、任务号符合 `--prefix`；否则照旧 `W_APPROVAL_PENDING`（`reason` 说明越界项），等人类。租约开启前已经 plan 的 step 默认继续等人；要一并采纳，就在 `automate on` 上加 `--approve-planned`，只采纳符合本租约边界的节点，其余保持 `planned` 并列出原因。`planned→ready→doing` 之后照常 close；`--merge` 才允许 fast 发布或合并主线，没有它，发布仍停在 `E_AUTOMATION_DENIED`。每次自动决策写 `brigade/automation.log`，撤销或过期后 delegate 审批立即失效（`E_AUTOMATION_EXPIRED`/`E_APPROVAL_STALE`），节点回到人类批准队列。

## 工具一览

| 工具 | 档 | 作用 |
|---|---|---|
| `brigade_plan` | 根 | 登记节点；宿主预检（写域重叠 / 依赖环 / 容器 ≥2 子 / 步骤阈值 / AC 可判定）；AC 支持 `cmd+expect` 或宿主 `judge` |
| `brigade_claim` | 双阶段 | `reserve_only` 占域 + 30 分钟 token；子代理绑定（理解门）并建/同步 worktree；`handoff:true` 重接已死属主的 blocked/doing 节点 |
| `brigade_query` | 执行 | tree / node / reuse / unread / root / providers / **panel**（状态面板）/ **help**（完整协议）；`unread` 默认紧凑（limit 5，body 截 600）并返回 `ack` 路径；`receipt:true` 签发 `tree_receipt` |
| `brigade_update` | 执行 | `expected_rev` 栅栏；notes 只追加；改写域/依赖要 `revalidate`；abandon 走尾部规则 |
| `brigade_evidence` | 执行 | 宿主执行 AC，写 `phase=precheck`（不是终检） |
| `brigade_close` | 执行 | checkpoint commit + 累计文件数 + 在 `node_head` 上重跑 AC + `phase=close`；fast 验证后 ff 发布 |
| `brigade_merge` | 根 | 固定 `{H,M,nodes}`，integration `P(M,H)` 上重跑 AC，ff 发布后置 done |
| `brigade_post` | 执行 | assess / impact / notice / **request**（需 ack）/ **ack** / board / grant_request / planner_edit / doc / **review**（rework 否决 close 与 merge） |

## 协议保证（smoke + 故障注入已验证）

- **写域段边界**：`src` 不放行 `src-old/`、`src/authentication/`；`brigade/` 只走工具，根会话同样被拦。
- **没绑定不能写**：活跃 run 中未 claim 的子会话写源码被 guard 拒绝（`E_NOT_CLAIMED`）；同仓其他 root 及其子会话不进入本 run 的 guard。
- **已有 worktree 必须分支匹配**：claim 的 reserve 与 bind 都会核对 `.worktrees/<slug>` 实际检出的分支；旧 worktree（如 `cowork/*` 分支）与节点 `isolation.branch` 不一致时返回 `E_WORKTREE_BRANCH_MISMATCH`，不切换、不覆盖旧 checkout。
- **full 的 done 只在合并后**：close 只到 `merging`；`brigade_merge` 在双亲 `P(M,H)` 上重跑全部 AC，再 `--ff-only P`，才 `done`。
- **full 发布只产生固定提交**：根主树 dirty ⇒ `E_MAIN_DIRTY`，merge 不自动提交根会话源码；一次 full merge 新增 integration 合并与发布元数据两个首父提交（加分支 checkpoint 共 3 个可达提交），fast 发布固定为两提交。
- **查询默认紧凑**：`brigade_query` 的 tree/node 默认省略 notes、evidence、assessments、impacts、lessons、affinity 与 tree 写域，保留 scope/accept 等任务定义；`unread` 默认每类最多 5 条、body 截 600 并带 `remaining`；`compact:false` 返回完整节点、memory 与通信正文。
- **reserve 不重复简报**：`brigade_claim({reserve_only:true})` 默认不回 `context_spec`（bind 仍收到），显式 `include_context:true` 才附回；`context_spec` 不再重复 node 已有的 guard / accept，也不再带第二份 `injection`。
- **交接进注册表**：`brigade_close(summary)` 把交付摘要持久化为节点 `last_summary`；bind 的 `context_spec.handoff` 与每次注入的 `[goal]/[last]/[note]/[ev]/[docs]` 直接由注册表和 `branches/<slug>/docs/` 生成，不再读取 worktree 内的 `_memory.md`。`_memory.md` 投影同步加入“最后交接 / 分支文档”。
- **跨节点请求有闭环**：`brigade_post({kind:"request", to:"T-002", body})` 接受 task_id 或 agent id，写入接收方未确认 inbox；接收方在注入和 `unread` 中看到 `ack` 路径，执行 `brigade_post({kind:"ack", inbox:"<rel>"})` 后 close 的 `E_INBOX_UNACKED` 才解除。
- **短回传纪律**：协议、节点注入、未绑定段与 reserve 的 next 要求最终报告 ≤6 行（node | status | artifacts | risks），长文落地为文件只回路径；不向宿主发中间消息，跨节点只发一条 `notice`/`request`。
- **fast 先验证后发布**：reserve 只给隔离计划，bind 时用**当前 main** 建候选 F；候选 F 上做写域硬校验 + AC；发布前主树源码必须 clean（dirty ⇒ `E_MAIN_DIRTY`，不自动提交 root 源码），`main==node_base` 才 ff；brigade 元数据在 ff 之后提交。主树前移且变更集与候选不相交时，kernel 自动 rebase 到新 main、重跑 AC、重绑证据后发布；相交则返回 `E_MAIN_BASE_MOVED`（点名 overlapping paths），仍走 rebase + `reverify`。
- **占用不提前释放**：reserved / doing / 有未合并工作的 blocked / merging 都阻止其他 agent 重叠认领（smoke 覆盖 `E_OVERLAP`）。
- **根必须委派**：root 可规划与发布，但未 done/abandoned step 的写域（含 doing/merging）不允许 root 自己实现；命中即 `E_DELEGATE_REQUIRED`，必须先 reserve 再 spawn 子代理。level 1–3 只能是容器，level 4–5 才能是 step（`E_LEVEL_KIND`）。
- **审批只能人给，且每一步都要**：工具入参没有 `via`；`/brigade approve` 是唯一写入 `approval.by=human` 的路径（faults 通过命令 handler 审批）。plan 创建的 step 一律 `planned`，fast 也不例外；claim 与发布路径都复验审批，`approvalTtlHours`（默认 24，0 关闭）之后视为过期并返回 `E_APPROVAL_STALE`，需要人重新 `/brigade approve`。
- **状态面板**：`/brigade panel` 与 `brigade_query({view:"panel"})` 输出进度、节点行、待批/过期审批与准确的下一步命令（approve / claim / merge / recover），只读，不构成第二个真源。
- **右栏可视面板**：宿主把同一份快照经本机 HTTP 暴露（`GET /brigade/panel?root=`、`POST /brigade/approve`、`GET /brigade/roots`），`lib/client.js` 在 DSH 右栏注册「brigade」页签：进度条、节点行、单步 Approve / Approve all、3s 轮询；无 `webServer` 的宿主自动退化为纯文本面板。审批同样按 `approvalTtlHours`（默认 24h）过期，过期节点在面板上变「renew」。
- **崩溃后不误置 done**：六类 Git mutation（full-claim / claim-sync / fast-claim / checkpoint / full-integration / fast-publish）先写 `brigade/operations/*.json`；checkpoint 只有 AC 与节点状态落盘后才 `completed`；恢复逐类核对提交身份、双亲、证据与 ancestry，证明不了就保持 pending，所有新 mutation 继续被拒。
- **子会话丢失可安全 handoff**：节点带历史且属主 session 非当前会话时，默认仍返回 `E_SESSION_RECOVERY_REQUIRED`（保持 blocked/占域/保留 worktree）。属主在本进程已不存在时，主控可用 `brigade_claim({reserve_only:true, handoff:true})` 重新占域：保留原 worktree、`node_base`、`node_head` 与证据，写一条 handoff note；属主仍存活则继续拒绝。这解决重启后 blocked 节点永久卡死。
- **主树误写被诊断而非只报空**：`E_NO_NEW_CHANGES` 会检查主树里落在本节点写域内的未提交改动，返回 `main_tree_changes` 并给出 diff → apply → 还原主树的具体命令；节点注入与协议段也把「只在 worktree 里写」放在最前。
- **加载代码可追溯**：`brigade_query({view:"providers"})` 返回 `runtime`（版本、入口路径、entry/package 的 sha256 前缀、加载时间、node/platform）；`/brigade doctor` 输出 `plugin=` 行，用于识别 junction 挂载下「版本号与运行代码不一致」。
- **`expected_rev` 冲突自解释**：`E_REV_CONFLICT` 返回 `current_rev`，并说明 evidence/note 会推进 rev，可直接省略 `expected_rev`。
- **中文/非 ASCII 路径可提交合并**：所有 git 调用带 `-c core.quotePath=false`；真实对照实验中 3 份中文交付物曾因八进制转义被误判 `E_MERGE_OUT_OF_SCOPE`。
- **复用召回在 reserve 时复算**：`brigade_claim({reserve_only:true})` 未给 `agent_target` 时，宿主实时调用亲和排序并选 `reuse` 候选；返回 `affinity.source=host-recall` 与候选理由（此前只读 plan 时快照，默认召回恒为空）。候选带该 agent 最近一次绑定的 `session_id`，reserve 的 `affinity.selected_session_id` 与 `next` 指出可直接续用的宿主会话；协议默认不示例 `agent_target`，仅固定 agent 时才传。
- **容器只声明写域**：容器不执行，不再要求 `owned_paths.read_only` 或 `read_only_none_reason`；step 仍必须说明它假设的只读接口或为什么没有。
- **AC 可计数**：`accept:[{id,judge:{file,min_han,min_rows,must_cite,must_contain}}]` 由宿主在 checkpoint 上直接计数/查 token；真实任务里 `s.length>6000` 放过了只有 5263 汉字的研究方案。
- **返工门**：`brigade_post({kind:"review", target_task, verdict:"rework", severity, body})` 阻止目标节点 close/merge，直到新的 `pass` 裁决取代它（`E_REVIEW_REWORK`）；评审不再只是注释。
- **guard 只锁活跃 run**：plan 把当前 root 的 `root_session_id` 写进 step，handoff 时转给新 root；只有该 root 会话树存在未完成 step 时，才拦截未绑定子会话、root 委派与子会话 shell 发布。同仓其他 root 及其子会话不受影响；没有该字段的旧节点沿用全仓行为。插件配置 `enforceGuard:false` 仍可整体关闭写前拦截，checkpoint/merge 兜底保留。
- **judge 有上下限**：`judge:{min_han,max_han,min_rows,must_cite,must_contain}`；长任务里 17,598 汉字超出 9,000 上限即 `E_AC_FAILED`，不再只能拦“太少”。
- **修订节点可声明 `max_files`**：默认 3，可到 10；声明 >3 时 plan 返回 `W_STEP_SIZE_RAISED`，close 仍按累计 diff 计数（修订报告+文献表+清单+记录这类合法多文件不再被误杀）。
- **召回有亲和门槛**：插件配置 `reuseMinTier`（默认 `medium`）；低亲和候选不会再被默认选中，低于门槛时新建 `dev-<task>`，返回 `affinity.source=spawn-below-reuseMinTier`。
- **评审记录结构化**：`brigade_post({kind:"review", scores:{focus,framework,evidence,design,structure}, citations:{checked,hit,partial,miss}})` 让不同评审按同一形状留档，避免“严格/宽松口径”无法横比。
- **读收据按内容失效**：`tree_receipt` 记录 `content_hash`，被覆盖文件一改就作废，`assess` 必须重新取证（`E_RECEIPT_REQUIRED`）。
- **写前评估覆盖整段 diff**：guard 拦写入，close 再按 `node_base..node_head` 全量复核；节点自己的 `shared` 区同样需要 assess。
- **同 agent 接续**：前驱 `merging` 且写域重叠时，宿主写 `serial_after[]` 并校验 `node_head` 是 `node_base` 祖先；合并把链作为一个原子快照。
- **影响有回收**：broadcast 在注入时只到 `presented`；`unread` 显式返回的条目写 `read`（紧凑摘要也算）；受影响节点 close 引用它才写 `resolved`。
- **资源独占**：节点可声明 `resources: ["port:5173"]` 这类锁，plan 与 claim 都拦已占用者。
- **义务分层**：`/brigade tier L0|L1|L2` 人工切换；L0 关闭敏感路径评估、L1 只保留契约硬拦、L2 全开，`brigade_merge`/fast 发布/done 在任何档位都保留。
- **非 Git 交付物**：写域落在 `.gitignore` 里时 plan 返回 `W_IGNORED_WRITE`；close 在“只有 ignored 改动”时会说明这些改动永远进不了提交。`brigade/bootstrap.json` 的 `sync_after_publish`（显式文件清单）在发布成功后可把 journal 这类本地证据复制回主树。
- **中途启用**：`/brigade bootstrap` 对已有项目做启用准备（必要时 `git init`、写 `.git/info/exclude`、统计脏文件），`--commit "msg"` 可把当前状态落成 `[brigade] baseline` 基线。
- **基线门槛**：节点的写域/只读面在主树有未提交改动时，claim 返回 `E_BASELINE_REQUIRED` 并列出路径与修复命令，不再启动注定失败的 worktree。
- **每个仓库的 bootstrap 清单**：worktree 默认 junction `node_modules`、`.venv`、`venv`，`brigade/bootstrap.json` 的 `links`（如 `data`）与 `copies`（如 `.env`）再补充项目专属路径；已有 worktree 在再次 claim 时也会补链，因此主树后装的依赖对旧 worktree 生效。
- **审批可执行**：`brigade_plan` 对每个 step 返回 `needs_human: [{task_id, action:"/brigade approve T-001"}]`，模型不必自己拼命令。
- **脏主树有提示**：plan 返回 `W_MAIN_DIRTY`，`context_spec.main_tree` 说明 worktree 从 HEAD 建立、主树未提交改动不可见；若 owned_paths 只存在于主树未跟踪文件里，另给 `W_OWNED_UNTRACKED` 并列出路径。
- **docs/单文件叶子建议 fast**：plan 返回 `W_FLOW_FAST`；fast 只跳过合并候选，不跳过人工审批。
- **按工作区隐藏工具**：非 Git 工作区里 8 个 `brigade_*` 工具不进入模型工具表（它们只会返回 `E_NOT_REPO`），也不再注入 prompt；需要启用时看 `/brigade doctor` 与 `E_NOT_REPO` 的修复指引。Git 工作区照常注册。每个工具 schema 只在真正可用时计费。
- **schema 精简**：8 个工具 parameters 从 8,707 压到 6,974 字符（约 -19.9%；含描述的完整定义 10,687→8,954，0.19.0 实测），字段与约束不变，只删掉字段名已说明的描述。
- **工具结果紧凑 JSON**：`brigade_*` 返回给模型的 JSON 不再缩进（落盘文件仍保持可读排版）。
- **注入预算**：会话协议段 1,798 字符（预算 ≤1,800），全文 5,480 字符按需经 `help` 获取；节点注入按 `[goal]/[last]/[note]/[ev]/[docs]/[inbox]/[board]/[impact]/[accept]` 条目降级，不再整段读 `_memory.md`。
- **工具结果可被 Host 严格序列化**：每个结果返回前做一次 JSON 归一化（丢弃 `undefined` 字段）；真实 `abandon` 曾返回 `salvage_ref: undefined` 被 Host 判 `value is not lossless JSON`。
- **提示注入按会话解析**：全局 prompt 段落用 `agents.currentInitiator()` 解析当前 agent。当前 root 会话树有活跃 step 时，根得到协议、未绑定子会话得到未绑定段、绑定节点得到 `[node]/[accept]` 块；无活跃 step 的根只得到 171 字符的可用提示，非 Git 不注入（保留 `nonGitSection()` 供 doctor 与测试）。不再依赖 `agent.ctx` 注册与宿主进程 cwd。
- **非 Git 工作区有指引**：所有工具返回 `E_NOT_REPO` 并给出 `git init && git add -A && git commit -m init`；`/brigade doctor` 输出同样的启用步骤。
- **所有写操作单写入**：plan / update / post / evidence / close / merge 以及 `/brigade` 人裁命令都经过 `withRepoWrite` / `withAgentQueue` / `withMainBarrier`；另一活进程持锁时它们 fail closed（`E_COORDINATOR_REQUIRED`），锁失败不留粘滞 busy。
- **无进展会停**：`brigade_evidence`/`brigade_close` 连续 3 次指纹不变（HEAD + 工作区状态；写 note 不清零）⇒ 节点 `blocked` + `F-stall`，不把同一轮重试当进展。
- **容器完成随发布落盘**：merge、fast 发布与 recover 都在元数据提交前触发容器级联，容器 `done` 与该次发布同一提交，不再留下未提交的注册表改动；同一批次 plan 的父子节点持久化按父子深度排序，不依赖任务号长度/字典序。
- **可观测**：`/brigade metrics` 由注册表、账本、通信与收据直接算出 M-success / M-reuse / M-abandon / M-noise / M-lesson-hit / M-impact-ratio / M-consumed / M-human；只展示，不自动收紧规则。

## 测试

```powershell
cd packages/dsh-brigade
node test/smoke.mjs    # happy path，12 阶段
node test/faults.mjs   # 故障注入：11 阶段（崩溃点 + patch-id 恢复 + 命令级 recover/abandon）
node test/protocol.mjs # 配方模板 / 收据失效 / shared 义务 / resolved / serial_after / root 委派 / level-kind
node test/governance.mjs # 资源锁 / E_IMPACT_REQUIRED / 档位 / grant / max_files 声明 / E_STEP_TOO_BIG / F-stall / metrics(acked) / 容器自动完成（含同长 ID），18 阶段
node test/perf.mjs     # A11 实测：1000 节点冷重建 ~50-55ms / 缓存加载 0.2ms / 写域扫描 0.2ms
node test/bench.mjs    # 可选基准：规模梯度 / 固定开销 / 空仓与 1000 节点工具 / 1000 节点 plan（不在 npm test 内）
node test/concurrency.mjs # 第二活进程持锁 fail-closed / 无粘滞 busy / 队列拒绝
node test/adoption.mjs  # 无活动时提示 / 活跃 root 树注入 / doctor / 工作区 gate / schema 预算，15 阶段
node test/hardening.mjs # 中文路径 close+merge / reserve 复算亲和与续用会话 / judge AC / 返工门 / guard 作用域 / board 列表 / 中文理解门 / compact 查询 / 容器级联提交 / 容器免 read_only / 旧 worktree 分支冲突拒绝，27 阶段
node test/handoff.mjs  # 交接摘要 / last_summary 落盘 / 分支 docs 索引 / request→unread→ack / 紧凑 JSON，6 项
node test/automation.mjs # 自动化租约：边界、自动审批、撤销、无 --merge 拒绝、--approve-planned 采纳，7 阶段
node test/ui.mjs       # 右栏面板路由 / token / 审批 / roots 脱敏，14 项
```

`smoke` 在系统临时目录建一次性 Git 仓库，跑完 plan → `/brigade approve` → reserve → bind → 写 → note → evidence → close → merge（双亲 P 断言）→ fast 发布 → 重叠拒绝 → 子会话丢失拒绝 → board。
`faults` 让每个崩溃点上的子进程真实死亡（`exit 97`），再由父进程从磁盘恢复并断言：工作树保留、checkpoint 提交被 adopt 但节点仍是 doing、未验证候选被清理且不 done、prepared 候选 ff 后 done、fast ff 后补 done、身份不符的 intent 保持 pending。

`protocol` 覆盖：模板预填 `read_only`、改契约后旧收据被拒、自己的 `shared` 区仍需 assess、close 引用才 `resolved`、同 agent `serial_after` 链式原子合并、注入含 `[level]`。
`adoption` 覆盖中途启用（bootstrap 建库/基线提交、worktree 清单 junction、已有 worktree 重新 claim 时补 `.venv`）、全局 prompt 段落按当前 agent 解析（无活动时指针、本 root 活跃树才给协议、绑定节点块、同仓其他 root 不继承），以及 `/brigade doctor` 与 `E_NOT_REPO` 的启用指引。
`concurrency` 用第二个真实进程持有 `.brigade.lock`，断言 update/post/人裁命令都返回 `E_COORDINATOR_REQUIRED`、失败后无粘滞 busy、持锁进程退出后同一写入成功，并验证 `E_AGENT_BUSY`/`E_MERGE_BUSY`。
`governance` 覆盖资源锁、L1 档位下的 `E_IMPACT_REQUIRED`、`/brigade tier`/`grant`/`metrics`、`E_STEP_TOO_BIG` 的 patch 恢复与 `max_files` 声明上限、`F-stall` 停止（写 note 不清零）、handoff、主树误写诊断、runtime 身份、容器自动完成（含同长度任务号的父子批次）、wait-for 环拒绝；`handoff` 覆盖节点摘要与 docs 索引、close 摘要落盘、request/unread/ack 闭环和紧凑 JSON；`automation` 覆盖租约的四种边界（paths / max_files / prefix / 无 --merge）、自动审批、撤销后回到 `E_APPROVAL_REQUIRED`，以及既有 planned step 在 `--approve-planned` 下的采纳与拒绝原因；`perf` 打印 1000 节点的重建与写域扫描时间。十一个套件中 `concurrency` 使用第二进程，`adoption` 覆盖 prompt 注册/工作区 gate，`ui` 覆盖右栏面板路由，其余为模块级测试；均不覆盖真实 Host 多 agent 并发或 Git 子进程被 OS 杀掉后的孤儿处理。

## 边界

`IMPLEMENTATION.md` §8「已知边界」逐条列出限制。当前重点：

- 协调器是「独占锁文件 + pid 判活」的单写入 fail-closed 机制，不是内核锁或 Git 子进程监督；plan / update / post / 证据 / close / merge / 人裁命令都经过同一把仓库锁，`close`/`merge`/`evidence` 的 AC 期间也会持锁，多个 agent 的 AC 实际串行执行。
- shell 写检测是工具名/路径/命令文本的启发式，`node -e`、`python -c` 内部写看不见；judge 只做词法和计数，不判语义。
- fast 发布在候选变更集与主线不相交时可自动 rebase 到新 main、重跑 AC 后发布；相交返回 `E_MAIN_BASE_MOVED`。完整合并遇到 unowned commit 仍返回 `E_MERGE_UNOWNED_COMMITS`，交人工 salvage。
- `M-*` 有 `/brigade metrics` 快照，但没有由指标驱动的自动降档；多底座 `E_PROVIDER_CONFLICT` 未实现（本插件不消费 provider 槽）。
- `.derived/` 是可重建投影、不提交；`collapse` 模式已删除，单子用 `direct` 建 step。

## 目录

```
packages/dsh-brigade/
├── package.json          # dsh.bundle.patch → cordis.patch.yml
├── cordis.patch.yml      # 挂载 host 插件（含可注释的 config）
├── README.md / IMPLEMENTATION.md / INSTALL.md / CHANGELOG.md / LICENSE
├── lib/                  # 27 个模块
│   ├── index.js / runtime.js / context.js      # 入口装配 / 运行代码身份 / 有效 cwd
│   ├── store.js / coordinator.js / git.js      # 注册表 / 单写协调 / Git 封装
│   ├── tools-plan.js / tools-work.js / tools-merge.js / tools-post.js
│   ├── guard.js / gate.js / ignored.js / automation.js
│   ├── approve.js / reviews.js / comms.js / recovery.js
│   ├── inject.js / panel.js / http.js / client.js / commands.js
│   └── toolkit.js / compact.js / handoff.js / util.js  # 共享机制 / schema 压缩 / 交接摘要 / 基础助手
└── test/                 # 11 个套件 + 2 个辅助进程
    ├── smoke.mjs / faults.mjs / protocol.mjs / governance.mjs / perf.mjs / bench.mjs
    ├── concurrency.mjs / adoption.mjs / hardening.mjs / handoff.mjs / automation.mjs / ui.mjs
    └── runner.mjs / lock-holder.mjs
```
