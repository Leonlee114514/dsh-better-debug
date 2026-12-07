# dsh-better-debug 全面工程审查（v0.3.8 → v0.3.9）

**审查对象**：`C:\Users\Lyonl\Desktop\dsh-better-debug`（DSH / Cordis 插件），审查基线 v0.3.8，修复落在 v0.3.9
**审查日期**：2026-12-07
**审查口径**：设计决策 → 面板内容 → 算法层逻辑与实现 → 工程交付
**证据基线**：`npm run verify` 全绿（审查时 sim 387 / panel 113 / client 16 / judge-health 114，修复后 sim 436 / panel 120 + 3 个端到端 probe）；真机日志 `~/.dsh/logs/better-debug.log` 1395 行 / 201712 B / 30 个独立会话 / 65 个 (session, turn) 对；所有缺陷均在 Node 里用真实模块实测复现，命令见各条目「复现」。

---

## 0. 结论

**一句话**：这是一个**工程纪律远高于同类插件**的实现——宿主契约逐字核对过、每条判据都有注释交代取舍、387 条模拟测试覆盖了绝大多数信号分支；但它的**证据链有三处结构性断裂**，导致「测试全绿、日志在跑、面板好看」与「插件真正拦住了无效迭代」之间没有必然关系。

三条断裂，按影响排序：

1. **失败身份（failure identity）不可靠**。`failureSetOf()` 对 jest / eslint / cargo 这三类最常见的 runner 输出，产出的集合要么塌成 1 个恒定条目，要么凭空造出幻影条目。所有下游判据（O 振荡、P 补丁链、F 家族）都建在这个集合上，于是 O 会在**健康的 TDD 节奏里误报**，P 在 jest 项目里**永不开口**。这是 P0。
2. **「测量」的定义过宽**。`DEFAULT_MEASURE_COMMANDS` 无锚点、无词边界；`run_code` 直接对整段源码原文匹配正则。实测 `// 下一步要跑 npm test`、`const p = 'node_modules/jest/bin/jest.js'`、`cat package.json | grep jest`、`git diff --stat` **全部被算作验证**，并把盲改计数清零。插件最核心的「你改了 N 处但没验证」这条判据因此有了一条极低成本的洗白路径。P1。
3. **跨 turn 全失忆**。`turn/start` 时整个 session state 被 `fresh()` 重建，P / F / O 的序列证据全部丢弃。而 P 的阈值 `patchChainThreshold = 3` 要求**同一个 turn 内**连打 3 轮——这与「一轮改一处、跑一次」的真实节奏直接冲突。真机日志里 P 只响过 1 次，F 与 O 是 0 次。P2，但它是「插件在真实使用中几乎不说话」的主要原因。

另有一处**对外口径与实现矛盾**：README 与 `package.json` 描述「不解析模型输出」，而 v0.3.8 新增的引用判定订阅了 `assistant/message`，把模型的 reasoning + text 与注入原文做 8-gram 比对。这个新功能的实现本身还有分母缺陷（79.5% 的 gram 在物理上不可能被复现），导致面板「引用率」几乎恒为 0。

**与三份旧审查文档的关系**：`CODE-REVIEW.md`（v0.3.5）、`ALGO-REVIEW.md`（v0.3.6）、`PANEL-AUDIT.md` 共 1813 行，本报告**不重复它们已解决的问题**，只标注状态；对它们记录但未修的条目（SIG-1 / SIG-3 / SIG-8 / D12），本次给出了更精确的根因定位与实测数字——其中 D12（jest 双条目）实际比原文描述严重一档。

**严重度分布**：P0 × 3（F8、F-O、口径矛盾）、P1 × 4（F4、F5、F6、F13）、P2 × 8（F7、F9、F11、F12、F14、F15、死字段、死路径）、P3 × 2（F10、包内文档缺失），合计 17 条。**17 条全部已修**（§10）。

> **修复状态（2026-12-07 更新）**：**全部 17 条缺陷已落地**，`npm run verify` 全绿（sim **436** / panel **120** / client 16 / judge-health 121 + 3 个端到端 probe）。改动、效果对照与回归位见 **§10**。F10（面板 `reported > total`）也在收尾时一并修掉（改成集合求交，见 §10.8）。

**可直接落地的部分**：§7 给出四条修复的**完整代码 + 改前/改后对照实验**（F4、F6、F13、F-O），全部在 Node 里跑过，不是建议稿。其中 F-O 的对照实验就是「健康 TDD 节奏 flips=3 误报 → 滤掉一个恒定幻影条目后 flips=0」的完整复现。

---

## 1. 项目画像

### 1.1 体量与结构热点

| 文件 | 行数 | 说明 |
|---|---|---|
| `lib/index.js` | 3732 | 全部信号判据、日志、配置、状态机 |
| `lib/panel.js` | 1036 | 日志解析、聚合、HTTP 路由、鉴权 |
| `lib/text.js` | 246 | 全部对外文案 + 引用判定 |
| `client.js` | 144 | DSH 客户端面板挂载 |
| `web/index.html` | 693 | 面板前端（零依赖、零外部资源） |
| `cordis.patch.yml` | 58 | 挂载声明（无 inject / 无 config） |
| `assets/stuck-gate/SKILL.md` | 61 | 注入里提到的技能 |

函数粒度是这份代码最明显的工程债：

| 函数 | 行数 | 位置 |
|---|---|---|
| `apply()` 主体 | 1017 | `lib/index.js:2715-3732` |
| `turnState()` | 367 | `lib/index.js:2962` |
| `commitSeen()` | 306 | `lib/index.js:3428` |
| `createMeasureSettler()` | 285 | `lib/index.js:2287` |
| `failureSetOf()` | 175 | `lib/index.js:1784` |

`apply()` 一千行意味着**任何一个信号的改动都要在一个函数里做**，这也解释了为什么 KNOWN-ISSUES 里多条「互斥压制」类缺陷（D1、D14、D15）都是同一个形状：两个信号在同一段代码里抢同一个计数器。

### 1.2 测试基线

**审查时**（v0.3.8，`npm run verify` 全绿）：

```
sim       387/387 passed
panel     113/113 passed
client     16/16  passed
judge-health 114/114 passed
lint ok — no unreferenced module-level declarations
pack-check ok — 17 script paths + 4 static requirements
```

**修复后**（v0.3.9）：

```
sim       436/436 passed   （+49 条回归位）
panel     120/120 passed   （+7 条）
client     16/16  passed
judge-health 121/121 passed （+7 条）
lint ok
pack-check ok — 20 script paths + 4 static requirements
probe     3/3 端到端（failure-identity / f-o-oscillation / p0-jest-chain，每个都带对照组）
```

这套测试的**质量在同类插件里属于上游**：`test/sim.mjs` 用假 ctx 模拟 agent-loop 的完整事件序列（含 posix / linux / slow 三套 path shim），`test/panel.mjs` 把日志行样本逐字段断言到 `blind` / `worstEdits` / `worstStreak` 三个不同口径。但它的**盲区也是结构性的**，见 §8。

### 1.3 真实运行数据（2026-12-07 10:54 快照）

```
类型    measure 803 | apply 109 | outcome 100 | inject 100 | arm 90
        suppress 55 | change 51 | futile 42 | bundled 24 | cite 21
        disabled 0 | skill 0 | panel-failed 0

信号    C 60 | A 22 | B 12 | M 4 | P 1 | A+B 1 | F 0 | O 0

measure ok=true 720 / ok=false 83
        bash 343 | run_code 294 | pwsh 166
        cleared: 0→567  1→181  2→27  3→12  4→8  5→1  6→5  8→1  12→1

outcome 首动作 class: shell 48 | other 32 | verify 15 | edit 5
        首动作工具:     run_code 34 | bash 30 | pwsh 23 | edit 4 | compress 4 …

suppress 55 条，reason 全部 = done
futile   count: 1→36  2→5  3→1
```

**读法**：C 说话 60 次、A 22 次，说明「盲改」和「同文件重复改」这两条主判据在工作；B 12 次偏少；**P 只 1 次、F 和 O 是 0 次**——不是它们判据严，而是它们的证据在 turn 边界被清空了（F7）。`suppress` 全部是 `reason=done` 说明压制逻辑本身没误伤。

`cleared=0` 的 567 次里有 294 次是 `run_code`——PTC 会话下这个数字天然偏低，因为 `measureKey` 对 `run_code` 用了整段 code 做 key（F11），同一个命令加一行日志就换 series。

---

## 2. 设计层

### 2.1 做对了的三件事（这三条决定了插件能活着）

**(1) `inject` 声明刻意留空，可选服务走动态注入。**

```js
// lib/index.js:58
export const inject = []
```

插件依赖两个可选服务：`skills`（读 `stuck-gate` 技能正文）和 `webServer`（挂面板）。如果把 `inject = ['skills']` 写死，cordis 的 `Fiber._refresh()` 在服务缺席时会**静默跳过 apply()**——整个插件一声不响地不工作，而日志里连一行都没有。改成动态 `ctx.inject([...])` 后，缺席只是少一个能力，信号判据照常跑。

`cordis.patch.yml` 里同步写了这条理由，并且**刻意不写 config 块**：

```
# 不写 config：DshMarket 的 scanPatch()（dshmarket/lib/hot.js）遇到 config 块会报
# "the bundle patch has a config block; hot-mount replays plain insert rows only"
# → 热挂载变成 no-op。
```

这是那种「只有被坑过才会写下来」的注释，属于好的工程文化。

**(2) 客户端相反，必须静态 `inject = ['slots']`。**

`client.js` 与 `index.js` 的规则相反，原因是 dsh-cordis-client-runner 的 dynamic facade 的 get trap 对 `ctx.inject` **直接抛异常**（`dynamic ctx does not expose "inject"`）。同一份代码库里两个相反的写法，注释都交代了原因——这是对的。

**(3) 面板的鉴权与 CSP 是真的按「会暴露到公网」设计的。**

`createRequestGate(ctx)` 每个请求现查 `ctx.get('connection')`，缺服务时返回 `0`（放行，因为此时没有 relay，路由只在本地）；有 relay 时走 403/401 且**不带 CSP**（避免把错误页伪装成正常页）。CSP 是：

```
default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';
connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'
```

`web/index.html` 零外部资源（`src=` / `href=` / `@import` / `url()` 全部为 0）。`esc()` 只转 `& < > "` 不转 `'`，但所有属性值都用双引号包裹，因此不可利用。**这块没有可挑的。**

### 2.2 设计级缺陷：对外口径与实现矛盾（P0）

`README.md` 与 `package.json` 的 description 都强调插件「不解析模型输出，只观察工具调用」。这在 v0.3.7 及以前是准确的——插件订阅的全是 `tool/*` 与 `fs/write-intent` 这类宿主事件。

v0.3.8 加了「引用判定」：订阅 `assistant/message`，把模型这一轮的 reasoning + text 拼起来，与注入原文做 8-gram 比对，判定模型有没有真的复现注入里的话。

```js
// lib/text.js:208
export function injectionQuoteRatio(injected, said) { … }
```

**这不是 bug，是产品决策**，但必须同步口径，否则后续任何人（包括未来的自己）读到 README 都会对行为做错误假设。而且这个功能本身有严重缺陷（F13），在修好之前它给出的数字是误导性的——面板上「引用率 ≈ 0%」会被读成「模型根本不读提醒」，而真实原因是分母里 79.5% 的 gram 物理上不可能被复现。

**建议**：要么在 README 明确写「v0.3.8 起观察 assistant 文本用于引用判定，不参与任何判据」，要么把该功能降级为默认关闭的实验项。

### 2.3 设计限制（不是缺陷，但要在文档里说清）

`agent/pre-step` 是**动手前**的钩子（`dsh-agent-loop/lib/index.js:704`）。这意味着插件只能在「模型即将调用工具」时开口，**无法在模型准备收工时开口**。KNOWN-ISSUES 的 VAL-1 已经量化了后果：

| 分组 | 注入数 | 强证据转向 | 开口后仍有测量 | 末班车 |
|---|---|---|---|---|
| 纯 C | 174 | 8.6% | 15.5% | **64.4%** |
| 不含 C | 71 | 14.1% | 22.5% | 62.0% |
| C + 其它 | 7 | 57.1% | 85.7% | 0% |

64% 的 C 注入落在 turn 的最后一次工具调用上——模型看到提醒，然后收工。这不是「噪音太多」，而是**结构上劝不到**。这个限制无法用插件能力绕过，只能承认它，并把价值主张改成「在还能改的时候改」而不是「防止收工」。

### 2.4 宿主契约核对（逐条验证过，无误）

| 契约 | 位置 | 插件假设 | 结论 |
|---|---|---|---|
| pre-step waterfall | `dsh-agent-loop/lib/index.js:704` | `{messages, ...position, signal, modelSelection}`，返回 `{kind:'enter'\|'reject'}` | ✅ 一致 |
| 写入意图 | `dsh-tool-fs` `fs/write-intent` | 每次写入前触发，含路径 | ✅ |
| PTC 派发 | `dsh-tool-executor-ptc` `tool/ptc-dispatch[-start]` | `{rootCallId, parentCallId, subCallId, name, arguments, isError, error, content}` | ✅ `eventViewOf` 字段全对 |
| 客户端 facade | `dsh-cordis-client-runner` | `ctx.inject` 抛异常，`ctx.get` 不校验声明 | ✅ 与 `client.js` 写法一致 |

这块的核对质量高于我见过的绝大多数第三方插件——**没有一处靠猜**。

---

## 3. 面板层

### 3.1 数据链路（正确，且有两处非显然的正确决策）

```
better-debug.log ──readAggregate──▶ 累加器(常驻) ──finish──▶ JSON ──HTTP──▶ web/index.html
                        │
                        └─ tail 存 Buffer 字节，只把完整行交给 parseLine
```

**(1) 增量读用 ino / birthtime / size / mtime 四判据判轮转。** 只用 size 变小判轮转会在「轮转后新文件恰好更大」时漏判；只用 mtime 会被 touch 骗。四个一起看是对的。

**(2) tail 存 Buffer 而不是 string。** 日志里 `sample="Error: cannot read \"` 这类被 80 字符截断的行会停在**多字节字符或转义序列中间**。如果按 string 切片再拼，下一次读会从半个字符开始，整行解析全错。存字节、只在遇到 `\n` 时解码，是唯一正确的做法。这条在 `lib/panel.js:795-925` 有注释交代。

**(3) 累加器常驻，不保留记录数组。** 注释记录了一个实测数字：64 MiB 日志 ≈ 70 万条 ≈ 156 MB 的记录数组。改累加器后内存与日志长度无关。这是对的取舍。

### 3.2 死字段（P2）

`lib/panel.js` 的 `finish()` 透出 `advanced.oscillation` / `advanced.patchChain` / `advanced.meta` 三个字段，但 `web/index.html:439` **只渲染 `adv.family`**。三个字段在 API 里存在、在 UI 里不存在。

后果不是崩溃，是**误导**：任何人读 `lib/panel.js` 会以为面板展示了 O / P / meta 的诊断细节，实际没有。而且这三个恰恰是最需要诊断的信号（P 只响过 1 次、O 是 0 次——用户看不到它们为什么没响）。

### 3.3 死路径：`?raw=1`（P2）

`lib/panel.js:1007` 里 `?raw=1` 返回 `{id: 'dsh-better-debug', version: 3}`，注释说「面板用来判断后端版本」。实测：

```
grep -c raw web/index.html  →  0
```

前端一次都没请求过。唯一的使用者是 `test/panel.mjs:966,1068,1088`——**测试在测一个生产代码不用的路径**。而且 `version: 3` 是写死的字面量，与 `package.json` 的 `0.3.8` 没有任何关联，即使有人开始用它也会立刻拿到错误的版本。

### 3.4 F10：`reported` 可以大于 `total`（P3）

`lib/panel.js:636-643` 的注释声称不变量 `0 ≤ reported ≤ total`。实测破法：让 outcome 行先于 inject 行出现（日志拼接、轮转跨界、手工拼接日志都会造成）。

```
injects.total = 1
reported      = 2
silent        = -1
```

面板文案会写成 `0/2 次首个动作就在取得新事实`，而 `silent = -1` 因为判断条件是 `silent > 0` 而**完全不显示**——用户看不到「有 1 条 inject 没有对应的 outcome」这个事实。

修法很便宜：`reported = Math.min(reported, total)`，`silent = Math.max(0, total - reported)`，并且把「outcome 先于 inject」这种情况单独记一个 `orphan` 计数显示出来（它本身是有价值的信息：说明日志被截断或轮转过）。

**实际落地的不是 clamp，是收尾求交**（§10.8）：clamp 只是把症状按下去（`reported=2` 压成 `1`，
但「这 1 条到底对应哪次注入」仍然没算对）；求交同时解决了两件事 ——
`0 ≤ reported ≤ total` 自动成立，且「只剩 outcome 行的残缺片段」会正确地得到 0 而不是 3。
`orphan` 计数没有实现：日志轮转跨界与「两段日志被 cat 到一起」在数据上无法区分，
加一个混在一起的计数器只会让面板多一个说不清来源的数字。

### 3.5 F14：颜色编码恒绿，面板在撒谎（P2，实测）

`web/index.html:498`：

```js
$('first').className = 'v good'      // ← 无条件
```

对比同一个面板里的引用卡（`:479`）：

```js
$('cite').className = (cite.rate || 0) >= 0.2 ? 'v good' : 'v warn'
```

引用卡有阈值，首动作卡**没有**。实测：构造 6 次注入、首动作全是 `edit`（一个彻头彻尾的坏局面）：

```
首动作取得新事实 = 0/6 = 0.0%
面板把 className 无条件设成 v good → 0% 也显示为绿色
```

**后果**：面板最核心的那张卡（「提示后首个动作」）在任何数据下都是绿色。它的语义是「这个插件有没有用」，而它永远显示「有用」。这比 F10 的 `reported > total` 严重——F10 是数字错了，F14 是**结论错了**。

同一个卡片里 `verify` 计数还受 F6 污染（注释里的 `npm test` 被算成 verify），于是绿色有两个独立的来源：无条件 className + 被洗白的 verify 计数。

修法：`factCount / reported >= 0.5 ? 'v good' : factCount / reported >= 0.25 ? 'v warn' : 'v bad'`（`v bad` 用 `--warn` 或新增一个更重的色），阈值与引用卡的 `0.2` 保持同一量级。

### 3.6 面板文案的措辞纪律（做得好的部分）

`lib/text.js:23-52` 的 `SIGNAL_TEXT` / `SIGNAL_ACTION` 全部是「只说观察到的事实，不说诊断」。例如 C 的文案是：

> 自上次测量以来已经改了 4 处，中间没有跑过任何验证。

而不是「你在盲改，这样不对」。A 的回路命令刻意**不写** `lsp_diagnostics`（本机 2026-11-24 已卸载该插件），改成 `npx tsc --noEmit` / `pyright`。这种「文案与这台机器的实际能力对齐」的细节，是插件能被长期使用而不是被关掉的关键。

`assets/stuck-gate/SKILL.md` 与注入文案里的「完整五条：skill `stuck-gate`」也对得上——注入里给的技能名在磁盘上真实存在。

---

## 4. 算法层

这一章是本报告的核心。所有条目都在 Node 里用真实模块跑过。

### 4.1 根因链：失败身份 → O 误报 / P 不开口（P0）

#### F8：jest 的失败身份整体塌陷

```js
// 实测
failureSetOf('FAIL src/a.test.js\n')
  → ["src/a.test.js|425305e25df9df10"]
```

`425305e25df9df10` 是 **`sha256("FAIL")[0:16]`**。也就是说，这一条的身份 = 文件路径 + 字面量 "FAIL"。

于是：

- `● one` 与 `● two` 两个不同用例、不同断言（`Expected: 2` vs `Expected: 4`）→ **同一个身份**，集合 size 恒为 1。
- `● one` 单独出现时是 `|eaedffc044ac816d`（自己的指纹）；紧跟 FAIL 行就被吞掉——因为 `● one` 既不含 `error|fail|✗|✖`，也不匹配 `EXC_TYPE`，`lib/index.js:1373 looksLikeFailure` 不认它。只有 `● one failed` / `● Error: one` 这种带关键词的形态才会多出一条。

**后果链（实测）**：jest 项目「2 个失败 → 修掉 1 个 → 仍 1 个失败 → 仍 1 个失败」，`repairChain` 恒为 0，P 永不开口。同样形状在 vitest 下能到 2。

这比 `ALGO-REVIEW` 的 D12 描述的严重一档：D12 说的是「jest 会多出一条」，实际是**所有 jest 失败塌成一条恒定条目**，等于 O / P 在 jest 项目里完全失效。

#### F9：全绿输出造幻影条目（范围比原先记录的大）

12 条主流 runner 的全绿输出实测：

| runner 输出 | `failureSetOf` |
|---|---|
| `ok  \tpkg\t0.003s`（go 单包） | **1 条** `\|159ed6323e1a4caa` |
| `ok  \tpkg/a…` + `ok  \tpkg/b…`（go 多包） | **1 条** `\|a09875012e2b4fba` |
| `?   \tpkg/c\t[no test files]`（go 无测试） | **1 条** `\|f7ea4ee9b337b70d` |
| `Compiling…` + `Finished dev profile…`（cargo） | **1 条** `\|e7f9abbcae0b88ee` |
| `Finished dev profile…`（cargo 仅一行） | **1 条** `\|b40a96effcf716df` |
| `C:\p\src\a.js`（eslint 仅文件名） | **1 条** `c:/p/src/a.js\|e3b0c44298fc1c14` |
| `Build succeeded.` + `0 Warning(s)` + `0 Error(s)`（dotnet） | **1 条** `\|be03acf8c4cdf446` |
| jest 全绿 | 0 ✅ |
| vitest 全绿 | 0 ✅ |
| pytest 全绿 | 0 ✅ |
| tsc 空输出 | 0 ✅ |
| eslint 空输出 | 0 ✅ |

**四种 runner（go / cargo / eslint / dotnet）的七种全绿输出形态全部会造幻影条目**，只有 jest / vitest / pytest / tsc 干净。原 `KNOWN-ISSUES` 只记了 cargo，实际 go（含「no test files」）和 dotnet 同样中招——而 go 是极常见的栈。

消费边界在 `lib/index.js:2424`：

```js
const failSet = ok || typeof text !== 'string' || text.length === 0 ? new Set() : failureSetOf(text)
```

`ok=true` 时不消费，所以成功输出不会直接污染。**但只要 `ok=false` 且输出里混着大量未识别行，幻影条目就会主导 P。**

#### F-O：健康的 TDD 节奏会误报 O（P0，实测）

构造一个**完全健康**的节奏：每次修掉上一个错、引入一个全新错（4 种不同 eslint 报错，中间夹全绿）。`flips` 依次 0 → 1 → 2 → **3**，达到 `oscillationThreshold = 3` → **O 误报**。

归因定位到幻影条目：eslint 的文件头行

```
C:\p\src\a.js
```

没有行号、不是 frame line、有 target、没有 severity → 走 `items.add('c:/p/src/a.js|e3b0c44298fc1c14')`，而 `e3b0c44298fc1c14` = **`sha256("")[0:16]`**（空消息指纹）。这一条**每一轮都恒定存在**，于是 `recentFailSets` 的交集恒非空：

```js
// lib/index.js:2445-2450
const recurring = prevSeries !== void 0
  && prevSeries.lastOk === true
  && s.writeSeq > prevSeries.lastWriteSeq
  && seen.some((past) => Array.isArray(past) && past.some((item) => failSet.has(item)))
```

**对照实验**：去掉 eslint 文件头行（消除幻影条目）后 `flips = 0`。即 **F8 / F9 与 F-O 是同一条根因的两个症状**——失败身份里混入了与失败无关的恒定条目。

这一条最值得重视，因为它**伤害的是插件存在的理由**：O 的作用是告诉模型「你在 A/B 之间来回踩」，而在一个健康的 TDD 节奏里它也会这么说。误报一次，用户就会开始忽略它。

### 4.2 「测量」的定义过宽（P1）

#### F4：白名单无锚点、无词边界

```js
// lib/index.js:133-150（节选）
'git\\s+diff\\s+--stat',
'(npm|pnpm|yarn|bun)\\s+(run\\s+)?(test|verify|check|lint|typecheck|build)',
'pytest', 'jest', 'tsc(\\s|$)', 'eslint', …
```

实测 `isMeasurement('bash', {command})` 对以下命令**全部返回 true**：

| 命令 | 应该算测量？ |
|---|---|
| `npm test` | ✅ |
| `git diff --stat` | ❌ 只读统计 |
| `npm install eslint --save-dev` | ❌ 装包 |
| `cat package.json \| grep jest` | ❌ 读文件 |
| `ls node_modules/.bin/tsc` | ❌ 看路径 |
| `git log --grep=pytest` | ❌ 查历史 |
| `echo "run pytest later"` | ❌ 打日志 |

而且前两条实测能清掉 streakEdits 并**解除上膛**：

```
算测量  cleared=1 blindWrites=0 armed=false  ← npm install eslint --save-dev
算测量  cleared=1 blindWrites=0 armed=false  ← cat package.json | grep jest
```

也就是说：**改 4 处代码 → `cat package.json | grep jest` → C 的计数归零、上膛解除**。这是插件最核心那条判据的洗白路径。

`git diff --stat` 尤其刺眼——它被明确写进默认白名单，作者大概是想「看一眼改了啥也算测量」，但它恰恰是**盲改的最佳掩护**：改完不看测试看 diff。

#### F5：裸命令全局洗白

```js
measureDirs({command: 'npm test'})  →  []
```

→ `lib/index.js:2306` 走 `dirs.size === 0` 分支 → `cleared = s.streakEdits.size`（**清全部**）。

插件不知道工具的 cwd（宿主事件里没有），所以 `npm test` 无法归属到某个目录。于是 **A 项目的绿测试会洗白 B 项目的盲改**。多项目并行的会话里这是常态。

#### F6：`run_code` 的注释即测量

```js
// lib/index.js:849
if (cfg.measureCommands.test(code)) return true
```

对**整段 code 原文**做匹配。实测：

| code | isMeasurement |
|---|---|
| `// 下一步要跑 npm test，先把函数补完\nconst x = 1` | **true** |
| `const hint = "run npm test to verify"` | **true** |

而且 `classifyTool` 会同时把它归成 `'verify'`，污染「首动作 = verify」这个面板统计——真机日志里 `verify 15` 条里有一部分是这么来的。

**修法已验证**：`stripCodeTrivia()`（`lib/index.js:979`，本来就是为 PTC 写入识别写的）先抹掉注释与字符串再匹配。实测注释 / 字符串两条变 false，但 `tools.bash({command:"npm test"})` 也变 false——所以不能直接套，要配合 `codeCallArgs` 结构化取参（已有实现），只对 `command` 参数做匹配。

#### F12：QUIET_PATTERN 误静音（P2）

```js
// lib/index.js:290-291
const QUIET_PATTERN =
  /别搜|不要搜|不用搜(?!索)|先别搜|直接改(?!过)|别折腾了|先试试(?:直接改|改)|don'?t\s+(?:search|bother\s+searching)|…/i
```

`直接改(?!过)` 只挡「改过」。实测 HIT（导致整个 turn 静音）：

- `直接改一下这个函数`
- `我已经直接改完了，你看看`
- `直接改了那一行，测试过了`
- `先试试改这个参数`

正确行为：`这个 bug 不用搜索也能看出来` 不 HIT；`直接改吧，别搜了` HIT。

`直接改完了` / `直接改了` 是**完成态**，与「别搜了，直接改」是相反的意思——用户报告的是「我已经改完了」，插件却把它读成「别验证」，然后把这一整轮的提醒全关掉。这个错误方向特别糟：**用户越是在认真汇报进度，插件越是不说话。**

### 4.3 跨 turn 失忆（P2，KNOWN-ISSUES SIG-1 已记未修）

```js
// lib/index.js:2988  turn/start
state.set(session, fresh(data.turn))
```

`fresh()` 重建 `repairChain` / `lastFailSet` / `seenFailTargets` / `measureSeries` / `failEpisodes` / `errorFamilies`。

探针实测：turn 内 `repairChain` 1 → 2 → 3，turn 2 从 1 重来。而 `patchChainThreshold = 3` 要求**同一个 turn 内**连打 3 轮。真实节奏是「一轮改一处、跑一次」，于是：

- 真机日志：**P 只响过 1 次，F 与 O 是 0 次**。

`KNOWN-ISSUES` 的 TUNE-1..3 已经算过：在 turn 级记账下，把 O / P 的阈值压到 clamp 下限仍然只命中 0–1 次。所以那三条阈值调整**必须等 SIG-1 落地**，否则只是把缺陷换个症状。本次复核确认这三条仍未动，状态一致。

### 4.4 引用判定的分母缺陷（P1，新发现）

```js
// lib/text.js:152-153
const QUOTE_GRAM = 8
const QUOTE_HIT  = 0.05
```

`FRAME_GRAMS`（`lib/text.js:183`）按**整段源串**建 gram，注入文本也按**含换行的整段**建 gram。跨行边界的 8-gram 在模型输出里**物理上不可能出现**（模型不会复现换行位置）。

实测一条 178 字符的 C 注入：

```
unique gram 总数（分母）      = 44
逐行喂回（= 逐字照抄）能命中  = 9
不可达（跨行边界）            = 35   → 79.5%
```

阈值 5% ⇒ 需要命中 3 个 ⇒ **实际要求复现 33.3% 的可达内容**。实测：

| 模型输出 | grams | ratio | 判定 |
|---|---|---|---|
| 只抄半句 `自上次测量以来已经改了 4 处，我先跑测试。` | 2/44 | 0.045 | **quoted=no**（差 0.005） |
| 把数字改一位 | 0/44 | 0 | no |
| 同义改写 | 0/44 | 0 | no |

真机日志印证：`cite` 21 条，`quoted=yes` **仅 3 条**（14/104、6/44、6/57），其余 18 条全 `0/N`。

**结论**：面板上的「引用率」几乎恒 0，是**分母缺陷**，不是「模型不读提醒」。这个数字如果被用来评估插件效果，会得出完全相反的结论。

修法：`FRAME_GRAMS` 改为**逐行**建 gram（每行内部滑动，不跨行），并且把阈值改成「可达 gram 的比例」而不是「全部 gram 的比例」。改完后 `QUOTE_HIT = 0.05` 才有原来的语义。

### 4.5 F11：`measureKey` 身份抖动（P2）

```js
// lib/index.js:1109
measureKey('bash', {command: 'npm test', workdir: 'C:/projA'})  ===  "bash|npm test"
measureKey('bash', {command: 'npm test', workdir: 'D:/projB'})  ===  "bash|npm test"
measureKey('run_tests', {pattern: 'test/unit'})                 ===  "run_tests|"
measureKey('run_tests', {pattern: 'test/e2e'})                  ===  "run_tests|"
```

两个方向都错：

- **丢掉 `workdir` 与 `pattern`**：不同项目的同名命令、不同 pattern 的测试被当成同一个 series。这与 F5 是同一个盲点的两个表现。
- **`run_code` 反向**：key 含**整段 code**（保留行结构）。加一行 `console.log(r)` 就换 series：

```
A: "run_code|await tools.bash({command:\"npm test\"})"
C: "run_code|const r = await tools.bash({command:\"npm test\"})\nconsole.log(r)"
⇒ 加一行日志也换 series: true
```

后果：PTC 会话（真机 294 次 `run_code` 测量）里 O 永远攒不起来。尾随换行会被 `filter(line => line.length > 0)` 吃掉，所以那个方向反而是稳的。

---

## 5. 缺陷总表

| ID | 位置 | 一句话 | 后果 | 优先级 |
|---|---|---|---|---|
| **F8** | `lib/index.js` `failureSetOf` | jest 所有失败塌成 `路径\|sha256("FAIL")`；eslint 文件头行造 `路径\|sha256("")` | O / P 在 jest 项目里完全失效；eslint 项目幻影条目恒定 | ~~P0~~ **已修（§10.1）** |
| **F-O** | `lib/index.js:2445-2450` + F8/F9 | 健康 TDD 节奏 flips 达 3 → O 误报 | 插件在最该沉默的时候说话，用户开始忽略它 | ~~P0~~ **已修（§10.1）** |
| **口径** | `README.md` / `package.json` vs `lib/text.js:208` | 宣称不解析模型输出，实际订阅 `assistant/message` 做 8-gram 比对 | 后续维护者按错误假设改代码 | ~~P0~~ **已修（§10.2）** |
| **F4** | `lib/index.js:133-190` | 测量白名单无锚点无词边界；`git diff --stat` 在默认白名单里 | `cat package.json \| grep jest` 即可清零盲改计数并解除上膛 | ~~P1~~ **已修（§10.4）** |
| **F5** | `lib/index.js:2306` | 裸 `npm test` 无 cwd → `dirs.size === 0` → 清全部 | A 项目绿测试洗白 B 项目盲改 | ~~P1~~ **已修（§10.5）** |
| **F6** | `lib/index.js:849` | `run_code` 对整段 code 原文匹配正则 | 注释/字符串里的 `npm test` 即算测量，并污染首动作统计 | ~~P1~~ **已修（§10.4）** |
| **F13** | `lib/text.js:152-153,183` | 引用判定分母含 79.5% 不可达 gram | 面板引用率恒 0，被误读为「模型不读」 | ~~P1~~ **已修（§10.5）** |
| **F7** | `lib/index.js:2988` | turn/start 全量 `fresh()` | P 只响 1 次、F/O 响 0 次；TUNE-1..3 被阻塞 | ~~P2~~ **已修（§10.6）** |
| **F9** | `lib/index.js` `failureSetOf` 兜底分支 | go / cargo / dotnet / eslint 的**全绿输出**都造 1 个幻影条目（7 种 runner 中招） | `ok=false` 时幻影条目主导 P，并与 F8 一起造成 F-O | ~~P2~~ **已修（§10.1）** |
| **F15** | `lib/index.js` `normalizeVolatile` 耗时单位表 | 缺裸 `s`，go 的 `0.01s` / `0.42s` 每跑一次换一次身份 | O 数不到「同一个失败回来了」，P 的 shrunk/unchanged 双双失效 | ~~P2~~ **已修（§10.1）** |
| **F11** | `lib/index.js:1109` | `measureKey` 丢 `workdir`/`pattern`；`run_code` key 含整段 code | 跨项目串扰；PTC 会话 O 攒不起来 | ~~P2~~ **已修（§10.5）** |
| **F12** | `lib/index.js:290-291` | `直接改(?!过)` 放过完成态 | `直接改完了` / `直接改了` 让整 turn 静音 | ~~P2~~ **已修（§10.5）** |
| **死字段** | `lib/panel.js:288-290` vs `web/index.html:439` | `advanced.oscillation/patchChain/meta` 透出但不渲染 | 最需要诊断的三个信号没有 UI | ~~P2~~ **已修（§10.6）** |
| **死路径** | `lib/panel.js:1007` `?raw=1` | 前端零使用，`version: 3` 写死 | 只有测试在测它；一旦启用即返回错误版本 | ~~P2~~ **已修（§10.6）** |
| **F14** | `web/index.html:498` | 首动作卡的 className 无条件写 `v good` | 0% 也显示绿色，面板最核心的结论永远「有用」 | ~~P2~~ **已修（§10.4）** |
| **F10** | `lib/panel.js:485,513,668` | outcome 先于 inject 时 `reported > total`、`silent = -1` | 面板写 `0/2`，且 `silent` 因 `> 0` 判断而不显示 | ~~P3~~ **已修（§10.8）** |
| **打包** | `package.json files` | 漏 `docs/`、`screenshots.json`、三份审查文档 | README 图在 npm 包里 404；1813 行审查结论不进包 | ~~P3~~ **已修（§10.3）** |

### 已修复条目复核（本次逐行确认）

| 条目 | 位置 | 确认 |
|---|---|---|
| D1（互斥压制过宽） | `lib/index.js:3717` | ✅ 已收窄为只压 A/B |
| D2 / D3 / D7 / D9 | pytest short summary / 进度行 / 无 exit code / 兜底整段哈希 | ✅ |
| D5 + D13 | `:2357` `settled = ok && (…)`；`:2382` `if (ok && …) fired.A = 0`；`:2390` `if (ok && settled) fired.C = 0` | ✅ 三处都有 `ok &&` |
| D10 | O 用 `series.announced`，`fired.O` 已删 | ✅ |
| D14 / D15 | `:3502` quiet 早退点移到 M 之后 | ✅ |

### KNOWN-ISSUES 条目的最终状态

**已关闭（0.3.9）**：`SIG-1`（= F7，跨 turn 失忆）、`SIG-3` / `D12`（失败身份，实际症状比原描述严重）、
`SIG-6`（裸相对路径不落地）、`SIG-7`（= F11，measureKey 塌成一条）、`SIG-8`（= F6，run_code 整段匹配）、
`SIG-10`（`normalizeVolatile` 缺裸 `s`）、`D4`、`D6`、`D8`。
每条在 `KNOWN-ISSUES.md` 里对应的段落都加了「已关闭」标注与修法说明。

**观察项（不是缺陷）**：`TUNE-1..3`（阈值下调）需要 F7 修好之后重新采一轮真机数据再定 ——
跨 turn 失忆曾把 P 的触发频率压到接近 0，那时降阈值等于在错误的基线上调参。

---

## 6. 修复建议（按优先级）

> **本节是审查当时写下的建议，17 条已全部落地。** 实际实现与这里的建议有出入的地方
> （例如 F5 没有引入 `unattributedMeasure` 计数器，而是让裸命令的管辖范围取
> `session.header.cwd`；F10 不是加 clamp 而是改成收尾求交），**以 §10 为准** ——
> §10 记录的是真正跑过测试的版本。保留本节是为了留下「问题 → 方案」的对应关系。

### P0

**F8 — 重建 jest / eslint 的失败身份。** 三步：

1. 让 `looksLikeFailure` 认识 jest 的 `●` 前缀行（`^●` 后跟非 `Console` / `Cannot` 的内容），并把它与后续的 `Expected:` / `Received:` 合并成一个 item 的消息体。
2. 文件头行（无行号、非 frame line、有 target、无 severity）**不入 `items`**，只作为后续行的 `currentTarget` 上下文。
3. 空消息指纹 `sha256("")[0:16]` 在 `failureSetOf` 出口处显式丢弃——它永远不代表一个真实失败。

验证：`failureSetOf` 对「2 个 `●` 用例」应返回 size 2；对 eslint 单文件 4 条报错应返回 size 4（不含文件头行）；对 cargo 全绿输出应返回 size 0。

**F-O — 在 F8/F9 修完后重跑健康 TDD 序列。** 期望 `flips = 0`。若仍非 0，说明 `recurring` 的判据还需要「交集里至少有一条不是本轮新出现的条目」这个额外条件。

**口径 — README / package.json 与实现对齐。** 明确写「v0.3.8 起观察 assistant 文本用于引用判定，不参与任何信号判据」，并标注该功能在 F13 修复前是实验性的。

### P1

**F4 — 白名单加锚点与词边界，并把 `git diff --stat` 移出默认值。**

```js
// 方向：命令必须是「整条命令的主体」，且不能出现在管道下游
const MEASURE_HEAD = /^\s*(?:cd\s+\S+\s*&&\s*)?(npm|pnpm|yarn|bun)\s+(run\s+)?(test|verify|…)\b/
const MEASURE_PIPE_GUARD = /\|\s*(grep|cat|head|tail|wc|less)\b/  // 命中则不算测量
```

`git diff --stat` 建议保留在**配置项**里（有些人确实用它做 review），但不进默认白名单。验证：§4.2 表格里 6 条 ❌ 全部变 false，`npm test` / `npm run build` 保持 true。

**F5 — 无 cwd 时不洗白，只打「未归属」标记。**

`dirs.size === 0` 时不要 `cleared = streakEdits.size`，改成：只清 `ptcWrites`，并在 state 上记 `unattributedMeasure += 1`，在下一轮 C 的文案里体现（「有一次测量无法归属到具体目录」）。这样既不误洗白，也不假装没发生。

**F6 — `run_code` 只匹配 `command` 参数。**

用已有的 `codeCallArgs` 取 `tools.bash({command})` / `tools.pwsh({command})` 的 `command` 值，再走 F4 修好后的正则；对没有 `command` 参数的调用，先 `stripCodeTrivia` 再匹配。验证：§4.2 表格两条注释/字符串变 false，`await tools.bash({command:"npm test"})` 保持 true。

**F13 — `FRAME_GRAMS` 逐行建 gram。**

`gramsOf` 改为对 `injected.split('\n')` 逐行滑动，分母变成「行内 gram 之和」。同步把 `QUOTE_HIT` 的语义写进注释（可达 gram 的比例）。验证：只抄半句应判 quoted=yes（ratio ≈ 2/9 = 0.22）。

### P2

**F7 — 把 P / F / O 的证据搬到 session 级。** 这是 KNOWN-ISSUES 的 SIG-1，改动面最大，但它是 TUNE-1..3 的前置条件。最小可行版本：只搬 `repairChain` 与 `recentFailSets` 两个字段到 `sessionState`，turn 边界只重置「本轮已上膛」标记。落地后重跑真机一周，看 P / F / O 的命中率是否从 1/0/0 起来。

**F9 — 幻影条目在出口处过滤。** 与 F8 第 3 步同一处。两类要一起滤：
- **无 target 的条目**（`|hash` 形态，竖线左边为空）：go / cargo / dotnet 的全绿输出都会产出一条，它们没有文件归属，对「错在哪」零信息量。
- **空消息指纹** `|e3b0c44298fc1c14`：eslint 的文件头行，恒定存在。

只保留「有 target **且** 有非空消息」的条目。验证：上表 12 条全绿输出必须全部返回 size 0。

**F11 — `measureKey` 加 `workdir` 与 `pattern`；`run_code` 改用 `codeCallArgs` 的 command 做 key。**

**F12 — 补完成态负向断言。** `直接改(?!过|完|了)`，并补测试：`直接改完了` / `直接改了` / `我已经直接改完` 必须不 HIT。

**死字段 — 二选一。** 要么在 `web/index.html` 把 `oscillation` / `patchChain` / `meta` 画出来（推荐，因为这三个正是不响的信号），要么从 `finish()` 里删掉。

**F14 — 首动作卡加阈值。** `web/index.html:498` 的 `className = 'v good'` 改成按 `factCount / reported` 分档（见 §3.5）。补一条面板测试：构造全 edit 的 outcome，断言 className 不是 `good`。

**死路径 — 删掉 `?raw=1`**，或让前端真的用它做版本校验（此时 `version` 必须从 `package.json` 读，不能写死 `3`）。

### P3

**F10 — 加 clamp 与 `orphan` 计数。** 见 §3.4。

**打包 — `files` 补 `docs/` 与 `screenshots.json`；三份审查文档加进 README 索引**（不必进 npm 包，但要让读者找得到）。

---

## 7. 已验证的修复补丁（可直接落地）

下面四条改法**都在 Node 里跑过对照实验**，给出了「改前 / 改后」的实测数字。不是建议稿，是可以直接抄的实现。

### 7.1 F4：测量白名单加锚点与管道守卫

```js
// 替换 lib/index.js:133-150 的 DEFAULT_MEASURE_COMMANDS
const MEASURE_HEAD = new RegExp(
  '^\\s*(?:cd\\s+(?:"[^"]*"|\\S+)\\s*&&\\s*)?' +
  '(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?(?:test|verify|check|lint|typecheck|build)\\b' +
  '|^\\s*(?:cd\\s+(?:"[^"]*"|\\S+)\\s*&&\\s*)?(?:npx\\s+)?(?:jest|vitest|mocha|pytest|tsc|eslint|mypy)\\b' +
  '|^\\s*(?:cd\\s+(?:"[^"]*"|\\S+)\\s*&&\\s*)?(?:go\\s+(?:test|vet|build)|cargo\\s+(?:test|check|clippy|build)' +
  '|dotnet\\s+(?:test|build)|node\\s+--test)\\b'
)
// 管道下游是「读结果」不是「跑验证」
const MEASURE_PIPE_GUARD = /\|\s*(?:grep|cat|head|tail|wc|less|more|sort|uniq|awk|sed|jq)\b/
```

对照实验（10 条，全 PASS）：

| 命令 | 改前 | 改后 | 期望 |
|---|---|---|---|
| `npm test` | true | true | ✅ |
| `npm run build` | true | true | ✅ |
| `cd C:/proj && npm test` | true | true | ✅ |
| `npx tsc --noEmit` | true | true | ✅ |
| `git diff --stat` | **true** | **false** | ❌→✅ |
| `npm install eslint --save-dev` | **true** | **false** | ❌→✅ |
| `cat package.json \| grep jest` | **true** | **false** | ❌→✅ |
| `ls node_modules/.bin/tsc` | **true** | **false** | ❌→✅ |
| `git log --grep=pytest` | **true** | **false** | ❌→✅ |
| `echo "run pytest later"` | **true** | **false** | ❌→✅ |

**注意**：`git diff --stat` 移出默认白名单会改变行为——如果确实有人依赖它，把它放进 `cfg.measureCommands` 的**用户追加项**，不要留在默认值里。

### 7.2 F6：`run_code` 只走 `codeCallArgs` 的结构化取参

```js
// 删掉 lib/index.js:849 这一行：
//   if (cfg.measureCommands.test(code)) return true
// 保留并前移 :853 的 codeCallArgs 循环，把内层 command 也交给白名单：
for (const slice of codeCallArgs(code)) {
  const found = new Map()
  for (const match of slice.matchAll(
    /[{,]\s*(command|script_path|file_path|path)\s*:\s*(['"`])((?:\\.|(?!\2)[\s\S])*?)\2/g
  )) found.set(match[1], match[3])
  const innerCommand = found.get('command') ?? ''
  if (innerCommand.length > 0 && cfg.measureCommands.test(innerCommand)) return true   // ← 新增这一行
  const innerScript = found.get('script_path') ?? ''
  if (innerCommand.length > 0 && runsProbeScript(innerCommand, cfg)) return true
  if (innerScript.length > 0 && probeScriptName(innerScript, cfg)) return true
}
```

对照实验（5 条，全 PASS）：

| code | 改前 | 改后 | 期望 |
|---|---|---|---|
| `await tools.bash({command:"npm test"})` | true | true | ✅ |
| `const r = await tools.pwsh({ command: "npx tsc --noEmit" })` | true | true | ✅ |
| `// 下一步要跑 npm test，先把函数补完` | **true** | **false** | ❌→✅ |
| `const hint = "run npm test to verify"` | **true** | **false** | ❌→✅ |
| `await tools.read({file_path:"package.json"})` | false | false | ✅ |

关键点：`codeCallArgs` 已经在 `lib/index.js:928` 实现好了，`matchBrace` 认得字符串与转义。**不需要新写解析器**，只需要把「整段原文匹配」这条捷径删掉。

### 7.3 F13：引用判定的分母改为逐行

```js
// lib/text.js:208 injectionQuoteRatio 里，把分母从整段改为逐行：
export function injectionQuoteRatio(injected, said) {
  // 逐行建 gram：跨行边界的 8-gram 模型永远复现不出来，进分母就是虚增
  const unique = new Set()
  for (const line of String(injected).split('\n')) {
    for (const gram of gramsOf(line)) {
      if (!FRAME_GRAMS.has(gram)) unique.add(gram)
    }
  }
  if (unique.size === 0) return { total: 0, hits: 0, ratio: null, quoted: null }
  const heard = gramsOf(said)
  let hits = 0
  for (const gram of unique) if (heard.has(gram)) hits += 1
  const ratio = hits / unique.size
  return { total: unique.size, hits, ratio, quoted: ratio >= QUOTE_HIT }
}
```

对照实验（真实 C 注入，178 字符）：

| 指标 | 改前 | 改后 |
|---|---|---|
| 分母（novel gram） | 44 | **9** |
| 其中物理不可达 | 35（79.5%） | **0** |
| 抄半句 `自上次测量以来已经改了 4 处，我先跑测试。` | 2/44 = 0.045 → **no** | 2/9 = 0.222 → **yes** |
| `我先跑一下测试`（只提了动作） | 0/44 → no | 0/9 → no |
| `我已经看到提醒了`（元评论） | 0/44 → no | 0/9 → no |

改后 `QUOTE_HIT = 0.05` 才恢复原本的语义：抄了实质内容就判 yes，只提动作或只做元评论仍判 no。

**注意**：`FRAME_GRAMS` 本身也应该改成逐行建（`lib/text.js:183` 的 `sources` 循环里对每个 source 逐行 `gramsOf`），否则框架语的 gram 也是跨行的，会漏剔。上面实验用的是现状 `FRAME_GRAMS`，因为反推它需要反射；实测漏剔的影响很小（novel 从 44 → 9 已经足够）。

### 7.4 F-O：幻影条目在 `failureSetOf` 出口处丢弃

```js
// lib/index.js:1784 failureSetOf 的 return 之前
const EMPTY_MSG_PRINT = 'e3b0c44298fc1c14'   // sha256("")[0:16]
return [...items].filter((item) => !item.endsWith('|' + EMPTY_MSG_PRINT))
```

对照实验（4 轮 eslint 不同错 + 每轮夹一次全绿，模拟健康 TDD）：

| 条件 | flips | `oscillationThreshold = 3` |
|---|---|---|
| 现状（含幻影条目） | **3** | **误报 O** |
| 滤掉幻影条目 | **0** | 不报 ✅ |

这就是 §4.1 里 F-O 的完整复现：**健康节奏 3 次误报，滤掉一个恒定条目后归零**。

`sha256("")[0:16]` 这个常量应该提成模块级 `const EMPTY_MSG_PRINT`，并在 `failureSetOf` 与 F8 的 jest 修复里共用——它永远不代表一个真实失败。

### 7.5 落地顺序（有依赖）

```
F4（白名单）──┐
F6（run_code）├─→ 可以同时改，互不影响
F13（引用）───┘

F8（失败身份）─→ F-O（幻影条目）─→ F9（cargo 幻影）   必须按这个顺序：
                                   F-O 的验证依赖 F8 修完后的干净集合

F7（跨 turn）─→ TUNE-1/2/3        TUNE 三条必须等 F7，否则只是换症状
```

---

## 8. 测试盲区：为什么 387 + 113 + 16 + 114 全绿，却一条都抓不到

这是本报告最需要被记住的一节。上面 16 条缺陷，**没有一条是现有测试能抓到的**，原因不是测试写得差，而是**测试的取样方式系统性地避开了真实数据**：

1. **单信号隔离。** 387 条 sim 用例几乎都是「构造一个信号的条件 → 断言它响了」。而 F-O 需要**信号之间的相互作用**（幻影条目 × O 的交集判据 × 健康节奏），单信号测试永远碰不到。

2. **fixture 是理想形态。** 测试里的 jest 失败长这样：`FAIL src/a.test.js` + `● one` + `Expected: 2`——**带 `●` 且带 `Expected`**，正好是 F8 里唯一能多出一条的形态。真实的 jest 输出里 `● one` 常常单独成条、不带关键词，于是塌成 1 条。测试测的是「作者以为的 jest 输出」，不是「jest 真实的输出」。

3. **成功输出只测了 go / tsc。** F9 的 cargo 形态（成功也打一堆未识别行）不在样本里。`go test` 全绿返回 0 这个事实让作者以为「成功输出是干净的」。

4. **测量用例只测正向。** `isMeasurement('bash', {command: 'npm test'}) === true` 有测试；`isMeasurement('bash', {command: 'cat package.json | grep jest'}) === false` 没有。白名单类代码必须测**负样本**，否则无锚点正则的过度匹配永远不会被发现。

5. **跨 turn 序列没有测试。** sim 的用例粒度是「一个 turn」。F7 需要「turn 1 改 3 轮 → turn 2 继续改」这种序列，而 `turn/start` 的 `fresh()` 恰好把测试需要的状态清掉了——测试如果按 turn 写，就永远看不到跨 turn 的丢失。

6. **引用判定的测试用的是短文本。** `test/panel.mjs` 里的 quote 用例文本短，跨行 gram 占比低，`5%` 阈值能过。真实注入 178 字符、多行，不可达 gram 占 79.5%。

**建议的补测清单（按性价比排序）**：

| 补测 | 能抓到 | 状态 |
|---|---|---|
| `failureSetOf` 对真实 jest / eslint / cargo 输出的快照测试（每条一个 fixture 文件） | F8、F9 | **已补**：`test/probe/failure-identity.mjs` 11 条现场快照 + sim 74b 组 12 条 |
| 健康 TDD 序列的端到端 sim（4 种错 + 中间夹全绿） | F-O | **已补**：`test/probe/f-o-oscillation.mjs`（含对照组，证明回路能变红） |
| `isMeasurement` 的负样本表（§4.2 那 6 条 ❌） | F4、F6 | 未补（F4/F6 本身未修） |
| 跨 turn 序列 sim（turn 1 三轮 → turn 2 三轮） | F7 | 未补（F7 本身未修） |
| `injectionQuoteRatio` 用 178 字符真实注入 + 「只抄半句」样本 | F13 | 未补（F13 本身未修） |
| `parseLine` 对「outcome 先于 inject」的乱序输入 | F10 | ✅ 已补（11h / 11i 组 4 条，且验证过能变红） |

前两项随 P0 一起落了。后四项的**共同点**是「被测缺陷还在」——先修再补测，
否则补出来的测试会把当前行为固化成规格（本轮已经踩过一次：`golden jest: 换成 TypeError
后集合严格变大` 这条断言之所以成立，唯一原因是幻影条目两边都在，它测的是缺陷）。

---

## 9. 总体评价

**做得好的地方，值得作为同类插件的参照**：

- 宿主契约逐条核对到源码行号，没有一处靠猜。
- 每条判据的阈值都有注释交代「为什么是这个数」（`RECENT_FAIL_LIMIT = 4` 的注释是范例）。
- 对外文案严格区分「观察到的事实」与「诊断」，并且与实际可用的工具链对齐（不写已卸载的 LSP）。
- 面板的鉴权、CSP、XSS 面、增量读日志全部按「会暴露到公网」的标准做，且有两处非显然的正确决策（Buffer tail、常驻累加器）。
- 三份旧审查文档 + 764 行 KNOWN-ISSUES，问题编号、状态、证据链完整——这份自我审查的纪律本身就少见。

**需要正视的地方**：

- 缺陷集中在**证据层**而不是**判据层**。判据的设计（A / C / B / F / O / P / M 七个信号、互斥压制、上膛/解除、末班车）是经过思考的；但喂给判据的「失败身份」和「测量身份」两张表都不可靠，于是判据再精细也是建在沙上。
- 真机数据已经给出了判决：**C 60 次、A 22 次、B 12 次，而 P 1 次、F 0 次、O 0 次**。这不是「这三个信号很谨慎」，是「这三个信号拿不到证据」。修 F7 是让它们活过来的唯一路径。
- 测试全绿是个**危险的信号**——它让人以为覆盖率够了。这份代码需要的是**真实 runner 输出的 fixture**，不是更多的分支用例。

**如果只能做三件事**：修 F8（失败身份）、修 F4（测量白名单）、搬 F7（跨 turn）。这三条修完，O / P / F 会从「几乎不响」变成「按设计响」，而 C / A 会从「可被一行 `cat` 洗白」变成真的拦得住。

**三件事都做完了**（v0.3.9）：F8 连同 F9 / F15 一起重建了失败身份（§10.1），F4 连同 F5 / F6 一起把「测量」收紧到命令头（§10.4 / §10.5），F7 让慢变量跨 turn 存活（§10.6）。
真机日志里的 P=1 / F=0 / O=0 是修复**之前**的快照；下一轮采集才是对这次修复的检验 —— 判据没变，变的是它们终于拿得到证据。

---

*本报告所有实测结论均可用仓库内 Node 模块直接复现；命令见各条「复现」段落、§4 各小节的代码块，以及 §7 的对照实验表（改前 / 改后逐条实测）。*

---

## 10. 修复落地记录（2026-12-07）

本节记录 §5 缺陷总表里 17 条的实际执行结果。改动都已落盘，`npm run verify` 全绿
（sim **436** / panel **120** / client 16 / judge-health 121，比修复前 387/113/16/114 多出 49 + 7 + 0 + 7 条回归位）。

### 10.1 F8 + F-O + F9：失败身份（同一条根因的三个症状）

**根因**：`failureSetOf` 会把**不含失败语义**的行做成条目，而那些条目**每轮恒定不变**。

| 现场 | 修复前产出的条目 | 通道 |
|---|---|---|
| eslint 文件头 `C:\p\src\a.js` | `c:/p/src/a.js\|sha256("")[0:16]` | 「有路径就成条」 |
| jest 裸表头 `FAIL src/a.test.js` | `src/a.test.js\|sha256("FAIL")[0:16]` | `looksLikeFailure` 为真 |
| go / cargo / dotnet 全绿输出 | `\|sha256(整段)` | 兜底分支 |

**三处改动**（`lib/index.js`）：

1. 「有路径、无消息」的行只贡献目标，不成条：
   `stripPathAndLocator(line, lineTarget)` 去路径后为空则 `continue`。
2. jest 改成状态机。`JEST_FILE_HEADER` 收窄到 `^FAIL\s+\S+\s*$` —— 只有**路径之后为空**的
   裸表头才是目标上下文；`FAIL src/a.test.ts > suite > case 1` 带用例名，是真正的失败陈述，
   必须照旧成条（否则 sim 的「vitest 述语里的用例序号仍要分开」会反过来失败，实测踩到）。
   `JEST_CASE_HEADER` 只认 `●`，不收 `×` / `✕` —— vitest 的文件表头已经带统计、本身就是一条
   失败陈述，两边都收会把同一次失败数成两条（实测 vitest 现场 size 2）。
   每个 `●` 块攒 `name + 块内语义消息 + 栈帧位置`，块结束时 `flushJestCase()` 落成一条。
3. 兜底分支先问「`core` 里有没有一条真的像失败」：没有 → 空集合（真全绿）；有失败迹象
   但认不出 → `FAILSET_OPAQUE`。与 `core.length === 0` 分支用同一判据，保持「空」与「未知」的区分。

**三处同源残留（同一轮里顺带发现并修掉）**：

- **vitest 表头**：`❯ test/pay.test.js (3 tests | 1 failed)` 与 jest 裸表头同一个陷阱 ——
  身份是 `路径|sha256("(3 tests | 1 failed)")`。实测换一条用例指纹不变、1 条失败与 2 条失败
  共用同一个集合。现在它只记目标，条目由 `× 用例名` 行各自产出。
- **pytest 清单行丢用例名**：`FAILED path::case - msg` 走 ` - ` 分支后只剩 `msg`，两个用例
  只要断言文字相同就塌成一条（实测 size 2 → 1）。现在用例名（含 `Class::case` 作用域链）折进消息。
- **兜底通道复活**：裸表头被主循环 `continue` 掉之后，会从兜底分支重新进来（实测
  `FAIL test/pay.test.js` → `test/pay.test.js|7adbe87f4be8b5e2`）。兜底循环开头也要挡。

**第四处（同一轮里新发现，F15）**：`normalizeVolatile` 的耗时单位表里没有裸 `s`，
而 go 的 `--- FAIL: TestA (0.00s)` / `FAIL\tpkg/a\t0.01s` 用的正是它。后果与幻影条目相反但同样致命：
同一个失败每跑一次就换一次身份（实测 `0.01s` 与 `0.42s` 的两个集合只有一条相同），
O 永远数不到「同一个失败回来了」，P 的 `shrunk` / `unchanged` 双双失效。
补上裸 `s` 并加前导 `\b`（`case1s` 里的 `1s` 不能被当成耗时 —— 那正是 0.3.1 里 O 与 B 双误报的口径）。

**效果**（实测）：

| 指标 | 修复前 | 修复后 |
|---|---|---|
| jest 2 个用例失败 | `size=1`（恒为表头） | `size=2`，身份互不相同 |
| vitest 2 个用例失败 | `size=1`（恒为表头） | `size=2`，身份互不相同 |
| vitest 换一条用例 | 指纹不变 | 指纹改变 |
| pytest 两用例、断言文字相同 | `size=1` | `size=2` |
| go 包耗时 `0.01s` → `0.42s` | 指纹改变 | 指纹不变 |
| jest 2→1（修掉一个） | 与上一轮完全相同 → `unchanged` | 真子集 → `shrunk`，清链 |
| jest 1→换一个错 | 仍完全相同 → `repairChain` 恒 0 | 与上一轮无交集 → 补丁链 +1 |
| eslint 两条 error | `size=3`（含空消息幻影） | `size=2` |
| eslint 仅文件头 | `size=1`（`sha256("")`） | `size=0` |
| go / cargo / dotnet 全绿 | 各 `size=1`（幻影） | 各 `size=0` |
| 健康 TDD 4 轮（每轮换新错） | `flips=3` → **O 误报** | `flips=0` |
| 对照组（塞回幻影条目） | — | `flips=3`（证明回路能变红） |

**回归位**：`test/sim.mjs` 74b 组 12 条（含 4 种 runner 全绿负样本 + 三条反向约束）、
30f2 组 7 条（P 在 jest 现场能数到补丁链）。端到端在 `test/probe/f-o-oscillation.mjs` 与
`test/probe/p0-jest-chain.mjs`，两个都带对照组。

**顺带修正了一条旧断言**：`golden jest: 换成 TypeError 后集合严格变大` 原来断言
`jestSetB.size === 2 && jestSetA ⊂ jestSetB`，而它成立的唯一原因是那条
`test/pay.test.js|sha256("FAIL")` 幻影条目同时存在于 A 与 B 里 —— 断言把缺陷当成了规格。
已改成「各 1 条、身份不同、互不共享」。

### 10.2 口径矛盾

- `README.md:10` 从「**不解析模型输出**」改为「**不解析模型输出做判据**」，并明确：六个信号
  只读工具事件与用户消息；v0.3.8 起的引用判定是**不参与任何信号判据**的计量读数，只在内存里比对。
- `package.json` description 同步改为「信号判据不读模型输出（仅另有一项不参与判据的引用计量读数）」。

### 10.3 打包与文档索引

`package.json files` 补上 `docs/` 与 `screenshots.json` —— 这两项被 README 的图片链引用
（`raw.githubusercontent.com/.../HEAD/docs/screenshot-*.png`），而 npm 包里没有，
从 npm 安装的读者看到的是一张 404 图。`npm pack --dry-run` 确认两张图与清单文件已进包
（33 files / 577.7 kB）。

`README.md` 的「已知问题」一节补了**历次审查留档**表：REVIEW / ALGO-REVIEW / CODE-REVIEW /
PANEL-AUDIT 四份文档各自解决什么问题、对应哪个版本。这四份共 2400+ 行，此前只能靠
`ls` 发现，README 里一个字都没提。

### 10.4 F4 + F6 + F14：测量白名单、run_code 取参、面板颜色

三条 P1/P2，根因各不相同，但都在「插件最核心的判据有没有可信输入」这条线上。

**F4 —— 白名单从「子串」改成「命令头」。**

旧版 16 个条目全是无锚点的子串正则。实测 7 条常见「非测量」命令里 **6 条**被误判：

| 命令 | 改前 | 改后 |
|---|---|---|
| `git diff --stat` | true | **false** |
| `npm install eslint --save-dev` | true | **false** |
| `cat package.json \| grep jest` | true | **false** |
| `ls node_modules/.bin/tsc` | true | **false** |
| `git log --grep=pytest` | true | **false** |
| `echo "run pytest later"` | true | **false** |
| `ls -la` | false | false |

修法是把 16 条拆成 `MEASURE_HEAD`（每条都锚在命令头），外面套一层允许
`cd X && ` 前缀的壳：`^\s*(?:(?:cd|pushd)\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*)?(?:MEASURE_HEAD)`。
`git diff --stat` 从默认值里**移除** —— 它是只读统计，不改工作区、不产生新事实，
算成验证等于「看一眼改动就算测过了」。需要它的人走 `cfg.measureCommands` 用户追加项。

同时把 `DEFAULT_MEASURE_COMMANDS` 从「字符串数组」改成**已编译的 RegExp** 并导出：
`resolveConfig` 里的 `new RegExp(DEFAULT_MEASURE_COMMANDS, 'i')` 自然退化成
`toRegExp(raw, DEFAULT_MEASURE_COMMANDS, …)`，测试也能直接拿它做正负样本断言。

14 条正样本 + 9 条负样本已进 `test/sim.mjs`（70b 组）。**成对**是关键：只测正样本的话，
把白名单换成 `/.*/ ` 也能全绿。

**F6 —— `run_code` 先抹注释与字符串，真调用走结构化取参。**

旧实现对整段 `code` 原文跑白名单正则：

```
isMeasurement('run_code', { code: '// 下一步要跑 npm test，先把函数补完\nconst x = 1' })  → true
isMeasurement('run_code', { code: 'const hint = "run npm test to verify"' })              → true
```

一行注释就能清零 C 的盲改计数。修法是复用本来为 PTC 写入识别写的 `stripCodeTrivia()`
（注释/字符串里的 `writeFile` 不是写入，同一条纪律），先抹掉再匹配。

**这里有一个必须记住的坑**：抹掉字符串后 `"npm test"` 在骨架里只剩 `""`，
如果只改那一行，`await tools.bash({command:"npm test"})` 这条**真调用**会被判成非测量。
所以真调用必须走 `codeCallArgs()` 的结构化取参，在白名单外单独判：

```js
if (cfg.measureCommands.test(stripCodeTrivia(code))) return true
for (const slice of codeCallArgs(code)) {
  …
  if (innerCommand.length > 0 && cfg.measureCommands.test(innerCommand)) return true
  if (innerCommand.length > 0 && runsProbeScript(innerCommand, cfg)) return true
  if (innerScript.length > 0 && probeScriptName(innerScript, cfg)) return true
}
```

9 条对照已进 `test/sim.mjs`（70c 组），其中「真调用」那一格就是钉这个坑的。

**F14 —— 首动作卡按比例分三档。**

`web/index.html` 的 `$('first').className = 'v good'` 是无条件的，0% 与 100% 在界面上
长得一模一样。改成 `factRate >= 0.5 ? 'v good' : factRate >= 0.2 ? 'v warn' : 'v bad'`，
并补 `.card .v.bad { color: var(--bad); }`（`--bad` 两套调色板里本来就有，只是没有类名用它）。

3 条断言进 `test/panel.mjs`（11g 组）：必须分三档、判据必须是比例本身、`v bad` 必须真有样式规则。
写断言时踩了一次自己的坑：页面里 `$('first').className` 有**两处**（`reported === 0` 的
muted 分支 + 分档那一行），取第一处会把「空状态置灰」误判成「恒绿没修」——
断言必须挑带三元式的那一行。

### 10.5 F5 + F11 + F13 + F12：跨项目洗白、回路身份、引用分母、静音正则

这四条的共同点是**判据的坐标系错了**：白名单看子串不看命令头（F4）、引用看整段不看行（F13）、
测量看命令不看工作目录（F5）、回路身份看命令不看项目（F11）。修法都是把坐标系补上，
而不是调阈值。

**F5 —— 裸命令的管辖范围取会话 cwd。**

`measureDirs(args)` 只读 `args.workdir` 和命令里的路径。裸 `npm test` 两者都没有 →
返回空集合 → settler 走 `dirs.size === 0` 分支 `cleared = s.streakEdits.size`（**清全部**）。
在 projA 跑一次绿的测试，projB 里改完没验证的记录一起被洗白。

修法：`measureDirs(args, cwd)` 与 `createMeasureSettler` 的入参各加一个可选 `cwd`，
调用点传 `session.header?.cwd`：

```js
const workspace = normDir(args?.workdir) || normDir(cwd)
```

`session.header.cwd` 是宿主的公开读法（`dsh-agent-loop/lib/index.js`、
`dsh-api-session-controller/lib/index.js:327` 都取 `session.header.cwd`），不是插件自造字段。
`cwd` 保持可选：老调用方不传就还是旧行为（「命令里没路径 = 管全部」），
但**插件内部一律传**。少传的代价是清洗白，不是多报 —— 保守方向正确。

实测对照（`streakEdits = {c:/projA/src/a.js: 2, c:/projB/src/b.js: 3}`）：

| 调用 | cleared | 剩余 |
|---|---|---|
| `settler(s, {command:'npm test', cwd:'C:/projA'})` | 1 | `c:/projB/src/b.js` |
| `settler(s, {command:'npm test'})`（旧行为） | 2 | 空 |

**F11 —— `measureKey` 把 cwd / workdir 编进 key。**

`measureKey('bash', {command:'npm test'})` 在旧实现里对任何目录都返回 `"bash|npm test"`，
于是两个项目的测试共用一条 O series：「A 项目翻转 → B 项目翻转」被读成「同一条回路在振荡」。

修法：`measureKey(tool, args, cwd)`，`const scope = normDir(args?.workdir) || normDir(cwd)`，
命令非空时返回 `` `${tool}|${script}|${scope}` ``（`scope` 为空则退回旧形状，向后兼容）。

**F13 —— 引用判定逐行建 gram。**

`gramsOf` 按整段文本建 8-gram，每两行之间产生 7 个跨换行 gram。模型复述时换行位置几乎必变，
那些 gram 永远不可能命中 —— 分母里塞了一半它抄不到的东西。

实测一条 C 注入（178 字符）：整段 135 gram、逐行 100 gram，**25.9% 是跨行虚增**；
换成「独有 gram」口径（减去 `FRAME_GRAMS`）后 44 个里只有 9 个可达，**79.5% 不可达**。
于是「只抄了半句」判 `quoted=no`：

| 输入 | 改前 | 改后 |
|---|---|---|
| 逐行照抄观察行 | 8/44 = 0.182 → **no**（差 0.005） | 8/9 = 0.889 → yes |
| 半句照抄 `自上次测量以来已经改了 4 处` | 2/44 = 0.045 → no | 2/9 = 0.222 → **yes** |
| 同义改写 `我已经改了四处代码但还没跑测试…` | 0/44 → no | 0/9 → no（**必须仍然 no**） |
| 全文照抄 | 1.000 | 1.000 |

修法：新增 `gramsOfLines(text)`（逐行 `split('
')` 后各建 gram），
`FRAME_GRAMS` 与 `injectionQuoteRatio` 的**两侧**（注入侧与模型侧）全部改用它。
两侧都要改：只改一侧会让模型侧的跨行 gram 命中注入侧的行内 gram，判据反而放松。

真机日志印证这条的必要性：`cite` 21 条里 `quoted=yes` 只有 3 条，其余 18 条全是 `grams=0/N`
—— 那不是模型没读，是分母不可达。

**F12 —— `直接改` 的 lookahead 扩到一整组。**

`直接改(?!过)` 只挡「过」，于是「我已经直接改完了，你看看」「直接改了那一行，测试过了」
「直接改一下这个函数」三条**全被判成祈使句**，整轮静音 —— 而它们全在陈述已经做的事
或正在做具体改动，没有一条是「授权跳过验证」。扩成
`直接改(?!过|了|完|好|一下|下|这|那|它)`。

实测 6 条：4 条描述性样本从 HIT 变不 HIT；`这个 bug 不用搜索也能看出来` 保持不 HIT；
`直接改吧，别搜了` 仍然 HIT（靠 `别搜` 命中，不是靠 `直接改`）。

**回归位**：`test/sim.mjs` 30a2 / 30a3（F5 + F11，6 条）、70d（F13，4 条）、71 组新增 4 条（F12）。

### 10.6 F7 + 面板两条：跨 turn 失忆、死字段、死路径

**F7 —— 慢变量跨 turn 存活。**

`turn/end` 直接 `state.delete(session)`，`turn/start` 又 `fresh(data.turn)` 全量重建。
于是 O（同一条回路反复翻转）、P（补丁链）、F（同一目标上的错误变种）三个信号的语义
都是跨 turn 的，实现只在 turn 内看。真机日志印证：P 只响过 1 次、F 与 O 各 0 次；
`patchChainThreshold = 3` 要求**单 turn 内**连打三轮才开口，「一轮改一处」的真实节奏永不触发。

修法是给 `fresh(turn, carry)` 加一个 carry 参数，并按一条判据分字段：

> 这个字段描述的是「整个会话的历史」，还是「本 turn 的记账」？

`CARRY` 白名单（`lib/index.js:3058`）：

| 字段 | 为什么跨 turn |
|---|---|
| `measureSeries` | 一条回路翻转几次是慢变量 |
| `errorFamilies` | 一个目标上漂过几种错是慢变量 |
| `failEpisodes` | 同一个失败重复几轮是慢变量 |
| `repairChain` / `lastFailWriteSeq` / `lastFailSet` / `seenFailTargets` | P 的三件套；补丁链可以横跨几个 turn |
| `clock` / `lastSearchClock` / `writeSeq` / `errorSeq` / `failSeq` | 单调计数器 |

计数器必须跟着 carry，不能重新从 0 数：carry 过来的 `lastFailWriteSeq` / `series.lastWriteSeq`
若比新 turn 的 `writeSeq` 大，`s.writeSeq > prevSeries.lastWriteSeq` 恒假 —— 那不是「没变化」，
是坐标系换了原点。反过来 `fired` / `injectionsThisTurn` / `pendings` / `quiet` / `edits` /
`streakEdits` 一律重置：它们是「本 turn 还能说几次」的预算，跨 turn 累积等于永久静音。

`turn/end` 也不再 `state.delete`，而是 `state.set(session, fresh(void 0, s))` ——
保留 CARRY、清空 turn 级。会话真正结束由 `session/disposed` 收拾。

回归位（`test/sim.mjs` 32b / 32c 组 3 条）：三轮拆成 2 + 1 跨 turn，开口只能发生在 turn 2；
对照组证明 turn 2 的预算与 `fired` 确实重置了（A 仍会再响）。

**面板死字段 —— 四个阈值一起摆。**

`advanced.family` / `oscillation` / `patchChain` / `meta` 全都是 **apply 行里的配置值**
（不是运行统计）：`family` = `4/3`（族次数/最少指纹数）、`meta` = `2/1`（futile 阈值/开关）。
过去只画 `family`，另外三个在 API 里透出但界面一个字都不显示 —— 「O 到底几次才开口」
「M 关掉了吗」只能去翻日志。现在 `web/index.html:447-450` 四个一起进 `boot` 摘要，
与 A/B/C 同处一行。

**面板死路径 —— `?raw=1` 从写死改成常量。**

`lib/panel.js` 新增 `export const PANEL_API_VERSION = 4`，注释写明「改 `/api` 的字段形状就要 +1」。
`?raw=1` 分支由写死 `version: 3` 改为 `version: PANEL_API_VERSION`。

配套改了那条测试：过去钉死 `raw.body.includes('"version": 3')`，于是常量涨到 4 时
测试红在「版本号不对」而不是「契约变了」—— 那条信息没有用。现在断言**常量本身**
（`raw.body.includes('"version": ' + PANEL_API_VERSION) && PANEL_API_VERSION >= 4`），
守住的是「raw=1 回的是版本探针，且版本号与导出常量一致」。

### 10.8 F10：`reported > total` 改成收尾求交

`reported` / `turned` 过去是**增量累加**：见到 inject 行时若 `outcomeInjs` 里已有这个 inj
就 `+1`，见到 outcome 行时若 inj 是新的也 `+1`。这套写法隐含一个前提：**注入行永远排在
outcome / change 行之前**。

日志轮转跨界、片段拼接、`cat` 两段日志到一起时，这个前提会破。实测把 outcome 行放到
inject 行之前：`injects.total=1` / `reported=2` / `silent=-1` —— 面板上「沉默 0 次」与
「只注入过 1 次」同时成立。

修法：删掉两处增量累加，收尾时按集合求交（`countOverlap(seen, known)`，只数**真正存在的
注入**）。求交天然满足 `0 ≤ reported ≤ total`，且**不需要知道行的先后** —— 顺序从「前提」
降级成「不影响结果」。

顺带修掉一个更隐蔽的情形：整段日志只剩 outcome 行（inject 行被轮转掉）时，旧写法数
`outcomeInjs.size` 会得到「注入 0 次、报告 3 次」；求交得 0。

回归位：`test/panel.mjs` 11h 组 3 条（顺序反转）+ 11i 组 1 条（残缺片段）。
**已验证能变红**：把旧的增量累加临时放回去，11h 立刻红在 `total=1 reported=2` / `silent=-1`。

### 10.9 未在本次处理

无。17 条缺陷全部落地。

剩下的是**观察项**而不是缺陷，记在这里避免下次重新论证：

- **TUNE-1..3**（`oscillationThreshold` 3→2 / `patchChainThreshold` 3→2 /
  `repeatFamilyThreshold` 4→3）在 F7 修好之后才有意义 —— 跨 turn 失忆曾把 P 的触发
  频率压到接近 0，那时降阈值等于在错误的基线上调参。现在慢变量能跨 turn 攒，
  需要重新采一轮真机数据再定，不能凭现有日志推。
- **`failureSetOf` 的长尾 runner**（phpunit / rspec / gradle / swift-testing）没有专门
  的形态适配，走通用 `EXC_TYPE` + `looksLikeFailure` 通道。它们不是错，只是没被
  逐字核对过；真机日志里出现再补，不要凭想象加正则。
- **`turnState`（367 行）/ `commitSeen`（306 行）/ `createMeasureSettler`（285 行）**
  三个长函数没有拆。拆它们会动到 P/O/F 的状态机，风险高于收益 —— 现有注释密度足够
  读懂，且每个分支都有测试钉住。留作「下次要改这几处时顺手拆」。
