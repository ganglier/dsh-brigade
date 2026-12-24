# 状态与设计一致性审计：brigade 0.13.0 对照 v3.15

一句话结论：实现已经明显跑在 v3 设计文档前面，审批与步骤阈值两处口径正好相反，现有 v3 文档不能当作行为契约使用。

## 不一致

| # | 设计/文档断言 | 证据(文件:行) | 实现现状 | 判定 |
|---|---|---|---|---|
| 1 | fast 步骤允许 `declared` 自批，只有 full 需要 `approval.by=="human"` | docs/v3-06_工具契约与验收.md:33；docs/v3-02_L0存储与L3注册表.md:208 | 0.12.0 起每个节点都要人执行 /brigade approve，未批 claim 返回 E_APPROVAL_REQUIRED，审批 24h 过期 | 设计未更新，行为相反 |
| 2 | `brigade_query` 的 `view` 只有 tree/node/reuse/unread/root/providers 六种 | docs/v3-06_工具契约与验收.md:53 | 枚举为八种，多出 panel 与 help 两个视图 | 契约文档落后于实现 |
| 3 | claim 入参只有 task_id/reserve_only/reserve_token/agent_target/kind/understanding | docs/v3-06_工具契约与验收.md:39 | 多出 handoff 参数，handoff=true 走 handoffNode 分支 | 文档缺口 |
| 4 | 步骤以 3 个文件为硬阈值，超过即强制上升为容器或返回 E_STEP_TOO_BIG | docs/v3-09_计划分层与否认式拆分.md:68；docs/v3-02_L0存储与L3注册表.md:238 | close 改用 max_files（1–10，默认 3），超限只发 W_STEP_SIZE_RAISED；plan 期又对声明超过 3 文件硬失败 | 同一阈值两套口径 |
| 5 | 容器 done 的判据是全部子节点 done 且都已落地 | docs/v3-09_计划分层与否认式拆分.md:60；docs/v3-02_L0存储与L3注册表.md:222 | 判定写成 done 或 abandoned 都算满足，被放弃的子节点可让父容器直接 done | 语义弱于设计 |
| 6 | 跨进程用 OS 内核锁选主，进程死亡由内核释放，不用可过期租约 | docs/v3-02_L0存储与L3注册表.md:244；docs/v3-05_L1隔离与合并.md:22 | 进程内串行链加 pid 锁文件，靠 process.kill(pid,0) 判活 | 已明示偏差（IMPLEMENTATION.md:57） |
| 7 | checkpoint intent 只记 pre_head/expected_tree/message/ref，恢复须四项全匹配 | docs/v3-05_L1隔离与合并.md:168 | intent 另记 patch_id，恢复以 message 加 patch_id 匹配，多命中时拒绝猜测 | 机制更强，设计未收录 |
| 8 | shell 命令扫描清单为 10 类写操作，内嵌脚本明确拦不住 | docs/v3-05_L1隔离与合并.md:65 | 正则另含 Add-Content/Remove-Item/Rename-Item/rm/mv/cp/dd/git apply | 清单落后，且"拦不住"仍成立 |
| 9 | 错误码表覆盖到 E_STEP_TOO_BIG，旁路只留人裁 override | docs/v3-06_工具契约与验收.md:120-165 | 另有 E_DEPTH_EXCEEDED、E_PLAN_VAGUE、E_INTEGRATION_FAILED、E_APPROVAL_STALE、E_REVIEW_REWORK、W_STEP_SIZE_RAISED | 错误码文档落后 |
| 10 | 实现应对照 v3.15 与 A1–A23、L-01–L-26 | docs/v3-00_索引.md:3；docs/v3-06_工具契约与验收.md:193；docs/v3-09_计划分层与否认式拆分.md:143 | IMPLEMENTATION.md:1 自称对照 v3-13 与 A1–A22、L-01–L-25 | 版本号双轨，缺两版 |

## 缺口

| # | 应有能力 | 证据(文件:行) | 现状 | 影响 |
|---|---|---|---|---|
| 1 | 审计结论的内容级判据（覆盖哪些风险、证据是否支撑判定） | docs/v3-06_工具契约与验收.md:169-193 的 A1–A23 全是机制断言 | 实现只加 judge：汉字数、表格行、关键词 must_contain | 关键词可达标而结论空洞，AC 全绿不等于审计有效 |
| 2 | M5 四臂对照与 M-* 指标，用同一预算比较单 agent、原生多 agent、brigade 与 Claude 参考臂 | docs/v3-01_总纲与恢复决定.md:16；docs/v3-06_工具契约与验收.md:199-209 | IMPLEMENTATION.md:72-79 明列未实现，M-* 指标只落了一部分 | 没有任何数据可证伪"接近 Claude"，对外宣称无依据 |
| 3 | L5 子步骤必须由人裁定，不能由模型自己拆到第五层 | docs/v3-09_计划分层与否认式拆分.md:85-86 | 只有 MAX_DEPTH=5 的机械上限，全 lib 无 W_LEVEL5_HUMAN | IMPLEMENTATION.md:98 的承诺无实现，深层拆分可绕过人裁 |
| 4 | 共享写域（docs/contracts、src/shared）的并发仲裁 | docs/v3-02_L0存储与L3注册表.md:228；docs/v3-05_L1隔离与合并.md:100-141 | 只要求写前留影响记录，冲突留到集成重跑 AC 暴露，无串行也无锁 | 两个节点同改同一共享文件时只能靠人读 diff |
| 5 | guard 对工具面的全覆盖兜底（新增工具、脚本化调用、外部进程） | docs/v3-05_L1隔离与合并.md:59-65 | 只检查 PATH_TOOLS 与 SHELL_TOOLS，其余工具直接放行 | MCP 与 run_code 一类新工具绕过写域检查，只剩 close 累计 diff 兜底 |
| 6 | 元级任务轨（跨包汇总、审计、计划本身不产出源码的工作） | docs/v3-09_计划分层与否认式拆分.md:10-16 五层无 meta 轨；docs/v3-02_L0存储与L3注册表.md:160 要求 write 非空 | 元任务只能塞进普通节点或跳过，没有写域与 AC 形态 | 元级工作长期欠账，计划永远差一步收尾 |
| 7 | 步骤粒度的真实规模估计 | docs/v3-09_计划分层与否认式拆分.md:73 宿主按声明路径计数 | 目录前缀用 git ls-tree 估算规模，新增文件仍可绕过 | 粒度误判要等 close 累计 diff 才暴露 |
| 8 | 兄弟节点的完成顺序调度 | docs/v3-04_L4调度与复用.md:51；docs/v3-09_计划分层与否认式拆分.md:77-80 | 只有容器 cascade 与 claim 时 depends_on 检查，无兄弟 order 调度（L-07 未实现） | 兄弟顺序靠模型自觉，完成顺序无强制 |
| 9 | guard 只拦写操作，不该影响只读检索 | docs/v3-05_L1隔离与合并.md:59 声称只拦写 | 引号内比较符被当重定向、任意引号字符串被当写目标，我用只读 grep 触发 E_OUT_OF_DOMAIN | 只读审计被自身护栏拦住，误拦比漏拦更需要临时授权 |

## 对开源的影响

- 文档即陷阱：新用户按 v3-06:33 让 fast 节点 declared 自批会被拒，按 v3-06:53 又找不到 panel/help 视图，接入第一小时就撞两处矛盾。
- 阈值不可判：设计说 3 文件硬拦，CHANGELOG 说 max_files 可到 10，IMPLEMENTATION 说声明超过 3 仍硬拦；用户无法从公开文档判断自己的包会不会到 close 才红。
- 审计质量不可证：AC 只验机制，judge 只验字面，外部贡献者会看到关键词齐全但结论空洞的审计文档被 merge，直接损害项目可信度。
- 目标宣称不可复现：M5 未做，"接近 Claude 的协同效果"没有任何对照数据，任何外部复现都会得出相反结论；建议 README 明确标注未证伪。
- 元级与共享写域两处结构缺口会让大型开源协作出现每个包都绿、总账永远收不了尾的观感，而这正是最容易被外部诟病的部分。
