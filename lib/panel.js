import { appendFileSync, closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { charsFor, estimateTokens } from './text.js'
// 与 index.js 之间是循环引用（index.js 也要 import 本文件的 registerPanel）。
// 只在函数体里调用，不在模块顶层求值，所以 ESM 的 hoisting 足以支撑 ——
// 复制一份工具名清单才是真危险：两处清单迟早漂移，而漂移的表现是
// 「面板把 read 算成 other」这种无声的错。
import { classifyTool } from './index.js'

/**
 * dsh-better-debug 的读数面板（server 半）。
 *
 * 设计原则：**每一个数字都必须能从日志里逐行数出来**。
 * 这个插件能证明的只有「我在第几步、因为什么信号、说了什么话、说完后模型下一个动作是什么」。
 * 「省掉了多少 token」这类折算需要假设「本来会失败」，面板不做，也不展示。
 *
 * 数据源就是 cfg.logFile 那一个文件，没有第二个真相来源：
 *   apply pid=… logFile=… A=3 B=2 C=3 budget=3 window=6 panel=true
 *   inject session=… turn=… step=… signals=C inj=a1b2c3d4 chars=302 tokens=302 blind=3 files=2 …
 *   arm session=… turn=… step=… writes=3
 *   measure session=… turn=… tool=ops_bash ok=true exit=0 cleared=1
 *   outcome session=… turn=… inj=… after=C first=ops_bash class=verify steps=1 before=edit
 *   change session=… turn=… inj=… after=C tool=ops_bash class=verify steps=1
 *   suppress session=… turn=… step=… reason=done
 *   bundled skill registered: stuck-gate <- …
 *   disabled by config, no gate installed
 *   skill register failed: …
 *
 * 指标措辞纪律（评审 m00176 中6）：`outcome` 只说明「提示之后模型第一个动作是什么」，
 * 它**不能**证明提示促成了改变、更不能证明它发现了缺陷——那需要对照组或历史回放。
 * 所以字段名一律描述性（`firstAction` / `turnedWithinWindow`），不叫「增益」「有效」。
 */

const WEB_ROOT = fileURLToPath(new URL('../web/', import.meta.url))

/**
 * 路由的跨代句柄。
 *
 * 热重载会重新 import 本模块，模块级变量全部重置；但 `webServer` 是另一个插件，
 * 它的路由表在两代之间**是同一个对象**。所以上一代挂上去的 `/better-debug`
 * 会留在表里，新一代再 register 就撞 `webserver: duplicate prefix route`。
 *
 * 用 globalThis 上的 Symbol 记住「谁挂的、怎么摘」，新一代先摘旧的再挂新的。
 * 既能自愈，也能保证热重载后服务的是新代码而不是旧闭包。
 */
const PANEL_SLOT = Symbol.for('dsh-better-debug/panel-route')

/**
 * 面板 API 的契约版本。**改 `/api` 的字段形状就要 +1。**
 *
 * 为什么需要它：页面是每次请求现读文件的，插件模块不是 —— 换代码后没重启时，
 * 新页面会拿到旧 API。过去页面只能靠「`log.current` 段在不在」间接推断，
 * 那只能识别一次（0.2.x → 0.3.x 那一次加了 current 段）。
 *
 * `?raw=1` 就是给这件事用的探针：只回 `{id, version}`，不读日志、不聚合。
 * 过去它写死 `version: 3` 且**前端零使用**（`grep -c raw web/index.html` = 0），
 * 只有测试在测它 —— 一条永远不会失效的路径，也就永远不会被发现是错的。
 */
export const PANEL_API_VERSION = 5

// token 估算与文本长度回退都来自 lib/text.js：注入文案与面板用的是同一个算法，
// 不会出现「改了文案、面板里的字符数还是旧常量」这种漂移。
export { estimateTokens }

/**
 * `key=value key="quoted value"` 扫描器。
 * sample= 里可能带空格和等号，只有引号形态能安全切开。
 */
export function scanFields(rest) {
  const out = {}
  let i = 0
  const text = String(rest ?? '')
  while (i < text.length) {
    while (i < text.length && text[i] === ' ') i += 1
    if (i >= text.length) break
    const eq = text.indexOf('=', i)
    if (eq === -1) break
    const key = text.slice(i, eq)
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(key)) {
      // 不是 key=，跳过一个词
      const sp = text.indexOf(' ', i)
      i = sp === -1 ? text.length : sp + 1
      continue
    }
    let value = ''
    let cursor = eq + 1
    if (text[cursor] === '"') {
      cursor += 1
      let escaped = false
      while (cursor < text.length) {
        const char = text[cursor]
        if (escaped) {
          value += char
          escaped = false
        } else if (char === '\\') {
          escaped = true
        } else if (char === '"') {
          cursor += 1
          break
        } else {
          value += char
        }
        cursor += 1
      }
    } else {
      const sp = text.indexOf(' ', cursor)
      value = sp === -1 ? text.slice(cursor) : text.slice(cursor, sp)
      cursor = sp === -1 ? text.length : sp
    }
    out[key] = value
    i = cursor
  }
  return out
}

/**
 * `elapsed=312ms` → 312。扫描侧写的是带单位的字面量（`312ms` / `300ms`），
 * 而 `Number('312ms')` 是 NaN —— 面板会把「耗了 312 ms」渲染成 NaN ms，
 * 或者更糟：`Number.isFinite` 判成 false 之后整格显示成 `—`，看起来像没测到。
 *
 * 只剥末尾的 `ms` 后缀，不做通用单位换算：这个字段的定义就是毫秒。
 * 空值 / 缺失 → undefined（保持「没这个字段」与「是 0」的区别）。
 */
function msNum(raw) {
  if (raw === void 0 || raw === '') return void 0
  const n = Number(String(raw).replace(/ms$/, ''))
  return Number.isFinite(n) ? n : void 0
}

/**
 * 阈值回退：既认面板自己的 `{A,B,C}`，也认插件配置的原始键名
 * （`repeatEditThreshold` / `repeatErrorThreshold` / `noVerifyWrites`）。
 *
 * 为什么要两套：`/better-debug/api` 传进来的是**整个 cfg**，键名是配置项原名；
 * 而测试与老调用方传的是 `{A,B,C}`。只认其中一套，另一套就静默变 0 ——
 * 面板上三个阈值条全空，看不出插件到底在什么档位上跑（第五轮缺陷 S3）。
 */
function fallbackThresholds(source) {
  const cfg = source !== null && typeof source === 'object' ? source : {}
  const pick = (a, b) => Number(cfg[a] ?? cfg[b]) || 0
  return {
    A: pick('A', 'repeatEditThreshold'),
    B: pick('B', 'repeatErrorThreshold'),
    C: pick('C', 'noVerifyWrites')
  }
}

const LINE_RE = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s+([\s\S]*)$/

/** 单行 → 结构化记录。认不出就返回 {kind:'other'}，绝不抛。 */
export function parseLine(raw) {
  const line = String(raw ?? '').replace(/\r$/, '')
  if (line.trim().length === 0) return void 0
  const head = LINE_RE.exec(line)
  const at = head ? head[1] : ''
  const body = head ? head[2] : line

  if (body.startsWith('inject ')) {
    const f = scanFields(body.slice(7))
    const signals = String(f.signals ?? '').split('+').filter((s) => s.length > 0)
    const chars = Number.isFinite(Number(f.chars)) && Number(f.chars) > 0 ? Number(f.chars) : charsFor(signals)
    const tokens = Number.isFinite(Number(f.tokens)) && Number(f.tokens) > 0
      ? Number(f.tokens)
      : estimateTokens('x'.repeat(chars))
    return {
      kind: 'inject',
      at,
      session: f.session ?? '',
      turn: Number(f.turn),
      step: Number(f.step),
      // 每次注入一个 id：把 inject / outcome / change 三行串起来的唯一办法。
      inj: f.inj ?? '',
      signals,
      chars,
      tokens,
      files: Number(f.files) || 0,
      worstEdits: Number(f.worstEdits) || 0,
      // A 按「自上次测量以来的连续盲改」判定；老日志没有这个字段 → 0。
      worstStreak: Number(f.worstStreak) || 0,
      // C 按「全 turn 累计写入、不管落在几个文件」判定（blindWrites）。
      // 与上面两个不是同一口径：worstEdits/worstStreak 只看最热的那一个文件，
      // 所以「四个文件各改一次」在它们眼里是 1，在 C 眼里是 4——
      // 面板过去不读这个字段，那一列就把 C 的现场显示成「改了 1 次」。老日志 → 0。
      blind: Number(f.blind) || 0,
      worstErrors: Number(f.worstErrors) || 0,
      // inject 行上的 searched 是**注入瞬间**写的，那时搜索必然还没发生，
      // 所以它恒为 false —— 这不是观测结果，是「还没测」。真值由 outcome 行回填。
      searched: f.searched === 'true',
      searchedKnown: false,
      // measured=no | yes:<tool>:<ok|fail>
      measured: f.measured ?? '',
      sample: f.sample ?? ''
    }
  }

  // 交付态静默：闸门醒着、判定过、故意不注入。和「插件没挂上」必须能区分。
  if (body.startsWith('suppress ')) {
    const f = scanFields(body.slice(9))
    return {
      kind: 'suppress',
      at,
      session: f.session ?? '',
      turn: Number(f.turn),
      step: Number(f.step),
      reason: f.reason ?? ''
    }
  }

  // L1（工作区字节指纹）观测到的一次写入。
  //
  // 这一行是「L1 真的在工作」的唯一硬证据：没有它，日志里「没有 watch 行」既可能
  // 是没改动、也可能是扫描一直失败 —— 而 0.4.0 的事故正是「插件自己也不知道自己瞎了」。
  if (body.startsWith('watch ')) {
    const f = scanFields(body.slice(6))
    return {
      kind: 'watch',
      at,
      session: f.session ?? '',
      step: Number(f.step),
      writes: Number(f.writes) || 0,
      total: Number(f.total) || 0,
      blind: Number(f.blind) || 0,
      source: f.source ?? ''
    }
  }

  // L1 扫完了、结果完整、只是慢。**不降级**，结果照常采用。
  //
  // 与 `watch-degraded` 的区别是「还没定性」：一次超支多半是冷启动 / 热哈希 /
  // 磁盘抖动，连续多次才是结构性超标。0.4.0 把一次超支当结构性，实测 41 个文件
  // 303 ms（超 3 ms）就把整个会话的观测面关掉了。
  if (body.startsWith('watch-slow ')) {
    const f = scanFields(body.slice(11))
    return {
      kind: 'watch-slow',
      at,
      session: f.session ?? '',
      step: Number(f.step),
      elapsed: msNum(f.elapsed),
      budget: msNum(f.budget),
      files: msNum(f.files),
      strikes: f.strikes ?? ''
    }
  }

  // L1 看见「这一步有路径消失了」。
  //
  // 单独一类而不是折进 `watch`：删除**不推**盲改计数（C 数的是「未验证的新内容」，
  // 而删临时文件恰恰是 AGENTS.md C2 要求的收尾清场），所以它既不进 `writes`
  // 也不进 `blind`。但也不能静默丢弃 —— 否则「删了却没人知道」和「插件根本没看见」
  // 在面板上长得一模一样，那是这个插件最不能接受的失败方式。
  if (body.startsWith('watch-removed ')) {
    const f = scanFields(body.slice(14))
    return {
      kind: 'watch-removed',
      at,
      session: f.session ?? '',
      step: Number(f.step),
      removed: Number(f.removed) || 0,
      paths: Number(f.paths) || 0,
      source: f.source ?? ''
    }
  }

  // L1 降级告警：目录太大 / 太深 / 扫描抛错。单独一类，不折进 watch ——
  // 「看见了 3 次写入」和「此刻开始什么都看不见」是完全不同的两件事。
  if (body.startsWith('watch-degraded ')) {
    const f = scanFields(body.slice(15))
    return {
      kind: 'watch-degraded',
      at,
      session: f.session ?? '',
      step: Number(f.step),
      reason: f.reason ?? '',
      error: f.error,
      maxFiles: msNum(f.maxFiles),
      maxDepth: msNum(f.maxDepth),
      elapsed: msNum(f.elapsed),
      budget: msNum(f.budget)
    }
  }

  // L1 时间性失明：这一步的扫描被预算砍断了，结果被丢弃、下一步重试。
  //
  // 与 `watch-degraded` 分开是必须的 —— 两者的处置完全不同：
  //   · degraded 是**结构性**的（目录太大 / 太深 / 抛错），按会话永久生效，之后一直瞎；
  //   · abort 是**时间性**的（这一次慢），下一步还会试，大多数时候自愈。
  // 合成一类的话，面板会把一次偶发慢盘说成「此后不再观测」，那是谎报。
  if (body.startsWith('watch-abort ')) {
    const f = scanFields(body.slice(12))
    return {
      kind: 'watch-abort',
      at,
      session: f.session ?? '',
      step: Number(f.step),
      reason: f.reason ?? '',
      elapsed: msNum(f.elapsed),
      budget: msNum(f.budget),
      files: msNum(f.files)
    }
  }

  // L1 的 turn 间隙：基线跨 turn 保留，这一行说明那次 diff 收了多少、跳过多少。
  //
  // `seen = skipped + kept` 是这一行的自校验：`skipped` 是上个 turn 已由 intent
  // 记过账的路径（跳过才不会双计），`kept` 是 heredoc / sed -i 那些 intent 看不见、
  // 只有这个窗口能抓住的写入。kept 长期为 0 说明这个窗口没在干活。
  if (body.startsWith('watch-gap ')) {
    const f = scanFields(body.slice(10))
    return {
      kind: 'watch-gap',
      at,
      session: f.session ?? '',
      step: Number(f.step),
      fromTurn: f.fromTurn === void 0 ? void 0 : Number(f.fromTurn),
      seen: Number(f.seen) || 0,
      skipped: Number(f.skipped) || 0,
      kept: Number(f.kept) || 0
    }
  }

  // C 只上膛不开口的那一步：用来解释「为什么改了 N 处却没提醒」。
  //
  // 字段是 writes= 而不是 gap=：0.3.5 把 C 的判据从「距上次改过了几步」换成
  // 「一共盲改了几处」。gap 恒等于阈值（实测 182 条全是 2），本身就是那个错轴的证据。
  if (body.startsWith('arm ')) {
    const f = scanFields(body.slice(4))
    return {
      kind: 'arm',
      at,
      session: f.session ?? '',
      turn: Number(f.turn),
      step: Number(f.step),
      writes: Number(f.writes) || 0
    }
  }

  // 测量结果：这是「有没有回路」的唯一硬证据，比任何动作分类都强。
  if (body.startsWith('measure ')) {
    const f = scanFields(body.slice(8))
    return {
      kind: 'measure',
      at,
      session: f.session ?? '',
      turn: Number(f.turn),
      tool: f.tool ?? '',
      ok: f.ok === 'true',
      exit: f.exit === '-' || f.exit === void 0 || f.exit === '' ? null : Number(f.exit),
      cleared: Number(f.cleared) || 0,
      // 新日志按 inj 精确关联；缺字段时由聚合器退回 session+turn。
      inj: f.inj === '-' ? '' : f.inj ?? '',
      callId: f.callId ?? '',
      status: f.status ?? 'confirmed',
      confidence: f.confidence ?? '',
      rule: f.rule ?? '',
      // P-M3 清账半径观测：老日志没有这两个键时保持 undefined，不伪造 0 / 'none'。
      blindBefore: f.blindBefore === void 0 ? void 0 : Number(f.blindBefore),
      amnesty: f.amnesty === void 0 ? void 0 : String(f.amnesty)
    }
  }

  // 旁路 shadow 观测行：显式解析成独立 kind，并在 aggregate 的 push 里跳过，
  // 不落入兜底 kind='other' 而虚增 log.lines（total）。
  if (body.startsWith('meta-shadow-v2 ')) {
    const f = scanFields(body.slice(15))
    return {
      kind: 'meta-shadow-v2',
      at,
      session: f.session ?? '',
      turn: Number(f.turn),
      step: Number(f.step),
      target: f.target ?? '',
      scope: f.scope ?? '',
      exitRounds: Number(f.exitRounds) || 0,
      localRounds: Number(f.localRounds) || 0,
      setRounds: Number(f.setRounds) || 0,
      sample: f.sample ?? '',
      sem: f.sem === 'stay' || f.sem === 'shift' || f.sem === 'unknown' ? f.sem : void 0
    }
  }
  if (body.startsWith('meta-shadow ')) {
    const f = scanFields(body.slice(12))
    return {
      kind: 'meta-shadow',
      at,
      session: f.session ?? '',
      turn: Number(f.turn),
      step: Number(f.step),
      rounds: Number(f.rounds) || 0
    }
  }

  if (body.startsWith('execution ')) {
    // 行首字段的扫描放到三个载荷解析**之后**（见下面的 masked），这里先留位。
    // args/cwd/text 用 JSON 序列化，因此必须按 JSON 字符串边界解析；
    // 通用 key=value 扫描器不认 JSON 内部转义，会在第一个带空格的命令处截断。
    const fieldAfter = (key, start = 0) => {
      const from = body.indexOf(` ${key}=`, start)
      if (from < 0) return { raw: void 0, end: body.length }
      const at = from + key.length + 2
      const opening = body[at]
      const closing = opening === '{' ? '}' : opening === '[' ? ']' : opening === '"' ? '"' : ''
      if (!closing) return { end: at }
      let end = at + 1
      let depth = opening === '"' ? 0 : 1
      let quoted = opening === '"'
      let escaped = false
      let closed = false
      for (; end < body.length; end += 1) {
        const char = body[end]
        if (escaped) { escaped = false; continue }
        if (char === '\\') { escaped = true; continue }
        if (char === '"') {
          quoted = !quoted
          if (opening === '"' && !quoted) {
            end += 1
            closed = true
            break
          }
          continue
        }
        if (quoted) continue
        if (opening === '"' || char === closing) {
          end += 1
          depth -= 1
          closed = true
          break
        }
        if (char === '{' || char === '[') depth += 1
      }
      if (!closed) return { end: body.length }
      const raw = body.slice(at, end)
      try { return { value: JSON.parse(raw), raw, end } } catch { return { end } }
    }
    const argsField = fieldAfter('args')
    const cwdField = fieldAfter('cwd', argsField.end)
    const textField = fieldAfter('text', cwdField.end)
    const args = argsField.value ?? {}
    const text = textField.value ?? ''
    const cwd = cwdField.value ?? ''
    // 缺陷 F（0.4.6）：`f` 是**先**用通用扫描器在整行上扫出来的，而 args / cwd / text
    // 三个裸 JSON 载荷就躺在行中 —— 命令里只要出现 `session=`、`tool=`、`step=`
    // 这种字样（`grep session=` / `--tool=x` / 一段带 `ok=` 的脚本），
    // 通用扫描器就会把**载荷内部**的值覆盖到行首字段上。
    // 实测 805 行 execution 里 session 错 13、step 错 13、callId 错 7、tool 错 2、inj 错 1。
    // 后果不是显示难看：session 一错，面板就把它算成另一个会话（会话数虚高）；
    // inj 一错，这条执行就关联不到那条注入（引用率/测量兑现全部错配）。
    //
    // 修法：把三个载荷的字节区间抹成等长空格再扫 —— 偏移不变，行首字段不再被污染。
    // 不用「先扫行首再扫尾巴」的分段法：字段顺序会随版本变，分段法一改格式就静默错位。
    const masked = (() => {
      const spans = [argsField, cwdField, textField]
        .filter((field) => field.raw !== void 0)
        .map((field) => [field.end - field.raw.length, field.end])
        .sort((a, b) => a[0] - b[0])
      if (spans.length === 0) return body
      let out = ''
      let cursor = 0
      for (const [from, to] of spans) {
        if (from < cursor) continue
        out += body.slice(cursor, from) + ' '.repeat(to - from)
        cursor = to
      }
      return out + body.slice(cursor)
    })()
    const f = scanFields(masked.slice(10))
    return {
      kind: 'execution', at,
      session: f.session ?? '', turn: Number(f.turn), step: Number(f.step),
      callId: f.callId ?? '', ptcParent: f.ptcParent === '-' ? '' : f.ptcParent ?? '',
      inj: f.inj === '-' ? '' : f.inj ?? '',
      tool: f.tool ?? '', args, isError: f.isError === 'true',
      exit: f.exit === '-' || f.exit === void 0 || f.exit === '' ? null : Number(f.exit),
      cwd, text, status: f.status ?? 'unknown', rule: f.rule ?? '',
      confidence: f.confidence ?? '', ok: f.ok === 'true',
      // 两轴原样保留：随机试验的结局要区分「验证通过」与「只取得事实」。
      // 老日志没有这两个键 → undefined，不伪造成 false。
      obtains: f.obtains === void 0 ? void 0 : f.obtains === 'true',
      verifies: f.verifies === void 0 ? void 0 : f.verifies === 'true'
    }
  }

  if (body.startsWith('outcome ')) {
    const f = scanFields(body.slice(8))
    return {
      kind: 'outcome',
      at,
      session: f.session ?? '',
      turn: Number(f.turn),
      inj: f.inj ?? '',
      after: String(f.after ?? ''),
      first: f.first ?? '',
      // `class` 是保留字，日志里写信的是 class=，读的时候两个都认。
      cls: f.class ?? f.cls ?? 'other',
      steps: Number(f.steps) || 0,
      // 「这一 turn 到此刻为止搜过没有」。写在 outcome 行上（注入那一刻还没搜，
      // 写在 inject 行上只会恒为 false）。老日志没有这个字段，退回 undefined。
      searched: f.searched === void 0 ? void 0 : f.searched === 'true',
      // 提示之前那一步在干什么：有它才能说「从什么动作转到了什么动作」。
      before: f.before ?? ''
    }
  }

  // 窗口内第一个真转向动作（verify/search）。中位步数只能从这算。
  if (body.startsWith('change ')) {
    const f = scanFields(body.slice(7))
    return {
      kind: 'change',
      at,
      session: f.session ?? '',
      turn: Number(f.turn),
      inj: f.inj ?? '',
      after: String(f.after ?? ''),
      tool: f.tool ?? '',
      cls: f.class ?? 'other',
      steps: Number(f.steps) || 0
    }
  }

  // 模型自己写的话有没有引用这条注入（严格判据，见 text.js 的 injectionQuoteRatio）。
  //
  // 这一行是**唯一**能证明「模型真的读到了那条观察」的证据。没有它，面板只能报
  // 「提示后第一个动作是什么」，而那个数在统计上和碰巧无法区分（实测 p = 1.000）。
  // 老日志没有这种行 —— 那时 `citation.judged = 0`，面板该说「还没开始记」。
  if (body.startsWith('cite ')) {
    const f = scanFields(body.slice(5))
    const grams = String(f.grams ?? '').split('/')
    return {
      kind: 'cite',
      at,
      session: f.session ?? '',
      turn: Number(f.turn),
      step: f.step ?? '-',
      inj: f.inj ?? '',
      after: String(f.after ?? ''),
      quoted: f.quoted === 'yes',
      // grams=命中/总数。写两段而不是一个比例：比例会丢分母，
      // 而「44 个独有 gram 里中 2 个」与「5 个里中 1 个」是两回事。
      hits: Number(grams[0]) || 0,
      grams: Number(grams[1]) || 0
    }
  }

  if (body.startsWith('cite-sem ')) {
    const f = scanFields(body.slice(9))
    return {
      kind: 'cite-sem',
      at,
      session: f.session ?? '',
      inj: f.inj ?? '',
      semQuoted: f.semQuoted === 'yes' || f.semQuoted === 'no' || f.semQuoted === 'unknown' ? f.semQuoted : void 0,
      semScore: f.semScore !== void 0 && f.semScore !== '-' && Number.isFinite(Number(f.semScore)) ? Number(f.semScore) : void 0
    }
  }

  if (body.startsWith('semantic-unavailable ')) {
    const f = scanFields(body.slice(21))
    return { kind: 'semantic-unavailable', at, reason: f.reason ?? '' }
  }

  // 模型自己回的那句「这条提醒说对了没有」（0.4.5 · 仅本地开发）。
  //
  // 与 `cite` 分开存、分开聚合：两者回答的问题不同。
  //   cite  = 有没有复述那条观察（判据是 8-gram，机器算的）；
  //   self  = 模型认为这条提醒成立不成立（人写的，机器只解析标记）。
  // 误报率只能从 self 算 —— cite 判出「没引用」既可能是没读，也可能是读了但
  // 用自己的话说了同一件事，它区分不了「这条提醒错了」。
  if (body.startsWith('self ')) {
    const f = scanFields(body.slice(5))
    return {
      kind: 'self',
      at,
      session: f.session ?? '',
      turn: Number(f.turn),
      step: f.step ?? '-',
      inj: f.inj ?? '',
      after: String(f.after ?? ''),
      // true（属实）/ partial（部分属实）/ false（误报）/ none（没自述）
      verdict: f.verdict ?? '',
      tries: Number(f.tries) || 0,
      // 模型给的具体理由。截到 120 字符是写日志时就截的，这里只管读。
      note: f.note ?? ''
    }
  }

  // 面板重置（0.4.5 · 仅本地开发）：一行世代分界，不是删除。
  //
  // 为什么用「追加标记」而不是截断日志：日志同时是事后验收的唯一证据
  // （`scripts/judge-health.mjs` 要读它、误报率要靠它回算）。截断等于为了让
  // 面板好看而销毁证据 —— 那正是这个插件存在的理由的反面。
  // 所以重置的语义是「从现在起重新计数」，旧行仍在文件里，随时能 grep。
  if (body === 'reset' || body.startsWith('reset ')) {
    const f = scanFields(body.slice(5))
    return { kind: 'reset', at, by: f.by ?? '', atArg: f.at ?? '' }
  }

  if (body.startsWith('apply ')) {
    const f = scanFields(body.slice(6))
    return {
      kind: 'apply',
      at,
      pid: Number(f.pid) || 0,
      logFile: f.logFile ?? '',
      thresholds: { A: Number(f.A) || 0, B: Number(f.B) || 0, C: Number(f.C) || 0 },
      budget: Number(f.budget) || 0,
      window: Number(f.window) || 0,
      // v0.3 的档位。老日志没有这些字段 → 0，面板按「未知」处理而不是显示 0。
      // F 写成 `4/3`（族次数/最少指纹数）两段，拆开存，否则展示时要再解析一次。
      family: String(f.F ?? ''),
      oscillation: Number(f.O) || 0,
      patchChain: Number(f.P) || 0,
      meta: String(f.M ?? '')
    }
  }

  // futile：一条注入看过第一动作、窗口内没等到转向就被移除。
  // 单独一行而不是塞进 inject，因为它是**之后**才知道的结果，写 inject 行时就还不知道。
  // 它现在是面板指标（「提醒是否白说」的硬计数），不再驱动 M —— M 的判据换成了
  // 同一条测量回路上「连续几轮没有进展」的行为轨迹。
  if (body.startsWith('futile ')) {
    const f = scanFields(body.slice(7))
    return {
      kind: 'futile',
      at,
      session: f.session ?? '',
      turn: Number(f.turn),
      inj: f.inj ?? '',
      after: String(f.after ?? ''),
      count: Number(f.count) || 0,
      window: Number(f.window) || 0
    }
  }

  if (body.startsWith('bundled skill registered:')) {
    return { kind: 'skill', at, path: body.slice('bundled skill registered:'.length).trim() }
  }
  if (body.startsWith('disabled by config')) return { kind: 'disabled', at }
  if (body.startsWith('skill register failed')) return { kind: 'skill-failed', at, message: body }
  if (body.startsWith('panel register failed') || body.startsWith('panel unavailable')) {
    return { kind: 'panel-failed', at, message: body }
  }

  return { kind: 'other', at, text: body }
}

/** 日志全文 → 记录数组。坏行跳过，不影响其余。 */
export function parseLog(text) {
  const records = []
  for (const raw of String(text ?? '').split('\n')) {
    const record = parseLine(raw)
    if (record !== void 0) records.push(record)
  }
  return records
}

/**
 * 把一行日志压成「只保留计数要用字段」的紧凑形式。
 *
 * 为什么需要：`execution` 行带着 args / cwd / text 三个完整 JSON 载荷，
 * 一行可以到几十 KB，但它对面板的全部贡献只是 status / callId / inj / tool 这几个
 * 短字段（以及规则、置信度、成败）。日志轮转为了控制体积会丢弃最老的归档，
 * 而**计数不能跟着存储策略被清掉** —— 用户没点「重置」，数字就不该归零。
 *
 * 写端在丢弃最老归档之前调用本函数，把压缩后的行追加进 `<log>.baseline`；
 * 读端按 baseline → 归档 → 主文件的顺序重放，结果与从未轮转时一致。
 * 非 execution 行原样返回（它们本来就小，且带着各自的全量语义）。
 */
export function compactLogLine(raw) {
  const line = String(raw ?? '').replace(/\r$/, '')
  if (!/^\S+\s+execution\s/.test(line)) return line
  const record = parseLine(line)
  if (record === void 0 || record.kind !== 'execution') return line
  const q = (value) => JSON.stringify(String(value ?? ''))
  const t = Number.isNaN(record.turn) ? '0' : String(record.turn)
  const s = Number.isNaN(record.step) ? '0' : String(record.step)
  const callId = q(record.callId)
  const inj = record.inj === '' ? '-' : record.inj
  return (
    `${record.at} execution session=${q(record.session)} turn=${t} step=${s} ` +
    `callId=${callId} ptcParent=${record.ptcParent === '' ? '-' : q(record.ptcParent)} ` +
    `tool=${q(record.tool)} inj=${inj} isError=${record.isError ? 'true' : 'false'} ` +
    `exit=${record.exit === null ? '-' : record.exit} status=${q(record.status)} ` +
    `rule=${q(record.rule)} confidence=${q(record.confidence)} ok=${record.ok ? 'true' : 'false'} ` +
    // 试验结局依赖 verifies；不保留它，轮转后的归档就无法区分可信绿与仅取得事实。
    `obtains=${record.obtains === true ? 'true' : 'false'} verifies=${record.verifies === true ? 'true' : 'false'}`
  )
}

function median(values) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

/**
 * 老日志的 `class=` 字段是按**旧分类器**写的：read / grep / glob 全记成 other。
 * 那些行没法重写，但行里带着工具名 —— 按新分类器重新判一次，历史数据也能对上。
 *
 * 只在旧值就是 other 时才动：别的类目不会因为升级而改变含义，
 * 而 other 恰恰是「分类器不知道这是什么」的兜底桶，正是需要补救的那一类。
 * 工具名缺失（`(none)`、空串）时原样保留 other。
 */
/**
 * 会话名像不像测试夹具。
 *
 * 2026-11-28 的污染留下的指纹就是这种名字：`s1` 加 18 个五字符短名
 * （`s6mfnj` / `sv53ce` …），全部来自 fixture 而不是真实会话。
 * 真会话是 `session-<uuid>`，长度和形态都不同。
 *
 * 这里**只做标记、不剔除**：剔除会让「注入总数」突然变小、历史数字前后不一致。
 * 面板把命中数报出来，由人判断这批数据要不要信。
 */
const TEST_SESSION_PATTERN = /^s1$|^s[a-z0-9]{4,5}$/

function looksLikeTestSession(session) {
  return typeof session === 'string' && TEST_SESSION_PATTERN.test(session)
}

function reconcileClass(cls, toolName) {
  const key = cls === void 0 || cls === '' ? 'other' : cls
  if (key !== 'other') return key
  if (typeof toolName !== 'string' || toolName.length === 0) return 'other'
  // classifyTool 的第二个参数只影响测量类工具；读工具与它无关，传 false 即可。
  const fresh = classifyTool(toolName, false)
  return fresh === 'read' ? 'read' : 'other'
}

/** 这几类是「动作类别」，不是「好坏标签」。 */
const CLASS_KEYS = ['verify', 'search', 'read', 'edit', 'shell', 'method', 'other']

/**
 * 面板要的全部数字，来自**流式累加**而不是每次重扫整份日志。
 *
 * 为什么是累加器：面板每 5 秒轮询一次，而 `webServer` 与闸门共用一条线程。
 * 全量重算在 2 MiB 日志上是 48 ms、16 MiB 上是 143 ms 级的同步阻塞（实测），
 * 面板开着就等于每 5 秒卡一次 agent 循环。这里单遍喂、O(1)/条的常驻，
 * 读端只把新增的行推进来即可（见 `readAggregate`）。
 *
 * `aggregate()` 仍是原来的签名与返回体，只是「喂完再取结果」的糖 ——
 * 老调用方与测试一行都不用改。
 * `thresholds` 只用于展示「当前这道闸门的档位」，不参与统计。
 */
export function createAggregator() {
  let total = 0
  let injectCount = 0
  const bySignal = { A: 0, B: 0, C: 0, F: 0, O: 0, P: 0, M: 0 }
  const byTag = {}
  const sessions = new Set()
  const testSessions = new Set()
  const turns = new Set()
  let chars = 0
  // ── L1 观测面的累计（0.4.0）
  //
  // `watchWrites` 与 `watchSteps` 分开：前者是「L1 看见了 N 次写入」，后者是
  // 「有 N 步它真的报出了净增」。两者相等说明每一步都在改；相差很大说明大部分
  // 写入被 intent 去重吃掉了（那是健康的 —— 宿主自己的 edit 工具本来就该被认两次以上
  // 的观测视作一次）。
  let watchWrites = 0
  let watchSteps = 0
  let watchDegraded = 0
  let watchDegradedReason = ''
  // 时间性失明（预算砍断、结果丢弃、下一步重试）—— 与上面那组结构性降级分开计数。
  // 合并会让面板把一次偶发慢盘说成「此后不再观测」。
  let watchAborts = 0
  // 超预算但结果完整、照常采用（未定性，不降级）。与 aborts 分开：
  // aborts 是「这一步没看见」，slow 是「看见了，只是慢」。
  let watchSlows = 0
  let watchSlowMax = 0
  // turn 间隙的收成：`kept` 是 intent 看不见的写入（heredoc / sed -i）被这个窗口抓住的次数。
  // 它是「gap 分支有没有在干活」的唯一读数 —— 长期为 0 说明基线没跨 turn 保留。
  let watchGapKept = 0
  let watchGapSkipped = 0
  let watchGapRuns = 0
  // 删除单独计数：它不推盲改（见 lib/index.js 的 watch-removed 分支），
  // 但必须能读出「插件看见了几次删除」—— 否则一次 rm 清场会让 watch 行消失，
  // 而面板无从区分「没删」与「瞎了」。
  let watchRemovedPaths = 0
  let watchRemovedSteps = 0
  let tokens = 0
  let instrumented = 0
  /** inj → 该 id 的注入条数。同一个 id 可能被多条注入复用，所以要计数不是置位。 */
  const injectInjCounts = new Map()
  let outcomeCount = 0
  let changeCount = 0
  const outcomeInjs = new Set()
  const changeInjs = new Set()
  /**
   * inj → 引用判定（只记第一次）。
   *
   * 为什么要按 inj 去重：同一条注入会收到多条 assistant/message（模型一步里可以
   * 连说好几句），index.js 那边已经只写第一行，但日志被拼接 / 轮转重叠时仍会重复。
   * 按行累加会让 `judged` 涨得比注入数快，「引用率」的分母就不是注入了。
   */
  const citeByInj = new Map()
  let citeJudged = 0
  let citeQuoted = 0
  let citeHits = 0
  let citeGrams = 0
  /**
   * 自述判定（0.4.5 · 仅本地开发）：模型自己说这条提醒说对了没有。
   *
   * 与 citation 分开：`cite` 是机器算的（有没有复述观察），`self` 是人写的
   * （这条观察成不成立）。**误报率只能从 self 算** —— cite 判「没引用」时
   * 既可能是没读，也可能是读了但用自己的话说了同一件事，它区分不了
   * 「这条提醒本身是错的」。
   *
   * 分母是 `judged`（拿到判定的条数，含 none），不是注入总数：
   * 沉默要单独计数，否则「模型跳过了要求」会被算成「提醒是对的」。
   */
  const selfByInj = new Map()
  const selfVerdict = { true: 0, partial: 0, false: 0, none: 0 }
  let selfJudged = 0
  let selfTriesMax = 0
  const selfFalseByTag = {}
  const selfNoteSamples = []
  const firstClass = Object.fromEntries(CLASS_KEYS.map((key) => [key, 0]))
  const firstTool = {}
  const turnedClass = Object.fromEntries(CLASS_KEYS.map((key) => [key, 0]))
  const stepsToTurn = []
  let measureTotal = 0
  let measureOk = 0
  let measureCleared = 0
  let measureCandidate = 0
  let measureObtained = 0
  let executionUnknown = 0
  // 测量按判据分桶：`rule=` 说「是哪一条判据开的口」。
  // 0.4.5 之前这个字段恒为 `legacy-measurement`（call.rule 从未赋值），
  // 于是面板无法回答「这些测量到底是真跑了测试，还是模型自称在测量」。
  const measureByRule = {}
  const measureByConfidence = {}
  // execution 是原始事实，measure 是确认测量的唯一结算点；按 callId 检查二者必须成对。
  // 分开 Set 可同时发现漏结算、重复结算与顺序异常，无需读会话正文。
  const confirmedCalls = new Set()
  const measuredCalls = new Set()
  let armCount = 0
  let applyCount = 0
  let lastApply = null
  let skillCount = 0
  let skillPath = ''
  let futileCount = 0
  const futileBySession = {}
  let lastFutileCount = 0
  let disabled = 0
  let skillFailed = 0
  let panelFailed = 0
  let suppressed = 0
  /**
   * 世代计数：只算**最后一次 apply 之后**发生的失败。
   *
   * 为什么必须分两套：`disabled by config` / `panel register failed` 这类行是
   * 「那一刻的状态」，不是「永久事实」。全量计数会让历史里挂过一次的插件
   * 在修好之后仍然永久显示红条 —— 面板说「插件当前被关闭」，而它明明在跑，
   * 这比没有面板更坏。全量留在 log.disabled 等字段里给「历史上出过事」用。
   */
  const current = { disabled: 0, skillFailed: 0, panelFailed: 0, since: '', pid: 0, markers: 0 }
  /** 最近 40 条注入，面板表格用。环形保留，不存整份日志。 */
  const recent = []
  /** 重置边界的累计：`count` 是发生过几次重置，`at` 是最后一次的时间，`discarded` 是被排除在外的行数。 */
  let resetCount = 0
  let resetAt = ''
  let resetDiscarded = 0

  /**
   * 重置（0.4.5 · 仅本地开发）：`reset` 行之后从零开始计数。
   *
   * 为什么必须在这里实现而不是在读端「跳过前缀」：读端是增量的，它只看到
   * 新增的字节，根本不知道边界在哪；把边界交给「喂进来的记录流」才是唯一
   * 能保证增量与全量口径一致的做法（`aggregate()` 与 `readAggregate()` 共用本函数）。
   *
   * 为什么要记 `discarded`：面板必须能说「上面这些数字不含重置前的 N 条」。
   * 否则用户看到「触发次数 3」而日志里明明有 900 行 inject，会以为面板坏了。
   * 注意 `discarded` 数的是**行**不是「注入」—— 它只是个规模指示，不是指标。
   */
  const resetState = () => {
    resetDiscarded += total
    total = 0
    injectCount = 0
    for (const key of Object.keys(bySignal)) bySignal[key] = 0
    for (const key of Object.keys(byTag)) delete byTag[key]
    sessions.clear()
    testSessions.clear()
    turns.clear()
    chars = 0
    tokens = 0
    instrumented = 0
    injectInjCounts.clear()
    outcomeCount = 0
    changeCount = 0
    outcomeInjs.clear()
    changeInjs.clear()
    citeByInj.clear()
    citeJudged = 0
    citeQuoted = 0
    citeHits = 0
    citeGrams = 0
    selfByInj.clear()
    for (const key of Object.keys(selfVerdict)) selfVerdict[key] = 0
    selfJudged = 0
    selfTriesMax = 0
    for (const key of Object.keys(selfFalseByTag)) delete selfFalseByTag[key]
    selfNoteSamples.length = 0
    for (const key of Object.keys(firstClass)) firstClass[key] = 0
    for (const key of Object.keys(firstTool)) delete firstTool[key]
    for (const key of Object.keys(turnedClass)) turnedClass[key] = 0
    stepsToTurn.length = 0
    measureTotal = 0
    measureOk = 0
    measureCleared = 0
    measureCandidate = 0
    measureObtained = 0
    executionUnknown = 0
    for (const key of Object.keys(measureByRule)) delete measureByRule[key]
    for (const key of Object.keys(measureByConfidence)) delete measureByConfidence[key]
    confirmedCalls.clear()
    measuredCalls.clear()
    armCount = 0
    skillCount = 0
    futileCount = 0
    for (const key of Object.keys(futileBySession)) delete futileBySession[key]
    lastFutileCount = 0
    suppressed = 0
    // 观测面那一组**必须**跟着清（0.4.6 修复）：它漏了 12 个变量，于是点一次
    // 「重置计数」，其余全部归零，只有「观测面：N 步里看到 M 次」永远带着旧数 ——
    // 而那一句恰恰是「插件还看得见吗」的唯一读数。带旧数的失明读数比没有更糟：
    // 它会让一次已经瞎掉的会话看起来一直在观测。
    watchWrites = 0
    watchSteps = 0
    watchDegraded = 0
    watchDegradedReason = ''
    watchAborts = 0
    watchSlows = 0
    watchSlowMax = 0
    watchGapRuns = 0
    watchGapKept = 0
    watchGapSkipped = 0
    watchRemovedPaths = 0
    watchRemovedSteps = 0
    // 世代计数也清：reset 之后「当前这一代」就是 reset 之后这一段。
    current.disabled = 0
    current.skillFailed = 0
    current.panelFailed = 0
    current.markers = 0
    recent.length = 0
    // `apply` / `lastApply` 刻意**不**清：阈值与 logFile 是「这次加载的配置」，
    // 与「统计窗口」是两件事。清了面板会退回「未知阈值」。
    resetCount += 1
    resetAt = ''
  }

  /** 喂一条解析后的记录。任何未知 kind 只计行数，不影响统计。 */
  const push = (record) => {
    // reset 行本身不计入 total：它是边界，不是一次观测。先处理再 return，
    // 否则「重置后行数=1」会让面板显示「读到 1 行」而那一行其实什么都没记。
    if (record.kind === 'reset') {
      // 顺序要紧：resetState 会清掉 resetAt，所以时间戳必须在它之后写。
      resetState()
      resetAt = record.at
      return
    }
    // shadow 候选只是旁路诊断观测，不是一次闸门观测：不计 total / log.lines，不进任何指标。
    if (record.kind === 'meta-shadow' || record.kind === 'meta-shadow-v2' ||
        record.kind === 'cite-sem' || record.kind === 'semantic-unavailable') return
    total += 1
    const kind = record.kind
    if (kind === 'inject') {
      injectCount += 1
      for (const sig of record.signals) {
        if (bySignal[sig] !== void 0) bySignal[sig] += 1
      }
      const tag = record.signals.join('+') || '?'
      byTag[tag] = (byTag[tag] ?? 0) + 1
      if (record.session.length > 0) {
        sessions.add(record.session)
        if (looksLikeTestSession(record.session)) testSessions.add(record.session)
      }
      if (Number.isFinite(record.turn)) turns.add(record.session + '#' + record.turn)
      chars += record.chars
      tokens += record.tokens
      const inj = String(record.inj ?? '')
      if (inj.length > 0) {
        const prev = injectInjCounts.get(inj) ?? 0
        injectInjCounts.set(inj, prev + 1)
        // 只按**唯一 inj** 计数。日志被拼接、轮转边界重叠、或测试行复用同一个
        // inj 时，同一行会出现多次：按行累加会让 `reported` 涨得比 `byClass` 快，
        // 面板上「44% 是测量」和下面那排条对不上（实测 ALL 口径 102 vs 95）。
        if (prev === 0) instrumented += 1
      }
      recent.push(record)
      if (recent.length > 40) recent.shift()
      return
    }
    if (kind === 'outcome') {
      outcomeCount += 1
      const cls = reconcileClass(record.cls, record.first)
      const tool = record.first || '(none)'
      const inj = String(record.inj ?? '')
      // 分类计数与 `reported` 必须同源：都按唯一 inj 各记一次。
      // 老日志没有 inj（v0.2 埋点之前）时无从去重，退化成按行计。
      if (inj.length === 0) {
        firstClass[cls] += 1
        firstTool[tool] = (firstTool[tool] ?? 0) + 1
      } else if (!outcomeInjs.has(inj)) {
        outcomeInjs.add(inj)
        firstClass[cls] += 1
        firstTool[tool] = (firstTool[tool] ?? 0) + 1
      }
      // 「已搜」回填：数据源是 outcome 行（注入那一刻还没搜，写在 inject 行上恒 false）。
      // 与 measure 回填同一套配对方式：同 session + turn，取最近的一条注入。
      if (record.searched !== void 0) {
        for (let i = recent.length - 1; i >= 0; i -= 1) {
          const inject = recent[i]
          if (inject.session !== record.session || inject.turn !== record.turn) continue
          // 只认「搜过」：同一 turn 里后来的 outcome 说没搜，不该把已经记上的 true 抹掉。
          if (record.searched === true) inject.searched = true
          // 但「没搜」本身也是观测结果，得跟「没测到」分开：
          // 老日志的 outcome 行没有 searched= 字段，那时该显示「—」而不是「否」。
          inject.searchedKnown = true
          break
        }
      }
      return
    }
    if (kind === 'change') {
      changeCount += 1
      const cls = reconcileClass(record.cls, record.tool)
      const inj = String(record.inj ?? '')
      // 与 outcome 同一条纪律：唯一 inj 各记一次，分类桶与 `turned` 同步涨。
      // steps=0 一定来自旧埋点（新版按工具调用序号算，最小是 1）。
      // 把它算进中位数会把「没测到」当成「0 步就到了」，中位恒 0 看着像仪表坏了。
      const usableSteps = record.steps >= 1
      if (inj.length === 0) {
        turnedClass[cls] += 1
        if (usableSteps) stepsToTurn.push(record.steps)
      } else if (!changeInjs.has(inj)) {
        changeInjs.add(inj)
        turnedClass[cls] += 1
        if (usableSteps) stepsToTurn.push(record.steps)
      }
      return
    }
    if (kind === 'measure') {
      if (record.callId) measuredCalls.add(record.callId)
      measureTotal += 1
      if (record.ok) measureOk += 1
      measureCleared += record.cleared
      const ruleKey = record.rule || 'unknown'
      measureByRule[ruleKey] = (measureByRule[ruleKey] || 0) + 1
      const confKey = record.confidence || 'unknown'
      measureByConfidence[confKey] = (measureByConfidence[confKey] || 0) + 1
      // 回填注入行的「测量」格。
      //
      // 那格是注入那一刻的快照（inject 行里的 `measured=`），而测量总是发生在
      // 注入之后 —— 不回填的话，表格永远显示 `—`，看上去像「提醒了却没有任何
      // 测量」，正是 2026-12-02 13:17 那一行的样子。measure 行没有 `inj` 字段
      // （只有 session/turn/tool/ok/exit/cleared），只能按 session + turn 配对；
      // 同 turn 多条注入时取最靠近测量的那一条。ok 优先：先失败后成功的两轮测量
      // 不该把已经记上的成功盖回 fail。
      // 新日志有 inj 时只认精确目标；老日志保留 session+turn 的最近注入回填。
      // 有 inj 却找不到目标（日志轮转）时宁可不回填，也不能挂到同 turn 别人头上。
      for (let i = recent.length - 1; i >= 0; i -= 1) {
        const inject = recent[i]
        if (record.inj) {
          if (inject.inj !== record.inj) continue
        } else if (inject.session !== record.session || inject.turn !== record.turn) continue
        const existing = String(inject.measured ?? '')
        if (!(existing.includes(':ok') && record.ok !== true)) {
          inject.measured = `yes:${record.tool}:${record.ok ? 'ok' : 'fail'}`
        }
        break
      }
      return
    }
    if (kind === 'execution') {
      if (record.status === 'confirmed' && record.callId) confirmedCalls.add(record.callId)
      // execution 是事实流；confirmed 的回路计数仍只由 measure 产生，避免双计。
      if (record.status === 'candidate') measureCandidate += 1
      if (record.status === 'unknown') executionUnknown += 1
      // `obtained`：交回了新事实但证明不了正确性（`--fix` 改了文件、探针只打印、
      // 模型在 description 里自称在测）。它**不进** measures.total（那格是「回路」），
      // 单独计数 —— 否则「跑了 12 次 --fix」会在面板上显示成「12 次验证」，
      // 而这恰恰是本插件要指出的那种假回路。
      if (record.status === 'obtained') measureObtained += 1
      // 候选只作可见性提示，不写 measured=yes，也绝不进入 settleMeasure。
      if (record.inj && (record.status === 'candidate' || record.status === 'unknown')) {
        const inject = [...recent].reverse().find((item) => item.inj === record.inj)
        if (inject && String(inject.measured ?? 'no') === 'no') {
          inject.executionPending = `${record.status}:${record.tool}`
        }
      }
      return
    }
    if (kind === 'watch') {
      watchWrites += record.writes
      watchSteps += 1
      return
    }
    if (kind === 'watch-degraded') {
      watchDegraded += 1
      // 只记第一条原因：同一个原因重复 100 次不提供新信息，混着两条才要看。
      if (watchDegradedReason.length === 0) watchDegradedReason = record.reason
      return
    }
    if (kind === 'watch-abort') {
      watchAborts += 1
      return
    }
    if (kind === 'watch-removed') {
      watchRemovedSteps += 1
      watchRemovedPaths += record.removed
      return
    }
    if (kind === 'watch-slow') {
      watchSlows += 1
      if (record.elapsed > watchSlowMax) watchSlowMax = record.elapsed
      return
    }
    if (kind === 'watch-gap') {
      watchGapRuns += 1
      watchGapKept += record.kept
      watchGapSkipped += record.skipped
      return
    }
    if (kind === 'cite') {
      const inj = String(record.inj ?? '')
      // 同一个 inj 只认第一次判定：后面再说话不代表「读到这条注入的第一反应」。
      if (inj.length > 0 && citeByInj.has(inj)) return
      if (inj.length > 0) citeByInj.set(inj, record.quoted)
      citeJudged += 1
      if (record.quoted) citeQuoted += 1
      citeHits += record.hits
      citeGrams += record.grams
      // 回填到表格那一行：面板要能逐条看「这一条注入，模型引用了吗」。
      for (let i = recent.length - 1; i >= 0; i -= 1) {
        if (recent[i].inj !== inj) continue
        recent[i].cited = record.quoted
        break
      }
      return
    }
    if (kind === 'self') {
      const inj = String(record.inj ?? '')
      // 同一条注入只认第一次判定。index.js 那边已经只写一行，这里再挡一次
      // 是为了日志拼接 / 轮转重叠 —— 重复行会让误报率的分母涨得比注入数快。
      if (inj.length > 0 && selfByInj.has(inj)) return
      const verdict = String(record.verdict ?? '')
      if (!(verdict in selfVerdict)) return
      if (inj.length > 0) selfByInj.set(inj, verdict)
      selfVerdict[verdict] += 1
      selfJudged += 1
      if (record.tries > selfTriesMax) selfTriesMax = record.tries
      if (verdict === 'false') {
        // 误报按信号分组：如果某一条信号（比如 A 盲改）几乎总是被判误报，
        // 那问题在那条信号的判据，不在模型的配合度。
        const tag = String(record.after ?? '') || '?'
        selfFalseByTag[tag] = (selfFalseByTag[tag] ?? 0) + 1
      }
      // 理由样本：只留误报与部分属实 —— 「属实」的 note 一般只是复述观察，
      // 看完整个面板也学不到新东西。留最新 12 条够看出规律。
      if (verdict === 'false' || verdict === 'partial') {
        const note = String(record.note ?? '')
        if (note.length > 0) {
          selfNoteSamples.push({ inj, after: String(record.after ?? ''), verdict, note })
          if (selfNoteSamples.length > 12) selfNoteSamples.shift()
        }
      }
      // 回填表格那一行：面板要能逐条看「这一条注入，模型怎么判的」。
      for (let i = recent.length - 1; i >= 0; i -= 1) {
        if (recent[i].inj !== inj) continue
        recent[i].selfVerdict = verdict
        break
      }
      return
    }

    if (kind === 'arm') {
      armCount += 1
      return
    }
    if (kind === 'apply') {
      applyCount += 1
      lastApply = record
      // 新的世代开始：之前那些失败属于上一代，不再代表「现在」。
      current.disabled = 0
      current.skillFailed = 0
      current.panelFailed = 0
      current.since = record.at
      current.pid = record.pid
      current.markers += 1
      return
    }
    if (kind === 'skill') {
      skillCount += 1
      skillPath = record.path
      return
    }
    if (kind === 'disabled') {
      disabled += 1
      // `disabled by config` 之后 apply 不会再写（index.js 里直接 return），
      // 所以它本身就是一次世代分界：这一代的状态就是「关着」。不认这一点的话，
      // 一个真的被关掉的插件会因为「没有 apply 行」被判成「无从判断」。
      current.disabled = 1
      current.skillFailed = 0
      current.panelFailed = 0
      current.since = record.at
      current.markers += 1
      return
    }
    if (kind === 'skill-failed') {
      skillFailed += 1
      current.skillFailed += 1
      return
    }
    if (kind === 'panel-failed') {
      panelFailed += 1
      current.panelFailed += 1
      return
    }
    if (kind === 'suppress') {
      suppressed += 1
      return
    }
    if (kind === 'futile') {
      futileCount += 1
      const key = record.session || '(none)'
      futileBySession[key] = (futileBySession[key] ?? 0) + 1
      lastFutileCount = record.count
    }
  }

  /**
   * 两个集合的交集大小，但**只数真正存在的注入**。
   *
   * `injectInjCounts` 的键是日志里出现过的 inj；`outcomeInjs` 的键是收到过 outcome 的 inj。
   * 正常日志里后者是前者的子集，取 min 就够；但老日志片段可能只剩后半段（有 outcome
   * 没有 inject），那时 `outcomeInjs` 会多出来 —— 取交集，而不是直接数 size。
   */
  const countOverlap = (seen, known) => {
    let n = 0
    for (const inj of seen) if (known.has(inj)) n += 1
    return n
  }

  /** 取结果。可重复调用；返回体每次都是新对象，调用方改了不影响累加器。 */
  const finish = (options = {}) => {
    // 埋点世代：v0.2 之前没有 `inj=`，也就一定没有 `change` / `measure` 行。
    // 这类老日志里「0 次转向」是**没测**，不是「测了没有」——两者必须分开，
    // 否则面板会把「指标还没上线」算成「模型一次都没转向」，那就是凭空编数据。
    // 注意 `parseLine` 把缺失的 inj 补成空串（不是 undefined），判据要按长度判。
    //
    // 一次注入可以产出**多条** outcome / change 行（窗口里每一步都能结算一次），
    // 所以必须按 `inj=` 关联到注入上，不能直接数行数：数行数会让转向率超过 100%、
    // 让 silent 变成负数（第五轮缺陷 S4，实测 rate 到过 300%、silent 到过 -2）。
    // 老日志没有 inj → 无从关联，退化成「行数与注入数取小」，仍然保证 0 ≤ reported ≤ total。
    //
    // **reported / turned 一律在收尾时按集合求交，不做增量累加。**
    // 增量累加要求「注入行永远排在 outcome / change 行之前」，而日志轮转、
    // 片段拼接、测试行复用都会打破这个顺序：那时 reported 会在还没见到
    // 注入行的时候就 +1，最终 `reported > total`、`silent` 变负。
    // 实测（把 outcome 行挪到 inject 行之前）：旧写法 total=1 / reported=2 / silent=-1。
    // 集合求交天然满足 0 ≤ reported ≤ total，且不需要知道行的先后。
    const reportedNow =
      instrumented > 0
        ? countOverlap(outcomeInjs, injectInjCounts)
        : Math.min(outcomeCount, injectCount)
    const turnedNow =
      instrumented > 0
        ? countOverlap(changeInjs, injectInjCounts)
        : Math.min(changeCount, injectCount)
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      log: {
        file: String(options.logFile ?? ''),
        exists: options.exists === true,
        bytes: Number(options.bytes) || 0,
        lines: total,
        // 重置边界（0.4.5 · 仅本地开发）。`count` 是这份日志里发生过几次重置，
        // `at` 是最后一次的时间，`discarded` 是被排除在 `lines` 之外的行数。
        // 面板必须把 discarded 说出来：否则「上面 3 次触发」与日志里 900 行 inject
        // 对不上，读的人会以为面板漏读了，而不是「被重置了」。
        reset: { count: resetCount, at: resetAt, discarded: resetDiscarded },
        // 轮转（缺陷 I · 0.4.6）。`count` 是本进程读到过几次主文件被换掉；
        // `archives` 是最近一次轮转时补读回来的归档序号，`replayedLines` 是补读成功的份数。
        // 面板必须说出来：补读之前每次轮转都把统计清零而不吭声，看起来像插件坏了。
        rotation: {
          count: rotationCount,
          at: options.rotation?.at ?? null,
          archives: options.rotation?.archives ?? [],
          replayed: options.rotation?.replayedLines ?? 0,
          // 压缩底账的字节数（被丢弃归档的浓缩，0 = 还没有归档被丢弃过）。
          baselineBytes: options.rotation?.baselineBytes ?? 0,
          // `backfilled` = 本次进程首次读日志时补读回来的归档份数（缺陷 K）。
          // 与 `count`（轮转次数）分开：进程重启不是轮转，但两者都会让「只读主文件」
          // 的统计看起来像「插件从来没工作过」。
          backfilled: options.rotation?.backfilled ?? 0
        },
        disabled,
        skillFailed,
        panelFailed,
        suppressed,
        arms: armCount,
        // L1 观测面：`writes` 是去重后的净增累计，`steps` 是报出净增的步数，
        // `degraded` / `degradedReason` 说明「此刻还能不能看见」。
        // 三者放在一起才能区分「没改动」「被去重吃掉」「扫描已经瞎了」。
        watch: {
          writes: watchWrites,
          steps: watchSteps,
          // `blindSteps` = 扫描真的跑过、但结果被预算砍断丢弃的步数（0.4.6 缺陷 D）。
          // 它必须与 steps 并列出现在面板上：只报「17 步里看见 17 次」而不报
          // 「另有 131 步什么都没看见」，读的人会把一次只剩 11% 可见性的会话
          // 读成「一切正常」。真机现场就是这个形态（148 步 / 131 abort）。
          blindSteps: watchAborts,
          degraded: watchDegraded,
          degradedReason: watchDegradedReason,
          // 时间性失明：这一步没看见、下一步会重试。与 degraded 分开，
          // 因为「偶发慢盘」和「此后一直瞎」是两件事。
          aborts: watchAborts,
          // 超预算但结果完整、照常采用（未定性，不降级）。与 aborts 分开：
          // aborts 是「这一步没看见」，slow 是「看见了，只是慢」。
          slows: watchSlows,
          slowMax: watchSlowMax,
          // turn 间隙的收成：runs 是发生过几次跨 turn 的 diff，
          // kept 是被它抓住的「intent 看不见」的写入（heredoc / sed -i），
          // skipped 是上个 turn 已记账、为避免双计而跳过的路径。
          // kept 长期为 0 说明基线没跨 turn 保留 —— 那正是 0.4.0 丢窗口的形态。
          gapRuns: watchGapRuns,
          gapKept: watchGapKept,
          gapSkipped: watchGapSkipped,
          // 删除：`removed` 是去重后的净删除累计，`removedSteps` 是报出删除的步数。
          // 这两个数**不进** writes/blind —— 删除不计盲改，只是可见性证据。
          removed: watchRemovedPaths,
          removedSteps: watchRemovedSteps
        },
        skills: skillCount,
        // 命中的会话名（不是条数）：面板据此提示「这批数据里有测试夹具」。
        // 只标记不剔除 —— 剔除会让总数与历史数字对不上，比污染更难解释。
        testSessions: [...testSessions],
        skillPath,
        // 「现在这一代怎么样」——横幅只看这一段。全量在上面，供事后查历史。
        // markers=0 表示日志里没有任何世代分界（既没有 apply 也没有 disabled），
        // 说明读到的是残缺片段；此时失败仍然照实计入，只是面板没法说「这是哪一次加载之后」。
        current: {
          disabled: current.disabled,
          skillFailed: current.skillFailed,
          panelFailed: current.panelFailed,
          since: current.since,
          pid: current.pid,
          markers: current.markers
        }
      },
      thresholds: lastApply !== null && lastApply.thresholds.A > 0
        ? lastApply.thresholds
        : fallbackThresholds(options.thresholds),
      // 没有 apply 行（日志被截断、或这一代还没写 apply）时，回退到**配置对象本身**。
      // 调用方 registerPanel 传的是整个 cfg（键名是 repeatEditThreshold / maxInjectsPerTurn /
      // changedWindow），过去这里只认 A/B/C 与 budget/window，于是面板恒显示 0 ——
      // 阈值条全空、预算 0（第五轮缺陷 S3）。
      budget: lastApply?.budget ?? (Number(options.budget ?? options.maxInjectsPerTurn ?? options.thresholds?.maxInjectsPerTurn) || 0),
      window: lastApply?.window ?? (Number(options.window ?? options.changedWindow ?? options.thresholds?.changedWindow) || 0),
      // v0.3 的档位。`family` / `meta` 在日志里是复合字段（`4/3`、`2/1`），
      // 面板原样透出，展示层再拆——这里不做二次解析，免得两处逻辑漂移。
      // 老日志没有这些键 → 空串 / 0，展示层据此显示「未知」。
      advanced: {
        family: lastApply?.family ?? '',
        oscillation: lastApply?.oscillation ?? 0,
        patchChain: lastApply?.patchChain ?? 0,
        meta: lastApply?.meta ?? ''
      },
      // futile：窗口内没等到转向的注入条数。这是「提醒是否白说」的硬计数，
      // 与 turned 的分母不同——turned 数的是转向率，futile 数的是被窗口判死的次数。
      // 它只是指标，不再驱动 M（M 改看同一条回路上的行为轨迹）。
      futile: {
        total: futileCount,
        bySession: { ...futileBySession },
        lastCount: lastFutileCount
      },
      applied: { count: applyCount, lastAt: lastApply ? lastApply.at : '', pid: lastApply ? lastApply.pid : 0 },
      injects: {
        total: injectCount,
        sessions: sessions.size,
        turns: turns.size,
        chars,
        // 注入本身的开销是实测（chars → token 折算），保留；
        // 「省掉多少」不折算——那需要假设「模型本来会失败」，面板不编这个数。
        tokens,
        bySignal: { ...bySignal },
        byTag: { ...byTag }
      },
      // 提示后模型第一个动作是什么。字段名描述行为，不暗示因果。
      firstAction: {
        reported: reportedNow,
        silent: injectCount - reportedNow,
        byClass: { ...firstClass },
        byTool: { ...firstTool }
      },
      // 窗口内有没有真的转去取得新事实，几 step 之后转的。
      // observed 是分母：只算**埋点上线后**的注入。老日志里 observed=0，
      // 面板该说「还没开始记」而不是「0% 转向」。
      turned: {
        observed: instrumented,
        total: turnedNow,
        rate: instrumented > 0 ? turnedNow / instrumented : null,
        byClass: { ...turnedClass },
        medianSteps: median(stepsToTurn)
      },
      // 测量是「有没有回路」的硬证据：与动作分类无关，直接数。
      measures: {
        total: measureTotal,
        ok: measureOk,
        failed: measureTotal - measureOk,
        cleared: measureCleared,
        candidate: measureCandidate,
        // 取得事实但不算验证（`--fix` / 探针只打印 / 自述在测）。与 total 分开：
        // total 是「回路」，这一格是「看着像回路但不是」。
        obtained: measureObtained,
        unknown: executionUnknown,
        // 分桶按条数降序：面板只需要「最常见的判据是什么、有没有 low」。
        byRule: Object.entries(measureByRule).sort((a, b) => b[1] - a[1]).map(([rule, count]) => ({ rule, count })),
        byConfidence: Object.entries(measureByConfidence)
          .sort((a, b) => b[1] - a[1])
          .map(([confidence, count]) => ({ confidence, count }))
      },
      // 只检查新账本行；旧日志没有 execution/callId，不产生伪异常。
      telemetryAnomaly: [...confirmedCalls].filter((id) => !measuredCalls.has(id)).length +
        [...measuredCalls].filter((id) => !confirmedCalls.has(id)).length,
      // 「模型读到了那条观察吗」——面板里唯一带因果含义的读数。
      //
      // 与 firstAction 的区别必须写在字段名上：
      //   · firstAction 说「注入之后第一个动作是什么」，那是**行为**，
      //     它无法区分「因为提示所以去测量」与「本来就要测量」（实测 p = 1.000）；
      //   · citation 说「模型自己的话里有没有复现那条具体观察」，那是**接受**。
      // 所以两者都要有，且不能互相替代。judged=0 表示还没有可判定的样本
      // （老日志 / 还没到第一条助手消息），面板该说「还没开始记」而不是「0%」。
      citation: {
        judged: citeJudged,
        quoted: citeQuoted,
        rate: citeJudged > 0 ? citeQuoted / citeJudged : null,
        // 平均命中比例：命中的独有 gram 数 / 该条注入的独有 gram 总数。
        // 比 rate 更细 —— 引用得多不多，而不是只分「引用/没引用」。
        hits: citeHits,
        grams: citeGrams,
        ratio: citeGrams > 0 ? citeHits / citeGrams : null
      },
      // 模型自己说「这条提醒说对了没有」（0.4.5 · 仅本地开发）。
      //
      // 这是面板上**唯一**能算误报率的读数。与 citation 的分工：
      //   · citation 由机器判（有没有复述观察）→ 判「没引用」时无法区分
      //     「没读到」与「读到了但用自己的话说了」，所以它不能算误报；
      //   · selfReport 是模型自己写的判定 → 只有它能说「这条提醒本身错了」。
      // judged 含 none（模型压根没回自述），三类分开计，绝不合并 ——
      // 把 none 混进 true 会把误报率稀释成看起来很好的数字。
      selfReport: {
        judged: selfJudged,
        true: selfVerdict.true,
        partial: selfVerdict.partial,
        false: selfVerdict.false,
        none: selfVerdict.none,
        // 误报率的分母是「回了判定的条数」，不是注入总数：
        // 沉默不是「提醒对了」，把它算进分母会让误报率系统性偏低。
        decided: selfVerdict.true + selfVerdict.partial + selfVerdict.false,
        falseRate:
          selfVerdict.true + selfVerdict.partial + selfVerdict.false > 0
            ? selfVerdict.false / (selfVerdict.true + selfVerdict.partial + selfVerdict.false)
            : null,
        // 最坏情况下的重试次数：2 表示这条注入用满了两次机会才判 none。
        triesMax: selfTriesMax,
        falseByTag: Object.entries(selfFalseByTag)
          .sort((a, b) => b[1] - a[1])
          .map(([tag, count]) => ({ tag, count })),
        samples: selfNoteSamples.map((s) => ({
          inj: s.inj,
          after: s.after,
          verdict: s.verdict,
          note: s.note
        }))
      },
      estimate: {
        injectionTokens: tokens
      },
      recent: recent.map((inject) => ({
        at: inject.at,
        session: inject.session,
        turn: inject.turn,
        step: inject.step,
        inj: inject.inj,
        tag: inject.signals.join('+'),
        chars: inject.chars,
        worstEdits: inject.worstEdits,
        worstStreak: inject.worstStreak || 0,
        blind: inject.blind || 0,
        worstErrors: inject.worstErrors,
        searched: inject.searched === true ? true : inject.searchedKnown === true ? false : null,
        // 三态：true=引用了那条观察 / false=说话了但没引用 / null=还没有可判定的
        // 助手消息。**必须与 false 分开** —— 「还没开口」被记成「没引用」会把
        // 引用率凭空压低，而那正是这个读数唯一要守住的东西。
        cited: inject.cited === true ? true : inject.cited === false ? false : null,
        // 模型自述判定（0.4.5 · 仅本地开发）：'true'|'partial'|'false'|'none'|null
        // null = 这条注入还没等到自述（或还在等第二次机会）。
        selfVerdict: inject.selfVerdict ?? null,
        measured: inject.measured,
        sample: inject.sample
      }))
    }
  }

  return { push, finish }
}

/**
 * 一次性把记录数组算成面板数据。测试与老调用方走这条。
 *
 * 重置语义不在这里做，而在 `push` 里做：`readAggregate()` 是增量喂的，
 * 它永远看不到「文件开头到 reset 行」那一段，所以边界只能在记录流里判。
 * 两处各判一次会让全量与增量的口径分叉 —— 而它们读的是同一个文件。
 */
export function aggregate(records, options = {}) {
  const acc = createAggregator()
  for (const record of records) acc.push(record)
  return acc.finish(options)
}

/**
 * 读端增量缓存（P1-10）。
 *
 * 面板是每次 HTTP 请求都重算一遍的：日志长到 2 MB 时，全量 readFileSync + parseLog
 * 就是每请求 100 ms 级的同步阻塞，而 webServer 是单线程 —— 面板开着的时候闸门也在
 * 这条线程上。所以这里两头都省：**只解析新增的字节**，并且把解析结果直接喂进常驻的
 * 累加器，每请求 O(新增) 而不是 O(全文)。
 *
 * 失效判据（任一命中就整份重读）：换了文件、换了 inode / 创建时间（说明被轮转走了）、
 * 文件变小（被截断）、mtime 回退（时钟乱序）。tail 存的是**未完结的最后一行**的原始
 * 字节，不是字符串 —— 切在多字节字符中间时先解码会造出替换字符，那一行就废了。
 *
 * 常驻的是累加器而不是记录数组：记录数组只增不减（唯一清空点是 resetCache），
 * 64 MiB 日志约 70 万条、实测每条约 233 字节 ≈ 156 MB 常驻，只有重启才释放。
 * 累加器只保留计数与最近 40 条，内存与日志长度无关。
 */
let logCache = { file: '', ino: 0, birthtimeMs: 0, size: 0, mtimeMs: 0, tail: Buffer.alloc(0), acc: createAggregator(), rotation: null }

// 轮转次数只随进程增长（不随日志重置清零）：它的意思是「这个面板读过几次轮转」，
// 不是「日志里有几次重置」——后者由 reset 行自己表达。
let rotationCount = 0

/** 读 [from, to) 字节。文件读不到时返回 null —— 调用方据此「下一轮再试」而不是抛。 */
function readRangeSync(logFile, from, to) {
  const length = to - from
  if (length <= 0) return Buffer.alloc(0)
  let fd = -1
  try {
    fd = openSync(logFile, 'r')
    const buffer = Buffer.allocUnsafe(length)
    let read = 0
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, from + read)
      if (n <= 0) break
      read += n
    }
    return buffer.subarray(0, read)
  } catch {
    // 典型的真实窗口：statSync 与 openSync 之间正好轮转（rotateLog 是 rename 不是
    // truncate），文件在这一瞬间被改名走。这不是错误状态，只是这一轮没读到东西。
    return null
  } finally {
    if (fd >= 0) {
      try { closeSync(fd) } catch {}
    }
  }
}

/**
 * 把一段新字节并进累加器，只把**完整的行**交给 parseLog，剩下的留在 tail 里等下一轮。
 * 返回 false 表示这一轮没读到（文件不在了），缓存进度不推进。
 */
function absorb(logFile, from, to) {
  const chunk = readRangeSync(logFile, from, to)
  if (chunk === null) return false
  const buffer = logCache.tail.length === 0 ? chunk : Buffer.concat([logCache.tail, chunk])
  // 切分必须在字节层做（找 0x0A），不能先解码成字符串再回算字节偏移：
  // 非法 UTF-8 字节解码成 U+FFFD（UTF-8 占 3 字节）后，byteLength(head) 会比真实字节
  // 位置偏大，tail 里下一条未写完日志的前几个字节就被吃掉，补齐后整条漏解析（PANEL-1）。
  const cut = buffer.lastIndexOf(0x0a)
  if (cut < 0) {
    // 一整段里连一个换行都没有：全都还不完整，留到下一轮。
    logCache.tail = buffer
    return true
  }
  const head = buffer.subarray(0, cut + 1)
  logCache.tail = buffer.subarray(cut + 1)
  for (const record of parseLog(head)) logCache.acc.push(record)
  return true
}

function resetCache(logFile) {
  logCache = { file: logFile, ino: 0, birthtimeMs: 0, size: 0, mtimeMs: 0, tail: Buffer.alloc(0), acc: createAggregator(), rotation: null }
}

/**
 * 轮转时把归档补读回来（缺陷 I，0.4.6 修复）。
 *
 * 原行为：主文件一换就 `resetCache` + 只读新主文件，`<log>.1` 直接丢掉。
 * 于是每 2 MiB 一次轮转，面板上的「注入总数 / 引用率 / 自述判定 / 观测面步数」
 * 全部归零重来 —— 而面板没有任何一句提示「这里刚清过」。用户看到的是
 * 「插件突然不工作了」，实际是历史被扔了。真机日志 2,032,557 B 恰好压在
 * `logMaxBytes` 默认 2 MiB 的边上，这不是理论边界。
 *
 * 读法：从最老的归档（`.{keep}`）读到最新（`.1`），再读主文件 —— 累加器按
 * 时间顺序喂进去，计数才对得上。归档边界处的半行直接丢弃（rotateLog 是 rename，
 * 主文件在轮转时总是完整的行尾，真出现半行说明是异常，不该混进下一份文件）。
 *
 * 只在这一轮判成 rotated 时跑一次，稳态请求仍然只读新增字节。
 */
function replayArchives(logFile, keep) {
  const archives = []
  const n = Math.max(0, Math.min(20, Number(keep) || 0))
  for (let index = n; index >= 1; index -= 1) {
    const path = `${logFile}.${index}`
    let size = 0
    try {
      size = statSync(path).size
    } catch {
      continue
    }
    if (size <= 0) continue
    logCache.tail = Buffer.alloc(0)
    if (absorb(path, 0, size)) archives.push(index)
    logCache.tail = Buffer.alloc(0)
  }
  return archives
}

/**
 * 重放 `<log>.baseline` —— 被轮转丢弃的最老归档在丢弃前压缩成的计数底账。
 *
 * 它不受 logKeep 限制：写端每丢一份归档就把它的紧凑记录追加到这里，
 * 所以「读到多少份归档」不再是计数的有效期。只有用户的 reset 能清零。
 * 返回本次喂进去的字节数（0 = 没有 baseline 或读不到）。
 */
function replayBaseline(logFile) {
  const path = `${logFile}.baseline`
  let size = 0
  try {
    size = statSync(path).size
  } catch {
    return 0
  }
  if (size <= 0) return 0
  logCache.tail = Buffer.alloc(0)
  const ok = absorb(path, 0, size)
  logCache.tail = Buffer.alloc(0)
  return ok ? size : 0
}

/** 读日志文件；不存在就当空，不抛。 */
export function readAggregate(logFile, extra = {}) {
  const thresholds = extra.thresholds
  if (typeof logFile !== 'string' || logFile.trim().length === 0) {
    resetCache('')
    return aggregate([], { logFile: '', exists: false, thresholds })
  }
  let stats = null
  try {
    stats = statSync(logFile)
  } catch {
    resetCache(logFile)
    return aggregate([], { logFile, exists: false, bytes: 0, thresholds })
  }
  const previousFile = logCache.file
  const rotated =
    logCache.file !== logFile ||
    logCache.ino !== stats.ino ||
    logCache.birthtimeMs !== stats.birthtimeMs ||
    stats.size < logCache.size ||
    stats.mtimeMs < logCache.mtimeMs
  if (rotated) {
    // 同一路径换了一份文件才算「轮转」；首次读（previousFile 是别的路径或空）
    // 只是初始化，不该在面板上记一次「日志被轮转过」。
    const turnover = previousFile === logFile
    // 但**归档在首次读时也必须补**（0.4.6 缺陷 K）。0.4.6 的第一版只在 turnover
    // 时补读，于是进程重启后的第一次请求只读到当前主文件：真机现场主文件 242 行、
    // `.1` 2 MiB（唯一的 `apply` 行与全部历史注入都在里面）、`.2` 2 MiB ——
    // 面板重启后直接显示「2 次测量 / 0 次注入 / 档位未知」，而 `rotation.count`
    // 是 0，页面连一句「可能被轮转过」都不会说。这不是边缘情况：日志 2 MiB 一天
    // 就转一次，插件热重载比重启更频繁，所以「首次读」是**最常见**的读法。
    const firstRead = !turnover
    resetCache(logFile)
    // 先重放压缩底账，再是现存的归档，最后主文件 —— 时间顺序不能反。
    // 底账是被丢弃归档的浓缩，读它不受 logKeep 限制，计数不随轮转清零。
    const baselineBytes = replayBaseline(logFile)
    const keep = Number(extra.logKeep ?? extra.thresholds?.logKeep ?? 0)
    const archives = replayArchives(logFile, keep)
    logCache.baselineBytes = baselineBytes
    // 读失败就不推进 ino / size：下一轮还会判成 rotated 再整份重读，自愈。
    // 过去这里不判返回值，openSync 的 ENOENT 会一路穿到 HTTP handler，
    // 面板直接变 500 错误页 —— 一次正常轮转就把面板打成「坏了」。
    if (absorb(logFile, 0, stats.size)) {
      logCache.ino = stats.ino
      logCache.birthtimeMs = stats.birthtimeMs
      logCache.size = stats.size
      logCache.mtimeMs = stats.mtimeMs
    }
    if (turnover) {
      rotationCount += 1
      logCache.rotation = {
        count: rotationCount,
        at: new Date().toISOString(),
        archives,
        replayedLines: archives.length,
        backfilled: 0,
        baselineBytes
      }
    } else if (firstRead && (archives.length > 0 || baselineBytes > 0)) {
      // 首次读补到了归档：这不是「轮转过」，但面板必须说清「上面这些数字包含
      // 补读回来的归档」，否则读者会以为主文件里只有这么点记录。
      logCache.rotation = {
        count: 0,
        at: new Date().toISOString(),
        archives,
        replayedLines: archives.length,
        backfilled: archives.length,
        baselineBytes
      }
    } else {
      logCache.rotation = null
    }
  } else if (stats.size > logCache.size) {
    if (absorb(logFile, logCache.size, stats.size)) {
      logCache.size = stats.size
      logCache.mtimeMs = stats.mtimeMs
    }
  } else {
    logCache.mtimeMs = stats.mtimeMs
  }
  // bytes 保持「文件总字节数」语义（面板和测试都按它判断「日志多大了」），
  // 与「这一轮解析了多少」是两件事。
  return logCache.acc.finish({ logFile, exists: true, bytes: stats.size, thresholds, rotation: logCache.rotation })
}

/**
 * 面板路由的准入闸 —— 每个请求都要先过这一关。
 *
 * 为什么必须有：`webServer.register({ kind: 'prefix' })` 只负责**路由**，不负责**鉴权**。
 * 宿主把鉴权做在 `connection` 服务上（`dsh-client-connection`），由每个自己注册路由的插件
 * 主动调用 `requestRejection(req)` —— `dsh-host-open-in-app` 与 `dsh-experimental-inspector`
 * 都是这么做的。少了这一步，`/better-debug` 就成了整条 web 面上唯一不需要凭证的路径：
 * 实测本机 `dsh web` 被 `@linxin666/dsh-remote-web-ui` 通过 relay 暴露到公网后，
 * `https://<instance>.dsh-market.com/` 是 401，而同主机的 `/better-debug/api` 是 200 ——
 * 返回的是真实会话 id、报错样本与日志绝对路径。
 *
 * 闸的判据完全交给宿主，本函数不自己判断：
 *   - 403：Host/Origin 不是本机（防 DNS rebinding 与跨站读）
 *   - 401：没有有效 cookie（浏览器没走过 dsh web 的 launch token 兑换）
 *   - 0  ：放行
 *
 * 宿主没有 `connection` 服务时（headless profile、单元测试的假 ctx）返回恒放行的闸：
 * 那种部署里 webServer 只监听回环地址，且没有浏览器鉴权层可依，
 * 强加一层自己的鉴权只会把面板关掉而不增加任何安全性。
 * @param ctx - 插件上下文（只读 `ctx.get('connection')`，不进 inject 依赖）
 * @returns 判定函数：请求 → 拒绝码（0 表示放行）
 */
export function createRequestGate(ctx) {
  // 服务在**每次请求时**才查，不在注册时查一次就缓存：cordis 的服务就绪顺序不保证，
  // 面板挂在 webServer 上时 connection 可能还没起来。注册时取一次会永久拿到 undefined，
  // 闸就静默退化成恒放行 —— 这种失效没有任何信号，比不做还危险。
  const lookup = typeof ctx?.get === 'function' ? () => ctx.get('connection') : () => void 0
  return (req) => {
    const connection = lookup()
    if (connection === void 0 || typeof connection.requestRejection !== 'function') return 0
    const rejection = connection.requestRejection(req)
    return typeof rejection === 'number' ? rejection : 0
  }
}

/**
 * 把 `/better-debug` 前缀挂到 webServer 上。
 *
 * 读为主：`/api` 与 `/` 都不改变插件行为。
 * 写接口只有两个，且都经过同一个准入闸 `gate`：
 *   · `POST /reset`：只往日志**追加一行** `reset`（不截断、不删行、不改判据）；
 *   · `/better-debug/semantic`：GET 读语义只读观测状态，POST（仅收布尔 `enabled`）切换当前进程
 *     的本地句向量观测 worker（开启加载模型、关闭即释放内存）。它只影响 `sem=` / `cite-sem` 观测日志，
 *     **不改任何闸门判据与计数**；不写配置文件，重载后回到配置 `semanticEnabled`（默认 `false`）。
 */
export function registerPanel(ctx, getConfig, hooks = {}) {
  // 摘掉上一代留下的路由（热重载时 webServer 的路由表是跨代共享的）。
  // 两条路都走一遍：优先用上一代记下的 disposer；若上一代是没记 disposer 的旧版本，
  // 直接从路由表里删掉同 key 的那条（`prefixes` 是 Map<path, route>）。
  const previous = globalThis[PANEL_SLOT]
  if (typeof previous === 'function') {
    try { previous() } catch {}
  }
  globalThis[PANEL_SLOT] = void 0
  const table = ctx.webServer?.prefixes
  if (table instanceof Map && table.has('/better-debug')) table.delete('/better-debug')

  let dispose
  // 准入闸与路由同寿：`connection` 服务在热重载期间不会换实例，闸只读它一个方法。
  const gate = createRequestGate(ctx)
  const handler = async (req, res) => {
    // 鉴权必须先于一切路由分支：面板返回的 JSON 里有会话 id 与报错样本，
    // 一旦被公网 relay 直接读到，等于把本机调试日志匿名公开（实测过）。
    // 拒绝时不带 CSP —— 响应体是一行纯文本，没有任何可执行内容。
    const rejection = gate(req)
    if (rejection !== 0) {
      res.writeHead(rejection, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'
      })
      res.end(rejection === 403 ? 'forbidden' : 'authentication required')
      return
    }
    // 面板页是纯静态 + 一条同源 fetch，没有任何外部资源（web/index.html 里
    // 没有 src= / href= / @import / url()，脚本与样式全部内联），所以 CSP 可以收到
    // 最紧的一档：default-src 'none' 把 img/font/frame/form 一次性关掉，只留
    // style/script 的内联（页面本身就是内联的）与 connect-src 'self'（那条 fetch）。
    // nosniff 防宿主或反代把 JSON 嗅探成 HTML —— /better-debug/api 返回的是
    // 用户可控的会话 id 与报错样本，能被当 HTML 执行就是一条现成的 XSS。
    const CSP = [
      "default-src 'none'",
      "style-src 'unsafe-inline'",
      "script-src 'unsafe-inline'",
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'self'"
    ].join('; ')
    const send = (status, type, body) => {
      res.writeHead(status, {
        'content-type': type,
        'cache-control': 'no-store',
        'content-security-policy': CSP,
        'x-content-type-options': 'nosniff'
      })
      res.end(body)
    }
    try {
      const url = new URL(req.url, 'http://localhost')
      const pathname = url.pathname

      if (pathname === '/better-debug' || pathname === '/better-debug/' || pathname === '/better-debug/index.html') {
        send(200, 'text/html; charset=utf-8', readFileSync(join(WEB_ROOT, 'index.html')))
        return
      }

      if (pathname === '/better-debug/api') {
        const cfg = getConfig()
        const stats = readAggregate(cfg.logFile, { thresholds: cfg })
        if (url.searchParams.get('raw') === '1') {
          send(
            200,
            'application/json; charset=utf-8',
            JSON.stringify({ id: 'dsh-better-debug', version: PANEL_API_VERSION }, null, 2)
          )
          return
        }
        send(200, 'application/json; charset=utf-8', JSON.stringify(stats))
        return
      }

      // 重置面板（0.4.5 · 仅本地开发）：**追加一行** `reset`，不截断日志。
      //
      // 语义是「从现在起重新计数」，不是「删掉数据」：旧行全部留在文件里，
      // `grep` 仍能查到，事后验收与误报回算不受影响。截断会让「面板好看」
      // 变成销毁证据 —— 那正是这个插件存在的理由的反面。
      //
      // 只收 POST：GET 能被 <img src> 触发，而 gate 的 403 只挡跨站 Origin，
      // 同站的任何页面（比如别的插件面板）仍能发一个 GET 把计数清零。
      if (pathname === '/better-debug/reset') {
        if (req.method !== 'POST') {
          send(405, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'method-not-allowed' }))
          return
        }
        const cfg = getConfig()
        const logFile = String(cfg.logFile ?? '')
        if (logFile.trim().length === 0) {
          send(409, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'log-disabled' }))
          return
        }
        // 先把请求体读完再回响应：Node 里不读 body 直接 end() 在 keep-alive
        // 连接上会留下未消费的数据，下一次请求可能读到上一半。
        for await (const chunk of req) {
          void chunk
        }
        try {
          appendFileSync(logFile, `${new Date().toISOString()} reset by=panel\n`, 'utf8')
        } catch {
          // 不外泄 error.message：文件系统错误的 message 带日志文件绝对路径。
          send(500, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'internal' }))
          return
        }
        // 立刻把新行并进缓存，响应里的数字就是重置之后的（而不是让页面等 5 秒）。
        const stats = readAggregate(logFile, { thresholds: cfg })
        send(200, 'application/json; charset=utf-8', JSON.stringify(stats))
        return
      }

      if (pathname === '/better-debug/semantic') {
        const cfg = getConfig() || {}
        if (req.method === 'GET') {
          const state = typeof hooks.getSemanticState === 'function'
            ? hooks.getSemanticState()
            : { enabled: cfg.semanticEnabled === true, running: false, installed: null }
          send(200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, ...state }))
          return
        }
        if (req.method !== 'POST') {
          send(405, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'method-not-allowed' }))
          return
        }
        // 先把请求体消费完再回响应（Node keep-alive 下不读 body 直接 end 会污染下一次请求）。
        let raw = ''
        for await (const chunk of req) {
          if (raw.length < 16384) raw += chunk.toString('utf8')
        }
        if (typeof hooks.setSemanticEnabled !== 'function') {
          send(503, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'semantic-unavailable' }))
          return
        }
        let body = null
        try { body = JSON.parse(raw.length > 0 ? raw : '{}') } catch { body = null }
        if (body === null || typeof body !== 'object' || typeof body.enabled !== 'boolean') {
          send(400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'bad-enabled' }))
          return
        }
        try {
          const state = await hooks.setSemanticEnabled(body.enabled)
          send(200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, ...(state || {}) }))
        } catch {
          send(500, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'internal' }))
        }
        return
      }

      send(404, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'not-found' }))
    } catch {
      try {
        send(500, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'internal' }))
      } catch {}
    }
  }

  dispose = ctx.webServer.register({ kind: 'prefix', path: '/better-debug', handler })
  globalThis[PANEL_SLOT] = dispose
  // 交给 cordis 管生命周期：插件卸载/热重载时自动摘路由。
  if (typeof ctx.effect === 'function' && typeof dispose === 'function') {
    ctx.effect(() => dispose, 'better-debug.panel-route')
  }
  return dispose
}

export { WEB_ROOT }
