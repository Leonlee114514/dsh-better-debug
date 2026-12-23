#!/usr/bin/env node
/**
 * 读取 better-debug 日志（含轮转归档），报告可选会话级随机试验的描述性结果。
 *
 * 用法：
 *   node scripts/trial-report.mjs [日志路径] [--horizon N] [--json]
 *
 * 这不是裁决器：exit 0 只表示报告成功生成，p 值很小也不自动等于效果成立。
 * 主要结局与假设见 lib/trial.js 与 docs/randomized-trial.md。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DEFAULT_TRIAL_HORIZON, summarizeTrial } from '../lib/trial.js'

function usage(message) {
  if (message) console.error('trial-report: ' + message)
  console.error('用法：node scripts/trial-report.mjs [日志路径] [--horizon N] [--json]')
  process.exit(2)
}

const argv = process.argv.slice(2)
let asJson = false
let horizon
const positional = []
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i]
  if (arg === '--json') asJson = true
  else if (arg === '--horizon') {
    const raw = argv[i + 1]
    if (raw === void 0 || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) usage('--horizon 需要一个正整数')
    horizon = Number(raw)
    i += 1
  } else if (arg.startsWith('--horizon=')) {
    const raw = arg.slice('--horizon='.length)
    if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) usage('--horizon 需要一个正整数')
    horizon = Number(raw)
  } else if (arg.startsWith('-')) usage('未知参数 ' + arg)
  else positional.push(arg)
}
if (positional.length > 1) usage('只接受一个日志路径')

function defaultLogFile() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'logs', 'better-debug.log')
}

const logFile = positional[0] ?? defaultLogFile()
const dir = dirname(logFile)
const base = basename(logFile)
const files = []
try {
  // 轮转淘汰的最老归档会被压进 baseline（按时间追加）；它比所有 .N 都旧。
  const baseline = logFile + '.baseline'
  if (existsSync(baseline)) files.push(baseline)
  const rotated = readdirSync(dir)
    .map((name) => {
      if (!name.startsWith(base + '.')) return null
      const suffix = name.slice(base.length + 1)
      return /^\d+$/.test(suffix) ? { name, index: Number(suffix) } : null
    })
    .filter(Boolean)
    .sort((a, b) => b.index - a.index) // .2 比 .1 旧，先读旧文件。
  for (const entry of rotated) files.push(join(dir, entry.name))
} catch (error) {
  if (error?.code !== 'ENOENT') {
    console.error('trial-report: 读不了日志目录 ' + dir)
    console.error('  ' + (error?.message ?? error))
    process.exit(2)
  }
}
if (existsSync(logFile)) files.push(logFile)
if (files.length === 0) {
  console.error('trial-report: 读不到日志 ' + logFile)
  console.error('  未启用试验或插件还没写过日志时，没有可分析的内容。')
  process.exit(2)
}

let text = ''
try {
  text = files.map((file) => readFileSync(file, 'utf8')).join('\n')
} catch (error) {
  console.error('trial-report: 读不了日志 ' + logFile)
  console.error('  ' + (error?.message ?? error))
  process.exit(2)
}

const report = summarizeTrial(text, { horizon: horizon ?? DEFAULT_TRIAL_HORIZON })
const shape = {
  files: files.map((file) => basename(file)),
  totalAssigned: report.totalAssigned,
  malformed: report.malformed,
  arms: report.arms,
  horizon: report.horizon,
  cumulativeIncidence: report.cumulativeIncidence,
  riskDifference: report.riskDifference,
  logrank: report.logrank
}
if (asJson) {
  console.log(JSON.stringify(shape, null, 2))
  process.exit(0)
}

const fmt = (value, digits = 4) => (value === null || value === void 0 ? 'n/a' : Number(value).toFixed(digits))
const signed = (value, digits = 4) => (value === null || value === void 0 ? 'n/a' : `${value >= 0 ? '+' : ''}${Number(value).toFixed(digits)}`)
const pct = (value) => (value === null || value === void 0 ? 'n/a' : `${(value * 100).toFixed(1)}%`)
const t = report.arms.treatment
const c = report.arms.shadow
console.log(`better-debug 探索性对照分桶报告（非因果结论；${files.map((file) => basename(file)).join(' → ')}）`)
console.log(`分配会话 ${report.totalAssigned}：treatment ${t.assigned} / shadow ${c.assigned}；malformed 行 ${report.malformed}`)
console.log(`treatment  事件 ${t.events}  删失 ${t.censored}（零随访 ${t.noFollowup}）  观察调用 ${t.observedCalls}  inject 行 ${t.injectRows}  方案违背 ${t.protocolViolations}  重分配 ${t.reassigned}`)
console.log(`shadow     事件 ${c.events}  删失 ${c.censored}（零随访 ${c.noFollowup}）  观察调用 ${c.observedCalls}  inject 行 ${c.injectRows}  方案违背 ${c.protocolViolations}  重分配 ${c.reassigned}`)
console.log(`预设比较指标：首次候选投递起，到首次 verifies && confirmed && ok 的工具完成调用数；未发生者按最后观察调用右删失（仅为行为描述，不是效果结局）。`)
console.log(`全随访 log-rank（探索性）：O_treatment=${report.logrank.observedTreatment} E_treatment=${fmt(report.logrank.expectedTreatment, 2)} variance=${fmt(report.logrank.variance, 2)}`)
if (report.logrank.informative) {
  console.log(`  z=${fmt(report.logrank.z, 3)} chi2=${fmt(report.logrank.chi2, 3)} 双侧 p≈${report.logrank.p.toExponential(3)}（A&S 近似）`)
} else {
  console.log('  p 不可估计（log-rank 方差为 0；可能是单臂/无事件/无随访）')
}
console.log(`到第 ${report.horizon} 次完成调用为止的 KM 累计事件率：treatment ${pct(report.cumulativeIncidence.treatment)} / shadow ${pct(report.cumulativeIncidence.shadow)}；风险差（treatment − shadow） ${signed(report.riskDifference)}`)
if (report.malformed > 0) console.log(`⚠ 有 ${report.malformed} 条试验行格式异常被忽略；先核对日志完整性。`)
if (report.arms.shadow.protocolViolations > 0) console.log(`⚠ ${report.arms.shadow.protocolViolations} 个 shadow 会话仍有 inject 行，提示接线或日志顺序异常。`)
if (report.arms.treatment.reassigned + report.arms.shadow.reassigned > 0) console.log('⚠ 存在同会话被记录到另一臂的情况；分析保留首臂并计数，结果需先查明原因。')
console.log('提示：本报告只是探索性描述，不产出因果证据。默认哈希分配可预测且非隐藏，未完整记录提醒送达/采纳，删失可能受分组影响，会话可能通过共享状态互相干扰，结局仅是首次被判定为验证通过的调用次数；p<0.05 或组间差异都不证明提醒有效，请勿据此调阈值或开关闸门。')
