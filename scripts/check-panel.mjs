// PANEL-AUDIT.md §6 复核脚本：断言面板读数与日志自身是否自洽。
// 用法：node check-panel.mjs [logFile]
// 退出码 0 = 全部成立；1 = 有断言不成立（逐条打印）。
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseLog, aggregate } from '../lib/panel.js'

const file = process.argv[2] || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'logs', 'better-debug.log')
const text = readFileSync(file, 'utf8')
const recs = parseLog(text)
const a = aggregate(recs, { logFile: file, exists: true, bytes: text.length })
const fail = []
const eq = (name, got, want) => { if (got !== want) fail.push(`${name}: ${got} !== ${want}`) }
const sum = (o) => Object.values(o).reduce((x, y) => x + y, 0)

// 1. 测试夹具不该再写进生产日志（P0-1）
eq('测试夹具会话数', (a.log.testSessions || []).length, 0)

// 2. 分类桶之和必须等于分母（P1-2 / PA-6）
eq('first.byClass Σ = reported', sum(a.firstAction.byClass), a.firstAction.reported)
eq('turned.byClass Σ = turned.total', sum(a.turned.byClass), a.turned.total)

// 3. turn-bars 五根之和必须等于 observed（P1-1）
const tbc = a.turned.byClass
const turnedSum = sum(tbc)
const bars = turnedSum + Math.max(0, a.turned.observed - turnedSum)
eq('turn-bars Σ = observed', bars, a.turned.observed)

// 4. 中位步数不能再是 0（P1-3）
if (!(a.turned.medianSteps >= 1)) fail.push(`medianSteps: ${a.turned.medianSteps} < 1`)

// 5. read 桶必须有数（P1-2）；search 恒 0 是真机没搜过，不算缺陷，只提示
if ((a.turned.byClass.read || 0) === 0 && (a.firstAction.byClass.read || 0) === 0) {
  fail.push('read 桶仍为 0（分类器没生效？）')
}

// 6. searched 不能再是一列恒「否」（P0-2）：要么有 true，要么明确是 null（老日志没这个字段）
const searchedStates = new Set(a.recent.map((r) => r.searched))
if (a.recent.length > 0 && !searchedStates.has(true) && !searchedStates.has(null)) {
  fail.push('searched 全为 false（埋点位置又回到注入瞬间了？）')
}

// 7. 引用判定的三态与分母（v0.3.8）：判不出 ≠ 没引用，rate 在无样本时必须是 null
const cite = a.citation
if (cite.judged === 0 && cite.rate !== null) fail.push(`citation.rate: 无样本时必须是 null，实际 ${cite.rate}`)
if (cite.judged > 0 && cite.rate === null) fail.push('citation.rate: 有样本却为 null')
if (cite.judged > 0 && (cite.quoted > cite.judged || cite.quoted < 0)) fail.push(`citation.quoted ${cite.quoted} 越界（judged ${cite.judged}）`)
if (cite.grams > 0 && (cite.hits > cite.grams || cite.hits < 0)) fail.push(`citation.hits ${cite.hits} 越界（grams ${cite.grams}）`)

const ok = fail.length === 0
console.log(`${ok ? 'OK' : 'FAIL'}  ${file}`)
console.log(`  记录 ${recs.length} 条 · 注入 ${a.injects.total} · 会话 ${a.injects.sessions} · 轮次 ${a.injects.turns}`)
console.log(`  首动作 ${a.firstAction.reported} 次（测量 ${a.firstAction.byClass.verify || 0} · 搜索 ${a.firstAction.byClass.search || 0} · 读文件 ${a.firstAction.byClass.read || 0} · other ${a.firstAction.byClass.other || 0}）`)
console.log(`  窗口内转向 ${a.turned.total}/${a.turned.observed} · 中位 ${a.turned.medianSteps} 步`)
console.log(`  测量 ${a.measures.total}（ok ${a.measures.ok} / failed ${a.measures.failed}）· 无效提醒 ${a.futile.total}`)
console.log(`  searched 三态：是 ${a.recent.filter((r) => r.searched === true).length} / 否 ${a.recent.filter((r) => r.searched === false).length} / 未记录 ${a.recent.filter((r) => r.searched === null).length}`)
console.log(
  `  引用 ${cite.judged === 0 ? '还没开始记' : `${cite.quoted}/${cite.judged}（${(cite.rate * 100).toFixed(1)}%，独有 gram ${cite.hits}/${cite.grams}）`}` +
    ` · 表格三态：是 ${a.recent.filter((r) => r.cited === true).length} / 否 ${a.recent.filter((r) => r.cited === false).length} / 未判定 ${a.recent.filter((r) => r.cited === null).length}`
)
if (!ok) {
  console.log('\n不成立：')
  for (const line of fail) console.log('  - ' + line)
}
process.exit(ok ? 0 : 1)
