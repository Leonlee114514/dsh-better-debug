// 面板审计 §6 复核脚本：断言面板读数与日志自身是否自洽。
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
const skip = []
const eq = (name, got, want) => { if (got !== want) fail.push(`${name}: ${got} !== ${want}`) }
const sum = (o) => Object.values(o).reduce((x, y) => x + y, 0)

// 样本量门槛：这个脚本断言的是**分类器与埋点是否正确**，不是「模型有没有读过文件」。
// 只有 2 次注入时，那两轮真的没读文件、没搜索是完全正常的行为，此时报红是把
// 「没数据」当成「数据错」—— 一个会误红的门等于没有门，维护者会学会忽略它。
// 所以：样本不足时记 SKIP 并说明还差多少，只有样本够了才敢断言。
//
// 分母必须是**机会数**（注入次数），不能是「已观测到的条数」：
// 「read 桶为 0」本身就是要断言的结论，拿它当分母会永远凑不满、永远跳过，
// 那这个门就从「会误红」变成了「永远报绿」，比误红更糟。
const MIN_SAMPLES = 10
const samples = a.injects.total
const enough = samples >= MIN_SAMPLES
const notEnough = (what) =>
  skip.push(`${what}：注入 ${samples} 次 < ${MIN_SAMPLES}，样本不足还不能判断分类器/埋点`)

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
// 这条的分母不是注入次数而是**转向样本数**：一次都没转向时中位数本来就是 null，
// 那时该说「还没观测到转向」，不该报成「中位数 < 1」这种看起来像 bug 的结论。
if (a.turned.total === 0) skip.push(`中位步数 ≥ 1：还没有任何一次窗口内转向（注入 ${a.injects.total} 次），中位数无从计算`)
else if (!(a.turned.medianSteps >= 1)) fail.push(`medianSteps: ${a.turned.medianSteps} < 1（转向样本 ${a.turned.total} 条）`)

// 5. read 桶必须有数（P1-2）；search 恒 0 是真机没搜过，不算缺陷，只提示
if (!enough) notEnough('read 桶非空')
else if ((a.turned.byClass.read || 0) === 0 && (a.firstAction.byClass.read || 0) === 0) {
  fail.push('read 桶仍为 0（分类器没生效？）')
}

// 6. searched 不能再是一列恒「否」（P0-2）：要么有 true，要么明确是 null（老日志没这个字段）
const searchedStates = new Set(a.recent.map((r) => r.searched))
if (!enough) notEnough('searched 出现 true')
else if (a.recent.length > 0 && !searchedStates.has(true) && !searchedStates.has(null)) {
  fail.push('searched 全为 false（埋点位置又回到注入瞬间了？）')
}

// 7. 引用判定的三态与分母（v0.3.8）：判不出 ≠ 没引用，rate 在无样本时必须是 null
const cite = a.citation
if (cite.judged === 0 && cite.rate !== null) fail.push(`citation.rate: 无样本时必须是 null，实际 ${cite.rate}`)
if (cite.judged > 0 && cite.rate === null) fail.push('citation.rate: 有样本却为 null')
if (cite.judged > 0 && (cite.quoted > cite.judged || cite.quoted < 0)) fail.push(`citation.quoted ${cite.quoted} 越界（judged ${cite.judged}）`)
if (cite.grams > 0 && (cite.hits > cite.grams || cite.hits < 0)) fail.push(`citation.hits ${cite.hits} 越界（grams ${cite.grams}）`)

const ok = fail.length === 0
console.log(`${ok ? (skip.length > 0 ? 'OK(部分跳过)' : 'OK') : 'FAIL'}  ${file}`)
console.log(`  记录 ${recs.length} 条 · 注入 ${a.injects.total} · 会话 ${a.injects.sessions} · 轮次 ${a.injects.turns}`)
console.log(`  首动作 ${a.firstAction.reported} 次（测量 ${a.firstAction.byClass.verify || 0} · 搜索 ${a.firstAction.byClass.search || 0} · 读文件 ${a.firstAction.byClass.read || 0} · other ${a.firstAction.byClass.other || 0}）`)
console.log(`  窗口内转向 ${a.turned.total}/${a.turned.observed} · 中位 ${a.turned.medianSteps} 步`)
console.log(`  测量 ${a.measures.total}（ok ${a.measures.ok} / failed ${a.measures.failed}）· 无效提醒 ${a.futile.total}`)
console.log(`  searched 三态：是 ${a.recent.filter((r) => r.searched === true).length} / 否 ${a.recent.filter((r) => r.searched === false).length} / 未记录 ${a.recent.filter((r) => r.searched === null).length}`)
console.log(
  `  引用 ${cite.judged === 0 ? '还没开始记' : `${cite.quoted}/${cite.judged}（${(cite.rate * 100).toFixed(1)}%，独有 gram ${cite.hits}/${cite.grams}）`}` +
    ` · 表格三态：是 ${a.recent.filter((r) => r.cited === true).length} / 否 ${a.recent.filter((r) => r.cited === false).length} / 未判定 ${a.recent.filter((r) => r.cited === null).length}`
)
if (skip.length > 0) {
  console.log('\n跳过（样本不足，不算通过也不算失败）：')
  for (const line of skip) console.log('  - ' + line)
}
if (!ok) {
  console.log('\n不成立：')
  for (const line of fail) console.log('  - ' + line)
}
process.exit(ok ? 0 : 1)
