// 失败身份的端到端基线：真实 runner 输出 → 条目集合。
//
// 这七条是 F8 / F9 的现场快照。修复前它们全是红的（jest 塌成 1 条、eslint 多一条
// 空消息幻影、go/cargo/dotnet 的全绿输出各造 1 条幻影），而当时的 387 条 sim 用例
// 一条都没抓到 —— 因为它们用的是「作者以为的 jest 输出」，不是真实形态。
//
// 用法：node test/probe/failure-identity.mjs，exit 1 = 有回归。
import { failureSetOf } from '../../lib/index.js'

const JEST_TWO = [
  'FAIL src/a.test.js',
  '  ● suite one',
  '',
  '    expect(received).toBe(expected)',
  '',
  '    Expected: 2',
  '    Received: 1',
  '',
  '  ● suite two',
  '',
  '    expect(received).toBe(expected)',
  '',
  '    Expected: 4',
  '    Received: 3',
  '',
  'Tests:       2 failed, 2 total'
].join('\n')

const JEST_ONE = [
  'FAIL src/a.test.js',
  '  ● suite two',
  '',
  '    expect(received).toBe(expected)',
  '',
  '    Expected: 4',
  '    Received: 3',
  '',
  'Tests:       1 failed, 1 total'
].join('\n')

const ESLINT_TWO = [
  'C:\\p\\src\\a.js',
  "  1:5   error    'first' is defined but never used          no-unused-vars",
  "  2:7   error    Unexpected var, use let or const instead    no-var",
  '',
  '✖ 2 problems (2 errors, 0 warnings)'
].join('\n')

const VITEST_TWO = [
  ' RUN  v2.1.8 C:/work/proj',
  '',
  ' \u276f test/pay.test.js (3 tests | 2 failed) 12ms',
  '   \u00d7 one',
  '     \u2192 expected 2 to be 4',
  '   \u00d7 two',
  '     \u2192 expected 5 to be 6',
  '',
  ' Test Files  1 failed (1)',
  '      Tests  2 failed (3)'
].join('\n')

const CASES = [
  ['jest 两个用例 → 2 条', JEST_TWO, 2],
  ['jest 一个用例 → 1 条', JEST_ONE, 1],
  ['eslint 两条 error → 2 条', ESLINT_TWO, 2],
  ['eslint 全绿（仅文件名）→ 0 条', 'C:\\p\\src\\a.js\n', 0],
  ['go test 全绿 → 0 条', 'ok  \tpkg\t0.003s\n', 0],
  ['cargo 全绿 → 0 条', '   Compiling x v0.1.0\n    Finished `dev` profile in 1.2s\n', 0],
  ['dotnet 全绿 → 0 条', 'Build succeeded.\n    0 Warning(s)\n    0 Error(s)\n', 0],
  ['pytest 清单行两个用例（断言相同）→ 2 条', 'FAILED tests/test_a.py::test_one - AssertionError: assert 1 == 2\nFAILED tests/test_a.py::test_two - AssertionError: assert 1 == 2', 2],
  ['vitest 两条用例失败 → 2 条', VITEST_TWO, 2],
  ['vitest 全绿表头 → 0 条', ' \u276f test/pay.test.js (3 tests) 12ms\n Test Files  1 passed (1)\n      Tests  3 passed (3)', 0],
  ['go 单包失败 → 3 条（FAIL 行 + 两个测试行）', '--- FAIL: TestA (0.00s)\n    a_test.go:10: boom\nFAIL\tpkg/a\t0.01s', 3]
]

// 同一处失败、只换耗时读数 → 身份必须完全不变（go 用裸 `s`）。
const goSlow = failureSetOf('--- FAIL: TestA (0.00s)\n    a_test.go:10: boom\nFAIL\tpkg/a\t0.01s')
const goFast = failureSetOf('--- FAIL: TestA (0.00s)\n    a_test.go:10: boom\nFAIL\tpkg/a\t0.42s')
const stableGo = JSON.stringify([...goSlow].sort()) === JSON.stringify([...goFast].sort())
console.log(`${stableGo ? 'PASS' : 'FAIL'}  go 包耗时变化不换身份  0.01s vs 0.42s`)

let bad = stableGo ? 0 : 1
for (const [label, text, want] of CASES) {
  const set = failureSetOf(text)
  const ok = set.size === want
  if (!ok) bad += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}  期望=${want} 实得=${set.size}  ${JSON.stringify([...set])}`)
}

if (bad > 0) {
  console.log(`\n❌ ${bad} 条不符（失败身份有回归）`)
  process.exit(1)
}
console.log('\n✅ 失败身份基线全绿')
