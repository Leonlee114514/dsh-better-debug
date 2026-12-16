import { measureVerdict, DEFAULT_MEASURE_COMMANDS } from '../lib/index.js'
// 用**默认** measureScripts（不覆盖），复现截图里那次真机会话
const cfg = {
  measureCommands: DEFAULT_MEASURE_COMMANDS,
  measureIntent: /验证|测试|复现|统计|测量|诊断|跑一遍|看看结果|verify|test|repro|measure|diagnos/i,
  measureScripts: /(?:^|[._\- ])(?:probe|diag|diagnose|verify|check|measure|bench|repro|inspect|ana|assert|test|spec)(?:[._\- ]|$)/
}
const real = [
  ['node --check pipeline/pipe.js', 'node --check 是语法校验'],
  ['node check_i2i_client.cjs', '脚本词干 check_*'],
  ['node .probe_body1.py', '点开头探针'],
  ['python .probe_body1.py', '点开头探针'],
  ['node probe-a4f2.mjs', 'probe-* 探针'],
  ['node .probe-a4f2-final.mjs', '点开头探针'],
  ['wsl.exe -e bash -c "node --check pipeline/pipe.js"', 'wsl 包裹'],
  ['timeout 20 wsl.exe -e bash -c "python .probe_body1.py"', 'timeout+wsl 包裹'],
  ['bash -c "node probe.mjs"', 'bash -c 包裹'],
  ['pwsh -NoProfile -File .\\verify.ps1', 'pwsh -File'],
  ['node --test', 'node --test 白名单'],
  ['npx tsc --noEmit', '白名单']
]
for (const [c, why] of real) {
  const v = measureVerdict('bash', { command: c }, cfg)
  console.log((v.measure ? 'MEASURE' : 'no     ') + '  ' + c.padEnd(50) + ' | ' + why)
}
