# dsh-brigade

**给 DeepSeek Harness 装一条可验收的多 Agent 流水线。**

主控会话把任务拆成计划，子代理各自在独立的 git 工作树里实现；每一步都要人批准，验收用真实命令跑出退出码，合并前在候选上再验一遍，然后才快进到主线。

---

## 为什么需要它

让多个 AI 代理同时改一个仓库，常见的结局是：文件互相覆盖、谁都说"做完了"、合并直接进主线、出了问题无法回溯。

brigade 的答案是五个约束：**注册表真源、文件级隔离、证据化收口、人审放行、可恢复**。它不假设模型自觉，而是把"什么算完成"交给可执行的东西——命令退出码、写域、以及你的一次批准。

## 它能做什么

- **计划即契约**：任务拆成节点组成 DAG，每个节点写明要改哪些路径、用什么命令验收、依赖谁。
- **一人一块地**：每个子代理一个独立 worktree + 分支；写域之外的写入会被拒绝，根会话也不能替子代理动手。
- **验收有证据**：验收项是真实命令 + 期望退出码；收口时在节点提交上复跑，合并时在集成候选上再跑一遍。
- **发布前复核**：完整流程不直接合主线，而是先把所有待合并节点合成一个候选提交，在候选上重跑全部验收，通过后才 `--ff-only` 前进。
- **人审放行**：每个可执行步骤都要人批准；批准默认 24 小时过期，计划内容变了旧批准自动失效。模型不能自己批自己。
- **可恢复**：进程崩溃、断电、会话丢失后，`/brigade recover` 只恢复"能证明做到哪一步"的未完成操作，不会臆测。
- **可观察**：右栏面板显示进度条、节点列表和批准按钮；命令行有 `/brigade panel` 同一份快照。
- **协作通道**：board（公告/冻结）、inbox（定向消息）、broadcast，配合节点通信。

## 用起来是什么效果

- **主线始终可构建**：没有通过验收的改动进不了主线。
- **不会互相踩**：每个代理只在自己的工作树和写域里动，越界即报错。
- **不会"假完成"**：没有证据的收口不被接受；`done` 只在真正发布后才出现。
- **人始终在环上**：模型可以规划、实现、验证，但发布权在你手里。
- **可审计**：谁在什么时候改了什么、验收跑没跑、退出码多少，都有记录可查。

## 快速上手

**环境**：Node.js ≥ 22、Git（建议 2.30+）、DeepSeek Harness。

**1. 安装**

npm 发布后：

```bash
dsh plugin --profile <profile> add dsh-brigade
```

本地开发或试用时，用包目录的绝对路径安装：

```js
plugin_manager({ action: "install_bundle", target: "<包目录绝对路径>" })
```

把 `dsh-brigade` 加进 profile 的 `dsh.profile.bundles` 后重启 DSH，右栏出现「brigade」页签。

**2. 准备仓库并启用**

目标仓库必须是 Git 仓库，且主工作树在一个分支上：

```bash
/brigade bootstrap --commit "baseline before brigade"
```

第一次使用先跑 `/brigade doctor`，检查 Git、仓库、权限与未完成操作。

**3. 拆计划**

```js
brigade_plan({ mode: "direct", nodes: [{
  title: "登录失败锁定",
  intent: "连续 5 次失败后锁定 15 分钟",
  owned_paths: { write: ["src/auth"] },
  accept: [{ id: "AC-1", cmd: "npm test -- auth", expect: "exit 0" }],
  flow: "full"
}] })
```

节点创建后是 `planned` 状态，还不是活儿。

**4. 人批准**

```bash
/brigade approve T-001        # 单步
/brigade approve --all        # 全部可执行步骤
```

批准会绑定当前计划内容；之后再改计划的关键字段，需要重新批准。

**5. 子代理干活**

```js
brigade_claim({ task_id: "T-001", reserve_only: true })   // 主控拿 token
brigade_claim({ task_id: "T-001", reserve_token, understanding: {...} })  // 子代理认领
// 在 .worktrees/<agent> 里写代码
brigade_evidence({ task_id: "T-001" })   // 跑验收并记录退出码
brigade_close({ task_id: "T-001", summary: "..." })  // 收口：提交 + 复跑验收
```

**6. 发布**

```js
brigade_merge({ task_id: "T-001" })
```

完整流程会先建集成候选、在候选上重跑验收，通过后快进主线并标记完成。`fast` 流程省掉候选这一步，但同样需要人批准。

**7. 看进度**

```bash
/brigade panel      # 进度、待批、过期批准、异常操作、下一步建议
/brigade status     # 同一份状态
```

右栏面板每 3 秒刷新一次，按钮写入的也是同一套批准逻辑。

## 常用命令

| 命令 | 作用 |
|---|---|
| `/brigade doctor` | 检查环境与状态 |
| `/brigade bootstrap --commit "…"` | 必要时 `git init` 并落基线 |
| `/brigade approve <id>` / `--all` | 人批准（唯一放行入口） |
| `/brigade override <id>` | 人对"单步改动超 3 文件"放行 |
| `/brigade grant <id> <path> <hours>` | 临时扩权 |
| `/brigade recover` | 恢复可证明的未完成操作 |
| `/brigade resolve <id> <done\|doing\|blocked>` | 人裁状态 |
| `/brigade panel` / `status` | 状态快照 |
| `/brigade metrics` | 指标快照 |

## 适合与不适合

**适合**：多文件重构、按模块并行开发、需要人把关发布的长期项目、想让 agent 干活但不想失去控制权的场景。

**不适合**：单文件小改（杀鸡用牛刀）、非 Git 仓库（工具会隐藏）、完全不要人工审批的无人值守流水线（设计上发布必须过人）。

## 已知边界

- 本机单进程协调：多个 Host 进程并发会被独占锁拒绝（fail closed）。
- 写域 guard 是启发式的：它按工具名、路径和常见 shell 写命令判断，不是文件系统沙箱；`node -e`、`python -c` 之类的进程内写入不在防护范围。
- 面板 HTTP 审批默认关闭；开启后要求 loopback、同源和进程 token。
- 没有按指标自动降档；多底座冲突（`E_PROVIDER_CONFLICT`）未实现。

## 开发

```bash
npm --prefix packages/dsh-brigade test   # 9 个套件，全绿才算过
```

- 实现真源：[`packages/dsh-brigade/IMPLEMENTATION.md`](packages/dsh-brigade/IMPLEMENTATION.md)；`docs/v3-*.md` 是历史设计稿。
- 设计↔实现对照与内部审计：[`docs/audit/`](docs/audit/)。
- 贡献流程：[CONTRIBUTING.md](CONTRIBUTING.md)；安全问题走私密通道：[SECURITY.md](SECURITY.md)。
- 许可证：[MIT](LICENSE)。
