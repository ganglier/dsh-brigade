# 安全策略

## 支持版本

| 版本 | 支持状态 | 说明 |
|---|---|---|
| 0.15.x | 支持 | 当前发布线，接收安全修复 |
| 0.14.x 及更早 | 不支持 | 请先升级到 0.15.x |

安全修复只落在当前发布线；升级方式见 `packages/dsh-brigade/README.md` 的安装一节。

## 报告安全漏洞

请使用 GitHub Security Advisories 的私密报告通道（仓库 Security 页 → Report a vulnerability），**不要**开公开 issue。

报告请包含：受影响版本、复现步骤、最小复现仓库（如适用）、以及你认为的影响面。请不要在公开渠道贴出可直接执行的绕过脚本或逐步利用指令；私密报告中的 PoC 仅用于定位问题。

响应时限（以工作日计）：

- 72 小时内确认收到并给出初判；
- 30 天内给出修复或缓解方案；
- 若需更长排期，会在确认时说明原因与下一次同步时间。

## 安全模型与威胁边界

本插件是运行在 DeepSeek Harness 宿主进程内的协作插件，与宿主同权限。它提供的是**协作治理**，不是对抗性沙箱。公开承诺仅限于：

1. **发布需要人工批准。** `/brigade approve <task_id>` 是唯一写入 `approval.by=human` 的入口（右栏面板按钮复用同一实现），claim 与发布路径都会复验；默认 24 小时过期（`approvalTtlHours`），且批准绑定计划内容（`plan_hash`），计划关键字段变更后旧批准自动失效。模型无法通过 `brigade_*` 工具自批。右栏面板的 HTTP 审批**默认关闭**；开启 `panelApproval` 后要求 loopback Host、同源 `Origin`、进程内随机 token 与 `application/json`，同样走人裁实现。
2. **发布只做 fast-forward。** full 流在集成候选上重跑 AC 后 `--ff-only` 发布，fast 流在候选上重跑 AC 后 ff 发布；不产生无法追溯的 merge 提交。
3. **写域边界用于防止误写。** 子代理只能在节点声明的 `owned_paths.write` 内写入；`brigade/` 只经工具写入。guard 是**启发式**的：它按工具名、路径前缀和 shell 命令正则判断，看不到 shell 内部（如 `node -e`、`python -c`），也不是文件系统权限。

因此以下**不在**防护范围内，不应作为漏洞报告：

- 攻击者已经能读写仓库文件系统，或直接修改 `brigade/registry/*.json`（`approval.by` 是普通字符串，无签名）；
- 通过 shell 或非 brigade 工具绕过 guard 的写入（设计上 guard 看不到 shell 内部）；
- root 编排会话在无节点占用路径上的写入；
- 能读取同机 loopback 端口与面板 token、或能直接改宿主进程内存的本地攻击者（面板审批在 `panelApproval: true` 时要求 loopback + same-origin + 进程 token，默认关闭）。

我们承诺的是“防误操作与防模型越权”，不是“防有意识的本地攻击者”。若你发现能在**未伪造注册表**的前提下绕过第 1、2 条承诺的路径，请按上面的私密渠道报告。

## 公开讨论纪律

在修复发布前，请勿在 issue、讨论区或社交平台发布可复现的绕过步骤、利用代码或“如何逃逸 guard”的教程。文档中的代码片段与 `<code>` 形式只用于说明边界，不得被改写成绕过说明或自动化攻击脚本。

## 依赖与供应链

本包运行时不引入第三方依赖（`package.json` 无 `dependencies`）；测试与 CI 只使用 Node 内置模块。npm 发布产物只包含 `lib/`、`test/`、`cordis.patch.yml` 与文档，见 `packages/dsh-brigade/package.json` 的 `files` 字段。
