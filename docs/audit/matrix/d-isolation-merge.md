# d-isolation-merge：L1 隔离与合并 · 设计对实现审计

范围：docs/v3-05、docs/v3-06、IMPLEMENTATION.md、CHANGELOG.md 对 packages/dsh-cowork/lib 与 test。
方法：只读。错误码用全 lib 正则提取全集后与 v3-06:120-165 表逐一对差；行号为审计时实际行号。
现场事实：cowork/registry/T-005.json 已 status=done、merge.commit=f8a0349c、merge 证据两段 phase=merge；cowork/.derived/operations-done/ 中 T-005 的 claim-sync / full-claim / checkpoint(OP-20261208-274055) / full-integration(OP-20261208-a70c9e) 全部 completed，cowork/operations/ 当前为空（无遗留 pending op）。

| # | 设计条目（文档:行） | 实现位置（文件:行） | 判定 | 证据/问题 |
|---|---|---|---|---|
| 1 | v3-06:147 审批只能来自人（命令/UI） | lib/http.js:89-112；lib/approve.js:40-44 | 偏差（高危） | POST /cowork/approve 无 token、无来源校验，只校验 id 以 T- 开头；approveSteps 一律写 by:"human"。同机任意进程（含子代理 shell 里的 curl 或 node 脚本）可代签 full 节点审批，也可绕过 fast 发布前那次复查 |
| 2 | v3-05:62,65 guard 只看工具名+目标路径；内嵌写拦不住，靠 §7 兜底 | lib/guard.js:141-161 | 偏差 | 识别范围只有少数 PowerShell 写 cmdlet、重定向符号与 git 的三种工作区撤销动作；git push、git commit、git -C 主树 reset --hard、node -e、python -c 全不识别。子代理可直接改主树或推远端，而 §7 的范围校验建立在 agent 分支提交上，根本不触发 |
| 3 | v3-05:61,75 worktree 物理隔离；归一化要做 realpath/reparse 检查 | lib/guard.js:81-95 | 偏差 | targetPathOf 对绝对路径先剥 worktree 前缀、再剥 mainRoot 前缀（L91），无 realpath、无"必须位于 worktree 内"断言。写主树绝对路径且落在自己写域内即放行，隔离退化为"依赖 agent 不写绝对主树路径" |
| 4 | v3-06:120-165 错误码表（51 个） | 全 lib 实测 67 个码 | 偏差 | 文档有代码无：E_PROVIDER_CONFLICT（v3-06:136，全 lib 0 命中）。代码有文档无 13 个：E_APPROVAL_STALE(toolkit.js:245-255)、E_REVIEW_REWORK(tools-merge.js:110)、E_GIT_FAILED(git.js:51)、E_NO_PROGRESS、E_WORKTREE_MISSING、E_AC_FAILED、E_PLAN_VAGUE、E_BASELINE_REQUIRED、E_DEPTH_EXCEEDED、E_CONTAINER_ONE_CHILD、E_CONTAINER_NOT_EXECUTABLE、E_INTERNAL、E_NOT_REPO |
| 5 | v3-05:96,149 done 永不先于发布；元数据只在 ff 后提交 | tools-work.js:997-1017；recovery.js:124 | 偏差 | ff 在 L997，markOperation(published) 在 L1001，元数据 commitPaths 在 L1012。L1002 或 L1012 失败即"主树已前进、工具返回错误、registry 未提交"，只能靠 recovery 的 fast-publish 分支补提交（CHANGELOG.md:3-5 记录的正是这类事故） |
| 6 | v3-05:96 状态写入滞后由启动恢复补写 | tools-merge.js:281-298；recovery.js:152 | 部分符合 | published(L282)、done(L285-293)、commitPaths(L294)、cleanup 与 complete(L297-298) 的顺序里，L294 失败是同一窗口；恢复能补记账，但调用方看到的仍是失败，且节点已 done |
| 7 | v3-06:178,189 A8/A19 证据必须精确对应提交 | toolkit.js:170；tools-plan.js:410 | 部分符合 | 证据绑定（commit、dirty、HEAD）确实实现；但判据只有 exit===expect，plan 只校验 cmd 非空。写 exit 0 或 true 的命令恒真通过，close 无法区分"测过"与"没测" |
| 8 | v3-06:129-130 AC 必须是宿主可执行判据 | toolkit.js:103-139 | 部分符合 | judge 读被取证 worktree 里的 judge.file；min_han、min_rows、must_cite 全由 agent 自己写的那份文档满足，等于自证。文档把 judge 说成"可判定"，未写自证边界 |
| 9 | v3-06:192 A22 合并后语义冲突必须在 P 上暴露 | tools-merge.js:230-241 | 部分符合 | P 上重跑的是各节点原有 AC；AC 若不覆盖跨节点行为，语义冲突照样全绿。A22 成立的前提是"AC 已覆盖集成路径"，文档未声明该前提 |
| 10 | v3-05:198-200、v3-06:187 fast 也不得先写主树再验证 | tools-work.js:927-1018 | 部分符合 | fast 有 F 上验证、写域校验、ff，但没有集成候选 P，也没有 E_MERGE_UNOWNED_COMMITS 的归属检查；全仓用 fast 时唯一的跨 agent 语义闸门不存在，文档未提示这一降级 |
| 11 | v3-05:62 三层边界表（worktree + guard 工具调用） | lib/guard.js:18-19 | 部分符合 | 只挂文件类工具与 pwsh/bash 等 shell 名；新插件或 MCP 的写工具不在 PATH_TOOLS 内即完全不受隔离，属默认放行 |
| 12 | v3-06:110-119 合并是 root 的调度动作 | lib/index.js:51,105,110 | 符合 | ROOT_ONLY 含 cowork_plan 与 cowork_merge，可见性按 isRootAgent 过滤；子代理看不到 merge |
| 13 | v3-05:121 ff 前必须重跑快照 nodes 全部 AC | tools-merge.js:232-241,277 | 符合 | P 上逐节点跑 AC；L236-241 校验 HEAD 未动、工作区无残留；全绿才 L277 ff |
| 14 | v3-06:187、v3-05:149 fast 发布前复核审批与写域 | tools-work.js:930,988-997 | 符合 | claim 时 L1050-1058 查一次，发布时 L930 再审一次；写域用 diffNames(base,f) 判（L992-996），cowork 改动单列拒绝（L988-991） |
| 15 | v3-05:48 fast 临时工作区 done 后删除 | tools-work.js:1014-1016 | 部分符合 | 先删 worktree 与分支（L1014-1015）再 completeOperation（L1016）；删除失败会停在 published，节点已 done、op 未收口，需人工 recover |
| 16 | v3-05:168 checkpoint intent 记 patch_id，崩溃后按 patch-id 覆盖 | tools-work.js:815；recovery.js:280-305 | 符合 | beginOperation 写 patch_id；recovery 先用父提交、树、消息严格证明，再退 patch-id 唯一匹配，多命中拒绝猜测 |
| 17 | v3-05:97 协调器用 OS 内核锁，无 TTL 接管 | coordinator.js:28-84 | 部分符合 | 实为 openSync 以 wx 独占创建锁文件 + pid 存活回收（L63-75），非内核锁；崩溃进程的锁靠 pid 探测清，pid 复用窗口内可误清 |
| 18 | v3-05:97 每个 agent 一条串行 mutation queue | coordinator.js:147-168,194 | 部分符合 | withAgentQueue 与 withMainBarrier 都在 withRepoWrite 之内，后者是全局单写；AC 也在锁内跑，所有 agent 的 AC 串行，队列并发价值有限（IMPLEMENTATION.md:67 自认） |
| 19 | v3-06:113-118 merge 证据落在各节点 evidence | tools-merge.js:145,244-249 | 符合 | 成败都 supersede merge 证据并 recordEvidence(commit=P)；merge 前用 closeEvidenceOk 校验 close 证据对应 node_head |
| 20 | CHANGELOG.md:83-85 rework 让 close/merge 拒绝 | reviews.js:44-47；tools-work.js:647-650；tools-merge.js:107-110 | 符合 | 最新 verdict 为 rework 且未被后写 pass 取代即 E_REVIEW_REWORK；但该码未进 v3-06 表 |
| 21 | v3-06:8-22 八个工具面 | lib/index.js:96-105 | 符合 | plan、claim、query、update、evidence、close、merge、post 与文档一一对应 |
| 22 | v3-06:147、v3-05:73 批准与冻结解除由人执行 | commands.js:67-71,109-121,139-143 | 部分符合 | grant、override、resolve 只在 /cowork handler，无工具别名；但同一批准能力又经 http 面板暴露给任意本地调用方（见 #1） |
| 23 | v3-06:190 close 尾部保护 E_CLOSE_NOT_TAIL | tools-work.js:709-744 | 符合 | 分支已有后续节点即拒；无新变更只允许 reverify（E_NO_NEW_CHANGES，L742-744） |
| 24 | IMPLEMENTATION.md:88,137,144 故障注入自报 5 / 9 / 6+1 个崩溃点 | 代码实为 9 个 faultPoint | 文档缺陷 | tools-plan.js:1091,1114,1145；tools-work.js:823,827,1003；tools-merge.js:228,263,283。同一文件三处数字互相矛盾，读者无法判断"恢复覆盖"到底到哪 |

## 三条真实可用性问题

1. **guard 假阳与假阴同时存在。** 写判定正则把重定向符号当写操作（guard.js:145），于是命令里出现箭头写法也被当成写：本次审计跑一个只读 foreach 即被 cowork guard 拒为 E_NOT_CLAIMED；写本文件也被同一规则拦住，只能改用 .NET 文件 API 落盘（授权写入被策略误伤）。反向地，真正越权的 git -C 主树 reset 与 node -e 写 registry 却直接放行。
2. **F-stall 被自己的修复文案拆掉。** 指纹含 notes 条数（tools-work.js:119），而 fix 文案要求"写下这一轮没变化的事实"（L563、L697），加一条 note 即让计数归零，节点永远不会被判定空转。T-005 的现场记录正是这句："F-stall 计数因新增 note 而改变指纹，重跑 close 收口"（cowork/registry/T-005.json:207）。
3. **发布成功却报错，重试语义错位。** #5 与 #6 的窗口里 main 已含发布提交、节点已 done，但工具抛错；调用方按失败重试会撞 E_NOT_CLAIMED 或 E_NO_NEW_CHANGES，且此时 registry 与 main 不一致，只能靠人读懂 operations 才能收口。

## 两条错误估计

1. **"验收可证"被高估。** v3-06:178,189 证明的是"证据绑定到具体提交"，不是"验收能证明行为正确"：判据只有退出码（toolkit.js:170），写 exit 0 即过；judge 的汉字数、行数、子串全由被取证的文档自己满足。准确表述应是"无退出码 0 不算完成"，而非"无有效证据不算完成"。
2. **"恢复覆盖"被高估且文档自相矛盾。** IMPLEMENTATION.md 三处写 5 个、9 个、6+1 个崩溃点，代码实为 9 个；恢复只重放"可证明的发布"，两个发布窗口的记账断裂靠 recovery.js:124/152 补提交，而 fast 的证据 rebind 与 note 指纹交互又会让恢复后的再次 close 继续空转。结论："杀掉协调器能恢复主树"成立；"恢复后状态机自洽、无需人介入"未被证据支持。