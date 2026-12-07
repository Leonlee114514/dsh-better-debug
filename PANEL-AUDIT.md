# better-debug 观测面板数据审查

审查对象：`lib/panel.js`（878 行）· `lib/index.js`（3625 行，仅埋点与分类相关段）· `web/index.html`（573 行）
基准快照：`better-debug.log` 冻结副本 168 733 字节 / 1 208 行（2026-12-02T07:53 之后的全部生产写入）
审查方式：静态读码 + 对冻结快照跑 `parseLog` / `aggregate` 实测对账，每条结论都带可复现命令
测试基线：`node test/panel.mjs` → **107/107 passed**（说明现有测试没覆盖到下面任何一条）

> **状态（2026-12-03）：§3 的 9 条已全部修复并合入。** 本文件保留为审查原始记录，
> 结论与实测数字仍是「修复前」的口径，**不要**拿它当当前状态的描述。
> - 代码改动与根因说明见 `CHANGELOG.md` 的「未发布 → 面板数据层审查」小节。
> - 关闭条目见 `KNOWN-ISSUES.md` §六·补三（PA-1 … PA-7）。
> - 生产日志已按测试指纹清洗，备份在 `~/.dsh/logs/better-debug.log.bak-before-clean-20261203`。
> - 修复后复核：`reported == ΣbyClass`（72==72）、`turned.total == ΣturnedClass`（45==45）、
>   `turn-bars 之和 == observed`（72==72）、`medianSteps` 0 → 2.5、`byClass.read` 0 → 25。
> - §6 的复核脚本仍可照跑：它断言的就是这几条恒等式，现在应当全绿。
>
> **状态（2026-12-04）：本文件漏掉了一个更根本的问题。** 上面修的全是「同一个数算错了」，
> 而「提示后首个动作」这个读数本身**证明不了因果**：真机实测注入后首动作是测量的比例 16.7%，
> 同一会话里随便挑一个 step 的基础概率就有 17.5%（p = 1.000）。修法不是改这个数，是新增一个
> 能区分的读数（`cite` 行 + 面板的「模型真的引用了那条观察」卡）。详见 `KNOWN-ISSUES.md`
> §六·补四（PA-8 … PA-10）与 `CHANGELOG.md` 的「新增（引用判定）」小节。

---

## 0. 一句话结论

**面板的骨架是对的，但当前屏幕上那几个百分数不能直接当结论用。**

- 结构层（流式累加器、世代判定、鉴权、measure 回填）**没问题**，甚至有几处「不敢默认绿灯」的设计值得保留。
- 数据层有 **1 个必须先修的污染源**（日志里 31.1% 是测试行）和 **6 处口径缺陷**，其中 3 处会让读数**系统性偏低或恒为 0**，1 处会让读数**系统性偏高**。

具体地：首页「44.1% 首个动作是测量」实际是 **19.4%**；「77.5% 窗口内转向」实际是 **64.5%**；`search` 相关的一切（首个动作占比、turn-bars 第二根、`byClass.search`）**结构性恒为 0**；「最近触发」表的 `searched` 列 **129 行全是「否」**。

---

## 1. 审查口径

### 1.1 为什么必须冻结快照

面板是**增量消费**日志的（`lib/panel.js:306` `createAggregator`，逐行累加），同一份日志读两次、或读的时候日志正在追加，数字就会漂。所以全部对账都基于一份复制出来的 `snap.log`，且报告里每个数字都注明是哪个口径。

### 1.2 两个口径

| 口径 | 行数 | 定义 |
|---|---|---|
| **ALL** | 1 208 | 快照全量，即**面板现在实际显示的东西** |
| **CLEAN** | 832 | 剔除 376 行测试记录，即**真实使用应该显示的东西** |

测试行判定：`session === 's1'` 或 session 名匹配 `/^s[a-z0-9]{4,5}$/`。共命中 19 个会话：

```
s1  sd4mwn s7v08q sb02rq sm1xic spur0z sr0brx s6uuww srxtm3 syhxfq
sag6a2 s6mfnj s9rohj s5a5sa smafem snrt3t sm0luq swlj1d sv53ce
```

时间窗 `2026-11-28T16:56:54.997Z → 18:10:07.353Z`，占全部 1 208 行的 **376 行（31.1%）**。

### 1.3 逐 kind 分布

| kind | ALL | TEST | CLEAN |
|---|---:|---:|---:|
| inject | 129 | 67 | 62 |
| outcome | 95 | 33 | 62 |
| change | 75 | 33 | 42 |
| measure | 646 | 194 | 452 |
| arm | 109 | 49 | 60 |
| apply | 104 | 0 | 104 |
| suppress | 14 | 0 | 14 |
| futile | 17 | 0 | 17 |
| bundled | 19 | 0 | 19 |

**测试行不只是「多几条」，它把 inject / outcome / change 三个关键计数各抬高了 50% 以上**，而 apply / suppress / futile 是干净的 —— 这正是面板「有的指标可信、有的指标不可信」的物理来源。

---

## 2. 结构层：确认正确的部分

报告不能只报坏消息。下面这些是实测确认没问题的，改动时不要顺手破坏。

### 2.1 流式累加器（`lib/panel.js:306-345`）
O(1)/条的增量聚合，不做全量重算。注释里记着实测：2 MiB 全量重算 48 ms、16 MiB 143 ms —— 所以「增量」不是过度设计，是必须的。**保留。**

### 2.2 世代判定与三条「不敢默认绿灯」的提示（`web/index.html:508-543`）

这是整个面板设计上最好的部分：

- `lg.current` 缺失 → 回退全量口径，并明写「这个页面比插件新…可能误报」；
- `markers === 0` → 明写「只是读到的片段」；
- `stale > 0` → 明写「历史日志里还记着 N 条…已被当前这次加载取代」。

实测 `pid = 11040` 与真实进程完全对上（`Get-Process -Id 11040` → `DeepSeek Harness`，`StartTime 2026/12/2 15:51:40`，正是监听 62324 的主进程），`markers = 104` 恰等于 apply 行数。**字段语义与实现一致，保留。**

### 2.3 鉴权（`lib/panel.js:823-838` `createRequestGate`）
裸 `curl http://127.0.0.1:62324/better-debug` 与 `/better-debug/api` 均返回 **401 `authentication required`**，转发的是宿主 `dsh-client-connection` 的 authority-bound signed cookie 闸。**面板没有越权暴露面。**

### 2.4 measure 回填（`lib/panel.js:428` 起）
按 `session + turn` 配对，ok 优先。CLEAN 口径下 452 条 measure / 406 ok / 46 failed，ok 率 89.8%，与日志里 `measured=yes:...:ok|fail` 逐条能对上。**逻辑正确**（配对率问题见 §3.6，那是埋点密度问题，不是回填 bug）。

---

## 3. 缺陷清单

按「会不会让人做出错误判断」排序，不按代码位置。

### P0-1 · 日志里 31.1% 是测试数据，且当前面板无法区分

**证据**
- 376 / 1 208 行测试记录，19 个测试会话，全部落在 `2026-11-28T16:56 → 18:10`。
- fixture 特征：`sample` 是 `C:/work/src/one.ts`、`src/x.ts(3,1): error TS2322`；真实会话 `session-482698e4` 的 sample 是 `Error: code run failed (exception): TypeError: Cannot read p…`。
- 污染只发生在 11-28 那一天：`.pre-0.3.6` 旧档 220 107 字节里 `session=s1` 与短名会话各 **0 条**。

**根因**
`test/panel.mjs:322` 现在写的是 `apply(ctx, { logFile, panel: false })`（`logFile` 来自 `tmpdir()`，**不污染**）。11-28 那轮跑的是**没传 `logFile`** 的 apply，于是走 `lib/index.js:338 resolveLogFile()` 的默认值 `~/.dsh/logs/better-debug.log` —— 测试和生产共用同一个日志文件。之后代码修了，但**那批数据留在生产日志里，面板至今照单全收**。

**影响**
直接导致 ALL 与 CLEAN 两套数字全线分叉（见 §4 对照表）。用户现在看到的每个百分数都是被测试数据加权过的。

**修复（二选一，建议都做）**
1. **一次性清洗**：按 §1.2 的判定把这 376 行从 `~/.dsh/logs/better-debug.log` 里删掉，备份原文件。判定式已经用真实数据验证过（19 个会话、时间窗内、fixture 特征三重吻合），误删风险低。
2. **长期防护**：`resolveLogFile()` 里加一条硬约束 —— 只要进程带测试标记（`process.env.NODE_ENV === 'test'` 或 `process.env.BETTER_DEBUG_LOGFILE` 为空且检测到 vitest/node:test 上下文）就拒绝写默认路径，改写到 `os.tmpdir()`；并在面板顶部对 `session` 命中测试模式的记录显示「测试数据」角标，而不是静默计入。

**复核**
```bash
grep -cE 'session=(s1|s[a-z0-9]{4}) ' ~/.dsh/logs/better-debug.log   # 清洗后应为 0
```

---

### P0-2 · `searched` 列恒为「否」——129 行无一例外

**证据**
`grep -o "searched=[a-z]*"` 在整个快照里只有 `false` 一种取值；「最近触发」40 行里 `searched=是` **0 条**。

**根因**
```js
// lib/index.js:2579  （inject 行）
`searched=${s.searchedThisTurn} `
```
而 `searchedThisTurn = true` 是在 `lib/index.js:3062`（**工具结果返回之后**）才置位的。inject 行发生在 **pre-step**，此时本 turn 还没跑过任何工具 —— 所以它读到的永远是上一轮的初值 `false`。**结构性恒假，与用户行为无关。**

**影响**
面板 `web/index.html:492` `'<td>' + (r.searched ? '是' : '否') + '</td>'` 恒渲染「否」。这一列现在**不携带任何信息**，但看起来像一个有意义的观测 —— 比空着更糟。

**修复**
两种改法，建议第二种：
1. 改语义：inject 行改写成 `searchedBefore=${s.searchedThisTurn}`，明确是「注入前是否已搜过」，并在表头改名为「注入前已搜」。语义正确但价值有限。
2. 改数据源：把 `searched` 从 inject 行挪到 **outcome 行**（outcome 在首个动作时写，那时 `searchedThisTurn` 已可信），面板读 `r.searched` 时改读 outcome 记录。这样这一列才真的回答「这次提醒之后他搜了没有」。

**复核**
```bash
grep -o "searched=[a-z]*" ~/.dsh/logs/better-debug.log | sort | uniq -c
# 期望：false 与 true 都出现
```

---

### P1-1 · turn-bars 三条之和恒小于 observed，「没转向」被重复计数

**证据**

| 口径 | verify | search | observed − total | 三条之和 | observed | 缺口 |
|---|---:|---:|---:|---:|---:|---:|
| ALL | 53 | 0 | 47 | **100** | 129 | **29** |
| CLEAN | 20 | 0 | 20 | **40** | 62 | **22** |

**根因（两个缺陷叠加）**

1. `web/index.html:459` 第三条用 `Math.max(0, observed - (turned.total || 0))` 当「没转向」。但 `turned.total` 只统计 `change` 行，而**有 22 条真转向根本没被算进 `turned.total`**（见 P1-2）—— 它们既不在第一根、也不在第二根，却被第三条重复当成「没转向」。
2. `turned.byClass` 的 Σ 与 `turned.total` 不等：ALL `Σ=75` vs `total=82`；CLEAN `Σ=42` vs `total=42`（干净口径自洽，说明差额同样来自测试行的 inj 复用）。

**影响**
「窗口内没有转向」这根条**偏长**，读者会低估插件的有效性。CLEAN 口径下真实缺口 22/62 = 35.5%，全部是 read/grep/glob 这类被漏算的转向。

**修复**
```js
// web/index.html:459 —— 第三条改为按「observed 减已归类」算，并显式列 other
var other = Math.max(0, observed
  - (turned.byClass.verify || 0)
  - (turned.byClass.search || 0)
  - (turned.byClass.other  || 0));
```
配合 P1-2 让 `other` 真正进入 `byClass`，三条（或四条）之和才能等于 `observed`。

**复核**
```bash
node -e "…aggregate(parseLog(snap))…"   # 断言 verify+search+other === observed
```

---

### P1-2 · read/grep/glob 的真转向被漏算，`byClass.search` / `method` 结构性恒 0

**证据**
- CLEAN 口径 `change` 行里 `class=other` 共 **22 条**，按工具拆：`read 11 / grep 8 / glob 3`。
- 全库 `tool=web_search|research|multi_search|platform_search|advanced_search|domain_search` 出现 **0 次**。
- `turned.byClass.search` 与 `.method` 在 ALL 和 CLEAN 下**都是 0**。

**根因**
```js
// lib/index.js:3020-3024  change 行白名单 —— 收了 READ_TOOLS
(cls === 'verify' || cls === 'search' || cls === 'method' || READ_TOOLS.has(data.name))

// lib/index.js:786-800  classifyTool —— 却把 read/grep/glob 归 other
if (SEARCH_TOOLS.has(name)) return 'search'
if (HARD_MEASURE_TOOLS.has(name)) return 'verify'
…
if (name === 'skill') return 'method'
return 'other'          // ← read / grep / glob 落这里
```
**白名单与分类器不一致**：change 行被写了（说明确实发生了转向），但 `class=` 字段是 `other`，于是 `turnedClass['other'] += 1`，`byClass.verify/search` 都不涨。

`search` 恒 0 还有第二层原因：`SEARCH_TOOLS` 命中的工具在真机日志里**一次都没出现过**（0 次）—— 这说明 `classifyTool` 的 `search` 分支在本机是**死代码**，或者 `SEARCH_TOOLS` 的名字集合与实际工具名不匹配（`web_search` 等在本机工具表里叫别的名字）。

**影响**
- 首页「首个动作是测量或搜索」的分母里 `search` 永远贡献 0，`measureShare` 实际只数 verify（`web/index.html:420`）。文案说「测量或搜索」，读数却只是「测量」——**文案与实现不符**。
- turn-bars 第二根永远是空条。
- 22 条真转向被算成「没转向」（连锁到 P1-1）。

**修复**
1. `classifyTool` 补一条 `if (READ_TOOLS.has(name)) return 'read'`，并在 `turnedClass` 里保留 `read` 桶；`byClass` 增加 `read`。
2. 核对 `SEARCH_TOOLS` 的实际成员：拿本机工具表（`web_search` / `research` / `multi_search` / `platform_search` / `advanced_search` / `domain_search`）逐个 grep `lib/index.js` 里 `SEARCH_TOOLS` 的定义，**名字对不上就补上**。
3. 文案改准：`measureShare` 若只含 verify，就写「首个动作是测量」；要含搜索就必须先让 search 桶真的有数。

**复核**
```bash
grep -n "SEARCH_TOOLS\s*=" -A6 lib/index.js      # 看成员名
grep -cE 'tool=(web_search|research|multi_search)' ~/.dsh/logs/better-debug.log
```

---

### P1-3 · `medianSteps` 恒 0，「中位 N 步」是假的

**证据**
`turned.medianSteps` 实测 **0**（ALL 与 CLEAN 都是）。change steps 直方图：

| steps | 0 | 1 | 2 | 3 | 4 | 5 | 6 |
|---|---:|---:|---:|---:|---:|---:|---:|
| ALL | 52 | 12 | 2 | 4 | 1 | 3 | 1 |
| CLEAN | 25 | 6 | 2 | 4 | 1 | 3 | 1 |

**根因**
```js
// lib/index.js:3015 / :3030
`steps=${stepNow === void 0 ? 0 : Math.max(0, stepNow - pending.atStep)}`
```
`pending.atStep` 记的是**注入发生的那一步**，而第一个动作往往就在**同一步内**发生 —— 相减得 0。CLEAN 下 25/42 = 59.5% 的 change 行 steps 为 0，中位数自然被拉到 0。

**影响**
面板 `web/index.html:464` 渲染「中位 0 步」—— 读者会理解为「提醒后立刻就转了」，实际是**测量口径失效**，不是行为优秀。

**修复**
`atStep` 改为记录 `stepNow` 的**下一个** step（即 `pending.atStep = stepNow + 1`），或者 steps 改算「工具调用序号差」而非「step 序号差」。改完必须重跑 §4 对照，确认中位数从 0 抬到合理区间（1–2）。

**复核**
```bash
# 期望 steps=0 的比例显著下降，medianSteps >= 1
```

---

### P2-1 · `bySignal` 的提示文案与真实数据相反

**证据**
`web/index.html:436` 文案：「一条注入可能同时命中多个信号，所以各条之和会大于触发次数」。
实测 `grep -c 'signals=[A-Z]*+'` = **0** —— 快照里**没有任何一条多信号记录**。分布：

| 信号 | ALL | CLEAN (`byTag`) |
|---|---:|---:|
| C | 69 | 38 |
| A | 23 | 12 |
| B | 18 | 10 |
| P | 7 | 1 |
| O | 7 | 0 |
| F | 4 | 0 |
| M | 1 | 1 |
| **和** | **129** | **62** |
| injects.total | 129 | 62 |

**各条之和恒等于触发次数**，与文案说的「会大于」正好相反。`lib/index.js:3586` 的 `tag = signals.map(s => s.kind).join('+')` 有能力写多信号，但真机上从未触发。

**影响**
读者会以为柱子之间有重叠、总和可以超 100%，从而误判各信号的相对权重。实际是**互斥单信号**。

**修复**
文案改为「每次注入只归一个信号，各条之和 = 触发次数」。若将来真的出现多信号，再按 `+` 拆条统计。

---

### P2-2 · `turn` 非法值渲染成 `0/步`

**证据**
`turn` 非数值共 **277 条**（其中干净行 **124 条**），来源是 `lib/index.js:3119` 的 `s.turn ?? '-'` 写进了 `turn=-` 以及 `turn=[object …`。

**根因**
`web/index.html:478` `esc((r.turn || 0) + '/' + (r.step || 0))` —— `'-' || 0` 得 `'-'`，`NaN || 0` 得 `0`，于是渲染成 `0/…` 或 `-/…`，看起来像一个合法的轮次号。

**修复**
```js
'<td class="mono">' + (Number.isFinite(r.turn) ? esc(r.turn + '/' + (r.step || 0)) : '<span class="num">—</span>') + '</td>'
```

---

### P2-3 · `recent` 硬上限 40，覆盖率随日志增长单调下降

**证据**
`lib/panel.js:393` `if (recent.length > 40) recent.shift()`。
覆盖率：ALL **40/129 = 31%**；CLEAN **40/62 = 64.5%**。「最近触发」表只保留最后 40 条，日志越写越久，覆盖率越低。

**影响**
用户会以为「最近触发」是完整列表。实际它只是尾部 40 条，且**没有在界面上说明这个上限**。

**修复**
1. 界面标题下加一行小字：「仅显示最近 40 条，共 N 条」。
2. 若要看全量，加「导出 CSV」按钮，从 `recent` 之外另走一次全量 `parseLog`（按需，不常驻）。

---

### P2-4 · 面板算了 7 组字段但一个都没显示

**证据**（`web/index.html` 中这些键的出现次数）

| 字段 | 已算出的值 | 面板消费 |
|---|---|---|
| `futile` | 17 条 / 9 个会话 / 最多 `session-79f52dca…` 6 次 | 0 |
| `applied` | `{count:104, lastAt:"2026-12-02T07:53:06.873Z", pid:11040}` | 0 |
| `thresholds` | `{A:4, B:2, C:4}` | 0 |
| `budget` | 3 | 0 |
| `window` | 6 | 0 |
| `estimate.injectionTokens` | 21 293 | 0 |
| `advanced` | `{family, oscillation, patchChain, meta}` | 0 |

**影响**
`futile`（提醒了但没换来转向）恰恰是**衡量插件有没有用**的核心指标，算出来了却不给看；`applied.pid` 是世代判定已经在用的东西，却没有正面展示。这不是 bug，是**做了一半**。

**修复**
- 首页加一格「无效提醒（futile）」= 17 次，点击展开按会话；
- 页脚加一行「本次加载：pid 11040 · 2026-12-02 07:53 · 阈值 A4/B2/C4 · 窗口 6 步 · 预算 3」。

---

## 4. ALL vs CLEAN 全量对照（报告核心表）

| 指标 | ALL（面板现在显示） | CLEAN（真实应有） | 偏差 |
|---|---:|---:|---|
| 注入次数 | 129 | 62 | +108% |
| 会话数 | 35 | 16 | +119% |
| 轮次数 | 58 | 39 | +49% |
| 字符数 | 27 153 | 12 617 | +115% |
| tokens | 21 293 | 9 901 | +115% |
| 首个动作是测量 | 44.1%（45/102） | **19.4%（12/62）** | **偏高 24.7 pt** |
| 未观察到后续（silent） | 27 | 0 | 全是测试行 |
| 测量总数 | 646 | 452 | +43% |
| 测量 ok / failed | 464 / 182 | 406 / 46 | failed 虚高 4× |
| 测量 ok 率 | 71.8% | **89.8%** | **偏低 18 pt** |
| cleared | 414 | 234 | +77% |
| 窗口内转向 | 82（63.6%） | 42（**67.7%**） | 率偏低 4 pt |
| turn-bars 三条之和 | 100 / 129（77.5%） | 40 / 62（64.5%） | 缺口 29 / 22 |
| `byClass.search` | 0 | 0 | 结构性恒 0 |
| `byClass.method` | 0 | 0 | 结构性恒 0 |
| `medianSteps` | 0 | 0 | 结构性恒 0 |
| `searched=是` | 0 | 0 | 结构性恒 0 |
| recent 覆盖率 | 31% | 64.5% | 上限 40 条 |

**读法**：凡是 CLEAN 与 ALL 差得多的行，都是被测试数据污染的；凡是两列**同时**为 0 或同时为 0 的行（search / method / medianSteps / searched），都是**结构性缺陷**，洗数据也修不好。

---

## 5. 修复优先级

| 序 | 缺陷 | 为什么这个顺序 | 工作量 |
|---|---|---|---|
| 1 | P0-1 清洗测试行 + 防护 | 不修，后面所有数字都白算 | 小（一条 grep + 一次备份） |
| 2 | P1-2 补 read 分类 / 核 SEARCH_TOOLS | 修完 P1-1、P1-3 才有意义 | 小（两处） |
| 3 | P1-1 turn-bars 分母 | 用户最直观看到的图 | 小（一行） |
| 4 | P1-3 medianSteps 口径 | 「中位 0 步」是误导性最强的一个数 | 小（一处） |
| 5 | P0-2 searched 列 | 恒假的列比空列更糟 | 中（要挪数据源） |
| 6 | P2-1 文案 | 一行字，改完立刻正确 | 极小 |
| 7 | P2-2 / P2-3 / P2-4 | 体验与完整性 | 小～中 |

**做完 1–4，面板的主要读数就恢复可信**；5–7 是「不留误导」的收尾。

---

## 6. 一次性复核脚本

把下面存成 `check-panel.mjs`，改完任何一项都跑它，全绿才算修好：

```js
import fs from 'node:fs'
import { parseLog, aggregate } from './lib/panel.js'

const raw = fs.readFileSync(process.env.LOG ?? `${process.env.HOME}/.dsh/logs/better-debug.log`, 'utf8')
const recs = parseLog(raw)
const isTest = s => s === 's1' || /^s[a-z0-9]{4,5}$/.test(String(s))
const clean = recs.filter(r => !isTest(r.session))
const a = aggregate(clean, { logFile: 'x', exists: true, bytes: raw.length })
const t = a.turned, f = a.firstAction

const fail = []
const eq = (name, got, want) => { if (got !== want) fail.push(`${name}: ${got} !== ${want}`) }

// 1. 无测试行
eq('测试行残留', recs.length - clean.length, 0)
// 2. byClass 自洽
const sum = Object.values(t.byClass).reduce((x, y) => x + y, 0)
eq('byClass Σ = turned.total', sum, t.total)
// 3. turn-bars 三条之和 = observed
const bars = (t.byClass.verify || 0) + (t.byClass.search || 0) + (t.byClass.other || 0)
eq('bars = observed', bars, t.observed)
// 4. 首动作分母自洽
eq('first.byClass Σ = reported', Object.values(f.byClass).reduce((x, y) => x + y, 0), f.reported)
// 5. 中位步数不再是 0
if (!(t.medianSteps >= 1)) fail.push(`medianSteps: ${t.medianSteps} < 1`)
// 6. searched 有真值
if (!recs.some(r => r.kind === 'inject' && r.searched === true)) fail.push('searched 全为 false')
// 7. search 桶有数（若本机确实用搜索工具）
if ((t.byClass.search || 0) === 0) fail.push('byClass.search 仍为 0（核对 SEARCH_TOOLS 成员名）')

console.log(fail.length ? '❌\n' + fail.join('\n') : '✅ 全部通过')
process.exit(fail.length ? 1 : 0)
```

---

## 7. 与既有文档的关系

| 文档 | 覆盖范围 | 与本文关系 |
|---|---|---|
| `ALGO-REVIEW.md`（588 行） | 算法层：D1–D15 + 交叉效应 3.1–3.4 + 测试盲区 | **不重叠**。本文是数据/展示层 |
| `CODE-REVIEW.md` | 三次代码审查，第 12 章记面板鉴权 P0 已修 | 鉴权部分本文只做回归确认（§2.3） |
| `KNOWN-ISSUES.md` | PANEL-1…6 / TOOL-1…3 / ENG-1…3 / SIG-1…9 / VAL-1…3 / TUNE-1…3 | **本文 8 条新发现均不在其中**，建议按 §5 顺序补登记 |

---

## 8. 附：本次审查的边界

- 只读冻结快照，未在活日志上做任何写入。
- 未改任何源码；`test/panel.mjs` 107/107 仍绿。
- `medianSteps = 0` 的判定基于「同一步内相减」的代码路径，未做运行时插桩验证（插桩会污染活日志，与 P0-1 同类风险）。若要 100% 坐实，建议在隔离 `logFile` 下跑一次带 `atStep` 打印的 `test/sim.mjs`。
