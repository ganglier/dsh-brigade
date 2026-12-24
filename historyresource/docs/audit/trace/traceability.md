# 可追溯性审计（T-003）

## 结论先行

brigade 对“会改变 Git 或注册表”的操作采用统一的**三段式证据**：先在 `brigade/operations/` 落一份意图（intent）JSON，再执行动作（提交 / fast-forward / 建 worktree），最后把意图标成 `completed` 并归档。意图里带 `op_id`、`kind`、`phase`、`base`、`publish_head`、`path`、`ref` 等身份字段，`recovery.js` 只信这些字段重推事实，不信“成功”二字（`packages/dsh-brigade/lib/recovery.js:1-13`）。因此一条写操作至少能在三处被独立复算：意图文件（`brigade/operations/OP-*.json`）、Git 提交消息（`[brigade] …` 前缀）、注册表节点（`brigade/registry/T-xxx.json`）。

验收结果另有独立证据：每条 AC 生成 `EV-xxxxxx` 记录并写成独立 JSON 文件，注册表只存引用 `ref`，退出码、期望值、被测提交都能逐条打开核对（`packages/dsh-brigade/lib/toolkit.js:181-211`）。本次实跑 `node packages/dsh-brigade/test/faults.mjs` 退出码 0，覆盖 9 个故障注入阶段（`packages/dsh-brigade/test/faults.mjs:144-313`）。

也对齐了人可见的查看入口，共三类：`brigade_query({view:"node"|"tree"|"panel"|…})`、`/brigade panel|status|metrics|recover`、Web UI 的 `GET /brigade/panel` 与面板 Approve（`packages/dsh-brigade/lib/http.js:76-112`）。

但可追溯性并不均匀，主要缺口有四个：批准（approve）、授权（grant/override/tier）与注册表状态更新没有操作意图，只有 registry 的 `rev` 递增和字段时间戳；`.derived/` 被源码注释定义为“可删除重建的投影”，完成后的 operation 与写日志恰好存在这里，删目录即失去细粒度审计；插件自身没有 `journal.jsonl`，只有 root 的追加式 `brigade/root-log/<日期>.jsonl`（journal 同类物），子代理的 shell 内写不可见；broadcast 的 `receipt` 是送达/确认回执，不是“人已读/已批准”的签收，也没有签名。

## 证据链总览

一次 `brigade_close` 的完整链路（箭头方向即落盘顺序）：

```
brigade_close 调用
  └─ withAgentQueue + 仓库锁 + assertNoPendingOperation   coordinator.js:148-166 / 88-99
      └─ beginOperation(kind=checkpoint, phase=committing) brigade/operations/OP-YYYYMMDD-xxxxxx.json
      │                                                    coordinator.js:206-229 / util.js:36-39 / store.js:180-186
      ├─ commitStaged → git commit "[brigade] T-xxx <summary ≤120字>"   tools-work.js:801, 820
      ├─ markOperation(committed, publish_head=nodeHead)   tools-work.js:826
      ├─ runAcceptance → recordEvidence：EV 序号 + 证据文件 + registry.evidence[]
      │   └─ brigade/branches/<slug>/evidence/AC-<n>-EV-xxxxxx.json  toolkit.js:186-208
      ├─ saveNode(status=merging, node_head, evidence)     tools-work.js:838-845 / store.js:110-118
      └─ completeOperation → phase=completed + dropOperation 归档
          └─ brigade/.derived/operations-done/<OP>.json     coordinator.js:243-249 / store.js:197-206
```

发布/合并链路在提交消息上可 `git log` 直接检索：`[brigade] fast publish T-xxx`（`packages/dsh-brigade/lib/tools-work.js:1012`）、`[brigade] integration of T-xxx`（`packages/dsh-brigade/lib/tools-merge.js:210`）、`[brigade] merge T-xxx → <P8>`（`tools-merge.js:294`）、`[brigade-root] source before merging …`（`tools-merge.js:186`）、以及恢复补记的 `[brigade] recovery: …`（`packages/dsh-brigade/lib/recovery.js:124, 152`）。崩溃后 `/brigade recover` 先从 `loadOperations` 取未完成意图（`recovery.js:175`），逐条验证后补提交或保持 pending；pending 期间所有新写操作被 `E_RECOVERY_REQUIRED` 拒绝（`packages/dsh-brigade/lib/coordinator.js:88-99`）。

`journal` 语义在仓库里分两处：插件的追加式审计日志是 `brigade/root-log/<YYYY-MM-DD>.jsonl`（`packages/dsh-brigade/lib/store.js:413-421`，写入口 `packages/dsh-brigade/lib/guard.js:172-179`），只记录 root 会话的写与 `planner_edit`；开发流程侧的 `docs/process/prd/<ID>.journal.jsonl` 被 Git 忽略，worktree 合并不会把它带回主树，需靠 `brigade/bootstrap.json` 的 `sync_after_publish` 白名单显式回拷（`packages/dsh-brigade/lib/ignored.js:1-12`）。

## 操作映射表

| 操作 | 落盘产物 | 路径 / 提交格式 | 查看方式 | 文件:行证据 |
|---|---|---|---|---|
| `brigade_plan` 注册节点 | 注册表节点 JSON | `brigade/registry/T-xxx.json`，`status=planned`、`rev+1`、`approval=null` | `brigade_query({view:"tree"})` / `brigade/TREE.md` | `store.js:110-118`；`tools-plan.js:710-735` |
| `/brigade approve` 或面板 Approve | 节点 `approval` 字段（无 operation） | `brigade/registry/T-xxx.json` → `approval{by:"human",at,note}`，`planned→ready` | `brigade_query({view:"node"})` 的 `approval`；panel 的 `needs approve` 消失 | `approve.js:26-48`；`commands.js:89-98`；`http.js:89-112`；`panel.js:29-35` |
| `brigade_claim`（full/fast） | operation 意图 | `brigade/operations/OP-YYYYMMDD-xxxxxx.json`，`kind=full-claim|fast-claim|claim-sync`，`phase=creating→created/merged→completed` | 直接读文件；panel 的 `operations … unfinished`；`/brigade recover` 清单 | `coordinator.js:206-229`；`tools-plan.js:1077-1114`、`1127-1146`、`1199`；`store.js:180-186` |
| `brigade_close`（checkpoint） | Git 提交 + operation + EV 证据 | 提交 `[brigade] T-xxx <summary>`；operation `committing→committed→completed` | `git log --grep="\[brigade\] T-"`；`brigade_query` 的 `node_head`、`evidence[]` | `tools-work.js:801-826`、`838-847` |
| `brigade_evidence`（precheck） | EV 证据文件（非权威） | `brigade/branches/<slug>/evidence/AC-<n>-EV-xxxxxx.json`，`phase=precheck` | `brigade_query({view:"node"})` → `evidence[].ref` 逐个打开 | `toolkit.js:181-211`、`214-224`；`tools-work.js:580-581`、`593` |
| `brigade_close`（flow=fast 发布） | 发布提交 + registry done | `[brigade] fast publish T-xxx`（只提 `brigade/` 元数据）；节点 `status=done` + `merge` | `git log`；`brigade_query` 的 `merge.commit` | `tools-work.js:942-1018`（尤其 `1001-1016`） |
| `brigade_merge`（full 集成发布） | 集成提交 + 发布提交 + 元数据提交 | `[brigade] integration of T-xxx`（双亲 P，`tools-merge.js:210`）；`[brigade] merge T-xxx → <P8>`（`:294`）；`[brigade-root] source before merging …`（`:186`）、`[brigade] metadata before merging …`（`:187`） | `git log --graph --grep="\[brigade"`；`brigade_query` 的 `merge.commit`；panel | `tools-merge.js:173-183`、`206`、`227`、`262`、`282-298` |
| `brigade_post kind=review` | 评审裁决 JSON | `brigade/reviews/R-xxxx.json`（`target_task/verdict/severity/body/by/at`） | 直接读文件；`brigade_post` 返回的 `review`；rework 会阻塞 close/merge | `reviews.js:51-70`；`tools-post.js:236-263` |
| `brigade_post` assess/impact/notice/board/doc | 注册表字段 / 广播 / `receipt` / 看板 / 分支文档 | `node.assessments[]`、`brigade/broadcast/B-xxxx.json` + `broadcast/receipts/B-xxxx.jsonl`、`brigade/board/<seq>-<topic>.md` + `.events.jsonl`、`brigade/branches/<slug>/docs/*.md` | `brigade_query({view:"tree"})` 的 board；直接读文件；广播 `receipt` 折读 | `tools-post.js:115-126`、`154`、`169-195`、`225-234`；`comms.js:72-80`、`100-118`、`229-250` |
| 写 guard（Write/Bash 等） | 追加式写日志 | `brigade/.derived/writes/<T>.jsonl`（子代理）；`brigade/root-log/<日期>.jsonl`（root，journal） | 直接读 jsonl；`/brigade metrics` | `guard.js:163-179`；`store.js:30-31`、`413-421` |
| `/brigade recover` | 恢复补提交 + 意图归档 | `[brigade] recovery: merge … / fast publish …`（`recovery.js:124, 152`）；完成后归档 `.derived/operations-done/` | `/brigade recover` 输出；`git log --grep="recovery"` | `recovery.js:1-13`、`175`；`coordinator.js:243-264` |
| `/brigade grant` / `override` / `tier` | 注册表字段 / policy 文件 | `registry.temp_grants[]`、`registry.override{}`、`brigade/policy.json{changed_by:"human",change_reason}` | `brigade_query({view:"node"})`；直接读 `policy.json` | `commands.js:100-123`、`149-165` |
| 读回执（tree_receipt） | 读审计回执 | `brigade/.derived/receipts/<id>.json`，含 `session/paths/content_hash`，内容变则失效 | `brigade_query({view:"node", receipt:true})` 返回的 id；post assess 引用 | `comms.js:363-390`；`toolkit.js` 之外由 `guard.js` 消费 |

## 盲区

1. **批准/授权类操作没有操作意图，也没有 append-only 审计。** `approveSteps` 只 `saveNode` 一次（`approve.js:26-48`），`grant`/`override`/`tier` 也只改 registry 或 `policy.json`（`commands.js:100-123`、`149-165`）。可追溯的全部事实是 `rev` 数字变大和 `approval.at` 时间戳；`note` 只有 `/brigade approve` 与 `Web UI panel approve` 两个常量（`http.js:102`），无法从文件回答“谁、在哪个会话、基于哪次阅读点的”。这与 T-002 的结论一致：`approval.by === "human"` 是普通字符串，不构成可验证签名。
2. **`.derived/` 是投影，不是耐久审计。** `store.js:1-5` 明确 `_memory.md`、`TREE.md`、`.derived/index.json` 可随时删除重建；而 `dropOperation` 把**完成后的**意图写进 `.derived/operations-done/`（`store.js:197-206`），写日志在 `.derived/writes`、拒绝日志在 `.derived/denied`（`store.js:30-31`）。删掉 `.derived/` 就只剩 Git 提交消息与注册表，“哪个操作在什么时间、什么阶段”的细粒度轨迹消失。对审计而言，耐久的只有 `registry/*.json`、`branches/<slug>/evidence/*.json`（若被提交）与 Git 历史。
3. **插件没有自己的 journal.jsonl，子代理的写只有工具级可见。** 追加日志 `appendRootLog` 仅服务 root 事件（`store.js:413-421`；`guard.js:172-179`）；子代理写入只记 `.derived/writes/<T>.jsonl`，且 guard 对 shell 内部写只是启发式（`guard.js:141-161`，与 T-002 第 3 条同源）。`journal` 关键字在这里对应 `brigade/root-log/*.jsonl` 与 `docs/process/prd/*.journal.jsonl`；后者被 Git 忽略、跨 worktree 合并不回流（`ignored.js:1-12`）。
4. **broadcast 的 `receipt` 不等于批准签收。** `appendReceipt` 只允许前向状态并追加到 `broadcast/receipts/<B>.jsonl`（`comms.js:71-80`），记录的是“广播送达/节点确认”，没有签名、没有可校验时间源；它不能作为“人已读并同意”的证据。
5. **重复 close 会产生多条 `status=current` 的旧 EV。** 普通 close 只追加证据、不 supersede 旧 close 证据（`tools-work.js:838`；`supersedeEvidence` 只在 adopt/reverify 调用，`tools-work.js:1043`、`1074`）。`closeEvidenceOk` 靠 `commit` 精确匹配当前 `node_head`（`toolkit.js:226-234`），所以门禁本身正确，但 `panel.js:25-27` 的 `evidenceCount` 会把 precheck 与旧的 current 证据一起计入，人看到的“ev 数量”可能高于真实权威证据数。
6. **merge 失败时只留 `aborted_reason`。** `abortOperation` 把原因截断到 160 字符写回意图再归档（`tools-merge.js:305`；`coordinator.js:251-264`），详细失败输出留在 tool 返回值里，不落盘；跨会话追查只能靠 `brigade/root-log` 或外部会话记录。

## 对开源的影响

- **可以承诺的**：“发布到主树的每个动作都能在 `brigade/operations` 与 Git 历史里对上号”。意图先行、`--ff-only`、证据绑定 `commit`、恢复只信可复算字段，这些是真实机制而非文档约定；崩溃注入套件 9 阶段全绿（`faults.mjs` exit 0）也支撑这一点。
- **不能承诺的**：完整审计追踪。`approve/grant/tier` 没有独立审计，`.derived/` 可被清理，`receipt` 无签名，shell 写不可见。若要对外宣称“可审计”，需要把完成意图与写入日志改存到不被定义为投影的目录（或在归档时一并 stage 进 `brigade/` 提交），并为批准动作增加 operation 或独立 append-only 记录。
- **迁移成本低**：改动集中在 `store.js` 的 `dropOperation`/`appendRootLog` 与 `approve.js` 一处写入口；现有 `EV-xxxxxx` + `[brigade]` 提交消息 + `git log` 的组合已经提供了可被外部工具消费的稳定锚点，新增审计只需叠加，不必改协议。

## 复现方式

```
node packages/dsh-brigade/test/faults.mjs     # 9 phases，exit 0
git log --grep="\[brigade" --oneline           # checkpoint / integration / merge / fast publish / recovery
git log --oneline -1 --grep="\[brigade\] merge"  # 发布提交 → 上一行即集成候选 P
```
