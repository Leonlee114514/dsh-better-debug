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

// 语法上出现 assert/raise 不能证明断言真的执行、覆盖改动、不是恒真式或被捕获。
// 所有内联 stdin 一律只算「取得输出」，最高 medium/obtained，永不给高置信验证。
const confirmed = classifyExecution({
  call: { callId: 'c1', tool: 'ops_bash', args: { command }, measure: false },
  result: { isError: false, exitCode: 0, text: '[exit code: 0]' }
})
check(
  '带 assert 的 stdin 也只算 obtained/medium，不确认验证',
  confirmed.status === 'obtained' && confirmed.ok === true &&
    confirmed.obtains === true && confirmed.verifies === false &&
    confirmed.confidence === 'medium' && confirmed.rule === 'python-stdin-script',
  JSON.stringify(confirmed)
)

const candidate = classifyExecution({
  call: { callId: 'c2', tool: 'ops_bash', args: { command: `python - <<'PY'
print('inspect')
PY` }, measure: false },
  result: { isError: false, exitCode: 0, text: 'inspect' }
})
check(
  '只打印的 stdin 同样 obtained/medium，不升为确认',
  candidate.status === 'obtained' && candidate.obtains === true && candidate.verifies === false &&
    candidate.confidence === 'medium',
  JSON.stringify(candidate)
)

const nonExecution = [
  ["echo python - <<'PY'\nprint(1)\nPY", 'echo 打印文本不是启动 Python'],
  ["printf '%s\\n' python - <<'PY'\nprint(1)\nPY", 'printf 参数里的 python 不是执行'],
  ["# python - <<'PY'\nprint(1)\nPY", '注释里的 python 不算'],
  ["git commit -m \"python - <<'PY'\"", '提交信息里的 python 不算'],
  ["rg 'python - <<' + 'PY' src/", '搜索模式里的 python 不算']
]
const mispositioned = nonExecution.filter(([cmd]) => stdinScriptOf(cmd) !== void 0).map(([, label]) => label)
check('stdin：只有处于命令执行位置的 Python 才可能被识别', mispositioned.length === 0, mispositioned.join(' | '))

const chained = stdinScriptOf("cd /tmp && python3.12 -u - <<'PY'\nprint('ok')\nPY")
check(
  'stdin：shell 连接符之后真实执行的 Python 仍识别（带安全选项 -u）',
  chained?.runner === 'python' && chained.code.includes("print('ok')") === true,
  JSON.stringify(chained)
)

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

const bigLedger = new ExecutionLedger()
bigLedger.start({ callId: 'big', tool: 'ops_bash', args: { command: 'x'.repeat(5000), timeout: 30 }, measure: false })
const bigResult = bigLedger.finish('big', { isError: false, exitCode: 0, ok: true, text: 'y'.repeat(5000) })
const bigAudit = bigLedger.get('big')
check('大字段：finish 返回给调用方的结果保持完整', bigResult.result.text.length === 5000)
check(
  '大字段：completed 审计副本的 args/result.text 截断到预览长度且保留判定字段',
  bigAudit.result.text.length === 512 &&
    bigAudit.args.command.length === 512 &&
    bigAudit.args.timeout === 30 &&
    bigAudit.result.exitCode === 0 &&
    bigAudit.result.ok === true &&
    bigAudit.verdict != null &&
    bigAudit !== bigResult
)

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

// ── 两轴：obtains（取得事实）与 verifies（证明正确）不是同一件事
//
// 这是 0.4.7 唯一的结构性改动，也是它唯一的存在理由。下游有三个消费者按不同轴读：
//   · settleMeasure 清 streakEdits → verifies（A 问「有没有验证修法」）
//   · settleMeasure 解武装       → obtains （C 问「视野回来没有」）
//   · 面板 measures.total        → verifies（那格是「回路」）
// 任何一个消费者读错轴，都会退回「一个布尔装两个问题」的老毛病。
{
  // `--fix`：改了文件 = 取得事实，但不证明正确。status 必须是 obtained 而不是
  // confirmed —— 写成 confirmed 的那一刻，A 的账本又被洗白了。
  const fix = classifyExecution({
    call: {
      callId: 'x1', tool: 'ops_bash', args: { command: 'eslint . --fix' },
      measure: false, obtains: true, verifies: false, rule: 'write-mode', confidence: 'none'
    },
    result: { isError: false, exitCode: 0, text: 'fixed 3 problems' }
  })
  check(
    '两轴：--fix 判 obtained（取得事实、未证明正确），不是 confirmed',
    fix.status === 'obtained' && fix.obtains === true && fix.verifies === false && fix.rule === 'write-mode',
    JSON.stringify(fix)
  )

  // 真测量：两轴都为真 → confirmed。
  const real = classifyExecution({
    call: {
      callId: 'x2', tool: 'ops_bash', args: { command: 'npm test' },
      measure: true, obtains: true, verifies: true, rule: 'command-whitelist', confidence: 'high'
    },
    result: { isError: false, exitCode: 0, text: 'ok' }
  })
  check(
    '两轴：真测量判 confirmed（obtains 与 verifies 同时为真）',
    real.status === 'confirmed' && real.obtains === true && real.verifies === true,
    JSON.stringify(real)
  )

  // 老调用方只给 measure + confidence=low（description-intent 的形态）：
  // 兜底必须推出 verifies=false。推成 true 的话，一句「我来测一下」就重新能清 A 的账 ——
  // 这正是拆轴要消掉的那个洗白入口，从兜底路径复活是最难发现的那种回归。
  const legacyLow = classifyExecution({
    call: { callId: 'x3', tool: 'ops_bash', args: { command: 'ls', description: '测试一下' }, measure: true, confidence: 'low', rule: 'description-intent' },
    result: { isError: false, exitCode: 0, text: '' }
  })
  check(
    '两轴：只传 measure + confidence=low 时兜底 verifies=false（自述不能清账）',
    legacyLow.status === 'obtained' && legacyLow.obtains === true && legacyLow.verifies === false,
    JSON.stringify(legacyLow)
  )

  // 而只传 measure 不给 confidence 的老日志仍按 verifies 处理：那时的语义就是「算测量」，
  // 不能因为拆轴让历史日志里的 confirmed 全部退化成 obtained。
  const legacyBare = classifyExecution({
    call: { callId: 'x4', tool: 'ops_bash', args: { command: 'npm test' }, measure: true },
    result: { isError: false, exitCode: 0, text: 'ok' }
  })
  check(
    '两轴：只传 measure 不给 confidence 时仍判 confirmed（老日志不退级）',
    legacyBare.status === 'confirmed' && legacyBare.verifies === true,
    JSON.stringify(legacyBare)
  )

  // 账本落账：call.measure 保持旧口径（= confirmed），两轴各自留痕。
  // 顺序也有意义 —— 先 finish 才有 verdict，settleMeasure 读的是 finish 之后的 call。
  const ledger = new ExecutionLedger()
  ledger.start({ callId: 'y1', tool: 'ops_bash', args: { command: 'eslint . --fix' }, obtains: true, verifies: false, rule: 'write-mode', confidence: 'none' })
  const done = ledger.finish('y1', { isError: false, exitCode: 0, text: 'fixed' })
  check(
    '两轴：账本把 obtains/verifies 落到 call 上，measure 保持旧口径',
    done.obtains === true && done.verifies === false && done.measure === false,
    'obtains=' + done.obtains + ' verifies=' + done.verifies + ' measure=' + done.measure
  )

  const ledger2 = new ExecutionLedger()
  ledger2.start({ callId: 'y2', tool: 'ops_bash', args: { command: 'npm test' }, obtains: true, verifies: true, rule: 'command-whitelist', confidence: 'high' })
  const done2 = ledger2.finish('y2', { isError: false, exitCode: 0, text: 'ok' })
  check(
    '两轴：真测量在账本上 measure=true（isMeasurement 公共判据仍读它）',
    done2.obtains === true && done2.verifies === true && done2.measure === true,
    'obtains=' + done2.obtains + ' verifies=' + done2.verifies + ' measure=' + done2.measure
  )
}
