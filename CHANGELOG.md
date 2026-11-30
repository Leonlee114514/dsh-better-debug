# 变更记录

本文件记录 **dsh-better-debug** 的每一次已发布变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

> **关于 0.3.5 之前的部分**：本文件从 0.3.6 起才存在，更早的版本由 git 历史回补（20 个 commit / 16 个 tag）。回补时只记录**用户可观察的行为变化**与**根因**，不记录内部重构；每条根因都来自当时 commit message 的实测记录，不是事后追述。

版本节奏提醒：0.3.0 → 0.3.5 在两天内连发 6 个版本，全部是深审挖出的缺陷。0.x 阶段的次版本号可能包含行为改变，升级前请看一眼对应小节。

---

## [未发布]

暂无。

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
