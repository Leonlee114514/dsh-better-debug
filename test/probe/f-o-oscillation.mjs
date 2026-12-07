// F-O 端到端回路：健康 TDD（每轮修掉上一个错、引入一个全新的错）不得被判成振荡。
//
// 忠实复现 lib/index.js:2543-2585 的 series 逻辑，包括两个容易写错的细节：
//   1) `recurring` 要求 `prevSeries.lastOk === true` —— 只有「红 → 绿 → 红」才计数；
//   2) 绿**不无条件清零**：`else if (prevSeries.lastOk === true) series.flips = 0`，
//      也就是要连续两次 ok 才归零。一次绿夹在两次红之间，flips 是**保留**的。
// 第 2 条是 O 能数到 3 的前提：红-绿-红-绿-红 = flips 3。写错成「每次绿清零」
// 会让任何序列都数不到，回路变成永远绿的假回路。
//
// 修复前：eslint 文件头行 `C:\p\src\a.js` 走「有路径无消息」通道，产出一条恒定条目
// `c:/p/src/a.js|sha256("")[0:16]`。它每轮都在集合里 ⇒ 复发交集恒非空 ⇒ flips 数到 3
// ⇒ O 误报。修复后该行只贡献目标、不产条目，交集恒空 ⇒ flips 恒 0。
import { failureSetOf, failureSetKey } from '../../lib/index.js'

const RECENT_FAIL_LIMIT = 4
const OSCILLATION_THRESHOLD = 3

// 四个互不相同的 eslint 失败（同一文件、不同规则、不同行）——「每轮换一个全新错误」。
const ERRORS = [
  "  1:5   error    'first' is defined but never used          no-unused-vars",
  "  2:7   error    Unexpected var, use let or const instead    no-var",
  "  3:9   error    Missing semicolon                           semi",
  "  4:11  error    Strings must use singlequote                quotes"
]

const eslintOut = (errorLine) =>
  ['C:\\p\\src\\a.js', errorLine, '', '✖ 1 problem (1 error, 0 warnings)'].join('\n')

// 逐轮跑真实序列（红 → 绿 → 红 → 绿 …），返回每轮的观测。
const run = (injectPhantom = false) => {
  const series = { lastOk: true, lastWriteSeq: 0, flips: 0, recentFailSets: [] }
  let writeSeq = 0
  const rows = []

  const measure = (failSet, ok) => {
    writeSeq += 1
    const seen = Array.isArray(series.recentFailSets) ? series.recentFailSets : []
    const recurring =
      series.lastOk === true &&
      writeSeq > series.lastWriteSeq &&
      seen.some((past) => Array.isArray(past) && past.some((item) => failSet.has(item)))
    if (recurring) series.flips += 1
    if (series.flips === 0) series.announced = false
    if (!ok) series.recentFailSets = [...seen, [...failSet]].slice(-RECENT_FAIL_LIMIT)
    else if (series.lastOk === true) series.flips = 0
    series.lastOk = ok
    series.lastWriteSeq = writeSeq
    return recurring
  }

  for (const [i, errorLine] of ERRORS.entries()) {
    const real = failureSetOf(eslintOut(errorLine))
    const failSet = injectPhantom ? new Set([...real, 'c:/p/src/a.js|e3b0c44298fc1c14']) : real
    const recurring = measure(failSet, false)
    rows.push({ round: i + 1, rule: errorLine.trim().split(/\s+/).slice(-1)[0], size: real.size, key: failureSetKey(real), recurring, flips: series.flips })
    measure(new Set(), true) // 绿
  }
  return { rows, flips: series.flips }
}

const fixed = run(false)
const broken = run(true)

console.log('修复后（文件头不产条目）：')
console.log('轮次  失败规则          集合大小  recurring  flips  集合身份')
for (const r of fixed.rows) {
  console.log(`${r.round}     ${r.rule.padEnd(16)}  ${String(r.size).padEnd(8)}  ${String(r.recurring).padEnd(10)} ${String(r.flips).padEnd(6)} ${r.key}`)
}
console.log('')
console.log('对照组（把修复前的空消息幻影条目塞回集合）：')
for (const r of broken.rows) {
  console.log(`${r.round}     ${r.rule.padEnd(16)}  ${String(r.size + 1).padEnd(8)}  ${String(r.recurring).padEnd(10)} ${String(r.flips).padEnd(6)} ${r.key}`)
}

const keys = new Set(fixed.rows.map((r) => r.key))
const ok1 = fixed.flips < OSCILLATION_THRESHOLD
const ok2 = keys.size === fixed.rows.length
const ok3 = fixed.rows.every((r) => r.size === 1)
// 回路有效性：同一套逻辑在对照组里必须数到 3，否则这条探针证明不了任何东西。
const ok4 = broken.flips >= OSCILLATION_THRESHOLD

console.log('')
console.log(`${ok1 ? 'PASS' : 'FAIL'}  健康 TDD 不得被判成振荡  期望 flips<${OSCILLATION_THRESHOLD} 实得=${fixed.flips}`)
console.log(`${ok2 ? 'PASS' : 'FAIL'}  每轮换一个新错误 → 集合身份互不相同  期望 ${fixed.rows.length} 实得=${keys.size}`)
console.log(`${ok3 ? 'PASS' : 'FAIL'}  每轮恰好一条条目（文件头不再造幻影）  期望 1 实得=${fixed.rows.map((r) => r.size).join('/')}`)
console.log(`${ok4 ? 'PASS' : 'FAIL'}  回路有效性：对照组（含幻影条目）必须数到 ${OSCILLATION_THRESHOLD}  实得=${broken.flips}`)

if (!(ok1 && ok2 && ok3 && ok4)) {
  console.log('\n❌ 有断言不符')
  process.exit(1)
}
console.log('\n✅ 健康 TDD 不会触发 O（对照组证明这条回路确实能变红）')
