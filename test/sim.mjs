// 本地行为验证：用假 ctx 模拟 agent-loop 的调用顺序，不依赖 DSH 运行时。
//
// 覆盖分两层：
//   · 语义层 —— 「什么算测量」「什么算同一个 episode」「C 什么时候才开口」，
//     这些是 2026-11-14 评审指出的漏报/误报根源，每条都有正例 + 反例。
//   · 结构层 —— 阈值可调、开关可回滚、子会话跳过、技能注册、导出形状。
import { readFileSync, existsSync, unlinkSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  apply,
  name,
  inject,
  classifyTool,
  isMeasurement,
  measureVerdict,
  stripHeredocBodies,
  measureDirs,
  errorFingerprint,
  errorTargetOf,
  failureSetOf,
  failureSetKey,
  isOpaqueFailSet,
  failureTargetsOf,
  measureKey,
  measureTargetKey,
  createMeasureSettler,
  failureSampleOf,
  createDeliverer,
  arbitrateSignals,
  markDelivered,
  exitCodeOf,
  isAbsPath,
  resolveLogFile,
  CASE_INSENSITIVE,
  DEFAULT_MEASURE_COMMANDS,
  READ_TOOLS,
  EDIT_TOOLS
} from '../lib/index.js'
import { messageText, injectionQuoteRatio, metaMessageText } from '../lib/text.js'
import { trialArmFor, readTrialRecords } from '../lib/trial.js'
import {
  LABEL_KINDS,
  summarizeLabels,
  evaluateOnlineGate,
  buildContextWindow,
  parseReviewArgs,
  summarizeAmnesty
} from '../scripts/review-shadow.mjs'
import {
  SEM_DEFAULT_THRESHOLDS,
  cleanPlanReasoning,
  planSnippetOf,
  observationTextOf,
  l2Normalize,
  cosineSim,
  meanUnitVector,
  evalSemanticTrack,
  semanticQuoteVerdict,
  createSemanticBridge,
  resolveSemanticEntry
} from '../lib/semantic.js'
import * as semanticExports from '../lib/semantic.js'
import { writeFileSync, mkdirSync } from 'node:fs'

// 大小写折叠是平台语义的一部分，不是巧合：win32 与 darwin 的文件系统不区分大小写，
// 所以 errorTargetOf / measureDirs 会把路径折成小写；Linux 上路径区分大小写，原样保留。
// 断言里写**原始大小写**的期望值，比较时才按平台决定折不折 —— 否则写出来的就是
// 「Windows 上通过、Linux 上红」。2026-11-14 的真机 CI 正是这样把 0.2.2 的两组
// 新断言打红的（本机 Windows + POSIX path shim 全绿，因为 shim 不伪造 platform）。
const samePath = (actual, expected) =>
  CASE_INSENSITIVE ? actual.toLowerCase() === expected.toLowerCase() : actual === expected
const sameDirs = (actual, expected) =>
  actual.length === expected.length && actual.every((dir, i) => samePath(dir, expected[i]))

const log = []
function makeCtx({ skills = true } = {}) {
  const listeners = new Map()
  const logger = {
    info: (m) => log.push(['info', m]),
    warn: (m) => log.push(['warn', m])
  }
  const providers = []
  const ctx = {
    logger,
    on(evt, cb) {
      if (!listeners.has(evt)) listeners.set(evt, [])
      listeners.get(evt).push(cb)
    },
    async emitPlain(evt, ...args) {
      for (const cb of listeners.get(evt) ?? []) await cb(...args)
    },
    async emitWaterfall(evt, ...args) {
      const cbs = listeners.get(evt) ?? []
      const next = args.pop()
      const step = async (i) => {
        if (i >= cbs.length) return next()
        return cbs[i](...args, () => step(i + 1))
      }
      return step(0)
    }
  }
  // 假的 skills 服务：只记下 provider，够断言「注册了没有」。
  // skills:false 用来模拟没装 dsh-skill 的宿主 —— 注册要被跳过且不能炸。
  if (skills) {
    ctx.skills = {
      registerProvider(create) {
        const provider = create({})
        providers.push(provider)
        return () => {}
      },
      providers
    }
  }
  ctx.providers = providers
  // ctx.inject 的最小白盒：服务存在就当场回调（真 cordis 也是这样，
  // 差别只是它还会在服务换代时重跑回调）。服务不存在就**什么都不做** ——
  // 这正是插件要能活下来的情形。
  const services = () => ({
    skills: ctx.skills,
    webServer: ctx.webServer
  })
  ctx.inject = (deps, callback) => {
    const names = Array.isArray(deps) ? deps : Object.keys(deps)
    const table = services()
    if (names.some((n) => table[n] === void 0)) return { dispose() {}, then() {} }
    const fiber = callback(ctx, void 0)
    return { dispose() { if (typeof fiber === 'function') fiber() }, then() {} }
  }
  return ctx
}

function makeSession({ origin = 'user', delegationDepth = 0, id = 'sess-1' } = {}) {
  // cwd 必须与用例里的编辑路径**同一个方言**：0.3.9 起 measureDirs 会把会话 cwd
  // 当成裸 `npm test` 的管辖范围（F5），cwd 写成 `C:/work` 而编辑路径写 `C:/work/src/x.js`
  // 时两边永远不相关，于是每次测量都 cleared=0 —— 那不是插件错了，是夹具自相矛盾。
  return { id, header: { cwd: 'C:/work', origin, delegationDepth } }
}

const results = []
function check(label, pass, detail) {
  results.push({ label, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail ? '  — ' + detail : ''}`)
}

/** 跑一个 turn：先 turn/start，然后按脚本逐事件派发，每步前跑 pre-step。 */
async function runTurn(ctx, agent, { turn, steps, quietText }) {
  const session = agent.session
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn } })
  if (quietText !== void 0) {
    await ctx.emitPlain('session/event', session, {
      type: 'user/message',
      data: { id: 'u1', role: 'user', content: [{ type: 'text', text: quietText }], source: { kind: 'user' } }
    })
  }
  const injected = []
  let step = 0
  for (step = 1; step <= steps.length; step += 1) {
    const decision = await ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn, step, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
    const extra = decision.messages.filter((m) => m.source?.kind === 'dsh-better-debug')
    if (extra.length > 0) injected.push({ step, texts: extra.map((m) => m.content[0].text) })
    for (const act of steps[step - 1] ?? []) await act(session, ctx, step)
  }
  await ctx.emitPlain('session/event', session, { type: 'turn/end', data: { turn } })
  return injected
}

// ── 动作原语 ────────────────────────────────────────────────────────────

const edit = (path) => async (session, ctx) => {
  // fs/write-intent 是 waterfall：(target, actor, next)
  await ctx.emitWaterfall('fs/write-intent', path, { agent: { session } }, () => ({ ok: true }))
}

/** 原生 edit：宿主走的是 fs/edit-intent，与 write-intent 是两条不同的 waterfall。 */
const editNative = (path) => async (session, ctx) => {
  await ctx.emitWaterfall('fs/edit-intent', path, { agent: { session } }, () => void 0)
}

/** 原生 delete（apply_patch 的删除分支）：第三条 waterfall。 */
const removeNative = (path) => async (session, ctx) => {
  await ctx.emitWaterfall('fs/delete-intent', path, { agent: { session } }, () => void 0)
}

/**
 * 一条助手消息：reasoning + 正文。
 *
 * 这是「模型听了吗」的观测面 —— 注入之后模型自己写的话里有没有那条具体观察。
 * 形状照抄宿主 assistant/message：`data.message.content` 是块数组，
 * 思考块 `{type:'reasoning'}`、正文块 `{type:'text'}`，`data.turn`/`data.step` 直接可索引。
 */
const say = (text, { turn = 1, reasoning } = {}) => async (session, ctx, step) => {
  const content = []
  if (reasoning !== void 0) content.push({ type: 'reasoning', text: reasoning })
  if (text !== void 0) content.push({ type: 'text', text })
  await ctx.emitPlain('session/event', session, {
    type: 'assistant/message',
    data: {
      turn,
      step,
      message: { id: `a-${turn}-${step}-${content.length}`, role: 'assistant', content }
    }
  })
}

/** 一次工具调用 + 它的结果。结果是判「测量完没完成」的唯一依据。 */
const tool = (id, toolName, { args = {}, text = '', isError = false } = {}) => async (session, ctx, step) => {
  await ctx.emitPlain('session/event', session, {
    type: 'tool/call',
    data: { turn: 1, step, callId: id, name: toolName, arguments: args }
  })
  await ctx.emitPlain('session/event', session, {
    type: 'tool/result',
    data: {
      turn: 1,
      step,
      message: {
        id: `m-${id}`,
        role: 'tool',
        toolCallId: id,
        isError,
        source: { kind: 'tool', callId: id },
        content: [{ type: 'text', text }]
      }
    }
  })
}

/** 一次真测量：命令命中判据，结果带退出码。failing=true 也是有效测量。 */
const measure = (id, { command = 'npm test', workdir, exit = 0 } = {}) =>
  tool(id, 'ops_bash', {
    args: { command, description: '跑测试', ...(workdir === void 0 ? {} : { workdir }) },
    text: `[exit code: ${exit}]`,
    isError: false
  })

/** 一次「测量失败、但工具本身没报错」的运行：喂 O / P 用（isError=false 才进测量分支）。 */
const runFail = (id, text, { command = 'npm test' } = {}) =>
  tool(id, 'ops_bash', { args: { command, description: '跑测试' }, text, isError: false })

/** 一次不算测量的 shell：`ls` 这类「看起来动了手、其实没测」的命令。 */
const shell = (id, { command = 'ls -la', exit = 0 } = {}) =>
  tool(id, 'ops_bash', { args: { command, description: '看看目录' }, text: `[exit code: ${exit}]` })

const fail = (id, text, toolName = 'ops_read_files') =>
  tool(id, toolName, { text, isError: true })

/**
 * 一次 PTC 派发：根 run_code 的 tool/call，中间两次 log-only 的
 * tool/ptc-dispatch-start / tool/ptc-dispatch，最后根 tool/result。
 * 形状照抄 dsh-tool-executor-ptc（subCallId = `<root>:ptc:<n>`）。
 */
const ptc = (rootId, subName, subId, { args = {}, text = '', isError = false, rootText, rootError, code = 'x' } = {}) =>
  async (session, ctx, step) => {
    await ctx.emitPlain('session/event', session, {
      type: 'tool/call',
      data: { turn: 1, step, callId: rootId, name: 'run_code', arguments: { code, description: 'y' } }
    })
    await ctx.emitPlain('session/event', session, {
      type: 'tool/ptc-dispatch-start',
      data: { rootCallId: rootId, parentCallId: rootId, subCallId: subId, name: subName, arguments: args }
    })
    await ctx.emitPlain('session/event', session, {
      type: 'tool/ptc-dispatch',
      data: {
        rootCallId: rootId,
        parentCallId: rootId,
        subCallId: subId,
        name: subName,
        arguments: args,
        isError,
        content: text
      }
    })
    const rootIsError = rootError === void 0 ? isError : rootError
    await ctx.emitPlain('session/event', session, {
      type: 'tool/result',
      data: {
        turn: 1,
        step,
        message: {
          id: `m-${rootId}`,
          role: 'tool',
          toolCallId: rootId,
          isError: rootIsError,
          source: { kind: 'tool', callId: rootId },
          content: [{ type: 'text', text: rootText === void 0 ? (rootIsError ? text : '') : rootText }]
        }
      }
    })
  }

const has = (injected, needle) => injected.find((entry) => entry.texts.some((t) => t.includes(needle)))

/** 注入摘要：`step:信号` 列表，比光看条数更容易定位是哪个信号说的话。 */
const injections = (injected) =>
  injected.length === 0 ? 'none' : injected.map((entry) => `step${entry.step}`).join(',')

// ── 1. A 信号：同一文件改 3 次，第 4 步注入
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/a.js'
  const steps = [[(s, c) => edit(P)(s, c)], [(s, c) => edit(P)(s, c)], [(s, c) => edit(P)(s, c)], [], []]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hit = has(injected, '同一个文件')
  check('A: 同文件改 3 次 → 注入', hit !== void 0, hit ? `step=${hit.step}` : 'no injection')
}

// ── 2. A 反例：改 2 次不响
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/a.js'
  const steps = [[(s, c) => edit(P)(s, c)], [(s, c) => edit(P)(s, c)], [], []]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('A: 改 2 次不响', has(injected, '同一个文件') === void 0)
}

// ── 3. 评审第 1 条：edit → ls → edit → edit 仍应触发 A
//    旧实现把 `ops_bash` 一律当验证，`ls` 就把盲改计数洗白了 → 漏报。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/ls.js'
  const steps = [
    [(s, c) => edit(P)(s, c)],
    [(s, c, st) => shell('l1')(s, c, st)],
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hit = has(injected, '同一个文件')
  check('A: edit→ls→edit→edit 仍触发（ls 不算测量）', hit !== void 0, hit ? `step=${hit.step}` : 'no injection')
}

// ── 4. 反例：真测量夹在中间 → 不响（有回路的收敛不算打转）
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/converge.js'
  const steps = [
    [(s, c) => edit(P)(s, c), (s, c, st) => measure('v1')(s, c, st)],
    [(s, c) => edit(P)(s, c), (s, c, st) => measure('v2')(s, c, st)],
    [(s, c) => edit(P)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('A: 编辑间有真测量（收敛）→ 不响', injected.length === 0, `injections=${injected.length}`)
}

// ── 5. 评审第 2 条：edit → 失败的测试 → edit 不算盲改
//    失败的测试给了新事实（错在哪一行），它仍然是有效测量。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/failfast.js'
  const steps = [
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c, st) => measure('t1', { exit: 1 })(s, c, st)],
    [(s, c) => edit(P)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('A: 失败的测试仍是有效测量 → 不响', has(injected, '同一个文件') === void 0)
}

// ── 6. 「发起调用」不等于「测量完成」：只 call 不 result，不能清零
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/noreturn.js'
  const steps = [
    [(s, c) => edit(P)(s, c)],
    [
      (s, c, st) =>
        ctx.emitPlain('session/event', s, {
          type: 'tool/call',
          data: { turn: 1, step: st, callId: 'pending', name: 'ops_bash', arguments: { command: 'npm test' } }
        })
    ],
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('A: 测量没返回结果 → 不清零', has(injected, '同一个文件') !== void 0)
}

// ── 7. 评审第 7 条：无关目录的测量不清空目标文件的盲改状态
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/target.js'
  const steps = [
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c, st) => measure('other', { workdir: 'C:/other', command: 'npm test' })(s, c, st)],
    [(s, c) => edit(P)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hit = has(injected, '同一个文件')
  check('A: 别的目录测过不算这个文件的测量', hit !== void 0, hit ? `step=${hit.step}` : 'no injection')
}

// ── 8. 生成物 / 锁文件不计入盲改
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const L = 'C:/work/package-lock.json'
  const steps = [
    [(s, c) => edit(L)(s, c)],
    [(s, c) => edit(L)(s, c)],
    [(s, c) => edit(L)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('A: 锁文件/生成物不计入盲改', injected.length === 0, `injections=${injected.length}`)
}

// ── 9. B 信号：同一目标同一指纹，两次
//
// 位置漂移写成 `:42:5` / `:99:5`（0.3.6 口径）：这两段由 <path> 规则整段吃掉，
// 所以「同一个错、只是行号变了」仍然合并。旧夹具写的是 `line 42` / `line 99`，
// 那两个数字不在路径里、属于正文，新口径下会被当成不同的失败语义 —— 那是刻意的，
// 行号在正文里时就该分开（见组 66 的反例与组 65 的正例）。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const steps = [
    [(s, c, st) => fail('c1', "Error: ENOENT: no such file or directory, open 'C:/work/a.js:42:5'")(s, c, st)],
    [(s, c, st) => fail('c2', "Error: ENOENT: no such file or directory, open 'C:/work/a.js:99:5'")(s, c, st)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hit = has(injected, '同一个操作重复报错')
  check('B: 同一目标同一报错 2 次 → 注入', hit !== void 0, hit ? `step=${hit.step}` : 'no injection')
}

// ── 10. 评审第 3 条：两个不同文件各错一次 ENOENT → 不触发 B
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const steps = [
    [(s, c, st) => fail('c1', "Error: ENOENT: no such file or directory, open 'C:/work/a.js' line 42")(s, c, st)],
    [(s, c, st) => fail('c2', "Error: ENOENT: no such file or directory, open 'C:/work/b.js' line 42")(s, c, st)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('B: 不同目标各错一次 → 不触发', has(injected, '同一个操作重复报错') === void 0)
}

// ── 11. B 反例：这个 episode 之后搜过 → 不响
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const steps = [
    [(s, c, st) => fail('c1', 'TypeError: x is not a function')(s, c, st)],
    [(s, c, st) => tool('s1', 'web_search', { args: { queries: ['x is not a function'] } })(s, c, st)],
    [(s, c, st) => fail('c2', 'TypeError: x is not a function')(s, c, st)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('B: episode 之后搜过 → 不响', has(injected, '同一个操作重复报错') === void 0)
}

// ── 12. 但「搜的是别的事」不该替这个 episode 免单
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const steps = [
    [(s, c, st) => tool('s1', 'web_search', { args: { queries: ['unrelated'] } })(s, c, st)],
    [(s, c, st) => fail('c1', 'TypeError: y is not a function')(s, c, st)],
    [(s, c, st) => fail('c2', 'TypeError: y is not a function')(s, c, st)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('B: 先搜过无关问题不免疫（按 episode 判，不按全 turn）', has(injected, '同一个操作重复报错') !== void 0)
}

// ── 13. 评审第 4 条：C 不在阅读阶段打断，只上膛；下一次写入之后才开口
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/read-log.js'
  const steps = [
    [(s, c) => edit(P)(s, c)],
    [], // 读代码，静默
    [], // 还在读，应该只 arm
    [(s, c, st) => tool('r1', 'ops_read_files', { args: { path: 'C:/work/x.log' } })(s, c, st)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('C: 改完之后只在读东西 → 不打断', injected.length === 0, `injections=${injected.length}`)
}

// ── 14. C 的判据是「盲改次数」，不是「距上次改过了几步」（0.3.5 换轴）
//
// 旧判据 step - lastEditStep 的两种失效方式，下面两条反例各钉一个：
//   · 每步都改 → 差值恒为 1，永不触发（漏报）；
//   · 改 → 读一眼 → 改 → 差值恒为 2，立刻上膛（误报）。
// 实测 20 天日志里 182 条 arm 行的 gap 全部等于 2（唯一值），正是这个错轴的指纹。
{
  // 14a. 改 → 读 → 改：只有 2 次盲改，不该上膛，更不该开口。
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/read-between.js'
  const steps = [
    [(s, c) => edit(P)(s, c)],
    [(s, c, st) => tool('r1', 'ops_read_files', { args: { path: P } })(s, c, st)],
    [(s, c) => edit(P)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('C: 改→读→改（2 次盲改）不响', injected.length === 0, `injections=${injected.length}`)
}

{
  // 14b. 改 → 读三次 → 改：读数次再多也不推进判据（旧轴会一路把 gap 顶上去）。
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/read-more.js'
  const steps = [
    [(s, c) => edit(P)(s, c)],
    [(s, c, st) => tool('r1', 'ops_read_files', { args: { path: P } })(s, c, st)],
    [(s, c, st) => tool('r2', 'ops_read_files', { args: { path: P } })(s, c, st)],
    [(s, c, st) => tool('r3', 'ops_read_files', { args: { path: P } })(s, c, st)],
    [(s, c) => edit(P)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('C: 改→读×3→改（仍只有 2 次盲改）不响', injected.length === 0, `injections=${injected.length}`)
}

{
  // 14c. 跨文件连写 4 处、一次没测 → 必须响（正例：这才是 C 要抓的现场）。
  // 每个文件只改一次，所以 A（同文件连改 3 次）不会命中，命中的只能是 C。
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const steps = [
    [(s, c) => edit('C:/work/src/a.js')(s, c)],
    [(s, c) => edit('C:/work/src/b.js')(s, c)],
    [(s, c) => edit('C:/work/src/c.js')(s, c)],
    [(s, c) => edit('C:/work/src/d.js')(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hit = has(injected, '自上次测量以来')
  check('C: 跨文件盲改 4 处 → 注入', hit !== void 0, hit ? `step=${hit.step}` : 'no injection')
}

{
  // 14d. 改×2 → 测量 → 改：测量把计数清零，第三次写入不够阈值，不响。
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/measured.js'
  const steps = [
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c, st) => measure('v1')(s, c, st)],
    [(s, c) => edit(P)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('C: 改×2→测量→改 不响（测量清零盲改计数）', injected.length === 0, `injections=${injected.length}`)
}

// ── 14e. A 与 C 互斥：同一步两边都够条件时只发 A（P0-2）
//
// 守卫过去写的是 `s.fired.AC < 1`，但 fired 的累加在整轮信号收集完之后 ——
// 同一步里 A 刚 push 时 fired.A 仍是 0，守卫恒放行，A + C 一起发出去，
// 而两句话说的是同一个现场（「改了 N 次」与「改了 N 处」）。
//
// 构造：同一个文件连改 3 次 —— 第 4 步的 pre-step 上 A（同文件 3 次）与 C
// （盲改 3 处）**同一步**都够条件，断言只发 A。
//
// 旧构造是「A1 ×2 + B1 + A1」：那是 C 还要求 measureArmed && wroteWhileArmed（必须
// 上膛后再写一次）时代的写法 —— 第 4 步只上膛不开口，第 5 步才发 A。改成按
// blindWrites 直接判之后，第 4 步 C 就先开口了，这条构造不再能测「同一步互斥」。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const A1 = 'C:/work/src/mutex-a.js'
  const steps = [
    [(s, c) => edit(A1)(s, c)],
    [(s, c) => edit(A1)(s, c)],
    [(s, c) => edit(A1)(s, c)], // 同文件 3 次：下一步 A 与 C 同时成立
    [],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const aHit = has(injected, '同一个文件累计改了')
  const cHit = has(injected, '自上次测量以来')
  check('A/C 互斥：同一步两边都够条件时只发 A', aHit !== void 0 && cHit === void 0, `injections=${injections(injected)} a=${aHit !== void 0} c=${cHit !== void 0}`)
  check('A/C 互斥：只发一条，不叠成两句话', injected.length === 1, `injections=${injected.length}`)
}

// ── 14f. C 不再要求「上膛后再写一次」：攒够 noVerifyWrites 就在下一次请求前开口
//
// 两段式（measureArmed && wroteWhileArmed）的问题在真机上才看得见：183 个上膛 turn
// 里 68 个最终没开口，其中 60 个整 turn 一条注入都没有 —— 模型上膛后就去跑命令或
// 直接收工，第二次写入根本没发生。开口组的强证据转向率 10.4%、未开口组 2.9%。
// 这条用例锁住的就是「第 3 次写入之后、第 4 次请求之前必须开口」。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const steps = [
    [(s, c) => edit('C:/work/src/a.js')(s, c)],
    [(s, c) => edit('C:/work/src/b.js')(s, c)],
    [(s, c) => edit('C:/work/src/c.js')(s, c)], // 盲改 3 次：下一步就该开口
    [],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hit = has(injected, '自上次测量以来')
  check('C：攒够 3 处就在下一步开口，不需要再写一次', hit !== void 0 && hit.step === 4, hit ? `step=${hit.step}` : 'no injection')
}

// ── 15. 评审第 5 条：A 提醒 → 有效测量恢复 → 新阶段再盲改，允许第二次提醒
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/twice.js'
  const steps = [
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)], // ← 第 4 步注入 A
    [(s, c, st) => measure('v1')(s, c, st)], // 恢复：拿到测量
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)], // ← 新一轮盲改，应能再说一次
    [],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hits = injected.filter((entry) => entry.texts.some((t) => t.includes('同一个文件')))
  check('A: 恢复后可再次武装（第二次提醒）', hits.length === 2, `injections=${hits.length} at=${hits.map((h) => h.step)}`)
}

// ── 16. 但每 turn 有总预算，不能变成连击
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3, maxInjectsPerTurn: 2 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/budget.js'
  const steps = []
  for (let round = 0; round < 4; round += 1) {
    steps.push([(s, c) => edit(P)(s, c)])
    steps.push([(s, c) => edit(P)(s, c)])
    steps.push([(s, c) => edit(P)(s, c)])
    steps.push([(s, c, st) => measure(`v${round}`)(s, c, st)])
  }
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('每 turn 注入预算生效', injected.length === 2, `injections=${injected.length}`)
}

// ── 17. 评审第 6 条：present 失败不得进入交付休眠
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  // 判据换轴后这里要用「够阈值的盲改次数」而不是「隔了一步」，否则测不出 done 有没有被置上。
  // 每个文件只改一次，避免 A 先命中把 C 挡掉（C 与 A 互斥）。
  const steps = [
    [(s, c) => edit('C:/work/src/pf-a.js')(s, c)],
    [(s, c, st) => tool('p1', 'present', { text: 'present rejected: no such file', isError: true })(s, c, st)],
    [(s, c) => edit('C:/work/src/pf-b.js')(s, c)],
    [(s, c) => edit('C:/work/src/pf-c.js')(s, c)],
    [(s, c) => edit('C:/work/src/pf-d.js')(s, c)],
    [(s, c) => edit('C:/work/src/pf-e.js')(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('present 失败 → 不休眠，C 仍能开口', injected.length > 0, `injections=${injected.length}`)
}

// ── 18. present 成功 → 休眠；之后再次写入 → 重新武装
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/present-ok.js'
  const steps = [
    [(s, c, st) => edit(P)(s, c)],
    [(s, c, st) => tool('p1', 'present', { text: 'presented' })(s, c, st)],
    [],
    [],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('done-state: present 成功后不注入', injected.length === 0, `injections=${injected.length}`)
}

// ── 19. 幂等：同一局面不会每步念一次
//
// A 与 C 合一后共用 fired.AC：A 第 4 步开口，之后继续写（同一批改动、仍没测量）
// 不换一句话再说一遍 —— 这正是合一消掉的重复（旧版第 5 步会换个说法再喊一次）。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/once.js'
  const steps = [
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check(
    '幂等：A 投递一次；继续写同一批改动不再换话术重复',
    injected.length === 1 && injected[0]?.step === 4 &&
      has(injected, '同一个文件累计改了')?.step === 4 && has(injected, '自上次测量以来已经变更了') === void 0,
    `injections=${injections(injected)}`
  )
}

// ── 20. D 段例外：用户说「直接改」
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/quiet.js'
  const steps = [
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps, quietText: '别搜了，直接改' })
  check('D: 用户说直接改 → 静音', injected.length === 0, `injections=${injected.length}`)
}
// ── 20b. D 段例外必须中英双语：英文用户说同一句话，待遇必须一样。
//     修复前 QUIET_PATTERN 只有中文条目，英文指令整句不识别 → 用户明确说
//     "just do it, skip the search" 却继续被提醒，是最刺人的那种误报。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/quiet-en.js'
  const steps = [
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps, quietText: "just do it, don't search" })
  check('D: 英文「just do it」同样静音', injected.length === 0, 'injections=' + injected.length)
}

// ── 20c. 反过来也要成立：描述性提到搜索不得静音（误静音比漏静音更贵）。
// noVerifyWrites 放宽，只看 A 是否照常开口；C 的时机由 F4 组单独验证。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 20 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/quiet-neg.js'
  const steps = [
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, {
    turn: 1,
    steps,
    quietText: 'I searched before editing, here is what I found'
  })
  check('D: 描述性提到搜索不静音（反例）', injected.length === 1, 'injections=' + injected.length)
}

// ── 21. 子会话不管
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession({ origin: 'subagent', delegationDepth: 1 }) }
  const P = 'C:/work/src/sub.js'
  const steps = [
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('子会话跳过', injected.length === 0, `injections=${injected.length}`)
}

// ── 22. 阈值可调
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 5 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/threshold.js'
  const steps = [
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('阈值 5：改 3 次不响', has(injected, '同一个文件') === void 0)
}

// ── 23. decayEditsOnVerify:false → 退回旧行为（测量也不清零）
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3, decayEditsOnVerify: false })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/converge-old.js'
  const steps = [
    [(s, c) => edit(P)(s, c), (s, c, st) => measure('v1')(s, c, st)],
    [(s, c) => edit(P)(s, c), (s, c, st) => measure('v2')(s, c, st)],
    [(s, c) => edit(P)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('decayEditsOnVerify:false → 收敛仍响（可回滚）', has(injected, '同一个文件') !== void 0)
}

// ── 24. enabled:false 不安装任何 listener
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3, enabled: false })
  const agent = { session: makeSession() }
  const injected = await runTurn(ctx, agent, { turn: 1, steps: [[], []] })
  check('enabled:false 静默', injected.length === 0)
}

// ── 25. 自带技能注册 + 正文可取
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const provider = ctx.providers[0]
  const candidates = provider === void 0 ? [] : await provider.list()
  const candidate = candidates[0]
  check(
    'bundled skill 注册',
    provider !== void 0 &&
      provider.name === name &&
      candidates.length === 1 &&
      candidate.name === 'stuck-gate' &&
      candidate.provider === name &&
      candidate.source === 'bundled' &&
      candidate.rank === 600 &&
      candidate.invocation.modelInvocable === true &&
      typeof candidate.description === 'string' &&
      candidate.description.length > 0,
    provider === void 0 ? 'no provider' : `${candidate.name} rank=${candidate.rank} desc=${candidate.description.length}`
  )

  const loaded = candidate === void 0 ? void 0 : await provider.get(candidate, { signal: { aborted: false } })
  const content = loaded?.content ?? ''
  check(
    'bundled skill 正文可取且已去私有化',
    content.includes('卡住闸门') &&
      content.includes('回路存在吗') &&
      !content.includes('mnemon_document_search') &&
      !content.includes('d713a6e6') &&
      loaded?.rank === void 0 &&
      loaded?.locator === void 0,
    `content=${content.length} chars`
  )
}

// ── 26. 没有 skills 服务时不能炸，闸门照常工作
{
  const ctx = makeCtx({ skills: false })
  let threw = null
  try {
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  } catch (error) {
    threw = error
  }
  const agent = { session: makeSession() }
  const P = 'C:/work/src/noskill.js'
  const steps = [
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hit = has(injected, '同一个文件')
  check(
    'skills 服务缺失：不抛且闸门仍工作',
    threw === null && hit !== void 0,
    threw === null ? `step=${hit?.step}` : String(threw?.message)
  )
}

// ── 27. 注入文本：只陈述观察，不替模型下诊断
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/wording.js'
  const steps = [
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const text = injected[0]?.texts[0] ?? ''
  check(
    '注入文本：措辞只陈述观察 + 给恢复条件',
    text.includes('只是观察，不是结论') &&
      text.includes('恢复条件') &&
      !text.includes('检测到你在原地打转') &&
      text.includes('stuck-gate'),
    text.slice(0, 48)
  )
}

// ── 28. 工具分类与测量判据的单元级断言
{
  const cfgLike = {
    measureCommands: /(npm|pnpm)\s+(run\s+)?(test|verify)/i,
    measureIntent: /验证|测试/i
  }
  const cases = [
    [classifyTool('ops_bash', true) === 'verify', 'ops_bash + 测量 → verify'],
    [classifyTool('ops_bash', false) === 'shell', 'ops_bash 非测量 → shell'],
    [classifyTool('skill') === 'method', 'skill → method（加载方法论是有效转向）'],
    [classifyTool('web_search') === 'search', 'web_search → search'],
    [classifyTool('run_code', true) === 'other', 'run_code 永不直接算 verify（父源码不是执行事实）'],
    [classifyTool('run_code', false) === 'other', 'run_code 非测量 → other（不冒充 shell / edit）'],
    // read 曾经落进 other：READ_TOOLS 只用来判 change 行要不要记，归类没跟上，
    // 于是面板 turned.byClass.search 恒 0、other 桶被读动作灌满。
    [classifyTool('read') === 'read', 'read → read（读文件有自己的桶，不冒充 other）'],
    [classifyTool('grep') === 'read', 'grep → read'],
    [classifyTool('glob') === 'read', 'glob → read'],
    [classifyTool('ops_read_files') === 'read', 'ops_read_files → read'],
    // 顺序守卫：测量类工具即使也在 READ_TOOLS 之外，也必须是 verify 优先。
    [classifyTool('run_tests') === 'verify', 'run_tests → verify（测量优先于一切）'],
    [isMeasurement('run_code', { code: 'npm test' }, cfgLike) === false, '根 run_code 的源码文本不是执行事实'],
    [
      isMeasurement('run_code', { code: '// 测试\nconst x = 1', description: '测试' }, cfgLike) === false,
      'run_code 只提到测试不算测量（measureIntent 不参与）'
    ],
    [isMeasurement('ops_bash', { command: 'npm test' }, cfgLike) === true, 'npm test 是测量'],
    [isMeasurement('ops_bash', { command: 'ls -la' }, cfgLike) === false, 'ls 不是测量'],
    [isMeasurement('ops_bash', { command: 'npm test', description: 'x' }, cfgLike) === true, '命令命中即可'],
    [isMeasurement('lsp_diagnostics', {}, cfgLike) === true, 'lsp_diagnostics 恒为测量'],
    // 反例：宿主没装 dsh-lsp-actions 时这个工具不存在，判定表不该因此变化 ——
    // 但也**不能**把别的工具名当成硬测量。三个真正恒定的名字逐个钉住，
    // 免得哪天有人把 verify 也一起删了还以为只是清理死代码。
    [isMeasurement('verify', {}, cfgLike) === true, 'verify 恒为测量'],
    [isMeasurement('run_tests', {}, cfgLike) === true, 'run_tests 恒为测量'],
    [isMeasurement('run_test', {}, cfgLike) === true, 'run_test 恒为测量'],
    [isMeasurement('ops_read_files', {}, cfgLike) === false, '只读工具不是测量'],
    // 跑探针脚本 = 测量。
    //
    // 这一组守的是 2026-12-02 13:17 的真机事故：模型写完 `_probe_body.py` 立刻
    // 执行 `cd "…/江苏省英才计划" && "…/python/python.exe" _probe_body.py`，
    // 拿到了「每篇末尾有空段落」这个新事实，但命令里一个白名单关键词都没有，
    // 于是 measure 行根本没落盘、面板显示 `—`、还把它算成 class=shell。
    // 判据仍是两道闸：必须是脚本文件（带源码扩展名）+ 词干带探针语义。
    [
      isMeasurement(
        'ops_bash',
        {
          command:
            'cd "C:\\Users\\Lyonl\\Desktop\\学习\\江苏省英才计划" && "C:\\Users\\Lyonl\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\python\\python.exe" _probe_body.py'
        },
        cfgLike
      ) === true,
      '跑本会话写的探针脚本是测量（真机原命令）'
    ],
    [isMeasurement('ops_bash', { command: 'node probe.mjs' }, cfgLike) === true, 'node probe.mjs 是测量'],
    [
      isMeasurement('ops_bash', { command: 'pwsh -NoProfile -File .\\verify.ps1' }, cfgLike) === true,
      'pwsh -File verify.ps1 是测量（跳过 -File 选项）'
    ],
    [
      isMeasurement('ops_bash', { script_path: '_probe_body.py' }, cfgLike) === true,
      '只给 script_path 也认（不要求命令行形态）'
    ],
    [
      isMeasurement('ops_bash', { command: 'python _rewrite_b.py' }, cfgLike) === false,
      '跑改写脚本不是测量（不产生新事实，认了等于洗白 C）'
    ],
    [
      isMeasurement('ops_bash', { command: 'grep -rn "x" _probe_body.py' }, cfgLike) === false,
      '读探针文件不是测量（ls 当验证的翻版）'
    ],
    [
      isMeasurement('ops_bash', { command: 'git commit -m "_probe.py"' }, cfgLike) === false,
      '命令行里出现探针文件名不等于跑它'
    ],
    [isMeasurement('ops_bash', { command: `python -c "print(1)"` }, cfgLike) === false, 'python -c 不是测量'],
    [isMeasurement('ops_bash', { command: 'python -m pip install x' }, cfgLike) === false, 'python -m 不是测量'],
    [isMeasurement('ops_bash', { command: `node -e "1+1"` }, cfgLike) === false, 'node -e 不是测量'],
    // cfg 缺 measureScripts 时不能崩：isMeasurement 是导出的公共判据，
    // 外部调用方只传 measureCommands/measureIntent（本组 cfgLike 就是两字段）。
    [isMeasurement('ops_bash', { command: 'node probe.mjs' }, cfgLike) === true, 'cfg 缺 measureScripts 走默认值不崩'],
    [
      isMeasurement(
        'run_code',
        { code: 'await tools.bash({ command: "python _probe_body.py" })' },
        cfgLike
      ) === false,
      'run_code 源码提到探针不算测量；实际派发 ops_bash 才由子调用判定'
    ],
    [
      isMeasurement(
        'run_code',
        { code: 'const s = "python _probe_body.py"; // python _probe_body.py' },
        cfgLike
      ) === false,
      'run_code 里字符串/注释提到探针不算测量（父代码一律不判）'
    ],
    [exitCodeOf('[exit code: 2]') === 2, 'exit code 解析'],
    [exitCodeOf('exited with status 1') === 1, 'exit status 1'],
    [exitCodeOf('no code here') === void 0, '无退出码返回 undefined'],
    [exitCodeOf('self-test printed [exit code: 0]\n[exit code: 1]') === 1, '末尾真实退出码覆盖早先假标记'],
    [exitCodeOf('[exit code: 1] retry succeeded\n[exit code: 0]') === 0, '末尾成功退出码覆盖早先失败记录'],
    [exitCodeOf('[exit code: 2]\nexited with status 0') === 2, '方括号标记优先于正文里的 alternate 文本'],
    [exitCodeOf('first exited with code 1, finally exited with status 0') === 0, 'alternate 退出码取最后一条'],
    [
      errorTargetOf("ENOENT: open 'C:/work/a.js'") !== errorTargetOf("ENOENT: open 'C:/work/b.js'"),
      '不同路径不同目标'
    ],
    [
      errorTargetOf("ENOENT: open 'C:/work/a.js' line 42") === errorTargetOf("ENOENT: open 'C:/work/a.js' line 99"),
      '同路径不同行号同目标'
    ]
  ]
  const bad = cases.filter(([pass]) => !pass).map(([, label]) => label)
  check('工具分类 / 测量判据 / 指纹目标', bad.length === 0, bad.length === 0 ? `${cases.length} 项` : bad.join(', '))
}

// ── 28a2. 测量判据必须自己说「凭什么算测量」（rule / confidence）
//
// 这一条守的是真机日志里 179/179 条 `measure` 行全部写 `rule=legacy-measurement` 的事故：
// `isMeasurement` 只回布尔，调用方从没给 `call.rule` 赋值，于是 `execution.js` 的
// `?? 'legacy-measurement'` 兜底命中。后果有两层 ——
//   · 读日志的人会以为所有测量都来自旧模糊判据（实际上全是命令白名单命中）；
//   · 最弱的一条判据（`description` 自称在测量）与最强的一条（专用测量工具）
//     过去都记 `confidence=high`，面板无法区分「真跑了测试」与「模型说它在测」。
// 所以 rule 必须按证据强度排序、confidence 必须跟着判据走。
{
  // 自带一份最小 cfg：`isMeasurement` / `measureVerdict` 是导出的公共判据，
  // 外部调用方只传 measureCommands + measureIntent（与 28 节同形）。
  const cfgLike = {
    measureCommands: /(npm|pnpm)\s+(run\s+)?(test|verify)/i,
    measureIntent: /验证|测试/i
  }
  const v = (name, args) => measureVerdict(name, args, cfgLike)
  const cases = [
    // 强判据 → high
    [v('run_tests', {}).rule === 'hard-tool', '专用测量工具 → hard-tool'],
    [v('run_tests', {}).confidence === 'high', 'hard-tool 是 high'],
    [v('ops_bash', { command: 'npm test' }).rule === 'command-whitelist', 'npm test → command-whitelist'],
    [v('ops_bash', { script_path: 'npm test' }).rule === 'script-whitelist', 'script_path 命中 → script-whitelist'],
    [v('ops_bash', { command: 'node probe.mjs' }).rule === 'probe-script', 'node probe.mjs → probe-script'],
    [v('ops_bash', { command: 'node x.mjs' }).rule === 'not-measurement', '没有测量证据 → not-measurement'],
    [
      ['await tools.bash({ command: "npm test" })', 'await tools.bash({ command: "node probe.mjs" })', 'await tools.bash({ command: "npm test || true" })']
        .every((code) => {
          const out = v('run_code', { code })
          return out.rule === 'ptc-root' && out.confidence === 'none' && out.measure === false && out.obtains === false && out.verifies === false
        }),
      'run_code 父源码无论写什么命令都不是测量；等真实子派发事件再判'
    ],
    // 弱判据 → low：只有一句 description 作证，它开口时 C 会被洗白
    [
      v('ops_bash', { command: 'node x.mjs', description: '运行测试验证' }).rule === 'description-intent',
      '只有自称在测量 → description-intent'
    ],
    [
      v('ops_bash', { command: 'node x.mjs', description: '运行测试验证' }).confidence === 'low',
      'description-intent 必须是 low（不能与命令白名单同级）'
    ],
    // 反例：description 自称测量 + ls 不算（老规则不能丢）
    [v('ops_bash', { command: 'ls -la', description: '测试一下' }).measure === false, 'ls + 自称测量 仍不算'],
    // 反例：非测量工具的 rule 必须是 not-measurement，不能空着让兜底生效
    [v('ops_read_files', {}).rule === 'not-measurement', '只读工具 → not-measurement'],
    [v('ops_read_files', {}).measure === false, '只读工具 measure=false'],
    // isMeasurement 必须与 measureVerdict 完全同源（否则两套判据会漂移）
    [isMeasurement('ops_bash', { command: 'npm test' }, cfgLike) === v('ops_bash', { command: 'npm test' }).measure,
      'isMeasurement 与 measureVerdict 同源'],
    [isMeasurement('ops_bash', { command: 'ls' }, cfgLike) === v('ops_bash', { command: 'ls' }).measure,
      'isMeasurement 与 measureVerdict 同源（反例）']
  ]
  const bad = cases.filter(([pass]) => !pass).map(([, label]) => label)
  check('测量判据带 rule / confidence', bad.length === 0, bad.length === 0 ? `${cases.length} 项` : bad.join(', '))
}

// ── 28b. 路径语义必须与平台无关
//
// 这一条守的是一个真事故：入口闸原本用 `node:path` 的 `isAbsolute`，
// 在 Linux/macOS 上 `isAbsolute('C:/work/a.js')` 是 false，于是所有写入被
// 静默丢弃，A/C 两个信号彻底失效 —— 换台电脑就不好使，而 Windows 开发机上
// 永远看不出来。下面同时断言两种方言，并在 `npm run test:posix` 里把整个
// 套件再跑一遍（把 `node:path` 换成 posix 实现）。
{
  const cases = [
    [isAbsPath('C:/work/a.js') === true, 'C:/ 方言'],
    [isAbsPath('C:\\\\work\\\\a.js') === true, 'C:\\\\ 方言'],
    [isAbsPath('/home/u/a.js') === true, 'POSIX /'],
    [isAbsPath('//server/share/a.js') === true, 'UNC //server/share'],
    [isAbsPath('src/a.js') === false, '相对路径不算绝对'],
    [isAbsPath('./a.js') === false, './a.js 不算绝对'],
    [isAbsPath('') === false, '空串不算绝对'],
    [isAbsPath(void 0) === false, 'undefined 不算绝对']
  ]
  const bad = cases.filter(([pass]) => !pass).map(([, label]) => label)
  check('isAbsPath 同时认 C:/ 与 / 两种方言', bad.length === 0, bad.length === 0 ? `${cases.length} 项` : bad.join(', '))
}

// ── 28c. 日志文件默认值：装完就有数据，不用先配置
{
  const home = process.env.DSH_HOME
  const savedDshHome = home
  // 这一段测的就是「默认路径长什么样」，必须关掉测试进程守卫（见 isTestProcess）。
  const savedTestFlag = process.env.BETTER_DEBUG_TEST
  process.env.BETTER_DEBUG_TEST = '0'
  delete process.env.DSH_HOME
  const fallback = resolveLogFile({})
  const viaHome = resolveLogFile({ logFile: '~/x.log' })
  const explicitOff = resolveLogFile({ logFile: '' })
  const falseOff = resolveLogFile({ logFile: false })
  const verbatim = resolveLogFile({ logFile: 'C:/tmp/x.log' })
  // DSH_HOME 被写成相对路径时，日志也跟着相对 → 会落到「进程当时的 cwd」，
  // 而插件跑在 DSH 主机进程里，那个 cwd 由用户从哪儿启动决定，事后没人猜得到。
  process.env.DSH_HOME = 'relhome'
  const relHome = resolveLogFile({})
  process.env.DSH_HOME = ''
  const emptyHome = resolveLogFile({})
  if (savedDshHome !== void 0) process.env.DSH_HOME = savedDshHome
  else delete process.env.DSH_HOME
  if (savedTestFlag !== void 0) process.env.BETTER_DEBUG_TEST = savedTestFlag
  else delete process.env.BETTER_DEBUG_TEST

  const cases = [
    [fallback.includes('.dsh') && fallback.endsWith('better-debug.log') && !fallback.includes('dsh-better-debug.log'), '不写 logFile → 默认落盘，且文件名与文档一致'],
    [!viaHome.includes('~') && viaHome.endsWith('x.log'), '~ 被展开'],
    [explicitOff === '', '空串 = 显式关闭'],
    [falseOff === '', 'false = 显式关闭'],
    [verbatim === 'C:/tmp/x.log', '绝对路径原样使用'],
    [isAbsPath(relHome), 'DSH_HOME 是相对路径 → 日志仍解析成绝对路径'],
    [relHome.endsWith('better-debug.log'), '相对 DSH_HOME 的文件名不变'],
    [isAbsPath(emptyHome) && emptyHome.includes('.dsh'), 'DSH_HOME 为空串 → 退回 ~/.dsh']
  ]
  const bad = cases.filter(([pass]) => !pass).map(([, label]) => label)
  check('resolveLogFile 四种写法', bad.length === 0, bad.length === 0 ? `${cases.length} 项` : bad.join(', '))
}

// ── 28c2. 测试进程不写默认路径
//
// 2026-11-28 的污染就是从这里进来的：一次没传 logFile 的 apply 走了默认分支，
// 3 526 行 fixture 混进生产日志，面板 31.5% 的会话变成测试数据。
{
  const saved = process.env.BETTER_DEBUG_TEST
  const savedHome = process.env.DSH_HOME
  delete process.env.DSH_HOME

  process.env.BETTER_DEBUG_TEST = '1'
  const guarded = resolveLogFile({})

  process.env.BETTER_DEBUG_TEST = '0'
  const unguarded = resolveLogFile({})

  // 显式路径不受守卫影响 —— 测试自己指定 tmpdir 时必须照写。
  process.env.BETTER_DEBUG_TEST = '1'
  const explicit = resolveLogFile({ logFile: 'C:/tmp/explicit.log' })

  if (saved !== void 0) process.env.BETTER_DEBUG_TEST = saved
  else delete process.env.BETTER_DEBUG_TEST
  if (savedHome !== void 0) process.env.DSH_HOME = savedHome
  else delete process.env.DSH_HOME

  const cases = [
    [guarded === '', '测试进程 + 默认路径 → 不落盘'],
    [unguarded.endsWith('better-debug.log'), 'BETTER_DEBUG_TEST=0 → 默认路径照常'],
    [explicit === 'C:/tmp/explicit.log', '测试进程 + 显式路径 → 照写（不误伤测试）']
  ]
  const bad = cases.filter(([pass]) => !pass).map(([, label]) => label)
  check('resolveLogFile 测试守卫', bad.length === 0, bad.length === 0 ? `${cases.length} 项` : bad.join(', '))
}

// ── 28d. 大小写折叠按平台判，不无条件 toLowerCase()
//
// Windows/macOS 默认文件系统不区分大小写，Linux 区分。折叠错了的后果不对称：
// 该折叠却不折叠 = 同一个文件被当成两个（A 漏报）；不该折叠却折叠 = 两个不同
// 文件被当成一个（B 误报，狼来了）。误报才是这道闸门最不能犯的错，所以只在
// win32/darwin 折叠。这里断言的是「折叠行为与 CASE_INSENSITIVE 一致」，
// 而不是某个固定结果 —— 因为在 test:posix 轮里 process.platform 仍然是 win32。
{
  const upper = errorTargetOf("ENOENT: open 'C:/Work/A.js' line 1")
  const lower = errorTargetOf("ENOENT: open 'c:/work/a.js' line 1")
  const same = upper === lower
  const cases = [
    [same === CASE_INSENSITIVE, `折叠与平台一致（platform=${process.platform}, fold=${CASE_INSENSITIVE}）`],
    // 数字归一化与分隔符归一化必须与大小写无关，永远成立
    [errorTargetOf("open 'C:/work/a.js:12'") === errorTargetOf("open 'C:\\work\\a.js:99'"), '分隔符与行号归一化']
  ]
  const bad = cases.filter(([pass]) => !pass).map(([, label]) => label)
  check('大小写折叠只在不区分大小写的平台上发生', bad.length === 0, bad.length === 0 ? `${cases.length} 项` : bad.join(', '))
}

// ── 28e. 静态 inject 必须是空的
//
// 这条守的是一个真事故：原本写 `export const inject = ['skills']`，而 cordis 的
// `Fiber._refresh()` 只要 inject 里有一个服务拿不到，就把 epoch 置成 INACTIVE 并
// **直接不执行 apply** —— 没有报错、没有日志、面板里看起来装好了，实际一行没跑。
// `skills` 由 @deepseek-ai/dsh-skill 提供，裁剪过的 profile / 别的发行版可能没有；
// 而闸门本身根本不需要它。两个可选服务一律走 ctx.inject 动态订阅。
check(
  '静态 inject 为空（可选服务不得阻塞加载）',
  Array.isArray(inject) && inject.length === 0,
  JSON.stringify(inject)
)

// ── 28f. skills / webServer 都不在时，apply 仍然把闸门装好
{
  const ctx = makeCtx({ skills: false })
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/bare.js'
  const steps = [[(s, c) => edit(P)(s, c)], [(s, c) => edit(P)(s, c)], [(s, c) => edit(P)(s, c)], []]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hit = has(injected, '同一个文件')
  check('宿主没有 skills / webServer：闸门照常装好', hit !== void 0, hit ? `step=${hit.step}` : 'no injection')
}

// ── 28g. bundle patch 必须是「纯 insert 行」，否则市场点启用没反应
//
// DshMarket 的热挂载只重放纯 insert 行（dshmarket/lib/hot.js 的 scanPatch()）：
// 一撞上 `config:` 就把整份 patch 标成 blocker:'config'，市场提示「重启后由
// bundle 层按原样加载」——新用户点「启用」看不到任何反馈，最像插件坏了。
// 因此包内 patch 只留 id + name；默认值全在 normalizeConfig() 里。
{
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const rows = []
  const keys = new Set()
  for (const raw of patch.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trimEnd()
    if (line.trim() === '' || /^-\s+insert:\s*$/.test(line)) continue
    const id = /^\s+-\s+id:\s*(\S+)\s*$/.exec(line)
    if (id !== null) {
      rows.push({ id: id[1] })
      continue
    }
    const key = /^\s*(?:-\s+)?([A-Za-z_][\w-]*)\s*:/.exec(line)
    if (key !== null) {
      keys.add(key[1])
      if (rows.length > 0 && key[1] === 'name') rows[rows.length - 1].name = line.split(':').slice(1).join(':').trim()
    }
  }
  const onlyIdName = [...keys].every((key) => key === 'id' || key === 'name')
  check(
    'bundle patch 只有 id/name（带 config 会让市场无法热挂载）',
    onlyIdName && rows.length === 1 && rows[0].id === 'better-debug' && rows[0].name === 'dsh-better-debug',
    `keys=${[...keys].join(',')} rows=${JSON.stringify(rows)}`
  )
  // 这条守的是「打出去的 tarball 里是 LF」，而 npm pack 直接读工作区文件，
  // 所以工作区是 CRLF 就等于发了个坏包。CRLF 从哪来：Windows 上
  // core.autocrlf=true（GitHub Actions 的 windows runner 默认就是）会把
  // checkout 出来的文件全转成 CRLF —— 仓库里没有 .gitattributes 时必现。
  // 修法是仓库根目录的 .gitattributes 里 `cordis.patch.yml text eol=lf`，
  // 不是放宽这条断言：断言红了说明真要发出去的包是坏的。
  const crlf = /\r/.test(patch)
  check(
    'bundle patch 是 LF（CRLF 会让市场的注释剥离失效，永远读成含 config）',
    crlf === false,
    crlf
      ? 'contains CR —— 检查 .gitattributes 里 cordis.patch.yml 是否 eol=lf，以及本地 core.autocrlf'
      : 'LF'
  )
}

// ── 28h. DSH 版本范围必须写在顶层 engines.dsh
//
// 这条守的是又一个「声明了但没人读」：
//   · 宿主 @deepseek-ai/dsh-app-boot 的 unmetRequirements() 读的是
//     `Object.hasOwn(fields,'engines') ? fields.engines.dsh : …`，
//   · 市场的 dshmarket/lib/verify.js:252 读的也是 `manifest.engines?.dsh`，
//   · 市场每日 probe 回填的 enginesDsh 也取自 manifest.engines.dsh。
// 把范围写在 dsh.engines.dsh（读起来更"DSH 味道"）没有任何代码读它 —— 实测
// evaluatePluginCompatibility({engines:{dsh:'>=9.0.0'}}) 会被拦下，而同样不满足的
// 嵌套写法返回 undefined（视为满足）。后果不是崩溃，是宿主/市场永远不会因为
// 版本太旧而拒装，装上去才在运行期炸。
{
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const range = pkg.engines?.dsh
  check(
    'package.json 的 DSH 版本范围写在顶层 engines.dsh（宿主与市场只读这个位置）',
    typeof range === 'string' && range.trim() !== '',
    `engines.dsh=${JSON.stringify(range)}`
  )
  const dead = pkg.dsh?.engines?.dsh
  check(
    '没有残留的 dsh.engines.dsh 死声明（没有代码读这个位置）',
    dead === undefined,
    `dsh.engines.dsh=${JSON.stringify(dead)}`
  )
  check(
    'engines.node 仍然声明（npm install 时要读）',
    typeof pkg.engines?.node === 'string' && pkg.engines.node.trim() !== '',
    `engines.node=${JSON.stringify(pkg.engines?.node)}`
  )
}

// ── 28i. 真实 ESM 栈是 file:/// URL，不能把所有栈塌成一个 episode
//
// 这条守的是「在 Windows 开发机上写、到真项目里就误报」的形态：node 抛异常时栈里
// 写的是 `file:///C:/Users/.../a.mjs:12:29`，而路径正则先撞上 scheme 里的 `e:`，
// 于是目标被认成 `"e:///c"` —— 三个不同文件的报错全塌成同一个 episode，B 信号对
// 任何「不同文件各错一次」都误报。同一个正则还把路径里的数字归一（`a1.js` 与
// `a2.js` 变成同一个），那是另一种塌陷。
{
  const alphaStack =
    "TypeError: Cannot read properties of undefined (reading 'x')\n" +
    '    at parse (file:///C:/Users/u/proj/alpha/lib/parse.mjs:12:29)\n' +
    '    at file:///C:/Users/u/proj/alpha/index.mjs:2:1'
  const betaStack = alphaStack.replace(/alpha/g, 'beta').replace('parse.mjs', 'other.mjs')
  const posixStack =
    "TypeError: boom\n    at f (file:///home/u/proj/alpha/lib/parse.mjs:9:11)"

  const cases = [
    [samePath(errorTargetOf(alphaStack), 'C:/Users/u/proj/alpha/lib/parse.mjs'), `windows 栈取出真路径（得到 ${errorTargetOf(alphaStack)}）`],
    [errorTargetOf(alphaStack) !== errorTargetOf(betaStack), '两个不同文件不是同一个目标'],
    [samePath(errorTargetOf(posixStack), '/home/u/proj/alpha/lib/parse.mjs'), `posix 栈取出真路径（得到 ${errorTargetOf(posixStack)}）`],
    [
      errorTargetOf("ENOENT: open 'C:/work/src/a1.js'") !== errorTargetOf("ENOENT: open 'C:/work/src/a2.js'"),
      '路径里的数字不归一（a1.js ≠ a2.js）'
    ],
    [
      errorTargetOf("ENOENT: open 'C:/work/proj1/a.js'") !== errorTargetOf("ENOENT: open 'C:/work/proj2/a.js'"),
      '目录名里的数字不归一（proj1 ≠ proj2）'
    ],
    [samePath(errorTargetOf('file:///C:/a/b.mjs:12:29'), 'C:/a/b.mjs'), '行号列号仍然剥掉'],
    [
      errorTargetOf('file:///C:/a/b.mjs:12:29') === errorTargetOf('file:///C:/a/b.mjs:99:3'),
      '同一文件不同行号仍是同一目标'
    ]
  ]
  const bad = cases.filter(([pass]) => !pass).map(([, label]) => label)
  check('file:/// 栈与路径内数字（目标识别）', bad.length === 0, bad.length === 0 ? `${cases.length} 项` : bad.join(', '))

  // 指纹同样要认 file:///，否则行号抖动之下指纹全是同一个
  const fpAlpha = errorFingerprint(alphaStack)
  const fpAlphaAgain = errorFingerprint(alphaStack.replace(':12:29', ':77:4'))
  check('file:/// 栈的指纹稳定（同文件不同行号同指纹）', fpAlpha === fpAlphaAgain, `${fpAlpha} / ${fpAlphaAgain}`)
}

// ── 28j. 端到端：两个不同文件的报错不得触发 B
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const stack = (dir) =>
    "TypeError: Cannot read properties of undefined (reading 'x')\n" +
    `    at parse (file:///C:/Users/u/projects/${dir}/lib/parse.mjs:12:29)`
  const steps = [
    [(s, c) => fail('c1', stack('alpha'))(s, c)],
    [(s, c) => fail('c2', stack('beta'))(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('B: 两个不同文件的真实栈不触发（不能塌成一个 episode）', injected.length === 0, `injections=${injected.length}`)
}

// ── 28j-2. 端到端：同一个文件的同一个报错吃两次，B 必须响
//
// 与 28j 成对：上面证明「不塌」，这条证明「没被顺手关掉」。只做前者的话，
// 把 B 整个禁掉也能绿。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const stack =
    "TypeError: Cannot read properties of undefined (reading 'x')\n" +
    '    at parse (file:///C:/Users/u/projects/alpha/lib/parse.mjs:12:29)'
  const steps = [
    [(s, c) => fail('d1', stack)(s, c)],
    [(s, c) => fail('d2', stack.replace(':12:29', ':12:31'))(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check(
    'B: 同一文件同一报错两次仍然触发',
    injected.length === 1 && Boolean(has(injected, '同一个操作重复报错')),
    `injections=${injected.length}`
  )
}

// ── 28k. 测量的管辖范围必须认 `cd <dir> && …` 这种真实写法
//
// 这条守的是一个真事故：`measureDirs` 把命令里抓到的路径一律当**文件**取父目录，
// 于是 `cd /home/u/projB && npm test` 被剥成 `/home/u` —— 它是 projA 的祖先，
// 一次兄弟目录的测试就把 projA 的盲改计数洗白了。而所有用例都只写 `workdir`，
// 从来没写过 `cd` 形式，所以这条一直没被测到。
{
  const cases = [
    [[...measureDirs({ command: 'cd /home/u/projB && npm test' })], ['/home/u/projB'], 'POSIX cd 绝对路径'],
    [[...measureDirs({ command: 'cd C:/work/projB && npm test' })], ['C:/work/projB'], 'Windows cd 绝对路径'],
    // `cd projB && npm test` 的管辖范围**只有 projB**：工作目录被 cd 搬走了，
    // workdir 本身不再参与。旧断言写的是 `['/home/u', '/home/u/projB']`（两个都在），
    // 那正是 E 类 P0 —— 候选里留着 workspace，任何一次在别处跑的测试都能命中它，
    // 于是「在 B 项目跑绿测试，A 项目改完没验证的记录被一起洗白」。
    [[...measureDirs({ workdir: '/home/u', command: 'cd projB && npm test' })].sort(), ['/home/u/projB'], 'cd 相对路径靠 workdir 落地（workspace 不参与）'],
    // 反向：命令**不在**开头 cd（先在本目录跑，之后才切目录）时，workspace 必须留着，
    // 否则真跑过的账清不掉 —— 方向相反，是 C 多报。
    [[...measureDirs({ workdir: '/home/u', command: 'npm test && cd projB && npm test' })].sort(), ['/home/u', '/home/u/projB'].sort(), 'cd 不在开头时 workspace 仍在管辖内'],
    [[...measureDirs({ command: 'cd projB && npm test' })], [], 'cd 相对又没有 workdir → 不猜'],
    [[...measureDirs({ workdir: '/home/u/projB', command: 'npm test' })], ['/home/u/projB'], 'workdir 原样'],
    [[...measureDirs({ command: 'npm test -- src/a.test.js' })], [], '测试文件路径不带绝对路径 → 不猜'],
    // Git Bash / MSYS 把 C 盘写成 /c：不归一就会和写入侧的 C:/ 永不相等（30j 的根因）。
    [[...measureDirs({ command: 'cd /c/work/projB && npm test' })], ['c:/work/projB'], 'MSYS 盘符方言归一'],
    [[...measureDirs({ command: 'cd /usr/local && npm test' })], ['/usr/local'], '首段不是单个字母 → 不动'],
    // WSL 把 C 盘挂在 /mnt/c：同一台机器上 bash 走 WSL、写文件走 Windows 时同样不相交。
    [[...measureDirs({ command: 'cd /mnt/c/work/projB && npm test' })], ['c:/work/projB'], 'WSL 挂载点方言归一'],
    [[...measureDirs({ command: 'cd /mnt/data/x && npm test' })], ['/mnt/data/x'], '挂载点不是单个字母 → 不动'],
    // P0：命令里的路径不能一律按文件剥父目录。`tsc -p C:/work` 的末段没有点，那是**目录**，
    // 剥成 `c:` 之后作为前缀能匹配整个 C 盘，一次测量洗白全盘（实测 4 条清到 1 条）。
    [[...measureDirs({ command: 'npx tsc --noEmit -p C:/work' })], ['C:/work'], '末段无扩展名 → 当目录'],
    [[...measureDirs({ command: 'python -m pytest C:/work/tests' })], ['C:/work/tests'], '目录参数不被当成文件'],
    [[...measureDirs({ command: 'npx vitest run C:/work/tests/a.test.ts' })], ['C:/work/tests'], '文件参数才剥一层'],
    // 期望值写原始大小写：win32 折小写比较，linux 变体逐字符比较，写 'c:' 只在 Windows 上过。
    [[...measureDirs({ command: 'npm test -- C:/a.ts' })], ['C:'], '根下文件剥出来就是盘符根（交给 settler 精确匹配）'],
    [[...measureDirs({ command: 'cd C:/ && npm test' })], ['C:'], '显式整盘：cd 分支就该给盘符根']
  ]
  const bad = cases
    .filter(([actual, expected]) => !sameDirs(actual, expected))
    .map(([, , label]) => label)
  check('measureDirs 认 cd 形式', bad.length === 0, bad.length === 0 ? `${cases.length} 项` : bad.join(', '))
}

// ── 28l. 端到端：兄弟目录的测试不得洗白这个目录的盲改
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const mine = '/home/u/projA/src/a.js'
  const steps = [
    [(s, c) => edit(mine)(s, c)],
    [(s, c) => edit(mine)(s, c)],
    [(s, c) => measure('m1', { command: 'cd /home/u/projB && npm test', exit: 0 })(s, c)],
    [(s, c) => edit(mine)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('A: 兄弟目录的测量（cd 形式）不清这个目录的盲改', injected.length > 0, `injections=${injected.length}`)
}

// ── 30. F 正例：同一个目标换出三种不同报错 → 方案层闸门开口
//
// B 只说「这一个错重复了」，F 说「这里已经换了几种错」——后者才是
// 「改来改去只换来下一个错误」的形状。两者会同时满足，所以还要断言
// B 被压掉：留着它只是把同一件事说两遍。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const at = (msg) => `${msg}\n    at parse (file:///C:/work/src/a.mjs:12:29)`
  const steps = [
    [(s, c) => fail('f1', at('TypeError: alpha is not a function'))(s, c)],
    [(s, c) => fail('f2', at('RangeError: beta out of bounds'))(s, c)],
    [(s, c) => fail('f3', at('SyntaxError: gamma unexpected token'))(s, c)],
    [(s, c) => fail('f4', at('TypeError: alpha is not a function'))(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hit = has(injected, '种不同报错')
  check('F: 同一目标三种指纹四次报错 → 注入 F', injected.length === 1 && Boolean(hit), `injections=${injected.length}`)
  check(
    'F: 命中时压掉 B（同一件事不说两遍）',
    Boolean(hit) && !hit.texts.some((t) => t.includes('同一个操作重复报错')),
    hit ? hit.texts[0].slice(0, 40) : 'no inject'
  )
}

// ── 30b. F 的重新武装：搜过之后，换一个目标再堆出新族，必须能再响一次
//
// 这条守的是一个真实死代码：重新武装原先写在「同族又错一次」的分支里，
// 而族一旦被搜索过，收集端就用同一个条件把它整族跳过 —— 减 fired.F 永远读不到。
//
// 每族的三条报错必须**真的不同**：指纹会把数字归一成 <n>，靠 alpha-1 / alpha-2
// 编号是造不出第二种指纹的（实测踩过，整族只剩一个指纹，F 永远不亮）。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const at = (file, msg) => `${msg}\n    at parse (file:///C:/work/src/${file}:3:11)`
  const alpha = [
    at('a.mjs', 'TypeError: alpha is not a function'),
    at('a.mjs', 'RangeError: alpha out of bounds'),
    at('a.mjs', 'SyntaxError: alpha unexpected token')
  ]
  const beta = [
    at('b.mjs', 'TypeError: beta is not a function'),
    at('b.mjs', 'RangeError: beta out of bounds'),
    at('b.mjs', 'SyntaxError: beta unexpected token')
  ]
  const steps = [
    [(s, c) => fail('g1', alpha[0])(s, c)],
    [(s, c) => fail('g2', alpha[1])(s, c)],
    [(s, c) => fail('g3', alpha[2])(s, c)],
    [(s, c) => fail('g4', alpha[0])(s, c)],
    [(s, c) => tool('g5', 'web_search', { args: { query: 'TypeError alpha' }, text: 'ok' })(s, c)],
    [(s, c) => fail('g6', beta[0])(s, c)],
    [(s, c) => fail('g7', beta[1])(s, c)],
    [(s, c) => fail('g8', beta[2])(s, c)],
    [(s, c) => fail('g9', beta[0])(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check(
    'F: 搜索之后新目标的新族能再响一次（重新武装没写成死代码）',
    injected.length === 2,
    `injections=${injected.length}`
  )
}

// ── 31. O 正例：同一个失败绿了又回来，且每次之间都有修改 → 振荡
//
// 判据是「同一个失败回来了」，不是「颜色变了」：健康 TDD 每轮的红都是新的，
// 所以必须用同一段断言文本（数字被归一）来喂，才叫回到原地。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  // 必须带 [exit code: 1]：没有退出码时 ok 判为 true（工具没报错 = 这次跑成功了），
  // 失败的测量就变成一次成功，O 永远数不到翻转。
  const red = 'AssertionError: expected 3 to be 4\n    at C:/work/test/a.test.mjs:12:29\n[exit code: 1]'
  const file = 'C:/work/src/a.js'
  const steps = [
    [(s, c) => edit(file)(s, c), (s, c) => runFail('o1', red)(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => measure('o2')(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => runFail('o3', red)(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => measure('o4')(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => runFail('o5', red)(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => measure('o6')(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => runFail('o7', red)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hit = has(injected, '翻转了')
  check('O: 同一个失败三次回来 → 注入 O', injected.length === 1 && Boolean(hit), `injections=${injected.length}`)
  check('O: 命中时不夹带 P（每次都重新绿过，不是补丁链）', Boolean(hit) && !hit.texts.some((t) => t.includes('轮「验证失败')), hit ? hit.texts[0].slice(0, 40) : 'no inject')
}

// ── 32. P 正例：失败 → 改 → 仍失败，每一轮都换一个新的失败 → 补丁链
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const red = (n) => `AssertionError: case-${n} failed\n    at C:/work/test/a.test.mjs:4:9\n[exit code: 1]`
  const file = 'C:/work/src/a.js'
  const steps = [
    // 首轮失败只建基线（chain=0）；之后 3 轮「改 → 换错仍失败」才是 3 轮转换（chain=3）。
    [(s, c) => edit(file)(s, c), (s, c) => runFail('p0', red('zero'))(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => runFail('p1', red('one'))(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => runFail('p2', red('two'))(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => runFail('p3', red('three'))(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hit = has(injected, '轮「验证失败')
  check('P: 连续三轮修出下一个失败 → 注入 P', injected.length === 1 && Boolean(hit), `injections=${injected.length}`)
  check(
    'P: 文案指向「第 n+1 个补丁」而不是再说一次「重复」',
    Boolean(hit) && hit.texts[0].includes('第 4 个补丁'),
    hit ? hit.texts[0].slice(-60) : 'no inject'
  )
}

// ── 32b. F7：补丁链跨 turn 存活（同一会话，两个 turn）
//
// 「一轮改一处」是真实节奏：用户中途问一句、或者一轮只够跑一次验证，
// 补丁链就被 turn 边界切断了。修复前 turn/end 直接 state.delete()，
// 于是 repairChain 每 turn 从 0 重来 —— patchChainThreshold=3 要求单 turn 内
// 连打三轮才开口，真机日志里 P 只响过 1 次、F 与 O 各 0 次，就是这个轴。
//
// 首轮失败建基线（chain=0），真正的「改 → 仍失败」转换轮次拆成 2 + 1：
// turn 1 基线后再跑两轮（chain 到 2，不到阈值，不开口），
// turn 2 再跑一轮（chain 到 3）—— 开口只能发生在 turn 2。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const red = (n) => `AssertionError: case-${n} failed\n    at C:/work/test/a.test.mjs:4:9\n[exit code: 1]`
  const file = 'C:/work/src/a.js'
  const round = (n, id) => [(s, c) => edit(file)(s, c), (s, c) => runFail(id, red(n))(s, c)]

  const first = await runTurn(ctx, agent, {
    turn: 1,
    steps: [round('zero', 'p0'), round('one', 'p1'), round('two', 'p2'), []]
  })
  const second = await runTurn(ctx, agent, {
    turn: 2,
    steps: [round('three', 'p3'), []]
  })

  check(
    'F7: 补丁链前两轮在 turn 1 不开口（没到阈值）',
    first.length === 0,
    'injections=' + injections(first)
  )
  check(
    'F7: 第三轮在 turn 2 开口 —— 链跨过了 turn 边界',
    second.length === 1 && has(second, '轮「验证失败') !== void 0,
    'injections=' + injections(second)
  )
}

// ── 32c. F7 反例：跨 turn 保留的是慢变量，**不是**预算
//
// 同一条会话里第二个 turn 必须重新拥有完整的 maxInjectsPerTurn 预算与 fired 计数，
// 否则「跨 turn 保留状态」会退化成「第一个 turn 说过的事以后永远不再说」。
// 这里 turn 1 用 A 说到预算上限，turn 2 换个文件继续改 —— A 必须还能再开口。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const P = 'C:/work/src/a.js'
  const steps = [
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [(s, c) => edit(P)(s, c)],
    [],
    []
  ]
  const first = await runTurn(ctx, agent, { turn: 1, steps })
  const second = await runTurn(ctx, agent, { turn: 2, steps })

  check(
    'F7 反例: turn 1 开口之后，turn 2 的预算与 fired 都已重置（A 仍会再响）',
    first.length >= 1 && second.length >= 1 && has(second, '同一个文件') !== void 0,
    'turn1=' + injections(first) + ' turn2=' + injections(second)
  )
}

// ── 33. M 正例：同一回路连续 3 轮「改 → 验证仍失败、失败面没缩小」→ 元闸门，只发一条
//
// M 的输入不再是「插件自己的提醒有没有被搭理」（futile），而是行为轨迹：同一条测量
// 回路上连续 k 轮写入都没让失败集合缩小。这里一字不差地重复同一个失败，
// 集合既没缩小也没换现场，正好是「撞在同一层」的形状。
//
// 默认 metaGate 是 'shadow'（只算到达点、写 meta-shadow 行、不注入），
// 所以**正例必须显式开 inject**，否则永远拿不到注入。
{
  const ctx = makeCtx()
  apply(ctx, {
    logFile: '',
    repeatEditThreshold: 20,
    repeatErrorThreshold: 20,
    noVerifyWrites: 20,
    metaGate: 'inject'
  })
  const agent = { session: makeSession() }
  const file = 'C:/work/src/a.js'
  const red = "TypeError: Cannot read properties of undefined (reading 'x')\n    at C:/work/src/a.js:9:3\n[exit code: 1]"
  // m0 是首次观测的基线失败（不计轮），其后 m1–m3 才是 3 轮「写入 → 失败测量仍失败」。
  // 每一步是一个动作数组；一轮 = 写一步 + 失败测量一步。
  const round = (id) => [
    [(s, c) => edit(file)(s, c)],
    [(s, c) => runFail(id, red)(s, c)]
  ]
  const steps = [[(s, c) => runFail('m0', red)(s, c)], ...round('m1'), ...round('m2'), ...round('m3'), []]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const metas = injected.filter((entry) => entry.texts.some((t) => t.includes('元观察')))
  check(
    'M: 同一失败连续 3 轮没进展 → 落元闸门（且如实说第 3 轮）',
    metas.length === 1 && metas[0].texts.some((t) => t.includes('你已经改到第 3 轮')),
    `meta=${metas.length} injections=${injected.length}`
  )
  check(
    'M: 独立成条，不夹带 A/B/C/F/O/P 的观察句',
    metas.length === 1 &&
      !metas[0].texts.some(
        (t) =>
          t.includes('同一个文件累计改了') ||
          t.includes('同一个操作重复报错') ||
          t.includes('种不同报错') ||
          t.includes('翻转了') ||
          t.includes('轮「验证失败')
      ),
    metas.length === 1 ? metas[0].texts[0].slice(0, 40) : 'no meta'
  )
  check('M: 一个 turn 只落一次', metas.length === 1, `meta=${metas.length}`)
}

// ── 34. M 反例：每次提醒之后窗口内都有验证 → futile 一直是 0，不落 M
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const file = 'C:/work/src/a.js'
  const steps = [
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c) => measure('v1')(s, c)], // 第 4 步 pre-step 落 A，随后立即验证
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c) => measure('v2')(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check(
    'M 反例：提醒后立刻验证 → 不落元闸门',
    injected.every((entry) => entry.texts.every((t) => !t.includes('元观察'))),
    `injections=${injected.length}`
  )
}

// ── 35. 反例：健康 TDD 多轮「失败 → 改 → 通过」不得触发 P / O / M
//
// 这是 F/O/P 最容易误报的形状：颜色来回变、每轮都在改、每轮都有测量。
// 差别只在于每轮的红是**新的**失败，且每轮都真的绿了。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const red = (n) => `AssertionError: case-${n} not implemented\n    at C:/work/test/a.test.mjs:4:9\n[exit code: 1]`
  const file = 'C:/work/src/a.js'
  const steps = [
    [(s, c) => edit(file)(s, c), (s, c) => runFail('t1', red(1))(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => measure('t2')(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => runFail('t3', red(2))(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => measure('t4')(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => runFail('t5', red(3))(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => measure('t6')(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('反例：健康 TDD 不触发 P / O / M', injected.length === 0, `injections=${injected.length}`)
}

// ── 36. 反例：没有写入的 flaky 交替不算振荡
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const red = 'Error: flaky\n    at C:/work/test/a.test.mjs:9:1\n[exit code: 1]'
  const steps = [
    [(s, c) => runFail('q1', red)(s, c)],
    [(s, c) => measure('q2')(s, c)],
    [(s, c) => runFail('q3', red)(s, c)],
    [(s, c) => measure('q4')(s, c)],
    [(s, c) => runFail('q5', red)(s, c)],
    [(s, c) => measure('q6')(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('反例：纯测量来回变（无写入）不触发 O', injected.length === 0, `injections=${injected.length}`)
}

// ── 37. 反例：同一条命令原地重跑、不改任何东西，不算补丁链
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const red = (n) => `Error: variant-${n}\n    at C:/work/test/a.test.mjs:2:2\n[exit code: 1]`
  const steps = [
    [(s, c) => runFail('r1', red('x'))(s, c)],
    [(s, c) => runFail('r2', red('y'))(s, c)],
    [(s, c) => runFail('r3', red('z'))(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('反例：不改只重跑不触发 P', injected.length === 0, `injections=${injected.length}`)
}

// ── 38. 反例：多文件正常重构不触发 F / O / P
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const steps = [
    [(s, c) => edit('C:/work/src/a.js')(s, c), (s, c) => measure('w1')(s, c)],
    [(s, c) => edit('C:/work/src/b.js')(s, c), (s, c) => measure('w2')(s, c)],
    [(s, c) => edit('C:/work/src/c.js')(s, c), (s, c) => measure('w3')(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('反例：多文件逐处改+测量不触发任何信号', injected.length === 0, `injections=${injected.length}`)
}

// ── 39. 配置：metaGate:false 关掉元闸门，其余信号照旧
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3, metaGate: false })
  const agent = { session: makeSession() }
  const file = 'C:/work/src/a.js'
  const stack = 'TypeError: boom\n    at C:/work/src/a.mjs:7:2'
  const steps = [
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c) => fail('n1', stack)(s, c)],
    [(s, c) => fail('n2', stack)(s, c)],
    [(s, c) => shell('n3')(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c) => shell('n4')(s, c)],
    [(s, c) => shell('n5')(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check(
    'metaGate:false → 没有元闸门，A→B 照旧独立开口（A/C 合一后 C 不再换话术重复）',
    injected.every((entry) => entry.texts.every((t) => !t.includes('元观察'))) &&
      injected.length === 2 &&
      has(injected, '同一个文件累计改了')?.step === 4 &&
      has(injected, '自上次测量以来已经变更了') === void 0 &&
      has(injected, '同一个操作重复报错')?.step === 6,
    `injections=${injections(injected)}`
  )
}

// ── 40. O 正例：交替振荡（改 A 让 B 红、改 B 让 A 红）也必须能数到
//
// 这是最常见的振荡形态：指纹按 A/B/A/B 轮换。只比对「上一个指纹」的写法在这里
// 会每次 fail 都当成新失败而清零，四面全哑（曾经的实际 bug）。
// 判据改为「绿过的失败又出现」后，A、B 都在近期集合里，第三次失败即可连续计数。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const redA = 'AssertionError: expected 3 to be 4\n    at C:/work/test/a.test.mjs:12:29\n[exit code: 1]'
  const redB = 'TypeError: cannot read properties of undefined\n    at C:/work/test/b.test.mjs:8:5\n[exit code: 1]'
  const steps = []
  for (let i = 0; i < 8; i += 1) {
    steps.push([(s, c) => edit('C:/work/src/a.js')(s, c), (s, c) => runFail(`x${i}`, i % 2 === 0 ? redA : redB)(s, c)])
    steps.push([(s, c) => edit('C:/work/src/b.js')(s, c), (s, c) => measure(`y${i}`)(s, c)])
  }
  steps.push([])
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hit = has(injected, '翻转了')
  check('O: 交替振荡（A/B 轮换）能数到翻转并注入', injected.length === 1 && Boolean(hit), `injections=${injected.length}`)
  check(
    'O: 同一轮振荡只提醒一次（不按每次 ok 重新武装）',
    injected.length === 1,
    `injections=${injected.length}`
  )
}

// ── 41. 搜索也算转向：提醒后窗口内搜索 → futile 清零（面板指标口径）
//
// 34 覆盖的是「验证」这条转向路径；搜索是另一条（外部先验），futile 账本必须同样认。
// 本组只钉 futile 账本；M 的判据已换成行为轨迹（见组 33 / 63 / 69）。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const file = 'C:/work/src/a.js'
  const search = (id) => tool(id, 'web_search', { args: { query: 'TypeError boom' }, text: 'ok' })
  const steps = [
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c, st) => search('s1')(s, c, st)], // 第 4 步 pre-step 落 A，随后搜索
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c, st) => search('s2')(s, c, st)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check(
    'M 反例：提醒后搜索也算转向 → 不落元闸门',
    injected.every((entry) => entry.texts.every((t) => !t.includes('元观察'))),
    `injections=${injected.length}`
  )
}

// ── 42–48. 0.3.0 评审的四条缺陷（每条都有在 0.3.0 上会红的形状）
//
// 共同点：这四条都**不是**本机平台差异，而是判据本身写错了。它们之所以在 0.3.0
// 的 65 条用例下全绿，是因为旧用例只构造了「该响」的形状，没构造「不该响」的形状 ——
// 与 0.2.2 那两次真机 CI 红是同一类问题（断言/用例自己拟合了开发者的习惯）。

// ── 42. P 反例：收敛中的清扫（10 → 9 → 8 → 7 个错）不得算补丁链
//
// 0.3.0 的判据只比写入序号，于是「每轮都变少」也被算成「每轮修出下一个失败」。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const lint = (n) =>
    `${Array.from({ length: n }, (_, i) => `src/f${i}.js:${i + 1}:5  error  'v${i}' is defined but never used  no-unused-vars`).join('\n')}\n\n✖ ${n} problems (${n} errors, 0 warnings)\n[exit code: 1]`
  const steps = [10, 9, 8, 7].map((n, i) => [
    (s, c) => edit('C:/work/src/f0.js')(s, c),
    (s, c) => runFail(`lint${i}`, lint(n), { command: 'npm run lint' })(s, c)
  ])
  steps.push([])
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('P 反例：失败面在收缩（10→9→8→7）不得注入', injected.length === 0, `injections=${injected.length}`)
}

// ── 43. P 反例：同一个错完全没变（改的是别的文件）不得说「修出了下一个失败」
//
// 0.3.0 在这里的文案与事实正好相反：错一个字都没变，却说「每一轮都修出了下一个失败」。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const same = 'TypeError: Cannot read properties of undefined (reading \'x\')\n    at C:/work/src/a.js:9:3\n[exit code: 1]'
  const steps = [
    [(s, c) => edit('C:/work/src/x.js')(s, c), (s, c) => runFail('same1', same)(s, c)],
    [(s, c) => edit('C:/work/src/y.js')(s, c), (s, c) => runFail('same2', same)(s, c)],
    [(s, c) => edit('C:/work/src/z.js')(s, c), (s, c) => runFail('same3', same)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  // 这里**不能**断言「总注入为 0」。
  //
  // 「同一个失败一字未变地重复三轮」确实不是补丁链（P 不该说话），但它也不是
  // 「什么都没发生」——它是「同一个错重复了三次」这个事实本身。0.3.1 把两者混成一条
  // 断言（总注入 0），于是 P 一旦按规格退出，这一整类局面就变成**所有信号都不说话**：
  // 实测连续八轮注入 0 次（深审缺陷 1）。规格应该是「P 不说话，但必须有人接管」。
  check(
    'P 反例：同一个错三连（一字未变）不得注入 P',
    !has(injected, '修出了下一个失败'),
    `signals=${injections(injected)}`
  )
  check(
    'P 反例：同一个错三连必须由「重复失败」接管（不能全沉默）',
    has(injected, '重复报错'),
    `signals=${injections(injected)}`
  )
  check('P 反例：同一个错三连不夹带 O / F / M', !has(injected, '翻转了') && !has(injected, '种不同报错') && !has(injected, '元观察'), `signals=${injections(injected)}`)
}

// ── 44. P 反例：逐个修**不同文件**的单条错误 = 换现场，不是补丁链
//
// 集合大小恒为 1、只有路径在换。0.3.0 与「只比集合大小」的中间版本都把它判成补丁链；
// 判据里必须有「换现场直接归零」这一条（宁可漏判，也不要把分头修好说成打转）。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const rows = [
    ['src/m1.ts', 2322, 'Type string is not assignable to type number'],
    ['src/m2.ts', 2304, "Cannot find name 'foo'"],
    ['src/m3.ts', 2339, "Property 'x' does not exist"],
    ['src/m4.ts', 2554, 'Expected 2 arguments, but got 1']
  ]
  const steps = rows.map(([file, code, message], i) => [
    (s, c) => edit(`C:/work/${file}`)(s, c),
    (s, c) => runFail(`tsc${i}`, `${file}(10,9): error TS${code}: ${message}\n[exit code: 2]`, { command: 'npx tsc --noEmit' })(s, c)
  ])
  steps.push([])
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check('P 反例：逐个修独立文件（换现场）不得注入', injected.length === 0, `injections=${injections(injected)}`)
}

// ── 45. F 反例：四个不同项目、抽不出目标的 tsc 错误不得塌进同一族
//
// 0.3.0 的 errorTargetOf 只认 V8 栈，tsc 的 `src/a.ts(12,9)` 返回空串 →
// familyKey 全变成 `ops_read_files|`，四个无关项目被算成「同一个目标上换了四种报错」。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const rows = [
    "projA/src/a.ts(1,1): error TS2304: Cannot find name 'foo'.",
    "projB/src/b.ts(2,1): error TS2339: Property 'x' does not exist.",
    'projC/src/c.ts(3,1): error TS2554: Expected 2 arguments, but got 1.',
    "projD/src/d.ts(4,1): error TS1005: ';' expected."
  ]
  const steps = rows.map((text, i) => [
    (s, c) => edit('C:/work/src/a.js')(s, c),
    (s, c) => fail(`fam${i}`, text)(s, c)
  ])
  steps.push([])
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hit = has(injected, '种不同报错')
  check('F 反例：四个无关项目的报错不得算作同一目标', hit === void 0, `injections=${injections(injected)}`)
}

// ── 46. errorTargetOf 必须认 ≥8 种真实编译器的报错位置写法
//
// 这条是「不要过拟合本机环境」的直接落点：旧用例里只有 V8 栈一种格式，
// 换编译器（tsc / cargo / pytest / go / mypy / webpack）就全哑。
{
  const rows = [
    ['tsc 相对路径（括号行号）', 'src/a.ts(12,9): error TS2322: Type string is not assignable', 'src/a.ts'],
    ['tsc 绝对路径', 'C:/repo/src/a.ts(12,9): error TS2322: x', 'C:/repo/src/a.ts'],
    ['C# 反斜杠路径', 'C:\\repo\\src\\a.cs(12,9): error CS0103: y', 'C:/repo/src/a.cs'],
    ['cargo', 'src/main.rs:12:9: error[E0308]: mismatched types', 'src/main.rs'],
    ['pytest', 'tests/test_a.py::test_foo FAILED', 'tests/test_a.py'],
    ['go', './main.go:12:5: undefined: Foo', './main.go'],
    ['python 绝对路径', '/home/u/repo/src/a.py:12: error: bad', '/home/u/repo/src/a.py'],
    ['webpack', 'ERROR in ./src/index.js 5:0-20', './src/index.js'],
    ['mypy', 'src/app/main.py:3: error: Incompatible return value', 'src/app/main.py'],
    ['V8 栈（file:/// URL）', '    at parse (file:///C:/work/src/a.mjs:12:29)', 'C:/work/src/a.mjs'],
    // Windows 上的编译器用的是反斜杠。相对路径这一支（REL_SOURCE）如果只认 `/`，
    // 那么在 Windows 上跑 tsc / cargo / pytest 时目标全是空串 —— 与 0.3.0 的
    // 「抽不出目标就整族塌陷」是同一个后果，只是换了触发条件。
    ['tsc 反斜杠相对路径', 'src\\lib\\a.ts(12,9): error TS2322: x', 'src/lib/a.ts'],
    ['cargo 反斜杠相对路径', 'src\\main.rs:12:9: error[E0308]', 'src/main.rs'],
    ['pytest 反斜杠相对路径', 'tests\\test_a.py::test_foo FAILED', 'tests/test_a.py']
  ]
  const bad = rows.filter(([, text, expected]) => !samePath(errorTargetOf(text), expected))
  check(
    'errorTargetOf: 13 种编译器写法都能抽出路径',
    bad.length === 0,
    bad.map(([label, text]) => `${label}→${JSON.stringify(errorTargetOf(text))}`).join(', ') || 'all ok'
  )
  // 反向：不是路径的东西不能被当成路径。`7/8`、`and/or`、`TCP/IP` 都是真出现过的噪声。
  check(
    'errorTargetOf: 分数 / 连词 / 缩写不误判成路径',
    errorTargetOf('7/8 and/or TCP/IP 12/25').length === 0,
    JSON.stringify(errorTargetOf('7/8 and/or TCP/IP 12/25'))
  )
}

// ── 47. O 反例：另一条回路变绿，不得解除这条回路的静音
//
// 0.3.0 清的是**全局** fired.O，于是任何新命令首次 ok（flips 天然是 0）都会把别人的
// 静音解除 —— 同一局面在 step 8 说一次，夹两条 `npm run lint` 的成功之后再在 step 12
// 说一次，两次文案逐字相同。静音必须属于「这一条回路」。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const red = 'AssertionError: expected 3 to be 4\n    at C:/work/test/a.test.mjs:12:29\n[exit code: 1]'
  const file = 'C:/work/src/a.js'
  const steps = []
  // 三轮「红 → 绿」：flips 走到 3
  for (let i = 0; i < 3; i += 1) {
    steps.push([(s, c) => edit(file)(s, c), (s, c) => runFail(`r${i}`, red)(s, c)])
    steps.push([(s, c) => edit(file)(s, c), (s, c) => measure(`g${i}`)(s, c)])
  }
  steps.push([(s, c) => edit(file)(s, c), (s, c) => runFail('r9', red)(s, c)]) // 第 7 步：flips 到 3
  steps.push([]) // 第 8 步 pre-step：第一次开口
  // 另一条全新回路连续两次成功 —— 0.3.0 会在这里把全局 fired.O 清零
  steps.push([(s, c) => edit(file)(s, c), (s, c) => measure('l1', { command: 'npm run lint' })(s, c)])
  steps.push([(s, c) => edit(file)(s, c), (s, c) => measure('l2', { command: 'npm run lint' })(s, c)])
  steps.push([(s, c) => edit(file)(s, c), (s, c) => runFail('r10', red)(s, c)]) // 第 11 步：flips 到 4
  steps.push([]) // 第 12 步：必须已经静音
  steps.push([])
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hits = injected.filter((entry) => entry.texts.some((t) => t.includes('翻转了')))
  check(
    'O 反例：另一条回路变绿不得解除这条回路的静音',
    hits.length === 1,
    `O 注入 ${hits.length} 次（step ${hits.map((h) => h.step).join(',') || '-'}）`
  )
}

// ── 48. F 正例：搜索之后，同一目标又堆出全新指纹，必须还能响
//
// 0.3.0 比的是族的 firstClock，一次搜索就把这一族**终生**免责 —— 与 F 想抓的
// 「改来改去只换来下一个错」正好相反。改成比 lastNewClock（最近一次真的换了个新错）。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const at = (msg) => `${msg}\n    at parse (file:///C:/work/src/a.mjs:12:29)`
  const steps = [
    [(s, c) => edit('C:/work/src/a.js')(s, c), (s, c) => fail('s1', at('TypeError: alpha is not a function'))(s, c)],
    [(s, c) => edit('C:/work/src/a.js')(s, c), (s, c) => fail('s2', at('RangeError: beta out of bounds'))(s, c)],
    [(s, c) => tool('s3', 'web_search', { args: { query: 'TypeError alpha' }, text: 'ok' })(s, c)],
    [(s, c) => edit('C:/work/src/a.js')(s, c), (s, c) => fail('s4', at('SyntaxError: gamma unexpected token'))(s, c)],
    [(s, c) => edit('C:/work/src/a.js')(s, c), (s, c) => fail('s5', at('EvalError: delta violated'))(s, c)],
    [(s, c) => edit('C:/work/src/a.js')(s, c), (s, c) => fail('s6', at('URIError: epsilon malformed'))(s, c)],
    [(s, c) => edit('C:/work/src/a.js')(s, c), (s, c) => fail('s7', at('ReferenceError: zeta not defined'))(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hit = has(injected, '种不同报错')
  check('F: 搜索之后同一目标的新指纹仍能触发（免疫不是终生的）', hit !== void 0, `injections=${injections(injected)}`)
}

// ── 49. B 的搜索基线（深审缺陷 4 的四条验收）
//
// 0.3.1 的触发条件是 `s.lastSearchClock > entry.firstClock`，而 firstClock 创建后
// 永不改变 —— 一次搜索就把这一条 episode **终生**免责：搜索之后同一个错再重复六次
// 也一条都不响。改成「记下搜索当时的计数，之后只数新攒的次数」。
//
// 四条一起测，因为单看任何一条都能用错的方式满足：
//   · 只测「搜索后 1 次不报」→ 沉默到底也能过；
//   · 只测「搜索后达阈值要报」→ 搜索后第一次就报也能过。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const boom = 'TypeError: x is not a function'
  const steps = [
    [(s, c) => fail('base-1', boom)(s, c)],
    [(s, c) => tool('base-search', 'web_search', { args: { queries: [boom] } })(s, c)],
    [(s, c) => fail('base-2', boom)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  check(
    'B 搜索基线：搜索后只再撞 1 次，还不够阈值 → 不报',
    has(injected, '同一个操作重复报错') === void 0,
    `signals=${injections(injected)}`
  )
}

{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const boom = 'TypeError: y is not a function'
  const steps = [
    [(s, c) => fail('reb-1', boom)(s, c)],
    [(s, c) => tool('reb-search', 'web_search', { args: { queries: [boom] } })(s, c)],
    [(s, c) => fail('reb-2', boom)(s, c)],
    [(s, c) => fail('reb-3', boom)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hit = has(injected, '同一个操作重复报错')
  check(
    'B 搜索基线：搜索后重新攒够 2 次 → 必须报（免疫不是终生的）',
    hit !== void 0,
    `signals=${injections(injected)}`
  )
}

{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const boom = 'TypeError: z is not a function'
  const steps = [
    [(s, c) => fail('re1', boom)(s, c)],
    [(s, c) => fail('re2', boom)(s, c)],
    [(s, c) => tool('re-search', 'web_search', { args: { queries: [boom] } })(s, c)],
    [(s, c) => fail('re3', boom)(s, c)],
    [(s, c) => fail('re4', boom)(s, c)],
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hits = injected.filter((entry) => entry.texts.some((t) => t.includes('同一个操作重复报错')))
  check(
    'B 搜索基线：报过一次之后再搜索、再攒够 → 能再说一次（且不超过两次）',
    hits.length === 2,
    `steps=${hits.map((h) => h.step).join(',') || '-'}`
  )
}

{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const boom = 'TypeError: w is not a function'
  const steps = [
    [(s, c) => fail('many-0', boom)(s, c)],
    [(s, c) => tool('many-search', 'web_search', { args: { queries: [boom] } })(s, c)],
    ...Array.from({ length: 6 }, (_, i) => [(s, c) => fail(`many-${i + 1}`, boom)(s, c)]),
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const hits = injected.filter((entry) => entry.texts.some((t) => t.includes('同一个操作重复报错')))
  // 关键：不能是 0（沉默），也不能是 3（每条重复都各说一次）。
  check(
    'B 搜索基线：搜索后连撞 6 次 → 恰好一次，不沉默也不连发',
    hits.length === 1,
    `steps=${hits.map((h) => h.step).join(',') || '-'}`
  )
}

// ── 50. 失败身份：源位置是噪声，消息里的数字是语义（第二轮深审缺陷 1）
//
// 0.3.2 对整行（路径 + 位置 + 消息）取指纹、保留全部数字，于是 `src/a.ts(12,9)` 与
// `src/a.ts(13,9)` 成了两个不同的失败。但完全相反的做法（把数字全归一成 `<n>`）
// 在 0.3.0/0.3.1 已经证明会把 `case-1` 与 `case-2` 塌成同一条。两种错都必须挡住，
// 所以这节只测行为：位置可以漂，消息里的数字不能塌。
{
  const tscLine = (line) =>
    `src/a.ts(${line},9): error TS2322: Type string is not assignable to type number\n[exit code: 2]`
  const at12 = failureSetOf(tscLine(12))
  const at13 = failureSetOf(tscLine(13))
  check(
    '失败身份：tsc 错误仅行号漂移 → 仍是同一集合（位置是噪声）',
    failureSetKey(at12) === failureSetKey(at13),
    `${failureSetKey(at12)} vs ${failureSetKey(at13)}`
  )
  // 消息里的数字必须保留：`case-1` 与 `case-2` 是两条不同的失败。
  const one = failureSetOf('AssertionError: case-1 failed\n    at C:/work/test/a.test.mjs:4:9\n[exit code: 1]')
  const two = failureSetOf('AssertionError: case-2 failed\n    at C:/work/test/a.test.mjs:4:9\n[exit code: 1]')
  check(
    '失败身份：case-1 与 case-2 不得合并成同一条（数字是语义）',
    failureSetKey(one) !== failureSetKey(two),
    `${failureSetKey(one)} vs ${failureSetKey(two)}`
  )
  // 三步一起看才是完整规格：收缩判定不能被位置漂移打断。
  const shrink = [tscLine(10), tscLine(11).replace('a.ts', 'a.ts') + '\nsrc/b.ts(3,1): error TS2322: x']
  check(
    '失败身份：错误码不变、行号变 → 集合大小不变（不会因漂移看起来像收缩）',
    failureSetOf(shrink[0]).size === 1 && failureSetOf(shrink[1]).size === 2,
    `${failureSetOf(shrink[0]).size} vs ${failureSetOf(shrink[1]).size}`
  )
}

// ── 51. Python 栈帧不是失败本体（第二轮深审缺陷 2，两个方向相反的误报）
{
  const pythonRed = (name, line = 10) =>
    `Traceback (most recent call last):\n  File "C:/work/test_a.py", line ${line}, in test_case\n    assert case == expected\nAssertionError: ${name}\n[exit code: 1]`
  const a = failureSetOf(pythonRed('case-one'))
  const b = failureSetOf(pythonRed('case-two'))
  check(
    'Python：不同断言共用同一栈帧 → 集合必须不同（否则被合并成「重复报错」）',
    failureSetKey(a) !== failureSetKey(b),
    `${failureSetKey(a)} vs ${failureSetKey(b)}`
  )
  // 异常消息必须真的进了集合：把消息行拿掉，集合身份必须变化。
  // 只断言 size === 1 是弱的 —— 0.3.2 那种「用栈帧顶替消息」的错误实现也满足它。
  const noMessage = 'Traceback (most recent call last):\n  File "C:/work/test_a.py", line 10, in test_case\n    assert case == expected\n[exit code: 1]'
  check(
    'Python：异常消息确实是集合的一部分（拿掉消息行 → 身份变化）',
    failureSetKey(a) !== failureSetKey(failureSetOf(noMessage)),
    `${failureSetKey(a)} vs ${failureSetKey(failureSetOf(noMessage))}`
  )
  // 集合里只该有**一条**，且源码回显行（逐字相同）不得混进来。
  check(
    'Python：集合只含一条（栈帧与源码回显都不进集合）',
    a.size === 1,
    `size=${a.size} ${[...a].join(' , ')}`
  )
  // 同一个断言、只有栈帧行号漂移 → 仍是同一条失败。
  const drifted = failureSetOf(pythonRed('case-one', 42))
  check(
    'Python：同一断言仅栈帧行号漂移 → 同一集合',
    failureSetKey(a) === failureSetKey(drifted),
    `${failureSetKey(a)} vs ${failureSetKey(drifted)}`
  )
  // 源码回显行（`    assert case == expected`）逐字相同，绝不能成为公共条目。
  const echoShared = [...a].filter((item) => b.has(item))
  check(
    'Python：源码回显行不得成为两条不同失败的公共条目',
    echoShared.length === 0,
    `shared=${echoShared.join(',') || 'none'}`
  )
}

// ── 52. O 用条目交集判复发（第二轮深审缺陷 3）
{
  const redAt = (file, message) => `AssertionError: ${message}\n    at C:/work/test/${file}.test.mjs:4:9\n[exit code: 1]`
  const ctxA = makeCtx()
  apply(ctxA, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agentA = { session: makeSession() }
  const steps = [
    [(s, c) => edit('C:/work/src/a1.mjs')(s, c), (s, c) => runFail('o-1', redAt('a', 'base'))(s, c)],
    [(s, c) => measure('o-2')(s, c)],
    [(s, c) => edit('C:/work/src/a2.mjs')(s, c), (s, c) => runFail('o-3', `${redAt('a', 'base')}\nExtra failure at C:/work/test/b.test.mjs:9:1`)(s, c)],
    [(s, c) => measure('o-4')(s, c)],
    [(s, c) => edit('C:/work/src/a3.mjs')(s, c), (s, c) => runFail('o-5', `${redAt('a', 'base')}\nAnother at C:/work/test/c.test.mjs:2:3`)(s, c)],
    [(s, c) => measure('o-6')(s, c)],
    [(s, c) => edit('C:/work/src/a4.mjs')(s, c), (s, c) => runFail('o-7', `${redAt('a', 'base')}\nFourth at C:/work/test/d.test.mjs:7:7`)(s, c)],
    []
  ]
  const injected = await runTurn(ctxA, agentA, { turn: 1, steps })
  const flipped = injected.filter((entry) => entry.texts.some((t) => t.includes('翻转了')))
  check(
    'O：旧失败 A 每次都伴随一条新失败回来 → 仍要认出 A 在复发',
    flipped.length >= 1,
    `steps=${flipped.map((h) => h.step).join(',') || '-'}`
  )
}

// ── 53. 失败测量必须推进幂等状态（第二轮深审缺陷 4）
{
  // 序列：失败A → 失败A（第一次 B）→ 搜索 → 失败A → 失败A（重新达阈值）→ 下一步
  // 这一段 writeSeq 与 errorSeq 都没动，只有 failSeq 会变。闸门若只看前两项，
  // 第二次 B 就被「什么都没变」挡掉（实测只注入 1 次）。
  const boom = 'AssertionError: expected 3 to be 4\n    at C:/work/test/a.test.mjs:12:29\n[exit code: 1]'
  const ctxA = makeCtx()
  apply(ctxA, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agentA = { session: makeSession() }
  const steps = [
    [(s, c) => runFail('fq-1', boom)(s, c)],
    [(s, c) => runFail('fq-2', boom)(s, c)],
    [(s, c) => tool('fq-3', 'web_search', { args: { queries: ['boom'] } })(s, c)],
    [(s, c) => runFail('fq-4', boom)(s, c)],
    [(s, c) => runFail('fq-5', boom)(s, c)],
    []
  ]
  const injected = await runTurn(ctxA, agentA, { turn: 1, steps })
  const hits = injected.filter((entry) => entry.texts.some((t) => t.includes('同一个操作重复报错')))
  check(
    '失败测量：搜索后重新达阈值 → 第二次 B 不得被幂等闸挡掉（无写入）',
    hits.length === 2,
    `steps=${hits.map((h) => h.step).join(',') || '-'}`
  )
}

// ── 53b. 解析不出条目的失败测量也要推进幂等状态（P1-11 / A4）
//
// 与 53 的区别：那一条的失败**能解析出条目**（failSetKey 非空，episode 会记账）。
// 这一条故意用解析不出任何失败行的输出（只有 `[exit code: 1]`，真实里对应 vitest
// 崩溃、输出被截断、reporter 换了格式），此时没有 episode、B 天然数不到。
// 这条原本想验的第二件事（「失败测量之后 A 再说一次」）在 D5 之后不再成立：
// 失败的测量不产生「这批改动被验证过」这个新事实 ⇒ 不重新武装 A（见 lib/index.js
// 「ok 是硬条件（D5）」）。所以这里只剩一次 A，**这是预期行为**。
//
// 本用例剩下的价值：证明解析不出条目时 failSeq 照涨（直接断言见 30e），
// 即幂等闸不会被「输出解析不出失败行」这种形态卡死。
// 断言 1 次而非 2 次是 D5 的口径变更，不是能力回退。
{
  const ctxB = makeCtx()
  apply(ctxB, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3, decayEditsOnVerify: false })
  const agentB = { session: makeSession() }
  const opaque = '[exit code: 1]'
  const steps = [
    [(s, c) => edit('C:/work/src/p1.js')(s, c)],
    [(s, c) => edit('C:/work/src/p1.js')(s, c)],
    [(s, c) => edit('C:/work/src/p1.js')(s, c)],
    [(s, c) => runFail('pf-1', opaque)(s, c)],
    []
  ]
  const injected = await runTurn(ctxB, agentB, { turn: 1, steps })
  const hits = injected.filter((entry) => entry.texts.some((t) => t.includes('同一个文件累计改了')))
  check(
    'P1-11：失败测量解析不出条目也要推进幂等状态（A 只响 1 次是 D5 的口径）',
    hits.length === 1,
    `steps=${hits.map((h) => h.step).join(',') || '-'} setSize=${failureSetOf(opaque).size}`
  )
  check(
    'P1-11：该夹具确实解析不出条目（否则测的不是这条路径）',
    failureSetOf(opaque).size === 0,
    `size=${failureSetOf(opaque).size}`
  )
}

// ── 54. 第三轮深审：位置归一化与诊断类型（0.3.3 的五个缺陷）
//
// 这一组全部是**解析层**的断言：它们不看注入，只看 `failureSetOf` / `errorTargetOf`
// 的输出。为什么必须单独测解析层：0.3.3 的 46 号用例只验了 `errorTargetOf` 认得
// webpack 的位置形态，没验 `failureSetOf` 的身份**在行号漂移后仍然相同** ——
// 「支持某个编译器」于是只在目标层成立、在身份层不成立（第三轮缺陷 3 的验收缺口）。
{
  // 54a 根目录裸文件名：`a.ts(12,9)`。REL_SOURCE 要求「目录 + 文件名」，
  // 于是裸文件名抽不出目标，位置也就没得剥 → 行号一漂就成了新失败（缺陷 1）。
  const bare12 = 'a.ts(12,9): error TS2322: Type string is not assignable to type number'
  const bare13 = 'a.ts(13,9): error TS2322: Type string is not assignable to type number'
  check('裸文件名：a.ts 应被识别为目标', samePath(errorTargetOf(bare12), 'a.ts'), `actual=${errorTargetOf(bare12)}`)
  check(
    '裸文件名：仅行号漂移 → 同一集合',
    failureSetKey(failureSetOf(bare12)) === failureSetKey(failureSetOf(bare13)),
    `${failureSetKey(failureSetOf(bare12))} vs ${failureSetKey(failureSetOf(bare13))}`
  )

  // 54b 带空格的绝对路径：`C:/work/My Project/src/a.ts(12,9)`。
  // 通用绝对路径正则用 `[^\s"';()]+` 吃到第一个空格就停，目标是 `c:/work/my`，
  // 剩下的 `Project/src/a.ts(12,9)` 留在消息里 —— 于是行号漂移看起来像换了文件（缺陷 2）。
  const spaced12 = 'C:/work/My Project/src/a.ts(12,9): error TS2322: bad'
  const spaced13 = 'C:/work/My Project/src/a.ts(13,9): error TS2322: bad'
  check(
    '带空格路径：目标必须完整（不能截断在第一个空格）',
    samePath(errorTargetOf(spaced12), 'C:/work/My Project/src/a.ts'),
    `actual=${errorTargetOf(spaced12)}`
  )
  check(
    '带空格路径：仅行号漂移 → 同一集合',
    failureSetKey(failureSetOf(spaced12)) === failureSetKey(failureSetOf(spaced13)),
    `${failureSetKey(failureSetOf(spaced12))} vs ${failureSetKey(failureSetOf(spaced13))}`
  )
  // 反例：路径后面紧跟的消息不能被一起吃进目标里。
  // `C:/work/a.ts: error: cannot open` 的目标只能是那个文件，不能是「文件 + 错误开头」。
  check(
    '带空格路径反例：路径后的错误消息不得被吃进目标',
    samePath(errorTargetOf('C:/work/a.ts: error: cannot open file'), 'C:/work/a.ts'),
    `actual=${errorTargetOf('C:/work/a.ts: error: cannot open file')}`
  )

  // 54c webpack 的空格分隔位置范围：`./src/index.js 5:0-20`。
  // 位置不是括号也不是冒号开头，而是「空格 + 行:列-列」，旧 cutLocatorAt 不认（缺陷 3）。
  const webpack5 = 'ERROR in ./src/index.js 5:0-20\nModule build failed: Unexpected token'
  const webpack6 = 'ERROR in ./src/index.js 6:0-20\nModule build failed: Unexpected token'
  check(
    'webpack：空格分隔的位置范围 5:0-20 vs 6:0-20 → 同一集合',
    failureSetKey(failureSetOf(webpack5)) === failureSetKey(failureSetOf(webpack6)),
    `${failureSetKey(failureSetOf(webpack5))} vs ${failureSetKey(failureSetOf(webpack6))}`
  )

  // 54d 含路径的 warning 不得进集合（缺陷 4）。
  // 「含路径」只证明它能定位，不证明它是这次失败。同一个 error 一字不变、
  // 只有无关 warning 的变量名在变，集合若跟着变，P 就把 warning 当成「修出下一个错」。
  const lintError = "src/a.js:12:5  error  'actual' is not defined  no-undef"
  const lintWarn = (name) => `src/a.js:1:1  warning  '${name}' is defined but never used  no-unused-vars`
  check(
    'ESLint：新增无关 warning 不得改变集合',
    failureSetKey(failureSetOf(lintError)) === failureSetKey(failureSetOf(`${lintError}\n${lintWarn('first')}`)),
    `size ${failureSetOf(lintError).size} → ${failureSetOf(`${lintError}\n${lintWarn('first')}`).size}`
  )
  check(
    'ESLint：warning 文案逐轮变化 → 集合不变',
    failureSetKey(failureSetOf(`${lintError}\n${lintWarn('first')}`)) ===
      failureSetKey(failureSetOf(`${lintError}\n${lintWarn('second')}`)),
    `size ${failureSetOf(`${lintError}\n${lintWarn('first')}`).size}`
  )
  // 反例：消息正文里出现 warning 这个词的**真失败**不能被当成 warning 丢掉。
  // 判据只看行首那个严重级别列，不看正文 —— 否则 `AssertionError: warning total mismatch`
  // 会被静默排除，那是从误报换成了漏报。
  check(
    'ESLint 反例：正文含 warning 的真实错误仍要进集合',
    failureSetOf("src/a.js:12:5  error  AssertionError: warning total mismatch  no-undef").size === 1,
    `size=${failureSetOf("src/a.js:12:5  error  AssertionError: warning total mismatch  no-undef").size}`
  )

  // 54e pytest 的 `> assert …` 源码回显（缺陷 5）。
  // 两个不同的断言共用同一个文件、同一行、同样的回显行，只有 `E AssertionError: xxx` 不同。
  // 回显若进集合，就成了一条公共条目 —— O 的「条目交集」判据把健康 TDD 读成「旧失败回来了」。
  const pytest = (name, echo = true) =>
    [
      '============================= FAILURES ==============================',
      '______________________________ test_case ___________________________',
      'tests/test_a.py:10: in test_case',
      '    def test_case():',
      echo ? '>       assert case == expected' : '',
      `E       AssertionError: ${name}`,
      `FAILED tests/test_a.py::test_case - AssertionError: ${name}`
    ]
      .filter((line) => line.length > 0)
      .join('\n')
  const sharedItems = (a, b) => [...a].filter((item) => b.has(item))
  check(
    'pytest：不同断言不得共享 > assert 回显条目',
    sharedItems(failureSetOf(pytest('case-one')), failureSetOf(pytest('case-two'))).length === 0,
    `shared=${JSON.stringify(sharedItems(failureSetOf(pytest('case-one')), failureSetOf(pytest('case-two'))))}`
  )
  check(
    'pytest：不同断言的身份必须不同（E 行是条目本体）',
    failureSetKey(failureSetOf(pytest('case-one'))) !== failureSetKey(failureSetOf(pytest('case-two'))),
    `${failureSetKey(failureSetOf(pytest('case-one')))} vs ${failureSetKey(failureSetOf(pytest('case-two')))}`
  )
  check(
    'pytest：同一断言仅栈帧行号漂移 → 同一集合',
    failureSetKey(failureSetOf(pytest('case-one'))) ===
      failureSetKey(failureSetOf(pytest('case-one').replace('tests/test_a.py:10:', 'tests/test_a.py:11:'))),
    `key=${failureSetKey(failureSetOf(pytest('case-one')))}`
  )
  check('pytest：集合只含一条（栈帧、源码回显、FAILED 汇总都不进）', failureSetOf(pytest('case-one')).size === 1,
    `size=${failureSetOf(pytest('case-one')).size}`)
}

// ── 55. 第四轮深审：路径方言、诊断类型与归属（0.3.4 的六组缺陷）
//
// 这一组和前几组的区别：不再只验「目标抽得对不对」，而是直接验**失败集合的身份**。
// 第三轮的五处修复都停在目标层，于是「目标认得出、身份认不出」的缺陷一路留到第四轮 ——
// 用例 46 验了 errorTargetOf 认 webpack 位置，却没人验 webpack 的集合身份在行号漂移后不变。
{
  // 55a 非 ASCII 路径（缺陷 A）。0.3.4 的路径原子是 ASCII 单词字符类，
  // C:/work/项目/src/a.ts 只截到 C:/work/，测试.ts(12,9) 直接截成空串。
  const zhAbs = (n) => 'C:/work/项目/src/a.ts(' + n + ',9): error TS2322: 类型不匹配'
  check(
    '中文绝对路径：目标必须完整',
    samePath(errorTargetOf(zhAbs(12)), 'C:/work/项目/src/a.ts'),
    'actual=' + errorTargetOf(zhAbs(12))
  )
  check(
    '中文绝对路径：仅行号漂移 → 同一集合',
    failureSetKey(failureSetOf(zhAbs(12))) === failureSetKey(failureSetOf(zhAbs(13))),
    failureSetKey(failureSetOf(zhAbs(12))) + ' vs ' + failureSetKey(failureSetOf(zhAbs(13)))
  )
  check(
    '中文裸文件名：目标必须是文件名本身',
    samePath(errorTargetOf('测试.ts(12,9): error TS2322'), '测试.ts'),
    'actual=' + errorTargetOf('测试.ts(12,9): error TS2322')
  )
  check(
    '两个不同中文文件不得塌成同一目标',
    !samePath(errorTargetOf('C:/work/项目/a.ts(12,9): error'), errorTargetOf('C:/work/项目/b.ts(12,9): error')),
    errorTargetOf('C:/work/项目/a.ts(12,9): error') + ' vs ' + errorTargetOf('C:/work/项目/b.ts(12,9): error')
  )

  // 55b 带空格裸文件名（缺陷 B）。0.3.4 只吃 ASCII 单词字符，my file.ts 塌成 file.ts，
  // 于是三个不同文件变成同一个目标：P 把「逐个修独立文件」误报成补丁链。
  const spacedBare = (name) => name + '(12,9): error TS2322: not assignable'
  check(
    '带空格裸文件名：目标必须完整（不能塌成 file.ts）',
    samePath(errorTargetOf(spacedBare('my file.ts')), 'my file.ts'),
    'actual=' + errorTargetOf(spacedBare('my file.ts'))
  )
  const spacedSets = ['my file.ts', 'other file.ts', 'third file.ts'].map((name) => failureSetOf(spacedBare(name)))
  check(
    '三个带空格文件名互不相同（否则 P 会把逐个修文件读成补丁链）',
    new Set(spacedSets.map((set) => failureSetKey(set))).size === 3,
    spacedSets.map((set) => [...set][0]).join(' , ')
  )
  check(
    '带空格裸文件名：仅行号漂移 → 同一集合',
    failureSetKey(failureSetOf(spacedBare('my file.ts'))) ===
      failureSetKey(failureSetOf('my file.ts(13,9): error TS2322: not assignable')),
    failureSetKey(failureSetOf(spacedBare('my file.ts')))
  )

  // 55c 附注不是失败（缺陷 C）。mypy 的 note 带同一个路径、紧跟在 error 后面，
  // 「含路径就进集合」把它收成第二条条目：error 一字未变、只有 note 文案在变，集合每轮不同。
  const mypy = (extra) => ['src/a.py:10: error: Incompatible return value type', extra].filter((line) => line.length > 0).join('\n')
  check(
    'mypy：增删 note 不得改变集合',
    failureSetKey(failureSetOf(mypy(''))) === failureSetKey(failureSetOf(mypy('src/a.py:10: note: See first for the original declaration'))),
    failureSetOf(mypy('src/a.py:10: note: See first')).size + ' 条'
  )
  check(
    'mypy：note 文案变化不得改变集合',
    failureSetKey(failureSetOf(mypy('src/a.py:10: note: See first'))) ===
      failureSetKey(failureSetOf(mypy('src/a.py:10: note: See second'))),
    failureSetKey(failureSetOf(mypy('src/a.py:10: note: See first')))
  )
  check(
    'mypy：真正新增第二条 error 仍必须改变集合',
    failureSetOf(mypy('') + '\nsrc/b.py:3: error: Name x is not defined').size === 2,
    'size=' + failureSetOf(mypy('') + '\nsrc/b.py:3: error: Name x is not defined').size
  )
  // note 里常挂文档链接，https://… 的 s:// 形状上就是一个盘符路径 ——
  // 抽出来会得到 s://mypy.readthedocs.io/... 这种「目标」，同一处 error 只因链接不同就换目标。
  check(
    'note 里的 URL 不得被当成路径目标',
    errorTargetOf('src/a.py:10: note: See https://mypy.readthedocs.io/en/stable/x.html#y') === '' ||
      samePath(errorTargetOf('src/a.py:10: note: See https://mypy.readthedocs.io/en/stable/x.html#y'), 'src/a.py'),
    'actual=' + errorTargetOf('src/a.py:10: note: See https://mypy.readthedocs.io/en/stable/x.html#y')
  )

  // 55d 测试用例作用域（缺陷 D）。同一文件、同一行、同一句 assert False，只有用例名不同，
  // 用例名不进身份就塌成一条：健康 TDD 每轮新增用例被读成「旧失败回来了」，O 数到翻转。
  const pytestCase = (name, line = 10) => [
    'tests/test_a.py:' + line + ': in ' + name,
    '    def ' + name + '():',
    '>       assert False',
    'E       assert False',
    'FAILED tests/test_a.py::' + name + ' - assert False'
  ].join('\n')
  check(
    'pytest：不同用例即使断言文本相同也必须是不同身份',
    failureSetKey(failureSetOf(pytestCase('test_one'))) !== failureSetKey(failureSetOf(pytestCase('test_two'))),
    failureSetKey(failureSetOf(pytestCase('test_one'))) + ' vs ' + failureSetKey(failureSetOf(pytestCase('test_two')))
  )
  check(
    'pytest：同一用例仅行号漂移 → 同一集合',
    failureSetKey(failureSetOf(pytestCase('test_one'))) === failureSetKey(failureSetOf(pytestCase('test_one', 20))),
    failureSetKey(failureSetOf(pytestCase('test_one')))
  )
  check(
    'pytest：用例名只折进指纹，不新增条目',
    failureSetOf(pytestCase('test_one')).size === 1,
    'size=' + failureSetOf(pytestCase('test_one')).size
  )

  // 55e 异常与栈帧的归属（缺陷 E）。早期只记「最近一条栈帧」，于是
  // AssertionError / at a / AssertionError / at b 里第二条沿用了第一条的目标，
  // 两个不同文件上的两条异常塌成一条 —— 真实收缩被读成「同一个错误没变」。
  const twoAssert = ['AssertionError: shared', '    at C:/work/test/a.test.mjs:4:9', 'AssertionError: shared', '    at C:/work/test/b.test.mjs:4:9'].join('\n')
  const onlyA = ['AssertionError: shared', '    at C:/work/test/a.test.mjs:4:9'].join('\n')
  check(
    '两条同消息不同文件的断言 → 两条条目',
    failureSetOf(twoAssert).size === 2,
    'size=' + failureSetOf(twoAssert).size
  )
  check(
    '收缩到只剩一条时，剩下的那条与单独出现时同一身份',
    failureSetKey(failureSetOf(twoAssert)) !== failureSetKey(failureSetOf(onlyA)) &&
      [...failureSetOf(onlyA)].every((item) => failureSetOf(twoAssert).has(item)),
    [...failureSetOf(onlyA)].join(' , ')
  )
  // 作用域不能跨诊断块继承：pytest 块之后的裸 V8 异常若被染上 ::test_one，
  // 同一个错误在「输出里有没有 pytest 块」两种情形下会得到两个身份。
  const mixedBlocks = [pytestCase('test_one'), 'AssertionError: shared', '    at C:/work/test/a.test.mjs:4:9'].join('\n\n')
  // 断言的是**子集**而不是相等：pytest 块自己还有一条条目，两块合起来当然是两条。
  // 要证明的是「裸异常的身份与它前面有没有 pytest 块无关」—— 被染上 ::test_one 时
  // 这条子集关系就不成立。
  const mixedSet = failureSetOf(mixedBlocks)
  check(
    '作用域不得跨诊断块继承（裸异常的身份与上下文无关）',
    [...failureSetOf(onlyA)].every((item) => mixedSet.has(item)),
    [...failureSetOf(onlyA)].join(' , ') + ' ⊄ ' + [...mixedSet].join(' , ')
  )

  // 55f 普通 Error 不是聚合行（缺陷 F）。AGGREGATE_LINE 的 \d* 可空，
  // 于是 Error: shared 被当成「1 errors」吞掉，3 个错误缩到 2 个时集合形状完全错位。
  const jsError = (name) => 'Error: ' + name + '\n    at C:/work/test/' + name + '.test.mjs:1:1'
  check(
    '普通 Error：3 → 2 → 1 必须表现为条目数 3、2、1',
    failureSetOf([jsError('a'), jsError('b'), jsError('c')].join('\n')).size === 3 &&
      failureSetOf([jsError('a'), jsError('b')].join('\n')).size === 2 &&
      failureSetOf(jsError('a')).size === 1,
    'sizes=' + [
      failureSetOf([jsError('a'), jsError('b'), jsError('c')].join('\n')).size,
      failureSetOf([jsError('a'), jsError('b')].join('\n')).size,
      failureSetOf(jsError('a')).size
    ].join(',')
  )
  check(
    '普通 Error：Error: 开头的行不得被聚合规则吞掉',
    failureSetOf('Error: shared').size === 1,
    'size=' + failureSetOf('Error: shared').size
  )
  check(
    '真实聚合行仍被排除（error 本体不变，只多一行统计）',
    failureSetKey(failureSetOf('src/a.ts(12,9): error TS2322: nope')) ===
      failureSetKey(failureSetOf('src/a.ts(12,9): error TS2322: nope\n\u2716 1 problem (1 error, 0 warnings)')),
    'size=' + failureSetOf('src/a.ts(12,9): error TS2322: nope\n\u2716 1 problem (1 error, 0 warnings)').size
  )
  // webpack 的 ERROR in ./x 5:0-20 是**位置头**，不是失败本体：
  // 位置已经由 cutLocatorAt 剥掉，整行进集合会让同一错误在行号漂移后多出一条。
  const webpackAt = (n) => 'ERROR in ./src/index.js ' + n + ':0-20\nModule build failed: Unexpected token'
  check(
    'webpack：位置头不进条目（集合只含模块构建失败那一条）',
    failureSetOf(webpackAt(5)).size === 1 &&
      failureSetKey(failureSetOf(webpackAt(5))) === failureSetKey(failureSetOf(webpackAt(6))),
    'size=' + failureSetOf(webpackAt(5)).size + ' ' + [...failureSetOf(webpackAt(5))].join(' , ')
  )

  // 55g 全绿输出不产条目。看着像小事，实际是「失败集合」的语义底线：
  // 一份没有任何失败的输出若还返回一条条目，O/B 两个信号会把「测试全绿」当失败计数，
  // 而且这条假条目每次行号一变就换个指纹，反复触发「新失败」。
  const greenJest = [
    'PASS src/a.test.js',
    '  \u2713 handles TypeError gracefully (3 ms)',
    '  \u2713 rejects bad input (2 ms)',
    '',
    'Tests: 2 passed, 2 total'
  ].join('\n')
  check(
    '全绿输出（jest 通过行 + 汇总）不得产出任何失败条目',
    failureSetOf(greenJest).size === 0,
    [...failureSetOf(greenJest)].join(' , ') || '(empty)'
  )
  check(
    '单个通过行（TAP ok N / vitest 勾）不得产出失败条目',
    failureSetOf('ok 1 - parses input').size === 0 &&
      failureSetOf('  \u2713 handles TypeError gracefully').size === 0,
    'tap=' + failureSetOf('ok 1 - parses input').size + ' vitest=' + failureSetOf('  \u2713 handles TypeError gracefully').size
  )
  check(
    '只有聚合行时不得产出失败条目（统计不是失败）',
    failureSetOf('\u2716 10 problems (10 errors, 0 warnings)').size === 0,
    [...failureSetOf('\u2716 10 problems (10 errors, 0 warnings)')].join(' , ') || '(empty)'
  )
  // 反面：全绿里混一条真失败，条目只能是那一条 —— 排除逻辑不能把失败一起排掉。
  const failOnly =
    '  \u2717 rejects bad input\n    expect(received).toBe(expected)\n    at Object.<anonymous> (C:/w/a.test.js:5:9)'
  const greenPlusOne = greenJest + '\n  \u2717 rejects bad input\n    expect(received).toBe(expected)\n    at Object.<anonymous> (C:/w/a.test.js:5:9)'
  check(
    '全绿里混一条真失败时，只报那一条（排除不能吃掉失败）',
    failureSetKey(failureSetOf(greenPlusOne)) === failureSetKey(failureSetOf(failOnly)),
    [...failureSetOf(greenPlusOne)].join(' , ')
  )
  // PASS_THROUGH 这类以 PASS 开头但不是通过行的 token 不能被行首锚定误伤。
  check(
    'PASS_THROUGH error 仍算失败（PASS_LINE 只吃行首独立的 PASS）',
    failureSetOf('PASS_THROUGH error at src/a.js:1:1').size === 1,
    [...failureSetOf('PASS_THROUGH error at src/a.js:1:1')].join(' , ')
  )
  // 55h 全绿的**套件形态**同样不产条目。node:test 的 spec reporter、mocha、vitest
  // 各有一套不带冒号的统计行；早期只认 `Tests: 2 passed` 这种带冒号写法，于是全绿的
  // mocha / vitest / node:test 运行仍各造一条假条目，而且套件名或耗时一改就换指纹 ——
  // 「测试全绿」被读成「有失败」，还每轮都是「新失败」。
  const greenNodeTest = [
    'TAP version 13',
    '\u25b6 TypeError handling',
    '  \u2714 works (1ms)',
    '  \u2139 tests 2',
    '  \u2139 pass 2',
    '  \u2139 fail 0',
    '  \u2139 duration_ms 5.1',
    '\u2714 TypeError handling (5.1ms)'
  ].join('\n')
  const greenMocha = ['  my suite', '    \u2714 works (2ms)', '  1 passing (5ms)'].join('\n')
  const greenVitest = [' Test Files  1 passed (1)', '      Tests  2 passed (2)'].join('\n')
  check(
    'node:test / mocha / vitest 的全绿输出也不得产出失败条目',
    failureSetOf(greenNodeTest).size === 0 &&
      failureSetOf(greenMocha).size === 0 &&
      failureSetOf(greenVitest).size === 0,
    'node:test=' + ([...failureSetOf(greenNodeTest)].join(' , ') || '(empty)') +
      ' mocha=' + ([...failureSetOf(greenMocha)].join(' , ') || '(empty)') +
      ' vitest=' + ([...failureSetOf(greenVitest)].join(' , ') || '(empty)')
  )
  // 套件标题里的异常类型名（`\u25b6 TypeError handling`）只是词，不是失败：
  // 类型名只有在「类型名 + 冒号或行尾」的消息形态下才算信号。改了套件名不该换身份。
  check(
    '套件名里的异常类型名不算失败，改名也不换身份',
    failureSetOf(greenNodeTest).size === failureSetOf(greenNodeTest.split('TypeError').join('RangeError')).size &&
      failureSetKey(failureSetOf(greenNodeTest)) === failureSetKey(failureSetOf(greenNodeTest.split('TypeError').join('RangeError')))
  )
  // 反面：真正的异常消息仍然是失败，收紧不能把这一层一起吃掉。
  check(
    'TypeError: x is not a function 仍是失败（收紧只针对套件标题）',
    failureSetOf('TypeError: x is not a function\n    at foo (a.js:1:1)').size === 1,
    [...failureSetOf('TypeError: x is not a function\n    at foo (a.js:1:1)')].join(' , ')
  )
}
// ── 56. PTC 执行器（run_code）：子调用必须和普通工具一样被看见
//
// run_code 内部的每次 tools.xxx() 都不走 tool/call，只有 log-only 的
// tool/ptc-dispatch-start / tool/ptc-dispatch。插件原先只认 tool/call，于是
// 「用 run_code 写文件 / 跑测试 / 搜索」这一整层完全不可见：转向不算转向，
// futile 假增长，M 报「提醒没换来转向」，而模型其实已经在跑了。
{
  const cfgLike = {
    measureCommands: /(npm|pnpm)\s+(run\s+)?(test|verify)/i,
    measureIntent: /验证|测试/i
  }
  // 父 run_code 的参数是 code，不是实际执行过的命令。代码文本里写什么都不能直接判测量：
  // 真正发生的是 tool/ptc-dispatch* 子事件，由子调用自己的工具名与参数走同一判据。
  check(
    'run_code 父源码不产生测量：源码写了 npm test 也只算 other',
    isMeasurement('run_code', { code: 'await tools.bash({command:"npm test"})' }, cfgLike) === false &&
      classifyTool('run_code', true) === 'other' && classifyTool('run_code', false) === 'other',
    'isMeasurement(run_code)=' + isMeasurement('run_code', { code: 'await tools.bash({command:"npm test"})' }, cfgLike)
  )
  check(
    'run_code 里没有测量意图的代码不算测量',
    isMeasurement('run_code', { code: 'const x = 1 + 1' }, cfgLike) === false,
    'isMeasurement(plain run_code)=' + isMeasurement('run_code', { code: 'const x = 1 + 1' }, cfgLike)
  )
  check(
    'run_code 里只是提到测试（注释 / 字符串 / description）不算测量',
    isMeasurement('run_code', { code: 'const note = "command: npm test"; // 测试', description: '跑测试' }, cfgLike) === false,
    'isMeasurement(intent-only run_code)=' +
      isMeasurement('run_code', { code: 'const note = "command: npm test"; // 测试', description: '跑测试' }, cfgLike)
  )

  // 56a. PTC 子调用里的测量算转向：A 提醒之后在 run_code 里跑测试，
  // 不得因为「看不见」而攒出无效注入、最后落 M。
  {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
    const agent = { session: makeSession() }
    const file = 'C:/work/src/ptc-a.js'
    const steps = [
      [(s, c) => edit(file)(s, c)],
      [(s, c) => edit(file)(s, c)],
      [(s, c) => edit(file)(s, c)],
      [],
      [(s, c, st) => ptc('rc1', 'ops_bash', 'rc1:ptc:1', { args: { command: 'npm test', description: '跑测试' }, text: '[exit code: 0]' })(s, c, st)],
      [],
      [],
      [],
      [],
      [],
      [],
      [],
      []
    ]
    const injected = await runTurn(ctx, agent, { turn: 1, steps })
    check(
      'PTC: run_code 里跑测试算转向，不落 M',
      injected.filter((e) => e.texts.some((t) => t.includes('元观察'))).length === 0,
      'injections=' + injections(injected)
    )
  }

  // 56b. PTC 子调用里的搜索同样算转向。
  {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
    const agent = { session: makeSession() }
    const steps = [
      [(s, c) => edit('C:/work/src/ptc-b.js')(s, c)],
      [(s, c) => edit('C:/work/src/ptc-b.js')(s, c)],
      [(s, c) => edit('C:/work/src/ptc-b.js')(s, c)],
      [],
      [(s, c, st) => ptc('rc2', 'web_search', 'rc2:ptc:1', { args: { queries: ['x'] }, text: 'results' })(s, c, st)],
      [],
      [],
      [],
      [],
      [],
      [],
      [],
      []
    ]
    const injected = await runTurn(ctx, agent, { turn: 1, steps })
    check(
      'PTC: run_code 里搜索算转向，不落 M',
      injected.filter((e) => e.texts.some((t) => t.includes('元观察'))).length === 0,
      'injections=' + injections(injected)
    )
  }

  // 56c. PTC 子调用的失败要进 episode：同一个错两次仍然触发 B。
  {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
    const agent = { session: makeSession() }
    const boom = 'TypeError: boom is not a function'
    const steps = [
      [(s, c, st) => ptc('rc3', 'ops_read_files', 'rc3:ptc:1', { args: { path: 'C:/work/a.js' }, text: boom, isError: true })(s, c, st)],
      [(s, c, st) => ptc('rc4', 'ops_read_files', 'rc4:ptc:1', { args: { path: 'C:/work/a.js' }, text: boom, isError: true })(s, c, st)],
      []
    ]
    const injected = await runTurn(ctx, agent, { turn: 1, steps })
    const hit = has(injected, '同一个操作重复报错')
    check('PTC: 子调用里的同一个错两次 → B 仍然响', hit !== void 0, hit ? 'step=' + hit.step : 'no injection')
  }

  // 56d. 根 run_code 的 isError 只是子调用失败的回声：不能把同一次失败数成两次。
  {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
    const agent = { session: makeSession() }
    const boom = 'TypeError: echo is not a function'
    const steps = [
      [(s, c, st) => ptc('rc5', 'ops_read_files', 'rc5:ptc:1', { args: { path: 'C:/work/e.js' }, text: boom, isError: true })(s, c, st)],
      []
    ]
    const injected = await runTurn(ctx, agent, { turn: 1, steps })
    check(
      'PTC: 一次子调用失败 + 根回声只算一次（不触发 B）',
      has(injected, '同一个操作重复报错') === void 0,
      'injections=' + injections(injected)
    )
  }

  // 56e. 反面：真正的两次失败（两个不同的 run_code）仍然要数两次。
  {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
    const agent = { session: makeSession() }
    const boom = 'TypeError: twice is not a function'
    const steps = [
      [(s, c, st) => ptc('rc6', 'ops_read_files', 'rc6:ptc:1', { args: { path: 'C:/work/t.js' }, text: boom, isError: true })(s, c, st)],
      [(s, c, st) => ptc('rc7', 'ops_read_files', 'rc7:ptc:1', { args: { path: 'C:/work/t.js' }, text: boom, isError: true })(s, c, st)],
      []
    ]
    const injected = await runTurn(ctx, agent, { turn: 1, steps })
    check(
      'PTC: 两个根各自失败一次 → B 照常响（去重不能吃掉真重复）',
      has(injected, '同一个操作重复报错') !== void 0,
      'injections=' + injections(injected)
    )
  }

  // 56f. PTC 子调用里的测量结果要清零盲改计数：A 不该在测量之后立刻再响。
  {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
    const agent = { session: makeSession() }
    const file = 'C:/work/src/ptc-c.js'
    const steps = [
      [(s, c) => edit(file)(s, c)],
      [(s, c) => edit(file)(s, c)],
      [(s, c) => edit(file)(s, c)],
      [],
      [(s, c, st) => ptc('rc8', 'ops_bash', 'rc8:ptc:1', { args: { command: 'npm test', workdir: 'C:/work', description: '跑测试' }, text: '[exit code: 0]' })(s, c, st)],
      [(s, c) => edit(file)(s, c)],
      [(s, c) => edit(file)(s, c)],
      []
    ]
    const injected = await runTurn(ctx, agent, { turn: 1, steps })
    const hits = injected.filter((e) => e.texts.some((t) => t.includes('同一个文件')))
    check(
      'PTC: 子调用测量清零盲改计数（测量后只改 2 次不响）',
      hits.length === 1,
      'A 注入 ' + hits.length + ' 次'
    )
  }
}
// ── 57. 第五轮深审：路径方言、异常类型与帧归属（0.3.5 的五个缺陷）
//
// 这一组把第五轮探针里最容易被「优先级 / 方言 / 词表」三件事惄惄改坏的不变量固化成仓库内的断言：
//   A 带空格的相对目录必须整段识别，不能因为「空格之后局部匹配成功」就提前返回；
//   B 裸文件名向左回溯不限固定段数，但碰到诊断前缀词就停（ERROR in my file.ts）；
//   C 方括号路由段是合法路径原子，绝对与相对都要完整，行号漂移不换身份；
//   D E 行属于它前面那一帧，后面的帧属于下一条异常（pytest 方言）；
//   E 异常类型名不能只列 JS 内置名，Python / Java 的类名同样是失败本体。
{
  const spacedRel = (root, line = 12) => root + '/src/a.ts(' + line + ',9): error TS2322: same failure'
  const spacedAbs = (root, line = 12) => 'C:/work/' + root + '/src/a.ts(' + line + ',9): error TS2322: same failure'
  const longBare = (name, line = 12) => name + '.ts(' + line + ',9): error TS2322: same failure'
  const pytestCase = (file, testName, message = 'assert False', line = 10) => [
    file + ':' + line + ': in ' + testName,
    '    def ' + testName + '():',
    '>       ' + message,
    'E       ' + message,
    'FAILED ' + file + '::' + testName + ' - ' + message
  ].join('\n')
  const pyTrace = (file, exc, line = 10) => [
    'Traceback (most recent call last):',
    '  File "C:/work/' + file + '.py", line ' + line + ', in test_case',
    exc + ': shared'
  ].join('\n')

  // A. 带空格的相对目录。
  check(
    'A: 带空格的相对目录要整段识别',
    samePath(errorTargetOf(spacedRel('my project')), 'my project/src/a.ts'),
    'target=' + errorTargetOf(spacedRel('my project'))
  )
  check(
    'A: 带空格的绝对目录同样整段识别',
    samePath(errorTargetOf(spacedAbs('My Project')), 'C:/work/My Project/src/a.ts'),
    'target=' + errorTargetOf(spacedAbs('My Project'))
  )
  check(
    'A: 行号漂移不换身份',
    failureSetKey(failureSetOf(spacedRel('my project', 12))) === failureSetKey(failureSetOf(spacedRel('my project', 13))),
    'key=' + failureSetKey(failureSetOf(spacedRel('my project', 12)))
  )
  {
    const keys = ['my project', 'other project', 'third project'].map((root) =>
      failureSetKey(failureSetOf(spacedRel(root)))
    )
    check(
      'A: 三个带空格的不同项目不得塔成同一目标',
      new Set(keys).size === 3,
      keys.join(' / ')
    )
  }

  // B. 裸文件名的左回溯范围与停词。
  check(
    'B: 三段空格的裸文件名要整段识别',
    samePath(errorTargetOf(longBare('my long file name')), 'my long file name.ts'),
    'target=' + errorTargetOf(longBare('my long file name'))
  )
  check(
    'B: 诊断前缀不得进入目标（ERROR in my file.ts）',
    samePath(errorTargetOf('ERROR in my file.ts(12,9): error TS2322: same failure'), 'my file.ts'),
    'target=' + errorTargetOf('ERROR in my file.ts(12,9): error TS2322: same failure')
  )
  {
    const keys = ['my long file name', 'other long file name', 'third long file name'].map((n) =>
      failureSetKey(failureSetOf(longBare(n)))
    )
    check(
      'B: 三个不同的长文件名不得塔成同一目标',
      new Set(keys).size === 3,
      keys.join(' / ')
    )
  }
  check(
    'B: a.ts b.ts(12,9) 仍只取后一个文件',
    samePath(errorTargetOf('a.ts b.ts(12,9): error TS2322: same failure'), 'b.ts'),
    'target=' + errorTargetOf('a.ts b.ts(12,9): error TS2322: same failure')
  )

  // C. 方括号路由段。
  const bracketAbs = (line = 12) => 'C:/work/app/[id]/page.tsx(' + line + ',9): error TS2322: same failure'
  const bracketRel = (line = 12) => 'src/app/[id]/page.tsx(' + line + ',9): error TS2322: same failure'
  check(
    'C: 方括号的绝对路径要完整',
    samePath(errorTargetOf(bracketAbs()), 'C:/work/app/[id]/page.tsx'),
    'target=' + errorTargetOf(bracketAbs())
  )
  check(
    'C: 方括号的相对路径要完整',
    samePath(errorTargetOf(bracketRel()), 'src/app/[id]/page.tsx'),
    'target=' + errorTargetOf(bracketRel())
  )
  check(
    'C: [...slug] 这种展开写法同样是合法路由段',
    samePath(errorTargetOf('src/app/[...slug]/page.tsx(12,9): error TS2322: same failure'), 'src/app/[...slug]/page.tsx'),
    'target=' + errorTargetOf('src/app/[...slug]/page.tsx(12,9): error TS2322: same failure')
  )
  check(
    'C: 行号漂移不换身份',
    failureSetKey(failureSetOf(bracketAbs(12))) === failureSetKey(failureSetOf(bracketAbs(13))),
    'key=' + failureSetKey(failureSetOf(bracketAbs(12)))
  )
  check(
    'C: [id] 与 [...slug] 两个路由不得塔成同一目标',
    failureSetKey(failureSetOf(bracketAbs(12))) !== failureSetKey(failureSetOf('src/app/[...slug]/page.tsx(12,9): error TS2322: same failure')),
    'key=' + failureSetKey(failureSetOf(bracketAbs(12)))
  )

  // D. pytest 方言：帧在前，E 行在后，后面的帧不是自己的帧。
  {
    const twoSame = pytestCase('tests/a.py', 'test_one') + '\n' + pytestCase('tests/b.py', 'test_two', 'assert False', 20)
    const onlyB = pytestCase('tests/b.py', 'test_two', 'assert False', 20)
    const setTwo = failureSetOf(twoSame)
    check(
      'D: 两个连续的 pytest 失败要形成两条',
      setTwo.size === 2,
      'size=' + setTwo.size + ' items=' + [...setTwo].join(', ')
    )
    check(
      'D: 收缩到只剩 B 是严格子集（不是同一个集合）',
      failureSetKey(setTwo) !== failureSetKey(failureSetOf(onlyB)) && failureSetOf(onlyB).size === 1,
      'keys=' + failureSetKey(setTwo) + ' vs ' + failureSetKey(failureSetOf(onlyB))
    )
  }
  check(
    'D: JS 第四轮形态（消息在前、at 帧在后）不回归',
    failureSetOf('AssertionError: one\n    at C:/work/a.test.mjs:4:9\nAssertionError: two\n    at C:/work/b.test.mjs:4:9').size === 2,
    'size=' + failureSetOf('AssertionError: one\n    at C:/work/a.test.mjs:4:9\nAssertionError: two\n    at C:/work/b.test.mjs:4:9').size
  )

  // E. 异常类型名不能只列 JS 内置名。
  {
    const pyNames = ['ValueError', 'KeyError', 'IndexError', 'AttributeError', 'ZeroDivisionError', 'ImportError']
    const six = pyNames.map((exc, i) => pyTrace('f' + i, exc)).join('\n')
    check(
      'E: 六种 Python 异常各成一条（不得退成整段单条目）',
      failureSetOf(six).size === 6,
      'size=' + failureSetOf(six).size
    )
    const three = ['a', 'b', 'c'].map((f) => pyTrace(f, 'ValueError')).join('\n')
    const two = ['a', 'b'].map((f) => pyTrace(f, 'ValueError')).join('\n')
    const one = pyTrace('a', 'ValueError')
    check(
      'E: ValueError 的 3→2→1 是严格子集',
      failureSetOf(three).size === 3 &&
        failureSetOf(two).size === 2 &&
        failureSetOf(one).size === 1 &&
        [...failureSetOf(one)].every((item) => failureSetOf(two).has(item)) &&
        [...failureSetOf(two)].every((item) => failureSetOf(three).has(item)),
      'sizes=' + failureSetOf(three).size + ',' + failureSetOf(two).size + ',' + failureSetOf(one).size
    )
    check(
      'E: JS TypeError 对照仍然是两条',
      failureSetOf('TypeError: shared\n    at C:/work/a.test.mjs:10:1\nTypeError: shared\n    at C:/work/b.test.mjs:10:1').size === 2,
      'size=' + failureSetOf('TypeError: shared\n    at C:/work/a.test.mjs:10:1\nTypeError: shared\n    at C:/work/b.test.mjs:10:1').size
    )
    check(
      'E: 套件标题里的异常类型名不算失败',
      failureSetOf('\u25b6 TypeError handling\n  \u2714 works (1ms)\n\u2139 fail 0').size === 0,
      'size=' + failureSetOf('\u25b6 TypeError handling\n  \u2714 works (1ms)\n\u2139 fail 0').size
    )
  }

  // 这三类常见误伤仍然不得因放宽词表而回来。
  check(
    'E: 文档 URL 不当路径（mypy note 里的链接）',
    errorTargetOf('see https://mypy.readthedocs.io/en/stable/x.html for details') === '',
    'target=' + JSON.stringify(errorTargetOf('see https://mypy.readthedocs.io/en/stable/x.html for details'))
  )
  // 兜底分支对「一条像样但抽不出路径的失败」仍会留一条无目标条目（整段哈希），
  // 那是刻意的：宁可记一条不知道在哪的失败，也不要静默丢掉。这里要守住的是
  // **别把分数当路径**，所以断言的是「没有任何条目带假目标」。
  check(
    'E: 分数与 and/or 不当路径（兜底条目不得带假目标）',
    [...failureSetOf('7/8 and/or TCP/IP 12/25')].every((item) => item.startsWith('|')),
    [...failureSetOf('7/8 and/or TCP/IP 12/25')].join(', ') || 'empty'
  )
}
// ── 28b. 终审合同（第八轮）：路径候选裁决、TAP 元数据、pytest 进度行
{
  // 1. 路径候选裁决要看重叠与包含，不是“谁先命中谁赢”。
  //    「src/项目/[...slug]/page.tsx》里那个裸 `/` 分支抢到的是后缀片段，
  //    早先它一命中就不再计算相对路径，于是整条路径被截成 `/[...slug]/page.tsx`。
  const routeUnicode = 'src/项目/[...slug]/page.tsx'
  const routeCase = routeUnicode + '(12,9): error TS2322: same'
  check(
    '终审1: Unicode 目录 + 路由段的目标不得被截成后缀片段',
    samePath(errorTargetOf(routeCase), routeUnicode),
    'actual=' + JSON.stringify(errorTargetOf(routeCase))
  )
  check(
    '终审1: 路由段目标行号漂移不换身份',
    failureSetKey(failureSetOf(routeUnicode + '(12,9): error TS2322: same')) ===
      failureSetKey(failureSetOf(routeUnicode + '(37,9): error TS2322: same')),
    'keys=' + failureSetKey(failureSetOf(routeCase))
  )
  check(
    '终审1: [id] 与 [...slug] 仍是不同目标',
    !samePath(errorTargetOf(routeCase), errorTargetOf('src/app/[id]/page.tsx(12,9): error TS2322: same')),
    'slug=' + JSON.stringify(errorTargetOf(routeCase)) + ' id=' + JSON.stringify(errorTargetOf('src/app/[id]/page.tsx(12,9): error TS2322: same'))
  )
  // 候选裁决改成通用规则后，这些已经对的形态一个也不能变。
  const routeKeeps = [
    ['ASCII 路由段', 'src/app/[id]/page.tsx(12,9): error TS2322: same', 'src/app/[id]/page.tsx'],
    ['Windows 绝对 + 路由段', 'C:/work/app/[id]/page.tsx(12,9): error TS2322: same', 'C:/work/app/[id]/page.tsx'],
    ['POSIX 带空格与 Unicode', '/home/me/我的 项目/src/a.ts:12:9: error TS2322: same', '/home/me/我的 项目/src/a.ts'],
    ['带空格相对目录', 'my project/src/a.ts(12,9): error TS2322: same', 'my project/src/a.ts'],
    ['带空格裸文件名', 'my long file name.ts(12,9): error TS2322: same', 'my long file name.ts'],
    ['诊断前缀不进目标', 'ERROR in my file.ts(12,9): error TS2322: same', 'my file.ts']
  ]
  for (const [label, text, expected] of routeKeeps) {
    check('终审1: 不回归 — ' + label, samePath(errorTargetOf(text), expected), 'actual=' + JSON.stringify(errorTargetOf(text)))
  }
  check(
    '终审1: URL 与分数仍不当目标',
    errorTargetOf('see https://mypy.readthedocs.io/en/stable/x.html') === '' &&
      [...failureSetOf('7/8 and/or TCP/IP 12/25')].every((item) => item.startsWith('|')),
    'url=' + JSON.stringify(errorTargetOf('see https://mypy.readthedocs.io/en/stable/x.html'))
  )

  // 2. TAP 是结构化协议：`# …` 是诊断注释、`1..1` 是计划、`---`/`...` 之间是 YAML 诊断块。
  //    它们都不带路径，于是全漏进兜底分支，被当成一整段失败。
  const tapGreenShort = ['TAP version 13', 'ok 1 - handles Error objects', '1..1'].join('\n')
  check(
    '终审2: TAP 简式全绿返回空集合',
    failureSetOf(tapGreenShort).size === 0,
    'items=' + [...failureSetOf(tapGreenShort)].join(',')
  )
  // 真实语料：node --test --test-reporter=tap 的原样输出。
  const tapGreenReal = [
    'TAP version 13',
    '# Subtest: handles Error objects',
    'ok 1 - handles Error objects',
    '  ---',
    '  duration_ms: 2.0705',
    "  type: 'test'",
    '  ...',
    '1..1',
    '# tests 1',
    '# suites 0',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '# duration_ms 269.2532'
  ].join('\n')
  check(
    '终审2: 真实 Node TAP 全绿语料返回空集合',
    failureSetOf(tapGreenReal).size === 0,
    'items=' + [...failureSetOf(tapGreenReal)].join(',')
  )
  // 反例守卫：真失败不能因“排除元数据”而一并吞掉。
  const tapFail = (ms) => [
    'TAP version 13',
    '# Subtest: adds numbers',
    'not ok 1 - adds numbers',
    '  ---',
    '  duration_ms: ' + ms,
    "  type: 'test'",
    "  error: 'expected 3 to equal 4'",
    '  ...',
    '1..1',
    '# tests 1',
    '# pass 0',
    '# fail 1'
  ].join('\n')
  check(
    '终审2: TAP 真失败仍是一条',
    failureSetOf(tapFail('2.0705')).size === 1,
    'size=' + failureSetOf(tapFail('2.0705')).size + ' items=' + [...failureSetOf(tapFail('2.0705'))].join(',')
  )
  check(
    '终审2: TAP 失败的耗时变化不换身份',
    failureSetKey(failureSetOf(tapFail('2.0705'))) === failureSetKey(failureSetOf(tapFail('99.5'))),
    failureSetKey(failureSetOf(tapFail('2.0705'))) + ' vs ' + failureSetKey(failureSetOf(tapFail('99.5')))
  )
  check(
    '终审2: not ok 行本身不得被当成通过行吃掉',
    failureSetOf('not ok 1 - actual failure').size === 1,
    'size=' + failureSetOf('not ok 1 - actual failure').size
  )

  // 3. pytest 进度行：路径 + 点号进度记号，不是失败条目。
  const pytestProgress = 'tests/test_a.py .. [100%]\n2 passed in 0.03s'
  check(
    '终审3: pytest 进度行返回空集合',
    failureSetOf(pytestProgress).size === 0,
    'items=' + [...failureSetOf(pytestProgress)].join(',')
  )
  const pytestProgressForms = [
    'tests/test_a.py . [ 50%]',
    'tests/test_a.py .F. [ 66%]',
    'tests/test_a.py s [ 10%]',
    'tests/test_a.py::test_one PASSED [ 50%]',
    'tests/test_a.py::test_one FAILED [ 50%]'
  ]
  for (const line of pytestProgressForms) {
    check(
      '终审3: 进度行形态 — ' + line,
      failureSetOf(line).size === 0,
      'items=' + [...failureSetOf(line)].join(',')
    )
  }
  check(
    '终审3: 真实 pytest 失败仍进集合（E 行 + 帧）',
    failureSetOf('tests/test_a.py:12: in test_one\n    def test_one():\n>       assert False\nE       AssertionError: same').size === 1,
    'size=' + failureSetOf('tests/test_a.py:12: in test_one\n    def test_one():\n>       assert False\nE       AssertionError: same').size
  )
  check(
    '终审3: 含百分号的真实诊断仍进集合',
    failureSetOf('tests/test_a.py:12: error: expected 100%').size === 1,
    'size=' + failureSetOf('tests/test_a.py:12: error: expected 100%').size
  )
}
// ── 28c. 终审合同（第九轮）：四套真实 runner 输出的身份基线
//
// 为什么要有这一组：此前所有 runner 断言都是「单行 / 两行」的形态断言，没有一份
// **完整输出**。而 errorFingerprint 的塌陷（jest 两种完全不同的失败得到同一指纹）与
// failureSetOf 的假条目（tsc 的 2 条真 error 被撑成 7 条）都只在完整输出里才暴露 ——
// 单行夹具永远测不出来，因为噪声来自 runner 的「自由格式尾巴」，只有整段才有。
//
// 这一组钉三件事：目标是谁、身份可不可区分、集合里到底几条。
//
// 注意 pytestB 那条断言：数字归一（402 与 403 折成同一 errorFingerprint）是**设计取舍**
// 不是缺陷 —— 集合身份由 failureItemFingerprint 承担，它保留消息里的数字。把它写成
// 显式期望，是为了让后来者别把它当 bug「修掉」：真身份在集合里，不在整段指纹里。
{
  const jestA = [
    'PASS test/a.test.js',
    'FAIL test/pay.test.js',
    '  ● pay rejects expired card',
    '',
    '    expect(received).toBe(expected)',
    '',
    '    Expected: 402',
    '    Received: 200',
    '',
    'Test Suites: 1 failed, 1 passed, 2 total',
    'Tests:       1 failed, 1 passed, 2 total',
    'Ran all test suites.'
  ].join('\n')
  const jestB = [
    'PASS test/a.test.js',
    'FAIL test/pay.test.js',
    '  ● pay rejects expired card',
    '',
    '    TypeError: Cannot read properties of undefined (reading amount)',
    '',
    '      at Object.<anonymous> (test/pay.test.js:12:9)',
    '',
    'Test Suites: 1 failed, 1 passed, 2 total',
    'Tests:       1 failed, 1 passed, 2 total',
    'Ran all test suites.'
  ].join('\n')
  const vitestA = [
    ' RUN  v2.1.8 C:/work/proj',
    '',
    ' ❯ test/pay.test.js (3 tests | 1 failed) 12ms',
    '   × pay rejects expired card 8ms',
    '     → expected 200 to be 402',
    '',
    ' Test Files  1 failed (1)',
    '      Tests  1 failed (3)',
    '   Start at  12:04:31',
    '   Duration  412ms'
  ].join('\n')
  const pytestA = [
    '============================= test session starts =============================',
    'platform win32 -- Python 3.12.10, pytest-8.3.4, pluggy-1.5.0',
    'rootdir: C:/work/proj',
    'plugins: cov-5.0.0',
    'collected 2 items',
    '',
    'tests/test_pay.py ..F                                                    [100%]',
    '',
    '=================================== FAILURES ===================================',
    '______________________________ test_expired ___________________________________',
    '',
    '    def test_expired():',
    '>       assert charge() == 402',
    'E       assert 200 == 402',
    '',
    'tests/test_pay.py:12: AssertionError',
    '=========================== short test summary info ===========================',
    'FAILED tests/test_pay.py::test_expired - assert 200 == 402',
    '============================== 1 failed in 0.31s =============================='
  ].join('\n')
  const pytestB = pytestA.replace('test_expired', 'test_currency').replace('assert 200 == 402', 'assert 200 == 403')
  const tscA = [
    '> proj@1.0.0 typecheck',
    '> tsc --noEmit',
    '',
    'src/a.ts(12,9): error TS2322: Type number is not assignable to type string.',
    'src/b.ts(31,3): error TS2345: Argument of type string is not assignable to parameter of type number.',
    '',
    'Found 2 errors in 2 files.',
    '',
    'Errors  Files',
    '     2  src/a.ts:12',
    '     1  src/b.ts:31'
  ].join('\n')

  // ── jest：S1 的原始现场。失败行是 FAIL，断言块在下面；PASS 行必须先被排除，
  //    否则目标会取到通过的那个文件 —— 那正是 0.3.5 之前的真实故障。
  check(
    'golden jest: 目标取 FAIL 的文件，不是 PASS 的文件',
    samePath(errorTargetOf(jestA), 'test/pay.test.js'),
    'target=' + JSON.stringify(errorTargetOf(jestA))
  )
  check(
    'golden jest: 两种不同失败不得塌成同一指纹（S1 回归位）',
    errorFingerprint(jestA) !== errorFingerprint(jestB),
    errorFingerprint(jestA) + ' vs ' + errorFingerprint(jestB)
  )
  const jestSetA = failureSetOf(jestA)
  const jestSetB = failureSetOf(jestB)
  check(
    'golden jest: 断言块（Expected/Received）本身不产生条目',
    jestSetA.size === 1,
    'size=' + jestSetA.size + ' items=' + [...jestSetA].join(',')
  )
  // 0.3.9 口径变更（F8）：`FAIL <path>` 是**目标上下文**，不再是失败条目。
  //
  // 旧断言写的是 `jestSetB.size === 2 && jestSetA.every((it) => jestSetB.has(it))`，
  // 而它成立的唯一原因是那条 `test/pay.test.js|sha256("FAIL")` 幻影条目同时存在于
  // A 与 B 里 —— 断言把缺陷当成了规格。真实后果是整个文件的 N 条失败塌成一条恒定
  // 身份：O 的复发交集恒非空（健康 TDD 误报振荡），P 的收缩判定恒「没收缩」（永不开口）。
  //
  // 现在的规格是「每条 `●` 用例各自成条」：A 一条（断言失败）、B 一条（TypeError），
  // 两者身份必须不同，且**不共享任何条目** —— 共享就说明还有恒定的幻影在。
  check(
    'golden jest: 换成 TypeError 后是新身份，且不共享任何条目（F8 回归位）',
    jestSetB.size === 1 && jestSetA.size === 1 && [...jestSetA].every((it) => !jestSetB.has(it)),
    'A=' + [...jestSetA].join(',') + ' B=' + [...jestSetB].join(',')
  )
  // 裸表头不得产条目：它是目标，不是失败本体。这一条直接钉住 F8 的根因。
  check(
    'golden jest: 裸 FAIL 表头不产条目（只记目标）',
    failureSetOf('FAIL test/pay.test.js\n').size === 0,
    'items=' + [...failureSetOf('FAIL test/pay.test.js\n')].join(',')
  )
  // 反向：表头带用例名时是真正的失败陈述，必须照旧成条（否则 vitest 的
  // `FAIL src/a.test.ts > suite > case 1/2` 会因为「表头一律不吃」而丢掉身份）。
  check(
    'golden jest: 带用例名的 FAIL 行仍然成条（表头收窄的反向约束）',
    failureSetOf('FAIL src/a.test.ts > suite > case 1\n').size === 1,
    'items=' + [...failureSetOf('FAIL src/a.test.ts > suite > case 1\n')].join(',')
  )
  check(
    'golden jest: 集合里每一条都指向失败文件',
    [...jestSetA].every((it) => it.startsWith('test/pay.test.js|')),
    [...jestSetA].join(',')
  )
  // ── 大小写：词表判的是**自然语言**，不是路径，折叠必须无条件成立。
  //    修复前这一条用的是 foldCase（按平台折叠），于是 Linux 上 `FAIL` 匹配不到
  //    词表里的 `fail`，回溯把它吃进 token，目标变成 `FAIL test/pay.test.js` ——
  //    同一个文件在 Windows 与 Linux 上是两个身份，A/B 全线错位。
  //    这条断言在任何平台都必须绿（linux 轮之前是红的，正是它抓到的）。
  check(
    '大小写: 全大写前缀词不得被吃进目标（平台无关）',
    samePath(errorTargetOf('FAIL test/pay.test.js'), 'test/pay.test.js'),
    'target=' + JSON.stringify(errorTargetOf('FAIL test/pay.test.js'))
  )
  check(
    '大小写: ERROR 前缀同理（tsc / eslint 形态）',
    samePath(errorTargetOf('ERROR in src/a.ts:12'), 'src/a.ts'),
    'target=' + JSON.stringify(errorTargetOf('ERROR in src/a.ts:12'))
  )

  // ── vitest：` RUN  v2.1.8 <项目根>` 是版本头，不是失败目标。
  //    修复前它抢到了整段目标 c:/work/proj，并把项目根当成一条失败。
  check(
    'golden vitest: RUN 版本头不得成为目标（不得取到项目根）',
    samePath(errorTargetOf(vitestA), 'test/pay.test.js'),
    'target=' + JSON.stringify(errorTargetOf(vitestA))
  )
  check(
    'golden vitest: 整段只有一条失败，不因 Start at / Duration 增条目',
    failureSetOf(vitestA).size === 1,
    'items=' + [...failureSetOf(vitestA)].join(',')
  )
  // 0.3.6 口径变更：不再把数字归一成 <n>。
  // 位置类数字（:line:col）已被 <path> 规则整段吃掉；剩下的数字是失败语义
  // （expected 200 to be 402 / TS2322 / case-1），归一会把不同的失败抹成同一个。
  // 于是「只换期望值」也必须换指纹 —— 这才是 B 判「同一个错」的可靠口径。
  check(
    'golden vitest: 断言里的数字变化必须改变整段指纹（0.3.6 口径）',
    errorFingerprint(vitestA) !== errorFingerprint(vitestA.replace('402', '403')),
    errorFingerprint(vitestA) + ' vs ' + errorFingerprint(vitestA.replace('402', '403'))
  )

  // ── pytest：会话头（platform / rootdir / plugins / collected）与进度行都不许进集合。
  check(
    'golden pytest: 目标取失败文件，不取 rootdir',
    samePath(errorTargetOf(pytestA), 'tests/test_pay.py'),
    'target=' + JSON.stringify(errorTargetOf(pytestA))
  )
  check(
    'golden pytest: 集合里每一条都指向失败文件（会话头未造出 rootdir 条目）',
    [...failureSetOf(pytestA)].every((it) => it.startsWith('tests/test_pay.py|')),
    [...failureSetOf(pytestA)].join(',')
  )
  check(
    'golden pytest: 换用例名 + 换断言数字 → 集合身份改变',
    failureSetKey(failureSetOf(pytestA)) !== failureSetKey(failureSetOf(pytestB)),
    failureSetKey(failureSetOf(pytestA)) + ' vs ' + failureSetKey(failureSetOf(pytestB))
  )
  // 同上：换用例名 + 换断言数字，整段指纹也必须变（0.3.6 口径）。
  // 集合身份与整段指纹在这里终于同向 —— 之前是「集合分得开、指纹塌成一样」，
  // 正是 B 误报与 F 漏报的共同根因。
  check(
    'golden pytest: 换用例名 + 换数字 → 整段指纹也变（0.3.6 口径）',
    errorFingerprint(pytestA) !== errorFingerprint(pytestB),
    errorFingerprint(pytestA) + ' vs ' + errorFingerprint(pytestB)
  )

  // ── tsc：汇总尾部（Found N errors / Errors Files / 计数表行）曾被算成失败条目，
  //    于是「2 个错误」在集合里是 7 条，身份随错误计数漂移。
  const tscSet = failureSetOf(tscA)
  check(
    'golden tsc: 目标取第一条 error 的文件',
    samePath(errorTargetOf(tscA), 'src/a.ts'),
    'target=' + JSON.stringify(errorTargetOf(tscA))
  )
  check(
    'golden tsc: 两条真 error 恰好两条条目（汇总尾部与 npm banner 不进集合）',
    tscSet.size === 2,
    'size=' + tscSet.size + ' items=' + [...tscSet].join(',')
  )
  check(
    'golden tsc: 没有任何条目带空目标（计数表行曾造出 |hash）',
    [...tscSet].every((it) => !it.startsWith('|')),
    [...tscSet].join(',')
  )

  // ── 噪声行逐条：这些行单独喂进去必须一条都不产出。
  //    整段测试只能证明「这一段收敛了」，逐条才能定位是哪个形态漏了。
  const noiseLines = [
    '   Start at  12:04:31',
    '   Duration  412ms',
    ' Ran all test suites.',
    '> proj@1.0.0 typecheck',
    '> tsc --noEmit',
    'Found 2 errors in 2 files.',
    'Errors  Files',
    '     2  src/a.ts:12',
    ' RUN  v2.1.8 C:/work/proj',
    'RUNS  test/a.test.js',
    'tests/test_pay.py ..F                      [ 66%]',
    '> npm run build'
  ]
  for (const line of noiseLines) {
    check(
      'golden 噪声行不产生条目 — ' + line.trim(),
      failureSetOf(line).size === 0,
      'items=' + [...failureSetOf(line)].join(',')
    )
  }
}
// ── 30A. createMeasureSettler：不经过 apply，直接喂状态对象（P1-8 抽工厂的验收）
//
// 抽工厂的全部意义在这里：194 行的测量状态机原先只能靠 runTurn 端到端驱动，
// 想断言「失败面收缩时 repairChain 归零」得先造一整轮工具调用 + 事件顺序，
// 一旦红了只知道「第几步不对」。现在给个裸状态对象就能断言，失败直接指到分支。
const settlerState = (over = {}) => ({
  streakEdits: new Map(),
  blindWrites: 0,
  measureArmed: false,
  wroteWhileArmed: false,
  lastMeasure: void 0,
  fired: { AC: 0, B: 0, F: 0, P: 0, M: 0 },
  measureSeries: new Map(),
  writeSeq: 0,
  failEpisodes: new Map(),
  clock: 0,
  failSeq: 0,
  repairChain: 0,
  lastFailSet: new Set(),
  lastFailWriteSeq: 0,
  seenFailTargets: new Set(),
  futile: 0,
  ...over
})
const settler = createMeasureSettler({ cfg: { decayEditsOnVerify: true } })
const tscA = "src/a.ts(12,9): error TS2322: Type 'string' is not assignable to type 'number'."
const tscB = "src/b.ts(3,1): error TS2304: Cannot find name 'foo'."

// 30a：测量既没有路径、也没有会话 cwd → 无法归因，不动账本（A 类 P0 第 4 条）
//
// 这条用例原来守的是「命令里没有路径 = 管全部路径」，30a2 又把范围收到 cwd。
// 两者合起来的真实含义是：**只有知道工作区在哪时**，「没有路径参数」才等于覆盖全部。
// 一旦 cwd 也缺（宿主没给 / 老接口 / 外部调用），measureDirs 给空集合，旧实现
// 把它读成「覆盖全部」→ 清空 streakEdits、解除上膛、blindWrites 归零。
// 也就是最不知道范围的那一次测量，反而洗得最干净。
//
// 新口径：无法归因就不归因，只记 lastMeasure。方向是 C 多问一次，不是多清。
{
  const s = settlerState({ streakEdits: new Map([['C:/work/src/a.js', 3]]), blindWrites: 4, measureArmed: true, wroteWhileArmed: true })
  // args 空 + 不给 cwd 是**故意**的：这条守的就是「两个线索都没有」。
  // 补 cwd 会把被测分支变成 30a2（有 cwd 那一支），这条用例就再也不测 30a3 了。
  const cleared = settler(s, { tool: 'bash', args: {}, ok: true, exit: 0, atStep: 4, text: 'ok' })
  check('settler 无目录无 cwd：一条都不清（无法归因 ≠ 覆盖全部）', cleared === 0 && s.streakEdits.size === 1, 'cleared=' + cleared + ' size=' + s.streakEdits.size)
  check('settler 无目录无 cwd：不解除上膛', s.measureArmed === true && s.blindWrites === 4, 'armed=' + s.measureArmed + ' blind=' + s.blindWrites)
  check('settler 无目录无 cwd：仍记 lastMeasure 并推进 clock（测量事实照记）', s.lastMeasure?.atStep === 4 && s.lastMeasure.ok === true && s.clock === 1, JSON.stringify(s.lastMeasure) + ' clock=' + s.clock)

  // 唯一例外：PTC 写入（run_code 里的 tools.write）位置本来就未知，没有任何可匹配的
  // 目录，跑过任何一次测量都是它唯一能拿到的证据。这一支必须留着，否则纯 PTC 会话里
  // C 退化成「每次写入都开口」。
  // 刻意不给 cwd：这一支的全部意义是「没有目录可匹配，但有位置未知的写入」，
  // 给了 cwd 就变成 inPlace 那一支，PTC 例外分支再也测不到。
  const ptc = settlerState({ streakEdits: new Map(), blindWrites: 4, ptcWrites: 2, measureArmed: true, wroteWhileArmed: true })
  settler(ptc, { tool: 'bash', args: { command: 'npm test' }, ok: true, exit: 0, atStep: 5, text: 'ok' })
  check('settler 无 cwd 但有待归因 PTC 写入：仍然算兑现', ptc.blindWrites === 0 && ptc.measureArmed === false, 'blind=' + ptc.blindWrites + ' armed=' + ptc.measureArmed)
}

// 30a2：裸命令 + 会话 cwd → 只清 cwd 下的路径（第四轮 F5）
//
// 30a 守的是「命令里没有路径 = 管全部路径」，但那是**没有 cwd 时**的旧行为。
// 真机上每次测量都发生在一个具体的工作目录里：在 projA 跑一次绿的 `npm test`，
// 不可能证明 projB 里改完没验证的那几处被验证过了。旧实现一律走「dirs 为空」分支
// 清全部 streakEdits —— A 项目一条命令就能把 B 项目的盲改计数洗成 0，C 基本失效。
//
// 判据取 `session.header.cwd`：宿主自己也是这么读的（dsh-agent-loop、
// dsh-api-session-controller 都取 `session.header.cwd`），不是插件自造的字段。
{
  const s = settlerState({
    streakEdits: new Map([['C:/projA/src/a.js', 2], ['C:/projB/src/b.js', 3]]),
    blindWrites: 5,
    measureArmed: true,
    wroteWhileArmed: true
  })
  const cleared = settler(s, {
    tool: 'bash',
    args: { command: 'npm test' },
    ok: true,
    exit: 0,
    atStep: 3,
    text: 'ok',
    cwd: 'C:/projA'
  })
  check(
    'settler 裸命令 + cwd：只清 cwd 下的路径，别的项目不被洗白',
    cleared === 1 && s.streakEdits.size === 1 && s.streakEdits.has('C:/projB/src/b.js'),
    'cleared=' + cleared + ' left=' + [...s.streakEdits.keys()].join(',')
  )
  check(
    'settler 裸命令 + cwd：仍然解除武装（cwd 内的盲改确实被验证了）',
    s.measureArmed === false && s.blindWrites === 0,
    'armed=' + s.measureArmed + ' blind=' + s.blindWrites
  )
}

// 30a3：measureKey 必须把 cwd 编进 key，否则两个项目的同名命令共用一条 O series。
//
// `measureKey('bash', {command:'npm test', workdir:'C:/projA'})` 与 `{...'D:/projB'}`
// 过去都返回 `"bash|npm test"`，于是「A 项目翻转 → B 项目翻转」被读成
// 「同一条回路在振荡」，O 在两个项目之间串味。
{
  const withCwdA = measureKey('bash', { command: 'npm test' }, 'C:/projA')
  const withCwdB = measureKey('bash', { command: 'npm test' }, 'C:/projB')
  check('measureKey：同名命令在不同 cwd 是两条回路', withCwdA !== withCwdB, withCwdA + ' vs ' + withCwdB)
  check('measureKey：不带 cwd 时保持旧形状（向后兼容）', measureKey('bash', { command: 'npm test' }) === 'bash|npm test', measureKey('bash', { command: 'npm test' }))
  const workdirA = measureKey('bash', { command: 'npm test', workdir: 'C:/projA' })
  const workdirB = measureKey('bash', { command: 'npm test', workdir: 'D:/projB' })
  check('measureKey：显式 workdir 同样区分回路', workdirA !== workdirB, workdirA + ' vs ' + workdirB)
}

// 30b：测量带目录 → 只清它管得到的路径（在 C:/other 跑测试不能替 src 洗白）。
{
  const s = settlerState({ streakEdits: new Map([['C:/work/src/a.js', 2], ['C:/other/b.js', 2]]) })
  const cleared = settler(s, { tool: 'bash', args: { command: 'cd C:/work && npm test' }, ok: true, exit: 0, atStep: 5, text: 'ok' })
  check('settler 按目录：只清 C:/work 下的路径', cleared === 1 && s.streakEdits.size === 1 && s.streakEdits.has('C:/other/b.js'), 'cleared=' + cleared + ' left=' + [...s.streakEdits.keys()].join(','))
  check('settler 按目录：还剩没清的路径时不清空整张表', s.streakEdits.size === 1, 'left=' + s.streakEdits.size)
}

// 30c：decayEditsOnVerify=false 是完全关掉这条闸，不是「只关一半」。
{
  const off = createMeasureSettler({ cfg: { decayEditsOnVerify: false } })
  const s = settlerState({ streakEdits: new Map([['C:/work/src/a.js', 3]]), measureArmed: true })
  const cleared = off(s, { tool: 'bash', args: {}, ok: true, exit: 0, atStep: 6, text: 'ok' })
  check('settler 开关关掉：一条都不清', cleared === 0 && s.streakEdits.size === 1 && s.measureArmed === true, 'cleared=' + cleared + ' size=' + s.streakEdits.size)
}

// 30d：ok 测量重新武装 A / C / F / P，并把 futile 清零；B 不在此重新武装。
// 必须带 cwd：无候选目录的测量现在无法归因（30a），既不清账也不算兑现。
{
  const s = settlerState({ streakEdits: new Map([['C:/work/src/a.js', 3]]), fired: { AC: 2, B: 1, F: 1, P: 2, M: 0 }, futile: 3 })
  settler(s, { tool: 'bash', args: { command: 'npm test' }, ok: true, exit: 0, atStep: 7, text: 'ok', cwd: 'C:/work' })
  check('settler ok：A/C/F/P 重新武装、B 保持', s.fired.AC === 0 && s.fired.AC === 0 && s.fired.F === 0 && s.fired.P === 0 && s.fired.B === 1, JSON.stringify(s.fired))
  check('settler ok：futile 清零', s.futile === 0, 'futile=' + s.futile)
}

// ── 30d2：C 的重新武装只认「兑现了上膛」的成功测量
//
// 旧版无条件 `if (ok) s.fired.AC = 0`：真机 340 条 ok 测量里只有 38 条 cleared > 0
// （88.8% 清不掉），等于每跑一次命令就洗白一次 —— 盲改计数一路累加，同一个 turn
// 里 C 连响三次（blind 4 → 8 → 12），全量 18 条同 turn 重复开口都出自这里。
// A 在 30 号用例里早已改成有条件，C 是遗留的不一致。
{
  // 带目录 + 目录不匹配 + 无 PTC 写入：ok 但什么都没兑现 → C 不该重新武装。
  const miss = settlerState({
    streakEdits: new Map([['C:/work/src/a.js', 3]]),
    blindWrites: 4,
    fired: { AC: 1, B: 0, F: 0, P: 0, M: 0 }
  })
  const missCleared = settler(miss, { tool: 'bash', args: { command: 'cd C:/other && npm test' }, ok: true, exit: 0, atStep: 4, text: 'ok' })
  check('settler C：ok 但 cleared=0 → 不重新武装', missCleared === 0 && miss.fired.AC === 1, 'cleared=' + missCleared + ' firedC=' + miss.fired.AC)

  // 同一现场在有目录限定的测量里被清掉 → 重新武装。
  const hit = settlerState({
    streakEdits: new Map([['C:/work/src/a.js', 3]]),
    blindWrites: 4,
    fired: { AC: 1, B: 0, F: 0, P: 0, M: 0 }
  })
  const hitCleared = settler(hit, { tool: 'bash', args: { command: 'cd C:/work && npm test' }, ok: true, exit: 0, atStep: 4, text: 'ok' })
  check('settler C：cleared>0 的 ok → 重新武装', hitCleared === 1 && hit.fired.AC === 0, 'cleared=' + hitCleared + ' firedC=' + hit.fired.AC)
}

// 30e：失败测量无条件推进 failSeq —— 哪怕一条条目都解析不出来（P1-11 的直接断言）。
{
  const s = settlerState({ writeSeq: 1, lastFailWriteSeq: 0 })
  settler(s, { tool: 'bash', args: { command: 'npm test' }, ok: false, exit: 1, atStep: 8, text: '[exit code: 1]' , cwd: 'C:/work' })
  check('settler 失败但解析不出条目：failSeq 仍然 +1', s.failSeq === 1, 'failSeq=' + s.failSeq)
  check('settler 失败但解析不出条目：不造 episode', s.failEpisodes.size === 0, 'episodes=' + s.failEpisodes.size)
}

// 30f：P 的三态 —— 严格变小归零、一字未变归零、变了没变小才 +1。
{
  const one = failureSetOf(tscA)
  const two = new Set([...one, ...failureSetOf(tscB)])
  const shrunk = settlerState({ writeSeq: 2, lastFailWriteSeq: 1, repairChain: 2, lastFailSet: two, seenFailTargets: failureTargetsOf(two) })
  settler(shrunk, { tool: 'bash', args: { command: 'npx tsc --noEmit' }, ok: false, exit: 1, atStep: 9, text: tscA , cwd: 'C:/work' })
  check('settler P：失败面严格变小 → repairChain 归零', shrunk.repairChain === 0, 'chain=' + shrunk.repairChain)
  const same = settlerState({ writeSeq: 2, lastFailWriteSeq: 1, repairChain: 2, lastFailSet: one, seenFailTargets: failureTargetsOf(one) })
  settler(same, { tool: 'bash', args: { command: 'npx tsc --noEmit' }, ok: false, exit: 1, atStep: 9, text: tscA , cwd: 'C:/work' })
  check('settler P：一字未变 → 清零且不计数', same.repairChain === 0, 'chain=' + same.repairChain)
  const grew = settlerState({ writeSeq: 2, lastFailWriteSeq: 1, repairChain: 0, lastFailSet: one, seenFailTargets: failureTargetsOf(one) })
  settler(grew, { tool: 'bash', args: { command: 'npx tsc --noEmit' }, ok: false, exit: 1, atStep: 9, text: tscA + '\n' + tscB , cwd: 'C:/work' })
  check('settler P：变了但没变小 → 补丁链 +1', grew.repairChain === 1, 'chain=' + grew.repairChain)
  check('settler P：写入序号被记下，下一轮没有新写入就不再计', grew.lastFailWriteSeq === 2, 'lastFailWriteSeq=' + grew.lastFailWriteSeq)
}

// 30f2：P 在 jest 现场能数到补丁链（F8 的后果面）。
//
// 修复前 `FAIL <path>` 表头自己是一条恒定条目，整个文件的失败恒为 1 条集合：
// 「2 失败 → 修掉 1 个 → 仍 1 失败 → 仍 1 失败」的 shrunk / unchanged 两个判据都
// 看不到变化，repairChain 恒 0，P 永不开口。现在每个 `●` 用例各自成条。
{
  const jestOut = (cases) =>
    [
      'FAIL src/a.test.js',
      ...cases.flatMap(([name, exp, got]) => [
        `  ● ${name}`,
        '',
        '    expect(received).toBe(expected)',
        '',
        `    Expected: ${exp}`,
        `    Received: ${got}`,
        ''
      ]),
      `Tests:       ${cases.length} failed, 2 total`
    ].join('\n')
  const two = failureSetOf(jestOut([['one', 2, 1], ['two', 4, 3]]))
  const oneOfTwo = failureSetOf(jestOut([['two', 4, 3]]))
  const oneOther = failureSetOf(jestOut([['one', 2, 1]]))

  check(
    'P(jest)：2 失败 → 2 条条目（修复前恒为 1）',
    two.size === 2,
    'size=' + two.size + ' items=' + [...two].join(',')
  )
  check(
    'P(jest)：修掉一个 → 严格变小（shrunk 成立）',
    oneOfTwo.size === 1 && [...oneOfTwo].every((it) => two.has(it)),
    'size=' + oneOfTwo.size
  )
  check(
    'P(jest)：换一个错仍 1 条 → 与上一轮无交集（不是 unchanged）',
    oneOther.size === 1 && [...oneOther].every((it) => !oneOfTwo.has(it)),
    'items=' + [...oneOther].join(',')
  )

  const mk = () => settlerState()
  const s = mk()
  const run = (set) => {
    s.writeSeq += 1
    settler(s, { tool: 'bash', args: { command: 'npx jest' }, ok: false, exit: 1, atStep: s.writeSeq * 2, text: jestOut(set) , cwd: 'C:/work' })
    return s.repairChain
  }
  const c1 = run([['one', 2, 1], ['two', 4, 3]])
  const c2 = run([['two', 4, 3]])
  const c3 = run([['one', 2, 1]])
  check('P(jest)：首次失败建基线 chain=0', c1 === 0, 'chain=' + c1)
  check('P(jest)：2→1 收缩清链', c2 === 0, 'chain=' + c2)
  check('P(jest)：1→换一个错 补丁链 +1', c3 === 1, 'chain=' + c3)
}

// 30g：O 用条目交集判复发 —— 老失败里又添一条新的，仍算「同一个失败回来了」。
{
  const one = failureSetOf(tscA)
  // key 必须与 settler 内部算出的完全一致：measureKey 会把 cwd 拼进去（30a3），
  // 手写一个不含 cwd 的 key 会在补上 cwd 之后对不上，O 于是查不到历史。
  const key = measureKey('bash', { command: 'npx tsc --noEmit' }, 'C:/work')
  const recurring = settlerState({ writeSeq: 3, measureSeries: new Map([[key, { lastOk: true, lastWriteSeq: 2, flips: 0, recentFailSets: [[...one]] }]]) })
  settler(recurring, { tool: 'bash', args: { command: 'npx tsc --noEmit' }, ok: false, exit: 1, atStep: 10, text: tscA + '\n' + tscB , cwd: 'C:/work' })
  check('settler O：整集合变了但与历史有交集 → flips +1', recurring.measureSeries.get(key)?.flips === 1, 'flips=' + recurring.measureSeries.get(key)?.flips)
  const fresh = settlerState({ writeSeq: 3, measureSeries: new Map([[key, { lastOk: true, lastWriteSeq: 2, flips: 0, recentFailSets: [[...failureSetOf(tscB)]] }]]) })
  settler(fresh, { tool: 'bash', args: { command: 'npx tsc --noEmit' }, ok: false, exit: 1, atStep: 10, text: tscA , cwd: 'C:/work' })
  check('settler O：零交集（健康 TDD 的新红）→ 不计翻转', fresh.measureSeries.get(key)?.flips === 0, 'flips=' + fresh.measureSeries.get(key)?.flips)
}
// ── 30h：部分清除也解除武装（C 误报的直接根因）
//
// 旧逻辑要求 streakEdits 被清空才算「测过了」。带 workdir 的测量只清它管得到的目录，
// 剩下一条没清就保留 measureArmed + wroteWhileArmed —— 同一个 turn 里于是反复上膛
// 反复开口（实测同一 turn 最多响 3 次，全库 C 占注入的 71%）。
{
  const s = settlerState({
    streakEdits: new Map([['C:/work/src/a.js', 2], ['C:/other/b.js', 2]]),
    blindWrites: 4,
    measureArmed: true,
    wroteWhileArmed: true
  })
  const cleared = settler(s, { tool: 'bash', args: { command: 'cd C:/work && npm test' }, ok: true, exit: 0, atStep: 5, text: 'ok' })
  check('settler 部分清除：cleared===1 但武装照样解除', cleared === 1 && s.measureArmed === false, 'cleared=' + cleared + ' armed=' + s.measureArmed)
  check('settler 部分清除：wroteWhileArmed 解除且盲改计数清零', s.wroteWhileArmed === false && s.blindWrites === 0, 'wrote=' + s.wroteWhileArmed + ' blind=' + s.blindWrites)
  check('settler 部分清除：管不到的路径仍然留着', s.streakEdits.has('C:/other/b.js') && s.streakEdits.size === 1, 'left=' + [...s.streakEdits.keys()].join(','))
}

// ── 30i：失败的测量既不给 C 也不给 A 新的开口额度（没带来新事实，现场还在）
{
  const s = settlerState({ fired: { AC: 1, B: 0, F: 0, P: 0, M: 0 } })
  settler(s, { tool: 'bash', args: { command: 'npm test' }, ok: false, exit: 1, atStep: 6, text: '[exit code: 1]' , cwd: 'C:/work' })
  check('settler 失败测量：fired.C 保持 1（不重新武装）', s.fired.AC === 1, 'C=' + s.fired.AC)
  check('settler 失败测量：fired.A 保持 1（D5：失败的测量不算「测过了」）', s.fired.AC === 1, 'A=' + s.fired.AC)
}

// ── 30j：Git Bash 的 /c/… 方言必须与写入侧的 C:/… 对上（0.3.6 实测 bug）
//
// 真实日志 266 条 measure 里 238 条 cleared=0（89.5%）：本机 bash 工具是 MSYS Git Bash，
// `cd /c/Users/… && npm test` 给出的候选是 `/c/users/…`，写入侧记的是 `C:/Users/…`，
// 两边永不相交 ⇒ 上膛状态永不解除 ⇒ C 在同一个现场反复开口（占注入 72.5%、命中率 8.3%）。
{
  // 两侧统一写小写：这条断言只测「方言归一」，大小写折叠是 foldCase 的事，
  // 而 test:posix / test:linux 变体把 CASE_INSENSITIVE 关掉了，混在一起会红。
  const s = settlerState({
    streakEdits: new Map([['c:/users/x/src/a.js', 3]]),
    blindWrites: 4,
    measureArmed: true,
    wroteWhileArmed: true
  })
  const cleared = settler(s, { tool: 'bash', args: { command: 'cd /c/users/x && npm test' }, ok: true, exit: 0, atStep: 6, text: 'ok' })
  check('settler MSYS 方言：/c/… 与 c:/… 视为同一目录', cleared === 1 && s.streakEdits.size === 0, 'cleared=' + cleared + ' size=' + s.streakEdits.size)
  check('settler MSYS 方言：上膛解除、盲改清零', s.measureArmed === false && s.blindWrites === 0, 'armed=' + s.measureArmed + ' blind=' + s.blindWrites)
  const wrong = settlerState({ streakEdits: new Map([['c:/users/x/src/a.js', 3]]) })
  const other = settler(wrong, { tool: 'bash', args: { command: 'cd /c/users/y && npm test' }, ok: true, exit: 0, atStep: 6, text: 'ok' })
  check('settler MSYS 方言：别的目录仍然不清（不是把 /c/ 一律当 C 盘根）', other === 0 && wrong.streakEdits.size === 1, 'cleared=' + other)

  // WSL 方言：同一条命令经 `wsl.exe -e bash -c` 跑出来，候选是 /mnt/c/users/x。
  const wslState = settlerState({
    streakEdits: new Map([['c:/users/x/src/a.js', 3]]),
    blindWrites: 4,
    measureArmed: true,
    wroteWhileArmed: true
  })
  const wslCleared = settler(wslState, { tool: 'bash', args: { command: 'cd /mnt/c/users/x && npm test' }, ok: true, exit: 0, atStep: 6, text: 'ok' })
  check('settler WSL 方言：/mnt/c/… 与 c:/… 视为同一目录', wslCleared === 1 && wslState.measureArmed === false, 'cleared=' + wslCleared + ' armed=' + wslState.measureArmed)
  const wslOther = settlerState({ streakEdits: new Map([['c:/users/x/src/a.js', 3]]) })
  const wslMiss = settler(wslOther, { tool: 'bash', args: { command: 'cd /mnt/data/x && npm test' }, ok: true, exit: 0, atStep: 6, text: 'ok' })
  check('settler WSL 方言：/mnt/data 不是盘符挂载点，不清', wslMiss === 0 && wslOther.streakEdits.size === 1, 'cleared=' + wslMiss)
}

// ── 30k：解除武装不能只看 cleared（PTC 写入没有路径可匹配）
//
// cleared 只由「按路径清 streakEdits」产生，而 PTC 写入（run_code 里的 tools.write）
// 按设计不进 streakEdits —— 代码文本里看不出写到哪个目录。于是纯 PTC 会话里
// cleared 恒为 0，measureArmed / wroteWhileArmed 永远是 true，C 退化成「每次写入都开口」。
// 实测：两次成功测量 cleared=0 之后 blindWrites 仍在涨（session-26d0c3f5 turn 25）。
{
  // 纯 PTC 会话：只有 blindWrites，streakEdits 空。带 workdir 的测量也必须解除。
  const s = settlerState({ blindWrites: 9, ptcWrites: 9, measureArmed: true, wroteWhileArmed: true })
  const cleared = settler(s, { tool: 'bash', args: { command: 'cd C:/work && npm test' }, ok: true, exit: 0, atStep: 9, text: 'ok' })
  check('settler PTC：streakEdits 空时 cleared 仍为 0', cleared === 0, 'cleared=' + cleared)
  check('settler PTC：带目录的测量照样解除武装', s.measureArmed === false && s.wroteWhileArmed === false, 'armed=' + s.measureArmed + ' wrote=' + s.wroteWhileArmed)
  check('settler PTC：盲改与 PTC 计数一起归零', s.blindWrites === 0 && s.ptcWrites === 0, 'blind=' + s.blindWrites + ' ptc=' + s.ptcWrites)

  // 裸测量 + cwd：管得到 cwd，即使 streakEdits 空也要解除（30a 之后必须带 cwd，
  // 否则「无候选目录」会走无法归因那一支，见 30a3）。
  const bare = settlerState({ blindWrites: 5, measureArmed: true, wroteWhileArmed: true })
  const bareCleared = settler(bare, { tool: 'bash', args: { command: 'npm test' }, ok: true, exit: 0, atStep: 3, text: 'ok', cwd: 'C:/work' })
  check('settler 裸测量（有 cwd）：没有 streakEdits 也解除武装', bareCleared === 0 && bare.measureArmed === false && bare.blindWrites === 0, 'cleared=' + bareCleared + ' armed=' + bare.measureArmed)

  // 反向守卫：带目录 + 目录不匹配 + 没有 PTC 写入 → 仍然保留武装。
  // 「别的目录的测量不该替这个目录洗白」这条设计不能顺手破掉。
  const miss = settlerState({
    streakEdits: new Map([['c:/work/src/a.js', 3]]),
    blindWrites: 4,
    measureArmed: true,
    wroteWhileArmed: true
  })
  const missCleared = settler(miss, { tool: 'bash', args: { command: 'cd C:/other && npm test' }, ok: true, exit: 0, atStep: 4, text: 'ok' })
  check('settler 目录不匹配：没有 PTC 写入时武装保留', missCleared === 0 && miss.measureArmed === true && miss.blindWrites === 4, 'cleared=' + missCleared + ' armed=' + miss.measureArmed)

  // 开关关掉时连 PTC 分支也不许动（30c 的契约同样适用于新加的两支）。
  const off = createMeasureSettler({ cfg: { decayEditsOnVerify: false } })
  const offState = settlerState({ blindWrites: 9, ptcWrites: 9, measureArmed: true, wroteWhileArmed: true })
  off(offState, { tool: 'bash', args: {}, ok: true, exit: 0, atStep: 9, text: 'ok' })
  check('settler 开关关掉：PTC 计数与武装都保持原样', offState.measureArmed === true && offState.blindWrites === 9 && offState.ptcWrites === 9, 'armed=' + offState.measureArmed + ' blind=' + offState.blindWrites)
}

// ── 30l：盘符根候选只能精确匹配，不能当整盘前缀（P0）
//
// 候选侧的 dirOfMatch 已经保证「目录参数不剥父目录」，但根下的文件（`npm test -- C:/a.ts`）
// 剥出来就是 `c:`，而 `candidate.startsWith('c:/')` 对 C 盘任何文件都成立 ——
// 实测一条这样的测量把 4 条 streakEdits 清到 1 条，C 在 C 盘上等于失效。
// 方向与 dirOfMatch 一致：宁可少清一次，不能把整盘洗白。
{
  const mk = () => settlerState({
    // 大写盘符：settler 的匹配是逐字符的（大小写折叠发生在 normDir / dirOf 里，
    // 而 test:linux 变体把 CASE_INSENSITIVE 关掉后就不再折），写小写会在 linux 变体红。
    streakEdits: new Map([
      ['C:/work/a.ts', 3],
      ['C:/work/b.ts', 3],
      ['C:/work/sub/c.js', 3],
      ['D:/other/x.js', 3]
    ]),
    blindWrites: 4,
    measureArmed: true,
    wroteWhileArmed: true
  })

  // 根下文件的测量不该替 c:/work/** 洗白
  // 这三条同样**故意**不给 cwd：补上 cwd:'C:/work' 会多一个 `c:/work` 候选，
  // `C:/work/**` 会被那个候选清掉，就测不到「根下文件剥出的 `c:` 是否当前缀」这一支。
  const s1 = mk()
  const c1 = settler(s1, { tool: 'bash', args: { command: 'npm test -- C:/a.ts' }, ok: true, exit: 0, atStep: 5, text: 'ok' })
  check('settler 盘符根：根下文件的测量不洗白子目录', c1 === 0 && s1.streakEdits.size === 4, 'cleared=' + c1 + ' size=' + s1.streakEdits.size)
  check('settler 盘符根：武装保留', s1.measureArmed === true && s1.wroteWhileArmed === true, 'armed=' + s1.measureArmed)

  // 显式整盘（workdir:'C:/'）同样只精确匹配：语义上它确实管辖全盘，但候选形态与
  // 「根下文件剥出来的 c:」不可区分，所以按保守方向处理。
  const s2 = mk()
  const c2 = settler(s2, { tool: 'bash', args: { workdir: 'C:/', command: 'npm test' }, ok: true, exit: 0, atStep: 5, text: 'ok' })
  check('settler 盘符根：显式整盘也不洗白子目录', c2 === 0 && s2.streakEdits.size === 4, 'cleared=' + c2 + ' size=' + s2.streakEdits.size)

  // 同盘符根精确相等仍然要清 —— 守卫是「不当前缀」，不是「永不清」。
  const s3 = settlerState({
    streakEdits: new Map([['C:/a.ts', 3]]),
    blindWrites: 4,
    measureArmed: true,
    wroteWhileArmed: true
  })
  const c3 = settler(s3, { tool: 'bash', args: { command: 'npm test -- C:/a.ts' }, ok: true, exit: 0, atStep: 5, text: 'ok' })
  check('settler 盘符根：同一条路径仍要清', c3 === 1 && s3.measureArmed === false, 'cleared=' + c3 + ' armed=' + s3.measureArmed)

  // 正常的目录候选不受影响（回归保护：别把守卫写成对 c:/work 也生效）
  const s4 = mk()
  const c4 = settler(s4, { tool: 'bash', args: { workdir: 'C:/work', command: 'npm test' }, ok: true, exit: 0, atStep: 5, text: 'ok' })
  check('settler 盘符根：普通目录候选照旧清自己那一层', c4 === 3 && s4.streakEdits.size === 1, 'cleared=' + c4 + ' size=' + s4.streakEdits.size)
}

// ── 30m：就地测量（唯一候选目录 == 会话 cwd）也要兑现上膛
//
// 守的是 cleared 的归因盲区：一次**成功**的测量如果一条 streakEdits 都没清到
// （cleared === 0），旧口径判它「没带来新事实」，blindWrites 原样保留 —— 于是之后
// 每次写入都在旧计数上继续累加，直到撞线。真机 step 9/10 的
// `node check_i2i_client.cjs` 正是这种：确实是验证，cleared=0。
//
// 边界是「唯一候选目录就是 cwd」。`cd C:/other && npm test` 会产生两个候选，
// 不算就地 —— 那等于允许别的项目替这个项目洗白（反向守卫在 30k 里锁着）。
{
  // 正例：裸命令 + cwd，streakEdits 全在别的盘 → cleared=0，仍然兑现
  const s = settlerState({
    streakEdits: new Map([['d:/other/x.js', 3]]),
    blindWrites: 4,
    measureArmed: true,
    wroteWhileArmed: true
  })
  const cleared = settler(s, {
    tool: 'bash',
    args: { command: 'node check_i2i_client.cjs' },
    ok: true,
    exit: 0,
    atStep: 9,
    text: 'ok',
    cwd: 'C:/work'
  })
  check(
    'settler 就地测量：cleared=0 的成功测量也兑现上膛',
    cleared === 0 && s.measureArmed === false && s.blindWrites === 0,
    'cleared=' + cleared + ' armed=' + s.measureArmed + ' blind=' + s.blindWrites
  )
  check(
    'settler 就地测量：C 重新武装（否则同一现场再也开不了口）',
    s.fired.AC === 0,
    'fired.C=' + s.fired.AC
  )

  // 反例一：cd 到别的目录 → 两个候选 → 不算就地，武装保留
  const cdOther = settlerState({
    streakEdits: new Map([['d:/other/x.js', 3]]),
    blindWrites: 4,
    measureArmed: true,
    wroteWhileArmed: true
  })
  const cdCleared = settler(cdOther, {
    tool: 'bash',
    args: { command: 'cd C:/elsewhere && npm test' },
    ok: true,
    exit: 0,
    atStep: 9,
    text: 'ok',
    cwd: 'C:/work'
  })
  check(
    'settler 就地测量：cd 到别处不算就地（两个候选目录）',
    cdCleared === 0 && cdOther.measureArmed === true && cdOther.blindWrites === 4,
    'cleared=' + cdCleared + ' armed=' + cdOther.measureArmed + ' blind=' + cdOther.blindWrites
  )

  // 反例二：就地但测量失败 → 不兑现（D5：红的测试不产生「这批改动被验证过」）
  const failed = settlerState({
    streakEdits: new Map([['d:/other/x.js', 3]]),
    blindWrites: 4,
    measureArmed: true,
    wroteWhileArmed: true
  })
  const failedCleared = settler(failed, {
    tool: 'bash',
    args: { command: 'node check_i2i_client.cjs' },
    ok: false,
    exit: 1,
    atStep: 9,
    text: 'boom',
    cwd: 'C:/work'
  })
  check(
    'settler 就地测量：失败的测量不兑现上膛',
    failedCleared === 0 && failed.measureArmed === true && failed.blindWrites === 4,
    'cleared=' + failedCleared + ' armed=' + failed.measureArmed + ' blind=' + failed.blindWrites
  )
}

// ── 30n：两轴分流 —— `--fix` 解武装但不清账（A 类 P0 的正解）
//
// 这是拆轴的**唯一**存在理由，所以必须在这里锁住，否则下次有人图省事把
// `checked || got` 改回 `checked`，测试不会红。
//
// 现场（真机形态）：改 4 处 → `npx eslint --fix src/`。
//   · 旧行为：measure=true → 清空 streakEdits、blindWrites 归零、武装解除。
//     结果「改了 4 处从没验证过」被一条格式化命令洗成「已验证」。
//   · 只有 verifies：A 的账本保住了，但 C 也一起不解 —— 模型确实看见了改后的
//     代码（--fix 打印了它改了什么），「一次都没回头看过」这句话与事实相反，
//     之后 blindWrites 继续累积到撞线，撞线时说的话是错的。
//   · 两轴：解武装（got）+ 不清账（!checked）。两句话各自成立。
{
  const s = settlerState({
    streakEdits: new Map([['C:/work/src/a.js', 4]]),
    blindWrites: 4,
    measureArmed: true,
    wroteWhileArmed: true,
    fired: { AC: 2, B: 0, F: 0, P: 0, M: 0 }
  })
  const cleared = settler(s, {
    tool: 'bash',
    args: { command: 'npx eslint --fix src/' },
    ok: true,
    exit: 0,
    atStep: 12,
    text: 'fixed 3 problems',
    cwd: 'C:/work',
    obtains: true,
    verifies: false
  })
  check(
    '30n 两轴：--fix 一条 streakEdits 都不清（改文件不是验证）',
    cleared === 0 && s.streakEdits.get('C:/work/src/a.js') === 4,
    'cleared=' + cleared + ' size=' + s.streakEdits.size + ' n=' + s.streakEdits.get('C:/work/src/a.js')
  )
  // C 的文案是「中间没有跑过任何验证」。`--fix` 跑完，那句话**仍然成立** ——
  // 它改了文件，没有验证任何东西。所以武装保留。这一条是拆轴时最容易搞反的地方：
  // 直觉说「模型看见新代码了，视野回来了」，但闸门说的是「没验证过」，两句话不同。
  // 若哪天有人把 obtains 接到这一支上，这条会立刻 red。
  check(
    '30n 两轴：--fix 不解除武装（它没验证任何东西，C 那句话仍成立）',
    s.measureArmed === true && s.blindWrites === 4,
    'armed=' + s.measureArmed + ' blind=' + s.blindWrites
  )
  check(
    '30n 两轴：--fix 不重新武装 A（证据没变，同一句话不该再说一遍）',
    s.fired.AC === 2,
    'fired.A=' + s.fired.AC
  )

  // 反向：真测量两轴都为真 → 照旧清账、解武装、重新武装 A。拆轴不能把正常路径搞坏。
  const t = settlerState({
    streakEdits: new Map([['C:/work/src/a.js', 4]]),
    blindWrites: 4,
    measureArmed: true,
    wroteWhileArmed: true,
    fired: { AC: 2, B: 0, F: 0, P: 0, M: 0 }
  })
  const tCleared = settler(t, {
    tool: 'bash',
    args: { command: 'npm test' },
    ok: true,
    exit: 0,
    atStep: 12,
    text: 'ok',
    cwd: 'C:/work',
    obtains: true,
    verifies: true
  })
  check(
    '30n 两轴：真测量照旧清账 + 解武装 + 重新武装 A',
    tCleared === 1 && t.streakEdits.size === 0 && t.measureArmed === false &&
      t.blindWrites === 0 && t.fired.AC === 0,
    'cleared=' + tCleared + ' size=' + t.streakEdits.size + ' armed=' + t.measureArmed +
      ' blind=' + t.blindWrites + ' firedA=' + t.fired.AC
  )

  // 失败时两轴一律不动（D5）：红的 --fix 连视野都算不上 —— 它没跑完。
  const f = settlerState({
    streakEdits: new Map([['C:/work/src/a.js', 4]]),
    blindWrites: 4,
    measureArmed: true,
    wroteWhileArmed: true
  })
  const fCleared = settler(f, {
    tool: 'bash',
    args: { command: 'npx eslint --fix src/' },
    ok: false,
    exit: 1,
    atStep: 12,
    text: 'error',
    cwd: 'C:/work',
    obtains: true,
    verifies: false
  })
  check(
    '30n 两轴：失败的 --fix 既不清账也不解武装',
    fCleared === 0 && f.streakEdits.size === 1 && f.measureArmed === true && f.blindWrites === 4,
    'cleared=' + fCleared + ' size=' + f.streakEdits.size + ' armed=' + f.measureArmed + ' blind=' + f.blindWrites
  )
}

// ── 30n2：obtains-only 成功不是验证通过 —— 不得清零验证语义的计数器
//
// `eslint --fix` / `prettier --write` 的成功只满足 ok=true，checked=false。
// 修复前两处 `if (ok)` 会把 futile、fired.F/P、repairChain、lastFailSet 全清掉：
// 模型被提醒后正常格式化一次，就抹掉了 M 的无效提醒账和 P 的补丁链。
{
  const one = failureSetOf(tscA)
  const mk = () => settlerState({
    streakEdits: new Map([['C:/work/src/a.js', 4]]),
    blindWrites: 4,
    measureArmed: true,
    wroteWhileArmed: true,
    writeSeq: 2,
    lastFailWriteSeq: 1,
    repairChain: 2,
    lastFailSet: one,
    seenFailTargets: failureTargetsOf(one),
    futile: 2,
    fired: { AC: 1, B: 1, F: 1, P: 1, M: 0 }
  })
  const fixCall = {
    tool: 'bash',
    args: { command: 'npx eslint --fix src/' },
    ok: true,
    exit: 0,
    atStep: 12,
    text: 'fixed 3 problems',
    cwd: 'C:/work',
    obtains: true,
    verifies: false
  }

  const fixed = mk()
  settler(fixed, { ...fixCall, cwd: 'C:/work' })
  check('30n2：obtains-only 成功不清 futile', fixed.futile === 2, 'futile=' + fixed.futile)
  check(
    '30n2：obtains-only 成功不重新武装 F/P',
    fixed.fired.F === 1 && fixed.fired.P === 1,
    JSON.stringify(fixed.fired)
  )
  check(
    '30n2：obtains-only 成功不清补丁链、失败基线与写入基线',
    fixed.repairChain === 2 && fixed.lastFailSet.size === one.size && fixed.lastFailWriteSeq === 1,
    'chain=' + fixed.repairChain + ' failSet=' + fixed.lastFailSet.size + ' lastFailWriteSeq=' + fixed.lastFailWriteSeq
  )
  check(
    '30n2：obtains-only 成功不动 A/C 账本与已提醒状态',
    fixed.streakEdits.get('C:/work/src/a.js') === 4 && fixed.blindWrites === 4 &&
      fixed.measureArmed === true && fixed.fired.AC === 1 && fixed.fired.AC === 1,
    'streak=' + fixed.streakEdits.get('C:/work/src/a.js') + ' blind=' + fixed.blindWrites +
      ' armed=' + fixed.measureArmed + ' fired=' + JSON.stringify(fixed.fired)
  )
  check(
    '30n2：审计仍记下这次只取得、不验证',
    fixed.lastMeasure?.ok === true && fixed.lastMeasure?.obtains === true && fixed.lastMeasure?.verifies === false,
    JSON.stringify(fixed.lastMeasure)
  )

  // 格式化之后来一次真正的失败验证：链条必须从 2 接着走到 3，而不是被格式化洗成 0 或 1。
  const red = mk()
  settler(red, { ...fixCall, cwd: 'C:/work' })
  settler(red, {
    tool: 'bash',
    args: { command: 'npx tsc --noEmit' },
    ok: false,
    exit: 1,
    atStep: 13,
    text: tscA + '\n' + tscB,
    cwd: 'C:/work',
    obtains: true,
    verifies: true
  })
  check('30n2：格式化后真正的失败验证仍把补丁链 2 → 3', red.repairChain === 3, 'chain=' + red.repairChain)
  check(
    '30n2：失败验证不清 futile / fired.F / fired.P',
    red.futile === 2 && red.fired.F === 1 && red.fired.P === 1,
    'futile=' + red.futile + ' fired=' + JSON.stringify(red.fired)
  )

  // 失败的 obtains-only 也不能掉进 P 的 else-if：空失败集会被误读成「失败面收缩」。
  const brokenFix = mk()
  settler(brokenFix, {
    tool: 'bash',
    args: { command: 'npx eslint --fix src/' },
    ok: false,
    exit: 1,
    atStep: 12,
    text: 'error: unfixable',
    cwd: 'C:/work',
    obtains: true,
    verifies: false
  })
  check(
    '30n2：失败的 obtains-only 不推补丁链、不清验证计数器',
    brokenFix.repairChain === 2 && brokenFix.lastFailSet.size === one.size &&
      brokenFix.futile === 2 && brokenFix.fired.F === 1 && brokenFix.fired.P === 1,
    'chain=' + brokenFix.repairChain + ' failSet=' + brokenFix.lastFailSet.size +
      ' futile=' + brokenFix.futile + ' fired=' + JSON.stringify(brokenFix.fired)
  )

  // 阳性对照：真正的验证成功照旧全部清零、重新武装。
  const green = mk()
  settler(green, {
    tool: 'bash',
    args: { command: 'npm test' },
    ok: true,
    exit: 0,
    atStep: 14,
    text: '12 passed',
    cwd: 'C:/work',
    obtains: true,
    verifies: true
  })
  check(
    '30n2 对照：真正的验证成功照旧清 futile / F/P / 补丁链 / 失败基线',
    green.futile === 0 && green.fired.F === 0 && green.fired.P === 0 &&
      green.repairChain === 0 && green.lastFailSet.size === 0,
    'futile=' + green.futile + ' fired=' + JSON.stringify(green.fired) +
      ' chain=' + green.repairChain + ' failSet=' + green.lastFailSet.size
  )
  check(
    '30n2 对照：真正的验证成功照旧清 A/C 账本并重新武装',
    green.streakEdits.size === 0 && green.blindWrites === 0 && green.measureArmed === false &&
      green.fired.AC === 0 && green.fired.AC === 0,
    'streak=' + green.streakEdits.size + ' blind=' + green.blindWrites + ' armed=' + green.measureArmed +
      ' fired=' + JSON.stringify(green.fired)
  )

  // 文件名像探针只说明「可能交回了输出」，不证明断言覆盖改动。成功退出也不得洗账。
  const probe = measureVerdict('ops_bash', { command: 'node probe.mjs' }, {
    measureCommands: DEFAULT_MEASURE_COMMANDS, measureIntent: /验证|测试/i
  })
  check(
    '30n3：探针脚本只算 obtained/medium，不算高置信验证',
    probe.obtains === true && probe.verifies === false && probe.confidence === 'medium' && probe.rule === 'probe-script',
    JSON.stringify(probe)
  )
  const observed = mk()
  settler(observed, {
    tool: 'bash', args: { command: 'node probe.mjs' }, ok: true, exit: 0, atStep: 12,
    text: 'probe finished', cwd: 'C:/work', obtains: probe.obtains, verifies: probe.verifies
  })
  check(
    '30n3：成功的探针脚本不清验证计数器 / 补丁链 / A/C 账本',
    observed.futile === 2 && observed.fired.F === 1 && observed.fired.P === 1 &&
      observed.repairChain === 2 && observed.lastFailSet.size === one.size &&
      observed.streakEdits.get('C:/work/src/a.js') === 4 && observed.blindWrites === 4 &&
      observed.fired.AC === 1 && observed.fired.AC === 1 &&
      observed.lastMeasure?.obtains === true && observed.lastMeasure?.verifies === false,
    JSON.stringify({ futile: observed.futile, fired: observed.fired, chain: observed.repairChain,
      streak: observed.streakEdits.get('C:/work/src/a.js'), blind: observed.blindWrites, last: observed.lastMeasure })
  )
}

// ── 30p：settler() 调用必须带归因来源，否则它测的是生产环境不存在的语义
//
// 这条是元测试：扫自己的源码，而不是跑行为。理由是「有没有传 cwd」这件事
// 在任何一次运行里都看不出来 —— 缺 cwd 的调用照样绿，只是它走的是 30a3
// 那条「无法归因」分支，而真机上每一次测量都带着 session.header.cwd。
// 于是「新增一条用例忘了给 cwd」不会红，只会让覆盖面悄悄退回到一个不存在的场景。
//
// 允许的四种归因来源（任一即可）：`cwd:` / `workdir:` / 命令里的 `cd ` / 路径参数。
// 都不给的必须在同一行附近写明理由（`故意` 或 `刻意`），否则算漏。
{
  const self = readFileSync(new URL('./sim.mjs', import.meta.url), 'utf8')
  const bare = []
  const re = /(?<![\w.])settler\(/g
  let m
  while ((m = re.exec(self)) !== null) {
    const open = self.indexOf('(', m.index)
    let depth = 0
    let end = open
    for (; end < self.length; end += 1) {
      if (self[end] === '(') depth += 1
      else if (self[end] === ')') {
        depth -= 1
        if (depth === 0) break
      }
    }
    const body = self.slice(open, end + 1)
    const line = self.slice(0, m.index).split('\n').length
    if (/\bcwd:/.test(body) || /\bworkdir:/.test(body)) continue
    if (/command:\s*'[^']*\bcd\s/.test(body)) continue
    if (/--\s*[A-Za-z]:\//.test(body)) continue
    // 上下文窗口：前后各 8 行内出现「故意 / 刻意」就算已说明。
    const lines = self.split('\n')
    const ctx = lines.slice(Math.max(0, line - 9), line + 8).join('\n')
    if (/故意|刻意/.test(ctx)) continue
    bare.push('L' + line)
  }
  check(
    '30p settler() 调用都带归因来源（cwd / workdir / cd / 路径），否则要写明理由',
    bare.length === 0,
    bare.length === 0 ? '全部有归因或已说明' : '缺归因且未说明：' + bare.join(', ')
  )
}

// ── 30o：`measure` 行是回路的账，只有 verifies 才写
//
// 面板的 `measures.total`、注入行的 `measured=yes` 回填、`telemetryAnomaly` 的
// callId 配对，三者都读这一行。`--fix` 写进来会让它们一起把「改了 4 处然后
// 格式化了一下」读成「验证过了」—— 面板数字是对的，只是它数的是另一件事。
//
// 这条守的是**写日志的条件**，不是判据本身：判据那边 30n 已经锁了。
// 两处都要锁，因为中间隔着一个 `record()` 调用，删掉那个 if 不会有任何类型错误。
{
  const state = settlerState({
    streakEdits: new Map([['C:/work/src/a.js', 4]]),
    blindWrites: 4,
    measureArmed: true,
    wroteWhileArmed: true
  })
  // 直接走结算器看不到 record()；这里改用 deliverer 的日志断言路径太绕，
  // 改为断言 `lastMeasure` 的两轴 —— 它是 record 决策的输入，也是审计读的那份。
  settler(state, {
    tool: 'bash',
    args: { command: 'npx eslint --fix src/' },
    ok: true,
    exit: 0,
    atStep: 7,
    text: 'fixed',
    cwd: 'C:/work',
    obtains: true,
    verifies: false
  })
  check(
    '30o lastMeasure 记下两轴：--fix 是 obtains=true / verifies=false',
    state.lastMeasure.obtains === true && state.lastMeasure.verifies === false,
    JSON.stringify(state.lastMeasure)
  )
  settler(state, {
    tool: 'bash',
    args: { command: 'npm test' },
    ok: true,
    exit: 0,
    atStep: 9,
    text: 'ok',
    cwd: 'C:/work',
    obtains: true,
    verifies: true
  })
  check(
    '30o lastMeasure 记下两轴：npm test 两轴都为真',
    state.lastMeasure.obtains === true && state.lastMeasure.verifies === true,
    JSON.stringify(state.lastMeasure)
  )
}

// ── 31. createDeliverer：不经过 apply，直接断言日志形状与消息形状（P1-8）
//
// 抽工厂的收益就在这里：deliver 过去只能在跑完一整轮、等到某个信号真的开口之后才被间接覆盖，
// 日志字段少一个 / 顺序变了 / sample 忘了截断，都没有断言会红。现在直接喂状态对象。
{
  const delivererState = (over = {}) => ({
    pendings: [],
    lastAction: 'bash',
    edits: new Map(),
    streakEdits: new Map(),
    errors: new Map(),
    searchedThisTurn: false,
    lastMeasure: void 0,
    ...over
  })
  const makeDeliverer = () => {
    const records = []
    const infos = []
    const ctx = { logger: { info: (line) => infos.push(line) } }
    const deliver = createDeliverer({ ctx, record: async (line) => { records.push(line) } })
    return { deliver, records, infos }
  }
  const decision = () => ({ kind: 'inject', messages: [{ role: 'system', content: [] }], reason: 'A' })
  const session = { id: 'sess-1' }

  // 31a. 埋点形状：pendings 是「这次注入之后发生了什么」的唯一来源，字段缺一个就永远收不到结果
  {
    const { deliver } = makeDeliverer()
    const s = delivererState()
    await deliver(session, { turn: 3, step: '7', decision: decision(), s, text: 'hi', tag: 'A', inj: 2, extra: '' })
    const p = s.pendings[0]
    check(
      'deliverer 埋点：atStep 转成数字、before 取注入前的最后动作',
      s.pendings.length === 1 && p.inj === 2 && p.tag === 'A' && p.turn === 3 && p.atStep === 7 && p.before === 'bash',
      JSON.stringify(p)
    )
    check(
      'deliverer 埋点：firstSeen / first / changed 都是初始态',
      p.firstSeen === false && p.first === void 0 && p.changed === false,
      JSON.stringify(p)
    )
  }

  // 31b. 日志行：面板按 inj= 关联、按 chars/tokens 统计，字段名是外部契约
  {
    const { deliver, records, infos } = makeDeliverer()
    const s = delivererState()
    await deliver(session, { turn: 3, step: 7, decision: decision(), s, text: 'hello', tag: 'A', inj: 2, extra: '' })
    const line = records[0]
    check('deliverer 日志：inject 前缀与 session/turn/step/signals/inj 都在', /^inject session=sess-1 turn=3 step=7 signals=A inj=2 /.test(line), line)
    check('deliverer 日志：chars 与 tokens 按实际文本算', line.includes('chars=5 ') && / tokens=\d+ /.test(line), line)
    check('deliverer 日志：没测量过写 measured=no', line.includes('measured=no'), line)
    check('deliverer 日志：logger.info 也收到一条，且带注入序号', infos.length === 1 && infos[0].includes('inject session=sess-1 turn=3 step=7 signals=A'), infos.join(' | '))
  }

  // 31c. measured=yes 的两种结局必须可区分：ok 与 fail 都是「测过了」，但结论相反
  {
    const okRun = makeDeliverer()
    await okRun.deliver(session, { turn: 1, step: 1, decision: decision(), s: delivererState({ lastMeasure: { tool: 'bash', ok: true } }), text: 'x', tag: 'C', inj: 1, extra: '' })
    const failRun = makeDeliverer()
    await failRun.deliver(session, { turn: 1, step: 1, decision: decision(), s: delivererState({ lastMeasure: { tool: 'bash', ok: false } }), text: 'x', tag: 'C', inj: 1, extra: '' })
    check('deliverer 日志：测过且通过写 yes:bash:ok', okRun.records[0].includes('measured=yes:bash:ok'), okRun.records[0])
    check('deliverer 日志：测过但失败写 yes:bash:fail', failRun.records[0].includes('measured=yes:bash:fail'), failRun.records[0])
  }

  // 31d. 三个 worst 数：面板的 intensity 全靠它们，取错（比如取最后一次而不是最大值）不会报错只会静默偏小
  {
    const { deliver, records } = makeDeliverer()
    const s = delivererState({
      edits: new Map([['a.js', 2], ['b.js', 5]]),
      streakEdits: new Map([['a.js', 4]]),
      errors: new Map([
        ['e1', { count: 1, sample: 'ENOENT a' }],
        ['e2', { count: 3, sample: 'ENOENT b' }]
      ]),
      searchedThisTurn: true
    })
    await deliver(session, { turn: 2, step: 2, decision: decision(), s, text: 'x', tag: 'B', inj: 1, extra: '' })
    const line = records[0]
    check('deliverer 日志：worstEdits 取最大值不是末值', line.includes('files=2 worstEdits=5 '), line)
    check('deliverer 日志：worstStreak 单独写出（A 的判据）', line.includes('worstStreak=4 '), line)
    check('deliverer 日志：worstErrors 与 sample 取自同一条（计数最大的那条）', line.includes('worstErrors=3 ') && line.includes('sample="ENOENT b"'), line)
    check('deliverer 日志：searched 反映本 turn 是否搜过', line.includes('searched=true '), line)
  }

  // 31e. sample 必须截断：报错原文可能上千字符，日志一行爆掉会让面板整行解析失败
  {
    const { deliver, records } = makeDeliverer()
    const long = 'E'.repeat(300)
    const s = delivererState({ errors: new Map([['k', { count: 1, sample: long }]]) })
    await deliver(session, { turn: 1, step: 1, decision: decision(), s, text: 'x', tag: 'B', inj: 1, extra: '' })
    const line = records[0]
    const m = line.match(/sample=(".*?")$/)
    check('deliverer 日志：sample 截到 80 字符并保留 JSON 引号', m !== null && JSON.parse(m[1]).length === 80, line.slice(-40))
  }

  // 31f. extra 是 M / done 这类附加字段的通道；空 extra 不能留下尾空格（面板按空格切分）
  {
    const withExtra = makeDeliverer()
    await withExtra.deliver(session, { turn: 1, step: 1, decision: decision(), s: delivererState(), text: 'x', tag: 'M', inj: 1, extra: 'futile=2' })
    const plain = makeDeliverer()
    await plain.deliver(session, { turn: 1, step: 1, decision: decision(), s: delivererState(), text: 'x', tag: 'A', inj: 1, extra: '' })
    check('deliverer 日志：extra 拼在 measured 之后', /measured=no futile=2$/.test(withExtra.records[0]), withExtra.records[0])
    check('deliverer 日志：空 extra 不留尾空格', plain.records[0] === plain.records[0].trimEnd(), JSON.stringify(plain.records[0].slice(-12)))
  }

  // 31g. 消息形状：decision 其余字段原样透传，追加的是一条带 source.kind 的 user 消息
  {
    const { deliver } = makeDeliverer()
    const d = decision()
    const out = await deliver(session, { turn: 1, step: 1, decision: d, s: delivererState(), text: '观察：同一文件改了 3 次', tag: 'A', inj: 1, extra: '' })
    const added = out.messages[out.messages.length - 1]
    check('deliverer 消息：decision 的 kind / reason 原样透传', out.kind === 'inject' && out.reason === 'A', out.kind + '/' + out.reason)
    check('deliverer 消息：原有消息保留在前面', out.messages.length === 2 && out.messages[0] === d.messages[0], 'len=' + out.messages.length)
    check('deliverer 消息：追加的是 user 文本消息且自报 kind', added.role === 'user' && added.content[0].type === 'text' && added.content[0].text === '观察：同一文件改了 3 次' && added.source.kind === 'dsh-better-debug', JSON.stringify(added))
    check('deliverer 消息：每条都有独立 id（UI 去重靠它）', typeof added.id === 'string' && added.id.length >= 8, String(added.id))
    check('deliverer 消息：不改动传入的 decision 对象', d.messages.length === 1, 'len=' + d.messages.length)
  }

  // 31h. logger 抛错不能把注入本身带下去：日志是观测面，不是投递路径的一部分
  {
    const records = []
    const ctx = { logger: { info: () => { throw new Error('logger boom') } } }
    const deliver = createDeliverer({ ctx, record: async (line) => { records.push(line) } })
    const s = delivererState()
    let threw = false
    let out
    try {
      out = await deliver(session, { turn: 1, step: 1, decision: decision(), s, text: 'x', tag: 'A', inj: 1, extra: '' })
    } catch { threw = true }
    check('deliverer logger 抛错：不冒泡，注入照常返回', threw === false && out?.messages.length === 2, 'threw=' + threw)
    check('deliverer logger 抛错：文件日志仍然写了', records.length === 1 && records[0].startsWith('inject '), 'records=' + records.length)
  }
}
// ── 58. 配置：doneOnPresent:false 关掉 present 之后的休眠
//
// 默认 true：present 成功视为交付，之后的 pre-step 直接 return（只记一次 suppress）。
// 这个键此前只有真分支被测过 —— 关掉它到底会不会照常开口，没人验证。
{
  const run = async (extra) => {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3, ...extra })
    const agent = { session: makeSession() }
    const steps = [
      [(s, c) => edit('C:/work/src/a.js')(s, c)],
      [(s, c) => edit('C:/work/src/a.js')(s, c)],
      [(s, c) => edit('C:/work/src/a.js')(s, c)],
      [(s, c, st) => fail('d1', 'TypeError: boom')(s, c, st)], // pre-step 4 落 A
      [(s, c, st) => tool('d2', 'present', { text: 'presented' })(s, c, st)], // 交付态
      [(s, c, st) => fail('d3', 'RangeError: other')(s, c, st)],
      [(s, c, st) => fail('d4', 'RangeError: other')(s, c, st)],
      []
    ]
    return await runTurn(ctx, agent, { turn: 1, steps })
  }
  const on = await run({})
  const off = await run({ doneOnPresent: false })
  check(
    'doneOnPresent 默认 true：present 之后不再开口',
    has(on, '同一个操作重复报错') === void 0,
    'signals=' + injections(on)
  )
  check(
    'doneOnPresent:false → present 之后 B 照常开口',
    has(off, '同一个操作重复报错') !== void 0,
    'signals=' + injections(off)
  )
}

// ── 59. 配置：repeatFamilyThreshold 参与 F 的判据（默认 4）
//
// F 要同时过两道闸：族内不同指纹数 >= familyMinFingerprints、族内总次数 >= repeatFamilyThreshold。
// 用 5 个互不相同的指纹（每个只出现一次）把 B 摘掉，剩下的注入只可能来自 F。
{
  const at = (msg) => msg + '\n    at parse (file:///C:/work/src/a.mjs:12:29)'
  const msgs = ['TypeError: alpha', 'RangeError: beta', 'SyntaxError: gamma', 'EvalError: delta', 'URIError: epsilon']
  const run = async (extra) => {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3, ...extra })
    const agent = { session: makeSession() }
    // 每步换一个文件：避免 streakEdits 攒够 3 次把 A 引进来。
    const steps = msgs.map((m, i) => [
      [(s, c) => edit('C:/work/src/f' + i + '.js')(s, c)],
      [(s, c, st) => fail('f' + i, at(m))(s, c, st)]
    ].flat())
    steps.push([])
    return await runTurn(ctx, agent, { turn: 1, steps })
  }
  const base = await run({})
  const high = await run({ repeatFamilyThreshold: 6 })
  check('F: 默认阈值 4，5 次不同指纹触发', has(base, '种不同报错') !== void 0, 'signals=' + injections(base))
  check(
    'repeatFamilyThreshold:6 → 同样 5 次不够阈值，不报 F',
    has(high, '种不同报错') === void 0,
    'signals=' + injections(high)
  )
}

// ── 60. 配置：familyMinFingerprints 参与 F 的判据（默认 3）
{
  const at = (msg) => msg + '\n    at parse (file:///C:/work/src/a.mjs:12:29)'
  const msgs = ['TypeError: alpha', 'RangeError: beta', 'SyntaxError: gamma', 'EvalError: delta', 'URIError: epsilon']
  const run = async (extra) => {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3, ...extra })
    const agent = { session: makeSession() }
    const steps = msgs.map((m, i) => [
      [(s, c) => edit('C:/work/src/g' + i + '.js')(s, c)],
      [(s, c, st) => fail('h' + i, at(m))(s, c, st)]
    ].flat())
    steps.push([])
    return await runTurn(ctx, agent, { turn: 1, steps })
  }
  const base = await run({})
  const strict = await run({ familyMinFingerprints: 6 })
  check('F: 默认 3 种指纹即够', has(base, '种不同报错') !== void 0, 'signals=' + injections(base))
  check(
    'familyMinFingerprints:6 → 5 种指纹不够，不报 F（总次数已过 repeatFamilyThreshold）',
    has(strict, '种不同报错') === void 0,
    'signals=' + injections(strict)
  )
}

// ── 61. 配置：oscillationThreshold 参与 O 的判据（默认 3）
//
// 同一段断言文本绿→红→绿→红，每次翻转之间都有修改，实测 flips=3。
// 阈值抬到 5 之后同样的剧本必须一声不响 —— 否则这个键就是死配置。
{
  const red = 'AssertionError: expected 3 to be 4\n    at C:/work/test/a.test.mjs:12:29\n[exit code: 1]'
  const run = async (extra) => {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3, ...extra })
    const agent = { session: makeSession() }
    const file = 'C:/work/src/a.js'
    const steps = [
      [(s, c) => edit(file)(s, c), (s, c) => runFail('o1', red)(s, c)],
      [(s, c) => edit(file)(s, c), (s, c) => measure('o2')(s, c)],
      [(s, c) => edit(file)(s, c), (s, c) => runFail('o3', red)(s, c)],
      [(s, c) => edit(file)(s, c), (s, c) => measure('o4')(s, c)],
      [(s, c) => edit(file)(s, c), (s, c) => runFail('o5', red)(s, c)],
      [(s, c) => edit(file)(s, c), (s, c) => measure('o6')(s, c)],
      [(s, c) => edit(file)(s, c), (s, c) => runFail('o7', red)(s, c)],
      []
    ]
    return await runTurn(ctx, agent, { turn: 1, steps })
  }
  const base = await run({})
  const high = await run({ oscillationThreshold: 5 })
  check('O: 默认阈值 3，三次翻转触发', has(base, '翻转了') !== void 0, 'signals=' + injections(base))
  check('oscillationThreshold:5 → 三次翻转不够，不报 O', has(high, '翻转了') === void 0, 'signals=' + injections(high))
}

// ── 62. 配置：patchChainThreshold 参与 P 的判据（默认 3）
//
// 三轮「验证失败 → 修改 → 验证仍失败」，每轮换一个新失败 → repairChain=3。
// 阈值抬到 4 之后必须不响。
{
  const red = (n) => 'AssertionError: case-' + n + ' failed\n    at C:/work/test/a.test.mjs:4:9\n[exit code: 1]'
  const run = async (extra) => {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3, ...extra })
    const agent = { session: makeSession() }
    const file = 'C:/work/src/a.js'
    const steps = [
      [(s, c) => edit(file)(s, c), (s, c) => runFail('p0', red('zero'))(s, c)],
      [(s, c) => edit(file)(s, c), (s, c) => runFail('p1', red('one'))(s, c)],
      [(s, c) => edit(file)(s, c), (s, c) => runFail('p2', red('two'))(s, c)],
      [(s, c) => edit(file)(s, c), (s, c) => runFail('p3', red('three'))(s, c)],
      []
    ]
    return await runTurn(ctx, agent, { turn: 1, steps })
  }
  const base = await run({})
  const high = await run({ patchChainThreshold: 4 })
  check('P: 默认阈值 3，三轮补丁链触发', has(base, '轮「验证失败') !== void 0, 'signals=' + injections(base))
  check('patchChainThreshold:4 → 三轮不够，不报 P', has(high, '轮「验证失败') === void 0, 'signals=' + injections(high))
}

// ── 63. 配置：metaNoProgressRounds 参与 M 的判据（默认 3）
//
// 剧本同组 33：同一条回路上三轮「写入 → 验证仍失败、失败面一字未缩小」。
// 阈值抬到 4 之后必须不落 M（A/B/C 全部放宽，测的就只是这一个键）。
//
// 旧键 metaAfterFutile 已废弃：它数的是「插件自己的提醒有没有被搭理」，
// 与「卡在同一层」没有必然关系（真机 29 条 futile 里 15 条来自同一场 29 次注入的会话）。
{
  const run = async (extra) => {
    const ctx = makeCtx()
    apply(ctx, {
      logFile: '',
      repeatEditThreshold: 20,
      repeatErrorThreshold: 20,
      noVerifyWrites: 20,
      metaGate: 'inject',
      ...extra
    })
    const agent = { session: makeSession() }
    const file = 'C:/work/src/a.js'
    const red = "TypeError: Cannot read properties of undefined (reading 'x')\n    at C:/work/src/a.js:9:3\n[exit code: 1]"
    // 一步一个动作：一轮 = 写一步 + 失败测量一步。写与测塞进同一步会让步数账
    // 依赖「同一步内先写后测」的结算顺序，形状不固定。
    const round = (id) => [
      [(s, c) => edit(file)(s, c)],
      [(s, c) => runFail(id, red)(s, c)]
    ]
    // m0 建基线，之后 3 轮写入+失败才是 3 轮无进展（见组 33 注释）。
    const steps = [[(s, c) => runFail('m0', red)(s, c)], ...round('m1'), ...round('m2'), ...round('m3'), []]
    return await runTurn(ctx, agent, { turn: 1, steps })
  }
  const base = await run({})
  const high = await run({ metaNoProgressRounds: 4 })
  check('M: 默认阈值 3，三轮无进展后落元闸门', has(base, '元观察') !== void 0, 'signals=' + injections(base))
  check('metaNoProgressRounds:4 → 三轮不够，不落 M', has(high, '元观察') === void 0, 'signals=' + injections(high))
}

// ── 64. 配置：excludePaths 命中即完全不计入盲改
//
// 判据在 fs/write-intent 里、计数之前：命中的路径连 edits / streakEdits / writeSeq 都不动。
// 默认值只排除 node_modules / 锁文件 / *.log 之类；这里换成一个自定义生成目录。
{
  const run = async (extra, target) => {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3, ...extra })
    const agent = { session: makeSession() }
    const steps = [
      [(s, c) => edit(target)(s, c)],
      [(s, c) => edit(target)(s, c)],
      [(s, c) => edit(target)(s, c)],
      []
    ]
    return await runTurn(ctx, agent, { turn: 1, steps })
  }
  const gen = 'C:/work/gen/a.js'
  const def = await run({}, gen)
  const custom = await run({ excludePaths: '(^|/)gen/' }, gen)
  const other = await run({ excludePaths: '(^|/)gen/' }, 'C:/work/src/a.js')
  check('excludePaths: 默认值不排除 /work/gen/，三次改仍落 A', has(def, '同一个文件累计改了') !== void 0, 'signals=' + injections(def))
  check('excludePaths 自定义命中 → 三次改完全不计入', custom.length === 0, 'signals=' + injections(custom))
  check('excludePaths 自定义未命中 → 照常落 A', has(other, '同一个文件累计改了') !== void 0, 'signals=' + injections(other))

  // P1-11：用户值必须**并集**内置默认，不能整体替换。
  //
  // 语义上这个键是「别把这些当我的代码」，而默认排除的 node_modules / 锁文件 /
  // *.log / *.map 对任何项目都成立。整体替换时，用户只要加一个自己的生成目录，
  // 默认那一条就整条失效 —— 一个构建产物就能把 blindWrites 推过线。
  const unionCases = [
    ['C:/work/node_modules/x/index.js', 'node_modules 仍在默认里'],
    ['C:/work/dist/app.js', 'dist 仍在默认里'],
    ['C:/work/src/__pycache__/a.pyc', '__pycache__ 仍在默认里'],
    ['C:/work/target/debug/x.rs', 'target 仍在默认里'],
    ['C:/work/pnpm-lock.yaml', '锁文件仍在默认里'],
    ['C:/work/logs/run.log', '*.log 仍在默认里']
  ]
  const leaked = []
  for (const [target, label] of unionCases) {
    const res = await run({ excludePaths: '(^|/)gen/' }, target)
    if (res.length !== 0) leaked.push(label + ' → ' + injections(res))
  }
  check('excludePaths：自定义值并集默认，默认排除项不被挤掉', leaked.length === 0, leaked.join(' | '))

  // 反向守卫：并集不能顺手把「用户没排除的东西」也排掉。
  const keptGen = await run({ excludePaths: '(^|/)gen/' }, 'C:/work/src/main.js')
  check(
    'excludePaths：并集不误伤（用户规则之外、默认之外照常计数）',
    has(keptGen, '同一个文件累计改了') !== void 0,
    'signals=' + injections(keptGen)
  )
}
// ── 65. 指纹换轴：换用例名不再被当成「同一个错重复」
//
// 0.3.6 之前 errorFingerprint 把数字一律归一成 <n>，健康 TDD 每轮换用例名
// （case-one / case-two / case-three）也会塌成同一个指纹 → B 抢答、P 一次不响。
// 现在数字保留：新用例 = 新失败 = 这一串补丁在制造下一个失败，B 让位给 P。
{
  const red = (n) => 'AssertionError: case-' + n + ' failed\n    at C:/work/test/a.test.mjs:4:9\n[exit code: 1]'
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const file = 'C:/work/src/a.js'
  const names = ['one', 'two', 'three', 'four', 'five']
  const steps = []
  for (const name of names) {
    steps.push([(s, c) => edit(file)(s, c), (s, c) => runFail('q-' + name, red(name))(s, c)])
  }
  steps.push([])
  const base = await runTurn(ctx, agent, { turn: 1, steps })
  check('换用例名：B 不再抢答（补丁链让位给 P）', has(base, '同一个操作重复报错') === void 0, 'signals=' + injections(base))
  check('换用例名：P 在补丁链上开口', has(base, '轮「验证失败') !== void 0, 'signals=' + injections(base))
}

// ── 66. 指纹反例：只漂行号仍然合并
//
// 行号已经被 <path> 规则整段吃掉，所以同一个失败换个行号仍是同一条 episode。
// 这条是 65 的反例守卫：别把「位置类数字」也一起保留下来。
//
// 为什么第三轮才断言：第一次失败测量就把 repairChain 推到 1，B 的 failEpisodes
// 层这时让位给 P；第二轮测量发现失败集合一字未变（unchanged）→ repairChain 归零，
// 于是第三轮的 pre-step 才轮到 B 开口，n=2 正好证明前两次合并成了一条。
{
  const at = (line) => 'AssertionError: boom\n    at C:/work/test/a.test.mjs:' + line + ':9\n[exit code: 1]'
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const file = 'C:/work/src/a.js'
  const steps = [
    [(s, c) => edit(file)(s, c), (s, c) => runFail('r1', at(4))(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => runFail('r2', at(9))(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => runFail('r3', at(4))(s, c)],
    []
  ]
  const base = await runTurn(ctx, agent, { turn: 1, steps })
  check('只漂行号：前两次仍合成一条 episode（n=2）', has(base, '同一个操作重复报错 2 次') !== void 0, 'signals=' + injections(base))
}

// ── 67. PTC 根源码不能再冒充测量
//
// 父 code 写着 npm test，但真实派发记录是子 ops_bash 执行 ls -la。
// 旧实现静态解析父 code，把整个 run_code 判成 verify 并清掉盲改账本；
// 新实现父调用恒为 other，只认实际子派发事件里的 ls → 非测量，C 必须照常响。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const steps = [
    [(s, c) => edit('C:/work/src/a.js')(s, c)],
    [(s, c) => edit('C:/work/src/b.js')(s, c)],
    [(s, c, st) => ptc('rc1', 'ops_bash', 'sc1', {
      code: 'await tools.bash({command:"npm test"})',
      args: { command: 'ls -la', description: '看看目录' },
      text: '[exit code: 0]'
    })(s, c, st)],
    [(s, c) => edit('C:/work/src/c.js')(s, c)],
    []
  ]
  const base = await runTurn(ctx, agent, { turn: 1, steps })
  const blind = base.find((entry) => entry.texts.some((t) => t.includes('自上次测量以来')))
  check('PTC 反例：父源码写 npm test、实际子调用是 ls → 不算测量，前两次盲改不被清账，C 仍响',
    blind !== void 0 && blind.step === 5, 'signals=' + injections(base) + ' blindStep=' + (blind?.step ?? '-'))
}

// ── 68. PTC 根调用里的写入
//
// 写文件走 fs/write-intent，PTC 里 tools.write 不经过那条通道 —— 0.3.5 之前
// 连写十几个文件也零注入。这里只做粗粒度识别（code 里出现 .write( / writeFile
// / appendFile / fs.write 就记一次盲改）：宁可偶尔多算，也不能整条通道失明。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const code = 'await tools.write({path:"C:/work/src/a.js", content:"x"})'
  const steps = []
  for (let i = 1; i <= 6; i += 1) {
    steps.push([(s, c, st) => ptc('rw' + i, 'ops_read_files', 'sw' + i, { code, args: { path: 'C:/work/src/a.js' }, text: 'ok' })(s, c, st)])
  }
  steps.push([])
  const base = await runTurn(ctx, agent, { turn: 1, steps })
  check('PTC：run_code 里的 write 计入盲改，C 开口', has(base, '自上次测量以来') !== void 0, 'signals=' + injections(base))
}

// ── 69. 读文件仍归 read，但它既不是「转向」、也凑不出 M 的一轮
//
// 旧口径把任何 READ_TOOLS 调用都当转向，理由是「读文件也在收集信息」。
// 但面板的 read 桶只描述动作；转向问的是有没有拿到新的验证结果、外部事实
// 或方法论。读本地文件两者都不是：提醒之后只反复 grep 自己的源码仍是同一回路。
//
// 那份 futile 账本仍归面板（判据见组 81）。M 换成行为轨迹判据后读文件更不参与：
// 一轮必须是「写入 → 验证仍失败、且失败面无进展」，只读不改不测的现场勘察
// 既不是新事实，也凑不出一轮 —— 所以这里连 M 都不该出现。
// noVerifyWrites 放宽 + 普通预算 2，只留 A、B 两条普通提醒。
{
  const run = async (actionName) => {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 20, maxInjectsPerTurn: 2, metaGate: 'inject' })
    const agent = { session: makeSession() }
    const file = 'C:/work/src/a.js'
    const stack = 'TypeError: boom\n    at C:/work/src/a.mjs:7:2'
    const act = (id) => [(s, c, st) => fail(id, stack, actionName)(s, c, st)]
    const steps = [
      [(s, c) => edit(file)(s, c)],
      [(s, c) => edit(file)(s, c)],
      [(s, c) => edit(file)(s, c)],
      act('k1'), // 第 4 步 pre-step：A
      act('k2'), // 第 6 步 pre-step：B（同一个错第 2 次）
      [(s, c, st) => shell('k3')(s, c, st)],
      []
    ]
    return await runTurn(ctx, agent, { turn: 1, steps })
  }
  const reads = await run('ops_read_files')
  const writes = await run('ops_write')
  check('读文件仍归类 read（不是把面板桶一起删掉）', classifyTool('ops_read_files', false) === 'read', classifyTool('ops_read_files', false))
  check(
    'F4·读文件：只读调用 + 报错凑不出「写入→验证仍失败」的一轮，不落 M',
    has(reads, '元观察') === void 0 && has(writes, '元观察') === void 0,
    'read=' + injections(reads) + ' write=' + injections(writes)
  )
  check(
    'F4·对照：A / B 照旧在第 4 / 6 步开口（读文件不改这层判据）',
    has(reads, '同一个文件累计改了')?.step === 4 && has(reads, '同一个操作重复报错')?.step === 6,
    'signals=' + injections(reads)
  )
}

// ── 70. fired 表与 O 的关系（D10）
//
// 历史：`s.fired['O'] += 1` 在缺键时得到 NaN，NaN < 1 恒为 false ⇒ O 永久失声
// 且不报错。当初的修法是「往表里补 O: 0」。
//
// 但 D10 查明 fired.O 全库零读取点 —— O 的真实守卫是 `oscillatedSeries.announced`
// （push 时就地置 true）。留一个没人读的键只会让「fired 表 == 会自我节流的信号集合」
// 这个直觉失效，所以改成：表里不放 O，累加循环显式跳过 O。
// 动态键的 `?? 0` 兜底仍保留（其它键仍有可能是新加的）。
// 最后用组 61 的剧本跑一次真实 O 正例，确认 O 照常开口。
{
  const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  const markBody = src.slice(src.indexOf('export function markDelivered'), src.indexOf('export function createDeliverer'))
  check('fired 表不再放 O 键（D10：O 由 announced 守）', !/fired:\s*\{[^}]*\bO:\s*0\b/.test(src), 'lib/index.js')
  check(
    'markDelivered：O 不进 fired，只把候选的 series.announced 记为 true',
    markBody.includes("if (signal.kind === 'O')") && markBody.includes('signal.series.announced = true'),
    'lib/index.js'
  )
  check(
    'fired 累加仍兜住动态键，而 A/C 归一到同一个槽位',
    markBody.includes('(s.fired[slot] ?? 0) + 1') &&
      markBody.includes("const slot = signal.kind === 'A' || signal.kind === 'C' ? 'AC' : signal.kind"),
    'lib/index.js'
  )
  const red = 'AssertionError: expected 3 to be 4\n    at C:/work/test/a.test.mjs:12:29\n[exit code: 1]'
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const file = 'C:/work/src/a.js'
  const steps = [
    [(s, c) => edit(file)(s, c), (s, c) => runFail('z1', red)(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => measure('z2')(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => runFail('z3', red)(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => measure('z4')(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => runFail('z5', red)(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => measure('z6')(s, c)],
    [(s, c) => edit(file)(s, c), (s, c) => runFail('z7', red)(s, c)],
    []
  ]
  const base = await runTurn(ctx, agent, { turn: 1, steps })
  check('O 正例照常开口（fired.O 参与累加不崩）', has(base, '翻转了') !== void 0, 'signals=' + injections(base))
}

// ── 纯函数：指纹口径与 PTC 测量（最便宜的三条，失败时先看这里）
{
  const cfgLike = { measureCommands: /(npm|pnpm)\s+(run\s+)?(test|verify)/i, measureIntent: /验证|测试/i }
  const caseA = 'AssertionError: case-1 failed\n    at C:/work/test/a.test.mjs:1:9'
  const caseB = 'AssertionError: case-2 failed\n    at C:/work/test/a.test.mjs:2:9'
  const locA = 'TypeError: x\n    at C:/work/src/a.js:10:5'
  const locB = 'TypeError: x\n    at C:/work/src/a.js:11:5'
  check('指纹：换用例名要分开', errorFingerprint(caseA) !== errorFingerprint(caseB), errorFingerprint(caseA))
  check('指纹：只漂行号要合并', errorFingerprint(locA) === errorFingerprint(locB), errorFingerprint(locA))
  check('run_code 父源码即使写 npm test 也不是测量', isMeasurement('run_code', { code: 'await tools.bash({command:"npm test"})' }, cfgLike) === false, 'run_code')
}
// ── 30m：measureKey 必须认 run_code 的 code（P0）
//
// O 用 measureKey 给「同一条验证回路」分组。过去只读 command / script_path，
// run_code 的脚本全落在空串上 ⇒ 三条不同的验证回路塌成同一个 key，
// O 会把「换了验证方式」读成「同一条回路在振荡」。
{
  const k1 = measureKey('run_code', { code: 'npm test' })
  const k2 = measureKey('run_code', { code: 'cargo build' })
  const k3 = measureKey('run_code', {})
  check('measureKey：run_code 的 code 参与分组', k1 !== k2 && k1 !== k3 && k2 !== k3, k1 + ' / ' + k2 + ' / ' + k3)
  check('measureKey：run_code 带出可读 key', k1 === 'run_code|npm test', k1)

  // 命令行里连续空白不该造出第二个 key；脚本里的换行有语义，压掉就会撞 key。
  check('measureKey：命令行压空白', measureKey('bash', { command: 'npx  tsc   --noEmit' }) === 'bash|npx tsc --noEmit', measureKey('bash', { command: 'npx  tsc   --noEmit' }))
  const twoLines = measureKey('run_code', { code: 'const a = 1\nawait write(a)' })
  const oneLine = measureKey('run_code', { code: 'const a = 1 await write(a)' })
  check('measureKey：脚本换行不塌缩', twoLines !== oneLine, twoLines + ' vs ' + oneLine)
}

// ── 30n：超长单行不能让指纹退化（P0）
//
// 惰性量词 + 边界断言在单条超长行上逐列重试 ⇒ O(n^2)。实测旧版 50 000 字符 3 974 ms、
// 100 000 字符 18 725 ms，而工具输出里 hex dump / minified 单行是常态，等于每次结果都付这个代价。
// 阈值取得很松（2 s，新实现实测 < 10 ms），因为慢盘上跑 CI 不该被一个性能断言判红。
{
  const timeIt = (fn) => {
    const t0 = globalThis.performance.now()
    fn()
    return globalThis.performance.now() - t0
  }
  const longLine = 'a'.repeat(100000)
  const ms1 = timeIt(() => errorFingerprint('C:/' + longLine))
  check('性能：10 万字符单行指纹', ms1 < 2000, ms1.toFixed(1) + 'ms')
  const ms2 = timeIt(() => failureSetOf('Collecting ...' + ' '.repeat(40000) + 'ok'))
  check('性能：4 万空格单行失败集', ms2 < 2000, ms2.toFixed(1) + 'ms')
  const ms3 = timeIt(() => failureSetOf('tests/test_a.py .. [100%]'))
  check('性能：pytest 进度行不回溯', ms3 < 2000, ms3.toFixed(1) + 'ms')
}

// ── 70b. 测量白名单的命令头锚点：负样本表（第四轮 F4 / F6）
//
// 旧白名单是 16 条**无锚点的子串正则**，于是命令里任何位置出现 `jest` / `tsc` /
// `pytest` 就算测量。实测 7 条常见「非测量」命令里 6 条被误判 —— 而测量是唯一能把
// C 的盲改计数清零、把 A 重新上膛的动作，等于给了「改 N 处没验证」一条一行 `cat`
// 的洗白路径。
//
// 这一组必须**成对**：正样本证明锚点没把真测量挡掉，负样本证明洗白路径被堵住。
// 只测正样本的话，把白名单换成 `/.*/ ` 也能全绿 —— 那正是这一组要防的事。
{
  const re = DEFAULT_MEASURE_COMMANDS
  const positive = [
    ['npm test', 'npm test'],
    ['npm run build', 'npm run build'],
    ['cd C:/proj && npm test', '带 cd 前缀（真机最常见的形态）'],
    ['npx tsc --noEmit', 'npx 调 runner'],
    ['pytest -q', '裸 pytest'],
    ['go test ./...', 'go test'],
    ['cargo clippy', 'cargo clippy'],
    ['eslint .', 'eslint'],
    ['vitest run', 'vitest'],
    ['node --test', 'node --test'],
    ['python -m pytest', 'python -m pytest'],
    ['dotnet build', 'dotnet build'],
    ['npm test && ls', '串联里第一条是测量'],
    ['npm test | grep FAIL', '管道下游是读结果，整条命令仍跑了测试']
  ]
  const positiveMisses = positive.filter(([cmd]) => re.test(cmd) === false).map(([, label]) => label)
  check('测量白名单：正样本全部命中', positiveMisses.length === 0, positiveMisses.join(' | '))

  const negative = [
    ['git diff --stat', '只读统计（0.3.9 移出默认值）'],
    ['npm install eslint --save-dev', '安装依赖时出现 eslint'],
    ['cat package.json | grep jest', '读文件 + grep'],
    ['ls node_modules/.bin/tsc', '列目录'],
    ['git log --grep=pytest', 'git log 的搜索词'],
    ['echo "run pytest later"', 'echo 一段文字'],
    ['ls -la', '列目录'],
    ['grep -rn jest src/', 'grep 是命令头'],
    ['tail -f test.log', '跟在 test 后面的路径']
  ]
  const negativeHits = negative.filter(([cmd]) => re.test(cmd) === true).map(([, label]) => label)
  check('测量白名单：负样本一条都不命中（否则一行 cat 就能洗白 C）', negativeHits.length === 0, negativeHits.join(' | '))
}

// ── 70b2. 改文件 / 永不退出 / 只装类型的 flag 必须否决「测量」身份（A 类 P0）
//
// 命令头锚点挡住了 `cat x | grep jest`，但**挡不住带 flag 的真命令**：
// `npx eslint --fix src/` 的命令头确实是 eslint，可它改文件、不产出任何关于正确性的
// 新信息 —— 认成测量等于给了「改 N 处没验证」一条 `--fix` 的洗白路径，而这是日常命令。
//
// 实测（修前）：`eslint . --fix` / `ruff check --fix .` / `cargo clippy --fix` /
// `npm test -- --watch`（永不退出）/ `jest --updateSnapshot` / `mypy . --install-types`
// 全部 measure=true 且把 streakEdits 清空、blindWrites 归零、武装解除。
// 反例 `prettier --write .` 因为根本不在白名单里反而保住了状态 —— 说明白名单是
// 唯一防线，而它缺 flag 维度。
//
// 判据方向：这些 flag 让「命令跑过」与「验证过」脱钩，所以否决的是**测量身份**
// （obtains/verifies 都为假），不是「命令合法」。被否决的命令仍然算一次普通执行。
{
  const cfg = { measureCommands: DEFAULT_MEASURE_COMMANDS, measureIntent: /验证|测试/i }
  const writes = [
    ['npx eslint --fix src/', 'eslint --fix'],
    ['eslint . --fix', 'eslint --fix（无 npx）'],
    ['ruff check --fix .', 'ruff --fix'],
    ['cargo clippy --fix', 'cargo clippy --fix'],
    ['cargo fix --allow-dirty', 'cargo fix'],
    ['gofmt -w .', 'gofmt -w 直接改文件'],
    ['goimports -w ./...', 'goimports -w 直接改文件'],
    ['npm test -- --watch', '--watch：永不退出，拿不到结论'],
    ['vitest --watch', 'vitest watch 模式'],
    ['tsc --watch', 'tsc watch 永不退出'],
    ['jest --updateSnapshot', 'jest 改快照文件'],
    ['jest -u', 'jest 短 flag'],
    ['mypy . --install-types', 'mypy 装包'],
    ['npm run lint -- --fix', 'run 脚本转发 flag'],
    ['npx prettier --write .', 'prettier 改文件（本来就不在白名单）']
  ]
  const wrong = writes
    .filter(([cmd]) => measureVerdict('ops_bash', { command: cmd }, cfg).measure === true)
    .map(([, label]) => label)
  check('A：改文件 / watch / 装依赖类 flag 一律不算测量', wrong.length === 0, wrong.join(' | '))

  // 反向守卫：正常测量不能被这条否决顺手杀掉。每一格都对应一条真实跑法。
  const keeps = [
    ['npm test', '裸 npm test'],
    ['npx tsc --noEmit', '--noEmit 是只读'],
    ['eslint .', 'eslint 不带 flag（只报不改）'],
    ['ruff check .', 'ruff check 不带 --fix'],
    ['cargo clippy', 'cargo clippy 不带 --fix'],
    ['jest', 'jest 默认单跑'],
    ['mypy .', 'mypy 不带 --install-types'],
    ['npm test -- --run', '--run 是一次性'],
    ['pytest -q --maxfail=1', '普通 pytest 参数'],
    ['node --test', 'node --test'],
    ['cd C:/proj && npm test', '带 cd 前缀'],
    // `--write` 作为**被测量脚本的参数**出现时同样不该否决整条命令：
    // `node probe.mjs --write` 是探针自己写报告，命令本身仍在产出结论。
    ['node probe.mjs', '跑探针脚本']
  ]
  const missed = keeps
    .filter(([cmd]) => measureVerdict('ops_bash', { command: cmd }, cfg).measure !== true)
    .map(([, label]) => label)
  check('A：正常测量不被 flag 否决误杀', missed.length === 0, missed.join(' | '))

  // 引号里的 flag 是**取值**不是 flag：`grep -rn -- "--fix" src/` 是搜这个词，
  // 不该因为搜索词长得像 flag 就被判成改文件。这类命令本来就不算测量，
  // 所以断言的是「没被 write-mode 否决」，而不是「算测量」。
  const quotedValues = [
    ['grep -rn -- "--fix" src/', 'grep 搜 --fix'],
    ['pytest -k "--fix"', 'pytest 用 -k 筛 --fix'],
    ['rg -- "--write" .', 'rg 搜 --write']
  ]
  const vetoedByValue = quotedValues
    .filter(([cmd]) => measureVerdict('ops_bash', { command: cmd }, cfg).rule === 'write-mode')
    .map(([, label]) => label)
  check('A：引号里的 flag 当取值，不否决', vetoedByValue.length === 0, vetoedByValue.join(' | '))

  // 否决必须带自己的 rule，否则日志里读成「压根不是命令」而不是「是命令但不算验证」。
  const vetoed = measureVerdict('ops_bash', { command: 'eslint . --fix' }, cfg)
  check(
    'A：被否决的命令保留自己的 rule（可区分「不是命令」与「是命令但不验证」）',
    vetoed.measure === false && vetoed.rule === 'write-mode',
    'measure=' + vetoed.measure + ' rule=' + vetoed.rule
  )

  // 两轴口径锁：`--fix` 改完文件，文件确实变成新样子 —— 这是**新事实**（obtains），
  // 但「它现在对不对」没有被回答（verifies=false）。旧的单轴实现把这两件事压成
  // 一个 measure=false，于是 C 那边永远解不开：改完真的跑过构建，模型却继续
  // 被当成在盲飞。锁住 obtains=true，任何人把它改回 false 都会在这里 red。
  check(
    'A：改文件类命令 obtains=true（取得事实）但 verifies=false（未证明正确）',
    vetoed.obtains === true && vetoed.verifies === false,
    'obtains=' + vetoed.obtains + ' verifies=' + vetoed.verifies
  )

  // 反过来：真测量必须两轴都为真，且 measure 保持 true（公共判据 isMeasurement 挂在它上面）。
  const real = measureVerdict('ops_bash', { command: 'npm test' }, cfg)
  check(
    'A：真测量 obtains/verifies/measure 三者为真',
    real.obtains === true && real.verifies === true && real.measure === true,
    'obtains=' + real.obtains + ' verifies=' + real.verifies + ' measure=' + real.measure
  )

  // description-intent 是唯一的 low：它算「看见了点东西」，不算「验证过」。
  // 旧实现在这里 measure=true 且能清 A 的账 —— 一句「我来测一下」就能洗白盲改。
  const selfReport = measureVerdict('ops_bash', { command: 'echo start', description: '测试一下这个函数' }, cfg)
  check(
    'A：自述在测 obtains=true / verifies=false（不再能清盲改计数）',
    selfReport.obtains === true && selfReport.verifies === false && selfReport.confidence === 'low',
    'obtains=' + selfReport.obtains + ' verifies=' + selfReport.verifies + ' conf=' + selfReport.confidence
  )

  // 不命中任何判据时四条轴必须齐全，否则日志里又出现 rule=undefined。
  const nothing = measureVerdict('ops_bash', { command: 'cat src/a.js' }, cfg)
  check(
    'A：未命中判据时 obtains/verifies/measure 全为 false 且 rule 有值',
    nothing.obtains === false && nothing.verifies === false && nothing.measure === false &&
      typeof nothing.rule === 'string' && nothing.rule.length > 0,
    JSON.stringify(nothing)
  )
}

// ── 70b3. 多段命令里任一段是测量 → 整条命令就是测量（A 类 P0 的姊妹缺口）
//
// 命令头锚点 `^\s*(?:cd …&&)?(?:MEASURE_HEAD)` 只认**第一段**。于是：
//   · `echo hi && npm test`   → 命令头是 echo → 不算测量
//   · `cd src\neslint .`      → 第一段是 cd src，第二段不在锚点上
// 这两种都是真实形态（跑前先打印、先切目录再跑），而它们被判「没测量」。
// 方向是**漏认**：C 会在真跑过测试之后仍然开口，属于误报，正是最刺人的那种。
//
// 判据必须与 flag 否决共用同一次切段，否则会出现「多段里带 --fix 被认成测量」
// 的反向洗白（那是 A 类本来的 P0，不能因为放宽多段而复活）。
{
  const cfg = { measureCommands: DEFAULT_MEASURE_COMMANDS, measureIntent: /验证|测试/i }
  const multiline = [
    ['echo hi && npm test', '&& 串联'],
    ['echo hi; npm test', '分号串联'],
    ['echo hi\nnpm test', '换行脚本'],
    ['cd src && npx eslint .', 'cd + eslint'],
    ['cd "C:/proj" && npm run build && pytest -q', '三段，最后一段是测量'],
    ['ls -la\necho ---\nnpx tsc --noEmit', '多行，末段是测量']
  ]
  const missed = multiline
    .filter(([cmd]) => measureVerdict('ops_bash', { command: cmd }, cfg).measure !== true)
    .map(([, label]) => label)
  check('A：多段命令里任一段是测量就算测量（不许只认第一段）', missed.length === 0, missed.join(' | '))

  // 反向守卫：多段里带 --fix 的仍然不算测量 —— 放宽多段不能把 A 类洗白复活。
  const stillVetoed = [
    ['echo hi && eslint . --fix', '&& 后 --fix'],
    ['cd src\nnpx prettier --write .', '换行后 --write'],
    ['npm run lint -- --fix', '转发 --fix']
  ]
  const leaked = stillVetoed
    .filter(([cmd]) => measureVerdict('ops_bash', { command: cmd }, cfg).measure === true)
    .map(([, label]) => label)
  check('A：多段命令里的改文件 flag 仍然一票否决', leaked.length === 0, leaked.join(' | '))

  // 纯写入的多段（没有任何一段是测量）不许被放宽成测量。
  const pureWrites = [
    ['echo hi && echo there', '两段 echo'],
    ['cd src && ls -la', 'cd + ls'],
    ['git add . && git commit -m x', 'git 串联']
  ]
  const fake = pureWrites
    .filter(([cmd]) => measureVerdict('ops_bash', { command: cmd }, cfg).measure === true)
    .map(([, label]) => label)
  check('A：多段里没有任何一段是测量时仍不算测量', fake.length === 0, fake.join(' | '))

  // 引号里的分隔符不是命令边界。
  //
  // 这是放宽多段匹配时最容易踩的坑：`echo "a; npm test"` 一旦按 `;` 切开，
  // 第二段 `npm test"` 就会命中白名单 —— 一条只打印字符串的 echo 被判成测量。
  // 真机上这类形态大量存在（提交信息、脚本参数、文档字符串都会写命令名），
  // 认错的方向是「把提到当执行」，与 C 类那条纪律正好相反。
  const quoted = [
    ['echo "a; npm test"', '双引号里的分号'],
    ["echo 'x && npm test'", '单引号里的 &&'],
    ['git commit -m "fix: a; npm test 说明"', '提交信息里提到 npm test'],
    ['node -e "console.log(1); // npm test"', 'node -e 字符串里提到'],
    ['echo "npm test" && echo done', '两段都是 echo，其中一段含命令名'],
    ['echo `npm test`', '反引号里的命令名（未真的执行白名单命令）']
  ]
  const quotedLeak = quoted
    .filter(([cmd]) => measureVerdict('ops_bash', { command: cmd }, cfg).measure === true)
    .map(([, label]) => label)
  check('A：引号里的分隔符不算命令边界（提到不等于执行）', quotedLeak.length === 0, quotedLeak.join(' | '))
}

// ── 70c2. heredoc 正文是**数据**，不是命令（C 类 P0）
//
// `cat > x.sh <<'EOF'\npython probe.py\nEOF` 只做一件事：把那段文本写进文件。
// 它一个进程都没起，更没跑那个探针。旧实现把整条命令（含 heredoc 正文）丢给
// runsProbeScript，正文里的 `python probe.py` 于是被当成本次执行 —— 一次写入
// 直接变成一次测量，C 被洗白。
//
// 实测（修前）：`cat > /tmp/x.sh <<'EOF' … python probe.py … EOF` → measure=true
// rule=probe-script；`echo hi && bash <<'EOF' … python _probe_x.py … EOF` → 同样 true。
// 后者更糟：命令头是 bash，正文被当命令行解析。
{
  const cfg = { measureCommands: DEFAULT_MEASURE_COMMANDS, measureIntent: /验证|测试/i }
  const dataOnly = [
    ["cat > /tmp/x.sh <<'EOF'\npython probe.py\nEOF", 'cat 写文件，正文是内容'],
    ["cat > run.sh <<'EOF'\nnpm test\nEOF", 'cat 写一个含 npm test 的脚本'],
    ["echo hi && bash <<'EOF'\npython _probe_x.py\nEOF", 'bash 吃 heredoc 标准输入'],
    ["cat <<'EOF' > notes.md\nnpx tsc --noEmit\nEOF", '重定向在后'],
    ['cat > x.sh <<EOF\npytest -q\nEOF', '不带引号的 heredoc'],
    ["cat > x.sh <<-'EOF'\n\tpython probe.py\nEOF", '<<- 去缩进形态']
  ]
  const wrong = dataOnly
    .filter(([cmd]) => measureVerdict('ops_bash', { command: cmd }, cfg).measure === true)
    .map(([, label]) => label)
  check('C：heredoc 正文里的命令不算执行', wrong.length === 0, wrong.join(' | '))

  // 探针只认命令头处真实启动的解释器；认识的安全启动选项才可跳过。
  // `echo/printf` 的文本参数、解释器自己的 --version/--help/-c/-e 都不是执行探针脚本。
  const probeNegatives = [
    'echo python _probe_body.py',
    "printf '%s\\n' 'node probe.mjs'",
    'grep -n "python _probe_body.py" notes.txt',
    'node --version check.mjs',
    'node --help check.mjs',
    'node -e "console.log(1)" check.mjs',
    'python --version _probe.py',
    'python -V _probe.py',
    'python --help _probe.py',
    'python -c "print(1)" _probe.py',
    'python -m pip _probe.py',
    'node --unknown-launch-flag probe.mjs',
    'pwsh --version verify.ps1',
    'pwsh -Command "python probe.py"',
    'bash --version verify.sh',
    'bash -c "python probe.py"',
    'echo start && echo python _probe.py',
    'git show HEAD:notes.md | grep python _probe.py'
  ]
  const probeWrong = probeNegatives
    .filter((cmd) => measureVerdict('ops_bash', { command: cmd }, cfg).rule === 'probe-script')
    .map((cmd) => cmd + '=' + JSON.stringify(measureVerdict('ops_bash', { command: cmd }, cfg)))
  check('探针：文本参数、帮助/版本、内联代码或不认识的选项都不算 probe-script',
    probeWrong.length === 0, probeWrong.join(' | '))

  const probePositives = [
    'python _probe.py',
    'python3.12 -u -B _probe.py',
    'python -W ignore _probe.py',
    'cd /tmp && python _probe.py',
    'node probe.mjs',
    'node --enable-source-maps --require ./setup.cjs probe.mjs',
    'pwsh -NoProfile -File .\\verify.ps1',
    'bash -e verify.sh'
  ]
  const probeMissed = probePositives
    .filter((cmd) => measureVerdict('ops_bash', { command: cmd }, cfg).rule !== 'probe-script')
    .map((cmd) => cmd + '=' + JSON.stringify(measureVerdict('ops_bash', { command: cmd }, cfg)))
  check('探针：命令头的解释器 + 已知安全启动选项仍能识别', probeMissed.length === 0, probeMissed.join(' | '))

  // 反向守卫：剥离只吞正文，不吞终止行之后的骨架。
  //
  // 注意这里断言的是**剥离本身**，不是 measureVerdict 的结论：白名单只锚第一条
  // 命令（`cat …`），所以「写脚本 + 紧接着跑测试」在判据上仍算「不是测量」。
  // 那个方向是安全的（C 多问一次），而把「写文件」认成「跑测试」不是。
  const skeleton = stripHeredocBodies("cat > x.sh <<'EOF'\nbody\nEOF\nnpm test")
  check('C：heredoc 剥离保留终止行之后的命令', /\nnpm test\s*$/.test(skeleton) && !skeleton.includes('body'), JSON.stringify(skeleton))

  // 普通命令里的 `<<` 不是 heredoc（比较运算、参数），不能因为出现就吞掉后半句。
  check(
    'C：`a << b` 这种非 heredoc 用法不吃掉命令',
    measureVerdict('ops_bash', { command: 'npm test -- --shard 1<<2' }, cfg).measure === true,
    'measure=' + measureVerdict('ops_bash', { command: 'npm test -- --shard 1<<2' }, cfg).measure
  )
}

// ── 70c3. 可信绿：要看退出码真的属于验证，且验证范围没有被缩小 ───────────────
//
// 只把命令认成测量不够。`npm test || true` 里测试真的跑过（仍取得事实），但整条命令的
// 绿色退出码可以来自 true；`pytest -k one` 也只证明了一个用例。两者都不能清零 A/C。
// 新口径：obtains=true / measure=true / verifies=false / confidence=medium。
// 反向守卫同样重要：普通全量命令、合理的 timeout/maxfail、`&&` 串联必须保持 high。
{
  const cfg = { measureCommands: DEFAULT_MEASURE_COMMANDS, measureIntent: /验证|测试/i }
  const verdicts = (cmd) => measureVerdict('ops_bash', { command: cmd }, cfg)
  const masked = [
    'npm test || true',
    'npm test || :',
    'npm test || exit 0',
    'npm test; true',
    'npm test\ntrue',
    'npm test | cat',
    'npm test |& cat',
    'npm test &',
    'true || npm test',
    'npx vitest run || echo FAILED',
    'pytest -q 2>&1 | Select-Object -Last 5',
    'go test ./...; echo done'
  ]
  const falseGreen = masked.filter((cmd) => {
    const v = verdicts(cmd)
    return !(v.obtains === true && v.measure === true && v.verifies === false &&
      v.confidence === 'medium' && v.rule === 'masked-exit')
  })
  check('可信绿：|| true / 覆盖退出码 / 管道 / 后台 只算取得事实，不算已证明', falseGreen.length === 0,
    falseGreen.map((cmd) => `${cmd}=${JSON.stringify(verdicts(cmd))}`).join(' | '))

  const partial = [
    ['pytest -k foo', 'pytest -k'],
    ['pytest -q -m "not slow"', 'pytest marker'],
    ['pytest --lf', 'pytest last failed'],
    ['pytest --ignore tests/broken', 'pytest ignore'],
    ['pytest --collect-only', 'pytest collect only'],
    ['pytest -q tests/test_a.py', 'pytest 指定文件'],
    ['pytest -n auto tests/', 'pytest 值 auto 不是文件，但 tests/ 是'],
    ['python -m pytest -k one', 'python -m pytest 子集'],
    ['go test -run TestFoo ./...', 'go -run'],
    ['go test -short ./...', 'go -short'],
    ['go test ./pkg/a', '只测指定 Go 包'],
    ['cargo test --lib', 'cargo 只测 lib'],
    ['cargo test --test integration', 'cargo 只跑一个目标'],
    ['cargo test --no-run', 'cargo 只编译测试'],
    ['cargo test foo', 'cargo 只跑名字匹配的测试'],
    ['dotnet test --filter FullyQualifiedName~Foo', 'dotnet filter'],
    ['dotnet test --no-build', 'dotnet 不重建当前源码'],
    ['node --test --test-name-pattern=foo', 'node 名称过滤'],
    ['node --test tests/a.test.mjs', 'node 指定测试文件'],
    ['jest -t foo', 'jest -t'],
    ['jest --runTestsByPath a.test.js', 'jest 指定路径'],
    ['jest --passWithNoTests', 'jest 允许零测试'],
    ['vitest run --passWithNoTests', 'vitest 允许零测试'],
    ['vitest run tests/a.test.ts', 'vitest 指定文件'],
    ['mocha --grep foo', 'mocha grep'],
    ['mocha tests/a.test.js', 'mocha 指定文件'],
    ['npx jest --shard=1/4', 'npx jest shard'],
    ['npm test -- --grep foo', '转发的 grep'],
    ['npm test -- --shard 1/2', '转发的 shard'],
    ['npm test --if-present -- --run', 'npm if-present 可静默跳过缺失脚本'],
    ['npm run build -- --filter core', '转发的包过滤']
  ]
  const partialWrong = partial.filter(([cmd]) => {
    const v = verdicts(cmd)
    return !(v.obtains === true && v.measure === true && v.verifies === false &&
      v.confidence === 'medium' && v.rule === 'partial-scope')
  })
  check('可信绿：名称/文件/目标/标签/框架子集只算取得事实', partialWrong.length === 0,
    partialWrong.map(([cmd]) => `${cmd}=${JSON.stringify(verdicts(cmd))}`).join(' | '))

  const recoveredOrOverwritten = [
    ['npm test && true || true', '整个 && 链被后面的 || true 兜底'],
    ['npm test && echo ok || exit 0', '|| 后自己 exit 0'],
    ['npm test && echo ok; true', '分号后另一条命令覆盖退出码'],
    ['npm test && echo ok\ntrue', '换行后的命令覆盖退出码'],
    ['npm test && true & echo ok', '&& 链后台化后另一条命令给绿色'],
    ['npm test && echo ok &', '整个 && 链后台化，提交即返回 0'],
    ['npm test && echo ok | cat; echo done', '管道之后的命令覆盖整个列表退出码']
  ]
  const recoveredWrong = recoveredOrOverwritten.filter(([cmd]) => {
    const v = verdicts(cmd)
    return !(v.obtains === true && v.measure === true && v.verifies === false &&
      v.confidence === 'medium' && v.rule === 'masked-exit')
  })
  check('可信绿：&& 之后还能被兜底、覆盖或后台化时不算验证通过', recoveredWrong.length === 0,
    recoveredWrong.map(([cmd]) => `${cmd}=${JSON.stringify(verdicts(cmd))}`).join(' | '))

  const trusted = [
    'npm test', 'npm run verify', 'npm test && echo done', 'echo start && npm test', 'cd src && npm test',
    'npm test && echo ok | tee test.log', 'npm test &&\necho done', 'npm test; npm run verify',
    'echo start | npm test',
    'npm test -- --run', 'npm test -- --maxWorkers=2', 'pytest -q --maxfail=1', 'pytest -q --maxfail 1',
    'pytest -ra -x', 'pytest --maxfail 1 -q',
    'go test', 'go test .', 'go test ./...', 'go test -count=1 ./...', 'go test -timeout 30s ./...',
    'cargo test', 'cargo test --release', 'cargo test --all-features', 'cargo test --tests',
    'dotnet test', 'dotnet test -c Release', 'dotnet test --no-restore',
    'node --test', 'node --check lib/index.js', 'node --test --test-reporter spec',
    'jest', 'jest --config jest.config.js', 'jest --runInBand', 'vitest run', 'vitest --run',
    'mocha', 'mocha -t 5000', 'mocha --reporter dot', 'mocha --config .mocharc.json',
    'python -m unittest discover'
  ]
  const lostTrust = trusted.filter((cmd) => {
    const v = verdicts(cmd)
    return !(v.obtains === true && v.measure === true && v.verifies === true && v.confidence === 'high')
  })
  check('可信绿 反向：全量无遮蔽的验证命令保持 high，不误杀 timeout/config/cd', lostTrust.length === 0,
    lostTrust.map((cmd) => `${cmd}=${JSON.stringify(verdicts(cmd))}`).join(' | '))

  const quotedWrapped = verdicts('echo "npm test || true"')
  check('可信绿 反向：引号里的 || 与非命令不产生测量，更不降级真命令',
    quotedWrapped.measure === false && verdicts('echo "npm test" && npm test').verifies === true,
    JSON.stringify(quotedWrapped))
  const redir = verdicts('npm test > test.log 2>&1')
  check('可信绿：2>&1 是重定向不是后台符', redir.verifies === true && redir.confidence === 'high', JSON.stringify(redir))
  const pytestRedir = verdicts('pytest -q > test.log 2>&1')
  check('可信绿：直接 runner 的重定向目标不算测试子集', pytestRedir.verifies === true && pytestRedir.confidence === 'high',
    JSON.stringify(pytestRedir))
  const goRedir = verdicts('go test . > out.log 2>&1')
  check('可信绿：go test 单个当前包加重定向仍是全量验证', goRedir.verifies === true && goRedir.confidence === 'high',
    JSON.stringify(goRedir))
  const writeFirst = verdicts('npm test -- --watch')
  check('可信绿：--watch 仍被写模式先否决，不误记成子集', writeFirst.measure === false && writeFirst.rule === 'write-mode',
    JSON.stringify(writeFirst))

  const ptcRows = [
    "await tools.bash({command:'npm test || true'})",
    "await tools.bash({command:'pytest -k foo'})",
    "await tools.bash({command:'npm test -- --watch'})",
    "await tools.write({path:'a.js', content:\"command:'npm test'\"})"
  ]
  const ptcWrong = ptcRows.filter((code) => {
    const v = measureVerdict('run_code', { code }, cfg)
    return !(v.measure === false && v.obtains === false && v.verifies === false && v.confidence === 'none' && v.rule === 'ptc-root')
  })
  check('PTC 根调用不解析源码：遮蔽/子集/写模式由实际派发的子命令自己判', ptcWrong.length === 0, ptcWrong.join(' | '))

  const fresh = () => settlerState({
    streakEdits: new Map([['C:/work/src/a.js', 4]]),
    blindWrites: 4,
    measureArmed: true,
    wroteWhileArmed: true,
    fired: { AC: 2, B: 0, F: 0, P: 0, M: 0 }
  })
  const limited = fresh()
  const limitedCall = { command: 'npm test || true' }
  const limitedV = measureVerdict('ops_bash', { command: limitedCall.command }, cfg)
  const limitedCleared = settler(limited, {
    tool: 'bash', args: limitedCall, ok: true, exit: 0, atStep: 12, text: '12 passed\n[exit code: 0]', cwd: 'C:/work',
    obtains: limitedV.obtains, verifies: limitedV.verifies
  })
  check('可信绿 下游：npm test || true 不解除武装、不清 A/C 账、不重新武装已报信号',
    limitedCleared === 0 && limited.blindWrites === 4 && limited.measureArmed === true &&
      limited.streakEdits.get('C:/work/src/a.js') === 4 && limited.fired.AC === 2,
    `cleared=${limitedCleared} blind=${limited.blindWrites} armed=${limited.measureArmed} AC=${limited.fired.AC}`)

  const full = fresh()
  const fullCall = { command: 'npm test' }
  const fullV = measureVerdict('ops_bash', fullCall, cfg)
  const fullCleared = settler(full, {
    tool: 'bash', args: fullCall, ok: true, exit: 0, atStep: 12, text: '12 passed\n[exit code: 0]', cwd: 'C:/work',
    obtains: fullV.obtains, verifies: fullV.verifies
  })
  check('可信绿 下游 反向：无遮蔽全量 npm test 照旧清账/解武装', fullCleared === 1 && full.blindWrites === 0 &&
    full.measureArmed === false && full.fired.AC === 0,
    `cleared=${fullCleared} blind=${full.blindWrites} armed=${full.measureArmed} AC=${full.fired.AC}`)
}

// ── 70c4. 默认白名单按 argv 语义分类（P0-4）──────────────────────────────────
//
// 正则只看见前缀；真正的含义在 argv：`pytest --version` 一条测试都没跑，
// `jest --runInBand --unknown` 的未知旗标不能冒充受信全量验证。help/version
// 连测量事实都不产生；已知的范围/规则过滤与未知选项最多算 obtained/medium。
{
  const cfg = { measureCommands: DEFAULT_MEASURE_COMMANDS, measureIntent: /验证|测试/i }
  const verdicts = (cmd) => measureVerdict('ops_bash', { command: cmd }, cfg)
  const infoOnly = [
    'pytest --help', 'pytest -h', 'pytest --version', 'pytest -V', 'python -m pytest --help',
    'npx jest --help', 'jest --version', 'npx jest -v', 'npx vitest --version', 'vitest -v',
    'mocha --version', 'mocha -V', 'npx tsc --help', 'npx tsc --version', 'tsc -v', 'tsc --showConfig',
    'npx eslint --help', 'eslint -v', 'ruff --help', 'ruff check --version', 'mypy --version', 'mypy -V',
    'go test --help', 'cargo test --help', 'cargo test --version', 'cargo test -V',
    'dotnet test --help', 'node --test --help', 'node --check --help', 'python -m unittest -h',
    'npm test --version', 'npm test -- --help', 'npm test -- --version', 'pnpm test -- -h'
  ]
  const infoWrong = infoOnly.filter((cmd) => {
    const v = verdicts(cmd)
    return !(v.measure === false && v.obtains === false && v.verifies === false &&
      v.confidence === 'none' && v.rule === 'help-version' && typeof v.reason === 'string')
  })
  check('P0-4：help/version 只打印信息，不算测量也不取得验证事实', infoWrong.length === 0,
    infoWrong.map((cmd) => `${cmd}=${JSON.stringify(verdicts(cmd))}`).join(' | '))

  const unknownOption = [
    'pytest --totally-unknown-option', 'npx jest --unknown-flag', 'npx vitest run --mystery-switch',
    'npx tsc --noEmit --mystery-flag', 'eslint . --mystery-rule', 'ruff check . --mystery-option',
    'mypy . --mystery-flag', 'go test -mysteryflag ./...', 'cargo test --mystery-flag',
    'dotnet test --mystery-flag', 'npm test -- --unknown-runner-option', 'npm test --mystery-npm-option',
    'node --test --unknown-test-flag'
  ]
  const unknownWrong = unknownOption.filter((cmd) => {
    const v = verdicts(cmd)
    return !(v.measure === true && v.obtains === true && v.verifies === false &&
      v.confidence === 'medium' && v.rule === 'unknown-option')
  })
  check('P0-4：未知选项保守降为 obtained/medium，不冒充受信验证', unknownWrong.length === 0,
    unknownWrong.map((cmd) => `${cmd}=${JSON.stringify(verdicts(cmd))}`).join(' | '))

  const partialNew = [
    'eslint src/a.js', 'tsc --noEmit src/a.ts', 'ruff check src/a.py', 'mypy src/a.py',
    'go vet ./pkg/a', 'go test -c ./...', 'dotnet build src/App.csproj', 'cargo clippy --lib',
    'mypy . --exclude generated', 'eslint . --ignore-pattern dist', 'ruff check . --exit-zero',
    'python -m unittest tests.test_a', 'python -m unittest discover -s tests',
    'node --check', 'node --check a.js b.js', 'npm test foo'
  ]
  const partialNewWrong = partialNew.filter((cmd) => {
    const v = verdicts(cmd)
    return !(v.measure === true && v.obtains === true && v.verifies === false &&
      v.confidence === 'medium' && v.rule === 'partial-scope')
  })
  check('P0-4：已知范围/规则过滤与文件子集降为 partial-scope', partialNewWrong.length === 0,
    partialNewWrong.map((cmd) => `${cmd}=${JSON.stringify(verdicts(cmd))}`).join(' | '))

  const trustedNew = [
    'eslint .', 'npx eslint .', 'eslint . --max-warnings=0', 'ruff check .',
    'ruff check . --output-format concise', 'mypy .', 'mypy . --strict --ignore-missing-imports',
    'tsc --noEmit', 'npx tsc --noEmit -p tsconfig.json', 'jest --runInBand', 'npx vitest --run',
    'mocha --reporter dot', 'pytest -qra -x', 'pytest -r a', 'go vet ./...', 'go test ./... -count=1',
    'cargo clippy -- -D warnings', 'cargo check --release', 'dotnet build --no-restore',
    'python -m unittest discover -v', 'npm test -- --runInBand', 'npm test -- --run', 'echo start && eslint .'
  ]
  const trustedNewWrong = trustedNew.filter((cmd) => {
    const v = verdicts(cmd)
    return !(v.measure === true && v.obtains === true && v.verifies === true &&
      v.confidence === 'high' && v.rule === 'command-whitelist')
  })
  check('P0-4：受信 runner 的已知安全选项/全量目标保持 high', trustedNewWrong.length === 0,
    trustedNewWrong.map((cmd) => `${cmd}=${JSON.stringify(verdicts(cmd))}`).join(' | '))

  const forwardedUpdate = verdicts('npm test -- -u')
  check('P0-4：转发给测试 runner 的 -u 更新快照仍被写模式否决',
    forwardedUpdate.measure === false && forwardedUpdate.rule === 'write-mode',
    JSON.stringify(forwardedUpdate))
}

// ── 70c. run_code 父源码一律不判测量（真正的子派发由 56 组验证）
//
// 旧实现对 code 做去注释/结构化取参，但注释、字符串、动态变量与未执行分支永远
// 无法靠静态正则穷尽；写 `npm test` 到任何参数里都可能被当成已执行。
// 现在父调用只保留原始归档与可见的写入形状，测量完全由真实子派发决定。
{
  const cfg = { measureCommands: DEFAULT_MEASURE_COMMANDS }
  const rows = [
    ['// 下一步要跑 npm test，先把函数补完\nconst x = 1', '行注释里的命令名'],
    ['/* npm test */ const x = 1', '块注释里的命令名'],
    ['const hint = "run npm test to verify"', '字符串里的命令名'],
    ['await tools.bash({command:"npm test"})', '源码写成真调用也不行：未观察其派发前不是事实'],
    ['await tools.bash({command:"npm run build"})', '源码里的 build 同样不预判'],
    ['await tools.write({path:"a.js", content:"command: npm test"})', '写入载荷不是测量'],
    ['const x = 1 + 1', '纯代码']
  ]
  const wrong = rows.filter(([code]) => isMeasurement('run_code', { code }, cfg) !== false).map(([, label]) => label)
  check('run_code：父源码无论内容/写法都不是测量', wrong.length === 0, wrong.join(' | '))
}

// ── 70b4. `node --check` 是语法验证，粒度不该倒挂（B 类 P0）
//
// `npm run check` 算测量（命令白名单里有 `npm run check`），而它的内容就是把
// 24 个文件逐个 `node --check`。于是同一件事两种粒度：
//   整条 `npm run check` → 1 次测量
//   逐个 `node --check f` → 0 次测量（旧行为）
// 方向是**漏认**：真做了语法验证，闸门认为没验证。而 `node --check` 恰恰是本插件
// 开发者最常用的 red 信号（见 AGENTS.md「要 red 信号用什么工具」），认不出来
// 直接损伤可信度。
//
// 判据要窄：只认 `--check` / `--check=<file>` 这一种**只解析不执行**的形态。
// `node --inspect` / `node --watch` / `node -e` 都不是验证，不许顺带认进来。
{
  const cfg = { measureCommands: DEFAULT_MEASURE_COMMANDS, measureIntent: /验证|测试/i }
  const syntaxOnly = [
    ['node --check lib/index.js', '--check + 相对路径'],
    ['node --check src/whatever.mjs', '--check + 任意文件'],
    ['node --check C:/proj/a.js', '--check + 绝对路径'],
    ['node --check a.js && node --check b.js', '多段逐个 check'],
    ['cd src && node --check index.js', 'cd 前缀'],
    ['node --check=index.js', '--check= 形态']
  ]
  const missed = syntaxOnly
    .filter(([cmd]) => measureVerdict('ops_bash', { command: cmd }, cfg).measure !== true)
    .map(([, label]) => label)
  check('B：node --check 是语法验证，必须算测量', missed.length === 0, missed.join(' | '))

  // 反向守卫：不是语法检查的 node 形态不许被顺带认进来。
  const notSyntax = [
    ['node -e "console.log(1)"', 'node -e 执行代码'],
    ['node --inspect app.js', '--inspect 调试'],
    ['node app.js', '普通执行'],
    ['node --watch app.js', '--watch 常驻'],
    ['node --experimental-strip-types a.ts', '实验开关']
  ]
  const leaked = notSyntax
    .filter(([cmd]) => measureVerdict('ops_bash', { command: cmd }, cfg).measure === true)
    .map(([, label]) => label)
  check('B：非语法检查的 node 形态不算测量', leaked.length === 0, leaked.join(' | '))
}

// ── 70b5. `cd 别处 && npm test` 不能清掉本目录的账（E 类 P0）
//
// `measureDirs` 把会话 cwd **无条件**放进候选集，于是候选里永远有「本目录」。
// 匹配逻辑是 `candidate.startsWith(dir+'/') || dir.startsWith(candidate+'/')`，
// 只要候选含本目录，任何一次测量都能命中本目录的任何 streakEdits ——
// 「在 B 项目跑一次绿测试，A 项目改完没验证的记录被一起洗白」。
//
// 而 `test/sim.mjs` 里那条守卫用例名字就叫「settler 目录不匹配：没有 PTC 写入时
// 武装保留」，它是绿的 —— 因为它**不传 cwd**，测的是一个生产环境不存在的调用形态。
// 全文件 33 处 settler( 调用只有 5 处传 cwd，整组用例都跑在无 cwd 的老语义上。
// 这条用例专门钉住「传了 cwd 但命令在别的目录」这个生产形态。
{
  const fresh = () =>
    settlerState({
      streakEdits: new Map([['C:/work/src/a.js', 3]]),
      blindWrites: 4,
      fired: { AC: 1, B: 0, F: 0, P: 0, M: 0 }
    })

  // 裸 npm test 在 cwd 跑：候选就是 cwd，清账正确（这条一直是绿的）。
  const bare = fresh()
  const bareCleared = settler(bare, { tool: 'bash', args: { command: 'npm test' }, ok: true, exit: 0, atStep: 4, text: 'ok', cwd: 'C:/work' })
  check('E：裸 npm test 在 cwd 跑，覆盖本目录', bareCleared === 1, 'cleared=' + bareCleared)

  // **关键**：传了 cwd，但命令 cd 到别的目录。生产路径就是这么调的
  // （`lib/index.js` 的 settleMeasure 传 `cwd: session.header?.cwd`）。
  const elsewhere = fresh()
  const elsewhereCleared = settler(elsewhere, {
    tool: 'bash',
    args: { command: 'cd C:/other && npm test' },
    ok: true,
    exit: 0,
    atStep: 4,
    text: 'ok',
    cwd: 'C:/work'
  })
  check(
    'E：cd 到别的目录跑测试，不得清本目录的账',
    elsewhereCleared === 0 && elsewhere.fired.AC === 1,
    'cleared=' + elsewhereCleared + ' firedC=' + elsewhere.fired.AC
  )
}

// ── 70d. 引用判定的分母：逐行建 gram，不跨行边界（第四轮 F13）
//
// 旧实现按**整段文本**建 8-gram，于是每两行之间产生 7 个跨换行的 gram。模型复述时
// 换行位置几乎必变（它把观察揉进一句话里），那些 gram 永远不可能命中 —— 分母里
// 塞了一半它抄不到的东西，于是「只抄了半句」也判 quoted=no。
//
// 实测一条 C 注入（178 字符）：整段 135 gram、逐行 100 gram，25.9% 是跨行虚增；
// 换成「独有 gram」口径后 44 个里只有 9 个可达（79.5% 不可达）。
// 真机日志：cite 21 条里 quoted=yes 只有 3 条，其余 18 条全是 `grams=0/N`。
//
// 这一组必须**两侧都测**：分母变小容易把「没引用」误判成「引用了」，
// 所以同义改写必须仍然是 false，而半句照抄必须变成 true。
{
  const injected = messageText([{ kind: 'C', n: 4 }])
  const half = '自上次测量以来已经变更了 4 处'
  const halfResult = injectionQuoteRatio(injected, half)
  check(
    '引用判定：半句照抄算引用（分母里不该有抄不到的跨行 gram）',
    halfResult.quoted === true,
    `${halfResult.hits}/${halfResult.total} = ${(halfResult.ratio ?? 0).toFixed(3)}`
  )

  const paraphrased = '我已经改了四处代码但还没跑测试，现在先去验证一下。'
  const paraphraseResult = injectionQuoteRatio(injected, paraphrased)
  check(
    '引用判定：同义改写仍然不算引用（分母变小不能放宽判据）',
    paraphraseResult.quoted === false && paraphraseResult.hits === 0,
    `${paraphraseResult.hits}/${paraphraseResult.total}`
  )

  const verbatim = injectionQuoteRatio(injected, injected)
  check(
    '引用判定：全文照抄 ratio = 1',
    verbatim.quoted === true && verbatim.ratio === 1,
    `${verbatim.hits}/${verbatim.total}`
  )

  // 分母自洽：把一段 100 字符的文本从中间断成两行，分母必须**正好少 7 个**
  // （QUOTE_GRAM - 1）。整段建 gram 时断行不改变 gram 数，这条就恒为 0 ——
  // 用它钉住「逐行切」这个实现事实，而不是钉某个模板的具体数字。
  // 用**互不相同**的字符：全 'a' 的话所有 gram 都是同一个，集合只有 1 个元素，
  // 断行与否看不出差别（第一版就这么写错的）。
  const alphabet = Array.from({ length: 100 }, (_, i) => String.fromCharCode(0x4e00 + i)).join('')
  const oneLine = alphabet
  const twoLines = alphabet.slice(0, 50) + '\n' + alphabet.slice(50)
  const flatTotal = injectionQuoteRatio(oneLine, '').total
  const splitTotal = injectionQuoteRatio(twoLines, '').total
  check(
    '引用判定：分母是逐行切的（断行正好少 7 个 gram）',
    flatTotal === 93 && splitTotal === 86,
    `整段=${flatTotal} 断行=${splitTotal}`
  )
}

// ── 71. QUIET_PATTERN 的两侧：祈使句静音、描述性句子必须继续说话（第三轮 P1-3）
//
// 旧正则里含裸的「先试试」「快速试」「别折腾」，于是「我先试试复现一下这个 bug」
// 这种**描述自己打算怎么做事**的句子把整轮静音了 —— 而那恰恰是最该被提醒的现场。
// 20c 的反例（I searched before editing）不含任何旧条目，所以一直绿，覆盖不到中文描述性用法。
// 这里两种用法各列一组：祈使的被静音、描述性的照常开口，任一条判反就红。
{
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const injectsFor = async (quietText, id) => {
    const agent = { session: makeSession({ id }) }
    const steps = [
      [(s, c) => edit('C:/work/src/q.js')(s, c)],
      [(s, c) => edit('C:/work/src/q.js')(s, c)],
      [(s, c) => edit('C:/work/src/q.js')(s, c)],
      [(s, c) => edit('C:/work/src/q.js')(s, c)],
      []
    ]
    const injected = await runTurn(ctx, agent, { turn: 1, steps, quietText })
    return injected.length
  }
  const imperative = [
    '别搜了，直接改',
    '先别搜，直接改',
    '先试试直接改吧',
    '不用搜了，直接动手',
    'just do it',
    "don't search, just edit",
    'skip the search and edit it'
  ]
  const descriptive = [
    '我先试试复现一下这个 bug',
    '先试试能不能稳定复现，再决定改哪里',
    '这个改动我想先试试性能有没有变差',
    '我快速试一下这个假设',
    '让我快速试跑一次测试',
    '别折腾这个依赖了，它跟问题无关',
    '这个文件我直接改过了，先看结果',
    '不用搜索我也知道根因，但我会先跑一遍测试确认',
    'I already searched, so let me look at what came back',
    // ── 0.3.9 扩的 lookahead：只挡「过」时这四条全被判成祈使句，整轮静音 ──
    // 它们的共同点是「在陈述已经做的事」或「在做具体改动」，没有一条是
    // 「授权跳过验证」——而 quiet 的语义只有后者。
    '我已经直接改完了，你看看',
    '直接改了那一行，测试过了',
    '直接改一下这个函数',
    '直接改这个参数看看'
  ]
  const quietMisses = []
  for (let i = 0; i < imperative.length; i += 1) {
    const n = await injectsFor(imperative[i], 's-quiet-imp-' + i)
    if (n !== 0) quietMisses.push(imperative[i] + ' → ' + n)
  }
  check('QUIET：祈使句（中英）整轮静音', quietMisses.length === 0, quietMisses.join(' | '))
  const speakMisses = []
  for (let i = 0; i < descriptive.length; i += 1) {
    const n = await injectsFor(descriptive[i], 's-quiet-desc-' + i)
    if (n === 0) speakMisses.push(descriptive[i])
  }
  check('QUIET：描述性提到搜索/尝试时照常开口（误静音比漏静音更贵）', speakMisses.length === 0, speakMisses.join(' | '))
}

// ── 72. A 的重新武装必须有新事实（第三轮 P1-2）
//
// 「测量」不等于「新事实」：在 D:/elsewhere 跑一次测试，管不到 C:/work 下的现场，
// 那里一条盲改都没被清掉 —— 此时重新武装 A，等于允许对同一个现场把同一句话说第二遍。
{
  const s = settlerState({
    streakEdits: new Map([['C:/work/src/a.ts', 5]]),
    blindWrites: 5,
    measureArmed: true,
    wroteWhileArmed: true,
    fired: { AC: 1, B: 0, F: 0, P: 0, M: 0 }
  })
  settler(s, { tool: 'bash', args: { command: 'npm test', workdir: 'D:/elsewhere' }, ok: false, exit: 1, atStep: 9, text: '[exit code: 1]' })
  check('settler A：管不到现场的失败测量不重新武装', s.fired.AC === 1, 'fired.A=' + s.fired.AC)
  check(
    'settler A：管不到现场的测量既不清也不加',
    s.streakEdits.size === 1 && s.blindWrites === 5,
    'size=' + s.streakEdits.size + ' blind=' + s.blindWrites
  )
  settler(s, { tool: 'bash', args: { command: 'npm test', workdir: 'C:/work' }, ok: false, exit: 1, atStep: 10, text: '[exit code: 1]' })
  check(
    'settler A：失败测量即使清掉了现场也不重新武装（D5）',
    s.streakEdits.size === 0 && s.fired.AC === 1,
    'size=' + s.streakEdits.size + ' fired.A=' + s.fired.AC
  )
}

// ── 73. 补丁链没到阈值时 B 必须照常开口（第三轮 P1-4）
//
// 旧实现里 repairChain >= 1 就把 B 的评估 break 掉、还在收尾无条件 splice 一次并记 fired，
// 于是「失败 → 改 → 仍失败」从第二轮起一条注入都没有，直到第三轮 P 才开口 ——
// 而 P 要 patchChainThreshold（默认 3）次。反事实把阈值抬到 10 让 P 永不开口，
// 旧代码就是全程静默。这里两个阈值都要求第 3 步（第二次同指纹失败）有 B。
{
  const tscFail =
    "src/a.ts(12,9): error TS2322: Type 'string' is not assignable to type 'number'.\n[exit code: 1]"
  const runChain = async (extra, id) => {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3, ...extra })
    const agent = { session: makeSession({ id }) }
    const verify = (n) => (s, c, step) =>
      tool('v' + n, 'ops_bash', { args: { command: 'npx tsc --noEmit', description: 'typecheck' }, text: tscFail })(s, c, step)
    const steps = [
      [verify(1), (s, c) => edit('C:/work/src/a.ts')(s, c)],
      [verify(2), (s, c) => edit('C:/work/src/a.ts')(s, c)],
      [verify(3), (s, c) => edit('C:/work/src/a.ts')(s, c)],
      [verify(4)],
      [],
      []
    ]
    return runTurn(ctx, agent, { turn: 1, steps })
  }
  const def = await runChain({}, 's-chain-def')
  const first = def.find((item) => item.texts.some((text) => text.includes('重复报错')))
  check('补丁链：默认阈值下 B 在第 2 次同指纹失败时就开口', first !== void 0 && first.step === 3, def.map((x) => x.step).join(','))
  const far = await runChain({ patchChainThreshold: 10 }, 's-chain-far')
  const firstFar = far.find((item) => item.texts.some((text) => text.includes('重复报错')))
  check('补丁链：P 永不开口时 B 也不能被压掉', firstFar !== void 0 && firstFar.step === 3, far.map((x) => x.step).join(','))
}

// ── 74. α：易变读数归一（耗时/端口/pid/时间戳），但失败内容里的数字必须留着
//
// 同一条失败每轮换一次读数时，指纹跟着换，三处同时失效：O 永远数不到「同一个失败
// 回来了」、P 的 shrunk/unchanged 双双失效（chain 一路涨）、B 的 episode 被拆成 N 份。
// 反方向同样致命：把数字全折成 <num> 会让 case-1 与 case-2 塌成同一条（0.3.1 的误报）。
// 所以这一节两侧都断言：读数是噪声，用例编号是语义。
{
  const one = (a, b, label) =>
    check(`α：${label}`, failureSetKey(failureSetOf(a)) === failureSetKey(failureSetOf(b)), `${failureSetKey(failureSetOf(a))} vs ${failureSetKey(failureSetOf(b))}`)
  const differ = (a, b, label) =>
    check(`α：${label}`, failureSetKey(failureSetOf(a)) !== failureSetKey(failureSetOf(b)), `${failureSetKey(failureSetOf(a))} vs ${failureSetKey(failureSetOf(b))}`)
  one(
    'AssertionError: boom (took 37ms)\n[exit code: 1]',
    'AssertionError: boom (took 41ms)\n[exit code: 1]',
    '耗时读数变化不换身份'
  )
  one(
    'Error: connect ECONNREFUSED 127.0.0.1:3001\n[exit code: 1]',
    'Error: connect ECONNREFUSED 127.0.0.1:3002\n[exit code: 1]',
    '端口变化不换身份'
  )
  one(
    'not ok 1 - alpha\n  duration_ms: 269.2532\n[exit code: 1]',
    'not ok 1 - alpha\n  duration_ms: 512.81\n[exit code: 1]',
    'TAP duration_ms 变化不换身份'
  )
  one(
    'FAILED at 2026-11-28T06:26:01Z: boom\n[exit code: 1]',
    'FAILED at 2026-11-29T11:02:44Z: boom\n[exit code: 1]',
    '时间戳变化不换身份'
  )
  // 反例：这三组数字是失败内容，归一化就越界了。
  differ(
    'AssertionError: case-1 failed\n[exit code: 1]',
    'AssertionError: case-2 failed\n[exit code: 1]',
    '用例编号仍要分开（裸数字不动）'
  )
  differ(
    'AssertionError: expected 3 to be 4\n[exit code: 1]',
    'AssertionError: expected 3 to be 5\n[exit code: 1]',
    '断言里的字面量仍要分开'
  )
  // 耗时归一不得把「同一行里的另一个数」一起吃掉。
  differ(
    'FAIL src/a.test.ts > suite > case 1\nAssertionError: boom\n[exit code: 1]',
    'FAIL src/a.test.ts > suite > case 2\nAssertionError: boom\n[exit code: 1]',
    'vitest 述语里的用例序号仍要分开'
  )
}

// ── 74b. F8/F9/F-O：幻影条目与失败身份塌陷
//
// 三条缺陷共用一条根因：`failureSetOf` 会把**不含失败语义**的行做成条目。
//   · eslint 文件头 `C:\p\src\a.js`（有路径、无消息）→ `路径|sha256("")[0:16]`
//   · jest 裸表头 `FAIL src/a.test.js` → `路径|sha256("FAIL")[0:16]`
//   · 全绿输出走兜底分支 → `|sha256(整段)`
// 前两条是**每轮恒定**的身份，于是 O 的复发交集恒非空：健康 TDD 每轮换一个全新错误，
// 交集却永远非空，flips 数到 3 → 误报振荡（实测 flips 3 vs 0）。第三条让「一次全绿
// 的运行」凭空多出一条失败，P 的收缩判据永远看不到收缩。
//
// 这一组直接钉住根因；端到端的振荡序列在 .probe/f-o-oscillation.mjs。
{
  const PHANTOM = 'e3b0c44298fc1c14' // sha256("")[0:16]
  const FAIL_HASH = '425305e25df9df10' // sha256("FAIL")[0:16]

  // 1) 有路径、无消息 → 不是失败条目。
  const headerOnly = failureSetOf('C:\\p\\src\\a.js\n')
  check(
    'F8：eslint 文件头（有路径无消息）不产条目',
    headerOnly.size === 0,
    'size=' + headerOnly.size + ' items=' + [...headerOnly].join(',')
  )
  check(
    'F8：不得出现空消息指纹（sha256("")[0:16]）',
    [...headerOnly].every((it) => !it.endsWith('|' + PHANTOM)),
    [...headerOnly].join(',')
  )

  // 2) 同一次运行的完整输出：两条 error 恰好两条条目，且都不带幻影。
  const eslintFull = [
    'C:\\p\\src\\a.js',
    "  1:5   error    'first' is defined but never used          no-unused-vars",
    "  2:7   error    Unexpected var, use let or const instead    no-var",
    '',
    '✖ 2 problems (2 errors, 0 warnings)'
  ].join('\n')
  const full = failureSetOf(eslintFull)
  check(
    'F8：eslint 两条 error → 恰好两条条目（文件头不额外计数）',
    full.size === 2,
    'size=' + full.size + ' items=' + [...full].join(',')
  )
  check(
    'F8：两条条目都带真实消息指纹（不含空消息条目）',
    [...full].every((it) => !it.endsWith('|' + PHANTOM)),
    [...full].join(',')
  )

  // 3) jest 裸表头是目标上下文，不是条目。
  const jestHeader = failureSetOf('FAIL test/pay.test.js\n')
  check(
    'F8：jest 裸 FAIL 表头不产条目',
    jestHeader.size === 0,
    'size=' + jestHeader.size + ' items=' + [...jestHeader].join(',')
  )
  check(
    'F8：不得出现 sha256("FAIL") 指纹（文件级塌陷的签名）',
    [...jestHeader].every((it) => !it.endsWith('|' + FAIL_HASH)),
    [...jestHeader].join(',')
  )
  // 反向：表头带用例名时是真正的失败陈述，必须照旧成条。
  const jestNamed = failureSetOf('FAIL src/a.test.ts > suite > case 1\n')
  check(
    'F8 反向：带用例名的 FAIL 行仍然成条（表头收窄不误伤）',
    jestNamed.size === 1,
    'size=' + jestNamed.size + ' items=' + [...jestNamed].join(',')
  )

  // 4) 两个不同用例 + 不同断言 → 必须是两个身份（旧实现恒为 1）。
  const jestTwo = [
    'FAIL src/a.test.js',
    '  ● suite one',
    '',
    '    Expected: 2',
    '    Received: 1',
    '',
    '  ● suite two',
    '',
    '    Expected: 4',
    '    Received: 3',
    '',
    'Tests:       2 failed, 2 total'
  ].join('\n')
  const two = failureSetOf(jestTwo)
  check(
    'F8：jest 两个用例 → 两条不同身份（旧实现塌成 1 条）',
    two.size === 2,
    'size=' + two.size + ' items=' + [...two].join(',')
  )

  // 5) 全绿输出不得造条目（F9）。这四种 runner 的「成功输出」各有各的中性行。
  const greens = [
    ['go test 单包', 'ok  \tpkg\t0.003s'],
    ['go test 多包', 'ok  \tpkg/a\t0.003s\nok  \tpkg/b\t0.011s'],
    ['cargo build', '   Compiling x v0.1.0\n    Finished dev profile in 1.2s'],
    ['dotnet build', 'Build succeeded.\n    0 Warning(s)\n    0 Error(s)']
  ]
  for (const [label, text] of greens) {
    const set = failureSetOf(text)
    check(
      `F9：${label} 全绿输出不造条目`,
      set.size === 0,
      'size=' + set.size + ' items=' + [...set].join(',')
    )
  }
  // 反向：真正的失败仍然认得（兜底判据不能把失败一起吞掉）。
  check(
    'F9 反向：go test 失败仍然产条目',
    failureSetOf('--- FAIL: TestA (0.00s)\n    a_test.go:12: want 1 got 2\nFAIL\nFAIL\tpkg\t0.004s\n').size > 0,
    'size=' + failureSetOf('--- FAIL: TestA (0.00s)\n    a_test.go:12: want 1 got 2\nFAIL\nFAIL\tpkg\t0.004s\n').size
  )
  check(
    'F9 反向：有退出码但认不出 → 仍是 opaque（不伪造条目）',
    isOpaqueFailSet(failureSetOf('[exit code: 1]')) === true,
    'size=' + failureSetOf('[exit code: 1]').size
  )

  // 6) F-O 的根因：健康 TDD 的每一轮红必须与历史**零交集**。
  const healthErrors = [
    "  1:5   error    'first' is defined but never used          no-unused-vars",
    "  2:7   error    Unexpected var, use let or const instead    no-var",
    "  3:9   error    Missing semicolon                           semi",
    "  4:11  error    Strings must use singlequote                quotes"
  ]
  const sets = healthErrors.map((e) =>
    failureSetOf(['C:\\p\\src\\a.js', e, '', '✖ 1 problem (1 error, 0 warnings)'].join('\n'))
  )
  let sharedPairs = 0
  for (let i = 0; i < sets.length; i += 1) {
    for (let j = i + 1; j < sets.length; j += 1) {
      if ([...sets[i]].some((it) => sets[j].has(it))) sharedPairs += 1
    }
  }
  check(
    'F-O：健康 TDD 各轮失败集合两两无交集（有交集则 O 必然误报）',
    sharedPairs === 0,
    '交集对数=' + sharedPairs
  )
  check(
    'F-O：健康 TDD 各轮集合身份互不相同',
    new Set(sets.map((s) => failureSetKey(s))).size === sets.length,
    '身份数=' + new Set(sets.map((s) => failureSetKey(s))).size + '/' + sets.length
  )
}

  // ── 耗时归一：go 用裸 `s` 作单位 ──
  //
  // `--- FAIL: TestA (0.00s)` / `FAIL\tpkg/a\t0.01s` 的单位是裸 `s`，而
  // normalizeVolatile 的单位表里只有 ns/us/µs/ms/secs/seconds/mins。漏掉它，同一处
  // 同一个失败每跑一次就换一次指纹（实测 0.01s 与 0.42s 的两个集合只有一条相同），
  // O 永远数不到「同一个失败回来了」，P 的 shrunk/unchanged 双双失效。
  const goSlow = failureSetOf('--- FAIL: TestA (0.00s)\n    a_test.go:10: boom\nFAIL\tpkg/a\t0.01s')
  const goFast = failureSetOf('--- FAIL: TestA (0.00s)\n    a_test.go:10: boom\nFAIL\tpkg/a\t0.42s')
  check(
    'F15：go 的包耗时（裸 s）不参与身份',
    failureSetKey(goSlow) === failureSetKey(goFast),
    failureSetKey(goSlow) + ' vs ' + failureSetKey(goFast)
  )
  // 反向约束：失败内容里的数字必须保留，前导 \b 是为了不把 `case1s` 里的 `1s` 当耗时。
  check(
    'F15：失败内容里的数字仍然换身份（expected 3 to be 4 / 5）',
    failureSetKey(failureSetOf('a_test.go:1: expected 3 to be 4')) !== failureSetKey(failureSetOf('a_test.go:1: expected 3 to be 5')),
    'same key'
  )
  check(
    'F15：`case1s` 里的 1s 不得被当成耗时吃掉',
    failureSetKey(failureSetOf('a.js:1: case1s failed')) !== failureSetKey(failureSetOf('a.js:1: case2s failed')),
    'same key'
  )

  // ── vitest：文件表头只记目标，`×` 用例行各自成条 ──
  //
  // 与 jest 裸表头完全同一个陷阱：`❯ test/pay.test.js (3 tests | 1 failed)` 带路径、
  // 带 `1 failed`，于是 looksLikeFailure 为真、直接成了条目 —— 身份是
  // `路径|sha256("(3 tests | 1 failed)")`，与哪条用例失败无关。实测换一条用例
  // 指纹不变、1 条失败与 2 条失败共用同一个集合。
  const vitestOne = [
    ' RUN  v2.1.8 C:/work/proj',
    '',
    ' \u276f test/pay.test.js (3 tests | 1 failed) 12ms',
    '   \u00d7 one',
    '     \u2192 expected 2 to be 4',
    '',
    ' Test Files  1 failed (1)',
    '      Tests  1 failed (3)'
  ].join('\n')
  const vitestOther = vitestOne.replace('\u00d7 one', '\u00d7 two').replace('expected 2 to be 4', 'expected 5 to be 6')
  const vitestTwo = [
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
  const vOne = failureSetOf(vitestOne)
  const vOther = failureSetOf(vitestOther)
  check('F8：vitest 单条失败 size=1', vOne.size === 1, 'size=' + vOne.size + ' ' + [...vOne].join(','))
  check(
    'F8：vitest 换一条用例必须换身份（表头不是身份）',
    failureSetKey(vOne) !== failureSetKey(vOther),
    failureSetKey(vOne) + ' vs ' + failureSetKey(vOther)
  )
  check('F8：vitest 两条用例失败 size=2（不塌成表头那一条）', failureSetOf(vitestTwo).size === 2, 'size=' + failureSetOf(vitestTwo).size)
  check(
    'F8：vitest 全绿表头不产条目（`(3 tests)` 无 failed）',
    failureSetOf(' \u276f test/pay.test.js (3 tests) 12ms\n Test Files  1 passed (1)\n      Tests  3 passed (3)').size === 0,
    'items=' + [...failureSetOf(' \u276f test/pay.test.js (3 tests) 12ms\n Test Files  1 passed (1)\n      Tests  3 passed (3)')].join(',')
  )

  // ── pytest 清单行：用例名必须进身份 ──
  //
  // `FAILED path::case - msg` 走的是 ` - ` 分支，剩下的只有 msg。若 msg 逐字相同
  // （同一个断言在两处失败），两个用例就得到同一个指纹 —— 与第四轮缺陷 D（栈帧作用域）
  // 完全同一个形状：目标相同、用例不同的两条失败，区分它们的只有用例名。
  const ssOne = failureSetOf('FAILED tests/test_a.py::test_one - AssertionError: assert 1 == 2')
  const ssTwo = failureSetOf('FAILED tests/test_a.py::test_two - AssertionError: assert 1 == 2')
  check(
    'F8：清单行同一文件两个用例（断言文字相同）是两条身份',
    ssOne.size === 1 && ssTwo.size === 1 && failureSetKey(ssOne) !== failureSetKey(ssTwo),
    `a=${failureSetKey(ssOne)} b=${failureSetKey(ssTwo)}`
  )
  const ssBoth = failureSetOf(
    'FAILED tests/test_a.py::test_one - AssertionError: assert 1 == 2\nFAILED tests/test_a.py::test_two - AssertionError: assert 1 == 2'
  )
  check('F8：两条清单行合起来 size=2（不是塌成 1）', ssBoth.size === 2, `size=${ssBoth.size}`)
  const ssClass = failureSetOf(
    'FAILED tests/test_a.py::TestX::test_one - assert 1 == 2\nFAILED tests/test_a.py::TestX::test_two - assert 1 == 2'
  )
  check('F8：类作用域链 TestX::case 也分开', ssClass.size === 2, `size=${ssClass.size}`)

// ── 75. β：解析不出失败身份 ≠ 失败面收缩
//
// 旧实现在「原文有失败证据、但抽不出任何条目」时返回空集合。空集合在 P 的 shrunk 判据里
// 满足 `current.size < previous.size && every(...)`（空集恒真）⇒ 一条认不出的红被读成
// 「失败面收缩了」，repairChain 直接清零。真正的补丁链会在第一轮就被洗白。
// 所以空集要分两种：确实没有失败（清链是正确行为），和解析不出来（什么都不许动）。
{
  const opaque = failureSetOf('[exit code: 1]')
  check('β：只有退出码 → 标记为「解析不出」而不是普通空集', isOpaqueFailSet(opaque) === true, 'size=' + opaque.size)
  check('β：解析不出的集合仍然 size===0（不伪造条目）', opaque.size === 0, 'size=' + opaque.size)
  const plain = failureSetOf('PASS a\nPASS b')
  check('β：确实没有失败 → 普通空集，不是 opaque', isOpaqueFailSet(plain) === false, 'size=' + plain.size)

  const one = failureSetOf(tscA)
  const s = settlerState({ writeSeq: 2, lastFailWriteSeq: 1, repairChain: 2, lastFailSet: one, seenFailTargets: failureTargetsOf(one) })
  settler(s, { tool: 'bash', args: { command: 'npm test' }, ok: false, exit: 1, atStep: 3, text: '[exit code: 1]' , cwd: 'C:/work' })
  check('β：认不出的红不清补丁链（也不会被读成收缩）', s.repairChain === 2, 'chain=' + s.repairChain)
  check('β：认不出的红不改写 lastFailSet', s.lastFailSet === one, 'size=' + s.lastFailSet.size)

  // 对照：真的没有失败（健康输出）时清链是正确行为，不能被 β 挡住。
  const okState = settlerState({ writeSeq: 2, lastFailWriteSeq: 1, repairChain: 2, lastFailSet: one, seenFailTargets: failureTargetsOf(one) })
  settler(okState, { tool: 'bash', args: { command: 'npm test' }, ok: true, exit: 0, atStep: 3, text: 'ok 12 tests passed' , cwd: 'C:/work' })
  check('β：一次成功测量照常清链', okState.repairChain === 0 && okState.lastFailSet.size === 0, 'chain=' + okState.repairChain)
}

// ── 76. γ：PTC 的测量管辖范围只来自实际子调用的参数，不解析父 code
//
// 旧实现把整段 code 的 tools.<name>({...}) 字面量当管辖目录；注释、字符串、动态参数、
// 未执行分支都可能伪造归属。父 run_code 本身不再产生测量，管辖范围只能由真实子派发
// 自己的 workdir / command / script_path 计算（真实子派发见 56f 及 81 组）。
{
  const codeCases = [
    [ "await tools.bash({ command: 'npm test', workdir: 'C:/work' })", '父源码里的 workdir 不是执行事实'],
    [ "await tools.bash({ command: 'npx tsc --noEmit', workdir: 'C:/repo/src' })", '父源码里的 typecheck 不是执行事实'],
    [ "await tools.read({ file_path: 'src/a.ts', workdir: 'C:/w' })", '父源码里的读取参数不是测量管辖'],
    [ "import x from './src/a.ts'", 'import 路径不是管辖目录'],
    [ '// see https://mypy.readthedocs.io/en/stable/errors.html', '注释里的 URL 不是管辖目录'],
    [ "const p = 'node_modules/jest/bin/jest.js'", '字符串字面量不是管辖目录'],
    [ 'await tools.bash()', '无参调用不猜'],
    [ 'await write(C:/work/src/a.ts)', '非 tools.* 调用不猜']
  ]
  const badCode = codeCases
    .map(([body, label]) => [[...measureDirs({ code: body })], [], label])
    .filter(([actual, expected]) => !sameDirs(actual, expected))
    .map(([actual, , label]) => `${label} → [${actual.join(',')}]`)
  check('γ：run_code 父源码不产生任何测量管辖目录', badCode.length === 0, badCode.length === 0 ? `${codeCases.length} 项` : badCode.join(' | '))
  const childDirs = [...measureDirs({ command: 'npm test -- src/a.test.ts', workdir: 'C:/repo' }, 'C:/ignored')]
  check('γ 对照：真实子命令的 workdir 正常进入管辖范围', childDirs.some((d) => samePath(d, 'C:/repo')), `[${childDirs.join(',')}]`)
}

// ── 77. δ：没有退出码时不能默认成功
//
// 宿主不一定给退出码（`ops_bash` 之外的通道、被截断的输出、pwsh 的某些错误形态）。
// 旧实现在 exit 缺失时一律 `ok = true`，于是一条红输出被记成「有效测量」：
// C 被重新武装（`if (ok && settled) s.fired.AC = 0`），同一个现场立刻能再喊一遍。
// 新口径：有退出码就以退出码为准；没有时才看尾部三行有没有失败证据。
//
// 形状必须是「攒够 3 次盲改 → 测量 → 再攒 3 次」，缺一段都测不到差异：
//   · 测量前不足 noVerifyWrites(3) 次编辑 → 根本没上膛，C 不开也不重启；
//   · 测量后不足 3 次编辑 → blindWrites 回不到阈值，重新武装与否都看不出来。
// 三条编辑各有自己的路径：同一条路径连改 3 次会先触发 A，B 也会挤进来，
// 断言就分不清是哪条信号在说话。
{
  const runNoExit = async (text, id) => {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
    const agent = { session: makeSession({ id }) }
    const steps = [
      [(s, c) => edit('C:/work/src/d1.js')(s, c)],
      [(s, c) => edit('C:/work/src/d2.js')(s, c)],
      [(s, c) => edit('C:/work/src/d3.js')(s, c)],
      [(s, c, st) => tool('m' + id, 'ops_bash', { args: { command: 'npm test', description: '跑测试' }, text, isError: false })(s, c, st)],
      [(s, c) => edit('C:/work/src/d4.js')(s, c)],
      [(s, c) => edit('C:/work/src/d5.js')(s, c)],
      [(s, c) => edit('C:/work/src/d6.js')(s, c)],
      []
    ]
    return runTurn(ctx, agent, { turn: 1, steps })
  }
  const redText = 'FAIL test/a.test.mjs\nAssertionError: case-1 failed'
  const red = await runNoExit(redText, 'd-red')
  check(
    'δ：无退出码的失败输出不重新武装 C（第 4 步之后不再开口）',
    injections(red) === 'step4',
    `开口 = ${injections(red)}`
  )
  const green = await runNoExit('ok 12 tests passed', 'd-green')
  check(
    'δ：无退出码的成功输出照常重新武装 C（第 4 步与第 8 步各一条）',
    injections(green) === 'step4,step8',
    `开口 = ${injections(green)}`
  )
}

// ── 78. 宿主参数形状：tool/call 的 arguments 是 JSON 字符串
//
// 宿主类型是 arguments: string（dsh-session/src/types.ts:369），dsh-tools/src/batch.ts:247
// 原样 append 模型产出的那串 JSON，解析只在执行侧做（batch.ts:98 的 parseArguments）、
// 不回写事件。旧实现写成 typeof data.arguments === 'object' ? data.arguments : {}，
// 于是每条原生调用都拿到空对象 ⇒ isMeasurement 读不到 command、恒判非测量。
// 真机 95330 条 tool/call 里，原生 bash/pwsh 一条 measure 行都没产出过。
//
// 形状同组 77：3 次编辑上膛 → 测量 → 3 次编辑再看会不会再开口（8 个 pre-step）。
//   · 认成测量且是成功的 → 第 4 与第 8 步各一条（测量清 blindWrites、并重新武装 C）
//   · 认不出来 / 不是测量 → 只第 4 步一条（blindWrites 只能到 3，fired.C 还是 1）
{
  const runShape = async (argShape, id) => {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
    const agent = { session: makeSession({ id }) }
    const steps = [
      [(s, c) => edit('C:/work/src/s1.js')(s, c)],
      [(s, c) => edit('C:/work/src/s2.js')(s, c)],
      [(s, c) => edit('C:/work/src/s3.js')(s, c)],
      [(s, c, st) => tool('m' + id, 'bash', { args: argShape, text: 'ok 12 passed\n[exit code: 0]' })(s, c, st)],
      [(s, c) => edit('C:/work/src/s4.js')(s, c)],
      [(s, c) => edit('C:/work/src/s5.js')(s, c)],
      [(s, c) => edit('C:/work/src/s6.js')(s, c)],
      []
    ]
    return runTurn(ctx, agent, { turn: 1, steps })
  }
  const asJson = await runShape(JSON.stringify({ command: 'npm test' }), 'a-json')
  check('参数形状：JSON 字符串里的 npm test 算测量（成功测量重新武装 C → 第 4／8 步各一条）', injections(asJson) === 'step4,step8', '开口 = ' + injections(asJson))
  const asObject = await runShape({ command: 'npm test' }, 'a-obj')
  check('参数形状：对象形态照旧算测量（PTC 子调用给的是对象）', injections(asObject) === 'step4,step8', '开口 = ' + injections(asObject))
  const asLs = await runShape(JSON.stringify({ command: 'ls -la' }), 'a-ls')
  check('参数形状：JSON 字符串里的 ls 不算测量（不重新武装 → 只第 4 步一条）', injections(asLs) === 'step4', '开口 = ' + injections(asLs))
  const asBroken = await runShape(JSON.stringify({ command: 'npm test' }).slice(0, -1), 'a-broken')
  check('参数形状：坏 JSON 不猜（退回空参数 → 不重新武装）', injections(asBroken) === 'step4', '开口 = ' + injections(asBroken))
  const asBare = await runShape('npm test', 'a-bare')
  check('参数形状：裸串不是 JSON 也不猜（旧版只认 npm test 这种命令串）', injections(asBare) === 'step4', '开口 = ' + injections(asBare))
}

// ── 79. PTC 写入只认调用骨架，不认名字
//
// 旧正则 在整段 code 上跑 write 关键字：读源码时把正文里的 writeFile 当写、
// grep 这个词当写、注释里提一句也当写；反过来最常用的 tools.edit 完全不认。
// 真机统计：旧正则一轮命中 208 次，其中 19 次是纯文本误命中，同时漏掉 75 次
// tools.edit 真写入。新口径先抹掉注释与字符串字面量，再只匹配调用形状。
{
  const runCode = async (code, id) => {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
    const agent = { session: makeSession({ id }) }
    const steps = []
    for (let i = 1; i <= 6; i += 1) {
      steps.push([(s, c, st) => ptc('w' + id + '-' + i, 'ops_read_files', 'q' + id + '-' + i, {
        code,
        args: { path: 'C:/work/src/a.js' },
        text: 'ok'
      })(s, c, st)])
    }
    steps.push([])
    const injected = await runTurn(ctx, agent, { turn: 1, steps })
    return has(injected, '自上次测量以来') !== void 0
  }
  const cases = [
    ['tools.edit 算写', 'await tools.edit({path:"C:/work/src/a.js", old:"1", new:"2"})', true],
    ['tools.write 算写', 'await tools.write({path:"C:/work/src/a.js", content:"x"})', true],
    ['writeFileSync 算写', 'writeFileSync("C:/work/src/a.js", "x")', true],
    ['fs.writeSync 算写', 'fs.writeSync(fd, "x")', true],
    ['注释里提 writeFile 不算', '// 回头 writeFile 一下\nconst x = 1', false],
    ['字符串里的 writeFile 不算', 'const p = "node_modules/jest/bin/writeFile.js"', false],
    ['grep 这个词不算', 'await tools.grep({pattern:"writeFile"})', false],
    ['console.log 里提到不算', 'console.log("appendFile 在 log writer 里")', false],
    ['stdout.write 不算', 'stdout.write("x")', false],
    ['读源码不算', 'await tools.read({path:"C:/work/lib/index.js"})', false]
  ]
  const wrong = []
  for (let i = 0; i < cases.length; i += 1) {
    const [label, code, expectWrite] = cases[i]
    const fired = await runCode(code, 'z' + i)
    if (fired !== expectWrite) wrong.push(label + ' → ' + (fired ? '开口' : '不开口'))
  }
  check('PTC 写入：只认调用骨架', wrong.length === 0, wrong.length === 0 ? cases.length + ' 项' : wrong.join(' | '))
}

// ── 80. 三条变更意图都要记账（write / edit / delete）
//
// 宿主把「改文件」拆成三条 waterfall：write-intent / edit-intent / delete-intent。
// 0.3.6 只订了 write-intent ⇒ 原生 edit（真机 5365 次，最常见的改法）整条失明，
// 一次都没进过 A / C 的计数。这里逐个钉住，并且钉住「共用同一个计数器」——
// 否则 write + edit 混着改会被判成两次各自没到阈值，闸门永远不开口。
//
// 形状：N 次变更 → pre-step 第 N+1 次开口（C 的 blindWrites 在被打断时已经到 3）。
{
  const runShape = async (actions, id, opts = {}) => {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3, ...opts })
    const agent = { session: makeSession({ id }) }
    const steps = actions.map((a) => [a])
    steps.push([])
    const injected = await runTurn(ctx, agent, { turn: 1, steps })
    return { injected, c: has(injected, '自上次测量以来') !== void 0, a: has(injected, '同一个文件累计改了') !== void 0 }
  }

  // 策略拒绝/版本冲突时 next() 会抛 —— 那次改动没发生，不该推高盲改计数。
  const denied = (path) => async (session, ctx) => {
    try {
      await ctx.emitWaterfall('fs/edit-intent', path, { agent: { session } }, () => {
        throw new Error('denied')
      })
    } catch {}
  }

  const byEdit = await runShape([
    editNative('C:/work/src/e1.js'),
    editNative('C:/work/src/e2.js'),
    editNative('C:/work/src/e3.js')
  ], 'i-edit')
  check('变更意图：原生 edit 计入盲改（3 次 → 第 4 步 C 开口）', injections(byEdit.injected) === 'step4', '开口 = ' + injections(byEdit.injected))

  const byDelete = await runShape([
    removeNative('C:/work/src/d1.js'),
    removeNative('C:/work/src/d2.js'),
    removeNative('C:/work/src/d3.js')
  ], 'i-del')
  check('变更意图：delete 计入盲改（3 次 → 第 4 步 C 开口）', injections(byDelete.injected) === 'step4', '开口 = ' + injections(byDelete.injected))

  const byMix = await runShape([
    edit('C:/work/src/m1.js'),
    editNative('C:/work/src/m2.js'),
    removeNative('C:/work/src/m3.js')
  ], 'i-mix')
  check('变更意图：三条 intent 共用同一个计数器（write+edit+delete 各一次就到 3）', injections(byMix.injected) === 'step4', '开口 = ' + injections(byMix.injected))

  const bySameFile = await runShape([
    editNative('C:/work/src/same.js'),
    editNative('C:/work/src/same.js'),
    editNative('C:/work/src/same.js')
  ], 'i-same')
  check('变更意图：原生 edit 的路径进 streakEdits（同一文件 3 次 → 第 4 步 A 开口）', bySameFile.a === true, '开口 = ' + injections(bySameFile.injected))

  const byDenied = await runShape([
    denied('C:/work/src/x1.js'),
    denied('C:/work/src/x2.js'),
    denied('C:/work/src/x3.js')
  ], 'i-deny')
  check('变更意图：next() 抛错（策略拒绝）不计数', byDenied.c === false, '开口 = ' + injections(byDenied.injected))

  const byExcluded = await runShape([
    editNative('C:/work/node_modules/pkg/a.js'),
    editNative('C:/work/node_modules/pkg/b.js'),
    editNative('C:/work/node_modules/pkg/c.js')
  ], 'i-excl')
  check('变更意图：excludePaths 对 edit-intent 同样生效（生成物不算盲改）', byExcluded.c === false, '开口 = ' + injections(byExcluded.injected))
}

// ── 81. 只读工具的归类与「转向」是两件事
//
// `ops_grep` / `ops_glob` / `grep` 必须归 `read`（面板的动作分布要如实），
// 但读文件只取得本地现状，不是验证、搜索或方法论这类新的外部事实：
// F4 起它不再清 `futile`、也不再记 `change` —— 否则 M 的账本会被普通阅读洗白。
//
// 用 futile 账本当探针：注入后窗口内的动作若被认成转向，`s.futile` 会归零；
// 从不清零说明读文件被误认成转向。changedWindow=0 让「同一个 step 之后立刻结算」，
// 省掉构造长窗口的噪音。
//
// 阈值不钉死，跑默认值（0.3.8 起 A=4）：连续改 4 次才开口 —— 顺带证明默认值真的是 4，
// 而不是「用例里钉成 3、默认值挪了没人发现」。
{
  // 行为侧不看「有没有注入」，而看账本：`change` 行 = 被判成转向、`futile` 行 = 没转。
  // changedWindow=0 让「注入后第一个动作」当步结算，形状短且判定确定。
  const runWindow = async (toolName, id) => {
    const logFile = join(tmpdir(), 'bd-sim-81-' + id + '.log')
    try { unlinkSync(logFile) } catch {}
    const ctx = makeCtx()
    apply(ctx, { logFile, changedWindow: 0 })
    const agent = { session: makeSession({ id }) }
    const file = 'C:/work/src/a.js'
    const steps = [
      [(s, c, st) => edit(file)(s, c, st)],
      [(s, c, st) => edit(file)(s, c, st)],
      [(s, c, st) => edit(file)(s, c, st)],
      [(s, c, st) => edit(file)(s, c, st)],
      [], // 第 5 步 pre-step 落 A（默认 repeatEditThreshold=4，改满 4 次才开口）
      [(s, c, st) => tool(id + '-p', toolName, { text: 'ok' })(s, c, st)],
      // 后一步只是为了把窗口推过 atStep+0：没有它，窗口 0 的 pending 永远不会过期，
      // 「不转向」那一支就永远算不出 futile（会假绿）。
      [(s, c, st) => tool(id + '-q', toolName, { text: 'ok' })(s, c, st)]
    ]
    await runTurn(ctx, agent, { turn: 1, steps })
    // `record()` 是 void 的 fire-and-forget（`appendFile` 异步）：固定睡 30ms 在 CI 上不够——
    // 2026-11-30 的 CI（windows-latest / node 22）出现过一次 change=0 futile=0，即整份账本还没落盘，
    // 而同形状的 ops_glob / grep 在同一次运行里是好的。改成轮询到出现结算行为止（上限 2s），
    // 判据本身不变，只是不再依赖「30ms 够快」。
    //
    // 2026-12-17 的 CI（macos-latest / node 24）红在**下一层**：等到 `change` 就退出，
    // 可下面还有一条断言读 `A=4 B=2 C=4`，那行是 apply() 时写的、同样走 fire-and-forget
    // appendFile —— 于是出现 `inject=1 apply=[]`：注入与结算都到了，启动行还在队列里。
    // 判据本身没坏（同一次运行里 ops_glob / grep 两轮都过），是等待条件少写了一半。
    //
    // 等两个条件**都**满足再退：结算行（change|futile）与启动行（A=… B=… C=…）。
    // 少等任何一个，读到的都是一份部分落盘的账本，而断言会把它当成真实结论。
    let text = ''
    for (let wait = 0; wait < 40; wait += 1) {
      text = existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''
      if (/ (?:change|futile) /.test(text) && /A=\d+ B=\d+ C=\d+/.test(text)) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    try { unlinkSync(logFile) } catch {}
    return {
      injected: [],
      // 诊断用：inject 行数告诉我们「没结算」是没开口，还是开口了但账本没读完。
      // 开口数必须正好 1：0 说明阈值比 edit 次数高（判据失效会假绿），
      // 2 说明 A 被重复武装（那 change/futile 的计数就不可信了）。
      inject: (text.match(/ inject /g) ?? []).length,
      // apply 行里的实际阈值，用来证明「跑的是默认值 4」。
      aLine: (text.match(/A=\d+ B=\d+ C=\d+/) ?? [''])[0],
      change: (text.match(/ change /g) ?? []).length,
      futile: (text.match(/ futile /g) ?? []).length
    }
  }

  check(
    '只读同族：ops_grep / ops_glob 仍在 READ_TOOLS 里（归类仍是 read）',
    READ_TOOLS.has('ops_grep') && READ_TOOLS.has('ops_glob'),
    'ops_grep=' + READ_TOOLS.has('ops_grep') + ' ops_glob=' + READ_TOOLS.has('ops_glob')
  )
  check(
    '只读同族：ops_grep / ops_glob / grep / ops_read_files 的 class 都是 read',
    ['ops_grep', 'ops_glob', 'grep', 'ops_read_files'].every((name) => classifyTool(name, false) === 'read'),
    ['ops_grep', 'ops_glob', 'grep', 'ops_read_files'].map((name) => name + '=' + classifyTool(name, false)).join(' ')
  )
  check('变更工具：delete 在 EDIT_TOOLS 里（面板不再把它显示成 other）', EDIT_TOOLS.has('delete'), 'delete=' + EDIT_TOOLS.has('delete'))

  for (const toolName of ['ops_grep', 'ops_glob', 'grep']) {
    const r = await runWindow(toolName, 'rw-' + toolName)
    check(
      '只读同族：注入后的 ' + toolName + ' 仍归 read，但不算转向（futile 有、change 无）',
      r.change === 0 && r.futile === 1,
      'change=' + r.change + ' futile=' + r.futile + ' inject=' + r.inject
    )
    // 同一条回路顺带证明默认阈值：A 开口了 ⇒ 4 次盲改就够，缺口径会在这里先红。
    check(
      '默认阈值：' + toolName + ' 回路走的是 A=4 / C=4，且 A 只开口一次',
      r.inject === 1 && r.aLine === 'A=4 B=2 C=4',
      'inject=' + r.inject + ' apply=[' + r.aLine + ']'
    )
  }

  // 反例：真不转向的工具（job_output 既不是读文件也不是验证）必须记 futile。
  const control = await runWindow('job_output', 'rw-control')
  check(
    '只读同族反例：job_output 不判转向（futile 有、change 无）',
    control.change === 0 && control.futile === 1,
    'change=' + control.change + ' futile=' + control.futile + ' inject=' + control.inject
  )
}
// ── 82. SIG-5：行注释里的路径不是目标（`//` 与 URL 的两种形态）
//
// 旧行为：`at // see src/a.ts:12:3` 抽成 `// see src/a.ts` —— 目标键变成一个注释短语。
// 后果不是「少一个目标」而是「同一个错换个注释就换身份」：B 的 episode 被拆散、
// F 的错误族永远堆不到 3 种指纹。而 `https://` 本来抽不出（方向安全），
// 所以这一条只修「把注释当路径」，不碰 URL。
{
  const commentCases = [
    ['V8 栈帧后的行注释', 'Error: boom\n    at // see src/a.ts:12:3', ''],
    ['括号里的注释前缀', 'Error: boom\n    at foo (//comment src/b.ts:3:1)', '']
  ]
  for (const [label, text, expected] of commentCases) {
    check(`SIG-5：${label}不产出目标`, errorTargetOf(text) === expected, JSON.stringify(errorTargetOf(text)))
  }
  // 反向四条：正常的栈帧、tsc 的相对路径、URL 行旁边的真路径、注释行之后另起一行的路径
  // 都必须原样抽出。只按「同一行、token 起点之前」判定注释，所以跨行的栈帧不受影响。
  // 期望值写**原始大小写**，比较交给 samePath 按平台折叠（见文件头 CASE_INSENSITIVE）：
  // 写死小写只会在 Windows 上过，posix/linux 变体里 errorTargetOf 不折叠 —— 直接红。
  const kept = [
    ['正常 V8 栈', 'Error: boom\n    at render (C:/work/src/a.js:12:9)', 'C:/work/src/a.js'],
    ['tsc 相对路径', 'src/a.ts(12,9): error TS2322: Type string is not assignable', 'src/a.ts'],
    ['URL 后面的真路径', 'src/a.py:10: note: See https://mypy.readthedocs.io/en/stable/x.html#y', 'src/a.py'],
    ['// 之后另起一行的路径', 'Error: boom // context\n    at render (C:/work/src/b.js:9:2)', 'C:/work/src/b.js']
  ]
  for (const [label, text, expected] of kept) {
    check(`SIG-5 反向：${label}仍然抽得出`, samePath(errorTargetOf(text), expected), JSON.stringify(errorTargetOf(text)))
  }
  // URL 本身不能被当成目标（过去也抽不出，这条是防止「剔注释」的实现顺手放行 scheme）。
  check(
    'SIG-5 反向：纯 URL 不产出目标',
    errorTargetOf('see https://mypy.readthedocs.io/en/stable/x.html#y') === '',
    JSON.stringify(errorTargetOf('see https://mypy.readthedocs.io/en/stable/x.html#y'))
  )
}
// ── 83. 失败身份的四条出口（算法层深审 D2 / D3 / D7 / D9）
//
// 四个缺陷指向同一个病灶：失败的身份取决于「输出长成什么样」，而不是「哪条用例失败了」。
// 后果不是「少识别一个失败」，而是同一份红输出在每轮之间换来换去地换身份 ——
// O 永远等不到「旧失败回来」，P 的 shrunk / unchanged 双双失效，B 的 episode 被拆成 N 份。
// 四条的修法各不相同，但判据是同一条：**认不出优于认错**（宁可返 FAILSET_OPAQUE 让 P/O
// 保持原状，也不要造一个会随图案漂移的假身份）。
{
  const keyOf = (text) => failureSetKey(failureSetOf(text))
  const short = 'FAILED tests/test_a.py::test_login - assert 500 == 200'

  // D2：`FAILED path::case - message` 是 pytest short summary 的**清单行**，
  // 它说的是「这一条失败了」。旧实现把它并进 AGGREGATE_LINE（结构白名单，命中即 continue），
  // 于是 `pytest -q --tb=no` / `--tb=line` / `unittest -q` 的输出一条失败都认不出。
  const single = failureSetOf(short)
  check(
    'D2：short summary 单行是一条失败（旧的聚合规则把它整条吃掉）',
    single.size === 1 && !isOpaqueFailSet(single),
    `size=${single.size} opaque=${isOpaqueFailSet(single)}`
  )
  const two = failureSetOf(short + '\nFAILED tests/test_a.py::test_logout - assert 1 == 2')
  check('D2：两条清单行是两条失败（各自用例名进指纹）', two.size === 2, `size=${two.size}`)

  // D2 的反向：清单行与详细失败块同时出现时，清单行只是重述。
  // 这一条是 tally 独立档（不是 items 的并列条目）的**唯一**证据：
  // 第一版把清单行并进 items，同一条失败被数成两条，五条既有用例一起红。
  const detailed = [
    'tests/test_a.py:10: in test_login',
    '    assert 500 == 200',
    'E       assert 500 == 200',
    short
  ].join('\n')
  const both = failureSetOf(detailed)
  check(
    'D2 反向：详细块 + 清单行共存仍是一条失败（清单行不重复计数）',
    both.size === 1 && !isOpaqueFailSet(both),
    `size=${both.size} opaque=${isOpaqueFailSet(both)}`
  )

  // D3：进度行是**仪表**，不是诊断。旧正则要求文件名打头（`^\S+\s+`），
  // 于是 verbose 形态认得出、quiet 形态（`..F.  [100%]`）认不出 —— 后者落进兜底分支，
  // 同一失败因此有两个身份。百分比也一样：`[100%]` 与 `[ 45%]` 是同一个进度记号。
  // 断言用「同一行清单 → 同一个 key」，比逐条比字符串更贴近下游用法（O/P 比的就是 key）。
  const decorForms = [
    ['verbose（路径打头）', 'tests/test_a.py F..                                                  [100%]'],
    ['quiet（纯点串）', '..F.                                                                [100%]'],
    ['前导空白', '   tests/test_a.py F..                                              [100%]'],
    ['跑到一半的百分比', 'tests/test_a.py F..                                                  [ 45%]']
  ]
  const baseKey = keyOf(short)
  const drift = decorForms
    .map(([label, line]) => [label, keyOf(line + '\n' + short)])
    .filter(([, key]) => key !== baseKey)
    .map(([label, key]) => `${label} → ${key}`)
  check(
    'D3：四种进度图案不改变失败身份（旧版 quiet 形态落兜底分支换 key）',
    drift.length === 0,
    drift.length === 0 ? `4 项同 key=${baseKey}` : drift.join(' | ')
  )

  // D9：兜底条目不能留仪表。`E` 行（pytest 帧块内的诊断）走的是 items/loose 通道，
  // 早期只把剥仪表放在兜底分支 ⇒ `assert 500 == 200   [ 45%]` 与 `[ 66%]` 是两个身份。
  // 现在剥离放进 failureItemFingerprint，所有通道共用同一道闸。
  const bare = keyOf('E       assert 500 == 200')
  const decorated = [
    ['[ 45%]', keyOf('E       assert 500 == 200   [ 45%]')],
    ['[ 66%]', keyOf('E       assert 500 == 200   [ 66%]')]
  ]
  const decorDrift = decorated.filter(([, key]) => key !== bare).map(([label, key]) => `${label} → ${key}`)
  check(
    'D9：诊断消息行尾的百分比不改变身份（剥仪表对所有通道生效）',
    decorDrift.length === 0,
    decorDrift.length === 0 ? `同 key=${bare}` : decorDrift.join(' | ')
  )
  // 同一个失败换一条无关键表的行尾注（`(took 37ms)` 那种）仍要认出是同一类读数 ——
  // 这条防的是「剥仪表剥过头」：只剥 `[ NN%]`，别把诊断内容也当仪表。
  const notDecor = keyOf('E       assert 500 == 200   [ 12]')
  check('D9 反向：方括号里不是百分比时不当仪表剥（内容被保留）', notDecor !== bare, `key=${notDecor}`)
}

// ── 83b. D7：没有退出码时，尾部认不出失败行也不能默认成功
//
// pwsh 不写 `[exit code: N]`（真机 128 条 exit 未知的测量里 96 条来自 pwsh），所以
// 「exit 缺失 ⇒ 看尾部」是主路径而不是兜底。旧 tailLooksFailed 在同一批聚合规则下
// 把 short summary 的清单行也跳过了 ⇒ 扫不到失败行 ⇒ `return false` ⇒ ok=true：
// 一次失败的 pytest 被记成有效测量，blindWrites 洗回 0，C 下一轮还能再喊一次。
//
// 形状沿用组 77（3 次 ≠ 路径的编辑上膛 → 测量 → 3 次再上膛）：
//   · 认成失败 → 第 4 步一条（C 不重新武装，blindWrites 干不到 3）
//   · 误认成成功 → 第 4 与第 8 步各一条
{
  const runNoExit = async (text, id) => {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
    const agent = { session: makeSession({ id }) }
    const steps = [
      [(s, c) => edit('C:/work/src/d1.js')(s, c)],
      [(s, c) => edit('C:/work/src/d2.js')(s, c)],
      [(s, c) => edit('C:/work/src/d3.js')(s, c)],
      [(s, c, st) => tool('m-' + id, 'ops_bash', { args: { command: 'pytest -q --tb=no', description: '跑测试' }, text, isError: false })(s, c, st)],
      [(s, c) => edit('C:/work/src/d4.js')(s, c)],
      [(s, c) => edit('C:/work/src/d5.js')(s, c)],
      [(s, c) => edit('C:/work/src/d6.js')(s, c)],
      []
    ]
    return runTurn(ctx, agent, { turn: 1, steps })
  }
  const shortOnly = 'FAILED tests/test_a.py::test_login - assert 500 == 200'
  const red = await runNoExit(shortOnly, 'd7-red')
  check(
    'D7：无退出码的 short summary 判失败，不重新武装 C（只在第 4 步开口）',
    injections(red) === 'step4',
    `开口 = ${injections(red)}`
  )
  const green = await runNoExit('12 passed in 0.42s', 'd7-green')
  check(
    'D7 反向：无退出码的全绿输出照常重新武装 C（第 4 与第 8 步各一条）',
    injections(green) === 'step4,step8',
    `开口 = ${injections(green)}`
  )
}
// ── 84. 引用判定：模型自己写的话里有没有那条具体观察
//
// 这是「模型听了吗」的唯一硬证据。面板过去的观测量只有「提示后第一个动作」，
// 而那个数在统计上和碰巧无法区分：真机实测注入后首动作是测量的比例 16.7%，
// 同一会话里随便挑一个 step 的基础概率就有 17.5%（p = 1.000）。
//
// 判据必须窄到只认注入独有片段，否则「插件又提醒了」这类元评论会全部算成引用
// （宽口径关键词命中 97%，其中绝大多数是元评论）。
//
// 三条断言，各自钉住一种失败方式：
//   · 复述了那个数字 → 必须记 yes（否则判据太严，真引用了也数不出来）
//   · 只提了「插件」没提那条观察 → 必须记 no（否则元评论冒充引用）
//   · 模型没说话 → 必须**没有** cite 行（否则「没反应」被记成「没引用」，分母被撑大）
{
  const runCite = async (makeSaid, id) => {
    const logFile = join(tmpdir(), 'bd-sim-84-' + id + '.log')
    try { unlinkSync(logFile) } catch {}
    const ctx = makeCtx()
    apply(ctx, { logFile, noVerifyWrites: 2, maxInjectsPerTurn: 1 })
    const agent = { session: makeSession({ id }) }
    const session = agent.session
    // 手写这个 turn 而不是用 runTurn：助手消息必须**在 turn 之内**发。
    // turn/end 会 `state.delete(session)`，之后到达的 assistant/message 找不到
    // 任何 pending，cite 行就永远不会出现 —— 这正是第一版用例红在空字符串上的原因。
    await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
    let injected = ''
    for (let step = 1; step <= 4; step += 1) {
      const decision = await ctx.emitWaterfall(
        'agent/pre-step',
        { agent, turn: 1, step, signal: { aborted: false } },
        () => ({ kind: 'enter', messages: [] })
      )
      const extra = decision.messages.filter((m) => m.source?.kind === 'dsh-better-debug')
      if (extra.length > 0) injected = extra[0].content[0].text
      if (step <= 3) {
        // 三次盲改把 C 推过阈值；第 3 步的 pre-step 之后就已经开口。
        await ctx.emitWaterfall('fs/write-intent', `C:/work/src/c${step}.js`, { agent }, () => ({ ok: true }))
      } else if (makeSaid !== null && injected.length > 0) {
        // 同一 turn、注入之后：模型说一句话。判据要拿它和 injected 比对。
        await say(makeSaid(injected), { turn: 1 })(session, ctx, 3)
      }
    }
    let text = ''
    for (let wait = 0; wait < 40; wait += 1) {
      text = existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''
      if (/ cite /.test(text) || makeSaid === null) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    await ctx.emitPlain('session/event', session, { type: 'turn/end', data: { turn: 1 } })
    try { unlinkSync(logFile) } catch {}
    const line = (text.match(/^.* cite .*$/m) ?? [''])[0]
    const opened = / inject /.test(text) ? 'yes' : 'no'
    return { opened, line, text, injected }
  }

  // 复述：把注入里那条观察**原样**带出来（模型通常会换个句式，但关键词与数字会留下）。
  const quoted = await runCite((inj) => {
    const observation = inj.split('\n').find((l) => l.startsWith('- ')) ?? inj
    return `插件提醒我：${observation.replace(/^- /, '')} 那我先跑一遍 npm run verify。`
  }, 'q')
  check(
    '引用判定：复述了那条观察 → cite 行记 quoted=yes',
    quoted.opened === 'yes' && / quoted=yes /.test(quoted.line),
    `开口 = ${quoted.opened} · cite = ${quoted.line.slice(0, 140)}`
  )
  check(
    '引用判定：cite 行带上命中数与分母（grams=命中/独有总数）',
    / grams=\d+\/\d+ /.test(quoted.line) && / ratio=\d\.\d{3}/.test(quoted.line),
    quoted.line.slice(0, 160)
  )

  // 元评论：提到了插件、提到了「提醒」，但没有那条具体观察。
  const meta = await runCite(() => 'The plugin injected a reminder again. Let me keep working on the refactor.', 'm')
  check(
    '引用判定：只提了插件 / 提醒（元评论）→ 记 quoted=no',
    meta.opened === 'yes' && / quoted=no /.test(meta.line),
    `开口 = ${meta.opened} · cite = ${meta.line.slice(0, 140)}`
  )

  // 没说话：不发 assistant/message。必须完全没有 cite 行 ——
  // 「还没开口」和「说了但没引用」是两回事，混在一起会把引用率凭空压低。
  const silent = await runCite(null, 's')
  check(
    '引用判定：模型没说话 → 不写 cite 行（判不出 ≠ 没引用）',
    silent.opened === 'yes' && !/ cite /.test(silent.text),
    `开口 = ${silent.opened} · cite 行数 = ${(silent.text.match(/ cite /g) ?? []).length}`
  )
}

// ── 85. 自述判定的端到端：注入真的带上了要求，模型回的标记真的落成 self 行
//
// 84 测的是「机器判引用」，这里测「模型自己判提醒对不对」——两者是**不同读数**，
// 面板上分开摆（误报率只能从这条算）。端到端要钉住三件事：
//   · 注入文本里真的有那两句要求（文案没落进 messageText 就等于白做）；
//   · 模型回标记 → self 行落盘，verdict 正确；
//   · 一个 turn 里注入两条、模型只回一句 → **只落一行**（否则分母翻倍）。
{
  // answerEach：每次注入都单独作答一次（造「顺序作答」现场）。
  // 默认 false = 整个 turn 只回一句，那是「模型只答最后一条」的真实形态。
  const runSelf = async (makeSaid, id, { plan, answerEach = false } = {}) => {
    const logFile = join(tmpdir(), 'bd-sim-85-' + id + '.log')
    try { unlinkSync(logFile) } catch {}
    const ctx = makeCtx()
    // 0.5.x：自述要求默认不再注入（观察者效应），这组端到端要显式打开 selfReport。
    apply(ctx, { logFile, noVerifyWrites: 2, maxInjectsPerTurn: plan === void 0 ? 1 : 2, selfReport: true })
    const session = makeSession({ id })
    const agent = { session }
    await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
    // 默认计划：四步盲改（把 C 推过阈值），之后每一步说一句。
    // 自定义计划用来造「同一 turn 两条注入」：A 开口 → 测量 → 再盲改 → A 再开口。
    const steps = plan ?? ['w1', 'w2', 'w3', 'w4', 'say', 'say', 'say', 'say']
    let injected = ''
    let injectedCount = 0
    let said = false
    for (let i = 0; i < steps.length; i += 1) {
      const step = i + 1
      const decision = await ctx.emitWaterfall(
        'agent/pre-step',
        { agent, turn: 1, step, signal: { aborted: false } },
        () => ({ kind: 'enter', messages: [] })
      )
      const extra = decision.messages.filter((m) => m.source?.kind === 'dsh-better-debug')
      if (extra.length > 0) {
        injected = extra[0].content[0].text
        injectedCount += 1
      }
      const action = steps[i]
      if (action === 'measure') {
        await measure(`v${step}`)(session, ctx, step)
      } else if (action === 'say') {
        // 带标记的那句只回一次（模型不会重复回答同一个问题）；
        // 不带标记的「继续干活」可以说很多次 —— 那正是「跳过了要求」的真实形态，
        // 而 selfTries 要靠两次开口才判 none。
        if (makeSaid !== null && injected.length > 0) {
          const words = makeSaid(injected)
          const hasMarker = /\[判定\s*[=＝]/u.test(words)
          if (!hasMarker || answerEach || !said) {
            if (hasMarker) said = true
            await say(words, { turn: 1 })(session, ctx, step)
          }
        }
      } else if (action === 'hold') {
        // 空步：不发任何事件，给 pre-step 一个位置。
      } else if (action === 'same') {
        // 反复改**同一个**文件：这是 A（同文件累计改）与 C（盲改）同时存在的现场，
        // 也是「同一 turn 两条注入」最真实的来源 —— 两个信号在同一步各开一次口。
        await ctx.emitWaterfall('fs/write-intent', 'C:/work/src/x.js', { agent }, () => ({ ok: true }))
      } else if (action === 'murmur') {
        // 不带标记的一句「继续干活」。用来造「模型只说了一句话，之后又说了几句
        // 无关的」——被取代的那条注入不该因为后面这些闲话而落成 none。
        await say('继续改下一处。', { turn: 1 })(session, ctx, step)
      } else {
        await ctx.emitWaterfall('fs/write-intent', `C:/work/src/${action}.js`, { agent }, () => ({ ok: true }))
      }
    }
    // 等日志「不再增长」而不是「出现第一行 self」。
    //
    // 原来的写法一看到 self 行就 break，而后面几步还会再落行 —— 断言读到的是快照，
    // 于是「旧行为会多落一行」这种缺陷被快照掩盖：把代码改回旧的，测试照样全绿
    // （实测踩过）。判据必须等写盘静止，才看得见多出来的那一行。
    let text = ''
    let stable = 0
    let last = -1
    for (let wait = 0; wait < 60; wait += 1) {
      text = existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''
      if (text.length === last) stable += 1
      else stable = 0
      last = text.length
      if (stable >= 4 && wait >= 4) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    await ctx.emitPlain('session/event', session, { type: 'turn/end', data: { turn: 1 } })
    try { unlinkSync(logFile) } catch {}
    const lines = text.match(/^.* self .*$/gm) ?? []
    return { injected, injectedCount, lines, text }
  }

  const carrier = await runSelf(() => '我在看。', 'carrier')
  check(
    '自述：注入文本里带上「这条提醒说对了没有」的要求',
    carrier.injected.includes('这条提醒说对了没有') && carrier.injected.includes('[判定=误报]'),
    carrier.injected.slice(0, 80)
  )

  const falseReport = await runSelf(
    () => '我已经跑过 node test/panel.mjs，155 条全绿，扫描没看见。\n[判定=误报]',
    'false'
  )
  check(
    '自述：模型回「误报」→ self 行落盘且 verdict=false',
    falseReport.lines.length === 1 && / verdict=false /.test(falseReport.lines[0]),
    falseReport.lines[0] ? falseReport.lines[0].slice(0, 120) : '(no self line)'
  )
  check(
    '自述：note 取的是标记上一行那句理由（不是空串）',
    / note=".*155 条全绿.*"/.test(falseReport.lines[0] ?? ''),
    falseReport.lines[0] ? falseReport.lines[0].slice(-90) : '(none)'
  )

  const silent = await runSelf(() => '继续干活，不看提醒。', 'silent')
  check(
    '自述：模型没回标记 → 记 none（沉默是信号，不是「属实」）',
    silent.lines.length === 1 && / verdict=none /.test(silent.lines[0]),
    silent.lines[0] ? silent.lines[0].slice(0, 120) : '(no self line)'
  )

  // 一个 turn 两条注入、模型只回一句：必须只落一行。
  // 造法：盲改三次让 C 开口 → 一次测量恢复武装 → 再盲改三次让 C 再开口。
  // 计划里只有最后一个 'say' 之前的那次注入会被认领（selfOwner 取最晚的一条）。
  const twoInj = await runSelf(() => '这条提醒属实。\n[判定=属实]', 'two', {
    plan: ['w1', 'w2', 'w3', 'say', 'measure', 'w4', 'w5', 'w6', 'say']
  })
  check(
    '自述：同一 turn 注入两条但只回一句 → 只落一行（不把一句回答记成两次判定）',
    twoInj.injectedCount >= 2 && twoInj.lines.length === 1,
    `注入 ${twoInj.injectedCount} 条 · self 行 ${twoInj.lines.length} 条`
  )

  // 被取代的那条**不许**继任 owner。
  //
  // 现场：同一 turn 两条注入 → 模型回了一句（属于后一条）→ 之后又说了几句不带标记的
  // 闲话。若每条 assistant/message 都重算 owner，先被取代的那条会捡起闲话当自己的
  // 回答，两次之后落一行 `verdict=none` —— 那条注入从没被给过机会，却被记成
  // 「模型跳过了要求」，误报率的分母与分子同时被污染。
  // 断言：闲话不产生第二行 self；先那条留 undefined（既不冒充没自述，也不冒充属实）。
  // 现场复刻：w1..w3 → 注入#1；一句不带标记的闲话（tries=1）；measure 重新武装；
  // w4..w6 → 注入#2；带标记的一句（属于#2）；再来几句闲话。
  // 旧行为：owner 判完后候选只剩 #1，两句话就给它落 none。
  // 计划来自真机复现（/tmp/dbg4）：反复改同一个文件让 A 与 C 各开一次口。
  //   1-3 同文件盲改 → C 在第 3 步开口（注入#1）
  //   4   一句不带标记的闲话 → 注入#1 的 tries=1
  //   5   再改一次
  //   6   第 4 次改同文件 → A 开口（注入#2），同一步模型回了标记 → 属于 #2
  //   7-8 又两句闲话 → 旧行为在这里给 #1 落 none
  const superseded = await runSelf(() => '这条提醒属实。\n[判定=属实]', 'superseded', {
    plan: ['same', 'same', 'same', 'murmur', 'same', 'say', 'murmur', 'murmur']
  })
  check(
    '自述：被取代的注入不继任 owner（闲话不许给它落 none）',
    superseded.lines.length === 1,
    `self 行 ${superseded.lines.length} 条 · ${superseded.lines.map((l) => (l.match(/verdict=\w+/) ?? [''])[0]).join(',')}`
  )

  // 反向：**顺序作答**必须两条都落。
  //
  // 修「被取代的不许继任」时最省事的写法是「本 turn 有一条判完就整 turn 收口」，
  // 那会把这条现场一起误杀：两批改动各自被回答，按 turn 收口会让后一条永远拿不到。
  // 所以判据只能是「被取代」（投递时打标），不能是「本 turn 已经判过」。
  //
  // A/C 合一后同一个 turn 里要有第二条注入，中间**必须**有一次验证把额度重置：
  // 两个额度变一个槽位，继续写同一批改动只是同一句话的续集。
  const sequential = await runSelf(() => '这条提醒属实。\n[判定=属实]', 'sequential', {
    plan: ['w1', 'w2', 'say', 'measure', 's1', 's2', 'say'],
    answerEach: true
  })
  check(
    '自述：顺序作答（两条各自被回答）→ 两条都落行',
    sequential.injectedCount >= 2 && sequential.lines.length === 2,
    `注入 ${sequential.injectedCount} 条 · self 行 ${sequential.lines.length} 条`
  )
}

// ── 84. F4：投递账本、候选独立评估、M 的转向口径
//
// fired 过去兼任两件事：「这个信号真的说过」与「这个信号已被别的信号代表」。
// 结果 A/B 一开口就把 C 的额度记满，P 一开口就把 F 的额度记满，F 再顺手把 B 记满。
// 那些信号从未到达模型，却再也不能开口。下面用真实剧本证明被压的信号之后仍能投递。
// 结果先到模型，账本后更新：M 与普通路径都必须是 await deliver → markDelivered。
{
  const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  const mBranch = src.slice(src.indexOf('// ── M：元闸门'), src.indexOf('// quiet：用户说了'))
  const normalTail = src.slice(src.indexOf('const next = await deliver(session, { turn, step, decision, s, text, tag, inj, extra: \'\' })'))
  check(
    'F4·投递顺序：M 成功返回后才 markDelivered（不提前扣唯一额度）',
    /const next = await deliver\([\s\S]*?\)\s*\/\/[^\n]*\n\s*markDelivered\(s, \[\{ kind: 'M' \}\]\)\s*\n\s*s\.metaFiredThisTurn = true/.test(mBranch),
    'lib/index.js M branch'
  )
  check(
    'F4·投递顺序：普通信号 await deliver 返回后才 markDelivered/预算/commitSeen',
    /const next = await deliver\([\s\S]*?\n\s*markDelivered\(s, deliverable\)[\s\S]*?s\.injectionsThisTurn = seq[\s\S]*?commitSeen\(session\.id, deliverable\)\s*\n\s*return next/.test(normalTail) &&
      !normalTail.slice(0, normalTail.indexOf('markDelivered(s, deliverable)')).includes('s.fired['),
    'lib/index.js normal tail'
  )
}

// 纯矩阵：赢家顺序、让位对象、同现场与更具体两套规则互不串线。
{
  const A = { kind: 'A', n: 3, detail: '（a.js）' }
  const B = { kind: 'B', n: 2, detail: '报错：boom' }
  const C = { kind: 'C', n: 4 }
  const F = { kind: 'F', n: 3, m: 4, detail: '报错：x' }
  const P = { kind: 'P', n: 3 }
  const O = { kind: 'O', n: 3, series: { announced: false } }
  const kinds = (list) => list.map((item) => item.kind).join('+') || '∅'
  const matrix = [
    { name: '空输入', input: [], want: '∅', defer: '∅' },
    { name: 'A 单独', input: [A], want: 'A', defer: '∅' },
    { name: 'B 单独', input: [B], want: 'B', defer: '∅' },
    { name: 'C 单独', input: [C], want: 'C', defer: '∅' },
    { name: 'F 单独', input: [F], want: 'F', defer: '∅' },
    { name: 'P 单独', input: [P], want: 'P', defer: '∅' },
    { name: 'O 独立', input: [O], want: 'O', defer: '∅' },
    { name: 'A+B，A/C 同槽只说集中的那句', input: [A, B, C], want: 'A+B', defer: '∅' },
    { name: 'A+C 同时给，一个槽位只留 A', input: [C, A], want: 'A', defer: '∅' },
    { name: 'B+C：合一后 C 不再让 B（说的不是同一件事）', input: [B, C], want: 'C+B', defer: '∅' },
    { name: 'F+B，F 压更弱的 B', input: [F, B], want: 'F', defer: 'B<F:more-specific' },
    { name: 'P+B，P 压更弱的 B', input: [B, P], want: 'P', defer: 'B<P:more-specific' },
    { name: 'P+F，P 只在本步压 F', input: [F, P], want: 'P', defer: 'F<P:patch-chain' },
    { name: 'F+C（无 A/B 候选），两件事都送（C 保持原顺序在前）', input: [C, F], want: 'C+F', defer: '∅' },
    { name: 'P+F+C（无 A/B），C 不因 P/F 让位', input: [C, P, F], want: 'C+P', defer: 'F<P:patch-chain' },
    { name: 'F+B+C：B 让 F（更具体），C 仍送', input: [C, B, F], want: 'C+F', defer: 'B<F:more-specific' },
    { name: 'A+F，各管各的现场都送', input: [A, F], want: 'A+F', defer: '∅' },
    { name: '全候选：A+P+O 送，B/C/F 各按规则让位', input: [C, B, A, F, P, O], want: 'A+P+O', defer: 'F<P:patch-chain,B<P:more-specific' },
    { name: 'P+F+B+C，只有 P 是普通赢家（C 作为 A/C 槽照送）', input: [C, B, F, P], want: 'C+P', defer: 'F<P:patch-chain,B<P:more-specific' },
    { name: '同 kind 重复只取第一项', input: [{ ...A, n: 3 }, { ...A, n: 99 }], want: 'A', defer: '∅' }
  ]
  for (const row of matrix) {
    const before = JSON.stringify(row.input)
    const frozen = row.input.map((item) => Object.freeze(item))
    const result = arbitrateSignals(Object.freeze(frozen))
    const gotDefer = result.deferred.map((item) => `${item.signal.kind}<${item.by}:${item.reason}`).join(',') || '∅'
    check(
      `F4·仲裁矩阵：${row.name}`,
      kinds(result.signals) === row.want && gotDefer === row.defer && JSON.stringify(row.input) === before,
      `signals=${kinds(result.signals)} deferred=${gotDefer}`
    )
  }
}

// 账本只记赢家：被压者零增量，O 只改 series，重复标记幂等。
{
  const series = { flips: 3, announced: false }
  const A = { kind: 'A', n: 3 }
  const B = { kind: 'B', n: 2 }
  const C = { kind: 'C', n: 4 }
  const F = { kind: 'F', n: 3, m: 4 }
  const P = { kind: 'P', n: 3 }
  const O = { kind: 'O', n: 3, series }
  const s = { fired: { AC: 0, B: 0, F: 0, P: 0, M: 0 } }
  const result = arbitrateSignals([A, B, C, F, P, O])
  const kinds = (list) => list.map((item) => item.kind).join('+') || '∅'
  check('F4·账本前提：全候选只送 A+P+O（B/C/F 是 deferred；C 与 A 同槽不进候选）', kinds(result.signals) === 'A+P+O' && result.deferred.length === 2, `${kinds(result.signals)} deferred=${result.deferred.length}`)
  markDelivered(s, result.signals)
  check(
    'F4·账本：只给真正送达的 A/P 加 fired，不提前记 B/C/F',
    s.fired.AC === 1 && s.fired.P === 1 && s.fired.B === 0 && s.fired.F === 0 && s.fired.M === 0,
    JSON.stringify(s.fired)
  )
  check('F4·账本：O 不进 fired，送达才把这条 series.announced 置 true', !('O' in s.fired) && series.announced === true, JSON.stringify(s.fired))
  markDelivered(s, [{ kind: 'O', series }])
  check('F4·账本：O 再记一次不改 fired、announced 保持 true', s.fired.AC === 1 && s.fired.P === 1 && !('O' in s.fired) && series.announced === true, JSON.stringify(s.fired))
  markDelivered(s, [{ kind: 'M' }])
  check('F4·账本：M 走同一条 markDelivered 累加，只加 M 自己', s.fired.M === 1 && s.fired.AC === 1, JSON.stringify(s.fired))
  check('F4·账本：函数返回信号与候选是同一批对象引用（不复制、不改写）', result.signals.includes(A) && result.signals.includes(P) && result.signals.includes(O), 'identity')
}

{
  // 84a. A/C 合一：同一笔账只有一个额度。A 开口之后继续写同一批改动，不换话术再说一遍；
  // 只有一次成功验证（清账 + 重新武装）之后的新一批盲改，才配再开口一次。
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 3, noVerifyWrites: 3 })
  const agent = { session: makeSession() }
  const file = 'C:/work/src/a.js'
  const steps = [
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)], // 第 4 步 pre-step 投递 A；随后再写一次仍是同一批改动
    [(s, c) => measure('ac1')(s, c)], // 成功验证：清账并重新武装 AC
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)], // 第 9 步 pre-step：验证后的新一批盲改再次过线
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const a = has(injected, '同一个文件累计改了')
  check(
    'F4·A→C：A 投递后同一批改动不换话术重复（一个额度）',
    injected.length === 2 && injected[0]?.step === 4 && injected[1]?.step === 9,
    `injections=${injections(injected)}`
  )
  check(
    'F4·A→C：两条都是「同一个文件」口径，验证之后重新武装、同一批内不连发',
    Boolean(a) && a.step === 4 &&
      injected[1].texts.some((t) => t.includes('同一个文件累计改了')) &&
      !injected[0].texts.some((t) => t.includes('自上次测量以来已经变更了')),
    injected.map((entry) => `step${entry.step}`).join(',')
  )
}

{
  // 84b. P 与 F 同时命中、B 也够阈值：先投 P；F 与 B 没有被记成「说过」。
  // 之后每一步各有一个新写入提供新事实，F 与 B 按顺序各自开口，三条共用一个 turn。
  const ctx = makeCtx()
  apply(ctx, { logFile: '', repeatEditThreshold: 20, noVerifyWrites: 20 })
  const agent = { session: makeSession() }
  const file = 'C:/work/src/a.js'
  const red = (n) => `AssertionError: case-${n} failed\n    at C:/work/test/a.test.mjs:4:9\n[exit code: 1]`
  const at = (msg) => `${msg}\n    at parse (file:///C:/work/src/a.mjs:12:29)`
  const steps = [
    // 第 1 步先建失败基线（chain=0），之后三步各完成一轮「改 → 换错仍失败」到 chain=3。
    [
      (s, c) => edit(file)(s, c),
      (s, c) => runFail('pf0', red('zero'))(s, c),
      (s, c) => fail('pf-err-a', at('TypeError: alpha is not a function'))(s, c)
    ],
    [
      (s, c) => edit(file)(s, c),
      (s, c) => runFail('pf1', red('one'))(s, c),
      (s, c) => fail('pf-err-b', at('RangeError: beta out of bounds'))(s, c)
    ],
    [
      (s, c) => edit(file)(s, c),
      (s, c) => runFail('pf2', red('two'))(s, c),
      (s, c) => fail('pf-err-c', at('SyntaxError: gamma unexpected token'))(s, c)
    ],
    [
      (s, c) => edit(file)(s, c),
      (s, c) => runFail('pf3', red('three'))(s, c),
      (s, c) => fail('pf-err-d', at('TypeError: alpha is not a function'))(s, c)
    ],
    [(s, c) => edit(file)(s, c)], // 第 5 步 pre-step：P；这次写入是下一轮的新事实
    [(s, c) => edit(file)(s, c)], // 第 6 步 pre-step：F 仍在；这次写入是再下一轮的新事实
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const p = has(injected, '轮「验证失败')
  const f = has(injected, '种不同报错')
  const b = has(injected, '同一个操作重复报错')
  check(
    'F4·P→F→B：P 压 F/B 只压本次，不扣它们的投递额度',
    injected.length === 3 && p?.step === 5 && f?.step === 6 && b?.step === 7,
    `injections=${injections(injected)} P=${p?.step ?? '-'} F=${f?.step ?? '-'} B=${b?.step ?? '-'}`
  )
  check(
    'F4·P→F→B：同一步只发更具体的那条（P 不夹带 F/B，F 不夹带 B）',
    Boolean(p && f && b) &&
      !p.texts.some((t) => t.includes('种不同报错') || t.includes('同一个操作重复报错')) &&
      !f.texts.some((t) => t.includes('轮「验证失败') || t.includes('同一个操作重复报错')) &&
      !b.texts.some((t) => t.includes('轮「验证失败') || t.includes('种不同报错')),
    [p, f, b].map((entry) => entry?.texts[0].slice(0, 28) ?? 'missing').join(' | ')
  )
}

{
  // 84c. 只读现场勘察（含失败的读工具）：A/B 照旧开口，但凑不出 M 的一轮。
  //
  // 旧脚本用 futile=2 断言 M 在第 9 步落 —— 那是旧判据（插件自己的提醒有没有被
  // 搭理）。新判据看行为轨迹：一轮必须是「写入 → 验证仍失败、失败面没缩小」。
  // 这段剧本一次测量都没有，只有改文件与读文件，所以**没有一轮**，M 不该出现。
  // futile 账本本身仍照记（判据见组 81），只是不再驱动 M。
  const ctx = makeCtx()
  apply(ctx, {
    logFile: '',
    repeatEditThreshold: 2,
    noVerifyWrites: 20,
    changedWindow: 1,
    maxInjectsPerTurn: 2,
    metaGate: 'inject'
  })
  const agent = { session: makeSession() }
  const file = 'C:/work/src/a.js'
  const stack = 'TypeError: boom\n    at C:/work/src/a.mjs:7:2'
  const read = (id, name = 'ops_grep') => (s, c, st) => tool(id, name, { args: { query: 'x' }, text: 'ok' })(s, c, st)
  const steps = [
    [(s, c) => edit(file)(s, c)],
    [(s, c) => edit(file)(s, c)],
    [(s, c, st) => fail('mr1', stack, 'ops_read_files')(s, c, st)], // 第 3 步 pre-step：A
    [read('mr-g1', 'ops_grep')],
    [(s, c, st) => fail('mr2', stack, 'ops_read_files')(s, c, st)], // 第 5 步：A 的窗口过期；本身是第 2 次错
    [read('mr-g2', 'ops_glob')], // 第 6 步 pre-step：B
    [read('mr-g3', 'ops_grep')],
    [read('mr-g4', 'ops_glob')], // 第 8 步：B 的窗口过期
    []
  ]
  const injected = await runTurn(ctx, agent, { turn: 1, steps })
  const a = has(injected, '同一个文件累计改了')
  const b = has(injected, '同一个操作重复报错')
  check(
    'F4·M：只读勘察不构成「写入→验证仍失败」的一轮，A/B 之后不落元观察',
    injected.length === 2 && a?.step === 3 && b?.step === 6 && has(injected, '元观察') === void 0,
    `injections=${injections(injected)} A=${a?.step ?? '-'} B=${b?.step ?? '-'}`
  )
}

// ── 29b. F5：会话级随机试验接线。默认关闭零改动；开启后同一会话固定留臂/对照组。
{
  const salt = 'sim-trial-v1'
  const idFor = (wanted) => {
    for (let i = 0; i < 500; i += 1) {
      const id = `trial-${wanted}-${i}`
      if (trialArmFor(id, salt, 50) === wanted) return id
    }
    throw new Error(`no session id mapped to ${wanted}`)
  }
  const treatmentId = idFor('treatment')
  const shadowId = idFor('shadow')
  const logFile = join(tmpdir(), `bd-sim-trial-${process.pid}.log`)
  // 不能只等第一条 execution：编辑调用的执行行更早落盘，此时最后一次验证的结果行
  // 可能还在写队列里，读快了会把「结局还没落盘」误判成「没有结局」（右删失假绿）。
  // 等到 treatment 已记录事件且 shadow 的随访调用已出现，再冻结全文做全部断言。
  const readLog = async (ready) => {
    let text = ''
    for (let wait = 0; wait < 40; wait += 1) {
      text = existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''
      const snapshot = Object.fromEntries(readTrialRecords(text).records.map((record) => [record.session, record]))
      if (ready(snapshot)) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    return text
  }
  try { unlinkSync(logFile) } catch {}
  const ctx = makeCtx()
  apply(ctx, {
    logFile,
    trialShadowPercent: 50,
    trialSalt: salt,
    repeatEditThreshold: 2,
    noVerifyWrites: 20,
    maxInjectsPerTurn: 3
  })
  // treatment 臂：照常投递，A 提醒照旧；随后一次真绿验证才记为结局。
  const tAgent = { session: makeSession({ id: treatmentId }) }
  const tSteps = [
    [(s, c) => edit('C:/work/src/t1.js')(s, c)],
    [(s, c) => edit('C:/work/src/t1.js')(s, c)],
    [(s, c, st) => measure('tr-ok')(s, c, st)]
  ]
  const tInjected = await runTurn(ctx, tAgent, { turn: 1, steps: tSteps })
  // shadow 臂：首次候选即静默；之后第二个 turn 仍静默，且不再写第二条分配。
  const cAgent = { session: makeSession({ id: shadowId }) }
  const cSteps = [
    [(s, c) => edit('C:/work/src/c1.js')(s, c)],
    [(s, c) => edit('C:/work/src/c1.js')(s, c)],
    [(s, c, st) => tool('c-list', 'ops_bash', { args: { command: 'ls -la', description: '看目录' }, text: 'ok' })(s, c, st)]
  ]
  const cInjected1 = await runTurn(ctx, cAgent, { turn: 1, steps: cSteps })
  const cInjected2 = await runTurn(ctx, cAgent, { turn: 2, steps: [[], []] })
  const text = await readLog(
    (snapshot) => snapshot[treatmentId]?.eventTime === 1 && snapshot[shadowId]?.calls === 1
  )
  // 日志名沿用本用例临时文件；等待条件只认可回读的结局，不靠固定 sleep。
  const lines = text.split('\n')
  const trialLines = lines.filter((line) => line.includes(' trial '))
  const firstInject = lines.find((line) => line.includes(' inject ') && line.includes(`session=${treatmentId} `))
  const firstTrial = lines.find((line) => line.includes(' trial ') && line.includes(`session=${treatmentId} `))
  const shadowTrial = lines.find((line) => line.includes(' trial ') && line.includes(`session=${shadowId} `))
  const parsed = readTrialRecords(text)
  const byId = Object.fromEntries(parsed.records.map((record) => [record.session, record]))
  check(
    'F5·试验：treatment 照常得到 A，且 trial 行先于 inject 落盘',
    Boolean(has(tInjected, '同一个文件')) &&
      Boolean(firstTrial && firstInject && lines.indexOf(firstTrial) < lines.indexOf(firstInject)) &&
      / arm=treatment /.test(firstTrial) && / candidate=A\b/.test(firstTrial),
    `injected=${injections(tInjected)} trial=${firstTrial?.split(' trial ')[1]?.slice(0, 120) ?? 'missing'}`
  )
  check(
    'F5·试验：shadow 整段静默（首个候选与后续 turn 都不投递）',
    cInjected1.length === 0 && cInjected2.length === 0 &&
      !new RegExp(` inject session=${shadowId} `).test(text),
    `injections=${injections(cInjected1)} / ${injections(cInjected2)}`
  )
  check(
    'F5·试验：每会话只分配一次，shadow 保留在对照臂',
    trialLines.length === 2 &&
      parsed.malformed === 0 && parsed.records.length === 2 &&
      byId[treatmentId]?.arm === 'treatment' && byId[shadowId]?.arm === 'shadow' &&
      / arm=shadow /.test(shadowTrial) && / candidate=A\b/.test(shadowTrial),
    `trial 行=${trialLines.length} arms=${parsed.records.map((r) => `${r.arm}`).join(',')}`
  )
  check(
    'F5·试验：日志里的结局能回读——treatment 首次可信绿计事件，未绿的 shadow 作删失',
    byId[treatmentId]?.eventTime === 1 && byId[treatmentId]?.calls === 1 &&
      byId[shadowId]?.eventTime === null && byId[shadowId]?.calls === 1,
    `treatment=${JSON.stringify(byId[treatmentId] && { t: byId[treatmentId].eventTime, n: byId[treatmentId].calls })} shadow=${JSON.stringify(byId[shadowId] && { t: byId[shadowId].eventTime, n: byId[shadowId].calls })}`
  )

  // 默认关闭：不分配、不写 trial 行，提醒保持原行为。
  const offLog = join(tmpdir(), `bd-sim-trial-off-${process.pid}.log`)
  try { unlinkSync(offLog) } catch {}
  const offCtx = makeCtx()
  apply(offCtx, { logFile: offLog, trialShadowPercent: 0, repeatEditThreshold: 2, noVerifyWrites: 20 })
  const offAgent = { session: makeSession({ id: shadowId }) }
  const offInjected = await runTurn(offCtx, offAgent, {
    turn: 1,
    steps: [[(s, c) => edit('C:/work/src/o1.js')(s, c)], [(s, c) => edit('C:/work/src/o1.js')(s, c)], []]
  })
  const offText = existsSync(offLog) ? readFileSync(offLog, 'utf8') : ''
  check(
    'F5·试验：默认 trialShadowPercent=0 不写 trial、不改变提醒',
    Boolean(has(offInjected, '同一个文件')) && !/ trial session=/.test(offText) && / inject session=/.test(offText),
    `injections=${injections(offInjected)} trialLines=${(offText.match(/ trial session=/g) ?? []).length}`
  )
  try { unlinkSync(logFile) } catch {}
  try { unlinkSync(offLog) } catch {}
}

// ── 86. SIG-2：报错正文里没有路径时，目标回落到调用参数
//
// `old_string was not found in file`、`npm ERR! code ELIFECYCLE` 这类文案里没有文件路径，
// 只靠正文抽目标 → familyKey 恒为空 → 错误族永远建不起来，F 退化成 B 的复读
// （真机上 F 只响过一次，还是凑出来的）。参数里那次操作打在哪个文件上是确定的，
// 所以收集端必须在正文抽不出时回落读 args.path。
//
// 两条一起看才算数：带了 args.path 要能成族，**不带也不能塌成一族** —— 后者是组 45
// 的反例（四个无关项目），沉默是安全方向。
{
  const run = async (withPath) => {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', repeatEditThreshold: 20, noVerifyWrites: 20 })
    const agent = { session: makeSession() }
    // 四条都必须是**正文里没有路径**的文案：只要有一条能从正文抽出路径，它就会自成
    // 另一族，把本族的指纹数摊薄到家族门限以下（F 需要 ≥3 种不同指纹）。
    const texts = [
      'old_string was not found in file',
      'npm ERR! code ELIFECYCLE',
      'ENOSPC: no space left on device',
      'old_string was not found in file'
    ]
    const steps = texts.map((text, i) => [
      (s, c, st) =>
        tool(`sig2-${i}`, 'ops_edit_files', {
          args: withPath ? { path: 'C:/work/src/sig2.ts' } : {},
          text,
          isError: true
        })(s, c, st)
    ])
    steps.push([])
    return await runTurn(ctx, agent, { turn: 1, steps })
  }
  const withPath = await run(true)
  const bare = await run(false)
  check(
    'SIG-2：正文无路径、args.path 有值 → 同一目标的 3 种报错成族，F 开口',
    has(withPath, '种不同报错') !== void 0,
    'signals=' + injections(withPath)
  )
  check(
    'SIG-2 反例：连参数也没有目标时不得塌进同一族',
    has(bare, '种不同报错') === void 0,
    'signals=' + injections(bare)
  )
}

// ── 88. 外部深评 P0 回归：假绿洗白 / 范围绕过 / opaque 断链 / QUIET 误静音
{
  const p0Cfg = { measureCommands: DEFAULT_MEASURE_COMMANDS }

  // 88a P0-2：ruff --show-files / --show-settings 只列文件或打印配置就退出，不执行 lint。
  const ruffPurePrints = ['ruff check --show-files', 'ruff check --show-files .', 'ruff check --show-settings .']
  const ruffBad = ruffPurePrints.filter((cmd) => measureVerdict('ops_bash', { command: cmd }, p0Cfg).verifies === true)
  const ruffReal = measureVerdict('ops_bash', { command: 'ruff check .' }, p0Cfg)
  check(
    'P0 Ruff：--show-files / --show-settings 不算验证，普通 ruff check . 仍是高置信验证',
    ruffBad.length === 0 && ruffReal.verifies === true,
    `误判为验证=${ruffBad.join(', ') || '无'}；ruff check . verifies=${ruffReal.verifies}`
  )

  // 88b P0-2：script_path 白名单同样要过范围/遮蔽检查，`npm test || true` 会吞掉失败退出码。
  const scriptMasked = measureVerdict('ops_bash', { script_path: 'npm test || true' }, p0Cfg)
  const scriptPlain = measureVerdict('ops_bash', { script_path: 'npm test' }, p0Cfg)
  check(
    'P0 script-whitelist：script_path 带 || true 降级不验证，纯 npm test 仍命中 script-whitelist',
    scriptMasked.verifies === false && scriptPlain.rule === 'script-whitelist' && scriptPlain.verifies === true,
    `masked verifies=${scriptMasked.verifies} rule=${scriptMasked.rule}；plain=${scriptPlain.rule}`
  )

  // 88c P0-1：正文回显的 `exit status: 0` 不能压过尾部真实失败；mocha `2 failing` 尾行不能被聚合跳过。
  {
    const dir = mkdtempSync(join(tmpdir(), 'bd-p0-fakegreen-'))
    const logFile = join(dir, 'dbg.log')
    try {
      const ctx = makeCtx()
      apply(ctx, { logFile, panel: false, watchWorkspace: false, noVerifyWrites: 4 })
      const agent = { session: makeSession({ id: 's-p0-fakegreen' }) }
      await runTurn(ctx, agent, {
        turn: 1,
        steps: [
          [edit('C:/work/src/p0-a.js')],
          [edit('C:/work/src/p0-b.js')],
          [edit('C:/work/src/p0-c.js')],
          [edit('C:/work/src/p0-d.js')],
          [
            tool('fg-echo', 'ops_bash', {
              args: { command: 'npm test' },
              text: 'child exit status: 0\nFAIL test/a.test.js\nAssertionError: real failure\n2 failing'
            }),
            tool('fg-mocha', 'ops_bash', {
              args: { command: 'npm test' },
              text: '  1 passing (3ms)\n  2 failing'
            }),
            tool('fg-bracket', 'ops_bash', {
              args: { command: 'npm test' },
              text: '2 failing\n全部历史输出里打印过旧失败\n[exit code: 0]'
            }),
            tool('fg-green', 'ops_bash', {
              args: { command: 'npm test' },
              text: 'PASS test/a.test.js\nTests: 3 passed, 3 total\n[exit code: 0]'
            })
          ]
        ]
      })
      let logText = ''
      for (let wait = 0; wait < 40; wait += 1) {
        logText = existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''
        if (['fg-echo', 'fg-mocha', 'fg-bracket', 'fg-green'].every((id) => logText.split('\n').some((line) => line.includes(' measure ') && line.includes(`callId=${id} `)))) break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      const measureLine = (id) => logText.split('\n').find((line) => line.includes(`measure `) && line.includes(`callId=${id} `)) ?? ''
      const okOf = (id) => (/\bok=(true|false)\b/.exec(measureLine(id))?.[1] ?? 'missing')
      check(
        'P0 假绿：正文回显 exit status 0 + 尾部断言失败/failing，measure 结算 ok=false',
        okOf('fg-echo') === 'false',
        `line=${measureLine('fg-echo')}`
      )
      check(
        'P0 假绿：无退出码、尾部仅 mocha「2 failing」汇总行，measure 结算 ok=false',
        okOf('fg-mocha') === 'false',
        `line=${measureLine('fg-mocha')}`
      )
      check(
        'P0 退出码优先级对照：方括号 [exit code: 0] 仍压过正文回显的旧 2 failing，ok=true',
        okOf('fg-bracket') === 'true',
        `line=${measureLine('fg-bracket')}`
      )
      check(
        'P0 真绿对照：正常 PASS + [exit code: 0] 仍 ok=true',
        okOf('fg-green') === 'true',
        `line=${measureLine('fg-green')}`
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 88d P0-3：`npm ERR!` 是失败但解析不出条目身份 → FAILSET_OPAQUE，P/M 账本保持不动。
  {
    const npmErr = 'npm ERR! code ELIFECYCLE\nnpm ERR! errno 1'
    const f = failureSetOf(npmErr)
    check(
      'P0 npm ERR!：failureSetOf 返回 FAILSET_OPAQUE 空集合，不是普通空集',
      isOpaqueFailSet(f) && f.size === 0,
      `size=${f.size} opaque=${isOpaqueFailSet(f)}`
    )

    const s = settlerState()
    const runSettle = (text, writeSeq, atStep) => {
      s.writeSeq = writeSeq
      return settler(s, {
        tool: 'ops_bash',
        args: { command: 'npm test' },
        ok: false,
        exit: 1,
        verifies: true,
        obtains: true,
        atStep,
        text,
        cwd: 'C:/work'
      })
    }
    runSettle('src/a.ts(12,9): error TS2322: Type x is not assignable.\n[exit code: 1]', 1, 1)
    runSettle('src/a.ts(12,9): error TS2304: Cannot find name foo.\n[exit code: 1]', 2, 3)
    const before = {
      repairChain: s.repairChain,
      lastSize: s.lastFailSet.size,
      mRounds: [...s.measureSeries.values()][0]?.mRounds
    }
    runSettle(npmErr, 3, 5)
    const seriesAfter = [...s.measureSeries.values()][0]
    check(
      'P0 断链：补丁链中途夹一次 npm ERR!（opaque），P repairChain / lastFailSet 与 M mRounds 均保持原状',
      before.repairChain === 1 && before.mRounds === 1 &&
        s.repairChain === before.repairChain &&
        s.lastFailSet.size === before.lastSize &&
        seriesAfter?.mRounds === before.mRounds,
      `before=${JSON.stringify(before)} after=${JSON.stringify({ repairChain: s.repairChain, lastSize: s.lastFailSet.size, mRounds: seriesAfter?.mRounds })}`
    )
  }

  // 88e P0-5：QUIET_PATTERN 不能把「分别搜索」里的子串「别搜」当祈使句静音。
  {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', panel: false, watchWorkspace: false, repeatEditThreshold: 3, noVerifyWrites: 3 })
    const agent = { session: makeSession({ id: 's-p0-quiet-fenbie' }) }
    const injected = await runTurn(ctx, agent, {
      turn: 1,
      steps: [
        [edit('C:/work/src/q.js')],
        [edit('C:/work/src/q.js')],
        [edit('C:/work/src/q.js')],
        [edit('C:/work/src/q.js')],
        []
      ],
      quietText: '请分别搜索这几个模块的实现'
    })
    check(
      'P0 QUIET：「请分别搜索这几个模块的实现」照常开口，不被「别搜」误静音',
      injected.length > 0,
      `injections=${injected.length}`
    )
  }
}

// ── 89. 外部深评 P1 回归：跨轮重放 / LSP 假振荡 / P 跨回路串链 / M 首轮基线
{
  const quietCfg = { repeatEditThreshold: 20, repeatErrorThreshold: 20, noVerifyWrites: 20 }

  // 89a P1-1：B 在 turn 1 触发后，turn 2/3 零新事件不应因 fired 重置而重放。
  {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', panel: false, watchWorkspace: false, metaGate: 'off', repeatErrorThreshold: 2, repeatEditThreshold: 20, noVerifyWrites: 20 })
    const agent = { session: makeSession({ id: 's-p1-b-replay' }) }
    const red = 'AssertionError: same failure\n    at C:/work/test/a.test.js:3:1\n[exit code: 1]'
    const inj1 = await runTurn(ctx, agent, {
      turn: 1,
      steps: [[runFail('b1', red)], [runFail('b2', red)], []]
    })
    const inj2 = await runTurn(ctx, agent, { turn: 2, steps: [[], []] })
    const inj3 = await runTurn(ctx, agent, { turn: 3, steps: [[], []] })
    check(
      'P1 跨轮 B：turn 1 触发 B 后，turn 2/3 无任何新写入/新失败时不重放',
      has(inj1, '同一个操作重复报错') !== void 0 && inj2.length === 0 && inj3.length === 0,
      `t1=${injections(inj1)} t2=${injections(inj2)} t3=${injections(inj3)}`
    )
  }

  // 89b P1-1：M 在 inject 模式下跨 turn 也不能按同一个 mark 零证据重发。
  {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', panel: false, watchWorkspace: false, ...quietCfg, metaGate: 'inject', metaNoProgressRounds: 2 })
    const agent = { session: makeSession({ id: 's-p1-m-replay' }) }
    const file = 'C:/work/src/m.js'
    const red = 'AssertionError: still failing\n    at C:/work/test/m.test.js:3:1\n[exit code: 1]'
    const inj1 = await runTurn(ctx, agent, {
      turn: 1,
      steps: [
        [runFail('m0', red)],
        [edit(file)], [runFail('m1', red)],
        [edit(file)], [runFail('m2', red)],
        []
      ]
    })
    const inj2 = await runTurn(ctx, agent, { turn: 2, steps: [[], []] })
    const inj3 = await runTurn(ctx, agent, { turn: 3, steps: [[], []] })
    const metas = inj1.filter((e) => e.texts.some((t) => t.includes('元观察')))
    check(
      'P1 跨轮 M：turn 1 已发过一次 M 后，turn 2/3 零新事件不再发同一局面',
      metas.length === 1 && inj2.length === 0 && inj3.length === 0,
      `t1meta=${metas.length} t2=${injections(inj2)} t3=${injections(inj3)}`
    )
  }

  // 89c P1-4：首次观测到的失败是基线（0 轮），不是「无进展第 1 轮」；测试前的无关写入也不该垫高轮数。
  {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', panel: false, watchWorkspace: false, ...quietCfg, metaGate: 'inject' }) // 默认 metaNoProgressRounds=3
    const agent = { session: makeSession({ id: 's-p1-m-baseline' }) }
    const fixFile = 'C:/work/src/fix.js'
    const red = 'AssertionError: cannot reproduce\n    at C:/work/test/fix.test.js:3:1\n[exit code: 1]'
    const injected = await runTurn(ctx, agent, {
      turn: 1,
      steps: [
        [edit('C:/work/src/unrelated.js')], // 测试前已有 writeSeq=1 的无关写入
        [runFail('b0', red)],               // 首次失败（基线）
        [edit(fixFile)], [runFail('b1', red)], // 针对该失败第 1 轮改→测仍失败
        [edit(fixFile)], [runFail('b2', red)], // 第 2 轮
        [],                                  // 第 7 步 pre-step：只改 2 轮，绝不该说「第 3 轮」
        [edit(fixFile)], [runFail('b3', red)], // 第 3 轮无进展（动作在第 9 步执行）
        []                                   // 第 10 步 pre-step：b3 结果落盘后才看得见第 3 轮，这里才报
      ]
    })
    const metas = injected.filter((e) => e.texts.some((t) => t.includes('元观察')))
    const metaEntry = metas[0]
    const metaText = metaEntry?.texts.join('\n') ?? ''
    check(
      'P1 M 首轮基线：首次失败不计轮，改 2 轮不报第 3 轮，真正改满 3 轮才在第 10 步报「第 3 轮」',
      metas.length === 1 && metaEntry.step === 10 && metaText.includes('你已经改到第 3 轮'),
      `metaStep=${metaEntry?.step ?? '-'} text=${metaText.slice(0, 60)} allSteps=${injected.map((e) => e.step).join(',')}`
    )
  }

  // 89d P1-2 / SIG-7：无命令工具按文件级 path 区分 measureKey。
  {
    const kA = measureKey('lsp_diagnostics', { path: 'C:/w/src/a.ts' }, 'C:/w')
    const kB = measureKey('lsp_diagnostics', { path: 'C:/w/src/b.ts' }, 'C:/w')
    const kRel = measureKey('lsp_diagnostics', { path: 'src/a.ts' }, 'C:/w')
    check(
      'P1 measureKey：lsp_diagnostics 对不同文件给不同 key，同文件相对/绝对路径归一到同一 key',
      kA !== kB && kA === kRel,
      `kA=${kA} kB=${kB} kRel=${kRel}`
    )

    const lspRed = (id, file) => tool(id, 'lsp_diagnostics', { args: { path: file }, text: 'src/a.ts(1,5): error TS2322: Type string is not assignable' })
    const lspGreen = (id, file) => tool(id, 'lsp_diagnostics', { args: { path: file }, text: 'No diagnostics found' })

    const runO = async (id, crossFile) => {
      const ctx = makeCtx()
      apply(ctx, { logFile: '', panel: false, watchWorkspace: false, ...quietCfg, oscillationThreshold: 3, maxInjectsPerTurn: 20 })
      const agent = { session: makeSession({ id }) }
      const a = 'C:/work/src/a.ts'
      const b = 'C:/work/src/b.ts'
      const steps = []
      for (let i = 0; i < 4; i += 1) {
        steps.push([edit(a), lspRed('lsp-r' + i, a)])
        steps.push([lspGreen('lsp-g' + i, crossFile ? b : a)])
      }
      steps.push([])
      return await runTurn(ctx, agent, { turn: 1, steps })
    }
    const cross = await runO('s-p1-lsp-cross', true)
    check(
      'P1 LSP 假振荡：a.ts 恒红、b.ts 恒绿交替诊断不得报「同一组验证翻转」',
      has(cross, '翻转了') === void 0,
      `signals=${injections(cross)}`
    )
    const sameFile = await runO('s-p1-lsp-same', false)
    check(
      'P1 LSP 正对照：同一个 a.ts 真红绿交替（中间有修改）仍正常报 O',
      has(sameFile, '翻转了') !== void 0,
      `signals=${injections(sameFile)}`
    )
  }

  // 89e P1-3：P 补丁链只在本验证回路内累计；跨回路绿只清自己的链，不抹别的回路的链。
  {
    const ctx = makeCtx()
    apply(ctx, { logFile: '', panel: false, watchWorkspace: false, ...quietCfg })
    const agent = { session: makeSession({ id: 's-p1-p-cross' }) }
    const cmds = ['npm test', 'npx tsc --noEmit', 'npm run lint', 'npm run typecheck']
    const steps = cmds.map((command, i) => [
      edit(`C:/work/src/file${i}.js`),
      runFail('pc' + i, `AssertionError: independent failure variant ${i}\n[exit code: 1]`, { command })
    ])
    steps.push([])
    const injected = await runTurn(ctx, agent, { turn: 1, steps })
    check(
      'P1 跨回路 P：4 种不同命令各自失败且无文件目标，不得串成一条补丁链报 P',
      has(injected, '轮「验证失败') === void 0,
      `signals=${injections(injected)}`
    )

    const s = settlerState()
    const feed = (command, text, ok, writeSeq) => {
      s.writeSeq = writeSeq
      return settler(s, {
        tool: 'bash', args: { command }, ok, exit: ok ? 0 : 1,
        verifies: true, obtains: true, atStep: writeSeq * 2, text, cwd: 'C:/work'
      })
    }
    feed('npm test', 'AssertionError: variant 1 failed\n[exit code: 1]', false, 1)
    feed('npm test', 'AssertionError: variant 2 failed\n[exit code: 1]', false, 2)
    const beforeGreen = s.repairChain
    feed('npx eslint .', '0 errors, 0 warnings\n[exit code: 0]', true, 3)
    const afterOtherGreen = s.repairChain
    feed('npm test', 'Tests: 2 passed\n[exit code: 0]', true, 4)
    const afterOwnGreen = s.repairChain
    check(
      'P1 P 链归属：npm test 累计 1 轮补丁链（2 次失败）后，eslint 绿不清它，npm test 自己的绿才清',
      beforeGreen === 1 && afterOtherGreen === 1 && afterOwnGreen === 0,
      `before=${beforeGreen} afterOther=${afterOtherGreen} afterOwn=${afterOwnGreen}`
    )
  }
}

// ── 90. ENG-2：多会话并发隔离与 session/disposed 状态释放
{
  const preStepTexts = async (ctx, session, turn, step) => {
    const decision = await ctx.emitWaterfall(
      'agent/pre-step',
      { agent: { session }, turn, step, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
    return decision.messages
      .filter((m) => m.source?.kind === 'dsh-better-debug')
      .map((m) => m.content[0].text)
  }
  const cfgBase = { logFile: '', panel: false, watchWorkspace: false, metaGate: 'off' }

  // 90a 两个会话在同一 ctx 上交替跑：A 的写入账、预算与 fired 都不能串到 B 身上。
  {
    const ctx = makeCtx()
    apply(ctx, { ...cfgBase, repeatEditThreshold: 3, repeatErrorThreshold: 20, noVerifyWrites: 20 })
    const sa = makeSession({ id: 's-iso-a' })
    const sb = makeSession({ id: 's-iso-b' })
    await ctx.emitPlain('session/event', sa, { type: 'turn/start', data: { turn: 1 } })
    await ctx.emitPlain('session/event', sb, { type: 'turn/start', data: { turn: 1 } })
    const pa = 'C:/work/src/iso-a.js'
    const pb = 'C:/work/src/iso-b.js'
    for (let step = 1; step <= 3; step += 1) {
      await edit(pa)(sa, ctx, step)
    }
    const aFirst = await preStepTexts(ctx, sa, 1, 4)
    const bEarly = await preStepTexts(ctx, sb, 1, 4)
    // B 随后写够自己的 3 次，也必须照常开口（A 开口没有消耗掉 B 的 fired / 预算）。
    for (let step = 5; step <= 7; step += 1) {
      await edit(pb)(sb, ctx, step)
    }
    const bLater = await preStepTexts(ctx, sb, 1, 8)
    check(
      'ENG-2 多会话并发：A 的盲改只触发 A；B 不被带着开口，也不丢自己的额度与触发机会',
      aFirst.some((t) => t.includes('同一个文件')) &&
        bEarly.length === 0 &&
        bLater.some((t) => t.includes('同一个文件')),
      `a=${aFirst.length} bEarly=${bEarly.length} bLater=${bLater.length}`
    )
  }

  // 90b session/disposed 必须释放 state（本轮预算随之归零）与 seen（同 id 新会话不谎报「第 2 次」）。
  {
    const ctx = makeCtx()
    apply(ctx, { ...cfgBase, maxInjectsPerTurn: 1, repeatErrorThreshold: 2, repeatEditThreshold: 3, noVerifyWrites: 20 })
    const redA = 'Error: ENOENT open C:/work/da.js:1:1'
    const s1 = makeSession({ id: 's-dispose-budget' })
    await ctx.emitPlain('session/event', s1, { type: 'turn/start', data: { turn: 1 } })
    await fail('d1', redA)(s1, ctx, 1)
    await fail('d2', redA)(s1, ctx, 2)
    const firedOnce = await preStepTexts(ctx, s1, 1, 3)
    await ctx.emitPlain('session/disposed', s1)
    // 不经过 turn/end、沿用原 turn=1：先跑一次 pre-step 让 state 建立 turn 号（若已删则是全新 state），
    // 再喂新错误 —— 旧 state 若没删，injectionsThisTurn=1 会把新 B 拦下。
    await preStepTexts(ctx, s1, 1, 4)
    await fail('d3', redA)(s1, ctx, 5)
    await fail('d4', redA)(s1, ctx, 6)
    const afterDispose = await preStepTexts(ctx, s1, 1, 7)
    check(
      'ENG-2 session/disposed：释放 state（单 turn 预算不残留，同 turn 内可重新触发）',
      firedOnce.some((t) => t.includes('同一个操作重复报错')) &&
        afterDispose.some((t) => t.includes('同一个操作重复报错')),
      `firedOnce=${firedOnce.length} afterDispose=${afterDispose.length}`
    )

    const redB = 'Error: ENOENT open C:/work/seen.js:1:1'
    const s2 = makeSession({ id: 's-dispose-seen' })
    await ctx.emitPlain('session/event', s2, { type: 'turn/start', data: { turn: 1 } })
    await fail('e1', redB)(s2, ctx, 1)
    await fail('e2', redB)(s2, ctx, 2)
    const beforeDispose = await preStepTexts(ctx, s2, 1, 3)
    await ctx.emitPlain('session/disposed', s2)
    const s3 = makeSession({ id: 's-dispose-seen' })
    await ctx.emitPlain('session/event', s3, { type: 'turn/start', data: { turn: 1 } })
    await fail('e3', redB)(s3, ctx, 1)
    await fail('e4', redB)(s3, ctx, 2)
    const freshReminder = await preStepTexts(ctx, s3, 1, 3)
    check(
      'ENG-2 session/disposed：seen 随会话释放，同 id 的新会话首条提醒不标「本会话第 2 次」',
      beforeDispose.some((t) => t.includes('同一个操作重复报错') && !t.includes('本会话第')) &&
        freshReminder.some((t) => t.includes('同一个操作重复报错') && !t.includes('本会话第')),
      `before=${beforeDispose[0]?.slice(-30)} after=${freshReminder[0]?.slice(-30)}`
    )
  }
}

// ── 91. 评审回归：局部测试口径一致、P/F 跨 turn 不重播旧账、重定向目录不泄漏
{
  const toolTurn = (turn, id, toolName, { args = {}, text = '', isError = false } = {}) =>
    async (session, ctx, step) => {
      await ctx.emitPlain('session/event', session, {
        type: 'tool/call',
        data: { turn, step, callId: id, name: toolName, arguments: args }
      })
      await ctx.emitPlain('session/event', session, {
        type: 'tool/result',
        data: {
          turn,
          step,
          message: {
            id: `m-${id}`,
            role: 'tool',
            toolCallId: id,
            isError,
            source: { kind: 'tool', callId: id },
            content: [{ type: 'text', text }]
          }
        }
      })
    }

  // 91a：局部测试（partial-scope）不动防洗白账，但 AC 文案必须如实说「跑过局部测试」。
  {
    const runPartialScenario = async (withPartial) => {
      const ctx = makeCtx()
      apply(ctx, {
        logFile: '', panel: false, watchWorkspace: false,
        repeatEditThreshold: 20, noVerifyWrites: 3
      })
      const agent = { session: makeSession({ id: withPartial ? 's-ac-partial' : 's-ac-nopartial' }) }
      const steps = [
        [edit('C:/work/src/p-a.js'), edit('C:/work/src/p-b.js')],
        withPartial
          ? [toolTurn(1, 'pt-green', 'ops_bash', {
              args: { command: 'pytest tests/a.py' },
              text: '1 passed\n[exit code: 0]'
            })]
          : [edit('C:/work/src/p-d.js')],
        [edit('C:/work/src/p-c.js')],
        []
      ]
      return runTurn(ctx, agent, { turn: 1, steps })
    }
    const partialInj = await runPartialScenario(true)
    const plainInj = await runPartialScenario(false)
    const partialC = has(partialInj, '局部测试')?.texts[0] ?? ''
    const plainC = has(plainInj, '中间没有跑过任何验证')?.texts[0] ?? ''
    check(
      '局部测试后 AC 文案如实说明「跑过局部测试、尚未完整验证」，不再说「没跑过任何验证」',
      partialC.includes('其间跑过 1 次局部测试') &&
        partialC.includes('尚未做完整验证') &&
        !partialC.includes('中间没有跑过任何验证'),
      partialC.slice(0, 90)
    )
    check(
      '对照：完全没跑过测试时 AC 仍说「中间没有跑过任何验证」（变体不污染原模板）',
      plainC.includes('自上次测量以来已经变更了') && plainC.includes('中间没有跑过任何验证'),
      plainC.slice(0, 80)
    )
  }

  // 91b：面板「转向验证」归类与 verifies 口径一致 —— 局部绿测试记 shell 不记 change，完整绿测试记 verify。
  {
    const dir = mkdtempSync(join(tmpdir(), 'bd-partial-cls-'))
    const logFile = join(dir, 'dbg.log')
    try {
      const ctx = makeCtx()
      apply(ctx, {
        logFile, panel: false, watchWorkspace: false,
        repeatEditThreshold: 2, noVerifyWrites: 10, changedWindow: 6
      })
      const session = makeSession({ id: 's-partial-cls' })
      await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
      // 步 1-2：改两次同一文件 → 步 3 pre-step 触发 A（埋 pending）。
      await edit('C:/work/src/a.js')(session, ctx, 1)
      await edit('C:/work/src/a.js')(session, ctx, 2)
      await ctx.emitWaterfall(
        'agent/pre-step',
        { agent: { session }, turn: 1, step: 3, signal: { aborted: false } },
        () => ({ kind: 'enter', messages: [] })
      )
      // 步 3：局部绿测试；步 4：完整绿测试。
      await toolTurn(1, 'cls-partial', 'ops_bash', {
        args: { command: 'pytest tests/a.py' },
        text: '1 passed\n[exit code: 0]'
      })(session, ctx, 3)
      await toolTurn(1, 'cls-full', 'ops_bash', {
        args: { command: 'npm test' },
        text: 'PASS\nTests: 3 passed, 3 total\n[exit code: 0]'
      })(session, ctx, 4)
      await ctx.emitPlain('session/event', session, { type: 'turn/end', data: { turn: 1 } })

      let text = ''
      for (let wait = 0; wait < 40; wait += 1) {
        text = existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''
        if (/change .*class=verify/.test(text) && /first=ops_bash class=shell/.test(text)) break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      const lines = text.split('\n')
      const outcomeLine = lines.find((l) => l.includes(' outcome ') && l.includes('class=')) ?? ''
      check(
        '面板归类：局部绿测试后紧跟完整绿测试时，outcome 首动作归 shell，change 由完整测试（class=verify）触发',
        outcomeLine.includes('class=shell') &&
          /change .*class=verify/.test(text) &&
          !lines.some((l) => l.includes(' change ') && l.includes('steps=1')),
        `outcome=${outcomeLine.slice(-40)} changes=${lines.filter((l) => l.includes(' change ')).length}`
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 91c：P 跨 turn 与「同 turn 无关绿测试清了 fired.P」均不重播旧链；链真的长高后才重报。
  {
    const ctx = makeCtx()
    apply(ctx, {
      logFile: '', panel: false, watchWorkspace: false,
      repeatEditThreshold: 20, noVerifyWrites: 20
    })
    const agent = { session: makeSession({ id: 's-p-replay' }) }
    const file = 'C:/work/src/p.js'
    const red = (n) => `AssertionError: case-${n} failed\n    at C:/work/test/a.test.mjs:4:9\n[exit code: 1]`
    const round = (turn, n, id) => [
      edit(file),
      toolTurn(turn, id, 'ops_bash', {
        args: { command: 'npm test' },
        text: red(n)
      })
    ]
    const first = await runTurn(ctx, agent, {
      turn: 1,
      steps: [
        round(1, 'zero', 'rp0'),
        round(1, 'one', 'rp1'),
        round(1, 'two', 'rp2'),
        round(1, 'three', 'rp3'),
        // 第 5 步 pre-step 发 P（chain=3）；步内跑无关回路 eslint 全绿：清 fired.P 但不清 npm test 链。
        [toolTurn(1, 'rp-eslint', 'ops_bash', {
          args: { command: 'npx eslint .' },
          text: '0 errors, 0 warnings\n[exit code: 0]'
        })],
        []
      ]
    })
    const second = await runTurn(ctx, agent, {
      turn: 2,
      steps: [
        [edit(file)], // 仅普通写入、无新测试：旧逻辑会在这里重播 chain=3 的 P
        round(2, 'four', 'rp4'), // 真正再长一轮换错失败 → chain=4 > 已报基线 3
        [] // 第 3 步 pre-step 看到 chain=4 → 允许重报
      ]
    })
    const turn2P = second.filter((entry) => entry.texts.some((t) => t.includes('轮「验证失败')))
    check(
      'P 不重播：turn 1 已报 chain=3 后，跨 turn 纯写入与无关 eslint 绿测试都不重发 P；链长到 4 才重报',
      has(first, '已经连续 3 轮') !== void 0 &&
        turn2P.length === 1 &&
        turn2P[0].step === 3 &&
        turn2P[0].texts.some((t) => t.includes('已经连续 4 轮')),
      `first=${injections(first)} turn2=${injections(second)} steps=${turn2P.map((e) => e.step).join(',')}`
    )
  }

  // 91d：F 跨 turn 不拿旧指纹重报；族内真的长出新指纹后可以重报。
  {
    const ctx = makeCtx()
    apply(ctx, {
      logFile: '', panel: false, watchWorkspace: false,
      repeatEditThreshold: 20, noVerifyWrites: 20
    })
    const agent = { session: makeSession({ id: 's-f-replay' }) }
    const atA = (msg) => `${msg}\n    at parse (file:///C:/work/src/a.mjs:12:29)`
    const atB = (msg) => `${msg}\n    at parse (file:///C:/work/src/b.mjs:12:29)`
    const first = await runTurn(ctx, agent, {
      turn: 1,
      steps: [
        [fail('fa-1', atA('TypeError: alpha is not a function'))],
        [fail('fa-2', atA('RangeError: beta out of bounds'))],
        [fail('fa-3', atA('SyntaxError: gamma unexpected token'))],
        [fail('fa-4', atA('ReferenceError: delta is not defined'))],
        []
      ]
    })
    const second = await runTurn(ctx, agent, {
      turn: 2,
      steps: [
        // 另一个文件报 1 个新错：推进 errorSeq 打开幂等闸，但 a.mjs 族的指纹数没变。
        [fail('fb-1', atB('TypeError: unrelated epsilon failure'))],
        [],
        // a.mjs 族真的长出第 5 种指纹 → 允许再次开口。
        [fail('fa-5', atA('URIError: zeta malformed uri'))],
        []
      ]
    })
    check(
      'F 不重播：turn 1 报过 4 种指纹后，turn 2 别处来新错不重报旧族；同族长到 5 种可再报',
      has(first, '种不同报错') !== void 0 &&
        has(second, '种不同报错') !== void 0 &&
        second.filter((entry) => entry.texts.some((t) => t.includes('种不同报错'))).length === 1 &&
        has(second, '5 种不同报错') !== void 0 &&
        !second.some((entry) => entry.step <= 2 && entry.texts.some((t) => t.includes('种不同报错'))),
      `first=${injections(first)} second=${injections(second)}`
    )
  }

  // 91e：measureDirs 不把重定向目标目录当测量范围；settler 兼容老调用方只传 measure。
  {
    const dirs = measureDirs({ command: 'npm test > C:/other/out.log' }, 'C:/work')
    check(
      'measureDirs：重定向输出文件目录不泄漏为测量管辖范围',
      dirs.size === 1 && samePath([...dirs][0] ?? '', 'C:/work'),
      [...dirs].join(',')
    )
    const settler = createMeasureSettler({
      cfg: { decayEditsOnVerify: true, familyMinFingerprints: 3, repeatFamilyThreshold: 4, oscillationThreshold: 3, metaNoProgressRounds: 3 }
    })
    const s = settlerState({ blindWrites: 3 })
    settler(s, {
      tool: 'bash', args: { command: 'npm test' }, ok: true, exit: 0,
      atStep: 2, text: 'ok', cwd: 'C:/work', measure: false
    })
    check(
      'createMeasureSettler：老调用方只传 measure:false（不传 verifies）时按 obtains-only 处理、不清验证账',
      s.lastMeasure?.verifies === false && s.blindWrites === 3,
      `verifies=${s.lastMeasure?.verifies} blindWrites=${s.blindWrites}`
    )
  }
}

// ── 92. P-M1 measureTargetKey：核心测试目标键（命令包装变不碎、不同测试不并）
{
  const k = (command, extra = {}, cwd = 'c:/work') => measureTargetKey('bash', { command, ...extra }, cwd)
  check(
    'P-M1：剥 cd / 管道截断 / 重定向后同一条测试目标同键',
    k('npm test') !== '' &&
      k('npm test') === k('cd "c:/work" && npm test 2>&1 | tail -20') &&
      k('npm test | tail -5') === k('npm test | tail -8'),
    `${k('npm test')} | ${k('cd "c:/work" && npm test 2>&1 | tail -20')}`
  )
  check(
    'P-M1：不同测试目标绝不并键（panel.mjs vs sim.mjs），./ 前缀归一',
    k('node test/panel.mjs') !== k('node test/sim.mjs') &&
      k('node test/panel.mjs') === k('node ./test/panel.mjs'),
    `${k('node test/panel.mjs')} vs ${k('node test/sim.mjs')}`
  )
  check(
    'P-M1：串联检查不影响主测试键；单独 node --check 按被检文件区分',
    k('node --check lib/a.js && node test/panel.mjs | tail -5') ===
      k('node --check lib/b.js; node test/panel.mjs | Select-Object -Last 3') &&
      k('node --check lib/a.js') !== k('node --check lib/b.js') &&
      k('node --check lib/a.js') !== '',
    `${k('node --check lib/a.js && node test/panel.mjs | tail -5')}`
  )
  check(
    'P-M1：pytest / python -m pytest 同目标同键，flag 差异不碎键',
    k('pytest -q test/test_a.py') === k('python -m pytest test/test_a.py'),
    `${k('pytest -q test/test_a.py')} vs ${k('python -m pytest test/test_a.py')}`
  )
  check(
    'P-M1：非测试命令与 heredoc 补丁脚本返回空串，不兜底成目录粗键',
    k('ls -la') === '' &&
      k('echo "npm test"') === '' &&
      k("cat > test/x.mjs <<'EOF'\n// npm test\nEOF\nnode patch.mjs") === '' &&
      k('npm test') !== k('npm test', { workdir: 'c:/other' }),
    `ls=${k('ls -la')} heredoc=${k("cat > test/x.mjs <<'EOF'\n// npm test\nEOF\nnode patch.mjs")}`
  )
}

// ── 92b. P-M2 settler 的 meta-shadow-v2 候选计数与 P-M3 清账诊断 ──
{
  const shCfg = { decayEditsOnVerify: true, familyMinFingerprints: 3, repeatFamilyThreshold: 4, oscillationThreshold: 3, metaNoProgressRounds: 3 }
  const runSh = (s, command, ok, writeSeq, text = 'AssertionError: expected true to be false\n[exit code: 1]') =>
    createMeasureSettler({ cfg: shCfg })(s, {
      tool: 'bash', args: { command, workdir: 'c:/work/pkg' }, ok, exit: ok ? 0 : 1,
      verifies: false, obtains: true, atStep: 1, text, cwd: 'c:/work/pkg'
    })

  const s = settlerState({ blindWrites: 0 })
  runSh(s, 'node test/panel.mjs | tail -20', false, 0)
  const baselineEntry = s.mShadowV2 && s.mShadowV2.size === 1 ? [...s.mShadowV2.values()][0] : void 0
  const baseline = { exitRounds: baselineEntry?.exitRounds ?? -1, localRounds: baselineEntry?.localRounds ?? -1 }
  // 轮间只改了 scope 外的无关文件：任意写入口径 +1，本地写入口径不动
  s.writeSeq = 1
  ;(s.writePathLog ??= []).push({ seq: 1, path: 'c:/other/readme.md' })
  runSh(s, 'node test/panel.mjs | tail -5', false, 1)
  // 轮间改了 scope 内的文件
  s.writeSeq = 2
  ;(s.writePathLog ??= []).push({ seq: 2, path: 'c:/work/pkg/src/a.js' })
  runSh(s, 'node --check lib/x.js && node test/panel.mjs | tail -8', false, 2)

  const entry = s.mShadowV2 ? [...s.mShadowV2.values()][0] : void 0
  check(
    'P-M2：masked-exit（verifies=false）同目标换包装重试仍归入同一 shadow 条目',
    baseline !== void 0 && baseline.exitRounds === 0 && s.mShadowV2.size === 1,
    `baseline=${JSON.stringify(baseline)} size=${s.mShadowV2?.size}`
  )
  check(
    'P-M2：区分任意写入口径与本地写入口径（改无关文件只进 exitRounds）',
    entry !== void 0 && entry.exitRounds === 2 && entry.localRounds === 1,
    `entry=${JSON.stringify(entry ? { exitRounds: entry.exitRounds, localRounds: entry.localRounds, setRounds: entry.setRounds } : null)}`
  )

  // 非测试命令失败不建 shadow 条目
  const sNon = settlerState({ blindWrites: 0 })
  createMeasureSettler({ cfg: shCfg })(sNon, {
    tool: 'bash', args: { command: 'ls /nonexistent' }, ok: false, exit: 2,
    verifies: false, obtains: true, atStep: 1, text: 'No such file\n[exit code: 2]', cwd: 'c:/work/pkg'
  })
  check('P-M2：非测试命令失败不进 meta-shadow-v2 候选', !sNon.mShadowV2 || sNon.mShadowV2.size === 0, `size=${sNon.mShadowV2?.size ?? 0}`)

  // 同目标绿测试清掉 shadow 计数（与包装管道无关）
  runSh(s, 'node test/panel.mjs | tail -3', true, 2, '1 passed\n[exit code: 0]')
  check(
    'P-M2：同目标绿测量清掉对应 shadow 计数，其它回路不受影响',
    !s.mShadowV2 || s.mShadowV2.size === 0,
    `size=${s.mShadowV2?.size ?? 0}`
  )

  // S0b：shadow 样本剔除 PowerShell 包装器回显行，只留真报错行
  const sWrap = settlerState({ blindWrites: 0 })
  runSh(
    sWrap,
    'node test/panel.mjs | tail -5',
    false,
    0,
    "'; $LASTEXITCODE = $null; $__s = 1; try { Invoke-Expression \"cd C:/work; npm test\" }\nAssertionError: expected 42 to be 43\n[exit code: 1]"
  )
  const wrapEntry = sWrap.mShadowV2 ? [...sWrap.mShadowV2.values()][0] : void 0
  check(
    'P-M2 sample 清洗：跳过 Invoke-Expression / $LASTEXITCODE 包装回显，取真报错行',
    wrapEntry !== void 0 && wrapEntry.sample.includes('AssertionError: expected 42 to be 43') &&
      !wrapEntry.sample.includes('$LASTEXITCODE') && !wrapEntry.sample.includes('Invoke-Expression'),
    `sample=${wrapEntry?.sample}`
  )

  // P-M3：lastSettleDiag 记录清账前 blindWrites 与清账路径，未清账时 amnesty=none
  const sDiag = settlerState({ blindWrites: 4 })
  const dSettler = createMeasureSettler({ cfg: { ...shCfg, decayEditsOnVerify: true } })
  dSettler(sDiag, {
    tool: 'bash', args: { command: 'npm test' }, ok: true, exit: 0,
    verifies: true, obtains: true, atStep: 2, text: 'ok\n[exit code: 0]', cwd: 'c:/work'
  })
  const diag1 = sDiag.lastSettleDiag
  dSettler(sDiag, {
    tool: 'bash', args: { command: 'eslint --fix .' }, ok: true, exit: 0,
    verifies: false, obtains: true, measure: false, atStep: 3, text: '', cwd: 'c:/work'
  })
  check(
    'P-M3：settled 清账记录 blindBefore 与 amnesty，obtains-only 不清账记 none',
    diag1?.blindBefore === 4 && diag1.amnesty === 'inPlace' &&
      sDiag.lastSettleDiag?.amnesty === 'none' && sDiag.blindWrites === 0,
    `diag1=${JSON.stringify(diag1)} afterFix=${JSON.stringify(sDiag.lastSettleDiag)} blind=${sDiag.blindWrites}`
  )
}

// ── 92c. M 与 v2 的 sample/targets 展示证据只取真失败行（纯展示修复，不改 mRounds/failSet 计数）
{
  const q1LikeText = [
    'PASS  scanFields 切开带引号的值  — "Error: cannot modify \\"a b\\": file"',
    'PASS  parseLine 认 inject  — inject C inj=a1b2c3d4',
    '140/142 passed',
    'FAILED: 真实 Python stdin 断言恢复为 confirmed 测量 | 候选执行进入面板统计但不进已确认测量',
    '[exit code: 1]'
  ].join('\n')
  const purePassFree = typeof failureSampleOf === 'function' ? failureSampleOf(q1LikeText) : ''
  check(
    '展示 sample：首行是带 Error 字样的 PASS 时跳过它，优先取 FAILED 真失败行',
    typeof failureSampleOf === 'function' && purePassFree.includes('真实 Python stdin') &&
      !purePassFree.includes('PASS') && !purePassFree.includes('scanFields'),
    `sample=${purePassFree}`
  )
  const vitestSample = typeof failureSampleOf === 'function'
    ? failureSampleOf(' ✓ setup ok\n× tests/a.spec.ts > case 1 4ms\nAssertionError: expected 1 to be 2\nTests  1 failed\n[exit code: 1]')
    : ''
  check(
    '展示 sample：vitest × 用例行/异常行优先于 ✓ 通过行',
    typeof failureSampleOf === 'function' && !vitestSample.includes('✓') &&
      (vitestSample.includes('case 1') || vitestSample.includes('AssertionError')),
    `sample=${vitestSample}`
  )
  const riteSample = typeof failureSampleOf === 'function'
    ? failureSampleOf("'; $LASTEXITCODE = $null; try { Invoke-Expression \"node test/watch.mjs\" }\nrite-Output: 术语 'rite-Output' 不会被识别为 cmdlet\nFAIL  L1 cwd 缺失：reason=no-cwd\n67/70 passed\n[exit code: 1]")
    : ''
  check(
    '展示 sample：剥掉 rite-Output 残句与包装器回显，只留 FAIL 正文',
    typeof failureSampleOf === 'function' && riteSample.includes('FAIL L1 cwd 缺失') &&
      !/rite-Output|Invoke-Expression|\$LASTEXITCODE/.test(riteSample),
    `sample=${riteSample}`
  )
  const tailSample = typeof failureSampleOf === 'function'
    ? failureSampleOf('header banner v1.0\nsome build progress info\nfatal crash details at end')
    : ''
  check(
    '展示 sample：认不出特定失败头时回退尾部有效行而非开头 banner',
    typeof failureSampleOf === 'function' && tailSample.includes('fatal crash details at end') && !tailSample.includes('header banner'),
    `sample=${tailSample}`
  )

  const cfg = { decayEditsOnVerify: true, familyMinFingerprints: 3, repeatFamilyThreshold: 4, oscillationThreshold: 3, metaNoProgressRounds: 3 }
  const sM = settlerState({ blindWrites: 0 })
  const roundsSeq = []
  const setSizes = []
  for (let r = 0; r < 4; r += 1) {
    sM.writeSeq = r
    createMeasureSettler({ cfg })(sM, {
      tool: 'bash', args: { command: 'node test/panel.mjs', workdir: 'C:/work' }, ok: false, exit: 1,
      verifies: true, obtains: true, measure: true, atStep: 10 + r, text: q1LikeText, cwd: 'C:/work'
    })
    const ser = [...sM.measureSeries.values()].find((x) => (x.mLastSet?.length ?? 0) > 0)
    roundsSeq.push(ser?.mRounds ?? -1)
    setSizes.push(ser?.mLastSet?.length ?? -1)
  }
  const targetSeries = [...sM.measureSeries.values()].find((x) => (x.mLastSet?.length ?? 0) > 0)
  const v2entry = sM.mShadowV2 instanceof Map ? [...sM.mShadowV2.values()][0] : void 0
  check(
    '纯展示修复不改 mRounds 与失败集合大小计数（基线0 + 3轮 = [0,1,2,3]，集合大小恒定）',
    roundsSeq.join(',') === '0,1,2,3' && setSizes.length === 4 && setSizes.every((n) => n === setSizes[0] && n > 0),
    `roundsSeq=${JSON.stringify(roundsSeq)} setSizes=${JSON.stringify(setSizes)}`
  )
  check(
    'mRounds 到 3 时 mSample 含真失败、不含 PASS，mTargets 兜底为被测文件',
    targetSeries !== void 0 && targetSeries.mRounds === 3 &&
      targetSeries.mSample.includes('真实 Python stdin') && !targetSeries.mSample.includes('PASS scanFields') &&
      Array.isArray(targetSeries.mTargets) && targetSeries.mTargets.some((t) => String(t).includes('panel.mjs')),
    `mSample=${targetSeries?.mSample} mTargets=${JSON.stringify(targetSeries?.mTargets)}`
  )
  const mMsg = targetSeries ? metaMessageText({ rounds: targetSeries.mRounds, targets: targetSeries.mTargets, sample: targetSeries.mSample }, { selfReport: false }) : ''
  check(
    'M 实际文案带上真实现场与真失败，v2 sample 同步不再抓 PASS',
    mMsg.includes('panel.mjs') && mMsg.includes('真实 Python stdin') && !mMsg.includes('PASS scanFields') &&
      v2entry !== void 0 && !v2entry.sample.includes('PASS') && v2entry.sample.includes('真实 Python stdin'),
    `msgSample=${targetSeries?.mSample} v2Sample=${v2entry?.sample}`
  )
}

// ── 93. 真机回顾工具 review-shadow 纯函数（labels / gate / 上下文窗口 / 清账汇总）
{
  const cands = [
    { id: 'c1', session: 's1', metrics: ['exit', 'local'] },
    { id: 'c2', session: 's1', metrics: ['exit'] },
    { id: 'c3', session: 's2', metrics: ['exit', 'set'] },
    { id: 'c4', session: 's3', metrics: ['exit'] }
  ]
  const labels = { c1: 'stuck', c2: { label: 'tdd-progress', note: '换用例' }, c3: 'wrapper-noise' }
  const sum = summarizeLabels(cands, labels)
  check(
    'review summarizeLabels：按候选 metrics 各自统计标注数与 stuck 精度，未标注不进分母',
    sum.total === 4 && sum.labeled === 3 &&
      sum.labelCounts.stuck === 1 && sum.labelCounts['tdd-progress'] === 1 && sum.labelCounts['wrapper-noise'] === 1 &&
      sum.byMetric.exit.total === 4 && sum.byMetric.exit.labeled === 3 && sum.byMetric.exit.precision === 1 / 3 &&
      sum.byMetric.local.labeled === 1 && sum.byMetric.local.precision === 1 &&
      sum.byMetric.set.labeled === 1 && sum.byMetric.set.precision === 0 &&
      sum.unlabeledIds.length === 1 && sum.unlabeledIds[0] === 'c4',
    JSON.stringify(sum.byMetric)
  )

  const online = Array.from({ length: 10 }, (_, i) => ({ id: `o${i}`, session: `s${i % 4}` }))
  const g1 = evaluateOnlineGate(online, {}, { minCandidates: 10, minSessions: 4, minLabeledRatio: 0.8 })
  const fewLabels = {}
  for (let i = 0; i < 7; i += 1) fewLabels[`o${i}`] = 'stuck'
  const g2 = evaluateOnlineGate(online, fewLabels, { minCandidates: 10, minSessions: 4, minLabeledRatio: 0.8 })
  const fullLabels = { ...fewLabels, o7: 'stuck', o8: 'other' }
  const g3 = evaluateOnlineGate(online, fullLabels, { minCandidates: 10, minSessions: 4, minLabeledRatio: 0.8 })
  check(
    'review evaluateOnlineGate：样本数、会话数、标注完成率三门同时满足才 ready',
    g1.ready === false && g1.reasons.length >= 1 &&
      g2.ready === false && Math.abs(g2.labeledRatio - 0.7) < 1e-9 &&
      g3.ready === true && g3.reasons.length === 0,
    `g1=${g1.reasons.length} g2ratio=${g2.labeledRatio} g3=${g3.ready}`
  )

  const tl = Array.from({ length: 20 }, (_, i) => ({ seq: i + 1, label: `e${i + 1}` }))
  const wMid = buildContextWindow(tl, 10, 2)
  const wStart = buildContextWindow(tl, 1, 3)
  check(
    'review buildContextWindow：按 seq 找中心切 ±radius，首尾不越界',
    wMid.map((e) => e.seq).join(',') === '8,9,10,11,12' &&
      wStart.map((e) => e.seq).join(',') === '1,2,3,4' &&
      buildContextWindow(tl, 99, 1).at(-1).seq === 20,
    `mid=${wMid.map((e) => e.seq).join(',')} start=${wStart.map((e) => e.seq).join(',')}`
  )

  const parsedArgs = parseReviewArgs(['--label', 'a,b', 'tdd-progress', '--note', '剥洋葱'])
  let badThrew = false
  try { parseReviewArgs(['--label', 'a', 'bogus-label']) } catch { badThrew = true }
  check(
    'review parseReviewArgs：label 支持逗号多 id 与备注，非法标签拒绝',
    parsedArgs.mode === 'label' && parsedArgs.labelIds.join(',') === 'a,b' &&
      parsedArgs.labelValue === 'tdd-progress' && parsedArgs.note === '剥洋葱' && badThrew &&
      LABEL_KINDS.length === 5,
    JSON.stringify(parsedArgs)
  )

  const amn = summarizeAmnesty([
    { kind: 'measure', amnesty: 'inPlace', blindBefore: 4 },
    { kind: 'measure', amnesty: 'inPlace', blindBefore: 2 },
    { kind: 'measure', amnesty: 'none', blindBefore: 1 },
    { kind: 'measure' }
  ])
  check(
    'review summarizeAmnesty：统计各清账路径次数与平均清前盲改，老日志无字段单独记 missing',
    amn.total === 4 && amn.withObs === 3 && amn.amnestyCounts.inPlace === 2 &&
      amn.amnestyCounts.none === 1 && amn.missing === 1 &&
      amn.avgBlindBefore.inPlace === 3 && amn.avgBlindBefore.none === 1,
    JSON.stringify(amn)
  )
}

// ── 94. 语义增强扩展：主包纯函数与桥接契约（默认全关、桩测试、不碰网络与真实模型）
{
  const frameSamples = [
    '[better-debug] 观察到的重复动作（只是观察，不是结论）：',
    '自上次测量以来已经变更了 4 处，中间没有跑过任何验证。',
    '恢复条件：拿到一条新的测量结果或一条外部事实后，继续动手即可。',
    '这不是「再试一次」能解决的问题了。下一步之前先写三段话（总共不超过 12 行）：',
    '1) 你已经试过的方案清单，以及它们共享的那个假设；'
  ]
  const cleaned = cleanPlanReasoning(frameSamples.join('\n') + '\n\n---\n背景调查已经完成了不少。\n最后决定改用无锁队列替代互斥锁')
  check(
    'semantic cleanPlanReasoning：剔除注入模板行、better-debug 行与纯分隔线',
    !cleaned.includes('[better-debug]') && !cleaned.includes('恢复条件') &&
      !cleaned.includes('共享的那个假设') && !cleaned.includes('---') &&
      cleaned.includes('最后决定改用无锁队列替代互斥锁'),
    cleaned
  )
  const snippet = planSnippetOf(
    '第一段背景铺垫讲了很多已经排除的细节，这不应该进打算句。\n' +
      '中间一度想退回重试老方案但已经否定了。\n' +
      '现在准备先写一个最小复现脚本跑通报错路径。接着把退出码从管道里解出来单独检查。'
  )
  check(
    'semantic planSnippetOf：只保留尾部 1–2 句当前打算，剥掉前部铺垫',
    !snippet.includes('第一段背景铺垫') && !snippet.includes('中间一度想退回') &&
      snippet.includes('最小复现脚本') && snippet.includes('退出码'),
    snippet
  )
  // 真机暴露的硬伤：slice(-280) 从句子中间硬切出 "ne for..." / "ply it..." 半截残句，以及连续复读句
  const longOneSentence = 'We keep the current debugging direction and inspect the port configuration and the fallback port helper. ' +
    'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega ' +
    'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega ' +
    'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega.'
  const safeSnippet = planSnippetOf(longOneSentence, [], 240)
  const allowedWords = new Set(longOneSentence.replace(/[.]/g, '').split(/\s+/))
  const firstWords = safeSnippet.split(/\s+/).slice(0, 3)
  const repeatSnippet = planSnippetOf('先检查缓存失效原因。\n先检查缓存失效原因。\n最后改用带版本号的键名重写缓存层。')
  check(
    'semantic planSnippetOf 真机回归：超长单句按边界对齐不切半词、连续复读句去重、上限默认 240',
    SEM_DEFAULT_THRESHOLDS.maxChars === 240 &&
      safeSnippet.length > 0 && safeSnippet.length <= 240 &&
      firstWords.every((w) => allowedWords.has(w.replace(/[.,;:]$/g, ''))) &&
      !safeSnippet.includes('hangover') &&
      repeatSnippet.split('先检查缓存失效原因。').length - 1 === 1 &&
      repeatSnippet.includes('重写缓存层'),
    `safe=${safeSnippet.slice(0, 60)}... repeat=${repeatSnippet}`
  )

  const v1 = l2Normalize([3, 4]), v2 = l2Normalize([1, 0]), v3 = l2Normalize([0, 1])
  const meanV = meanUnitVector([[1, 0], [0, 1]])
  check(
    'semantic 向量工具：l2Normalize/cosineSim/meanUnitVector 处理非法与边界输入',
    l2Normalize([0, 0]) === null && l2Normalize([]) === null && l2Normalize([NaN, 1]) === null &&
      cosineSim([1, 2], [1]) === null && Math.abs(cosineSim(v1, l2Normalize([6, 8])) - 1) < 1e-6 &&
      meanV !== null && Math.abs(meanV[0] - Math.SQRT1_2) < 1e-5 && meanUnitVector([[1, 0], 'bad']) === null,
    `v1=${Array.from(v1 ?? [])} mean=${Array.from(meanV ?? [])}`
  )

  // 固定向量桩：因果滚动参照（只取当前段之前最近 refWindow 段，绝不含当前段）
  const stubVecs = new Map([
    ['old', new Float32Array([1, 0])],
    ['r1', new Float32Array([0, 1])],
    ['r2', new Float32Array([0.04, 1])],
    ['r3', new Float32Array([0.06, 1])],
    ['curNew', new Float32Array([0.08, 1])],
    ['stayOld', new Float32Array([0.98, 0.2])],
    ['stayCur', new Float32Array([0.96, 0.25])],
    ['pA', new Float32Array([1, 0])],
    ['pB', new Float32Array([1, 0])],
    ['mid', new Float32Array([0.5, 0.866])], // 与参照 [1,0] 余弦 0.5，落在 [thetaLow, thetaHigh) 沉默带
    ['orth1', new Float32Array([1, 0])],
    ['orth2', new Float32Array([0, 1])]
  ])
  const getVec = (h) => stubVecs.get(h) ?? null
  // 真机旧判据自相关 bug：2 段时锚点=[a,b] 含 cur 本身，正交 b 与质心余弦虚高到 0.707；新判据参照只含前段 a，simAnchor≈0
  const tOrth = evalSemanticTrack(['orth1', 'orth2'], getVec)
  // 真机旧判据陈旧锚点误报：前 1 段 old=[1,0] 是 15 步前旧话题，近段 r1/r2/r3/curNew 已在新方向；滚动参照应判 stay 而非 shift
  const tRollStay = evalSemanticTrack(['old', 'r1', 'r2', 'r3', 'curNew'], getVec)
  const tMid = evalSemanticTrack(['pA', 'pB', 'mid'], getVec)
  const tMissing = evalSemanticTrack(['orth1', 'nope'], getVec)
  const tShort = evalSemanticTrack(['orth1'], getVec)
  check(
    'semantic evalSemanticTrack：因果滚动参照不含当前段（无自相关虚高、不被陈旧开场锚定）、连续 1 段低相似即可出观测 shift',
    tOrth.state === 'shift' && Math.abs(tOrth.simAnchor) < 0.05 && tOrth.lowStreak === 1 &&
      tRollStay.state === 'stay' && tRollStay.simAnchor >= SEM_DEFAULT_THRESHOLDS.thetaHigh &&
      tMid.state === 'unknown' && tMissing.state === 'unknown' && tShort.state === 'unknown',
    `orth=${tOrth.state}(${tOrth.simAnchor}) rollStay=${tRollStay.state}(${tRollStay.simAnchor?.toFixed(3)}) mid=${tMid.state}`
  )

  const qMiss = semanticQuoteVerdict(null, null)
  const qHit = semanticQuoteVerdict(v1, l2Normalize([6, 8]))
  const obsText = observationTextOf(
    '[better-debug] 观察到的重复动作（只是观察，不是结论）：\n' +
      '- 同一个文件累计改了 4 次，中间没有任何测量。 （README.md）\n' +
      '下一步先做其中一件，拿到新事实再继续改：\n' +
      '1) 建一条几秒能跑完、能给出数字或事实的回路；\n' +
      '恢复条件：拿到一条新的测量结果或一条外部事实后，继续动手即可。'
  )
  check(
    'semantic 观测定位与观察要点提取：移除 M 挂起建议函数；observationTextOf 只留观察事实剥掉指令模板',
    !('semanticRoundAdvice' in semanticExports) &&
      obsText.includes('同一个文件累计改了 4 次') && obsText.includes('README.md') &&
      !obsText.includes('下一步') && !obsText.includes('建一条') && !obsText.includes('恢复条件') &&
      !obsText.includes('只是观察') &&
      observationTextOf('') === '' &&
      qMiss.semQuoted === 'unknown' && qMiss.semScore === '-' &&
      qHit.semQuoted === 'yes' && qHit.semScore === '1.000',
    `obsText=${obsText} qHit=${JSON.stringify(qHit)}`
  )
  check(
    'semantic resolveSemanticEntry：默认落 <DSH_HOME>/better-debug-semantic/adapter.mjs，dir 支持目录或 .mjs',
    resolveSemanticEntry({ dir: '' }, { DSH_HOME: 'D:/dsh-home' }).endsWith('adapter.mjs') &&
      resolveSemanticEntry({ dir: 'D:/custom-ext' }, { DSH_HOME: 'D:/other' }).includes('custom-ext') &&
      resolveSemanticEntry({ dir: 'D:/custom-ext/custom.mjs' }, { DSH_HOME: 'D:/other' }).endsWith('custom.mjs'),
    resolveSemanticEntry({ dir: '' }, { DSH_HOME: 'D:/dsh-home' })
  )

  // 桥接：enabled=false 零 import、零文件 IO
  let importCalls = 0
  const offBridge = createSemanticBridge({
    semanticCfg: { enabled: false, mode: 'shadow', timeoutMs: 100 },
    deps: { importModule: async () => { importCalls += 1; throw new Error('should not import') } }
  })
  offBridge.start()
  offBridge.submitTexts(['hello world'])
  await offBridge.whenIdle()
  check(
    'semantic bridge enabled=false：start/submit/track 全部零 import、直接回 unknown',
    importCalls === 0 && offBridge.trackFor(['a', 'b']).state === 'unknown' &&
      offBridge.vecByText('hello world') === null,
    `importCalls=${importCalls}`
  )

  // 桥接：正常 stub 引擎 + 畸形/reject/超时混入同一串行队列后队列不死
  const engineCalls = { create: 0, threads: [], batches: [] }
  const normalBridge = createSemanticBridge({
    semanticCfg: { enabled: true, mode: 'shadow', timeoutMs: 80 },
    deps: {
      importModule: async (url) => ({
        createSemanticEngine: async (opts) => {
          engineCalls.create += 1
          engineCalls.threads.push(opts.threads)
          return {
            embed: async (texts) => {
              engineCalls.batches.push(texts)
              if (texts[0].includes('BOOM')) throw new Error('infer exploded')
              if (texts[0].includes('BADSHAPE')) return [[1, 'x', NaN]]
              if (texts[0].includes('HANG')) return new Promise(() => {})
              return texts.map((t) => (t.includes('far') ? [0, 1] : [1, 0]))
            },
            dispose: async () => {}
          }
        }
      })
    }
  })
  normalBridge.start()
  normalBridge.submitTexts(['base snippet', 'stay snippet'])
  await normalBridge.whenIdle()
  normalBridge.submitTexts(['BOOM crash', 'BADSHAPE bad'])
  await normalBridge.whenIdle()
  normalBridge.submitTexts(['HANG forever'])
  await normalBridge.whenIdle()
  normalBridge.submitTexts(['far topic alpha', 'far topic beta'])
  await normalBridge.whenIdle()
  check(
    'semantic bridge：串行队列超时/reject/畸形向量回退 null 且不卡死后续批次，缓存命中可读',
    engineCalls.create === 1 && engineCalls.threads[0] === 1 &&
      normalBridge.vecByText('base snippet') !== null &&
      normalBridge.vecByText('far topic beta') !== null &&
      normalBridge.vecByText('BOOM crash') === null &&
      normalBridge.vecByText('BADSHAPE bad') === null &&
      normalBridge.vecByText('HANG forever') === null,
    `create=${engineCalls.create} cachedFar=${normalBridge.vecByText('far topic beta') !== null}`
  )
  await normalBridge.dispose()

  // quoteAsync 真机回归：注入原文 77% 超 128 token 且模板稀释向量，必须编码 observationTextOf 观察要点行
  {
    const seenTexts = []
    const qBridge = createSemanticBridge({
      semanticCfg: { enabled: true, timeoutMs: 500 },
      deps: {
        importModule: async () => ({
          createSemanticEngine: async () => ({
            embed: async (texts) => { seenTexts.push(...texts); return texts.map(() => [1, 0]) },
            dispose: async () => {}
          })
        })
      }
    })
    qBridge.start()
    const injFull = '[better-debug] 观察到的重复动作（只是观察，不是结论）：\n- 同一个文件累计改了 4 次，中间没有任何测量。（a.js）\n恢复条件：拿到一条新的测量结果后，继续动手即可。'
    await qBridge.quoteAsync(injFull, '模型自己的回应')
    await qBridge.whenIdle()
    await qBridge.dispose()
    check(
      'semantic quoteAsync：编码观察要点行（不含注入指令模板）与回应原文',
      seenTexts.length === 2 && seenTexts[0] === observationTextOf(injFull) &&
        seenTexts[0].includes('同一个文件累计改了 4 次') && !seenTexts[0].includes('恢复条件') &&
        seenTexts[1] === '模型自己的回应',
      `seen=${JSON.stringify(seenTexts)}`
    )
  }

  // 桥接：扩展声明 ready() 且模型后台加载中（前 2 次 false）时，桥接在后台队列等待就绪后编码，不丢文本
  {
    let readyPolls = 0
    const lazyBridge = createSemanticBridge({
      semanticCfg: { enabled: true, mode: 'shadow', timeoutMs: 1000 },
      deps: {
        importModule: async () => ({
          createSemanticEngine: async () => ({
            ready: () => { readyPolls += 1; return readyPolls > 2 },
            embed: async (texts) => texts.map(() => [1, 0])
          })
        })
      }
    })
    lazyBridge.start()
    lazyBridge.submitTexts(['启动早期提交的打算句'])
    await lazyBridge.whenIdle()
    check(
      'semantic bridge 模型冷加载窗口：ready() 未就绪时后台队列等待而不丢弃早期文本',
      lazyBridge.vecByText('启动早期提交的打算句') !== null && readyPolls > 2,
      `readyPolls=${readyPolls}`
    )
    await lazyBridge.dispose()
  }

  // 桥接：模块 import 失败只报一次诊断，后续永不重试 import
  let failImports = 0
  const diags = []
  const failBridge = createSemanticBridge({
    semanticCfg: { enabled: true, mode: 'shadow', timeoutMs: 50 },
    onDiag: (reason) => diags.push(reason),
    deps: { importModule: async () => { failImports += 1; throw new Error('ENOENT: no such file or directory') } }
  })
  failBridge.start()
  failBridge.submitTexts(['x'.repeat(20), 'y'.repeat(20)])
  failBridge.start()
  await failBridge.whenIdle()
  await new Promise((r) => setTimeout(r, 60))
  failBridge.submitTexts(['z'.repeat(20)])
  await failBridge.whenIdle()
  check(
    'semantic bridge 模块加载失败：静默回退 null、每桥只落一次 semantic-unavailable 诊断',
    failImports === 1 && diags.length === 1 && typeof diags[0] === 'string' && diags[0].length > 0 &&
      failBridge.vecByText('x'.repeat(20)) === null,
    `imports=${failImports} diags=${JSON.stringify(diags)}`
  )

  // 主包配置归一化与 apply 行：单一全局布尔开关 semanticEnabled，默认 false
  {
    const logFile = join(tmpdir(), `sem-cfg-${process.pid}-${Date.now()}.log`)
    const ctxA = makeCtx({ skills: false })
    apply(ctxA, { logFile, panel: false, watchWorkspace: false })
    const logFileB = join(tmpdir(), `sem-cfg-b-${process.pid}-${Date.now()}.log`)
    const warnsB = []
    const ctxB = makeCtx({ skills: false })
    ctxB.logger.warn = (m) => warnsB.push(String(m))
    apply(ctxB, {
      logFile: logFileB, panel: false, watchWorkspace: false,
      semanticEnabled: 'yes'
    })
    const logFileC = join(tmpdir(), `sem-cfg-c-${process.pid}-${Date.now()}.log`)
    const warnsC = []
    const ctxC = makeCtx({ skills: false })
    ctxC.logger.warn = (m) => warnsC.push(String(m))
    apply(ctxC, {
      logFile: logFileC, panel: false, watchWorkspace: false,
      semanticDir: join(tmpdir(), `sem-empty-legacy-${process.pid}`),
      semantic: { enabled: true, mode: 'shadow' }
    })
    await new Promise((r) => setTimeout(r, 60))
    const txtA = readFileSync(logFile, 'utf8')
    const txtB = readFileSync(logFileB, 'utf8')
    const txtC = readFileSync(logFileC, 'utf8')
    check(
      'semantic 单一开关配置：默认 sem=off，非法布尔值告警回 false，旧 semantic.mode 对象告警合并到 semanticEnabled',
      txtA.includes(' sem=off') && !txtA.includes('semantic-unavailable') &&
        txtB.includes(' sem=off') && warnsB.some((w) => /semanticEnabled/.test(w)) &&
        txtC.includes(' sem=on') && warnsC.some((w) => /mode|semanticEnabled/.test(w)),
      `warnsB=${JSON.stringify(warnsB.slice(-1))} warnsC=${JSON.stringify(warnsC.slice(-1))}`
    )
    await ctxA.emitPlain('dispose')
    await ctxB.emitPlain('dispose')
    await ctxC.emitPlain('dispose')
    for (const f of [logFile, logFileB, logFileC]) for (const s of ['', '.1', '.baseline']) rmSync(f + s, { force: true })
  }

  // 端到端 1：真实临时 adapter.mjs + shadow 模式 → meta-shadow-v2 带 sem=shift，cite 带 semQuoted
  const e2eDir = mkdtempSync(join(tmpdir(), 'sem-e2e-'))
  // stub 模型规则：
  // - 文本含「第 0 句」→ 锚点向量 [1,0]；含「第 1 句」→ [0.99,0.1]；其余含「第 N 句」→ [0,1]（与锚点正交，余弦 0）
  // - 其它所有文本（注入原文 / 模型正文）→ [1,0]，保证 cite 两侧同向余弦 ≈ 1
  const adapterCode = [
    'export async function createSemanticEngine(opts) {',
    '  if (!opts || opts.threads !== 1) throw new Error("threads must be 1")',
    '  return {',
    '    async embed(texts) {',
    '      return texts.map((t) => {',
    '        if (t.includes("第 1 句")) return [0.995, 0.0995]',
    '        if (/第 \\d+ 句/.test(t) && !t.includes("第 0 句")) return [0, 1]',
    '        return [1, 0]',
    '      })',
    '    },',
    '    async dispose() {}',
    '  }',
    '}'
  ].join('\n')
  writeFileSync(join(e2eDir, 'adapter.mjs'), adapterCode, 'utf8')

  async function runSemSession({ semanticEnabled, semanticDir = '', metaGate }) {
    const logFile = join(e2eDir, `run-${Math.random().toString(36).slice(2)}.log`)
    const ctx = makeCtx({ skills: false })
    apply(ctx, {
      logFile, panel: false, watchWorkspace: false,
      metaGate, metaNoProgressRounds: 2, metaShadowV2: true,
      repeatEditThreshold: 99, noVerifyWrites: 99, repeatErrorThreshold: 99,
      maxInjectsPerTurn: 10,
      semanticEnabled,
      semanticDir
    })
    const session = makeSession({ id: 'sess-sem-' + Math.random().toString(36).slice(2, 7) })
    const agent = { session, status: 'running' }
    await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
    const pre = (n) => ctx.emitWaterfall('agent/pre-step', { agent, turn: 1, step: n, signal: { aborted: false } }, () => ({ kind: 'enter', messages: [] }))
    let stepNo = 0
    const sayReason = async (text) => {
      await ctx.emitPlain('session/event', session, {
        type: 'assistant/message',
        data: { turn: 1, step: stepNo, message: { role: 'assistant', content: [{ type: 'reasoning', text }] } }
      })
    }
    await pre(1)
    await sayReason('背景分析很多已经排除掉的路径细节。第 0 句：先沿着互斥锁这条思路继续改提交顺序。')
    await sayReason('再看一遍锁的粒度。第 1 句：还是给互斥锁加细粒度分桶。')
    const runTool = async (command, text) => {
      stepNo += 1
      const callId = `sem-${stepNo}`
      await ctx.emitPlain('session/event', session, { type: 'tool/call', data: { turn: 1, step: stepNo, callId, name: 'ops_bash', arguments: { command } } })
      await ctx.emitPlain('session/event', session, {
        type: 'tool/result',
        data: { turn: 1, step: stepNo, message: { id: `m-${callId}`, role: 'tool', toolCallId: callId, isError: false, source: { kind: 'tool', callId }, content: [{ type: 'text', text }] } }
      })
    }
    // 先跑机械失败轮让 M / mShadowV2 候选到场（轨道仍只有最初 2 句基线 → sem=stay）
    for (let round = 0; round < 5; round += 1) {
      await runTool('node test/panel.mjs', 'FAIL C:/work/test/panel.mjs > suite case\nAssertionError: expected 1 to be 2\n[exit code: 1]')
      await ctx.emitWaterfall('fs/write-intent', 'C:/work/src/a.js', { agent: { session } }, () => ({ ok: true }))
      await pre(10 + round)
      await new Promise((r) => setTimeout(r, 20))
    }
    // 机械候选已在场时突然换方向：只插 1 句新方向（ring 变为 [基线1, 基线2, 新方向] → 滚动参照判 shift）
    await sayReason('第 2 句：完全换成别的排查方向，去研究网关 DNS 解析配置。')
    let decision = { messages: [] }
    for (let i = 0; i < 30; i += 1) {
      await new Promise((r) => setTimeout(r, 40))
      decision = await pre(30 + i)
      const txtNow = existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''
      if (semanticEnabled === false && /signals=M inj=/.test(txtNow)) break
      if (txtNow.includes(' sem=shift') && txtNow.includes('meta-shadow-v2')) break
    }
    await new Promise((r) => setTimeout(r, 80))
    const txt = existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''
    const mInjections = txt.split('\n').filter((l) => /signals=M inj=/.test(l))
    await ctx.emitPlain('dispose')
    for (const suffix of ['', '.1', '.baseline']) rmSync(logFile + suffix, { force: true })
    return { txt, decision, mInjections }
  }

  const shRun = await runSemSession({ semanticEnabled: true, semanticDir: e2eDir, metaGate: 'shadow' })
  const shLine = shRun.txt.split('\n').find((l) => l.includes('meta-shadow-v2') && l.includes(' sem=shift'))
  check(
    'semantic 开关开启（M 仍 shadow）：真实动态 import 扩展后 meta-shadow-v2 落 sem=shift，M 不注入',
    shLine !== void 0 && shRun.mInjections.length === 0 && shRun.txt.includes(' sem=on') &&
      !shRun.txt.includes('semantic-unavailable'),
    `shLine=${shLine ? shLine.slice(-180) : 'none'} mInj=${shRun.mInjections.length}`
  )

  // 核心契约（真机回顾重定）：语义三态只读观测，绝不在 metaGate='inject' 时挂起或静默机械 M。
  // 语义过滤尚未在 M 候选到达点上取得正面标定证据，保守保持只读观测、不挂起 M（勘误见设计文档附录）。
  const offCtrlRun = await runSemSession({ semanticEnabled: false, metaGate: 'inject' })
  const onRun = await runSemSession({ semanticEnabled: true, semanticDir: e2eDir, metaGate: 'inject' })
  check(
    'semanticEnabled 全局开关对照：无论开关与否机械 M 在 inject 模式都照常开口；开时额外产出 sem=shift 观测',
    offCtrlRun.mInjections.length >= 1 && onRun.mInjections.length >= 1 &&
      offCtrlRun.txt.includes(' sem=off') && onRun.txt.includes(' sem=on') &&
      onRun.txt.split('\n').some((l) => l.includes('meta-shadow-v2') && l.includes(' sem=shift')) &&
      !onRun.txt.includes('semantic-unavailable'),
    `offM=${offCtrlRun.mInjections.length} onM=${onRun.mInjections.length}`
  )

  // cite 向量对照集成：开启 semantic 后注入文本提前入缓存，模型回复同义向量时 cite 带 semQuoted=yes
  {
    const citeDir = mkdtempSync(join(tmpdir(), 'sem-cite-'))
    writeFileSync(join(citeDir, 'adapter.mjs'), [
      'export async function createSemanticEngine() {',
      '  return { async embed(texts) { return texts.map(() => [1, 0]) }, async dispose() {} }',
      '}'
    ].join('\n'), 'utf8')
    const logFile = join(citeDir, 'cite.log')
    const ctx = makeCtx({ skills: false })
    apply(ctx, {
      logFile, panel: false, watchWorkspace: false, metaGate: 'off', repeatEditThreshold: 3,
      semanticEnabled: true, semanticDir: citeDir
    })
    const session = makeSession({ id: 'sess-sem-cite' })
    const agent = { session, status: 'running' }
    await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
    const pre = (n) => ctx.emitWaterfall('agent/pre-step', { agent, turn: 1, step: n, signal: { aborted: false } }, () => ({ kind: 'enter', messages: [] }))
    await pre(1)
    for (let i = 1; i <= 3; i += 1) {
      await ctx.emitPlain('session/event', session, {
        type: 'tool/call',
        data: { turn: 1, step: i, callId: `ce-${i}`, name: 'edit', arguments: { path: 'C:/work/src/a.js' } }
      })
      await ctx.emitWaterfall('fs/write-intent', 'C:/work/src/a.js', { agent: { session } }, () => ({ ok: true }))
      await pre(i + 1)
    }
    await new Promise((r) => setTimeout(r, 150))
    await ctx.emitPlain('session/event', session, {
      type: 'assistant/message',
      data: { turn: 1, step: 4, message: { role: 'assistant', content: [{ type: 'reasoning', text: '改变一下思路，先跑测试看看结果。' }] } }
    })
    let txt = ''
    for (let i = 0; i < 25; i += 1) {
      await new Promise((r) => setTimeout(r, 40))
      txt = readFileSync(logFile, 'utf8')
      if (txt.includes(' cite-sem ')) break
    }
    const parsedCites = txt.split('\n').filter((l) => l.includes(' cite-sem ')).map((l) => ({ raw: l, sem: l.match(/ semQuoted=(\S+)/)?.[1], score: l.match(/ semScore=(\S+)/)?.[1] }))
    check(
      'semantic cite 对照：异步补写 cite-sem 行带 semQuoted=yes 与三位小数 semScore，原 cite 行不加字段',
      parsedCites.some((c) => c.sem === 'yes' && /^0\.\d{3}$|^1\.000$/.test(String(c.score))) &&
        !txt.split('\n').some((l) => l.includes(' cite ') && l.includes('semQuoted')),
      `cites=${JSON.stringify(parsedCites.map((c) => [c.sem, c.score]))}`
    )
    await ctx.emitPlain('dispose')
    for (const suffix of ['', '.1', '.baseline']) rmSync(logFile + suffix, { force: true })
    try { rmSync(citeDir, { recursive: true, force: true }) } catch {}
  }

  const offRun = await runSemSession({ semanticEnabled: false, metaGate: 'shadow' })
  check(
    'semantic 默认关闭端到端：meta-shadow-v2 不带 sem 字段，不读 reasoning 进判据、无 semantic-unavailable',
    offRun.txt.includes('meta-shadow-v2') && !/meta-shadow-v2[^\n]* sem=/.test(offRun.txt) &&
      offRun.txt.includes(' sem=off') && !offRun.txt.includes('semantic-unavailable'),
    `offHasSem=${/meta-shadow-v2[^\n]* sem=/.test(offRun.txt)}`
  )

  try { rmSync(e2eDir, { recursive: true, force: true }) } catch {}
}

// ── 29. 导出形状
check('导出 name', name === 'dsh-better-debug', name)
const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  console.log('FAILED:', failed.map((r) => r.label).join(' | '))
  process.exit(1)
}
