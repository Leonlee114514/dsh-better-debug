/**
 * 注入文本的唯一来源。
 *
 * 为什么单独一个模块：文本长度以前在 `lib/panel.js` 里用硬编码常量
 * `{ A: 254, B: 268, C: 256 }` 回退，文案一改常量就漂，面板统计的字符数
 * 和真实注入量对不上（实测偏差 ~50 字符）。现在两边都调 `messageText()`，
 * 字符数**只有一个算法**，不存在漂移。
 *
 * 这个模块必须保持零依赖、无副作用：`lib/index.js`（运行时）和
 * `lib/panel.js`（只读视图）都会 import 它，panel 还被单测直接 import。
 */

/**
 * 每个信号的观察句。{n} 由运行时填。
 *
 * 措辞纪律：只说**观察到的事实**，不说诊断。「你在原地打转」是结论，
 * 插件能证明的只是「这几个动作重复了」——弱证据说成确定诊断会误导模型
 * 去解释自己而不是去建回路。
 */
export const SIGNAL_TEXT = {
  // 「累计」不是「连续」：判据是 streakEdits 的累加，不要求相邻 ——
  // 实测「改 → 读 6 次 → 改 → 读 6 次 → 改」同样命中。写「连续」就是假话。
  A: '同一个文件累计改了 {n} 次，中间没有任何测量。',
  B: '同一个操作重复报错 {n} 次，没有新事实进来。',
  // 「变更」不是「改」：L1 观测面判的是**工作区字节变了**，它分不清这处变化是
  // 模型手写的、格式化器写的、还是 `git checkout` 还原的（见 KNOWN-ISSUES L1-3）。
  // 写「改了」等于替插件下了一个它证明不了的诊断（「这是你的修改」），而模型会
  // 照着这句去解释自己。写「变更」只陈述可数的事实：字节动了 N 处，中间没测量。
  C: '自上次测量以来已经变更了 {n} 处，中间没有跑过任何验证。',
  // F/O/P 是「方案层」观察：动作在变、测量也有，但局面没往前走。
  // 措辞仍然只陈述可数的事实（几次、几种、几轮），不说「你在固着」。
  F: '同一个目标上已经连续出现 {n} 种不同报错，共 {m} 次。',
  O: '同一组验证的结果已经在通过和不通过之间翻转了 {n} 次，每次翻转之间都有修改。',
  P: '已经连续 {n} 轮「验证失败 → 修改 → 验证仍失败」，每一轮都修出了下一个失败。'
}

/**
 * AC 的局部测试变体：本周期跑过局部测试（partial-scope）但没做完整验证时使用。
 * 原模板「中间没有跑过任何验证」在刚跑过局部测试的现场与审计字段矛盾。
 */
export const AC_PARTIAL_TEXT =
  '自上次完整验证以来已经变更了 {n} 处；其间跑过 {m} 次局部测试，尚未做完整验证。'

/**
 * 每个信号「最匹配的那一个动作」。只给一条：给三条等于没给。
 * A/C 的处境是「没有回路」，B 的处境是「同一堵墙」。
 */
export const SIGNAL_ACTION = {
  // 回路命令刻意不写死工具名：`lsp_diagnostics` 只存在于部分宿主（本机已于 2026-11-24
  // 卸载），把它排在第一位等于给一个装了也没有的命令。改成按「这条回路多快能跑完」
  // 描述，模型会自己挑当前会话真有的那个。
  A: '建一条几秒能跑完、能给出数字或事实的回路（失败测试 / 复现命令 / 一条断言 / 一条 grep+diff）；建不出来就停下要现场产物。',
  B: '用报错原文整句 + 版本搜一次（10 分钟盒，GitHub closed issue 也看），或写一个只复现这一个报错的最小脚本。',
  C: '先测量或先搜，再动下一处；如果任务其实已经收敛，直接说明结论。',
  // F/P 的处境是「同一层反复修」，给的动作必须换层，不是再修一次。
  F: '这些报错共享同一个现场：先停下来找它们的共同前提（环境 / 数据 / 假设），而不是逐个修症状；能写一个同时复现其中两种报错的最小脚本最好。',
  O: '修改在把问题来回推：先固定一个当前为红的用例，只做让它变绿的最小改动，其余改动先撤下；如果两次修改互相破坏，说明它们共享一个错误假设，先写出这个假设再动。',
  P: '这一串补丁共享一个还没被检验的假设：用 3–5 行写下它，并给出一个机制上不同的修法（换数据结构 / 换责任层 / 先最小复现再重写），不要直接打第 {n+1} 个补丁。'
}

const HEADER = '[better-debug] 观察到的重复动作（只是观察，不是结论）：'
const RECOVERY = '恢复条件：拿到一条新的测量结果或一条外部事实后，继续动手即可。'
const SKILL_HINT = '完整五条：skill `stuck-gate`。'

/**
 * 自述要求（0.4.5 · **仅本地开发**，不进上游）。
 *
 * 为什么加它：这个插件的判据全部来自日志里的可数事实，而「这条提醒到底说没说中」
 * 只有读到它的模型知道。真机上已经出现过两类现场，光看日志分不清：
 *   · 正确注入 —— 模型照做了，但面板只能看到「下一个动作是测量」，证明不了因果；
 *   · 误报 —— 模型其实一直在验证，只是 L1 观测面没看见（预算砍断 / 构建产物 / 格式化器），
 *     于是日志里只有一条干净的 `inject`，看不出它其实是错的。
 *
 * 让模型自己回一句，两类现场就都能在日志里留下字面证据：说对了是「确实」，
 * 说错了会带上「误报 / 不对 / 已经测量过」。这不是提高干预效果，是给**判据本身**
 * 装一个反馈通道 —— 面板据此出「自述 / 误报」计数，误报率高的那条信号就该改判据。
 *
 * 措辞纪律：只要求「回一句」，不要求它服从。写成「你必须承认自己卡住了」会逼出
 * 一段为了过关而写的自我批评，那种文字既不能当证据，也会污染 cite 判定的分母。
 */
const SELF_REPORT =
  '动手前先用一两句话回一句：你观察到的重复是什么、这条提醒说对了没有。' +
  '末尾另起一行写判定标记：`[判定=属实]`、`[判定=部分属实]` 或 `[判定=误报]`；' +
  '判成误报时直接指出哪里不对（例如「已经跑过测试，是扫描没看见」）。'

/**
 * 自述要求**默认不注入**。它是观察者效应：让模型回一句「这条提醒说对了没有」会把
 * 注意力从任务拉到评价上，而且 `[判定=…]` 会出现在用户可见输出里。调试时
 * 传 `selfReport: true` 才追加；面板的 self 统计仍能解析旧日志里的标记。
 */
export function selfReportEnabled(flags) {
  return flags !== null && typeof flags === 'object' && flags.selfReport === true
}

/** 测试与 `deliver` 共用同一份原文：改文案不必再改第二个地方。 */
export const SELF_REPORT_TEXT = SELF_REPORT

/**
 * 判定标记的正则。**必须**是带等号的方括号形式。
 *
 * 为什么不认裸词「误报」：模型在正文里解释「这可能是误报」与「我判定这是误报」
 * 是两件事，而裸词在两句话里都出现。等号形式只有真按格式写才会有，
 * 于是「数出来的误报」不会被解释性文字污染 —— 这条计数的全部价值就在这里，
 * 一旦它开始虚高，用户就没法拿它去改判据。
 *
 * 允许两侧空白与全角括号：模型偶尔会把 `[]` 写成 `［］`。
 */
const VERDICT_RE = /[[［]\s*判定\s*[=＝]\s*(属实|部分属实|误报)\s*[\]］]/u

/** 归一化判定词 → 三档。顺序在正则里已保证「部分属实」不被「属实」抢先。 */
const VERDICT_OF = { 属实: 'true', 部分属实: 'partial', 误报: 'false' }

/**
 * 从模型这条消息里取判定标记。
 *
 * 返回 `null` 表示**没自述**（模型没按格式回），不是「判定为属实」。
 * 两者必须分开：面板要能说「12 条注入里 9 条回了判定、3 条没回」，
 * 把沉默记成属实会把误报率稀释掉 —— 而沉默本身也是一种信号（模型跳过了要求）。
 *
 * 同一段话里出现多个标记时取**第一个**：那是它的第一反应，后面若改口
 * 属于自我修正，不属于这条注入的判据。
 * @param {string} said 模型这条消息的 reasoning + text 拼接
 * @returns {{verdict: 'true'|'partial'|'false', note: string}|null}
 */
export function parseSelfReport(said) {
  const text = String(said ?? '')
  const hit = VERDICT_RE.exec(text)
  if (hit === null) return null
  const verdict = VERDICT_OF[hit[1]]
  // note：那条「具体说明」。两种写法都要吃得下 ——
  //   · 标记与说明同一行：`……扫描没看见。[判定=误报]`
  //   · 标记独占一行（提示词要求的「末尾另起一行」）：说明在**上一行**。
  // 只取标记自己那一行会得到空串 —— 而空串正是最需要看理由的那个场景
  // （模型判了误报却没留理由，面板的样本区就空了）。
  const at = hit.index
  const lineStart = text.lastIndexOf('\n', at) + 1
  const lineEnd = text.indexOf('\n', at + hit[0].length)
  const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd)
  const sameLine = line.replace(hit[0], '').replace(/\s+/gu, ' ').trim()
  if (sameLine.length > 0) return { verdict, note: sameLine.slice(-200) }

  // 往上最多取 3 行，遇空行即停：再往上就跨到别的话题了。
  // 先剥掉尾部空行 —— `slice(0, lineStart)` 天然以换行结尾，不剥的话
  // 第一次循环就撞到那个空串并 break，note 永远是空的（实测踩过）。
  const before = text.slice(0, lineStart).split('\n')
  while (before.length > 0 && before[before.length - 1].trim().length === 0) before.pop()
  const picked = []
  for (let i = before.length - 1; i >= 0 && picked.length < 3; i -= 1) {
    const t = before[i].replace(/\s+/gu, ' ').trim()
    if (t.length === 0) break
    picked.unshift(t)
  }
  // 取尾部而不是头部：紧贴标记的那句才是结论，前面通常是铺垫。
  return { verdict, note: picked.join(' ').slice(-200) }
}

/**
 * 信号数组 → 注入文本。
 *
 * 占位符只认三种，且都是**数字**——文案里出现任何需要模型自己推断的东西，
 * 就等于替它下了诊断：
 *   {n}   该信号自己的计数（A/B/C 是次数，F 是「几种」，O 是翻转次数，P 是轮数）
 *   {m}   同一族的**总次数**（只有 F 用；缺省回退成 n，让老调用点也能渲染）
 *   {n+1} P 专用：第几个还没打的补丁。**必须**在 {n} 之前替换，否则会被拆成 "3+1"。
 * @param {Array<{kind: keyof typeof SIGNAL_TEXT, n: number, m?: number, detail?: string}>} signals
 * @param {number} [times] 本会话里这条观察已经被提醒过几次；≥2 时在行尾标注。
 *   只标「第几次」，不改判据、不抬阈值 —— 目的是让读者看见「这不是新问题」，
 *   而不是让插件在第 3 个 turn 之后永久报警。
 */
export function messageText(signals, times, flags) {
  const list = Array.isArray(signals) ? signals : []
  const repeat = Number.isFinite(Number(times)) && Number(times) >= 2 ? `（本会话第 ${Number(times)} 次）` : ''
  const reasons = list.map((signal) => {
    const template = signal.variant === 'partial' && signal.kind === 'C'
      ? AC_PARTIAL_TEXT
      : SIGNAL_TEXT[signal.kind]
    if (template === void 0) return ''
    const observed = template
      .replace(/\{n\+1\}/g, String(Number(signal.n) + 1))
      .replace(/\{n\}/g, String(signal.n))
      .replace(/\{m\}/g, String(signal.m ?? signal.n))
    return `- ${observed}${signal.detail ? ` ${signal.detail}` : ''}${repeat}`
  }).filter((line) => line.length > 0)

  // 多个信号同时命中时最多给两条动作，再多模型就开始跳过正文了。
  const actions = []
  for (const signal of list) {
    let action = SIGNAL_ACTION[signal.kind]
    if (action === void 0) continue
    action = action.replace(/\{n\+1\}/g, String(Number(signal.n) + 1))
    if (!actions.includes(action) && actions.length < 2) actions.push(action)
  }

  return [
    HEADER,
    ...reasons,
    '下一步先做其中一件，拿到新事实再继续改：',
    ...actions.map((action, index) => `${index + 1}) ${action}`),
    ...(selfReportEnabled(flags) ? [SELF_REPORT] : []),
    RECOVERY,
    SKILL_HINT
  ].join('\n')
}

/**
 * M（元闸门）的独立文案。
 *
 * 为什么**不**复用 `messageText`：M 说的不是「你又重复了哪个动作」，而是
 * 「同一条测量回路上已经连续 k 轮 改 → 验证仍失败、失败面没缩小」——这是一句关于
 * **整条路**的判断，结构上要求模型先写三段话再动手。把它塞进「观察 + 动作 + 恢复条件」
 * 那个模板里，就会被读成第四条普通提醒，而它要表达的恰好是「普通提醒已经用完」。
 *
 * `rounds` 是**同一份失败**连续出现的轮次，不是本 turn 的注入总数，也不是插件的提醒
 * 被搭理了几次：中间只要出现过一次成功验证，或失败面缩小 / 换到全新现场，计数就归零。
 * 所以文案说的是「改到第 N 轮」，而不是「提醒过 N 次」——后者与证据不符。
 */
export function metaMessageText(facts, flags) {
  const source = facts !== null && typeof facts === 'object' ? facts : { rounds: facts }
  const count = Number.isFinite(Number(source.rounds)) ? Number(source.rounds) : 0
  const targets = Array.isArray(source.targets) ? source.targets : []
  const sample = typeof source.sample === 'string' ? source.sample : ''
  const where = targets.length > 0 ? `现场：${targets.join(' / ')}` : ''
  const what = sample.length > 0 ? `最近一条：${sample}` : ''
  const evidence = [where, what].filter((line) => line.length > 0).join('；')
  return [
    // 先给轨迹事实，再给要求：读者要能自己核对「我确实改了几轮、错还是那个」。
    `[better-debug] 元观察：同一个失败你已经改到第 ${count} 轮，失败面没有缩小。`,
    ...(evidence.length > 0 ? [evidence] : []),
    '这不是「再试一次」能解决的问题了。下一步之前先写三段话（总共不超过 12 行）：',
    '1) 你已经试过的方案清单，以及它们共享的那个假设；',
    '2) 一个机制上不同的方案——换数据结构、换库、换责任层、或先造最小复现再重写，四选一，说明它为什么绕开了之前所有的墙；',
    '3) 如果写不出第 2 条，说明缺的是现场而不是尝试：列出你需要用户补充的一份具体产物（日志 / 最小复现 / 环境信息）。',
    ...(selfReportEnabled(flags) ? [SELF_REPORT] : []),
    '写完之前不要发起任何修改类工具调用。'
  ].join('\n')
}

/**
 * 「模型自己的话有没有引用这条注入」的严格判据。
 *
 * 为什么需要它：面板过去只有「提示后第一个动作是什么」这一个观测量，而它
 * **证明不了因果**。2026-12-04 在真机会话上量过：注入之后首动作是测量的比例
 * 16.7%，而同一个会话里随便挑一个 step、首动作是测量的基础概率就是 17.5%
 * （p = 1.000）。换句话说「首动作 = 测量」在统计上和「碰巧」无法区分 ——
 * 那条读数只能描述行为，不能当作「模型听了」的证据。
 *
 * 唯一能区分两者的，是模型自己写下的 reasoning：它有没有真的复述注入里
 * 那条**具体的观察**。所以判据必须窄到只认注入独有的片段：
 *
 *   · 先归一化（去空白、去标点、小写）—— 模型不会一字不差地抄，标点几乎必变；
 *   · 取 8-gram 集合（字符级）；
 *   · 扣掉**框架语**（HEADER / RECOVERY / SKILL_HINT / 每条模板与动作的原文）——
 *     这些是任何一段中文都可能撞上的公共短语，留着就是假阳性来源；
 *   · 剩下的才是「这条注入独有」的片段（实际就是数字附近那几个 gram）。
 *
 * 阈值 5%：命中 1 个独有 gram 就算引用（独有 gram 通常只有 5–20 个）。
 *
 * 实测判别力（真机 30 条注入 vs 同一会话 2958 条对照助手消息）：
 *   不去框架  z = 2.81   ← 假阳性太多，不可用
 *   去框架    z = 6.56   ← 采用
 *   字符级 LCS≥18  z = 4.46
 *
 * 反面证据（为什么不用关键词）：宽口径（plugin / 插件 / 提醒 / 注入 / better-debug）
 * 命中 97%，但其中绝大多数是模型在自言自语「插件又提醒了」这类**元评论** ——
 * 它说明模型注意到了有个插件，不说明它读了那条观察，更不能说明它因此改了做法。
 */
const QUOTE_GRAM = 8
const QUOTE_HIT = 0.05

/**
 * 建 gram 时**逐行**切，不跨行边界。
 *
 * 这是引用判定的分母问题，不是阈值问题。旧实现按整段文本建 8-gram，于是每两行之间
 * 产生 `QUOTE_GRAM - 1 = 7` 个跨越换行的 gram；模型复述时换行位置几乎必变
 * （它把观察写进一句话里，不会保留插件的模板换行），那些 gram **永远不可能被命中**。
 *
 * 实测一条 C 注入（178 字符）：整段建 gram 得 135 个，逐行只有 100 个 ——
 * 35 个（25.9%）是跨行虚增。逐行照抄（= 逐字照抄全文）只能覆盖 100/135 = 74.1%。
 * 换成 `injectionQuoteRatio` 的「独有 gram」口径后更糟：44 个独有 gram 里只有 9 个
 * 能被逐行照抄命中，**79.5% 不可达**，于是「只抄了半句」也判 quoted=no。
 *
 * 真机日志印证：cite 21 条，quoted=yes 只有 3 条，其余 18 条全是 `grams=0/N`。
 * 那不是模型没读，是分母里塞了一半它抄不到的片段。
 */
function gramsOfLines(text) {
  const out = new Set()
  for (const line of String(text ?? '').split('\n')) {
    for (const gram of gramsOf(line)) out.add(gram)
  }
  return out
}

/** 归一化：模型不会一字不差地抄，标点与空白几乎必变。 */
function normalizeQuote(text) {
  return String(text ?? '')
    .replace(/[\s\u3000]+/gu, '')
    .replace(/[，。：；、！？（）「」『』《》【】…—\-·`*"'.,:;!?()[\]{}<>]/gu, '')
    .toLowerCase()
}

/** 字符级 n-gram 集合。短于 n 时整串当一个 gram（否则短注入永远判不出）。 */
function gramsOf(text) {
  const out = new Set()
  const flat = normalizeQuote(text)
  if (flat.length === 0) return out
  if (flat.length <= QUOTE_GRAM) {
    out.add(flat)
    return out
  }
  for (let i = 0; i + QUOTE_GRAM <= flat.length; i += 1) out.add(flat.slice(i, i + QUOTE_GRAM))
  return out
}

/**
 * 框架语：注入文本里**不含本次观测数据**的那部分。
 *
 * 用**原始模板**（`{n}` 占位符原样保留）而不是渲染结果，是关键：
 * 渲染过的 "改了 7 次" 必须留在「独有」那一侧，否则连数字都成了框架语，
 * 判据就退化成「有没有说中文」。所以这里只收模板与固定句，不收任何渲染。
 */
const FRAME_GRAMS = (() => {
  const sources = [
    HEADER,
    RECOVERY,
    SKILL_HINT,
    '下一步先做其中一件，拿到新事实再继续改：',
    // 自述要求也是框架语：模型复述「末尾另起一行写判定标记」说明它读了**格式**，
    // 不说明它读了那条观察。留在独有侧会让引用率虚高，而这正是它唯一不该出错的地方。
    SELF_REPORT,
    ...Object.values(SIGNAL_TEXT),
    ...Object.values(SIGNAL_ACTION),
    ...metaMessageText(0).split('\n')
  ]
  const out = new Set()
  for (const source of sources) for (const gram of gramsOfLines(source)) out.add(gram)
  return out
})()

/**
 * 注入原文 vs 模型自己写的话 → 引用判定。
 *
 * @param {string} injected 注入进对话的那段文本（原样）
 * @param {string} said 模型这条消息里 reasoning + text 的拼接
 * @returns {{total:number, hits:number, ratio:number|null, quoted:boolean|null}}
 *   `total === 0` 时 `quoted` 是 `null` —— 这条注入里没有任何独有片段
 *   （纯框架语，判据无从下手）。**必须与 `false` 分开**：把「判不出」
 *   记成「没引用」会把分母撑大、把引用率压低，那是凭空造数据。
 */
export function injectionQuoteRatio(injected, said) {
  const unique = []
  for (const gram of gramsOfLines(injected)) {
    if (!FRAME_GRAMS.has(gram)) unique.push(gram)
  }
  if (unique.length === 0) return { total: 0, hits: 0, ratio: null, quoted: null }
  const heard = gramsOfLines(said)
  let hits = 0
  for (const gram of unique) if (heard.has(gram)) hits += 1
  const ratio = hits / unique.length
  return { total: unique.length, hits, ratio, quoted: ratio >= QUOTE_HIT }
}

/** 中英混排的 token 粗估：CJK 1:1，其余 ~0.32。 */
const CJK = /[\u2e80-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/u

export function estimateTokens(text) {
  let cjk = 0
  let other = 0
  for (const char of String(text ?? '')) {
    if (CJK.test(char)) cjk += 1
    else other += 1
  }
  return Math.round(cjk + other * 0.32)
}

/**
 * 老日志行没有 `chars=` / `tokens=` 时按信号组合回退。
 * 不再是「常量表」而是「真算一遍文案」，所以永远和当前版本自洽。
 *
 * `M` 走 `metaMessageText`：它不在 `messageText` 的模板里，用错函数会算出一个
 * 与真实注入差好几倍的字符数（面板的 token 统计就跟着错），所以这里显式分叉。
 */
export function charsFor(signals) {
  const list = Array.isArray(signals) ? signals : []
  if (list.length === 0) return 0
  if (list.length === 1 && list[0] === 'M') return metaMessageText(0).length
  return messageText(list.map((kind) => ({ kind, n: 0 }))).length
}
