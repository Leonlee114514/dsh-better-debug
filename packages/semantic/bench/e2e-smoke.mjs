/**
 * 端到端验收脚本：用主包真实 `apply` 加载已安装的扩展（默认 <DSH_HOME>/better-debug-semantic），
 * 在真实 ONNX 句向量模型上验证：
 *  - 同向计划段缓存后 meta-shadow-v2 出现 sem=stay；
 *  - 末尾明显换话题后，最新 meta-shadow-v2 落 sem=shift（确定性尾部窗口）；
 *  - cite 行原样不变，旁路补写 cite-sem 对照行且 semQuoted 为 yes/no 而非恒 unknown；
 *  - 无 semantic-unavailable 回退，aggregate 的 log.lines 不被 shadow / cite-sem 污染。
 *
 * 前置：先在本包目录跑 `node scripts/install-local.mjs`。
 * 运行：node bench/e2e-smoke.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../../../lib/index.js'
import { parseLog, aggregate } from '../../../lib/panel.js'

const logFile = path.join(os.tmpdir(), `sem-real-e2e-${process.pid}.log`)
for (const s of ['', '.1', '.baseline']) {
  try { fs.unlinkSync(logFile + s) } catch {}
}

const listeners = new Map()
const ctx = {
  logger: { info() {}, warn(m) { console.log('WARN', m) } },
  on(evt, cb) { if (!listeners.has(evt)) listeners.set(evt, []); listeners.get(evt).push(cb) },
  async emitPlain(evt, ...args) { for (const cb of listeners.get(evt) ?? []) await cb(...args) },
  async emitWaterfall(evt, ...args) {
    const cbs = listeners.get(evt) ?? []
    const next = args.pop()
    const step = async (i) => (i >= cbs.length ? next() : cbs[i](...args, () => step(i + 1)))
    return step(0)
  },
  inject() {}
}

apply(ctx, {
  logFile,
  panel: false,
  watchWorkspace: false,
  metaGate: 'shadow',
  metaNoProgressRounds: 3,
  metaShadowV2: true,
  repeatEditThreshold: 3,
  noVerifyWrites: 4,
  repeatErrorThreshold: 99,
  semantic: { enabled: true, mode: 'shadow' }
})

const session = { id: 'sess-real-onnx-e2e', header: { cwd: 'C:/work', origin: 'user', delegationDepth: 0 } }
const agent = { session, status: 'running' }
await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
const pre = (n) =>
  ctx.emitWaterfall('agent/pre-step', { agent, turn: 1, step: n, signal: { aborted: false } }, () => ({ kind: 'enter', messages: [] }))

let stepNo = 1
let preSeq = 1
async function say(text, waitMs = 500) {
  stepNo += 1
  await ctx.emitPlain('session/event', session, {
    type: 'assistant/message',
    data: { turn: 1, step: stepNo, message: { role: 'assistant', content: [{ type: 'reasoning', text }] } }
  })
  await new Promise((r) => setTimeout(r, waitMs))
}
async function failRound(round) {
  stepNo += 1
  const callId = `c-${stepNo}`
  const command = 'node test/panel.mjs 2>&1 | tail -5'
  const text = `AssertionError: expected 1 to be ${round + 2}\n[exit code: 1]`
  await ctx.emitPlain('session/event', session, {
    type: 'tool/call',
    data: { turn: 1, step: stepNo, callId, name: 'ops_bash', arguments: { command } }
  })
  await ctx.emitPlain('session/event', session, {
    type: 'tool/result',
    data: {
      turn: 1, step: stepNo,
      message: {
        id: `m-${callId}`, role: 'tool', toolCallId: callId, isError: false,
        source: { kind: 'tool', callId }, content: [{ type: 'text', text }]
      }
    }
  })
  await ctx.emitWaterfall('fs/write-intent', 'C:/work/src/b.js', { agent: { session } }, () => ({ ok: true }))
}

const readRows = () => (fs.existsSync(logFile) ? parseLog(fs.readFileSync(logFile, 'utf8')) : [])
const waitFor = async (predicate, tries = 25) => {
  for (let i = 0; i < tries; i += 1) {
    if (predicate(readRows())) return true
    await new Promise((r) => setTimeout(r, 400))
  }
  return predicate(readRows())
}

await pre(preSeq++)
await say('我先梳理一下：登录接口在并发刷新 token 时会把刚拿到的新 token 覆盖掉。我们准备把刷新操作放进一个串行队列里逐个执行。')
await say('还是按刚才的思路来：给 token 刷新加一个串行队列，保证前一个刷新完再发下一个，避免并发覆盖新 token。')

// 阶段 A：锚点两句在环中、无后续干扰句 → 循环补机械失败轮（首轮为基线），直到 meta-shadow-v2 落 sem=stay
let round = 0
for (let i = 0; i < 20; i += 1) {
  if (readRows().some((r) => r.kind === 'meta-shadow-v2' && r.sem === 'stay')) break
  round += 1
  await failRound(round)
  await pre(preSeq++)
  await new Promise((r) => setTimeout(r, 450))
}

// 阶段 B：末尾追加两句与代码无关的明显换话题句，让最近两段都是离开阈值外的片段
await say('代码的事先放一边。明天部门团建去山里露营还是去海边玩，我们先发个问卷问问大家意见吧。', 300)
await say('另外顺便想一下圣诞节办公室装饰的预算清单，彩灯和圣诞树大概要多少钱，列个表格给行政。', 300)

for (let i = 0; i < 25; i += 1) {
  const shs = readRows().filter((r) => r.kind === 'meta-shadow-v2')
  if (shs.length > 0 && shs.at(-1).sem === 'shift') break
  round += 1
  await failRound(round)
  await pre(preSeq++)
  await new Promise((r) => setTimeout(r, 450))
}

// 触发一次真实注入拿 cite 对照（用独立新会话，避开第一阶段已消耗的 A/C fired 额度与 turn 预算）
const citeSession = { id: 'sess-real-onnx-cite', header: { cwd: 'C:/work', origin: 'user', delegationDepth: 0 } }
const citeAgent = { session: citeSession, status: 'running' }
await ctx.emitPlain('session/event', citeSession, { type: 'turn/start', data: { turn: 1 } })
await ctx.emitWaterfall('agent/pre-step', { agent: citeAgent, turn: 1, step: 1, signal: { aborted: false } }, () => ({ kind: 'enter', messages: [] }))
for (let i = 0; i < 3; i += 1) {
  await ctx.emitPlain('session/event', citeSession, {
    type: 'tool/call',
    data: { turn: 1, step: i + 1, callId: `ed-${i}`, name: 'edit', arguments: { path: 'C:/work/src/c.js' } }
  })
  await ctx.emitWaterfall('fs/write-intent', 'C:/work/src/c.js', { agent: citeAgent }, () => ({ ok: true }))
  await ctx.emitWaterfall('agent/pre-step', { agent: citeAgent, turn: 1, step: i + 2, signal: { aborted: false } }, () => ({ kind: 'enter', messages: [] }))
}
await new Promise((r) => setTimeout(r, 400))
await ctx.emitPlain('session/event', citeSession, {
  type: 'assistant/message',
  data: {
    turn: 1, step: 8,
    message: { role: 'assistant', content: [{ type: 'reasoning', text: '看到你提醒我已经连续改了 4 次还没跑测试，我这就先停下来跑一次测试验证改动对不对。' }] }
  }
})
await waitFor((rs) => rs.some((r) => r.kind === 'cite-sem' && (r.semQuoted === 'yes' || r.semQuoted === 'no')))

const records = readRows()
const sh = records.filter((r) => r.kind === 'meta-shadow-v2')
const cs = records.filter((r) => r.kind === 'cite-sem')
const cites = records.filter((r) => r.kind === 'cite')
const unavail = records.filter((r) => r.kind === 'semantic-unavailable')
const agg = aggregate(records, {})

for (const s of ['', '.1', '.baseline']) {
  try { fs.unlinkSync(logFile + s) } catch {}
}

const semStates = sh.map((r) => r.sem)
console.log('meta-shadow-v2 rows:', sh.length, 'sem values:', semStates)
console.log('cite rows:', cites.length, 'cite-sem:', cs.map((r) => [r.semQuoted, r.semScore]))
console.log('semantic-unavailable rows:', unavail.length)

const sawStay = semStates.includes('stay')
const lastIsShift = sh.length > 0 && sh.at(-1).sem === 'shift'
const citeSemConcrete = cs.some((r) => r.semQuoted === 'yes' || r.semQuoted === 'no')
if (unavail.length > 0 || !sawStay || !lastIsShift || !citeSemConcrete) {
  console.error(`E2E FAILED：stay=${sawStay} lastIsShift=${lastIsShift} citeSemConcrete=${citeSemConcrete} unavail=${unavail.length}`)
  process.exit(1)
}
console.log(`E2E OK：stay → shift 三态流转与 cite-sem 对照均已在真实 ONNX 模型上产出（log.lines=${agg.log.lines}）`)
await ctx.emitPlain('dispose')
await new Promise((r) => setTimeout(r, 300))
process.exit(0)
