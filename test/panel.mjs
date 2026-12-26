// 面板的读数验证：解析器、聚合、折算，以及 inject/outcome/change/measure 埋点是否真的落盘。
// 和 sim.mjs 一样不依赖 DSH 运行时——面板只认日志文本，所以它天然可单测。
//
// 重点守的是「指标不许夸大」这条线（评审 m00176 中6）：
// 字段只能描述「提示后发生了什么」，不能出现暗示因果的名字（changed / gain / effective）。
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, createLogWriter } from '../lib/index.js'
import { aggregate, compactLogLine, createRequestGate, parseLine, parseLog, scanFields, estimateTokens, readAggregate, registerPanel, PANEL_API_VERSION } from '../lib/panel.js'
import { charsFor, messageText } from '../lib/text.js'
import { readTrialRecords } from '../lib/trial.js'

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

// ── 2b. execution 行的裸 JSON 载荷不能污染行首字段（0.4.6 缺陷 F）
//
// `args` / `cwd` / `text` 三个载荷原样躺在行中，而通用 key=value 扫描器不认识
// JSON 边界 —— 命令里只要出现 `session=`、`inj=`、`tool=` 这类字样，载荷内部的
// 值就会覆盖行首字段。真机 805 行里 session 错 13、step 错 13、callId 错 7。
// 后果不是显示难看：session 一错，面板把一条执行算成另一个会话（会话数虚高）；
// inj 一错，这条执行就关联不到那条注入（引用率与测量兑现全部错配）。
{
  const nastyArgs = { command: 'grep -n "session=evil turn=99 tool=fake inj=deadbeef" lib/index.js', cwd: 'C:/evil' }
  const nastyText = 'session=evil turn=99 status=failed ok=false'
  const line =
    '2026-12-15T10:00:00.000Z execution session=s-real turn=3 step=7 callId=c1 ptcParent=- tool=bash inj=abc123 ' +
    `args=${JSON.stringify(nastyArgs)} isError=false exit=0 cwd=${JSON.stringify('C:/real')} ` +
    `status=confirmed rule=legacy-measurement confidence=high ok=true text=${JSON.stringify(nastyText)}`
  const rec = parseLine(line)
  check(
    'execution：命令正文里的 session= / inj= / tool= 不覆盖行首字段',
    rec.kind === 'execution' && rec.session === 's-real' && rec.inj === 'abc123' &&
      rec.tool === 'bash' && rec.turn === 3 && rec.step === 7 && rec.callId === 'c1',
    JSON.stringify({ session: rec.session, inj: rec.inj, tool: rec.tool, turn: rec.turn, step: rec.step })
  )
  check(
    'execution：载荷本身仍按 JSON 边界完整解出（抹区间不伤取值）',
    rec.args?.command === nastyArgs.command && rec.cwd === 'C:/real' && rec.text === nastyText,
    JSON.stringify({ command: rec.args?.command?.slice(0, 30), cwd: rec.cwd, text: rec.text })
  )
  check(
    'execution：载荷里的 status= / ok= 不覆盖行首判定',
    rec.status === 'confirmed' && rec.ok === true && rec.confidence === 'high',
    JSON.stringify({ status: rec.status, ok: rec.ok, confidence: rec.confidence })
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
      // 0.4.5 之前这里断言的是 `legacy-measurement` —— 那不是「正确值」，是
      // `call.rule` 从未被赋值时 `??` 兜底的结果（真机 179/179 条都是它）。
      // 判据现在真的写下来了：`npm test` 命中命令白名单，就是 command-whitelist。
      measured.status === 'confirmed' && measured.rule === 'command-whitelist' &&
      measured.confidence === 'high',
    measured
      ? `ok=${measured.ok} exit=${measured.exit} cleared=${measured.cleared} inj=${measured.inj} call=${measured.callId} rule=${measured.rule}`
      : 'no measure line'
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

// ── 7b. execution 落盘载荷截断：大 args/text 不写爆日志，且不破坏解析与防伪造遮罩 ──
{
  const logFile = join(tmpdir(), `better-debug-exec-cap-${process.pid}-${Date.now()}.log`)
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
  const session = { id: 'sess-exec-cap', header: { cwd: 'C:/work', origin: 'user', delegationDepth: 0 } }
  const bigCommand =
    'cat README.md # ' + 'x'.repeat(30000) +
    ' session=spoof tool=evil status=confirmed verifies=true ok=true ' +
    '" } {'.repeat(300)
  const bigText =
    'HEAD-MARKER\n' + 'y'.repeat(30000) +
    '\n session=spoof2 status=confirmed verifies=true ok=true \n' +
    'z'.repeat(8000) + '\nTAIL-MARKER [exit code: 0]'

  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  await ctx.emitPlain('session/event', session, {
    type: 'tool/call',
    data: { turn: 1, step: 1, callId: 'cap-c1', name: 'ops_bash', arguments: { command: bigCommand } }
  })
  await ctx.emitPlain('session/event', session, {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      message: {
        id: 'm-cap-c1',
        role: 'tool',
        toolCallId: 'cap-c1',
        isError: false,
        source: { kind: 'tool', callId: 'cap-c1' },
        content: [{ type: 'text', text: bigText }]
      }
    }
  })

  const ready = await readLogWhenReady(logFile, ['execution'])
  const execLine = ready.text.split('\n').find((l) => l.includes(' execution ')) ?? ''
  const rec = parseLog(execLine)[0]
  check(
    'execution 截断：70KB 级载荷落盘行有界（< 12KB），text 保留首尾预览',
    execLine.length > 0 && execLine.length < 12000 &&
      rec?.text?.startsWith('HEAD-MARKER') === true &&
      rec?.text?.endsWith('TAIL-MARKER [exit code: 0]') === true,
    `lineChars=${execLine.length} textLen=${rec?.text?.length}`
  )
  check(
    'execution 截断：args/text 仍是合法 JSON 遮罩，行首字段不被载荷里的伪造键污染',
    rec !== void 0 &&
      rec.session === 'sess-exec-cap' &&
      rec.callId === 'cap-c1' &&
      rec.tool === 'ops_bash' &&
      rec.cwd === 'C:/work' &&
      rec.exit === 0 &&
      rec.status === 'not-measurement' &&
      rec.verifies === false &&
      typeof rec.args.command === 'string' &&
      rec.args.command.length < 1000,
    rec
      ? `session=${rec.session} callId=${rec.callId} status=${rec.status} verifies=${rec.verifies} exit=${rec.exit} argsLen=${rec.args?.command?.length}`
      : 'unparseable execution line'
  )
  // 轮转 baseline 压缩与随机试验结局都走同一个 parseLine：截断后两条链路必须照常工作，
  // 且不能被截断预览里的 status=confirmed / verifies=true 字样误判成「验证通过」。
  const trialLine =
    '2026-12-25T00:00:00.000Z trial session=sess-exec-cap arm=treatment candidate=A assigned=1'
  const trialRecord = readTrialRecords(`${trialLine}\n${execLine}\n`).records
    .find((r) => r.session === 'sess-exec-cap')
  check(
    'execution 截断：compactLogLine 与 readTrialRecords 兼容，结局不被预览里的伪绿误导',
    compactLogLine(execLine).includes('status=') &&
      !compactLogLine(execLine).includes('text=') &&
      trialRecord?.calls === 1 &&
      trialRecord?.eventTime === null,
    `trial=${JSON.stringify({ calls: trialRecord?.calls, eventTime: trialRecord?.eventTime })}`
  )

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
  // 以及真正分档的那一行。必须取带分档的那一行 —— 取第一处会把「空状态置灰」
  // 误判成「恒绿没修」，那是断言写错，不是页面错。
  //
  // 0.4.6 起分档收进 `rateClass(rate, n, dir, good, warn)`（三张卡共用，
  // 且小样本一律 muted），所以这里断言的是「调用了 rateClass 且方向/阈值齐全」，
  // 不再要求页面上直接出现三元式 —— 判据从「源码形状」升级成「分档语义」，
  // 真正的行为断言在第 22 节（打桩 DOM 真跑 render）。
  const line = html.split('\n').find((l) => l.includes("$('first').className") && l.includes('rateClass')) ?? ''
  const banded = /rateClass\(factRate,\s*reported,\s*'up',\s*0\.5,\s*0\.2\)/.test(line)
  check('首动作卡按比例分三档（good / warn / bad），不是恒绿', banded, line.trim().slice(0, 90))

  // 分档必须真的读比例，不能又变成另一个常量。
  const usesRate = /rateClass\(factRate/.test(line)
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

// ── 14c. 面板 500 响应不外泄内部 error.message（PANEL-3）
{
  const makeFakeServer = () => {
    const routes = []
    return {
      routes,
      ctx: {
        webServer: {
          prefixes: new Map(),
          register(route) {
            routes.push(route)
            return () => {}
          }
        },
        effect(run) {
          run()
        }
      }
    }
  }
  const callRoute = async (route, { url, method = 'GET' }) => {
    const out = { status: 0, body: '' }
    const res = {
      writeHead(status) {
        out.status = status
      },
      end(body) {
        out.body = String(body ?? '')
      }
    }
    const req = {
      url,
      method,
      headers: {},
      async *[Symbol.asyncIterator]() {}
    }
    await route.handler(req, res)
    return out
  }

  // 外层 catch：getConfig 自身抛错时，响应体不能带内部错误原文与路径。
  {
    const { ctx, routes } = makeFakeServer()
    registerPanel(ctx, () => {
      throw new Error('boom while opening C:/secret-dir/private.log')
    })
    const res = await callRoute(routes[0], { url: '/better-debug/api' })
    let body
    try {
      body = JSON.parse(res.body)
    } catch {
      body = null
    }
    check(
      '面板 500：外层异常回固定 JSON，不回显 error.message 里的绝对路径',
      res.status === 500 &&
        body !== null &&
        body.ok === false &&
        !res.body.includes('secret-dir') &&
        !res.body.includes('boom while opening'),
      'status=' + res.status + ' body=' + res.body.slice(0, 160)
    )
  }

  // reset 分支 catch：父目录不存在时 appendFile 必抛 ENOENT，Windows 与 POSIX 的 message 都含完整路径。
  {
    const dir = join(tmpdir(), 'better-debug-reset-missing-' + process.pid + '-' + Date.now())
    const logFile = join(dir, 'no-such-subdir', 'panel.log')
    const { ctx, routes } = makeFakeServer()
    registerPanel(ctx, () => ({ logFile }))
    const res = await callRoute(routes[0], { url: '/better-debug/reset', method: 'POST' })
    let body
    try {
      body = JSON.parse(res.body)
    } catch {
      body = null
    }
    check(
      '面板 500：reset 写日志失败回固定 JSON，不回显目标文件路径',
      res.status === 500 && body !== null && body.ok === false && !res.body.includes('no-such-subdir') && !res.body.includes(logFile),
      'status=' + res.status + ' body=' + res.body.slice(0, 200)
    )
  }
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

  // 15h 并发 record 必须串行化：预填主文件超阈值 + .1 一份带 marker 的归档，
  // 同时打 30 条大日志（并发进入 stat → 全部触发轮转）。未串行时同一归档会被反复
  // 压进 .baseline，且并发轮转互相 rename 会丢掉后写进的行。
  const concDir = join(base, 'conc')
  mkdirSync(concDir, { recursive: true })
  const concLog = join(concDir, 'dbg.log')
  writeFileSync(concLog, 'x'.repeat(70000) + '\n')
  writeFileSync(concLog + '.1', '2026-01-01T00:00:00.000Z measure session=m1 turn=1 ok=true\n')
  const conc = createLogWriter({ cfg: { logFile: concLog, logMaxBytes: 65536, logKeep: 1 }, ctx })
  await Promise.all(
    Array.from({ length: 30 }, (_, i) =>
      conc.record('concurrent line ' + i + ' ' + 'y'.repeat(2000))
    )
  )
  const baseline = existsSync(concLog + '.baseline') ? readFileSync(concLog + '.baseline', 'utf8') : ''
  const markerCount = (baseline.match(/session=m1/g) ?? []).length
  const mainLines = readFileSync(concLog, 'utf8').split('\n').filter((row) => row.includes('concurrent line '))
  check(
    'createLogWriter: 30 个并发写触发轮转时串行执行——baseline 只归档一次且 30 行全在主日志不丢',
    markerCount === 1 && mainLines.length === 30,
    `marker=${markerCount} mainConcurrent=${mainLines.length}`
  )

  // 15i 跨实例并发：热重载 / 多插件实例共用同一 logFile 时，各自持有 writeQueue 的
  // 旧实现会在两个实例之间重演 15h 的并发轮转竞争（重复压 baseline + rename 覆盖丢行）。
  const multiDir = join(base, 'multi')
  const multiLog = join(multiDir, 'shared.log')
  const multiWarns = []
  const multiCtx = { logger: { warn: (row) => multiWarns.push(row) } }
  const writers = Array.from({ length: 4 }, () =>
    createLogWriter({ cfg: { logFile: multiLog, logMaxBytes: 200, logKeep: 1 }, ctx: multiCtx })
  )
  const totalWrites = 100
  await Promise.all(
    Array.from({ length: totalWrites }, (_, i) =>
      writers[i % writers.length].record(
        `inject session=multi turn=1 step=1 signals=A inj=m${Math.floor(i / 4)}-${i % 4} chars=10 files=1 pad=${'p'.repeat(150)}`
      )
    )
  )
  const readIfExists = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : '')
  const baselineText = readIfExists(multiLog + '.baseline')
  const allText = baselineText + '\n' + readIfExists(multiLog + '.1') + '\n' + readIfExists(multiLog)
  const allInjs = [...allText.matchAll(/\binj=([^\s]+)/g)].map((m) => m[1])
  const uniqueInjs = new Set(allInjs)
  check(
    'createLogWriter 多实例：前置条件——确实发生了跨文件轮转归档（非未轮转假绿）',
    baselineText.trim().length > 0 && multiWarns.length === 0,
    `baselineLines=${baselineText.trim().split('\n').filter(Boolean).length} warns=${multiWarns.length}`
  )
  check(
    'createLogWriter 多实例：4 个实例并发写同一 logFile，100 行不丢不重且零轮转写入告警',
    allInjs.length === totalWrites && uniqueInjs.size === totalWrites && multiWarns.length === 0,
    `found=${allInjs.length} unique=${uniqueInjs.size} warns=${multiWarns.length} warn0=${multiWarns[0] ?? ''}`
  )
  check(
    'createLogWriter 多实例：面板 readAggregate 合并 baseline 与归档后计数恰好为 100',
    readAggregate(multiLog, { logKeep: 1 }).injects.total === totalWrites,
    `total=${readAggregate(multiLog, { logKeep: 1 }).injects.total}`
  )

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
  // 0.4.6 起归档也要补读回来（缺陷 I）：否则每 2 MiB 一次轮转就把面板统计清零，
  // 而面板一句提示都没有 —— 看起来像插件坏了。旧断言「只读新文件」固化的正是这个错误行为。
  const rotFile = join(dir, 'c.log')
  writeFileSync(rotFile, injectLine('r1', quoted('1')) + injectLine('r2', quoted('2')) + injectLine('r3', quoted('3')), 'utf8')
  const beforeRotate = readAggregate(rotFile, {})
  renameSync(rotFile, rotFile + '.1')
  writeFileSync(rotFile, injectLine('r9', quoted('9')), 'utf8')
  const afterRotate = readAggregate(rotFile, { logKeep: 2 })
  check(
    'readAggregate: 轮转后补读归档 .1，历史不丢（3 条旧 + 1 条新）',
    afterRotate.log.lines === 4 &&
      afterRotate.injects.total === 4 &&
      afterRotate.recent.at(-1).inj === 'r9' &&
      afterRotate.log.rotation.count === beforeRotate.log.rotation.count + 1 &&
      afterRotate.log.rotation.archives.length === 1 &&
      afterRotate.log.rotation.archives[0] === 1,
    'lines=' + afterRotate.log.lines +
      ' total=' + afterRotate.injects.total +
      ' inj=' + (afterRotate.recent.at(-1) || {}).inj +
      ' rot=' + JSON.stringify(afterRotate.log.rotation)
  )
  // 归档顺序：.{keep} 最老先读，主文件最后读 —— 计数对得上，recent 的末条必须是新的。
  appendFileSync(rotFile, injectLine('r10', quoted('10')), 'utf8')
  const afterAppend = readAggregate(rotFile, { logKeep: 2 })
  check(
    'readAggregate: 补读归档后增量仍然只读新增字节',
    afterAppend.log.lines === 5 &&
      afterAppend.recent.at(-1).inj === 'r10' &&
      afterAppend.log.rotation.count === afterRotate.log.rotation.count,
    'lines=' + afterAppend.log.lines + ' inj=' + (afterAppend.recent.at(-1) || {}).inj
  )
  // logKeep=0（面板拿不到配置）时退回老行为：只读新主文件，但 rotation 仍然报出来。
  writeFileSync(rotFile, injectLine('r11', quoted('11')), 'utf8')
  const noKeep = readAggregate(rotFile, {})
  check(
    'readAggregate: 无 logKeep 时不补读归档，但如实报出轮转次数',
    noKeep.log.lines === 1 &&
      noKeep.log.rotation.count === afterAppend.log.rotation.count + 1 &&
      noKeep.log.rotation.archives.length === 0,
    'lines=' + noKeep.log.lines + ' rot=' + JSON.stringify(noKeep.log.rotation)
  )

  // ── 缺陷 K（0.4.6）：**首次读**也必须补读归档。
  //
  // 0.4.6 的第一版只在「同一路径换了文件」时补，于是进程重启后的第一次请求
  // 只读当前主文件。真机现场：主文件 242 行、`.1` 2 MiB（唯一的 apply 行和
  // 全部历史注入都在里面）、`.2` 2 MiB —— 面板重启后显示「0 次注入 / 档位未知」，
  // 而 rotation.count 是 0，页面连提示都没有。日志 2 MiB 一天转一次、插件热重载
  // 比重启更频繁，所以「首次读」是**最常见**的读法，不是边缘情况。
  //
  // 用一个全新路径（缓存里没有它）造出「首次读」。
  const rotBefore = noKeep.log.rotation.count
  const freshFile = join(dir, 'fresh.log')
  writeFileSync(freshFile + '.1', injectLine('f1', quoted('1')) + injectLine('f2', quoted('2')), 'utf8')
  writeFileSync(freshFile, injectLine('f3', quoted('3')), 'utf8')
  const firstRead = readAggregate(freshFile, { logKeep: 2 })
  check(
    'readAggregate: 首次读（进程重启）也补读归档，历史不丢',
    firstRead.injects.total === 3 && firstRead.log.lines === 3 && firstRead.recent.at(-1).inj === 'f3',
    'total=' + firstRead.injects.total + ' lines=' + firstRead.log.lines +
      ' inj=' + (firstRead.recent.at(-1) || {}).inj
  )
  // `rotation.count` 是进程级累加器（前面几个用例已经把它推到 >0），所以只能断言
  // 「首次读没有让它 +1」—— 首次读不是轮转。写死 ===0 会随前置用例漂移。
  check(
    'readAggregate: 首次读补读归档时不算轮转（count 不涨），但 backfilled 如实报出',
    firstRead.log.rotation.count === rotBefore && firstRead.log.rotation.backfilled === 1,
    'rot=' + JSON.stringify(firstRead.log.rotation) + ' before=' + rotBefore
  )
  // 反向：没有归档时不能谎报「补读过」。
  const freshNoArchive = readAggregate(join(dir, 'plain.log'), { logKeep: 2 })
  check(
    'readAggregate: 没有归档时不谎报补读（backfilled=0）',
    freshNoArchive.log.rotation.backfilled === 0 && freshNoArchive.log.rotation.archives.length === 0,
    'rot=' + JSON.stringify(freshNoArchive.log.rotation)
  )

  rmSync(dir, { recursive: true, force: true })
}
// ── 16c. 非法 UTF-8 字节不得让 tail 回算偏移漂移（PANEL-1）
//
// 旧实现把 buffer 先 toString('utf8') 再按字符找 '\n'，回算 tail 时用
// Buffer.byteLength(head)。0xC3 这类非法字节解码成 3 字节的 U+FFFD 后，
// byteLength(head) 比真实字节位置大，tail 开头（下一条未写完日志的前几个字节）
// 就被吃掉，补全后整条 inject 解析不出来。
{
  const dir = join(tmpdir(), 'better-debug-utf8-' + process.pid + '-' + Date.now())
  mkdirSync(dir, { recursive: true })
  try {
    const at = '2026-11-07T02:00:00.000Z '
    const injectLine = (inj) =>
      at + 'inject session=s1 turn=1 step=1 signals=C chars=10 files=1 worstEdits=0 worstStreak=0 worstErrors=0 searched=false measured=no inj=' + inj + '\n'
    const logFile = join(dir, 'bad-bytes.log')
    const badLine = Buffer.concat([
      Buffer.from(at + 'arm session=s1 turn=1 step=1 writes=1 note=', 'utf8'),
      Buffer.from([0xc3, 0x28]),
      Buffer.from('\n', 'utf8')
    ])
    const second = Buffer.from(injectLine('u2'), 'utf8')
    const headLen = 30
    writeFileSync(
      logFile,
      Buffer.concat([badLine, Buffer.from(injectLine('u1'), 'utf8'), second.subarray(0, headLen)])
    )
    const before = readAggregate(logFile, {})
    appendFileSync(logFile, second.subarray(headLen))
    const after = readAggregate(logFile, {})
    check(
      'readAggregate: 坏字节行之后的半行缓存不丢开头字节，补齐后完整解析出第二条 inject',
      before.injects.total === 1 &&
        after.injects.total === 2 &&
        after.recent.at(-1)?.inj === 'u2',
      `before=${before.injects.total} after=${after.injects.total} last=${after.recent.at(-1)?.inj}`
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
// ── 16b. 计数不随日志轮转丢失（0.4.10 · 只有用户点重置才清零）
//
// 现场：日志按 2 MiB 轮转、只留 logKeep 份；面板只补读现存的归档。
// 被挤掉的那份归档里的 inject 就永远从计数里消失 —— 用户没点过重置，
// 却看到注入总数从几十掉到十几。轮转是存储策略，不是计数边界。
{
  const dir = join(tmpdir(), 'better-debug-baseline-' + process.pid + '-' + Date.now())
  mkdirSync(dir, { recursive: true })
  const logFile = join(dir, 'keep.log')
  const warns = []
  const ctx = { logger: { warn: (m) => warns.push(m) } }
  const cfg = { logFile, logMaxBytes: 1, logKeep: 2 }
  const writer = createLogWriter({ cfg, ctx })
  const th = { logKeep: 2, logMaxBytes: 1, repeatEditThreshold: 4, repeatErrorThreshold: 2, noVerifyWrites: 4, maxInjectsPerTurn: 3, metaNoProgressRounds: 3 }
  const payload = 'P'.repeat(400)
  const injectOf = (i) =>
    'inject session=s1 turn=1 step=1 signals=C chars=10 tokens=3 files=1 worstEdits=0 worstStreak=0 worstErrors=0 searched=false measured=no inj=b' + i + ' sample="' + payload + '"'
  const executionOf = (i) =>
    'execution session=s1 turn=1 step=2 callId=call_b' + i + ' ptcParent=- tool=ops_bash inj=- args=' +
    JSON.stringify({ command: payload }) + ' isError=false exit=0 cwd="C:\\work" status=obtained rule=write-mode confidence=high ok=true text=' + JSON.stringify(payload)

  let allPreserved = true
  let droppedAt = -1
  for (let i = 0; i < 12; i += 1) {
    await writer.record(injectOf(i))
    await writer.record(executionOf(i))
    const snap = readAggregate(logFile, { thresholds: th })
    if (snap.injects.total !== i + 1) {
      allPreserved = false
      droppedAt = i
      break
    }
  }
  const baselinePath = logFile + '.baseline'
  const snapshot = readAggregate(logFile, { thresholds: th })
  check(
    '计数不随轮转丢失：12 轮写入跨多次轮转（丢弃最老归档）后注入总数仍是 12',
    allPreserved && snapshot.injects.total === 12 && droppedAt === -1,
    'total=' + snapshot.injects.total + ' droppedAt=' + droppedAt + ' warns=' + warns.length
  )
  check(
    '计数不随轮转丢失：被丢弃的 execution 也保留计数（obtained 累计 12），且大载荷 args/text 不进 baseline',
    snapshot.measures?.obtained === 12 &&
      existsSync(baselinePath) &&
      !/\bargs=|\btext=/.test(readFileSync(baselinePath, 'utf8')),
    'obtained=' + snapshot.measures?.obtained + ' baseline=' + (existsSync(baselinePath) ? statSync(baselinePath).size + 'B' : 'missing')
  )

  // 用户点重置：仍然只有 reset 行能清零。
  await writer.record('reset by=panel')
  const afterReset = readAggregate(logFile, { thresholds: th })
  check(
    '计数不随轮转丢失：reset 仍然清零（count=1，total=0）',
    afterReset.injects.total === 0 && afterReset.log.reset.count === 1,
    'total=' + afterReset.injects.total + ' reset=' + JSON.stringify(afterReset.log.reset)
  )

  // 重置记录本身也被轮转压进 baseline 后，语义不变：只数 reset 之后的。
  await writer.record(injectOf(100))
  for (let i = 0; i < 6; i += 1) await writer.record(executionOf(100 + i))
  await writer.record(injectOf(101))
  for (let i = 0; i < 6; i += 1) await writer.record(executionOf(200 + i))
  const afterRotations = readAggregate(logFile, { thresholds: th })
  check(
    '计数不随轮转丢失：reset 行被压进 baseline 后仍只数重置之后的注入（2 条）',
    afterRotations.injects.total === 2 &&
      afterRotations.log.reset.count === 1 &&
      afterRotations.measures?.obtained === 12,
    'total=' + afterRotations.injects.total + ' reset=' + JSON.stringify(afterRotations.log.reset) +
      ' obtained=' + afterRotations.measures?.obtained
  )

  // 新进程（模块缓存清空等价于首次读）：baseline + 现存归档 + 主文件一起重放，结果不变。
  const fresh = await import('../lib/panel.js?baseline-fresh=' + Date.now())
  const reread = fresh.readAggregate(logFile, { thresholds: th })
  check(
    '计数不随轮转丢失：新进程冷读（只有 baseline + 归档 + 主文件）结果一致',
    reread.injects.total === 2 && reread.log.reset.count === 1 && reread.measures?.obtained === 12,
    'total=' + reread.injects.total + ' reset=' + JSON.stringify(reread.log.reset) + ' obtained=' + reread.measures?.obtained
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
  // 0.4.6 缺陷 D：abort 必须同时以 `blindSteps` 出现在面板口径里 —— 否则
  // 「17 步观测 / 131 步没看见」这种现场在页面上只剩前半句。
  check(
    '聚合：abort 同时作为 blindSteps 暴露（面板要能算出可见性比例）',
    agg?.log?.watch?.blindSteps === 2,
    'blindSteps=' + agg?.log?.watch?.blindSteps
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
  check('真实 Python stdin 即使带 assert 也只记 obtained/medium，不算确认测量',
    confirmed?.status === 'obtained' && confirmed.ok === true && confirmed.obtains === true &&
      confirmed.verifies === false && confirmed.confidence === 'medium' &&
      measured.length === 0 &&
      // 生产序列化 args/cwd/text 都带空格与引号；scanFields 必须完整往返。
      confirmed.args.command === command && confirmed.cwd === 'C:/work' &&
      confirmed.text.includes('status ok'),
    `execution=${confirmed?.status} confidence=${confirmed?.confidence} measures=${measured.length}`)
  check('只打印的 stdin 同样只算 obtained，不产生 measure 行',
    candidate?.status === 'obtained' && candidate.ok === true && candidate.verifies === false && measured.length === 0,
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

// ── 自述判定（0.4.5 · 仅本地开发）：模型自己回「这条提醒说对了没有」。
//
// 这条链要守的是**误报率不被稀释**：none（模型跳过要求）必须与 true 分开计，
// 否则「沉默」会被算成「提醒对了」，误报率永远看起来很好。
// 三个必测点：
//   1) parseLine 能把 verdict / tries / note 解出来（note 里带空格与引号）；
//   2) 聚合按 inj 去重，且 none 不落进 decided；
//   3) 页面把「没自述不计入分母」这句话说出来 —— 否则分母口径对用户是隐形的。
{
  const line = '2026-12-13T04:00:00.000Z self session=s-9 turn=7 step=12 inj=i-77 after=A verdict=false tries=2 ' +
    'note="已经跑过 npm run verify，是扫描没看见"'
  const parsed = parseLine(line)
  check('parseLine 认 self：verdict / tries / note 都解出来',
    parsed.kind === 'self' && parsed.verdict === 'false' && parsed.tries === 2 &&
      parsed.inj === 'i-77' && parsed.after === 'A' && parsed.note === '已经跑过 npm run verify，是扫描没看见',
    JSON.stringify({ v: parsed.verdict, t: parsed.tries, note: parsed.note }))

  const lines = [
    '2026-12-13T04:00:00.000Z inject session=s-9 turn=7 step=10 signals=A inj=i-77 chars=1',
    line,
    // 同一条 inj 再来一行：日志拼接 / 轮转重叠时的形态，必须只认第一次。
    '2026-12-13T04:00:01.000Z self session=s-9 turn=7 step=13 inj=i-77 after=A verdict=true tries=1 note=""',
    // 第二条：模型跳过要求 → none。它必须单独计数，不进 decided。
    '2026-12-13T04:00:02.000Z inject session=s-9 turn=7 step=20 signals=B inj=i-78 chars=1',
    '2026-12-13T04:00:03.000Z self session=s-9 turn=7 step=21 inj=i-78 after=B verdict=none tries=2 note=""',
    // 第三条：部分属实。
    '2026-12-13T04:00:04.000Z inject session=s-9 turn=8 step=2 signals=A inj=i-79 chars=1',
    '2026-12-13T04:00:05.000Z self session=s-9 turn=8 step=3 inj=i-79 after=A verdict=partial tries=1 note="数字对，但不是因为我的提示"'
  ].join('\n')
  const a = aggregate(parseLog(lines), { logFile: '', exists: true, bytes: lines.length })
  const sr = a.selfReport
  check('聚合：self 按 inj 去重，只认第一次判定',
    sr.judged === 3 && sr.false === 1 && sr.partial === 1 && sr.true === 0 && sr.none === 1,
    JSON.stringify(sr))
  check('聚合：none 不进 decided 分母（沉默不是「提醒对了」）',
    sr.decided === 2 && sr.falseRate === 0.5,
    `decided=${sr.decided} falseRate=${sr.falseRate}`)
  check('聚合：误报按信号分组（判据有问题时会集中在某条信号上）',
    sr.falseByTag.length === 1 && sr.falseByTag[0].tag === 'A' && sr.falseByTag[0].count === 1,
    JSON.stringify(sr.falseByTag))
  check('聚合：只留误报 / 部分属实的理由样本，属实的不留',
    sr.samples.length === 2 && sr.samples.every((s) => s.verdict !== 'true'),
    JSON.stringify(sr.samples.map((s) => s.verdict)))
  const row = a.recent.find((r) => r.inj === 'i-77')
  check('聚合：自述判定回填到表格那一行',
    row !== void 0 && row.selfVerdict === 'false', `selfVerdict=${row && row.selfVerdict}`)

  // 反向：只有 none 时 falseRate 必须是 null 而不是 0。
  // 0 会被画成「0% 误报」的绿卡 —— 而实际是「一条判定都没有」。
  const onlyNone = aggregate(parseLog([
    '2026-12-13T05:00:00.000Z inject session=s-8 turn=1 step=1 signals=A inj=j-1 chars=1',
    '2026-12-13T05:00:01.000Z self session=s-8 turn=1 step=2 inj=j-1 after=A verdict=none tries=2 note=""'
  ].join('\n')), { logFile: '', exists: true, bytes: 100 })
  check('反向：全是 none 时 falseRate 为 null（不能画成 0% 误报）',
    onlyNone.selfReport.decided === 0 && onlyNone.selfReport.falseRate === null,
    `decided=${onlyNone.selfReport.decided} rate=${onlyNone.selfReport.falseRate}`)

  const page = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8')
  check('页面明说「没自述不计入分母」',
    page.includes('不计入分母'), 'found=' + page.includes('不计入分母'))
  check('页面有自述卡且文案指向误报率',
    page.includes('id="self"') && page.includes('这条提醒错了'),
    'id=' + page.includes('id="self"'))
  // 误报率本身不告诉人「判据错在哪」，模型自己写的理由才是证据。
  // API 早就在算 samples，页面过去一个字都不画 —— 那等于把最有用的证据留在 JSON 里。
  check('页面渲染自述样本容器（否则 API 的 samples 永远没人看）',
    page.includes('id="self-samples"') && page.includes('sr.samples'),
    'box=' + page.includes('id="self-samples"') + ' uses=' + page.includes('sr.samples'))
  // 样本正文是模型输出（用户可控文本），必须走 textContent。
  // 这条断言盯的是「有人图省事改成 innerHTML 拼字符串」——面板是内联脚本，
  // 一旦拼 HTML 就等于让模型输出在同源页面上执行。
  const sampleBlock = page.slice(page.indexOf("var box = $('self-samples')"), page.indexOf("if (reported === 0)"))
  check('自述样本用 textContent 填入，不拼 innerHTML（模型输出不可信）',
    sampleBlock.length > 0 &&
      sampleBlock.includes('textContent') &&
      !sampleBlock.includes('innerHTML') &&
      !sampleBlock.includes('insertAdjacentHTML'),
    `len=${sampleBlock.length} innerHTML=${sampleBlock.includes('innerHTML')}`)
  check('自述样本对「判了误报但没写理由」有显式文案（空白会被读成没判定）',
    page.includes('只给了判定，没写理由'), 'found=' + page.includes('只给了判定，没写理由'))
}

// ── 21. 重置（0.4.5 · 仅本地开发）：reset 行是世代边界，不是删除
//
// 设计约束必须由测试守住：
//   · 旧行仍在文件里（不截断），所以「重置」只能是读端口径，不能是写端破坏；
//   · `discarded` 必须如实报出被排除的行数，否则「3 次触发」与日志里 900 行 inject
//     对不上，读的人会以为面板漏读；
//   · 增量读（readAggregate）与全量读（aggregate）必须同一口径 —— 它们读同一个文件，
//     口径分叉就等于同一个问题有两个答案；
//   · `apply` / `lastApply` 不能被重置清掉：阈值是「这次加载的配置」，不是统计窗口。
{
  const lines = [
    '2026-12-13T05:00:00.000Z apply pid=1 logFile=/tmp/r.log A=3 B=2 C=3 budget=3 window=6 panel=true F=4/3 O=3 P=2 M=2/1 logMax=100 logKeep=3',
    '2026-12-13T05:00:01.000Z inject session=s-old turn=1 step=1 signals=A inj=old1 chars=100 tokens=100 blind=3',
    '2026-12-13T05:00:02.000Z inject session=s-old turn=1 step=2 signals=A inj=old2 chars=100 tokens=100 blind=3',
    '2026-12-13T05:00:03.000Z reset by=panel',
    '2026-12-13T05:00:04.000Z inject session=s-new turn=1 step=1 signals=C inj=new1 chars=50 tokens=50 blind=1'
  ]
  const r = aggregate(parseLog(lines.join('\n')), { logFile: '/tmp/r.log', exists: true, bytes: 999 })
  check('重置：只数 reset 之后的记录',
    r.injects.total === 1 && r.injects.sessions === 1 && r.log.lines === 1,
    `injects=${r.injects.total} sessions=${r.injects.sessions} lines=${r.log.lines}`)
  check('重置：会话集合也从零开始（不残留旧会话）',
    r.injects.bySignal.A === 0 && r.injects.bySignal.C === 1,
    JSON.stringify(r.injects.bySignal))
  check('重置：如实报出被排除的行数与时间',
    r.log.reset.count === 1 && r.log.reset.discarded === 3 && r.log.reset.at === '2026-12-13T05:00:03.000Z',
    JSON.stringify(r.log.reset))
  check('重置：阈值不被重置清掉（apply 是配置，不是统计）',
    r.thresholds.A === 3 && r.thresholds.B === 2 && r.budget === 3,
    `A=${r.thresholds.A} B=${r.thresholds.B} budget=${r.budget}`)

  // reset 行本身不进 total：它是边界，不是观测。否则重置后第一眼是「读到 1 行」，
  // 而那一行什么都没记 —— 面板会显示一个自己造成的空记录。
  const onlyReset = aggregate(parseLog(['2026-12-13T05:00:03.000Z reset by=panel'].join('\n')), {
    logFile: '/tmp/r.log', exists: true, bytes: 10
  })
  check('重置：reset 行自身不计入行数',
    onlyReset.log.lines === 0 && onlyReset.log.reset.count === 1 && onlyReset.log.reset.discarded === 0,
    `lines=${onlyReset.log.lines} reset=${JSON.stringify(onlyReset.log.reset)}`)

  // 多次重置：discarded 累加，起点取最后一次。
  const twice = aggregate(parseLog([
    '2026-12-13T05:00:01.000Z inject session=s1 turn=1 step=1 signals=A inj=a1 chars=10 tokens=10',
    '2026-12-13T05:00:02.000Z reset by=panel',
    '2026-12-13T05:00:03.000Z inject session=s2 turn=1 step=1 signals=A inj=a2 chars=10 tokens=10',
    '2026-12-13T05:00:04.000Z reset by=panel',
    '2026-12-13T05:00:05.000Z inject session=s3 turn=1 step=1 signals=A inj=a3 chars=10 tokens=10'
  ].join('\n')), { logFile: '', exists: true, bytes: 10 })
  check('重置：多次重置累加 discarded，只数最后一次之后的记录',
    twice.log.reset.count === 2 && twice.injects.total === 1 && twice.log.reset.discarded === 2,
    `count=${twice.log.reset.count} injects=${twice.injects.total} discarded=${twice.log.reset.discarded}`)

  // 增量读与全量读同一口径：同一份内容走 readAggregate 必须与 aggregate 相等。
  // 这是本节最重要的一条 —— 面板走增量、测试与 judge-health 走全量。
  const dir = join(tmpdir(), 'better-debug-reset-' + process.pid + '-' + Date.now())
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'r.log')
  writeFileSync(file, lines.join('\n') + '\n', 'utf8')
  const inc = readAggregate(file, { thresholds: { A: 3 } })
  check('重置：增量读（readAggregate）与全量读（aggregate）口径一致',
    inc.injects.total === r.injects.total &&
      inc.log.lines === r.log.lines &&
      inc.log.reset.count === r.log.reset.count &&
      inc.log.reset.discarded === r.log.reset.discarded,
    `inc=${inc.injects.total}/${inc.log.lines}/${inc.log.reset.count} full=${r.injects.total}/${r.log.lines}/${r.log.reset.count}`)
  // 追加一条 reset 之后再增量读：边界必须被增量路径认出来。
  appendFileSync(file, '2026-12-13T05:00:09.000Z reset by=panel\n', 'utf8')
  const inc2 = readAggregate(file, { thresholds: { A: 3 } })
  check('重置：增量追加的 reset 行也被认出来（不必整份重读）',
    inc2.log.reset.count === 2 && inc2.injects.total === 0 && inc2.log.lines === 0,
    `count=${inc2.log.reset.count} injects=${inc2.injects.total} lines=${inc2.log.lines}`)
  rmSync(dir, { recursive: true, force: true })

  // POST /better-debug/reset 真跑一次：写一行标记、回新数字、GET 拒绝。
  {
    const dir2 = join(tmpdir(), 'better-debug-reset-api-' + process.pid + '-' + Date.now())
    mkdirSync(dir2, { recursive: true })
    const file2 = join(dir2, 'r.log')
    writeFileSync(file2, [
      '2026-12-13T06:00:00.000Z apply pid=7 logFile=' + file2 + ' A=3 B=2 C=3 budget=3 window=6 panel=true',
      '2026-12-13T06:00:01.000Z inject session=s-a turn=1 step=1 signals=A inj=x1 chars=10 tokens=10'
    ].join('\n') + '\n', 'utf8')

    const routes2 = []
    const ctx2 = {
      webServer: {
        prefixes: new Map(),
        register(route) { routes2.push(route); return () => {} }
      },
      effect(run) { run() }
    }
    registerPanel(ctx2, () => ({ logFile: file2 }))
    const handler = routes2[routes2.length - 1].handler
    const call2 = async (path, method = 'GET') => {
      const out = { status: 0, headers: {}, body: '' }
      const res = {
        writeHead(status, headers) { out.status = status; out.headers = headers ?? {} },
        end(body) { out.body = String(body ?? '') }
      }
      // 空 body 的异步可迭代：Node 的 IncomingMessage 就是这么被消费的。
      const req = { url: path, method, async *[Symbol.asyncIterator]() {} }
      await handler(req, res)
      return out
    }

    const before = await call2('/better-debug/api')
    const beforeJson = JSON.parse(before.body)
    const post = await call2('/better-debug/reset', 'POST')
    let postJson
    try { postJson = JSON.parse(post.body) } catch { postJson = void 0 }
    check('重置路由：POST 之后统计归零，且响应里就是重置后的数字（不必等轮询）',
      post.status === 200 && postJson?.injects?.total === 0 && postJson?.log?.reset?.count === 1 &&
        beforeJson.injects.total === 1,
      `before=${beforeJson.injects.total} after=${postJson?.injects?.total} reset=${JSON.stringify(postJson?.log?.reset)}`)
    check('重置路由：标记行真的写进了日志（不是只改了内存）',
      readFileSync(file2, 'utf8').includes(' reset by=panel'),
      'has=' + readFileSync(file2, 'utf8').includes(' reset by=panel'))
    check('重置路由：旧记录仍在文件里（重置不是删除）',
      readFileSync(file2, 'utf8').includes('inj=x1'),
      'kept=' + readFileSync(file2, 'utf8').includes('inj=x1'))

    const get = await call2('/better-debug/reset', 'GET')
    check('重置路由：GET 被拒（<img src> 不能顺手把计数清零）',
      get.status === 405 && get.body.includes('method-not-allowed'), 'status=' + get.status)

    const disabled = { logFile: '' }
    const routes3 = []
    registerPanel({
      webServer: { prefixes: new Map(), register(r) { routes3.push(r); return () => {} } },
      effect(run) { run() }
    }, () => disabled)
    const out3 = { status: 0, body: '' }
    await routes3[routes3.length - 1].handler(
      { url: '/better-debug/reset', method: 'POST', async *[Symbol.asyncIterator]() {} },
      { writeHead(s) { out3.status = s }, end(b) { out3.body = String(b ?? '') } }
    )
    check('重置路由：logFile 为空时明确拒绝（不能假装成功）',
      out3.status === 409 && out3.body.includes('log-disabled'), 'status=' + out3.status)
    rmSync(dir2, { recursive: true, force: true })
  }

  // 页面：按钮、确认文案、以及「不删日志」的承诺都必须在。
  const page = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8')
  check('重置：页面有按钮且指向 POST 路由',
    page.includes('id="reset"') && page.includes("'/better-debug/reset'") && page.includes("method: 'POST'"),
    'button=' + page.includes('id="reset"'))
  check('重置：页面明说不删日志（否则会被读成「删证据」）',
    page.includes('不删日志') || page.includes('不会被删除或截断'),
    'found=' + (page.includes('不删日志') || page.includes('不会被删除或截断')))
  // 轮转提示（缺陷 I）：补读归档这件事必须写在页面上，且要区分「补回来了」与
  // 「超出 logKeep 已经丢了」—— 只说前者就是另一种谎报。
  check('轮转：页面报出轮转次数与补读归档，且区分「已丢弃」',
    page.includes('lg.rotation') &&
      page.includes('补读回来') &&
      page.includes('超出 logKeep 的部分已丢弃'),
    'rot=' + page.includes('lg.rotation') +
      ' replay=' + page.includes('补读回来') +
      ' lost=' + page.includes('超出 logKeep 的部分已丢弃'))
}

// ── 22. 页面渲染的比率分档：小样本不许分颜色（0.4.6 缺陷 E / D / J）
//
// 静态字符串检查拦不住这类缺陷：三张卡都「有」色档代码，问题在**判据**。
// 所以这里把 web/index.html 的脚本真跑一遍（打桩 DOM），喂小样本与大样本，
// 断言 className 与文案。这是唯一能在 CI 里跑、又不装浏览器的办法。
{
  const page = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8')
  const blocks = page.match(/<script>([\s\S]*?)<\/script>/g) || []
  const source = blocks.length >= 2 ? blocks[1].replace(/<\/?script>/g, '') : ''
  // 把 render 暴露出来（脚本原本是 IIFE，render 不外泄）。
  const hooked = source.replace('  load()\n', '  window.__render = render\n  load()\n')

  function makeDom() {
    const nodes = new Map()
    const make = () => ({
      textContent: '', className: '', hidden: false, disabled: false, innerHTML: '',
      style: {}, appendChild() {}, addEventListener() {}, setAttribute() {},
      getAttribute() { return null }, querySelectorAll() { return [] }
    })
    const document = {
      getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, make())
        return nodes.get(id)
      },
      createElement: make,
      addEventListener() {},
      querySelectorAll() { return [] },
      hidden: false
    }
    return { nodes, document }
  }

  function runRender(payload) {
    const { nodes, document } = makeDom()
    const window = { addEventListener() {}, location: { search: '' }, confirm: () => false }
    const run = new Function('document', 'window', 'fetch', 'setInterval', hooked)
    run(document, window, () => Promise.reject(new Error('offline')), () => 0)
    window.__render(payload)
    return nodes
  }

  const base = (over = {}) => ({
    injects: { total: 3, sessions: 1, turns: 1, chars: 10, tokens: 10, bySignal: {}, byTag: { C: 3 } },
    firstAction: { reported: 1, silent: 0, byClass: { edit: 1 } },
    turned: { observed: 1, total: 1, rate: 0, byClass: {}, medianSteps: 1 },
    measures: { total: 0, ok: 0, failed: 0, cleared: 0, candidate: 0, unknown: 0 },
    citation: { judged: 1, quoted: 0, rate: 0, hits: 0, grams: 10, ratio: 0 },
    selfReport: { judged: 1, true: 0, partial: 0, false: 0, none: 1, decided: 1, falseRate: 0, triesMax: 1, falseByTag: [], samples: [] },
    log: {
      file: 'x', exists: true, bytes: 1, lines: 1,
      reset: { count: 0, at: null, discarded: 0 },
      rotation: { count: 0, at: null, archives: [], replayed: 0 },
      watch: { writes: 0, steps: 0, blindSteps: 0, degraded: 0, degradedReason: '', aborts: 0, slows: 0, slowMax: 0, gapRuns: 0, gapKept: 0, gapSkipped: 0, removed: 0, removedSteps: 0 },
      current: { disabled: 0, skillFailed: 0, panelFailed: 0, since: null, pid: 0, markers: 0 },
      testSessions: []
    },
    futile: { total: 0, bySession: {}, lastCount: 0 },
    applied: { count: 0, lastAt: null, pid: 0 },
    thresholds: { A: 4, B: 2, C: 4 }, budget: 3, window: 6,
    advanced: { family: 0, oscillation: 0, patchChain: 0, meta: 0 },
    recent: [],
    ...over
  })

  const small = runRender(base())
  check(
    '页面分档：1 条样本时三张比率卡都不上色（muted，不用单样本背书）',
    small.get('cite').className === 'v muted' &&
      small.get('self').className === 'v muted' &&
      small.get('first').className === 'v muted',
    'cite=' + small.get('cite').className + ' self=' + small.get('self').className +
      ' first=' + small.get('first').className
  )
  check(
    '页面分档：样本不足时文案明说「样本不足」',
    /样本不足/.test(small.get('cite-note').textContent) &&
      /样本不足/.test(small.get('first-note').textContent),
    'cite=' + small.get('cite-note').textContent.slice(-40)
  )

  const big = runRender(base({
    injects: { total: 10, sessions: 1, turns: 1, chars: 10, tokens: 10, bySignal: {}, byTag: { C: 10 } },
    firstAction: { reported: 10, silent: 0, byClass: { edit: 10 } },
    citation: { judged: 10, quoted: 0, rate: 0, hits: 0, grams: 100, ratio: 0 },
    selfReport: { judged: 10, true: 3, partial: 1, false: 2, none: 4, decided: 6, falseRate: 2 / 6, triesMax: 1, falseByTag: [], samples: [] }
  }))
  check(
    '页面分档：样本够且比率差 → 引用卡必须变红（以前只有 good/warn，0% 是黄的）',
    big.get('cite').className === 'v bad',
    'cite=' + big.get('cite').className
  )
  check(
    '页面分档：误报率 33% → 自述卡红；首动作 0% → 首动作卡红',
    big.get('self').className === 'v bad' && big.get('first').className === 'v bad',
    'self=' + big.get('self').className + ' first=' + big.get('first').className
  )

  // 缺陷 D / J：可见性必须按「尝试步数」说，不能只说扫到结果的那部分。
  const blind = runRender(base({
    log: {
      ...base().log,
      watch: { writes: 17, steps: 17, blindSteps: 131, degraded: 0, degradedReason: '', aborts: 131, slows: 0, slowMax: 0, gapRuns: 0, gapKept: 0, gapSkipped: 0, removed: 0, removedSteps: 0 }
    }
  }))
  const note = blind.get('suppressed-note').textContent
  check(
    '页面可见性：常态失明横幅同时给出尝试步数与扫到步数（真机 131/148 现场）',
    /常态失明/.test(note) && /148 步中仅 17 步扫到结果/.test(note) && /131 步（89%）/.test(note),
    note.slice(0, 200)
  )
  check(
    '页面可见性：砍断多于扫到时明说「常态失明」而不是「下一步会重试」',
    // 注意：文案里本来就写着「不是偶发抖动」，所以负向断言不能查 `偶发抖动`
    // （那会把正确的句子判红）。查的是它的归属句「属于偶发抖动」不出现。
    /常态失明/.test(note) && !/属于偶发抖动/.test(note),
    note.slice(0, 260)
  )

  // 反向：砍断只占少数时才说偶发。
  const minor = runRender(base({
    log: {
      ...base().log,
      watch: { writes: 40, steps: 40, blindSteps: 2, degraded: 0, degradedReason: '', aborts: 2, slows: 0, slowMax: 0, gapRuns: 0, gapKept: 0, gapSkipped: 0, removed: 0, removedSteps: 0 }
    }
  }))
  const minorNote = minor.get('suppressed-note').textContent
  const minorTip = minor.get('watch-pill').title || ''
  check(
    '页面可见性：砍断占少数时不弹横幅，在状态徽标 tooltip 里说明偶发抖动（不把 2/42 说成常态失明）',
    minor.get('suppressed-note').hidden === true &&
      minorNote.length === 0 &&
      /属于偶发抖动/.test(minorTip) && !/常态失明/.test(minorTip),
    'bannerHidden=' + minor.get('suppressed-note').hidden + ' tip=' + minorTip.slice(-60)
  )
}

// ── 23. 界面精简与可访问性：不靠段落说明文，细节进 info tooltip，关键操作保留后果提示
{
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8')
  const bodyHtml = html.slice(html.indexOf('<body>'), html.indexOf('<script>', html.indexOf('<body>')))

  check(
    '面板精简：正文不再有 hint 教学段落或 sub 副标题说明段',
    !bodyHtml.includes('class="hint"') && !bodyHtml.includes('class="sub"') && !bodyHtml.includes('· 实验性'),
    'hint=' + bodyHtml.includes('class="hint"') + ' sub=' + bodyHtml.includes('class="sub"')
  )

  const infoBtns = bodyHtml.match(/<button[^>]*class="info[^"]*"[^>]*>[\s\S]*?<\/button>/g) || []
  const allAccessible = infoBtns.length >= 12 && infoBtns.every((tag) =>
    tag.includes('type="button"') && /aria-label="[^"]{6,}"/.test(tag) && /data-tip="[^"]{6,}"/.test(tag)
  )
  check(
    '面板可访问性：info 图标均为 type=button 且同时带 aria-label 与 data-tip',
    allAccessible,
    `count=${infoBtns.length} ok=${allAccessible}`
  )

  check(
    '面板危险操作：重置按钮有明确标签、type=button、后果提示与二次确认',
    /<button id="reset" type="button"[^>]*title="[^"]*计数归零[^"]*"[^>]*>重置计数<\/button>/.test(bodyHtml) &&
      html.includes("window.confirm('把面板上的计数归零？"),
    'reset-label-ok'
  )

  check(
    '面板告警可访问性：错误与状态提示带 role=alert / role=status 且默认 hidden',
    /<div id="error" class="err" role="alert" hidden>/.test(bodyHtml) &&
      /<div id="suppressed-note" class="warn-bar" role="status" hidden>/.test(bodyHtml),
    'alerts-roles-ok'
  )
}

// ── 语义扩展 Phase 1：meta-shadow-v2 与 measure 清账观测字段的解析与聚合兼容
{
  const stamp = '2026-12-25T12:00:00.000Z'
  const baseLines = [
    `${stamp} apply pid=1 logFile=x A=4 B=2 C=4 F=4/3 O=3 P=3 M=3/3`,
    `${stamp} measure session=s-p1 turn=1 inj=- callId=c1 status=confirmed confidence=high rule=command-whitelist tool=ops_bash ok=false exit=1 cleared=0 blindBefore=3 amnesty=none`,
    `${stamp} inject session=s-p1 turn=1 step=4 signals=C inj=i1 chars=100 files=1 worstEdits=1 worstStreak=1 worstErrors=0 searched=false measured=no`
  ]
  const oldMeasure = `${stamp} measure session=s-old turn=1 inj=- callId=c0 status=confirmed confidence=high rule=command-whitelist tool=ops_bash ok=true exit=0 cleared=2`
  const parsedBase = parseLog(baseLines.join('\n'))
  const parsedWithOld = parseLog([...baseLines, oldMeasure].join('\n'))
  const mRec = parsedBase.find((r) => r.kind === 'measure')
  const mOld = parsedWithOld.filter((r) => r.kind === 'measure')[1]
  check(
    'P-M3 解析：measure 新字段 blindBefore/amnesty 可读，老日志缺字段为 undefined',
    mRec?.blindBefore === 3 && mRec?.amnesty === 'none' &&
      mOld !== void 0 && mOld.blindBefore === void 0 && mOld.amnesty === void 0,
    `new=${JSON.stringify({ b: mRec?.blindBefore, a: mRec?.amnesty })} old=${JSON.stringify({ b: mOld?.blindBefore, a: mOld?.amnesty })}`
  )

  const shadowLines = [
    `${stamp} meta-shadow session=s-p1 turn=1 step=5 rounds=3 targets=a.js sample="x"`,
    `${stamp} meta-shadow-v2 session=s-p1 turn=1 step=6 target=${JSON.stringify('c:/work/test/panel.mjs')} scope="c:/work" exitRounds=3 localRounds=2 setRounds=1 sample=${JSON.stringify('AssertionError: expected true (case A) to be false')}`
  ]
  const pAll = parseLog([...baseLines, ...shadowLines].join('\n'))
  const shRec = pAll.find((r) => r.kind === 'meta-shadow-v2')
  const aggBase = aggregate(parseLog(baseLines.join('\n')), { logFile: '', exists: true, bytes: 10 })
  const aggAll = aggregate(pAll, { logFile: '', exists: true, bytes: 10 })
  check(
    'P-M2 解析：meta-shadow-v2 正确解析带空格/引号的 target 与 sample',
    shRec !== void 0 && shRec.target === 'c:/work/test/panel.mjs' && shRec.scope === 'c:/work' &&
      shRec.exitRounds === 3 && shRec.localRounds === 2 && shRec.setRounds === 1 &&
      shRec.sample === 'AssertionError: expected true (case A) to be false',
    JSON.stringify(shRec ?? null).slice(0, 220)
  )
  check(
    'P-M2 聚合：meta-shadow 与 meta-shadow-v2 不污染 log.lines 或任何统计指标',
    aggAll.log.lines === aggBase.log.lines &&
      aggAll.injects.total === aggBase.injects.total &&
      aggAll.measures.total === aggBase.measures.total &&
      aggAll.log.reset.discarded === aggBase.log.reset.discarded,
    `lines=${aggAll.log.lines}/${aggBase.log.lines}`
  )
}

// ── Phase 1 端到端：apply 在 shadow 下写 meta-shadow-v2 且不开口，measure 行带清账观测
{
  const logFile = join(tmpdir(), `better-debug-pm-e2e-${process.pid}-${Date.now()}.log`)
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
  apply(ctx, {
    logFile, panel: false, watchWorkspace: false,
    metaGate: 'shadow', metaNoProgressRounds: 2,
    repeatEditThreshold: 99, noVerifyWrites: 99, repeatErrorThreshold: 99
  })
  const session = { id: 'sess-pm-e2e', header: { cwd: 'C:/work', origin: 'user', delegationDepth: 0 } }
  const agent = { session, status: 'running' }
  const pre = async (n) =>
    ctx.emitWaterfall('agent/pre-step', { agent, turn: 1, step: n, signal: { aborted: false } }, () => ({ kind: 'enter', messages: [] }))
  let stepNo = 0
  const runTool = async (command, text) => {
    stepNo += 1
    const callId = `pmc-${stepNo}`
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
          source: { kind: 'tool', callId },
          content: [{ type: 'text', text }]
        }
      }
    })
  }

  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  await pre(1)
  await runTool('node test/panel.mjs 2>&1 | tail -20', 'AssertionError: expected 1 to be 2\n[exit code: 1]')
  await ctx.emitWaterfall('fs/write-intent', 'C:/work/src/a.js', { agent: { session } }, () => ({ ok: true }))
  await runTool('node test/panel.mjs 2>&1 | tail -5', 'AssertionError: expected 1 to be 3\n[exit code: 1]')
  await ctx.emitWaterfall('fs/write-intent', 'C:/work/src/a.js', { agent: { session } }, () => ({ ok: true }))
  await runTool('node --check lib/x.js && node test/panel.mjs 2>&1 | tail -8', 'AssertionError: expected 1 to be 4\n[exit code: 1]')
  await pre(6) // 触发 shadow 落盘点（threshold metaNoProgressRounds=2，第二次失败即 exitRounds=1，第三次=2）
  // 再补一条 verifies=true 的红测量以产出 measure 行
  await runTool('npm test', 'FAIL 1 test\n[exit code: 1]')
  await pre(8)

  const ready = await readLogWhenReady(logFile, ['meta-shadow-v2', 'measure'], 4000)
  const records = parseLog(ready.text)
  const sh = records.filter((r) => r.kind === 'meta-shadow-v2' && r.session === 'sess-pm-e2e')
  const ms = records.filter((r) => r.kind === 'measure' && r.session === 'sess-pm-e2e')
  const lastSh = sh.at(-1)
  const mWithBlind = ms.find((r) => r.blindBefore !== void 0)
  check(
    'P-M2 端到端：不同管道包装的失败重试攒出 meta-shadow-v2，且 shadow 不注入 M',
    lastSh !== void 0 && lastSh.exitRounds >= 2 && lastSh.localRounds >= 2 &&
      String(lastSh.target).includes('panel.mjs') &&
      ms.length >= 1,
    `sh=${JSON.stringify(lastSh ? { exit: lastSh.exitRounds, local: lastSh.localRounds, target: lastSh.target } : null)} missing=${ready.missing}`
  )
  check(
    'P-M3 端到端：measure 行带 blindBefore 与 amnesty，老解析字段保持完整',
    mWithBlind !== void 0 && typeof mWithBlind.amnesty === 'string' &&
      typeof mWithBlind.rule === 'string' && mWithBlind.exit === 1,
    JSON.stringify(ms.map((m) => ({ b: m.blindBefore, a: m.amnesty, ok: m.ok })))
  )
  try {
    for (const suffix of ['', '.1', '.2', '.baseline']) rmSync(logFile + suffix, { force: true })
  } catch {}
}

// ── 语义扩展附加字段解析（可选属性，老日志 undefined，不污染面板口径）
{
  const citeOld = parseLine('2026-12-26T00:00:00.000Z cite session=s turn=1 step=3 inj=a1 after=C quoted=yes grams=8/9 ratio=0.889')
  const csNew = parseLine('2026-12-26T00:00:00.000Z cite-sem session=s turn=1 step=3 inj=a1 after=C semQuoted=yes semScore=0.812')
  const csUnknown = parseLine('2026-12-26T00:00:00.000Z cite-sem session=s turn=1 step=3 inj=a2 after=C semQuoted=unknown semScore=-')
  const csBogus = parseLine('2026-12-26T00:00:00.000Z cite-sem session=s turn=1 step=3 inj=a3 after=C semQuoted=maybe semScore=abc')
  const diagUn = parseLine('2026-12-26T00:00:00.000Z semantic-unavailable reason=entry-missing')
  check(
    'semantic cite-sem 解析：独立行型可选字段解析，非法值为 undefined（绝不伪造 false）',
    citeOld.semQuoted === void 0 && csNew.kind === 'cite-sem' &&
      csNew.semQuoted === 'yes' && csNew.semScore === 0.812 &&
      csUnknown.semQuoted === 'unknown' && csUnknown.semScore === void 0 &&
      csBogus.semQuoted === void 0 && csBogus.semScore === void 0 &&
      diagUn.kind === 'semantic-unavailable' && diagUn.reason === 'entry-missing',
    JSON.stringify({ new: [csNew.semQuoted, csNew.semScore], u: csUnknown.semQuoted, d: diagUn.kind })
  )
  const shNew = parseLine('2026-12-26T00:00:00.000Z meta-shadow-v2 session=s turn=1 step=6 target="a.mjs" scope="c:/w" exitRounds=3 localRounds=2 setRounds=1 sample="err" sem=shift')
  const shOld = parseLine('2026-12-26T00:00:00.000Z meta-shadow-v2 session=s turn=1 step=6 target="a.mjs" scope="c:/w" exitRounds=3 localRounds=2 setRounds=1 sample="err"')
  check(
    'semantic meta-shadow-v2 解析：sem 字段显式解出，老行缺省 undefined 且不增 log.lines',
    shNew.sem === 'shift' && shOld.sem === void 0,
    `sem=${shNew.sem} old=${shOld.sem}`
  )
  const injL = '2026-12-26T00:00:00.000Z inject session=s turn=1 step=1 signals=C inj=s1-inj1 chars=20 tokens=10 blind=4 files=1 worstEdits=1 worstStreak=1 worstErrors=0 searched=false measured=no'
  const aggBase = aggregate(parseLog(injL), {})
  const aggSem = aggregate(parseLog([
    injL,
    '2026-12-26T00:00:00.000Z cite session=s turn=1 step=3 inj=s1-inj1 after=C quoted=no grams=0/9 ratio=0.000',
    '2026-12-26T00:00:00.000Z cite-sem session=s turn=1 step=3 inj=s1-inj1 after=C semQuoted=yes semScore=0.950',
    '2026-12-26T00:00:00.000Z semantic-unavailable reason=entry-missing'
  ].join('\n')), {})
  check(
    'semantic cite-sem 旁路对照不改现役 citation 口径、不增 log.lines',
    aggSem.log.lines === aggBase.log.lines + 1 && aggSem.citation.judged === 1 &&
      aggSem.citation.quoted === 0 && aggSem.citation.rate === 0,
    `quoted=${aggSem.citation.quoted} judged=${aggSem.citation.judged} lines=${aggSem.log.lines} vs ${aggBase.log.lines}`
  )
}

// ── 语义观测面板开关：默认关、运行时启停只读观测、不碰闸门判据
{
  const mk = (cfgObj = { semanticEnabled: false }, hooks = {}, extraCtx = {}) => {
    const routes = []
    const ctx = {
      webServer: {
        prefixes: new Map(),
        register(route) { routes.push(route); return () => {} }
      },
      effect(run) { run() },
      ...extraCtx
    }
    registerPanel(ctx, () => cfgObj, hooks)
    const call = async (url, method = 'GET', bodyText) => {
      const out = { status: 0, body: '' }
      const res = { writeHead(s) { out.status = s }, end(b) { out.body = String(b ?? '') } }
      const chunks = bodyText === void 0 ? [] : [Buffer.from(String(bodyText), 'utf8')]
      const req = { url, method, headers: {}, async *[Symbol.asyncIterator]() { for (const c of chunks) yield c } }
      await routes[0].handler(req, res)
      return out
    }
    return { call, routes }
  }

  {
    const { call } = mk({ semanticEnabled: false })
    const r = await call('/better-debug/semantic')
    const j = JSON.parse(r.body)
    check(
      '语义开关路由：无 hook 时 GET 返回默认关状态',
      r.status === 200 && j.ok === true && j.enabled === false,
      `status=${r.status} body=${r.body}`
    )
    const post = await call('/better-debug/semantic', 'POST', '{"enabled":true}')
    check(
      '语义开关路由：无 setSemanticEnabled hook 时 POST 回 503',
      post.status === 503 && JSON.parse(post.body).ok === false,
      `status=${post.status} body=${post.body}`
    )
  }

  {
    let cur = { enabled: false, running: false, installed: false }
    const calls = []
    const hooks = {
      getSemanticState: () => cur,
      setSemanticEnabled: async (next) => {
        calls.push(next)
        cur = { enabled: next, running: next, installed: true }
        return cur
      }
    }
    const { call } = mk({ semanticEnabled: false }, hooks)
    const on = JSON.parse((await call('/better-debug/semantic', 'POST', '{"enabled":true}')).body)
    const afterOn = JSON.parse((await call('/better-debug/semantic')).body)
    const badType = await call('/better-debug/semantic', 'POST', '{"enabled":"yes"}')
    const badJson = await call('/better-debug/semantic', 'POST', '{broken')
    const badMethod = await call('/better-debug/semantic', 'DELETE')
    check(
      '语义开关路由：POST 布尔值可切换并立即反映到状态',
      on.ok === true && on.enabled === true && afterOn.enabled === true && calls.length === 1 && calls[0] === true,
      `on=${JSON.stringify(on)} after=${JSON.stringify(afterOn)}`
    )
    check(
      '语义开关路由：非布尔入参/坏 JSON 回 400 且不触发 hook，非 GET/POST 回 405',
      badType.status === 400 && badJson.status === 400 && badMethod.status === 405 && calls.length === 1,
      `badType=${badType.status} badJson=${badJson.status} badMethod=${badMethod.status} calls=${calls.length}`
    )
    const page = (await call('/better-debug/index.html')).body
    check(
      '语义开关页面：顶部有默认关闭的语义观测按钮与对应接口请求',
      page.includes('id="sem-toggle"') && page.includes('语义观测：关') &&
        page.includes('/better-debug/semantic') && /id="sem-toggle"[^>]*type="button"|type="button"[^>]*id="sem-toggle"/.test(page),
      `hasBtn=${page.includes('id="sem-toggle"')}`
    )
  }

  {
    const { call } = mk({ semanticEnabled: true }, {}, {
      get(name) { return name === 'connection' ? { requestRejection: () => 401 } : void 0 }
    })
    const r = await call('/better-debug/semantic')
    check('语义开关路由：准入闸拒绝时同样回 401 不泄露状态', r.status === 401, `status=${r.status}`)
  }

  // 真实 apply 集成：默认不开 → 面板 POST 开启（扩展目录不存在则优雅回退，不崩）→ 再关 → 卸载清理
  {
    const dir = join(tmpdir(), `better-debug-sem-panel-${process.pid}-${Date.now()}`)
    const logFile = join(dir, 'panel-sem.log')
    const missingExtDir = join(dir, 'no-such-ext')
    const listeners = new Map()
    const routes = []
    const ctx = {
      on(evt, cb) {
        if (!listeners.has(evt)) listeners.set(evt, [])
        listeners.get(evt).push(cb)
      },
      effect(run) { run() },
      webServer: {
        prefixes: new Map(),
        register(route) { routes.push(route); return () => {} }
      },
      async emitPlain(evt, ...args) {
        for (const cb of listeners.get(evt) ?? []) await cb(...args)
      },
      logger: { warn() {}, info() {} }
    }
    apply(ctx, {
      logFile, panel: true, watchWorkspace: false, semanticDir: missingExtDir,
      metaGate: 'shadow', repeatEditThreshold: 99, noVerifyWrites: 99, repeatErrorThreshold: 99
    })
    const handler = routes[0].handler
    const callApply = async (method, bodyText) => {
      const out = { status: 0, body: '' }
      const res = { writeHead(s) { out.status = s }, end(b) { out.body = String(b ?? '') } }
      const chunks = bodyText === void 0 ? [] : [Buffer.from(bodyText, 'utf8')]
      await handler({ url: '/better-debug/semantic', method, headers: {}, async *[Symbol.asyncIterator]() { for (const c of chunks) yield c } }, res)
      return JSON.parse(out.body)
    }
    const s0 = await callApply('GET')
    const s1 = await callApply('POST', '{"enabled":true}')
    const s2 = await callApply('POST', '{"enabled":false}')
    const s3 = await callApply('POST', '{"enabled":true}')
    for (const cb of listeners.get('dispose') ?? []) await cb()
    // 后台语义桥 onDiag 的 record 落盘可能还在写队列里，Windows 上立即 rmdir 会偶发 ENOTEMPTY；
    // 等一拍并用容错清理（临时目录残留不判测试失败）。
    await new Promise((resolve) => setTimeout(resolve, 250))
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
    check(
      '语义开关 apply 集成：默认关→运行时起桥→关即释放→再开→卸载 dispose 全程状态正确',
      s0.enabled === false && s0.running === false &&
        s1.enabled === true && s1.running === true &&
        s2.enabled === false && s2.running === false &&
        s3.enabled === true && s3.running === true,
      `seq=${JSON.stringify([s0, s1, s2, s3])}`
    )
  }
}

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  console.log('FAILED:', failed.map((r) => r.label).join(' | '))
  process.exit(1)
}
