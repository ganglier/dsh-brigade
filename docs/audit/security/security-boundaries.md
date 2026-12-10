# 安全与授权边界审计（T-002）

## 结论先行

brigade 的四条写路径——`brigade_claim`、`brigade_close`、fast publish、`brigade_merge`——在“发布到主树”这一不可逆动作上确实做到了“没有当前人工批准就不落盘”：claim 阶段拒绝无批准或已过期的节点，fast publish 在真正 fast-forward 前再查一次，merge 在构建候选前逐节点复查。批准语义由唯一的 `approved()`/`approvalProblem()` 实现收口，默认 24 小时过期，可通过 `approvalTtlHours: 0` 关闭过期。发布动作只接受 `git merge --ff-only`，不产生 merge commit，历史上不满足快进就整次拒绝。

但这套门禁的定位是**协作治理（cooperative governance）**，不是对抗性安全边界。`approval.by === "human"` 只是注册表 JSON 里的一个字符串，没有签名、没有宿主证明；能绕过 guard 的 shell 写法或能直接落盘 registry 的进程都可以“伪造”一次人类批准。此外 `close` 本身不复查批准，HTTP 批准路由没有鉴权，root 会话的写域限制基本为零。因此对开源发布的含义是：它可以防“模型自作主张发布”，不能防“有意识的本地攻击者”。

## 四条路径

| 路径 | 触发点（文件:行） | 无授权行为 | 过期行为 | 证据测试（文件:行） |
|---|---|---|---|---|
| claim（reserve / bind） | `packages/dsh-brigade/lib/tools-plan.js:818-827`（reserve）、`:1050-1059`（bind） | 拒绝，`E_APPROVAL_REQUIRED` | 拒绝，`E_APPROVAL_STALE` | `packages/dsh-brigade/test/hardening.mjs:374-401` 只覆盖过期分支（:398）；无批准分支仅文档有描述，测试未覆盖 |
| close（checkpoint） | `packages/dsh-brigade/lib/tools-work.js:601-682`；状态推进在 `:839-845` | **不检查批准**，照常提交 worktree 并置 `merging`/`doing` | 同样不检查；留待 publish/merge 兜底 | `packages/dsh-brigade/test/smoke.mjs:154-157`（close → merging） |
| fast publish | `packages/dsh-brigade/lib/tools-work.js:930-939`（发布前复查）；`:997-1000` 执行 ff | 拒绝，返回 `E_APPROVAL_REQUIRED` | 拒绝，返回 `E_APPROVAL_STALE` | `packages/dsh-brigade/test/smoke.mjs:186-204` 覆盖成功路径；**无负向用例** |
| merge（full 集成发布） | `packages/dsh-brigade/lib/tools-merge.js:116-125`（逐节点复查）；`:277-280` 执行 ff | 拒绝，返回 `E_APPROVAL_REQUIRED` | 拒绝，返回 `E_APPROVAL_STALE` | `packages/dsh-brigade/test/smoke.mjs:159-163`（P 双亲 + ff）；`packages/dsh-brigade/test/faults.mjs:197-208`；负向用例缺失 |

`brigade_close` 不查批准是有意还是遗漏，代码里没有注释说明。它的后果被两处兜底吸收：full 节点 close 只把提交写进 agent 分支，真正进主树必须过 merge 的 `approvalProblem`（`tools-merge.js:116`）；fast 节点 publish 前还有一次复查（`tools-work.js:930`）。所以“无批准不发布”成立，但“无批准不产生提交”不成立——批准的时效是从 claim 起算的，一个 24 小时前批准的节点可以在过期后继续 close 并留下 checkpoint 提交，只是永远发布不出去。

## 门禁实现

批准的唯一判据是 `toolkit.js:237-239`：

- `approved(node)` 只判断 `node.approval?.by === 'human'`，没有校验写入者、没有签名、没有一次性 token。
- `approvalProblem(node, ttlHours = 24)`（`toolkit.js:250-257`）先查有无批准（`:251` 返回 `E_APPROVAL_REQUIRED`），再解析 `approval.at`：解析不出时间或超过 TTL 都返回 `E_APPROVAL_STALE`（`:254-255`）。TTL 为 0 或负数时 `hours > 0` 不成立，过期检查被整体关闭。

批准从哪里来：`approve.js:26-48` 的 `approveSteps` 是唯一实现，`:42` 写入 `approval: { by: 'human', at: nowIso(), note }`，`:43` 把 `planned` 推进为 `ready`。两个入口共用它：`commands.js:89-98` 的 `/brigade approve`，以及 `http.js:89-112` 的 `POST /brigade/approve`（面板按钮）。两个入口写出的字段完全一致，这一点由 `ui.mjs:145-152` 断言。

计划侧的反自批：`tools-plan.js:710-720` 在创建节点时强制 `status='planned'`、`approval=null`，并追加 `W_APPROVAL_PENDING` 警告；注释（`:710-713`）明确写了“fast 步骤更要人批，因为它直接进主树”。claim 的两个入口都在状态检查之前先查批准（`tools-plan.js:818` 在 `:828` 之前；`:1050` 在后续状态流之前），所以一个未批准的 planned 节点报的是 `E_APPROVAL_REQUIRED` 而不是“状态不对”。

发布原子性：`git.js:377-380` 的 `fastForward` 固定使用 `['merge', '--ff-only', ref]`。fast publish 在 `tools-work.js:997-1000` 调用它，失败即 `E_MAIN_BASE_MOVED`；merge 在 `tools-merge.js:277-280` 调用它，失败即整次拒绝并回收集成 worktree。full 路径的候选本身由 `--no-ff` 合成双亲提交（`tools-merge.js:210`），随后仍用 `--ff-only` 把候选搬上主树，因此“验证对象 == 发布对象”在 git 层面可证。配套的还有：主树基线漂移拒绝（`tools-work.js:972-979`、`tools-merge.js:266-269`）、候选提交可达性（`tools-merge.js:153-155`）、close 证据必须对应当前 `node_head`（`toolkit.js:226-234`、`tools-merge.js:145-147`）。

## 已知绕过面

1. **root 会话基本不受写域约束。** `guard.js:275-332` 对 root 直接 `return undefined`：只做两件事——若存在覆盖该路径的未完成 step 则报 `E_DELEGATE_REQUIRED`（`:275-291`），以及记录 root 日志、广播重叠（`:292-331`）。root 写“没有待办节点占用”的任意路径不会被拦。`enforceRootDelegation: false`（`guard.js:276`）还能把唯一的委托门也关掉。
2. **`approval.by` 是普通字符串，可被铸造。** 工具层确实禁止写 `brigade/`（`guard.js:237-247`，root 也拦），但这是“工具调用”级拦截，不是文件权限。任何能绕过工具层写盘的进程（编辑器、另一个非 brigade 会话、CI 脚本）都能直接把 `by` 写成 `human`。门禁没有校验 note、没有宿主侧签名，也没有一次性 token。
3. **shell 内的写不可见。** `guard.js:141-161` 的 `shellWriteTargets` 只是命令名 + 引号 + 重定向的正则启发式，代码注释（`guard.js:4-7`）自己承认“never the inside of a shell”。例如 `node -e "fs.writeFileSync('brigade/registry/T-002.json', ...)"`、`python -c "open(...)"` 都不命中 `looksLikeWrite`，guard 直接放行。这意味着第 2 条的“铸造批准”在 root 或任何已绑定的子代理上都有可执行路径。
4. **HTTP 批准路由没有鉴权。** `POST /brigade/approve`（`http.js:89-112`）只校验 root 路径存在 `brigade/registry`（`http.js:31-47`），没有会话、token、Origin/Referer 或 CSRF 校验；注释只说它是“同源 loopback 路由”（`http.js:5-8`）。本机任意能访问该端口的客户端都可以提交批准。
5. **过期可被配置关闭。** `approvalTtlHours: 0` 使 `approvalProblem` 永远不返回 `E_APPROVAL_STALE`（`toolkit.js:255`）；插件默认值未在 `index.js:60` 声明，靠 `approvalProblem` 的默认参数 24 兜底。运维若为图省事关掉过期，批准就变成永久授权。
6. **负向用例缺口。** `E_APPROVAL_REQUIRED` 在整个仓库只出现在 `toolkit.js:251`、`panel.js:32`、`inject.js:133` 与文档中，没有任何测试断言它；`E_APPROVAL_STALE` 也只有 `hardening.mjs:398` 一处。merge 与 fast publish 的批准拒绝分支没有对应测试。门禁正确性目前靠代码审查而非回归测试保证。
7. **guard 自身的误拦会诱发“找绕过”。** 本次审计实测：把 shell 输出重定向到 `$env:TEMP\...` 被判 `E_OUT_OF_DOMAIN`；`New-Item -ItemType Directory` 把 `-ItemType` 当成目标路径；`Write-Output EXIT=$LASTEXITCODE` 因带引号被当作写目标。误拦越频繁，代理越倾向改用 guard 看不见的写法（第 3 条），这是治理模型的结构性风险，不是单个正则的 bug。

## 对开源的影响

1. **可公开承诺的边界要写清楚。** 可以写“模型无法在无人工批准时把提交发布到主树，且发布只能是 fast-forward”；不能写“人类批准不可伪造”。建议在 README/SECURITY.md 里把威胁模型定为“防误操作与防模型越权”，明确攻击者若已能写文件系统则不在防护范围内。
2. **批准需要可验证的来源。** 最小改动是把 `approval` 从裸字符串升级为宿主签发的一次性 token（或对 `by/at/node_id/base_commit` 的 HMAC），`approvalProblem` 校验签名与绑定关系；HTTP 路由加同源 token，命令入口保留人工交互。否则“human-only”只是命名约定。
3. **补齐负向测试。** 至少三条：未批准 claim → `E_APPROVAL_REQUIRED`；过期 merge → `E_APPROVAL_STALE`；过期 fast publish 不产生主树提交。这三条正是对外承诺的核心，当前都没有自动化保护。
4. **root 与 shell 的边界要在文档中显式化。** root 是编排者，不是沙箱；shell 是不可解析的。对贡献者应说明：`brigade/` 的只读由工具层保证，直接改文件系统不在保证内；CI 可用 `git log` 的 `--ff-only` 线性历史 + 注册表批准时间做二次审计。
5. **降低误拦、减少绕过动机。** 把 shell 目标解析从“引号里的一切”改为“路径存在性 + 明确的写命令白名单”，并在拒绝信息里区分“真实越域”和“无法判定”。误拦与绕过是一对共生问题，只修一边不会让边界更安全。

## 证据附录

- AC-1：在 worktree 根执行 `node packages/dsh-brigade/test/governance.mjs`，输出 `GOVERNANCE OK — 15 phases`，退出码 `EXIT=0`（本次会话实测）。
- 过期批准拒绝：`hardening.mjs:374-401`，`staleClaim.code === 'E_APPROVAL_STALE'`（`:398`），刷新批准后可 claim（`:399-401`）。
- merge 的 ff 发布：`smoke.mjs:159-163`，`P` 为双亲提交且代码进入主树；`faults.mjs:197-208` 验证 crash 后 prepared 候选仍能发布。
- 基线漂移拒绝：`concurrency.mjs:245-249`，`E_MAIN_BASE_MOVED`。
- 批准写入口径一致：`ui.mjs:145-152`，`POST /brigade/approve` 后 `approval.by === 'human'`。
- 本次审计只读源码与跑测试；未修改 `lib/` 或测试文件，唯一写入为本文件。
