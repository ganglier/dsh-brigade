# 开源前置仓库文件清单（T-004）

## 结论先行

本次补齐了三个对外文件：`SECURITY.md`（安全策略与威胁边界）、`CONTRIBUTING.md`（贡献流程与节点纪律）、`.github/workflows/ci.yml`（push / pull_request 上跑插件测试）。三者均为新增文件，不触碰 `lib/`、测试与既有文档。

## 清单

| 文件 | 作用 | 关键内容 | 校验方式 |
|---|---|---|---|
| `SECURITY.md` | 对外声明漏洞报告渠道、响应时限与安全模型 | 支持 0.13.x，更早版本不修；GitHub Security Advisories 私密报告，禁止公开 issue；72 小时确认 / 30 天修复；明确“宿主内运行、写域 guard 是启发式而非沙箱、`/brigade approve` 是唯一人工放行入口、发布只做 fast-forward”；列出已知不在防护范围的情况（本地可写文件系统、shell 内写、root 会话、loopback 批准路由无鉴权） | `node -e "const fs=require('fs');process.exit(fs.existsSync('SECURITY.md')?0:1)"`；人工核对支持版本与响应时限是否与发布流程一致 |
| `CONTRIBUTING.md` | 告诉贡献者如何搭环境、跑测试、提 PR 与遵守 brigade 节点纪律 | Node ≥ 22、Git；`npm --prefix packages/dsh-brigade test`；分支命名 `feat|fix|docs/<主题>`；提交 `[brigade] T-xxx …`；PR 必须过 CI 且实现者不得自审；任何节点开始前必须有人 `/brigade approve` 写 `approval.by=human` | `node -e "const fs=require('fs');process.exit(fs.existsSync('CONTRIBUTING.md')?0:1)"`；按文中命令本地跑一次测试确认退出 0 |
| `.github/workflows/ci.yml` | 在 GitHub 上自动跑插件测试 | 触发 `on: [push, pull_request]`；`ubuntu-latest`；`actions/checkout@v4`；`actions/setup-node@v4` 固定 Node 22；唯一测试步骤 `npm --prefix packages/dsh-brigade test`；不引用 secrets、不发布 npm | 本机无法执行 Actions 时用 YAML 解析器校验语法；推送后在 PR 的 Checks 里看 `ci / test` 是否绿；`grep -n "secrets" .github/workflows/ci.yml` 应无输出 |
| `LICENSE`（现状） | 声明许可证 | 仓库根 `dsh协作插件/` 当前**没有** `LICENSE`；许可证只存在于 `packages/dsh-brigade/LICENSE`，内容为 MIT License，Copyright (c) 2026 dsh-brigade contributors；`package.json` 的 `license` 字段为 `MIT` | `node -e "const fs=require('fs');process.exit(fs.existsSync('LICENSE')?1:0)"` 期望退出 0（根目录确实没有）；`Get-Content packages/dsh-brigade/LICENSE -TotalCount 3` 核对 MIT 与版权行 |

## 校验口径

- AC-1 在 worktree 根执行：`node -e "const fs=require('fs');process.exit(fs.existsSync('SECURITY.md')&&fs.existsSync('CONTRIBUTING.md')&&fs.existsSync('.github/workflows/ci.yml')?0:1)"`，期望 exit 0。
- AC-2 由宿主 judge：本文件 ≥600 汉字，且必须出现 `SECURITY.md`、`CONTRIBUTING`、`.github/workflows`、`LICENSE` 四个 token。
- 清单中的命令都应在 worktree（`.worktrees/dev-t-004`）根或仓库根执行；路径都是仓库相对路径。

本清单只覆盖开源发布所需的对外文件；`docs/audit/` 下安全、状态与追溯三份审计报告不在本次清单范围内，它们记录的是内部审计结论，面向维护者而非外部使用者。

## 缺口与后续

1. **根目录缺少 LICENSE 与 README。** 本节点写域不含 `LICENSE` 与根 `README.md`；开源发布前应把 `packages/dsh-brigade/LICENSE` 复制到仓库根，并由 T-005 补根 README（当前只有 `packages/dsh-brigade/README.md`）。
2. **CI 只在 Node 22 上跑。** `package.json` 的 `engines` 是 `>=20`，若承诺 20/22 双版本，后续应在 workflow 里加 matrix。当前按任务要求固定 22。
3. **安全承诺依赖未签名批准。** 如 `SECURITY.md` 所述，`approval.by=human` 是普通字符串；若要把“人类批准不可伪造”升级为可公开承诺，需要先实现签名或宿主一次性 token（见 `docs/audit/security/security-boundaries.md` 的建议 2）。
4. **测试脚本不是 node:test 形态。** 九个脚本各自用 `assert` 独立运行，`npm test` 是串行 shell 链；任一脚本非零即整体失败，CI 足以拦住回归，但没有 per-test 报告。
