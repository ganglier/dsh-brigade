# dsh-brigade 开源发布元数据清单

本文件记录 `packages/dsh-brigade/package.json` 中面向 npm 与代码托管平台的元数据、取值理由，以及发布前必须由人确认的待办。对应节点 T-005（开源前置：元数据与忽略规则）。

## 字段清单

| 字段 | 值 | 理由 |
|---|---|---|
| `name` | `dsh-brigade` | 包名保持与插件标识一致；发布前需确认 npm registry 上该名称未被占用，否则改用 scope（如 `@<org>/dsh-brigade`）。 |
| `version` | `0.13.0`（未改动） | 元数据补齐不构成功能变更，版本号由发布流程统一决定，本节点不擅自升版。 |
| `license` | `MIT` | 仓库已存在 `packages/dsh-brigade/LICENSE`（MIT License，Copyright (c) 2026 dsh-brigade contributors），与 `package.json` 声明一致；npm 页面会展示该许可证。 |
| `repository` | `{type:"git", url:"git+https://github.com/ganglier/dsh-brigade.git"}` | 让 npm 页面出现「Repository」链接，也便于 `npm repo dsh-brigade` 直达源码。**当前 URL 为占位值**，发布前必须替换为真实仓库地址。 |
| `bugs` | `https://github.com/ganglier/dsh-brigade/issues` | 指向 issue 追踪页，用户反馈有明确入口；必须与 `repository` 的真实地址保持一致，否则会出现死链。 |
| `homepage` | `https://github.com/ganglier/dsh-brigade#readme` | npm 页面「Homepage」链接；指向 README 而非裸仓库首页，使用者打开即可看到安装与安全说明。 |
| `keywords` | `dsh`、`dsh-plugin`、`deepseek-harness`、`plugin`、`multi-agent`、`orchestration`、`brigade`、`agent-worktree`、`git-worktree` | npm 搜索依赖关键词：`dsh` / `deepseek-harness` 定位宿主生态，`multi-agent` / `orchestration` 描述能力，`brigade` / `git-worktree` 描述实现形态，覆盖宿主名、能力与机制三个检索面。 |
| `engines.node` | `>=22` | 插件与宿主均按 Node 22 及以上验证（本机验证环境为 v24.18.0）；声明下限可避免 Node 20 用户在无提示情况下遇到运行时差异。 |
| `files` | `lib`、`cordis.patch.yml`、`README.md`、`CHANGELOG.md`、`LICENSE` | 只发布运行必需文件与说明文档，排除 `test/` 与开发文档以缩小产物体积。**注意**：`cordis.patch.yml` 必须保留——`dsh.bundle.patch` 指向它，缺失会导致安装后插件无法挂载。 |
| `main` / `exports` | `lib/index.js`、`./client` → `lib/client.js` | 未改动；宿主按此入口加载插件与客户端面板。 |

## 忽略规则

根目录新增 `.gitignore`，忽略 `node_modules/`、`brigade/`、`.worktrees/`、`*.log`、`.DS_Store`、`coverage/`。其中 `brigade/` 与 `.worktrees/` 是插件运行时产生的协调状态（注册表、账本、证据、子代理工作树），不应随开源仓库分发；依赖锁文件不忽略，保证可复现安装。

## 发布前待办（必须由人确认）

1. **确认 GitHub 仓库地址**：`repository`、`bugs`、`homepage` 三处当前统一使用 `github.com/ganglier/dsh-brigade` 占位，发布前替换为真实 owner/repo，并保证三者前缀一致。
2. **确认 npm 包名占用**：执行 `npm view dsh-brigade` 确认名称空闲；若已被占用，改用带 scope 的包名并同步修改 README 中的 `dsh plugin add` 命令。
3. **确认 LICENSE 文件随包发布**：`files` 已包含 `LICENSE`，发布前用 `npm pack --dry-run` 核对清单，确保 MIT 全文进入 tarball。
4. **核对 engines 与宿主要求**：确认 DSH 宿主实际支持的 Node 下限与 `>=22` 一致，避免安装被 engines 拦截。
5. **处理已跟踪的 brigade 目录**：`brigade/` 下的注册表文件当前仍被 Git 跟踪，新增忽略规则只影响未跟踪文件；若决定完全不发布协调状态，需另行 `git rm -r --cached brigade/`，该操作涉及历史索引变更，交由人决定。
6. **发布后复查**：安装 tarball 后确认 `cordis.patch.yml` 可被解析、右栏面板可加载，并检查 npm 页面上的 Repository / Homepage / License 三个链接均可达。
