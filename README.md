# dsh-brigade

DSH 多 agent 协作插件。

## 安装

```bash
dsh plugin --profile <profile> add github:ganglier/dsh-brigade#path:/packages/dsh-brigade
```

详细步骤见 [packages/dsh-brigade/INSTALL.md](packages/dsh-brigade/INSTALL.md)。

## 任务开始前

- `brigade_plan`：拆节点；每节点声明写域（`owned_paths.write`）、验收（命令 + 期望退出码）、依赖。
- 写域决定越界拦截与否，验收决定收口通过与否。
- 批准由人给：`/brigade approve T-001` 或 `--all`，或用 `/brigade automate on --hours N` 授权限时自动审批租约。批准 24h 过期；计划关键字段改变自动作废。
- 批准后才能认领：独立工作树 + 分支，主树只读，agent 之间不互相覆盖。
- 不适合：单文件小改、一次性脚本——流程比手改慢。

## 任务进行中

- **撞车**：写域守卫拒绝越界；未认领会话改源码 → `E_NOT_CLAIMED`。冲突在写入时暴露，比合并时便宜。
- **说做完了**：不认自述。验收必须真跑、退出码要对；收口复跑；完整流程最多到"待合并"。
- **卡住/断线**：认领有租约；崩溃留下的未完成操作用 `/brigade recover`，证明不了的不猜。
- **要放宽**：单步 >3 文件 `/brigade override`；计划外路径 `/brigade grant <id> <path> <小时>`。都要人按、留记录。
- **看进度**：`/brigade panel` 或右栏面板，3s 刷新；只展示和批准，不存第二份状态。
- **并行**：依赖决定串行，发布按 `merge_order`。
- **有争议**：`/brigade resolve <id> <status>` 人工定，留痕。

## 任务结束

- `close`：提交检查点 → 在提交上复跑验收 → 检查累计改动 ≤3 文件。超了默认拒绝（`E_STEP_TOO_BIG`）。
- `merge`（full）：合成集成候选 → 候选上重跑全部节点验收 → 全过才快进主线；失败主线不动、候选清理。多一次真实构建，换"进主线的提交 = 验收过的提交"。
- `fast`：省集成候选，但同样要人批、验收过；只在计划时选。
- 失败：主线被推动 → `E_MAIN_BASE_MOVED`；发布半途崩溃 → `recover`。
- 完成：节点 `done`，工作树/分支清理；过程在 `brigade/` 可查。

## 适用与边界

- 适合跨模块/并行任务；发布权默认由人掌握（`/brigade automate --merge` 可授权限时自动发布）。
- 写域是启发式：按工具名/路径/shell 命令判断；`node -e`、`python -c` 内部写文件拦不住。
- 单机独占锁：两个 DSH 进程操作同一仓库直接拒绝，不排队。
- 面板批准默认关；打开后仅本机回环 + 同源 + 进程内令牌。
- 未实现的设计项：自动降档、多底座冲突（`E_PROVIDER_CONFLICT`）；其余边界见 `packages/dsh-brigade/IMPLEMENTATION.md` §8。

## 开发

- 测试：`npm --prefix packages/dsh-brigade test`（11 个套件）。
- 实现以 `packages/dsh-brigade/IMPLEMENTATION.md` 和代码为准；历史设计稿、审计报告与旧打包产物已移入 `historyresource/`（见 [historyresource/README.md](historyresource/README.md)），不参与当前实现与测试，默认不需要读取。
- 许可 MIT；贡献与安全问题见 [CONTRIBUTING.md](CONTRIBUTING.md)、[SECURITY.md](SECURITY.md)。
