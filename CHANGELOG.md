# 变更记录

本文件记录 **dsh-better-debug** 的每一次已发布变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

> **关于 0.3.5 之前的部分**：本文件从 0.3.6 起才存在，更早的版本由 git 历史回补（20 个 commit / 16 个 tag）。回补时只记录**用户可观察的行为变化**与**根因**，不记录内部重构；每条根因都来自当时 commit message 的实测记录，不是事后追述。

版本节奏提醒：0.3.0 → 0.3.5 在两天内连发 6 个版本，全部是深审挖出的缺陷。0.x 阶段的次版本号可能包含行为改变，升级前请看一眼对应小节。

---

## 0.5.4 — 2027-01-01 — DSH 0.4.0 适配补丁

> 主测宿主 DSH 0.4.0-rc.2；只改适配面，不动任何闸门判据与阈值。

### 修复

- **面板准入改用宿主路由鉴权**：DSH 0.4.0 已移除 `connection.requestRejection`，旧的自建 `createRequestGate` 恒返回 0（实际放行）。`registerPanel` 改为 `webServer.register({ kind: 'prefix', path: '/better-debug', auth: 'required' })`，由宿主 `webserver/authorize` 在进入 handler 前统一鉴权（无凭证 401、Host/Origin 不合规 403、无可用授权方 503）；删除 `createRequestGate` 及 handler 内的拒绝分支。
- **不再读写 webServer 私有路由表 `prefixes`**：热重载只通过上一代 `register()` 返回的 disposer 摘路由，不再直接 `delete` 内部 Map。
- **`engines.dsh` 加上界**：`>=0.2.1-rc.5` → `>=0.2.1-rc.5 <0.5.0`。0.4.0-rc.2 仍在范围内（含 prerelease 匹配）；README 中英文补主测版本说明。KNOWN-ISSUES 的 ENG-1 关闭。
- **fs intent 的目标路径兼容 opaque key**：`targetPath` 优先取 `targetKey`（本地后端为 realpath，与工作区扫描同口径）；当它不再是绝对路径时退回 `displayPath`。远程 URI 仍不进入本地写入计数。
- **注释同步**：PTC 派发事件的发出者更新为 `dsh-tool-registry-ptc`（旧名 `dsh-tool-executor-ptc` 已不存在）。

### 测试

- `test/panel.mjs` 14b 重写为断言路由 `auth === 'required'`、注册不读 `connection` / `prefixes`、放行后 handler 正常响应；语义开关用例改为断言共用前缀路由的鉴权声明。删除依赖已移除 API 的旧假 connection 用例。panel 218/218。

---

## 0.5.3 — 2026-12-27 — M 证据展示修正、纯机械观测加固与可选只读语义扩展

> 本批主题：观测先行与可选实验扩展。M 现役默认仍是 `metaGate: 'shadow'` 不开口；语义扩展默认 `semanticEnabled: false`（面板按钮同样默认关）；不改验证清账、不改现役 O/P `measureKey`、不引入任何主包运行时依赖。

### 修复

- **M 与 `meta-shadow-v2` 的证据 `sample` 只取真失败行，`mTargets` 兜底补齐被测文件。** 原 `mSample` 取 stdout 前 160 字，在真机唯一现役 M 真候选 episode（1,622 会话精确回放）里「最近一条」显示成了 `PASS` 行、`targets` 为空；v2 `shadowSampleOf` 也漏剥 `rite-Output` 包装残句。现统一由新导出纯函数 `failureSampleOf` 剥掉包装器回显与通过行后优先挑 `FAILED`/`FAIL`/`×` 行（回退异常特征行与尾部有效行）；`mTargets` 为空时取 `measureTargetParts` 的被测目标。仅改展示与去重 mark 字符串，不改 `mRounds`、`failSet` 与任何计数判据（92c 断言计数序列不变）。

### 新增

- **M 纯机械观测三项（Phase 1）**：核心测试目标键 `measureTargetKey`（剥 `cd`/管道尾/重定向，同测试不同包装同键、不同测试目标不并键）；并行旁路观测 `meta-shadow-v2`（`exitRounds` / `localRounds` / `setRounds` 与清洗后 `sample`）；`measure` 行在清账时记录 `blindBefore` / `amnesty`（面板显式解析并跳过 shadow 行，不污染 `log.lines` 与指标）。
- **真机回顾工具 `scripts/review-shadow.mjs` 与 M 候选回放脚本 `scripts/replay-m-exam.mjs`**：前者只读宿主 `.zstd` 会话回放与线上候选回链、支持 `--label` 持久化标注与 Gate 1 汇总；后者用生产 `createMeasureSettler` 全量回放精确抽取现役/v2/临门一脚三层候选与前后交错上下文（产物均落在仓库外 `<DSH_HOME>/logs/shadow-review/`）。
- **可选本地语义只读观测扩展（独立包 `dsh-better-debug-semantic` + 单一全局开关 `semanticEnabled`，默认 `false`）**：扩展不进主包依赖、默认不下载。开关只决定跑不跑本地句向量模型做**只读观测**：`true` 时在 `meta-shadow-v2` 记录因果滚动参照三态 `sem=stay|shift|unknown`，并旁路写引用向量对照 `cite-sem`（编码纯观察要点行，避开 128-token 截断与模板稀释）；面板自动忽略附加行。**语义永不挂起 M、永不改变任何闸门是否注入、永不参与验证清账**（真机 1,621 会话 + 139 条标签与 M 真候选回放证据见 `docs/semantic-addon-design.md` 附录）。面板顶部新增「语义观测」按钮（默认显示关）：可在运行时启停只读观测 worker（关闭即 dispose 释放模型内存），不写配置文件，重载后回到配置默认；需先单独安装扩展（`npx --yes -p dsh-better-debug-semantic dsh-semantic-install`，SHA-256 校验模型、ModelScope/hf-mirror 自动切换并支持 `--from-dir` 离线安装），扩展未安装时静默回退纯机械路径。

## 0.5.2 — 2026-12-25 — 审查收尾：L1 跨轮水位、多实例写队列共享与日志/账本载荷截断

> 四条都来自代码审查确认的边界与并发缺陷，各带先红后绿的回归测试；不改判据阈值，不改闸门与审计契约。

### 修复

- **L1 跨轮清零水位落穿时误吞新 turn 首步写入。** 上轮清零早于基线（`lastSettleStep < prevStep`）时，`settledAcrossGap` 为 false 落穿到下面的 `atStep <= lastSettleStep` 判断，那里没带轮次，新 turn 首步 `atStep=0` 被上轮步号吞掉（实测 `watch-gap ... kept=2` 后紧跟 `watch-settled ... at0 suppressed=2`），间隙里的真盲改静默漏计。现在同轮才比 `lastSettleStep`，跨轮一律只由 `settledAcrossGap` 分支裁决；同轮「先写后测」的保守丢弃与 `7c2` 跨轮跳过分支均不变。
- **同一路径多 `createLogWriter` 实例并发写时共享写队列与字节游标。** 原先队列与 `logBytes` 是实例闭包变量，热重载或多实例共写同一 `logFile` 时各自排队，两个实例的轮转同时读同一份最老归档压进 `.baseline` 并互相 rename 覆盖（Windows 实测 100 行被计成 332 次注入、丢 8 行、报 4 次 `EPERM`）。现按规范化绝对路径在进程内共享写队列与游标（Windows 键统一小写）；`logFile: ''` 不进注册表。跨进程共写同一文件仍需外部避免。
- **`execution` 日志行载荷保结构截断。** `args` / `text` 全量写盘会让单行膨胀到几十 KB 甚至更大、加速日志轮转。现在只截断落盘副本：`text` 留头尾各 1024 字符（保住末尾 `[exit code: N]` 与失败摘要）并标注省略长度；`args` 字符串值逐个截到 512 字符，整体超 4096 字符时包成 `{"truncated":true,"preview":...}`。**始终输出合法 JSON 字面量**，`parseLine` 的括号/引号遮罩与 `compactLogLine`、`readTrialRecords` 不受影响；参与 `runOk` / `settleMeasure` 的原始数据不截断。
- **`ExecutionLedger.completed` 审计副本不再驻留完整大字段。** 完成调用在审计 Map 里最多驻留 128 条，每条原先带整段 `args` 与 `result.text`。现在 `finish()` 返回给调用方的对象保持完整，放进 `completed` 的浅拷贝副本将 `args` 字符串值与 `result.text` 截到 512 字符预览，`exitCode` / `ok` / `isError` / `verdict` 原样保留，「完成调用仍可审计」契约不破。

## 0.5.1 — 2026-12-25 — 判据换血：M 看轨迹、F 取得到目标、A/C 合成一笔账

> 四条改动都换「判据拿什么当输入」，一个阈值都没调。每条保留根因与被排除的那一面。

### 修复

- **M：输入从 `futile` 换成行为轨迹（per-series 无进展轮数）。** 旧判据数的是「提醒之后窗口内有没有转向」，那是**投递管道自己的指标**：拿它冒充「模型卡在同一层」，等于用一个信号数自己有没有被听见。真机 29 条 `futile` 里 15 条来自同一场 29 次注入的会话，M 于是既漏又吵。现在一轮 = 同一 `measureKey` 上 `writeSeq` 增长后紧跟一次 `verifies` 失败；没有进展 = 失败集合相对上一轮既不严格收缩、也没换到滑动窗口（`NO_PROGRESS_WINDOW = 5`）之外的全新目标；连续 `metaNoProgressRounds`（默认 3）轮触发。`unchanged` 计为无进展 —— P 在 `unchanged` 时清零（它的语义是「修出下一个失败」），所以 M 用**独立计数器**，不复用 `repairChain`。
- **M 默认只观测不注入（`metaGate: 'shadow'`）。** 先攒真机到达点，再决定开不开口；旧键 `metaAfterFutile` 已无读取点，`apply` 对它单独告警（否则用户把 2 改成 3 会以为生效，实际跑的是另一个量纲的默认 3）。
- **F：正文抽不出目标时回落到调用参数（SIG-2）。** `errorTargetOf` 抽不到 target ⇒ `familyKey` 为空 ⇒ 整族不进 `errorFamilies`，F 只剩 B 的复读。两个高频形态（`old_string was not found in file`、`npm ERR! code ELIFECYCLE`）都不带路径。新增 `errorTargetFromArgs()`：按 `path` / `file_path` / `notebook_path` / `script_path` / `target_file` 取，再退到 `command`；**刻意不认 `workdir`** —— 目录级目标会把同一项目里互不相关的报错塌成一族（组 45 反例）。
- **A/C 合一：一个检测器、一个槽、两种措辞。** A 与 C 说的本来就是同一件事（「自上次测量以来改了 N 处、中间没有验证」），拆成两个信号带来两套阈值、两套重置、两个额度：同一批改动能被两种话术各说一遍，而仲裁里的 `same-scene` 让位让 C 在 A/B 命中后彻底说不出话。真机回放：同一个 turn 内先后各说一遍 **6/9** 个 turn，同一条消息里同时出现 0 次。现在只有 `fired.AC` 一个槽：集中（单路径 ≥ `repeatEditThreshold`）优先，否则铺开（`blindWrites ≥ noVerifyWrites` 且摊在 ≥2 个文件，或出现过 PTC 写入 —— PTC 的写入身份不是真实路径，不算它就是让整条通道失明）；重新武装只有一条规则（`verifiedOk && settled`），搜索同级；`same-scene` 让位删除。
- **观测层：PowerShell 方言不再被当成遮蔽。** 管道后段全是纯输出整形 cmdlet（`Select-Object` / `Format-Table` / `Out-String` / `Tee-Object` …）时 `$LASTEXITCODE` 仍由上游原生命令决定，不再一律判 `masked-exit`；`; "exit=$LASTEXITCODE"` / `; Write-Output $LASTEXITCODE` / `; exit $LASTEXITCODE` 这类回声放行。`; echo done`、`|| true`、`| cat` 与 bash 侧全部保持严格降级。`*> $null` / `*>> log` 先剥重定向再判，不再留下裸 `*` 被读成「只跑指定文件」。
- **`settled` 补上 `checked`。** `obtains` 的成功（`eslint --fix`、`prettier --write`、只打印的探针）既不清账也不解武装：它改了文件，没有回答「改动对不对」。
- **面板文案与信息层级精简（`web/index.html`）。** 去掉全部区块教学段落（`p.hint`）、副标题、重复标签与条目标签里的 `· 实验性`；口径解释收进 info 图标 tooltip（悬停与键盘 `:focus-visible` 均可展开，按钮带 `type="button"` 与 `aria-label`），运行参数与日志行型映射收进默认折叠的原生 `<details>`。常态失明 / 观测降级横幅、历史故障与测试会话残留提示、重置确认与后果说明保持可见；修正引用率卡「命中」与「引用率」两个百分比并排造成的歧义；README 顶部与仓库整页配图（`docs/screenshot-overview.png` / `docs/screenshot-panel.png`）同步更新为新界面。
- **面板增量缓存按字节切分（PANEL-1）。** `absorb()` 旧版先 `toString('utf8')` 再按 `Buffer.byteLength(head)` 回算 `tail` 偏移：遇到 `0xC3 0x28` 这类非法 UTF-8 字节（解码成 3 字节 U+FFFD）偏移比真实位置大，吃掉 `tail` 里下一条半行日志的开头几个字节，补齐后整条 `inject` 漏统计（实测复现 2 条只计 1 条）。改为 `buffer.lastIndexOf(0x0a)` 在字节层切分，`parseLog` 直接吃 Buffer。
- **面板 500 不外泄内部错误原文（PANEL-3）。** 外层 catch 与 `POST /better-debug/reset` 写日志失败原先把 `error.message` 写回响应体（文件系统错误原文含日志文件绝对路径），统一改为固定 `{ ok: false, error: 'internal' }`。
- **`pack-check` 不再静默跳过不存在的脚本路径（TOOL-3）。** 对仓库路径形态的 token（以 `./` / `../` 开头或带 `.mjs` / `.cjs` / `.js` / `.json` 扩展名且含 `/`）要求文件真实存在，打错成 `test/smi.mjs` 直接非 0 退出；包加载器子路径（如 `ts-node/register`）维持跳过不误伤。

### 变更

- **`selfReport` 默认关。** `[判定=属实|部分属实|误报]` 会出现在用户可见的回复里，观察效应大于收益；要自述得显式 `selfReport: true`。
- **`metaGate` 变三档**（`off` / `shadow` / `inject`），`metaAfterFutile` → `metaNoProgressRounds`；`true` 仍映射 `inject`，`false` 映射 `off`，其余按 `shadow`。

### 测试

- sim 550/550：新增组 86（SIG-2 目标回落，含「不带任何目标不得塌进同一族」反例）、组 33/63/69/84c 按轨迹语义重写、16 条 A/C 双账本断言改成单账本（含仲裁矩阵：C 不再让 A/B，P 压 F 压 B 不变）。
- 外部深评 P0 补丁后：sim 559/559（组 88 新增 9 条 P0 回归）、panel 196/196（15h 并发写轮转回归，slow 197/197）。
- 外部深评 P1 补丁后：sim 567/567（组 89 新增 8 条 P1 回归，含 7 条先红后绿用例 + 1 条同文件 LSP 真振荡正对照）。
- KNOWN-ISSUES 收尾批次后：sim 570/570（组 90 新增 ENG-2 多会话隔离与 `session/disposed` 释放 3 条）、panel 199/199（slow 200/200，PANEL-1 / PANEL-3 共 3 条先红后绿用例）、新增 `test/pack-check.mjs` 3/3（接入 `test:unit` 与 `check`）。同步清理 `KNOWN-ISSUES.md` 里 SIG-6 / SIG-8 / PA-10 / TUNE / L1-10 的过时正文与状态。
- 面板精简后：panel 203/203（slow 204/204，新增第 23 节校验无冗余说明段、info 按钮无障碍属性与重置/告警语义）。
- `npm run verify` exit 0（check / lint / pack-check / sim / trial / execution / watch / panel / client / posix / linux / slow / probe）。

### 外部深评 P0 修复（2026-12-25 追加）

- **假绿洗白**：无方括号 `[exit code: N]` 时正文回显的 `exit status: 0` 不再压过尾部真实失败；`looksLikeFailure` 补上 `failing`，`tailLooksFailed` / `hasFailureEvidence` 不再把非零统计（`2 failing` / `3 failures`）当普通聚合行跳过；方括号退出码优先级不变（取最后一条）。`execution` 与 `measure` 日志共用同一个 `ok` 判定。
- **验证范围绕过**：Ruff `--show-files` / `--show-settings` 移出 safe 白名单（只列文件/打印配置，不跑 lint）；`script_path` 命中 `script-whitelist` 时也过 `verificationLimitReason`（`npm test || true` 降级为 `masked-exit` 不验证）。
- **`npm ERR!` 断链**：`npm ERR!` 输出在 `hasFailureEvidence` 层识别为失败证据、返回 `FAILSET_OPAQUE`（不造恒定 hash 假条目推进补丁链）；P/M 结算分支额外要求 `failSet.size > 0` 才更新失败面账本，非 opaque 的空集也不再被读成「收缩清零」。
- **并发写日志串行化**：`createLogWriter` 内部用 Promise 队列串行执行落盘与轮转，`await record()` 仍等到真实写盘完成；修复并发写同时看到旧 `logBytes` 一起轮转导致同一归档重复压入 `.baseline`（实测 30 次）与丢行的问题。
- **QUIET 误静音**：`别搜` 加 lookahead `(?!索)`，「分别搜索 / 别搜索」不再命中静音祈使句，「别搜了」照常静音。

### 外部深评 P1 修复（2026-12-25 追加）

- **跨轮零证据重放 B / M（P1-1）**：`CARRY` 原先携带慢状态（`failEpisodes` / `measureSeries`）却重置 `lastFireMark`，导致新 turn 的 step 1 pre-step 在没有任何新写入/新失败时立刻重发 B，inject 模式下的 M 也按旧 `mRounds` 每轮重发。现在 `lastFireMark` 进 `CARRY`（新写入/报错/失败会推进 seq 自动重开闸门，不会永久静音）；M 的投递分支按 `rounds|targets|sample` 计算 `mark` 记入跨轮保留的 `lastMetaFiredMark`，同一 mark 已投递过不再重发（同一回路有新进展产生新 mark 仍可在后续 turn 说一次）；`lastMetaShadow` 一并跨轮去重。
- **M 首轮 off-by-one（P1-4）**：`series` 初始化补 `mWriteSeq: s.writeSeq`，并把首次观测到的失败作为**基线**（`mBaselined=true`、`mRounds=0`、记录 `mLastSet` 与 `mWriteSeq`），不再计成「无进展第 1 轮」。修掉「测试前改个无关文件 + 首次失败 + 改 2 轮」就被说成「你已经改到第 3 轮」的问题；只有基线之后真正完成「写入 → 验证仍失败且无进展」的轮数才计数，文案里的轮数与行为轨迹一致。组 33 / 63 夹具补显式基线失败 `m0` 以匹配修正后的语义（组 33 同时钉住文案「第 3 轮」），组 88d 中两次失败的 `mRounds` 期望同步为 1。
- **P 补丁链跨回路污染（P1-3）**：`repairChain` 增加归属字段 `repairSeriesKey`（随 `CARRY` 跨轮保留）。换到不同 `measureKey` 的失败不再续上一条回路的链，而从新回路第一环起算——交替跑 `npm test` / `tsc` / `lint` / `typecheck` 返回无文件目标的独立断言失败不再串成假补丁链，同一命令下的无路径失败补丁链仍正常累计。`verifiedOk` 只在 `repairSeriesKey` 匹配（或未设置）时清链：顺手跑绿 `eslint` 不再抹掉测试回路正在累计的补丁链。
- **LSP `measureKey` 目录级塌缩假振荡（P1-2，SIG-7 真正关闭）**：`measureKey` 在无 `command`/`script_path`/`code` 时新增文件级 `path`/`file_path` 回退（相对路径按 `workdir`/`cwd` 解析并归一），不再退到目录集合。同目录下 `a.ts` 恒红与 `b.ts` 恒绿交替诊断不再共用 series 触发 O；同一文件真红绿交替（中间有修改）仍正常报 O。`KNOWN-ISSUES.md` 的 SIG-7 关闭说明已如实订正 0.3.9 只做到目录级。

### 边界

- **A/C 的批次边界（条件二）试做后撤除**：设计原意是「改到下一个非写入动作才判定」，开发中曾按原设计实现成硬闸，随后撤回 —— 原因不是「晚了一步」而是「整批哑了」：`blindWrites` / `streakEdits` / `edits` 都按 turn 重置，turn 以写入收尾时后续 pre-step 全部处于「批次未闭合」，硬闸把末班车整批静音且下个 turn 接不回来；而末班车恰是最大的一类现场（VAL-1：纯 C 注入 112/174 = 64.4%）。现行判据是每个 pre-step 都判定并开口。2026-12-25 复核后已明确否决重做（Won't do，见 KNOWN-ISSUES 的 A/C-1：pre-step 下闭合收益窗口窄、末班车代价不可逆，且痛点已由 A/C 合一覆盖）。
- M 在 `shadow` 档不产生注入，`meta-shadow` 行只进日志与面板指标，不影响任何普通信号。
- F 的族键对同一文件的不同写法敏感，命中率要用真机一周数据看 —— 本版只证明「抽得到目标」这件事，不证明 F 值得保留。
- **L1-4 结论修正**：0.5.0 记的「同一步先写后测洗不白」只覆盖了**非就地**测量的想象。就地跑（`dirs` 只有会话 cwd）时 `inPlace` 让 `settled=true`、`blindWrites=0`，7c4 实测步 3 只有 `watch-settled`、没有盲改 —— 这一形态本来就不误报。仍保守丢弃的是「同一步测量**之后**又改」那一次写入（`lastSettleStep` 闸，方向安全：C 只晚一步响）。反方向的漏报才要守：`cd sub && npm test` 这类没覆盖那批写入的测量不得借绿洗白，新增 7c5 钉住。

---

## 0.5.0 — 2026-12-23 — 观测、验证、投递与探索性对照

> 四处彼此独立的缺陷，一起改掉了「看到什么算数、验证结果能不能信、该发言时有没有真的说到」。
> 下面每条都保留各自的根因与边界，不把测试通过写成对所有实现的证明。
> 本版同时重写中英文 README，将安装、信号、验证口径、配置与边界压缩到一页速查；详细论证仍留在本文件与 KNOWN-ISSUES。

### 修复（P0 复审：统计风险集与测量分类口径）

- **探索性对照的风险集算错（KM / log-rank）。** 已经发生事件的会话在事件后仍会继续增加工具调用数，
  旧实现拿最终 `calls` 判断 `>= time`，让已退出风险集的会话继续留在分母里：同臂病例的 KM 累计事件率
  被算成 5/9 而正确值是 2/3，混合臂的 log-rank 观察数也会漏计。现在事件者取 `eventTime`、删失者取
  最后观察调用数，分别用于 KM 乘积限估计和 logrank 的 O−E 与方差；零事件、零随访仍返回不可估计。
  回归在 `test/trial.mjs`（15/15）。这只是离线描述性报告的算术修正，不改变「分桶不是因果证据」的边界。
- **PTC 根调用不再凭源码里的字符串冒充测量。** `run_code` 的根参数只有编排源码，旧判据在其上做
  正则 / 探针扫描，注释、字符串、未执行分支里的 `npm test` 或 `tools.write({content:'…'})` 都可能
  被认成验证或写入。现在 `run_code` 根恒为 `measure=false`、`rule=ptc-root`；真正执行的
  `tool/ptc-dispatch` 子调用逐个按自己的工具名与参数走同一套 `measureVerdict`，不因父亲被看好而沾光。
- **探针脚本与 Python stdin 只取得事实，不再当验证通过。** `python _probe.py`、`node probe.mjs`、
  `pwsh -File .\verify.ps1` 这类解释器调用仅记 `obtains=true`、`verifies=false`、`confidence=medium`、
  `rule=probe-script`。解释器的启动参数改为逐个白名单：遇到未知 flag、`-c`/`-m`/`--version`/`--help`
  或裸 `-` 不猜；只有紧跟在解释器后的真实脚本才按词干判探针。`python - <<'PY' … PY`、
  `echo … | python -` 等内联 stdin 同样降为 `obtains=true`、`verifies=false`、`medium`、
  `rule=python-stdin-script`，正文里的 `assert` / `raise` 不证明断言执行过；`echo`、`grep`、注释或
  `git commit -m` 文本里的 `python -` 不命中；`python -m pytest` 等模块调用仍由正常白名单判定。
- **默认测量白名单改为 argv 语义，不再用整条命令的正则命中当全量成功。**
  - 仅当 `cfg.measureCommands === DEFAULT_MEASURE_COMMANDS` 时走新分类器；显式自定义正则的用户保留
    原白名单 + 遮蔽/范围降级的兼容路径，不会被悄悄改写。
  - 解析跳过外层包装、赋值和 `npx` 等转发；包管理器的自有参数与 `--` 后转发参数分开扫描。选项按
    `safe`（无害布尔）、带值、`scope`（缩小范围/改变含义）、短选项簇逐项判定，位置参数也必须满足
    该 runner 的全量条件（例如 `eslint .`、`go test ./...`、`mypy .`、`node --check file`）。
  - 结果分四档：显式全量且无遮蔽为 `verifies=true/high/command-whitelist`；子集、范围变更或缺取值参数为
    `obtains=true/verifies=false/medium/partial-scope`；无法确认语义的未知选项为
    `obtains=true/verifies=false/medium/unknown-option`；只打印帮助或版本的
    `--help/--version/-V/-v` 等为 `measure=false/confidence=none/rule=help-version`，不参与任何测量结算。
  - 写模式否决保持最前：`--fix`、`--watch`、`--add-noqa`、`--fix-only`、`fmt` 等不因白名单沾光；
    `-u` / `--updateSnapshot` 在直接或经转发参数到达 runner 时也判 `write-mode`，不再当可信绿。
  - `pytest -r a` 这类型选项补入值参数，不再误判位置测试名；短选项簇只在每个字符都是安全布尔时放行。
- **回归与文档：** `test/sim.mjs` 549/549（新增 70c4 四组与快照守卫）、`test/execution.mjs` 21 PASS、
  `test/trial.mjs` 15/15、`test/watch.mjs` 67/67、`test/panel.mjs` 195/195（slow 196/196）、
  `test/client.mjs` 16/16；README 更新测量表、PTC 根、argv 白名单、探针/stdin 降级与残余边界。
  `npm run verify` exit 0（含语法检查、lint、pack-check、posix/linux/slow 与探针）。

### 文档与报告口径（撤回「因果证据」声称，只保留探索性描述）

- **撤回旧说法：** 「引用判定是带因果含义的读数」和「可选会话级随机试验能留下因果证据」都不成立。
  文本重合不能区分采纳、复述与巧合；随机化试验的统计实现正确也只是方法，不是现实效应证据。
  README、试验文档、`lib/trial.js` 注释和 `trial-report` 输出已统一改成「文本重合」「探索性对照
  分桶 / 描述性报告」，不把 p 值、KM 或风险差当作提醒有效的证明。
- **明示当前对照分桶的缺口：** 默认公开固定 salt 的哈希分组是确定性、可预测的，不是隐藏随机化；
  只记录分到哪臂，未完整记录提醒送达/采纳；删失可能由分组改变，工具调用序号是分桶后的变量；
  会话可能通过共享工作区、记忆、用户或缓存互相干扰；首次可信绿只是行为代理，不等于修好问题。
- **范围：** 本轮只收紧文档、注释与报告措辞，不改判定、阈值、配置或统计计算公式；默认关闭与
  行为不变。以后若真要评估效果，需独立设计并满足隐藏随机分配、依从性记录、删失与干扰处理等条件，
  也不能把有限的平均分配效应外推成「提醒让模型更会修 bug」。

### 修复（被压下的信号不再丢发言机会）

- 根因：普通信号在候选阶段就互相改写 `fired` 计数。B 被 F 压掉、C 被 A 压掉时也记一次「已发」，
  但文本根本没送达；之后新事实出现，它们仍卡在无额度状态。F 被 P 压掉也一样。
- 修法：每种信号只按实时证据报候选，纯函数 `arbitrateSignals` 决定本次真正送谁；只有 `deliver()`
  成功后，`markDelivered` 才递增送达者的 `fired`。让位只影响本 step，不排队、不预扣。M 仍独立且每 turn
  至多一次；O 仍可与赢家同发，只在送达后标记 `series.announced`。
- 诊断：被压候选记一条 `defer … signal=F by=P reason=patch-chain`（另有 `more-specific`、`same-scene`），
  不进 `inject`，不扣预算和额度。`defer` 说明这一步为什么没说，不承诺下一步补发。
- 回归：红测 497/506，落地后 `test/sim.mjs` 535/535；覆盖独立候选、A→C / P→F→B 分步开口、
  M 在只读工具之后按真实无效结算再次开口，以及冻结的仲裁矩阵与送达账本。`npm run verify` exit 0。

### 修复（绿色退出码不再一律当作验证通过）

> 以前只要命令里出现 `npm test` / `pytest`，再加上 `[exit code: 0]` 就记 high：`npm test || true`、
> `pytest -k one`、只编译不运行的 `cargo test --no-run` 都被当成「验证通过」。退出码可能来自 `true`，
> 测试可能只跑了一个子集 —— 失败是有效测量，但假绿不是。

#### 两轴结算与静态范围

- 测量判定保持两轴：明确的遮蔽或子集仍记 `obtains=true`、`measure=true`，但 `verifies=false`、
  `confidence=medium`，不再沿用可信绿的下游效果。`write-mode` 否决仍然优先。
- 结算只把 `verifiedOk = ok && checked` 当作验证通过：取得事实的成功（如 `--fix`、只打印的脚本）
  仍记两轴 `lastMeasure`，但不清 A/C/F/P 的重新武装、不清 `futile`、不把补丁链归零；
  A 仍要求确实清掉了编辑计数，C 仍要求兑现了上膛。验证失败时只有 `checked` 的结果才可推进
  失败指纹与补丁链。
- 退出码遮蔽按顶层 shell 阶段分析：`|| true`、后接 `|` / `&`、`;` / 换行后另一条命令都降级；
  `&&` 会继续检查整条链，后面的 `||` 兜底、`;` / 换行覆盖、末尾 `&` 后台化同样降级。
  引号中的运算符不算；只影响退出码的重定向（`2>&1`、`> log`）不算后台化，也不把重定向目标当成测试路径。
- 子集范围覆盖 `npm/pnpm/yarn/bun` 转发给 runner 的参数，以及直接调用的 `pytest` / `jest` / `vitest` /
  `mocha` / `node --test` / `go test` / `cargo test` / `dotnet test`：位置文件或包、测试名/标签/文件过滤、
  shard/workspace、`--if-present`、`--collect-only`、`--no-run`、`--version/--help` 等只取得事实；
  全量 `npm test`、`pytest -q --maxfail=1`、`go test ./...`、`cargo test --tests` 等保持可信。
  值选项（如 `mocha -t 5000`、`go test -timeout 30s`）不误当测试名。`--fix` / `--watch` 仍先被写模式否决。
- 仍保持 high 的边界写进 README：直接给 `tsc` / `eslint` / `ruff check` / `mypy` 的定向路径，
  `package.json` 脚本或 runner 配置内部的自带过滤/吞错，以及未展开的 shell 分组、函数、`eval`、嵌套壳；
  判据是静态且保守的，不声称理解测试框架配置或任意 shell 程序。
- 回归：`test/sim.mjs` 新增可信绿正反矩阵（遮蔽、子集、全量、引号、重定向、PTC 与下游清账），
  这一步 499/499；`npm run verify` exit 0。

### 修复（内容指纹不再在冷却后失明）

- 根因：`lib/watch.js` 只在 mtime 落进 3 秒热窗口时读内容算哈希；diff 又要求两代都有指纹。
  文件被读出基线后只需等它冷却，再以相同长度和原 mtime 改写，就能穿过「热时哈希、冷时只看元数据」，
  被当成没变；曾正常改过的冷文件也可能两代都没指纹。
- 修法：每路径记住上一代内容指纹。上一代已有指纹的，这一代不论冷热都重读比对；新出现或元数据变过
  的冷文件先补指纹，供下一步比较；删除路径时丢掉旧指纹。超过 8 MB 仍只取首尾各 256 KB，
  扫描仍受 `deadlineMs` 与结构性降级约束。
- 边界：基线时已冷且从未动过元数据的文件，其第一次改写若同时保持 size 与 mtime，仍可能漏；
  已被跟踪的路径以后每步都读盘，大改之后扫描成本随集合增长。
- 回归：`test/watch.mjs` 59/59；覆盖热哈希源稳定后冷却再同长度同 mtime 改写、冷文件正常改一次后
  再次偷时间戳、新路径旧时间戳，以及无变化不误报 changed。

### 新增（可选会话级探索性对照分桶与离线报告，默认关闭；不是因果证据）

- 动机：提示后的首个动作与转向率都是描述性读数，没有对照就无法把「后来验证了」归因给提醒。
  新增 `trialShadowPercent`（0–100，默认 0）与 `trialSalt`：只有**首次走到原本要投递的候选点**的
  会话才按 `SHA-256(salt\0sessionId)` 随机固定整段会话的臂。`shadow` 不投递、不扣预算、不写
  `inject`；`treatment` 完全走原逻辑。分配行先落盘再放行后续调用；并发候选共享同一个写入 Promise。
  默认 0 不变行为。分配隐藏、跨会话串扰、删失依赖、重复观察等解释边界写在
  [docs/randomized-trial.md](docs/randomized-trial.md)，不声称随机化自动带来因果结论。
- 结局单一且只读账本：分配后首次 `status=confirmed && verifies=true && ok=true` 的工具完成调用序号；
  失败绿、未确认、obtains-only、仅子集都不算事件，随访结束未发生按最后观察调用右删失。`lib/trial.js`
  给两臂人数/事件/删失/零随访/方案违背/重分配诊断，以及双侧 log-rank（不可估计返回 `null`）和
  预设视界内的 KM 累计事件率/风险差。新命令 `npm run trial-report -- [日志] [--horizon N] [--json]`
  零额外依赖，读 `baseline → 最老数字归档 → … → 主文件`。
- 同时修补该能力依赖的持久化：`compactLogLine` 保留 `verifies`/`obtains`，否则被轮转压进 baseline
  的可信绿会退化成不可判定；解析执行行复用面板的 JSON 载荷遮罩，`args`/`cwd`/`text` 里的假
  `status=/verifies=/session=` 不污染结局。旧日志缺 `verifies` 不当成 true。
- 回归：`test/trial.mjs` 13/13（含手算 log-rank 病例、KM 截断、载荷隔离、紧凑行与真实 CLI 的
  baseline/归档顺序）；`test/sim.mjs` 540/540（含真实落盘接线：treatment 首次可信绿记事件、
  shadow 跨轮仍静默且不重复分配、默认关闭零 `trial` 行）；`test/panel.mjs` 195/195。

### 修复（L1 写入观测：自身日志隔离、静默降级、路径大小写与水线可审计性）

- 自污染（L1-5）：`logFile` 位于会话 `cwd` 内时，插件自己的 `watch` / `execution` 日志或轮转归档
  会被下一次指纹扫描当成模型写入，零动作也会累出 `blind` 并触发 C。现在按同一套路径规范化
  排除日志主文件、`.baseline` 与 `.1`…`.logKeep` 归档；日志照常落盘，真实源码写入仍计数。
  使用原始绝对路径归一化，故 POSIX 风格路径和 Windows 原生路径都能与扫描键一致。
- 失明说出口（L1-8）：`header.cwd` 缺失或为空、根目录 `readdir` 失败（如 ENOENT/EACCES）不再
  被当成「观测了 0 处写入」。前者落一次 `watch-degraded … reason=no-cwd` 并告警，后者落
  `reason=scan-failed error=<code>`；会话标记降级后不重复刷行，也不伪造 `watch` 行。
  子目录不可读仍只跳过那一支，不把局部权限缺口升级为整棵树失明。
- 大小写（L1-12）：指纹路径在 Windows/macOS 折大小写，与 `measureDirs`、`noteWrite` 的 intent
  一侧及平台文件系统语义一致；Linux 保留大小写。修复 `C:/Work/a.js` 经 intent 记一次、
  readdir 小写路径又被指纹记一次的双计。macOS 区分大小写卷仍按平台默认保守处理。
- 可审计而非假装覆盖（L1-4 缓解）：跨轮 gap 已被上轮测量消费时，`watch-gap` 仍不捡回，但补
  `consumed=N` 保留被水位压下的真实差异数；同轮 `atStep <= lastSettleStep` 的保守丢弃若确有
  非默认排除、非 intent 已记账的差异，落 `watch-settled … suppressed=N reason=same-step-boundary`。
  同一步内「先写后测」与「先测后写」的 pre-step 快照同形，仍不能安全归属给测量后还是前；
  本轮只让吞掉的次数可见，**不声称关闭 L1-4**。`prettier --write` 批量修改（L1-3）、外部 IDE
  保存与构建产物（L1-6/L1-11）、每步扫描成本（L1-13）也仍是已知边界。
- 回归：`test/watch.mjs` 67/67，新增跨轮 `consumed`、同轮 `watch-settled`、自日志/归档隔离、
  无 cwd / 不存在根目录显式降级；`npm run verify` exit 0（sim 540/540、trial 13/13、watch 67/67、
  panel 195/195，posix/linux/slow 及探针全过）。
- 测试稳定性：F5 试验真实落盘用例原先只等第一条 `execution` 行，编辑调用会先落盘，慢机上
  可能在最后一次验证结果写出前就冻结日志，误报结局缺失。改为等可回读的 treatment 事件与
  shadow 随访调用都出现再断言；这是等待条件修正，不改变任何生产判定。

## 0.4.10 — 2026-12-22

> 用户没点「重置」，面板上的注入总数却自己从几十掉到十几。根因不在面板前端，
> 在「读哪些日志」的口径：**日志轮转把最老归档挤掉时，那份归档里的计数一起被扔了**。

### 修复（计数不再随日志轮转丢失）

- 现场复现：拿当前三份日志（主文件 + `.1` + `.2`，`logKeep=2`）在临时目录做两次写端同样顺序的轮转，
  `readAggregate` 的 `injects.total`：`22 → 轮转 1 次 22 → 轮转 2 次 12`。
  `.2` 被 `.1` 覆盖的瞬间，旧 `.2` 里的计数就消失了；更早的
  `better-debug.log.bak-before-clean-20261203`（138 次 inject）与 `better-debug.log.pre-0.3.6`
  （260 次 inject）也早已不在保留窗口里。用户没点过重置（三份日志里 `reset` 行数为 0）。
- 修复（写端 `lib/index.js` `createLogWriter().rotateLog`）：丢弃最老归档之前先把它读进内存；
  轮转 rename 完成后，用 `compactLogLine` 把它压成**计数底账**追加到 `<logFile>.baseline`。
  - 非 `execution` 行原样保留（`inject` / `outcome` / `measure` / `reset` / `apply` …本来就短）。
  - `execution` 行只保留 `session/turn/step/callId/ptcParent/tool/inj/isError/exit/status/rule/confidence/ok`，
    丢掉动辄几十 KB 的 `args` / `cwd` / `text` 载荷。真机 750 条 execution 实测：15 个字段逐一
    round-trip 零差异，节省 1,548,027 字节（主文件 1.6 MB 的绝大部分）。
  - 顺序固定为「先读最老归档 → 再 rename → 最后写 baseline」：若在 rename 与写 baseline 之间
    崩溃，最坏是少计一份归档；反过来先写 baseline 再 rename，一旦 rename 重试就会把同一份归档
    压两遍 —— 多计比少计更难纠正。
- 修复（读端 `lib/panel.js` `readAggregate`）：`resetCache` 之后先 `replayBaseline(logFile)`（`<log>.baseline`），
  再按 `.{keep} → … → .1 → 主文件` 补归档。首次读（进程重启 / 热重载）与轮转后都走这条路径。
  baseline 不受 `logKeep` 限制：只有 `reset` 行能清零。`reset` 行本身也会随归档被压进 baseline，
  重放时先累加再被 reset 清掉，之后只数 reset 之后的记录 —— 语义与从未轮转一致。
  `log.rotation.baselineBytes` 回报底账字节数，页面轮转提示同步区分「底账保留」与旧日志真的丢失。
- 回归测试（`test/panel.mjs` §16b，5 条）：12 轮写入跨多次轮转注入总数保持 12；被丢归档的
  execution 计数保留且大载荷不进 baseline；`reset` 仍清零且 `count=1`；`reset` 行被压进 baseline
  后仍只数重置之后的 2 条；新进程冷读（baseline + 归档 + 主文件）结果一致。
  全部：`npm run verify` exit 0（2418 PASS），`test/panel.mjs` 195/195。

## 0.4.9 — 2026-12-17

> 本版只有一条测试改动，没有任何产品行为变化。发它的原因在最后一节。

### 修复（测试等待条件只写了一半）

`test/sim.mjs` 第 81 组（只读工具 `ops_` 同族）会读两样东西：`inject` / `change` 行，
以及 `apply()` 时写的启动行 `A=4 B=2 C=4`。等待循环只看前者：

```js
if (/ (?:change|futile) /.test(text)) break
```

`record()` 是 fire-and-forget 的 `appendFile`，同一份账本里两条记录的落盘顺序不保证。
2026-12-17 的 CI（`macos-latest` / node 24）就红在这里：

```
FAIL  默认阈值：ops_grep 回路走的是 A=4 / C=4，且 A 只开口一次  — inject=1 apply=[]
```

注入到了、结算到了、启动行还在队列里。同一次运行的 `ops_glob` 与 `grep` 两轮都是 PASS
——**判据没坏，是等待条件少写了一半**，读到的账本不完整。

改成两个条件都满足才退，断言一个字没动：

```js
if (/ (?:change|futile) /.test(text) && /A=\d+ B=\d+ C=\d+/.test(text)) break
```

本地连跑 3 轮 477/477 稳定，`npm run verify` exit 0（2398 PASS）。

### 说明（为什么用 0.4.9 而不是重发 0.4.8）

v0.4.6 / v0.4.7 / v0.4.8 三个 tag 是同时推的，三个 publish job 并行跑，于是：

| 版本 | npm 发布时间 | 结果 |
|---|---|---|
| 0.4.7 | 05:19:31 | 发布成功，`latest` → 0.4.7 |
| 0.4.6 | 05:21:43 | 发布成功，`latest` → **0.4.6**（把指针改回去了） |
| 0.4.8 | — | macOS 竞态红，publish job 未运行 |

于是 `npm view dsh-better-debug version` 报 0.4.6，而 0.4.7 明明已在 registry 上。
0.4.8 的 tarball 从未上传，`npm publish` 对已存在版本会返回 409，但这次是根本没跑，
所以重推 v0.4.8 tag 也不会有幂等保护可用。

0.4.9 一次解决两件事：把修好的测试发出去，并让 `latest` 指回真正的最高版本。
**教训**：多个 tag 必须**按版本顺序串行**推，不能一次 `git push origin v0.4.6 v0.4.7 v0.4.8`。

## 0.4.8 — 2026-12-17

> 0.4.7 把「改文件命令不算测量」压住了症状，但它自己在 CHANGELOG 里写着：
> 「拆语义（`obtains` / `verifies`）是 §8 指出的根因，仍未解」。本版就是解它的那一版。

### 修复（判据拆成两轴：一个布尔装不下两个问题）

`measureVerdict` 过去返回单个 `measure` 布尔，于是同一个信号被拿去回答两个不同的问题：

- **闸门**问的是「**有没有验证修法**」→ 需要 `verifies`；
- **观测**问的是「**这次执行到底交回了什么**」→ 需要 `obtains` 与 `verifies` 两个。

旧实现只有一个布尔，于是观测层被迫借闸门的布尔去描述事实，两件事被压成一件：

| 形态 | 旧行为 | 后果 |
|---|---|---|
| `eslint --fix` | `measure=true` → 清空 streakEdits | 「改 4 处没验证」被一条格式化命令洗成「已验证」（0.4.7 用 flag 否决压住了症状） |
| `eslint --fix`（0.4.7 修后） | `measure=false`，与 `cat a.js` 同形 | 面板把「跑了 12 次 `--fix`」和「读了 12 次文件」数成同一格，日志里 `rule=write-mode` 与 `rule=not-measurement` 无法区分「动了文件」与「什么都没做」 |

拆轴之后，`--fix` 是 `obtains=true / verifies=false`：它确实交了新事实（文件现在是那个
样子），但证明不了任何正确性。**闸门对它仍然一条账都不清** —— 这一点本版没有放宽，
理由见下。

现在 `measureVerdict` 返回 `{ obtains, verifies, measure, rule, confidence }`：

- `obtains` = 这次执行交回了模型此前没有的事实；
- `verifies` = 这条事实能回答「改动对不对」；
- `measure` 保留为旧口径（`= verifies`），因为 `isMeasurement` 是导出公共判据，
  日志 `status=confirmed` 也挂在它上面 —— 不能为了内部整洁去改外部契约。

只有 `confidence === 'high'` 才升到 `verifies`。`medium`（候选探针脚本）与
`low`（`description-intent`：模型自称在测）只算 `obtains`。

**闸门看 `verifies`，观测看两轴。** 这句话是本版最容易被改错的地方，所以写死在这里：

- **闸门不放宽一条**。清 `streakEdits`（A 的账本）与解除武装（C 的前提）都只由
  `verifies` 动。`obtains && !verifies` 的形态（`--fix` / 探针只打印 / 自述在测）
  仍然一条账都不清、一次武装都不解。
  理由是**文案与判据必须一致**：C 的原话是「自上次测量以来已经变更了 N 处，
  中间没有跑过任何验证」—— `eslint --fix` 跑完，那句话仍然成立。让 `obtains`
  去解 C 的武装，就会出现「一条 `--fix` 之后 C 沉默，而它本该说的话完全没变」。
  审查报告 §7-1 建议「C 看 obtains」，本版**没有采纳这一半**，这是有意的分歧。
- **观测第一次能说真话**。拆出来的 `obtains` 有三个真实读者：
  日志/面板的 `status=obtained`（让「跑了 12 次 `--fix`」显示成「12 次只取得事实」，
  而不是混进 `measures.total` 冒充「12 次验证」）、`rule=write-mode`（日志里区分
  「压根不是命令」与「是命令但不产出结论」）、`lastMeasure`（事后能回答「上一次
  到底验证了没有」）。单布尔时代的问题是观测层被迫用闸门的布尔描述事实，
  于是面板只能把 `--fix` 数成验证。

**新增 `status=obtained`**：`classifyExecution` 过去只有 `confirmed` / `candidate` /
`unknown` / `not-measurement` 四态，两轴拆开后需要第五态 —— 「交回了新事实，但证明
不了正确性」。面板 `measures.obtained` 单独计数，**不进** `measures.total`
（那格是「回路」）；否则「跑了 12 次 `--fix`」会在面板上显示成「12 次验证」，
而这恰恰是本插件要指出的那种假回路。

### 修复（`rule` 不再出现 `undefined`）

`measureVerdict` 的 `run_code` 分支里 `if (code.length === 0) return false` 是六条判据中
唯一返回布尔而非对象的路径。调用点读 `verdict.measure` 得到 `undefined`，日志行里
写出 `rule=undefined confidence=undefined`。0.4.5 修的「179/179 条 rule=legacy-measurement」
在这里以另一种形态复发。改为 `return NO`。

### 修复（面板读数）

- `web/index.html` 的测量说明补一档：`obtained` 与 `candidate`、`unknown` 并列，
  文案明说「只取得事实、未证明正确（`--fix` / 探针只打印 / 自称在测）」。
- `lib/panel.js` 的 `resetState()` 同步清 `measureObtained`（重置必须清全部累加器，
  0.4.6 修过一次同类漏项）。

### 修复（面板：信号计数文案）

`web/index.html:355` 原来只说「各条之和 ≥ 触发次数」，读者看到和比次数大，第一反应
是「重复计数了」。补上差额的来源：**差额 = 组合信号多出来的那份**，不是漏计也不是
重复计。一句话的成本，省掉每次看面板都要重新推一遍。

### 修复（`check-panel.mjs`：把误红改成 skip）

这个脚本断言的是「分类器与埋点是否正确」，但旧版只要注入 2 次就把「那两轮真的没读
文件」判成「read 桶坏了」并报红。**一个会误红的门等于没有门** —— 维护者会学会忽略它。

现在样本不足（注入 < 10）时记 SKIP 并说明还差多少，只有样本够了才敢断言：

```
跳过（样本不足，不算通过也不算失败）：
  - read 桶非空：注入 1 次 < 10，样本不足还不能判断分类器/埋点
```

分母取**机会数**（注入次数），不取「已观测到的条数」：`read 桶为 0` 本身就是要断言的
结论，拿它当分母会永远凑不满、永远跳过，那这个门就从「会误红」变成了「永远报绿」，
比误红更糟。

### 修复（`test/sim.mjs`：settler() 调用必须带归因来源）

真机上每一次测量都带着 `session.header.cwd`，而测试里 28 处 `settler()` 不传 cwd，
跑的是「无候选目录」那条生产环境几乎不出现的分支 —— 覆盖面悄悄退回到一个不存在的场景。

**但不是无脑补 cwd。** 逐条量过之后发现两类不能补：

| 处 | 补 cwd 的后果 | 处理 |
|---|---|---|
| 盘符根（`npm test -- C:/a.ts`） | `cleared` 从 0 变 3 —— 多出来的 `c:/work` 候选把子目录清掉了，就测不到「根下文件剥出的 `c:` 是否被当前缀」 | 保留无 cwd，写明理由 |
| 30a3「无 args 无 cwd」 | 直接变成 30a2，那条用例就再也不测「两个线索都没有」这一支 | 保留无 cwd，写明理由 |

其余 14 处经 `workdir` / `cd` / 路径参数归因，补与不补行为一致（逐条对比过），
所以不动。真正的修法是新增元测试 **30p**：扫自己的源码，任何 `settler()` 调用若
既无 `cwd:` / `workdir:` / `cd` / 路径参数，上下文 8 行内又没写「故意 / 刻意」，
就报红。这样「新增一条用例忘了给 cwd」会立刻被发现，而不是等下一次审计。

### 修复（`measure` 行只在真验证时写）

`measure` 日志行被三处消费：面板的 `measures.total`、注入行的 `measured=yes` 回填、
`telemetryAnomaly` 的 callId 配对。三者问的都是「这条注入之后有没有人真的验证过」。

拆轴后入口条件放宽到 `confirmed || obtained`，于是 `--fix` 也走到了 `record()` 前面。
不加门的话，那三处会一起把「改了 4 处然后格式化了一下」读成「验证过了」——
面板数字是对的，只是它数的是另一件事。这一处漏进来最隐蔽：没有任何类型错误，
测试也全绿，只有读数悄悄变了意思。

现在 `measure` 行只在 `verifies === true` 时写；`--fix` 的事实由
`execution ... status=obtained obtains=true verifies=false` 那行落盘，
面板的 `measures.obtained` 单独读它。两处不重不漏。

### 回归

`npm run verify` exit 0。用例基线：
`sim 476/476` · `execution 19/19` · `watch 50/50` · `panel 190/190`（slow 变体 `191/191`）· `client 16/16`。

新增用例（每条都先写红再改实现）：
- `sim` 30n：`--fix` 一条 streakEdits 都不清 / **不解除武装** / 不重新武装 A；
  真测量照旧三件事全做；失败的 `--fix` 两轴都不动。
  其中「不解除武装」那条是写用例时才发现写反的：第一版实现让 `obtains` 去解 C 的
  武装，用例红在那里，顺着红的地方看才发现「判据松了而文案没改」这个更严重的问题。
- `sim` 70b2 补：`obtains=true` 而 `verifies=false` 的口径锁；真测量三者为真；
  `description-intent` 不再能清账；未命中判据时四条轴齐全（不产生 `undefined`）。
- `sim` 30o：`lastMeasure` 记下两轴（`--fix` → `obtains=true/verifies=false`；`npm test` → 双真）。
- `execution`：`--fix` → `obtained`；真测量 → `confirmed`；只传 `measure` + `confidence=low`
  兜底 `verifies=false`（防止洗白入口从兜底路径复活）；只传 `measure` 不给 confidence
  仍判 `confirmed`（老日志不退级）；账本落账两轴留痕且 `measure` 保持旧口径。

### 仍然开着

- `test/sim.mjs` 里 28 处历史 `settler(` 调用仍不传 `cwd`，跑的是生产环境不存在的老语义。
- 面板 `byConfidence` 数据已正确，但前端仍不消费。
- `KNOWN-ISSUES.md` 的日志解析层缺口（时间戳只认 `Z`、未知 kind 静默吞、`rotationCount`
  跨文件不清零、`logKeep=1` 丢 reset 边界等）。
- `SKIP_DIRS` 与扫描器 `startsWith('.')` 的两侧口径仍不一致（隐藏目录 intent 侧计入、
  扫描侧整棵跳过）。

---

## 0.4.7 — 2026-12-16

> 0.4.6 的 tag 之后，`CODE-REVIEW-2026-12-16.md` §2 的判据缺陷被逐条复验并修复。
> 那一版明确写着「判据本身没动，属设计层改造，不在本版范围」—— 本版就是动它的那一版。
> 三条缺陷在真机上的后果比面板缺陷更直接：一次 `eslint --fix` 就能让「改了 N 处没验证」
> 的提醒静音，而一次 `node --check`（本插件自己的 `npm run check` 就在用）却不被认作验证。
> **两头都错，且方向相反。**

### 修复（改文件命令不再洗白「测量」）

- **改文件 / 永不退出 / 只装依赖的 flag 一票否决测量身份**（新增 `writeModeReason`）。
  `npx eslint --fix`、`ruff check --fix`、`cargo clippy --fix`、`npm test -- --watch`、
  `jest --updateSnapshot`、`mypy --install-types`、`cargo fix --allow-dirty` 过去全部判「测量」，
  于是把盲改计数清零、把 A 重新上膛 —— 等于给了「改 N 处没验证」一条 `--fix` 的洗白路径。
  实测：初始 `streakEdits=3条×4`、`blindWrites=12`、`armed=true`，跑一条 `eslint --fix` 之后
  `cleared=3 blind=0 armed=false`，C 的提醒从此不再出现。
  否决的是**测量身份**（这些命令仍算一次普通执行），并带自己的 `rule=write-mode`，
  日志里能区分「压根不是命令」与「是命令但不产出结论」。
- **多段命令里任一段是测量就算测量**。旧白名单只锚第一条命令，`echo hi && npm test`、
  `cd src\neslint .`、换行脚本里的 `npm test` 全部判「没测量」—— 真跑过测试闸门仍开口。
  切段用 `splitSegments`，**引号里的分隔符不算边界**：否则 `echo "a; npm test"` 与
  `git commit -m "fix: npm test 说明"` 会把「提到」当成「执行」，反向洗白。
- **`node --check` 计入测量**。0.3.9 把白名单改成命令头锚点后漏了这一条，造成粒度倒挂：
  `npm run check`（内容就是逐个 `node --check`）算测量，逐个跑不算。只认 `--check` / `--check=`，
  `--inspect` / `--watch` / `-e` 都不在。
- **heredoc 正文不再参与判定**。`cat > src/app.js <<'EOF'` 里写一句 `// run: node probe.mjs`
  过去判成 `rule=probe-script` —— 一次纯写入变成一次测量。正文是数据，不是命令。

### 修复（测量只能清它真的管到的那部分账）

- **`cd 别处 && npm test` 不再清本目录的账**。`measureDirs` 把会话 `cwd` 无条件放进候选集，
  而匹配是双向 `startsWith`，于是候选里永远有本目录 —— 任何一次测量都能命中它。
  真机证据：历史日志 `signals=C` 253 条里有 58 条同时记着 `measured=yes`（23%），
  「改了没测量」与「这一步测过」同时成立。
  新口径：命令**以 cd 开头**时管辖范围只有 cd 目标；命令不在开头 cd
  （`npm test && cd sub && npm test`）时 workspace 仍在管辖内 —— 两个方向都有用例钉住。
- **无候选目录的测量不清账**（`dirs.size === 0`）。旧实现把「不知道这次测量管得到哪里」
  读成「覆盖全部」，于是越失明洗得越干净。
- **跨轮回填窗口关闭**：`lastSettleStep` / `lastSettleTurn` / `watchBaseStep` 进 `CARRY`。
  0.4.0 的 P0-1 只修了 `watchBase` 跨 turn，这一半没修 —— 新 turn 里判据恒 false，
  「上轮最后一步写 → 本轮第一步测」仍能把已清零的写入补回来。
- **`excludePaths` 改成并集**：用户给一个值不再整体替换默认名单（此前写
  `excludePaths:'node_modules'` 会让 `dist/`、`__pycache__/`、`target/` 全部失效）。
- **扫描器缺 fs 注入时抛错**：过去 TypeError 被「目录不存在」的 catch 吞掉，
  返回空快照且不告警 —— 调用方拿它当基线，日志干净、面板正常，L1 已经瞎了。
- **`confidence` 不再硬编码 `high`**（`lib/execution.js`）：`description-intent` 那条路
  给的 `low` 过去被丢弃，于是 `byConfidence` 恒只有一个桶。

### 回归

`npm run verify` exit 0：`check` 24 条语法检查全过、`lint` ok、`pack-check` ok、
`test:probe` 三组端到端回路全绿。
用例基线：`sim 465/465` · `execution 16/16` · `watch 50/50` · `panel 190/190`
（slow 变体 `191/191`）· `client 16/16`。

新增用例（每条都先写红再改实现）：
- `sim`：改文件 flag 14 格 + 反向 13 格 + rule 保留；多段命令 6 格 + 反向 3 格 + 纯写入 3 格；
  引号边界 6 格；`node --check` 6 格 + 反向 5 格；`cd` 归因 2 格 + `measureDirs 认 cd 形式` 16 项。
- `watch`：跨轮水位 2 格；缺 fs 注入抛错 1 格。

### 仍然开着

- **拆语义**（`measureVerdict` 返回 `{obtains, verifies}` 而非单布尔）：本版用
  「flag 否决 + `--check` 白名单」压住了症状，但补丁表会继续变长 —— 每出现一种新的
  `--fix` 形态就要加一条。这是 `CODE-REVIEW-2026-12-16.md` §8 指出的根因，仍未解。
- `test/sim.mjs` 里 28 处历史 `settler(` 调用仍不传 `cwd`，跑的是生产环境不存在的老语义。
- 面板 `byConfidence` 数据已正确，但前端仍不消费。
- `KNOWN-ISSUES.md` 的日志解析层缺口（时间戳只认 `Z`、未知 kind 静默吞、`rotationCount`
  跨文件不清零、`logKeep=1` 丢 reset 边界等）。

---

## 0.4.6 — 2026-12-16

> 0.4.5 与 0.4.6 在开发期交织在同一批文件里，从未分别打过 tag，这里合并成一个版本记录。
> 前半是 0.4.5 的三项新增（自述判定 / 面板重置 / 计数），后半是 0.4.6 的七条缺陷修复。

### 新增（模型自述判定：给判据本身装一个反馈通道）

这个插件的判据全部来自日志里的可数事实，而「这条提醒到底说没说中」只有读到它的模型知道。
真机上已经出现过两类现场，光看日志分不清：

- **正确注入** —— 模型照做了，但面板只能看到「下一个动作是测量」，证明不了因果；
- **误报** —— 模型其实一直在验证，只是 L1 观测面没看见（预算砍断 / 构建产物 / 格式化器），
  于是日志里只有一条干净的 `inject`，看不出它其实是错的。

**修法**：每次注入的文案末尾加一句要求（`lib/text.js` 的 `SELF_REPORT_TEXT`），让模型回一句
「你观察到的重复是什么、这条提醒说对了没有」，并另起一行写 `[判定=属实]` / `[判定=部分属实]` /
`[判定=误报]`；判成误报时指出哪里不对。插件订阅 `assistant/message` 解析这行标记，落 `self` 行，
面板出「模型自己判：这条提醒错了」一张卡。

口径纪律（这几条直接决定这张卡能不能用）：

1. **分母是「回了判定的条数」，不是注入总数。** 沉默不是「提醒对了」，把没自述的算进分母会让
   误报率系统性偏低 —— 那正是这张卡唯一要守住的东西。`selfReport.falseRate` 在一条判定都没有时
   是 `null` 而不是 `0`，页面显示 `—`。
2. **标记必须是带等号的方括号形式。** 裸词「误报」不认：模型在正文里说「这可能是误报」与
   「我判定这是误报」是两件事，裸词在两句话里都出现，认它会让误报数虚高，而虚高的数不能用来改判据。
3. **格式说明本身不计入引用判定**：`SELF_REPORT` 的原文进了 `FRAME_GRAMS`，模型复述格式
   不等于它读了那条观察（否则引用率会被自己的格式要求顶起来）。
4. **`note` 是模型输出，属不可信文本**：页面用 `textContent` 逐段填，绝不拼 `innerHTML`。
5. **一条注入只认一次判定，且只认「没被取代」的那条。** 模型回一句自述时答的是最新那条，
   所以新注入投递时就把本 turn 还没判定的旧 pending 打上「已取代」（`selfSuperseded`）；
   被取代的不再参与判定，也不写行（既不冒充「没自述」，也不冒充「属实」）。
   两个边界各有一条测试守着，方向相反：只回一句时不许落两行（否则分母翻倍），
   顺序作答时不许只落一行（否则漏判）。
6. **给两次机会再判「没自述」**：推理块与正文块可能是两条独立的 `assistant/message`
   （不同模型分块方式不同）。第一次没找到标记就立刻记 `none`，会把「先思考、后作答」的
   那类模型系统性算成不配合。

### 新增（面板重置计数）

面板顶部一个「重置计数」按钮，`POST /better-debug/reset`。它**只追加一行** `reset by=panel`，
不截断、不删除任何历史行 —— 读端遇到这一行就把累加器清零，之后的数字从零开始，之前的记录
仍然留在文件里可以 `grep`。

语义是「从现在起重新计数」，不是「删掉数据」：这份日志同时是事后验收的唯一证据
（`scripts/judge-health.mjs` 读它、误报率靠它回算），截断等于为面板好看而销毁证据。
被排除掉的行数会如实显示在按钮旁边（`log.reset.discarded`），所以「重置后触发 3 次」
不会与日志里 900 行 `inject` 对不上。

**只接受 POST**：GET 能被 `<img src>` 触发，而准入闸只挡跨站 Origin，同源的其它页面仍能发一个
GET 把计数清零。

### 修复（`resetState()` 漏了 12 个 `watch*` 变量：重置后失明读数带着旧数）

`resetState()` 清了 40+ 变量，但观测面那一组漏了 12 个 —— 于是点一次「重置计数」，其余全部归零，
只有「观测面：N 步里看到 M 次」永远带着旧数。而那一句恰恰是「插件还看得见吗」的唯一读数。
**带旧数的失明读数比没有更糟**：它会让一次已经瞎掉的会话看起来一直在观测。

`apply` / `lastApply` 刻意**不清**：阈值与 `logFile` 是「这次加载的配置」，与「统计窗口」是两件事。

### 修复（缺陷 D：abort 不计入连击，最严重的失明反而永远升不到降级）

`lib/index.js` 的 `if (snapshot.aborted) { record(watch-abort); return }` 排在
`elapsed > watchBudgetMs` 判定**之前** —— 连击表 `watchSlowStrikes` 永不 +1、`markWatchDegraded`
永不调用。0.4.1 修的「单次超预算不降级」只修了 `slow` 分支，`abort` 分支还在原地。

真机日志 131 条 `watch-abort`、面板只看到 17 步观测 —— 读的人会以为「扫了 17 步，没事」，
实际是 148 步里 131 步什么都没看见。

**修法**：`abort` 与 `watch-slow` 共用同一个连击计数器，连续 `watchSlowStrikes` 次就降级
（`reason=abort`），并说清是哪种失明。日志行带 `strikes=N/3`，面板按「扫到结果 / 尝试过」
两个数一起说。

### 修复（缺陷 E：比率卡在小样本上分颜色，1 条样本就能宣布「这插件没用」）

三张卡（引用 / 自述误报 / 首动作）都在报「比例」，而比例在小样本上没有意义：1 条里 0 次引用
= 0%，画成红色等于宣布「这个插件没用」，而它只说明一次观察还没结算完。反过来 1/1 = 100%
画绿也一样假。

**修法**：`rateClass(rate, n, dir, good, warn)` 的门槛用**分母**（可判定条数），不是注入总数 ——
分母才是那个比例的样本量。低于门槛一律 `muted` 并在文案里明说「样本太少」，不画颜色。
同时补齐方向档（`dir`）：过去只有 good/warn 两档、没有 bad，引用率 0% 与 15% 长得一样。

### 修复（缺陷 F：execution 行的裸 JSON 载荷污染行首字段）

`parseLine` 的 `f` 是**先**用通用扫描器在整行上扫出来的，而 `args` / `cwd` / `text` 三个裸 JSON
载荷就躺在行中 —— 命令里只要出现 `session=`、`tool=`、`step=` 这种字样（`grep session=` /
`--tool=x` / 一段带 `ok=` 的脚本），通用扫描器就会把**载荷内部**的值覆盖到行首字段上。

实测 805 行 `execution` 里 `session` 错 13、`step` 错 13、`callId` 错 7、`tool` 错 2、`inj` 错 1。
后果不是显示难看：`session` 一错，面板就把它算成另一个会话（会话数虚高）；`inj` 一错，
这条执行就关联不到那条注入（引用率 / 测量兑现全部错配）。

**修法**：把三个载荷的字节区间抹成等长空格再扫 —— 偏移不变，行首字段不再被污染。
不用「先扫行首再扫尾巴」的分段法：字段顺序会随版本变，分段法一改格式就静默错位。

### 修复（缺陷 G：gap 行在「什么也没发生」时照样报有通道在干活）

真机取证：两条 `watch-gap` 行都是 `seen=0 skipped=0 kept=0` —— 因为 L1 的每步 diff 本来就看得见
heredoc 写入，turn 间隙里只剩模型思考时间，不会有文件变化。旧文案照样报「跨轮间隙 2 次：
补记 0 处非工具写入，跳过 0 处已记账的」，读者会以为有一条通道在干活，实际是它在报「什么也没发生」。

**修法**：只有**真有收成或真跳过**时才渲染这一行。数字为 0 的行不渲染，比渲染成 0 更诚实。

### 修复（缺陷 I / K：日志轮转把统计清零且不吭声，进程重启后看起来像从没工作过）

日志到 2 MiB 会被换走一份（`.1` / `.2`）。过去换走就丢，统计清零且不吭声，看起来像插件坏了。

- **I**：轮转时补读归档（`replayArchives`），并说出「补读了几份」—— 归档被 `logKeep` 丢掉的那部分
  是真丢了，不说明就成了另一种谎报。
- **K**：**首次读**也必须补读归档。0.4.6 的第一版只在「同一路径换了文件」时补，于是进程重启后的
  第一次请求只读主文件，看起来像统计凭空少了一大截。与 `rotation.count`（轮转次数）分开：
  进程重启不是轮转，但两者都会让「只读主文件」的统计看起来像「插件从来没工作过」。

### 修复（缺陷 J：abort 文案无条件说「下一步会重试」，而连续 abort 会直接降级停扫）

已发布版本的原文是「另有 N 步扫描被预算砍断、结果丢弃（下一步会重试，不影响后续观测）」。
这句话在连续 abort 时是假的 —— 连续 3 次就降级停扫，根本不会重试，而且再也不会观测。

**修法**：三档分支 —— `blindSteps>0 && steps===0` → 「这一步起就一直没扫到结果」；
`blindSteps>steps` → 「这是常态失明，不是偶发抖动」；否则才说「属于偶发抖动」。

### 修复（`PANEL_API_VERSION` 4 → 5）

`watch` 字段加了 `blindSteps` / `backfilled` / `removed` / `removedSteps`，`reset` 与 `selfReport`
两节全新 —— 面板 API 契约变了，版本号跟着升。

### 回归

- `npm run verify` exit 0：`check` 24 条语法检查全过、`lint` ok、`pack-check` ok、
  `test:probe` 三组端到端回路全绿。
- 用例基线：`sim 448/448` · `execution 10/10` · `watch 43/43` · `panel 190/190`
  （slow 变体 `191/191`）· `client 16/16`；跨 unit / posix / linux / slow 四个变体累计执行 2250 次，0 FAIL。
- 新增用例：`test/panel.mjs` 的 2b 组（载荷不污染行首字段）、21 组（reset 是世代边界不是删除）、
  22 组（比率分档 / 小样本不许分颜色）、自述判定一组（含「只回一句不许落两行」与
  「顺序作答不许只落一行」两个反向守卫）、归档补读（轮转 + 首次读两条）；
  `test/watch.mjs` 的 7b-2 组（连续 abort 必须升到降级）。

### 仍然开着

`KNOWN-ISSUES.md` 里的 L1-2（已由缺陷 D 关闭，文档待同步）/ L1-3 / L1-4 / L1-10 / L1-11 等。
0.4.6 只修「面板读不出真相」与「失明不上报」，**没有动判据本身** —— 测量白名单缺 flag 维度
（一次 `eslint --fix` 就能洗白 C）、`node --check` 不算测量、heredoc 体文本参与判定，
这三条仍在 `CODE-REVIEW-2026-12-16.md` 的 §2 A/B/C 里，属设计层改造，不在本版范围。

---

## 0.4.4 — 2026-12-13

### 修复（收尾清场被记成盲改：`rm` 掉临时文件就开口）

**事故**（真机 turn=103 step=15→16）：

```
step 15  rm -f .probe_body*.py pipeline/pipe.py.bak-20261213      （删 5 个临时文件）
step 16  watch writes=5 blind=5  → 上膛 → 开口
         「自上次测量以来已经变更了 5 处，中间没有跑过任何验证。」
```

那 5 个文件正是 `AGENTS.md` C2 要求的收尾清场。`diffWorkspace()` 把「消失」和「变了」
都塞进同一个 `changed` 数组，而 `changed` 会被 `noteWrite()` 逐条计入 `blindWrites` ——
于是**清理探针**和**写了一堆没验证的新代码**在账本上长得一模一样。

**修法**：口径仍然是「产物的字节变了」（整体枚举 + 排除，优于原来的完全白名单枚举），
只把「消失」这一种变化从**盲改计数**里摘出去。

1. `lib/watch.js`：`diffWorkspace()` 返回 `{ changed, removed }`。删除落 `removed`，
   不进 `changed`。判据落在「结果」而不是「命令文本」上 —— 按命令识别 `rm` 会漏掉
   `python -c "os.remove(…)"`、`git clean -fd`、`Set-Content` 覆盖成空文件这一整族。
2. `lib/index.js`：删除分支在 `if (changed.length === 0) return` **之前**，
   过一遍 `excludePaths` 后落 `watch-removed session=… step=… removed=N paths=M source=fs-fingerprint`。
   **不推 `blindWrites`、不解除交付态**：交付后删临时文件不该让闸门重新武装；
   让删除清零计数则会让 `git checkout .` 变成洗白盲改的后门。
3. `lib/panel.js` / `web/index.html`：`watch-removed` 单独解析与聚合（`log.watch.removed` /
   `removedSteps`），面板明说「另有 N 步看到路径消失，共 M 处；删除不计入盲改」。
   静默丢弃会让「删了却没人知道」与「插件根本没看见」在面板上一模一样。

### 修复（C 的措辞：说「变更」不说「改」）

C 的注入文案从「自上次测量以来已经**改了** N 处」改成「已经**变更了** N 处」。
L1 判的是工作区字节，分不清这处变化是模型手写的、格式化器写的、还是 `git checkout`
还原的（KNOWN-ISSUES L1-3 / L1-6）。写「改了」等于替插件下了一个它证明不了的诊断，
而模型会照着这句话去解释自己。写「变更」只陈述可数的事实：字节动了 N 处，中间没测量。
面板那一格的 title 同步改为「全 turn 累计变更 N 处（字节变了就算；分不清是模型敲的还是工具敲的）」。

### 修复（就地测量兑现不了清零：`cleared=0` 的验证被当成没验证）

**事故**：一次**成功**的测量如果一条路径都没清到（`cleared === 0`），旧口径认为它
「没带来新事实」，`blindWrites` 原样保留。可真机里 `node check_i2i_client.cjs` 正是这种：
确实在验证，`cleared=0`，于是之后任何一次写入都在旧计数上继续累加，直到撞线。

**修法**：`createMeasureSettler()` 的 `settled` 加第四支 `inPlace` —— 测量在会话 cwd
里就地跑、命令没指向别处时，它至少证明了「这个工作区在当前状态下是好的」。

```js
const sessionDir = normDir(cwd)
const inPlace = sessionDir.length > 0 && dirs.size === 1 && dirs.has(sessionDir)
settled = ok && (cleared > 0 || s.ptcWrites > 0 || dirs.size === 0 || inPlace)
```

边界必须收紧到「唯一候选目录就是 cwd」：`cd C:/other && npm test` 会产生两个候选，
不算就地 —— 那等于允许别的项目替这个项目洗白。`cwd` 缺省时 `sessionDir` 为空、
`inPlace` 恒 false，老调用方行为不变。

### 修复（测试框架的竞态：按条数等，不按行型等）

`test/panel.mjs` 的 `readLogWhenReady` 只等「某个行型出现过一条」，而执行账本那组
连发 3 次工具调用、断言要求 `executions.length === 3`。第一条 `execution` 落盘就满足了
条件，断言随即在 `=== 3` 上偶发失败（实测 12 次跑里红 2 次）。`kinds` 现在支持
`{ kind, min }` 写法，该处改为 `[{ kind: 'execution', min: 3 }, 'measure']`；
连跑 25 次全绿。

### 回归

- `test/watch.mjs`：`diffWorkspace` 返回值的两条断言改写（删除落 `removed`、不混进 `changed`）；
  新增「4b. 删除不是盲改」一组 3 条 —— 删 5 个文件不推 `blindWrites`（不上膛、不开口）/
  删除仍落 `watch-removed`（可观测，非静默）/ 删除之后真实写入照常计数并开口（没把 L1 一起关掉）。
- `test/sim.mjs`：`settler` 新增「就地兑现」一组 4 条 —— 就地成功测量兑现 / 兑现后 C 重新武装 /
  `cd` 到别处不算就地 / 失败测量不兑现。
- `test/panel.mjs`：新增 19b2 组 4 条 —— `parseLine` 认 `watch-removed` / 聚合累计到
  `removed`·`removedSteps` / 反向守卫「删除不落进 `watch.writes`·`steps`」/ 页面确实说出那句话。
- `npm run verify` exit 0：sim 440 / watch 40 / panel 146（slow 变体 147）/ client 16（含 posix / linux / slow 三套注册器）。

### 仍然开着

- **L1-3 的一半**：`prettier --write` / `eslint --fix` / `gofmt` / `cargo fmt` 改的文件仍算盲改。
  要修得先能标记「工具调用窗口内产生的写入」，不是同一类改动。
- **L1-2**（预算砍断永不降级）、**L1-4**（同一步先写后测洗不白）—— 见 `KNOWN-ISSUES.md`。

## 0.4.3 — 2026-12-13

### 修复（真实测量被漏判，盲改被错误记成 futile）

**事故**：真实会话里用 heredoc 跑验证的写法被整类漏记：

```
/root/comfyenv/bin/python - <<"PY"
from pathlib import Path
assert Path("out.json").exists()
PY
```

`isMeasurement()` 先按空白切词，再 `if (word.startsWith('-')) continue` 跳过选项，
于是 Python 的 stdin 标记 `-` 被当成普通 flag 吃掉 —— 后面没有子命令可认，判定
`isMeasurement=false`。结果回来时这条调用根本不进 `settleMeasure()`：**跑过验证，
盲改计数照旧涨**，面板把这一轮显示成 `futile`（提醒过、没测、还在改）。
同一条命令在 `bash` 里换成 `python -c` 就能认出来，只有 heredoc 这一种写法瞎掉。

**修法**：把「这次执行是什么」从布尔判定升级为可审计的判定，但**不动原有判据**。

1. 新增 `lib/execution.js`：`ExecutionLedger` 按 `callId` 记录 call/result 原始事实
   （session / turn / step / ptcParent / tool / args / cwd / 完整结果文本 / isError / exitCode），
   活动调用与已完成调用分开，turn 边界清理。`classifyExecution()` 返回
   `status`（`confirmed` / `candidate` / `not-measurement` / `unknown`）+ `rule` + `confidence`，
   与「工具是否成功」是两个独立的轴。
2. `stdinScriptOf()` 单独识别 `python - <<'PY' … PY`，取 heredoc 实体后按内容判定：
   出现明确的 `assert` / `raise SystemExit` 才升级为 `confirmed`；只有 print / read / inspect
   的脚本记为 `candidate`。
3. **`candidate` 绝不进 `settleMeasure()`**。它只在面板上以 `candidate:<tool>` 显示为「待确认」，
   不清零盲改、不计入 ok/failed 分母 —— 判不清的时候宁可不洗白。
4. 确认测量仍然只走原来的 `createMeasureSettler()`。七信号阈值、失败测量仍是测量、
   目录管辖、PTC 根/子调用去重、`isMeasurement()` 的布尔返回全部未改。

### 新增（测量可归因到具体那条注入）

`measure` 日志追加 `inj / callId / status / rule / confidence`。原先面板只能按
`session + turn` 找「本 turn 最近的注入」，同一 turn 里连着两条注入时会把测量挂到后一条头上。
新日志按 `inj` 精确回填，**旧日志没有 `inj` 时仍走原来的 `session + turn` 回填**，
历史日志的读法不变。

`execution` 行同时落盘原始事实（含 `args` / `cwd` / `text` 的 JSON），面板不再需要
回头读会话正文来二次推导「这一步到底跑没跑验证」。

### 新增（`telemetryAnomaly`）

聚合 API 多一个读数：同一 `callId` 的 `confirmed` execution 与 `measure` 未成对的条数。
它同时能发现漏结算、重复结算和顺序异常，且**只检查新账本行** —— 旧日志没有 `callId`，
不会凭空产生伪异常。

### 修复（面板解析被 JSON 内部转义截断）

`execution` 行的 `args` / `cwd` / `text` 是 JSON 序列化后落盘的，通用的 `key=value`
扫描器不认 JSON 字符串里的转义，遇到第一个带空格的命令就把值截成
`{"command":"python`。现在按 JSON 字符串与嵌套对象边界扫描，带空格、带引号、
带换行的命令都能完整往返。

### 回归

- 新增 `test/execution.mjs`（10 条）：真实 WSL heredoc + assert → `confirmed`；
  仅 print → `candidate`；`ls` → `not-measurement`；孤儿 result → `unknown`；
  session/turn/step/cwd 落账；活动与完成同一账本；turn 清理。
- `test/panel.mjs` 扩了端到端：同一次写入后依次跑 heredoc 断言 / heredoc print / `ls`，
  期望恰好 1 条 measure 与 3 条 execution；同 turn 两条注入按 `inj` 精确回填；
  候选执行进统计但不进已确认测量；健康账本 `telemetryAnomaly=0`、缺失结算为 1。
- 改前 140/142 红（args 往返 + 异常夹具），修后 142/142 绿；`npm run verify` exit 0。

### 文档

- 新增 `docs/execution-ledger-plan.md`：范围、必须保持的不变量、兼容设计与验收口径。

## 0.4.2 — 2026-12-11

### 修复（同一步内多次改同一文件被压成一次，A 信号失效）

**事故**：0.4.0 把写入判据从「工具调用」换成「工作区字节」时，`noteWrite` 的去重键
`step|path` 同时承担了两件互相冲突的职责 —— 既要给 intent 与 L1 两条通道做跨通道去重，
又被用来合并「同一个 step 内对同一文件的多次编辑」。后者是错的：

```
步 2：同一文件改 4 次（4 个 fs/edit-intent，内容各不同）
      0.3.9 → arm=YES signals=A      4 次各算一次，worstStreak=4
      0.4.1 → arm=no  A=no           streakEdits 每路径每步最多 +1
```

`repeatEditThreshold` 默认 4，于是 A 的开口条件被悄悄改成了「同一文件在 **4 个不同 step**
上各被改一次」。宿主 `edit` 工具在一个 step 里连续改同一个文件是最常见的形态（一轮修一处、
连着修四轮），这种会话在 0.4.x 上 A 一次都不会响 —— 而 A 是这个插件最先说出口的信号。

源码里那句注释（`lib/index.js` 的 `noteWrite` 上方）当时写的是「step 未知时退化成 `?|path`：
同一 step 内多次写同一文件仍然各算一次」—— 与实现正好相反，说明这是换判据时漏掉的一处，
不是刻意取舍。

**修法**：去重键保留，但让位方向只有一个 —— 只有 L1 允许被它挡下。intent 的语义是
「一次调用一次」，同一 step 改四次就是四次；L1 的语义是「一步之内字节变了一次」，它只能
看见最终状态，看不见中间那三次，所以必须让位给已经记过账的 intent。

```js
const alreadySeen = s.writeSeen.has(key)
if (alreadySeen && source === 'watch') return false   // 只有 L1 让位给 intent
s.writeSeen.add(key)                                  // intent 照样登记，供 L1 后续让位
```

两行都不能省：第一版写成「L1 才登记、intent 直接跳过」时，intent 不再写 `writeSeen`，
L1 后续就无法让位，同一处写入变成 `writes=2`（C 的阈值 4 被折算成 2）。

**回归**：`test/watch.mjs` 新增一组 2 条（同一步改 4 次 → A 开口；`worstStreak=4` 而不是 1）。
改前 34/34 绿、加用例 34/36 红、改后 36/36 绿。原有的「不双计」用例继续守住另一个方向。

### 面板

- `watch` 提示句自足化（`cd4f49b`）。原先 `slows` 那句用「其中」承接上文，而它前面两个分支
  都可能没走到（本会话只落过 `watch-slow` 时 `steps=0`；已降级时走的是告警分支），
  「其中 N 步」会指不到任何东西。同时 `aborts` 的文案写「被跳过」，与 `slow` 的
  「结果完整、照常计入」语义相反，两句并排会被读成「慢的都被跳过了」。
  现在各说各的：`aborts` = 被预算砍断、结果丢弃；`slows` = 结果完整、已照常计入。
- 该提交在 `v0.4.1` tag 之后，**不在 npm 0.4.1 里**，随下一版发布。

### 文档

- **四份历史审查文档已并入常青文档后删除**：`REVIEW-0.3.8.md`、`ALGO-REVIEW.md`、`CODE-REVIEW.md`、
  `PANEL-AUDIT.md`（合计约 190 KB）。它们的问题条目早已分散在 `KNOWN-ISSUES.md`（未关闭 + 已关闭的 D / PA / ALG
  编号小节）与本文档的对应版本小节里，原文留着只会让同一结论在两处漂移 —— 改完一处忘另一处，读者无法
  判断哪边是真的。需要原始论证过程时查 git 历史（`git log --diff-filter=D -- "*REVIEW*.md"`）。
  本文档下方历史小节里出现的 `ALGO-REVIEW D9` 一类引用，指的是这些已删除文档里的编号，编号本身在
  `KNOWN-ISSUES.md` 的「六·补」系列小节中保留并可检索。

---

## 0.4.1 — 2026-12-11

### 修复（一次超预算就把观测面永久关掉）

**事故**：真机日志里两条降级，其中一条是

```
watch-degraded session=… step=62 reason=slow elapsed=303ms budget=300ms files=41
```

41 个文件、303 ms、超预算 **3 ms**，把整个会话的观测面永久关掉 —— 而同一个工作区
的稳态成本只有 **4–13 ms**（实测 5 次：26.5 / 13.5 / 6.0 / 5.9 / 4.1 ms）。那 303 ms
是冷启动 + 热哈希（`hotWindowMs=3000` 让刚改过的文件额外算 SHA-1）的一次性开销，
不是结构性超标。另一条 1608 文件 495 ms 同理。

**根因**：`lib/index.js` 的 `scanForWrites` 把「这一次慢」与「这个工作区结构性太贵」
混成了一个判断 —— `elapsed > watchBudgetMs` 就 `markWatchDegraded`。一次慢是**时间性**
的（冷启动、刚改完一批文件、磁盘抖动），而 `watch-degraded` 的语义是**此后一直看不见**。
用时间性的证据去下结构性的结论，代价是把「插件瞎了」记成「没事发生」—— 与 0.4.0
要修的那个事故同一个形状。

更糟的是那份扫描结果是**完整**的（`aborted === false`，没有缺文件），拿它去 diff 完全
安全，却被直接丢掉了。

**改法**：拆成两类，语义与处置都分开。

| 情形 | 日志行 | 处置 |
|---|---|---|
| 扫到一半被砍（缺文件） | `watch-abort` | 丢弃结果、保留旧基线、下一步重试 |
| 扫完但超预算（结果完整） | `watch-slow` | **照常采用结果**，只记一行；连击 +1 |
| 连续 `watchSlowStrikes` 次超预算 | `watch-degraded reason=slow strikes=N` | 才认定结构性，降级并停扫 |

中间只要有一次按时完成就清零连击 —— 那是「上一次确实只是抖了一下」的证据。

**默认预算 300 → 800 ms**。实测 1608 文件的冷扫 495 ms、41 文件 303 ms，300 下必死；
800 覆盖真实仓库的冷扫，而最坏情况的代价由连击阈值封顶（连续 3 次超支后一步都不再付）。

新增配置键 `watchSlowStrikes`（默认 3，1–20）。

### 面板

`log.watch` 新增 `slows`（超预算但结果完整的步数）与 `slowMax`（其中最慢的一次）。
面板文案：「其中 N 步扫描超预算但结果完整（最慢 M ms），已照常计入观测。」
与 `aborts` 必须分开说 —— 否则「看见了但慢」会被读成「没看见」。

### 测试

`test/watch.mjs` 29 → **34 条**：新增「单次超预算不降级」「超预算结果照常用于 diff」
「连击被按时完成打断后重新数」「连击达标才降级」四组；原「扫完但超预算即降级」
用例改为断言 `watch-slow` 且不降级。`test/panel.mjs` 131 → **135 条**：新增
`watch-slow` 的解析与聚合，含「慢 ≠ 瞎」（只有 slow 时 `degradedReason` 必须为空）。

---

## 0.4.0 — 2026-12-11

### 修复（写入判据失明：白名单之外的一切写入都不算数）

这一版改的是**观测面本身**，不是补一个 case。

**事故**：一次真实会话里连改 5 次 CSS（`python - <<'PY'` 批量写文件），全程 `blindWrites = 0`、
0 次 arm、0 次 inject。日志干净得像一切正常 —— 因为确实什么都"没发生"。

**根因**：写入判据是**工具调用形状**：

```
fs/write-intent · fs/edit-intent · fs/delete-intent · run_code 里的 tools.write(...)
```

任何不经过这四种形状的写入都是完全静默的：

- `python - <<'PY'` / `node -e` / heredoc 批量写文件
- `bash` 里 `sed -i`、`tee`、`printf >`
- `pwsh` 里 `Set-Content`、`Out-File`、`Add-Content`
- 其它插件代写、脚本生成、`git checkout` 覆盖

于是 `blindWrites` 恒 0 → C 的开口条件 `blindWrites >= noVerifyWrites` 永不成立；
`streakEdits` 恒空 → A 也数不到。**A 与 C 两条通道一起失明，且没有任何外部症状。**

白名单编码的是「作者对工作该怎么干的想象」，而那份想象里「编辑 = 调用 edit 工具」。
任何找到更快路径的 agent 都会无声地滑出观测面。这不是漏了一个分支，是判据选错了对象。

### 新增（L1 工作区字节指纹 / `lib/watch.js`）

判据换成「**产物变了吗**」——这个问题 agent 换任何工具都躲不掉。

| 层 | 观测 | 精确性 |
|---|---|---|
| 写入 | `readdir` + `stat` 扫工作区，逐 step diff | **精确、形状无关** |
| 测量 | 命令输出 + 用户声明的验证命令 | 保守（漏判即视为没测） |

两侧的错误方向不对称，这是刻意的：写入侧漏判等于整条通道死掉（这次的事故），
测量侧漏判只是提醒来得早一点（便宜、可自愈、用户能关）。

实现要点，每条都对应一个实测过的坑：

1. **`mtimeNs` 纳秒级**，不是 `mtimeMs`。毫秒精度会漏掉最典型的快速写入（同文件、同长度、
   同毫秒连改两次）。
2. **热文件补内容指纹**。Windows 的 mtime 是**懒更新**的：实测连写 5 个一字节内容，
   `d` 与 `e` 的 `mtimeNs` 逐位相同（`1796958104514075200n`）。那个形态下 `size + mtime`
   完全看不见 —— 整批 `sed -i` 循环改同长度 token 就是这么丢的。mtime 落在
   3 秒热窗口内的文件额外算一次 SHA-1；大文件只取首尾各 256 KB。
3. **路径归一在唯一记账口**。intent 给的是宿主原始路径（`C:\work\src\a.js`），
   L1 来自扫描、已是 posix 分隔符。不归一，`step|path` 去重键永远对不上，
   宿主自己的 edit 工具一次写被算两次，C 的阈值 4 被折算成 2 —— 提前开口。
   这是 Windows 上必然发生、POSIX 上永远测不出来的偏差。
4. **不抵消测量清零**（最要命的一条）。L1 的差异是**延迟一步**才看到的：步 N 的写入在
   步 N+1 的 pre-step 里 diff 出来。于是「同一步里先写、再跑测试」会这样：
   ```
   步 N：write → blindWrites=4；接着 npm test → 清零，measureArmed=false
   步 N+1：diff 看到那个文件变了 → 回填到步 N → blindWrites 又变 1
   ```
   清零被一次**早于测量**的写入抵消，重新上膛的起跑线不是 0。修法是 settler 记下
   清零发生的 `lastSettleStep`，回填到 ≤ 它的写入一律不计数。代价是同一步内
   「测量之后又改」会少算一次 —— 方向安全，C 只会晚一步响。
5. **降级必须落日志**。目录超出 `watchMaxFiles` / `watchMaxDepth`、或扫描抛错，
   一律写 `watch-degraded session=… reason=too-large|scan-failed` 并 warn。
   这次事故最坏的地方不是漏判，而是**插件自己也不知道自己瞎了**，日志里干干净净写着
   `suppress reason=done`。
6. **记在早退之前**。`scanForWrites` 是 `agent/pre-step` 里 `turnState` 之后的第一句，
   在所有早退（done / quiet / 幂等）之前 —— heredoc 写入完全可能发生在 `present` 之后
   （「结论 → 其实还差一版」），记在早退之后等于把交付后的改动全部丢掉。
7. **成本 + 硬预算**：实测 22 文件 1.6 ms / 41 文件 1.8 ms（热），冷起 7–18 ms；
   但 5000 个文件要 **727 ms**，而 pre-step 是每步都跑的路径 —— 那会把每一步都拖慢。
   所以加了 `watchBudgetMs`（默认 **800** ms，0.4.0 首发是 300，见下方 0.4.1），
   且在**扫描内部**生效：扫到一半超了立刻停、丢弃这份结果（缺文件的基线比不扫更糟）、
   下一步重试；扫完了才超只落 `watch-slow` 并**照常采用结果**（见 0.4.1）。
   不做局部分片 —— 分片意味着「这一块看不见」，那正是静默失明。按 step 去重，
   不用时间去抖（跳过一步会让 diff 横跨两步，与 intent 的 `step|path` 键对不齐）。

新增配置键：

| 键 | 默认 | 说明 |
|---|---|---|
| `watchWorkspace` | `true` | 关掉即退回纯形状判据（0.3.9 的行为） |
| `watchMaxFiles` | `20000` | 超出即降级并落日志（100–200000） |
| `watchMaxDepth` | `12` | 同上（1–40） |
| `watchBudgetMs` | `800` | 单次扫描的时间预算（20–5000）。扫到一半超了 → 丢弃结果、下一步重试、落 `watch-abort`；扫完才超 → 落 `watch-slow`，结果照常采用 |
| `watchSlowStrikes` | `3` | 连续几次超预算才降级（1–20）；中间一次按时完成即清零 |
| `watchIo` | — | 测试 / 嵌入宿主注入 `{readdir, stat, open}` |

### 面板

日志新增两类行，面板同步识别：

| 行 | 含义 |
|---|---|
| `watch session=… step=… writes=N paths=M total=T blind=B source=fs-fingerprint` | L1 在该步看到 N 处净增写入 |
| `watch-degraded session=… step=… reason=too-large\|scan-failed\|slow …` | 观测面**结构性**降级（按会话永久生效） |
| `watch-abort session=… step=… reason=budget elapsed=… files=…` | 这一步扫描被预算砍断，**丢弃**结果、下一步重试（不降级） |
| `watch-slow session=… step=… elapsed=… budget=… files=… strikes=N/M` | 扫完但超预算：结果**照常采用**，只记一行；连续 M 次才降级 |
| `watch-gap session=… step=… fromTurn=… seen=N skipped=S kept=K` | 跨轮间隙的这次 diff 补记了 K 处非工具写入、跳过 S 处已记账的 |

`log.watch = {writes, steps, degraded, degradedReason, aborts, slows, slowMax, gapRuns, gapKept, gapSkipped}`
进入 API。`writes` 与 `steps`
分开是为了区分三种状态：「真的没改动」「改了但全被 intent 去重吃掉（健康）」
「扫描已经瞎了」。第三种在面板上会显式告警 —— 不说出来的话，这份面板就是在替一次
失明背书，而那正是 0.4.0 事故的直接形态。

### 测试

新增 `test/watch.mjs`（34 条），三平台（win32 / posix / linux）全绿，接进
`check` / `test:unit` / `test:posix` / `test:linux`。覆盖：

- 形状无关写入（没有 intent、没有 write 工具，纯字节变化也推高计数并上膛开口）
- intent 与指纹看到同一处写入**只算一次**
- **测量清零不被迟到归因抵消**，且清零后重新攒够次数仍能上膛开口
- 结构性降级落 `watch-degraded`；时间性中断落 `watch-abort` 且**不**降级
- 超预算但结果完整落 `watch-slow` 且**不**降级、结果照常用于 diff
- 连击打断后重新数起；达到阈值才降级，且按会话记住
- **跨轮间隙**：基线跨 turn 保留，只跳过上个 turn 已记账的路径
- `watchWorkspace: false` 时真的回到纯形状判据（一行 watch 都不落）
- 排除生成物、删除算改动、路径归一（反斜杠 / 尾斜杠 / 重复斜杠 / UNC）

`test/panel.mjs` 新增 11 条：`watch` / `watch-degraded` / `watch-abort` / `watch-gap`
的解析与聚合、重复降级只记第一条原因、abort 不落进 degraded、以及「没有 watch 行时
必须渲染成 0 而不是 undefined/NaN」。

### 修复（0.4.0 自身深审追加：L1 上线当天就挖出的四处）

0.4.0 的第一版把判据换成字节指纹之后，**同一层里还剩四个洞**。它们的共同点：都在
「我看见了」与「我算对了」之间。

| 编号 | 缺陷 | 症状（实测） | 修法 |
|---|---|---|---|
| **P0-1** | `watchBase` 不跨 turn（`CARRY` 里没有它） | turn/start 重建后 `prev` 恒 undefined，第一步只建基线就 return —— **单步 turn 全程 L1 失效**；多步 turn 固定丢掉「最后一次改完直接收尾」那一笔，恰恰是最该记的那一笔 | 基线进 `CARRY`，跨 turn 的那次 diff 单独标记：`watchBaseTurn` 认「这是间隙」，`watchGapPaths` 跳过上个 turn 已由 intent 记过账的路径。不整段丢弃（会丢 heredoc 写入）也不整段计入（会双计） |
| **P0-2** | 预算在扫描**完成之后**才判 | 「超预算」这个结论本身没有上限：20000 文件 ≈ 4 s 的 pre-step 阻塞，每步一遍 | 预算进 `scanWorkspace` 内部（`deadlineMs` + 每 64 个 dirent 查一次表）。扫到一半超了 → `aborted`，**丢弃**这份结果（拿缺文件的结果当基线会把没扫到的全判成删除，一次推高几千次盲改），保留旧基线、下一步重试、落 `watch-abort` |
| **P1-1** | `cwd` 带尾斜杠时键对不上 | `C:/work/` + `a.js` → `C:/work//a.js`，与 intent 侧的 `C:/work/a.js` 永不相等 → 同一处写入算两次，C 的阈值 4 被折算成 2，提前开口。**Windows 上必然发生，POSIX 上永远测不出来** | `normWatchPath` 削尾斜杠并压重复斜杠（保留开头 `//` 给 UNC）；`scanWorkspace` 的 `rootPath` 与拼接都过它 |
| **P1-2** | 排除目录名单写了两份 | `SKIP_DIRS`（扫描侧）14 项，`DEFAULT_EXCLUDE_PATHS`（intent 侧）11 项 —— `target/` `venv/` `__pycache__/` `vendor/` 只在扫描侧。同一次写入两条通道一个算一个不算，C 的阈值变成「取决于你用哪个工具写」 | `SKIP_DIRS` 改为唯一来源，`DEFAULT_EXCLUDE_PATHS` 由它排序 + 转义拼出 |

伴随的两处可观测性：

- **`watch-abort` 单独一类日志**，不折进 `watch-degraded`。前者是时间性的（下一步会
  重试，多数自愈），后者是结构性的（按会话永久生效）。合成一类，面板会把一次偶发慢盘
  说成「此后不再观测」—— 那是谎报。`log.watch.aborts` 单独计数。
- **`watch-gap` 行**（`seen= skipped= kept=`）让跨轮间隙可对账：`kept` 是被这个窗口
  抓住的「intent 看不见」的写入，长期为 0 说明基线没跨 turn 保留。`log.watch` 里是
  `gapRuns` / `gapKept` / `gapSkipped`。
- 顺带修了 `msNum`：扫描侧写的是 `elapsed=312ms`，`Number('312ms')` 是 NaN —— 面板
  会把「耗了 312 ms」渲染成 NaN ms。只剥末尾 `ms` 后缀，不做通用单位换算。

---

## 0.3.9 — 2026-12-07

### 修复（失败身份：幻影条目让 O 误报、P 永不开口）

三条缺陷共用一条根因：`failureSetOf` 会把**不含失败语义**的行做成条目，而那些条目**每轮恒定不变**。

| 现场 | 修复前产出的条目 | 为什么会造出来 |
|---|---|---|
| eslint 文件头 `C:\p\src\a.js` | `c:/p/src/a.js\|sha256("")[0:16]` | 带路径、无消息 → 走「有路径就成条」通道 |
| jest 裸表头 `FAIL src/a.test.js` | `src/a.test.js\|sha256("FAIL")[0:16]` | 带路径带 `FAIL` → `looksLikeFailure` 为真 |
| 全绿输出（go / cargo / dotnet） | `\|sha256(整段)` | 走兜底分支，整段压成一条 |

后果链（都实测复现）：

- **O 在健康 TDD 上误报**。健康节奏是「每轮修掉上一个错、引入一个全新的错」，各轮失败集合本该两两无交集；
  幻影条目每轮都在，交集恒非空 → `flips` 数到 3 → 报振荡。构造 4 轮 eslint 不同错 + 每轮夹全绿，
  修复前 `flips = 3`（误报），修复后 `flips = 0`。同一段序列去掉文件头行即回到 0，证明归因。
- **P 在 jest 项目里永不开口**。整个文件的 N 条失败塌成一条恒定身份，`repairChain` 恒 0
  （「2 失败 → 修掉 1 个 → 仍 1 失败 → 仍 1 失败」数不到 2，而 vitest 同形状能到 2）。
- **全绿被读成一次失败**。go `ok  pkg  0.003s`、cargo `Compiling/Finished`、dotnet `Build succeeded.`
  各自造出一条幻影，P 的收缩判据永远看不到收缩。

改法：

1. 「有路径、无消息」的行只贡献目标，不成条（`stripPathAndLocator` 去掉路径后为空则 `continue`）。
2. jest 改成状态机：`FAIL <path>`（**路径之后为空**）只记目标，每个 `● 用例名` 块各自成条
   （名字 + 块内消息 + 栈帧位置）。表头收窄到 `^FAIL\s+\S+\s*$` 是必须的 ——
   `FAIL src/a.test.ts > suite > case 1` 这种带用例名的行是真正的失败陈述，吞掉它会让
   「用例序号仍要分开」的断言反过来失败。
3. vitest 同一个陷阱、同一个修法：`❯ test/pay.test.js (3 tests | 1 failed)` 也带路径带 `1 failed`，
   于是身份是 `路径|sha256("(3 tests | 1 failed)")` —— 换一条用例指纹不变、1 条失败与 2 条失败
   共用同一个集合。现在它只记目标，条目由 `× 用例名` 行各自产出。
   收 `●` 与 `×`，**不收** `✕`（jest 尾部的汇总清单，`●` 块已经逐条产出过）与 `✗`（TAP/mocha 记号，
   TAP 已有协议层分支）。
4. pytest 清单行把**用例名**折进消息：`FAILED path::case - msg` 走 ` - ` 分支后只剩 `msg`，
   两个用例只要断言文字相同就塌成一条（实测 size 2 → 1）。与第四轮缺陷 D（栈帧作用域）
   同一条道理：目标相同、用例不同的两条失败，区分它们的只有用例名。
5. 兜底分支先问「`core` 里有没有一条真的像失败」：没有 → 空集合（真全绿）；有失败迹象但认不出 →
   `FAILSET_OPAQUE`。与 `core.length === 0` 分支用同一判据，保持「空」与「未知」的区分。

同一轮里还修了第四处（**F15**）：`normalizeVolatile` 的耗时单位表没有裸 `s`，而 go 的
`--- FAIL: TestA (0.00s)` / `FAIL\tpkg/a\t0.01s` 用的就是它 —— 同一个失败每跑一次换一次身份
（实测 `0.01s` 与 `0.42s` 的两个集合只有一条相同），O 数不到「同一个失败回来了」、
P 的 `shrunk`/`unchanged` 双双失效。补上裸 `s` 并加前导 `\b`（`case1s` 里的 `1s` 不能被吃）。

回归位：`test/sim.mjs` 74b 组 12 条（含 4 种 runner 的全绿负样本 + 三条反向约束）与 30f2 组 7 条；
端到端在 `test/probe/`（`failure-identity.mjs` 七个现场快照、`f-o-oscillation.mjs` 健康 TDD 序列、
`p0-jest-chain.mjs` 补丁链累计），三个都带对照组，`npm run test:probe` 跑，已并入 `npm run verify`。

### 修复（测量白名单：从子串改成命令头）

`DEFAULT_MEASURE_COMMANDS` 的 16 个条目全是无锚点的子串正则，命令里任何位置出现
`jest` / `tsc` / `pytest` 就算测量。实测 7 条常见「非测量」命令里 6 条误判：

| 命令 | 改前 | 改后 |
|---|---|---|
| `git diff --stat` | true | false |
| `npm install eslint --save-dev` | true | false |
| `cat package.json \| grep jest` | true | false |
| `ls node_modules/.bin/tsc` | true | false |
| `git log --grep=pytest` | true | false |
| `echo "run pytest later"` | true | false |

测量是唯一能把 C 的盲改计数清零、把 A 重新上膛的动作，所以这 6 条误判等于给了
「改 N 处没验证」一条一行 `cat` 的洗白路径。

修法：16 条拆成 `MEASURE_HEAD`（每条锚在命令头），外面套一层允许 `cd X && ` 前缀的壳。
`git diff --stat` 从默认值移除 —— 只读统计不产生新事实，需要它的人走用户追加项。
`DEFAULT_MEASURE_COMMANDS` 由字符串数组改为**已编译的 RegExp** 并导出，`resolveConfig`
里的 `new RegExp(…)` 自然退化掉，测试也能直接拿它做正负样本断言。

回归位：`test/sim.mjs` 70b 组（14 条正样本 + 9 条负样本，**成对**才有效）。

### 修复（run_code：注释与字符串里的命令名不算测量）

旧实现对整段 `code` 原文跑白名单，于是 `// 下一步要跑 npm test` 与
`const hint = "run npm test"` 都判成测量。改用 `stripCodeTrivia()` 先抹注释与字符串 ——
它本来就是为 PTC 写入识别写的（注释里的 `writeFile` 不是写入），同一条纪律。

**坑**：抹掉字符串后 `"npm test"` 只剩 `""`，只改那一行会让
`await tools.bash({command:"npm test"})` 这条**真调用**被判成非测量。真调用必须走
`codeCallArgs()` 的结构化取参单独判。回归位：`test/sim.mjs` 70c 组 9 条对照，
其中「真调用」那一格就是钉这个坑的。

### 修复（面板：首动作卡按比例分三档）

`web/index.html` 的 `$('first').className = 'v good'` 是无条件的，0% 与 100% 在界面上
长得一模一样。改成 `factRate >= 0.5 ? 'v good' : factRate >= 0.2 ? 'v warn' : 'v bad'`，
并补 `.card .v.bad` 规则（`--bad` 两套调色板里本来就有，只是没有类名用它）。
回归位：`test/panel.mjs` 11g 组 3 条。

### 修复（裸命令的管辖范围取会话 cwd）

`measureDirs(args)` 只读 `args.workdir` 与命令里的路径。裸 `npm test` 两者都没有 →
空集合 → settler 走 `dirs.size === 0` 分支 `cleared = s.streakEdits.size`（**清全部**）。
在 projA 跑一次绿的测试，projB 里改完没验证的记录一起被洗白，C 基本失效。

修法：`measureDirs(args, cwd)` 与 `createMeasureSettler` 入参各加可选 `cwd`，
调用点传 `session.header?.cwd`（宿主的公开读法，`dsh-agent-loop` /
`dsh-api-session-controller:327` 都这么取）。`cwd` 可选 —— 老调用方不传还是旧行为，
但插件内部一律传；少传的代价是清洗白，不是多报。

| 调用（`streakEdits = {projA/a.js: 2, projB/b.js: 3}`） | cleared | 剩余 |
|---|---|---|
| `{command:'npm test', cwd:'C:/projA'}` | 1 | `c:/projB/src/b.js` |
| `{command:'npm test'}`（旧行为） | 2 | 空 |

回归位：`test/sim.mjs` 30a2 组 2 条。注意夹具的 `makeSession()` cwd 必须与用例里的
编辑路径同一个方言（都 `C:/work`）—— 混着写 `/work` 与 `C:/work` 会让两边永远不相关，
每次测量都 `cleared=0`，那是夹具自相矛盾，不是插件错了。

### 修复（measureKey 把 cwd / workdir 编进 key）

`measureKey('bash', {command:'npm test'})` 过去对任何目录都返回 `"bash|npm test"`，
两个项目的测试共用一条 O series：「A 项目翻转 → B 项目翻转」被读成「同一条回路在振荡」。

修法：`measureKey(tool, args, cwd)`，`scope = normDir(args?.workdir) || normDir(cwd)`，
命令非空时 `` `${tool}|${script}|${scope}` ``（`scope` 为空退回旧形状，向后兼容）。

回归位：`test/sim.mjs` 30a3 组 3 条。

### 修复（引用判定逐行建 gram）

`gramsOf` 按整段文本建 8-gram，每两行之间产生 7 个跨换行 gram。模型复述时换行位置几乎必变，
那些 gram 永远不可能命中 —— 分母里塞了一半它抄不到的东西。

实测一条 C 注入（178 字符）：整段 135 gram、逐行 100 gram，**25.9% 是跨行虚增**；
换成「独有 gram」口径（减 `FRAME_GRAMS`）后 44 个里只有 9 个可达，**79.5% 不可达**。

| 输入 | 改前 | 改后 |
|---|---|---|
| 逐行照抄观察行 | 8/44 = 0.182 → no（差 0.005） | 8/9 = 0.889 → yes |
| 半句照抄 `自上次测量以来已经改了 4 处` | 2/44 = 0.045 → no | 2/9 = 0.222 → yes |
| 同义改写 | 0/44 → no | 0/9 → **no（必须仍然 no）** |
| 全文照抄 | 1.000 | 1.000 |

修法：新增 `gramsOfLines()`（逐行 `split('
')` 后各建 gram），`FRAME_GRAMS` 与
`injectionQuoteRatio` 的**两侧**（注入侧与模型侧）全部改用它。只改一侧会让模型侧的
跨行 gram 命中注入侧的行内 gram，判据反而放松。

真机日志：`cite` 21 条里 `quoted=yes` 只有 3 条，其余 18 条全是 `grams=0/N` ——
那不是模型没读，是分母不可达。

回归位：`test/sim.mjs` 70d 组 4 条。第 4 条用「100 字符从中间断成两行，分母正好少 7 个」
钉住逐行切这个实现事实（用互不相同的字符 —— 全 `'a'` 时所有 gram 是同一个，看不出差别）。

### 修复（QUIET_PATTERN：`直接改` 的 lookahead 扩到一整组）

只挡「过」时，「我已经直接改完了，你看看」「直接改了那一行，测试过了」「直接改一下这个函数」
三条**全被判成祈使句**，整轮静音 —— 而它们都在陈述已经做的事或正在做具体改动，
没有一条是「授权跳过验证」。扩成 `直接改(?!过|了|完|好|一下|下|这|那|它)`。

实测 6 条：4 条描述性样本从 HIT 变不 HIT；`这个 bug 不用搜索也能看出来` 保持不 HIT；
`直接改吧，别搜了` 仍然 HIT（靠 `别搜` 命中，不是靠 `直接改`）。

回归位：`test/sim.mjs` 71 组新增 4 条。

### 修复（F7 / SIG-1：慢变量跨 turn 存活）

`turn/end` 直接 `state.delete(session)`，`turn/start` 又 `fresh(data.turn)` 全量重建。
于是 O（同一条回路反复翻转）、P（补丁链）、F（同一目标上的错误变种）三个信号的语义
都是跨 turn 的，实现只在 turn 内看。真机日志印证：P 只响过 1 次、F 与 O 各 0 次；
`patchChainThreshold = 3` 要求**单 turn 内**连打三轮才开口，「一轮改一处」的真实节奏永不触发。

`fresh(turn, carry)` 新增 carry 参数，字段按一条判据分：**这个字段描述的是「整个会话的历史」，
还是「本 turn 的记账」？**

`CARRY` 白名单（`lib/index.js:3058`）：`measureSeries` / `errorFamilies` / `failEpisodes` /
`repairChain` / `lastFailWriteSeq` / `lastFailSet` / `seenFailTargets` / `clock` /
`lastSearchClock` / `writeSeq` / `errorSeq` / `failSeq`。

计数器必须跟着 carry，不能重新从 0 数：carry 过来的 `lastFailWriteSeq` / `series.lastWriteSeq`
若比新 turn 的 `writeSeq` 大，`s.writeSeq > prevSeries.lastWriteSeq` 恒假 —— 那不是「没变化」，
是坐标系换了原点。反过来 `fired` / `injectionsThisTurn` / `pendings` / `quiet` / `edits` /
`streakEdits` 一律重置：它们是「本 turn 还能说几次」的预算，跨 turn 累积等于永久静音。

`turn/end` 改为 `state.set(session, fresh(void 0, s))`（保留 CARRY、清空 turn 级），
不再 `state.delete`。会话真正结束由 `session/disposed` 收拾。

回归位：`test/sim.mjs` 32b / 32c 组 3 条。三轮拆成 2 + 1 跨 turn，开口只能发生在 turn 2；
对照组证明 turn 2 的预算与 `fired` 确实重置了（A 仍会再响）。

**实现时踩到的坑**：`fresh` 原本是 `=> ({ … })` 的表达式体，`Object.assign` 改写后
`turn` 字段被漏掉（`turn` 只出现在 `{ turn, … }` 的简写里，改写时整行被替换掉了）。
症状是 `s.turn` 恒 `undefined`，于是 `turnState` 每步都判「换了 turn」→ 每步重建 →
A/B/C 全部静默、单测 64 条红。**教训**：把 `fresh` 从表达式体改成 `Object.assign` 时，
`turn` 这种简写属性最容易丢，改完要先 `node -e` 打一行 `fresh(1).turn` 验一下。

### 修复（面板死字段：advanced 四个阈值一起摆）

`advanced.family` / `oscillation` / `patchChain` / `meta` 全都是 **apply 行里的配置值**
（不是运行统计）：`family` = `4/3`（族次数/最少指纹数）、`meta` = `2/1`（futile 阈值/开关）。
过去只画 `family`，另外三个在 API 里透出但界面一个字都不显示 —— 「O 到底几次才开口」
「M 关掉了吗」只能去翻日志。现在 `web/index.html:447-450` 四个一起进 `boot` 摘要。

### 修复（面板死路径：`?raw=1` 的版本号从写死改成常量）

`lib/panel.js` 新增 `export const PANEL_API_VERSION = 4`，注释写明「改 `/api` 的字段形状
就要 +1」。`?raw=1` 分支由写死 `version: 3` 改为 `version: PANEL_API_VERSION`。

配套改了那条测试：过去钉死 `raw.body.includes('"version": 3')`，于是常量涨到 4 时
测试红在「版本号不对」而不是「契约变了」—— 那条信息没有用。现在断言**常量本身**
（`'"version": ' + PANEL_API_VERSION` 且 `PANEL_API_VERSION >= 4`），
守住的是「raw=1 回的是版本探针，且版本号与导出常量一致」。

### 修复（F10：`reported > total` / `silent` 为负 —— 改成收尾求交）

`lib/panel.js` 的 `reported` / `turned` 过去是**增量累加**：见到 inject 行时若
`outcomeInjs` 里已经有这个 inj 就 `reported += 1`，见到 outcome 行时若 inj 是新的也 `+1`。
这套写法隐含一个前提：**注入行永远排在 outcome / change 行之前**。

日志轮转跨界、片段拼接、`cat` 两段日志到一起时，这个前提会破。实测把 outcome 行放到
inject 行之前：`injects.total=1` / `reported=2` / `silent=-1` —— 面板上「沉默 0 次」
与「只注入过 1 次」同时成立，读数自相矛盾。

修法：删掉两处增量累加，收尾时按集合求交：

```js
const countOverlap = (seen, known) => {
  let n = 0
  for (const inj of seen) if (known.has(inj)) n += 1
  return n
}
const reportedNow = instrumented > 0 ? countOverlap(outcomeInjs, injectInjCounts) : Math.min(outcomeCount, injectCount)
const turnedNow   = instrumented > 0 ? countOverlap(changeInjs, injectInjCounts) : Math.min(changeCount, injectCount)
```

求交天然满足 `0 ≤ reported ≤ total`，且**不需要知道行的先后** —— 顺序从「前提」降级成
「不影响结果」。同时顺手修掉一个更隐蔽的情形：整段日志只剩 outcome 行（inject 行被轮转掉）时，
旧写法数 `outcomeInjs.size` 会得到「注入 0 次、报告 3 次」；求交得 0。

回归位：`test/panel.mjs` 11h 组 3 条（顺序反转）+ 11i 组 1 条（残缺片段）。
**已验证能变红**：把旧的增量累加临时放回去，11h 立刻红在 `total=1 reported=2` / `silent=-1`。

### 修复（打包：README 图片在 npm 包里 404）

`package.json files` 漏了 `docs/` 与 `screenshots.json`，而 README 的两张截图用的是
`raw.githubusercontent.com/.../HEAD/docs/screenshot-*.png`。从 npm 装回来的包没有这两个文件，
图片链指向的是 GitHub，与包内是否有 docs 无关 —— 但 `screenshots.json`（面板截图清单）和
本地预览都依赖它们，且发布契约检查（pack-check）只覆盖 `scripts` 里出现的路径，
这一类「README 引用但不进包」的资产一条都查不出来。

补进 `files`，`npm pack --dry-run` 确认 33 files / 577.7 kB，两张图与清单都在。

README 的「已知问题」一节补了历次审查留档表（REVIEW / ALGO-REVIEW / CODE-REVIEW / PANEL-AUDIT
四份共 2400+ 行），此前在 README 里一个字都没提。

### 修复（对外口径与实现矛盾）

README 与 `package.json` 都写着「不解析模型输出」，但 v0.3.8 新增的引用判定会读 `assistant/message`
的 `reasoning` + `text`。口径改成准确描述：六个信号的判据不读模型输出，引用判定是**不参与判据的计量读数**。

### 新增（引用判定：面板里第一个带因果含义的读数）

面板过去只有一个关于「模型听了吗」的观测量：**提示后第一个动作是什么**。2026-12-04 在真机会话上
量了一遍，这个数**证明不了因果**：

- 注入之后首动作是测量的比例 **16.7%**（12/72）；而同一会话里随便挑一个 step、首动作是测量的
  **基础概率就是 17.5%**（517/2952）。二项检验 **p = 1.000**，Wilson 95% CI [9.8%, 26.9%] 完全
  包含基础概率。换句话说，这个读数在统计上和「碰巧」无法区分。
- 16 个有注入的会话加权后基础概率 **11.0%**（9017 个 step），注入后 **4.8%**（2/42）—— 方向还是反的。
- 更麻烦的是「原样继续率」也会骗人：`before=` 与 `first=` 相同只有 8.3%，但 `before=write` 有 35 条，
  而 `first=` 永远不可能是 `write`（写入走 `fs/*-intent`，不是 `tool/call` 的名字）。排除这个词表
  错配后真实原样继续率是 **16.2%**（6/37）。

唯一能区分「因为提示」与「本来就要做」的，是模型**自己写的话**里有没有复现那条具体观察。
所以新增一路埋点：订阅宿主的 `assistant/message` 事件，把模型这条消息的 `reasoning` + `text` 与
注入原文比对。

判据窄到只认注入独有片段（`lib/text.js` 的 `injectionQuoteRatio`）：归一化（去空白标点、小写）→
取字符级 8-gram → **扣掉框架语**（`HEADER` / `RECOVERY` / `SKILL_HINT` / 每条模板与动作的原文，
且用 `{n}` 占位符原样保留，这样「改了 4 次」里的数字留在独有那一侧）→ 独有 gram 命中率 ≥5% 判引用。

选型实测（30 条真注入 vs 同一会话 2958 条对照助手消息）：

| 判据 | 注入命中 | 对照命中 | 差 | z |
|---|---|---|---|---|
| 全量 8-gram（不去框架） | 30% | 12.7% | 17.3pp | 2.81 |
| **去框架 8-gram，阈值 5%** | **13%** | **0.9%** | **12.4pp** | **6.56** |
| 字符级 LCS ≥18 | 7% | 0.5% | 6.5pp | 4.46 |

不用关键词的理由：宽口径（`plugin` / `插件` / `提醒` / `注入` / `better-debug`）命中 **97%**，但绝大多数
是模型在自言自语「插件又提醒了」这类**元评论** —— 它说明模型注意到有个插件，不说明它读了那条观察。
严格口径（只认注入独有短语）只有 **2%**（1/60）。两个数字差 95 个百分点，说明「提到了插件」和
「引用了观察」是两件完全不同的事，判据必须窄。

- [lib/text.js](lib/text.js)：新增 `injectionQuoteRatio(injected, said)` → `{total, hits, ratio, quoted}`。
  `total === 0`（注入全是框架语）时 `quoted` 是 `null` 而不是 `false`。
- [lib/index.js](lib/index.js)：`createDeliverer` 的 pending 多存 `text`（注入原文）与 `cited`；
  `session/event` 新增 `assistant/message` 分支 —— 只比同一 turn、只记第一次反应、`total === 0` 不写行，
  判定结果写新日志行 `cite session=… turn=… step=… inj=… after=… quoted=yes|no grams=命中/总数 ratio=…`。
- [lib/panel.js](lib/panel.js)：`parseLine` 认 `cite`；聚合端按**唯一 inj** 去重（日志拼接/轮转重叠时
  同一行会出现多次，按行累加会让分母涨得比注入数快）；`recent[].cited` 三态
  （`true` / `false` / `null`）；输出 `citation{judged, quoted, rate, hits, grams, ratio}`，
  `judged === 0` 时 `rate` 是 `null` 而不是 0。
- [web/index.html](web/index.html)：新增「模型真的引用了那条观察」卡（与「提示后首个动作」并排），
  最近触发表加「引用」列（三态，`—` 表示还没有可判定的助手消息）；「提示之后，模型第一个动作是什么」
  那一节补上反证据（16.7% vs 17.5%，p = 1.000），说明它只描述行为、不能当因果证据。
- 测试：`test/sim.mjs` 第 84 组 4 条（复述→yes、元评论→no、没说话→不写行、cite 行带 grams/ratio）；
  `test/panel.mjs` 第 17 组 5 条（parseLine 两种 quoted、同 inj 去重、三态、无样本 rate 为 null、
  gram 加权）；`scripts/check-panel.mjs` 补引用三态与越界断言。sim 387/387、panel 113/113。

---

### 修复（面板数据层审查：六处口径缺陷 + 一处测试污染）

按 `PANEL-AUDIT.md` 逐条修复。每一条都先在真机日志上量出「面板显示 vs 真实」的差值，再改代码，
改完用 `test/panel.mjs` 与 `test/sim.mjs` 钉住。结论：**面板的骨架是对的**（流式累加器、世代判定、
鉴权、measure 回填都经得起核对），错的是几个统计口径与一处日志污染。

- **read / grep / glob 的真转向被漏算**（最严重）。`READ_TOOLS` 只用来决定「change 行要不要记」，
  `classifyTool` 却没有对应分支，于是读文件全落进 `other`。真机 64 条 change 行里 25 条（39%）是
  read/grep/glob，全被记成「没转向」；`turned.byClass.search` 因此结构性恒 0。
  修：`classifyTool` 补 `if (READ_TOOLS.has(name)) return 'read'`，`CLASS_KEYS` / `CLASS_LABEL` /
  配色都加 `read` 桶。**老日志不用重写**——`reconcileClass()` 按行里带的工具名回溯归类。
  实测转向率不变（45/72），但 `other` 从 25 条降到 0，read 桶如实显示 25 条。
- **同一步内的注入步数恒为 0**。`steps = stepNow - pending.atStep`，而注入与第一个动作常在同一步，
  相减即 0，中位数因此永远是 0（真机 100%）。修：改按**工具调用序号**算（`atClock`），最小为 1；
  聚合端同时把 `steps=0` 排除在中位数之外（那是旧埋点，不是「0 步就到了」）。
  实测 `medianSteps` 0 → 2.5。
- **`searched` 列是一列装饰**。它写在 inject 行上，而那一行在**注入的瞬间**落盘，搜索必然还没发生，
  实测 129/129 全 false。修：挪到 outcome 行（这时已经看到第一个动作），并做三态——
  `是` / `否` / `—`（老 outcome 行没有这个字段，不能当成「没搜」）。
- **「首个动作是测量或搜索」的文案与实现不符**。`search` 恒 0、`read` 又归 other，实际只数 verify。
  修：三类都算，文案改为「首个动作就在取得新事实（测量 N · 搜索 N · 读文件 N）」。
- **turn-bars 三根条之和小于总数**。第三条用 `observed - turned.total`，而 `turned.total` 只数窗口内转向，
  于是 77.5% 的分母缺口看起来像「没转向」。修：按 `byClass` 求和后补一条差额，五根条之和恒等于 `observed`。
- **`reported` 与 `byClass` 求和不等**（ALL 口径 102 vs 95）。inject 的 `inj` 被复用时，`reported` 加的是
  该 id 的出现次数，分类桶却只 +1。修：两边都按**唯一 inj** 计。
- **测试夹具写进了生产日志**（2026-11-28）。`resolveLogFile()` 的默认分支会落到
  `~/.dsh/logs/better-debug.log`，测试没传 `logFile` 时就直接写进去了：376 行 / 31% 的日志是 fixture
  （会话名 `s1` + 18 个五字符短名，`sample` 是 `C:/work/src/one.ts` 这种）。这批行把首动作测量占比
  从 19.4% 抬到 44.1%、把 ok 率从 89.8% 压到 71.8%。
  修：`resolveLogFile()` 识别测试进程（`BETTER_DEBUG_TEST` / `NODE_ENV=test` / `--test` /
   `test/*.mjs` 路径）后**拒绝写默认路径**；面板对像测试夹具的会话名打提示（只标记、不剔除——
  剔除会让总数与历史数字对不上）。生产日志已按指纹清洗，备份在 `better-debug.log.bak-before-clean-20261203`。
- 顺带：`turn=[object Object]` 这类坏值渲染成 `—` 而不是 `0/…`；「最近触发」表补「只显示最近 40 条，共 N 条」；
  新增「无效提醒（futile）」卡与页脚「本次加载：pid · 时间 · 阈值 · 窗口 · 预算」；
  信号分布的提示文案改准（每次注入只归一个信号，各条之和**等于**触发次数，不是大于）。

- [lib/index.js](lib/index.js)：`classifyTool` 加 read 分支；`resolveLogFile` 加测试进程守卫；
  pending 加 `atClock`，`clockSteps()` 按调用序号算步数；outcome 行补 `searched=`。
- [lib/panel.js](lib/panel.js)：`CLASS_KEYS` 加 read；`reconcileClass()` 回溯归类；唯一 inj 计数；
  `searched` 三态回填；`steps=0` 不进中位数；`log.testSessions` 标记。
- [web/index.html](web/index.html)：read 桶与配色；first 卡三类合计；turn-bars 五条恒等；
  `turnCell()` 处理坏值；futile 卡；recent 条数说明；页脚加载信息；测试夹具提示。
- 测试：`test/panel.mjs` 两条 `steps === 6 - injectedAt` 改 `steps === 1`（口径变了，语义不变）；
  `test/sim.mjs` 新增 `classifyTool` 五条（read/grep/glob/ops_read_files/run_tests）与
  「`resolveLogFile` 测试守卫」三条。sim 383/383、panel 107/107。

---

### 修复（面板：C 的现场在「最热文件」列里显示成「改了 1 次」）

`blind=` 一直写在 inject 行里，面板从来不读它。那一列画的是 `worstEdits` / `worstStreak`，
两个都只看**最热的那一个文件**；而 C 判的是 `blindWrites`——**全 turn 累计写入，跨文件相加**。
于是「四个文件各改一次」在那一列是 `×1 盲×1`，C 却正确地按 4 开口：现场看起来像「改了 1 次就提醒」。

真机核对（109 条 inject 行，按每行当时的 apply 阈值重算）：28 条真实会话的 C 注入**全部**满足
`blind >= C 阈值`，其中 `blind` 分布 `{3:13, 4:14, 5:1}`；同时这 28 条的 `worstStreak < 4` 占 100%——
C 与 A 的现场确实不相交，问题只在展示层。

- [lib/panel.js](lib/panel.js)：`parseLine` 读 `blind=`，`recent` 透传 `blind`（老日志无此字段 → 0）。
- [web/index.html](web/index.html)：最热文件那一格的 `title` 同时写出两个口径
  （「最热文件本 turn 累计 N 次 · 自上次测量起连续 N 次（A 的判据）；全 turn 累计写入 N 次（C 的判据，跨文件相加）」），
  表头补一句「这一列只看最热的那一个文件」。
- 测试：`test/panel.mjs` 新增 8b 组 4 条（blind 全链路、老日志落 0、title 与表头文案在位）。

---

### 修复（跑探针脚本不算测量 —— 真机把「拿到新事实」记成了盲改）

2026-12-02 13:17 的一次真实会话：模型写完 `_probe_body.py`，紧接着执行

```
cd "…/江苏省英才计划" && "…/dependencies/python/python.exe" _probe_body.py
```

拿到了「每篇末尾有一个空的 12pt 段落，`len=0`，被算进 body」这个新事实 —— 这是标准的测量。
但命令串里一个 `measureCommands` 关键词都没有（不是 `pytest`、不是 `python -m pytest`），
于是 `isMeasurement` 判 false：**measure 行没落盘、面板「测量」列停在 `—`、`outcome` 还把这步
记成 `class=shell`**，C 的盲改计数继续往上加。

这不是孤例。白名单里全是测试运行器与类型检查器，而「写一个几秒能跑完的探针脚本、然后跑它」
恰好是 `stuck-gate` 方法论里最推荐的测量形态 —— 判据与推荐做法背道而驰。

- [lib/index.js](lib/index.js)：新增 `measureScripts` 配置（默认 `DEFAULT_MEASURE_SCRIPTS`）。
  `isMeasurement` 在白名单之外多认一条路，两道闸同时过才算：① 被执行的必须是**脚本文件**
  （带源码扩展名、紧跟在解释器后面，跳过 `-File`/`-NoProfile` 这类选项）；② 去掉扩展名后的
  词干带探针语义（`probe|diag|diagnose|verify|check|measure|bench|repro|inspect|ana|assert|test|spec`）。
  `run_code` 侧用 `codeCallArgs` 结构化取参后同一套判据，注释与字符串里提到探针文件名不算。
- 明确**不**认：`_rewrite_b.py` 这类改写脚本（不产生新事实，认了等于洗白 C）、`grep _probe_body.py`
  （读文件不是跑脚本）、`git commit -m "_probe.py"`（参数里出现文件名不等于执行它）。
- 测试：`test/sim.mjs` 第 28 组新增 13 条（真机原命令、`node probe.mjs`、`pwsh -File verify.ps1`、
  `script_path` 单独给出、三类反例、`python -c`/`python -m`/`node -e`、cfg 缺 `measureScripts` 走默认、
  `run_code` 里真调 `tools.bash` 与仅在字符串里提到探针的正反两例）。

### 修复（面板：「测量」列永不停留在注入时的快照）

面板那一格读的是 inject 行里的 `measured=`，它由 `tool/result` 结算时写进日志 —— 而 **inject 行在
开口那一刻就已经落盘了**。于是哪怕模型下一秒就测了，那一行仍然是 `—`。聚合器里 `kind === 'measure'`
分支只累加三个计数器，从不回看 `recent`。

- [lib/panel.js](lib/panel.js)：measure 分支按 `session + turn` 倒查 `recent`，把结果回写成
  `yes:<tool>:<ok|fail>`。**同 turn 内成功优先于失败** —— 后面再失败也不把已经拿到的成功降级；
  没有对应注入的孤立 measure 行不造行。
- 测试：`test/panel.mjs` 新增 8c 组 4 条（回填、失败也回填、成功不被后来的失败覆盖、孤立行不崩）。

---

## 0.3.8 — 2026-11-30

主题：**默认阈值放宽到 4，并删掉面板里一节答不出自己问题的仪表盘**。行为变化只有阈值，判据未动。

### 变更（面板：删掉「方案层闸门（F / O / P / M）」一节）

这一节把两类不可相减的量摆成了「阈值 vs 进度」：四行阈值是 `apply` 行里的**配置常量**（热重载才变），
却被 `bar()` 的 `Math.max(2, …)` 画成一条永远 2% 的色块；第五行 `无效注入累计` 是**全日志所有 session
的 futile 行数**，被画成满格，紧挨着 `M 阈值 2/1`（那是**单个 session 内**的连续无效注入数）。
标题还写着「方案层」，而 M 是元层 —— 与同一页上一节的说明自相矛盾。

- 展示层：[web/index.html](web/index.html) 删掉该节（`signal-thresholds` 未引入，页面结构回到删节前的样子），
  同时删掉 `advanced-bars` / `advanced-note` 的渲染块。
- 测试：`test/panel.mjs` 的 11f 组去掉「页面有方案层阈值与 futile 累计的位置」断言，
  七条信号那段的切片终点从 `$('advanced-bars')` 改到 `$('outcome-bars')`（否则切片会一直落到文件尾）。
- 数据层不动：`aggregate().advanced` 与 `.futile` 仍在 JSON 里（`/better-debug?raw=1` 可查），
  4b 组的解析与聚合断言照旧全绿。删的只是面板上那一块。
- 文档：`README.md` / `README.en.md` 的面板能力清单去掉「方案层阈值与 futile 累计」。

理由：这一节想让读者判断「F/O/P 开得多松、M 离触发还差几次」，但真正能回答这个的 `fired.F/O/P/M`
只存在内存、`apply` 行不写，要补上得改日志契约。既然答不出自己标题的问题，就不该占一块仪表盘。

### 变更（默认阈值：A 与 C 从 3 改成 4）

`repeatEditThreshold` 3 → **4**，`noVerifyWrites` 3 → **4**。两个都只是因为默认值太紧，判据本身没动。

- **A 为什么是 4**：3 次里有一次常是「同一处的连带改动」—— 改函数体、改调用点、补一条测试，这是一次
  完整的局部改动被拆成三个写入事件。读成盲改会让 A 在回路还通着的时候先开口。4 次才排除掉这种连带。
- **C 为什么是 4**：C 的开口点在「上膛之后又写」。3 次时上膛落在第 3 次写入，紧接着的第 4 次往往就是
  「再改一处再跑」的正常节奏，被当成盲改继续会误伤。现在 4 次上膛、第 5 次写入才开口，留给
  「改 4 处再跑一次测试」的一次性局部重构足够余地。
- 实测依据：本机 96 次触发里 C 占 50 次，而 `blind=3` 的那几次后面多数紧跟着一次测量 —— 那正是
  「改完就测」的正常样子，不该被读成「改完继续改」。
- 配置面不变：两个键仍可覆盖（范围 2–20 / 1–20），旧键 `noVerifySteps` 仍读入并记一行 warn。
- 文档与清单同步：`README.md` / `README.en.md` 的阈值表、配置示例、`apply` 行样例（`A=4 B=2 C=4`）、
  `arm … writes=4` 样例；包内 [cordis.patch.yml](cordis.patch.yml) 的注释从「默认 3、可放宽到 4」改成
  「默认 4、可放宽到 6」。

### 测试

- 379 → **382**（sim），新增 3 条。这次没有把默认值钉进用例，反而**取消**了钉死：组 81 原来靠
  「改 3 次就开口」断言转向，现在改成改 4 次，并把 `apply` 行里的 `A=4 B=2 C=4` 与「A 只开口 1 次」
  一起断言 —— 默认值再挪，这条会先红，而不是让 89 处用例悄悄换成新数字。
- 其余用例显式钉回旧口径：`apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })`
  共 89 处。它们断言的是「3 次就开口」这一形状下的行为（A/C 互斥、清账、上膛、重新武装），
  与默认值无关；钉住是为了让调参不去改 89 条断言的语义。
- `test/panel.mjs` 的端到端埋点同步：3 次写入 → 4 次写入、第 5 步注入、测量落在第 6 步，
  `steps` 期望值从 `5 - injectedAt` 改成 `6 - injectedAt`。panel 100 → **99**（少的正是被删掉的面板断言），client 16、slow 100 不变。

---

## 0.3.7 — 2026-11-30

主题：**统一「失败的测量」与「信号自我节流」的口径，并补上三处工具识别盲区**。ALGO-REVIEW D1–D15 的第一、二批，纯修复，无配置变更。

### 修复（B/F 的目标键：`//` 注释不当路径）

- **`//` 注释被当成报错路径（SIG-5，B/F 的目标键漂移）**：`errorTargetOf` 走 `matchSourceToken` 抽路径，对 `//` 前缀没有判断 —— `Error: boom\n    at // see src/a.ts:12:3` 抽出的目标是 `// see src/a.ts`（注释里的短语），同一个报错换个注释就换了目标键，B 的 episode 被拆散、F 的错误族永远堆不到 3 种指纹。修的时候发现光过滤候选不够：`absolute` 正则的根相对分支 `\.{0,2}\/` 会放行 `//context`，而它比同一段里真正的 `C:/work/src/b.js` **更靠左**（index 0 vs 10），过滤一杀就把真路径一起杀掉（实测整段返回空串）。所以两处都改：`lib/index.js:1025` 新增 `inLineComment()`（只按「同一行、token 起点之前」判注释，跨行栈帧不受影响，`://` 里的 `//` 不算注释起点）+ `lib/index.js:1044` 的 `absolute` 加 `(?!\/\/)` + 裁决循环跳过行注释候选。

### 修复（信号自我节流的一致性 · ALGO-REVIEW 第一批）

这六条都不是「算错了」，而是**节流判据与信号语义不一致**：状态被不该清的事件清掉、守卫被不该放行的事件放行、计数被不该计的信号计满。共同后果是同一个信号在真实会话里静默失能，而单元测试全绿。

- **A 把失败的测量当成「验过了」（D5/D13）**：`settled` 与 `fired.A` 的重新武装都不看 `ok` —— 「改 3 处 → 跑一次红的测试 → 再改」只响一次 A，而红线恰恰是「这批改动没被验证过」最强的证据。但也不能简单加 `ok &&` 到全流程（第一版这么改，把「失败的测试仍是有效测量」「P 反例：失败面在收缩」等 5 条既有用例打成红）：A/P 的语义是「中间**没有任何测量**」，跑一次红的测试也算测过，`streakEdits` 必须照常清。最终引入 `touched`（实际删掉几条现场，不看 ok）与 `cleared`（只在 ok 时累加）两个变量：清账看 `touched`，解除上膛看 `settled || touched`，**重新武装 A 只看 `ok`**。
- **C 被 A/B 之外的信号顺手压掉（D1）**：投递后那句 `if (signals.some((s) => s.kind !== 'C')) s.fired.C += 1` 原本是「A/B 已经说明局面，别再说一遍」的互斥实现，但 `!== 'C'` 把 F/P/O/M 也算了进去 —— 一次错误族提醒（F）就把同现场的 C 记满，之后真正盲改时 C 再也开不了口。收窄为 `kind === 'A' || kind === 'B'`。
- **`fired.O` 是个没人读的键（D10）**：O 的真实守卫是 `oscillatedSeries.announced`（push 时就地置 true），全库零读取点。留着它只让「fired 表 == 会自我节流的信号集合」这个直觉失效，且当初为它加的 `?? 0` 兜底掩盖了真正的问题（缺键时 `+= 1` 得 NaN，NaN < 1 恒为 false ⇒ 永久失声）。表里删掉 `O`，累加循环显式 `continue`，`?? 0` 兜底保留给其它动态键。
- **C 的指纹恒为空（D14）**：`fingerprintOf` 的 C 分支 `return ''`，于是面板上 C 的「本会话第 N 次」永远是空 —— 用户看到同一句话反复出现却数不到次数。改用 `blindWrites` 水位当现场标识（`C|N`），既不改判据，也让重复开口可见。
- **`quiet` 把 M 一起静音了（D15）**：`if (s.quiet) return decision` 原本在信号收集之前，用户说「直接改 / 别搜」之后整个 turn 全静音 —— 但 M 说的不是「你没验证」（那是用户已经明确拒绝的提醒），而是「同一个做法已经失败 N 次，考虑换条路」。早退点移到 M 之后、通用幂等闸之前：quiet 时仍不上膛、不发 A/B/C/F/O/P，只留 M。

### 修复（失败身份的四条出口 · ALGO-REVIEW 第二批）

这四条是同一个病灶的四个出口：**一条失败被读成「不是失败」，或者被读成一个每轮都会变的新身份**。前者让测量结算判成 `ok = true`，后者让 F/O/P 三个集合类信号永远攒不满。合起来正是第一批 D5/D13 洗白逻辑的数据源——修完第一批之后，就轮到这里。改法原则统一为 **「认不出」优于「认错」**：宁可返回 `FAILSET_OPAQUE` 让 P/O 什么都不动，也不造一个会随输出图案漂移的假身份。

- **pytest short summary 被整条吃掉（D2）**：`AGGREGATE_LINE` 里有 `^(?:FAILED|ERROR)\s+\S+::` 这一段，本意是滤掉 `FAILED tests/test_a.py::test_login - assert 500 == 200` 这类**清单行**（它只是重述上面的详细块），但 `pytest -q --tb=no` / `--tb=line` / `unittest -q` 只输出清单行、不输出详细块——于是唯一的失败证据被当成噪声丢掉，`failureSetOf` 返回空集。改成：`AGGREGATE_LINE` 不再吃这一段，新增 `TALLY_LINE` 只给 tail 判据用；`isShortSummaryLine()` 要求「TALLY 命中**且** `errorTargetOf()` 抽得出路径」才认，抽不出路径的照旧当噪声。
- **清单行与详细块重复计数（D2 的另一面）**：第一版把清单行直接并进 `items`，完整 `=== FAILURES ===` 块里同一条失败立刻变成两条（5 条既有用例当场转红：集合只含一条 / 用例名只折进指纹 / 两个连续失败 / 收缩子集）。改成独立的 `tally` 档，返回顺序 `items → loose → tally → 兜底整段哈希`——详细块在时用详细块，只有清单行时才用清单行。
- **进度行方向判反（D3）**：`PYTEST_PROGRESS` 原为 `^\S+\s+(?:[.FEsxX]+|...)\s*\[\s*\d+%\]$`，要求文件名在前——verbose 形态 `tests/test_a.py F..  [100%]` 能认，quiet 形态 `..F.  [100%]`（pytest 默认输出）认不出，于是 verbose 被跳过、quiet 落兜底整段哈希，**同一次失败五个身份**（`1db905fa34549587` / `3fac68191e50018b` / `0becd7289005a00c` / `d8049cf0b9482cb8`）。改成 `^\s*(?:\S+\s+)?(?:[.FEsxX]+|...)\s*\[\s*\d+%\]$`：路径段可选、容忍前导空白、纯点串也认。实测四种形态（verbose / quiet / 前导空白 / `[ 45%]`）现在同一个 key `7ac9d87e2204160f`。
- **兜底分支把进度仪表写进指纹（D9 的一半）**：`failureSetOf` 最后的保底是「整段文本取哈希」，而段里含 `[ 45%]` 这类仪表 ⇒ 跑到 66% 时同一条失败换身份。新增 `stripProgressDecor()`（`trimEnd()` → 以 `]` 结尾才继续 → 取最后一个 `[` → 校验 `/^\[\s*\d+\s*%\]$/` → 切掉）。**必须用 `trimEnd()` 而不是 `/\s+$/`**：后者在 4 万空格的单行上是 O(n²)，实测 2 298 ms → 2.0 ms（CPU profile 里 95.9% 的采样停在 `RegExp: \s+$`）。
- **`stripProgressDecor` 只挂在兜底分支上（D9 的另一半）**：`E       assert 500 == 200   [ 45%]` 这种诊断行走的是 `pending → settle → failureItemFingerprint` 通道，根本不进兜底——仪表照样留在指纹里（实测 `[ 45%]` / `[ 66%]` / 无仪表是三个 key）。把它移到 `failureItemFingerprint` 里、`stripPathAndLocator` 之前：所有通道共用一道闸。修后三者同 key `95272cc8df5f3370`。
- **`tailLooksFailed` 扫不到行就默认成功（D7）**：δ 的口径是「没有退出码时看尾部」，而尾部扫描用 `isAggregateLine` 跳噪声——D2 没修时 short summary 整段被跳过 ⇒ 扫不到失败行 ⇒ `return false` ⇒ 判 `ok = true` ⇒ C 被重新武装。真机上 pwsh 不写 `[exit code: N]`，128 条 exit 未知的测量里 96 条来自 pwsh，这是主路径不是边角。改成 `return hasFailureEvidence(text)`：扫不到可裁决行时不默认成功，有失败证据就判失败（最坏走 `FAILSET_OPAQUE`，让 P/O 保持原状）。

### 修复（工具参数与写入识别）

- **宿主参数是 JSON 字符串，原生测量通道全盲（P0）**：宿主的 `tool/call` 事件里 `arguments` 的类型是 `string`（`dsh-session/src/types.ts`；`dsh-tools/src/batch.ts` 原样 append，解析只发生在执行侧的 `parseArguments(raw)` 且不回写事件）。而插件过去写 `typeof data.arguments === 'object' ? data.arguments : {}` —— JSON 字符串一律落成空对象，于是 `isMeasurement` / `measureDirs` / `measureKey` 全部读不到 `command`：原生 `bash`、`pwsh` 跑的 `npm test` 从来不算测量，C 一旦上膛就只能靠 `fs/write-intent` 那条路解武装。真机日志里「原生工具 141 条测量全部漏认、PTC 侧 76 次 `run_code` 全归 `other`」正是这条。新增 `parseToolArgs()`：对象原样返回、非字符串返回 `{}`（不猜）、`JSON.parse` 成功且为对象才采用。
- **PTC 写入识别把源码文本当写入（P1）**：`run_code` 的写入判据是一条正则跑在整段 `args.code` 上，于是「读 `lib/index.js` 时源码里出现 `writeFile`」「`tools.grep({pattern:'writeFile'})`」「注释里写 `.write(`」「`console.log('appendFile 在 log writer 里')`」都被记成一次盲改 —— 纯只读 turn 也能把 C 喊起来（假 ctx 跑真 `apply` 可复现：3 次只读 `run_code` → 注入 1 次，真实写文件 0 次）。改成先 `stripCodeTrivia()`（抹掉行注释 / 块注释 / 三种字符串字面量，字符串替换为 `""` 占位避免标识符粘连），再用 `PTC_WRITE_CALL` 只认调用骨架：`tools.write|edit|apply_patch|ops_write|notebook_edit(`、`writeFile(Sync)?(`、`appendFile(Sync)?(`、`fs.write(Sync)?(`。刻意不认裸 `.write(`，否则 `stdout.write(` 也算写入。

### 修复（写入识别：原生 `edit` 完全失明）

- **只订阅 `fs/write-intent`，漏掉 `fs/edit-intent`（P0）**：宿主的原生 `edit` 工具走的是 `ctx.waterfall("fs/edit-intent", …)`（`dsh-tool-fs/lib/index.js:1523`），`apply_patch` 按 kind 分派到 `fs/edit-intent` 或 `fs/delete-intent`（`dsh-tool-fs/lib/index.js:740`），只有 `write` / `delete` 发 `fs/write-intent`。而插件过去只挂 `fs/write-intent`，于是**真机 5365 次原生 `edit` 一次都没进 A/C 计数** —— 只改不跑、只改不测的那类 session，七条信号全部沉默。现在三个 intent 都挂，共用同一个 `recordMutation()` 记账体（`s.edits` / `s.streakEdits` / `s.writeSeq` / `s.blindWrites` 一起加），`next()` 先放行再记账，策略拒绝（`next()` 抛错）不计数。
- **不做 no-op 写入判定（明确决定）**：`tool/result.meta.diffs` 事后能判「这次 diff 为空」（`dsh-tool-fs/lib/index.js:594-602` / `:1508-1515` 把 `computeHunkDiffs()` 快照进 `meta`），但真机统计 5327 次带 diffs 的写入里 no-op 只有 1 次（`write` 的 `operation:update` 318 条 no-op 0 条、`edit` 5009 条 no-op 1 条），不值得为它加一条判据；`fs/observed` 也不能当写信号（`read` 同样发）。记为边界而不是缺陷。

### 修复（工具名覆盖面：`ops_` 前缀同族漏判）

- **`ops_grep` / `ops_glob` 不算「转向」（P1）**：`READ_TOOLS` 只收了裸名 `grep` / `glob`，而本机实际在用的是带 `ops_` 前缀的同族工具。全库 294 个 session 的 `tool/call` 普查：`ops_grep` **1263 次**、`ops_glob` **155 次**，合计 1418 次真实读动作，全部落 `class = other` —— 注入之后紧接着 grep 一遍源码，在账本里记的是 `futile`（「没转向」），元闸门因此把一次有效的现场勘察读成无效注入。同时存在一个反向不一致：同样的 `ops_grep` 包进 `run_code` 里执行反而算转向（PTC 内层是独立视图）。现在 `READ_TOOLS` 收全 `read` / `ops_read_files` / `ops_inspect_local_file` / `ops_grep` / `ops_glob` / `glob` / `grep`。
- `delete` 补进 `EDIT_TOOLS`：它走 `fs/write-intent`，写入侧本来就被 intent 兜住（A/C 计数正确），分类漏它只让 `lastAction` 和面板把它显示成 `other`。

### 测试

- 345 → **379**（sim），新增 34 条断言，按缺陷类别分：A/C 互斥 2 条、PTC 解除武装 6 条、盘符根守卫 5 条、`measureKey` 读 `code` 4 条、超长单行性能 3 条、A 重新武装 3 条、QUIET 两侧 2 条（各含 7 / 9 个用例）、补丁链 B 开口 2 条、`run_code` 测量口径 4 条、失败身份归一化 7 条（含 3 条反例：用例编号 / 断言字面量 / vitest 述语里的序号必须仍是不同身份）、空集≠未知 6 条、`run_code` 管辖范围 1 组（8 个形态）、无退出码判定 2 条、宿主参数形状 5 条（JSON 字符串 / 对象 / 非测量命令 / 坏 JSON / 裸串）、PTC 写入骨架 1 组（10 个形态：4 算写 + 6 不算写）、写入 intent 三路合并 6 条（原生 `edit` / `delete` / 三种混合 / 同文件 A / `next()` 抛错不计数 / `excludePaths` 不计数）、只读工具同族 6 条（`ops_grep` / `ops_glob` / `grep` 判成转向 + `delete` 分类 + `job_output` 反例不判转向）、行注释不当路径 7 条（两条 `//` 反例 + 四条反向：V8 栈 / tsc 相对路径 / pytest 末尾 URL / 行内注释后的真路径 + 一条纯 URL 不产出目标）、`fired` 表与 O 的关系 1 条（源码形状断言：表里不再放 `O`、累加显式跳过 O、`?? 0` 兜底仍在，另配组 61 的真实 O 正例）、ALGO-REVIEW 第一批 5 条（D5 失败的测量不重新武装 A / D1 C 不被 F·P·O·M 挤掉 / D10 fired 表不含 O / D14 C 用 blindWrites 水位当指纹 / D15 quiet 时仍留 M）、ALGO-REVIEW 第二批 8 条（D2 清单行单条·两条·与详细块共存不重复计数、D3 四种进度图案同身份、D9 仪表剥离对所有通道生效 + 方括号非百分比的反例、D7 无退出码 short summary 判失败 + 全绿照常重新武装的反例）。
- 首次覆盖 PTC（`run_code`）测量路径。
- δ 的两条用例必须跑满「攒 3 次盲改 → 测量 → 再攒 3 次」才有判别力：少任何一段都看不出 C 有没有被重新武装，早期版本因为只造了 2 次编辑而假绿。

---

## 0.3.6 — 2026-11-28

主题：**把「只在特定形态下才坏」的四类缺陷补上回归测试**，并第一次让 CI 承担发布。

### 修复

- **指纹正则二次爆炸（性能 P0）**：`EXC_TYPE` 的惰性量词加 `\b` 在单条超长行上逐列回溯，40 KB 的 hex dump 单行要 2.4 s，10 万字符 18.7 s —— 每一次工具输出都付这个代价（`failureSetOf` 在同一个 turn 里被调用多次）。改成左边界 `(?<!\w.)` 加名字长度上限 64，10 万字符降到 2.0 ms，12 例判定与旧正则逐条一致。
- **pytest 进度行同样爆炸**：`PYTEST_PROGRESS` 的 `^\S.*?\s+` 改成 `^\S+\s+`（路径里不会出现空白），4 万空格单行 13.45 s → 0.4 ms。
- **盘符根洗白整盘盲改（逻辑 P0，两侧都修）**：命令里出现任何 C 盘根下的文件（连 `npm test -- C:/a.ts` 都算），`dirOf` 只能剥出 `c:`，而 `c:` 作为前缀能匹配整个 C 盘 —— 一次测量把 4 条 streakEdits 清到 1 条，C 信号在 C 盘上几乎失效。新增 `dirOfMatch()`（末段含 `.` 才按文件算、否则按目录算，误判方向取「少清一层」）+ `BARE_DRIVE` 守卫（settler 里对 `c:` 只做精确匹配）。注意 `BARE_DRIVE` 必须带 `i`：`normDir` 在 win32/darwin 折小写、linux 变体不折，写成 `/^[a-z]:$/` 会让 linux 变体守卫整条失效。
- **`measureKey` 不读 `args.code`（逻辑 P0）**：PTC 的 `run_code` 把命令写在 `code` 里，而 `measureKey` 只读 `command` / `script_path` —— `{code: npm test}` 与 `{code: cargo build}` 撞成同一个 key `run_code|`，O 把两条完全不同的验证回路当成同一条。`code` 按行 trim + 行内空白压缩（不压跨行空白，否则只差分行的两条脚本又撞 key）。
- **A 在无效测量后重复报同一现场**：`s.fired.A = 0` 原本无条件执行，而紧邻注释自述「失败的测量没带来任何新事实，重新武装等于允许同一现场再喊一遍」。改成 `if (cleared > 0 || dirs.size === 0)` —— 只有真的清掉某些路径才算新事实。端到端复现：同文件改 3 次 → 注入 A → 在无关目录跑一次失败测量 → 再注入一模一样的 A。（`decayEditsOnVerify: false` 时 `cleared` 恒 0，A 因此不再重新武装，符合语义。）
- **B 在补丁链上被完全静音**：`repairChain >= 1` 时既跳过 failEpisodes 循环，又在 splice 闸里被压掉，而 P 要 `repairChain >= patchChainThreshold`（默认 3）—— 四轮「失败→改→仍失败」在默认阈值下只剩最后一条 P，把阈值抬到 10 让 P 永不开口时则**一条注入都没有**。现在第 2 轮照常由 B 开口，第 3 轮交给 P。
- **`QUIET_PATTERN` 误静音（触发前置）**：旧版把 `先试试` / `快速试` / `别折腾` / `不用搜` 裸放进来，实测 8 条**描述性**句子全部命中（「我先试试复现一下」「我快速试一下这个假设」「不用搜索我也知道根因，但我会先跑一遍测试确认」「这个文件我直接改过了」），整个 turn 因此静音 —— 恰好违反本函数自己的注释「误静音比漏静音一次更贵」。收窄为：`不用搜(?!索)`、`直接改(?!过)`、`先试试(?:直接改|改)`、`别折腾了`，删掉「动作快慢」类描述词。7 条祈使句仍静音，9 条描述句不再静音。
- **状态先提交、投递后执行**：`injectionsThisTurn += 1` 与 `lastFireMark` 原本写在 `await deliver(...)` **之前**，投递失败时预算被白吃一格，且 `lastFireMark` 让幂等闸把后续同样局面全部静音。改成投递成功后才提交。

### 修复（算法层：失败身份的稳定性）

- **失败身份被易变读数污染（α）**：`failureItemFingerprint` 对去路径去行号后的剩余文本直接取 sha256，而其中常含耗时、端口、时间戳 —— `AssertionError: boom (took 37ms)` 与 `(took 41ms)` 是两个身份。后果同时击穿 F（错误族）、O（振荡）、P（补丁链）三个集合类信号：每轮都是「新失败」，族永远攒不满、翻转永远数不到、补丁链永远从 1 重启。新增 `normalizeVolatile()`，只归一化**可证明是读数**的形态：IPv4[:端口]、`localhost:端口`、带单位的时长（`ns|us|µs|ms|secs|seconds|mins`）、`duration_ms|duration|elapsed|took|pid|port` 后的数字、ISO 时间戳、`0x` 十六进制。裸数字一律不动 —— `case-1` / `case-2` 这类用例编号仍必须是不同身份（测试里有反例守着）。
- **「解析不出」被当成「没有失败」（β）**：`failureSetOf` 在最坏情况下返回空集，而空集同时意味着两件事：「这次确实没失败」与「我认不出这些失败」。P 的 `shrunk` 判据正是「新集合是旧集合的真子集」，于是一条 `[exit code: 1]`（没有任何可解析失败行）会被读成**大幅收敛**，补丁链由此清零。新增 `FAILSET_OPAQUE` 标记 + `hasFailureEvidence()`（退出码非 0，或跳过滤噪行后仍有 `looksLikeFailure` 的行才判定「确实有失败」）：解析不出又有失败证据时返回带标记的空集，P 与 O 见此一律**什么都不动**。
- **`run_code` 把注释和字符串当管辖目录（γ）**：`measureDirs` 过去对 `args.code` 整段做路径扫描，`import x from './src/a.ts'`、文档 URL、`const p = 'node_modules/jest/bin/jest.js'` 都会被算成「这次测量管的目录」，于是真测量 `cleared=0`、C 永远解不了武装。改成只认 `tools.<name>({ ... })` 调用里的字面量参数：`matchBrace()` 配平取参数对象、`codeCallArgs()` 抽 `command|script_path|file_path|path|workdir` 五个键；`workdir` 本身即管辖目录，其余路径键按 `workdir` 落地；`://` 一律跳过。
- **没有退出码时默认成功（δ）**：测量结算过去写 `ok = isError !== true && (exit === void 0 || exit === 0)`，宿主不给退出码（部分通道、被截断的输出）时一条红输出被记成有效测量，C 立刻重新武装。改为 `exit === 0 || (exit === void 0 && !tailLooksFailed(text))`，`tailLooksFailed()` 只看尾部三条有效行（跳过滤噪行、堆栈帧、`[exit code: …]`），`0 failed/failures/errors` 或有 `passed` 且无 fail 词时判成功。**有退出码时一律以退出码为准** —— 真机 388 条无退出码测量里 128 条，其中 pwsh 的 95 条确实是成功，宽口径会把它们全打成失败。

### 变更

- **CI 承担发布**：`.github/workflows/ci.yml` 新增 `v*` tag 触发与 `publish` job —— tag 与 `package.json` 版本不一致直接 `::error::` 失败；发布前在**解包后的 tarball 内**再跑 `test/sim.mjs` / `test/panel.mjs` / `test/client.mjs`（克隆仓库里 `test/` 一定在，所以包内自测是唯一能发现 `files` 白名单漏项的方式）；`npm publish --provenance`（需 `id-token: write`）。
- `judge-health` 的**全 SKIP 不再算健康**：全部判据都 SKIP 时 exit 1（过去走 exit 0，而它被 `test:unit` 用 `&&` 串在最后，等于把「没测」记成「测过了」）。部分 SKIP 仍 exit 0。
- 文档对齐代码：apply 示例 `C=2` → `C=3`（`noVerifyWrites` 默认 3）、用例数 298 → 345、删除「归一化数字」这一过时说法（0.3.3 起保留裸数字；0.3.6 起另行归一化**读数**，见上文 α）。

### 测试

- 298 → **345**（sim），新增 47 条断言，按缺陷类别分：A/C 互斥 2 条、PTC 解除武装 6 条、盘符根守卫 5 条、`measureKey` 读 `code` 4 条、超长单行性能 3 条、A 重新武装 3 条、QUIET 两侧 2 条（各含 7 / 9 个用例）、补丁链 B 开口 2 条、`run_code` 测量口径 4 条、失败身份归一化 7 条（含 3 条反例：用例编号 / 断言字面量 / vitest 述语里的序号必须仍是不同身份）、空集≠未知 6 条、`run_code` 管辖范围 1 组（8 个形态）、无退出码判定 2 条。
- 首次覆盖 PTC（`run_code`）测量路径。
- δ 的两条用例必须跑满「攒 3 次盲改 → 测量 → 再攒 3 次」才有判别力：少任何一段都看不出 C 有没有被重新武装，早期版本因为只造了 2 次编辑而假绿。


---


## 0.3.5 — 2026-11-27

### 变更

- **C 从「数步数」改成「数盲改次数」**：配置键 `noVerifySteps` → `noVerifyWrites`，默认 2 步 → 3 次。旧口径把「读三个文件」也算成盲改，而读文件本来不该被催。
- **路径方言归一**：Git Bash / MSYS 的 `/c/work/...`、WSL 的 `/mnt/c/work/...` 与 `C:/work/...` 现在归一成同一个目录，跨方言的测量能清掉对应的盲改计数。
- **日志轮转**：新增 `logMaxBytes`（默认 2 MiB，范围 64 KiB–64 MiB）与 `logKeep`（默认 2，范围 1–9）。过去日志只增不减，长期使用会无界增长。

### 修复

- **面板鉴权（安全）**：`/better-debug/api` 走 prefix 路由时**没有经过宿主的准入闸**。本机 dsh web 经 `@linxin666/dsh-remote-web-ui` relay 暴露到公网后，`https://<instance>.dsh-market.com/` 返回 401，而同 origin 的 `/better-debug/api` 返回 200 —— 泄漏真实会话 id、工具报错原文与日志绝对路径。新增 `createRequestGate(ctx)`（每次请求才查 `ctx.get(connection)`，注册时缓存会永久拿到 `undefined` 并静默退化成恒放行），判据完全交给宿主的 `connection.requestRejection(req)`；另加 CSP（收到最紧）与 `nosniff`。

### 测试

- 98 → **298**：补齐面板解析、鉴权闸、日志轮转、路径方言四块。

---

## 0.3.4 — 2026-11-25

### 修复

第三轮深审，五处解析缺陷，核心是**「诊断行必须先分类再进集合」**。补丁式加正则会把同一行在不同层判成不同东西：目标层认得（因为正则写在 `errorTargetOf` 里）、身份层不认得（`failureItemFingerprint` 走的是另一条分支），于是「同一个错」被算成「换了个错」。

### 测试

- 89 → **98**（0.3.3 上 89/98）。

---

## 0.3.3 — 2026-11-25

### 修复

第二轮深审，四处缺陷：

- **失败身份把源位置当语义**：`failureItemFingerprint` 原先对整行取指纹并保留全部数字，`src/a.ts(12,9)` 与 `(13,9)` 成两个不同失败 —— 编辑一行就看似换了个错。改成结构化：先定位路径、只在位置紧跟路径时切掉位置（tsc `(12,9)`、go/rust `:12:29`、Python `", line 10, in test_case"`、jest `: line 12`），剩余消息取指纹。**消息里的数字一律保留** —— 0.3.0/0.3.1 的全量数字归一化把这条路走反了（`case-1/2/3` 归一后成同一条）。
- **Python 栈帧顶替异常消息**：`failureSetOf` 只排除 JS 的 `^at\s`，于是 `File "...test_a.py", line 10, in test_case` 进集合、`AssertionError: case-one` 反被「有路径行就只用路径行」丢掉 —— 两个不同断言只要共用栈帧就成了同一条失败。新增 `isFrameLine()` 覆盖 JS / Python / pytest / Rust / 源码片段五形态，栈帧**只贡献目标、不进条目集合**，紧跟栈帧的原始缩进回显行跳过。
- **O 比整集合相等**：改成存最近 4 次失败集合，当前集合与其中任一次有**条目交集**即算复发。原来 `{A}→{A,B}→{A,C}→{A,D}` 十轮零注入；`{A}→{B}` 仍不算，无写入的纯测量变化也不算。
- **通用幂等闸漏掉「同一失败又失败一次」**：闸只比 `writeSeq` / `errorSeq`，而「`npm test` 又失败一次」两者都不动。新增单调 `failSeq`，`lastFireMark` 与提前返回改比三项。

### 测试

- 79 → **89**（0.3.2 上 82/89）。

---

## 0.3.2 — 2026-11-25

### 修复

深审六处状态机缺陷：

- **M 被幂等闸吞掉**：M 上移到通用幂等闸**之前** —— futile 增长期正是「什么都没变」的时候，幂等闸会把 M 挡在门外。
- **失败测量无人接管**：新增 `fresh().failEpisodes`（`isError: false` 的测量失败从不进 `s.errors`，P 的 unchanged 清链后没人接手，同一个失败一字未变能重复八轮零注入）。记账放 `settleMeasure` 不放 `tool/result`；B 的搜索免疫改成计数基线 `searchBaseline`。
- **P 说错事实**：`unchanged` 改成清链而不是暂停（`A→A→B→C` 曾被说成「连续 3 轮」）；`movedSite` 改成比本 turn 见过的所有目标（`A→B→A→B` 曾每轮当换现场清零）。
- **O 被无关 warning 绕过**：改用失败条目集合身份 `failureSetKey`（整段输出指纹会被无关 warning 改写），新增 `failureItemFingerprint`。

### 测试

- 73 → **79**。

---

## 0.3.1 — 2026-11-25

### 修复

**P / O / F 三条判据在健康路径上误报**，加 `errorTargetOf` 只认 V8 一种方言：

- **P 只看写入序号、不看失败是否同一个**：收敛中的 lint 清扫（10→9→8→7）、同一错一字未变、逐个修独立文件，三种健康形状全中招。改比「失败条目集合」（目标|指纹）：严格变小＝收敛、一字未变＝没推动、换文件＝换现场，后两者不计数（宁可漏判）。
- **`errorTargetOf` 只认 V8 栈与带引号绝对路径**：tsc / cargo / pytest / go / mypy 的相对路径全返回空串，四个无关项目被 F 报成「同一目标 4 种报错」。改成「绝对路径 / `./` + 源码扩展名白名单」两段式，`stripLocators` 统一剥 `::测试名`、`(12,9)`、`:12:29`、尾部裸冒号，分隔符同时认 `/` 与 `\`；抽不出目标不建族。
- **O 的静音记在全局 `s.fired.O` 上**：任何新回路首次 ok 都解除，step 12/13 的文案逐字相同。改记在 `series.announced`。
- **F 的搜索免疫比族的 `firstClock`**：一次搜索终生免责。改比 `lastNewClock`。

### 测试

- 65 → **73**（0.3.0 上 66/73）。

---

## 0.3.0 — 2026-11-25

### 新增

**方案层三个信号与元闸门，七信号成型。** A/B/C 只看「动作在重复」，盲区是**每一步都合规、整条路是死的**。

- **F（错误族）**：按 `工具|目标` 聚族，**故意不带指纹** —— 同一文件四种不同报错才说明方向错了。族内不同指纹 ≥ 3 且总数 ≥ 4 才开口。
- **O（振荡，实验性）**：判据是近期失败指纹 FIFO（容量 4）的集合，不是「颜色变了」。挂在 `measureSeries` 每个 key 上而非 turn 级 —— 全局计数会把健康的 TDD（每轮换失败用例）算成来回推。
- **P（补丁链，实验性）**：失败后有新写入才算一轮，连续 3 轮才开口。
- **M（元闸门）**：注入后窗口内既无测量也无搜索 → `futile + 1`，累计 2 次开口。独立路径、不占 `maxInjectsPerTurn`、每 turn 一次、文案独立（不复用普通模板，否则会被读成第四条普通提醒）。

### 设计决定

- **O 不按 ok 重新武装**：振荡里每隔一次就是 ok，按 ok 归零等于每次翻转都重说一遍（实测一个 turn 连发三条 O）。只在 flips 清零时重新武装。
- 未实现规格可选项 `flip` / `chain` 日志行（无面板消费者）。

### 测试

- 46 → **65**（panel 48 → 62）。

---

## 0.2.6 — 2026-11-21

### 修复

- 面板在**亮色模式下仍然是黑的**：主题变量缺失，纯前端问题。

---

## 0.2.5 — 2026-11-14

### 修复

- **测试用固定 sleep 等日志落盘，慢盘上必然红**（CI run 43592444353：`FAIL 埋点：测量结果行写出 ok/exit/cleared（失败也是测量）— no measure line`，38/40）。正确的假设是「不是埋点坏了，是读早了」—— 插件用 `void record(...)` 刻意不 await，「写完了没有」在测试里永远是竞态。改成轮询等待。

---

## 0.2.4 — 2026-11-14

### 修复

- **断言自己沾了本机平台**：0.2.2 的断言把 `CASE_INSENSITIVE` 折叠结果写死，真机 Ubuntu 上 sim 三格全红（44/46）。正确的假设是「断言测的是『Windows 上通过』，不是『路径被正确识别』」。根因是 `test:posix` 只换 `node:path` 不伪造 `process.platform`，posix 轮里 `CASE_INSENSITIVE` 仍为 true，那条分支永不执行 —— 本机全绿、CI 全红。新增 `test/linux/register.mjs` 用 `defineProperty` 覆盖 `process.platform` getter（不碰 path 模块），两轴分开。

---

## 0.2.3 — 2026-11-14

### 修复

- **面板横幅按「这一代」判**：过去红条长期显示「插件当前被关闭」而页面实测 200 —— `aggregate()` 对整份日志累加 `disabled` / `skill-failed` / `panel-failed`，index.html 用全量数判红，11-07 的 4 条历史 `panel register failed` 永久染红。改为 `aggregate` 维护世代计数 `current`（遇 `apply` 或 `disabled` 行重置），横幅只读 `log.current`，历史数写页脚；无 `current` 的老 API 退回全量口径并明说可能误报。
- API 版本 2 → 3。

---

## 0.2.2 — 2026-11-14

### 修复

两个「本机看不到」的误报/漏报（过拟合审计挖出）：

- **ESM 栈的目标塌缩**：真实栈是 `file:///C:/Users/.../a.mjs:12:29`，路径正则先撞 scheme 里的 `e:` → `errorTargetOf` 返回 `"e:///c"`，三个不同文件塌成一个 episode；且路径里每个数字被归一成 `<n>`，`a1.js` 与 `a2.js`、`proj1/` 与 `proj2/` 也塌。新增 `stripFileUrl()` 先剥 URL 头；归一化只剥末尾 `(:\d+)+$`。
- **`measureDirs` 把 `cd <dir>` 当文件取父目录**：`cd /home/u/projB && npm test` 被剥成 `/hom…`，A 漏报。

---

## 0.2.1 — 2026-11-14

### 修复

- **版本范围写在没人读的位置**：`engines.dsh` 原本嵌在 `dsh.engines.dsh` 里，而宿主 `dsh-app-boot` 的 `unmetRequirements()` 读 `fields.engines.dsh`、市场 `dshmarket/lib/verify.js:252` 读 `manifest.engines?.dsh` —— 嵌套写法恒 `undefined`，恒被视为满足，旧宿主既不拦也不提示。实测：顶层 `engines.dsh = ">=9.0.0"` 被拦，嵌套不拦。改为顶层写法（与 `dsh-file-explorer-kit`、`dsh-workspace-kit` 一致）。

### 测试

- 37 → **40**。

---

## 0.2.0 — 2026-11-14

### 变更（语义修正 —— v0.1 的验收面在说谎）

- **A** 从「累计编辑」改成「同一文件连续盲改」：一次测量到达就清零，`decayEditsOnVerify: false` 可回滚。
- **B** 从「全局错误计数」改成「错误 episode」：key = `工具|目标|指纹`，某个 episode 之后搜过才免发，不再因为搜了无关问题就永久闭麦。
- **C** 从「步数闹钟」改成「下一次写入前的闸门」：N 步没测量只上膛不提醒，准备再写时才开口 —— 阅读不该被打断。
- **工具的「发起」不再等于「测量完成」**：`fs/write-intent` / `tool/call` 只记账，`tool/result` 回来才结算并记 exitCode / 类别 / 关联目录。**失败的测试仍算有效测量**。
- `ops_bash` 按命令判，不再一律当验证：`ls` / `cat` 不清零，`npm test` / `pytest` / `lsp_diagnostics` 才清，且只清它实际作用到的目录。
- 每个卡住 episode **提醒一次**（不是每信号每 turn 一次），有效测量后重新武装，配 `maxInjectsPerTurn` 每轮预算。
- `present` **成功返回**才进交付休眠（发起即休眠会让失败的 present 也关闸）。
- 生成物 / 锁文件 / 日志默认排除。

### 修复（可移植性 —— 新用户从市场装完就该能用）

- **`node:path.isAbsolute` 是平台相关的**：Linux/macOS 上所有 `C:/...` 写入被静默丢弃，A/C 完全失效。改用自有 `isAbsPath()` 同时认两种方言，并加 `test:posix` 一轮。
- **默认 `logFile: ""` 不落盘**：装完面板四张卡全 0，像插件没工作。默认改落 `$DSH_HOME/logs/better-debug.log`，支持 `~/`，写不进只 warn 一次并说明代价。
- **静态 `inject: ['skills']` 会让插件永不启动**：宿主缺该服务时 `Fiber._refresh()` 直接不执行 `apply()` —— 无报错、无日志、面板里看着装好了。改成 `inject = []` + `ctx.inject` 动态订阅；client 侧同理（且 client 必须 `inject: ['slots']`，动态 facade 取属性即抛）。
- **面板路由重复抛 `duplicate prefix route`**：热重载时靠 `Symbol.for` 槽位先摘旧路由自愈。
- **`.gitattributes` 强制 LF**（tag 打在 `f1e8b77`）：GitHub Actions Windows runner 的 `core.autocrlf=true` 会 checkout 出 CRLF，而市场 `dshmarket/lib/hot.js` 的 `scanPatch()` 用 `#.*$` 剥注释匹配不到行尾 `\r` → patch 被判「含 config 或表达式行」→ 拒绝热挂载。验证：无 `.gitattributes` 新克隆 CRLF=52；加后 CRLF=0、37/37 passed。这条**不只影响 CI，所有 Windows clone 后 `npm pack` 发出去都会坏**。

### 修复（同批，tag 之后补的三个）

- `test/posix/register.mjs` 具名导入 `registerHooks` 在 node 20 上加载期 SyntaxError，`typeof` 回退分支没有执行机会 → 改 `import * as nodeModule` 再解构。
- 默认日志文件名 `${name}.log` = `dsh-better-debug.log` 与全部文档写的 `better-debug.log` 不一致，测试因 `endsWith` 后缀匹配一直绿 → 新增 `DEFAULT_LOG_NAME`。
- `DSH_HOME` 是相对路径时日志落到进程 cwd → `resolveLogFile` 里对 home 做 `resolve()`。

---

## 0.1.2 — 2026-11-14

### 变更

- A 改为**连续**盲改计数（此前是累计编辑数）。
- 新增**交付态休眠**：`present` 成功后闸门静音，下一次写入唤醒。
- 安装文档脱离 `local-pkgs`（改走市场 / 手动 link）。

---

## 0.1.1 — 2026-11-07

### 新增

- 只读**增益面板**与 outcome 埋点。

### 变更

- 去掉 token 折算 —— 那需要假设「本来会失败」，属编数。面板上每个数字都必须能从日志逐行数出来。

---

## 0.1.0 — 2026-11-07

### 新增

- 初版：把「卡住闸门」代码化，A / B / C 三信号 + 行为证据判定，不调 LLM、不改 agent loop、不解析模型输出。

---

## 更早

- `0.0.0-stage`（npm 上的占位版本，无对应 tag，无功能）。
