import { measureVerdict, DEFAULT_MEASURE_COMMANDS } from '../lib/index.js'
const cfg = { measureCommands: DEFAULT_MEASURE_COMMANDS, measureIntent: /$^/,
  measureScripts: /(?:^|[._\- ])(?:probe|diag|diagnose|verify|check|measure|bench|repro|inspect|ana|assert|test|spec)(?:[._\- ]|$)/ }
const cases = [
  ['A: heredoc 体里含运行命令', `cat > .probe-x.mjs <<'EOF'\nconsole.log(1)\nEOF\nnode .probe-x.mjs`],
  ['B: 同上但去掉最后一行', `cat > .probe-x.mjs <<'EOF'\nconsole.log(1)\nEOF`],
  ['C: heredoc 体里**只有注释**提到 node probe', `cat > src/app.js <<'EOF'\n// run: node probe.mjs\nconst a = 1\nEOF`],
  ['D: heredoc 体里含 python 探针调用', `cat > README.md <<'EOF'\n示例：python verify.py\nEOF`],
  ['E: 单引号里的探针名（echo）', `echo "node probe.mjs"`],
  ['F: grep 探针名（注释说会挡住）', `grep _probe_body.py src/a.js`],
  ['G: git commit -m 带探针名（注释说会挡住）', `git commit -m "_probe.py"`]
]
for (const [why, c] of cases) {
  const v = measureVerdict('bash', { command: c }, cfg)
  console.log((v.measure ? 'MEASURE' : 'no     ') + '  rule=' + String(v.rule).padEnd(20) + why)
}
