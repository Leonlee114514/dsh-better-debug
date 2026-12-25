/**
 * 原始执行事实与测量分类。这里不拥有任何闸门状态，也不读取会话正文。
 * 活动调用就是宿主结算器使用的 Map，完成记录只用于本 turn 的审计。
 */

const DONE_LIMIT = 128
// 完成审计只用于回看「跑过什么、结论如何」，不需要驻留整段 stdout / 命令正文。
// 返回值仍给调用方完整 result；放进 completed 的副本把大字符串截到预览长度。
const AUDIT_PREVIEW_CHARS = 512

const PYTHON_FLAG_ARG = new Set(['-u', '-B', '-E', '-s', '-S', '-I', '-P', '-O', '-OO', '-q', '-b', '-d', '-v'])
const PYTHON_VALUE_FLAG = new Set(['-W', '-X'])
const SHELL_NAMES = new Set(['bash', 'sh', 'zsh', 'dash', 'fish', 'ksh'])

function baseName(token) {
  const tail = String(token).replace(/\\/g, '/').split('/').pop() ?? ''
  return tail.replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase()
}

/** 找 shell 命令头里的 heredoc 标记；引号内的 `<<` 只是文本。 */
function heredocOpener(text) {
  let quote = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== '') {
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      let j = i + 2
      const strip = text[j] === '-'
      if (strip) j += 1
      while (text[j] === ' ' || text[j] === '\t') j += 1
      const markQuote = text[j] === '"' || text[j] === "'" ? text[j] : ''
      if (markQuote !== '') j += 1
      const start = j
      if (!/[A-Za-z_]/.test(text[j] ?? '')) continue
      while (/[A-Za-z0-9_]/.test(text[j] ?? '')) j += 1
      if (j === start) continue
      const marker = text.slice(start, j)
      if (markQuote !== '' && text[j] !== markQuote) continue
      return { strip, marker }
    }
  }
  return void 0
}

/** 切出 shell 的简单命令；heredoc 正文跟随其命令头，不被当成下一条命令。 */
function commandSegments(command) {
  const segments = []
  let cur = ''
  let quote = ''
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (quote !== '') {
      cur += ch
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        cur += command[i + 1]
        i += 1
        continue
      }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      cur += ch
      continue
    }
    if (ch === '&' || ch === '|' || ch === ';') {
      if ((ch === '&' || ch === '|') && command[i + 1] === ch) i += 1
      segments.push(cur)
      cur = ''
      continue
    }
    if (ch === '\n') {
      const opener = heredocOpener(cur)
      if (opener !== void 0) {
        let p = i + 1
        let body = ''
        while (p <= command.length) {
          let end = command.indexOf('\n', p)
          if (end < 0) end = command.length
          const line = command.slice(p, end).replace(/\r$/, '')
          body += line
          if (end < command.length) body += '\n'
          p = end < command.length ? end + 1 : end
          const candidate = opener.strip ? line.replace(/^\t+/, '') : line
          if (candidate.trim() === opener.marker) break
          if (end === command.length) break
        }
        cur += '\n' + body
        segments.push(cur)
        cur = ''
        i = p - 1
        continue
      }
      segments.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  segments.push(cur)
  return segments
}

/** 去掉 heredoc 正文看可执行头；引号内的换行保留在外层参数里。 */
function commandHeader(segment) {
  let quote = ''
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]
    if (quote !== '') {
      if (ch === '\\' && quote === '"' && i + 1 < segment.length) { i += 1; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '\n') return segment.slice(0, i)
  }
  return segment
}

function shellWords(text) {
  const words = []
  let cur = ''
  let had = false
  let quote = ''
  const flush = () => {
    if (had) words.push({ text: cur })
    cur = ''
    had = false
  }
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== '') {
      if (ch === quote) { quote = ''; continue }
      if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        const next = text[i + 1]
        if ('"\\$`\n'.includes(next)) { cur += next; i += 1; continue }
      }
      cur += ch
      continue
    }
    if (/\s/.test(ch)) { flush(); continue }
    if (ch === '"' || ch === "'") { quote = ch; had = true; continue }
    cur += ch
    had = true
  }
  flush()
  return words
}

function readHeredoc(segment, opener) {
  const nl = segment.indexOf('\n')
  if (nl < 0) return void 0
  const lines = []
  for (const line of segment.slice(nl + 1).split(/\r?\n/)) {
    const candidate = opener.strip ? line.replace(/^\t+/, '') : line
    if (candidate.trim() === opener.marker) return lines.join('\n') + (lines.length > 0 ? '\n' : '')
    lines.push(candidate)
  }
  return void 0
}

function pythonStdinFromTokens(args, segment) {
  for (let i = 0; i < args.length;) {
    const t = args[i].text
    if (t === '-') {
      const opener = heredocOpener(commandHeader(segment))
      if (opener === void 0) return void 0
      const next = args[i + 1]?.text ?? ''
      if (!next.startsWith('<<') || next.startsWith('<<<') || next === '<<-' ) return void 0
      const code = readHeredoc(segment, opener)
      return code === void 0 ? void 0 : { runner: 'python', marker: opener.marker, code }
    }
    if (PYTHON_FLAG_ARG.has(t)) { i += 1; continue }
    if (PYTHON_VALUE_FLAG.has(t)) { i += 2; continue }
    if (/^-[WX].+/.test(t)) { i += 1; continue }
    return void 0
  }
  return void 0
}

function findStdin(command, depth) {
  if (depth > 4) return void 0
  for (const segment of commandSegments(command)) {
    const words = shellWords(commandHeader(segment))
    let at = 0
    while (at < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[at].text)) at += 1
    if (at >= words.length) continue
    const head = baseName(words[at].text)
    if (/^(?:python(?:\d+(?:\.\d+)?)?|pypy(?:3)?)$/.test(head)) {
      const found = pythonStdinFromTokens(words.slice(at + 1), segment)
      if (found !== void 0) return found
      continue
    }
    if (head === 'wsl' || words[at].text === 'wsl.exe') {
      let k = at + 1
      while (k < words.length && !['-e', '--exec', '--'].includes(words[k].text.toLowerCase())) k += 1
      if (k < words.length) {
        const sub = words.slice(k + 1)
        if (sub.length > 0 && SHELL_NAMES.has(baseName(sub[0].text))) {
          const found = shellInlineStdin(sub, depth + 1)
          if (found !== void 0) return found
        }
      }
      continue
    }
    if (SHELL_NAMES.has(head)) {
      const found = shellInlineStdin(words.slice(at), depth + 1)
      if (found !== void 0) return found
    }
  }
  return void 0
}

function shellInlineStdin(tokens, depth) {
  for (let i = 1; i < tokens.length; i += 1) {
    const t = tokens[i].text
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(t)) {
      return tokens[i + 1] === void 0 ? void 0 : findStdin(tokens[i + 1].text, depth)
    }
    if (!t.startsWith('-')) return void 0
  }
  return void 0
}

/**
 * Python 的 `-` 是 stdin 脚本名。只认真正处于命令头位置的解释器：
 * echo/printf 的参数、注释、字符串里的 python 都不算；`wsl … bash -lc "…"` 先剥外层命令串。
 */
export function stdinScriptOf(command) {
  return typeof command === 'string' ? findStdin(command, 0) : void 0
}

const NOT_MEASUREMENT = { status: 'not-measurement', rule: 'ordinary-execution', confidence: 'high' }

/** 分类置信度与工具是否成功是两个轴；candidate 永不直接洗白盲改。 */
export function classifyExecution({ call, result }) {
  const isError = result?.isError === true
  const exitCode = result?.exitCode
  const ok = typeof result?.ok === 'boolean'
    ? result.ok
    : !isError && (exitCode === 0 || exitCode === void 0)
  if (call === void 0) {
    return { status: 'unknown', rule: 'unpaired-result', confidence: 'none', ok }
  }
  // 两轴判定。`measureVerdict` 拆出 obtains / verifies 之后，这里不能再把它们
  // 压回一个 `measure` 布尔 —— 压回去的那一刻，下游就又只能问一个问题了。
  //
  //   verifies → status=confirmed：这条事实能回答「改动对不对」，进 measured 计数。
  //   obtains  → status=obtained ：交回了新事实但证明不了正确性（`--fix` 改了文件、
  //              探针脚本只打印、description 自称在测）。它**不清 A 的账**，
  //              但**可以清 C 的账** —— 盲飞看的是视野，不是正确性。
  //
  // 老日志 / 外部调用只传 measure 不传 obtains 时，按 confidence 推 verifies ——
  // 与 `measureVerdict` 的 YES() 同一口径：只有 high 才升到 verifies。
  // 不这么推的话，`description-intent`（confidence=low，模型在 description 里
  // 写一句「测试一下」）会从兜底路径重新变成 verifies，把刚拆开的两轴又粘回去。
  const obtains = call.obtains === true || call.measure === true
  const verifies = call.verifies === void 0
    ? call.measure === true && (call.confidence === void 0 || call.confidence === 'high')
    : call.verifies === true
  if (obtains) {
    // `confidence` 必须跟着调用走，不能硬编码 high。
    //
    // measureVerdict 的六条判据证据强度不同：`description-intent` 是唯一一条
    // 「只听模型自己说」的（它自称在测量），判据里明确给了 low。旧实现在这里
    // 一律写成 high，于是面板的 `byConfidence` 分桶永远只有一个桶 ——
    // 「最弱的证据」和「专用测量工具」在数据上长得一模一样。
    //
    // 兜底仍是 high：老日志 / 外部调用可能只传 measure 不传 confidence，
    // 那种情况下「它确实被判成测量了」是唯一已知信息。
    return {
      status: verifies ? 'confirmed' : 'obtained',
      rule: call.rule ?? 'legacy-measurement',
      confidence: call.confidence ?? 'high',
      obtains: true,
      verifies,
      ok
    }
  }
  const stdin = stdinScriptOf(call.args?.command)
  if (stdin !== void 0) {
    // 内联 stdin 可以打印新事实，但语法上的 assert/raise 不能证明断言执行过、覆盖了改动。
    // 一律 obtained/medium：允许“看见了输出”，不允许清洗 A 的验证账本或记成确认测量。
    return {
      status: 'obtained',
      rule: 'python-stdin-script',
      confidence: 'medium',
      obtains: true,
      verifies: false,
      ok
    }
  }
  return { ...NOT_MEASUREMENT, ok }
}

export class ExecutionLedger {
  constructor() {
    this.active = new Map()
    this.completed = new Map()
    this.calls = this.active
  }

  start(call) {
    if (typeof call?.callId !== 'string' || typeof call.tool !== 'string') return void 0
    const entry = { ...call, result: void 0, verdict: void 0 }
    this.active.set(call.callId, entry)
    return entry
  }

  finish(callId, result) {
    // 只结算活动调用；重复 result 是 orphan，不能再次清账或再次计测量。
    const call = typeof callId === 'string' ? this.active.get(callId) : void 0
    const verdict = classifyExecution({ call, result })
    if (call === void 0) {
      return {
        callId: typeof callId === 'string' ? callId : '',
        tool: 'tool',
        args: {},
        result,
        verdict
      }
    }
    call.result = result
    call.verdict = verdict
    // 两轴各自留痕：`measure` 保持旧口径（= verifies），下游 settleMeasure 里
    // 所有「这次测量兑现了上膛」的判断都改读 `obtains`，A 的重新武装读 `verifies`。
    call.obtains = verdict.obtains === true
    call.verifies = verdict.verifies === true
    call.measure = verdict.status === 'confirmed'
    this.active.delete(callId)
    const auditArgs = {}
    for (const [key, value] of Object.entries(call.args ?? {})) {
      auditArgs[key] = typeof value === 'string' ? value.slice(0, AUDIT_PREVIEW_CHARS) : value
    }
    const auditResult =
      result !== null && typeof result === 'object'
        ? {
            ...result,
            text: typeof result.text === 'string' ? result.text.slice(0, AUDIT_PREVIEW_CHARS) : result.text
          }
        : result
    this.completed.set(callId, { ...call, args: auditArgs, result: auditResult })
    // 仅限制本 turn 审计容量；活动调用不被淘汰，异步结果仍能配对。
    while (this.completed.size > DONE_LIMIT) this.completed.delete(this.completed.keys().next().value)
    return call
  }

  get(callId) {
    return this.active.get(callId) ?? this.completed.get(callId)
  }

  get size() {
    return this.active.size + this.completed.size
  }

  endTurn() {
    this.active.clear()
    this.completed.clear()
  }
}
