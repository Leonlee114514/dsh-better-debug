# 已知问题留档（KNOWN ISSUES）

> 本文件记录 **当前版本里已知但尚未解决** 的问题，按「影响面 × 可观察性」分级。
> 这里每一条都经过实测或逐行核对，并带代码位置；写下来是为了让下一轮审查不再把它们当成新发现重捞一遍。
>
> - 对应版本：0.5.1（`package.json` 0.5.1）；0.3.9 条目标注「0.4.0 已关闭」，判据层条目标注「0.4.7 已关闭」，单布尔判据条目标注「0.4.8 已关闭」。0.5.0 含：L1 观测加固（L1-5 / L1-8 / L1-12 关闭，L1-4 只补可审计日志、保守丢弃仍在）、F2 指纹续期、F4 可信绿加固、F5 探索性对照，以及 2026-12-23 P0 复审的统计风险集与测量分类修复。0.5.1 含：M 输入换成 per-series 无进展轮数（默认 `shadow` 只观测）、F 目标回落（SIG-2 关闭）、A/C 合成一笔账（`fired.AC`）、PowerShell 方言放宽、L1-4 复核（就地测量本就覆盖，补「非就地测量不得洗白」守卫）；详见 [CHANGELOG 0.5.1](./CHANGELOG.md)。
> - 用例基线：sim 567/567、trial 15/15、execution 21 个 PASS、watch 71/71、panel 196/196（slow 197/197）、client 16/16（`npm run verify` exit 0，含 posix / linux / slow 变体与探针）
> - 相关文档：`README.md` 的「适用范围与边界」记录的是**设计上接受的边界**，本文件记录的是**实现上尚未修掉的问题**，`CHANGELOG.md` 记录的是**已经修掉的问题**。历次审查的原始文档已不再单独保留（结论并进这两份），需要论证过程时查 git 历史。
> - **0.4.0 影响面评估**在最前面（第 16 行起）：那一节是「换判据」这次改动单独的一份评估，含 1 条真回归（L1-1，A 信号失效，**0.4.2 已修复**）与 1 条未关闭的 P1（L1-3）。读本文件先读那一节。

## 怎么用这份文件

1. **不阻断发布**：P0 已全部关闭，下面的条目都不阻断发版。但每修一条就删掉对应小节 —— 留着过期条目比没有更糟。**0.4.0 影响面评估里的 L1-1 已在 0.4.2 关闭**（A 信号失效，属「装上了却不工作」，不能带着发版）；L1-2 已在 0.4.6 关闭，L1-4 已在 0.5.1 复核后判为「不用修」（就地测量本就由 `inPlace` 覆盖，反方向由 7c5 钉住）；**只剩 L1-3 一条 P1**，不阻断发版。
2. **不要凭本文件改阈值**：SIG 组的结论是「记账层错」，不是「阈值不对」。调阈值只会把同一个缺陷换个症状。
3. **修复必须带回归测试**：这轮 12 条缺陷里有 9 条属于「只在特定形态下才坏」，读源码读不出来，只能靠用例钉住。

## 0.4.0 影响面评估（L1 工作区字节指纹）

> 评估对象：`v0.3.9..v0.4.1`（`1a00ea7` 换判据 / `e720b90` 单次超预算不降级）。
> 方法：全部结论都来自**真 fs 探针**（`mkdtemp` 建真实目录树 + 真实 IO），不是读代码推的；每条都附可复现的探针形态。
> 一句话结论：**判据方向是对的，但 0.4.0 换判据时把「一次写入」的身份定义从「一次工具调用」换成了「一次路径首次出现」，由此产生 1 条真回归、4 条新误报、4 条新失明、3 条配置兼容破损。**

### 总览

| ID | 问题 | 级别 | 位置 |
|---|---|---|---|
| L1-1 | ~~同一步内多次改同一文件被压成一次，A 信号在 0.4.1 完全失效~~（**真回归**，0.4.2 已修复） | 已关闭 | `lib/index.js:3845` |
| L1-2 | ~~扫描被预算砍断时永不降级，结构性失明复活~~（0.4.6 缺陷 D 已关闭） | 已关闭 | `lib/index.js:4185` |
| L1-3 | 一条命令批量改文件全算盲改（格式化器 / VCS；~~批量删除~~ 0.4.4 已摘出） | **P1**（删除部分已关闭） | `lib/index.js:3970` |
| L1-4 | ~~同一步「先写后测」的写入被保守丢弃~~（**0.5.1 复核关闭**：就地测量由 `inPlace` 覆盖，7c4 实测无误报；反方向「非就地测量不得洗白」由 7c5 钉住） | 已关闭 | `lib/index.js:5833` |
| L1-5 | ~~日志文件落在 cwd 内即自污染（`.txt`/`.jsonl`/`.md`）~~（**0.5.0已关闭**：扫描排除日志主文件及轮转归档，日志照常落盘） | 已关闭 | `lib/index.js:4022` |
| L1-6 | 模型零动作、用户 IDE 保存也计入盲改并触发 A/C | P2 | `lib/index.js:3970` |
| L1-7 | ~~`watchIo` 部分注入 → 完全静默失明~~（**0.4.7 已关闭**：缺 fs 注入改为当场抛 TypeError，由 scan-failed 分支落 `watch-degraded`） | 已关闭 | `lib/watch.js:158` |
| L1-8 | ~~`cwd` 不存在/不是字符串 → 零日志~~（**0.5.0已关闭**：`no-cwd` / `scan-failed` 显式落一次 `watch-degraded`，不伪造零写入） | 已关闭 | `lib/index.js:5197` |
| L1-9 | ~~点目录（`.github` 等源码目录）整棵跳过~~（**0.4.7 已关闭**：改按 `DOT_SKIP_DIRS` 判断，两侧共用同一份名单） | 已关闭 | `lib/watch.js:222` |
| L1-10 | ~~自定义 `excludePaths` 整体替换默认~~（**0.4.7 已关闭**：`toRegExpUnion` 改成并集） | 已关闭 | `lib/index.js:530` |
| L1-11 | `bin/` `obj/` 等构建产物目录未排除 | P2 | `lib/watch.js:SKIP_DIRS` |
| L1-12 | ~~路径大小写不归一，同一文件被计两次~~（**0.5.0已关闭**：win32/darwin 折大小写、Linux 保留，intent/指纹共用 `normWatchPath`） | 已关闭 | `lib/watch.js:112` |
| L1-13 | 每步固定税：20000 文件 664–719 ms/步 | P2 | `lib/index.js:4002` |

### 一、行为回归（0.3.9 有、0.4.x 坏）

#### L1-1 同一步内多次写同一文件塌成一次 —— A 信号失效 — 已关闭（0.4.2）

`noteWrite` 的去重键是 `step|path`（`lib/index.js:3845`），一个 step 内第二次写同一路径直接 `return false`。0.3.9 数的是「intent 事件次数」，同一文件改 4 次 = 4 次；0.4.x 数的是「路径首次出现」，同一文件改 4 次 = **1 次**。

探针（同一步内对同一文件写 4 次、内容各不同、4 个 `fs/edit-intent`）：

| 版本 | 结果 |
|---|---|
| 0.3.9 | `arm=YES signals=A` |
| 0.4.1 | `arm=no A=no` |

`repeatEditThreshold` 默认 4（`lib/index.js:441`），而 `streakEdits` 每路径每步最多 +1 → **A 信号要求「同一文件在 4 个不同 step 上各被改一次」**，这正是 0.3.9 之后被刻意改掉的语义（D2 修法要求同一步多次编辑各算一次）。源码注释 `lib/index.js:3834-3835` 声称「step 未知时退化成 `?|path`：同一 step 内多次写同一文件仍然各算一次」—— **与实现相反**：`?|path` 同样把同一步的多次写塌成一次，只是塌得更彻底（跨 step 也塌）。

这是唯一一条「0.3.9 能响、0.4.x 不响」的功能性回归，且方向是**漏报**（该报的不报），比误报更该先修。**已在 0.4.2 修复并发布**：改动落在 `lib/index.js:3845-3859`，回归用例在 `test/watch.mjs` 的「3b. 同一步内多次写同一文件」一组（2 条）。

**修法（0.4.2 已落地）**：去重键保留 `step|path` 用于「跨通道去重」，但**只有 L1 侧才允许被它挡下**；intent 侧的语义本来就是「一次调用一次」，必须每次事件都计数。改动只有三行（`lib/index.js:3845-3847`）：

```js
const alreadySeen = s.writeSeen.has(key)
if (alreadySeen && source === 'watch') return false   // 只有 L1 让位给 intent
s.writeSeen.add(key)                                  // intent 照样登记，供 L1 后续让位
```

验证结果（真 fs 探针 + 全量用例）：

| 检查 | 打补丁前 | 打补丁后 |
|---|---|---|
| 同一步同一文件改 4 次 | `arm=no A=no` | `arm=writes=4 A=YES`（与 0.3.9 一致） |
| 走 intent 的 4 处写入 + 同一步 `npm test` | `cleared=4` | `cleared=4`（未破坏） |
| heredoc 6 处 + 裸 `npm test` | `cleared=6`，步5 写 4 → `blind=4` | 同（未破坏） |
| `npm run verify` | 全绿 | 全绿（1973 条 PASS，exit 0） |

注意：`alreadySeen && source === 'watch'` 而不是 `if (source === 'watch') {…} else {…}` —— 第一版写成后者时 intent 不再写 `writeSeen`，L1 后续就无法让位，会变成同一处写入计两次（`writes=2`）。这个偏差在探针里一眼可见，说明这条改动必须带「intent + L1 看同一处写入 → `writes=1`」的回归用例，否则下次重构会原路退回。

### 二、新增误报（0.4.0 引入了 0.3.9 没有的假阳性）

#### L1-3 一条命令批量改文件 → 全部算盲改（P1）

L1 只看「字节变了」，分不清「模型敲的」与「模型跑的工具敲的」。探针结果：

| 场景 | 结果 | 0.4.4 |
|---|---|---|
| `npx prettier --write .` 改 30 个文件 | `blind=30 arm=YES signals=C` | 仍如此（未修） |
| `git checkout -- .` 还原 12 个文件 | `blind=12 arm=YES` | 仍如此（未修，且**刻意不修**：让它洗白等于开后门） |
| `rm -rf` 删 30 个文件 | `blind=30 arm=YES` | **已修**：删除不计数，只落 `watch-removed` |
| `mv src src.bak` 重命名目录 | `watch=80 blind=80 arm=YES` | 部分改善：80 个删除不再计数，但 80 个新建仍计 |

**0.4.4 只摘掉「删除」这一种变化**（`lib/watch.js` 的 `diffWorkspace` 返回 `{ changed, removed }`）：C 的语义是「你写了一堆没验证过的新内容」，删文件不是新内容 —— 它恰恰经常是收尾清场（AGENTS.md C2）。0.4.3 的真机误报就出在这里：`rm -f .probe_body*.py pipeline/pipe.py.bak-20261213` 删 5 个临时文件 → `blind=5` → 开口。

删除仍然落一行 `watch-removed session=… step=… removed=N paths=M`，**不推 blindWrites、不解除交付态**。两个「不做」各有理由：不动 `s.done` 是因为交付后删临时文件不该让闸门重新武装；不让删除清零是因为 `git checkout .` 会因此变成洗白后门。

`prettier` / `eslint --fix` / `gofmt` / `cargo fmt` 全部不在 `MEASURE_HEAD`（`lib/index.js:147-161`）里 —— 它们是「改文件」不是「测量」，L1 判得没错，错的是**把工具行为归因给模型**。这一半仍然开着：要修得先能区分「工具调用窗口内产生的写入」（见下方修法 4）。

#### L1-4 同一步「先写后测」洗不白 — 0.5.1 复核后关闭

`lastSettleStep` 闸（`lib/index.js:5833`）以 step 为界：`atStep <= s.lastSettleStep` 一律跳过。而 heredoc / `sed -i` 的写入要**下一步**才被 diff 看见、再回填到 `step - 1`。于是：

- 步2：heredoc 写 8 个文件（无 intent）＋ **同一步**另一个 `ops_bash` 跑 `npm test` 通过 → `cleared=0`
- 步3：`writes=8 blind=8 signals=C`

对照：同样 8 个写入但**走 intent** → `cleared=4` 正常清零。所以这条只打「用脚本批量写 + 同一步验证」这一种形态 —— 恰恰是 0.4.0 想覆盖的那种形态。

**0.5.0进展：** 上面的「先写后测」误报本身没有修掉。pre-step 快照分不清同一步里的「先写后测」与「先测后写」，放宽归因会把测量后的新写入错算到测量之前，抵消 C 的重新上膛；因此仍保留丢弃。改动是让吞掉可审计：同一步被 `lastSettleStep` 压下的非默认排除、非 intent 已记账差异数落 `watch-settled … suppressed=N reason=same-step-boundary`；跨轮 gap 被水位消费时 `watch-gap` 补 `consumed=N`。看到诊断行不等于写入已计入，`blind` 仍不增加。

**回归（0.5.0）：** `test/watch.mjs` 新增 7c4 组，把这条形态钉成期望行为 —— 步 2 批量写 8 个文件（走脚本、无 intent）后同一步跑一条绿的 `npm test`，步 3 的 pre-step 必须落 `watch-settled session=s-same step=3 at2 suppressed=8 reason=same-step-boundary`，且不得出现 `blind>0` 的 watch 行。

**0.5.1 复核（结论修正）：** 上面这条探针里 `npm test` 是**就地**跑的（`dirs` 只有会话 cwd），settler 的 `inPlace` 让 `settled=true`、`blindWrites=0` —— 7c4 实测正常（步 3 只有 `watch-settled`，没有 `blind>0`）。所以「同一步先写后测」在就地测量这一形态下**不会**误报，0.5.0 的 `inPlace` 已经覆盖；本文档原先写「误报没修掉」偏保守。

本段下面那条建议（「判据改成写入 step ≤ 测量 step」）是**错的**，已废弃：现役闸门（`lib/index.js:5833`）本就是 `atStep <= s.lastSettleStep`，缺口不在闸门宽窄，而在水位**只在 `settled` 时才写**。放宽闸门会把「测完之后又改」的写入错算到测量之前，抵消 C 的重新上膛。

**真正要守的是反方向（0.5.1 补）：** 当测量**没有覆盖**那批写入时（`cd sub && npm test`、`workdir` 指别处、候选目录不含会话 cwd），`cleared=0` 且 `inPlace=false` → `settled=false` → 不写水位，下一步的 diff **必须**照实计盲改。否则「改了根目录、只测了子目录」会被同一步的绿测量洗白，那才是漏报。`test/watch.mjs` 7c5 组（`s-part`）钉住这条：批量写 8 个文件后跑 `cd sub && npm test` → 步 3 必须出现 `watch … blind=8`，且**不**落 `watch-settled`。

#### L1-5 日志文件自污染（P2）— 0.5.0已关闭

`logFile` 落在 `session.header.cwd` 内且后缀不是 `.log`/`.lock`/`.map`/`.min.js`（`lib/index.js:309-313`）→ 插件写自己的日志被自己看见：

| logFile 后缀 | 模型零动作的结果 |
|---|---|
| `.log` | `arm=0`（被默认排除） |
| `.txt` / `.jsonl` / `.md` | `arm=1 inject=1` |

**0.5.0修法：** 调用 `scanWorkspace` 时传入 `skipPaths`，内容为 `logFile` 规范化后的主文件、`.baseline` 及 `.1`…`.logKeep` 归档；扫描在计入 `visits`、指纹与 diff 之前跳过它们。日志写端不变，真实源码写入照常计数；`logFile` 在 cwd 外或为相对路径也无误伤。绝对路径先按方言保留再归一化，否则 POSIX 路径模块处理宿主 `C:\…` 会拼错键。回归见 `test/watch.mjs`「L1 自观测隔离」两条。

#### L1-6 用户 IDE 保存算模型盲改（P2）

模型零动作、外部编辑器保存 5 个文件 → `writes=5 blind=5 signals=C`；保存 7 次 → 步5 就 `arm writes=4` + `inject signals=A`。L1 无法区分「模型写的」与「用户/其他工具写的」。

### 三、新增失明（0.4.0 的观测面比 0.3.9 更容易整片关掉）

#### L1-2 预算砍断永不降级 — 0.4.6 已关闭

下面记录的是 0.4.0–0.4.5 的形态（当时行号 `lib/index.js:4002` / `:4014`）。

当时的 `if (snapshot.aborted) { record(watch-abort); return }` 排在 `elapsed > cfg.watchBudgetMs` 判定**之前** → 连击表 `watchSlowStrikes` 永不 +1、`markWatchDegraded` 永不调用。0.4.1 修的「单次超预算不降级」只修了 `slow` 分支，`abort` 分支还在原地。

探针（20000 文件 / 默认 `watchBudgetMs:800` / 6 步）：**3985 ms 总耗时（664 ms/步）**，`watch-abort=3`、`watch-slow=0`、`watch-degraded=0`、`watch` 行 **0 条**。即：每步都超支、每步都丢弃结果、连击永远不达标 → 这个会话从头到尾没观测到任何一次写入，而日志里只有 `watch-abort` 三条，看起来「插件知道自己超支了」。

与 `KNOWN-ISSUES.md` 原第 29 行「扫描被预算砍断时这一步完全看不见」的关系：原条目只说「这一步看不见」，实际是**永久看不见** —— 因为它永远不降级，也永远不采用。

#### L1-7 `watchIo` 部分注入 → 完全静默（P2）

`ensureWatchIo`（`lib/index.js:3079`）对注入值**原样返回**，不补缺字段。`scanWorkspace` 的解构默认值里 `readdir`/`stat`/`open` 都没有默认（`lib/watch.js:92`），缺哪个就在哪抛，而两处都 `catch { continue }`（`lib/watch.js:133-137`、`:172-176`）：

| 注入 | 结果 |
|---|---|
| 不传 io | `entries=0 truncated=false aborted=false` |
| 只传 `readdir` | `entries=0` |
| 插件层 `watchIo:{readdir}` | **零日志行**（连 `watch-degraded` 都没有） |

当时比 L1-2 更隐蔽：L1-2 至少落 `watch-abort` 行，这条连行都没有。**已在 0.4.7 关闭**：缺 fs 注入改为当场抛 TypeError，由 `scan-failed` 分支落 `watch-degraded`。

#### L1-8（0.5.0已关闭）/ L1-9（0.4.7 已关闭）两个已知的静默口

`session.header.cwd` 不是字符串或不存在 → `lib/index.js:3976` 直接 return，无日志。点目录整棵跳过（`lib/watch.js:150`）→ 写 `.github/workflows/ci.yml` + `.eslintrc.json` + `src/a.js` 三个文件只记 `writes=2 paths=2`。

**L1-8 0.5.0修法：** 缺 cwd / 空字符串时标记该会话 `watchDegraded`、记一次 `watch-degraded … reason=no-cwd` 并只告警一次，不再每次 pre-step 静默返回。`scanWorkspace` 只在 `depth === 0` 的 `readdir` 失败时重新抛出，调用方 catch 后走已有 `reason=scan-failed error=<code>` 路径并只落一次降级；子目录仍跳过该支。两条路径都没有写入不真实 `watch` 行。回归见 `test/watch.mjs`「L1 cwd 缺失 / 不存在」小组，以及真实 ENOENT 触发；权限错误也走 `scan-failed`，但未以管理员/拒绝 ACL 环境单独真机覆盖。

### 四、配置兼容（用户改一个键就破一块）

| 场景 | 结果 |
|---|---|
| `excludePaths:'node_modules'` | 默认 `SKIP_DIRS` 全丢 → 写 `dist/` 4 次即 `arm=YES` |
| 构建产物 `bin/` `obj/` | 未排除 → `dotnet build` 写 16 个文件 = `writes=16 blind=16` + C 立即开口 |
| 大小写 | intent `c:/...` ＋ 扫描 `C:/...` → `writes=1` 但 `blind=2`，阈值 4 折算成 2 |

`artifacts/` `TestResults/` `.vs/` `.gradle/` `Pods/` `.terraform/` `.nuxt/` `.svelte-kit/` `.pytest_cache/` `.mypy_cache/` `src/generated/` 同样未被排除。

### 五、成本

| 文件数 | 每步耗时（`watchBudgetMs:800`） |
|---|---|
| 0 | 1 ms |
| 1 | 1 ms |
| 5000 | 543 ms |
| 20000 | 664–719 ms |

0.3.9 同场景约 0（只看 intent）。这不是「变慢了一点」：`watchBudgetMs` 默认 800 ms 意味着一个 2 万文件的仓库**每步固定付掉大半个预算**，且这笔钱与「模型有没有动文件」无关。真机日志已有一条 `watch-degraded reason=slow elapsed=495ms budget=300ms files=1608`。

### 六、测试盲区（为什么 `npm run verify` 全绿还是漏了 13 条）

1. `test/sim.mjs` 里 `watchWorkspace` 出现 **0 次**，且其 `cwd` 是虚拟的 `C:/work` → 436 条 sim 用例对 L1 **零覆盖**。
2. `test/watch.mjs` 30 条检查、10 处 `watchIo` 注入，但 `prettier|git checkout|eslint --fix|msbuild|make` 命中 **0 次** → 批量改文件、构建产物、VCS 还原全无覆盖。
3. `test/watch.mjs:494-560`（7b 连续超支）用 `slow` 开关让扫描**扫完但慢**，走的是 `:4014` 分支，因此能测到 strikes；**没有一条用例覆盖 `aborted=true` 时的连击** → L1-2 长期为绿。
4. `test/watch.mjs:565-598`（7b abort）的三条断言是「abort 落行 / abort 不算降级 / abort 之后一步都不记」—— **把 L1-2 的 bug 写成了期望行为**。修 L1-2 时这条用例必须一起改，否则会把修复判成回归。
5. `test/sim.mjs` 的 `settler()` 调用长期缺 `cwd`（0.4.7 时 37 处里 28 处缺）→ 跑的是「无候选目录」这条生产环境几乎不出现的分支，`streakEdits` / 武装 / 清账的覆盖面退回到一个不存在的场景。**已加元测试 30p（0.4.8）**：扫自己的源码，任何 `settler()` 调用若既无 `cwd:` / `workdir:` / `cd` / 路径参数，上下文 8 行内又没写「故意 / 刻意」，就报红。逐条量过之后保留 4 处刻意无 cwd（盘符根 3 处 + 30a3 的 PTC 例外 1 处），补上会改掉被测分支而不是「让测试更真实」。

### 七、建议的修复顺序

1. ~~**L1-1**（真回归，A 失效）~~ —— **已完成（0.4.2）**，回归用例 2 条在 `test/watch.mjs` 的「3b」组。
2. **L1-2**（永久失明）—— 把 `aborted` 也计入 `watchSlowStrikes`；同时改掉 `test/watch.mjs:565-598` 的第三条断言。
3. ~~**L1-4**（同一步先写后测）—— 判据改成「写入发生的 step ≤ 测量 step」~~ —— 该建议**已废弃（0.5.1）**：现役闸门本就是 `atStep <= s.lastSettleStep`，就地测量已由 `inPlace` 覆盖（7c4 实测无盲改误报）。真正要守的是反方向 —— 测量没覆盖那批写入时不得洗白，已由 7c5 钉住。
4. **L1-3 / L1-10 / L1-11**（批量写入与构建产物）—— 前者需要「工具调用期间产生的写入」标记（`ops_bash` 在跑时把窗口内的 L1 写入标成 `source:tool`），后两者是 `SKIP_DIRS` 与 `excludePaths` 合并语义。
5. **L1-5 / L1-7 / L1-12**（自污染 / 静默失明 / 大小写）—— 都是小改动，可一批做。
6. **L1-6 / L1-13**（外部改动 / 成本）—— 需要产品决策：前者要不要区分「谁写的」，后者要不要给 `watchMaxFiles` 一个更保守的默认。

---

## 0.4.0 新增的已知边界（L1 工作区字节指纹）

这些不是缺陷，是**刻意接受的代价**；写下来是为了下一轮审查不要再当成新发现。

| 边界 | 为什么接受 | 症状 |
|---|---|---|
| 只扫 `session.header.cwd` 一棵树 | 扫描范围必须有限，否则成本不可控；跨工作区写入本来就该由那边的插件管 | 写到 cwd 之外的文件不计数 |
| 目录名以 `.` 开头一律跳过 | 覆盖 `.git` / `.venv` / `.next` 等绝大多数生成物；把 `.github` 之类源码目录一起跳过的代价是可接受的漏报 | 改 `.github/workflows/*.yml` 不被计数 |
| 冷基线里从未热过、也没改过元数据的文件不读内容；已有指纹的路径每一步重读 | 全读 152 MB 的 PNG 每步一遍不可接受；而大文件重写几乎必然改 size。基线只哈希热文件；此后「上一代有指纹」或「上一代之后变过/新出现」的路径续算，所以已经观测到的文件超过 3 秒仍能抓住同 mtime 改写。代价是这些路径每一步都读盘（>8 MB 只取首尾） | 一个基线时就已冷、且一直没改过元数据的文件，若它的**第一次**改写就同时保持 size 与 mtime，仍可能漏判；被跟踪的路径集合随本会话改过/新出现的文件增长，大改动之后每步扫描成本上升，直到 `deadlineMs` 或降级兜底 |
| 内容指纹只取首尾各 256 KB（>8 MB 的文件） | 同上 | 改动落在超大文件中间、且长度不变时漏判 |
| 结构性降级（too-large / slow 连击达标）按会话永久生效 | 配置在会话期间不变，重复付 727 ms 换同一个结论是纯亏。**单次超预算不降级**（0.4.1）：结果完整就照常采用，连续 `watchSlowStrikes` 次才定性 | 同一会话内之后一直不扫（日志里 `watch-degraded … strikes=N` 已明说） |
| 同步测量之后又改文件，可能少算一次 | 迟到归因必须以清零步为界，否则「测量→重新上膛」整条失效 | C 只会晚一步响，方向安全 |
| 跨 turn 的那次 diff 只跳过「上个 turn 经 intent 记过账」的路径 | 整段丢弃会丢 heredoc / `sed -i` 写入（那是唯一能看见它们的窗口），整段计入会双计。按路径排除是唯一两者都不伤的做法 | 若某个路径上轮既走 intent 又被脚本改过，脚本那次会漏记（`watch-gap` 行的 `skipped` 里能看到） |
| 扫描被预算砍断时这一步完全看不见 | 缺文件的基线比不扫更糟（会把没扫到的全判成删除，一次推高几千次盲改）。只能丢结果重试 | 慢盘上连续多步 `watch-abort` 期间，写入不计入（日志逐条可查，`log.watch.aborts` 计数）。0.4.0 时代这不是「一步」而是永久（`aborted` 分支排在 `elapsed` 之前，连击表永不 +1）；**0.4.6 已关闭** —— `aborted` 也计入连击，达阈值即 `watch-degraded … reason=abort` 并停扫（现役 `lib/index.js:5646-5674`） |
| 删除被看见但不计入盲改（0.4.4） | C 数的是「未验证的新内容」，删文件不是新内容 —— 它经常正是 C2 要求的收尾清场。计入会让 `rm` 清场顶穿阈值（0.4.3 真机误报） | 真做重构、删掉整个模块且没有任何引用方跟着改时，C 不会因此开口（但删模块必然改引用方，那些改动照常计数）。日志里 `watch-removed` 行可逐条核对 |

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
| PANEL-4 | ~~`?raw=1` 写死 `version: 3`~~（0.4.0 已关闭：改用 `PANEL_API_VERSION`，当前 5） | 已关闭 | `lib/panel.js:1715` |
| PANEL-5 | `logCache` 是模块级单例，只缓存一个日志文件 | P3 | `lib/panel.js:625` |
| PANEL-6 | `finish()` 每次都全量排序算中位数 | P3 | `lib/panel.js:292-297` |
| TOOL-1 | `judge-health` 的分母与面板 `instrumented` 不等 | P3 | `scripts/judge-health.mjs:87` |
| TOOL-2 | `lint` 用整词计数冒充可达性 | P3 | `scripts/lint.mjs:49-70` |
| TOOL-3 | `pack-check` 对不存在的路径静默跳过 | P2 | `scripts/pack-check.mjs:36` |
| ENG-1 | `engines.dsh` 只有下界没有上界 | P2 | `package.json:55` |
| ENG-2 | 多会话并发与 `session/disposed` 零覆盖 | P2 | `test/sim.mjs` |
| ENG-3 | 用例数漂移（0.3.6 已改对，但无脚本校验） | P3 | `README.md:415` 等 |
| L1-1 | ~~同一步内多次改同一文件塌成一次，A 信号在 0.4.1 完全失效~~（0.4.2 已关闭，见下方小节） | 已关闭 | `lib/index.js:3845` |
| L1-2 | ~~扫描被预算砍断时永不降级，结构性失明复活~~（0.4.6 缺陷 D 已关闭） | 已关闭 | `lib/index.js:4185` |
| L1-3 | 一条命令批量改文件（prettier / git checkout / rm / mv）全算盲改 | P1 | `lib/index.js:3970` |
| L1-4 | ~~同一步「先写后测」的写入被保守丢弃~~（**0.5.1 复核关闭**：就地测量由 `inPlace` 覆盖，7c4 实测无误报；反方向「非就地测量不得洗白」由 7c5 钉住） | 已关闭 | `lib/index.js:5833` |
| L1-5 | ~~日志文件落在 cwd 内即自污染（`.txt`/`.jsonl`/`.md`）~~（**0.5.0已关闭**：扫描排除日志主文件及轮转归档，日志照常落盘） | 已关闭 | `lib/index.js:4022` |
| L1-6 | 模型零动作、用户 IDE 保存也计入盲改并触发 A/C | P2 | `lib/index.js:3970` |
| L1-7 | ~~`watchIo` 部分注入 → 完全静默失明~~（**0.4.7 已关闭**：缺 fs 注入改为当场抛 TypeError，由 scan-failed 分支落 `watch-degraded`） | 已关闭 | `lib/watch.js:158` |
| L1-8 | ~~`cwd` 不存在/不是字符串 → 零日志~~（**0.5.0已关闭**：`no-cwd` / `scan-failed` 显式落一次 `watch-degraded`，不伪造零写入） | 已关闭 | `lib/index.js:5197` |
| L1-10 | ~~自定义 `excludePaths` 整体替换默认~~（**0.4.7 已关闭**：`toRegExpUnion` 改成并集） | 已关闭 | `lib/index.js:530` |
| L1-11 | `bin/` `obj/` 等构建产物目录未排除 | P2 | `lib/watch.js` `SKIP_DIRS` |
| L1-12 | ~~路径大小写不归一，同一文件被计两次~~（**0.5.0已关闭**：win32/darwin 折大小写、Linux 保留，intent/指纹共用 `normWatchPath`） | 已关闭 | `lib/watch.js:112` |
| L1-13 | 每步固定税：20000 文件 664–719 ms/步 | P2 | `lib/index.js:4002` |
| SIG-1 | ~~`state` 按 turn 重建，O/P/F 永远看不到跨 turn~~（0.3.9 已关闭，见下方「已关闭」） | 已关闭 | `lib/index.js:3058` |
| SIG-2 | ~~`errorTargetOf` 抽不出 target，F 的错误族建不起来~~（**未发布已关闭**：正文抽不出目标时回落到调用参数） | 已关闭 | `lib/index.js:2560` |
| SIG-3 | ~~一条 FAIL 行被记成两条失败条目，P 的收缩判据失真~~（0.3.9 已关闭，见下方「已关闭」；实际症状比原描述严重） | 已关闭 | `lib/index.js:1612` |
| SIG-4 | `run_code` 里手写断言的测量不可见 | P3（刻意） | `lib/index.js:696-703` |
| SIG-5 | ~~`errorTargetOf` 把 `//` 注释与 URL 当路径~~（0.3.7 已关闭，见下方「已关闭」） | 已关闭 | `lib/index.js:1025` |
| SIG-6 | ~~裸相对路径不落地~~（0.3.9 已关闭：裸命令的管辖范围改取 `session.header.cwd`） | 已关闭 | `lib/index.js:1074` |
| SIG-7 | ~~`measureKey` 对无命令参数的测量塌成同一条 series~~（0.3.9 只修到目录级；2026-12-25 补上文件级 `path`/`file_path` 回退真正关闭，见下方） | 已关闭 | `lib/index.js:2360` |
| SIG-8 | ~~`isMeasurement` 对 `run_code` 仍按整段文本匹配命令名~~（0.3.9 已关闭，见下方「已关闭」） | 已关闭 | `lib/index.js:849` |
| SIG-9 | 单条超长行（>16 KB）的解析代价 | P2（现实中够不到） | `lib/index.js:1612` |
| SIG-10 | ~~`normalizeVolatile` 耗时单位表缺裸 `s`，go 的包耗时进指纹~~（0.3.9 已关闭，见 SIG-3 修法第 6 条） | 已关闭 | `lib/index.js:1516` |
| VAL-1 | C 的注入有 61.9% 落在末班车 | SIG | `lib/index.js:3361-3367` |
| VAL-2 | B 的末班车比例更高（69.0%） | SIG | — |
| VAL-3 | A 覆盖窄，且日志无 `dir=` 无法估误报率 | SIG | `lib/index.js:2252` |
| VAL-4 | 「收工闸」受 pre-step 约束，做不了 | SIG（设计限制） | — |
| TUNE-1 | `oscillationThreshold` 3→2 未验证 | 待验 | `lib/index.js:276` |
| TUNE-2 | `patchChainThreshold` 3→2 未验证 | 待验 | `lib/index.js:278` |
| TUNE-3 | `repeatFamilyThreshold` 4→3 未验证 | 待验 | `lib/index.js:273` |
| IDEA-1 | C-3 跨 turn 升级未实现 | 提案 | — |
| DOC-1 | ~~F 与 M 未标实验性~~（0.3.7 已关闭） | 已关闭 | `README.md:121` |
| ALG-1 | ~~失败的测量被当成「验过了」，A 不重新武装~~（D5/D13，0.3.7 已关闭） | 已关闭 | `lib/index.js:2185、:2210` |
| ALG-2 | ~~`fired.C` 被 F/P/O/M 顺手加满~~（D1，0.3.7 已关闭） | 已关闭 | `lib/index.js:3363` |
| ALG-3 | ~~`fired.O` 全库零读取点~~（D10，0.3.7 已关闭） | 已关闭 | `lib/index.js:3461` |
| ALG-4 | ~~C 的指纹恒为空，面板数不到次数~~（D14，0.3.7 已关闭） | 已关闭 | `lib/index.js:3156` |
| ALG-5 | ~~`quiet` 把 M 一起静音~~（D15，0.3.7 已关闭） | 已关闭 | `lib/index.js:3259` |
| ALG-6 | ~~pytest short summary 被 `AGGREGATE_LINE` 整条吃掉~~（D2，0.3.7 已关闭） | 已关闭 | `lib/index.js:1399` |
| ALG-7 | ~~进度行方向判反，同一失败按图案换身份~~（D3，0.3.7 已关闭） | 已关闭 | `lib/index.js:1486` |
| ALG-8 | ~~无退出码时扫不到失败行就默认成功~~（D7，0.3.7 已关闭） | 已关闭 | `lib/index.js:1589` |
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

### PANEL-4 `?raw=1` 写死 `version: 3` — 已关闭（0.4.0）

`lib/panel.js:1715` 现在返回 `PANEL_API_VERSION`（`:60` 定义，当前 **5**）。面板 API 版本随 watch / reset / selfReport 字段一起升到 5，`?raw=1` 能如实反映装的是哪一代面板契约。前端 `web/index.html` 仍不读这个字段（`grep -c raw web/index.html` = 0），所以它只是探针接口，不是握手协议 —— 这一点没变。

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

### TOOL-4 `check-panel.mjs` 把「没数据」判成「数据错」 — 已关闭（0.4.8）

旧版对 `read 桶非空` 与 `searched 出现 true` 两条断言不设样本门槛：只要注入过 2 次，
而那两轮真的没读文件、没搜索，脚本就报红说「分类器没生效」。

这是**误红**，方向比漏报更糟：一个会在正常行为上报红的门，维护者会学会忽略它，
于是它真正该抓的那次回归也被一起忽略。

修法（`scripts/check-panel.mjs:26`）：`MIN_SAMPLES = 10`，不足时记 SKIP 并说明还差多少。

分母的选择是这条修复的关键 —— 必须是**机会数**（注入次数），不能是「已观测到的条数」：
`read 桶为 0` 本身就是要断言的结论，拿它当分母会永远凑不满、永远跳过，那这个门就从
「会误红」变成「永远报绿」，比误红更糟。这条理由写在源码注释里，改门槛前先读它。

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
后续 P1 又扩到 **382**（同四处已同步）。

留在这里是因为**漂移机制还在**：用例数只写在文档里，没有脚本从 `test/*.mjs` 反算校验。
下一轮加用例仍可能再次漂移。若要做，就在 `scripts/pack-check.mjs` 里加一条：
跑三份测试取 `N/M passed`，与 README 里的数字比对，不一致即 fail。

---

## 三、结构性判据缺陷（`lib/index.js`）

这一组是**真正的技术债**，共同点是「判据本身没错，但能看到的数据不够」。

### SIG-1 `state` 按 turn 重建，O/P/F 永远看不到跨 turn — 已关闭（0.3.9）

**修法**：`fresh(turn, carry)` 加 carry 参数，`CARRY` 白名单（`lib/index.js:3058`）里的
慢变量跨 turn 存活：`measureSeries` / `errorFamilies` / `failEpisodes` / `repairChain` /
`lastFailWriteSeq` / `lastFailSet` / `seenFailTargets` / `clock` / `lastSearchClock` /
`writeSeq` / `errorSeq` / `failSeq`。`turn/end` 改为 `state.set(session, fresh(void 0, s))`
而不是 `state.delete`。预算类（`fired` / `injectionsThisTurn` / `pendings` / `quiet` /
`edits` / `streakEdits`）仍然每 turn 重置。

计数器必须跟着 carry：carry 过来的 `lastFailWriteSeq` 若比新 turn 的 `writeSeq` 大，
`s.writeSeq > prevSeries.lastWriteSeq` 恒假 —— 那不是「没变化」，是坐标系换了原点。

回归位：`test/sim.mjs` 32b（跨 turn 的补丁链开口）+ 32c（预算确实重置）。

### 历史记录（修复前的分析，保留以便回溯）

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

### SIG-2 `errorTargetOf` 抽不出 target，F 的错误族建不起来 — 已关闭（未发布）

`errorTargetOf(text)` 从报错文本里抽路径。收集端组 `工具|目标|指纹`，族键是
`const familyKey = target.length > 0 ? 工具 + '|' + target : ''` —— **抽不出 target 就不进族**。

实测抽不出的两个高频形态：

- `old_string was not found in file` —— 编辑失败但文本里没有路径；
- `npm ERR! code ELIFECYCLE` 这类没有文件位置的构建错误。

于是 F 在真实数据里只触发过 1 次，而且那次是跨错误计数凑出来的，不是真的「同一个目标在漂移」。
**F 实际上一直由 B 在替代**（B 的 key 是 `工具|目标|指纹`，F 是 `工具|目标`）。

**修法（约 30 行）**：收集端补兜底 —— `args.path` / `args.file_path` / `args.command`
里第一个像路径的 token。工具调用的参数比报错文本可靠得多。

**已落地（未发布）**：新增 `errorTargetFromArgs(args)`（`lib/index.js:2573`，紧邻 `errorTargetOf`），
按 `path` / `file_path` / `notebook_path` / `script_path` / `target_file` 取第一个非空字符串，
`command` 只在没有文件参数时退回 `errorTargetOf` 抽路径；收尾与 `errorTargetOf` 完全一致
（`stripLocators` → 反斜杠转正斜杠 → `foldCase`），否则同一文件会因来源不同裂成两个目标。
收集端改成 `textTarget.length > 0 ? textTarget : errorTargetFromArgs(call?.args)`（`lib/index.js:5341`）。

**刻意不认 `workdir`**：目录级目标会把同一个项目里互不相关的报错塌成一族 —— 那正是组 45
的四个无关 projA–projD 反例。抽不出就返回空串、让 F 继续沉默（沉默是安全方向）。

回归：`test/sim.mjs` 组 86（正文无路径 + `args.path` 有值 → 3 种指纹成族、F 开口；
连参数也没有目标 → 不得塌进同一族），组 45 反例仍绿。sim 550/550。

### SIG-3 一条 FAIL 行被记成两条失败条目，P 的收缩判据失真 — 已关闭（0.3.9）

原文：`failureSetOf(text)` 从一个输出块里抽失败条目。jest 风格的输出会同时抽出
「`test/sim.mjs`」与「`C:/x/test/sim.mjs:41:7`」两条（FAIL 行一条、栈帧里的 `at` 行一条）。
于是同一份输出在不同次运行里给出不同的集合基数，P 的 `shrunk` / `unchanged` 永远判不出来。

**实测下来症状比原文严重，且方向相反**：不是「抽出两条」，而是**整个文件塌成一条**。

`FAIL src/a.test.js` 带路径带 `FAIL`，`errorTargetOf` 给出目标、`looksLikeFailure` 为真，
于是它自己成了一条条目，指纹是 `src/a.test.js|sha256("FAIL")[0:16]` —— 一个与**具体哪条
用例失败**无关的常量。文件里的 `● one` / `● two` 两个用例块（不同断言 `Expected: 2` vs `4`）
一条都进不来（`●` 行不含 error/fail 关键词，也不匹配 `EXC_TYPE`）。实测：

| 现场 | 修复前 | 修复后 |
|---|---|---|
| 2 个用例失败 | `size=1`（恒为表头那条） | `size=2`，身份各不相同 |
| 修掉一个 → 1 个失败 | `size=1`，与上一轮**完全相同** → `unchanged` | `size=1`，是上一轮的**真子集** → `shrunk` |
| 换一个错 → 仍 1 个失败 | `size=1`，仍**完全相同** | `size=1`，与上一轮**无交集** → 补丁链 +1 |

后果是 P（补丁链）在 jest 项目里**永不开口**（`repairChain` 恒 0），同时 O 的复发交集恒非空。
同一条根因的另一个症状是 eslint 的文件头行 `C:\p\src\a.js` 造出 `路径|sha256("")[0:16]`，
让健康 TDD 的 `flips` 数到 3 → O 误报振荡（实测 3 vs 0）。

**修法（已落地）**：
1. 「有路径、无消息」的行只贡献目标，不成条（`stripPathAndLocator` 去路径后为空则 `continue`）。
2. jest 改成状态机：`^FAIL\s+\S+\s*$`（路径后为空）只记目标；每个 `● 用例名` 块各自成条
   （名字 + 块内消息 + 栈帧位置）。表头必须收窄 —— `FAIL x > suite > case 1` 带用例名，
   是真正的失败陈述，吞掉它会让「用例序号仍要分开」反过来失败。
3. vitest 同一个陷阱、同一个修法：`❯ test/pay.test.js (3 tests | 1 failed)` 只记目标，
   条目由 `× 用例名` 行各自产出。实测修复前换一条用例指纹不变、1 条失败与 2 条失败共用同一集合。
4. pytest 清单行把用例名折进消息：`FAILED path::case - msg` 走 ` - ` 分支后只剩 `msg`，
   两个用例只要断言文字相同就塌成一条（实测 size 2 → 1）。含 `Class::case` 作用域链。
5. 兜底分支先问「`core` 里有没有一条真的像失败」：没有 → 空集（真全绿）；有失败迹象但认不出
   → `FAILSET_OPAQUE`。兜底循环开头也要挡裸表头，否则被主循环 `continue` 掉的行会从这里复活。
6. `normalizeVolatile` 的耗时单位表补裸 `s`（go 的 `--- FAIL: TestA (0.00s)` / `FAIL\tpkg/a\t0.01s`
   用的就是它）。漏掉时同一个失败每跑一次就换一次身份 —— 实测 `0.01s` 与 `0.42s` 的两个集合
   只有一条相同，O 永远数不到「同一个失败回来了」，P 的 `shrunk`/`unchanged` 双双失效。
   同时**加前导 `\b`**：没有它 `case1s` / `item2ms` 里的 `1s` / `2ms` 会被当耗时吃掉，
   把失败内容里的数字误归成仪器噪声 —— 那正是 0.3.1 里 O 与 B 双误报的口径。

回归位：`test/sim.mjs` 74b 组（12 条）+ 30f2 组（7 条）；端到端在
`test/probe/f-o-oscillation.mjs` 与 `test/probe/p0-jest-chain.mjs`（都带对照组，证明回路能变红）。

### SIG-4 `run_code` 里手写断言的测量不可见 — P3（刻意的取舍）

0.3.6 已让 `run_code` 进得了测量（`lib/index.js:786` 的 `classifyTool`、
`:803` 的 `isMeasurement` 认 `cfg.measureCommands` 与「跑探针脚本」），但**故意不认** `measureIntent`：
后者的默认正则（`lib/index.js:156`）含裸 `test|verify|measure|diagnos`，对整段 `code` 测
等于「注释里提到测试就算跑过测试」，会把 C 直接洗白。

代价：`run_code` 里用 `node -e` 手写断言那一类不算测量。方向是「宁可漏认，也不误清」，
与 README 里「测量判据双向不对称」那条边界一致。

> 订正（2026-12-02）：`node -e` / `python -c` 这类**内联表达式**仍不算测量 ——
> `codeCallArgs` 取到的 `command` 会走 `runsProbeScript`，但它要求「解释器 + 脚本文件」，
> 内联片段没有文件，判定不成立。这是有意保留的：拿 `-c`/`-e` 当测量等于让任意一行代码
> 都能洗白 C。真正跑探针脚本（`python _probe.py`）现在两侧都认。

### SIG-5 `errorTargetOf` 把 `//` 注释与 URL 当路径 — 已关闭（0.3.7）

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

> **关闭订正（2026-12-25）**：0.3.9 标的「已关闭」实际只把 `measureKey` 退到了 `measureDirs` 目录集合，
> 并没有实现上面要求的文件级 `path` / `file_path` 回退——于是同一目录下
> `lsp_diagnostics({path:'a.ts'})` 恒红与 `lsp_diagnostics({path:'b.ts'})` 恒绿仍共用 `lsp_diagnostics|c:/dir`
> 一条 series，O 假振荡原样复现（外部深评 P1-2 实测第 8 步误报）。本轮已真正补上文件级回退：
> `measureKey` 在无 `command`/`script_path`/`code` 时优先取归一化（相对路径按 `workdir`/`cwd` 解析、折叠大小写与斜杠）的完整文件路径；
> 组 89d 同时钉住「跨文件恒红恒绿不报 O」与「同一文件真红绿交替仍报 O」。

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

### A/C-1 A/C 的批次边界（条件二）— 已否决（Won't do，不再排期）

**状态：已否决，不作为待办恢复，也不再做 shadow 预研（2026-12-25 复核决定）。** 本节仅作历史存档，防止后续会话把它误当成「未完成的遗留项」重新实现。

原意：判据不在「量过线」的那一刻开口，而是等**批次闭合**——最后一次写之后的第一个非写入动作。闭合者是验证 → 整批清账、不响；不是验证且量过线 → 在下一个请求前响一次。好处是不在一轮改动中途插话。

**0.5.1 开发中曾按原设计实现（硬闸），随后撤回。** 原因不是「晚了」而是「哑了」：`blindWrites` / `streakEdits` / `edits` 都按 turn 重置（不在 `CARRY` 里），而 turn 以写入收尾时后续 pre-step 全部处于「批次未闭合」状态 —— 硬闸把末班车整批静音，下一个 turn 也接不回来。而最大的那一类现场恰恰是末班车（VAL-1 分组表：纯 C 注入 112/174 = 64.4% 属此类），等闭合等于永远等不到开口。

**否决理由（不是硬闸实现没调好，而是 pre-step 架构下收益上限天生窄、代价倒挂）：**

1. **收益窗口只剩窄窄一条**：pre-step 跑在模型决策之前，闭合只能事后观测。闭合后能响的只有「改 N 处 → 先做非验证动作（读/grep）→ 下一请求」这一小段——若闭合者是验证本来就会清账，若下一动作继续写则批次仍未闭合继续不响。
2. **末班车代价不可逆**：末班车占纯 C 注入 64.4%，在 turn 级账本与 pre-step 钩子的现有架构下，任何「等闭合」都无法在不丢末班车的前提下覆盖它们。
3. **它要解决的痛点已被更便宜的改动覆盖**：同轮 A/C 各说一遍已由 A/C 合一（单 `fired.AC` 槽）根治；A 的真机自述误报 `false` 为 0，C 的误报主要来自只读脚本/外部改动被 L1 算成写入（L1-3），属于观测归因问题，批次边界治不了。为「改到第 4 下就开口」这一未证明有害的轻微时机瑕疵去改跨轮账本与大批断言，不划算。

现行判据（定稿）：**每个 pre-step 都判定并开口**（见 `lib/index.js` 中 A/C 判据段注释），宁可晚说一句，也不静音。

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

## 六·补、算法层深审第一批（D1 / D5 / D10 / D14 / D15）— 已关闭（0.3.7）

这五条来自 v0.3.6 算法层深审的 D1–D15 清单（15 条，本批处理 5 条；原审查文档已并入本文件与 CHANGELOG）。它们都不是「算错了」，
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
## 六·补二、算法层深审第二批（D2 / D3 / D7 / D9）— 已关闭（0.3.7）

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

## 六·补三、面板数据层审查 PA-1…（2026-12-03）— 已关闭

这一批来自 v0.3.6 的面板数据层审计（PA-1…）：**不是算法层的判据问题**（那是算法层深审 D1–D15 的范围），
而是「面板把日志读出来之后怎么算」的问题。方法论是先在真机日志上量出「面板显示 vs 真实」的差值，
再改代码 —— 每条都带实测数字，不是读源码推出来的。

共同点：**面板的骨架是对的**（流式累加器、世代判定、401 鉴权、measure 回填、pid 与进程对得上），
错的是几个统计口径，以及一次测试污染。这批缺陷的特征是「读数看着正常，但系统性偏移」——
比崩掉更难发现，也更容易被当成真实结论拿去调阈值。

### PA-1　read / grep / glob 的真转向被漏算（最严重）

`READ_TOOLS` 只用来决定 change 行要不要记（`lib/index.js:3024` 的白名单），
`classifyTool` 却没有对应分支（`lib/index.js:786-800`），读文件全落进 `other`。

真机 64 条 change 行里 25 条（39%）是 read(12) / grep(9) / glob(4)，全被记成「没转向」；
`turned.byClass.search` 因此结构性恒 0。**这直接让「窗口内没转向」那根条偏长 35.5%。**

修：`classifyTool` 补 `if (READ_TOOLS.has(name)) return 'read'`；`CLASS_KEYS` / `CLASS_LABEL` / 配色加 read 桶。
老日志不重写——`reconcileClass()` 按行里带的工具名回溯归类（只在旧值就是 `other` 时才动）。
实测：转向率不变（45/72），`other` 从 25 条降到 0。

### PA-2　同一步内的注入步数恒为 0

`steps = stepNow - pending.atStep`，注入与第一个动作常在同一步，相减即 0，中位数因此永远是 0。
真机 100% 的 change 行 `steps=0`。修：改按**工具调用序号**（`atClock`）算，最小为 1；
聚合端把 `steps=0` 排除在中位数之外（那是旧埋点，不是「0 步就到了」）。实测中位数 0 → 2.5。

### PA-3　`searched` 列是一列装饰

它写在 inject 行上，而那一行在**注入的瞬间**落盘，搜索必然还没发生：实测 129/129 全 false。
修：挪到 outcome 行，并做三态（`是` / `否` / `—`）——老 outcome 行没有这个字段，不能当成「没搜」。

### PA-4　「首个动作是测量或搜索」文案与实现不符

`search` 恒 0、`read` 又归 other，实际只数 verify。修：三类合计，文案改为
「首个动作就在取得新事实（测量 N · 搜索 N · 读文件 N）」。

### PA-5　turn-bars 三根条之和小于总数

第三条用 `observed - turned.total`，而 `turned.total` 只数窗口内转向，缺口看起来像「没转向」。
修：按 `byClass` 求和后补差额条，五根之和恒等于 `observed`（实测 72 == 72）。

### PA-6　`reported` 与 `byClass` 求和不等

inject 的 `inj` 被复用时，`reported` 加该 id 的出现次数，分类桶只 +1（ALL 口径 102 vs 95）。
修：两边都按**唯一 inj** 计。

### PA-7　测试夹具写进了生产日志（2026-11-28）

`resolveLogFile()` 的默认分支落到 `~/.dsh/logs/better-debug.log`，测试没传 `logFile` 时直接写进去：
376 行 / 31% 是 fixture（会话名 `s1` + 18 个五字符短名，`sample` 是 `C:/work/src/one.ts` 这种）。
后果：首动作测量占比 19.4% → 44.1%，ok 率 89.8% → 71.8%。

修：`resolveLogFile()` 识别测试进程（`BETTER_DEBUG_TEST` / `NODE_ENV=test` / `--test` / `test/*.mjs`）
后拒绝写默认路径；面板对像夹具的会话名打提示（**只标记不剔除**——剔除会让总数与历史数字对不上）。
生产日志已按指纹清洗，备份 `better-debug.log.bak-before-clean-20261203`。

### 顺带（P2）

`turn=[object Object]` 渲染成 `—` 而非 `0/…`；recent 表补「只显示最近 40 条，共 N 条」；
新增「无效提醒（futile）」卡与页脚「本次加载：pid · 时间 · 阈值 · 窗口 · 预算」；
信号分布提示改准（各条之和**等于**触发次数，不是大于）。

### 回归

`test/panel.mjs` 两条 `steps === 6 - injectedAt` 改 `steps === 1`（口径变了，语义不变）；
`test/sim.mjs` 新增 `classifyTool` 五条与「`resolveLogFile` 测试守卫」三条。

---

## 六·补四、「提示后首个动作」不能当因果证据（2026-12-04）— 已关闭

这一节记的不是代码缺陷，是**读数缺陷**：面板一直把「提示后第一个动作是测量」当成「模型听进去了」
的观测量，而它在统计上和碰巧无法区分。用户提出「据我观察，模型收到注入时会先思考一下，再决定
是否测量」，于是把真机会话解出来量了一遍。

### PA-8 首动作是测量的比例 ≈ 基础概率（p = 1.000）

| 口径 | 注入后 | 基础概率 | 结论 |
|---|---|---|---|
| 本会话（`session-482698e4`） | 12/72 = **16.7%** | 517/2952 = **17.5%** | 二项检验 p = 1.000；Wilson 95% CI [9.8%, 26.9%] 含 17.5% |
| 16 个有注入会话加权 | 2/42 = **4.8%**（本会话外） | 9017 步 = **11.0%** | 方向相反 |

样本还高度集中：30 次注入 / 10 次首动作 verify 全在本会话（dogfooding），其余 18 个会话 42 次注入只有 2 次。

配套的两个反面证据：
- **时间窗自身对照**（同会话、注入前后等长窗口内的测量条数）：60s 前 11% / 后 24%；120s 21%/32%；
  300s 29%/42%；600s 39%/46%；1800s 53%/51%。随机时刻对照的同一比值是 1.11x，注入点是 1.84x
  —— 提升是真的，但只在**分钟级**窗口里成立，且 1800s 就消失了。
- **「原样继续率」8.3% 是词表错配的假象**：`before=write` 有 35 条，而 `first=` 永远不可能是 `write`
  （写入走 `fs/*-intent`，不是 `tool/call` 的名字）。排除后真实原样继续率 **16.2%**（6/37）。

那 10 条首动作 verify 逐条查过：reasoning 10/10 明写「the plugin is telling me to measure」，
命令 10/10 确是 `node test/…` / `npm run verify`；且注入前一条 reasoning **0/10** 提过要跑测试
（不是赶上既定计划）。所以「这 10 次确实是因为提示」成立，但**16.7% 这个数不能外推**。

修（不是改代码，是改读数）：面板新增「模型真的引用了那条观察」卡与「引用」列，并把「提示后首个动作」
那一节的 hint 改成明写反证据（16.7% vs 17.5%，p = 1.000），说明它只描述行为、不能当因果证据。

### PA-9 引用判据必须窄到只认注入独有片段

| 判据 | 注入命中 | 对照命中 | 差 | z |
|---|---|---|---|---|
| 宽口径关键词（`plugin`/`插件`/`提醒`/`注入`） | 97% | — | — | — |
| 严格关键词（注入独有短语） | 2%（1/60） | — | — | — |
| 全量 8-gram（不去框架） | 30% | 12.7% | 17.3pp | 2.81 |
| **去框架 8-gram，阈值 5%** | **13%** | **0.9%** | **12.4pp** | **6.56** |
| 字符级 LCS ≥18 | 7% | 0.5% | 6.5pp | 4.46 |

宽口径 97% 与严格口径 2% 差 95 个百分点，说明「提到了插件」和「引用了观察」是两件不同的事。
采用去框架 8-gram（判别力最强、实现只要两个 Set）。

实现：`lib/text.js` 的 `injectionQuoteRatio(injected, said)`；`lib/index.js` 的 `assistant/message`
分支写 `cite` 行；`lib/panel.js` 按唯一 inj 去重、输出 `citation{judged,quoted,rate,hits,grams,ratio}`；
`web/index.html` 新增卡与列（三态：`是`/`否`/`—`）。测试：sim 第 84 组 4 条、panel 第 17 组 5 条。

### PA-10 `turn/end` 丢弃未反应的注入（**仍未修**，P3）

`lib/index.js` 的 `turn/end` 分支直接 `state.delete(session)`，`s.pendings` 里 `firstSeen === false`
的观测被静默丢弃、不留记录。于是「注入后模型一个工具都没调」这种情形数不出来，面板的 `silent`
只能靠 `injectCount - reported` 倒算，跨 turn 边界时不成立（本批 72 条恰好全部有 outcome，是运气）。

补法：在 `turn/end` 里遍历 `s.pendings`，对 `firstSeen === false` 的写
`silent session=… turn=… inj=… after=… atStep=…`，面板再把它算进 `first.silent`。

---

## 七、明确决定不修的

写在这里是为了**下一轮审查不再重提**。

| 候选 | 决定 | 理由 |
|---|---|---|
| 砍掉 C | 不做 | 它是唯一覆盖「多文件铺开式盲改」的信号（占 181 条的 93.9%） |
| 上调 C 阈值 3→5 | 不做 | 实测只压掉 3.9%（7/181），代价是覆盖更窄 |
| 为了让 O/P 有数据而调阈值 | 不做 | 模拟已证明无效，见 SIG-1 |
| 改 A 的判据扩覆盖 | 暂不做 | 日志无 `dir=` 字段，无法估误报率（VAL-3） |
| 删掉 F | 不做 | SIG-2 已修（未发布），先看真机命中率再定；现在删等于把「错误漂移」这一面永久交给 B |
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
