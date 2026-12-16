import { ExecutionLedger, classifyExecution, stdinScriptOf } from '../lib/execution.js'

const failures = []
const check = (label, condition, detail = '') => {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail ? '  — ' + detail : ''}`)
  if (!condition) failures.push(label)
}

const command = `wsl.exe -e bash -lc "/root/comfyenv/bin/python - <<'PY'
from pathlib import Path
assert Path('/tmp/example').exists()
PY"`
const stdin = stdinScriptOf(command)
check('真实 WSL heredoc 识别解释器 stdin', stdin?.runner === 'python', JSON.stringify(stdin))
check('heredoc 保留完整脚本', stdin?.code.includes("assert Path('/tmp/example').exists()") === true)

const confirmed = classifyExecution({
  call: { callId: 'c1', tool: 'ops_bash', args: { command }, measure: false },
  result: { isError: false, exitCode: 0, text: '[exit code: 0]' }
})
check('带断言的 stdin 探针可确认', confirmed.status === 'confirmed' && confirmed.ok === true, JSON.stringify(confirmed))

const candidate = classifyExecution({
  call: { callId: 'c2', tool: 'ops_bash', args: { command: `python - <<'PY'
print('inspect')
PY` }, measure: false },
  result: { isError: false, exitCode: 0, text: 'inspect' }
})
check('无断言 stdin 探针仅待确认', candidate.status === 'candidate', candidate.status)

const ordinary = classifyExecution({
  call: { callId: 'c3', tool: 'ops_bash', args: { command: 'ls -la' }, measure: false },
  result: { isError: false, exitCode: 0, text: '' }
})
check('普通 ls 不是测量', ordinary.status === 'not-measurement')

const ledger = new ExecutionLedger()
ledger.start({ sessionId: 's', turn: 1, step: 2, callId: 'keep', tool: 'ops_bash', args: {}, cwd: 'C:/work', measure: false })
ledger.finish('keep', { isError: false, exitCode: 0, text: 'full text' })
check('完成调用仍可审计', ledger.get('keep')?.result?.text === 'full text' && ledger.active.size === 0)
check('session/turn/step/cwd 全量保留', ledger.get('keep')?.cwd === 'C:/work' && ledger.get('keep')?.turn === 1)
check('活动调用与完成记录不是两份状态', ledger.calls === ledger.active)
const orphan = ledger.finish('orphan', { isError: false, exitCode: 0, text: '' })
check('孤儿 result 明确 unknown', orphan.verdict.status === 'unknown' && orphan.verdict.rule === 'unpaired-result')
ledger.endTurn()
check('turn 边界清理账本', ledger.size === 0)

if (failures.length > 0) {
  console.error(`${failures.length} execution ledger checks failed`)
  process.exit(1)
}

// ── confidence 必须跟着调用走，不能硬编码 high（G 类）
//
// measureVerdict 的六条判据证据强度不同：`description-intent` 是唯一一条
// 「只听模型自己说」的，判据里明确给 low。旧实现一律写成 high，于是面板的
// byConfidence 分桶永远只有一个桶 —— 最弱证据与专用测量工具在数据上长得一样。
{
  const lowConf = classifyExecution({
    call: { callId: 'c4', tool: 'ops_bash', args: { command: 'ls -la', description: '验证一下' }, measure: true, rule: 'description-intent', confidence: 'low' },
    result: { isError: false, exitCode: 0, text: '' }
  })
  check('confidence：low 判据不被改写成 high', lowConf.confidence === 'low' && lowConf.rule === 'description-intent', JSON.stringify(lowConf))

  const highConf = classifyExecution({
    call: { callId: 'c5', tool: 'ops_bash', args: { command: 'npm test' }, measure: true, rule: 'command-whitelist', confidence: 'high' },
    result: { isError: false, exitCode: 0, text: 'ok' }
  })
  check('confidence：high 判据照旧 high', highConf.confidence === 'high', highConf.confidence)

  // 老日志 / 外部调用只传 measure 不传 confidence：兜底 high，不能变成 undefined。
  const legacy = classifyExecution({
    call: { callId: 'c6', tool: 'ops_bash', args: { command: 'npm test' }, measure: true },
    result: { isError: false, exitCode: 0, text: 'ok' }
  })
  check('confidence：缺字段时兜底 high（不产生 undefined）', legacy.confidence === 'high' && legacy.rule === 'legacy-measurement', JSON.stringify(legacy))
}
