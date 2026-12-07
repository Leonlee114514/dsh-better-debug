# 算法层深度审查 · dsh-better-debug v0.3.6（工作区版）

审查对象：`lib/index.js` **3288 行**（判定主体，工作区当前版本）、`lib/text.js` 148 行（文案模板）、`lib/panel.js` 855 行（仅涉及其中的信号计数）。
审查口径：只审「**判定算法与目标功能是否一致**」，不审工程实现 / UI / 文档 / 打包。
取证方式：全部结论来自对 `agent/pre-step` 的**端到端驱动**（白盒 ctx：`on` / `emitPlain` / `emitWaterfall` / `inject` / `logger`，真实事件序列 `turn/start → tool/call → tool/result → agent/pre-step`），不是纯静态阅读。静态 grep 只用于确认「某个字段有没有读取点」。
基线：HEAD `353cd46`（tag `v0.3.6`，`lib/index.js` 3205 行）；工作区 `lib/index.js` 3288 行（用户已提交一批取参修复，见 §1 历史项 H1）。`npm run test:unit` 全绿：sim **351/351**、panel **100/100**、client **16/16**、slow **101/101**、judge-health 四项 PASS（C 占比 25.0% ≤ 35%、arm 清掉率 80.0% ≥ 60%、C 命中率 60.0% ≥ 25%、C futile 率 20.0% ≤ 30%）。
已排除：`KNOWN-ISSUES.md` 现有条目（SIG-1..SIG-9 / VAL-1..4 / TUNE-1..3）与 `CODE-REVIEW.md` 三轮已关闭条目。本文 15 条均为**未登记**的新问题；`grep "fired.C" / "永久静音" / "健康 TDD" / "交集"` 在 `KNOWN-ISSUES.md` 中命中数为 0/0/0/0。

---

## 0. 先钉住「目标功能是什么」

插件立身之本是三句话（README 与 `lib/text.js:50` 一致）：

1. **不调 LLM、不改 agent loop、不解析模型输出**；只在 `agent/pre-step` 往 `messages` 尾部追加一条 `role:'user'` 的观察消息，**从不 reject**。
2. 输出**只是观察，不是结论**：`lib/text.js:50` `const HEADER = '[better-debug] 观察到的重复动作（只是观察，不是结论）：'`。
3. 七条信号的语义必须与文案**严格同向**——说了「同一组验证在翻转」，就真的必须是在翻转；说了「同一个操作重复报错」，就必须是同一个操作。

于是算法层只有一条主干链，任何一环失准，下游全部被污染：

```
原始事件
  → eventViewOf 归一（tool/ptc-dispatch-start|ptc-dispatch → tool/call|tool/result）
  → 工具分类（classifyTool / isMeasurement / measureDirs）
  → 记账（edits / streakEdits / blindWrites / errors / failEpisodes / measureSeries）
  → 身份（errorFingerprint / failureSetOf / failureItemFingerprint / failureSetKey / measureKey）
  → 判据（A / B / C / F / O / P / M 各自的阈值与守卫）
  → 互斥与预算（maxInjectsPerTurn）→ 通用幂等闸（lastFireMark）→ 投递（deliver）
  → 重新武装（createMeasureSettler）
```

本文 15 条缺陷全部落在 **身份** 与 **重新武装** 两段——恰好是「一条判据是否在判它自称在判的那个东西」的唯一支点。

七条信号的文案原文（`lib/text.js:23-29`）：

| 信号 | 文案 |
|---|---|
| A | `同一个文件累计改了 {n} 次，中间没有任何测量。` |
| B | `同一个操作重复报错 {n} 次，没有新事实进来。` |
| C | `自上次测量以来已经改了 {n} 处，中间没有跑过任何验证。` |
| F | `同一个目标上已经连续出现 {n} 种不同报错，共 {m} 次。` |
| O | `同一组验证的结果已经在通过和不通过之间翻转了 {n} 次，每次翻转之间都有修改。` |
| P/M | 见 `lib/text.js` 对应分支 |

---

## 1. 缺陷总表（按对目标功能的破坏力排序）

| # | 位置（工作区 3288 行） | 一句话 | 后果 | 复现 |
|---|---|---|---|---|
| **D1** | `lib/index.js:3273` | 任何非 C 信号开口都顺手把 C 永久静音 | 说过一句 B 之后，盲改到天荒地老也不再提醒 | 端到端 |
| **D2** | `lib/index.js:1354` `AGGREGATE_LINE` 第 4 段 | `^(?:FAILED\|ERROR)\s+\S+::` 把 pytest 的失败清单当聚合行丢掉 | short summary（`--tb=no` / `-q`）形态失败集合恒空 | 端到端 |
| **D3** | `lib/index.js:1408` `PYTEST_PROGRESS` | `^\S+` 要求文件名在前 | verbose 形态全丢（opaque）、quiet 形态造一条随点位移的假条目 | 端到端 |
| **D4** | `lib/index.js:918` `measureKey` | 丢 workdir、丢 `pattern`，verify 类退化成常量 `"run_tests\|"` | 不同项目 / 不同用例共用同一条 O 回路 | 端到端 |
| **D5** | `lib/index.js:1989` + `:2056` | `dirs.size===0` 时无条件清 streak + `fired.A=0`，不看 ok | 一次**失败**的裸 `npm test` 也把 A 重新武装 | 端到端 |
| **D6** | `lib/index.js:2219` / `:2228` | `movedSite` 把「错误搬到新目标」当成「换了现场」清零 | P 在「多文件逐个修」里第一遍全哑 | 端到端 |
| **D7** | `lib/index.js:1486` + `:2812` | `tailLooksFailed` 扫不到有效行就 `return false` → 判 ok | 无 exit code 的失败测量被读成「验证过了」，盲改计数被洗 | 端到端 |
| **D8** | `lib/index.js:939` `errorFingerprint` | 栈深度敏感 + 正反斜杠不对称 + 6 行窗口截断 | 同一错误多包一层 wrapper 就换身份 | 端到端 |
| **D9** | `lib/index.js:1682` loose 分支 | 无路径失败行的条目 = **整段哈希**（含进度行 / 上下文回显） | 同一次失败换个进度点图案就换身份 | 端到端 |
| **D10** | `lib/index.js:3203-3209` | O 的实际守卫是 `series.announced`，`fired.O` 只写不读 | 死字段；面板 `bySignal` 的 O 计数与「是否开口」无关 | 静态确认 |
| **D11** | — | **工作区已修**：`run_code` 写入判定改走调用骨架 | 旧版 `process.stdout.write(` / 注释即触发 C | 已修 |
| **D12** | `lib/index.js:1644` + `:1745-1750` + `:174` | 用例名不进身份，条目跨轮稳定 → **全历史**交集恒非空 | 健康 TDD 在 O 上必然误报（只需 4 次交替） | 端到端 |
| **D13** | `lib/index.js:1988-2046` | 失败测量也清 `streakEdits` / `blindWrites` / `fired.A` | 「相关但失败」的测量比「无关」的测量洗得更狠 | 端到端 |
| **D14** | `lib/index.js:2974` `fingerprintOf(C) === ''` | `seenTimes` / `commitSeen` 跳过空 key | C 的「（本会话第 N 次）」永远不出现 | 静态确认 |
| **D15** | `lib/index.js:3028` vs `:3049` / `:38` | `if (s.quiet) return decision` 在 M 判定之前 | 用户说「先试试改」之后连元闸门 M 也被关掉 | 静态确认 |

> **H1（历史项，已修，仅作背景）**：HEAD 版 `lib/index.js:2597` 的 `typeof data.arguments === 'object' ? data.arguments : {}` 使**每一条原生工具调用都拿到空对象**——宿主 `tool/call` 的 `arguments` 是 JSON **字符串**（`dsh-session/src/types.ts`；`dsh-tools/src/batch.ts:247` 原样 append，`JSON.parse` 只在执行侧 `batch.ts:98` 且不回写事件）。后果：`isMeasurement` 读不到 `command` 恒判非测量，真机 95 330 条 `tool/call` 里原生 `bash` / `pwsh` **一条 measure 行都没产出过**。工作区新增 `lib/index.js:766 parseToolArgs` 已修（对象原样、非字符串返回 `{}`、`JSON.parse` 成功才采用）。已用 HEAD 副本对照确认：`isMeasurement('ops_bash', headArgs(JSON字符串), cfg) === false`，传对象则 `true`。

---

## 2. 逐条展开

### D1（最严重）任何非 C 信号开口，都把 C 永久静音

**位置**：`lib/index.js:3273`
```js
// A/B 已经说明了局面；同一句话再补一句「改完没测量」只是换个说法。
if (signals.some((signal) => signal.kind !== 'C')) s.fired.C += 1
```

C 的守卫在 `lib/index.js:3174`：
```js
s.fired.C < 1 && !signals.some((s) => s.kind === 'A' || s.kind === 'B')
  && s.blindWrites >= cfg.noVerifyWrites
```

注意守卫**自己**已经用 `signals.some(...)` 排除了同一步的 A/B，所以 D1 的伤害来自「**此前某一步/某一轮已经投递过** A/B/F/P/O」——那一次投递把 `fired.C` 顶到 1。而 `s.fired.C` 只有三处归零：

| 位置 | 条件 |
|---|---|
| `lib/index.js:2064` | `if (ok && settled) s.fired.C = 0` —— 需要**成功测量**且**真清掉了写入** |
| `lib/index.js:2779` | 搜索之后 `fired.A/B/C/F = 0` |
| `turn/start` 的 `fresh()` | 重建整个 state |

**实测**（`probe-e2e.mjs`，`noVerifyWrites:3`、`repeatErrorThreshold:2`、其余阈值 99）：

```
=== 对照组：没有 B 干扰 ===
  step1  改 a.ts
  step2  改 b.ts
  step3  改 c.ts
  step4  ⇒ 注入 C「自上次测量以来已经改了 3 处，中间没有跑过任何验证。」

=== 实验组：先让 B 开口 ===
  step1  tsc --noEmit（同一 TS2322 报错）
  step2  tsc --noEmit（同一 TS2322 报错）
  step3  ⇒ 注入 B「同一个操作重复报错 2 次，没有新事实进来。」
  step4  改 a.ts
  step5  改 b.ts
  step6  改 c.ts        ← blindWrites = 3，够阈值
  step7  改 d.ts
  step8  改 e.ts
  step9  改 f.ts        ← blindWrites 累到 6
  step4..step9 全程零注入
```

再补一次「B 之后跑一次成功测量」仍然全哑：失败测量清不掉 `settled`（`cleared === 0` 且 `dirs.size > 0`），`fired.C` 依旧是 1。

**为什么这是设计错误而不是调参问题**：注释的语义是「A/B 已经说明了局面」——即 A/B 与 C 在描述**同一处**打转。但实现写的是「任何非 C 信号」，其中 F/P/O 描述的是别的目标、别的层面。更根本的是：C 的「已经说过了」这个事实，其**唯一有效解除条件**是「`blindWrites` 归零」，而代码用一个**无关的布尔**（别人说过话）来置位，且没有任何路径把两者重新对齐。

**修复方向**（二选一）：
1. 最小改动：把 `:3273` 收窄成 `if (signals.some((s) => s.kind === 'A' || s.kind === 'B')) s.fired.C += 1`，让实现与注释一致（A/B 场景仍是永久静音，属于同一根因的下一次报）。
2. 正解：`fired.C` 不该由「谁开过口」驱动，而是直接绑定 `blindWrites` 的归零点——把守卫改成「自上次 C 投递以来，`blindWrites` 是否重新从 0 涨到阈值」，即把 `fired.C` 变成 `s.cFiredAtBlindWrites` 这类水位标记，`settler` 清 `blindWrites` 时一并清 `fired.C`。

---

### D2 pytest 的失败清单整条被聚合行规则吃掉（限 short summary 形态）

**位置**：`lib/index.js:1354` `AGGREGATE_LINE` 第 4 段 `^(?:FAILED|ERROR)\s+\S+::`

`failureSetOf` 主循环（`lib/index.js:1585` 起）对每一行先跑 `isAggregateLine(line)`，命中即 `continue`。于是这一行：
```
FAILED tests/test_a.py::test_login - AssertionError: expected 3 to be 4
```
整行被丢弃。而 `errorTargetOf` 能从同一行抽出 `tests/test_a.py`（四种进度图案都实测过）——**解析能力存在，只是这一行在进入解析前就被过滤了**。

**实测边界（重要，别把它写成「pytest 全瞎」）**：

| 输入形态 | size | opaque | 说明 |
|---|---|---|---|
| 单行 `FAILED …::test_login - AssertionError: 3 != 4` + `[exit code: 1]` | 0 | true | 整条丢 |
| 同上 + `1 failed in 0.11s` | 0 | true | 汇总行也被聚合规则吃掉，无兜底材料 |
| 完整 `=== FAILURES ===` 块（`--tb=short` 常用） | **3** | false | key `9dfcdb3eb1835c4b`，正常 |
| 单条诊断行 `src/a.ts(3,1): error TS2322: …` + exit 1 | 1 | false | key `b003dc9b9587e5b5`，正常 |

完整块那组（`probe-v6.mjs`）的 items 是 `tests/test_a.py|16b0fd395786f0b0` / `tests/test_a.py|97a050aa359ba808` / `tests/test_a.py|8ca075ad7bb86e6e`。所以 **D2 的适用范围是「short summary 形态」**：`pytest -q --tb=no`、`--tb=line`、`unittest -q`、以及任何把失败压成一行清单的 runner。

**连带效果**：`tailLooksFailed` 也寄生于 `isAggregateLine`（见 D7），所以这一条同时是「失败被读成成功」的上游。

**修复方向**：`^(?:FAILED|ERROR)\s+\S+::` 只应匹配**纯计数**行（如 `FAILED tests/ - 2 failed`），不应匹配带 `- <message>` 的条目行；或者把这条 alternation 从 `AGGREGATE_LINE` 挪到一个只给 `tailLooksFailed` 用的 `TALLY_LINE`，不让它参与 `failureSetOf` 的条目收集。

---

### D3 `PYTEST_PROGRESS` 的方向错误，导致两种相反的失明

**位置**：`lib/index.js:1408`
```js
const PYTEST_PROGRESS = /^\S+\s+(?:[.FEsxX]+|PASSED|FAILED|SKIPPED|XFAIL|XPASS|ERROR)\s*\[\s*\d+%\]$/
```

`^\S+` 要求**文件名在前**。于是 pytest 的两种真实形态走向完全相反的故障：

| 形态 | 示例行 | 是否被认出 | 结果 |
|---|---|---|---|
| verbose（真机默认） | `tests/test_a.py F..  [100%]` | ✅ 被跳过 | `FAILED …::` 行也被 D2 吃掉 → 集合空 → `opaque=true`（**全丢**） |
| quiet（`-q` / 点开头） | `..F.   [100%]` | ❌ 认不出 | 落进兜底分支 → 整段哈希成**一条假条目** |

quiet 形态实测（`probe-v7.mjs`，同一份 body：`FAILED tests/test_a.py::test_login - AssertionError: 3 != 4` + `1 failed in 0.11s` + `[exit code: 1]`，只换进度图案）：

| 进度行 | size | failureSetKey | item |
|---|---|---|---|
| `tests/test_a.py F..  [100%]`（verbose） | 0 | — | `opaque=true` |
| `..F.   [100%]` | 1 | `1db905fa34549587` | `tests/test_a.py\|452cc07dcdfc6264` |
| `.F..   [100%]` | 1 | `3fac68191e50018b` | `tests/test_a.py\|8a384292303dab57` |
| `F...   [100%]` | 1 | `0becd7289005a00c` | `tests/test_a.py\|4b9cbde09e975a02` |
| `FF     [100%]` | 1 | `d8049cf0b9482cb8` | `tests/test_a.py\|bc09f25269bbdcbc` |
| 无进度行 | 0 | — | `opaque=true` |

**一次失败，五个身份**：`F` 的位置一变，`failureSetKey` 就换。这直接摧毁 O 的「旧失败回来了」判据，也让 P 的 `shrunk` / `unchanged` 判定在噪声上抖动。

**修复方向**：`PYTEST_PROGRESS` 应该是「**行内任意位置**出现 `[ 45%]` 且没有其它语义」的判据，而不是要求文件名打头。例如去掉 `^\S+` 锚点、容忍前导空白与纯点串：`/^\s*(?:\S+\s+)?(?:[.FEsxX]+|PASSED|FAILED|SKIPPED|XFAIL|XPASS|ERROR)\s*\[\s*\d+%\]\s*$/`（注意 §5 里记的惰性量词性能坑）。

---

### D4 `measureKey` 对 verify 类工具退化成常量，且丢掉 workdir

**位置**：`lib/index.js:918`
```js
const raw = args?.command ?? args?.script_path ?? args?.code ?? ''
...
if (script.length > 0) return `${tool}|${script}`
return `${tool}|${[...measureDirs(args)].sort().join(',')}`
```

**实测**：

| 调用 | measureKey |
|---|---|
| `verify({})` | `"verify\|"` |
| `run_tests({})` | `"run_tests\|"` |
| `lsp_diagnostics({path:'C:/work/src/a.ts'})` | `"lsp_diagnostics\|"` |
| `run_tests({pattern:'login'})` / `{pattern:'cart'}` / `{pattern:'checkout'}` | **三者全等** `"run_tests\|"` |
| `verify({workdir:'C:/projA'})` / `{workdir:'C:/projB'}` | `"verify\|c:/proja"` / `"verify\|c:/projb"` |
| `pwsh({command:'npm test'})` / `+workdir:'C:/projA'` / `+workdir:'C:/projB'` | **三者全等** `"pwsh\|npm test"` |

`pattern` 之所以进不去：`raw` 只吃 `command` / `script_path` / `code` 三个键，`pattern` 不在其中。

**两个方向的错**：
- **塌缩**：不同 pattern 的 `run_tests` 共用一条 `measureSeries` → O 的 `flips` 把两次不同测试的翻转当成同一条验证的翻转（D12 的端到端误报正是靠这一步成立的）。
- **过脆**：`run_code` 的 `code` **整段**进 key → 改一个变量名（`const r` → `const res`）或加一行注释，key 就变，`series` 断代，O 的翻转序列被清零重来。实测 `c1 !== c2`、`c1 !== c3`。

**修复方向**：`raw` 的候选键补 `pattern`、`name`、`filter`、`grep` 等（verify 类工具的实际选择子）；`workdir` 无论有没有 `command` 都应参与 key（`npm test` 在 projA 与 projB 是两条验证）；`code` 应先过 `stripCodeTrivia` 再去掉标识符重命名不敏感的部分，或只取调用骨架（`PTC_WRITE_CALL` 同思路），否则「同一逻辑的微改」永远接不上前一序列。

---

### D5 settler 在 `dirs.size === 0` 时无条件洗白，不看 ok

**位置**：`lib/index.js:1989` 与 `:2056`
```js
if (dirs.size === 0) { cleared = s.streakEdits.size; s.streakEdits.clear() }   // :1989
...
settled = cleared > 0 || s.ptcWrites > 0 || dirs.size === 0                    // :2037
if (settled) { measureArmed = false; wroteWhileArmed = false; blindWrites = 0; ptcWrites = 0 }  // :2038
...
if (cleared > 0 || dirs.size === 0) s.fired.A = 0                              // :2056
```

**实测**（直接调 `createMeasureSettler`，初始 `streakEdits{c:/work/a.ts:2}`、`blindWrites=4`、`measureArmed=true`、`fired{A:1,C:1}`、`futile=2`）：

| 测量 | streak | blind | armed | fired.A | fired.C |
|---|---|---|---|---|---|
| 裸 `npm test` **成功** | 0 | 0 | false | 0 | 0 |
| `git diff --stat` **成功** | 0 | 0 | false | 0 | 0 |
| 裸 `npm test` **失败** | 0 | 0 | false | **0** | 1 |
| 跨项目：streak 在 projA，测量 `workdir:'C:/projB'` | 1 | 4 | true | 1 | 1 |

第三行是关键：**一次失败的、与改动完全无关的裸命令，把 A 重新武装了**。于是同一文件继续改，A 会再喊一遍「同一个文件累计改了 3 次（本会话第 2 次）」。

**注释与代码矛盾（同段）**：`lib/index.js:2054-2055` 写「`decayEditsOnVerify: false` 时 cleared 恒为 0，A 也就不再重新武装」，但 `:2056` 的 `if (cleared > 0 || dirs.size === 0)` **不在** `if (cfg.decayEditsOnVerify)` 里——`decayEditsOnVerify:false` 且 `dirs.size === 0` 时 A 照样重新武装。

**修复方向**：`fired.A = 0` 与 `streakEdits.clear()` 的语义应该只有一条依据——「**这次测量真的覆盖了那些改动**」。所以：`dirs.size === 0` 是「无条件覆盖」，可以清 streak；但 `fired.A` 的重置必须要求 `ok`（失败测量没带来新事实，A 的证据仍在）。更好的做法是把 `dirs.size === 0` 从「清全部」改成「清全部，但仅当 `ok`」——失败的无目录测量一律不清。

---

### D6 `movedSite` 让 P 在最常见的场景里第一遍全哑

**位置**：`lib/index.js:2219` / `:2228`
```js
shrunk = previous.size > 0 && current.size < previous.size
  && [...current].every((item) => previous.has(item))
const currentTargets = failureTargetsOf(current)
const movedSite = s.seenFailTargets.size > 0 && currentTargets.size > 0
  && ![...currentTargets].some((t) => s.seenFailTargets.has(t))
...
s.repairChain = unchanged || shrunk || movedSite ? 0 : s.repairChain + 1
```

P 的文案是「已经连续 N 轮『验证失败 → 修改 → 验证仍失败』，每一轮都修出了下一个失败」。**「修出下一个失败」在真机上最典型的表现就是错误搬到了另一个文件/函数**——而这恰好被 `movedSite` 判成「换了现场，不算原地打转」，`repairChain` 归零。

代码注释自己也写了这一点：「逐个修四个独立文件就是这个形状……把它算成补丁链就是误报」——所以作者知道，但选择让它误报 **P 全哑** 而不是误报 P。

**实测**（`probe-e2e.mjs`，`noVerifyWrites:99` 关掉 C，`patchChainThreshold:3`）：
```
one → two → three → four → one → two → three → four
step1..step7  无注入
step8         ⇒ 注入 P
```
即第一遍完整四文件（全新目标）全程零提醒，只有**第二遍**回到旧目标才开口——而那正是最不该再提醒的时候。

**修复方向**：`movedSite` 应只在**同时**满足「目标无交集」且「本次修改不涉及新目标」时才清零；或把 P 的判据改成与目标无关的形式：「连续 N 次 `!ok` 且每次都有写」。让 F（错误族）去表达「换了地方」，P 只表达「改了还是错」。

---

### D7 无 exit code + 失败行被判聚合 → 失败被读成「验证过了」

**位置**：`lib/index.js:1486` `tailLooksFailed` + `:2812`
```js
// tailLooksFailed：尾部最多 3 条「有效行」
if (/^\[exit code: /i.test(line)) continue
if (isFrameLine(line) || LOGGER_NOISE.test(line) || RUNNER_NOISE.test(line)) continue
if (PASS_LINE.test(line) || isAggregateLine(line)) continue
inspected += 1
if (/\b0 (?:failed|failures?|errors?)\b/i.test(line)) return false
if (/\bpassed\b/i.test(line) && !/\b(?:failed|failing|fail)\b/i.test(line)) return false
return looksLikeFailure(line)
...
return false            // :1503 扫完仍无有效行
```
```js
const ok = isError !== true && (exit === 0 || (exit === void 0 && !tailLooksFailed(text)))  // :2812
```

pytest short summary 形态下：汇总行被 `isAggregateLine` 吃掉、`FAILED …::` 行被 `AGGREGATE_LINE` 吃掉（D2）→ 扫不到任何失败行 → `return false` → **`ok = true`**。

持久 `pwsh` 终端（本机默认执行通道）不写 `[exit code: N]`，所以这条路径在真机上就是**主路径**。`lib/index.js:2812` 上方的注释记录：真机 128 条 exit 未知的测量里有 96 条来自 `pwsh`。

**实测**（`probe-e2e.mjs`，`noVerifyWrites:2`）：
```
改 2 处 → pytest -q --tb=no（两条 FAILED + "1 failed, 2 passed"，isError:false，无 exit code）
  step3  ⇒ 注入 C（此时 blindWrites=2 达标）
改 2 处
  step6  ⇒ 又注入 C   ← 第一次失败被当成成功测量，blindWrites 被洗回 0

同一剧本但带 [exit code: 1]：
  step3  ⇒ 注入 C
  step6  ⇒ 无（正确）
```

**修复方向**：`tailLooksFailed` 的「跳过聚合行」必须与「聚合行是否可能承载失败信息」解耦。`hasFailureEvidence(raw)`（`lib/index.js:1463`）已经实现了正确的整体判定：有失败证据时不该因为扫不到行而返回 false，而应返回 true，最坏情况让 `failureSetOf` 走 `FAILSET_OPAQUE`。

---

### D8 两条身份路线口径不一致（`errorFingerprint` vs `failureSetOf`）

**位置**：`lib/index.js:939` `errorFingerprint`（B/F 用）、`lib/index.js:1303` `failureItemFingerprint`（O/P 用）

三个方向：

**(a) 栈深度敏感。** `lib/index.js:960` `const head = lines.slice(start, start + 6).join('\n')` —— 只取 6 行：
```
Error: boom                     → e754627ef93e5b11
 + 1 层 at frame0 (...)         → 9dbbde82b9b2d7a2
 + 2 层                         → e522a657fc892918
 + 3 层                         → 39f709d2058d41ee
```
同一错误多包一层 helper / wrapper 就换身份：B 漏报（以为是新错误）、F 虚增（族数飙升）。

另外实测「第二处错误相隔几行」的影响：
```
第二错相隔 0 行 → 635b4e52d3329a97
第二错相隔 3 行 → 3fed94a6e71f95f4
第二错相隔 5 行 → 19892377e98c94b9
第二错相隔 8 行 → 19892377e98c94b9   ← 超出 6 行窗口后，第二错彻底不影响指纹
```
即「多报一个错误」与「没多报」在 5 行以后完全无法区分，4→5 行之间发生阶跃。

**(b) 正反斜杠不对称。**
```
at main (C:\work\src\a.js:10:3)  → 5722c10a8a18f6a7
at main (C:/work/src/a.js:10:3)  → a9760619dba8e3a9
```
`errorFingerprint` 的路径归一化吃掉 `C:\...` 这种**完整反斜杠绝对路径**，但对 `C:/...` 混合形态留下 `C:` 前缀（归一化中间结果是 `"Error: boom at main (C:<path>"`）。而 `failureSetOf` 侧两种形态的 key 都是 `0294481e94d7792f`（一致）。→ **同一次失败在 B/F 通道与 O/P 通道拿到不同身份**。

**(c) 数字保留是刻意选择。** `:973-977` 只归一化 `\b[0-9a-f]{8,}\b`→`<hex>`、`[A-Za-z]:\\[^\s"']+`→`<path>`、`(?<![\w.])\.{0,2}\/[^\s"']{6,}`→`<path>`、空白折叠 + `slice(0,300)`。数字**不**归一化（旧版 `\d+(?:\.\d+)?`→`<n>` 已删）。取舍实测：数字归一化会让健康 TDD 报 B 误报（`expected 1` / `expected 2` 塌成同一错误），同时 F 数不到 3 种（漏报）。→ 这一条是**正确的折中**，但代价是「断言值变了」这类失败永远算新错误。

**修复方向**：`errorFingerprint` 与 `failureItemFingerprint` 应共用同一套 token 归一化（`matchSourceToken` 双向斜杠都吃干净）；6 行窗口改成「首条错误 + 全量去重后的 `at` 帧签名集合，截断到 N 个」而不是固定行数；这样栈深度变化不影响身份（帧集合里多一层只是多一个元素，可用最小签名或首帧）。

---

### D9 无路径失败行的条目身份 = **整段哈希**（含进度行与上下文回显）

**位置**：`lib/index.js:1511` `const loose = new Set()`、`:1682`
```js
const at = frame !== void 0 && frame.at.length > 0 ? frame.at : whole   // :1678
loose.add(`${at}|${failureItemFingerprint(text)}`)                       // :1682
```
`:1688-1693` 三档回退：`items` → `loose` → 整段哈希（`lib/index.js:1750 items.add(`${whole}|${failureItemFingerprint(core.join('\n'))}`)`）。

`text` 是失败行的**整段文本**（含 `::${frame.scope}` 拼接），所以：
- 进度行/上下文回显一旦被捡进 `core`，就进了哈希；
- `at` 恒为 `whole`（非空），所以 D3 里说的「空目标条目」只在特定形态出现——**D9 的正确表述是「条目来自无路径失败行的整段哈希，换图案即换身份」，不是「目标为空」**。

**实测**：D3 表格里 quiet 形态的四个 key 就是 D9 的直接证据（同一份失败，四个身份）。

**修复方向**：无路径失败行在进 `loose` 之前，应先按「最小语义」提取——去掉首尾空白、去掉 `[ 45%]` 这类仪表、去掉 `::<scope>` 以外的装饰；或者干脆不造条目，只置 `FAILSET_OPAQUE`，让上层按「认不出」处理（D2 已经证明「认不出」比「认错」更安全）。

---

### D10 `fired.O` 是死字段，O 的真实守卫是 `series.announced`

**位置**：`lib/index.js:3203-3209`
```js
for (const series of s.measureSeries.values()) {
  if (series.announced === true) continue                      // :3204 ← 真实守卫
  if (series.flips >= cfg.oscillationThreshold && series.flips > oscillated) {
    oscillated = series.flips
    oscillatedSeries = series
  }
}
```

`grep 'fired\.O'` 的全部命中：`lib/index.js:2124`（注释）、`:3199`（注释）、`:3269`（注释）——**零读取点**。而 `lib/index.js:3271` 的 `for (const signal of signals) s.fired[signal.kind] = (s.fired[signal.kind] ?? 0) + 1` 仍会给 `fired.O` 自增。

`series.announced` 的复位在 `:2127`（`if (series.flips === 0) series.announced = false`）与 `:2135`（连续两次 ok）。

**面板连带**：`lib/panel.js:317` `const bySignal = { A: 0, B: 0, C: 0, F: 0, O: 0, P: 0, M: 0 }`、`:370` `if (bySignal[sig] !== void 0) bySignal[sig] += 1` —— 统计的是「`signals` 数组里出现了几次」，与「O 是否真的开口」无关（O 可能被互斥压掉、被预算截断、被幂等闸沉默）。健康度脚本读这个数就是在读一个不代表开口的计数。

**修复方向**：删掉 `fired.O`（连同 `:2549` 的初始化），或把它改成真正被读取的字段；面板应该统计「**投递成功**的信号」，即 `deliver` 返回之后的那一批，而不是收集阶段的 `signals` 数组。

---

### D11（**工作区已修复**）`run_code` 的写入判定改走调用骨架

**旧实现**（HEAD）：`/(?:[.]write\s*\(|writeFile|appendFile|fs\.write)/`

问题：`process.stdout.write('...')`、`console.log('用 writeFile 写文件')`、注释里提一句 `appendFile` 全部命中；反过来 `tools.edit(...)` 漏计。真机统计：旧正则命中 208 次，其中 **19 次是纯文本误命中**，同时**漏掉 75 次 `tools.edit` 真写入**。

**工作区实现**：
```js
lib/index.js:766  export function parseToolArgs(raw)      // 宿主 arguments 是 JSON 字符串
lib/index.js:788  export function stripCodeTrivia(code)   // 状态机剥 // /* */ 与三种字符串字面量
lib/index.js:830  const PTC_WRITE_CALL =
  /\btools\s*\.\s*(?:write|edit|apply_patch|ops_write|notebook_edit)\s*\(|\bwriteFile(?:Sync)?\s*\(|\bappendFile(?:Sync)?\s*\(|\bfs\s*\.\s*(?:write|writeSync)\s*\(/
lib/index.js:2697 data.name === 'run_code' && typeof args?.code === 'string'
                  && PTC_WRITE_CALL.test(stripCodeTrivia(args.code))
```
并补了 `if (s.measureArmed) s.wroteWhileArmed = true`。

`test/sim.mjs` 新增 10 个形态用例覆盖（含 `process.stdout.write` / 注释内提及 / `tools.edit` 正例）。**本条结案**，只在报告里留作「已修」记录。

---

### D12 用例名不进身份 → 跨轮稳定条目 → **全历史**交集恒非空 → 健康 TDD 必误报 O

**位置**：`lib/index.js:1644`（条目构造）、`:1745-1750`（兜底整段哈希）、`:174` `const RECENT_FAIL_LIMIT = 4`、`:2120` recurring 判据。

**注释里的自陈**（`lib/index.js:1515-1517`、`:1679-1681`）：`pytest` 的两个用例落在同一文件、同一行、同一句 `assert False` 上，只有用例名不同 —— 「用例名（作用域）折进指纹，但不新增条目」，集合仍只含一条。这是为了避免「两个不同用例塌成一条」（第四轮缺陷 D），代价是**用例名只影响哈希、不产生独立条目**，于是「条目」这一层的身份里剩下的全是路径 + 行内容。

**实测**（`probe-v4.mjs`）：脚本断言文本每轮不同（`expected ${n}`），只换用例文件名。

```
相邻轮交集：  []（看起来健康）
全历史交集：  轮3 ∩ 历史 = ['tests/login.test.ts|e9ed4a001e3dc01a']
              轮4 ∩ 历史 = ['tests/cart.test.ts|03b6ae98b44a1ae3']
```
即每个用例的文件名条目**跨轮稳定**，而 O 的 `seen` 是 `recentFailSets`（最近 4 轮），`recurring` 用的是 `seen.some(past => past.some(item => failSet.has(item)))` —— **只要历史里存在任意一条同名条目，复发判据就为真**。当断言文本**完全相同**、仅用例名变时，交集是共享 util 行 `['c:/work/src/util.ts|a55b7e3fc207d714']`。

jest 形态同样成立（`probe-d12.mjs`，`FAIL tests/login.test.ts > login > util` + `AssertionError: expected N to be N+1` + 同一 `at C:/work/src/util.ts:10:5` + `[exit code: 1]`，两轮只改断言数字）：

```
轮3 items: ['tests/login.test.ts|e9ed4a001e3dc01a', 'c:/work/src/util.ts|f45809305f71488c']  key=ca9be79c13c06517
轮5 items: ['tests/login.test.ts|e9ed4a001e3dc01a', 'c:/work/src/util.ts|3a431eb5b7b408b9']  key=ab0ead3c8d21f272
交集:      ['tests/login.test.ts|e9ed4a001e3dc01a']
```

两条集合的**整体 key 完全不同**（`ca9be79c13c06517` vs `ab0ead3c8d21f272`），看起来是两个不同的局面；但 `recurring` 走的是逐条目 `has()`，文件条目一模一样 → 判为复发。这就是问题的形状：**集合身份在变，条目身份在稳定**，而复发判定用的是后者。

**端到端最短复现**（`probe-e2e.mjs`）：`oscillationThreshold:3`、其余阈值 99、`metaGate:false`，`login → cart → login → cart`（每轮：红 `FAIL tests/<p>.test.ts > <p> > util` + 同一共享行 `at C:/work/src/util.ts:10:5` + exit 1 → 改 `<p>.ts` → 绿 → 改 `<p>-n.ts`），配 `run_tests({pattern})`：

```
step1..step13  无注入
step14         ⇒ 注入 O「同一组验证的结果已经在通过和不通过之间翻转了 3 次，每次翻转之间都有修改。」
```

**只需 4 次交替**就误报，而这正是最标准的健康 TDD 节奏（写一个用例、跑红、实现、跑绿、下一个用例）。叠加 D4（不同 pattern 共用一条 series）与 D3（身份随进度图案抖动）后，真实项目里这条是**必然**而非偶然。

**修复方向**：`recurring` 不能用「历史里出现过同名条目」，而应该是「**上一轮**的失败集合里有条目回来」（相邻轮复发）。真要做「历史复发」，必须把 `recentFailSets` 的匹配口径改成「同一 series 内的连续轮次」而不是「任意历史轮次」，并且身份里去掉「用例文件名」这种跨轮稳定但无信息量的部分。

---

### D13 失败测量也洗 `streakEdits` / `blindWrites` / `fired.A`，方向恰好是反的

**位置**：`lib/index.js:1988-2046`（settler 的 `cleared` / `settled` 只看目录重叠，**不看 ok**）

**实测 A（直接调 settler）**：见 D5 表格第三行——裸 `npm test` **失败** → `streak=0`、`blind=0`、`armed=false`、`fired.A=0`。

**实测 B（端到端，`probe-algo59.mjs`，`noVerifyWrites:3`、其余 99）**：
```
改 a.ts, b.ts  →  一次失败测量  →  改 c.ts, d.ts
  失败测量无 workdir（裸 npm test）      → 全程无注入（blind 被洗成 0，改到 d 也才 2 < 3）
  失败测量 workdir:'C:/work'            → 全程无注入（cleared=2 > 0 也算清）
  失败测量 workdir:'D:/other'（与改动无关）→ step4 ⇒ 注入 C
```

**语义颠倒**：**真正相关**（`C:/work`）但**失败**的测量把盲改计数洗掉了；**真正无关**（`D:/other`）的测量反而保住了计数。真实使用里「改了代码跑测试、测试红了」是最常见的一步——它每次都把 C 的证据清零，C 永远不会在那一刻开口。

**修复方向**：`cleared` 只在 `ok === true` 时才累加。失败测量可以提供别的信息（`futile += 1`、失败集合更新、O 的 flip），但**不应该清掉「改了没验证」的证据**——它恰恰是「验证了但没过」的前提。

---

### D14 C 的「（本会话第 N 次）」永远不会出现

**位置**：`lib/index.js:2974`
```js
if (signal.kind === 'C') return ''
```
`seenTimes`（`:2983`）与 `commitSeen`（`:3000`）遇到空 key 直接跳过 → `lib/text.js:67` 的
```js
const repeat = Number.isFinite(Number(times)) && Number(times) >= 2 ? `（本会话第 ${Number(times)} 次）` : ''
```
对 C 恒为 `''`。对照：A→`A|${detail}`、P→`'P|chain'`、O→`'O|series'`、B/F→`${kind}|${detail.slice(0,40)}`。

后果不是致命的（文案仍正确），但**面板与日志里 C 永远显示第一次**，与 D1 叠加后更误导：用户看到「C 只说过一次」的统计，实际是被永久静音了。

**修复方向**：C 的 key 用 `C|${n}` 或 `C|blind`（`n` 是当前的 `blindWrites`），至少让「同一现场重复开口」在文本上可辨。或者接受空 key，但在面板里不要显示 C 的「次数」列。

---

### D15 `quiet` 是整 turn 硬静音，把元闸门 M 也一起关掉

**位置**：`lib/index.js:3028`（`if (s.quiet) return decision`）在 `:3049` M 判定**之前**；`QUIET_PATTERN` 在 `lib/index.js:146-166`（`:165` 定义、`:166` 正则）。

```js
if (s.quiet) return decision        // :3028  ← 早于一切，包括 M
...
if (cfg.metaGate && s.fired.M < 1 && !s.metaFiredThisTurn && s.futile >= cfg.metaAfterFutile) {  // :3049
```

而 `lib/index.js:38` 的注释写的是「D 段例外」——暗示 quiet 有例外通道。实际代码是**整 turn 全静音**，没有任何例外。

**第二个问题**：`:38` 注释列举的触发词里包含「快速试」，但 `QUIET_PATTERN`（`:165`）已经删掉了这个词，注释未同步。

**为什么不合理**：用户说「先试试直接改」时，关掉 A/C（「你改了没测量」）是对的——那是用户明确的意图。但 M（元闸门：「同一个做法已经失败 N 次，考虑换个方法」）恰恰是**最该保留**的那一条：用户说「直接改」不代表希望在一个已经失败 3 次的做法上继续。

**修复方向**：`if (s.quiet) return decision` 移到 M 之后，或在 quiet 时仍允许 `M`（在 signals 里只保留 M）。`lib/text.js` 与 `:38` 的注释同步到 `:165` 的实际词表。

---

## 3. 交叉效应（单条看是 bug，叠起来是系统性失准）

### 3.1 失败身份链：D2 × D3 × D9 × D12 → O 在健康 TDD 上必然误报

```
pytest short summary（--tb=no / -q）
  → D2：FAILED …:: 行被聚合规则吃掉
  → D3：quiet 进度行认不出 → 落进兜底
  → D9：兜底条目 = 整段哈希（含进度图案）→ 身份随点位移抖动
  → D4：不同 pattern 的 run_tests 共用 "run_tests|" 一条 series
  → D12：用例文件名条目跨轮稳定 → 全历史交集非空 → recurring 恒真
  ⇒ 4 次「红→改→绿→改」即触发 O（probe-e2e step14 实测）
```

这条链上任意一环修好都能显著缓解，但**D12 是唯一必须修的**：前三环只让身份抖动，D12 才让判定「必然为真」。

### 3.2 重新武装链：D5 × D13 × D4 → 「改了没验证」的提醒时有时无

```
D13：失败测量也清 blindWrites      ⇒ 跑了红测试 = 没改过
D5 ：dirs.size===0 无条件清            ⇒ 裸 git diff --stat 也能洗白
D4 ：workdir 不进 measureKey          ⇒ 同一条测量在 projA / projB 之间共享历史
  ⇒ C 什么时候开口取决于「跑过什么命令」，而不是「改了什么、有没有验证」
```

D5 与 D13 方向相反（一个该清不清、一个不该清乱清），叠起来的效果是：**真实项目里 C 的开口时机几乎随机**。judge-health 的「arm 清掉率 80.0%」是在 sim 的受控脚本上测的，掩盖了这条。

### 3.3 静音泄漏链：D1 × D14 → 最需要提醒的时刻最安静

```
任意一次 B/F/P/O/M 开口 → fired.C = 1
  → C 守卫 s.fired.C < 1 从此为假
  → 只有「成功测量 + settled」（:2064）或「用户搜索」（:2779）能复位
  → D14 让面板显示「C 只说过 1 次」，看起来一切正常
  ⇒ 用户实际体验：插件在开局提醒过一次，之后再也没声音
```

这条是本文最严重的一条：它不是「偶尔判错」，而是**功能在长会话里静默失效**，且**没有任何日志会说它失效了**。

### 3.4 P 的方向性：D6 × D12 → P 只在「回头修旧目标」时开口

`movedSite` 让第一遍全新目标的连续失败全部清零 chain；而 D12 的跨轮稳定条目让第二遍的「旧目标」立刻满足复发。两者叠加的结果：P 的开口时机**恰好与它文案描述的相反**——「修出了下一个失败」时不说话，「回到老地方」时说话。

---

## 4. 修复优先级

| 级别 | 条目 | 理由 | 改动量 |
|---|---|---|---|
| **P0** | **D1** | 功能在长会话里静默失效，无日志可察 | 1 行（收窄）或加一个水位字段 |
| **P0** | **D12** | 健康 TDD 必误报 O，误报比漏报更伤信任 | 改 `recurring` 判据 + `recentFailSets` 口径 |
| **P1** | D2 + D3 + D9 | 失败身份链；三者应一起改，否则修一个漏一个 | `AGGREGATE_LINE` 拆分 + `PYTEST_PROGRESS` 放宽 + loose 条目最小化 |
| **P1** | D13 + D5 | 重新武装方向错；C/A 的开口时机不可预测 | `cleared` 加 `ok` 条件；`fired.A` 复位加 `ok` |
| **P1** | D7 | 失败被读成成功，直接污染 A/C/O 三条 | `tailLooksFailed` 改为认 `hasFailureEvidence` |
| **P2** | D4 | O 的 series 合并/断代 | `measureKey` 补参数 + `code` 归一 |
| **P2** | D6 | P 晚一个来回 | `movedSite` 加「本次修改涉及新目标」条件 |
| **P2** | D8 | B/F 与 O/P 口径不一 | 共用 token 归一化 |
| **P3** | D14 | 只影响显示 | `fingerprintOf(C)` 给个 key |
| **P3** | D15 | 用户显式意图，伤害有限 | 把 quiet 判定移到 M 之后 |
| **P3** | D10 | 死字段 + 面板统计口径 | 删字段 / 改统计源 |
| — | D11 | **已修** | — |

---

## 5. 测试盲区（`test/sim.mjs` 351 用例为什么全绿却抓不到上面任何一条）

1. **没有「先 B 后盲改」的组合用例**。D1 需要两个信号在同一个 turn 里先后成立，现有用例都是单信号隔离测试。
2. **没有 pytest short summary 形态**。所有 pytest fixture 都带完整 `=== FAILURES ===` 块（`probe-v6` 证明这种形态 size=3、健康）——`--tb=no` / `-q` 一条都没有。
3. **进度行只测了一种图案**。`..F.` / `.F..` / `F...` / `FF` 四态的身份差异（D3/D9）没有任何断言。
4. **没有「不同 `pattern` 的 `run_tests`」用例**（D4）。也没有「同一条命令在不同 `workdir`」用例。
5. **没有「失败测量」的 settler 断言**（D5/D13）。现有用例几乎都是 ok 测量，`cleared`/`settled` 的失败分支没有被 `assert`。
6. **没有跨轮 `recentFailSets` 的全历史交集用例**（D12）。O 的用例都是单轮内构造翻转，没有「每轮换用例、断言文本不同」这种真实 TDD 形状。
7. **没有「quiet + futile」用例**（D15）——quiet 的用例只断言「不注入」，没断言「连 M 也不注入」是不是期望行为。
8. **judge-health 的四个指标都建立在 sim 的受控脚本上**：`arm 清掉率 80.0%`、`C 命中率 60.0%` 这些数字无法反映 D5/D13 在真机上的方向错误。建议加一条基于**真实日志回放**的指标（仓库里已有 `test/fixtures/better-debug.sample.log`）。

---

## 6. 一句话结论

**主干链的设计是对的，失准全部集中在「身份」与「重新武装」两段**：`fired.C` 被无关信号永久置位（D1）、失败集合在真实 runner 输出上塌成空或假条目（D2/D3/D9/D12）、settler 不看 `ok` 就洗白（D5/D13）、P 的方向被 `movedSite` 反了（D6）。其中 **D1 与 D12 是「不修就等于功能在真实场景里不成立」的两条**——前者让提醒在长会话里静默消失，后者让健康 TDD 被误判成原地打转。
