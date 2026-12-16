import { createMeasureSettler, measureDirs, DEFAULT_MEASURE_COMMANDS } from '../lib/index.js'
const cfg = { measureCommands: DEFAULT_MEASURE_COMMANDS, decayEditsOnVerify: true }
const settle = createMeasureSettler({ cfg })
const mk = () => ({
  streakEdits: new Map([['c:/users/lyonl/desktop/dsh-better-debug/lib/index.js', 3],
                        ['c:/users/lyonl/desktop/dsh-better-debug/lib/panel.js', 3]]),
  blindWrites: 6, measureArmed: true, ptcWrites: 0, fired: { A: 1, C: 1 },
  lastSettleStep: void 0, measureSeries: new Map(), failEpisodes: new Map(), repairChain: 0
})
const cases = [
  ['真机形态：cd 到项目再跑探针', 'cd /c/Users/Lyonl/Desktop/dsh-better-debug && node .probe-x.mjs', 'C:/Users/Lyonl/Desktop/dsh-better-debug'],
  ['裸 npm test（无 cwd 参数）', 'npm test', 'C:/Users/Lyonl/Desktop/dsh-better-debug'],
  ['npx tsc --noEmit', 'npx tsc --noEmit', 'C:/Users/Lyonl/Desktop/dsh-better-debug'],
  ['cd 到**别的**目录跑', 'cd /c/other && npm test', 'C:/Users/Lyonl/Desktop/dsh-better-debug']
]
for (const [why, cmd, cwd] of cases) {
  const s = mk()
  const dirs = measureDirs({ command: cmd }, cwd)
  const cleared = settle(s, { tool: 'bash', args: { command: cmd }, ok: true, exit: 0, atStep: 9, text: '', cwd })
  console.log(`dirs=${JSON.stringify(dirs)}`.padEnd(58) + ` cleared=${cleared} blind=${s.blindWrites} armed=${s.measureArmed}  ${why}`)
}
