# 已知问题留档（KNOWN ISSUES）

> 本文件记录 **当前版本里已知但尚未解决** 的问题，按「影响面 × 可观察性」分级。
> 这里每一条都经过实测或逐行核对，并带代码位置；写下来是为了让下一轮审查不再把它们当成新发现重捞一遍。
>
> - 对应版本：0.3.6（`package.json` 未提交工作区）
> - 用例基线：sim 379/379（默认 / posix / linux 三套变体各一遍）、panel 100/100、client 16/16、slow 101/101；`npm run verify` 1554 PASS / 0 FAIL
> - 相关文档：`README.md` 的「适用范围与边界」记录的是**设计上接受的边界**，本文件记录的是**实现上尚未修掉的问题**；`CODE-REVIEW.md` 是历次审查的原始记录，已关闭的条目不在本文件重复。

## 怎么用这份文件

1. **不阻断发布**：P0 已全部关闭，下面的条目都不阻断发版。但每修一条就删掉对应小节 —— 留着过期条目比没有更糟。
2. **不要凭本文件改阈值**：SIG 组的结论是「记账层错」，不是「阈值不对」。调阈值只会把同一个缺陷换个症状。
3. **修复必须带回归测试**：这轮 12 条缺陷里有 9 条属于「只在特定形态下才坏」，读源码读不出来，只能靠用例钉住。

## 分级

| 级别 | 含义 | 是否阻断发布 |
|---|---|---|
| P2 | 真实缺陷，影响正确性或可观察性，但不在主路径上 | 否 |
| P3 | 已知的粗糙实现，方向明确（漏报或钝），代价可接受 | 否 |
| SIG | 信号判据/阈值的价值问题，需先改结构再谈数值 | 否（但影响卖点成立与否） |
| 待验 | 数值调整，前置条件未满足 | 否 |

---

## 总览

| ID | 标题 | 级别 | 位置 |
|---|---|---|---|
| PANEL-1 | 日志尾部按解码后长度回算字节偏移，非法 UTF-8 会吞掉整条 inject | P2 | `lib/panel.js:661-669` |
| PANEL-2 | CSP 含 `script-src 'unsafe-inline'` | P2 | `lib/panel.js:796-804` |
| PANEL-3 | 500 回显 `error.message`，泄漏绝对路径 | P2 | `lib/panel.js:841` |
| PANEL-4 | `?raw=1` 写死 `version: 3` | P3 | `lib/panel.js:830` |
| PANEL-5 | `logCache` 是模块级单例，只缓存一个日志文件 | P3 | `lib/panel.js:625` |
| PANEL-6 | `finish()` 每次都全量排序算中位数 | P3 | `lib/panel.js:292-297` |
| TOOL-1 | `judge-health` 的分母与面板 `instrumented` 不等 | P3 | `scripts/judge-health.mjs:87` |
| TOOL-2 | `lint` 用整词计数冒充可达性 | P3 | `scripts/lint.mjs:49-70` |
| TOOL-3 | `pack-check` 对不存在的路径静默跳过 | P2 | `scripts/pack-check.mjs:36` |
| ENG-1 | `engines.dsh` 只有下界没有上界 | P2 | `package.json:55` |
| ENG-2 | 多会话并发与 `session/disposed` 零覆盖 | P2 | `test/sim.mjs` |
| ENG-3 | 用例数漂移（0.3.6 已改对，但无脚本校验） | P3 | `README.md:415` 等 |
| SIG-1 | `state` 按 turn 重建，O/P/F 永远看不到跨 turn | P2 | `lib/index.js:2639` |
| SIG-2 | `errorTargetOf` 抽不出 target，F 的错误族建不起来 | P2 | `lib/index.js:1124` |
| SIG-3 | 一条 FAIL 行被记成两条失败条目，P 的收缩判据失真 | P2 | `lib/index.js:1612` |
| SIG-4 | `run_code` 里手写断言的测量不可见 | P3（刻意） | `lib/index.js:696-703` |
| SIG-5 | ~~`errorTargetOf` 把 `//` 注释与 URL 当路径~~（0.3.6 已关闭，见下方「已关闭」） | 已关闭 | `lib/index.js:1025` |
| SIG-6 | 裸相对路径不落地（绝对路径形态已修，仅剩无 workdir 的相对路径） | P1/P2 | `lib/index.js:858` |
| SIG-7 | `measureKey` 对无命令参数的测量塌成同一条 series | P2 | `lib/index.js:937` |
| SIG-8 | `isMeasurement` 对 `run_code` 仍按整段文本匹配命令名 | P2 | `lib/index.js:689` |
| SIG-9 | 单条超长行（>16 KB）的解析代价 | P2（现实中够不到） | `lib/index.js:1612` |
| VAL-1 | C 的注入有 61.9% 落在末班车 | SIG | `lib/index.js:3361-3367` |
| VAL-2 | B 的末班车比例更高（69.0%） | SIG | — |
| VAL-3 | A 覆盖窄，且日志无 `dir=` 无法估误报率 | SIG | `lib/index.js:2252` |
| VAL-4 | 「收工闸」受 pre-step 约束，做不了 | SIG（设计限制） | — |
| TUNE-1 | `oscillationThreshold` 3→2 未验证 | 待验 | `lib/index.js:276` |
| TUNE-2 | `patchChainThreshold` 3→2 未验证 | 待验 | `lib/index.js:278` |
| TUNE-3 | `repeatFamilyThreshold` 4→3 未验证 | 待验 | `lib/index.js:273` |
| IDEA-1 | C-3 跨 turn 升级未实现 | 提案 | — |
| DOC-1 | ~~F 与 M 未标实验性~~（0.3.6 已关闭） | 已关闭 | `README.md:121` |
| ALG-1 | ~~失败的测量被当成「验过了」，A 不重新武装~~（D5/D13，0.3.6 已关闭） | 已关闭 | `lib/index.js:2185、:2210` |
| ALG-2 | ~~`fired.C` 被 F/P/O/M 顺手加满~~（D1，0.3.6 已关闭） | 已关闭 | `lib/index.js:3363` |
| ALG-3 | ~~`fired.O` 全库零读取点~~（D10，0.3.6 已关闭） | 已关闭 | `lib/index.js:3461` |
| ALG-4 | ~~C 的指纹恒为空，面板数不到次数~~（D14，0.3.6 已关闭） | 已关闭 | `lib/index.js:3156` |
| ALG-5 | ~~`quiet` 把 M 一起静音~~（D15，0.3.6 已关闭） | 已关闭 | `lib/index.js:3259` |
| ALG-6 | ~~pytest short summary 被 `AGGREGATE_LINE` 整条吃掉~~（D2，0.3.6 已关闭） | 已关闭 | `lib/index.js:1399` |
| ALG-7 | ~~进度行方向判反，同一失败按图案换身份~~（D3，0.3.6 已关闭） | 已关闭 | `lib/index.js:1486` |
| ALG-8 | ~~无退出码时扫不到失败行就默认成功~~（D7，0.3.6 已关闭） | 已关闭 | `lib/index.js:1589` |
| ALG-9 | ~~兜底整段哈希把进度仪表写进指纹~~（D9，两侧都已关闭） | 已关闭 | `lib/index.js:1345` |

---

## 一、面板（`lib/panel.js`）

### PANEL-1 日志尾部按解码后长度回算字节偏移，非法 UTF-8 会吞掉整条 inject — P2

`absorb()` 先整段解码，再按字符串长度回算「已消费字节数」：

```js
const text = buffer.toString('utf8')        // lib/panel.js:661
const cut = text.lastIndexOf('\n')          // :662
const head = text.slice(0, cut + 1)         // :668
logCache.tail = buffer.subarray(Buffer.byteLength(head, 'utf8'))  // :669
```

非法 UTF-8 序列在 :661 被替换成 U+FFFD（3 字节），而原字节可能是 1–4 字节。于是
`Buffer.byteLength(head, 'utf8')` 与真实消耗的字节数不等 → 下一次增量的起点漂移，
**后续整条 inject 记录被跳过**。真机探针在人为插入非法字节的日志上复现 2/3 次。

注意 `lib/panel.js:616-619` 的注释自称「tail 存原始字节，切在多字节字符中间时先解码会造出替换字符」——
这个判断本身是对的，但 :661 就是先解码了，注释与实现矛盾，读代码的人会被误导。

**修法**：切分放在字节层，不要 decode 再回算。

```js
const cut = buffer.lastIndexOf(0x0a)          // 找最后一个换行的字节位置
const head = buffer.subarray(0, cut + 1)
logCache.tail = buffer.subarray(cut + 1)
```

**验收**：日志中间插入 `0xC3 0x28`（非法两字节序列），后面跟一条完整 inject 行，断言该行仍被解析出来。

### PANEL-2 CSP 含 `script-src 'unsafe-inline'` — P2

`lib/panel.js:796-804` 的六项里，`script-src 'unsafe-inline'` 让 CSP 对 XSS 基本失效
（`default-src 'none'` + `connect-src 'self'` 仍挡住了数据外带，所以不是可直接利用的洞）。
页面完全内联（`web/index.html` 里没有 `src=` / `href=` / `@import` / `url()`），
所以这行是「内联」的代价，不是疏忽。

**修法**：页面是静态的，用 hash 最省事 —— 构建时对 `<script>` / `<style>` 内容算 sha256，
写进 `script-src 'sha256-…'`，去掉 `unsafe-inline`。代价是每次改前端都要重建 hash，
需要一个生成步骤。

**验收**：CSP 头里没有 `unsafe-inline`，页面功能与样式不变。

### PANEL-3 500 回显 `error.message` — P2

`lib/panel.js:841` 把异常文本原样写回响应体。`readAggregate` 抛出的错误里带
`cfg.logFile` 的绝对路径 —— 面板在有些部署下经 relay 暴露，读 `/better-debug/api`
就能拿到用户名与目录结构。

**修法**：响应只写 `{ ok: false, error: 'internal' }`，细节走 `record()` 进日志。

### PANEL-4 `?raw=1` 写死 `version: 3` — P3

`lib/panel.js:830`：`JSON.stringify({ id: 'dsh-better-debug', version: 3 }, null, 2)`。
这个接口的用途是「确认插件真的挂上了」，写死版本号会让升级后的人无法从响应判断装的是哪一版。

**修法**：`createRequire` 读 `package.json` 的 `version`，或构建时注入常量。

### PANEL-5 `logCache` 是模块级单例 — P3

`lib/panel.js:625` `let logCache = { … }`，`resetCache()` 在 :675 重建它。

三个后果：只缓存一个文件（配置里换了 `logFile` 就整份重读）、同一进程里两个插件实例
互相踩（后注册的把前一个的 tail 当自己的）、测试之间无法隔离。

**修法**：把 cache 移进 `registerPanel` 的闭包（每实例一份），key 用 `file + ino`。

### PANEL-6 `finish()` 每次都全量排序算中位数 — P3

`lib/panel.js:292-297` 的 `median()` 走 `[...values].sort(...)`，:569 的
`medianSteps: median(stepsToTurn)` 每次 `finish()` 都调一次（:606 与 :719 两处入口）。
70 万条注入时实测堆峰 +158.8 MB，耗时线性于 n log n。

**修法**：`stepsToTurn` 的取值范围很小（受 `changedWindow` 限制），换成定长直方图；
或只在真正需要时算一次并缓存（带 size/mtime 失效）。

---

## 二、脚本与工程

### TOOL-1 `judge-health` 的分母与面板 `instrumented` 不等 — P3

`scripts/judge-health.mjs:87` 用 `injects.filter(r => r.signals.includes('C'))`，
分母是「全部 inject 行」；而面板的 `instrumented`（`lib/panel.js:380`、:488-489、:565）
只统计**确实带 inj 关联**的那些。两个分母在缺 `inj` 字段的旧日志上会差出十几个百分点，
同一个日志在面板与体检脚本里给出不同的 C 占比。

**修法**：`judge-health` 统一按 `instrumented` 口径取分母，与面板对齐。

### TOOL-2 `lint` 用整词计数冒充可达性 — P3

`scripts/lint.mjs:49` 只抓顶格声明（:56 跳过缩进行），:54-70 在原始文本里数整词出现次数，
`>1` 就算被引用。文件头 :13-16 自己写明这是**漏报方向**（宁可漏判死代码，不误报）。

方向是对的（误报死代码比漏报更贵），代价是「导出但零调用」的符号查不出来。
**修法**：接 `eslint no-unused-vars`，或加 `// @ts-check` + `tsc --noEmit` —— 一次性把这类问题变成编译错误。

### TOOL-3 `pack-check` 对不存在的路径静默跳过 — P2

`scripts/pack-check.mjs:36`：

```js
if (!existsSync(join(ROOT, clean))) continue
```

于是 `package.json` 的 scripts 里把 `test/sim.mjs` 打错成 `test/smi.mjs`，
发布契约检查照样全绿 —— 而这条检查存在的全部意义就是抓这类错。
:42 起的四条静态必需项是后来补的补丁，覆盖不到这个面。

**修法**：token 含 `/` 且不以 `-` 开头但文件不存在 → 直接报错并非 0 退出。
（当前过滤条件已经足够窄，不会把 `node --test` 之类误判。）

### ENG-1 `engines.dsh` 只有下界没有上界 — P2

`package.json:55` `"dsh": ">=0.2.1-rc.5"`。DSH 还在 0.x，cordis 服务名、`ctx.inject` 语义、
事件字段都改过（本插件自己就因为 `lsp_diagnostics` 的过时事实改过 6 处）。
装上不兼容的宿主不会报错，只会**静默不工作** —— 最难排查的一类故障。

**修法**：加 `<0.4.0`（或当前主测版本的下一个次版本），并在 README 里写明主测版本。

### ENG-2 多会话并发与 `session/disposed` 零覆盖 — P2

实测 `grep`：`test/sim.mjs` 里 `disposed` 0 命中、`sessions.size` 0 命中。
而 `lib/index.js:3064-3069` 的 `state.delete(session)` + `seen.delete(session.id)`
是唯一释放路径，写错就是内存泄漏或「卸载后还在注入」。

**修法**：两条用例 ——

1. 两个 `sessionId` 交替跑 turn，断言各自的 `blindWrites` / `fired` 互不影响；
2. 触发 `session/disposed` 后再来一个 step 事件，断言零注入且 `state.size === 0`。

### ENG-3 用例数文档漂移 — 已关闭（0.3.6）

发现时实测 sim **329**，而 `README.md:415`、`README.en.md:463`、`CHANGELOG.md:52` 与 :56
写的是 325（P0 那轮新增的 4 条用例没同步）。0.3.6 已把这四处一并改成 329，
后续 P1 又扩到 **379**（同四处已同步）。

留在这里是因为**漂移机制还在**：用例数只写在文档里，没有脚本从 `test/*.mjs` 反算校验。
下一轮加用例仍可能再次漂移。若要做，就在 `scripts/pack-check.mjs` 里加一条：
跑三份测试取 `N/M passed`，与 README 里的数字比对，不一致即 fail。

---

## 三、结构性判据缺陷（`lib/index.js`）

这一组是**真正的技术债**，共同点是「判据本身没错，但能看到的数据不够」。

### SIG-1 `state` 按 turn 重建，O/P/F 永远看不到跨 turn — P2

`lib/index.js:2639` 的 `const fresh = (turn) => ({ … })` 每个 turn 重建全部状态，
`turn/end` 时 `lib/index.js:2810` 直接 `state.delete(session)`（`session/disposed` 走 `lib/index.js:3064-3069` 同一条路）。其中：

| 字段 | 位置 | 语义上应该跨越 |
|---|---|---|
| `errorFamilies: new Map()` | `lib/index.js:2720` | 整个会话（错误族是慢变量） |
| `measureSeries: new Map()` | `lib/index.js:2729` | 整个会话（O 判的是同一条回路反复翻转） |
| `repairChain: 0` | `lib/index.js:2731` | 整个会话（补丁链可以横跨几个 turn） |
| `lastFailSet: new Set()` | `lib/index.js:2735` | 上一次测量，不是本 turn 的上一次 |

结果：**O / P / F 的语义是跨 turn 的，实现只在一个 turn 内看**。

实测（本机真实日志 `~/.dsh/logs/better-debug.log`，0.3.0 之后 2.8 天）：
A 9 / B 15 / C 48 / F 1 / O 0 / P 0 / M 10。

按会话级重放模拟（同一份 measure 流，把 `flips` 与连续失败段提到 session 级）：

| 判据 | 阈值 | 全量命中 | 0.3.0 后命中 |
|---|---|---|---|
| O | 2（clamp 下限） | 1 | 1 |
| O | 3（当前默认） | 0 | 0 |
| P | 2 | 3 | 1 |
| P | 3（当前默认） | 1 | 0 |

全量数据里最长连续失败段只有 **4**。⇒ **降到 clamp 下限也救不活**，问题在记账层，不在阈值。

**修法（0.4.0 级，60–100 行 + 测试）**：把 `measureSeries` / `repairChain` / `lastFailSet` /
`errorFamilies` 搬到 session 级（在 `lib/index.js:2639` 的 `fresh()` 之外新建 `sessionState`，
:2672 的 `turn/end` 只清 turn 级字段），并补「跨 turn 累积」的用例。

### SIG-2 `errorTargetOf` 抽不出 target，F 的错误族建不起来 — P2

`lib/index.js:1124` 的 `errorTargetOf(text)` 从报错文本里抽路径。收集端
`lib/index.js:3008-3024` 组 `工具|目标|指纹`，`lib/index.js:3033` 的
`const familyKey = target.length > 0 ? 工具 + '|' + target : ''` —— **抽不出 target 就不进族**。

实测抽不出的两个高频形态：

- `old_string was not found in file` —— 编辑失败但文本里没有路径；
- `npm ERR! code ELIFECYCLE` 这类没有文件位置的构建错误。

于是 F 在真实数据里只触发过 1 次，而且那次是跨错误计数凑出来的，不是真的「同一个目标在漂移」。
**F 实际上一直由 B 在替代**（B 的 key 是 `工具|目标|指纹`，F 是 `工具|目标`）。

**修法（约 30 行）**：`lib/index.js:3007` 的收集端补兜底 —— `args.path` / `args.file_path` / `args.command`
里第一个像路径的 token。工具调用的参数比报错文本可靠得多。

### SIG-3 一条 FAIL 行被记成两条失败条目，P 的收缩判据失真 — P2

`lib/index.js:1612` 的 `failureSetOf(text)` 从一个输出块里抽失败条目。
jest 风格的输出会同时抽出「`test/sim.mjs`」与「`C:/x/test/sim.mjs:41:7`」两条
（FAIL 行一条、栈帧里的 `at` 行一条）。于是同一份输出在不同次运行里给出不同的集合基数，
P 的 `shrunk` / `unchanged`（`lib/index.js:2364`、`:2362`）永远判不出来 ——
收缩要求当前集合是上一轮的**真子集**，而集合本身不稳定。

**修法**：`failureSetOf` 里对「同一 file:line 归属」的条目做归并，只保留首个；
或按 `(file, line)` 归一化后再取集合。

### SIG-4 `run_code` 里手写断言的测量不可见 — P3（刻意的取舍）

0.3.6 已让 `run_code` 进得了测量（`lib/index.js:672` 的 `classifyTool`、
:677-683 的 `isMeasurement` 只认 `cfg.measureCommands`），但**故意不认** `measureIntent`：
后者的默认正则（`lib/index.js:156`）含裸 `test|verify|measure|diagnos`，对整段 `code` 测
等于「注释里提到测试就算跑过测试」，会把 C 直接洗白。

代价：`run_code` 里用 `node -e` 手写断言那一类不算测量。方向是「宁可漏认，也不误清」，
与 README 里「测量判据双向不对称」那条边界一致。

### SIG-5 `errorTargetOf` 把 `//` 注释与 URL 当路径 — 已关闭（0.3.6 未发布段）

原文：`lib/index.js:1124` 的 `errorTargetOf(text)` 从报错文本里抽路径，内部走
`lib/index.js:1034` 的 `matchSourceToken()`，对 `//` 前缀与 scheme 没有判断：

| 输入 | 修复前 | 修复后 |
|---|---|---|
| `Error: boom\n    at // see src/a.ts:12:3` | `// see src/a.ts` | `""` |
| `Error: boom\n    at foo (//comment src/b.ts:3:1)` | `//comment src/b.ts` | `""` |
| `Error: fetch failed https://a.b/c.ts` | `""` | `""`（方向安全，未变） |

第一行会让 B 与 F 的目标键变成一个**注释里的短语** —— 同一个报错换个注释就换了目标，
episode 被拆散、F 的错误族永远堆不到 3 种指纹。

**实际修法（比原计划改了地方）**：原计划是「抽 token 前剔掉 `//` 之后的行尾内容」，
落地时发现真正的原因在候选生成器：`absolute` 正则的根相对分支 `\.{0,2}\/` 放行 `//context`，
而它比同一段里真正的 `C:/work/src/b.js` **更靠左**（index 0 vs 10）—— 单纯过滤候选会让整段
返回空串（实测 `'// context\nC:/work/src/b.js'` → `""`，真路径一起丢）。两处都改才对：

1. `lib/index.js:1025` 新增 `inLineComment(text, index)`：只按「同一行、token 起点之前」判注释，
   所以跨行的 V8 栈帧不受影响；`://` 里的 `//` 不算注释起点。
2. `lib/index.js:1044` 的 `absolute` 正则加 `(?!\/\/)`，让 `//` 不进根相对分支；
   否则注释过滤一杀就把后面的真路径一起杀掉。
3. 裁决循环里对候选加 `if (inLineComment(raw, cand.index)) continue`。

**回归用例**：`test/sim.mjs` 组 82，7 条（两条注释反例 + 四条反向 + 一条纯 URL）。
反向断言必须用 `samePath()` 比较、期望值写**原始大小写**（`C:/work/src/a.js` 而不是
`c:/work/src/a.js`）—— 大小写折叠是平台语义（`CASE_INSENSITIVE`），写死小写只在 Windows 上过，
posix/linux 变体里 `errorTargetOf` 不折叠，直接红。这条踩过一次：单跑 `node test/sim.mjs` 370/370 全绿，
`npm run verify` 里 368/370 两红，就是这两个期望值。
### SIG-6 裸相对路径不落地，测量管辖范围为空 — P1/P2（形态相关）

`lib/index.js:858` 的 `measureDirs` 对**没有 workdir** 的命令里出现的相对路径刻意不猜：

| 调用 | 结果 | 说明 |
|---|---|---|
| `{command:'npm test -- src/a.test.js'}` | `[]` | 无法知道相对哪个目录 |
| `{command:'npm test -- src/a.test.js', workdir:'C:/w'}` | `['c:/w']` | ✅ 0.3.6 起按 workdir 落地 |
| `{code:"await tools.bash({command:'npm test -- src/a.test.js', workdir:'C:/w'})"}` | `['c:/w']` | ✅ γ 已覆盖 PTC 形态 |
| `{command:'npm test -- C:/a.ts'}` | `['c:']` | ⚠️ 盘符根，靠 `BARE_DRIVE` 守卫只做精确匹配 |

前两行是**设计取舍**（不猜 = 少清一层，误判方向安全）；第三行已修；第四行是 P0 修过的守卫，
只在「真的只想清 C 盘根下的文件」时才有用 —— 实际上等价于 `cleared=0`。
**残余问题只有一个**：命令里给绝对路径（`npm test -- C:/a.ts`）时管辖范围塌成盘符根，
而 `BARE_DRIVE` 守卫让它精确匹配不到任何具体文件 ⇒ 该测量清不掉任何盲改。

**修法（约 10 行）**：`dirOfMatch` 对「末段不含 `.` 且长度 ≤ 3」（即盘符根）的候选返回空，
让 `dirs` 为空集而不是 `{'c:'}` —— 空集走 `dirs.size === 0` 分支，整轮清空（语义正确：命令里只有
一个文件，无法知道改了哪些，按「不确定」处理反而更宽松）。

### SIG-7 `measureKey` 对无命令参数的测量塌成同一条 series — P2

`lib/index.js:937` 的 `measureKey(tool, args)` 依次读 `command` → `script_path` → `code`，都没有就返回
`工具 + '|'`。实测：`measureKey('ops_write', {})` → `"ops_write|"`、
`measureKey('ops_read_files', {path:'C:/work/src/a.ts'})` → `"ops_read_files|"`、
`measureKey('lsp_diagnostics', {path:'C:/w/a.ts'})` → `"lsp_diagnostics|"`。

后果：**同一个工具的所有读/诊断操作共享一条 O series**。O 判的是「同一条回路反复翻转」，
于是「对 a.ts 跑诊断失败 → 对 b.ts 跑诊断成功」会被读成同一条回路的 `fail→ok`，翻转计数失真。
实际影响有限（诊断类操作很少构成「验证回路」），但 `lsp_diagnostics` 是真测量工具，
它在多文件项目里天天命中这条。

**修法（约 5 行）**：补一档 `path` / `file_path` 回退，取 `dirOf` 之前的原始值（文件级而不是目录级 ——
O 判的是同一条回路，同名目录不同文件不是同一条）。

### SIG-8 `isMeasurement` 对 `run_code` 仍按整段文本匹配命令名 — P2

`lib/index.js:696-703` 的 `isMeasurement` 在 `run_code` 分支只看 `cfg.measureCommands.test(code)`
（`lib/index.js:133-153` 的 17 条交替，含裸 `jest` / `pytest` / `tsc` / `eslint` / `mypy`）。
注释与字符串里出现工具名同样算测量（0.3.6 实测）：

| code | 现在 | 应该 |
|---|---|---|
| `// 回头用 jest 跑一下这个用例` | 算测量 | 不算 |
| `const p = 'node_modules/jest/bin/jest.js';` | 算测量 | 不算 |
| `// TODO: tsc 太慢` | 算测量 | 不算 |
| `await tools.bash({command:'npm test'})` | 算测量 ✅ | 算 |

> 订正（0.3.6 复核）：本节早期版本还记了「`tools.bash({command:'npm test'})` 反向漏认」。
> 实测不成立 —— `DEFAULT_MEASURE_COMMANDS` 的 `npm` 交替没有行首锚点，命令包在调用里照样命中。
> 所以这里**只剩误认一个方向**，代价是 C 被洗白（注释里提到测试就当成测过了）。

**修法（约 10 行）**：复用已有的 `stripCodeTrivia()`（`lib/index.js:807`，0.3.6 新增）
先抹掉注释与字符串，再在剩余文本上匹配。`stripCodeTrivia` 是为 PTC 写入识别写的，函数已经在了；
写入侧已用它消掉同类误报（见 CHANGELOG「PTC 写入识别把源码文本当写入」），测量侧还没接。

### SIG-9 单条超长行（>16 KB）的解析代价 — P2（现实中够不到）

`failureSetOf` 在无空行的单块输入上会退化：6400 行 / 605 KB 实测 **1279 ms**（`settle()` 里
`frames.filter` 反复扫）。宿主对工具输出有 16 KB 截断，所以只有 `run_code` 的返回值能超过这个量级。
现实影响接近 0，列在这里是为了说明「为什么不做流式解析」。

---

## 四、信号价值的实测结论

> 口径：**强证据转向** = 注入后的窗口内出现了 `class` 属于 `verify` / `search` / `method`
> 的动作；**末班车** = 注入之后本 turn 没有更多事件（下一次请求就是收工）。
> 早期版本只统计「窗口内已判定」的注入，会系统性高估（末班车全被排除），下面是全样本口径。

### VAL-1 C 的注入有 61.9% 落在末班车 — SIG

| 分组 | 注入数 | 强证据转向 | 开口后仍有测量 | 末班车 |
|---|---|---|---|---|
| 纯 C | 174 | 15（8.6%） | 27（15.5%） | **112（64.4%）** |
| 不含 C | 71 | 10（14.1%） | 16（22.5%） | 44（62.0%） |
| C + 其它 | 7 | 4（57.1%） | 6（85.7%） | 0 |

C turn 的最后一个事件里 142/158 是 inject-C，只有 16 条以 measure-ok 收尾。
这不是「噪音」，而是**劝阻失败**：模型看到提醒后直接收工。所有信号共享同一个盲点 ——
**都在动手时开口，而伤害发生在收工时**。

另一个更大的问题是**该开口却没开口**：183 个「已上膛」的 turn 里 68 个最终零注入，
其中 60 个整 turn 一条注入都没有（另外 8 个被 A/B 的互斥压掉）。
开口组强转向 10.4% / 有测量 17.4%；未开口组 2.9% / 14.7% ——
**C 开口是有效的（3.6 倍），缺陷是漏开口，不是开口太多。**

### VAL-2 B 的末班车比例更高（69.0%）— SIG

42 条注入、强证据转向 14.3%、末班车 69.0%，同现场重复 0。
B 的判据（同一 `工具|目标|指纹` 在连续失败里重复 N 次）本身很少误报，
但它命中的时机比 C 更晚 —— 连续失败到第 2 次时，模型往往已经在这个 turn 的尾声。

建议**先只加一个面板指标**（B 开口后本 turn 是否还有测量），不动行为。

### VAL-3 A 覆盖窄，且日志无 `dir=` 无法估误报率 — SIG

A 是**唯一开口早、留得住动作空间**的信号：注入 25 条、强证据转向 28.0%、
开口后测量 44.0%、末班车仅 32.0%、同现场重复 0。

但它只能看见「同一个文件改 N 次」。`worstEdits < 3` 的场景占了 C 的 170/181；
其中「改了 ≥3 个文件但每个都不到 3 次」有 48 条（26.5%）—— A 完全看不到多文件铺开式盲改。

**想扩可行域（同目录第二档），但日志里没有 `dir=` 字段，无法估计误报率。**
⇒ 先补日志字段（`dir=` 或 `top=`），跑一周拿到误报基线再动。**不拿 A 做实验。**

### VAL-4 「收工闸」受 pre-step 约束，做不了 — SIG（设计限制）

理想修法是「turn 即将结束时、若本 turn 有 `blindWrites` 且零测量，再开口一次」。
插件挂在 `pre-step` 上，**无法预知当前这次请求是不是最后一次** —— 没有「即将结束」的信号。

替代方案只有跨 turn 升级（IDEA-1）。列在这里是为了说明：末班车问题不是没想过，
是**当前架构下没有干净的解法**。

---

## 五、待验证的阈值调整

三条都在 SIG-1 的结论之下 —— **先搬 session 级，再谈数值**。现在调只会把缺陷换个症状。

| ID | 键 | 现值 | 建议 | 位置 |
|---|---|---|---|---|
| TUNE-1 | `oscillationThreshold` | 3 | 2（clamp 下限） | `lib/index.js:276` |
| TUNE-2 | `patchChainThreshold` | 3 | 2 | `lib/index.js:278` |
| TUNE-3 | `repeatFamilyThreshold` | 4 | 3 | `lib/index.js:273` |

模拟已证明：**在 turn 级记账下，把 O/P 压到 clamp 下限仍然命中 0–1 次**（见 SIG-1 的表）。
所以这三条的前置条件是 SIG-1 落地。

---

## 六、未实现的提案

### IDEA-1 C-3 跨 turn 升级 — 提案

上 turn 的 C 之后，如果既没有测量也没有转向，本 turn 第一次写入前补一句。
估算代价约 **+10% 注入量**（202 条 vs 181 条），收益是覆盖 60 个「上膛但沉默」的现场。

**上线顺序**：单独一个 PR，先只看注入量与末班车比例两个指标，不要与其它改动混在一起。

### DOC-1 F 与 M 未标实验性 — 已关闭（0.3.6）

原文：`README.md:121-132` 只把 **O 与 P** 标成了实验性（`README.en.md:132-144` 同），
但实测 F 只触发 1 次（且是凑出来的，见 SIG-2）、M 的建议人群口径也不稳
（`futile >= 2` 的 10 个 turn 基线 30%，全量 92 turn 是 53.7%）。
`web/index.html:451-462` 面板柱标题只标了 O/P。

**0.3.6 已做**：两个 README 的信号表给 F 加 `*实验性*`，小节标题由「O 与 P 是实验性信号」
改为「F / O / P 是实验性信号」并写清 F 的根因（SIG-2）；`web/index.html` 的 F 柱
与 F 阈值行加「· 实验性」；`assets/stuck-gate/SKILL.md` 在「与插件的信号的关系」里
补了三行说明。M 不改标记，改为在「适用范围与边界」里补一句统计基线不稳的告警。

---

## 六·补、ALGO-REVIEW 第一批（D1 / D5 / D10 / D14 / D15）— 已关闭（0.3.6 未发布段）

这五条来自 `ALGO-REVIEW.md` 的 D1–D15 清单（15 条，本批处理 5 条）。它们都不是「算错了」，
而是**节流判据与信号语义不一致**：状态被不该清的事件清掉、守卫被不该放行的事件放行、
计数被不该计的信号计满。共同后果是同一信号在真实会话里静默失能，而单元测试全绿。

### ALG-1 = D5/D13　失败的测量被当成「验过了」

`lib/index.js:2210` 现在：`if (ok && (cleared > 0 || dirs.size === 0)) s.fired.A = 0`。

旧口径两级错误：① 解除上膛的 `settled`（`lib/index.js:2185` 附近）与 `fired.A` 的重新武装都不看 `ok`，
「改 3 处 → 跑一次红的测试 → 再改」只响一次 A；② 解除上膛把 `blindWrites` / `ptcWrites` 无条件清零，
失败的测量把盲改计数洗白（这正是 D13）。

**第一版修法把 `ok &&` 加到全流程，5 条既有用例红**：`A: 失败的测试仍是有效测量`、
`P 反例：失败面在收缩（10→9→8→7）`、`P 反例：逐个修独立文件（换现场）`、P1-11、组 72。
诊断是切太宽 —— A/P 的语义是「中间**没有任何测量**」，跑一次红的测试也算测过，
`streakEdits` 必须照常清。最终拆成两个变量：

- `touched`：实际删掉几条现场，**不看 ok**（清账依据）
- `cleared`：**只在 ok 时**累加（重新武装依据）
- 解除上膛：`if (settled || touched > 0)`；重新武装 A：`if (ok && (cleared > 0 || dirs.size === 0))`

同步改了三条既有断言（它们是实现变更的验收点，改断言不等于放宽测试）：
`test/sim.mjs` 的 P1-11 由 `hits.length === 2` 改 1（注释重写：该用例剩下的价值是证明 failSeq 照涨，见 30e）、
30i 的 `fired.A === 0` 改 1、组 72 的 `fired.A === 0` 改 1（`streakEdits.size === 0` 仍成立）。

### ALG-2 = D1　`fired.C` 被 F/P/O/M 顺手加满

`lib/index.js:3363`：`if (signals.some((signal) => signal.kind !== 'C')) s.fired.C += 1`
→ `if (signals.some((signal) => signal.kind === 'A' || signal.kind === 'B')) s.fired.C += 1`。
一句错误族提醒（F）就把同现场的 C 记满，之后真正盲改时 C 再也开不了口。只有 A/B 和 C 讲同一个现场。

### ALG-3 = D10　`fired.O` 全库零读取点

O 的真实守卫是 `oscillatedSeries.announced`（push 时就地置 true），`fired.O` 没有任何读取点。
`lib/index.js:2704` 的 `fired` 表删掉 `O: 0`；`lib/index.js:3461` 的累加循环加
`if (signal.kind === 'O') continue`；`?? 0` 兜底保留给其它动态键。
**注意**：当初补 `O: 0` 是为了防 NaN（缺键时 `+= 1` 得 NaN，而 `NaN < 1` 恒为 false ⇒ 永久失声），
现在改成显式跳过，等价且不再留一个沉默的键。

### ALG-4 = D14　C 的指纹恒为空

`fingerprintOf` 的 C 分支由 `return ''` 改为返回 `C|<blindWrites 水位>`（拼上 `signal.n`，非有限数回落 0），
用盲改水位当现场标识。不改判据，只让面板的「本会话第 N 次」对 C 可见。

### ALG-5 = D15　`quiet` 把 M 一起静音

`if (s.quiet) return decision` 由信号收集之前移到 M 块之后、通用幂等闸之前（现 `lib/index.js:3259`）。
quiet 时仍不上膛、不发 A/B/C/F/O/P，只留 M —— M 说的不是「你没验证」（那是用户已明确拒绝的），
而是「这条路已经失败 N 次」。

### 文件头注释

`lib/index.js:39-40` 去掉已不存在的「快速试」，并写明「除 M 之外整 turn 静音」。

---
## 六·补二、ALGO-REVIEW 第二批（D2 / D3 / D7 / D9）— 已关闭（0.3.6 未发布段）

四条是同一个病灶的四个出口：**一条失败被读成「不是失败」，或被读成一个每轮都会变的新身份**。
前者让测量结算得出 `ok = true`（第一批 D5/D13 洗白逻辑的数据源），后者让 F/O/P 三个集合类信号永远攒不满。
统一改法原则：**「认不出」优于「认错」** —— 宁可返回 `FAILSET_OPAQUE` 让 P/O 什么都不动，
也不造一个会随输出图案漂移的假身份。

### ALG-6 = D2　pytest short summary 被整条吃掉

`AGGREGATE_LINE`（现 `lib/index.js:1399`）原含 `|^(?:FAILED|ERROR)\s+\S+::`，本意滤掉清单行
（`FAILED tests/test_a.py::test_login - assert 500 == 200`，它只是重述上面的详细块）。
但 `pytest -q --tb=no` / `--tb=line` / `unittest -q` **只输出清单行**，于是唯一的失败证据被当噪声丢掉，
`failureSetOf` 返回空集 ⇒ P 的 `shrunk` 判据读到「大幅收敛」⇒ 补丁链清零。

改法：`AGGREGATE_LINE` 删掉这一段；新增 `TALLY_LINE`（`lib/index.js:1432`）只给 tail 判据用；
`isShortSummaryLine()`（`lib/index.js:1435`）要求「TALLY 命中**且** `errorTargetOf()` 抽得出路径」才认，
抽不出路径的照旧当噪声。

**清单行与详细块重复计数**：第一版把清单行直接并进 `items`，完整 `=== FAILURES ===` 块里同一条失败立刻变两条，
5 条既有用例当场转红（集合只含一条 / 用例名只折进指纹 / 两个连续失败 / 收缩子集）。
改成独立的 `tally` 档，返回顺序 `items → loose → tally → 兜底整段哈希`：详细块在时用详细块，只有清单行时才用清单行。

### ALG-7 = D3　进度行方向判反，同一失败按图案换身份

`PYTEST_PROGRESS`（现 `lib/index.js:1486`）原为 `^\S+\s+(?:[.FEsxX]+|...)\s*\[\s*\d+%\]$`，要求**文件名在前**：
verbose 形态 `tests/test_a.py F..  [100%]` 能认，quiet 形态 `..F.  [100%]`（pytest 默认）认不出 ⇒ verbose 被跳过、
quiet 落兜底整段哈希 ⇒ 同一次失败五个身份（`1db905fa34549587` / `3fac68191e50018b` / `0becd7289005a00c` / `d8049cf0b9482cb8`）。

改成 `^\s*(?:\S+\s+)?(?:[.FEsxX]+|...)\s*\[\s*\d+%\]$`：路径段可选、容忍前导空白、纯点串也认。
实测四种形态（verbose / quiet / 前导空白 / `[ 45%]`）现在同 key `7ac9d87e2204160f`。

### ALG-8 = D7　无退出码时扫不到失败行就默认成功

δ 的口径是「没有退出码就看尾部」，而尾部扫描用 `isAggregateLine` 跳噪声 —— D2 没修时 short summary 整段被跳过，
扫不到失败行 ⇒ `return false` ⇒ 判 `ok = true` ⇒ C 被重新武装。
**真机上 pwsh 不写 `[exit code: N]`**：128 条 exit 未知的测量里 96 条来自 pwsh，这是主路径不是边角。

改法（现 `lib/index.js:1589`）：`return hasFailureEvidence(text)` —— 扫不到可裁决行时**不默认成功**，
有失败证据就判失败（最坏走 `FAILSET_OPAQUE`，让 P/O 保持原状）。循环内同时显式放行清单行（`const tally = TALLY_LINE.test(line)`）。

### ALG-9 = D9　兜底整段哈希把进度仪表写进指纹（两侧）

**第一侧（兜底分支）**：`failureSetOf` 最后的保底是「整段文本取哈希」，段里含 `[ 45%]` 这类仪表 ⇒ 跑到 66% 时同一条失败换身份。
新增 `stripProgressDecor()`（现 `lib/index.js:1599`）：`trimEnd()` → 以 `]` 结尾才继续 → 取最后一个 `[` →
校验 `/^\[\s*\d+\s*%\]$/` → 切掉；兜底分支改为 `core.push(stripProgressDecor(line))`（现 `lib/index.js:1867`）。

**必须用 `trimEnd()` 而不是 `/\s+$/`**：后者在 4 万空格的单行上是 O(n²)，统一 verify 因此多出一红。
CPU profile（1682 samples）里 95.9% 的采样停在 `RegExp: \s+$`；换成 `trimEnd()` 后 2 298 ms → 2.0 ms，
规模曲线恢复线性（1 000→0.3 ms / 5 000→0.4 ms / 10 000→0.6 ms / 20 000→1.1 ms / 40 000→2.0 ms）。

**第二侧（loose/items 通道）**：`E       assert 500 == 200   [ 45%]` 这种诊断行走的是
`pending → settle → failureItemFingerprint`，根本不进兜底 —— 仪表照样留在指纹里（实测 `[ 45%]` / `[ 66%]` / 无仪表是三个 key）。
把 `stripProgressDecor` 移到 `failureItemFingerprint` 内部、`stripPathAndLocator` 之前（现 `lib/index.js:1345`），
所有通道共用一道闸。修后三者同 key `95272cc8df5f3370`。

### 回归用例（`test/sim.mjs` 组 83 + 83b，8 条）

| 用例 | 断言 | 实测 |
|---|---|---|
| D2：short summary 单行是一条失败 | `failureSetOf(单行清单).size` | 1 |
| D2：两条清单行是两条失败 | `.size` | 2 |
| D2 反向：详细块 + 清单行共存不重复计数 | `.size` 且取详细块那份 | 1，key `a6a2e2972d5a8f28` |
| D3：四种进度图案不改变失败身份 | 四个 key 相同 | 同为 `7ac9d87e2204160f` |
| D9：行尾百分比不改变身份 | 三个 key 相同 | 同为 `95272cc8df5f3370` |
| D9 反向：方括号里不是百分比时不剥 | key 与裸文本相同 | `79bc4be8c4d868c3` |
| D7：无退出码的 short summary 判失败 | 只在第 4 步开口 | `step4` |
| D7 反向：无退出码的全绿输出照常重新武装 C | 第 4 与第 8 步各一条 | `step4,step8` |

组 83b 复用组 77 的 `runNoExit` 形状（3 次 edit 不同路径 → 测量 → 3 次 edit → 空步）；
`record()` 是 fire-and-forget 的 `appendFile`，读账本前必须 `await` 一个 30 ms 的 tick。

---

## 七、明确决定不修的

写在这里是为了**下一轮审查不再重提**。

| 候选 | 决定 | 理由 |
|---|---|---|
| 砍掉 C | 不做 | 它是唯一覆盖「多文件铺开式盲改」的信号（占 181 条的 93.9%） |
| 上调 C 阈值 3→5 | 不做 | 实测只压掉 3.9%（7/181），代价是覆盖更窄 |
| 为了让 O/P 有数据而调阈值 | 不做 | 模拟已证明无效，见 SIG-1 |
| 改 A 的判据扩覆盖 | 暂不做 | 日志无 `dir=` 字段，无法估误报率（VAL-3） |
| 删掉 F | 不做 | 等 SIG-2 修完再评估；现在删等于把「错误漂移」这一面永久交给 B |
| 加 no-op 写入判定（`meta.diffs` 为空就跳过计数） | 不做 | 真机 5327 次带 diffs 的写入里 no-op 只有 1 次（`write` 的 `operation:update` 318 条 0 no-op、`edit` 5009 条 1 no-op），收益接近 0；且 `fs/observed` 不能当写信号（`read` 同样发） |

---

## 八、复现方法

上面的数字全部来自本机真实日志 `~/.dsh/logs/better-debug.log`（252 条 inject / 208 KB / 20 天）
与 `test/fixtures/` 下的样本。复现口径：

1. 按 `turn` 分组所有事件，注入行带 `signals=`，测量行带 `class=` 与 `exitCode=`；
2. **分母**用 `instrumented`（确实带 `inj` 关联的注入），不是全部 inject 行 —— 否则旧日志会失真；
3. **转向**只认 `class` 属于 `verify` / `search` / `method` 的动作，窗口宽度 `changedWindow`（默认 6）；
4. **末班车** = 注入之后该 turn 再无事件。

---

*本文件随版本更新。修掉一条就删一条 —— 留着过期条目比没有更糟。*
