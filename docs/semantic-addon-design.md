# 语义判据边界与可选语义增强扩展设计定稿

> **状态**：设计定稿（2026-12-25，基于 v0.5.2 代码与当日本机真机日志全量实测）。
> **效力**：本文是「机械化判据 vs 语义模型」相关后续实现的唯一依据。此前讨论与本文冲突之处（包括讨论中被数据推翻的早期建议），一律以本文为准。
> **范围说明**：本文包含两部分——（A）主包内纯机械判据的收口改进；（B）可选「语义检测增强扩展」（独立下载、默认关闭、默认安装不带）。第一部分不依赖第二部分。
> **最新修订（2026-12-26 真机回顾再设计 + 抽样口径勘误，效力高于下文 Phase 0–3 中冲突的描述）**：语义三态与 `cite-sem` **全部降级为只读观测**，M 是否注入 100% 由机械判据决定。降级依据是「缺乏 M 候选到达点的正面标定证据 + 旧向量实现缺陷 + 保守原则」；139 条人工标签抽自广义 `inFail` 语境而非 M 候选到达点，其 7.7% 精确率**不能外推为 M 开口时刻精度**（见文末附录 §2.1 勘误）。当前有效参数以 `lib/semantic.js` 的 `SEM_DEFAULT_THRESHOLDS` 与文末附录为准。

---

## 一、范围与不变量（不可突破的红线）

1. **默认安装形态完全不变**：主 npm 包保持纯 ESM、零模型运行时与模型权重依赖，默认配置下行为与现役纯机械判据一致；默认不调外部 LLM、不读模型输出做判据、不发起推理网络请求。
2. **「默认下载不带」的实现纪律**：语义扩展及其运行时**严禁**写进主包 `dependencies` 或 `optionalDependencies`（`optionalDependencies` 在默认 `npm install` 时同样会尝试拉取）。只能由用户显式安装到独立目录，主包在开关打开时用运行时动态 `import()` 从约定本地路径加载。
3. **验证与清账永远归机械事实**：任何语义模型（句向量 / cross-encoder / NLI）的输出**一律不得**修改 `blindWrites`、`verifies`、`settled`、`measureArmed`，不得清零 P / M / O 的计数或补丁链。语义信号只允许影响「叫不叫 / 催不催 / 候选轮过滤 / 只读计量」。
4. **三态回退契约**：扩展未安装、未加载完成、推理超时、抛异常或返回非法向量时，一律按「无证据（`null`）」处理并**静默回退纯机械路径**。不抛错到事件链、不阻塞 `pre-step`、不消耗任何闸门预算。
5. **离散化后才进状态机**：向量相似度在主包纯函数里换算成确定的离散判定（含模糊沉默带），状态机只读布尔或枚举值，不存浮点状态。测试用固定桩向量即可 100% 覆盖状态分支。
6. **文案与证据同口径**：注入文案只声称当前判据实际测到的事实。若失败前提放宽为「非零退出码失败」，文案不得再写死「失败面没有缩小」；随附的 `targets` / `sample` 证据字段必须对应真实观测。
7. **沿用 `KNOWN-ISSUES.md` 纪律**：每项行为改动带先红后绿的回归测试；新口径一律先 `shadow` 攒真机样本并人工核精度，达标后才讨论开启；不在缺少回放依据时改判据阈值。

---

## 二、讨论定稿的方法论结论

### 2.1 「机械化拟合语义」错在哪一层

在「不调 LLM、不改 agent loop、判据不读模型输出」的非目标下，用机械谓词逼近语义是既定前提。**问题不在机械化本身，而在「代理变量层级错置」**：把只在特定条件下成立的机械代理，当成语义结论交给硬闸门去清账、解武装或清链。

代码中已经做对、必须保持的做法：
- `obtains` / `verifies` 两轴拆分，`settled` 补 `checked`（`--fix`、只打印探针不再洗白验证）；
- 内联 Python `assert` 只给 `obtained` / medium（承认语法有 `assert` ≠ 断言真执行且覆盖改动）；
- `injectionQuoteRatio` 从判据降为只读计量；`selfReport` 因观察效应默认关闭；M 默认 `metaGate: 'shadow'`；
- 同轮 `watch-settled` 保守丢弃、`errorTargetFromArgs` 抽不出目标就不进族（「沉默是安全方向」）。

### 2.2 「纯机械更稳吗」要分三种稳定

| 稳定的含义 | 纯机械判据 | 句向量 / NLI |
|---|---|---|
| 同一份输入每次结果一致（可复现、可回归测试） | **绝对稳定**，`rule=` 可解释、测试毫秒级钉死 | 基本稳定但有边界浮点抖动（量化精度、模型版本、阈值边上的样本会翻面） |
| 输入换种措辞/包装但本质没变，结果是否不变（抗表面扰动） | **确定性地脆**（换管道、换包装串就稳定地判错，且不报错） | **平滑稳定**（对换词复述天然鲁棒，这正是它的价值） |
| 语义细微差异能否敏感区分、退化是否可观测 | 对关键字/语法敏感；随工具文案漂移但 `rule` 匹配率/`opaque` 可观测、可补规则修复 | 对同话题细粒度差异钝感（`mutex` vs `CAS`、否定词）；分布漂移平滑且静默 |

**定稿架构 = 确定性机械骨架 + 可插拔软传感器**。软传感器只提供向量，离散化阈值、模糊沉默带、超时回退、状态机流转全部在主包，使外层骨架仍保持可测与可复现。

### 2.3 M 的本质分工与模型选型

- **M 本来就是「闹钟 + 外包给模型自省」架构**：`metaMessageText`（`lib/text.js`）让模型自己写「共享假设清单 + 机制不同的方案 + 缺什么现场」。插件负责的是**前一步何时叫醒**；叫醒后的语义自省由宿主 LLM 自己完成，插件与 NLI 都不替它找假设。
- **第一期模型选型只用 bi-encoder 句向量**：
  - 文本只编码一次、向量可缓存，历史比对是微秒级余弦点积；cross-encoder 每对重算且不可缓存向量，成本高一个量级；
  - NLI 的 `entailment/neutral/contradiction` 标签不适合「共享假设是否改变」（`neutral` 几乎无区分力，且 entailment ≠ 同一根因）；
  - M 前一步的「方案意图是否重合」与引用率的「语义复述匹配」**复用同一个 bi-encoder 模型**，第一期扩展只需分发一份小权重，不下载 cross-encoder 或 NLI 权重。

### 2.4 外部 LLM API judge 定为非目标

读 reasoning 文本本身零 API 费用（`lib/index.js` 处理 `assistant/message` 时已在读取 `reasoning` block 供 `cite` / `selfReport` 使用），但调外部 LLM API 做默认判官存在四个硬障碍，**定稿不实现**：
1. 每步全量调用 token 成本 O(步数²) 增长，延迟追不上 `pre-step`；
2. 撞 `package.json` / README「不调 LLM」的产品声明，以及市场 `awesome-dsh-plugin` 的 `dsh-trust-check` / 能力申报审查；
3. reasoning 自述会诱发 Goodhart「自述洗白」（与当年 `description-intent` 自述「测试一下」被降权的教训同构）；
4. 用户 reasoning 外发隐私与配额消耗需额外知情授权，破坏「装了就离线管用」的信任契约。

---

## 三、真机实测依据（2026-12-25 本机回归现实）

### 3.1 样本与方法

- **宿主会话语料**：`~/.dsh/sessions/` 下全部 **1,619** 个 `.zstd` 会话事件文件（Node `zlib` 多帧解压全部成功），按 `会话ID + callId` 去重分叉/种子会话后共 **179,457 次工具调用**、**112,176 条带 `command` 的 shell 命令**。
- **判据版本**：直接调用本仓 v0.5.2 的 `measureVerdict`（传入原样 `DEFAULT_MEASURE_COMMANDS`、`measureIntent`、`measureScripts` 默认正则）、`errorFingerprint`、`failureSetOf`、`isOpaqueFailSet`、`exitCodeOf`。
- **生产插件日志**：`~/.dsh/logs/better-debug.log`、`.log.1`、`.log.baseline`，用项目 `parseLog()` 解析（裸正则会被载荷里的 `status=` 污染，复现了 `lib/panel.js` 已记录的「缺陷 F」教训，不采用裸正则结果）。
- **口径局限**：语料以本机 Windows / Node / DSH 插件开发生态为主，外推到其他语言生态前需重新抽样；下文「核心测试目标键」的离线统计使用近似提取规则，正式实施以带回归测试的解析函数为准。

### 3.2 关键实测数字

| 指标 | 实测值 | 说明 |
|---|---|---|
| 全部 shell 命令的 `measureVerdict` 分布（112,176 条） | `not-measurement` 89.1%（99,928）；`description-intent` 3.9%（4,403）；`masked-exit` 3.1%（3,473）；`probe-script` 2.0%（2,246）；`command-whitelist` 1.9%（2,093）；**`partial-scope` 0.02%（22 条）** | `command-whitelist` 即 `verifies=true` 主力来源 |
| 测试 runner 提示子集（5,060 条，正则匹配测试命令/入口，不含仅 `node --check`） | **`masked-exit` 60.5%（3,059）**；`not-measurement` 18.0%（909）；`command-whitelist` **16.9%（853）**；`probe-script` 3.0%；`partial-scope` **0.4%（21 条）** | 测试命令里约六成被管道/重定向遮蔽退出码 |
| 连续测试类命令（含 `--check` 提示子集，6,561 对） | 整串完全相同 **1.3%**；剥 `cd` 与管道尾后相同 **3.8%**；指向同一测试目标 **31.6%** | 同一回路大量重跑，但命令包装串几乎次次不同 |
| 干净 `verifies=true` 序列（1,995 对相邻项，来自 83 个含 ≥2 次干净验证的会话） | 整串相同 **0.8%**；会话内命令串去重后唯一占比均值 **98.1%** | 字符串 `measureKey` 在真机里近乎每轮新建系列 |
| 同目标连续失败重试对（106 对，23 个会话） | **95.3%（101 对）命令包装串改变**；`failureSetKey` 完全相同 **0 对**（剥 PowerShell 回显行后仅 1 对相同）；`errorFingerprint` 相同仅 1 对 | 换的是 `tail` 行数、`Select-String` 过滤词、重定向文件等管道包装，每次漏出的可见摘要行不同 |
| 失败测试输出的失败集合可解析性（394 次失败） | `opaque`（空失败集合标记）**25.9%（102 次）**；满足 `!opaque && failSet.size > 0` 仅 **48.2%（190/394）** | 管道截断使失败详情物理丢失，非文字修辞变化 |
| 当前生产日志（主文件 + `.1` 的 1,137 次 `execution`） | `ordinary-execution` 95.5%；`command-whitelist` 仅 **9 次**，`masked-exit` **12 次**；注入仅 `A` 5、`C` 2 | 近期真机里干净白名单验证本身很稀少 |
| 含 `.baseline` 的长窗口注入分布 | `C` 56、`A` 44、`B` 15、`M` 6（旧口径）、`P` 2，`O` / `F` 为 0；`meta-shadow` 为 **0** | O / F 与 M 的 shadow 在现存日志窗口几乎无到达 |
| `bash` 管道 `masked-exit` 抽查 | 如 `node test/panel.mjs 2>&1 \| tail -25`，末尾宿主报 `[Command finished with exit code 0]` | bash 未开 `pipefail` 时管道退出码物理上就是 `tail` 的 0——判 `masked-exit` **不是误判，是防线** |
| reasoning 数据可得性（165,661 条 assistant 消息） | **74.4%** 含 >30 字符 `reasoning` block（有 reasoning 时平均约 2,545 字符），覆盖 **61.2%** 的会话 | 读 reasoning 有数据基础，但仅在显式开启扩展后用于判据 |

### 3.3 被数据推翻或收回的早期假设（留档防回潮）

1. **「`partial-scope` 误伤精准局部测试是首要矛盾」——降级**。实测在测试命令中占 0.4%、全部 shell 中占 0.02%，远非主要矛盾。精准测试局部清账只作为 P-M3 清账半径观测后的附属议题。
2. **「`measureKey` 用句向量相似度连续分数归并」——收回**。实测反例：`node --check lib/panel.js && node test/panel.mjs ... | tail -5` 与 `node --check lib/index.js && node test/sim.mjs ... | tail -8` 字符串相似度达 **0.904**，但测的是不同测试文件。相似度阈值会把不同测试并入同一回路，直接制造 O（振荡）误报。改走纯机械结构键（见 P-M1）。
3. **「用 NLI 判『本次改动已被验证』替代 `inPlace`」——否决**。测试是否覆盖改动是运行时因果事实（mock、恒真断言、`import dist`、未执行分支），NLI 只能按文本表面相似给高置信伪判断。`inPlace` 的真问题是一次清账的爆炸半径过大（全清 `blindWrites`），用收窄清账半径解决，不换概率判官。
4. **「报错同根因 NLI / cross-encoder 优先做」——推迟为后期可选实验**。实测重试指纹分裂的主因是**管道截断丢失失败正文**（premise 里根本没有失败行），不是措辞改写；被切掉的信息 NLI 也读不回来。且代码中 `errorFingerprint` 已做多轮包装清洗，通用 NLI 做 stderr 同根因还需句式包装且 `entailment` 不等于同根因。
5. **「读 reasoning 每步调外部 LLM judge / 默认语义判官」——定为非目标**（见 §2.4）。

---

## 四、主包纯机械改进（不依赖扩展，独立交付）

### P-M1 新增核心测试目标键 `measureTargetKey`（不动 O/P 现役 `measureKey`）

- **影响面约束**：现役 `measureKey(tool, args, cwd)`（`lib/index.js`）同时被 O（振荡系列 `s.measureSeries`）、P（`repairSeriesKey` 补丁链归属）与 M 使用。直接改它的返回值会在无回放的情况下同时放大 O 与 P 的触发率，**不在本批顺带改动**。
- **定稿方案**：新增独立纯函数 `measureTargetKey(tool, args, cwd)`，只供 M 新观测口径使用（O/P 继续用旧 `measureKey`）：
  - 提取对象：命令中的测试执行头（对齐 `MEASURE_HEAD` 覆盖的 runner 形态：`npm/pnpm/yarn/bun` 的 `test|verify`、直接测试 runner、`python -m pytest|unittest`、`node --test`、`node test/...`、`go test`、`cargo test` 等；`node --check` 若参与单列前缀）。
  - 机械剥离：前导 `cd` / `pushd` 段（目录另存 `scope` 归一化后参与拼键）、`2>&1` 重定向、末尾 `| tail ...` / `| head ...` / `| Select-Object ...` 等纯输出截断管道与临时文件重定向。
  - 拼键格式：`${toolClass}|${runnerKey}|${normTarget}|${scope}`。对「同一 runner 同一测试目标但参数或管道尾不同」返回相同键。
  - **不并键红线**：`node test/panel.mjs` 与 `node test/sim.mjs`、`npm test` 与 `pytest` 必须返回不同键；抽不出明确测试目标时返回空串（表示不适用该键），**禁止退化成「整个目录所有命令一把合并」的粗键**。

### P-M2 M 的 `meta-shadow-v2` 宽口径并行观测（只落盘，不开口）

- **目标**：验证「放宽脆入口后能否解决 M 的样本饥荒」，同时测精度，不改现役 M 判据与现役 `meta-shadow` 行。
- **观测口径**：在 `metaGate: 'shadow'` 开启时（或显式配置 `metaShadowV2: true` 默认跟随 `metaGate === 'shadow'`），并行计算两组候选并落日志行 `meta-shadow-v2`：
  1. **目标回路键**：用 P-M1 的 `measureTargetKey`（替代整串命令 `measureKey`），同时记录 `target` 与 `scope`。
  2. **失败事实分两种对照口径写在同一行**：`exitOk=0/1`（本轮该回路工具结果为失败，取非零退出码 / `isError` 事实，**不受管道截断后文本内容影响**）与 `setOk=0/1`（同时满足旧 `!opaque && failSet.size > 0` 且集合不收缩）。两种口径各自维护候选轮计数（`exitRounds` / `setRounds`），一行同时落出便于离线对比。
  3. **写入关联修正（修全局 `writeSeq` 粗口径）**：现役 M 用 `s.writeSeq > series.mWriteSeq` 判「这轮改过东西」，而 `s.writeSeq` 在任何写入时都 +1（改无关 README 也算进原失败的试错轮）。`meta-shadow-v2` 统计「轮间有写入」时，只统计**写入路径与目标回路关联目录匹配（或同会话根目录下非排除路径，由 `watchPaths` / `noteWrite` 记录提供）**的轮次；若实现期关联成本过高，第一期可先同时落 `anyWriteRounds` 与 `localWriteRounds` 两个计数用于离线对照，不预设哪一个直接上线。
- **面板与解析兼容（必做）**：
  - `lib/panel.js` `parseLine()` 对未识别行型兜底返回 `{ kind: 'other', text }`，而 `aggregate` 的 `push` 对非 reset 行会执行 `total += 1`（计入 `log.lines`）。若不给 `meta-shadow-v2` 显式分支，影子行会被面板当成普通 `other` 日志行计入行数。
  - 因此必须在 `parseLine()` 为 `meta-shadow-v2`（顺带补上现役漏解析的 `meta-shadow`，若改动会影响既有行数测试则只给新行加分支并在测试中固定预期）加显式解析分支，并在 `push` 开头对 `meta-shadow` / `meta-shadow-v2` 显式 `return`（与 `reset` 行同样不计 `total`、不进任何其它指标桶），配回归测试断言「喂入 N 条 shadow 行后 `log.lines` 不变、所有指标不变」。
  - 同步检查 `compactLogLine`：非 execution 行原样进 `.baseline`，shadow 行本身较小且重放后同样走 `push` 跳过，计数不受影响；`readTrialRecords` 只读 `trial`/`execution`/`inject`，天然忽略新行型。

### P-M3 验证清账的「爆炸半径」观测先行（本批不改默认清账行为）

- **现状与风险**：`settled = ok && checked && (cleared > 0 || s.ptcWrites > 0 || inPlace)` 一旦为真执行 `s.blindWrites = 0`（`lib/index.js` `settleMeasure`）。一次与改动无关的 cwd 全量绿测试可能把多文件盲改一笔勾销；但放宽 `masked-exit` 或给语义模型清账权是绝对禁止的替代方向。
- **定稿（只做观测与后续评估依据）**：
  - 绿测量触发 `settled` 清零时，在 `measure` 行追加可选字段 `blindBefore=<N>` 与 `amnesty=<inPlace|dirs|ptc|mixed>`（记录清账前的盲改计数与走通的哪条分支），不改任何清零逻辑与既有字段解析（`scanFields` 对额外键值兼容，`measure` 在 `parseLine` 中按固定键提取，需回归测试确认新键不破坏 `measure` 字段解析）。
  - 攒真机数据回答「`inPlace` 清账中 `blindBefore` 分布与后续短期内原文件是否继续失败」，有回放依据后再另立「按覆盖范围局部清账」的行为变更提案，不在本文默认行为里预授权。

---

## 五、可选「语义检测增强扩展」工程契约

### 5.1 分发、目录与模型权重

- **独立交付**：扩展做成独立 npm 包（建议名 `dsh-better-debug-semantic`），包含适配器入口、推理运行时依赖（优先 WASM 路线避免原生 `.node` 编译与 postinstall 二进制下载失败）与安装/校验脚本。它有自己的 `package.json` 与依赖，与主包依赖完全隔离。
- **安装方式（二选一，效果等价）**：
  1. 官方安装命令把扩展 `npm install --prefix <extDir>` 到约定目录；或
  2. 从 GitHub Release 下载扩展打包压缩包解压到 `<extDir>`。
  约定 `<extDir>` 为 `process.env.DSH_HOME || join(homedir(), '.dsh')` 下的 `better-debug-semantic/`（即 `<DSH_HOME>/better-debug-semantic/`），主包约定唯一入口文件为 `<extDir>/adapter.mjs`（由安装器/包安装脚本放置或链接）。主包只认这一个本地绝对路径。
- **模型权重**：第一期只分发/下载一个 int8 多语句向量模型（目标权重体积 **30–60 MB 级**，具体型号经 Phase 0 金标实测中英混排余弦分布后确定并钉死版本与 SHA-256）。权重落在 `<extDir>/models/<modelId>/`，下载先写临时文件、SHA-256 校验通过后再 `rename` 原子落盘，失败删除临时文件。模型绝不打进主包 `files` 或扩展 JS 的 npm 代码包里（可用扩展的 postinstall 或显式 `install-model` 脚本下载；注意 postinstall 下载国内网络可能失败，推荐**显式安装模型命令**而非静默 postinstall，失败可重试）。
- **主包依赖声明**：主包 `package.json` 不出现任何扩展包或 ONNX 依赖（含 `optionalDependencies`）。

### 5.2 配置与主包加载契约

- **2026-12-26 定稿修订**：取消原 `semantic.mode` 子开关，全扩展只有一个全局布尔开关 `semanticEnabled`（默认 `false`），唯一区别是「用不用 encoder 模型」（下文本节及 §5.5 / 第七节里出现的 `mode: 'assist'` / `assist` 均指 `semanticEnabled: true` 且 `metaGate: 'inject'`，`mode: 'shadow'` / `shadow` 观测指 `semanticEnabled: true` 且 `metaGate: 'shadow'`）。
- 配置归一化进 `normalizeConfig`（扁平布尔键 + 可选安装目录路径键；单次推理超时固定 1500ms 内部常量，不开放用户乱调）：

```js
// 全局唯一开关（默认 false）：false=不加载模型、不起 worker、不占模型内存、不读 reasoning 进判据；
// true=后台加载 encoder 并用三态参与 M 方向过滤（metaGate='inject' 时 shift 挂起 M 候选；'shadow' 时只落 sem 观测）
semanticEnabled: raw.semanticEnabled === true,
semanticDir: typeof raw.semanticDir === 'string' ? raw.semanticDir.trim() : '' // '' = 默认 <extDir>；非开关，仅自定义安装目录时填
```

- 非布尔 `semanticEnabled` 显式传入时按现有告警惯例收集到 `apply` 时 warn 一次并回 `false`（不静默忽略让人以为生效）。旧的 `semantic` 布尔/对象写法告警一次提示已合并到 `semanticEnabled` 并兼容映射 `enabled`（显式忽略 `mode`）。
- 主包新增薄封装模块 `lib/semantic.js`（位于 `lib/` 内，自动被 `files: ["lib/"]` 覆盖）：
  - 仅当 `cfg.semanticEnabled === true` 时，用 `pathToFileURL(<entryAbsPath>).href` 动态 `import()`，并调用导出工厂 `createSemanticEngine({ modelDir, threads: 1, timeoutMs })`。
  - 模块不存在、`import()` 失败、`createSemanticEngine` 抛错或超时：进程内标记本次不可用，落一条 `semantic-unavailable reason=<code>` 诊断行（每进程一次），此后全部走纯机械路径，**不在每次 `pre-step` 反复重试 `import()`**。
  - 引擎就绪前（模型加载中）：接口调用一律立即视为未命中返回 `null`（后台预加载，不阻塞任何调用方）。

### 5.3 最小接口契约：扩展只产向量，余弦与判据全留主包

**职责划分**：扩展只做「一批短文本 → 一批向量」。切句、模板剔除、质心、余弦相似度、阈值离散化、向量缓存全部在主包纯函数中实现。这样主包测试只需桩 `embed` 返回固定向量即可 100% 覆盖判据分支，无需扩展在场。

```js
// <extDir>/adapter.mjs 约定导出（JSDoc 契约）
/**
 * @param {{ modelDir: string, threads: number, timeoutMs: number }} options
 * @returns {Promise<{
 *   embed: (texts: string[]) => Promise<Array<number[]> | null>,
 *   dispose?: () => Promise<void>
 * }>}
 */
export async function createSemanticEngine(options) { /* ... */ }
```

- **主包侧调用纪律**：
  - 所有 `embed` 调用经主包一个串行 Promise 队列与超时计时器（`Promise.race` + `timeoutMs`）包裹；超时/异常结果统一归一为 `null`。迟到的结果被丢弃（按单调 `requestId` 校验），不写回缓存覆盖新结果。
  - 向量在主包做 L2 归一化后以 `Map<contentHash, Float32Array>` 缓存（上限 512 条，超上限按插入序淘汰最老项），历史余弦比对直接用缓存向量点积。
  - **同步路径绝不 await 推理**：在 `pre-step` 等同步判据点，只读取已缓存向量算余弦；缓存未命中时返回 `unknown` 并把文本投给后台异步预编码，供后续步骤使用。

### 5.4 扩展内部运行时约束（实现侧硬要求）

- 使用 `worker_threads` 单 worker（扩展模块级单例，多个引擎请求复用同一 worker，模型只加载一次），主包层同样保证全进程只 `createSemanticEngine` 一次。
- 推理线程限制为 1（ONNX `intraOpNumThreads: 1`；WASM `numThreads: 1`），避免占满用户多核。
- worker 崩溃（`exit` 非 0）或通道断开时，后续 `embed` 全部 resolve 为 `null` 并停止重连风暴（最多后台重试 1 次后永久停用至下次进程启动）。
- 扩展入口按纯 ESM 编写（`.mjs`），Node >= 20 兼容。

### 5.5 第一期用途 A：M 前一步语义轴（A 轴）

- **reasoning 读取前提**：只有 `cfg.semantic.enabled === true` 时才从 `assistant/message` 的 `reasoning` blocks 提取文本；`enabled: false` 时主包维持现状（仅在有 pending 注入时按原 `cite`/`selfReport` 逻辑处理），判据层完全不读 reasoning。
- **输入清洗（主包纯函数，带单测）**：
  1. 拼接该条消息的 `reasoning` blocks 文本；
  2. **剔除模板复述行**：剔除与 `HEADER`、`SIGNAL_TEXT`、`metaMessageText(0)` 等模板行相同或高度字面重合的行（防止模型复述注入把不同 reasoning 的向量人为拉高到虚假重合）；
  3. 机械切句，只取**尾部 1–2 句**作为「当前方案打算句」参与编码（剥掉背景铺垫和中间已被否定的分支）。
- **向量比较与离散化（主包纯函数，返回三态）**：
  - 以本轮候选回路开始时的方案向量均值作为**锚点质心**，计算当前打算句与锚点质心的余弦 `simAnchor` 与相邻打算句余弦 `simPrev`；
  - 返回三态：`stay`（持续高重合，仅高阈值区采信）/ `shift`（连续 2 段显著低于离开阈值）/ `unknown`（模糊中间带、向量不足或推理未命中，一律视同无证据）；
  - 具体 `θ_high` / `θ_low` 数值**不在本文拍脑袋写死**，由 Phase 0 金标分布实测定稿后写为主包常量并配注释与测试；第一期不对用户开放阈值微调配置（防未标定乱调）。
> **〔2026-12-26 已废止并取代〕**：下文原 §5.5 的「尾部 1–2 句 slice(-280)」「前 2 段锚点」「`mode: 'shadow'/'assist'`」与「`shift` 挂起 M 候选」设计已废止：一是缺乏在 M 候选到达点上的正面精度证据，二是旧片段与锚点实现存在自相关/硬切半句等缺陷（广义语境下的 7.7% 精确率不是 M 候选点考题，见文末附录 §2.1 勘误）。当前实现：整句切分 `planSnippetOf`、因果滚动参照 `evalSemanticTrack`（近 `refWindow=3` 段质心，`thetaLow=0.30 / thetaHigh=0.55 / minLowStreak=1`）、三态只写 `meta-shadow-v2` 的 `sem=` 字段，**不挂起或静默 M 候选**；`semanticRoundAdvice` 已删除。详见文末附录。

- **权限与动作边界（用函数签名物理隔离写权限）**：
  - 语义辅助逻辑实现为**纯函数**：输入只给「状态只读快照 + 离散化语义三态」，返回建议对象 `{ skipRound?: boolean, suggestCandidate?: boolean }`；**函数签名根本不接收会话状态对象 `s`**，从代码结构上封死它直接改 `blindWrites` / `verifies` / `mRounds` 的可能。
  - `mode: 'shadow'`：把离散化结果作为 `sem=stay|shift|unknown` 字段追加到 §P-M2 的 `meta-shadow-v2` 行（另加 `mTimeMs=<主包本轮向量比较耗时>` 或加载状态），只落盘不改任何行为。
  - `mode: 'assist'`（仅在 `shadow` 真机精度人工核达标后允许用户显式开启）：
    - `skipRound` 只允许作用于 M 的候选轮计数：当候选轮为 `shift` 时**挂起该轮（不计入也不清零既有计数）**；`unknown` 不触发挂起也不主动加票。
    - `suggestCandidate` 只允许在「机械非零失败（C）+ 语义持续重合（`stay`）+ 机械代码改动幅度小（B，用该轮 hunk/文件改动集中度或字符变更量阈值判定）」三路同时成立时提出候选；即使建议开口，仍必须经过现役 M 的所有预算、幂等、`fired` 与 `deliver` 检查，且注入文案使用与证据一致的措辞（不得虚构 `failSet` 收缩信息）。
    - **永不触碰**：`blindWrites` 清零、`verifies` 改写、`measureArmed` 解除、P/O 的任何计数。

### 5.6 第一期用途 B：引用率向量口径对照（只读计量）

- 复用同一个 `embed` 引擎，对「待引用注入的观察句」与「模型该次回复中剔除模板复述后的文本」分别编码算余弦，得到向量口径的引用判定建议。
- 落盘方式：`cite` 行追加**可选无空格字段**（如 `semQuoted=yes|no|unknown` 与 `semScore=<三位小数>` 或缺省 `-`）；在 `lib/panel.js` `parseLine` 的 `cite` 分支解析为可选属性（老日志没有则为 `undefined`，绝不伪造成 `false`），加 `parseLog` 回归测试。
- 第一阶段**不改变**面板现有 `citation` 比率的分母与展示口径，只作为日志附加列供离线对比；验证它能明显修复「79.5% 独有 gram 不可达」且误把无关话判为引用后再另立面板展示提案。
- 注意时效：向量可能在模型下一轮消息到达时尚未编码完成——对 `cite` 这种事后计量可以**异步计算后补写一行 `cite-sem` 或在落盘队列里延迟补齐**，但**同样必须先给 `cite-sem` 加 `parseLine` 分支并在 `push` 跳过**，不污染面板 `total`。若不愿增加行型，则只对同步缓存已命中的样本写 `cite` 附加字段（未命中写 `semQuoted=unknown`），实现更简单且无后补乱序问题——**定稿采用后者（同步读缓存，未命中写 `unknown`），不做迟到补写行**。

### 5.7 后期可选预留（第一期不实现、不下载权重）

- cross-encoder 报错同源精排：仅在将来能稳定拿到未截断完整报错正文、且扩展明确增加独立开关与独立模型目录时再评估；优先专用相似度/重复对训练 cross-encoder，不直接用通用 NLI `entailment` 判同根因。
- 本地句向量做「动作向量的几何相似度」辅助 diff 判断：非必需，第一期代码动作轴（B）用纯机械 diff 指标即可。

---

## 六、合规、隐私与市场分发

- **本地推理、零运行时外发**：扩展只在用户显式安装扩展包与下载模型权重时访问钉死的包源/Release URL；运行期不上传任何文本、reasoning、日志，不消耗任何模型 API token。
- **文档表述**：主包默认形态继续完全符合「不调 LLM、不读模型输出做判据」。在 README 增加一小节「可选本地语义增强扩展（默认关闭）」说明：它只在本机跑向量模型、需要显式安装扩展并设 `semantic.enabled: true`、语义信号不参与验证清账。`package.json` 顶层 description 保持不动（描述默认产品形态依然准确）。
- **市场条目**：`awesome-dsh-plugin` 的 `data/plugins/Leonlee114514__dsh-better-debug.yml` 主条目 `tarball` 只指向主包 Release 附件，与扩展独立发版互不影响；扩展若上架市场则走它自己的独立条目与信任审查。若用户在安装扩展后遇到市场 `dsh-trust-check` 或宿主能力审计问题，优先确保扩展自身 `package.json` 如实声明下载行为与网络来源。

---

## 七、分阶段实施与验收

### Phase 0：离线模型选型与阈值实测（不改线上代码）
- 选 2 个候选 int8 多语小模型（30–60 MB 目标档）在 Node/WASM 或临时原型里实测：1 线程下单句编码 p50/p95 耗时、冷启动耗时、RSS 增量（含向量缓存）。
- 建金标集（≥120 对）：① 同义换词复述同一打算；② 明显话题/方向切换；③ 细粒度换方案（`mutex`↔`CAS` 等）与深钻同一难题的专注推理（难负例）。剔除模板句后测余弦分布，确认 `θ_high` 高置信重合区能把 ① 与 ②③ 分开；若重叠区间过大，缩减语义轴职责（只用于 `cite` 只读或 M `shadow` 观察），不强行定阈值。

### Phase 1：主包纯机械项落地（无扩展依赖）
- P-M1 `measureTargetKey` + 回归测试（剥 `cd`/管道尾/重定向同键；`panel.mjs` vs `sim.mjs` 不并键；无目标返回空串）。
- P-M2 `meta-shadow-v2`（含 `exitRounds` / `setRounds` 双口径与写入关联计数）+ `parseLine` / `aggregate` `push` 兼容与 `total` 不污染测试。
- P-M3 `measure` 行 `blindBefore` / `amnesty` 观测字段 + `parseLine` 兼容测试。
- 验收：先红后绿，`npm run verify` exit 0；离线脚本在 1,619 个真机会话上回放 `meta-shadow-v2` 候选到达点数量（对比现役个位数水平），并人工抽查至少 30–50 个到达样本估算误报率，结果写入实施 PR/commit 说明。

### Phase 2：主包语义接口骨架与纯函数判据（默认全关，桩测试）
- `lib/semantic.js`（动态 `import()`、单例、超时/异常回退、每进程一次不可用诊断行）、`semantic` 配置归一化与 `apply` 行状态位、`cite` 可选 `semQuoted`/`semScore` 字段解析、用途 A 的纯函数清洗与离散化/建议函数（不接收 `s` 写权限）。
- 桩测试覆盖：默认 `enabled: false` 零文件 IO 零 `reasoning` 判据读取；扩展目录不存在/超时/reject/返回畸形向量均回退；模糊带归 `unknown`；建议函数任何输入下都不改变传入快照；`cite` 老日志字段为 `undefined`。
- 验收：`npm run check && npm run lint && npm run pack-check && npm test`（或完整 `npm run verify`）全绿，测试过程无网络、无模型下载。

### Phase 3：独立扩展实现与安装器（独立包 `dsh-better-debug-semantic`）
- WASM + `worker_threads` 单例、`threads=1`、显式模型下载命令与 SHA-256 原子落盘、worker 崩溃回退 `null`。
- 扩展独立测试（不进主包 `npm test`）：真实小模型冒烟（加载成功、向量维度一致、归一化正确）、模型哈希不符拒绝落盘、worker 崩溃回退。

### Phase 4：真机 `shadow` 观察与 `assist` 准入评审
- 用户显式安装扩展并开 `semantic.enabled: true`（默认 `mode: 'shadow'`）收集真机 `meta-shadow-v2` 与 `cite.semQuoted` 数据。
- 准入 `assist` 的硬条件：候选到达样本不再是个位数饥荒（具体目标样本量在 Phase 1 回放基数出来后定），人工核 `assist` 候选误报率在用户可接受范围内，且 A+B+C 叉乘相比「仅 C 机械口径」的 `shadow` 对照组在「换机制探索误报」上确有可量化改善——**若 A 轴在真机对照中增量不显著，就保留纯机械 Phase 1 成果，语义 M 辅助不进入 `assist`**。

---

## 附：关键代码锚点（以符号名为准，行号随版本漂移）

- `lib/index.js`：`MEASURE_HEAD` / `DEFAULT_MEASURE_COMMANDS`、`measureVerdict`、`measureKey`、`settleMeasure`（`inPlace` / `settled` / `blindWrites = 0` / `verifiedOk` 清 P 链与 `series.mRounds`）、M 候选评估（`metaGate !== 'off' && s.fired.M < 1` 与 `meta-shadow` 落盘）、`s.writeSeq` 全局递增、`createLogWriter`（`record` 串行写与 `watchInternalPaths` 排除日志自身）。
- `lib/text.js`：`metaMessageText`（M 三段式自省文案）、`injectionQuoteRatio` 与 `gramsOfLines`（8-gram 独有片段分母）、`HEADER` / `SIGNAL_TEXT` 模板常量。
- `lib/panel.js`：`parseLine`（`execution` 的 JSON 遮罩 `fieldAfter` 与 `masked`、`meta-shadow` 无分支落 `other` 兜底）、`aggregate` 的 `push`（`total` 计数与 `kind` 分派）、`compactLogLine`（轮转 `.baseline` 压缩）。
- `lib/execution.js`：`classifyExecution`（`python-stdin-script` medium/obtained、`description-intent` low）、`ExecutionLedger`（v0.5.2 起完成审计副本大字段截断至 512 字符，`finish` 返回值完整）。
- `scripts/pack-check.mjs`：只扫 `pkg.scripts` 中的仓库路径 token 与静态必需项；`docs/*.md` 不在扫描范围，`package.json` `files` 已包含 `"lib/"` 与 `"docs/"`。

---

## 附：Phase 1 离线回放记录（2026-12-25，Phase 1 实施后实测）

- **方法**：同一批 1,619 个宿主会话事件流按 `seq` 顺序回放现役 `createMeasureSettler`（`metaNoProgressRounds = 3`，`settleErrors = 0`）；写事件取 `EDIT_TOOLS` 工具调用（含路径参数）。`localRounds` 写路径按 `CASE_INSENSITIVE` 与 `normDir` 同口径归一。回放核对 `pre-step` 的 `meta-shadow` 到达 mark 与 `mShadowV2` 三种计数到达 mark。
- **到达点结果**：
  - 现役旧 M（`meta-shadow`）：到达 mark **0**、覆盖会话 **0**（在这 1,619 个历史会话上完全 0 到达；代码注释里「93 会话 1 条」来自更早期的另一批样本，说明旧口径在不同历史窗口上都处于近乎不触发的饥饿态）。
  - 新 v2：`exitRounds >= 3` 到达 **12** 个 mark / **8** 个会话（maxRounds 4）；`localRounds >= 3` **12** 个 / **8** 个；`setRounds >= 3` **12** 个 / **8** 个（本批语料上三种口径结果重合）。
- **全量 12 个到达样本人工核查结论**：
  1. **绝对到达量仍是小样本（12 个到达 / 8 会话），不是爆发式增长**：真实历史会话里「同目标连续 ≥3 轮非零失败且中间夹写入」本来就是低频事件。`shadow` 解饥荒有效但有限，上线后仍需长时间攒样本，不能据此直接开 `assist`。
  2. **12 条中 10 条集中在 `test/sim.mjs` / `test/client.mjs`**，其 `sample` 字段多被 PowerShell `Invoke-Expression "$LASTEXITCODE..."` 包装器回显占据，部分片段还含 `PASS` 行——疑似红测通过后被判非零或包装器回显污染 `mSample`（退出码口径本身只看 `ok=false`，但样本展示行抓错了文本窗口）。这些更像「修测试脚本本身的反复红绿开发循环 / 包装器非零」而非典型死磕。
  3. **2 条来自真实外部任务**（`npx vitest run tests/issue118-dsml-residue.spec.ts`，连续 3–4 轮失败）：能看到同一 spec 下不同用例名（`retries the turn once...` vs `gives up after one retry...`）——属于 TDD 逐用例推进 / 剥洋葱形态，恰是语义 A 轴（判断「改动意图/方案是否真的在换」）需要防误伤的重点对象。
- **对后续阶段的约束**：Phase 2/4 若评估 `meta-shadow-v2` 进入候选，需先给 `sample` 提取加一条「跳过 `$LASTEXITCODE` / `Invoke-Expression` 包装器回显行」的过滤（小改进，未在 Phase 1 预做以免扩范围），并在更长时间窗的线上 `shadow` 日志里验证；同时外部 `vitest` 那 2 条证明单靠 `exitRounds` 仍会把 TDD 逐用例推进算成无进展，A+B 叉乘（语义意图重合 + diff 改动幅度）确有必要继续验证而非摆设。

### S0b 后复核与 S1 回顾工具实测（2026-12-25）

- **S0b 清洗后的 12 条复核**（工具 `scripts/review-shadow.mjs`，产物在 `<DSH_HOME>/logs/shadow-review/`）：过滤包装器行后，之前 10 条的 `sample` 中仍有多条出现 `rite-Output: 术语 'rite-Output' 不会被识别…` 作为首行。逐条回查原始 `tool/result` 证实：**触发口径的退出码 `exit=1` 与测试失败本身都是真的**（`AssertionError` / vitest `Tests 4 failed` 均在尾部）；`rite-Output` 来自宿主持久 pwsh 包装器 PTY 回显把 `Write-Output` 首字母截断后产生的一条非终止报错行，排在输出前部，被 `shadowSampleOf` 取前若干行时选作首行。
  - 结论修正：这 12 条**不是**「包装器报错冒充测试失败」的假阳性到达（S0b 前「包装器非零」猜测不成立）；真实问题只剩两个：① `sample` 首行取到了包装器 PTY 回显残留噪声而非断言本体（展示质量问题，可在后续观察项里把 `rite-Output` 类包装残留行也排除，或直接优先抓 `AssertionError`/`FAIL`/`Error` 行，非本轮改判据范围）；② `vitest` 那 1 个会话的候选（在 `metrics` 合并去重后计 1 条候选）确属同 spec 不同用例依次失败的剥洋葱推进。
  - 计数差异说明：S1 工具按「同一目标键 + 同一达阈值口径组合」去重（同一决策点不拆成 3 个候选膨胀分母，但按 `metrics` 数组分别计入各口径精度分母），故去重后独立候选数为 **12**（含旧口径 `old` 2 条独立会话样本，v2 为 10 条独立候选；`exit` 10、`local` 10、`set` 9），与此前按 `(目标, 口径, mark)` 分别计数的 12 mark / 8 会话口径不同，两者不矛盾。全量 1,621 个 `.zstd` 会话回放耗时约 2 分钟，`settleErrors=0`；存量线上插件日志中 `meta-shadow`/`meta-shadow-v2` 为 **0** 条，`measure` 行 166 条均为 Phase 1 前格式（`amnesty` 记 `missing`）。
- **Phase 0 模型机器开销预实验（未测成，环境网络受限）**：`registry.npmjs.org` 与 `huggingface.co` 的 HEAD/元数据请求可达（200/302），但实际拉取 `onnxruntime-web` tarball（60s 超时 `curl` exit 28）与 npm 安装阶段均因大文件下载超时未完成。按时间盒纪律未继续循环重试，临时目录已清理。Phase 0 需在可正常拉取 HF LFS 与 npm tarball 的网络下（或手动备好离线 tarball + `model_quantized.onnx` + `tokenizer.json`）再做，主仓代码与 `package.json` 未引入任何运行时依赖。

---

## 附：Phase 0 / Phase 2 / Phase 3 实测与实施记录（2026-12-26 凌晨，已落地未发布）

### 1. Phase 0 选型与阈值标定（真实 ONNX WASM 实测）

- **候选与下载**：网络对 HF 官方 LFS CDN 握手受限（`curl` TLS error 35），改用 ModelScope 上的 `Xenova` 官方同步仓下载并以官方 LFS 元数据钉死 SHA-256 校验，四个文件全部哈希一致。
- **分词器选型**：这两个模型均为 XLM-R SentencePiece **Unigram**（含 Precompiled NFKC charsmap），不是 BERT WordPiece；手写分词风险高，扩展采用官方 `@huggingface/tokenizers@0.3.0`（Transformers.js 同款纯 JS 分词器，零依赖、直接吃 `tokenizer.json` + `tokenizer_config.json`），推理用 `onnxruntime-web@1.23.2` 纯 WASM 构建（`dist/ort.wasm.min.mjs`，`numThreads=1`、session `intraOpNumThreads=1`）。
- **权重体积修正说明**：`paraphrase-multilingual-MiniLM-L12-v2` 的 `model_quantized.onnx` 实测 **118.3 MB**（250k 多语词表嵌入表在 int8 下本身就占约 96 MB），高于早期 30–60 MB 粗估档；但其在 worker 内的真实机器开销可接受（见下），故钉死此型号（384 维，mean pooling + L2 归一化，maxLen=128 截断）。
- **两个候选的对比结论**：
  - `multilingual-e5-small`（带官方 `query: ` 前缀做对称短句比对）：四类余弦全部压在 **0.82–0.98** 窄带（`topic-shift` 均值 0.861 vs `paraphrase` 均值 0.953，大量重叠），不适合直接拿阈值切 `shift`，**淘汰**。
  - `paraphrase-multilingual-MiniLM-L12-v2`（无前缀对称比对，133 对金标 `packages/semantic/bench/gold.json`）：

    | 类别 | 对数 | 均值 | p50 | p90 | 最低 | 最高 |
    | --- | ---: | ---: | ---: | ---: | ---: | ---: |
    | 同义复述 `paraphrase` | 44 | 0.765 | 0.787 | 0.870 | 0.381 | 0.926 |
    | 明显话题/方向切换 `topic-shift` | 44 | 0.179 | 0.138 | 0.358 | -0.078 | 0.575 |
    | 细粒度换方案 `fine-shift`（mutex↔CAS 等） | 20 | 0.546 | 0.564 | 0.702 | 0.248 | 0.776 |
    | 深钻同一难题 `deep-dive-stay`（难负例） | 25 | 0.686 | 0.722 | 0.802 | 0.434 | 0.849 |

  - **机器开销实测**（WASM、单线程）：会话冷加载约 **4.5–4.8 s**（在 worker 线程后台完成，主线程零阻塞）；短打算句热编码 **p50 ≈ 17.6 ms / p95 ≈ 24.7 ms**（128 token 满长句 p50 ≈ 161 ms / p95 ≈ 175 ms）；worker RSS 净增量约 **340–445 MB**（含 WASM 堆与模型张量）。细粒度换方案（mutex↔CAS）与同义复述/深钻有明显重叠——**再次印证定稿分工：bi-encoder 只负责前一步「明显话题/方向切换」过滤，「机制/共享假设是否不同」交给注入后模型自省，不靠向量硬判细粒度换机制**。
- **钉死阈值（写入 `lib/semantic.js` `SEM_DEFAULT_THRESHOLDS`，不对用户开放乱调）**：
  - `thetaLow = 0.40`：`topic-shift` 命中 `< 0.40` 达 **43/44（97.7%）**，`deep-dive-stay` 低于 0.40 为 **0/25（0%）**；再叠加连续 **2** 段低于才判 `shift`（`minLowStreak = 2`）。
  - `thetaHigh = 0.68`：`stay` 要求当前段与锚点质心、与上一段余弦**同时** ≥0.68；`topic-shift` 在 ≥0.68 区间 **0/44** 误判。
  - `quoteThreshold = 0.42`（`cite-sem` 对照用）：实测把同义改写复述（≈0.65）与「插件提醒不用管」类元评论（≈0.17）、无关回复（≈0.25）分开；带部分观察词的混合句落在 0.30–0.50 模糊带属已知局限，只作只读对照。
  - 复现脚本：`packages/semantic/bench/phase0-gold.mjs`（默认单模型约 20 秒复跑出上表与阈值指标）。

### 2. Phase 2 / Phase 3 实现要点与对原稿的三处实证修正

1. **用途 B 改用异步补写 `cite-sem` 行，放弃在 `cite` 行写 `semQuoted` 附加字段**（原 §5.6 第二选项被实测推翻）：
   - 原稿首选「同步读缓存，未命中写 `unknown`」有个结构性死结：`said` 是模型**本条新到达消息**里的文本，第一次出现时不存在任何预编码机会，同步读缓存会让真机 `semQuoted` **100% 是 `unknown`**（Phase 2 集成测试当场证实）。
   - 现实现保持 `cite` 原行与 `citation` 指标**逐字节不动**，在 `assistant/message` 判定后异步调用 `bridge.quoteAsync` 算完向量余弦，补写独立 `cite-sem` 行（`semQuoted=yes|no|unknown semScore=0.xxx|-`）。`lib/panel.js` 为 `cite-sem` 与 `semantic-unavailable` 加了显式 `parseLine` 分支并在 `aggregate` 的 `push` 跳过，测试断言不增 `log.lines`、不改 `citation` 分母与比率。真实 ONNX 端到端验收（`bench/e2e-smoke.mjs`）实测拿到 `cite-sem` 余弦 0.568、`semQuoted=yes`。
2. **模型冷加载窗口不丢文本（可选 `ready()` 协议）**：模型在 worker 里后台加载约 4.5 s，期间扩展 `embed` 按契约立即返回 `null`。若桥接把这段时间的批次当普通失败丢弃，最早的两段锚点句会永久缺缓存，导致后续 `trackFor` 永远 `unknown`（联调实证复现）。因此扩展在引擎句柄上暴露 `ready()`，主包桥接在后台串行队列里最多等待 20 s 直到就绪再编码（`pre-step` 全程只同步读缓存，绝不等待）；早期文本全部保留并正常出 `shift`。真机端到端结果：早期为模糊带 `unknown`，明显换话题后 `meta-shadow-v2` 落 `sem=shift`。
3. **具体离散化与隔离边界钉死**：
   - 锚点质心取传入轨道前 **2** 段缓存向量均值；`s.semSnippets` 只存内容 hash 字符串环（最多 16 条，连续相同 hash 不重复入环），不在会话状态里存浮点向量/余弦；`mode: 'shadow'` 给 `meta-shadow-v2` 追加 ` sem=stay|shift|unknown`，不开 `metaShadowV2` 或 `enabled=false` 时该行完全没有 ` sem=` 字段。
   - **2026-12-26 按用户定稿简化为单一全局开关 `semanticEnabled`（布尔，默认 `false`），取消 `mode` 子开关**：开关的唯一区别是「用不用 encoder 模型做只读观测」。`false` 时完全不加载模型、不起 worker、不占模型内存（重载生效，`dispose` 终止 worker 释放 RSS）、不读 `reasoning` 进判据；`true` 时启动 worker 加载模型，把三态落进 `meta-shadow-v2` 的 `sem=` 并旁路写 `cite-sem` 对照行。**（原「`sem=shift` 挂起 M 候选」已于同日真机人工标定后撤回，见文末附录。）** 配置归一化为扁平的 `semanticEnabled` 与可选路径参数 `semanticDir`（旧的 `semantic` 对象或布尔写法告警一次并做兼容映射，显式忽略 `mode`）。集成测试断言：`metaGate: 'inject'` 下无论 `semanticEnabled` 开或关且出现 `sem=shift`，M 注入次数均不受影响。
   - `suggestCandidate`（A+B+C 叉乘）曾以纯函数 `semanticRoundAdvice` 提供但未接入投递路径；**2026-12-26 已随真机回顾一并删除该导出与相关逻辑**。
   - 扩展单 worker 生命周期用**引用计数**：单个 engine 句柄 `dispose()` 只释放自己，最后一个句柄 `dispose()` 才回收共享 worker（修复自测抓到的「短超时会话 dispose 误杀其它句柄共享 worker」缺陷）；worker 第一次崩溃自动后台重连 1 次并恢复推理，第二次崩溃永久回 `null`（实测两项均通过）。

### 3. 安装位置与验收状态

- 扩展已通过 `node packages/semantic/scripts/install-local.mjs` 安装到本机默认扩展目录 `C:\Users\Lyonl\.dsh\better-debug-semantic\`（模型复用已校验哈希的缓存，运行时依赖 `npm install` 4 秒完成）。主包 `package.json` 的 `dependencies` / `optionalDependencies` 保持为空，`files` 不含 `packages/semantic`。
- 独立扩展测试 `packages/semantic/test/run.mjs`：4/4 通过（哈希原子回滚、幂等 cached、缺模型拒绝、真实模型 384 维单位向量/多句柄共享/超时回退/worker 两次崩溃契约）。
- 主包测试基线：`sim 608/608`（原生 / posix / linux 三环境一致）、`panel 217/217`、`slow 218/218`，完整 `npm run verify` exit 0。另修一处测试泄漏：宿主卸载监听改为返回 `semanticBridge.dispose()` 的 Promise（`ctx.on('dispose', () => semanticBridge.dispose())`），保证重载/卸载时宿主能等到 worker 真正终止、模型内存真正释放后才完成清理；配置兼容测试不再误指向本机默认扩展目录拉起真实模型 worker。

---

## 附录：真机回顾与语义判据再设计（2026-12-26，当前有效契约）

### 1. 为什么推翻 Phase 0 金标结论：人造金标 ≠ 真机 M 语境

Phase 0 的人造金标（`bench/gold.json`）里「换方向」是**域外话题**（写代码 ↔ 团建、圣诞树），余弦均值 0.179；而 M 闸门真正需要判断的场景是「**同一工程任务里反复失败/改动，模型有没有脱离这个回路**」。为了验证 Phase 0 结论能否外推到真机，本次做了离线回溯 + 逐条人工标注：

- **全量回溯**：扫描本机 **1,621 个 `.zstd` 会话**，抽取 **1,504 个轨道评测点**（覆盖 589 个独立会话；其中 `inFail` 失败上下文 519 个、`mlike` 同一目标 ≥2 次失败且中间有编辑 105 个）以及 **533 对真实插件注入-模型回应对**。存量线上日志里 `meta-shadow` / `meta-shadow-v2` 行数为 **0**。
- **向量计算**：本地扩展模型 `paraphrase-multilingual-MiniLM-L12-v2`（int8、384 维、maxLen=128）离线编码。
- **人工真值（逐条阅读完整 reasoning 尾段、前序动作、后续工具动作后人工打标，非行为弱标签）**：共标注 **139 条** M 语境样本：
  - 第一批 92 条：按旧 `simPrev` 分 6 桶无偏分层抽样（`shift` 5、`stay` 78、`ambig` 9）。
  - 第二批 47 条：正例富集抽样（`shift` 3、`stay` 38、`ambig` 6）。
  - 去掉 15 条 `ambig`（compress 上下文压缩家务插入、同项目换审查子条目等方向不明的样本）后，非模糊真值为 **124 条：8 个真 `shift`、116 个真 `stay`**（无偏第一批内 `shift` 占比 5/87 ≈ 5.7%）。

### 2. 旧判据快照在「广义 inFail 标签池」上的实测表现（非 M 候选点精度）

> **重要限定（见 §2.1 勘误）**：下表样本抽自 `inFail`（最近 12 个工具含 ≥1 次失败）广义语境，**不是 M 闸门真正到达候选阈值的采样点**。表中数字只描述旧判据在这个广义标签池上的表现，**不得引用为「语义挂起在 M 开口时刻的精确率/误报率」**。

旧判据快照：`planSnippetOf` V0（`slice(-280)` 尾 280 字符）+ 前 2 段固定质心锚点 + `thetaLow=0.40 / thetaHigh=0.68 / minLowStreak=2`：

| 评估集合（广义 `inFail` 池） | TP | FP | FN | TN | `shift` 精确率 | `shift` 召回 | `stay` 误报率 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 第一批无偏池（非 ambig，n=83） | 3 | 38 | 2 | 40 | **7.3%** | 60.0% | **48.7%** |
| 全部非模糊标签（n=124，含富集批） | 5 | 60 | 3 | 56 | **7.7%** | 62.5% | **51.7%** |
| 其中 `mlike` 子集（n=25） | 0 | 12 | 0 | 13 | **0%** | 0%（0/0） | **48.0%** |

15 条 `ambig` 里另有 7 条被旧判据判成 `shift`。这些数字说明**旧判据连「广义语境里什么是话题换向」都没切准**（把改代码↔跑测试这类动作模态切换大量打成 `shift`），但因为它测的不是 M 候选点，不能单凭它证明挂起 M 在真实候选点上的净伤害。

#### 2.1 抽样池口径勘误（2026-12-26 晚复核）

复核抽样脚本与 M 判据源码后发现，原先把这批标签直接称为「M 语境考题」并以此论证「挂起 M 会误伤 M」属于**外推过强**：

- **抽样池实际定义（`bench/semantic-retro.mjs:239–251`、`bench/semantic-audit.mjs:130`）**：
  - `inFail` = `prevTools`（最近 **12 个工具动作**）里出现过 ≥1 次 `isMeasure && ok===false` 的调用。**不要求同一目标、不要求失败后先写入再测、不检查之后是否已经跑绿清账**，只要最近 12 步里有过一次失败就入池；第一批另要求 `ring.length >= 3`，第二批（`sample2`）要求 `ring.length >= 4` 并按低 `simPrev` 和下一步搜索做富集。
- **M 真正开口的门槛（`lib/index.js:4354–4410, 6388–6400`）**：
  - 现役 `mRounds >= metaNoProgressRounds`（默认 3）：在同一条 `measureKey` 回路上先建立**可解析失败集合**基线，之后连续 3 轮「有写入（`writeSeq` 增长）→ 再测同一回路 → 仍失败 → 失败集合**未缩小**（`shrunk` 清零）→ 失败目标**未迁移**（`movedSite` 清零）」；且任意一次 `verifiedOk`（验证通过）直接把 `mRounds` 清零。也就是至少要「基线失败 + 改了 3 轮失败面纹丝不动」共 4 次同回路失败。
  - 更宽松的 `meta-shadow-v2`（`exitRounds/localRounds/setRounds >= 3`，只要求非零失败+中间有写，同目标绿退出即删 key）在 1,619 会话离线回放里总共也只有 **12 个到达 mark / 8 个会话**（见前文 Phase 1 回放记录），其中存量样本还多是本仓库 `test/sim.mjs` 开发循环与 PowerShell 回显；对照之下，广义 `inFail` 池有 **519 个**轨道点——相差约两个数量级。
- **139 条人工标注与 M 触发强度的实际距离（按标签索引重连回数据集字段实测）**：
  - 124 条非模糊样本中，`maxTargetFails`（最近 12 工具内同一目标最大失败次数）分布为：**0 次 = 67 条（54.0%）、1 次 = 30 条（24.2%）、2 次 = 22 条（17.7%）、≥3 次仅 5 条（4.0%）**。
  - 满足宽松代理 `mlike`（同目标 ≥2 次失败 + 近 12 步有编辑）的只有 **25/124（20.2%）**；这 25 条里的真实转向正例为 **0**（上表 `mlike` 行 FN=0、TP=0），12 个 FP 全是在已不满足 M 候选条件的位置上报出的。
  - **8 个真 `shift` 标签全部落在 `mlike=false` 区域**，其中 **6 个 `maxTargetFails=0`**（如 L15/M28「先读 README」、L44「根因找到、自检全 PASS，先写 README 第 7 章」——属于**修复已完成后去交付文档**的点，现役 M 的 `mRounds` 早已被 `verifiedOk` 清零，根本不会在这些位置开口）。另 L15 与 M28 来自两个 fork 分支会话（`session-2234ee70` 与 `session-6af258ec`，同 `turn=6 step=17 seq=1575` 同一片段），实为 7 个独立场景。
- **这次勘误改变什么、不改变什么**：
  - **收回**「已在真机证明语义挂起 M 精确率仅 7.7%、会误伤一半正常死磕回路」的说法——它测的不是 M 开口时刻，分母与基率都错了。
  - **保留撤回挂起、降级纯观测的代码决策本身**，但依据改写为：① 在 **M 候选到达点**上没有任何正面标定证据支持语义过滤；② 从 Phase 1 仅有的候选形态看，M 真要防的误伤更可能是「同目标 TDD 剥洋葱/逐用例推进」而非「跑去聊无关话题」（因为 M 本身要求连续多轮测同一回路且失败面不缩、不测绿，模型到了候选时刻刚跑完失败验证，大概率还在回路里）；③ 在攒到真候选点样本前按保守原则不开否决权。
  - **不受抽样池影响、依然成立的修正**：`evalSemanticTrack` 自相关质心与陈旧锚点、整句 `planSnippetOf`、以及 `cite` 128-token 截断（77.1% / 63.8%）与 `observationTextOf` 要点行改进（`cite` 用的是 533 对真实注入-回应，不经过 `inFail` 抽样池，不受本次勘误影响）。
  - 另更正一处注释数字：因果三态（`thetaLow=0.30 / thetaHigh=0.55 / refWindow=3 / minLowStreak=1`）在 1,504 个轨道点的**缓存片段向量环（V0 片段编码）**上实测末段三态分布为 **`shift` 22.9% / `stay` 18.8% / `unknown` 58.4%**（此前 `lib/semantic.js` 注释误写为 12%/16%/72%，已改；新 `planSnippetOf` 的全量重编码分布尚未离线重跑，不在此声称）。

#### 2.2 什么才符合「M 设计目标考题」的要求

真正考 M 语义过滤器的样本必须满足：**只在 M 候选到达的那一拍 `pre-step`（机械计数已达阈值、尚未注入）取样**，然后人工回答唯一的问题：「**此刻注入 M 是提醒了真死磕（keep/stay），还是拦下了一个本来就该结束的误报（suppression-worthy shift）？**」并且标注时要附带机械上下文（该回路失败集合是否原地不动、是否刚转绿、模型下一步实际去改了什么）。由于存量 1,621 会话里 v2 到达点只有 12 个、现役口径更少，**离线历史回放攒不出足够统计功效的 M 候选考题**——这属于必须靠线上 `shadow` 长时间沉淀的数据（或先退一档用「临门一脚准候选点 `rounds = 阈值 - 1`」做近似离线研究，但必须明确它仍是近似考题）。在攒够前，语义开关只提供观测，不开动作权限。

#### 2.3 M 真候选点精确回放与 LLM 逐题判读（2026-12-26 晚，替代泛池考题）

用 `scripts/replay-m-exam.mjs`（与 `review-shadow.mjs` 完全相同的 `createMeasureSettler` 参数与动作流）全量回放 **1,622** 个 `.zstd` 会话，抽取三层点并剔除 fork 分支共享历史的重复（按 `turn|step|seq|命令` 归并，13 个独立局面），由 LLM 阅读每题**前后交错的 reasoning + 工具调用 + 输出摘要 + 计入 mRounds 的连续失败链 + 触发后真实动作**逐题判读「此刻按 M 文案开口该不该」。标签与逐题理由保存在 `<DSH_HOME>/logs/shadow-review/m-exam-llm-labels.json`，考题快照在 `m-exam-sheet-1.md`。

**漏斗量级（这是最重要的硬事实）**：
- 全量 series 生命周期内最大 `mRounds` 分布：`0` → 12,723 个、`1` → **7** 个、`2` → **1** 个、`4` → **1** 个。
- 现役 M 真候选（A，`mRounds >= 3`）：只有 **2 条 mark（`mRounds=3` 与 `4`）**，来自**同一个 episode**（`session-b80032a3` turn 7 `node test/panel.mjs`）；生产同 turn `fired.M < 1`（`fresh()` 每 turn 重置、`CARRY` 不含 `fired`/`metaFiredThisTurn`）保证只会在第 3 轮发 **1 次**。
- v2 宽口径（B）：原始 10 条（含 2 组各 3 个 fork 共享历史），归并后 **6 个独立局面**（含与 A 同点的 1 个）。
- 临门一脚（C，曾到 `mRounds>=1` 但峰值 `<3`）：原始 8 个 series，归并后 **6 个独立局面**（5 个峰值 1、1 个峰值 2）。

**LLM 判读结论（对照 M 文案「同一个失败改到第 N 轮，失败面没有缩小…写完之前不要修改」）**：

| 层 | 独立局面数 | 符合 M（该开口） | 边界偏误伤 | 不符合 M（误伤） |
| --- | ---: | ---: | ---: | ---: |
| A 现役真候选 | 1（Q1/Q2 同 episode） | **1** | 0 | 0 |
| B v2 候选（含与 A 重叠 1 个） | 6 | 1（即重叠的那个 Q2） | 1（Q6） | **4**（Q3/Q4/Q5/Q7） |
| C 临门一脚（峰值 `mRounds` 1 或 2） | 6 | **0** | 0 | **6** |

- **现役 M 在存量真机不是乱叫，而是极度饥饿、唯一一次开口基本叫对**：唯一 episode 在 `scanFields` 的 `quoted`/`depth` 局部条件上连续猜改 4 轮，同样 2 个用例失败、`140/142` 与失败集合 3 条始终不动。注意这个唯一真死磕的困境是「**局部机制假设错误/在猜参数**」，**不是「话题跑题」**——即便 bi-encoder 能完美检测话题切换，对这种核心困境也没有过滤作用。
- **v2 宽口径绝不能按现状替代现役去 inject**：6 个独立局面里只有与现役重叠的那 1 个该开口（精确率 ≤16.7%）；其余 5 个非重叠局面 0 个明确该开口——Q3 下一步即 123/123 全绿（且 `setRounds=2` 已在缩）、Q4 是语法刚修好正待同步旧断言测试（前序 `SyntaxError` 与当前行为测试失败混在一起计）、Q5 是新写测试带 `ReferenceError` 笔误下一步 535/535 全绿、Q7 是外部任务 TDD 已写测试但 `chatStream` 重试本体尚未实现（模型正准备去实现）。
- **M 阈值绝不能调低**：C 类 6 个独立局面全部不该开口；唯一到 `mRounds=2` 的 Q12 是 Q1 episode 加了 `| Select-Object -Last 16` 管道尾换了 `measureKey` 另起的 series，且当轮通过数已从 `140/142` 升到 `141/142`、2 步后 `142/142` 全绿——降到 2 只会把正常收敛圈进来。
- **顺带发现的纯机械展示缺陷（已于 2026-12-26 当晚修复，先红后绿）**：
  1. 原 `mSample = oneLine(text, 160)` 直接压平整段 stdout 取**前 160 字**，而 M 文案把它标成「最近一条：」——Q1/Q2 里它展示的是 `PASS scanFields...`，C 类多个样本里是 `Invoke-Expression` 包装器回显；同时 Q1/Q2 `mTargets=[]` 导致「现场」行缺失。
  2. 原 `shadowSampleOf`（v2 用）只剥 `Invoke-Expression`/`$LASTEXITCODE` 行，漏掉被 PTY 截断成 `rite-Output` 的首行，且仍取开头 160 字，故 v2 sample 同样常是 `PASS`/`✓` 行。
  - **修复实现（纯展示、零计数改动）**：新增导出纯函数 `failureSampleOf(text)`（`lib/index.js`，`shadowSampleOf` 与现役 M `mSample` 共用）：剥掉 `Invoke-Expression`/`$LASTEXITCODE` 包装器回显、`rite-Output` PTY 残句、`__DSH_PERSISTENT_PWSH` 行与孤立 exit-code 行；剔除 `PASS`/`✓` 通过行后，按「`FAILED`/`FAIL`/`×`/`not ok` 失败头行 → 异常/错误特征行 → 尾部有效行」优先级最多取 2 行拼接（160 字内）。`mTargets` 为空时用 `measureTargetParts(tool, args, cwd)?.target` 兜底补齐「现场」——`mTargets` 只供展示与去重 mark，不进 `mWindows`/`mAnchor`/`mRounds`。测试 92c 断言了 `mRounds` 序列与失败集合大小逐字节不变（基线 0 → 1 → 2 → 3），sim 基线升至 **617/617**，`npm run verify` exit 0。
  3. 对语义扩展的结论：在 M 真候选尺度上，模型要判的不是「话题切没切」，而是「失败性质/计划是否已变（如语法崩溃→旧断言待同步、测试已红但实现本体未写、正用 `git stash` 对照排除基线环境失败）」。这类判断要看工具历史与失败内容因果，不是靠无上下文句向量余弦；在存量真候选仅 1 个 episode 的现实下，语义过滤没有统计意义的投资回报，继续只读观测即可。

### 3. 旧判据在广义池上的分布重叠与结构性缺陷（注意：以下分布数字同样来自广义 `inFail` 池，非 M 候选点分布）

1. **在广义池内分布本身就重叠，调阈值没有操作点**：
   - 8 个真 `shift` 的旧 `simPrev` 为 `[0.17, 0.17, 0.19, 0.20, 0.23, 0.28, 0.34, 0.36]`；116 个 `stay` 的 `simPrev` p25/p50 = `0.195 / 0.295`（几乎完全重叠）。
   - 单段规则 `simPrev < 0.40`：8/8 召回 100%，但 `stay` 误报率 **69.8%**、精确率 **9.0%**。
   - 扫描全部候选单阈值规则（相邻段、近 3/5/8 段质心、与历史 max/top2 相似度等），把 `stay` 误报压到 ≤6% 时，召回只剩 **12.5%（8 个只抓到 1 个）**，且精确率仅 12.5%–20%。
2. **bi-encoder 测的是「话题/字面语义域」，不是「验证回路是否脱离」，且混淆了动作模态切换与任务方向切换**：
   - 真机 8 个真 `shift` 里 6 个是同项目内**去写 README / 写审查报告收尾**（如 L15「工作量适中。先读 README。」对上文 `/root/ComfyUI/output/` 拷贝 `simPrev=0.168`），其余如 L3（从修复排查转向写全库扫描脚本）、M47（放弃关键词搜索改通读全文核对）——它们仍在同一项目域内，字面向量并不远。
   - 反过来，同一修复回路里的「改代码」与「跑测试/测量」字面余弦极低：L8 `"Insert before closing at 1454."` → `"Now measure: node --check lib and regress."` `simPrev=0.018`；M6 补括号 → `"328 passed. Now run full verify."` `simPrev=0.184`；修 probe 的 `file://` 路径样本甚至低到 `0.019` / `-0.009`。**把「换动作模态」当成「换任务方向」，是纯句向量方案在编码任务里的固有盲区**（cross-encoder / NLI 喂同样的两段动作句也绕不开这一语义鸿沟，故本次不因此引入更重的 cross-encoder）。
3. **旧实现自身的三处技术缺陷放大了噪声**：
   - **自相关虚高**：旧 `evalSemanticTrack` 用「含当前段本身的前 2 段均值」当质心，正交向量 `[1,0]`、`[0,1]` 与含自身的质心余弦会被虚增到 0.707；长 turn 下固定 `first2` 锚点又陈旧到 15 步之前（S2/S4/S7 与紧邻前段余弦 0.61–0.71，对旧锚点只有 0.26–0.33）。
   - **硬切半句与复读**：`slice(-280)` 切出 `"ne for..."`、`"ply it..."`、`"README lines 190-250."` 等残句，且存在相邻完全重复句（`"llamaCpp自动参数逻辑核查 llamaCpp自动参数逻辑核查"`）。
   - **128-token 截断 + 模板稀释（`cite`）**：注入全文 **77.1%**、模型回应 `said` **63.8%** 超过 128 token 被截断；旧 `sim(injFull, saidFull)` AUC 仅 **0.631**，`quoteThreshold=0.42` 下 `quoted=no`（模型没逐字引用）的误命中高达 **63.6%**（`quoted=yes` 命中 68.3%）；而且 `self=false`（模型明确判插件提醒为误报）的样本里也有 **56%** 余弦 ≥0.42——模型会围绕同一观察反驳插件，**语义相关 ≠ 引用承认**。

### 4. 定稿后的语义设计（纯观测、零否决权）

全局开关仍只有一个 `semanticEnabled`（布尔，默认 `false`），用户语义不变：**区别只在于用不用 encoder 模型**。

- `false`（默认）：不加载模型、不起 worker、不占内存、不读 `reasoning` 进判据，纯机械路径。
- `true`：worker 加载模型，产出两类**只读观测数据**，**不改变 M / P / O / 验证清账的任何行为**（`metaGate: 'shadow'` 或 `'inject'` 下都一样，开关只管跑不跑模型观测）。开启方式除配置 `semanticEnabled: true`（重载生效）外，还有 **web 面板右上角「语义观测」按钮**（默认显示关）：运行时启停——开启调用 `createSemanticBridge` 并 `start()`，关闭置空 `semanticBridge` 并 `await dispose()` 释放 worker 内存；对应 `/better-debug/semantic`（GET 状态 / POST `{enabled:boolean}`，经同一准入闸与 POST 限制），**不写配置文件**，重载后回到配置默认 `false`；宿主 `dispose` 统一兜底释放当前桥。
  1. **M 方向三态（`meta-shadow-v2` 的 `sem=`）**：
     - 片段 `planSnippetOf`：清洗模板行后按 `/(?<=[。！？!?])\s*|\n+/` 切句，滤掉 <6 字碎片与相邻重复句；优先取尾 2 整句（总长 ≤ `maxChars=240` 才带前一句，否则只留尾 1 整句）；单句超限才截尾并在前 35% 内的首个词/标点边界对齐，避免切出半截英文单词。
     - 离散化 `evalSemanticTrack`：位置 `i` 的参照为 `hashes[max(0, i-refWindow), i)`（`refWindow=3`，**不含当前段**）的均值单位质心；`simAnchor` 字段表示当前段对该因果参照的余弦（不再有自相关）。连续 `minLowStreak=1` 段 `< thetaLow=0.30` 记 `shift`，`simAnchor >= thetaHigh=0.55` 记 `stay`，其余及向量缺失/历史不足 2 段均记 `unknown`。
     - 参数定位：**这三个数是干净的观测离散化参数，不是经过真机验证的「转向检测器精度承诺」**。本次保留它们用于观察「模型在连续多轮内是否持续偏离近期上下文」，不再据此拦任何动作。`meta-shadow-v2` 去重键在 `semanticEnabled=true` 时附加 `semTrack.state`，防止 `stay→shift` 状态变化被 `lastMark` 吞掉造成观测偏差（`semanticEnabled=false` 时键与旧版完全一致）。
     - 另已删除未投递的 `semanticRoundAdvice` 导出（避免死代码与「语义给建议」的旧契约残留）。
  2. **引用向量对照（`cite-sem` 行）**：注入侧改由 `observationTextOf(injectionText)` 提取纯观察要点行（剥 `[better-debug]` 前缀，滤掉「下一步/动手前/恢复条件/完整五条/`1) ` 建议/纯标题」行与套话，保留 ≥8 字条目，兜底截断前 200 字），`said` 仍传回应原文；`quoteThreshold=0.40`。实测在 533 对真实样本上：`quoted=yes` 命中 **60.5%**，`quoted=no` 同阈值贴合降到 **30.7%**（阈值 0.42 时为 55.6% / 25.2%），相比全文编码 `no` 侧 63.6% 的误命中明显下降，但 AUC（0.643）仍不足以作任何硬判据——**永远只作只读对照，不改 `citation` 口径**。

### 5. 复现脚本与产物位置

- `scripts/replay-m-exam.mjs`（离线 M 真考题回放：精确复用 `createMeasureSettler` 抽 A/B/C 三层候选与完整交错上下文，产物在 `<DSH_HOME>/logs/shadow-review/`；人工 LLM 标签在同目录 `m-exam-llm-labels.json`）。
- 仓库内离线工具（均在 `packages/semantic/bench/`，不进主包 `files`、不随 npm 发布、主测试默认不跑）：
  - `semantic-retro.mjs`：`.zstd` 会话全量抽取（`extract`）、批量向量编码（`embed`/`embed-part`）与弱标签分布报告（`analyze`）。
  - `semantic-audit.mjs`：分层抽样生成人工标注表（`sample`）、增量向量编码与 V0/V4 特征计算（`embed` 等）。
  - `semantic-score.mjs`：读取人工标签 JSON 与缓存向量，输出精确率/召回/误报率与阈值扫描报告（`score`），及第二批抽样（`sample2`/`embed2`）。
- 仓库外产物（`<DSH_HOME>/logs/shadow-review/`，不进 git）：`semantic-audit-labels.json`（L1–L92）、`semantic-audit-labels-2.json`（M1–M47）、`semantic-calibration-report.md`（上表原始混淆矩阵与全量阈值扫描）、`semantic-retro-report.md`（弱标签全量分布）以及对应 `.f32` 向量缓存。
