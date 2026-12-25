#!/usr/bin/env node
/**
 * 真机回顾工具（只读宿主会话与插件日志；不写任何线上配置、不改插件判据）。
 *
 * 用途：把 Phase 1 的 meta-shadow-v2 / 旧 meta-shadow / measure 清账观测转成
 * 「可人工标注、可累积精确率、能给出 Gate 1 是否沉淀达标」的闭环报告。
 *
 * 产物全部落在仓库外（默认 `<DSH_HOME>/logs/shadow-review/`），不进 git。
 *
 * 用法（在本仓库根目录执行）：
 *   node scripts/review-shadow.mjs --replay            # 全量历史会话回放 → candidates.jsonl
 *   node scripts/review-shadow.mjs --online            # 线上日志回链宿主会话 → online-candidates.jsonl
 *   node scripts/review-shadow.mjs --all               # 回放 + 线上 + 汇总报告
 *   node scripts/review-shadow.mjs --summary           # 重算 summary.md / summary.json
 *   node scripts/review-shadow.mjs --label <id> stuck  # 打标签（id 支持逗号分隔多个），标签见 LABEL_KINDS
 *
 * 注意：解压宿主 .zstd 会话需要 Node >= 22.15 的 zlib.zstdDecompressSync；
 * 纯函数（标注汇总、Gate 评估、参数解析）不依赖 zstd，在 Node >= 20 下可正常单测。
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import {
  createMeasureSettler,
  measureVerdict,
  DEFAULT_MEASURE_COMMANDS,
  exitCodeOf,
  EDIT_TOOLS
} from '../lib/index.js'
import { parseLine, parseLog } from '../lib/panel.js'

export const LABEL_KINDS = ['stuck', 'tdd-progress', 'multi-explore', 'wrapper-noise', 'other']

function normalizeLabelEntry(entry) {
  const value = typeof entry === 'string' ? entry : entry !== null && typeof entry === 'object' ? entry.label : void 0
  return typeof value === 'string' && LABEL_KINDS.includes(value) ? value : null
}

/** 各指标独立统计标注精确率（stuck / 已标注），未标注样本不进分母。 */
export function summarizeLabels(candidates, labels) {
  const map = labels !== null && typeof labels === 'object' ? labels : {}
  const byMetric = {}
  const labelCounts = { stuck: 0, 'tdd-progress': 0, 'multi-explore': 0, 'wrapper-noise': 0, other: 0 }
  const unlabeledIds = []
  let labeled = 0
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (!c || typeof c.id !== 'string') continue
    const lab = normalizeLabelEntry(map[c.id])
    if (lab === null) unlabeledIds.push(c.id)
    else {
      labeled += 1
      labelCounts[lab] += 1
    }
    for (const m of Array.isArray(c.metrics) ? c.metrics : []) {
      const name = String(m)
      if (byMetric[name] === void 0) byMetric[name] = { total: 0, labeled: 0, stuck: 0, precision: null }
      const bucket = byMetric[name]
      bucket.total += 1
      if (lab !== null) {
        bucket.labeled += 1
        if (lab === 'stuck') bucket.stuck += 1
      }
    }
  }
  for (const bucket of Object.values(byMetric)) {
    bucket.precision = bucket.labeled > 0 ? bucket.stuck / bucket.labeled : null
  }
  return {
    total: Array.isArray(candidates) ? candidates.length : 0,
    labeled,
    labelCounts,
    byMetric,
    unlabeledIds: unlabeledIds.slice(0, 500)
  }
}

/** Gate 1：线上候选样本数、独立会话数、人工标注完成率三门同时满足才 ready。 */
export function evaluateOnlineGate(onlineCandidates, labels, opts = {}) {
  const minCandidates = Number.isFinite(opts.minCandidates) ? opts.minCandidates : 80
  const minSessions = Number.isFinite(opts.minSessions) ? opts.minSessions : 30
  const minLabeledRatio = Number.isFinite(opts.minLabeledRatio) ? opts.minLabeledRatio : 0.8
  const list = Array.isArray(onlineCandidates) ? onlineCandidates : []
  const sessions = new Set()
  let labeled = 0
  for (const c of list) {
    if (c && typeof c.session === 'string' && c.session.length > 0) sessions.add(c.session)
    if (normalizeLabelEntry(labels?.[c?.id]) !== null) labeled += 1
  }
  const total = list.length
  const sessionsCount = sessions.size
  const labeledRatio = total > 0 ? labeled / total : 0
  const reasons = []
  if (total < minCandidates) reasons.push(`线上候选样本 ${total} < ${minCandidates}`)
  if (sessionsCount < minSessions) reasons.push(`覆盖独立会话 ${sessionsCount} < ${minSessions}`)
  if (labeledRatio < minLabeledRatio) reasons.push(`标注完成率 ${(labeledRatio * 100).toFixed(1)}% < ${(minLabeledRatio * 100).toFixed(0)}%`)
  return {
    ready: reasons.length === 0,
    total,
    sessionsCount,
    labeled,
    labeledRatio,
    thresholds: { minCandidates, minSessions, minLabeledRatio },
    reasons
  }
}

/** 按 seq 定位中心事件，切前后 ±radius 条时间线（首尾自动截断）。 */
export function buildContextWindow(events, centerSeq, radius = 6) {
  const list = Array.isArray(events) ? events : []
  if (list.length === 0) return []
  let idx = list.findIndex((e) => Number(e?.seq) >= Number(centerSeq))
  if (idx < 0) idx = list.length - 1
  return list.slice(Math.max(0, idx - radius), Math.min(list.length, idx + radius + 1))
}

export function parseReviewArgs(argv) {
  const out = {
    mode: 'summary', dir: '', sessionsDir: '', logsDir: '',
    labelIds: [], labelValue: '', note: '', labelsFile: '',
    threshold: 3, rebuildIndex: false
  }
  const args = Array.isArray(argv) ? argv : []
  const need = (i, name) => {
    if (i + 1 >= args.length || args[i + 1] === void 0) throw new Error(`${name} 缺少参数值`)
    return args[i + 1]
  }
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]
    if (a === '--replay') out.mode = 'replay'
    else if (a === '--online') out.mode = 'online'
    else if (a === '--all') out.mode = 'all'
    else if (a === '--summary') out.mode = 'summary'
    else if (a === '--rebuild-index') out.rebuildIndex = true
    else if (a === '--label') {
      out.labelIds = String(need(i, '--label')).split(',').map((s) => s.trim()).filter(Boolean)
      const label = need(i + 1, '--label 的标签')
      if (!LABEL_KINDS.includes(label)) throw new Error(`非法标签 ${label}（可选：${LABEL_KINDS.join(' / ')}）`)
      out.labelValue = label
      out.mode = 'label'
      i += 2
    } else if (a === '--note') {
      out.note = String(need(i, '--note'))
      i += 1
    } else if (a === '--labels-file') {
      out.labelsFile = String(need(i, '--labels-file'))
      out.mode = 'import-labels'
      i += 1
    } else if (a === '--dir') {
      out.dir = String(need(i, '--dir'))
      i += 1
    } else if (a === '--sessions') {
      out.sessionsDir = String(need(i, '--sessions'))
      i += 1
    } else if (a === '--logs') {
      out.logsDir = String(need(i, '--logs'))
      i += 1
    } else if (a === '--threshold') {
      const n = Number(need(i, '--threshold'))
      if (!Number.isInteger(n) || n < 1) throw new Error('--threshold 必须是 >=1 的整数')
      out.threshold = n
      i += 1
    } else {
      throw new Error(`未知参数 ${a}`)
    }
  }
  return out
}

/** P-M3 清账观测汇总：各 amnesty 分支次数与平均 blindBefore，老日志无字段记 missing。 */
export function summarizeAmnesty(measureRecords) {
  const list = (Array.isArray(measureRecords) ? measureRecords : []).filter((r) => r && r.kind === 'measure')
  const amnestyCounts = {}
  const sumByAmnesty = {}
  let withObs = 0
  let missing = 0
  for (const r of list) {
    if (r.amnesty === void 0) {
      missing += 1
      continue
    }
    withObs += 1
    const key = String(r.amnesty)
    amnestyCounts[key] = (amnestyCounts[key] ?? 0) + 1
    sumByAmnesty[key] = (sumByAmnesty[key] ?? 0) + (Number.isFinite(r.blindBefore) ? r.blindBefore : 0)
  }
  const avgBlindBefore = {}
  for (const [k, count] of Object.entries(amnestyCounts)) {
    avgBlindBefore[k] = Math.round((sumByAmnesty[k] / count) * 100) / 100
  }
  return { total: list.length, withObs, missing, amnestyCounts, avgBlindBefore }
}

// ── 以下为 CLI 运行期辅助（zstd 惰性调用，不在 import 时执行）──────────────────

const MEASURE_CFG = {
  measureCommands: DEFAULT_MEASURE_COMMANDS,
  measureIntent: /验证|测试|复现|统计|测量|诊断|跑一遍|看看结果|verify|test|repro|measure|diagnos/i,
  measureScripts: /(?:^|[._\- ])(?:probe|diag|diagnose|verify|check|measure|bench|repro|inspect|ana|assert|test|spec)(?:[._\- ]|$)/i
}

function shorten(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

function sha16(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16)
}

function defaultPaths(opts) {
  const home = process.env.DSH_HOME || path.join(homedir(), '.dsh')
  return {
    dir: opts.dir || path.join(home, 'logs', 'shadow-review'),
    sessionsDir: opts.sessionsDir || path.join(home, 'sessions'),
    logsDir: opts.logsDir || path.join(home, 'logs')
  }
}

function requireZstd() {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error('读取宿主 .zstd 会话需要 Node >= 22.15（zlib.zstdDecompressSync）；纯函数汇总不受影响。')
  }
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

function frameOffsets(buf) {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const offs = []
  let i = 0
  while ((i = buf.indexOf(magic, i)) !== -1) { offs.push(i); i += 4 }
  offs.push(buf.length)
  return offs
}

function decompressFrames(buf) {
  requireZstd()
  const offs = frameOffsets(buf)
  const chunks = []
  for (let k = 0; k < offs.length - 1; k += 1) {
    if (offs[k + 1] - offs[k] <= 5) continue
    try { chunks.push(zlib.zstdDecompressSync(buf.subarray(offs[k], offs[k + 1]))) } catch {}
  }
  return Buffer.concat(chunks).toString('utf8')
}

function parseToolArgsSafe(raw) {
  if (raw !== null && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return {}
  try { return JSON.parse(raw) } catch { return {} }
}

function resultTextSafe(data) {
  const m = data?.message ?? {}
  const parts = []
  if (Array.isArray(m.content)) for (const b of m.content) if (b && typeof b.text === 'string') parts.push(b.text)
  else if (typeof m.content === 'string') parts.push(m.content)
  return parts.join('\n')
}

/** 读取一个宿主会话，返回给 settler 的动作流和给人看的时间线摘要（同序按 seq）。 */
function readSessionBundle(file) {
  const text = decompressFrames(fs.readFileSync(file))
  const calls = new Map()
  const timeline = []
  const actions = []
  let headerId = path.basename(path.dirname(file))
  let cwd = ''
  let lastTurn
  let lastStep
  for (const line of text.split('\n')) {
    if (line.length < 20) continue
    if (!line.includes('"session"') && !line.includes('"tool/')) continue
    let o
    try { o = JSON.parse(line) } catch { continue }
    if (o.type === 'session') {
      if (o.id) headerId = o.id
      if (o.cwd && !cwd) cwd = o.cwd
      continue
    }
    const rawType = o.type
    const isPtcCall = rawType === 'tool/ptc-dispatch-start'
    const isPtcResult = rawType === 'tool/ptc-dispatch'
    if (rawType === 'tool/call' || isPtcCall) {
      const d = o.data ?? {}
      const cid = isPtcCall ? d.subCallId : d.callId
      if (!cid) continue
      const parent = typeof d.parentCallId === 'string' ? calls.get(d.parentCallId) : void 0
      const turn = d.turn ?? parent?.turn ?? lastTurn
      const step = d.step ?? parent?.step ?? lastStep
      const args = parseToolArgsSafe(d.arguments)
      const command = typeof args.command === 'string' ? args.command : ''
      const verdict = command ? measureVerdict(d.name, args, MEASURE_CFG) : { obtains: false, verifies: false }
      calls.set(cid, { name: d.name, args, command, verdict, turn, step, cwd: args.workdir || args.cwd || cwd })
      lastTurn = turn ?? lastTurn
      lastStep = step ?? lastStep
      if (EDIT_TOOLS.has(d.name)) {
        const p = args.path ?? args.file_path ?? args.notebook_path ?? ''
        const ps = typeof p === 'string' ? p : ''
        timeline.push({ seq: o.seq, turn, step, kind: 'write', label: `${d.name} ${shorten(ps || '?', 90)}` })
        if (ps) actions.push({ seq: o.seq, kind: 'write', path: ps, cwd: args.workdir || args.cwd || cwd })
      } else if (command) {
        timeline.push({ seq: o.seq, turn, step, kind: 'cmd', label: `$ ${shorten(command, 110)}`, command })
      }
      continue
    }
    if (rawType === 'tool/result' || isPtcResult) {
      const d = o.data ?? {}
      const cid = isPtcResult ? d.subCallId : (d.message?.source?.callId ?? d.message?.toolCallId)
      const c = cid ? calls.get(cid) : void 0
      if (!c) continue
      if (isPtcResult && !c.command && typeof d.arguments?.command === 'string') {
        c.args = parseToolArgsSafe(d.arguments)
        c.command = d.arguments.command
        c.verdict = measureVerdict(d.name, c.args, MEASURE_CFG)
      }
      const txt = isPtcResult
        ? (Array.isArray(d.content) ? d.content : []).map((b) => b?.text ?? '').filter(Boolean).join('\n')
        : resultTextSafe(d)
      const exit = exitCodeOf(txt)
      const isErr = isPtcResult ? d.isError === true : (d.message?.isError === true || d.error !== void 0)
      let bracketExit
      for (const m of txt.matchAll(/\[exit code:\s*(-?\d+)\]/gi)) bracketExit = Number(m[1])
      const ok = !isErr && (bracketExit !== void 0 ? bracketExit === 0 : exit === 0 || exit === void 0)
      timeline.push({
        seq: o.seq,
        turn: c.turn,
        step: c.step,
        kind: 'result',
        label: `  ↳ exit=${exit ?? '-'}${ok ? '' : ' FAIL'} ${shorten(txt.slice(-140), 110)}`,
        ok,
        exit: exit ?? null
      })
      if (c.verdict && c.verdict.obtains === true) {
        actions.push({
          seq: o.seq, kind: 'result', tool: c.name, args: c.args, ok, exit,
          verifies: c.verdict.verifies === true, obtains: true, text: txt.slice(0, 50000), step: c.step, turn: c.turn
        })
      }
    }
  }
  timeline.sort((a, b) => a.seq - b.seq)
  actions.sort((a, b) => a.seq - b.seq)
  return { headerId, cwd, timeline, actions }
}

function makeSettlerState() {
  return {
    streakEdits: new Map(), blindWrites: 0, measureArmed: false, wroteWhileArmed: false, lastMeasure: void 0,
    fired: { AC: 0, B: 0, F: 0, P: 0, M: 0 }, measureSeries: new Map(), writeSeq: 0, failEpisodes: new Map(),
    clock: 0, failSeq: 0, repairChain: 0, lastFailSet: new Set(), lastFailWriteSeq: 0, seenFailTargets: new Set(),
    reportedRepairChain: 0, repairSeriesKey: void 0, ptcWrites: 0, partialMeasureCount: 0, edits: new Map(),
    writeSeen: new Set(), mShadowV2: new Map(), writePathLog: []
  }
}

function normPathForScope(p, baseCwd = '') {
  let raw = String(p ?? '').trim().replace(/\\/g, '/')
  const isAbs = /^(?:[A-Za-z]:|\/)/.test(raw)
  if (!isAbs && baseCwd) raw = `${String(baseCwd).replace(/\\/g, '/')}/${raw}`
  let s = raw.replace(/\/+$/, '')
  const msys = /^\/([A-Za-z])(?=\/|$)/.exec(s)
  if (msys) s = `${msys[1]}:${s.slice(2)}`
  const out = []
  for (const part of s.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') { out.pop(); continue }
    out.push(part)
  }
  const prefix = /^[A-Za-z]:/.test(s) ? '' : '/'
  s = prefix + out.join('/')
  if (process.platform === 'win32') s = s.toLowerCase()
  return s
}

function runReplay(opts, paths) {
  const files = listZstdFiles(paths.sessionsDir)
  const candidates = []
  let settleErrors = 0
  const byMetricCount = { old: 0, exit: 0, local: 0, set: 0 }
  for (const file of files) {
    let bundle
    try { bundle = readSessionBundle(file) } catch { continue }
    const settler = createMeasureSettler({ cfg: { ...MEASURE_CFG, decayEditsOnVerify: true, familyMinFingerprints: 3, repeatFamilyThreshold: 4, oscillationThreshold: 3, metaNoProgressRounds: opts.threshold } })
    const s = makeSettlerState()
    const emittedOld = new Map()
    const emittedV2 = new Map()
    for (const e of bundle.actions) {
      if (e.kind === 'write') {
        s.writeSeq += 1
        s.writePathLog.push({ seq: s.writeSeq, path: normPathForScope(e.path, e.cwd || bundle.cwd) })
        if (s.writePathLog.length > 256) s.writePathLog.shift()
        continue
      }
      try {
        settler(s, { tool: e.tool, args: e.args, ok: e.ok, exit: e.exit, atStep: e.step, text: e.text, cwd: bundle.cwd || undefined, verifies: e.verifies, obtains: true })
      } catch {
        settleErrors += 1
        continue
      }
      // 旧 M 候选：按 series 对象身份去重各自已达阈值的 mark
      for (const [series, seriesObj] of s.measureSeries.entries()) {
        const rounds = Number(seriesObj.mRounds) || 0
        if (rounds < opts.threshold) continue
        const targets = Array.isArray(seriesObj.mTargets) ? seriesObj.mTargets : []
        const sample = typeof seriesObj.mSample === 'string' ? seriesObj.mSample : ''
        const mark = `${rounds}|${targets.join(',')}|${sample}`
        let set = emittedOld.get(series)
        if (!set) { set = new Set(); emittedOld.set(series, set) }
        if (set.has(mark)) continue
        set.add(mark)
        const id = sha16(`replay|old|${bundle.headerId}|${String(series)}|${e.seq}|${mark}`)
        byMetricCount.old += 1
        candidates.push({
          id, source: 'replay', metric: 'old', metrics: ['old'],
          session: bundle.headerId, turn: e.turn ?? null, step: e.step ?? null, seq: e.seq,
          target: targets.join(', '), scope: bundle.cwd || '', rounds,
          triggerRounds: { exit: null, local: null, set: null }, sample,
          command: shorten(e.args.command ?? '', 220),
          timeline: buildContextWindow(bundle.timeline, e.seq, 6).map((t) => ({ seq: t.seq, turn: t.turn, step: t.step, kind: t.kind, label: t.label }))
        })
      }
      // 新 v2：同一 (目标键, 达阈值口径组合) 首次出现时记一条候选，候选同时计入各 metrics 口径精度分母，
      // 既不把同一决策点按 3 个口径拆成 3 倍样本，也保证各口径分母独立可算。
      if (s.mShadowV2 instanceof Map) {
        for (const st of s.mShadowV2.values()) {
          const crossing = []
          if (st.exitRounds >= opts.threshold) crossing.push('exit')
          if (st.localRounds >= opts.threshold) crossing.push('local')
          if (st.setRounds >= opts.threshold) crossing.push('set')
          if (crossing.length === 0) continue
          const dedupKey = `${st.key}|${crossing.join('+')}`
          if (emittedV2.has(dedupKey)) continue
          emittedV2.set(dedupKey, true)
          const metric = crossing[0]
          const id = sha16(`replay|${dedupKey}|${bundle.headerId}|${st.key}|${e.seq}`)
          for (const m of crossing) byMetricCount[m] += 1
          candidates.push({
            id, source: 'replay', metric, metrics: crossing,
            session: bundle.headerId, turn: e.turn ?? null, step: e.step ?? null, seq: e.seq,
            target: st.target, scope: st.scope, rounds: Math.max(st.exitRounds, st.localRounds, st.setRounds),
            triggerRounds: { exit: st.exitRounds, local: st.localRounds, set: st.setRounds },
            sample: st.sample,
            command: shorten(e.args.command ?? '', 220),
            timeline: buildContextWindow(bundle.timeline, e.seq, 6).map((t) => ({ seq: t.seq, turn: t.turn, step: t.step, kind: t.kind, label: t.label }))
          })
        }
      }
    }
  }
  writeJsonl(path.join(paths.dir, 'candidates.jsonl'), candidates)
  return { files: files.length, candidates: candidates.length, byMetricCount, settleErrors }
}

function readHeaderIdAndCwd(file) {
  const fd = fs.openSync(file, 'r')
  try {
    const head = Buffer.alloc(65536)
    const n = fs.readSync(fd, head, 0, head.length, 0)
    const slice = head.subarray(0, n)
    const offs = frameOffsets(slice)
    const end = offs.length > 1 ? offs[1] : slice.length
    requireZstd()
    const firstFrame = zlib.zstdDecompressSync(slice.subarray(offs[0], end)).toString('utf8')
    for (const line of firstFrame.split('\n')) {
      if (!line.includes('"session"')) continue
      try {
        const o = JSON.parse(line)
        if (o.type === 'session') return { id: o.id ?? '', cwd: o.cwd ?? '' }
      } catch {}
    }
  } catch {} finally {
    fs.closeSync(fd)
  }
  return { id: path.basename(path.dirname(file)), cwd: '' }
}

function buildSessionIndex(sessionsDir, indexFile, force) {
  const files = listZstdFiles(sessionsDir)
  if (!force && fs.existsSync(indexFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
      if (saved && Array.isArray(saved.files) && saved.files.length === files.length) return saved
    } catch {}
  }
  const byId = {}
  for (const file of files) {
    const meta = readHeaderIdAndCwd(file)
    if (meta.id) byId[meta.id] = { file, cwd: meta.cwd }
  }
  const saved = { builtAt: new Date().toISOString(), files, byId }
  fs.writeFileSync(indexFile, JSON.stringify(saved), 'utf8')
  return saved
}

function pluginLogFiles(logsDir) {
  if (!fs.existsSync(logsDir)) return []
  const base = path.join(logsDir, 'better-debug.log')
  const out = []
  if (fs.existsSync(`${base}.baseline`)) out.push(`${base}.baseline`)
  const nums = []
  for (const f of fs.readdirSync(logsDir)) {
    const m = /^better-debug\.log\.(\d+)$/.exec(f)
    if (m) nums.push(Number(m[1]))
  }
  for (const n of nums.sort((a, b) => b - a)) out.push(`${base}.${n}`)
  if (fs.existsSync(base)) out.push(base)
  return out
}

function runOnline(opts, paths) {
  const index = buildSessionIndex(paths.sessionsDir, path.join(paths.dir, 'session-index.json'), opts.rebuildIndex)
  const seenLines = new Set()
  const shadowRecords = []
  const measureRecords = []
  for (const lf of pluginLogFiles(paths.logsDir)) {
    for (const raw of fs.readFileSync(lf, 'utf8').split('\n')) {
      if (raw.length < 10 || seenLines.has(raw)) continue
      seenLines.add(raw)
      if (raw.includes(' meta-shadow') || raw.includes(' measure ')) {
        const r = parseLine(raw)
        if (r?.kind === 'meta-shadow-v2' || r?.kind === 'meta-shadow') shadowRecords.push(r)
        else if (r?.kind === 'measure') measureRecords.push(r)
      }
    }
  }
  const dedup = new Map()
  const cache = new Map()
  let unmatchedSession = 0
  for (const rec of shadowRecords) {
    const isV2 = rec.kind === 'meta-shadow-v2'
    const crossing = isV2
      ? [
          ...(rec.exitRounds >= opts.threshold ? ['exit'] : []),
          ...(rec.localRounds >= opts.threshold ? ['local'] : []),
          ...(rec.setRounds >= opts.threshold ? ['set'] : [])
        ]
      : ['online-old']
    if (crossing.length === 0) continue
    const metric = crossing[0]
    const id = sha16(`online|${rec.kind}|${rec.session}|${rec.turn}|${rec.step}|${rec.target}|${rec.exitRounds ?? rec.rounds}|${crossing.join('+')}`)
    if (dedup.has(id)) continue
    const entry = index.byId[rec.session]
    if (!entry) unmatchedSession += 1
    let timeline = []
    let centerSeq = Number.isFinite(rec.step) ? rec.step : 0
    if (entry) {
      if (!cache.has(entry.file)) cache.set(entry.file, readSessionBundle(entry.file).timeline)
      const tl = cache.get(entry.file)
      let idx = tl.findIndex((t) => (t.turn ?? -1) === rec.turn && (t.step ?? 0) >= (rec.step ?? 0))
      if (idx < 0) {
        for (let k = tl.length - 1; k >= 0; k -= 1) {
          if ((tl[k].turn ?? -1) === rec.turn) { idx = k; break }
        }
      }
      centerSeq = idx >= 0 ? tl[idx].seq : centerSeq
      timeline = buildContextWindow(tl, centerSeq, 6).map((t) => ({ seq: t.seq, turn: t.turn, step: t.step, kind: t.kind, label: t.label }))
    }
    const cand = {
      id, source: 'online', metric, metrics: crossing,
      session: rec.session, turn: rec.turn, step: rec.step, seq: centerSeq,
      target: rec.target || (rec.rounds !== void 0 ? `rounds=${rec.rounds}` : ''), scope: rec.scope ?? '',
      rounds: rec.exitRounds ?? rec.rounds ?? 0,
      triggerRounds: isV2 ? { exit: rec.exitRounds, local: rec.localRounds, set: rec.setRounds } : { exit: null, local: null, set: null },
      sample: shorten(rec.sample ?? '', 200), command: '', timeline
    }
    dedup.set(id, cand)
  }
  const onlineCandidates = [...dedup.values()]
  writeJsonl(path.join(paths.dir, 'online-candidates.jsonl'), onlineCandidates)
  return { shadowLines: shadowRecords.length, candidates: onlineCandidates.length, unmatchedSession }
}

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, rows.length > 0 ? `${rows.map((r) => JSON.stringify(r)).join('\n')}\n` : '', 'utf8')
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return []
  const out = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch {}
  }
  return out
}

function readLabels(file) {
  if (!fs.existsSync(file)) return {}
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return {} }
}

function pctText(v) {
  return v === null || v === void 0 ? 'n/a' : `${(v * 100).toFixed(1)}%`
}

function metricTableMd(byMetric) {
  const rows = ['| 口径 | 候选数 | 已标注 | stuck（真卡住） | 标注精度估计 |', '| --- | ---: | ---: | ---: | ---: |']
  for (const [m, b] of Object.entries(byMetric)) {
    rows.push(`| ${m} | ${b.total} | ${b.labeled} | ${b.stuck} | ${pctText(b.precision)} |`)
  }
  return rows.join('\n')
}

function previewCandidatesMd(cands, labels, limit = 25) {
  const un = cands.filter((c) => normalizeLabelEntry(labels[c.id]) === null).slice(0, limit)
  const out = []
  for (const c of un) {
    out.push(`### \`${c.id}\` — [${c.metric}] ${c.target}（rounds=${c.rounds}，session=${c.session.slice(0, 24)}…，turn=${c.turn ?? '-'} step=${c.step ?? '-'}）`)
    out.push(`- sample: \`${shorten(c.sample || '-', 160)}\``)
    if (c.command) out.push(`- 触发命令: \`${shorten(c.command, 160)}\``)
    for (const t of (c.timeline ?? []).slice(-5)) out.push(`  - [${t.kind}] ${shorten(t.label, 140)}`)
    out.push('')
  }
  return out.join('\n')
}

function writeSummaries(paths) {
  const labelsFile = path.join(paths.dir, 'labels.json')
  const labels = readLabels(labelsFile)
  const replayCands = readJsonl(path.join(paths.dir, 'candidates.jsonl'))
  const onlineCands = readJsonl(path.join(paths.dir, 'online-candidates.jsonl'))
  const replay = summarizeLabels(replayCands, labels)
  const online = summarizeLabels(onlineCands, labels)
  const onlineGate = evaluateOnlineGate(onlineCands, labels)
  const measureRecords = []
  for (const lf of pluginLogFiles(paths.logsDir)) {
    for (const raw of fs.readFileSync(lf, 'utf8').split('\n')) {
      if (raw.includes(' measure ')) {
        const r = parseLine(raw)
        if (r?.kind === 'measure') measureRecords.push(r)
      }
    }
  }
  const amnesty = summarizeAmnesty(measureRecords)
  const summary = { generatedAt: new Date().toISOString(), paths, replay, online, onlineGate, amnesty }
  fs.mkdirSync(paths.dir, { recursive: true })
  fs.writeFileSync(path.join(paths.dir, 'summary.json'), JSON.stringify(summary, null, 2), 'utf8')

  const md = [
    '# 真机 shadow 回顾报告',
    '',
    `生成时间：${summary.generatedAt}（产物目录均在仓库外）`,
    '',
    '## 标签含义（--label <id> <标签>，id 支持逗号分隔多个）',
    '',
    '| 标签 | 含义 |',
    '| --- | --- |',
    '| `stuck` | 真卡住：在原地反复试错，确实需要 M 提醒换方法 |',
    '| `tdd-progress` | 误伤：TDD / 剥洋葱式推进（修好一层暴露下一层新用例失败） |',
    '| `multi-explore` | 误伤：正在换机制 / 换路线探索，只是问题还没解出来 |',
    '| `wrapper-noise` | 误报源：命令包装器 / 测试脚本本身报错 / 管道截断等非原问题失败 |',
    '| `other` | 其它（可用 `--note` 写一句原因） |',
    '',
    '## 1. 线上 shadow 沉淀门（Gate 1，决定是否进入改判据评审）',
    '',
    `- 当前状态：**${onlineGate.ready ? '✅ READY（可进入人工/回放联合评审）' : '⏳ 需继续时间沉淀'}**`,
    `- 线上候选 **${onlineGate.total}** 个，覆盖独立会话 **${onlineGate.sessionsCount}** 个，已标注 **${onlineGate.labeled}** 个（完成率 ${(onlineGate.labeledRatio * 100).toFixed(1)}%）`,
    `- 门槛（三门同时满足）：线上样本 ≥${onlineGate.thresholds.minCandidates} + 独立会话 ≥${onlineGate.thresholds.minSessions} + 标注率 ≥${(onlineGate.thresholds.minLabeledRatio * 100).toFixed(0)}%`,
    onlineGate.reasons.length > 0 ? `- 未达标项：${onlineGate.reasons.join('；')}` : '- 三门全部达标',
    '',
    '## 2. 线上候选标注汇总',
    '',
    metricTableMd(online.byMetric),
    '',
    '## 3. 历史回放候选标注汇总（candidates.jsonl）',
    '',
    metricTableMd(replay.byMetric),
    '',
    '## 4. P-M3 清账半径观测（measure 行，来自插件日志）',
    '',
    `- measure 总行数 ${amnesty.total}，带新观测字段 ${amnesty.withObs}（老日志无字段 ${amnesty.missing} 条）`,
    `- 各 amnesty 分支次数：${JSON.stringify(amnesty.amnestyCounts)}`,
    `- 各分支平均清前盲改 blindBefore：${JSON.stringify(amnesty.avgBlindBefore)}`,
    '',
    '## 5. 怎么打标签',
    '',
    '```bash',
    `node scripts/review-shadow.mjs --label <候选id> stuck`,
    `node scripts/review-shadow.mjs --label id1,id2 wrapper-noise --note "同一原因批量标注"`,
    `node scripts/review-shadow.mjs --summary`,
    '```',
    '',
    `labels 持久化在：\`${path.join(paths.dir, 'labels.json')}\`（重跑 --replay / --online 不会丢标注）。`,
    '',
    '## 6. 未标注线上候选预览（前 25 条）',
    '',
    previewCandidatesMd(onlineCands, labels, 25) || '（暂无线上候选——先跑 --online 或线上沉淀后再跑）',
    '',
    '## 7. 未标注历史回放候选预览（前 25 条）',
    '',
    previewCandidatesMd(replayCands, labels, 25),
    ''
  ].join('\n')
  fs.writeFileSync(path.join(paths.dir, 'summary.md'), md, 'utf8')
  return summary
}

function applyLabelOps(opts, paths) {
  const file = path.join(paths.dir, 'labels.json')
  const labels = readLabels(file)
  if (opts.mode === 'label') {
    for (const id of opts.labelIds) {
      labels[id] = opts.note ? { label: opts.labelValue, note: opts.note } : opts.labelValue
    }
  } else if (opts.mode === 'import-labels') {
    const incoming = JSON.parse(fs.readFileSync(opts.labelsFile, 'utf8'))
    for (const [id, val] of Object.entries(incoming)) {
      const lab = normalizeLabelEntry(val)
      if (lab === null) throw new Error(`labels-file 中 ${id} 的标签非法：${JSON.stringify(val)}`)
      labels[id] = typeof val === 'string' || opts.note.length === 0 ? val : { ...val, note: opts.note }
    }
  }
  const sorted = Object.fromEntries(Object.keys(labels).sort().map((k) => [k, labels[k]]))
  fs.mkdirSync(paths.dir, { recursive: true })
  fs.writeFileSync(file, JSON.stringify(sorted, null, 2), 'utf8')
  return Object.keys(opts.mode === 'label' ? Object.fromEntries(opts.labelIds.map((k) => [k, 1])) : sorted).length
}

function main() {
  const opts = parseReviewArgs(process.argv.slice(2))
  const paths = defaultPaths(opts)
  fs.mkdirSync(paths.dir, { recursive: true })
  const report = { dir: paths.dir }
  if (opts.mode === 'replay' || opts.mode === 'all') report.replay = runReplay(opts, paths)
  if (opts.mode === 'online' || opts.mode === 'all') report.online = runOnline(opts, paths)
  if (opts.mode === 'label' || opts.mode === 'import-labels') report.labelsUpdated = applyLabelOps(opts, paths)
  report.summary = writeSummaries(paths)
  const g = report.summary.onlineGate
  console.log(`产物目录: ${paths.dir}`)
  if (report.replay) console.log(`回放完成: ${JSON.stringify(report.replay)}`)
  if (report.online) console.log(`线上回顾: ${JSON.stringify(report.online)}`)
  if (report.labelsUpdated !== void 0) console.log(`labels 已更新（keys=${report.labelsUpdated}）`)
  console.log(`汇总报告: ${path.join(paths.dir, 'summary.md')}`)
  console.log(`Gate 1（线上沉淀门）: ${g.ready ? 'READY' : 'NOT_READY'} — total=${g.total} sessions=${g.sessionsCount} labeledRatio=${(g.labeledRatio * 100).toFixed(1)}%`)
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main()
}
