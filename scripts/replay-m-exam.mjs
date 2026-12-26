#!/usr/bin/env node
/**
 * M 真考题离线回放（只读宿主 .zstd 会话；不写线上配置、不改判据）。
 *
 * 与 review-shadow.mjs 使用完全相同的 createMeasureSettler 参数与动作流口径，
 * 额外产出供 LLM 逐条人工判读的三层候选上下文（含 reasoning、工具输出、后续行为、M 原文案）：
 *   - A：现役 M 真候选（mRounds >= threshold，按 series 的 mark 去重，同 pre-step 规则）；
 *   - B：v2 候选（exitRounds / localRounds / setRounds >= threshold 首次 crossing，口径同 review-shadow）；
 *   - C：临门一脚准候选（曾进入 mRounds>=1 但整个 series 生命周期 max(mRounds) < threshold 的回路，取峰值点）。
 *
 * 用法：node scripts/replay-m-exam.mjs
 * 产物：<DSH_HOME>/logs/shadow-review/m-exam-points.json 与 m-exam-sheet-*.md
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { homedir } from 'node:os'
import {
  createMeasureSettler,
  measureVerdict,
  DEFAULT_MEASURE_COMMANDS,
  exitCodeOf,
  EDIT_TOOLS
} from '../lib/index.js'
import { metaMessageText } from '../lib/text.js'

export const EXAM_THRESHOLD = 3

const EXAM_MEASURE_CFG = {
  measureCommands: DEFAULT_MEASURE_COMMANDS,
  measureIntent: /验证|测试|复现|统计|测量|诊断|跑一遍|看看结果|verify|test|repro|measure|diagnos/i,
  measureScripts: /(?:^|[._\- ])(?:probe|diag|diagnose|verify|check|measure|bench|repro|inspect|ana|assert|test|spec)(?:[._\- ]|$)/i
}

function listZstdFiles(dir) {
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    const st = fs.statSync(p)
    if (st.isDirectory()) out.push(...listZstdFiles(p))
    else if (p.endsWith('.zstd')) out.push(p)
  }
  return out.sort()
}

function decompressFrames(buf) {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const offs = []
  let i = 0
  while ((i = buf.indexOf(magic, i)) !== -1) { offs.push(i); i += 4 }
  offs.push(buf.length)
  const chunks = []
  for (let k = 0; k < offs.length - 1; k += 1) {
    if (offs[k + 1] - offs[k] <= 5) continue
    try { chunks.push(zlib.zstdDecompressSync(buf.subarray(offs[k], offs[k + 1]))) } catch {}
  }
  return Buffer.concat(chunks).toString('utf8')
}

function parseArgsSafe(raw) {
  if (raw !== null && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return {}
  try { return JSON.parse(raw) } catch { return {} }
}

function short1(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** 从测试/命令输出里挑出真正的报错行与末尾几行，避免首行 PASS 遮住失败。 */
export function failureDigest(txt, maxChars = 650) {
  const s = String(txt ?? '')
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const bad = lines.filter((l) => /(?:FAIL\b|Failed Tests|AssertionError|Error:|TypeError|ReferenceError|✗|×|✖|\bfailed\b|not ok\b|exit code:\s*[1-9])/i.test(l) && !/^\[exit code: 0\]/.test(l))
  const picked = [...bad.slice(0, 6)]
  const tail = lines.slice(-3).filter((l) => !picked.includes(l))
  const body = [...picked, ...tail].join(' | ') || lines.slice(-3).join(' | ')
  return body.length > maxChars ? `${body.slice(0, maxChars)}…` : body
}

function reasoningTextOf(o) {
  const parts = []
  const blocks = o.data?.message?.content ?? o.data?.content
  if (Array.isArray(blocks)) {
    for (const b of blocks) if (b && (b.type === 'reasoning' || typeof b.thinking === 'string') && typeof (b.text ?? b.thinking) === 'string') parts.push(b.text ?? b.thinking)
  }
  return parts.join('\n').trim()
}

function makeExamState() {
  return {
    streakEdits: new Map(), blindWrites: 0, measureArmed: false, wroteWhileArmed: false, lastMeasure: void 0,
    fired: { AC: 0, B: 0, F: 0, P: 0, M: 0 }, measureSeries: new Map(), writeSeq: 0, failEpisodes: new Map(),
    clock: 0, failSeq: 0, repairChain: 0, lastFailSet: new Set(), lastFailWriteSeq: 0, seenFailTargets: new Set(),
    reportedRepairChain: 0, repairSeriesKey: void 0, ptcWrites: 0, partialMeasureCount: 0, edits: new Map(),
    writeSeen: new Set(), mShadowV2: new Map(), writePathLog: []
  }
}

function normScopePath(p, baseCwd = '') {
  let raw = String(p ?? '').trim().replace(/\\/g, '/')
  if (!/^(?:[A-Za-z]:|\/)/.test(raw) && baseCwd) raw = `${String(baseCwd).replace(/\\/g, '/')}/${raw}`
  let s = raw.replace(/\/+$/, '')
  const msys = /^\/([A-Za-z])(?=\/|$)/.exec(s)
  if (msys) s = `${msys[1]}:${s.slice(2)}`
  const out = []
  for (const part of s.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') { out.pop(); continue }
    out.push(part)
  }
  s = `${/^[A-Za-z]:/.test(s) ? '' : '/'}${out.join('/')}`
  return process.platform === 'win32' ? s.toLowerCase() : s
}

/** 单会话扫描：构建动作流喂 settler，同时保留完整事件时间线用于截取上下文。 */
function processSessionFile(file, threshold, onPoint) {
  const text = decompressFrames(fs.readFileSync(file))
  const calls = new Map()
  const stream = [] // { seq, turn, step, kind: 'r'|'c'|'o', ... }
  const actions = []
  let headerId = path.basename(path.dirname(file))
  let cwd = ''
  let lastTurn
  let lastStep
  for (const line of text.split('\n')) {
    if (line.length < 20) continue
    if (!line.includes('"session"') && !line.includes('"tool/') && !line.includes('"assistant/message"')) continue
    let o
    try { o = JSON.parse(line) } catch { continue }
    if (o.type === 'session') {
      if (o.id) headerId = o.id
      if (o.cwd && !cwd) cwd = o.cwd
      continue
    }
    const rawType = o.type
    if (rawType === 'assistant/message') {
      const rt = reasoningTextOf(o)
      const turn = o.data?.turn ?? lastTurn
      const step = o.data?.step ?? lastStep
      if (rt) stream.push({ seq: o.seq, turn, step, kind: 'r', text: rt })
      continue
    }
    const isPtcCall = rawType === 'tool/ptc-dispatch-start'
    const isPtcResult = rawType === 'tool/ptc-dispatch'
    if (rawType === 'tool/call' || isPtcCall) {
      const d = o.data ?? {}
      const cid = isPtcCall ? d.subCallId : d.callId
      if (!cid) continue
      const parent = typeof d.parentCallId === 'string' ? calls.get(d.parentCallId) : void 0
      const turn = d.turn ?? parent?.turn ?? lastTurn
      const step = d.step ?? parent?.step ?? lastStep
      const args = parseArgsSafe(d.arguments)
      const command = typeof args.command === 'string' ? args.command : ''
      const verdict = command ? measureVerdict(d.name, args, EXAM_MEASURE_CFG) : { obtains: false, verifies: false }
      calls.set(cid, { name: d.name, args, command, verdict, turn, step })
      lastTurn = turn ?? lastTurn
      lastStep = step ?? lastStep
      if (EDIT_TOOLS.has(d.name)) {
        const p = args.path ?? args.file_path ?? args.notebook_path ?? ''
        stream.push({ seq: o.seq, turn, step, kind: 'c', label: `${d.name} ${short1(p || '?', 110)}`, isWrite: true })
        if (typeof p === 'string' && p) actions.push({ seq: o.seq, kind: 'write', path: p, cwd: args.workdir || args.cwd || cwd })
      } else {
        stream.push({ seq: o.seq, turn, step, kind: 'c', label: `${d.name} ${short1(command || JSON.stringify(args), 160)}` })
      }
      continue
    }
    if (rawType === 'tool/result' || isPtcResult) {
      const d = o.data ?? {}
      const cid = isPtcResult ? d.subCallId : (d.message?.source?.callId ?? d.message?.toolCallId)
      const c = cid ? calls.get(cid) : void 0
      if (!c) continue
      const txt = isPtcResult
        ? (Array.isArray(d.content) ? d.content : []).map((b) => b?.text ?? '').filter(Boolean).join('\n')
        : (() => {
            const m = d.message ?? {}
            const parts = []
            if (Array.isArray(m.content)) for (const b of m.content) if (b && typeof b.text === 'string') parts.push(b.text)
            else if (typeof m.content === 'string') parts.push(m.content)
            return parts.join('\n')
          })()
      const exit = exitCodeOf(txt)
      const isErr = isPtcResult ? d.isError === true : (d.message?.isError === true || d.error !== void 0)
      let bracketExit
      for (const m of txt.matchAll(/\[exit code:\s*(-?\d+)\]/gi)) bracketExit = Number(m[1])
      const ok = !isErr && (bracketExit !== void 0 ? bracketExit === 0 : exit === 0 || exit === void 0)
      stream.push({ seq: o.seq, turn: c.turn, step: c.step, kind: 'o', label: `exit=${exit ?? '-'}${ok ? '' : ' FAIL'}`, digest: failureDigest(txt), ok })
      if (c.verdict && c.verdict.obtains === true) {
        actions.push({
          seq: o.seq, kind: 'result', tool: c.name, args: c.args, ok, exit,
          verifies: c.verdict.verifies === true, obtains: true, text: txt.slice(0, 50000), step: c.step, turn: c.turn
        })
      }
    }
  }
  stream.sort((a, b) => a.seq - b.seq)
  actions.sort((a, b) => a.seq - b.seq)

  const renderAround = (centerSeq) => {
    let idx = stream.findIndex((e) => e.seq === centerSeq)
    if (idx < 0) idx = 0
    const before = stream.slice(Math.max(0, idx - 11), idx + 1)
    const after = stream.slice(idx + 1, idx + 13)
    const fmt = (e, isCur) => {
      const tag = `[${e.kind.toUpperCase()} t${e.turn ?? '?'}s${e.step ?? '?'} #${e.seq}]`
      if (e.kind === 'r') {
        const limit = isCur ? 1100 : (e === before[before.length - 2] ? 600 : 340)
        const tail = e.text.length > limit ? e.text.slice(-limit) : e.text
        return `${tag} 想法: ${tail.replace(/\s+/g, ' ')}`
      }
      if (e.kind === 'c') return `${tag} 调用: ${e.label}`
      return `${tag} 结果 ${e.label} — ${e.digest}`
    }
    const bLines = before.map((e) => fmt(e, e.seq === centerSeq))
    const aLines = after.map((e) => fmt(e, false))
    return { before: bLines, after: aLines }
  }

  const settler = createMeasureSettler({ cfg: { ...EXAM_MEASURE_CFG, decayEditsOnVerify: true, familyMinFingerprints: 3, repeatFamilyThreshold: 4, oscillationThreshold: 3, metaNoProgressRounds: threshold } })
  const s = makeExamState()
  const emittedOld = new Map()
  const emittedV2 = new Map()
  // 追踪每个 series 的真实计数递增：只有 mRounds 在本次失败上递增时才更新峰值 seq（不被后续无关/转绿但不清账的命令覆盖）
  const seriesPeak = new Map()
  const lastCounted = new Map()
  const chainFails = new Map() // series -> 最近 5 次计入计数的失败 {seq, afterRounds, digest, cmd}
  let mSeq = 0
  for (const e of actions) {
    if (e.kind === 'write') {
      s.writeSeq += 1
      s.writePathLog.push({ seq: s.writeSeq, path: normScopePath(e.path, e.cwd || cwd) })
      if (s.writePathLog.length > 256) s.writePathLog.shift()
      continue
    }
    settler(s, { tool: e.tool, args: e.args, ok: e.ok, exit: e.exit, atStep: e.step, text: e.text, cwd: cwd || undefined, verifies: e.verifies, obtains: true })
    for (const [series, seriesObj] of s.measureSeries.entries()) {
      const rounds = Number(seriesObj.mRounds) || 0
      const prevR = lastCounted.get(series) ?? 0
      lastCounted.set(series, rounds)
      if (rounds > prevR) {
        const arr = chainFails.get(series) || []
        arr.push({ seq: e.seq, afterRounds: rounds, digest: failureDigest(e.text, 320), cmd: short1(e.args.command ?? '', 140), setSize: Array.isArray(seriesObj.mLastSet) ? seriesObj.mLastSet.length : 0 })
        chainFails.set(series, arr.slice(-5))
      }
      const pk = seriesPeak.get(series)
      if (rounds > prevR && (!pk || rounds >= pk.rounds)) {
        seriesPeak.set(series, {
          seriesKey: String(series), rounds, seq: e.seq, turn: e.turn, step: e.step,
          targets: Array.isArray(seriesObj.mTargets) ? [...seriesObj.mTargets] : [],
          sample: String(seriesObj.mSample ?? ''),
          windows: Array.isArray(seriesObj.mWindows) ? seriesObj.mWindows.map((w) => [...w]) : [],
          lastSetSize: Array.isArray(seriesObj.mLastSet) ? seriesObj.mLastSet.length : 0,
          command: short1(e.args.command ?? '', 220)
        })
      }
      if (rounds < threshold) continue
      const targets = Array.isArray(seriesObj.mTargets) ? seriesObj.mTargets : []
      const sample = typeof seriesObj.mSample === 'string' ? seriesObj.mSample : ''
      const mark = `${rounds}|${targets.join(',')}|${sample}`
      let set = emittedOld.get(series)
      if (!set) { set = new Set(); emittedOld.set(series, set) }
      if (set.has(mark)) continue
      set.add(mark)
      mSeq += 1
      const pts = renderAround(e.seq)
      onPoint({
        kind: 'A', tag: `A${mSeq}`, seriesKey: String(series), id: `${headerId}|${e.seq}`,
        session: headerId, cwd, turn: e.turn, step: e.step, seq: e.seq, mRounds: rounds,
        targets, sample, windows: Array.isArray(seriesObj.mWindows) ? seriesObj.mWindows.map((w) => w.length) : [],
        lastSetSize: Array.isArray(seriesObj.mLastSet) ? seriesObj.mLastSet.length : 0,
        command: short1(e.args.command ?? '', 220),
        mText: metaMessageText({ rounds, targets, sample }, { selfReport: false }),
        chainFails: chainFails.get(series) || [],
        v2AtThisStep: v2Snapshot(s), ...pts
      })
    }
    if (s.mShadowV2 instanceof Map) {
      for (const st of s.mShadowV2.values()) {
        const crossing = []
        if (st.exitRounds >= threshold) crossing.push('exit')
        if (st.localRounds >= threshold) crossing.push('local')
        if (st.setRounds >= threshold) crossing.push('set')
        if (crossing.length === 0) continue
        const dedupKey = `${st.key}|${crossing.join('+')}`
        if (emittedV2.has(dedupKey)) continue
        emittedV2.set(dedupKey, true)
        mSeq += 1
        const pts = renderAround(e.seq)
        onPoint({
          kind: 'B', tag: `B${mSeq}`, seriesKey: `v2:${st.key}`, cross: crossing.join('+'), id: `${headerId}|${e.seq}`,
          session: headerId, cwd, turn: e.turn, step: e.step, seq: e.seq,
          exitRounds: st.exitRounds, localRounds: st.localRounds, setRounds: st.setRounds,
          targets: [st.target], sample: st.sample, command: short1(e.args.command ?? '', 220),
          mText: `(v2 口径不注入文案；若按同文案 rounds=${st.exitRounds}：) ${metaMessageText({ rounds: st.exitRounds, targets: [st.target], sample: st.sample }, { selfReport: false }).split('\n')[0]}`,
          v2AtThisStep: v2Snapshot(s), ...pts
        })
      }
    }
  }
  // C 类：全 series 峰值 mRounds >= 1 且从未 >= threshold（pk.seq 保证是使 mRounds 递增到峰值的那次失败结果）
  let cSeq = 0
  for (const [serKey, pk] of seriesPeak.entries()) {
    if (pk.rounds >= threshold || pk.rounds < 1) continue
    cSeq += 1
    const pts = renderAround(pk.seq)
    onPoint({
      kind: 'C', tag: `C-${headerId.slice(8, 14)}-${pk.rounds}-${pk.seq}`, seriesKey: pk.seriesKey,
      id: `${headerId}|${pk.seq}`, session: headerId, cwd, turn: pk.turn, step: pk.step, seq: pk.seq,
      mRounds: pk.rounds, targets: pk.targets, sample: pk.sample, windows: pk.windows.map((w) => w.length),
      lastSetSize: pk.lastSetSize, command: pk.command,
      mText: `(未达阈值不注入；假想 threshold=2 文案 rounds=${pk.rounds}) ${metaMessageText({ rounds: pk.rounds, targets: pk.targets, sample: pk.sample }, { selfReport: false }).split('\n')[0]}`,
      chainFails: chainFails.get(serKey) || [],
      v2AtThisStep: v2Snapshot(s), ...pts
    })
  }
  return { seriesSeen: seriesPeak.size, seriesPeakCounts: [...seriesPeak.values()].reduce((a, p) => { a[p.rounds] = (a[p.rounds] || 0) + 1; return a }, {}) }
}

function v2Snapshot(s) {
  if (!(s.mShadowV2 instanceof Map)) return []
  return [...s.mShadowV2.values()].filter((st) => st.exitRounds > 0 || st.localRounds > 0).map((st) => `${st.target}: exit=${st.exitRounds},local=${st.localRounds},set=${st.setRounds}`)
}

export function runMExam() {
  if (typeof zlib.zstdDecompressSync !== 'function') throw new Error('需要 Node >= 22.15 zstdDecompressSync')
  const home = process.env.DSH_HOME || path.join(homedir(), '.dsh')
  const sessionsDir = path.join(home, 'sessions')
  const outDir = path.join(home, 'logs', 'shadow-review')
  fs.mkdirSync(outDir, { recursive: true })
  const files = listZstdFiles(sessionsDir)
  const points = []
  const stats = { files: files.length, sessionsRead: 0, A: 0, B: 0, C: 0, maxRoundsHist: {}, maxSeriesReached2: 0, maxSeriesReached3: 0 }
  const seenIds = new Set()
  let fileIdx = 0
  for (const f of files) {
    fileIdx += 1
    try {
      const r = processSessionFile(f, EXAM_THRESHOLD, (p) => {
        if (seenIds.has(`${p.kind}|${p.id}`)) return
        seenIds.add(`${p.kind}|${p.id}`)
        points.push(p)
      })
      stats.sessionsRead += 1
      for (const [k, v] of Object.entries(r.seriesPeakCounts)) {
        stats.maxRoundsHist[k] = (stats.maxRoundsHist[k] || 0) + v
      }
    } catch (err) {
      console.error(`skip ${f}: ${err.message}`)
    }
    if (fileIdx % 300 === 0) console.log(`progress ${fileIdx}/${files.length} points=${points.length}`)
  }
  stats.A = points.filter((p) => p.kind === 'A').length
  stats.B = points.filter((p) => p.kind === 'B').length
  stats.C = points.filter((p) => p.kind === 'C').length

  // 独立局面去重：fork/恢复分支共享父历史（turn/step/seq 完全相同），按 turn+step+seq+命令去重。
  const sitKeyOf = (p) => `${p.turn}|${p.step}|${p.seq}|${p.command.slice(0, 50)}`
  const rawSelected = [...points.filter((p) => p.kind === 'A'), ...points.filter((p) => p.kind === 'B'), ...points.filter((p) => p.kind === 'C')]
  const selected = []
  const sitSeen = new Map()
  const statsExtra = { rawA: points.filter((p) => p.kind === 'A').length, rawB: points.filter((p) => p.kind === 'B').length, rawC: points.filter((p) => p.kind === 'C').length }
  for (const p of rawSelected) {
    const k = sitKeyOf(p)
    if (sitSeen.has(k)) {
      const prev = selected[sitSeen.get(k)]
      prev.mergedKinds = [...new Set([...(prev.mergedKinds || [prev.kind]), p.kind])]
      continue
    }
    sitSeen.set(k, selected.length)
    selected.push({ ...p, mergedKinds: [p.kind] })
  }
  selected.forEach((p, i) => { p.examNo = i + 1; p.examLabel = `Q${i + 1}` })
  const distinctSeriesA = new Set(points.filter((p) => p.kind === 'A').map((p) => `${p.session}|${p.seriesKey}`)).size
  fs.writeFileSync(path.join(outDir, 'm-exam-points.json'), JSON.stringify({ stats, selectedCount: selected.length, selected }, null, 1), 'utf8')

  // 渲染成多张 Markdown sheet（每张约 20 题，方便完整阅读）
  const perSheet = 20
  for (let s = 0; s < Math.ceil(selected.length / perSheet); s += 1) {
    const slice = selected.slice(s * perSheet, (s + 1) * perSheet)
    const lines = []
    for (const q of slice) {
      lines.push(`## ${q.examLabel} | 类型=${q.kind}${q.overlapsA ? '(与A同点)' : ''} | sess=${q.session.slice(0, 26)} turn=${q.turn} step=${q.step} seq=${q.seq}`)
      lines.push(`题号归属：mergedKinds=${JSON.stringify(q.mergedKinds)}`)
      lines.push(`机械状态：mRounds=${q.mRounds ?? '-'} v2(exit=${q.exitRounds ?? '-'},local=${q.localRounds ?? '-'},set=${q.setRounds ?? '-'}) lastSetSize=${q.lastSetSize ?? '-'} failTargets=${JSON.stringify(q.targets)}`)
      if (Array.isArray(q.chainFails) && q.chainFails.length > 0) {
        lines.push('计入 mRounds 的连续失败链：')
        for (const cf of q.chainFails) lines.push(`  · #${cf.seq} 计后mRounds=${cf.afterRounds} setSize=${cf.setSize} cmd=${cf.cmd} :: ${cf.digest}`)
      }
      lines.push(`触发命令：${q.command}`)
      lines.push(`M sample：${short1(q.sample, 200)}`)
      lines.push(`M 首行文案：${q.mText.split('\n')[0]} | 最近v2计数：${(q.v2AtThisStep || []).slice(0, 3).join(' ; ')}`)
      lines.push('--- 触发前上下文（>>> 为触发失败结果）---')
      for (const b of q.before) lines.push((b.includes(`#${q.seq}]`) && b.includes('结果') ? '>>> ' : '') + b)
      lines.push('--- 触发后行为（M 若在 pre-step 发出，模型将看不到这段后续、被拦去写三段话）---')
      for (const a of q.after) lines.push(a)
      lines.push('')
    }
    fs.writeFileSync(path.join(outDir, `m-exam-sheet-${s + 1}.md`), lines.join('\n'), 'utf8')
  }
  fs.writeFileSync(path.join(outDir, 'm-exam-summary.json'), JSON.stringify({ stats, statsExtra, distinctSeriesA, uniqueSituations: selected.length }, null, 2), 'utf8')
  console.log(JSON.stringify({ stats, statsExtra, distinctSeriesA, selectedCount: selected.length, sheets: Math.ceil(selected.length / perSheet) }, null, 2))
}

if (import.meta.url.endsWith(path.basename(process.argv[1] ?? ''))) {
  runMExam()
}
