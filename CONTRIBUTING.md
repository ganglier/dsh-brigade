# 贡献指南

感谢参与 dsh-brigade。本仓库是 DeepSeek Harness 的协作插件，开发流程本身也走 brigade 的节点制。

## 环境

- Node.js ≥ 22（CI 固定 22 LTS；`package.json` 的运行时下限同为 `>=22`）
- Git（需支持 worktree；建议 2.30+）
- 在仓库根执行；Windows / macOS / Linux 均可

## 本地测试

```bash
npm --prefix packages/dsh-brigade test
```

该命令依次运行 `smoke`、`faults`、`protocol`、`governance`、`perf`、`concurrency`、`automation`、`adoption`、`hardening`、`ui`，全部只用 Node 内置模块与本地 `lib/`。单跑某个脚本：

```bash
node packages/dsh-brigade/test/smoke.mjs
```

测试会在系统临时目录创建一次性 Git 仓库并设置本地身份，不需要网络、数据库或第三方依赖。

## 分支与提交

- 分支：`feat/<主题>`、`fix/<主题>`、`docs/<主题>`，主题用短横线，例如 `feat/panel-ttl`。
- 提交信息：`[brigade] T-xxx <一句话>`；没有节点号时用 `[brigade] <模块>: <一句话>`。保持一条提交只做一件事。
- 不提交：`node_modules/`、临时 worktree、`.env`、凭据、生成的覆盖率或日志。`.gitignore` 未覆盖的本地文件不要用 `git add -A` 扫进来。

## Pull Request 流程

1. 从 `main` 切分支，保持改动聚焦；一个 PR 解决一个问题。
2. 推送前本地跑 `npm --prefix packages/dsh-brigade test` 并确保退出码为 0。
3. CI（GitHub Actions，见 `.github/workflows/ci.yml`）必须在 PR 上通过；工作流不引用 secrets。
4. 必须有人工 review，且**实现者不得自审自己的 PR**；评审者应独立于该改动的实现者。涉及安全边界（`lib/guard.js`、`lib/approve.js`、`lib/http.js`）时，请额外说明威胁模型与失败路径。
5. 合并由维护者执行；本仓库的 brigade full 流由 root 或人类在 AC 重跑后 fast-forward 发布。

## brigade 节点纪律

- 任何节点开始实现前，必须已经有人执行 `/brigade approve <task_id>`，使 `approval.by=human`；claim 与发布都会复验，默认 24 小时过期。
- 子代理只在 `.worktrees/<agent_slug>` 内写，且只写节点 `owned_paths.write`；不直接改主工作树、不直接改 `brigade/`。
- 每步累计改动默认 ≤3 个文件；确需更多，在计划时声明 `max_files` 并在 PR 说明理由。
- 收口前跑 `brigade_evidence`，提交事实与命令退出码，再 `brigade_close`；不得把“没跑过”写成通过。

## 许可证

贡献按 MIT 许可提交。仓库根目录与 `packages/dsh-brigade/LICENSE` 各有一份 MIT 许可证（Copyright (c) 2026 dsh-brigade contributors）。提交即表示你同意以该许可证发布你的贡献。
