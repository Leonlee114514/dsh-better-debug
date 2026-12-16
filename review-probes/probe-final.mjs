import { measureVerdict, DEFAULT_MEASURE_COMMANDS } from '../lib/index.js'
const cfg = {
  measureCommands: DEFAULT_MEASURE_COMMANDS,
  measureIntent: /验证|测试|复现|统计|测量|诊断|跑一遍|看看结果|verify|test|repro|measure|diagnos/i,
  measureScripts: /(?:^|[/\\\s])(?:probe|verify|check|repro|bench|diag)[\w.-]*\.(?:mjs|cjs|js|py|ps1|sh)\b/i
}
const cases = [
  ['npx eslint --fix src/', true], ['eslint . --fix', true], ['ruff check --fix .', true],
  ['cargo clippy --fix', true], ['npm test -- --watch', true], ['jest --updateSnapshot', true],
  ['mypy . --install-types', true], ['prettier --write .', false], ['npm test', true],
  ['npx tsc --noEmit', true], ['rm -rf src/', false], ['python -c "print(1)"', false],
  ['git commit -m "npm test"', false], ['cat log | grep pytest', false]
]
for (const [c, want] of cases) {
  const v = measureVerdict('bash', { command: c }, cfg)
  const flag = v.measure === want ? '  ok ' : ' **MISMATCH** '
  console.log((v.measure ? 'MEASURE' : 'no     ') + flag + c.padEnd(26) + ' rule=' + v.rule)
}
console.log('\n--- run_code 空 code（measureVerdict 的返回值形状）---')
const e = measureVerdict('run_code', { code: '' }, cfg)
console.log('typeof=' + typeof e + '  value=' + JSON.stringify(e) + '  .measure=' + e.measure)
console.log('\n--- 直接调用导出的 measureVerdict 但不传 cfg 字段（公共 API 契约）---')
try { console.log(JSON.stringify(measureVerdict('bash', { command: 'npm test' }, {}))) }
catch (err) { console.log('THROW: ' + err.constructor.name + ': ' + err.message) }
