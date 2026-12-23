// 随机试验纯函数验证：分配、日志抽取、右删失与 log-rank 数值。
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { compactLogLine } from '../lib/panel.js'
import {
  trialArmFor,
  readTrialRecords,
  summarizeTrial,
  DEFAULT_TRIAL_SALT,
  TRIAL_ARMS
} from '../lib/trial.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const reportScript = join(root, 'scripts', 'trial-report.mjs')

let passed = 0
function test(name, fn) {
  fn()
  passed += 1
  console.log(`PASS  ${name}`)
}

const stamp = '2026-12-23T00:00:00.000Z'
const trialLine = (session, arm, extra = '') => `${stamp} trial session=${session} turn=1 step=1 clock=0 arm=${arm} ${extra}`
const executionLine = (session, n, { status = 'not-measurement', verifies = false, ok = false } = {}) =>
  `${stamp} execution session=${session} turn=1 step=${n} callId=c${session}-${n} tool=ops_bash ` +
  `args=${JSON.stringify({ command: 'echo x y=z' })} status=${status} verifies=${verifies} ok=${ok} text="ordinary log line"`

test('试验分配：0 全 treatment / 100 全 shadow，边界外钳制', () => {
  assert.equal(trialArmFor('anything', 'salt', 0), 'treatment')
  assert.equal(trialArmFor('anything', 'salt', 100), 'shadow')
  assert.equal(trialArmFor('anything', 'salt', -5), 'treatment')
  assert.equal(trialArmFor('anything', 'salt', 150), 'shadow')
  assert.equal(trialArmFor('anything', 'salt', Number.NaN), 'treatment')
})

test('试验分配：同会话同 salt 可复现，换 arm 或改 salt 至少一个会话改变', () => {
  const first = trialArmFor('session-abc', 'salt-a', 50)
  assert.equal(first, trialArmFor('session-abc', 'salt-a', 50))
  const a = Array.from({ length: 200 }, (_, i) => trialArmFor(`s-${i}`, 'salt-a', 50))
  const b = Array.from({ length: 200 }, (_, i) => trialArmFor(`s-${i}`, 'salt-b', 50))
  assert.ok(a.some((arm, i) => arm !== b[i]), '默认分配不能独立于 salt')
  assert.ok(a.some((arm) => arm === 'treatment') && a.some((arm) => arm === 'shadow'))
})

test('试验分配：固定 salt 下 20k 会话约 50/50（宽松界，只防常量桶的严重偏斜）', () => {
  let shadow = 0
  const total = 20000
  for (let i = 0; i < total; i += 1) if (trialArmFor(`session-${i}`, DEFAULT_TRIAL_SALT, 50) === 'shadow') shadow += 1
  const share = shadow / total
  assert.ok(share > 0.47 && share < 0.53, `shadow share=${share.toFixed(4)}`)
})

test('日志抽取：四会话两臂、首个可信绿事件与右删失', () => {
  const lines = [
    trialLine('t1', 'treatment', 'candidate=A'),
    executionLine('t1', 1, { status: 'confirmed', verifies: true, ok: true }),
    trialLine('t2', 'treatment', 'candidate=C'),
    executionLine('t2', 1, { status: 'confirmed', verifies: true, ok: true }),
    trialLine('c1', 'shadow', 'candidate=A'),
    executionLine('c1', 1), executionLine('c1', 2),
    executionLine('c1', 3, { status: 'confirmed', verifies: true, ok: true }),
    trialLine('c2', 'shadow', 'candidate=B'),
    executionLine('c2', 1), executionLine('c2', 2), executionLine('c2', 3), executionLine('c2', 4)
  ]
  const { records, malformed } = readTrialRecords(lines.join('\r\n'))
  assert.equal(malformed, 0)
  const byId = Object.fromEntries(records.map((row) => [row.session, row]))
  assert.equal(byId.t1.eventTime, 1)
  assert.equal(byId.t2.eventTime, 1)
  assert.equal(byId.c1.eventTime, 3)
  assert.equal(byId.c2.eventTime, null)
  assert.equal(byId.c2.calls, 4)
  assert.equal(byId.t1.candidate, 'A')
})

test('结局判定：失败绿、未确认、obtains-only 都不算可信绿', () => {
  const lines = [
    trialLine('s', 'treatment'),
    executionLine('s', 1, { status: 'confirmed', verifies: true, ok: false }),
    executionLine('s', 2, { status: 'obtained', verifies: false, ok: true }),
    executionLine('s', 3, { status: 'confirmed', verifies: false, ok: true }),
    executionLine('s', 4, { status: 'confirmed', verifies: true, ok: true })
  ]
  const [record] = readTrialRecords(lines.join('\n')).records
  assert.equal(record.eventTime, 4)
  assert.equal(record.calls, 4)
})

test('log-rank：2 对 2 手算病例 χ²=3、p≈0.0832645、KM 累计事件率差 0.5', () => {
  const lines = [
    trialLine('t1', 'treatment'),
    executionLine('t1', 1, { status: 'confirmed', verifies: true, ok: true }),
    trialLine('t2', 'treatment'),
    executionLine('t2', 1, { status: 'confirmed', verifies: true, ok: true }),
    trialLine('c1', 'shadow'),
    executionLine('c1', 1), executionLine('c1', 2),
    executionLine('c1', 3, { status: 'confirmed', verifies: true, ok: true }),
    trialLine('c2', 'shadow'),
    executionLine('c2', 1), executionLine('c2', 2), executionLine('c2', 3), executionLine('c2', 4),
    executionLine('unassigned', 1, { status: 'confirmed', verifies: true, ok: true })
  ]
  const report = summarizeTrial(lines.join('\n'))
  assert.deepEqual(report.arms.treatment, {
    assigned: 2, events: 2, censored: 0, noFollowup: 0, observedCalls: 2,
    injectRows: 0, protocolViolations: 0, reassigned: 0
  })
  assert.deepEqual(report.arms.shadow, {
    assigned: 2, events: 1, censored: 1, noFollowup: 0, observedCalls: 7,
    injectRows: 0, protocolViolations: 0, reassigned: 0
  })
  assert.equal(report.logrank.informative, true)
  assert.ok(Math.abs(report.logrank.chi2 - 3) < 1e-12, `chi2=${report.logrank.chi2}`)
  assert.ok(Math.abs(report.logrank.p - 0.08326451666355) < 2e-7, `p=${report.logrank.p}`)
  assert.ok(Math.abs(report.cumulativeIncidence.treatment - 1) < 1e-12)
  assert.ok(Math.abs(report.cumulativeIncidence.shadow - 0.5) < 1e-12)
  assert.ok(Math.abs(report.riskDifference - 0.5) < 1e-12)
})

test('风险集：事件后继续调用不留在风险集——KM 同臂 2 事件 + 1 删失应得 2/3', () => {
  const green = { status: 'confirmed', verifies: true, ok: true }
  const lines = [
    trialLine('t1', 'treatment'),
    executionLine('t1', 1, green), executionLine('t1', 2), executionLine('t1', 1),
    trialLine('t2', 'treatment'),
    executionLine('t2', 1), executionLine('t2', 2, green),
    trialLine('t3', 'treatment'),
    executionLine('t3', 1), executionLine('t3', 1)
  ]
  const { records } = readTrialRecords(lines.join('\n'))
  const byId = Object.fromEntries(records.map((row) => [row.session, row]))
  assert.equal(byId.t1.eventTime, 1)
  assert.equal(byId.t1.calls, 3)
  assert.equal(byId.t2.eventTime, 2)
  assert.equal(byId.t2.calls, 2)
  const report = summarizeTrial(lines.join('\n'))
  // t=1 风险集 {t1,t2,t3}: S=2/3；t=2 必须剔除已事件的 t1，只剩 {t2,t3}: S=1/3。
  assert.ok(Math.abs(report.cumulativeIncidence.treatment - 2 / 3) < 1e-12,
    `incidence=${report.cumulativeIncidence.treatment}`)
  assert.equal(report.logrank.informative, false)
  assert.equal(report.logrank.p, null)
})

test('风险集：log-rank 的 t2 层剔除已事件者，χ² 应为 1/17', () => {
  const green = { status: 'confirmed', verifies: true, ok: true }
  const lines = [
    trialLine('t1', 'treatment'), executionLine('t1', 1, green), executionLine('t1', 2),
    trialLine('t2', 'treatment'), executionLine('t2', 1), executionLine('t2', 2),
    trialLine('s1', 'shadow'), executionLine('s1', 1), executionLine('s1', 2, green),
    trialLine('s2', 'shadow'), executionLine('s2', 1), executionLine('s2', 2)
  ]
  const report = summarizeTrial(lines.join('\n'))
  // t1: n=4,nT=2,d=1,dT=1 → E=.5,V=.25；t2: n=3,nT=1,d=1,dT=0 → E=1/3,V=2/9。
  // O-E=1/6，V=17/36，χ²=(1/6)²/(17/36)=1/17。
  assert.equal(report.logrank.informative, true)
  assert.ok(Math.abs(report.logrank.observedTreatment - 1) < 1e-12)
  assert.ok(Math.abs(report.logrank.expectedTreatment - 5 / 6) < 1e-12)
  assert.ok(Math.abs(report.logrank.variance - 17 / 36) < 1e-12)
  assert.ok(Math.abs(report.logrank.chi2 - 1 / 17) < 1e-12, `chi2=${report.logrank.chi2}`)
})

test('horizon：删失在未成熟时按 KM 截断，不把未来事件算进已发生比例', () => {
  const lines = [
    trialLine('t', 'treatment'),
    executionLine('t', 1), executionLine('t', 2), executionLine('t', 3),
    executionLine('t', 4, { status: 'confirmed', verifies: true, ok: true }),
    trialLine('c', 'shadow'),
    executionLine('c', 1), executionLine('c', 2)
  ]
  assert.equal(summarizeTrial(lines.join('\n'), { horizon: 2 }).cumulativeIncidence.treatment, 0)
  assert.equal(summarizeTrial(lines.join('\n'), { horizon: 4 }).cumulativeIncidence.treatment, 1)
  assert.equal(summarizeTrial(lines.join('\n'), { horizon: 4 }).arms.treatment.events, 1)
})

test('无事件 / 零随访：logrank 不可估计时返回 null，不给假 p=0 或 NaN', () => {
  const lines = [
    trialLine('a', 'treatment'),
    trialLine('b', 'shadow'), executionLine('b', 1), executionLine('b', 2)
  ]
  const report = summarizeTrial(lines.join('\n'))
  assert.equal(report.logrank.informative, false)
  assert.equal(report.logrank.p, null)
  assert.equal(report.arms.treatment.noFollowup, 1)
  assert.equal(report.arms.shadow.censored, 1)
  assert.equal(report.riskDifference, null)
})

test('协议诊断：shadow 仍收到 inject 被计数；重复分配保留首臂并标记', () => {
  const lines = [
    trialLine('s', 'shadow'),
    `${stamp} inject session=s turn=1 step=1 signals=A inj=deadbeef chars=120`,
    trialLine('s', 'treatment'),
    trialLine('bad', 'placebo'),
    trialLine('truncated')
  ]
  const parsed = readTrialRecords(lines.join('\n'))
  assert.equal(parsed.malformed, 2)
  const [record] = parsed.records
  assert.equal(record.arm, 'shadow')
  assert.equal(record.reassigned, true)
  assert.equal(record.injectRows, 1)
  const report = summarizeTrial(lines.join('\n'))
  assert.equal(report.arms.shadow.protocolViolations, 1)
  assert.equal(report.arms.shadow.reassigned, 1)
  assert.equal(report.totalAssigned, 1)
})

test('真实落盘格式兼容：ISO 前缀与 JSON 载荷里的假 session= 不污染解析', () => {
  const line = `${stamp} execution session=real turn=1 step=1 tool=ops_bash text=${JSON.stringify('session=fake status=confirmed verifies=true ok=true')} status=not-measurement verifies=false ok=false`
  const [record] = readTrialRecords([trialLine('real', 'treatment'), line].join('\n')).records
  assert.equal(record.session, 'real')
  assert.equal(record.calls, 1)
  assert.equal(record.eventTime, null)
})

test('载荷隔离：args 里的 session=/verifies=true 不能冒充事件，真实绿仍被识别', () => {
  const spoof = `${stamp} execution session=real turn=1 step=1 callId=spoof tool=ops_bash ` +
    `args=${JSON.stringify({ command: 'echo session=evil status=confirmed verifies=true ok=true' })} ` +
    `cwd=${JSON.stringify('C:\\my folder session=fake')} status=not-measurement verifies=false ok=false text="all good"`
  const green = `${stamp} execution session=real turn=1 step=2 callId=green tool=ops_bash ` +
    `args=${JSON.stringify({ command: 'npm test' })} status=confirmed verifies=true ok=true text="session=evil verifies=false status=not-measurement"`
  const [record] = readTrialRecords([trialLine('real', 'treatment'), spoof, green].join('\n')).records
  assert.equal(record.calls, 2)
  assert.equal(record.eventTime, 2)
})

test('轮转：baseline 紧凑行保留 verifies，只有确认通过才算事件', () => {
  const green = `${stamp} execution session=real turn=1 step=1 callId=green tool=ops_bash args={} status=confirmed rule=exit-code confidence=high ok=true obtains=false verifies=true text="ok 7 tests passed"`
  const obtainedOnly = `${stamp} execution session=real turn=1 step=2 callId=g tool=ops_bash args={} status=confirmed rule=exit-code confidence=high ok=true obtains=true verifies=false text="fixed"`
  const compact = compactLogLine(green)
  assert.match(compact, /\bobtains=false verifies=true\b/)
  assert.doesNotMatch(compact, /\bargs=|cwd=|text=/)
  const parsed = readTrialRecords([trialLine('real', 'treatment'), compact].join('\n')).records[0]
  assert.equal(parsed.calls, 1)
  assert.equal(parsed.eventTime, 1)
  const noEvent = readTrialRecords([trialLine('real', 'shadow'), compactLogLine(obtainedOnly)].join('\n')).records[0]
  assert.equal(noEvent.calls, 1)
  assert.equal(noEvent.eventTime, null)
})

test('报告 CLI：按 baseline → 最老归档 → … → 主文件顺序合并，输出 JSON 与人类可读报告', () => {
  const dir = mkdtempSync(join(tmpdir(), 'better-debug-trial-'))
  try {
    const log = join(dir, 'better-debug.log')
    const tGreen = (session) => `${stamp} execution session=${session} turn=1 step=1 callId=${session}-1 tool=ops_bash args={} status=confirmed verifies=true ok=true text="tests passed"`
    // .2 比 .1 旧，baseline 比所有归档都旧；.2 里的 trial 不能被后来的同名 .10 伪造替代。
    writeFileSync(`${log}.baseline`, [trialLine('base', 'treatment'), compactLogLine(tGreen('base'))].join('\n') + '\n')
    writeFileSync(`${log}.2`, [trialLine('old2', 'shadow'), `${stamp} execution session=old2 turn=1 step=1 callId=o1 tool=ops_bash args={} status=not-measurement verifies=false ok=false text="x"`, `${stamp} execution session=old2 turn=1 step=2 callId=o2 tool=ops_bash args={} status=confirmed verifies=true ok=true text="green"`].join('\n') + '\n')
    writeFileSync(`${log}.1`, [trialLine('old1', 'treatment'), `${stamp} execution session=old1 turn=1 step=1 callId=a1 tool=ops_bash args={} status=not-measurement verifies=false ok=false text="x"`].join('\n') + '\n')
    writeFileSync(log, `${trialLine('live', 'shadow')}\n`)
    writeFileSync(`${log}.10`, [trialLine('decoy', 'treatment')].join('\n') + '\n')
    const result = spawnSync(process.execPath, [reportScript, log, '--json', '--horizon', '4'], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.deepEqual(report.files, ['better-debug.log.baseline', 'better-debug.log.10', 'better-debug.log.2', 'better-debug.log.1', 'better-debug.log'])
    assert.equal(report.totalAssigned, 5)
    assert.equal(report.malformed, 0)
    assert.equal(report.arms.treatment.assigned, 3)
    assert.equal(report.arms.treatment.events, 1)
    assert.equal(report.arms.shadow.assigned, 2)
    assert.equal(report.arms.shadow.events, 1)
    assert.equal(report.arms.shadow.censored, 1)
    assert.equal(report.logrank.informative, true)
    const human = spawnSync(process.execPath, [reportScript, log, '--horizon=4'], { encoding: 'utf8' })
    assert.equal(human.status, 0, human.stderr)
    assert.match(human.stdout, /分配会话 5：treatment 3 \/ shadow 2/)
    assert.match(human.stdout, /baseline/)
    const bad = spawnSync(process.execPath, [reportScript, log, '--horizon', '0'], { encoding: 'utf8' })
    assert.equal(bad.status, 2)
    const missing = spawnSync(process.execPath, [reportScript, join(dir, 'missing.log')], { encoding: 'utf8' })
    assert.equal(missing.status, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    assert.equal(existsSync(dir), false)
  }
})

assert.deepEqual([...TRIAL_ARMS], ['treatment', 'shadow'])
console.log(`\n${passed}/${passed} passed`)
