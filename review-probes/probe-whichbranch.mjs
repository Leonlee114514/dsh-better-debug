import { createMeasureSettler, measureDirs } from '../lib/index.js'
const settle = createMeasureSettler({ cfg: { decayEditsOnVerify: true } })
const mk = () => ({ streakEdits: new Map([['c:/work/src/a.js', 3]]), blindWrites: 4,
  measureArmed: true, wroteWhileArmed: true, ptcWrites: 0, fired: { A: 0, C: 0 },
  lastSettleStep: void 0, measureSeries: new Map(), failEpisodes: new Map(), repairChain: 0 })
const args = { command: 'cd C:/other && npm test' }
console.log('measureDirs(无cwd) =', [...measureDirs(args, undefined)])
console.log('measureDirs(cwd=C:/work) =', [...measureDirs(args, 'C:/work')])
const a = mk(); const ca = settle(a, { tool:'bash', args, ok:true, exit:0, atStep:4, text:'ok' })
const b = mk(); const cb = settle(b, { tool:'bash', args, ok:true, exit:0, atStep:4, text:'ok', cwd:'C:/work' })
console.log(`无cwd   cleared=${ca} armed=${a.measureArmed}`)
console.log(`有cwd   cleared=${cb} armed=${b.measureArmed}  ← 走到的是 cleared 分支，不是 inPlace`)
