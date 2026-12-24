# 迭代闭环：review → rework → re-review

## 一句话目标

让「评审不通过」成为一道真正的返工闸门：`rework` 裁决必须把同一个 node 重新交给一个**与评审者不同**的 fix 代理修复，修复后再评审；轮次有上限（`maxReviewRounds` 默认 2），超限即 `escalate` 给人工裁决，而不是无限自转或直接放行。

## 状态机

单个 node 在评审维度上的状态机（与节点自身的 `doing / blocked / merging / done` 生命周期正交）：

```
                 post(review, verdict=pass)
   ┌──────────────────────── review ────────────────────────┐
   │                          │                              │
   │              post(review, verdict=rework)               │
   │                          ▼                              │
   └──────────────────────── rework ──── fix 代理重新 claim ──┘
                              │
                 round > maxReviewRounds
                              ▼
                         escalate（人工裁决）
```

- **review**：独立评审者读取节点 `node_head` 上的 diff、AC 证据与 board 引用，写下一条裁决。裁决是二元的：`pass` 或 `rework`，理由写在 `body`，严重度写在 `severity`（H/M/L）。
- **rework**：裁决落库即成为宿主侧否决（veto）。目标 node 在否决被新的 `pass` 取代前，`brigade_close` 与 `brigade_merge` 都会以 `E_REVIEW_REWORK` 拒绝。此时节点必须由 **fix 代理**（与评审者不是同一个代理）在**同一个 worktree、同一个 node_head 基础上**修复，不另开新节点。
- **re-review**：修复产生新的 `node_head`（新 commit + 新证据）后，由评审者（或另一位独立评审者）再次 `post review`。若通过，veto 解除，节点回到可 close/merge 状态；若仍不通过，进入下一轮 rework。

每轮必须留痕，字段如下（前 6 项在现有 `R-<n>.json` 中已存在，后 3 项为本设计新增）：

| 字段 | 含义 | 来源 |
|---|---|---|
| `id` | 裁决记录号 `R-<n>`，全局递增，追加写 | 现状（`reviews.js` `nextSeqId('R', …)`） |
| `target_task` | 被评审的 node | 现状 |
| `verdict` | `pass` / `rework` | 现状 |
| `severity` | `H` / `M` / `L`，供人读与统计，不参与放行判定 | 现状 |
| `body` | 一句到一段的发现（≤2000 字符）；`pass` 也必须有 body | 现状 |
| `by` | 评审者 session id | 现状 |
| `at` | 机器时间 | 现状 |
| `round` | 该 node 的第几轮评审，从 1 开始（`rework` 计数推导，写入时固化便于审计） | 新增 |
| `findings` | 本轮未通过项列表，每项 `{id, severity, where}`，供 fix 代理逐条销项 | 新增 |
| `owner` | 本轮 fix 代理（`rework` 时必填，且必须 ≠ `by` 所属代理） | 新增 |

轮次推导规则（无状态、可重放）：`round = 该 target_task 上既有 rework 裁决数 + 1`。这样即使 `brigade/reviews/` 目录被工具重新读取、进程重启，轮次也不会漂移，不需要额外的可写计数器。

## 规则表

| 触发 | 动作 | 上限 / 条件 | 升级策略 |
|---|---|---|---|
| 评审者落 `verdict=rework`（亦接受同义的 `needs_revision` 语义：一律归一化为 `rework`） | 记录 `findings` 与 `owner`；目标 node 被 veto，close/merge 返回 `E_REVIEW_REWORK` | 同一 node 同时只允许一条未闭合的 rework 裁决（最新一条生效） | 主控（root）立即为该 node 重新 claim 一个 **fix 代理**，与评审代理分离 |
| 需要把 rework 交回修复 | `brigade_update` 把旧属主置 `blocked` → `brigade_claim({reserve_only:true, handoff:true})` 重新占域 → 新代理 bind | 复用原 worktree / `node_base` / `node_head`；新代理必须重新过理解门（`goal / not_do / done`） | 旧属主仍存活时 handoff 被拒（`E_SESSION_RECOVERY_REQUIRED`），此时由人决定是等待还是接管 |
| fix 代理提交修复 | 新 commit 成为 `node_head`，重新 `brigade_close`（`mode=checkpoint`）产出新证据 | close 前仍受 veto 拦截；`mode=reverify` 是唯一允许在 veto 下重跑证据的路径 | 修复不动 AC、不放宽写域；只允许改实现与设计文档 |
| 修复完成、请求再评审 | 评审者对**新** `node_head` 落第二条裁决 | 评审者必须看到 `node_head` 已变化；未变化的 `reverify` 会被 F-stall 逻辑挡下 | 连续三次无变化的尝试直接 `blocked`（`F-stall`），交人 |
| 评审者落 `verdict=pass` | 新裁决取代最新 rework，veto 解除，记录 `next` 提示 | `pass` 必须有 body，说明「复查了什么」；空 body 拒绝 | 无 |
| 轮次用尽 | 第 `maxReviewRounds + 1` 轮不得再由模型裁决 | `maxReviewRounds` 默认 2：第 1、2 轮可 rework；第 3 轮请求评审即视为耗尽 | `escalate` 人工裁决：由人给出 `/brigade approve` 或直接判定接受 / 放弃；模型不得自行放行 |
| 评审与实现同属一个代理 | 拒绝该裁决 | `by` 所属代理 ≠ 该 node 的 fix 代理（`owner` / `isolation.agent`）；root 代评审仅在无人可派时允许，且必须记 `by=root` 留痕 | 强制派独立评审代理；根会话不得既实现又自审 |
| 评审尚未完成就尝试发布 | `brigade_merge` 与 `brigade_close` 在快照循环里先查 rework | 现有实现已在 merge ① 依赖/审批/证据检查前拦截 | 修复拿到 `pass` 后再 merge；merge 失败信息里直接给出 `pass` 的调用模板 |

不变量：

1. 裁决只会被**更新的一条裁决**取代，不会删除；历史永远可回放，`round` 由历史推导。
2. veto 是宿主侧硬拦，不依赖模型自觉；错误码固定为 `E_REVIEW_REWORK`。
3. 修复者与评审者分离；同一轮内不能自审，也不能由 fix 代理自己写 `pass`。
4. 轮次上限只限制「模型自动继续」，不限制人工；`escalate` 是出口，不是失败。
5. 一轮修复必须带一个可验证的变化（新 commit 或新证据），否则计入 F-stall 而非新轮次。

## 与现有实现衔接

设计贴合已有字段，不发明不存在的机制；新增项在上文已逐条标注「新增」。

- `packages/dsh-brigade/lib/tools-post.js:236-264`：`kind:'review'` 的唯一写入入口。现有约束：目标必须已登记（`:238`）、verdict 只有 `pass|rework`（`:239-241`）、只有 root 或已 claim 的评审者能落裁决（`:242-244`）、`pass` 必须有 body（`:245-247`）、落库后返回 `next` 提示 veto 状态（`:258-263`）。
- `packages/dsh-brigade/lib/tools-post.js:41-49`：`review` 的参数 schema（`target_task / verdict / severity / body / scores / citations`），新增 `findings / owner / round` 应加在这里。
- `packages/dsh-brigade/lib/reviews.js:39-48`：`latestReview` 取某 target 最新一条，`openRework` 判定最新是否为 `rework` —— 轮次上限与 `escalate` 的判定应插在 `openRework` 附近，复用同一份追加日志。
- `packages/dsh-brigade/lib/reviews.js:51-69`：`postReview` 构造记录（`id / target_task / verdict / severity / body / by / at`），`round / findings / owner` 在此落库。
- `packages/dsh-brigade/lib/reviews.js:72-93`：`scores` 与 `citations` 的归一化，说明可选结构化字段的既有做法（未知键丢弃），`findings` 应沿用同样的归一化风格。
- `packages/dsh-brigade/lib/tools-merge.js:107-115`：`brigade_merge` 在快照循环 ① 中调用 `openRework`，命中即 `E_REVIEW_REWORK`，并给出「修复后 `brigade_post` 一条 `pass`」的下一步。
- `packages/dsh-brigade/lib/tools-work.js:646-656`：`brigade_close` 的同一道 veto；`mode=reverify` 被显式豁免（`:646`），因为「产出新证据」本身就是修复手段。
- `packages/dsh-brigade/lib/tools-plan.js:803-806`：`brigade_claim` 的 reserve / bind 分流；`:828-830` reserve 只接受 `status==='ready'`，所以 rework 后的重新派单必须先把旧属主置 `blocked`。
- `packages/dsh-brigade/lib/tools-plan.js:987-1028`：`handoffNode`，handoff 保留 worktree / `node_base` / `node_head`，只重置属主与 `assigned_agent`，并写一条 decision note —— 这正是「换 fix 代理不丢修复现场」的现成机制。
- `packages/dsh-brigade/lib/tools-work.js:113-124` 与 `:559-566`：`stallCheck` 的 F-stall 先例（三次相同尝试即 `blocked`），轮次耗尽应复用同样的「计数 + 阻断 + 交人」形状。
- `packages/dsh-brigade/README.md:106`（返工门）与 `:111`（评审记录结构化）是设计对外的口径，落地后需同步一句 `maxReviewRounds`。

## 落地清单

1. **扩记录、不扩目录**：`reviews.js` 的 `postReview` 增加 `round`（由 `openRework` 链长度 +1 推导）、`findings[]`、`owner` 三个可选字段，并新增 `reviewLoop(mainRoot, taskId)` 返回 `{round, open: rework|pass, findings, owner, exhausted}`，供 close / merge / panel 共用。
2. **入口拦截**：`tools-post.js` 的 `review` 分支在落 `rework` 前计算下一轮：若 `round > maxReviewRounds`，返回新错误 `E_REVIEW_ROUNDS_EXHAUSTED`（附「请人工裁决」与当前 `findings` 摘要），不写记录；`pass` 不受上限限制。`maxReviewRounds` 从插件配置读，默认 2，`0` 表示关闭上限。
3. **重开语义**：在 `tools-plan.js` reserve 路径为「已有 open rework 且属主已置 `blocked`」的节点放行 handoff，无需人工重复 approve（审批仍在有效期内）；同时校验新 fix 代理 ≠ 上一轮评审代理，冲突则 `E_REVIEW_SELF`。
4. **门禁与提示**：`tools-merge.js:107-115` 与 `tools-work.js:646-656` 的错误信息补上 `round/maxReviewRounds` 与剩余轮次，让人一眼看出「还能自动修几轮、什么时候该我拍板」；`panel` 节点行显示 `R1/2` 形式的轮次徽标。
5. **验收**：三条测试——rework 后 close/merge 必红、换代理修复后 `pass` 解除、第 3 轮 rework 返回 `E_REVIEW_ROUNDS_EXHAUSTED` 且不落记录；README 与本文同步更新。

边界与风险：本设计只新增判定与提示，不改变 `reviews/` 的追加日志形态；`round` 推导依赖「同一 target 的 rework 记录不被清理」，若将来引入归档需同时落地轮次快照，否则上限会被历史清理绕过。评审者身份目前只有 `by=session id`，跨进程比对代理需在记录里补 `by_agent`，这是落地第 3 条的前置条件。
