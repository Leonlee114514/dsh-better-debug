// 面板的读数验证：解析器、聚合、折算，以及 inject/outcome/change/measure 埋点是否真的落盘。
// 和 sim.mjs 一样不依赖 DSH 运行时——面板只认日志文本，所以它天然可单测。
//
// 重点守的是「指标不许夸大」这条线（评审 m00176 中6）：
// 字段只能描述「提示后发生了什么」，不能出现暗示因果的名字（changed / gain / effective）。
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, createLogWriter } from '../lib/index.js'
import { aggregate, createRequestGate, parseLine, parseLog, scanFields, estimateTokens, readAggregate, registerPanel, PANEL_API_VERSION } from '../lib/panel.js'
import { charsFor, messageText } from '../lib/text.js'

// record() 是 appendFile，插件里刻意不 await（不能因为写日志拖慢每一步）。
// 所以「读回日志」必须等**条件**而不是等**时长**：固定 sleep 在慢盘上就是
// 用测试去赌文件系统时序 —— 2026-11-14 的真机 CI（windows-latest + node 24）
// 正是这样红的：inject/outcome/change 都写好了，measure 还在队列里，
// 断言报「no measure line」，看起来像埋点坏了，其实只是读早了。
// 这个助手每 10ms 读一次，直到目标行型齐了；超时则把**缺哪个**报出来，
// 让失败信息指向真正的缺口，而不是一句无信息的 'no measure line'。
//
// 只等「行型出现」还不够：一个用例连发 3 次工具调用时，第一条 execution 落盘
// 就满足了 'execution' 这个条件，断言却要求 3 条 —— 这是同一个竞态的第二种形态
// （2026-12-13 实测：panel.mjs 连跑 12 次里偶发 2 次红）。所以 kinds 支持两种写法：
//   'measure'                     —— 至少 1 条
//   { kind: 'execution', min: 3 } —— 至少 3 条
async function readLogWhenReady(logFile, kinds, budgetMs = 5000) {
  const want = kinds.map((k) => (typeof k === 'string' ? { kind: k, min: 1 } : { kind: k.kind, min: k.min ?? 1 }))
  const startedAt = Date.now()
  let text = ''
  for (;;) {
    try {
      text = readFileSync(logFile, 'utf8')
    } catch {
      text = ''
    }
    const counts = new Map()
    for (const record of parseLog(text)) counts.set(record.kind, (counts.get(record.kind) ?? 0) + 1)
    const missing = want
      .filter(({ kind, min }) => (counts.get(kind) ?? 0) < min)
      .map(({ kind, min }) => (min > 1 ? `${kind}×${min}` : kind))
    if (missing.length === 0) return { text, missing, waited: Date.now() - startedAt }
    if (Date.now() - startedAt >= budgetMs) return { text, missing, waited: Date.now() - startedAt }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const results = []
function check(label, pass, detail) {
  results.push({ label, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail ? '  — ' + detail : ''}`)
}

// ── 1. 字段扫描器：带引号的值里有空格、冒号、转义引号
{
  const f = scanFields('session=s1 turn=3 signals=B searched=false sample="Error: cannot modify \\"a b\\": file"')
  check(
    'scanFields 切开带引号的值',
    f.session === 's1' && f.turn === '3' && f.signals === 'B' &&
      f.searched === 'false' && f.sample === 'Error: cannot modify "a b": file',
    JSON.stringify(f.sample)
  )
}

// ── 2. 六种行型各自解析成结构化记录
{
  const inject = parseLine(
    '2026-11-07T02:38:23.965Z inject session=s-1 turn=39 step=19 signals=C inj=a1b2c3d4 chars=302 tokens=302 files=2 worstEdits=1 worstStreak=1 worstErrors=0 searched=true measured=yes:ops_bash:fail'
  )
  const outcome = parseLine(
    '2026-11-07T02:38:40.001Z outcome session=s-1 turn=39 inj=a1b2c3d4 after=C first=ops_bash class=verify steps=1 before=edit'
  )
  const change = parseLine(
    '2026-11-07T02:38:41.001Z change session=s-1 turn=39 inj=a1b2c3d4 after=C tool=ops_bash class=verify steps=2'
  )
  const measured = parseLine('2026-11-07T02:38:39.001Z measure session=s-1 turn=39 tool=ops_bash ok=true exit=0 cleared=2')
  const arm = parseLine('2026-11-07T02:38:30.001Z arm session=s-1 turn=39 step=8 writes=3')
  const applyLine = parseLine(
    '2026-11-07T01:24:19.226Z apply pid=17884 logFile=C:/x/better-debug.log A=3 B=2 C=3 budget=3 window=6 panel=true'
  )
  check(
    'parseLine 认 inject（含 inj / tokens / measured）',
    inject.kind === 'inject' && inject.signals.length === 1 && inject.signals[0] === 'C' &&
      inject.inj === 'a1b2c3d4' && inject.chars === 302 && inject.tokens === 302 &&
      inject.worstStreak === 1 && inject.searched === true &&
      inject.measured === 'yes:ops_bash:fail',
    `${inject.kind} ${inject.signals} inj=${inject.inj} ${inject.measured}`
  )
  check(
    'parseLine 认 outcome（含 inj / before）',
    outcome.kind === 'outcome' && outcome.cls === 'verify' && outcome.first === 'ops_bash' &&
      outcome.steps === 1 && outcome.inj === 'a1b2c3d4' && outcome.before === 'edit',
    `${outcome.cls}/${outcome.first} before=${outcome.before}`
  )
  check(
    'parseLine 认 change',
    change.kind === 'change' && change.cls === 'verify' && change.steps === 2 && change.tool === 'ops_bash',
    `${change.cls} steps=${change.steps}`
  )
  check(
    'parseLine 认 measure（失败的测量照样记 ok=false）',
    measured.kind === 'measure' && measured.ok === true && measured.exit === 0 && measured.cleared === 2,
    `ok=${measured.ok} exit=${measured.exit} cleared=${measured.cleared}`
  )
  check('parseLine 认 arm', arm.kind === 'arm' && arm.writes === 3, `writes=${arm.writes}`)
  check(
    'parseLine 认 apply 与阈值 + 预算',
    applyLine.kind === 'apply' && applyLine.pid === 17884 &&
      applyLine.thresholds.A === 3 && applyLine.thresholds.B === 2 && applyLine.thresholds.C === 3 &&
      applyLine.budget === 3 && applyLine.window === 6,
    JSON.stringify({ ...applyLine.thresholds, budget: applyLine.budget, window: applyLine.window })
  )
}

// ── 3. 老日志没有 chars= 时按信号组合回退，且回退值与真实文案一致（不再有硬编码漂移）
{
  const record = parseLine('2026-11-07T02:38:23.965Z inject session=s turn=1 step=2 signals=A+B files=1 worstEdits=3 worstErrors=2 searched=false')
  check('缺 chars= 时按信号回退', record.chars > 0 && record.chars === charsFor(['A', 'B']), `chars=${record.chars}`)
  const drift = ['A', 'B', 'C', 'A+B', 'A+C', 'B+C'].filter((tag) => {
    const signals = tag.split('+')
    return charsFor(signals) !== messageText(signals.map((kind) => ({ kind, n: 0 }))).length
  })
  check('回退长度 == 真实文案长度（无硬编码漂移）', drift.length === 0, drift.length === 0 ? '6 组组合' : drift.join(','))
}

// ── 4. 聚合：分布、会话去重、提示后首个动作、窗口内转向、测量
{
  const text = [
    '2026-11-07T02:00:00.000Z apply pid=1 logFile=C:/x.log A=3 B=2 C=3 budget=3 window=6 panel=true',
    '2026-11-07T02:01:00.000Z bundled skill registered: stuck-gate <- C:/a/SKILL.md',
    '2026-11-07T02:02:00.000Z inject session=s-1 turn=1 step=3 signals=A inj=i1 chars=305 tokens=200 files=1 worstEdits=3 worstStreak=3 worstErrors=0 searched=false measured=no',
    '2026-11-07T02:02:10.000Z outcome session=s-1 turn=1 inj=i1 after=A first=ops_bash class=verify steps=1 before=edit',
    '2026-11-07T02:02:11.000Z change session=s-1 turn=1 inj=i1 after=A tool=ops_bash class=verify steps=1',
    '2026-11-07T02:02:12.000Z measure session=s-1 turn=1 tool=ops_bash ok=true exit=0 cleared=1',
    '2026-11-07T02:03:00.000Z inject session=s-1 turn=1 step=9 signals=C inj=i2 chars=302 tokens=210 files=2 worstEdits=1 worstStreak=1 worstErrors=0 searched=false measured=no',
    '2026-11-07T02:03:30.000Z outcome session=s-1 turn=1 inj=i2 after=C first=edit class=edit steps=2 before=ops_read_files',
    '2026-11-07T02:04:00.000Z inject session=s-2 turn=4 step=7 signals=B inj=i3 chars=302 tokens=205 files=0 worstEdits=0 worstStreak=0 worstErrors=2 searched=false measured=no sample="Error: boom"',
    '2026-11-07T02:04:20.000Z outcome session=s-2 turn=4 inj=i3 after=B first=web_search class=search steps=0 before=edit',
    '2026-11-07T02:04:25.000Z change session=s-2 turn=4 inj=i3 after=B tool=web_search class=search steps=3',
    '2026-11-07T02:04:26.000Z measure session=s-2 turn=4 tool=ops_bash ok=false exit=1 cleared=0'
  ].join('\n')
  const a = aggregate(parseLog(text), { logFile: 'C:/x.log', exists: true, bytes: text.length })
  check(
    '聚合：次数/会话/信号分布',
    a.injects.total === 3 && a.injects.sessions === 2 && a.injects.turns === 2 &&
      a.injects.bySignal.A === 1 && a.injects.bySignal.B === 1 && a.injects.bySignal.C === 1 &&
      a.injects.chars === 305 + 302 + 302 && a.injects.tokens === 200 + 210 + 205,
    `${a.injects.total} 次 / ${a.injects.sessions} 会话 / A${a.injects.bySignal.A} B${a.injects.bySignal.B} C${a.injects.bySignal.C}`
  )
  check(
    '聚合：提示后首个动作（描述性，不叫 changed）',
    a.firstAction.reported === 3 && a.firstAction.silent === 0 &&
      a.firstAction.byClass.verify === 1 && a.firstAction.byClass.search === 1 && a.firstAction.byClass.edit === 1 &&
      a.firstAction.byTool.ops_bash === 1 && a.firstAction.byTool.web_search === 1,
    JSON.stringify(a.firstAction.byClass)
  )
  check(
    '聚合：窗口内转向率与中位步数（只从 change 算）',
    a.turned.observed === 3 && a.turned.total === 2 &&
      a.turned.byClass.verify === 1 && a.turned.byClass.search === 1 &&
      Math.abs(a.turned.rate - 2 / 3) < 1e-9 && a.turned.medianSteps === 2,
    `observed=${a.turned.observed} turned=${a.turned.total} median=${a.turned.medianSteps}`
  )
  check(
    '聚合：测量统计把失败也算进回路',
    a.measures.total === 2 && a.measures.ok === 1 && a.measures.failed === 1 && a.measures.cleared === 1,
    `ok=${a.measures.ok} failed=${a.measures.failed} cleared=${a.measures.cleared}`
  )
  check(
    '聚合：阈值与预算取最后一条 apply',
    a.thresholds.A === 3 && a.thresholds.B === 2 && a.thresholds.C === 3 && a.budget === 3 && a.window === 6,
    JSON.stringify({ ...a.thresholds, budget: a.budget, window: a.window })
  )
  check(
    '聚合：只保留实测的注入开销，没有折算字段',
    a.estimate.injectionTokens === a.injects.tokens &&
      a.estimate.avoidedTokens === void 0 &&
      a.estimate.netTokens === void 0 &&
      a.estimate.assumedRoundtripTokens === void 0,
    `注入 ${a.estimate.injectionTokens} tok，keys=${Object.keys(a.estimate).join(',')}`
  )
  check('聚合：技能路径取最后一条', a.log.skills === 1 && a.log.skillPath.includes('SKILL.md'), a.log.skillPath)
  check(
    '聚合：旧字段名不得复活（changed / changedRate / outcomes）',
    a.outcomes === void 0 && a.firstAction.changed === void 0 && a.firstAction.changedRate === void 0,
    `keys=${Object.keys(a).join(',')}`
  )
}

// ── 4b. 方案层信号（F/O/P/M）与 futile 行：解析、聚合、旧日志兼容
//
// 这一层的数据形状是新增的，面板最容易在这里悄悄漏掉一条：
// bySignal 少一个键，那条信号在条形图上就永远是 0（看起来像「从没响过」）。
{
  const fLine = parseLine(
    '2026-11-24T15:27:38.308Z inject session=s-1 turn=1 step=5 signals=F inj=36d335f2 chars=297 tokens=207 files=0 worstEdits=0 worstStreak=0 worstErrors=2 searched=false measured=no sample="TypeError: alpha is not a function"'
  )
  const mLine = parseLine(
    '2026-11-24T15:27:38.340Z inject session=s-1 turn=1 step=14 signals=M inj=9f9f9f9f chars=264 tokens=190 files=1 worstEdits=5 worstStreak=0 worstErrors=0 searched=false measured=no futile=2'
  )
  check('parseLine 认 signals=F（方案层信号照旧进同一形状）', fLine.kind === 'inject' && fLine.signals.includes('F'), fLine.signals)
  check('parseLine 认 signals=M 与 futile= 附加字段', mLine.kind === 'inject' && mLine.signals.includes('M'), mLine.signals)

  const futileLine = parseLine(
    '2026-11-24T15:27:38.330Z futile session=s-1 turn=1 inj=42aaa905 after=3 count=2 window=6'
  )
  check(
    'parseLine 认 futile（无效注入累计）',
    futileLine.kind === 'futile' && futileLine.count === 2 && futileLine.window === 6 && futileLine.inj === '42aaa905',
    JSON.stringify({ count: futileLine.count, window: futileLine.window })
  )

  const applyAdv = parseLine(
    '2026-11-24T15:27:38.307Z apply pid=20268 logFile=.tmp-samples.log A=3 B=2 C=3 budget=3 window=6 panel=true F=4/3 O=3 P=3 M=2/1'
  )
  check(
    'parseLine 认 apply 的方案层阈值',
    applyAdv.kind === 'apply' && applyAdv.family === '4/3' && applyAdv.oscillation === 3 &&
      applyAdv.patchChain === 3 && applyAdv.meta === '2/1',
    JSON.stringify({ F: applyAdv.family, O: applyAdv.oscillation, P: applyAdv.patchChain, M: applyAdv.meta })
  )

  const text = [
    '2026-11-24T15:00:00.000Z apply pid=1 logFile=C:/x.log A=3 B=2 C=3 budget=3 window=6 panel=true F=4/3 O=3 P=3 M=2/1',
    '2026-11-24T15:01:00.000Z inject session=s-1 turn=1 step=5 signals=F inj=i1 chars=297 tokens=207 files=0 worstEdits=0 worstStreak=0 worstErrors=2 searched=false measured=no',
    '2026-11-24T15:02:00.000Z inject session=s-1 turn=1 step=8 signals=O inj=i2 chars=235 tokens=204 files=1 worstEdits=7 worstStreak=0 worstErrors=0 searched=false measured=yes:ops_bash:fail',
    '2026-11-24T15:03:00.000Z inject session=s-2 turn=1 step=4 signals=P inj=i3 chars=242 tokens=197 files=1 worstEdits=3 worstStreak=0 worstErrors=0 searched=false measured=yes:ops_bash:fail',
    '2026-11-24T15:04:00.000Z inject session=s-2 turn=1 step=14 signals=M inj=i4 chars=264 tokens=190 files=1 worstEdits=5 worstStreak=0 worstErrors=0 searched=false measured=no futile=2',
    '2026-11-24T15:04:10.000Z futile session=s-2 turn=1 inj=42aaa905 after=3 count=1 window=6',
    '2026-11-24T15:04:20.000Z futile session=s-2 turn=1 inj=42aaa905 after=9 count=2 window=6'
  ].join('\n')
  const a = aggregate(parseLog(text), { logFile: 'C:/x.log', exists: true, bytes: text.length })
  check(
    '聚合：bySignal 覆盖 F/O/P/M 四条（少一个键就是面板上永远为 0）',
    a.injects.bySignal.F === 1 && a.injects.bySignal.O === 1 && a.injects.bySignal.P === 1 && a.injects.bySignal.M === 1 &&
      a.injects.bySignal.A === 0 && a.injects.bySignal.B === 0 && a.injects.bySignal.C === 0,
    JSON.stringify(a.injects.bySignal)
  )
  check(
    '聚合：方案层阈值来自最后一条 apply',
    a.advanced.family === '4/3' && a.advanced.oscillation === 3 &&
      a.advanced.patchChain === 3 && a.advanced.meta === '2/1',
    JSON.stringify(a.advanced)
  )
  check(
    '聚合：futile 行计数与最近一次累计值',
    a.futile.total === 2 && a.futile.bySession['s-2'] === 2 && a.futile.lastCount === 2,
    JSON.stringify(a.futile)
  )

  // 老日志（v0.2.x）没有 F=/O=/P=/M= 也没有 futile 行：阈值必须是空串 / 0，不能瞎补默认值。
  const legacy = aggregate(
    parseLog('2026-11-07T02:00:00.000Z apply pid=1 logFile=C:/x.log A=3 B=2 C=3 budget=3 window=6 panel=true'),
    { logFile: 'C:/x.log', exists: true, bytes: 80 }
  )
  check(
    '聚合：老 apply 行没有方案层字段时不编造阈值',
    legacy.advanced.family === '' && legacy.advanced.oscillation === 0 &&
      legacy.advanced.patchChain === 0 && legacy.advanced.meta === '' &&
      legacy.futile.total === 0 && legacy.futile.lastCount === 0,
    JSON.stringify(legacy.advanced) + ' ' + JSON.stringify(legacy.futile)
  )
}

// ── 5. 空日志与坏行不能让面板炸
{
  const a = aggregate(parseLog(''), { logFile: '', exists: false, bytes: 0 })
  const bad = parseLog('完全不是日志的一行\n\n2026-11-07T02:00:00.000Z inject session=s turn=1')
  check(
    '空日志：不炸，转向率为 null',
    a.injects.total === 0 && a.firstAction.reported === 0 && a.turned.rate === null && a.turned.medianSteps === null,
    `total=${a.injects.total}`
  )
  check('坏行：跳过而不是抛', bad.length === 2 && bad[0].kind === 'other', `records=${bad.length}`)
  check('缺失文件：exists=false', readAggregate('', {}).log.exists === false)
}

// ── 5b. 埋点上线前的老日志：不能说成「0% 转向」
// v0.1 的 inject 行没有 inj=，也就不可能有 change/measure 行。
// 这时「转向 0 次」是「没测」，不是「测了没有」——rate 必须是 null 而不是 0。
{
  const legacy = [
    '2026-11-07T02:00:00.000Z apply pid=1 logFile=C:/x.log A=3 B=2 C=3',
    '2026-11-07T02:02:00.000Z inject session=s-1 turn=1 step=3 signals=C chars=254 files=1 worstEdits=1 worstStreak=1 worstErrors=0 searched=false',
    '2026-11-07T02:02:10.000Z outcome session=s-1 turn=1 after=C first=ops_bash class=verify steps=0',
    '2026-11-07T02:03:00.000Z inject session=s-1 turn=1 step=9 signals=C chars=254 files=2 worstEdits=1 worstStreak=1 worstErrors=0 searched=false',
    '2026-11-07T02:03:20.000Z outcome session=s-1 turn=1 after=C first=edit class=edit steps=0'
  ].join('\n')
  const a = aggregate(parseLog(legacy), { logFile: 'C:/x.log', exists: true, bytes: legacy.length })
  check(
    '老日志（无 inj=）：转向率是 null 而不是 0，且 observed=0',
    a.injects.total === 2 &&
      a.turned.observed === 0 &&
      a.turned.total === 0 &&
      a.turned.rate === null &&
      a.measures.total === 0,
    `observed=${a.turned.observed} rate=${a.turned.rate}`
  )
  // 但「提示后首个动作」在 v0.1 就有 outcome 行，那部分照常算。
  check(
    '老日志：outcome 仍可统计（这部分 v0.1 就有）',
    a.firstAction.reported === 2 && a.firstAction.byClass.verify === 1 && a.firstAction.byClass.edit === 1,
    JSON.stringify(a.firstAction.byClass)
  )
}

// ── 6. token 折算：CJK 1:1，ASCII 约三分之一
{
  const zh = estimateTokens('卡住闸门')
  const en = estimateTokens('abcdefghij')
  check('estimateTokens 中英分别计', zh === 4 && en > 0 && en < 10, `zh=${zh} en=${en}`)
}

// ── 7. 端到端埋点：真跑一次 apply，注入后的行必须全都落盘且能串起来
{
  const logFile = join(tmpdir(), `better-debug-test-${process.pid}-${Date.now()}.log`)
  const listeners = new Map()
  const ctx = {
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
      const step = async (i) => (i >= cbs.length ? next() : cbs[i](...args, () => step(i + 1)))
      return step(0)
    }
  }
  apply(ctx, { logFile, panel: false })
  const session = { id: 'sess-e2e', header: { cwd: 'C:/work', origin: 'user', delegationDepth: 0 } }
  const agent = { session, status: 'running' }

  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  // 改同一个文件 4 次 → 第 5 步 pre-step 命中 A（默认 repeatEditThreshold=4）
  let injectedAt = 0
  for (let step = 1; step <= 5; step += 1) {
    const decision = await ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn: 1, step, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
    if (decision.messages.some((m) => m.source?.kind === 'dsh-better-debug')) injectedAt = step
    if (step <= 4) {
      await ctx.emitWaterfall('fs/write-intent', 'C:/work/src/a.js', { agent: { session } }, () => ({ ok: true }))
    }
  }
  // 注入后：一次真测量（命令命中判据）+ 它的结果
  await ctx.emitPlain('session/event', session, {
    type: 'tool/call',
    data: { turn: 1, step: 6, callId: 'c1', name: 'ops_bash', arguments: { command: 'npm test' } }
  })
  await ctx.emitPlain('session/event', session, {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 6,
      message: {
        id: 'm-c1',
        role: 'tool',
        toolCallId: 'c1',
        isError: false,
        source: { kind: 'tool', callId: 'c1' },
        content: [{ type: 'text', text: '[exit code: 1]' }]
      }
    }
  })
  await ctx.emitPlain('session/event', session, { type: 'turn/end', data: { turn: 1 } })

  // 等条件，不等时长（见文件顶部 readLogWhenReady 的注释）。
  const ready = await readLogWhenReady(logFile, ['apply', 'inject', 'outcome', 'change', 'measure'])
  const text = ready.text
  if (ready.missing.length > 0) {
    console.log(
      `  [注意] 等了 ${ready.waited}ms 仍有行型没落盘：${ready.missing.join(', ')}` +
        '（下面相关断言会照实失败，缺口在这里而不是在断言里）'
    )
  }
  const records = parseLog(text)
  const inject = records.find((r) => r.kind === 'inject')
  const outcome = records.find((r) => r.kind === 'outcome')
  const measured = records.find((r) => r.kind === 'measure')
  const change = records.find((r) => r.kind === 'change')
  check(
    '埋点：注入行带 chars= 与 inj=',
    inject !== void 0 && inject.chars > 0 && inject.inj.length > 0 && inject.signals.includes('A'),
    inject ? `chars=${inject.chars} inj=${inject.inj}` : 'no inject line'
  )
  check(
    '埋点：首个 tool/call 写出 outcome，且带 inj 与 before',
    outcome !== void 0 && outcome.first === 'ops_bash' && outcome.cls === 'verify' &&
      outcome.after === 'A' && outcome.inj === inject?.inj &&
      // 上一动作是「写入」本身（走 fs/write-intent，没有对应的 tool/call），
      // 不能变成 '-' —— 否则面板没法说「从改转到了测」。
      outcome.before === 'write' &&
      // steps 现在数的是「隔了几次工具调用」（clock 差），不是步号差。
      // 注入发生在第 5 步的 pre-step，之后只有第 6 步这一次 tool/call → 1。
      // 以前按步号差算也是 1，但同一步内连发多个调用时会恒为 0，中位数因此永远是 0。
      outcome.steps === 1,
    outcome ? `${outcome.cls}/${outcome.first} steps=${outcome.steps} before=${outcome.before}` : 'no outcome line'
  )
  check(
    '埋点：测量结果行写出 ok/exit/cleared（失败也是测量）',
    measured !== void 0 && measured.ok === false && measured.exit === 1 && measured.cleared >= 1 &&
      measured.inj === inject?.inj && measured.callId === 'c1' &&
      measured.status === 'confirmed' && measured.rule === 'legacy-measurement',
    measured ? `ok=${measured.ok} exit=${measured.exit} cleared=${measured.cleared} inj=${measured.inj} call=${measured.callId}` : 'no measure line'
  )
  check(
    '埋点：窗口内转向写出 change 行',
    change !== void 0 && change.after === 'A' && change.tool === 'ops_bash' && change.steps === 1,
    change ? `${change.tool} steps=${change.steps}` : 'no change line'
  )
  const a = aggregate(records, { logFile, exists: true, bytes: text.length })
  check(
    '埋点：聚合把这次算成「窗口内转向 1 次」',
    a.firstAction.reported === 1 && a.firstAction.byClass.verify === 1 &&
      a.turned.total === 1 && a.turned.rate === 1 && a.measures.total === 1 && a.measures.failed === 1,
    `turned=${a.turned.total} measures=${a.measures.total}`
  )

  // 慢盘那一轮（test:slow）要能证明「这条防线真在位」：如果 resolve hook 没生效，
  // 插件拿到的是真 appendFile，计数器为 0，于是「等条件」有没有生效根本无从判断。
  // 普通轮里这个 symbol 不存在 → 记为「不适用」，不冒充通过。
  const slow = globalThis[Symbol.for('better-debug.test.slow')]
  if (slow !== void 0) {
    check(
      '慢盘轮：appendFile 替身确实被插件用到（不是在测空气）',
      slow.count > 0,
      `slowAppends=${slow.count} delay=${slow.delay}ms`
    )
  }

  try {
    rmSync(logFile, { force: true })
  } catch {}
}

// ── 8. A 的判据字段必须全链路活下来
{
  const text = [
    '2026-11-11T00:00:00.000Z inject session=s-1 turn=1 step=4 signals=A inj=j1 chars=305 files=1 worstEdits=3 worstStreak=3 worstErrors=0 searched=false measured=no',
    '2026-11-11T00:00:01.000Z inject session=s-2 turn=1 step=4 signals=A inj=j2 chars=305 files=1 worstEdits=3 worstStreak=1 worstErrors=0 searched=false measured=no'
  ].join('\n')
  const records = parseLog(text)
  const a = aggregate(records, { logFile: '', exists: true, bytes: text.length })
  const blind = a.recent.find((r) => String(r.at).includes('00:00:00'))
  const checked = a.recent.find((r) => String(r.at).includes('00:00:01'))
  check(
    '面板保留 A 的判据 worstStreak（累计相同、连续盲改不同）',
    records[0].worstStreak === 3 && records[1].worstStreak === 1 &&
      blind.worstStreak === 3 && checked.worstStreak === 1 &&
      blind.worstEdits === checked.worstEdits,
    `worstEdits=${blind.worstEdits} streak=${blind.worstStreak}/${checked.worstStreak}`
  )
}

// ── 8b. C 的现场标识 blind 必须到得了面板（否则 C 的行看起来像「改了 1 次就开口」）
// 三个字段口径不同：worstEdits/worstStreak 只看**最热的那一个文件**，
// blind 是**全 turn 累计写入**（跨文件相加）。四个文件各改一次时前两个是 1、
// blind 是 4 —— C 正是靠 4 开口，只画前两个就把 C 的现场写成「改了 1 次」。
{
  const text = [
    '2026-11-11T00:00:00.000Z inject session=s-1 turn=1 step=4 signals=C inj=k1 chars=178 files=4 worstEdits=1 worstStreak=1 worstErrors=0 searched=false measured=no blind=4',
    // 老日志没有 blind= 这个字段：不能崩、不能编数，落 0。
    '2026-11-11T00:00:01.000Z inject session=s-1 turn=2 step=4 signals=A inj=k2 chars=305 files=1 worstEdits=4 worstStreak=4 worstErrors=0 searched=false measured=no'
  ].join('\n')
  const records = parseLog(text)
  const a = aggregate(records, { logFile: '', exists: true, bytes: text.length })
  const c = a.recent.find((r) => r.inj === 'k1')
  const old = a.recent.find((r) => r.inj === 'k2')
  check(
    '面板读得到 C 的判据 blind（与 worstEdits/worstStreak 不同轴）',
    records[0].blind === 4 && c.blind === 4 && c.worstEdits === 1 && c.worstStreak === 1,
    `blind=${c.blind} worstEdits=${c.worstEdits} worstStreak=${c.worstStreak}`
  )
  check(
    '老日志没有 blind= → 落 0，不编数也不崩',
    records[1].blind === 0 && old.blind === 0,
    `old.blind=${old.blind}`
  )

  // 页面必须把 blind 说出来：只画 ×1 会让 C 的行看起来没到阈值。
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8')
  const rowStart = html.indexOf("'<td class=\"mono\" title=\"' +")
  const rowBlock = rowStart >= 0 ? html.slice(rowStart, rowStart + 900) : ''
  check(
    '最近触发表的 title 里写出 blind，并标明它是 C 的判据',
    rowBlock.includes('r.blind') && rowBlock.includes('C 的判据'),
    rowStart >= 0 ? 'has-blurb=' + rowBlock.includes('C 的判据') : 'row-not-found'
  )
  check(
    '表头点明这一列只看最热文件（否则 blind 与本列对不上时无法自证）',
    html.includes('这一列只看最热的那一个文件'),
    'header-hint=' + html.includes('这一列只看最热的那一个文件')
  )
}

// ── 8c. 注入后才发生的测量必须回填到那一行的「测量」格
// 注入行里的 measured= 是注入那一刻的快照，测量永远发生在注入之后。
// 不回填的话表格永远显示 `—`，看上去像「提醒了却一次都没测量」。
{
  const text = [
    '2026-11-11T00:00:00.000Z arm session=s-1 turn=3 step=16 writes=4',
    '2026-11-11T00:00:01.000Z inject session=s-1 turn=3 step=16 signals=C inj=k1 chars=178 files=4 worstEdits=1 worstStreak=1 worstErrors=0 searched=false measured=no blind=4',
    '2026-11-11T00:00:02.000Z outcome session=s-1 inj=k1 after=C first=bash class=shell steps=0 before=write',
    '2026-11-11T00:00:03.000Z measure session=s-1 turn=3 tool=bash ok=true exit=0 cleared=1',
    // 另一个 turn 的测量不能串到上面那行去
    '2026-11-11T00:00:04.000Z inject session=s-1 turn=4 step=2 signals=A inj=k2 chars=178 files=1 worstEdits=4 worstStreak=4 worstErrors=0 searched=false measured=no blind=4',
    '2026-11-11T00:00:05.000Z measure session=s-1 turn=4 tool=pwsh ok=false exit=1 cleared=0'
  ].join('\n')
  const records = parseLog(text)
  const a = aggregate(records, { logFile: '', exists: true, bytes: text.length })
  const k1 = a.recent.find((r) => r.inj === 'k1')
  const k2 = a.recent.find((r) => r.inj === 'k2')
  check(
    '注入后发生的测量回填到同一 session+turn 的注入行',
    k1.measured === 'yes:bash:ok',
    `k1.measured=${k1.measured}`
  )
  check(
    '失败测量也回填（面板要能区分「测了但没过」与「根本没测」）',
    k2.measured === 'yes:pwsh:fail',
    `k2.measured=${k2.measured}`
  )

  // 同一 turn 里先失败后成功：成功不能被后来者盖回 fail，也不能被反着盖。
  const mixed = aggregate(
    parseLog(
      [
        '2026-11-11T00:00:00.000Z inject session=s-1 turn=1 step=2 signals=C inj=k3 chars=1 files=1 worstEdits=1 worstStreak=1 worstErrors=0 searched=false measured=no blind=4',
        '2026-11-11T00:00:01.000Z measure session=s-1 turn=1 tool=bash ok=true exit=0 cleared=0',
        '2026-11-11T00:00:02.000Z measure session=s-1 turn=1 tool=bash ok=false exit=1 cleared=0'
      ].join('\n')
    ),
    { logFile: '', exists: true, bytes: 1 }
  )
  const k3 = mixed.recent.find((r) => r.inj === 'k3')
  check(
    '同 turn 先成功后失败 → 保留 ok（不把已经拿到的事实降级）',
    k3.measured === 'yes:bash:ok',
    `k3.measured=${k3.measured}`
  )

  // 没有对应注入的测量（日志被轮转截断）不能崩，也不能凭空造行。
  const orphan = aggregate(
    parseLog('2026-11-11T00:00:00.000Z measure session=s-9 turn=7 tool=bash ok=true exit=0 cleared=2'),
    { logFile: '', exists: true, bytes: 1 }
  )
  check(
    '无对应注入的 measure 行不崩、不造行',
    orphan.recent.length === 0 && orphan.measures.total === 1,
    `recent=${orphan.recent.length} measures=${orphan.measures.total}`
  )
}


{
  const text = [
    '2026-11-11T00:00:00.000Z apply pid=1 logFile=C:/x.log A=3 B=2 C=3 budget=3 window=6 panel=true',
    '2026-11-11T00:00:01.000Z suppress session=s-1 turn=1 step=7 reason=done',
    '2026-11-11T00:00:02.000Z suppress session=s-2 turn=1 step=8 reason=done'
  ].join('\n')
  const records = parseLog(text)
  const sup = records.filter((r) => r.kind === 'suppress')
  const a = aggregate(records, { logFile: 'C:/x.log', exists: true, bytes: text.length })
  check(
    'done-state suppress 行可解析与计数，且不算触发',
    sup.length === 2 && sup[0].reason === 'done' && sup[0].session === 's-1' &&
      a.log.suppressed === 2 && a.injects.total === 0,
    `suppressed=${a.log.suppressed} injects=${a.injects.total}`
  )
}

// ── 10. arm 行：解释「改了几处为什么没提醒」，且不计入触发
//
// 字段是 writes=（盲改次数），不是旧的 gap=（距上次改的步数）：gap 恒等于阈值，
// 说明它数的是步而不是盲改，那正是 C 误报的根因（0.3.5 换轴）。
{
  const text = [
    '2026-11-11T00:00:00.000Z arm session=s-1 turn=1 step=9 writes=3',
    '2026-11-11T00:00:01.000Z arm session=s-1 turn=1 step=10 writes=5'
  ].join('\n')
  const a = aggregate(parseLog(text), { logFile: '', exists: true, bytes: text.length })
  check('arm 行计数，不算注入', a.log.arms === 2 && a.injects.total === 0, `arms=${a.log.arms}`)
}

// ── 11. 面板挂载失败要能被看见（不能静默）
{
  const text = '2026-11-11T00:00:00.000Z panel register failed: duplicate prefix route'
  const a = aggregate(parseLog(text), { logFile: '', exists: true, bytes: text.length })
  check('panel register failed 被计入', a.log.panelFailed === 1, `panelFailed=${a.log.panelFailed}`)
  // 没有 apply 行也没有 disabled 行 = 日志里没有世代分界（残缺片段）。
  // 失败照实计入，但要标记 markers=0，面板据此说「无法判断当前世代」，
  // 而不是冒充「现在健康」——也不冒充「现在坏了」。
  check(
    '没有世代分界时 markers=0，面板不冒充判断',
    a.log.current.panelFailed === 1 && a.log.current.markers === 0 && a.log.current.since === '',
    `current=${JSON.stringify(a.log.current)}`
  )
}

// ── 11b. 世代分界：历史里挂过，最后一次 apply 之后是干净的 → 横幅不该亮
{
  const text = [
    '2026-11-07T04:34:36.011Z panel register failed: cannot get property "webServer" without inject',
    '2026-11-07T05:00:36.666Z panel register failed: webserver: duplicate prefix route "/better-debug"',
    '2026-11-07T05:01:51.152Z panel register failed: webserver: duplicate prefix route "/better-debug"',
    '2026-11-14T00:44:41.005Z disabled by config, no gate installed',
    '2026-11-14T11:23:07.155Z apply pid=5596 logFile=C:/x.log A=3 B=2 C=3 budget=3 window=6 panel=true'
  ].join('\n')
  const a = aggregate(parseLog(text), { logFile: 'C:/x.log', exists: true, bytes: text.length })
  check(
    '历史上的失败不染红当前世代（全量仍留着）',
    a.log.disabled === 1 && a.log.panelFailed === 3 &&
      a.log.current.disabled === 0 && a.log.current.panelFailed === 0 &&
      a.log.current.scoped === undefined && a.log.current.markers === 2 &&
      a.log.current.since === '2026-11-14T11:23:07.155Z',
    `total=${a.log.disabled}/${a.log.panelFailed} current=${JSON.stringify(a.log.current)}`
  )
}

// ── 11c. 世代之内仍有失败 → current 必须亮（否则就是「修好了」的假绿）
{
  const text = [
    '2026-11-14T11:23:07.155Z apply pid=5596 logFile=C:/x.log A=3 B=2 C=3 budget=3 window=6 panel=true',
    '2026-11-14T11:23:09.000Z panel register failed: duplicate prefix route "/better-debug"',
    '2026-11-14T11:23:10.000Z skill register failed: duplicate skill name'
  ].join('\n')
  const a = aggregate(parseLog(text), { logFile: 'C:/x.log', exists: true, bytes: text.length })
  check(
    '当前世代内的失败会被计入 current',
    a.log.current.panelFailed === 1 && a.log.current.skillFailed === 1 && a.log.current.disabled === 0,
    `current=${JSON.stringify(a.log.current)}`
  )
}

// ── 11d. 页面本身必须真的按世代判断（否则后端算对了、界面还在报旧账）
// 后端修好而 HTML 仍读 lg.disabled 的回归，测试必须能抓住 —— 所以直接读页面源码断言。
{
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8')
  const usesCurrent = html.includes('lg.current') && html.includes('curDisabled')
  const noOldBranch = !/if\s*\(\s*lg\.disabled\s*\)/.test(html) && !/else if\s*\(\s*lg\.panelFailed\s*\)/.test(html)
  const hasStaleApiNote = html.includes('lg.current === undefined') && html.includes('这个页面比插件新')
  const hasNoBoundaryNote = html.includes('认不出是哪一次加载之后的记录')
  let scriptParses = false
  // 页面里现在有两个 <script>（主题判定 + 主脚本）。必须逐块解析：
  // 非贪婪 /<script>([\s\S]*?)<\/script>/g 逐块取，否则贪婪匹配会跨块
  // 把两段拼成一段，中间隔着 </script><script> 就必然语法错误 —— 那是
  // 断言写错，不是页面错。
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  if (blocks.length === 0) scriptParses = 'no <script> block'
  else {
    try {
      for (const block of blocks) {
        // 只做语法解析，不执行：避免页面脚本碰 document。
        new Function(block[1])
      }
      scriptParses = true
    } catch (error) {
      scriptParses = `${error?.message ?? error}`
    }
  }
  check('页面横幅读 log.current 而不是全量计数', usesCurrent, `usesCurrent=${usesCurrent}`)
  check('页面没有残留「按全量计数判红」的老分支', noOldBranch, `noOldBranch=${noOldBranch}`)
  check(
    '老 API（无 current 段）不静默变成绿灯，而是退回全量口径并说明',
    hasStaleApiNote,
    `hasStaleApiNote=${hasStaleApiNote}`
  )
  check('日志没有 apply 行时页面明说「不能当作现在健康」', hasNoBoundaryNote, `note=${hasNoBoundaryNote}`)
  check('每段内联脚本都能被解析（逐块，不执行）', scriptParses === true, `blocks=${blocks.length} parses=${scriptParses}`)
}

// ── 11e. 亮/暗两套调色板必须都在面板自己的文档里（iframe 里继承不到宿主的变量）
// 用户 2026-11-21 的反馈是「面板没有考虑暗色亮色模式」——那时面板的 :root 里写着
// var(--dsw-alias-text-primary, #e7ebf0) 之类，而宿主的真实名字是 --dsw-alias-label-primary；
// 名字全落空、回退值又是深色，于是在亮色模式下整块面板仍然是黑的。
// 这里直接读页面源码断言：两套都在、真有差异、不再引用宿主变量、样式规则区没有裸颜色。
{
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8')
  const styleStart = html.indexOf('<style>')
  const styleEnd = html.indexOf('</style>')
  const style = styleStart >= 0 && styleEnd > styleStart ? html.slice(styleStart + '<style>'.length, styleEnd) : ''

  const lightBlock = /:root\s*\{([\s\S]*?)\}/.exec(style)
  const darkBlock = /:root\[data-bd-scheme="dark"\]\s*\{([\s\S]*?)\}/.exec(style)
  const hasBoth = lightBlock !== null && darkBlock !== null
  const varsIn = (block) => {
    const map = new Map()
    if (block === null) return map
    for (const m of block[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) map.set(m[1], m[2].trim())
    return map
  }
  const light = varsIn(lightBlock)
  const dark = varsIn(darkBlock)
  const REQUIRED = ['--bg', '--card', '--card-border', '--fg', '--fg-dim', '--accent', '--bad', '--good']
  const bothDefine = REQUIRED.filter((name) => light.has(name) && dark.has(name))
  // 两套必须真的不一样：背景与正文色都相同就说明只是复制了一遍。
  // 同时要求两边都不是空集 —— 否则「空的 vs 空的」也会被算成「不同」。
  const differs =
    light.size > 0 &&
    dark.size > 0 &&
    light.get('--bg') !== dark.get('--bg') &&
    light.get('--fg') !== dark.get('--fg')

  // 亮度：正文色与背景的明暗关系必须相反，否则其中一套的对比度是反的。
  const luma = (value) => {
    const hex = /^#([0-9a-f]{6})$/i.exec(String(value ?? '').trim())
    if (hex === null) return null
    const n = parseInt(hex[1], 16)
    return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255
  }
  const lightBg = luma(light.get('--bg'))
  const lightFg = luma(light.get('--fg'))
  const darkBg = luma(dark.get('--bg'))
  const darkFg = luma(dark.get('--fg'))
  const lightContrastOk = lightBg !== null && lightFg !== null && lightBg > 0.5 && lightFg < 0.5
  const darkContrastOk = darkBg !== null && darkFg !== null && darkBg < 0.5 && darkFg > 0.5

  // 不再引用宿主的变量名（它们在 iframe 里恒为空）。
  const hostVarRefs = [...style.matchAll(/var\(--dsw-[a-z0-9-]+/gi)].length
  // 样式规则区不该有裸颜色：允许出现的位置只有变量定义行。
  const withoutVars = style.replace(/:root\s*\{[\s\S]*?\}/g, '').replace(/:root\[data-bd-scheme="dark"\]\s*\{[\s\S]*?\}/g, '')
  const strayColors = withoutVars.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g) ?? []

  // color-scheme 两套都该声明，否则滚动条/表单控件不跟随。
  const lightScheme = /color-scheme:\s*light/.test(style)
  const darkScheme = /color-scheme:\s*dark/.test(style)

  // 主题属性的取值域只能是 light / dark：脚本里 setAttribute 的第二个参数
  // 必须来自 hostScheme()/systemScheme()，而那两个函数只返回这两个字符串。
  const setsSchemeAttr = html.includes("setAttribute('data-bd-scheme'")
  const returnsOnlyTwo = (() => {
    const fnNames = ['hostScheme', 'systemScheme']
    for (const name of fnNames) {
      const body = new RegExp(`function ${name}\\(\\)\\s*\\{([\\s\\S]*?)\\n  \\}`).exec(html)
      if (body === null) return false
      const returns = [...body[1].matchAll(/return\s+'([^']*)'/g)].map((m) => m[1])
      if (returns.length === 0) return false
      if (returns.some((v) => v !== 'dark' && v !== 'light')) return false
    }
    return true
  })()
  const onlyTwoStates = returnsOnlyTwo

  check('面板自带亮/暗两套调色板，关键变量两边都定义', hasBoth && bothDefine.length === REQUIRED.length,
    `blocks=${hasBoth} defined=${bothDefine.length}/${REQUIRED.length}` +
      (bothDefine.length === REQUIRED.length ? '' : ` missing=${REQUIRED.filter((n) => !bothDefine.includes(n)).join(',')}`))
  check('两套不是复制的：背景与正文色都不同', differs,
    `light bg=${light.get('--bg')} fg=${light.get('--fg')} / dark bg=${dark.get('--bg')} fg=${dark.get('--fg')}`)
  check('亮色是深字浅底、暗色是浅字深底（对比度方向没反）', lightContrastOk && darkContrastOk,
    `light ${lightBg}->${lightFg} ok=${lightContrastOk} / dark ${darkBg}->${darkFg} ok=${darkContrastOk}`)
  check('面板不再引用宿主变量（iframe 里继承不到）', hostVarRefs === 0, `hostVarRefs=${hostVarRefs}`)
  check('样式规则区没有裸颜色字面量（全走变量）', strayColors.length === 0,
    `stray=${strayColors.length ? strayColors.slice(0, 6).join(' ') : 'none'}`)
  check('两套都声明 color-scheme（滚动条/表单控件跟随）', lightScheme && darkScheme,
    `light=${lightScheme} dark=${darkScheme}`)
  check('主题属性只有 light/dark 两态，且由脚本设置', setsSchemeAttr && onlyTwoStates,
    `sets=${setsSchemeAttr} onlyTwo=${onlyTwoStates}`)
  check('主题脚本写明「读宿主文档」而不是读自己（iframe 边界的根因）', html.includes('hostDocument') && html.includes('data-ds-dark-theme'),
    `hostDocument=${html.includes('hostDocument')} attr=${html.includes('data-ds-dark-theme')}`)
}

// ── 11f. 页面把七条信号都画出来
// 只测数据形状不够：bySignal 有 F，页面却只画 A/B/C 的话，
// 面板上那条信号永远显示 0，看起来就像「这层闸门从没生效」。
{
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8')
  const styleStart = html.indexOf('<style>')
  const styleEnd = html.indexOf('</style>')
  const style = styleStart >= 0 && styleEnd > styleStart ? html.slice(styleStart + '<style>'.length, styleEnd) : ''
  const lightBlock = /:root\s*\{([\s\S]*?)\}/.exec(style)
  const darkBlock = /:root\[data-bd-scheme="dark"\]\s*\{([\s\S]*?)\}/.exec(style)
  const varsIn = (block) => {
    const map = new Map()
    if (block === null) return map
    for (const m of block[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) map.set(m[1], m[2].trim())
    return map
  }
  const light = varsIn(lightBlock)
  const dark = varsIn(darkBlock)

  const signalBars = (() => {
    // 从 `var bs = inj.bySignal` 起切：分母 total 写在 innerHTML 之前，
    // 只从 innerHTML 起切会把分母漏掉，断言就变成「找不到 total」的假红。
    const start = html.indexOf('var bs = inj.bySignal')
    if (start < 0) return ''
    const end = html.indexOf("$('outcome-bars')", start)
    return end > start ? html.slice(start, end) : html.slice(start, start + 2500)
  })()
  const drawn = ['A', 'B', 'C', 'F', 'O', 'P', 'M'].filter((kind) => signalBars.includes('bs.' + kind))
  check('页面画出七条信号（少画一条，那层闸门就永远显示 0）', drawn.length === 7, `drawn=${drawn.join('')}`)

  // 分母那行是 `var total = Math.max(1, (bs.A || 0) + …)`：里面有嵌套括号，
  // 用 `[^)]*` 截会只拿到第一个 `(bs.A || 0)`，所以按整行取。
  const totalLine = signalBars.split('\n').find((line) => line.includes('var total = Math.max(1,')) ?? null
  const totalCovers = ['A', 'B', 'C', 'F', 'O', 'P', 'M'].every(
    (kind) => totalLine !== null && totalLine.includes('bs.' + kind)
  )
  check('条形图分母把这七条都算进去（否则某条会超过 100%）', totalCovers, totalLine ? totalLine.trim().slice(0, 60) : 'no total')

  const tagVars = ['--tag-f-bg', '--tag-f-fg', '--tag-o-bg', '--tag-o-fg', '--tag-p-bg', '--tag-p-fg', '--tag-m-bg', '--tag-m-fg']
  const tagsBoth = tagVars.filter((name) => light.has(name) && dark.has(name))
  check(
    'F/O/P/M 的标签配色亮暗两套都有（否则暗色下标签看不见）',
    tagsBoth.length === tagVars.length,
    `defined=${tagsBoth.length}/${tagVars.length}` +
      (tagsBoth.length === tagVars.length ? '' : ` missing=${tagVars.filter((n) => !tagsBoth.includes(n)).join(',')}`)
  )

  const tagRules = ['.tag.F', '.tag.O', '.tag.P', '.tag.M'].filter((rule) => style.includes(rule + ' {'))
  check('F/O/P/M 的标签样式规则都在', tagRules.length === 4, `rules=${tagRules.join(',')}`)

  // 方案层四条用 f/e/d/g 四个填充色，和 A/B/C 的 a/b/c 不能撞色
  const fills = ['f', 'e', 'd', 'g'].filter((name) => light.has('--fill-' + name) && dark.has('--fill-' + name))
  check('方案层四条条形各有自己的填充色（亮暗两套）', fills.length === 4, `fills=${fills.join('')}`)
}

// ── 11g. 首动作卡的颜色必须按比例分档，不能恒绿
//
// 这张卡的语义是「这个插件有没有用」，而它的值可以低到 0%（提示后每次都在盲改）。
// 无条件 `className = 'v good'` 让 0% 与 100% 在界面上长得一模一样 —— 比数字错更严重，
// 是结论错。同一面板的引用卡（`:479`）有 0.2 的阈值，这里必须有同量级的分档。
// 页面脚本在浏览器里跑，所以按 11d 的老办法做源码断言：找到那一行，要求它是三元式。
{
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8')
  // 页面里 `$('first').className` 有两处：`reported === 0` 的 muted 分支，
  // 以及真正分档的那一行。必须取带三元式的那一行 —— 取第一处会把「空状态置灰」
  // 误判成「恒绿没修」，那是断言写错，不是页面错。
  const line = html.split('\n').find((l) => l.includes("$('first').className") && l.includes('?')) ?? ''
  const banded = /\?\s*'v good'\s*:\s*[^\n]*\?\s*'v warn'\s*:\s*'v bad'/.test(line)
  check('首动作卡按比例分三档（good / warn / bad），不是恒绿', banded, line.trim().slice(0, 90))

  // 分档必须真的读比例，不能又变成另一个常量。
  const usesRate = /factRate\s*>=/.test(line)
  check('分档判据用的是比例本身（factRate），不是另一个常量', usesRate, line.trim().slice(0, 90))

  // `v bad` 必须真有样式规则，否则暗色/亮色下它只是一个没有颜色的类名。
  const styleStart = html.indexOf('<style>')
  const styleEnd = html.indexOf('</style>')
  const style = styleStart >= 0 && styleEnd > styleStart ? html.slice(styleStart + '<style>'.length, styleEnd) : ''
  check('v bad 有对应的颜色规则（否则红色档等于没实现）', style.includes('.card .v.bad {'), 'rule=' + style.includes('.card .v.bad {'))
}

// ── 11h. reported 必须与 total 求交，不能增量累加
//
// 增量累加隐含一个前提：「注入行永远排在 outcome / change 行之前」。日志轮转跨界、
// 片段拼接、或把两段日志 cat 到一起时，这个前提会破 —— 那时 reported 在还没见到
// 注入行的时候就 +1，最终 `reported > total`、`silent` 变负（面板上「沉默 0 次」
// 与「注入 1 次」并存，读数自相矛盾）。
//
// 这里把 outcome 行**放到** inject 行前面，钉住「顺序无关」这个性质。
{
  const lines = [
    // outcome 先出现（模拟轮转后只剩后半段、或两段日志拼接）
    '2026-11-07T02:02:10.000Z outcome session=s-1 turn=1 inj=i1 after=A first=ops_bash class=verify steps=1 before=edit',
    '2026-11-07T02:02:20.000Z change session=s-1 turn=1 inj=i1 after=A tool=ops_bash class=verify steps=1',
    // 注入行在后
    '2026-11-07T02:02:00.000Z inject session=s-1 turn=1 step=3 signals=A inj=i1 chars=305 tokens=200 files=1 worstEdits=3 worstStreak=3 worstErrors=0 searched=false measured=no'
  ]
  const a = aggregate(parseLog(lines.join('\n')), {
    logFile: 'C:/x.log',
    exists: true,
    bytes: lines.join('\n').length
  })
  check(
    '11h: outcome 行早于 inject 行时，reported 仍 ≤ total',
    a.injects.total === 1 && a.firstAction.reported === 1,
    `total=${a.injects.total} reported=${a.firstAction.reported}`
  )
  check(
    '11h: silent 不为负（顺序无关）',
    a.firstAction.silent === 0,
    `silent=${a.firstAction.silent}`
  )
  check(
    '11h: turned 同样按交集算，不超过注入数',
    a.turned.total === 1 && a.turned.total <= a.injects.total,
    `turned.total=${a.turned.total} injects=${a.injects.total}`
  )
}

// ── 11i. 只有 outcome 没有 inject 的残缺片段：reported 记 0，不虚增
//
// 这是上一条的极端情况：整段日志只剩 outcome 行（inject 行被轮转掉了）。
// 这时没有任何「注入」可言，reported 必须是 0 —— 数 outcomeInjs.size 会得到 3，
// 于是面板显示「注入 0 次、报告 3 次」。
{
  const lines = [
    '2026-11-07T02:02:10.000Z outcome session=s-1 turn=1 inj=x1 after=A first=ops_bash class=verify steps=1 before=edit',
    '2026-11-07T02:02:20.000Z outcome session=s-1 turn=1 inj=x2 after=B first=edit class=edit steps=2 before=ops_read_files',
    '2026-11-07T02:02:30.000Z outcome session=s-1 turn=1 inj=x3 after=C first=web_search class=search steps=1 before=edit'
  ]
  const a = aggregate(parseLog(lines.join('\n')), {
    logFile: 'C:/x.log',
    exists: true,
    bytes: lines.join('\n').length
  })
  check(
    '11i: 只剩 outcome 行（无 inject）时 reported 为 0',
    a.injects.total === 0 && a.firstAction.reported === 0 && a.firstAction.silent === 0,
    `total=${a.injects.total} reported=${a.firstAction.reported} silent=${a.firstAction.silent}`
  )
}

// ── 12. 转向率必须按 inj= 关联注入，不能数行数（否则 >100% / silent 为负）
{
  const lines = []
  for (let i = 0; i < 3; i += 1) {
    lines.push('2026-11-11T00:00:0' + i + '.000Z inject session=s-1 turn=' + (i + 1) + ' step=1 signals=C inj=j' + i + ' chars=100 tokens=25 files=0 worstEdits=0 worstStreak=0 worstErrors=0 searched=false measured=no')
  }
  // 一次注入在窗口内每一步都结算一次：同一个 inj 出现 4 次 outcome、5 次 change。
  for (let i = 0; i < 4; i += 1) {
    lines.push('2026-11-11T00:01:0' + i + '.000Z outcome session=s-1 turn=1 inj=j0 after=C first=bash class=shell steps=' + i)
  }
  lines.push('2026-11-11T00:01:09.000Z outcome session=s-1 turn=2 inj=j1 after=C first=bash class=shell steps=0')
  for (let i = 0; i < 5; i += 1) {
    lines.push('2026-11-11T00:02:0' + i + '.000Z change session=s-1 turn=1 inj=j1 after=C first=verify class=verify steps=' + i)
  }
  const text = lines.join('\n')
  const a = aggregate(parseLog(text), { logFile: '', exists: true, bytes: text.length })
  check(
    '转向率按 inj= 去重关联：rate ≤ 100% 且 silent ≥ 0',
    a.turned.rate !== null && a.turned.rate <= 1 && a.firstAction.silent >= 0 &&
      a.turned.total === 1 && a.firstAction.reported === 2,
    'rate=' + a.turned.rate + ' silent=' + a.firstAction.silent + ' turned=' + a.turned.total + ' reported=' + a.firstAction.reported
  )
  check(
    '三条注入里两条有 outcome、一条没有 → reported=2 / silent=1',
    a.firstAction.reported === 2 && a.firstAction.silent === 1,
    'reported=' + a.firstAction.reported + ' silent=' + a.firstAction.silent
  )
}

// ── 13. 没有 apply 行时，阈值/预算/窗口必须回退到**配置对象本身**的键名
{
  const text = '2026-11-11T00:00:00.000Z inject session=s-1 turn=1 step=1 signals=A inj=j1 chars=100 tokens=25 files=0 worstEdits=3 worstStreak=3 worstErrors=0 searched=false measured=no'
  // registerPanel 传的是整个 cfg：键名是配置项原名，不是 A/B/C。
  const cfg = { repeatEditThreshold: 4, repeatErrorThreshold: 5, noVerifyWrites: 6, maxInjectsPerTurn: 7, changedWindow: 8 }
  const a = aggregate(parseLog(text), { logFile: '', exists: true, bytes: text.length, thresholds: cfg })
  check(
    '无 apply 行时阈值回退认配置原名（A/B/C 过去恒为 0）',
    a.thresholds.A === 4 && a.thresholds.B === 5 && a.thresholds.C === 6,
    'thresholds=' + JSON.stringify(a.thresholds)
  )
  check(
    '无 apply 行时预算/窗口回退认 maxInjectsPerTurn / changedWindow',
    a.budget === 7 && a.window === 8,
    'budget=' + a.budget + ' window=' + a.window
  )
  // 反面：显式给 A/B/C 的调用方仍然优先，别被配置键名抢走。
  const b = aggregate(parseLog(text), { logFile: '', exists: true, bytes: text.length, thresholds: { A: 2, B: 3, C: 4, repeatEditThreshold: 9 } })
  check(
    '显式 A/B/C 优先于同名的配置键',
    b.thresholds.A === 2 && b.thresholds.B === 3 && b.thresholds.C === 4,
    'thresholds=' + JSON.stringify(b.thresholds)
  )
}

// ── 14. registerPanel 真跑一次：路由注册、HTML、API、404、热重载摘路由
//
// 过去这一段完全没有测试：sim.mjs 的假 ctx 在 webServer 缺失时让 ctx.inject 什么都不做，
// 于是 registerPanel 那 63 行在 CI 里从未被执行过 —— 它坏了没有任何信号。
// 这里直接调用它，用一个假 webServer（register 收集路由 + prefixes 是真 Map），
// 再把 handler 当普通函数调，喂进伪造的 req/res。
{
  const routes = []
  const prefixes = new Map()
  const effects = []
  const ctx = {
    webServer: {
      prefixes,
      register(route) {
        routes.push(route)
        prefixes.set(route.path, route)
        return () => {
          const at = routes.indexOf(route)
          if (at >= 0) routes.splice(at, 1)
          prefixes.delete(route.path)
        }
      }
    },
    effect(run, label) {
      effects.push({ label, dispose: run() })
    }
  }
  const cfg = { logFile: '', repeatEditThreshold: 3, repeatErrorThreshold: 2, noVerifyWrites: 2, maxInjectsPerTurn: 3, changedWindow: 6 }
  const dispose = registerPanel(ctx, () => cfg)
  check(
    'registerPanel: 注册了 /better-debug 前缀路由，且返回 disposer',
    routes.length === 1 && routes[0].path === '/better-debug' && routes[0].kind === 'prefix' && typeof dispose === 'function',
    'routes=' + routes.map((r) => r.kind + ':' + r.path).join(',')
  )
  check(
    'registerPanel: 路由交给 ctx.effect 管生命周期（热重载能摘）',
    effects.length === 1 && effects[0].label === 'better-debug.panel-route' && typeof effects[0].dispose === 'function',
    'effects=' + effects.map((e) => e.label).join(',')
  )

  // 假的 req/res：res 只记状态码、头与 body。
  const call = async (path) => {
    const out = { status: 0, headers: {}, body: '' }
    const res = {
      writeHead(status, headers) {
        out.status = status
        out.headers = headers ?? {}
      },
      end(body) {
        out.body = String(body ?? '')
      }
    }
    await routes[0].handler({ url: path }, res)
    return out
  }

  const page = await call('/better-debug/index.html')
  check(
    'registerPanel: /better-debug/index.html 返回真实页面（不是 404 空框）',
    page.status === 200 && page.body.includes('<html') && page.body.length > 2000,
    'status=' + page.status + ' bytes=' + page.body.length
  )
  check(
    'registerPanel: 页面禁用缓存（否则面板会一直显示旧数据）',
    page.headers['cache-control'] === 'no-store',
    'cache-control=' + page.headers['cache-control']
  )
  // 面板页是纯内联（无 src= / href= / @import / url()），CSP 该收到最紧一档；
  // nosniff 防 /better-debug/api 的 JSON 被嗅探成 HTML 执行（响应体里有会话 id 与报错样本）。
  const csp = page.headers['content-security-policy'] ?? ''
  check(
    'registerPanel: 页面带 CSP 且关掉外部资源（default-src none + 内联 style/script + connect-src self）',
    csp.includes("default-src 'none'") &&
      csp.includes("script-src 'unsafe-inline'") &&
      csp.includes("style-src 'unsafe-inline'") &&
      csp.includes("connect-src 'self'"),
    'csp=' + csp
  )
  check(
    'registerPanel: 页面与 API 都带 nosniff（JSON 不能被当 HTML 嗅探执行）',
    page.headers['x-content-type-options'] === 'nosniff',
    'page nosniff=' + page.headers['x-content-type-options']
  )

  const api = await call('/better-debug/api')
  let parsed
  try {
    parsed = JSON.parse(api.body)
  } catch {
    parsed = void 0
  }
  check(
    'registerPanel: /better-debug/api 返回可解析的 JSON 聚合（日志不存在也不炸）',
    api.status === 200 && parsed !== void 0 && parsed.log?.exists === false && parsed.thresholds?.A === 3,
    'status=' + api.status + ' exists=' + parsed?.log?.exists + ' A=' + parsed?.thresholds?.A
  )
  check(
    'registerPanel: API 的阈值来自 getConfig()（不是写死的默认）',
    parsed?.thresholds?.B === 2 && parsed?.thresholds?.C === 2 && parsed?.budget === 3 && parsed?.window === 6,
    'B=' + parsed?.thresholds?.B + ' budget=' + parsed?.budget + ' window=' + parsed?.window
  )

  const raw = await call('/better-debug/api?raw=1')
  // 断言**常量本身**，不写死数字：过去这里钉死 `"version": 3`，于是常量涨到 4 时
  // 测试红在「版本号不对」而不是「契约变了」—— 那条信息没有用。
  // 真正要守住的是「raw=1 回的是版本探针，且版本号与导出常量一致」。
  check(
    'registerPanel: raw=1 回版本探针，版本号与 PANEL_API_VERSION 一致',
    raw.status === 200 &&
      raw.body.includes('"version": ' + PANEL_API_VERSION) &&
      raw.body.includes('"id": "dsh-better-debug"') &&
      PANEL_API_VERSION >= 4,
    'status=' + raw.status + ' version=' + PANEL_API_VERSION
  )

  const miss = await call('/better-debug/nope')
  check(
    'registerPanel: 未匹配的路径回 404 JSON，不是 HTML',
    miss.status === 404 && miss.body.includes('not-found') && miss.headers['content-type'].includes('application/json'),
    'status=' + miss.status
  )

  // 热重载：第二次注册必须把上一代的路由摘掉，否则 prefixes 里会堆同名路由。
  registerPanel(ctx, () => cfg)
  check(
    'registerPanel: 第二次注册摘掉上一代路由（热重载不堆叠）',
    routes.length === 1 && prefixes.size === 1,
    'routes=' + routes.length + ' prefixes=' + prefixes.size
  )
  // 再模拟「上一代没记 disposer」的旧版本：手塞一条陈旧路由进 prefixes。
  // 新代码必须先删同名 key 再注册，否则路由表里会同时存在新旧两条 handler。
  const stale = { kind: 'prefix', path: '/better-debug', handler: async () => 'stale' }
  prefixes.set('/better-debug', stale)
  registerPanel(ctx, () => cfg)
  check(
    'registerPanel: 上一代没留 disposer 时也能从 prefixes 里删掉同名路由',
    prefixes.size === 1 && prefixes.get('/better-debug') !== stale,
    'prefixes=' + prefixes.size + ' replaced=' + (prefixes.get('/better-debug') !== stale)
  )
}

// ── 14b. 面板路由的准入闸
//
// webServer.register 只负责路由，鉴权要插件自己调 connection.requestRejection ——
// dsh-host-open-in-app 与 dsh-experimental-inspector 都这么做。少了这一步，面板就成了
// 整条 web 面上唯一不要凭证的路径：2026-11-26 实测本机 dsh web 被 relay 暴露到公网后，
// `https://<instance>.dsh-market.com/` 是 401，而 `/better-debug/api` 是 200，
// 返回真实会话 id、报错样本与日志绝对路径。
{
  // 假 connection：只实现 requestRejection，按请求上带的 cookie 头决定拒绝码。
  const makeCtx = (requestRejection) => {
    const routes = []
    const prefixes = new Map()
    const services = new Map()
    if (requestRejection !== void 0) services.set('connection', { requestRejection })
    return {
      webServer: {
        prefixes,
        register(route) {
          routes.push(route)
          prefixes.set(route.path, route)
          return () => { routes.splice(routes.indexOf(route), 1); prefixes.delete(route.path) }
        }
      },
      get(name) {
        return services.get(name)
      },
      effect(run) {
        run()
      },
      routes
    }
  }

  const callWith = async (route, req) => {
    const out = { status: 0, headers: {}, body: '' }
    const res = {
      writeHead(status, headers) {
        out.status = status
        out.headers = headers ?? {}
      },
      end(body) {
        out.body = String(body ?? '')
      }
    }
    await route.handler(req, res)
    return out
  }

  // 有 connection 服务：宿主说 401 就必须 401，且不能泄漏面板内容。
  const guarded = makeCtx((req) => (req.headers?.cookie === 'ok' ? 0 : 401))
  registerPanel(guarded, () => ({ logFile: '' }))
  const route = guarded.routes[0]
  const denied = await callWith(route, { url: '/better-debug/api', headers: {} })
  check(
    '面板准入: 无凭证时 /better-debug/api 回 401，不返回任何日志内容',
    denied.status === 401 && denied.body === 'authentication required',
    'status=' + denied.status + ' body=' + denied.body
  )
  check(
    '面板准入: 401 响应体是纯文本且带 nosniff（拒绝页也不许被嗅探执行）',
    denied.headers['content-type'].includes('text/plain') && denied.headers['x-content-type-options'] === 'nosniff',
    'type=' + denied.headers['content-type'] + ' nosniff=' + denied.headers['x-content-type-options']
  )
  const pageDenied = await callWith(route, { url: '/better-debug/index.html', headers: {} })
  check(
    '面板准入: 页面同样要过闸（不能只挡 API 放行 HTML）',
    pageDenied.status === 401 && !pageDenied.body.includes('<html'),
    'status=' + pageDenied.status + ' bytes=' + pageDenied.body.length
  )
  const allowed = await callWith(route, { url: '/better-debug/api?raw=1', headers: { cookie: 'ok' } })
  check(
    '面板准入: 宿主放行时照常返回（闸不改变正常路径）',
    allowed.status === 200,
    'status=' + allowed.status
  )

  // Host/Origin 不合规：宿主回 403，body 也要区分开。
  const forbidden = makeCtx(() => 403)
  registerPanel(forbidden, () => ({ logFile: '' }))
  const blocked = await callWith(forbidden.routes[0], { url: '/better-debug/api', headers: { host: 'evil.example' } })
  check(
    '面板准入: 宿主判 403 时回 forbidden（与 401 区分，便于排查是 Host 还是 cookie）',
    blocked.status === 403 && blocked.body === 'forbidden',
    'status=' + blocked.status + ' body=' + blocked.body
  )

  // 没有 connection 服务（headless profile、单测假 ctx）：恒放行，面板仍可用。
  const bare = makeCtx(void 0)
  registerPanel(bare, () => ({ logFile: '' }))
  const open = await callWith(bare.routes[0], { url: '/better-debug/api?raw=1', headers: {} })
  check(
    '面板准入: 没有 connection 服务时恒放行（headless profile 不被自家闸关掉）',
    open.status === 200,
    'status=' + open.status
  )
  check(
    '面板准入: 服务缺 requestRejection 方法时也恒放行（不因宿主版本差异炸掉面板）',
    createRequestGate({ get: () => ({}) })({}) === 0,
    'gate=' + createRequestGate({ get: () => ({}) })({})
  )
  // 服务晚到：注册时 connection 还不存在，请求时才起来 —— 闸必须那时才读，
  // 否则会永久退化成恒放行（没有任何信号）。
  const late = new Map()
  const lateCtx = { get: (name) => late.get(name) }
  const lateGate = createRequestGate(lateCtx)
  const before = lateGate({ headers: {} })
  late.set('connection', { requestRejection: () => 401 })
  const after = lateGate({ headers: {} })
  check(
    '面板准入: connection 服务晚于面板注册就绪时，闸在请求时才读、仍然生效',
    before === 0 && after === 401,
    'before=' + before + ' after=' + after
  )
}

// ── 15. createLogWriter：轮转、最老一份被丢弃、目录只 mkdir 一次（P1-10 / A12）
{
  const base = join(tmpdir(), 'better-debug-writer-' + process.pid + '-' + Date.now())
  const logFile = join(base, 'nested', 'better-debug.log')
  const warns = []
  const ctx = { logger: { warn: (line) => warns.push(line) } }
  const line = (index) => 'apply pid=1 logFile=x A=3 B=2 C=3 seq=' + index
  const readAll = (path) => readFileSync(path, 'utf8').split('\n').filter((row) => row.length > 0)

  // 15a logFile 为空串 = 显式关闭：不建目录、不写、不 warn。
  const off = createLogWriter({ cfg: { logFile: '', logMaxBytes: 1024, logKeep: 2 }, ctx })
  await off.record(line(0))
  check('createLogWriter: logFile 为空串时什么都不做', warns.length === 0 && !existsSync(base))

  // 15b 首次写自动建多级目录（A12 只建一次的前提是先建起来）。
  const writer = createLogWriter({ cfg: { logFile, logMaxBytes: 1024, logKeep: 2 }, ctx })
  await writer.record(line(1))
  await writer.record(line(2))
  check(
    'createLogWriter: 首次写自动建多级目录并追加两行',
    existsSync(join(base, 'nested')) && readAll(logFile).length === 2,
    'lines=' + readAll(logFile).length
  )

  // 15c 游标从 stat 补上：新实例不知道已有长度，到量就先轮转再写。
  const rotator = createLogWriter({ cfg: { logFile, logMaxBytes: 1, logKeep: 2 }, ctx })
  await rotator.record(line(3))
  check(
    'createLogWriter: 超过 logMaxBytes 先轮转再写，旧内容进 .1',
    existsSync(logFile + '.1') && readAll(logFile + '.1').at(-1).includes('seq=2') && readAll(logFile).at(-1).includes('seq=3'),
    'main=' + JSON.stringify(readAll(logFile))
  )

  // 15d logKeep 是保留份数上限：连续轮转后最老的一份被丢弃，不会出现 .3。
  for (let index = 4; index <= 6; index += 1) await rotator.record(line(index))
  check(
    'createLogWriter: 轮转到 logKeep 份后最老一份被丢弃（不生成 .3）',
    existsSync(logFile + '.2') && !existsSync(logFile + '.3'),
    'has1=' + existsSync(logFile + '.1') + ' has2=' + existsSync(logFile + '.2') + ' has3=' + existsSync(logFile + '.3')
  )

  // 15e A12：目录建过就不再 mkdir。删掉目录后写一次必须失败 —— 若每条都 mkdir，
  // 这里会被重新建出来，写成功、warn 为 0，A12 就白改了。
  rmSync(join(base, 'nested'), { recursive: true, force: true })
  const beforeWarns = warns.length
  await rotator.record(line(7))
  check(
    'createLogWriter: 目录被删后不重建（mkdir 只在第一次做）',
    warns.length === beforeWarns + 1 && !existsSync(logFile),
    'warns=' + (warns.length - beforeWarns) + ' exists=' + existsSync(logFile)
  )

  // 15f 失败后把目录/游标打回未知：下一次写自愈（mkdir 重试一次，游标重新 stat）。
  await rotator.record(line(8))
  check(
    'createLogWriter: 写失败后状态打回，下一次写自愈',
    existsSync(logFile) && readAll(logFile).length === 1 && readAll(logFile)[0].includes('seq=8'),
    'lines=' + readAll(logFile).length
  )

  // 15g 落盘失败只 warn 一次：logFile 指向一个目录，appendFile 必然失败。
  const doomed = join(base, 'is-a-dir.log')
  mkdirSync(doomed, { recursive: true })
  const badWarns = []
  const bad = createLogWriter({
    cfg: { logFile: doomed, logMaxBytes: 64 * 1024, logKeep: 2 },
    ctx: { logger: { warn: (row) => badWarns.push(row) } }
  })
  await bad.record(line(9))
  await bad.record(line(10))
  await bad.record(line(11))
  check('createLogWriter: 持续写失败只 warn 一次', badWarns.length === 1, 'warns=' + badWarns.length)

  rmSync(base, { recursive: true, force: true })
}

// ── 16. readAggregate 增量解析：只读新增、变小重来、多字节不切坏（P1-10）
{
  const dir = join(tmpdir(), 'better-debug-read-' + process.pid + '-' + Date.now())
  mkdirSync(dir, { recursive: true })
  const at = '2026-11-07T02:00:00.000Z '
  const injectLine = (inj, sample) =>
    at + 'inject session=s1 turn=1 step=1 signals=C chars=10 files=1 worstEdits=0 worstStreak=0 worstErrors=0 searched=false measured=no inj=' + inj + ' sample=' + sample + '\n'
  const Q = String.fromCharCode(34)
  const quoted = (text) => Q + text + Q

  const logFile = join(dir, 'a.log')
  writeFileSync(logFile, injectLine('i1', quoted('a')) + injectLine('i2', quoted('b')), 'utf8')
  const first = readAggregate(logFile, {})
  check(
    'readAggregate: 首次全量解析，bytes 是文件总字节数',
    first.log.lines === 2 && first.log.bytes === statSync(logFile).size && first.injects.total === 2,
    'lines=' + first.log.lines + ' bytes=' + first.log.bytes
  )

  appendFileSync(logFile, injectLine('i3', quoted('c')), 'utf8')
  const second = readAggregate(logFile, {})
  check(
    'readAggregate: 追加后只解析新增，累计行数与总字节同步增长',
    second.log.lines === 3 && second.injects.total === 3 && second.log.bytes === statSync(logFile).size,
    'lines=' + second.log.lines + ' bytes=' + second.log.bytes
  )

  // 同一路径变短 = 被截断或被换掉，必须丢掉旧记录重读，不能把旧行留在聚合里。
  writeFileSync(logFile, injectLine('i9', quoted('z')), 'utf8')
  const shrunk = readAggregate(logFile, {})
  check(
    'readAggregate: 文件变小就重置缓存，不残留旧行',
    shrunk.log.lines === 1 && shrunk.injects.total === 1 && shrunk.recent.at(-1).inj === 'i9',
    'lines=' + shrunk.log.lines + ' inj=' + (shrunk.recent.at(-1) || {}).inj
  )

  // 多字节字符跨块：tail 存字节不存字符串。若先解码再切，半个「中」会变成 U+FFFD。
  const wideFile = join(dir, 'b.log')
  const wide = Buffer.from(injectLine('i4', quoted('中文')), 'utf8')
  const cut = wide.indexOf(Buffer.from('中', 'utf8')) + 1
  writeFileSync(wideFile, wide.subarray(0, cut))
  const partial = readAggregate(wideFile, {})
  check(
    'readAggregate: 半个多字节字符只留在 tail，不产出坏行',
    partial.log.lines === 0 && partial.log.bytes === cut,
    'lines=' + partial.log.lines + ' bytes=' + partial.log.bytes
  )
  appendFileSync(wideFile, wide.subarray(cut))
  const whole = readAggregate(wideFile, {})
  check(
    'readAggregate: 补齐后解析出完整样本（tail 存字节不存字符串）',
    whole.log.lines === 1 && whole.recent.at(-1).sample === '中文' && whole.log.bytes === wide.length,
    'lines=' + whole.log.lines + ' sample=' + JSON.stringify((whole.recent.at(-1) || {}).sample)
  )

  // 轮转：主文件被换掉（更短的新文件），缓存必须按新文件重来。
  const rotFile = join(dir, 'c.log')
  writeFileSync(rotFile, injectLine('r1', quoted('1')) + injectLine('r2', quoted('2')) + injectLine('r3', quoted('3')), 'utf8')
  readAggregate(rotFile, {})
  renameSync(rotFile, rotFile + '.1')
  writeFileSync(rotFile, injectLine('r9', quoted('9')), 'utf8')
  const afterRotate = readAggregate(rotFile, {})
  check(
    'readAggregate: 轮转后主文件变小即重置，只读新文件',
    afterRotate.log.lines === 1 && afterRotate.injects.total === 1 && afterRotate.recent.at(-1).inj === 'r9',
    'lines=' + afterRotate.log.lines + ' inj=' + (afterRotate.recent.at(-1) || {}).inj
  )

  rmSync(dir, { recursive: true, force: true })
}
// ── 17. cite 行：模型自己写的话有没有复现那条注入的具体观察
//
// 这一节守的是「因果不能靠猜」这条线。面板过去的观测量只有「提示后第一个动作」，
// 而那个数在统计上和碰巧无法区分（真机实测 16.7% vs 基础概率 17.5%，p = 1.000）。
// 引用判定是唯一能反驳「碰巧」的读数，所以它的解析、去重、三态都必须逐条钉住。
{
  const citeLine = (inj, quoted, hits, grams) =>
    `2026-12-04T01:00:00.000Z cite session=s-1 turn=1 step=3 inj=${inj} after=C quoted=${quoted} grams=${hits}/${grams} ratio=0.182`
  const injectLine = (inj) =>
    `2026-12-04T00:59:00.000Z inject session=s-1 turn=1 step=3 signals=C inj=${inj} chars=300 tokens=200 files=1 worstEdits=1 worstStreak=1 worstErrors=0 searched=false measured=no`

  const parsed = parseLine(citeLine('i1', 'yes', 8, 44))
  check(
    'parseLine 认 cite：quoted/grams 两段都解出来',
    parsed.kind === 'cite' && parsed.quoted === true && parsed.hits === 8 && parsed.grams === 44 && parsed.after === 'C',
    JSON.stringify({ kind: parsed.kind, quoted: parsed.quoted, hits: parsed.hits, grams: parsed.grams })
  )
  const parsedNo = parseLine(citeLine('i1', 'no', 0, 44))
  check('parseLine 认 cite：quoted=no 与 quoted=yes 必须分开', parsedNo.quoted === false && parsedNo.hits === 0, `quoted=${parsedNo.quoted}`)

  // 去重：同一个 inj 只认第一次判定。日志被拼接 / 轮转重叠时会出现重复行，
  // 按行累加会让分母涨得比注入数快 —— 「引用率」的分母就不再是注入了。
  const dup = aggregate(parseLog([injectLine('i1'), citeLine('i1', 'yes', 8, 44), citeLine('i1', 'no', 0, 44)].join('\n')), {})
  check(
    '聚合：同一个 inj 的 cite 只记第一次（分母不随重复行增长）',
    dup.citation.judged === 1 && dup.citation.quoted === 1 && dup.citation.rate === 1,
    `judged=${dup.citation.judged} quoted=${dup.citation.quoted} rate=${dup.citation.rate}`
  )

  // 三态：没有 cite 行的注入，表格里必须是「—」而不是「否」。
  // 「还没开口」与「说了但没引用」混在一起，会把引用率凭空压低。
  const mixed = aggregate(
    parseLog([injectLine('i1'), citeLine('i1', 'yes', 8, 44), injectLine('i2')].join('\n')),
    {}
  )
  const row = (inj) => mixed.recent.find((r) => r.inj === inj) || {}
  check(
    '聚合：没有 cite 行的注入 → recent.cited 是 null（三态，不是 false）',
    row('i1').cited === true && row('i2').cited === null,
    `i1=${row('i1').cited} i2=${row('i2').cited}`
  )

  // 没有可判定样本时 rate 必须是 null 而不是 0：老日志（v0.3.7 之前）没有 cite 行，
  // 面板该说「还没开始记」，不能说「引用率 0%」—— 那是在编一个观测结果。
  const empty = aggregate(parseLog(injectLine('i1')), {})
  check(
    '聚合：没有任何 cite 行 → citation.rate 为 null（不是 0）',
    empty.citation.judged === 0 && empty.citation.rate === null,
    `judged=${empty.citation.judged} rate=${empty.citation.rate}`
  )

  // 命中比例要按 gram 加权，不能只看「引用/没引用」：
  // 「44 个独有 gram 里中 2 个」与「5 个里中 1 个」都算 quoted=true，
  // 但前者明显只是擦到边。hits/grams 分开累加才能看出这个差别。
  const weighted = aggregate(
    parseLog([injectLine('i1'), citeLine('i1', 'yes', 2, 44), injectLine('i2'), citeLine('i2', 'yes', 5, 5)].join('\n')),
    {}
  )
  check(
    '聚合：引用强度按 gram 加权（hits/grams 分别累加）',
    weighted.citation.judged === 2 && weighted.citation.quoted === 2 &&
      weighted.citation.hits === 7 && weighted.citation.grams === 49 &&
      Math.abs(weighted.citation.ratio - 7 / 49) < 1e-9,
    `hits=${weighted.citation.hits} grams=${weighted.citation.grams} ratio=${weighted.citation.ratio}`
  )
}

// ── 19. L1 观测面的三类行：watch / watch-degraded 的解析与聚合
//
// 这一节守的是 0.4.0 的核心可观测性：日志里「没有 watch 行」既可能是没改动，
// 也可能是扫描一直瞎了 —— 两者的处置完全不同（后者要降级告警）。所以三个数
// 必须能分别读出来：看见了多少次写入、有没有降级、降级原因。
{
  const w = parseLine(
    '2026-12-11T03:05:51.510Z watch session=s-1 step=6 writes=3 paths=4 total=7 blind=3 source=fs-fingerprint'
  )
  check(
    'parseLine 认 watch：writes/total/blind/source 都要解出来',
    w.kind === 'watch' && w.writes === 3 && w.total === 7 && w.blind === 3 && w.source === 'fs-fingerprint',
    JSON.stringify({ kind: w.kind, writes: w.writes, total: w.total, blind: w.blind, source: w.source })
  )

  const d = parseLine(
    '2026-12-11T03:05:51.520Z watch-degraded session=s-1 step=1 reason=too-large maxFiles=100 maxDepth=12'
  )
  check(
    'parseLine 认 watch-degraded：reason 与上限都要解出来',
    d.kind === 'watch-degraded' && d.reason === 'too-large' && d.maxFiles === 100 && d.maxDepth === 12,
    JSON.stringify({ kind: d.kind, reason: d.reason, maxFiles: d.maxFiles })
  )

  const scanFailed = parseLine(
    '2026-12-11T03:05:51.520Z watch-degraded session=s-1 step=2 reason=scan-failed error=ENOENT'
  )
  check(
    'parseLine 认 watch-degraded：scan-failed 带 error= 也能解',
    scanFailed.reason === 'scan-failed' && scanFailed.error === 'ENOENT',
    JSON.stringify({ reason: scanFailed.reason, error: scanFailed.error })
  )

  const degradedLine = '2026-12-11T03:05:51.520Z watch-degraded session=s-1 step=1 reason=too-large maxFiles=100 maxDepth=12'
  const log = [
    '2026-12-11T03:05:51.000Z apply pid=1 logFile=x A=4 B=2 C=4 budget=3 window=6 panel=true F=4/3 O=3 P=3 M=2/1 logMax=2097152 logKeep=2',
    '2026-12-11T03:05:51.510Z watch session=s-1 step=3 writes=2 paths=2 total=2 blind=2 source=fs-fingerprint',
    '2026-12-11T03:05:51.515Z watch session=s-1 step=4 writes=1 paths=1 total=3 blind=3 source=fs-fingerprint',
    degradedLine,
    degradedLine,
    '2026-12-11T03:05:51.600Z inject session=s-1 turn=1 step=5 signals=C inj=abc chars=180 tokens=150 files=3 worstEdits=2 worstStreak=1 worstErrors=0 searched=false measured=no'
  ].join('\n')
  const agg = aggregate(parseLog(log))
  check(
    '聚合：watch 累计写在 log.watch（writes/steps 分开累加）',
    agg?.ok === true && agg.log?.watch?.writes === 3 && agg.log?.watch?.steps === 2,
    JSON.stringify(agg?.log?.watch)
  )
  check(
    '聚合：watch-degraded 只记第一条原因（重复行不刷屏）',
    agg?.log?.watch?.degraded === 2 && agg?.log?.watch?.degradedReason === 'too-large',
    JSON.stringify({ degraded: agg?.log?.watch?.degraded, reason: agg?.log?.watch?.degradedReason })
  )

  // 反向：没有 watch 行时必须是 0 / 空，而不是 undefined 或 NaN —— 面板要能直接渲染。
  const bare = aggregate(parseLog(
    '2026-12-11T03:05:51.000Z apply pid=1 logFile=x A=4 B=2 C=4 budget=3 window=6 panel=true F=4/3 O=3 P=3 M=2/1 logMax=2097152 logKeep=2'
  ))
  check(
    '反向：没有 watch 行时 log.watch 是 0/空字符串（不是 undefined/NaN）',
    bare?.log?.watch?.writes === 0 && bare?.log?.watch?.degraded === 0 && bare?.log?.watch?.degradedReason === '',
    JSON.stringify(bare?.log?.watch)
  )
}

// ── 19b. L1 的另两类行：watch-abort（时间性失明）与 watch-gap（turn 间隙）
//
// 这三类必须分开，因为处置完全不同：
//   · watch-degraded —— 结构性（目录太大 / 太深 / 抛错），按会话永久生效；
//   · watch-abort    —— 时间性（这一步被预算砍断），结果丢弃、下一步重试，多数自愈；
//   · watch-gap      —— 不是失明，是跨 turn 的那次 diff 收了多少（seen = skipped + kept）。
// 前两类若合成一类，面板会把一次偶发慢盘说成「此后不再观测」—— 那是谎报。
{
  const a = parseLine(
    '2026-12-11T03:05:51.530Z watch-abort session=s-2 step=3 reason=budget elapsed=312ms budget=300ms files=62'
  )
  check(
    'parseLine 认 watch-abort：reason/elapsed/budget/files 都要解出来',
    a.kind === 'watch-abort' && a.reason === 'budget' && a.elapsed === 312 && a.budget === 300 && a.files === 62,
    JSON.stringify({ kind: a.kind, reason: a.reason, elapsed: a.elapsed, budget: a.budget, files: a.files })
  )

  const g = parseLine('2026-12-11T03:05:51.540Z watch-gap session=s-2 step=1 fromTurn=1 seen=2 skipped=1 kept=1')
  check(
    'parseLine 认 watch-gap：seen/skipped/kept 三项都要解出来',
    g.kind === 'watch-gap' && g.fromTurn === 1 && g.seen === 2 && g.skipped === 1 && g.kept === 1,
    JSON.stringify({ kind: g.kind, fromTurn: g.fromTurn, seen: g.seen, skipped: g.skipped, kept: g.kept })
  )

  // 聚合：abort 单独计数，绝不能落进 degraded —— 否则「偶发」被读成「永久」。
  const agg = aggregate(parseLog([
    '2026-12-11T03:05:51.000Z apply pid=1 logFile=x A=4 B=2 C=4 budget=3 window=6 panel=true F=4/3 O=3 P=3 M=2/1 logMax=2097152 logKeep=2',
    '2026-12-11T03:05:51.530Z watch-abort session=s-2 step=3 reason=budget elapsed=312ms budget=300ms files=62',
    '2026-12-11T03:05:51.531Z watch-abort session=s-2 step=4 reason=budget elapsed=318ms budget=300ms files=62',
    '2026-12-11T03:05:51.540Z watch-gap session=s-2 step=1 fromTurn=1 seen=5 skipped=3 kept=2',
    '2026-12-11T03:05:52.540Z watch-gap session=s-2 step=1 fromTurn=2 seen=1 skipped=0 kept=1'
  ].join('\n')))
  check(
    '聚合：watch-abort 单独计数（不落进 degraded）',
    agg?.log?.watch?.aborts === 2 && agg?.log?.watch?.degraded === 0,
    JSON.stringify({ aborts: agg?.log?.watch?.aborts, degraded: agg?.log?.watch?.degraded })
  )
  check(
    '聚合：watch-gap 的 kept / skipped / runs 分别累加',
    agg?.log?.watch?.gapRuns === 2 && agg?.log?.watch?.gapKept === 3 && agg?.log?.watch?.gapSkipped === 3,
    JSON.stringify({ runs: agg?.log?.watch?.gapRuns, kept: agg?.log?.watch?.gapKept, skipped: agg?.log?.watch?.gapSkipped })
  )
  // 反向：只有 abort 没有 degraded 时，degradedReason 必须是空串 —— 面板不能凭 abort 报降级。
  check(
    '反向：只有 abort 时 degradedReason 仍为空（不谎报结构性降级）',
    agg?.log?.watch?.degradedReason === '',
    JSON.stringify(agg?.log?.watch?.degradedReason)
  )
}

// ── 19b2. watch-removed：删除被看见，但不推盲改
//
// 0.4.3 的真机误报：`rm -f .probe_body*.py pipeline/pipe.py.bak-20261213` 清掉 5 个
// 临时文件（正是 AGENTS.md C2 要求的收尾清场），下一步 diff 把 5 个消失的路径
// 塞进 changed → `blind=5` → C 开口。现在删除单独成行：可见、但不计数。
//
// 面板这一侧的义务是「别让它静默」—— 如果 rm 之后 watch 行消失而面板什么都不说，
// 「删了却没人知道」和「插件根本没看见」就长得一模一样。
{
  const r = parseLine(
    '2026-12-11T03:05:51.550Z watch-removed session=s-4 step=16 removed=5 paths=5 source=fs-fingerprint'
  )
  check(
    'parseLine 认 watch-removed：removed / paths / source 都要解出来',
    r.kind === 'watch-removed' && r.removed === 5 && r.paths === 5 && r.source === 'fs-fingerprint',
    JSON.stringify({ kind: r.kind, removed: r.removed, paths: r.paths, source: r.source })
  )

  const agg = aggregate(parseLog([
    '2026-12-11T03:05:51.000Z apply pid=1 logFile=x A=4 B=2 C=4 budget=3 window=6 panel=true F=4/3 O=3 P=3 M=2/1 logMax=2097152 logKeep=2',
    '2026-12-11T03:05:51.540Z watch-removed session=s-4 step=15 removed=3 paths=3 source=fs-fingerprint',
    '2026-12-11T03:05:51.550Z watch-removed session=s-4 step=16 removed=5 paths=5 source=fs-fingerprint',
    '2026-12-11T03:05:51.560Z watch session=s-4 step=17 writes=1 paths=1 total=1 blind=1 source=fs-fingerprint'
  ].join('\n')))
  check(
    '聚合：watch-removed 累计到 removed / removedSteps',
    agg?.log?.watch?.removed === 8 && agg?.log?.watch?.removedSteps === 2,
    JSON.stringify({ removed: agg?.log?.watch?.removed, steps: agg?.log?.watch?.removedSteps })
  )
  // 核心反向守卫：删除绝不能混进 writes / blind —— 混进去就是 0.4.3 那条误报。
  check(
    '反向：删除不落进 watch.writes / watch.steps（否则 rm 清场会顶穿 C 的阈值）',
    agg?.log?.watch?.writes === 1 && agg?.log?.watch?.steps === 1,
    JSON.stringify({ writes: agg?.log?.watch?.writes, steps: agg?.log?.watch?.steps })
  )

  // 页面必须真的把这句说出来。聚合器多出两个字段而页面从不读，等于删除依旧是
  // 「静默」的 —— 那正是这条改动要消除的状态。断言按源码（页面脚本在浏览器里跑），
  // 和 11g 同一套办法：只要求「读了 removedSteps 并拼进 watchNote」。
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8')
  const rendered = /watch\.removedSteps\s*>\s*0[\s\S]{0,400}?删除不计入盲改/.test(html)
  check('页面把「看见删除但不计盲改」这句话说出来（否则删除仍然是静默的）', rendered, `found=${rendered}`)
}


// ── 19c. watch-slow：超预算但结果完整（未定性，不降级）
//
// 这一类的存在理由是一条实测事故：41 个文件的一次扫描花了 303 ms（预算 300，
// 超 3 ms），整个会话的观测面被永久关掉 —— 而稳态成本只有 4–13 ms。
// 把「一次慢」当「结构性超标」，等于把「插件瞎了」记成「没事发生」。
//
// 三类必须分开：
//   · watch-slow     —— 看见了，只是慢；结果照常采用；
//   · watch-abort    —— 这一步没看见（被砍断），下一步重试；
//   · watch-degraded —— 此后一直看不见（结构性 / 连击达标）。
{
  const s = parseLine(
    '2026-12-11T03:05:51.520Z watch-slow session=s-3 step=1 elapsed=303ms budget=300ms files=41 strikes=1/3'
  )
  check(
    'parseLine 认 watch-slow：elapsed / budget / files / strikes 都要解出来',
    s.kind === 'watch-slow' && s.elapsed === 303 && s.budget === 300 && s.files === 41 && s.strikes === '1/3',
    JSON.stringify({ kind: s.kind, elapsed: s.elapsed, budget: s.budget, files: s.files, strikes: s.strikes })
  )

  const aggSlow = aggregate(parseLog([
    '2026-12-11T03:05:51.000Z apply pid=1 logFile=x A=4 B=2 C=4 budget=3 window=6 panel=true F=4/3 O=3 P=3 M=2/1 logMax=2097152 logKeep=2',
    '2026-12-11T03:05:51.520Z watch-slow session=s-3 step=1 elapsed=303ms budget=300ms files=41 strikes=1/3',
    '2026-12-11T03:05:52.520Z watch-slow session=s-3 step=2 elapsed=512ms budget=300ms files=41 strikes=2/3'
  ].join('\n')))
  check(
    '聚合：watch-slow 单独计数，不落进 degraded / aborts',
    aggSlow?.log?.watch?.slows === 2 &&
      aggSlow?.log?.watch?.degraded === 0 &&
      aggSlow?.log?.watch?.aborts === 0,
    JSON.stringify({
      slows: aggSlow?.log?.watch?.slows,
      degraded: aggSlow?.log?.watch?.degraded,
      aborts: aggSlow?.log?.watch?.aborts
    })
  )
  check(
    '聚合：watch-slow 记下最慢一次（面板要说「最慢 N ms」）',
    aggSlow?.log?.watch?.slowMax === 512,
    JSON.stringify(aggSlow?.log?.watch?.slowMax)
  )
  // 反向：slow 不是失明 —— 不能凭它报降级。
  check(
    '反向：只有 watch-slow 时 degradedReason 仍为空（慢 ≠ 瞎）',
    aggSlow?.log?.watch?.degradedReason === '',
    JSON.stringify(aggSlow?.log?.watch?.degradedReason)
  )
}

// ── 执行账本端到端：真实 heredoc 恢复确认测量，候选只观察不清账。
{
  const logFile = join(tmpdir(), `better-debug-ledger-${process.pid}-${Date.now()}.log`)
  const listeners = new Map()
  const ctx = {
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
      const step = async (i) => (i >= cbs.length ? next() : cbs[i](...args, () => step(i + 1)))
      return step(0)
    }
  }
  apply(ctx, { logFile, panel: false })
  const session = { id: 'sess-ledger', header: { cwd: 'C:/work', origin: 'user', delegationDepth: 0 } }
  const agent = { session, status: 'running' }
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 35 } })
  await ctx.emitWaterfall('agent/pre-step', { agent, turn: 35, step: 40, signal: { aborted: false } }, () => ({ kind: 'enter', messages: [] }))
  await ctx.emitWaterfall('fs/write-intent', 'C:/work/src/a.js', { agent }, () => ({ ok: true }))
  const command = [
    '/root/comfyenv/bin/python - <<"PY"',
    "from pathlib import Path",
    "assert Path('/tmp/example').exists()",
    'PY'
  ].join('\n')
  const emitCall = async (callId, command) => {
    await ctx.emitPlain('session/event', session, {
      type: 'tool/call', data: { turn: 35, step: 41, callId, name: 'ops_bash', arguments: { command } }
    })
    await ctx.emitPlain('session/event', session, {
      type: 'tool/result', data: { turn: 35, step: 41, message: {
        source: { kind: 'tool', callId }, isError: false,
        content: [{ type: 'text', text: 'verification finished with status ok [exit code: 0]' }]
      } }
    })
  }
  await emitCall('ledger-confirmed', command)
  await emitCall('ledger-candidate', '/root/comfyenv/bin/python - <<"PY"\nprint(1)\nPY')
  await emitCall('ledger-ordinary', 'ls -la')
  await ctx.emitPlain('session/event', session, { type: 'turn/end', data: { turn: 35 } })
  const ready = await readLogWhenReady(logFile, [{ kind: 'execution', min: 3 }, 'measure'])
  const records = parseLog(ready.text)
  const executions = records.filter((r) => r.kind === 'execution')
  const measured = records.filter((r) => r.kind === 'measure')
  const confirmed = executions.find((r) => r.callId === 'ledger-confirmed')
  const candidate = executions.find((r) => r.callId === 'ledger-candidate')
  check('真实 Python stdin 断言恢复为 confirmed 测量',
    confirmed?.status === 'confirmed' && confirmed.ok === true &&
      measured.length === 1 && measured[0].callId === 'ledger-confirmed' &&
      // 生产序列化 args/cwd/text 都带空格与引号；scanFields 必须完整往返。
      confirmed.args.command === command && confirmed.cwd === 'C:/work' &&
      confirmed.text.includes('status ok') && measured[0].cleared === 1,
    `execution=${confirmed?.status} measures=${measured.length} cleared=${measured[0]?.cleared}`)
  check('普通 stdin 探针仅 candidate，且不产生确认测量',
    candidate?.status === 'candidate' && candidate.ok === true && measured.length === 1,
    `candidate=${candidate?.status} measures=${measured.length}`)
  check('普通 ls 保留执行事实但明确不是测量',
    executions.find((r) => r.callId === 'ledger-ordinary')?.status === 'not-measurement' &&
      executions.length === 3,
    `executions=${executions.length}`)
  const healthy = aggregate(records, { logFile, exists: true, bytes: ready.text.length })
  check('确认执行与 measure 成对时 telemetryAnomaly=0',
    healthy.telemetryAnomaly === 0, `anomaly=${healthy.telemetryAnomaly}`)
  try { rmSync(logFile, { force: true }) } catch {}
}

// ── 精确 inj 优先；没有 inj 的旧 measure 行仍按 session+turn 回填。
{
  const text = [
    '2026-11-11T00:00:00.000Z inject session=s-1 turn=1 step=1 signals=C inj=old chars=1 measured=no',
    '2026-11-11T00:00:01.000Z inject session=s-1 turn=1 step=2 signals=C inj=new chars=1 measured=no',
    '2026-11-11T00:00:02.000Z measure session=s-1 turn=1 inj=old callId=c1 status=confirmed confidence=high rule=legacy-measurement tool=bash ok=true exit=0 cleared=1',
    '2026-11-11T00:00:02.500Z execution session=s-1 turn=1 step=2 callId=c1 ptcParent=- tool=bash args={} isError=false exit=0 cwd=C:/work status=confirmed rule=legacy-measurement confidence=high ok=true text={}',
    '2026-11-11T00:00:03.000Z execution session=s-1 turn=1 step=3 callId=c2 ptcParent=- tool=bash args={} isError=false exit=0 cwd=C:/work status=candidate rule=python-stdin-script confidence=medium ok=true text={}'
  ].join('\n')
  const a = aggregate(parseLog(text), { logFile: '', exists: true, bytes: text.length })
  const old = a.recent.find((r) => r.inj === 'old')
  const latest = a.recent.find((r) => r.inj === 'new')
  const candidate = parseLog(text).find((r) => r.kind === 'execution' && r.status === 'candidate')
  check('新日志按 inj 精确回填，不误挂到同 turn 最新注入',
    old.measured === 'yes:bash:ok' && latest.measured === 'no',
    `old=${old.measured} new=${latest.measured}`)
  check('候选执行进入面板统计但不进已确认测量',
    candidate.status === 'candidate' && candidate.ok === true &&
      a.measures.total === 1 && a.measures.candidate === 1,
    `total=${a.measures.total} candidate=${a.measures.candidate}`)
  const anomalyText = text + '\n2026-11-11T00:00:04.000Z execution session=s-1 turn=1 step=4 callId=c3 ptcParent=- tool=bash args={} isError=false exit=0 cwd=C:/work status=confirmed rule=python-stdin-assertion confidence=high ok=true text={}'
  const anomaly = aggregate(parseLog(anomalyText), { logFile: '', exists: true, bytes: anomalyText.length })
  check('确认执行没有 measure 结算时明确暴露账本异常',
    anomaly.telemetryAnomaly === 1, `anomaly=${anomaly.telemetryAnomaly}`)
}

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  console.log('FAILED:', failed.map((r) => r.label).join(' | '))
  process.exit(1)
}
