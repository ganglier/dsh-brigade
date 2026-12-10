# 审计矩阵 A：L0 存储与 L3 注册表

审计对象：`docs/v3-01_总纲与恢复决定.md`、`docs/v3-02_L0存储与L3注册表.md`、`packages/dsh-cowork/IMPLEMENTATION.md` ↔ `lib/store.js`、`lib/coordinator.js`、`lib/recovery.js`、`lib/git.js`、`lib/util.js`、`test/faults.mjs`、`test/governance.mjs`、`test/concurrency.mjs`、`test/lock-holder.mjs`。
方法：只读静态比对；未运行任何测试。行号以此工作区当前版本为准，表格按可疑度降序。

## 1. 对照矩阵

| # | 设计条目（文档:行） | 实现位置（文件:行） | 判定 | 证据／问题 |
|---|---|---|---|---|
| 1 | `docs/v3-01_总纲与恢复决定.md:177` "新协调器确认旧子进程已终止后先恢复 operations/ 再服务" | `lib/commands.js:63` → `lib/coordinator.js:137` → `:89-99` | 不符 | `/cowork recover` 整体包在 `withRepoWrite(mainRoot, async () => {`（commands.js:63），而 `serialized()` 先跑 `assertNoPendingOperation(mainRoot, new Set(options.ignore ?? []))`；只要还有未完成 intent，命令在 `recover()` 之前就抛 `E_RECOVERY_REQUIRED`。全库只有 `lib/tools-merge.js:205`、`:296` 传 `{ ignore: [op.op_id] }`，commands 从不传。 |
| 2 | 同上（启动恢复） | `lib/commands.js:126-136`，全库无启动钩子 | 未实现 | `recoverOperations` 仅两处调用：`commands.js:127`、`test/faults.mjs:92`。`lib/index.js` 无恢复入口；`assertNoPendingOperation` 的提示语 "Run `/cowork recover` (or re-run the interrupted tool)" 与 #1 直接矛盾（重跑工具会 `beginOperation` 新 op_id，见 `coordinator.js:208`）。 |
| 3 | `docs/v3-02_L0存储与L3注册表.md:244` "跨进程选主使用 **OS 内核锁**…进程死亡由 OS 自动释放" | `lib/coordinator.js:27-44` | 不符 | `/** A best-effort OS-visible lock: an exclusively created file naming the owner. */` + `const fd = openSync(paths.lock, 'wx'); writeFileSync(fd, JSON.stringify({ pid: process.pid, at: nowIso() }));`。import 只有 `closeSync, openSync, readFileSync, rmSync, writeFileSync`，无 flock/LockFileEx。`IMPLEMENTATION.md:57` 已自述 "仍不是内核锁"。 |
| 4 | `v3-02:244` "文件残留不构成锁所有权" | `lib/coordinator.js:46-58`、`:74-79` | 不符 | 释放是 `rmSync(paths.lock, { force: true })`（不看 owner、不 close fd 判属）；抢锁是 EEXIST→`rmSync` → 重试 `openSync(...,'wx')`（`:74-79`）。A 的锁被 B 判死抢走后，A 的释放会删掉 B 的锁；两个进程可同时"持锁"。注释自认 "a stale file is harmless: ownership is the exclusive create" 与 rm 式释放不符。 |
| 5 | `v3-02:244` 自动释放 | `lib/coordinator.js:61-73`、`:17-25` | 部分一致 | `holder = JSON.parse(readFileSync(paths.lock, 'utf8'))` + `if (holder && holder.pid !== process.pid && processAlive(holder.pid))`；`processAlive` = `process.kill(pid, 0)`，EPERM 视为活。死 pid 会在下一次抢锁时被回收，但 pid 被复用即永久 `E_COORDINATOR_REQUIRED`，且没有 TTL。 |
| 6 | `docs/v3-01:261` 根 agent "必须有可查询的动作历史与修改日志" | `lib/commands.js:89-165`（approve/override/grant/tier） | 未实现 | `tier` 只 `writeJsonAtomic(policy, { tier, changed_by: 'human', change_reason })`（commands.js:149-165）；`override` 只 `saveNode({...node, override: {by:'human',...}})`（:106）；`grant` 只 `saveNode({...node, temp_grants:[...]})`（:121）。四者均不写 `cowork/operations/`、不 append `root-log/`。 |
| 7 | `v3-02:180` root-log 字段与写入口 | `lib/guard.js:172-179` | 部分一致 | `appendFileSync(join(pathsObj.rootLog, ...), JSON.stringify({ at, tool, paths, diff_stat, summary, session }))` —— 字段齐备；但只有经 guard 的根会话工具写触发，人工命令（#6）与 approve 不进日志；另 `lib/store.js:414-421 appendRootLog` 是读-改-写覆盖（非追加），存在第二份语义不同的实现。 |
| 8 | `v3-02:182` operations 覆盖 "checkpoint、**rebase**、**abandon**、full merge、fast publish" | 全库 kind 枚举：`tools-plan.js:1078/1099/1128`、`tools-work.js:805/943`、`tools-merge.js:174` | 未实现 | 实际只有 6 种：`full-claim`、`claim-sync`、`fast-claim`、`checkpoint`、`fast-publish`、`full-integration`。无 `rebase`/`abandon` intent；`recovery.js:385-386` 对未知 kind 直接 `stuck(op, \`unknown operation kind "${op.kind}"\`)`。 |
| 9 | 同上 + `commands.js:133` 自称 "Salvage/abandon is the intended path" | `commands.js` 动词表 `:65-75`；`tools-work.js:479-525` | 不符 | `/cowork` 只有 panel/approve/override/grant/recover/resolve/tier/metrics/status，无 abandon；`cowork_update` 的 abandon 走 `withAgentQueue`（tools-work.js:557/677/690）→ `serialized` → 同一闸门。结论：**卡住的 intent 没有任何工具命令能放弃**，只能手工删 `cowork/operations/*.json`（文档未写）。 |
| 10 | `v3-02:30` ".derived/（**可删**）"、`:49` "派生物可删可重建" | `lib/git.js:248-254`；`git ls-files cowork/.derived` | 不符 | `commitPaths` 用 `git add -f -- ...paths`，而所有 metadata 提交都是 `commitPaths(mainRoot, ['cowork'], ...)`（如 `tools-merge.js:294`）⇒ `.derived/` 被强制入库；实测 `git ls-files cowork/.derived` = 32 个文件（operations-done 21、receipts 3、writes 6 等）。删掉它就等于弄脏 `cowork/`。 |
| 11 | `v3-02:49` "落盘 `cowork/.derived/index.json`" | 仅 `lib/store.js:4` 注释提及 | 未实现 | 全库 `index.json` 只出现在注释 "`_memory.md`、`TREE.md` and `.derived/index.json` are projections"；无任何写入/读取路径。重建全靠目录扫描。 |
| 12 | `v3-02:38` "cowork/ 仍 git 跟踪"（含 operations） | `lib/git.js:339` | 不符 | `const needed = ['.worktrees/', '.cowork.lock', 'cowork/operations/', 'cowork/.derived/'];` 写入 `.git/info/exclude`；`git check-ignore` 实测 `cowork/operations/x.json` 命中 `.git/info/exclude:9`。durable intent 只在本机、永不入库，且 info/exclude 不随 clone 传播。 |
| 13 | `v3-02:182` "原子落盘并 fsync" | `lib/util.js:122-142` | 部分一致 | `const tmp = \`${file}.tmp-${process.pid}-${randomBytes(3).toString('hex')}\``；`writeFileSync(fd, body); fsyncSync(fd);`；`renameSync(tmp, file)`。有 fsync 与 rename，但**无目录 fsync**，且 writeJsonAtomic 自身无互斥、无 CAS，原子性完全依赖外层 coordinator 锁。 |
| 14 | `v3-02:183` "rev 每次写 +1…更新必须带 expected_rev（409 语义）" | `lib/store.js:111-118`、`:121-140` | 部分一致 | `saveNode` 只做 `next.rev = Number(node.rev ?? 0) + 1` 后写盘；`updateNode` 有 fence 但是 read-check-write：两个写者同时读到 rev=5 都会通过并各自写 rev=6（lost update）。单进程靠 `coordinator.js:110-145` 串行链，跨进程靠 #3 的 pid 锁。 |
| 15 | `v3-01:181` "发布后崩溃能幂等补 done" | `lib/recovery.js:338-341`、`:134-157` | 一致 | `const publishedBefore = isAncestor(mainRoot, p, headOf(mainRoot)); if (publishedBefore) { note(finishMerge(mainRoot, op, nodes, p, { publishedBefore: true })); }`，`finishMerge` 内 `commitPaths(mainRoot, ['cowork'], ...)`（:152）。真实事故可证：`git log` 有 `ccf40d7 parents=f8a0349 "[cowork] recovery: merge T-005 → f8a0349c"`。前提：仍需人工触发（见 #1/#2）。 |
| 16 | `v3-01:219` "只能补写已发布的节点，未发布候选不得置 done" | `lib/recovery.js:311-316`、`:343-346`；`test/faults.mjs:193` | 一致 | candidate/candidate-merged ⇒ `abortOperation(mainRoot, op, 'candidate was not verified')`；`if (op.phase === 'published') stuck(op, ...)`。测试断言 `assert.equal(node(fullId).status, 'merging', 'an unverified candidate never marks the node done')`。 |
| 17 | `v3-01:124` checkpoint 身份口径 | `lib/recovery.js:78-113` | 一致 | `parents.length === 2 && parents[1] === op.pre_head && treeOfCommit(mainRoot, named) === op.expected_tree && subjectOf(mainRoot, named) === op.message`；失败回退 `patchIdOfCommit` 唯一匹配（:105），多命中 `refusing to guess`（:106）。 |
| 18 | `v3-01:219` 恢复后不得自行升级节点 | `lib/recovery.js:288-300` | 一致 | 恢复后 `saveNode` 只写 `node_head` 与 `status: 'doing'`，并要求 `cowork_close({mode:"reverify"})`。`faults.mjs:174` 断言 `assert.equal(node(fullId).status, 'doing', 'a checkpoint recovery may not promote the node')`。 |
| 19 | `v3-01:165-167` 事务顺序 | `lib/tools-merge.js:192-203` | 一致 | main barrier 内 `commitAllMain(mainRoot, '[cowork-root] …')` → `commitPaths(mainRoot, ['cowork'], …)` → `sourceClean(...)` → `unowned = revList(h, ['--not', base])` 过滤 sync 与节点区间后 `E_MERGE_UNOWNED_COMMITS`。 |
| 20 | `v3-01:165` 合并事务先提交 root 源码 | `lib/tools-work.js:959-966`、`:985` | 部分一致 | fast 流程不自动提交 root 源码：`fail('E_MAIN_DIRTY', …'Commit or discard root source before fast publish; auto-committing it would advance M past node_base.')`；仅在 `overlap.length === 0` 时返回 `{ rebased: m }` 自动 rebase（:985）。full 才走 `commitAllMain`。 |
| 21 | `v3-02` 目录树声明的 L0/L2/L3 分层 | `lib/store.js:12-36` | 部分一致 | `coworkPaths` 把 registry、operations、branches、inbox、rejected、broadcast、board、agents、rootLog、derived 全部平铺在同一个 `cowork/` 下（14 个落点），无 L0/L2/L3 目录或独立后端；L2 记忆 `branches/<slug>/_memory.md` 与 L3 `registry/` 同层同介质。 |
| 22 | `v3-02:47` ">4KB 折叠标 [truncated]" | `lib/store.js:328-358` | 一致 | `renderTree` 用 `slice` + `[truncated]` 折叠，`writeFileSync` 直写；实测本仓 `cowork/TREE.md` = 643 B（7 节点），折叠分支未被触发。 |
| 23 | `v3-02:30` `.derived/denied` 拒绝记录 | `lib/store.js:31` 只有路径常量 | 未实现 | 全库 `paths.denied` 仅出现在 `store.js:56` 的 `ensureLayout` 建目录列表里，无任何写入点；被 guard 拒绝的写不会落盘，"谁被拒过"无法复查。 |
| 24 | `v3-01:178` 外部非 cowork 进程可绕过 barrier | 文档已声明 | 一致 | 边界被如实披露："外部非 cowork 进程可能绕过 barrier"；代码侧 `assertNoPendingOperation` 只挡住自家工具，与声明一致，不算缺陷。 |

## 2. 该模块 3 条真实可用性问题（按文档使用会失败／静默失效）

1. **崩溃后没有任何可用的恢复入口。** `recoverOperations` 只被 `/cowork recover` 调用，而该命令自身被 `assertNoPendingOperation` 挡在 `recover()` 之前（#1）。后果链：任一 intent 卡住 ⇒ 所有写工具与人工命令返回 `E_RECOVERY_REQUIRED` ⇒ 连通用的 abandon 也过不了闸（#9）⇒ 只能手工删 `cowork/operations/*.json`。测试全绿是因为 `faults.mjs:92` 直接调用 `recoverOperations(repo)`，**从未经过命令层**。
2. **锁会假死。** 进程被 kill 后若 pid 被复用（Windows 会话内回收很快）或锁文件所有者属于另一个用户（`process.kill` 抛 EPERM 被当作"活着"），仓库会永久返回 `E_COORDINATOR_REQUIRED`；文档说"残留文件不代表持锁"，实现恰恰用 pid 判活，语义相反。
3. **清派生目录会污染审计提交。** `.derived/` 已被 `git add -f` 入库（#10），手工删除/清空 `cowork/.derived/` 会让 `cowork/` 变脏，并在下一次 close/merge 的 `commitPaths(['cowork'])` 里把派生噪音一并提交；对"派生可删"这句文档照做的人会得到一份反向的审计记录。

## 3. 该模块 2 条错误估计（文档承诺 vs 实测/静态事实）

1. **`v3-02:49` "1000 节点内存扫描 <10ms、全量重建 <300ms（落盘 .derived/index.json）"** —— 实现里既没有 `index.json`（#11），也没有任何缓存：`loadRegistry` 每次调用都是 `for (const name of readdirSync(dir)) readNodeFile(join(dir, name))`（`store.js:91-101`），即 N 个文件 N 次 `readFileSync` + `JSON.parse`。一次 mutation 至少 3 次全量扫描（写工具、guard、`renderTree`），1000 节点 ≈ 3000 次同步读。当前仓库只有 7 个节点（`cowork/registry/*.json`）、TREE.md 643 B，尚看不出偏差；规模上去后该数字不成立。
2. **`v3-02:244` "进程死亡由 OS 自动释放"** —— 实现的"自动释放"发生条件更窄：必须**下一个 writer 先撞上 EEXIST**，才按 pid 判活回收（`coordinator.js:61-79`）；没有后台探活、没有 TTL（`withAgentQueue` 注释明写 "There is no TTL takeover"）。且 `test/lock-holder.mjs:11` 用 `writeFileSync(join(repo,'.cowork.lock'), JSON.stringify({pid: process.pid}))` 伪造持锁，`test/concurrency.mjs:125-148` 只验证 `E_COORDINATOR_REQUIRED` 这一侧，**从未验证内核级互斥与真·崩溃释放**。

## 4. 复核指引

- 关键路径：`guard.js:262`（写域前置拒绝）→ `commands.js:63`（recover 的包裹）→ `coordinator.js:119,137`（闸门）→ `:28-86`（锁）→ `store.js:91-118`（注册表读写）→ `recovery.js:116-157,286-353`（收尾）→ `git.js:248-254,339`（提交与排除）。
- 可独立复现的三条静态证据：`git check-ignore -v cowork/operations/x.json`（命中 info/exclude）、`git ls-files cowork/.derived | Measure-Object -Line`（32）、`git log --format="%h parents=%p %s" -1 ccf40d7`（parents=f8a0349）。
- 未做的验证：未跑 `test/faults.mjs`、`test/governance.mjs`、`test/concurrency.mjs`；#1/#9 的"命令层不可达"为静态调用链推导，建议主控用一次真机 `/cowork recover`（先制造一个 pending intent）确认。
