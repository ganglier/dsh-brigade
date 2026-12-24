# dsh-brigade 全量实际使用审计（2026-12-16）

## 结论摘要

- 审计了本机 DSH 的全部 **841 个会话**（333,659,390 字节的会话日志）。其中 **85 个会话**直接调用过 `brigade_*` 或改名前 `cowork_*` 工具，共 **823 次插件工具调用**。
- 发现并修复 5 个有实际证据的问题：**guard 全局外溢**、**注入范围过宽**、**中文理解门误拒**、**board refs 类型崩溃/冻结失效**、**notes 使用错误码**。版本升到 **0.18.0**。
- 最大风险是 guard：**154 条 guard 拒绝分布在 67 个会话**，其中 **15 个会话从未直接调用过任何插件工具，却被拒绝 48 次**（全是 `E_NOT_CLAIMED`）。这不是理论风险，是已经发生的跨任务干扰。
- 注入面同样过宽：**262 个会话**的系统提示出现过 brigade/cowork 注入，但只有 85 个会话用过插件工具；**180 个从未直接调用插件的会话**仍收到了完整协议或绑定说明。其中 **113 个非 Git 会话**完全不应该收到注入。
- 以上问题不依赖语义推断，均可在原始 session 日志中逐条复核。费用数据只作背景，不归因给插件本身。

## 数据范围与方法

- 会话目录：`~/.dsh/sessions`，共 841 个 `session.v4.jsonl.zstd`。
- 直接使用判别：会话里存在 `tool/call`，工具名匹配 `^brigade_` 或 `^cowork_`。`cowork` 是 0.15.0 改名前旧名，与本插件同源，不能算作另一个插件。
- 树归属：从会话日志的 `subagent/catalog` 事件与 session header 的 `parentSession` 还原父子关系；12 个使用插件的根会话共覆盖 135 个会话。
- 注入判别：`system/message` / `developer/message` 中以 `## brigade`、`## cowork` 开头，或以 `[node] T-…` / `[re-injected] [node] T-…` 开头的注入文本。旧版 `cowork` 注入已计入。
- 费用：`~/.dsh/storages/cost-meter/ledger.json` 按 session 聚合的 `costCny`。
- 历史口径：大部分调用来自 0.15–0.17，0.17.1 的修复（reserve 不返回 context_spec、agent 复用等）在这些日志里基本没有样本；不能拿历史数据否定新版本，也不能把历史问题重复算作当前未修复。
- 本次审计的中间脚本与抽取数据只放在临时目录，结束后清理；未修改任何其他会话文件。

## 总体使用情况

根会话中的插件使用分布：

| 根会话 | 用途 | 树内会话 | 插件调用 |
|---|---|---:|---:|
| S1 | 插件检查与优化 | 42 | 357 |
| S2 | 项目开发 | 19 | 205 |
| S3 | 插件开发与评估 | 11 | 85 |
| S4 | 网页系统开发 | 11 | 7 |
| S5 | 研发负责类任务 | 16 | 30 |
| S6 | DSH 插件开发 | 16 | 24 |
| S7 | 项目开发 | 1 | 10 |
| S8 | dsh-cowork 项目开发 | 11 | 54 |
| S9 | dsh-brigade 项目开发 | 2 | 47 |
| S10 | 插件改进 | 3 | 2 |
| S11 | 验收测试与演示 | 2 | 1 |
| S12 | 项目开发 | 1 | 1 |

- 12 棵树的整树成本占账本全部会话成本的 **31.0%**。这是整棵会话树的使用成本，包含与插件无关的读代码、测试和人工往返，**不是插件开销归因**。
- 823 次插件调用中，当前 `brigade_*` 266 次，旧 `cowork_*` 557 次。60 个 cowork 会话中的问题要结合版本看，不能直接当作 0.18.0 的缺陷。

## 问题与修复

### 1. Guard 作用域外溢（P1，已修复）

证据：

- 工具结果里可匹配到真实 guard 报错 154 条，涉及 67 个会话。
- 52 个是直接调用过插件工具的会话（106 条）；另有 **15 个从未直接调用插件工具的会话**收到 48 条拒绝，且全部是 `E_NOT_CLAIMED`。
- 这 15 个会话属于 5 个使用过插件的根会话树：S4 8 个、S3 3 个、S1 2 个、S11 1 个、S10 1 个。标题/角色多为只读评审、标注、测试等。
- 按错误码：`E_NOT_CLAIMED` 73、`E_OUT_OF_DOMAIN` 65、`E_ASSESSMENT_REQUIRED` 9、`E_READONLY` 6、`E_DELEGATE_REQUIRED` 1。按工具：pwsh 104、write 39、edit 11。

根因：

- `installGuard()` 只要发现当前目录在 Git 仓库里就安装写拦截，未检查该仓库是否真的在跑 brigade 工作流。
- 子会话在第 5 步只要没有绑定节点就返回 `E_NOT_CLAIMED`；根会话只要仓库里存在计划节点就套用 `E_DELEGATE_REQUIRED`。因此，同一个仓库里其他任务（或同一根会话树里未参与 brigade 的子会话）也会被拦。
- 仅靠 `enforceGuard:false` 全局关闭不解决问题：关掉的是整个插件，不是无关会话。

修复：

- 计划节点记录 `root_session_id`；`brigade_plan` 创建节点时写入当前根会话 ID，handoff 时更新为接手根会话 ID。
- 新增 `activeWorkflowFor(nodes, facts)`：按根会话（根自身用 sessionId，子会话用 parentSession）筛出属于本次活跃 run 的未完成 step。旧节点没有 `root_session_id` 时保留原有保守行为，避免升级后绕过老计划。
- 子会话的 shell 写拦截、未绑定拒绝、根会话的 delegate/root-log 保护，都只在本次活跃 run 的 scope 内生效。
- `E_NOT_CLAIMED` 的 fix 提示同步改为“不要设置 agent_target，优先复用 `affinity.selected_session_id`”，避免继续诱导新建会话。

验证：

- 新增测试：其他根会话的无绑定子 agent 写/推送不受拦截；当前根的子 agent 仍被拦；无关根不会写 brigade root-log。
- 全套 `npm test --silent` 通过（见“验证”）。

限制：

- 旧节点没有 `root_session_id` 时无法可靠判断归属，只能按全仓口径继续生效；新建计划开始才享受精确隔离。历史活跃计划建议重规划或结束，不要指望自动回填。

### 2. 注入范围过宽（P1，已修复）

证据：

- 262 个会话的系统提示中扫到过 brigade/cowork 注入。
- 其中只有 82 个会话直接调用过插件工具（另有 3 个直接调用会话未扫到注入）；**180 个会话从未直接使用插件工具**。
- 按注入类型（同一会话可叠加）：root 84 个、13,800 次 assistant 调用；unbound 22 个、1,082 次；bound 62 个、2,142 次；非 Git 113 个、8,669 次。
- 非 Git 会话占注入会话的 43%（113/262）；它们根本不能使用仓库相关工具，却仍收到说明。

根因：

- `brigadePromptFor()` 没有判断仓库是否存在活跃工作流：Git 仓库里的任意根会话拿完整协议，任意子 agent 拿 unbound 说明；非 Git 目录拿非 Git 说明。
- 这些段每次组装系统提示都会进入请求前缀，历史累计调用次数越大，浪费越大。

修复：

- 非 Git 目录默认不再注入；`nonGitSection()` 仍保留用于 `/brigade doctor` 与测试。
- Git 仓库内，没有活跃 run 的根会话只收到 171 字符的入口提示（`availableSection`），不再拿 1,786 字符完整协议；存在活跃 run 但 `root_session_id` 不属于自己时也不注入。
- unbound 说明只在本次活跃 run 的 scope 内注入；已绑定子 agent 的按节点注入保持不变。
- 新增 `availableSection()` 并更新 adoption/hardening 测试与文档。

限制与估算：

- 没有做线上 A/B。历史日志里的段长度来自不同版本，因此不能把“旧字符数”和“新字符数”直接相减得到节省量。可确定的是：113 个非 Git 会话共 8,669 次 assistant 调用不再重复携带 218 字符说明；其他根会话的提示从完整协议缩到 171 字符，直到真正进入活跃 run。
- 没有 `root_session_id` 的历史节点沿用保守 fallback，会继续按全仓口径触发根协议/unbound 注入；新建计划开始才享受精确收缩。
- 所有 8 个 brigade 工具仍在任意 Git 仓库注册。这不是本次修复范围，但会是下一步可测的上下文开销来源；如何在不影响首次发现的前提下隐藏工具，需要再设计。

### 3. 中文理解门误拒（P0/P1，已修复）

证据：

- `E_UNDERSTANDING_AMBIGUOUS` 在 claim 的 bind 阶段失败 39 次（claim 合计失败 42 次）。
- 其中 31 次为 `not_do is not drawn from scope.out`，8 次为 `goal/not_do are a verbatim echo of intent/scope.out`。
- 典型例子：T-326 的 `scope.out` 是“不改其它页面或能力镜像 / 不改后端源码”，子 agent 写“不改后端/其它页面/能力镜像；不写范围外文件；不在主树 commit”。语义边界完全覆盖，但旧分词器只认 ASCII token，整段中文没有共享 token，于是误拒。

根因：

- `tokenize()` 的正则只匹配 `[a-z0-9_@./-]{2,}`。中文任务中的 scope 与复述没有 ASCII 交集，结构理解门就退化成形式比对。
- 原文 `goal / not_do` 与 `intent / scope.out` 完全逐字复制仍然应该拒绝；这个规则不是误报来源。

修复：

- 分词器在 ASCII token 之外加入 CJK 连续片段的二元组；对“不改 / 不做 / 不写 / 不修改 / 文件 / 范围”等停用 bigram 在重叠判断时忽略。
- 保留 verbatim echo 的精确拒绝逻辑。
- 新增“中文改写通过、逐字复述仍拒绝”的测试。

限制：

- 这仍是结构性启发式，不是语义理解。共享通用 bigram 有理论上的误放风险；当前实现优先消除已经发生的假阴性，靠停用表压低明显误放。后续可考虑让 scope.out 显式列出不可改文件/模块名，提高可判定性。

### 4. Board refs 类型崩溃、freeze 失效（P1，已修复）

证据：

- 一次 T-314 安全评审会话的 close 连续报 `E_INTERNAL | brigade_close: (entry.refs ?? []).some is not a function`；该 run 还有 `E_REV_CONFLICT`、`E_EVIDENCE_MISSING`、`E_AC_UNDECIDABLE | a note needs one_line`。
- 根因与错误时间线可在该会话的 tool/result 中直接看到。

根因：

- `createBoardEntry` 把 `tags`、`refs` 用裸逗号串写入 Markdown（空值就是空字符串）。
- `parseMarkdownDoc` 只有看到 `[...]` 才解析成数组；裸字符串会原样返回。
- `listBoard` 不做归一化，导致 `freezeFor` 的 `Array.isArray(refs)` 永远为 false，freeze 实际上不做任何检查；`tools-work` 的 close 把 refs 当数组调用 `.some`，直接抛 TypeError。

修复：

- `listBoard` 用 `asList()` 归一化：数组保留，字符串按逗号切分并 trim，空值变 `[]`。旧 board 文件无需迁移。
- `createBoardEntry` 改为写入 `[...]` 形式，新增数据不再产生裸串。
- 新增对旧格式（空 refs、单 ref、多 ref）与 freeze 生效的回归测试。

### 5. notes 错误码与 schema 说明（P2，已修复）

证据：

- update 因缺 `one_line` 失败并报 `E_AC_UNDECIDABLE` 共 12 次。
- 实际原因是调用参数缺字段，却被错误归类为“验收项不可判定”，会误导 agent 去改验收项而不是补 note。

修复：

- 改为 `E_INVALID_INPUT`。
- 在 notes 数组 item 的 schema 中加入说明：每条需要 `one_line`，并列出 `kind` 等可选项。`compactTool` 只删顶层 property 描述，因此这条提示在 compact schema 中仍可见。
- 不改 note 的业务语义。

## 历史版本中已处理、但本次仍能观察到的项

这些是审计背景，不应算作 0.18.0 新发现：

- 81 次 reserve 中 66 次成功，且这 66 次全部带 `context_spec`（其中 59 次带 `agent_target`）；117 次 bind 中成功 70 次，也都带 `context_spec`。`affinity.selected_session_id` 在全部 198 次 claim 中为 0 次。说明历史运行根本没有用上会话复用，不能用历史数据验证 0.17.1 的复用修复。
- 179 次 query 全部没有传 `compact` 参数；历史 `brigade_query` 平均返回 2,725 字符。新版本的紧凑输出同样需要新会话验证。
- 最常见错误中，`E_REV_CONFLICT` 14 次、`E_EVIDENCE_MISSING` 27 次、`E_RECOVERY_REQUIRED` 7 次，多是 expected_rev 过期、证据不足等可重试状态，错误信息已给出动作；它们是使用摩擦，不是新代码缺陷。

## 验证

运行目录：`packages/dsh-brigade`

```
npm test --silent
```

全部 10 个套件通过：

- SMOKE 12 阶段
- FAULT 11 阶段
- PROTOCOL 14 阶段
- GOVERNANCE 18 阶段
- PERF 通过
- CONCURRENCY 7 阶段
- AUTOMATION 7 阶段
- ADOPTION 15 阶段
- HARDENING 26 阶段
- UI 14 项检查

`hardening` 新增覆盖：guard 根作用域与 shell 写拦截、board refs 旧格式/冻结、中文理解门、notes one_line、注入范围。`adoption` 同步更新注入预期并加入无节点时的入口提示测试；`governance` 增加 handoff 后 `root_session_id` 断言。

## 交付状态与限制

- 改动集中在 `packages/dsh-brigade/`，版本号 0.18.0；本机 profile 对该包是 junction，源码改动对新会话即刻生效。
- 本轮改动与审计报告已纳入 0.18.0 的本地提交，未推送；工作区原本另有大量无关改动与删除，未触碰。
- 审计统计来自工具调用结果文本和结构化 session 事件，不是仪表盘埋点；“guard 拒绝 154 条”只统计能被精确前缀识别的结果，其他错误用错误码聚合，可能混入同一调用的多次重试。
- 费用是账本按整棵会话树汇总，不能拆出“纯插件成本”。注入次数是会话级近似，非逐请求抓包。
- 无 0.18.0 线上 A/B；后续建议在新会话中复测：无关子会话是否仍被拦、旧计划迁移后的 scope、根会话提示长度、真实 agent 复用率。

## 后续建议（未在本次实施）

1. 新版本上线后先跑 2–3 个新计划：确认无关 root/子会话不再收到 `E_NOT_CLAIMED`，并用 session 日志复查 0.18.0 的 guard 命中。
2. 对仍活跃的旧节点做迁移方案：要么要求重新 plan，要么在设计允许时从 root-log 回填 `root_session_id`；在新旧混合期间接受保守的全仓作用域。
3. 评估按活跃 run 隐藏 8 个 brigade 工具定义；需要先解决“新仓库如何发现插件”的首次使用路径，否则容易伤害可发现性。
4. 继续观察 `E_REV_CONFLICT`/`E_EVIDENCE_MISSING` 的重试模式；如占比高，可考虑在工具层自动刷新 expected_rev 或前置 evidence 检查。
5. 为 0.17.1/0.18.0 的新特性做会话级 A/B：reserve 不再返回 context_spec 后的真正上下文成本、selected_session_id 的复用率、紧凑 query 的实际采用率。
