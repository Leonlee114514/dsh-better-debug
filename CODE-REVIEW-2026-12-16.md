# dsh-better-debug 全面代码审查（设计 / 面板 / 算法层）

审查对象：`C:\Users\Lyonl\Desktop\dsh-better-debug`
版本基线：`package.json` = `0.4.4`，HEAD = `7a7451f`（tag `v0.4.4`）
工作区实态：8 文件未提交（`lib/index.js` `lib/panel.js` `lib/text.js` `test/panel.mjs` `test/sim.mjs` `test/watch.mjs` `web/index.html` `README.md`），改动内含标 **0.4.6 缺陷 D/E/F/G/I/J/K** 的修复注释 ⇒ **实为「0.4.5 + 部分 0.4.6」的混合工作区，不是干净的 0.4.4**
审查日期：2026-12-16
方法：全量读源码 + 定向探针（`review-probes/probe-*.mjs`）+ 真机日志统计（`~/.dsh/logs/` 下 5 个文件，含 2 份清理前备份）+ 与 `v0.3.9`/`v0.4.0` 逐 tag 对照
报告自检：`review-probes/probe-report.mjs` 抽取全文 31 处 `file:line` 引用逐条验行（0 越界 / 0 空行），并检查已推翻的旧结论无残留

> **事后状态（2026-12-16 提交后补记）**：本报告写在提交**之前**，上面「工作区未提交」描述的是审查当时的事实。
> 该工作区随后原样提交为 `211bb12`（tag `v0.4.6`），`package.json` 同步升到 0.4.6 —— 所以正文里所有
> 「工作区已修 / 未提交、未发版」的措辞，指的是**现在已是 v0.4.6 的代码**，不是待办。
> 反过来，§2 的 A–J 全部 P0/P1 **在提交后的代码里逐条复验仍然存在**（`probe-report.mjs` 0 越界，
> `probe-final.mjs` / `probe-heredoc2.mjs` 仍复现）—— 本报告的核心结论不因这次提交而改变：
> 0.4.6 修的是「面板读不出真相」与「失明不上报」，判据本身没动。

---

## 0. 结论摘要

这个插件的**工程质量在同类 agent 插件里属于上游**：不变量有注释背书、轮转/增量/并发边界都处理过、面板有 CSP 与请求门、测试 707 条用例（跨 4 个平台变体共执行 2250 次）全绿、注释密度 47%。它的问题不在「写得糙」，而在**判据的粒度选错了**——把一个语义上需要「命令 + 参数」二维判定的东西，压缩成了一维正则匹配。

一句话结论：**闸门的七个信号里，C（改了没测量）与 A（同一处反复改）共用同一个「测量」判定，而这个判定可以被一条命令行本身洗白。这是设计层缺陷，不是实现 bug，改几行正则治不好。**

已确认的严重问题按影响排序：

| # | 级别 | 问题 | 实证 |
|---|---|---|---|
| A | **P0** | 测量白名单只有命令头锚点，缺 flag 维度：`--fix` / `--write` / `--watch` / `--updateSnapshot` 全被判「测量」并清账 | 7 条命令全部洗白，`cleared=3 blind=0 armed=false` |
| B | **P0** | `node --check` 不算测量：本项目 `npm run check` 拆成 24 条，逐条只有 2 条被判测量，而整条 `npm run check` 算 | 粒度倒挂：跑 24 个文件算 1 次，逐个跑 24 次只算 2 次 |
| C | **P0** | heredoc 体文本泄漏进探针判定：`cat > src/app.js <<'EOF'` 体里写一句 `// run: node probe.mjs` 就被判测量 | `rule=probe-script`，只写业务文件 |
| D | **P0** | `dirs.size === 0` 被当作「覆盖全部」→ 清空全部 streakEdits（裸 `npm test` 无 cwd 参数的路径） | `lib/index.js:2619` |
| E | **P0** | 跨目录守卫在**生产路径上失效**，测试因不传 `cwd` 而恒绿 | 测试 `cleared=0`，生产 `cleared=1` |
| F | P1 | `measureVerdict` 唯一返回裸布尔的空 code 分支 → 日志写 `rule=undefined confidence=undefined` | `lib/index.js:970` vs `:3651` |
| G | P1 | `confidence` 在 `lib/execution.js:33` 硬编码 `'high'`，前端 `byConfidence` 分桶失真 | 真机 `byConfidence` 恒为单一 `high` 桶（当前 65 条全 high） |
| H | P1 | `lastSettleStep` 不进 `CARRY` → 跨 turn 回填窗口敞开（0.4.0 的 P0-1 只修了一半） | `:3233` CARRY 数组 |
| I | P1 | 隐藏目录两侧不对称：watch 跳过一切 `.` 开头目录，intent 侧把 `.github`/`.vscode`/`.mindmaps` 计入盲改 | `lib/watch.js:150` |
| J | P1 | `excludePaths` 整体替换默认名单，不合并 | `lib/index.js:486`（**0.3.9 已存在，非 0.4.0 回归**） |
| K | P2 | `reconcileClass` 只重判 `read`，历史 `web_fetch`/`read_image` 永洗不回来 | `lib/panel.js:631-638` |
| L | P2 | 日志时间戳只认 `Z` 结尾：`+08:00` 的行被静默丢弃（计入 lines 但不进任何桶） | 探针：`injects.total=0 lines=1` |
| M | P2 | 未知 kind 静默吞掉：`brandnew …` → `lines=1 injects=0`，无告警 | 探针 |
| N | P2 | 面板「七条信号之和 = 触发次数」是假话，组合信号逐信号 +1 | 探针：`total=1 sum=3` |
| O | P2 | 面板 8 个叶子字段前端从不消费（死字段） | 见 §4.3 |
| P | P2 | `rotationCount` 是模块级、切日志文件不清零 → 对没轮转过的文件说「轮转过 N 次」 | 探针：A 转 1 次后切到新文件 B，B 仍报 `count=1`，B 自己再转变 `count=2` |
| Q | P2 | `logKeep=1` 时落在 `.2` 的 reset 行被跳过，`reset={count:0}` | `lib/panel.js:1506` `n=min(20,keep)` |
| R | P2 | `blindSteps` 与 `aborts` 是同一个变量 `watchAborts` 的两个名字，注释却各自声称不同语义；`aborts` 前端零消费 | `lib/panel.js:1212` vs `:1217` |

**能立刻被用户感知的后果**：一次 `eslint --fix` 就能让「改了 5 处没验证」的提醒静音；一次 `node --check`（本插件自己的 `npm run check` 就在用）却不被认作验证。**判据与直觉相反的两头都错了。**

---

## 1. 架构评估（设计层）

### 1.1 值得保留的设计

这些不是客套，是后面所有修复都必须绕开的地基：

1. **日志即数据库，面板只做投影。** 插件不维护独立状态文件，所有事实写 `~/.dsh/logs/better-debug.log` 一行一条，面板解析后投影。好处：崩溃不丢账、用户可 `tail` 自证、测试可回放。代价：面板解析必须容错老日志（`turn` 可能是 `-` 或 `[object Object]`）。
2. **`logCache` 以**字节**存 `tail`，累加器常驻而非记录数组。** `lib/panel.js:1470-1483` 的 `absorb()` 按 `Buffer.byteLength(head,'utf8')` 回算偏移。理由写得很诚实：面板 5 s 轮询，全量重算 2 MiB = 48 ms / 16 MiB = 143 ms 会阻塞 agent 循环。实测首读 921 KB = **11.2 ms**，增量 **0.08 ms**——这个设计是对的。
   - 注：`KNOWN-ISSUES` 里 PANEL-1（切多字节字符中间产生 U+FFFD）**在实践上不成立**，探针证明切点行完整。这条应撤销或降级，不该继续占着 P1 的位置消耗注意力。
3. **面板路由先摘再建，所有分支过门。** `registerPanel`（`lib/panel.js:1643-1775`）在挂新路由前先摘上一代；`createRequestGate`（`:1626`）覆盖全部响应分支：403 = Host/Origin 非本机，401 = 无 cookie，`CSP default-src 'none'` + `nosniff`。这是本地 HTTP 服务的正确做法，很多同类插件直接裸奔。
4. **`/better-debug/reset` 只收 POST，且只追加不截断。** 注释逐字：「GET 能被 `<img src>` 触发」、「截断会让面板好看变成销毁证据」。两条都是把「证据不可篡改」放在「界面好看」之前——这个优先级排序是对的。
5. **`resetState()` 清 40+ 变量，含 12 个 `watch*`，`resetAt` 必须在 `resetState()` 之后写。** 顺序敏感但注释点明了。
6. **前端全部用户可控文本走 `textContent`。** `web/index.html` 里 `esc()` 与 `textContent` 混用但边界清楚：拼 HTML 的地方都过 `esc()`，插值的地方用 `textContent`。没有 `innerHTML = 用户输入`。

### 1.2 结构性问题（比单个 bug 重要）

**S1. `apply()` 是 1597 行的单函数（`lib/index.js:3062-4659`），占全文件 34%。**

它同时承担：turn/start 建态、pre-step 快照、post-step 记账、injection 决策、inject 落盘、turn/end 收尾、CARRY 迁移、watch 增量 diff。这个函数里的局部变量超过 80 个，缩进最深 8 层。后果不是「不好看」，是：

- **任何一处判据改动的影响面无法静态推理。** 本报告 §2 的 E（跨目录守卫失效）之所以能藏住，就是因为守卫逻辑在 `measureDirs`、清账逻辑在 `createMeasureSettler`、而 `cwd` 的实际传入点在 `apply()` 里 1500 行之外——三处分开看都对，合起来错。
- **测试只能靠「整段 apply」或「单独测 settle」二选一。** `test/sim.mjs` 5716 行里 33 处 `settler(` 调用只 5 处传 `cwd`，正是因为单独调 settler 的人不知道该传什么，而走完整 apply 又太贵。

建议：**不要求现在重构**（1597 行拆开的风险大于收益），但要求在 `apply()` 内按阶段加显式段落边界注释，并把「state → 决策」这一段抽成纯函数 `decide(state, call) → {inject, signals}`，让注入决策可被单测覆盖。这是**唯一**能让 §2 那类缺陷不再复发的结构性动作。

**S2. 判据用「命令字符串正则」代替「命令语义」。**

`DEFAULT_MEASURE_COMMANDS`（`lib/index.js:154-181`）的全部内容是一个正则，匹配「命令头」。设计文档（注释）明确写了理由：管道下游不用单独守卫，命令头锚点已天然挡住。**这个推理对管道成立，对参数不成立**——`eslint --fix` 的命令头就是 `eslint`，与 `eslint` 完全同形，只有参数区分语义。§2 A 就是这个盲点的直接后果。

同一层的第二个盲点：`tokenizeCommand`（`:225`）不识别 heredoc 边界，于是 `cat > file <<'EOF'` 的**体文本**被当作命令行的一部分参与匹配（§2 C）。

**S3. 「测量」这个概念承担了两个不该合并的语义。**

现在的 `measureVerdict` 同时回答两个问题：
- 「这一步是否**取得**了新事实？」（→ 清 C 的账）
- 「这一步是否**验证**了改动？」（→ 清 A 的账、解武装）

`eslint --fix` 取得新事实吗？**是的**——它真的分析了代码。它验证了改动吗？**不是**——它顺手又改了。`node --check` 取得新事实吗？**是**——语法错误会报出来。它验证改动吗？**是**。所以两个语义的答案在这两个例子上完全相反，而代码只有一个布尔。

**这是本报告最重要的设计结论**：修 A 与修 B 的方向相反（一个要收紧、一个要放宽），如果继续共用一个判定，任何修补都会让另一边更糟。正确做法是把返回值从 `{measure: boolean}` 拆成 `{obtains: boolean, verifies: boolean}`，C 看 `obtains`，A 看 `verifies`。

---

## 2. 算法层缺陷（含实证）

### A（P0）测量白名单缺 flag 维度——改文件命令被洗白成「测量」

**位置**：`lib/index.js:154-181`（`MEASURE_HEAD` + `DEFAULT_MEASURE_COMMANDS`）、`:959`（`measureVerdict`）

**根因**：正则只锚命令头，没有任何 flag 维度的反向排除。注释自述的理由（管道下游不需守卫）在参数维度上不成立。

**实证**（探针，初始状态 `streakEdits = 3 条 × 4`、`blindWrites = 12`、`armed = true`、`fired.C = 1`）：

| 命令 | 判定 | 结果 |
|---|---|---|
| `npx eslint --fix src/` | measure | `cleared=3 blind=0 armed=false firedC=0` |
| `eslint . --fix` | measure | 同上 |
| `ruff check --fix .` | measure | 同上 |
| `cargo clippy --fix` | measure | 同上 |
| `npm test -- --watch`（永不退出） | measure | 同上 |
| `jest --updateSnapshot` | measure | 同上 |
| `mypy . --install-types` | measure | 同上 |
| `prettier --write .` | **not-measurement** | 状态保住 |

最后一行是关键对照：`prettier` 不在白名单里，所以它反而**正确**地保住了状态。**白名单是唯一防线，而它缺了 flag 维度。** 一条 `eslint --fix` 就能把「改了 5 处没验证」的提醒清空——这是用户最容易撞到的误静音路径。

**第二个入口**：`createMeasureSettler` 的 `dirs.size === 0` 分支（见 D）。

### B（P0）`node --check` 不算测量——粒度倒挂

**位置**：`DEFAULT_MEASURE_COMMANDS` 无 `node\s+--check`；`probeScriptName` 靠 basename 含 `check` 认探针

**实证**（`review-probes/probe-checkcount.mjs`，直接读 `package.json` 拆分，不传 `measureScripts` 走 `DEFAULT_MEASURE_SCRIPTS` 兜底，与生产路径一致）：把 `check` 脚本拆成 **24 条** `node --check <file>` 逐条喂 `measureVerdict('bash', {command}, cfg)`：

```
MEASURE  scripts/pack-check.mjs   rule=probe-script
MEASURE  scripts/check-panel.mjs  rule=probe-script
逐条：总计 24 条，判为测量 2 条
整条 npm run check → MEASURE rule=command-whitelist
```

**只有 basename 里带 `check` 的两个脚本文件被认成探针**，其余 22 条 `node --check lib/index.js` 之类全部 `not-measurement`。而整条 `npm run check` 算测量（命中 `MEASURE_HEAD` 的 `npm\s+run\s+check`）。于是：

> 一条命令跑 24 个文件 = **1** 次测量；逐个跑 24 次 = **2** 次测量。

**这是粒度倒挂，方向与 A 相反**——A 太宽，B 太窄。两者并存说明判定不是在度量「验证强度」，而是在度量「命令字符串像不像我认识的那几个」。

**真实影响**：本插件的开发者（也就是最常改它的人）用 `node --check` 做语法验证时，闸门认为他没验证。这直接损伤插件的可信度。

### C（P0）heredoc 体文本泄漏进探针判定

**位置**：`tokenizeCommand`（`lib/index.js:225`）、`runsProbeScript`（`:285`）

**根因**：分词器不识别 heredoc 边界，`cat`、`>`、`<<'EOF'` 与体内容一起被当普通词切开。于是体里任意 `node <探针名>` 都触发 `runsProbeScript`。注释声称「不接受命令行里随便某个 `.py` 长得像探针」，实际对 heredoc 体完全失效。

**实证**：

| 输入 | 判定 |
|---|---|
| `cat > .probe-x.mjs <<'EOF' … EOF` + `node .probe-x.mjs` | MEASURE `rule=probe-script`（**正确**，真跑了） |
| 同上但去掉最后一行 `node` | not-measurement（**正确**，纯写文件） |
| `cat > src/app.js <<'EOF'` / `// run: node probe.mjs` / `const a=1` / `EOF` | **MEASURE `rule=probe-script`（错误）** |
| `cat > README.md <<'EOF'` / `示例：python verify.py` / `EOF` | not-measurement |
| `echo "node probe.mjs"` | not-measurement |
| `grep _probe_body.py src/a.js` | not-measurement |
| `git commit -m "_probe.py"` | not-measurement |

第三行是缺陷：**写业务文件时注释里提一句探针名，就被判成测量。** 判定结果依赖 heredoc 体里的文本，与「实际执行了什么」无关。

**真机印证**（三份轮转日志合计 211 条 `status=confirmed`，去掉 `cd X && ` 前缀后的命令头分布）：

```
cat 160 / node 15 / echo 9 / npm 8 / L=\ 6 / sed 5 / timeout 1 / grep 1
```

**`cat` 那 160 条里，160 条全是 `cat > 文件 <<'EOF'` 形态（`grep "cat > " | grep -c "<<"` = 160），纯读的 `cat` 是 0 条。** 也就是说：**真机上 76% 的「已确认测量」是 heredoc 写文件，判定依据完全来自体文本。** 这条路径既是 C 的洗白通道，也是 B 的补丁面——把 `node --check` 加进白名单并不能救它。

### D（P0）`dirs.size === 0` 被当作「覆盖全部」

**位置**：`lib/index.js:2619`

```js
if (dirs.size === 0) { cleared = s.streakEdits.size; s.streakEdits.clear() }
```

以及 `:2683` `settled = ok && (cleared > 0 || s.ptcWrites > 0 || dirs.size === 0 || inPlace)`、`:2719` `if (ok && (cleared > 0 || dirs.size === 0)) s.fired.A = 0`。

**根因**：`measureDirs` 返回空集有两种含义——「这条命令管不到任何已知目录」与「这条命令覆盖全部」。代码把两者当同一件事，选了对洗白有利的那个解释。裸 `npm test`（参数里没有路径）就落进这个分支，于是**在任何目录跑一次裸测试，都会清空所有项目的 streakEdits**。

### E（P0）跨目录守卫在生产路径上失效，测试因不传 `cwd` 而恒绿

**位置**：`measureDirs`（`lib/index.js:1167`）；生产调用点 `lib/index.js:3852-3861`；测试 `test/sim.mjs:3709-3718`

`measureDirs` 第一行：

```js
const workspace = normDir(args?.workdir) || normDir(cwd)
```

`cwd` **无条件**进入候选集。生产调用点总是传 `cwd: session.header?.cwd`。于是 `cd /c/other && npm test` 得到候选集 `{cwd, c:/other}` 两个成员，匹配逻辑 `candidate.startsWith(dir + '/') || dir.startsWith(candidate + '/')` 让 `c:/work` 命中——但命中的含义是「cwd 与命令目录之一相关」，**不是「测量真的覆盖了 cwd」**。

**探针实证**（初始 `streakEdits = {c:/work/src/a.js: 3}`、`blindWrites = 4`、`armed = true`）：

```
测试原样（不传 cwd）        cleared=0  armed=true   blind=4   → 测试断言通过
生产路径（cwd=C:/work）     cleared=1  armed=false  blind=0   → 别的目录把本目录洗白
```

**为什么这条比 A 更值得警惕**：`test/sim.mjs:3709-3718` 有一条专门的守卫用例，名字就叫「settler 目录不匹配：没有 PTC 写入时武装保留」。它**是绿的**，所以维护者会认为这条防线存在。实际它测的是一个生产环境不存在的调用形态。全文件 33 处 `settler(` 调用只有 5 处传 `cwd:` ⇒ **整组 settler 用例都跑在无 cwd 的老语义上。**

**真机佐证**：历史日志（两份清理前备份，合计 398 条 inject）里 `signals=C` 有 253 条，其中 **58 条同时记着 `measured=yes`**（23%）。「改了没测量」与「这一步测过」同时成立，最自然的解释就是 E：测量发生在另一个目录，被 cwd 无条件纳入候选集后算到了本目录头上。

> 口径说明：这 398 条来自 `better-debug.log.pre-0.3.6` 与 `.bak-before-clean-20261203`；当前三份轮转日志里 inject 行为 0（2026-12-03 手工清理过）。引用时不可当作「当前版本行为」。

### F（P1）`measureVerdict` 返回形状不一致

**位置**：`lib/index.js:970` `if (code.length === 0) return false`

这是唯一返回裸布尔的分支，其余都返回 `{measure, rule, confidence}` 对象。调用点 `:3651` 取 `verdict.measure` → `undefined`；`:3669-3671` 把 `rule` / `confidence` 双双 `undefined` 写进日志。

**实证**：

```
run_code {code:'console.log(1)'}  → object  .measure=false
run_code {code:''}                → false（裸布尔） .measure=undefined
run_code {}                       → false（裸布尔） .measure=undefined
```

后果：日志出现 `rule=undefined confidence=undefined` 的行。0.4.5 刚修过「179/179 条 rule=legacy-measurement」，**同一类问题以另一形态复发**——说明修的时候只补了 `?? 'legacy-measurement'` 兜底，没修根因。

**附带**：公共 API 无兜底。`measureVerdict('bash', {command:'npm test'}, {})` → `TypeError: Cannot read properties of undefined (reading 'test')` at `:1006`。对比 `probeScriptName` 用 `cfg?.measureScripts ?? new RegExp(DEFAULT_MEASURE_SCRIPTS,'i')` 有兜底，`measureCommands` 没有。

### G（P1）`confidence` 硬编码 `'high'`，分桶失真且字段是死的

**位置**：`lib/execution.js:33`

```js
return { status: 'confirmed', rule: call.rule ?? 'legacy-measurement', confidence: 'high', ok }
```

`call.confidence` 的 `'low'`（description-intent 那条路会给 low）被丢弃。于是 `byConfidence` 恒只有一个桶——真机日志实测 `byConfidence=[{confidence:"high", count:65}]`，65 条无一分桶。

**而且这个字段前端从不消费**：`web/index.html` 只读 `byRule`（`:790-797`）。`byConfidence`（`lib/panel.js:1315-1317`）是**死字段**：算了、存了、传了、没人看。

### H（P1）`lastSettleStep` 不进 `CARRY`，跨 turn 回填窗口敞开

**位置**：`lib/index.js:3233`（`CARRY` 数组）、`:3435`（`fresh()` 里 `lastSettleStep: void 0`）、`:4346`（判据）

```js
if (atStep !== void 0 && s.lastSettleStep !== void 0 && atStep <= s.lastSettleStep) return
```

新 turn 里 `lastSettleStep` 恒为 `undefined`，判据恒 false ⇒ 「上轮最后一步写 → 本轮第一步测」的回填仍可能把已清零的写入补回来。

0.4.0 的 P0-1 修的是 `watchBase` 跨 turn（现在在 CARRY 里，注释写得很清楚）。**这一半没修**，同一个缺陷族。

### I（P1）隐藏目录两侧不对称

**位置**：`lib/watch.js:150` `if (dirent.name.startsWith('.')) continue`

所有点开头目录**整棵跳过**，且不受 `SKIP_DIRS` 管辖。反向：intent 侧的 `excludePaths` 由 `SKIP_DIRS` 拼成（`lib/index.js:311-315` 的 `EXCLUDE_DIR_ALT`），`.github` / `.vscode` / `.mindmaps` / `.dsh` **全部 COUNTED**。

后果：改 `.github/workflows/ci.yml`、`.vscode/settings.json`、`.mindmaps/`（本机会话的默认脑图目录）会持续推高 `blindWrites` 却**永不被 L1 复核**。

`KNOWN-ISSUES` 记为 L1-9 / P3。**级别低估了**：这是「只误报不漏报」，方向与 0.4.0 P1-2「两侧对齐」的修法相反。修 P1-2 的时候如果只对齐 `SKIP_DIRS`，这条会变成新的不对称。

### J（P1）`excludePaths` 整体替换默认，不合并

**位置**：`lib/index.js:486`

```js
excludePaths: toRegExp(raw.excludePaths, new RegExp(DEFAULT_EXCLUDE_PATHS,'i'), onInvalidRegex)
```

用户给一个值就**整体替换**默认。实测写 `excludePaths:'node_modules'` 后 `dist/` `__pycache__/` `target/` 全部失效。未排除的还有 `bin/ obj/ artifacts/ TestResults/ .vs/ .gradle/ Pods/ .terraform/ .nuxt/ .svelte-kit/ .pytest_cache/ .mypy_cache/ src/generated/`。

**重要更正**：这条在 **`v0.3.9` 就已存在**（`git show v0.3.9:lib/index.js` 同形），**不是 0.4.0 引入的回归**。写进 0.4.0 影响面里会误导。

---

## 3. 0.4.0 改动影响面评估（第二问）

`git diff --stat v0.3.9 v0.4.0` = **11 文件 +1838 / −27**：

| 文件 | 增量 | 性质 |
|---|---|---|
| `lib/watch.js` | +273（新文件） | 全新 L1 扫描层 |
| `lib/index.js` | +408 | 接入 L1、CARRY 改动、settler 改造 |
| `lib/panel.js` | +147 | watch 字段投影 |
| `test/watch.mjs` | +676（新文件） | L1 测试 |
| `web/index.html` | +25 | watch 卡片 |
| 其余 6 文件 | 少量 | 文案/导出 |

### 3.1 0.4.0 自认的四条缺陷（CHANGELOG）

- **P0-1 `watchBase` 不跨 turn** → 单步 turn 全程 L1 失效。**已修**（现在在 CARRY，注释详尽）。**但同族的 `lastSettleStep` 没修**（§2 H）。
- **P0-2 预算在扫描完成后才判**（20000 文件 ≈ 4 s）。**已修**（`deadlineCheckEvery 64`）。
- **P1-1 `cwd` 尾斜杠致键永不相等、C 阈值 4 折算成 2**。`normDir`（`:863` 附近）现在统一折反斜杠、去尾斜杠、折 MSYS/WSL 方言、`foldCase`。**修得对**。但 `measureDirs` 里 `normDir(cwd)` 无条件入候选集，**修 P1-1 时顺手引入了 E**——这是最典型的「修一个引入一个」。
- **P1-2 排除名单两份（`SKIP_DIRS` 14 项 vs `DEFAULT_EXCLUDE_PATHS` 11 项）**。**当前工作区已合并**：`EXCLUDE_DIR_ALT = [...SKIP_DIRS].sort().map(escape).join('|')`，`lib/watch.js:34-49` 的 14 项是唯一来源。**但 §2 I 的隐藏目录不对称不在 `SKIP_DIRS` 管辖范围内**，所以「合并完成」不等于「两侧对齐」。

### 3.2 0.4.0 引入的、CHANGELOG 没写的风险

1. **L1 与 intent 的双计（已处理，但依赖一个易碎约定）**
   `:4018-4021` 让 intent 与 watch 共用 `writeSeen` 键，且**让位方向只有一个**：`if (alreadySeen && source === 'watch') return false`。注释警告「写成『source===\'watch\' 才登记、否则跳过』会把 intent 自己挡在门外（streakEdits 每路径每步最多 +1，repeatEditThreshold=4 于是实际要求 4 个不同 step，A 在 0.4.x 上完全失效）」。**这段注释是对的，但它描述的是一个曾经犯过、且极易再犯的错。** 没有任何测试锁住这个方向（`grep lastSettleStep\|先写后测 test/watch.mjs` → 空）。
2. **PTC 写入与 L1 差异的双计（已处理）**
   `:3696-3704` 用 `ptcWriteSteps` 让 L1 整步跳过已被 PTC 记账的 step（`:4337`）。理由诚实：「PTC 写入位置未知，diff 出来会重复记」。**但代价是：PTC 写入的文件永远进不了 `streakEdits`，A 对它们完全失效。** 这是刻意的取舍，应写进 README 的限制说明，否则用户会困惑「为什么我在 run_code 里改文件，A 从不响」。
3. **`watchBudgetMs` 从 300 改 800（0.4.1）**
   实测：61 文件 5 次扫描 4.7/4.7/5.1/6.2/8.2 ms，中位 **5.1 ms**，余量 **155.9×**；100 步累计 0.5 s。**当前工作区这个预算是浪费的**，800 ms 意味着「扫到 800 ms 才放弃」，而真实耗时 5 ms。问题不在预算大小，在于**没有「扫完发现只用 5 ms」的反馈通道**——用户在面板上看到「watch 降级」时，唯一建议是「调大 watchBudgetMs」，而实际瓶颈可能根本不是扫描。
4. **`aborted=true` 的处置**
   注释把 `truncated`（结构性，会话记忆降级）与 `aborted`（时间性，丢弃结果重试）分得很清楚，这是好设计。`test/watch.mjs:755-790` 有两条用例（连续 abort 达阈值降级 / 降级后只记 1 条 abort）。**但 `KNOWN-ISSUES` 仍写「没有一条用例覆盖 aborted=true 时的连击」——文档漂移，L1-2 已修且已配用例。**
5. **`scanWorkspace` 的静默失明**
   不传 `{readdir, stat, open}` 时返回 `entries=0, truncated=false, aborted=false`，**不抛错不告警**。调用方看到「0 个文件」会以为工作区是空的。真机上不会发生（生产总传），但任何第三方调用者都会踩。应改成抛错或返回 `{ok:false, reason:'no-fs'}`。

### 3.3 影响面结论

**0.4.0 没有破坏 0.3.9 的任何既有功能。** 8 文件工作区 + 707 条用例全绿（`npm run check` PASS、`npm run lint` ok、`npm test` 跨 unit/posix/linux/slow 四个变体共 2250 次断言全过），`v0.3.9 → v0.4.4` 的所有 tag 都能独立跑通。

**但 0.4.0 引入了一个新的失败模式：判据的「洗白面」变宽了。** 0.3.9 的 C 只能被「真的跑了测试」清掉；0.4.x 里 `dirs.size === 0`（D）、`cwd` 无条件入候选集（E）、heredoc 体文本（C）三条新路径都能清掉它。**这不是回归，是新功能的攻击面。** 修 D/E/C 三条，0.4.x 的净收益才能兑现。

---

## 4. 面板层审查

### 4.1 数据正确性

- **`reconcileClass`（`lib/panel.js:631-638`）**：`return fresh === 'read' ? 'read' : 'other'`——只重判 `read`。历史 `other` 桶里的 `web_fetch` / `read_image` **永远洗不回来**。0.4.x 之前把「取得新事实」全归 `other`，修分类器后旧数据仍显示 `other`，用户会以为分类器没生效。
- **`looksLikeTestSession`（`:625-628`）**：`TEST_SESSION_PATTERN = /^s1$|^s[a-z0-9]{4,5}$/` 会把真实会话 id 误判成测试会话。`:881` 只用于计数提示，**无功能破坏**——但会让「测试夹具会话数」这个面板指标长期非零，而 `scripts/check-panel.mjs` 的断言 #1 正是 `eq('测试夹具会话数', ..., 0)`。**一条永远不成立的自检断言 = 自检被忽略。**
- **`absorb()` 字节偏移（`:1470-1483`）**：探针实证切在多字节字符中间**不产生 U+FFFD、行完整**。PANEL-1 应撤销。

### 4.2 日志解析层的五个静默缺口

**L（P2）时间戳只认 `Z` 结尾。** `LINE_RE = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s+([\s\S]*)$/`（`lib/panel.js:149`）。

探针：`2026-12-16T01:02:03.456+08:00 inject …` → `injects.total=0`，但 `log.lines=1`。**行被数进了总行数，却没有任何桶收它。** 本机日志全是 `Z`（`toISOString()` 产出），所以真机不炸；但任何手工追加、跨时区导出、或第三方写入的行都会这样静默消失。

**M（P2）未知 kind 静默吞掉。** `brandnew session=s turn=1 foo=bar` → `lines=1 injects=0`。`parseLine` 有 22 个分支全靠字符串前缀识别，**日志行没有 schema/version 字段**。新版本写的 kind 被旧面板读到时，只增加 `lines`，不进任何桶，也不告警。

**N（P2）「七条信号之和 = 触发次数」是假话。** `web/index.html:355` 的 hint 逐字：

> 「每次注入只归一个信号，所以各条之和等于触发次数（多信号同时命中时这里会显示 `A+B` 这种组合，那才是不相等的场合）。」

前半句与后半句互相取消。实测：单条 `signals=A+B+F` → `injects.total=1`，`sum(bySignal)=3`。`lib/panel.js:872-877` 对组合信号**逐信号 +1**，所以只要出现组合，七根条之和就大于触发次数。括号里那句「那才是不相等的场合」是事后补丁，读起来像免责声明而不是规则。**正确写法：和 ≥ 触发次数，差额 = 组合信号的额外计数。**

**P（P2）`rotationCount` 是模块级、切文件不清零。** `lib/panel.js:1438` `let rotationCount = 0`；`resetCache(logFile)`（`:1487`）重建 `logCache` 但**不动 `rotationCount`**。

探针（`review-probes/probe-rot2.mjs`）：

```
A 轮转后 rotation.count = 1
切到全新文件 B：rotation = {"count":1, "archives":[]}   ← 应为 0
B 自己轮转一次后 rotation.count = 2                     ← 应为 1
```

后果：面板会对着一个从未轮转过的文件说「轮转过 1 次」。影响面窄（正常只有一个日志文件），但这是 `resetCache` 的语义漏洞——它叫 `reset`，却没有重置全部模块级状态。

**Q（P2）`logKeep=1` 时 reset 边界静默消失。** `replayArchives`（`:1506`）`n = Math.max(0, Math.min(20, Number(keep) || 0))` 只读 `.1`..`.n`。`logKeep` 默认 2 时 `.2` 刚好在界内；`logKeep=1` 时落在 `.2` 里的 reset 行被跳过，`reset={count:0}`。这是「归档补读」与「reset 边界」两个特性交叉处的缺口，零测试覆盖。

### 4.3 死字段与未消费数据

`grep` 实证前端**从不读取**的叶子键：

| 字段 | 后端算了 | 前端读了 |
|---|---|---|
| `measures.byConfidence` | ✅（`:1315-1317`） | ❌ |
| `telemetryAnomaly` | ✅ | ❌ |
| `generatedAt` | ✅ | ❌ |
| `log.arms` | ✅ | ❌ |
| `selfReport.triesMax` | ✅ | ❌ |
| `estimate.injectionTokens` | ✅ | ❌ |
| `log.skills` | ✅ | ❌ |
| `log.watch.aborts` | ✅（`:1217`，与 `blindSteps` 同值） | ❌（只有 `test/panel.mjs` 读） |

其中 **`byConfidence` 最该修**：它本该是「这个测量判定有多可信」的唯一可见信号，现在恒为 `[high N]`（§2 G），且没人看。两个问题叠在一起——数据错、且不展示——所以谁都没发现。

`futile.bySession` **是**被消费的（USED），别误删。

### 4.4 文案自相矛盾

1. **已发布版本 `v0.4.4` 的 `web/index.html:467`**：「另有 N 步扫描被预算砍断、结果丢弃（下一步会重试，不影响后续观测）」。**这句话在真机上是假的**：`lib/index.js:4186` 对 abort 也累计 `watchSlowStrikes`，连续 3 次就 `s.watchDegraded = true` 并停扫——所以「每一步都被砍断」时根本不会重试，而且再也不会观测。真机历史数据（`better-debug.log.pre-0.3.6` + `.bak-before-clean-20261203`，修前）里 131 条 abort 对应面板只看到 17 步观测，正是这个谎报的现场。
   **工作区已修（0.4.6 缺陷 J，未提交、未发版）**：`web/index.html:570-582` 改成三档分支——`blindSteps>0 && steps===0` → 「这一步起就一直没扫到结果」；`blindSteps>steps` → 「这是常态失明，不是偶发抖动」；否则才说「属于偶发抖动」。`git show v0.4.4:web/index.html | grep 常态失明` = 0 命中，工作区 2 处，确认这是新代码。
   **修完的实测口径也变了**：当前三份轮转日志里 7 条 `watch-abort` 有 6 条下一步真的出现 `watch` 行（step 881→888、888→904、960→966、1150→1166、1260→1261→1286），1 条进 `degraded`（921→928），1 条后面没了（1462）。⇒ **「下一步会重试」在新版本里基本成立**；旧结论「31 条 abort 只有 1 次重试」是修前数据，不能当现存缺陷引用。
2. **降级分支文案**：「调大 `watchBudgetMs` / 加 `excludePaths`」与「本步扫描被 deadline 砍断」在同一张卡片里互斥出现——前者暗示预算不够，后者说明预算已经不够用了。**给的建议和诊断结论打架。**
3. **`web/index.html:674-676` 自述卡只有单侧告警**：`rateClass(frate, sdec, 'down', 0.1, 0.3)` —— `dir='down'`，≥30% 红、≥10% 黄、**0% 绿**。方向本身站得住（误报多是判据有问题），缺的是另一侧：**误报率长期贴近 0 也可能是模型在敷衍地回「属实」**，这个反信号没有任何地方表达。`triesMax`（用满两次机会才判 none 的条数）已经算好了（`lib/panel.js:1362`），却**只出现在 `test/panel.mjs` 的夹具里，前端零消费** —— 它正是区分「判据准」和「模型懒得看」的现成字段。

### 4.5 面板内容缺失（0.4.0 新能力没暴露）

L1 扫描层有 12 个 `watch*` 变量进了 `resetState()`，但面板只展示了 `writes` / `removedSteps` / `removed` / `gapRuns` / `gapKept` / `gapSkipped`。**没暴露的**：

- `watchBaseTurn`（基线属于哪个 turn）——诊断 P0-1 类问题的唯一线索
- `ptcWriteSteps`（哪些 step 被 PTC 认领）——解释「为什么 A 对 PTC 写入不响」的唯一线索
- 扫描耗时分布（median / p95）——判断 `watchBudgetMs` 该不该调的唯一依据

`watchNote` 那段文案写得很好（「删除不计入盲改（C 数的是未验证的新内容，删临时文件是收尾清场）」），但它解释的是**已经展示的数字**，没有解释**缺失的数字**。

---

## 5. 测试与质量门

### 5.1 绿的事实

```
npm run check   → PASS（24 条 node --check 全过）
npm run lint    → [lint] ok — 没有未引用的模块级声明
npm test        → 4 个平台变体（unit / posix / linux / slow），共 11 次套件执行：
                  sim.mjs 448 · execution.mjs 10 · watch.mjs 43
                  · panel.mjs 190（slow 变体 191）· client.mjs 16
                  ⇒ 唯一用例 707 条；跨变体累计执行 2250 次，0 FAIL
```

### 5.2 零覆盖的盲区（`grep` 实证）

| 盲区 | 验证命令 | 结果 |
|---|---|---|
| 白名单 flag 维度（§2 A） | `grep -rn -- "--fix\|--write\|--watch\|updateSnapshot\|install-types" test/` | **空** |
| 隐藏目录两侧（§2 I） | `grep -rn "\.github\|startsWith('.')" test/watch.mjs` | **空** |
| intent/watch 让位方向（§3.2-1） | `grep -n "lastSettleStep\|先写后测" test/watch.mjs` | **空** |
| 跨目录守卫（§2 E） | `grep -c "cwd:" test/sim.mjs` = 5 / `grep -c "settler(" test/sim.mjs` = 33 | **28/33 无 cwd** |

**这四条盲区正好覆盖了本报告全部 P0。** 测试绿是因为测试没测这些，不是因为代码对。这是审查里最需要说清的一句话：**707 条用例全绿不构成对 §2 的反驳。**

### 5.3 自检脚本失效

`scripts/check-panel.mjs`（`npm run panel-audit`）对当前真机日志报两条不成立：

```
medianSteps: null < 1
read 桶仍为 0（分类器没生效？）
```

原因是它跑在**空窗口**上（当前主日志窗口内无 inject），断言把「没数据」当「数据错」。审计脚本在空输入上自伤 ⇒ 维护者会习惯性忽略它的红。**一个会误红的门等于没有门。**

---

## 6. 文档漂移（会误导后续维护）

| 文档说法 | 事实 | 后果 |
|---|---|---|
| CHANGELOG「A 与 C 从 3 改成 4」写在 0.4.0 | `git show v0.3.9` 已是 4；描述的是 0.3.x 内部演进 | 影响面评估时误判为 0.4.0 行为变更 |
| KNOWN-ISSUES「没有一条用例覆盖 aborted=true 连击」 | `test/watch.mjs:755-790` 已有两条 | L1-2 已修却仍挂在待修清单 |
| KNOWN-ISSUES 把隐藏目录不对称记为 P3 | 只误报不漏报，但方向与 P1-2 修法相反 | 修 P1-2 时会造成新不对称 |
| KNOWN-ISSUES 保留 PANEL-1（多字节切分） | 探针证明实践上不成立 | 占用注意力 |
| `web/index.html:582`「下一步会重试」 | **v0.4.4 版确实不重试（连续 3 次 abort 就降级停扫）**；工作区 0.4.6 缺陷 J 已改成三档文案，但未发版 | 用 v0.4.4 的用户仍在读那句假话 |
| KNOWN-ISSUES 未记 `rotationCount` 不清零（§4.2 P） | 探针实证 | 单文件场景不显形，多日志/测试场景会 |
| README 未说明「PTC 写入不进 streakEdits，A 对其失效」 | 代码注释里写了，用户文档没写 | 用户困惑「A 从不响」 |

---

## 7. 修复优先级

### 立即（P0，一次改一处，每处配一条先红后绿的用例）

1. **拆语义**：`measureVerdict` 返回值从 `{measure}` 改成 `{obtains, verifies}`。C 看 `obtains`，A 看 `verifies`。
   - 先写用例：`eslint --fix` → `{obtains:true, verifies:false}`；`node --check` → `{obtains:true, verifies:true}`；`prettier --write` → `{obtains:false, verifies:false}`。
   - **这一步做完，A 与 B 同时解掉，且方向不再打架。**
2. **flag 维度**：给 `DEFAULT_MEASURE_COMMANDS` 加反向排除 `(?!.*\s--(?:fix|write|watch|updateSnapshot|install-types)\b)`，或（更好）在 `measureVerdict` 里对命中的命令做二次 token 扫描。
3. **heredoc 边界**：`tokenizeCommand` 识别 `<<[-]?['"]?(\w+)['"]?` 到对应终止行，体内容不参与命令匹配。
4. **`dirs.size === 0`**：区分「无候选」与「覆盖全部」。无候选时不清账（保守方向 = 不洗白）。
5. **`measureDirs` 的 `cwd`**：只在「命令里没有路径」时才把 `cwd` 当候选；命令里有 `cd X` 时用 `X`，不用 `cwd`。
6. **把 `test/sim.mjs` 里 28 处无 `cwd` 的 `settler(` 调用补上 `cwd`**，让守卫用例真正覆盖生产形态。

### 短期（P1）

7. `measureVerdict` 空 code 分支返回 `NO` 对象，不返回裸 `false`。
8. `lib/execution.js:33` 传 `confidence: call.confidence ?? 'high'`。
9. `lastSettleStep` 进 `CARRY`。
10. 隐藏目录：要么 watch 侧也走 `SKIP_DIRS` 判定（`!SKIP_DIRS.has(name)` 而非 `startsWith('.')`），要么 intent 侧把 `.` 开头目录也排除。**两侧必须同一判据。**
11. `excludePaths` 改成「用户值 ∪ 默认值」而不是替换。
12. `scanWorkspace` 无 fs 注入时抛错。

### 中期（P2）

13. `reconcileClass` 覆盖 `web_fetch` / `read_image`。
14. 删死字段（`byConfidence` 要么修 G 后展示，要么删；其余 6 个直接删）。
15. 改三处矛盾文案。
16. `check-panel.mjs` 空窗口时 skip 而非 fail。
17. `TEST_SESSION_PATTERN` 收紧，或从 check-panel 断言里移除。
18. README 补「PTC 写入对 A 不可见」的限制说明。
19. `resetCache()` 里一并重置 `rotationCount`（§4.2 P）。
20. 面板补一条「误报率长期为 0 + `triesMax` 偏高」的反向告警（§4.4-3）。
21. `LINE_RE` 放宽到 `[+-]\d{2}:\d{2}`，或对未匹配行计数并上抛（§4.2 L）。
22. `replayArchives` 的 `keep` 下限至少 2，或显式说明 `logKeep=1` 会丢 reset 边界（§4.2 Q）。

### 结构性（不急，但要有计划）

23. `apply()` 内按阶段加段落边界，把「state → 决策」抽成纯函数 `decide(state, call)`。
24. 面板补三个缺失指标（`watchBaseTurn` / `ptcWriteSteps` / 扫描耗时分布）。
25. 日志行加 schema 版本字段，让未知 kind 能被识别而不是静默吞（§4.2 M）。

---

## 8. 一句话给作者

这个插件的注释质量高到可以直接当设计文档读——47% 的注释密度、每处不变量都有「为什么不是另一种写法」的说明，这在 agent 插件里罕见。**但注释里反复出现的一句话暴露了根因**：

> 「这里判错的代价是 C 被洗白（方向相反）。」

作者知道方向会反，所以每次都选「宁可不认」的保守侧。问题是**保守侧在 A 和 B 上正好相反**——C 要少洗白（收紧），A 要少漏报（放宽），一个布尔承担不了两个方向。**把那个布尔拆成两个，比继续在正则里加例外要省力得多。**

---

*本报告全部结论均有源码行号或探针输出支撑。标注「实证」的条目可用 `review-probes/probe-*.mjs` 复现（`cd review-probes && node probe-<name>.mjs`）。*

---

## 9. 修复落地记录（2026-12-16 21:40 补记）

§7 的「立即」六条与「短期」第 7–11 条已在同一天落地，逐条先写会红的用例、再改实现。以下只记**实际改了什么**与**为什么这样改**，重复论证见 §2。

### 已关闭

| 编号 | 修法 | 用例 | 状态 |
|---|---|---|---|
| A | 新增 `writeModeReason(command)`（`lib/index.js:1111`）：按 token 扫 flag，`--fix` / `--write` / `--watch` / `--updateSnapshot` / `-u` / `--install-types` / `--allow-dirty` / `--force`(tsc build) 命中即否决，返回 `{measure:false, rule:'write-mode', reason}` | `A：改文件 / watch / 装依赖类 flag 一律不算测量`（14 格）+ 反向 13 格 + rule 保留 1 格 | ✅ |
| A′ | 多段命令：`splitSegments()` 按 `&&`/`\|\|`/`;`/换行切段，**引号内不切**；任一段命中白名单即算测量 | `A：多段命令里任一段是测量就算测量`（6 格）+ 反向 3 格 + 纯写入 3 格 + 引号 6 格 | ✅ |
| B | `MEASURE_HEAD` 补 `node\s+--check(?:=\|\s\|$)` | `B：node --check 是语法验证`（6 格）+ 反向 5 格 | ✅ |
| C | heredoc 正文剥离后再判定（`stripHeredocBodies`，已有实现，此前只用于 writeModeReason 之前的命令原文） | `C：heredoc 正文里的命令不算执行`（6 格）+ 骨架保留 + 非 heredoc `<<` | ✅ |
| D | `dirs.size === 0` 不再清账：`cleared = 0`，只记 `lastMeasure` | `settler 目录不匹配` 组 | ✅ |
| E | `measureDirs` 的 `cwd` 只在**命令不以 cd 开头**时进候选；`cd X && npm test` 的管辖范围只有 `X` | `E：cd 到别的目录跑测试，不得清本目录的账` + `measureDirs 认 cd 形式`（16 项，含反向「cd 不在开头时 workspace 仍在」） | ✅ |
| F | 空 code 分支 `return false` → `return NO` | `run_code` 组 | ✅ |
| G | `confidence: call.confidence ?? 'high'` | `test/execution.mjs` | ✅ |
| H | `lastSettleStep` + `lastSettleTurn` + `watchBaseStep` 进 `CARRY`；`settledAcrossGap` 判据 | `L1 跨轮水位`（2 格） | ✅ |
| I | `DOT_SKIP_DIRS` 派生 + `EXCLUDE_DIR_ALT` 两侧共用 | `test/watch.mjs` | ✅ |
| J | `toRegExpUnion(raw, fallback)`：用户值 **∪** 默认值 | `excludePaths 并集`（2 格） | ✅ |
| P1-12 | `scanWorkspace` 缺 fs 注入时抛 `TypeError`（此前静默返回空快照） | `缺 fs 注入必须抛错` | ✅ |

### 未关闭（需要设计层改造，不在本次范围）

- **§7-1 拆语义**（`{obtains, verifies}`）：这是把 A 与 B 的方向冲突从根上解掉的唯一办法。本次用「flag 否决 + `--check` 白名单」两条补丁压住了症状，**但补丁表会继续变长**——每出现一个新 `--fix` 形态就要加一条。`measureVerdict` 仍返回单布尔。
- **§7-6 补 28 处 `settler(` 的 `cwd`**：只补了新增的 E 用例，历史 28 处仍是老语义。它们现在跑的是「无 cwd」分支，与生产形态不一致——E 修好之后这些用例的绿灯含义仍然偏弱。
- **§4.3 死字段**：`byConfidence` 现在数据对了（G 已修），但前端仍不消费。要么展示，要么删。
- **§4.2 L/M/N/P/Q/R**：日志解析层的静默缺口，全部未动。

### 测试基线（本次结束）

`sim 465/465` · `execution 16/16` · `watch 50/50` · `panel 190/190`（slow 变体 `191/191`）· `client 16/16`；
`npm run verify` **exit 0**（`check` 24 条语法 + `lint` + `pack-check` + `test:probe` 三组端到端回路）。

用例增量：`sim` 448 → **465**（+17），`watch` 43 → **50**（+7）。
