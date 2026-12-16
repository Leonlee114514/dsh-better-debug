/**
 * 原始执行事实与测量分类。这里不拥有任何闸门状态，也不读取会话正文。
 * 活动调用就是宿主结算器使用的 Map，完成记录只用于本 turn 的审计。
 */

const DONE_LIMIT = 128

/** Python 的 `-` 是 stdin 脚本名，不是选项；取其 heredoc 实体。 */
export function stdinScriptOf(command) {
  if (typeof command !== 'string' || !/<<-?\s*['"]?[A-Za-z_]\w*['"]?/.test(command)) return void 0
  const interpreter = /(?:^|[\s"'`])(?:[A-Za-z]:)?[^\s"'`]*python(?:\d+(?:\.\d+)*)?["']?(?:\s+-(?!-)[A-Za-z]+)*\s+-\s+<<-?\s*(['"]?)([A-Za-z_]\w*)\1/.exec(command)
  if (interpreter === null) return void 0
  const start = command.indexOf('\n', interpreter.index + interpreter[0].length)
  if (start < 0) return void 0
  const end = new RegExp(`^\\s*${interpreter[2]}\\s*["']?\\s*$`, 'm').exec(command.slice(start + 1))
  if (end === null) return void 0
  return { runner: 'python', marker: interpreter[2], code: command.slice(start + 1, start + 1 + end.index) }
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
    // 明确的断言行才升级为确认测量；print/read/inspect 保持待确认。
    const asserted = /^\s*assert\s+\S/m.test(stdin.code) ||
      /^\s*raise\s+(?:SystemExit|[A-Za-z_]\w*Error)\b/m.test(stdin.code)
    return {
      status: asserted ? 'confirmed' : 'candidate',
      rule: asserted ? 'python-stdin-assertion' : 'python-stdin-script',
      confidence: asserted ? 'high' : 'medium',
      obtains: asserted,
      verifies: asserted,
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
    this.completed.set(callId, call)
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
