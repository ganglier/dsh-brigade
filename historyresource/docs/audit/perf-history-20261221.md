# dsh-brigade 性能测试历史数据整理（0.19.0，2026-12-21）

汇总分散在各会话中的性能测试与统计结论，逐条判定有效性并存档。环境：
- 本机 Windows（win32-x64，Node v24.18.0）：`packages/dsh-brigade/test/perf.mjs` 历次运行；2026-12-21 新增 `test/bench.mjs` 基准。
- 外部报告：macOS arm64，2026-12-09，0.15.1 包（§5，仅历史基线）。

版本说明：整理期间（2026-12-21 00:34，UTC 2026-12-20 16:34）仓库被并发升级 0.18.1→0.19.0（handoff 摘要、request/ack、紧凑 JSON，协议 1,798 字符），本轮测量在 **0.19.0** 工作树完成（git 9506d1b，含未提交改动）。0.18.1 时代的数字仅作历史。

## 1. 有效，可直接引用（0.19.0 仓库文档已实测/复算）

| 指标 | 结果 | 出处 |
|---|---|---|
| 8 工具 parameters 字符 | 8,707 → 6,974（约 -19.9%） | `IMPLEMENTATION.md:43` / `README.md:148` |
| 含名称与描述的完整定义 | 10,687 → 8,954 | 同上 |
| 根会话协议段 | 1,798 字符（预算 ≤1,800）；全文 5,480 | `IMPLEMENTATION.md:20,83` |
| 无活跃 step 根提示 | 171 字符 | `IMPLEMENTATION.md:83` |
| 未绑定子会话段 | 657 字符 | `IMPLEMENTATION.md:83` |
| 非 Git 注入 | 0（`nonGitSection()` 218 字符仅 doctor/测试用） | `IMPLEMENTATION.md:87` |
| compact 回放（session-5cb18a2b 的 0.16.0 调用） | node 33,472→18,377（-45.1%）；tree 12,694→6,292（-50.4%） | `IMPLEMENTATION.md:50` |
| reserve 默认省 `context_spec` | 13 次 reserve 共 39,380 字符，其中 context_spec 30,720（78.0%） | 同上 |
| 宿主通知 | relay 921 + settled notice 197 = 1,118；`E_NOT_CLAIMED` 探针正文 132（relay 191 + notice 197 = 388） | `IMPLEMENTATION.md:86`（0.17.0 实测） |
| 子代理回传基线 | 56 条消息：中位 235、P90 4,705、最大 27,279 字符；4 条 >7,000 | 同上；仅基线统计，无对照实验 |

## 2. 2026-12-21 重测结果（Windows，0.19.0，本机）

脚本：`test/perf.mjs`（在 `npm test` 内，已修口径）；`test/bench.mjs --out <json>`（可选基准，不在 `npm test` 内）。原始数据：`historyresource/docs/audit/perf-bench-0.19.0.json`；日志 `.workbuddy/perf-scan/perf-0.19.0.log`、`.workbuddy/perf-scan/bench-0.19.0.log`（`.workbuddy/` 已被忽略）。

| 指标 | 实测 | 说明 |
|---|---|---|
| 单节点写 `saveNode`（1000 节点） | perf 3.33 ms/node；bench 3.34 ms/node；100–2000 节点 3.08–3.34 | 与历史 2.95–3.35 一致 |
| 冷重建 `loadRegistry(...,{fresh:true})`（1000 节点） | perf 50.4 ms；bench 5 轮中位 55.05 ms [41.83–70.4] | 旧 30.6 ms 仅 0.8.x 无缓存时代，已失效 |
| 缓存加载（二次 `loadRegistry`） | perf 0.18 ms；bench 0.14 ms [0.11–0.23] | 证实 0.15.2 的 mtime 缓存 |
| 写域重叠扫描 | perf 0.5 ms；bench 0.18 ms [0.14–2.1] | 量级同历史 0.2–0.7 ms |
| 规模梯度（冷载 / renderTree / 写域每节点） | 100n 4.93 / 0.97 / 3.19；500n 26.86 / 1.3 / 3.27；1000n 46.89 / 1.38 / 3.26；2000n 106.69 / 2.36 / 3.2 | 单位 ms；冷载线性增长 |
| 固定开销 | git rev-parse 35.35 ms [32.8–44.03]；repoContext 209.55 ms [209.54–227.09]；ctxFor 首次 269.1 ms、二次 1.33 ms、warm 1.12 ms [1.11–1.34] | 750ms ctx 缓存生效 |
| 空仓工具（warm） | queryTree 1.67 ms；queryPanel 89.13 ms；panelSnapshot 85.91 ms；renderPanel 83.28 ms；prompt 0.13 ms / 171 字符 | queryTree 为缓存热态 |
| 1000 节点工具（bench） | queryTree 2.91 ms；queryPanel 90.2 ms；panelSnapshot 77.54 ms；renderPanel 84.61 ms；renderTree 0.94 ms；prompt 0.26 ms / 1,798 字符 | 面板耗时与节点数关系小（空仓与 1000 节点同量级），主要来自 git 子进程 |
| 第 1000 个任务 plan | ok，task_id=T-1000，575.8 ms | 0.15.1 报告的 999 节点失败已修复 |
| 进程 RSS（1000 节点 bench） | 76.97 MB | 仅参考，含基准进程本身 |

## 3. 失效/已修复（历史条目）

| 项目 | 旧值/结论 | 判定 |
|---|---|---|
| `IMPLEMENTATION.md:121` perf 行 | “1000 节点重建 30.6ms、写域扫描 0.2ms” | 旧值来自 0.8.x 无缓存；本轮已按实测更新（§2）。 |
| 外部 0.15.1 PERF 报告绝对数字（§5） | macOS 0.15.1 | 已被 §2 取代（平台/版本均不同）；保留作历史。 |
| 0.15.1 报告“999 节点 plan 失败 `E_ID_CONFLICT`” | 失败 | 已修复：`TASK_ID` 允许 4 位，实测 T-1000 成功。 |
| `test/perf.mjs` 的“rebuild”中位 0.1–0.2ms | 缓存命中被当冷重建 | 已修口径：`rebuild-cold` 用 `fresh:true`，`load-cached` 另计。 |
| 0.15.1 的结构性判断 | panel/HTTP 重复读取、saveNode 每节点 fsync、根 prompt 每轮 loadRegistry | 机制仍在；本轮已量化 panel 类 80–90 ms（每次约 2 个 git 子进程）与 fsync 写入 3.2–3.3 ms/node；HTTP 路由与 prompt 每轮成本未单独计时。 |

## 4. 时间线（本机 Windows，`test/perf.mjs` 输出）

| 时间（UTC） | 阶段 | write | rebuild | overlap-scan | 来源会话 |
|---|---|---|---|---|---|
| 2026-11-30 12:59 | 无缓存 | 3.05 ms/node | 30.6 ms | 0.2 ms | session-894cedbd |
| 2026-11-30 13:04 | 无缓存 | 3.09 | 30.7 | 0.5 | 同上 |
| 2026-12-01 04:09 | 无缓存 | 3.02 | 26.3 | 0.2 | 同上 |
| 2026-12-01 05:53 | 无缓存 | 2.96 | 25.5 | 0.3 | 同上 |
| 2026-12-03 14:35–16:41 | 无缓存 | 3.01–3.35 | 25.8–32.3 | 0.2–0.7 | session-b6a0beae |
| 2026-12-05 16:29 | 无缓存 | 2.99 | 26.3 | 0.3 | session-ca479cef |
| 2026-12-09 17:24 | 0.15.2（有缓存） | 3.62 | 0.2 | 0.9 | session-5d5912da |
| 2026-12-09 17:26 | 有缓存 | 3.51 | 0.2 | 0.8 | 同上 |
| 2026-12-15 11:35–12:50 | 0.15.2+ | 3.00–3.07 | 0.1–0.2 | 0.3–0.7 | session-4de09778 |
| 2026-12-20 16:36 | 0.19.0（fresh 口径） | 3.33（bench 3.34） | 冷 50.4 / 缓存 0.18（bench 冷 55.05 / 缓存 0.14） | 0.5（bench 0.18） | 本轮 perf.mjs + bench.mjs |

更早的一次记录：write=7.16 ms/node、rebuild=181.0 ms、overlap-scan=0.3 ms（session-5d5912da 在 2026-12-09 引用，版本更早），仅作历史。

## 5. 外部 0.15.1 PERF 报告摘要（历史基线，勿直接引用为当前结论）

> 以下均已被 §2 的 0.19.0 本机实测取代；平台（macOS arm64）与版本不同，数值不可直接相减。

环境：macOS 26.7.3 arm64 / Node v24.21.0 / Git 2.50.1 / APFS；包 dsh-brigade 0.15.1（sha256 b1e172e6…74bb48）；临时 Git 仓库 + 真实模块、中位延迟。

- 规模与体验（单次工具调用 / 3s 面板轮询占用）：100 节点 100–280ms / 3%；1000 节点 230–470ms / 11%；2000 节点 390–780ms / 26%；5000 节点 0.8–1.5s / 49%。
- 固定开销：`repoContext` 91.50ms（5 个 git 子进程）、`ensureRepoExcludes` 16.49ms、`ctxFor` 109.65ms、空仓 `brigade_query tree` 99.42ms、空仓 reserve 187.35ms、`ensureLayout` 0.09ms。
- 1000 节点：建库 6,312ms；`loadRegistry` 134.6ms；`renderTree` 137.9ms；`panelSnapshot` 171.2ms；query tree 231.6ms；query panel 404.8ms；HTTP panel 342.8ms；plan 新增 1 步失败（999 ID）；close 691ms；merge 1,899ms；plan→merge≈3.8s。
- 写入：`saveNode` 5.4–6.6ms/节点（每节点 fsync + 2 空格 JSON），1000 节点 6.3s、5000 节点 27s。
- 规模缺陷：998 个顶层节点 plan 成功，999 个失败（T-1000 不匹配旧 3 位正则）；现正则已放宽，本轮实测 T-1000 成功。

## 6. 执行记录与剩余未覆盖（2026-12-21）

已执行：
- `test/perf.mjs`：把 rebuild 拆成冷重建与缓存加载，输出 `rebuild-cold` / `load-cached`，`node test/perf.mjs` exit=0。
- `test/bench.mjs`：新增可选基准，覆盖规模梯度、固定开销、空仓/1000 节点工具、1000 节点 plan 边界，exit=0。
- 更新 `IMPLEMENTATION.md:121` 的 perf 行与 README 的测试命令说明；原始 JSON 存档于 `historyresource/docs/audit/perf-bench-0.19.0.json`。

仍未覆盖（如需可另测）：
- HTTP `GET /brigade/panel`、`close`/`merge`/`plan→merge`、`reserve`/`claim` 的端到端计时。
- 纯计算微基准（0.15.1 报告的扫描 0.018 ms、Map 复制 0.29 ms、guard 热路径 0.19 ms、注册表约 588 KB）。
- `ensureLayout`、`ensureRepoExcludes` 的单独计时。
- 统计方法：每个套件在系统临时目录建一次性仓库，取多轮中位；不代表真实大仓库磁盘/网络环境。

复现：

```powershell
cd packages/dsh-brigade
node test/perf.mjs
node test/bench.mjs --out <json>
```
