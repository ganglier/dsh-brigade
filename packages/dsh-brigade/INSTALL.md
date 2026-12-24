# dsh-brigade 快速安装指南

适用于 **dsh-brigade 0.19.0**。本包是 DeepSeek Harness（下称 DSH）的协作插件：一个主控会话拆计划，subagent 在各自 git worktree 里实现，证据通过后由 `brigade_merge` 发布到主线。

## 0. 前置条件

| 条件 | 要求 |
|---|---|
| DSH | 桌面版或 `dsh web`，能加载 profile 插件 |
| Node.js | **≥ 22** |
| Git | 已安装；使用插件的项目**必须是 git 仓库**（否则工具自动隐藏） |
| 平台 | Windows / macOS / Linux |

## 1. 解压

```bash
# Linux / macOS / Windows PowerShell 7（自带 tar）
tar -xzf dsh-brigade-0.19.0.tgz
# 得到 package/，例如：
#   package/lib/  package/test/  package/cordis.patch.yml  package/package.json  ...
```

Windows 也可右键用 7-Zip 解压 `.tgz`，再把里面的 `.tar` 解一层。

建议放到固定位置，例如：

```
D:\tools\dsh-brigade\package
```

## 2. 让 DSH 识别插件

在 **profile 目录**操作（默认 `C:\Users\<你>\.dsh\profiles\desktop`；`dsh web --profile <name>` 则是对应 profile）：

### 方式 A：link 安装（保留源码目录，适合开发/测试）

编辑 `package.json`：

```json
{
  "dependencies": {
    "dsh-brigade": "link:D:/tools/dsh-brigade/package"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-brigade"]
    }
  }
}
```

然后在同一目录执行：

```bash
pnpm install
```

DSH profile 由 **pnpm** 管理（目录里有 `pnpm-lock.yaml`），不要用 npm。桌面版自带 pnpm（`E:\dsh\resources\runtime\...\pnpm`）；命令行没有时先装 pnpm ≥ 8。

`node_modules/dsh-brigade` 会指回解压目录，改动源码即时可见（仍需重启宿主生效）。

### 方式 B：直接从 tgz 安装（适合干净迁移）

```bash
pnpm add -D D:\path\to\dsh-brigade-0.19.0.tgz
```

再把 `"dsh-brigade"` 加入 `dsh.profile.bundles`（同上）。

> 只想手动建链接也可以（PowerShell）：
>
> ```powershell
> New-Item -ItemType Junction `
>   -Path "$HOME\.dsh\profiles\desktop\node_modules\dsh-brigade" `
>   -Target "D:\tools\dsh-brigade\package"
> ```

## 3. 启用并重启

1. 保存 `package.json`；
2. **完全退出并重启 DSH**（桌面版关窗口后重开；CLI 重新 `dsh web`）。插件在宿主启动时装载；
3. 新开会话，确认以下任一出现：
   - 工具列表里有 `brigade_plan` / `brigade_claim` / `brigade_merge` 等 8 个工具；
   - 右侧边栏 “+” 的胶囊列表里有 **brigade** 面板；
4. 在目标项目根执行 `/brigade doctor` 自检（必须是 git 仓库）。

首次启用前，目标项目需要：

```bash
git init -b main
git add -A
git commit -m "baseline"
```

没有 git 仓库时工具会隐藏，并在提示里说明原因。

## 4. 自检（解压目录内）

```bash
cd package
npm test            # 11 个套件；全部 EXIT=0 即通过
# 或逐个跑：
node test/smoke.mjs
node test/ui.mjs
```

`npm test` 不依赖 DSH 运行时，会在临时目录自建 git 仓库。

## 5. 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| 右栏没有 brigade 面板 | 页面是启用前打开的。刷新页面（Ctrl+R）；仍不行则重启 DSH |
| 工具列表没有 brigade_* | profile 的 `bundles` 未加、或宿主未重启 |
| 启动时报插件错误 | 确认解压完整（`package/lib/client.js`、`package/cordis.patch.yml` 存在）且 Node ≥ 22 |
| 工具在项目里消失 | 当前目录不是 git 仓库；先 `git init` + 首次提交 |
| Windows 下写入意外被拒 | 使用 0.18.0 及以上（0.18.0 已修复正斜杠路径被误判为符号链接越界的问题） |

## 6. 卸载

1. 从 profile `dsh.profile.bundles` 删除 `"dsh-brigade"`；
2. `pnpm remove dsh-brigade`（或删除 `node_modules/dsh-brigade` junction）；
3. 重启 DSH。项目里的 `brigade/` 运行时目录保留即可，不会影响其他工具。
