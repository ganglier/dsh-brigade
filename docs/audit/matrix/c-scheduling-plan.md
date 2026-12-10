# C · 调度 / 计划分层 / 复用 · 设计 ↔ 实现对照矩阵

> 只读审计产物；与 `docs/audit/state/state-vs-design.md` 的 #3/#4 互证但独立取证。行号为当前工作树。
> 判定：`一致` / `部分一致` / `不一致` / `未实现` / `文档缺失` / `文档歧义` / `实现多出码`。

| # | 设计条目（文档:行） | 实现位置（文件:行） | 判定 | 证据/问题 |
|---|---|---|---|---|
| 1 | `cowork_plan` 入参含 `contracts[]`，契约 join 决定 A5 精确列旧版本（v3-06:27、v3-06:175） | `packages/dsh-cowork/lib/tools-plan.js:380` | 不一致 | `normalizeInput` 写死 `contracts: []`，**`input.contracts` 被整体丢弃**；节点无契约声明 → `nodesUsingContract`（`lib/store.js:281`）与 guard 的契约义务恒空。只有事后 `cowork_update` 能补（`lib/tools-work.js:388`），A5 不能从 plan 侧成立。 |
| 2 | 容器必须 ≥2 子节点，单子登记被拒 + "折叠或补第二块"（v3-09:21 R-B、v3-09:119 L-02、v3-06:31） | `tools-plan.js:618-621`、`:724-742`、`lib/approve.js:36` | 不一致 | 单子容器只 `blocked.push({code:'E_CONTAINER_ONE_CHILD'})`，**未 continue 也未删记录**；持久化循环仍 `saveNode` 全部 batch，空壳容器落 `planned` 并进 `created[]`；`:731` 的三元 `parent.status===...?parent.status:parent.status` 是自反 no-op。`needs_human`（`:746-752`）还给它下发 `/cowork approve`，而 approve 明确"容器只通过其步骤批准"（`approve.js:36`）→ 该容器永久 planned、无出口。 |
| 3 | 步骤 ≤3 文件；超限强制上升，人裁 `override` 才放行（v3-09:68、v3-09:73、v3-06:165） | `tools-plan.js:227-234`、`:320-322`、`:700-707`；`tools-work.js:745-747` | 不一致 | plan 对**声明文件数**硬编码 `files.length > 3` 即 `fail`，完全不看 `max_files`；`max_files:4` 只换来 `W_STEP_SIZE_RAISED`（`:700`）——**声明的更高上限在同一次 plan 里被自己拒掉**。close 才用 `node.max_files ?? 3`。T-004/T-005 即 4 文件靠人 override 收口（`cowork/registry/T-005.json`）。 |
| 4 | L4 步骤仍太大才允许拆 L5，**必须人裁**；超过 5 层转人裁（v3-09:85-86） | `tools-plan.js:68`、`:336-348` | 未实现 | 只有 `MAX_DEPTH = 5` 的机械上限与 `E_DEPTH_EXCEEDED`；`W_LEVEL5_HUMAN` 全 lib 不存在（仅 `CHANGELOG.md:110`/`IMPLEMENTATION.md:98` 声称已实现，`test/adoption.mjs:270-289` 只断言 `W_APPROVAL_PENDING`）→ L5 可被模型自行拆出，承诺与实现相反。 |
| 5 | 契约被破坏 ⇒ 直接新建，不看时间（v3-04:68、v3-04:73） | `toolkit.js:406`、`tools-plan.js:104-131` | 不一致 | `driftOf` 的 `contractChanged` 读 `ledger.contracts`，而 `touchAgent` 初值 `contracts: []`（`:112`）后**从不更新**（全库无写点）；`cowork_update` 写的是 `node.contracts`（`tools-work.js:388`）→ 该分支不可达，"契约变更另计"不存在。 |
| 6 | `mode:"collapse"` 单子折叠，容器并入子节点（v3-06:30、v3-09:31-33、L-02 v3-09:119） | `tools-plan.js:496` | 未实现 | `collapse` 只出现在 schema 描述（grep 仅 3 处文案），无任何分支；传 `collapse` 与 `expand` 行为相同。R-B 的唯一执行者是写 `W_*` 警告的人，不是代码。 |
| 7 | 否认式拆分：模型只答三个二元问题，默认骨架来自配方库，做"否决与回收"（v3-09:23-36） | `tools-plan.js:315`、`:419-420`、`:354-362`、`:496`、`:618-621` | 部分一致 | 有 `template` 配方（`:315`）与 full step 的 `scope.out` 硬拒（`:419-420`，`E_UNDERSTANDING_AMBIGUOUS`），但**"太大吗/有第二块吗/用得上吗"没有结构化载体**：nodes[] 仍由模型发明，超限只按文件数/AC 数机械判，否决与回收只剩人工；`collapse` 未实现使"回收"无代码路径。 |
| 8 | plan 只数声明的完整文件路径；目录前缀在 close 数累计（v3-09:73） | `tools-plan.js:241-256` | 文档缺失 | plan 额外统计**目录下已有**文件：`git ls-files -- <write>` ∪ 工作树 status 名，`size > 3` 直接 `E_STEP_TOO_BIG`；把"已存在但本次不改"的文件算进步长，文档未写、`max_files` 不参与。测试已固化（`test/protocol.mjs:142-162`）。 |
| 9 | 后序排序键：树距离 → 写域重叠长度 → 完成时间（30 天）→ abandoned 降权（v3-04:41-46） | `toolkit.js:340-386` | 部分一致 | `affinityCandidates` 只算 `overlap && (sameParent||sameKey)`，排序仅 `weight[tier]` + `agent` 字典序（`:385-386`）；**无树距离遍历、无重叠前缀长度、无 30 天窗口、无 abandoned 降权**。 |
| 10 | 每次拆分都跑预检，计划期发现域重叠（v3-09:112） | `tools-plan.js:593-603`、`:866-887` | 部分一致 | 预检只与已落盘 `nodes` 比对，**同一批 `nodes[]` 内兄弟互不检查**（`batch` 未并入比较集）；同批两个重叠 step 都会创建成功，直到 `reserve()` 才 `E_OVERLAP`。 |
| 11 | 折叠后父节点写域 = 原容器 ∪ 子，预检通过（v3-09:126 L-09） | `tools-plan.js:595` | 未实现 | 预检对容器直接短路：`record.kind !== 'step' ? []`，容器既不参与重叠也不把子域并入自身 `owned_paths.write`；L-09 的并集语义无处落地。 |
| 12 | 预检四拦 + `W_NO_OUT`/`W_INTENT_VAGUE`/`W_DOMAIN_WIDE`（v3-06:32） | `tools-plan.js:663`、`:699`、`:700-707` | 部分一致 | 只有前两个警告存在，且**纯文本无下游动作**（不改级、不阻断、不进 claim）；`W_DOMAIN_WIDE` 全库不存在；反多出 `W_STEP_SIZE_RAISED`/`W_APPROVAL_PENDING`/`W_MAIN_DIRTY`/`W_IGNORED_WRITE` 等文档未列警告。full step 的空 `scope.out` 在 `:419-420` 已硬拒，`W_NO_OUT` 实际只剩 fast 可达。 |
| 13 | 调度档（plan / claim-reserve / merge）只对根可见（v3-06:21） | `index.js:48-51`、`:110`；`gate.js:14-37`；`tools-plan.js:812-814` | 部分一致 | `ROOT_ONLY` 只有 `cowork_plan`、`cowork_merge`；`cowork_claim` 整件对子代理可见，reserve 仅靠运行时 `!session.isRoot` 拒绝（`:812`）；`gate.js` 只做"非 git 隐藏全家桶"，不区分根/子。`config.rootOnly=true` 才全藏（文档未提）。 |
| 14 | 无进展：连续 N（默认 3）轮无 diff/证据/note ⇒ blocked + F-stall（v3-04:117-119） | `tools-work.js:115-128` | 部分一致 | 指纹 = HEAD \| porcelain \| **notes 长度**；`next.count >= 2` 在第 3 次相同 close/evidence 阻断（语义与注释一致），但 **N 不可配**，且每次 close 追加一条 note 就会改变指纹、把计数清零——可达性由"加废话 note"绕过。 |
| 15 | 五层：1 板块 / 2 小板块 / 3 功能块 / 4 步骤 / 5 子步骤（v3-09:54）；"L4"= 调度层（v3-04:1） | `tools-plan.js:68`、`:336-345`、`:433-435` | 文档歧义 | 同一 `L4` 两义：架构分层 L0–L4 与计划深度 level 1–5 混用；代码语义对得上（1–3 容器、4–5 步骤、`MAX_DEPTH=5`），但文档/错误码表未统一记号，评审会互相误读。 |
| 16 | `mode:"direct"` = "任务即步骤"（v3-06:30） | `tools-plan.js:582-584`、`:662` | 部分一致 | direct 只限制 nodes=1 并 `level: record.level ?? 4`；若该节点无 `accept`/`kind`，normalize 仍判 container、level 落 1 → direct 不保证产物是步骤。 |
| 17 | 错误码表 v3-06:124-165 | `tools-plan.js:797-798` | 实现多出码 | claim 容器返回 `E_CONTAINER_NOT_EXECUTABLE`，错误码表无此码；v3-06:157 只列 `E_LEVEL_KIND`。 |
| 18 | close 在 commit 前 `git add -A`，按 `node_base` 统计累计；>3 存 patch、不 commit、reset+clean（禁 `-x`）；override 放行（v3-09:73、v3-06:80） | `tools-work.js:727-728`、`:745-747`、`:100-107`；`commands.js:106-107` | 一致（附瑕疵） | 计数与拒绝路径符合设计，T-004/T-005 真机如此。但 override 文案称 "will warn"，close 在 `:747` 直接跳过超限分支：**无 warning、无 evidence、无 rejected patch**，事后无法区分"真小步"与"人裁例外"。 |
| 19 | 计划读记忆：`expand` 前按 `affinity.key` 召回 verified 未 revoked notes（v3-09:43-45） | `tools-plan.js:1277-1289` | 一致 | 路径前缀或 key 命中、去重取 5 条；L0/L1 显式跳过（`:658`）。 |
| 20 | `serial_after` 只能宿主写，模型 patch 不可改（v3-06:65、v3-09:78） | `tools-plan.js:1159-1178`；`tools-work.js:382-475` | 一致 | 仅 `bind()` 依"同 slug + merging + 写域重叠 + node_head 是祖先"写入并校验；`cowork_update` 的 patch 无该字段。 |
| 21 | `cowork_query(view:"reuse")` 返回后序候选（tier/reasons/need_delta/lifecycle），不返回强制建议（v3-06:53） | `tools-work.js:250-259` | 一致 | 直接返回 `{candidates, note}`；`lifecycle` 取 `ledger.status`（active/retired），不是节点生命周期，属命名轻微偏差。 |

## 三条真实可用性问题

1. **成熟目录无法规划**：`src/auth/` 下已有 4 个 tracked 文件时，写 `src/auth` 的步骤在 plan 被 `tools-plan.js:241-256` 拒；改成声明 4 个完整文件路径又被 `:227-234` 的硬编码 >3 拒。两条路都堵死，唯一出口是人裁 `/cowork override`——T-004/T-005 正是 4 文件 + override 收口（`cowork/registry/T-005.json` note）。`max_files` 文档承诺的"抬高上限"对显式文件列表不可用。
2. **单子容器"被拒"却仍落盘**：`tools-plan.js:618-621` 只 push `blocked[]`，持久化照旧 `saveNode`，`created[]` 里也有空壳容器；`/cowork approve` 只批 step（`approve.js:36`），这个 `planned` 容器既不会折叠也不会批准，永久污染 tree/panel。
3. **元级/文档任务没有节点形态**：写 `docs/audit/**` 这类产出必须先绑定 `kind=step` 节点，否则守卫直接 `E_NOT_CLAIMED`（`guard.js:262-268`）；T-000…T-006 全 done 后，审计子会话连建目录都被拒——我在本轮实测撞上。设计侧 `state-vs-design.md` #6 已记"元级任务轨缺失"，这里是它的运行时后果。

## 两条错误估计

1. **"步长 = 3 文件"实际有三套不可比口径**：① plan 声明文件数 `filter(/\.[A-Za-z0-9]+$/) > 3` 拒（`:227-234`）；② plan 目录下已有 tracked/status 文件数 > 3 拒（`:241-256`）；③ close 累计 `node_base..HEAD` staged diff > `max_files`（默认 3）拒（`tools-work.js:745-747`）。文档只写①与③，②是隐藏口径；导出的 `declaredFiles()`（`toolkit.js:459`）无人使用（`tools-work.js:63` 仅 import），两处计数各写各的。同一节点可能"声明 2 文件"却因目录里有 10 个文件在 plan 被拒。
2. **"复用命中率"没有度量**：`M-reuse` 取"`ledger.nodes.length > 1` 的 agent 数 / `=1` 的 agent 数"（`commands.js:198-199`），不是"复用决策数/派单数"；`need_delta`、`tier`、`drift` 只写进节点 `affinity`（`tools-plan.js:939-944`），不落决策账本，也没有"high 候选被采纳几次"的计数；`M-first-round`/`M-rework` 显式 `unknown`（`commands.js:217`）。"复用率提升"目前无数据支撑。

## 补充

- 矩阵 #3 的 T-005 证据来自 `cowork/registry/T-005.json`（4 个写路径、`max_files:3`、`override.by=human`）。
- #14 的 notes 指纹绕过来自 `tools-work.js:118-122`。
- #4 的 CHANGELOG 与 IMPLEMENTATION 承诺是真实反例，建议单独开缺陷跟踪（不是本次审计范围）。
