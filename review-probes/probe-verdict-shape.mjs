import { measureVerdict, isMeasurement, DEFAULT_MEASURE_COMMANDS } from '../lib/index.js'
const full = { measureCommands: DEFAULT_MEASURE_COMMANDS, measureIntent: /验证|测试/i, measureScripts: /probe/ }
// 1) 形状一致性：所有分支都返回对象吗
const probes = [
  ['bash', { command: 'npm test' }],
  ['bash', { command: 'cat a' }],
  ['run_code', { code: 'console.log(1)' }],
  ['run_code', { code: '' }],
  ['run_code', {}],
  ['edit', {}],
  ['bash', {}]
]
console.log('tool/args'.padEnd(34) + '返回值        .measure')
for (const [t, a] of probes) {
  const v = measureVerdict(t, a, full)
  const shape = v === false ? 'false(裸布尔)' : (v === null ? 'null' : typeof v)
  console.log((t + ' ' + JSON.stringify(a)).padEnd(34) + shape.padEnd(14) + String(v?.measure))
}
// 2) 公共 API 在 cfg 缺字段时的行为
for (const cfg of [{}, { measureCommands: DEFAULT_MEASURE_COMMANDS }, undefined]) {
  let out
  try { out = 'measureVerdict → ' + JSON.stringify(measureVerdict('bash', { command: 'npm test' }, cfg)?.measure) }
  catch (e) { out = 'measureVerdict THROW ' + e.constructor.name + ': ' + e.message.slice(0, 60) }
  console.log('cfg=' + JSON.stringify(cfg)?.slice(0, 40) + ' → ' + out)
}
