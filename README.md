# dsh-brigade

DeepSeek Harness 的多智能体协作插件（brigade v3）：注册表真源 + agent 级 worktree 隔离 + 写域 guard + 证据化收口 + integration 候选验证后发布。本项目为单包仓库，插件实现位于 [`packages/dsh-brigade/`](packages/dsh-brigade/)，完整协议与工具契约见该目录的 [README.md](packages/dsh-brigade/README.md)。

## 安装

要求 Node.js >= 22，宿主为 DeepSeek Harness（DSH）。

```bash
# npm 发布后
dsh plugin --profile <profile> add dsh-brigade
```

本地开发或试用时，用绝对路径直接装载包目录：

```js
plugin_manager({ action: "install_bundle", target: "<本包目录绝对路径>" })
```

安装后新开会话执行 `/brigade doctor`，检查仓库、Git、tier 与未完成操作。

## 启用

目标仓库必须本身是 Git 仓库，且主工作树位于一个分支上（detached HEAD 会返回 `E_MAIN_DETACHED`）。首次启用先做 bootstrap，再规划任务：

```bash
/brigade bootstrap --commit "baseline before brigade"   # 必要时 git init 并落基线
```

```js
// 计划：任务不大可直写一个 step；full 需人类批准
brigade_plan({ mode: "direct", nodes: [{ title: "…", intent: "…", flow: "full" }] })
```

宿主侧插件与右栏面板是同一个包：把 `dsh-brigade` 加入 profile 的 `dsh.profile.bundles` 后重启 DSH，右栏会出现「brigade」页签。

## 安全模型（人审放行）

- **模型不能自批**：`/brigade approve <task_id>` 是唯一写入 `approval.by=human` 的路径，每一步都要批准，fast 流程也不例外。`brigade_plan` 只创建 `planned` 状态，`claim` 与发布路径都会复验审批，超过 `approvalTtlHours`（默认 24 小时）即过期，需要人重新批准。
- **没认领不能写**：未 `brigade_claim` 的会话写源码会被写域 guard 拒绝（`E_NOT_CLAIMED`）；写域按路径段边界判定，`src` 不放行 `src-old/`。
- **根必须委派**：根会话可规划与发布，但不能自己实现未完成 step 的写域（`E_DELEGATE_REQUIRED`）。
- **full 的 done 只在合并后**：`brigade_close` 最多到 `merging`，`brigade_merge` 在双亲 `P(M,H)` 上重跑全部 AC 并 `--ff-only` 后才置 `done`。
- **越界要人裁**：单步累计改动超过 3 个文件时默认拒绝，需 `/brigade override <task_id>` 由人放行；临时扩权用 `/brigade grant <task_id> <path> <hours>`。

## 状态面板

```bash
/brigade panel      # 进度 / 待批与过期审批 / 未完成 recovery / 准确的下一步命令
/brigade status
```

```js
brigade_query({ view: "panel" })
```

`/brigade panel` 与 `brigade_query({view:"panel"})` 输出同一份只读快照，不构成第二个真源。启用右栏面板后，页面每 3 秒轮询一次，展示进度条、节点列表与单步 / 全部 Approve 按钮，按钮写入的仍是 `/brigade approve` 的同一实现。常用恢复命令为 `/brigade recover`（只恢复可证明的未完成 operation）与 `/brigade doctor`。

## 开发与治理

```bash
npm --prefix packages/dsh-brigade test   # 9 个套件：smoke/faults/protocol/governance/perf/concurrency/adoption/hardening/ui
```

- 实现契约以 [`packages/dsh-brigade/IMPLEMENTATION.md`](packages/dsh-brigade/IMPLEMENTATION.md) 为真源；`docs/v3-*.md` 是历史设计稿，两者不一致时以实现与 `docs/audit/design-vs-impl.md` 的对照表为准。
- 贡献流程见 [CONTRIBUTING.md](CONTRIBUTING.md)；安全漏洞请走私密通道，见 [SECURITY.md](SECURITY.md)。
- 内部审计证据在 [`docs/audit/`](docs/audit/)（设计↔实现对照、安全边界、调度、状态一致性）。
- 许可证：[MIT](LICENSE)；npm 包内另附一份 [packages/dsh-brigade/LICENSE](packages/dsh-brigade/LICENSE)。
