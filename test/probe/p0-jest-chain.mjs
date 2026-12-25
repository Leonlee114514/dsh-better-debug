// P（补丁链）端到端回路：jest 里「2 失败 → 修掉 1 个 → 仍 1 失败 → 仍 1 失败」
// 必须能把 repairChain 推到阈值。
//
// 修复前：`FAIL src/a.test.js` 表头自己就是一条条目，身份是 `路径|sha256("FAIL")`，
// 于是整个文件的失败恒为 1 条 —— 无论里面有 1 个还是 2 个失败用例，集合都是同一集合。
// P 的 shrunk / unchanged 两个判据都看不到变化，repairChain 恒 0，P 永不开口。
//
// 现在：每个 `●` 用例各自成条。2 条 → 1 条是 shrunk（收敛，清链），
// 1 条 → 换成另一条是「变了没变小」（补丁链 +1）。
import { failureSetOf, failureTargetsOf, createMeasureSettler } from '../../lib/index.js'

const settler = createMeasureSettler({ cfg: { decayEditsOnVerify: true } })

const jest = (cases, summary) =>
  ['FAIL src/a.test.js', ...cases.flatMap(([name, exp, got]) => [
    `  ● ${name}`,
    '',
    '    expect(received).toBe(expected)',
    '',
    `    Expected: ${exp}`,
    `    Received: ${got}`,
    ''
  ]), `Tests:       ${summary} failed, 2 total`].join('\n')

const TWO = jest([['one', 2, 1], ['two', 4, 3]], 2)
const ONE_TWO = jest([['two', 4, 3]], 1) // 修掉了 one，剩 two
const ONE_ONE = jest([['one', 2, 1]], 1) // two 修好了，换 one 坏

const state = () => ({
  streakEdits: new Map(),
  blindWrites: 0,
  measureArmed: false,
  wroteWhileArmed: false,
  lastMeasure: void 0,
  fired: { A: 0, B: 0, C: 0, F: 0, P: 0, M: 0 },
  measureSeries: new Map(),
  writeSeq: 0,
  failEpisodes: new Map(),
  clock: 0,
  failSeq: 0,
  repairChain: 0,
  lastFailSet: new Set(),
  lastFailWriteSeq: 0,
  seenFailTargets: new Set(),
  futile: 0
})

const measure = (s, text) => {
  s.writeSeq += 1 // 这一轮之前改过代码
  settler(s, { tool: 'bash', args: { command: 'npx jest' }, ok: false, exit: 1, atStep: s.writeSeq * 2, text })
}

// 修复后：真序列（2 失败 → 修掉一个 → 仍 1 失败 → 换一个错仍 1 失败）
const fixed = state()
measure(fixed, TWO)
const afterFirst = fixed.repairChain
measure(fixed, ONE_TWO)
const afterShrunk = fixed.repairChain
measure(fixed, ONE_ONE)
const afterSwap = fixed.repairChain

// 对照组：把「整个文件塌成一条恒定身份」的旧行为模拟出来（每个现场都是同一个集合）。
const broken = state()
const PHANTOM = `src/a.test.js|425305e25df9df10` // sha256("FAIL")[0:16]
const brokenMeasure = (s) => {
  s.writeSeq += 1
  const fake = new Set([PHANTOM])
  const previous = s.lastFailSet
  const unchanged = previous.size > 0 && fake.size === previous.size && [...fake].every((i) => previous.has(i))
  const shrunk = previous.size > 0 && fake.size < previous.size && [...fake].every((i) => previous.has(i))
  s.repairChain = unchanged || shrunk ? 0 : s.repairChain + 1
  s.lastFailWriteSeq = s.writeSeq
  s.lastFailSet = fake
}
brokenMeasure(broken)
brokenMeasure(broken)
brokenMeasure(broken)

console.log('现场（修复后，真实解析）：')
console.log('  2 失败        → chain =', afterFirst)
console.log('  修掉一个(1 失败) → chain =', afterShrunk, '（收敛 → 清链）')
console.log('  换一个错(1 失败) → chain =', afterSwap, '（变了没变小 → +1）')
console.log('')
console.log('对照组（整文件塌成一条恒定身份，即修复前行为）：')
console.log('  三轮          → chain =', broken.repairChain)
console.log('')

const ok1 = failureSetOf(TWO).size === 2 && failureSetOf(ONE_TWO).size === 1 && failureSetOf(ONE_ONE).size === 1
const ok2 = afterFirst === 0 // 第一次失败：previous 空 → 只建基线，不算一轮补丁链（与 M 的 mBaselined 同理）
const ok3 = afterShrunk === 0 // 2 → 1 是收缩，清链
const ok4 = afterSwap === 1 // 1 → 换成另一条，变了没变小，+1
const ok5 = broken.repairChain === 0 // 对照组必须永远数不到，证明回路能分辨

console.log(`${ok1 ? 'PASS' : 'FAIL'}  三个现场的条目数 2/1/1  实得 ${failureSetOf(TWO).size}/${failureSetOf(ONE_TWO).size}/${failureSetOf(ONE_ONE).size}`)
console.log(`${ok2 ? 'PASS' : 'FAIL'}  首次失败建基线 chain=0  实得 ${afterFirst}`)
console.log(`${ok3 ? 'PASS' : 'FAIL'}  2→1 收缩清链 chain=0  实得 ${afterShrunk}`)
console.log(`${ok4 ? 'PASS' : 'FAIL'}  1→换一个错 补丁链 +1  实得 ${afterSwap}`)
console.log(`${ok5 ? 'PASS' : 'FAIL'}  对照组（恒定身份）永远数不到  实得 ${broken.repairChain}`)

if (!(ok1 && ok2 && ok3 && ok4 && ok5)) {
  console.log('\n❌ 有断言不符')
  process.exit(1)
}
console.log('\n✅ jest 项目的补丁链能正常累计（修复前恒为 0）')
