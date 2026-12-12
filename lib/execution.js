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
  if (call.measure === true) {
    return { status: 'confirmed', rule: call.rule ?? 'legacy-measurement', confidence: 'high', ok }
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
