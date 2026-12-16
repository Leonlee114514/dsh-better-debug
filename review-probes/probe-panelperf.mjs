import { readAggregate, PANEL_API_VERSION } from '../lib/panel.js'
import os from 'node:os'
const f = os.homedir() + '/.dsh/logs/better-debug.log'
let t = process.hrtime.bigint()
const a = await readAggregate(f)
const first = Number(process.hrtime.bigint() - t) / 1e6
t = process.hrtime.bigint()
const b = await readAggregate(f)
const second = Number(process.hrtime.bigint() - t) / 1e6
console.log(`API v${PANEL_API_VERSION}  首读 ${first.toFixed(1)} ms  增量 ${second.toFixed(2)} ms`)
console.log(`inject.total=${a.injects.total} bySignal=${JSON.stringify(a.injects.bySignal)} 求和=${Object.values(a.injects.bySignal).reduce((x,y)=>x+y,0)}`)
console.log(`measure.total=${a.measures?.total} byConfidence=${JSON.stringify(a.measures?.byConfidence)}`)
console.log(`selfReport=${JSON.stringify(a.selfReport)}`)
console.log(`log.lines=${a.log?.lines} watch=${JSON.stringify(a.watch)?.slice(0,140)}`)
