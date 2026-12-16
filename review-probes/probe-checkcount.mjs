import { measureVerdict, DEFAULT_MEASURE_COMMANDS } from '../lib/index.js'
import { readFileSync } from 'node:fs'
const pkg = JSON.parse(readFileSync('../package.json', 'utf8'))
// 不传 measureScripts → 走 DEFAULT_MEASURE_SCRIPTS 兜底，与生产一致
const cfg = {
  measureCommands: DEFAULT_MEASURE_COMMANDS,
  measureIntent: /验证|测试|复现|统计|测量|诊断|跑一遍|verify|test|repro|measure|diagnos/i
}
const cmds = pkg.scripts.check.split('&&').map((s) => s.trim()).filter(Boolean)
let m = 0
for (const c of cmds) {
  const v = measureVerdict('bash', { command: c }, cfg)
  const ok = v?.measure === true
  if (ok) { m++; console.log('MEASURE  ' + c.replace('node --check ', '') + '  rule=' + v.rule) }
}
console.log('逐条：总计 ' + cmds.length + ' 条，判为测量 ' + m + ' 条')
const whole = measureVerdict('bash', { command: 'npm run check' }, cfg)
console.log('整条 npm run check → ' + (whole?.measure === true ? 'MEASURE' : 'no') + ' rule=' + whole?.rule)
