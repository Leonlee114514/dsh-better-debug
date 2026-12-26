#!/usr/bin/env node
/**
 * 真机语义回顾离线基准（只读宿主 .zstd 会话；本地跑已安装模型；零 API 费用；不改线上配置）。
 *
 * 用法（仓库根目录，Node >= 22.15）：
 *   node packages/semantic/bench/semantic-retro.mjs extract   # 抽真实样本 → 数据集 + 待编码文本
 *   node packages/semantic/bench/semantic-retro.mjs embed     # 本地批量编码 → emb.bin + 索引
 *   node packages/semantic/bench/semantic-retro.mjs analyze   # 对比现判据与候选判据 → 报告与人工抽查包
 *
 * 产物全部在 <DSH_HOME>/logs/shadow-review/ 下，不进 git。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { measureVerdict, measureTargetKey, exitCodeOf, DEFAULT_MEASURE_COMMANDS, EDIT_TOOLS, SEARCH_TOOLS } from '../../../lib/index.js'
import { injectionQuoteRatio, parseSelfReport } from '../../../lib/text.js'
import { planSnippetOf, cleanPlanReasoning, hashText, evalSemanticTrack, meanUnitVector, cosineSim, SEM_DEFAULT_THRESHOLDS } from '../../../lib/semantic.js'

const HOME_DIR = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const OUT_DIR = path.join(HOME_DIR, 'logs', 'shadow-review')
const DATA_FILE = path.join(OUT_DIR, 'semantic-retro-dataset.jsonl')
const TEXTS_FILE = path.join(OUT_DIR, 'semantic-retro-texts.json')
const EMB_BIN = path.join(OUT_DIR, 'semantic-retro-emb.f32')
const EMB_IDX = path.join(OUT_DIR, 'semantic-retro-emb-index.json')
const MODEL_DIR = path.join(HOME_DIR, 'better-debug-semantic', 'models', 'paraphrase-multilingual-MiniLM-L12-v2')
const MAX_LEN = 128

const MEASURE_CFG = {
  measureCommands: DEFAULT_MEASURE_COMMANDS,
  measureIntent: /验证|测试|复现|统计|测量|诊断|跑一遍|看看结果|verify|test|repro|measure|diagnos/i,
  measureScripts: /(?:^|[._\- ])(?:probe|diag|diagnose|verify|check|measure|bench|repro|inspect|ana|assert|test|spec)(?:[._\- ]|$)/i
}

function mulberry32(seed) {
  let a = seed >>> 0
  return function () {
    a = (a + 0x6D2B79F5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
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

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((b) => b?.text ?? '').filter(Boolean).join('\n')
}

function reasonOnlyOf(message) {
  return (Array.isArray(message?.content) ? message.content : [])
    .filter((b) => b && b.type === 'reasoning' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

function saidOf(message) {
  return (Array.isArray(message?.content) ? message.content : [])
    .filter((b) => b && (b.type === 'reasoning' || b.type === 'text') && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

function compactTool(t) {
  return {
    k: t.isMeasure ? 'm' : t.isEdit ? 'w' : t.isSearch ? 's' : 'o',
    n: t.name.slice(0, 24),
    t: t.targetKey ? t.targetKey.split('|').slice(1, 3).join(':').slice(0, 80) : '',
    c: t.command ? t.command.replace(/\s+/g, ' ').slice(0, 120) : '',
    p: t.editPath ? t.editPath.replace(/\\/g, '/').split('/').slice(-3).join('/').slice(0, 80) : '',
    ok: t.ok,
    v: t.verifies === true
  }
}

/** 从插件注入原文中剥掉指令/示例/恢复条件等固定模板，只留观察句与观察条目。 */
export function injCoreOf(injText) {
  const out = []
  for (const line of String(injText ?? '').split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    if (s.startsWith('[better-debug]')) {
      const stripped = s.replace(/^\[better-debug\]\s*/, '').replace(/（只是观察，不是结论）[:：]?/, '').trim()
      if (stripped.length > 2) out.push(stripped)
      continue
    }
    if (/^(下一步|动手前|恢复条件|完整五条|这不是「再试一次」|如果写不出|列出你需要|1\)\s*建一条|这不是)/.test(s)) continue
    if (/^([23]\)\s*(一个机制上不同|如果写不出))/.test(s)) continue
    out.push(s)
  }
  return out.join(' ')
}

function buildSessionDataset(text, file) {
  const lines = text.split('\n')
  const calls = new Map()
  const callOrder = []
  const turnReason = new Map() // turn -> [{seq, step, raw, plan}]
  const allAssistant = []
  const injections = []
  let headerId = path.basename(path.dirname(file))
  let cwd = ''
  let lastTurn = 0
  let lastStep = 0

  for (const line of lines) {
    if (line.length < 20) continue
    let o
    try { o = JSON.parse(line) } catch { continue }
    if (o.type === 'session') {
      if (o.id) headerId = o.id
      if (o.cwd && !cwd) cwd = o.cwd
      continue
    }
    const d = o.data ?? {}
    if (o.type === 'turn/start') {
      lastTurn = d.turn ?? lastTurn
      continue
    }
    if (o.type === 'assistant/message') {
      const turn = d.turn ?? lastTurn
      const step = d.step ?? lastStep
      lastTurn = turn; lastStep = step
      const raw = reasonOnlyOf(d.message)
      const plan = planSnippetOf(raw)
      const item = { seq: o.seq, turn, step, time: o.time ?? 0, raw: raw.slice(-2000), plan, said: saidOf(d.message).slice(0, 5000) }
      allAssistant.push(item)
      if (plan.length > 0) {
        if (!turnReason.has(turn)) turnReason.set(turn, [])
        turnReason.get(turn).push({ seq: o.seq, step, raw: item.raw, plan })
      }
      continue
    }
    if (o.type === 'user/message') {
      if (d.source?.kind === 'dsh-better-debug') {
        const txt = textOfContent(d.content)
        if (txt.includes('[better-debug]')) injections.push({ seq: o.seq, turn: lastTurn, text: txt })
      }
      continue
    }
    const isPtcCall = o.type === 'tool/ptc-dispatch-start'
    const isPtcRes = o.type === 'tool/ptc-dispatch'
    if (o.type === 'tool/call' || isPtcCall) {
      const cid = isPtcCall ? d.subCallId : d.callId
      if (!cid) continue
      const parent = typeof d.parentCallId === 'string' ? calls.get(d.parentCallId) : undefined
      const turn = d.turn ?? parent?.turn ?? lastTurn
      const step = d.step ?? parent?.step ?? lastStep
      lastTurn = turn; lastStep = step
      const args = parseArgsSafe(d.arguments)
      const command = typeof args.command === 'string' ? args.command : ''
      const verdict = command ? measureVerdict(d.name, args, MEASURE_CFG) : { obtains: false, verifies: false, measure: false }
      const isEdit = EDIT_TOOLS.has(d.name)
      const editPath = isEdit ? String(args.path ?? args.file_path ?? args.notebook_path ?? '') : ''
      const isSearch = SEARCH_TOOLS.has(d.name)
      const c = {
        cid, seq: o.seq, turn, step, name: String(d.name || ''), command, args,
        isMeasure: verdict.measure === true || verdict.obtains === true,
        verifies: verdict.verifies === true,
        targetKey: command ? measureTargetKey(d.name, args, args.workdir || cwd) : '',
        isEdit, editPath, isSearch, ok: null, exit: null, hasResult: false
      }
      calls.set(cid, c)
      callOrder.push(c)
      continue
    }
    if (o.type === 'tool/result' || isPtcRes) {
      const cid = isPtcRes ? d.subCallId : (d.message?.source?.callId ?? d.message?.toolCallId)
      const c = cid ? calls.get(cid) : undefined
      if (!c) continue
      const txt = isPtcRes ? textOfContent(d.content) : textOfContent(d.message?.content)
      const exit = exitCodeOf(txt)
      const isErr = isPtcRes ? d.isError === true : (d.message?.isError === true || d.error !== undefined)
      c.exit = exit ?? null
      c.ok = !isErr && (exit !== undefined ? exit === 0 : true)
      c.hasResult = true
    }
  }

  // 工具动作按 seq 排序；测量目标失败判定：有退出码非 0 或 ok===false
  const tools = callOrder.slice().sort((a, b) => a.seq - b.seq)
  const failedMeasure = (t) => t.isMeasure && t.hasResult && t.ok === false

  // 1) 轨道评测点：本 turn 内非空 snippet 序列（生产 ring 长度 16）
  const points = []
  const rand = mulberry32(20261226)
  for (const [turn, rlist] of turnReason.entries()) {
    if (rlist.length < 3) continue
    // 构造生产 s.semSnippets 序列：连续同 hash 不重复入环
    const track = []
    for (const r of rlist) {
      const h = hashText(r.plan)
      if (track.length > 0 && track[track.length - 1].h === h) continue
      track.push({ h, seq: r.seq, raw: r.raw, plan: r.plan, step: r.step })
    }
    for (let i = 1; i < track.length; i += 1) {
      const cur = track[i]
      let lo = 0, hi = tools.length
      while (lo < hi) { const mid = (lo + hi) >> 1; if (tools[mid].seq <= cur.seq) lo = mid + 1; else hi = mid }
      const prevTools = tools.slice(Math.max(0, lo - 12), lo)
      const nextTools = tools.slice(lo, lo + 8)
      if (nextTools.length < 2) continue
      const turnPrevTools = prevTools.filter((t) => t.turn === turn)
      const recentFailCount = prevTools.filter(failedMeasure).length
      const failCount = turnPrevTools.filter(failedMeasure).length
      // mlike：最近 12 个工具动作里同一目标至少失败 2 次
      const failByTarget = {}
      for (const t of prevTools) {
        if (failedMeasure(t) && t.targetKey) failByTarget[t.targetKey] = (failByTarget[t.targetKey] || 0) + 1
      }
      const maxTargetFails = Math.max(0, ...Object.values(failByTarget))
      points.push({
        id: `${headerId.slice(0, 20)}:${turn}:${cur.seq}`,
        sess: headerId, cwd, turn, step: cur.step, seq: cur.seq,
        inFail: recentFailCount >= 1, failCount, turnFailCount: failCount, maxTargetFails,
        mlike: maxTargetFails >= 2 && prevTools.some((t) => t.isEdit),
        // 生产 ring：最近 16 个 hash
        ring: track.slice(0, i + 1).slice(-16).map((x) => x.h),
        ringPlan: track.slice(0, i + 1).slice(-16).map((x) => x.plan),
        lastRaws: track.slice(0, i + 1).slice(-8).map((x) => x.raw),
        prevTools: prevTools.map(compactTool),
        nextTools: nextTools.map(compactTool),
        randKey: rand()
      })
    }
  }

  // 每个会话限额抽样：优先保留失败上下文与 mlike 点，再加随机对照；每会话最多 10 个点
  let chosen = []
  if (points.length > 0) {
    const mlikePts = points.filter((p) => p.mlike).sort((a, b) => a.randKey - b.randKey)
    const failPts = points.filter((p) => p.inFail && !p.mlike).sort((a, b) => a.randKey - b.randKey)
    const otherPts = points.filter((p) => !p.inFail).sort((a, b) => a.randKey - b.randKey)
    const pickedIds = new Set()
    const pick = (arr, n) => {
      for (const p of arr) {
        if (n <= 0) break
        if (pickedIds.has(p.id)) continue
        pickedIds.add(p.id)
        chosen.push(p)
        n -= 1
      }
    }
    pick(mlikePts, 5)
    pick(failPts, 3)
    pick(otherPts, 2)
    chosen = chosen.slice(0, 10)
  }

  // 2) 注入-回应真实对（每会话最多 8 对）
  const quotes = []
  for (const inj of injections.slice(0, 8)) {
    const after = allAssistant.filter((a) => a.seq > inj.seq).slice(0, 1)[0]
    if (!after) continue
    if (!after.said || after.said.length < 4) continue
    const verdict = injectionQuoteRatio(inj.text, after.said)
    const self = parseSelfReport(after.said)?.verdict ?? 'none'
    quotes.push({
      sess: headerId, seq: inj.seq, turn: inj.turn, afterTurn: after.turn, afterSeq: after.seq,
      inj: inj.text, injCore: injCoreOf(inj.text), said: after.said,
      total: verdict.total, hits: verdict.hits, ratio: verdict.ratio, quoted: verdict.quoted, self
    })
  }
  return { headerId, cwd, points: chosen, quotes }
}

export function runExtract() {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  if (typeof zlib.zstdDecompressSync !== 'function') throw new Error('需要 Node >= 22.15 zstd')
  const sessionsDir = path.join(HOME_DIR, 'sessions')
  const files = listZstdFiles(sessionsDir)
  const fd = fs.openSync(DATA_FILE, 'w')
  const uniqueTexts = new Set()
  let nSess = 0, nPoints = 0, nQuotes = 0
  const t0 = Date.now()
  for (let f = 0; f < files.length; f += 1) {
    try {
      const text = decompressFrames(fs.readFileSync(files[f]))
      const res = buildSessionDataset(text, files[f])
      nSess += 1
      for (const p of res.points) {
        fs.writeSync(fd, JSON.stringify({ type: 'point', ...p }) + '\n')
        for (const plan of p.ringPlan) uniqueTexts.add(plan)
        for (const raw of p.lastRaws) for (const v of snippetVariantsOf(raw)) uniqueTexts.add(v.text)
        nPoints += 1
      }
      for (const q of res.quotes) {
        fs.writeSync(fd, JSON.stringify({ type: 'quote', ...q }) + '\n')
        for (const t of [q.inj, q.injCore, q.said]) if (t && t.length > 0) uniqueTexts.add(t.slice(0, 4000))
        nQuotes += 1
      }
    } catch {}
    if ((f + 1) % 200 === 0) {
      console.log(`extract ${f + 1}/${files.length} sess=${nSess} points=${nPoints} quotes=${nQuotes} uniqTexts=${uniqueTexts.size} elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s`)
    }
  }
  fs.closeSync(fd)
  fs.writeFileSync(TEXTS_FILE, JSON.stringify(Array.from(uniqueTexts)), 'utf8')
  console.log(`extract DONE: files=${files.length} points=${nPoints} quotes=${nQuotes} uniqTexts=${uniqueTexts.size} -> ${DATA_FILE}`)
}

/**
 * 打算片段候选输入变体（离线对比用；V0 为真机回顾前的历史快照 slice(-280)，非当前 planSnippetOf）。
 * - V0 plan：清洗后尾 2 句，slice(-280)
 * - V1 last1：清洗后尾 1 句，slice(-160)
 * - V3 last3：清洗后尾 3 句，slice(-220)
 */
export function snippetVariantsOf(raw) {
  const cleaned = cleanPlanReasoning(raw)
  if (!cleaned) return []
  const parts = cleaned.split(/(?<=[。！？!?])\s*|\n+/).map((s) => s.trim()).filter((s) => s.length >= 6)
  if (parts.length === 0) return []
  const v0 = parts.slice(-2).join(' ').slice(-280)
  const v1 = parts.slice(-1)[0].slice(-160)
  const v3 = parts.slice(-3).join(' ').slice(-220)
  return [
    { kind: 'V0', text: v0 },
    { kind: 'V1', text: v1 },
    { kind: 'V3', text: v3 }
  ]
}


export async function runEmbed() {
  const { spawn } = await import('node:child_process')
  const texts = JSON.parse(fs.readFileSync(TEXTS_FILE, 'utf8'))
  const req = createRequire(path.resolve('packages/semantic/package.json'))
  const mTok = await import(pathToFileURL(req.resolve('@huggingface/tokenizers')).href)
  const Tokenizer = mTok.Tokenizer ?? mTok.default?.Tokenizer
  const tokenizer = new Tokenizer(
    JSON.parse(fs.readFileSync(path.join(MODEL_DIR, 'tokenizer.json'), 'utf8')),
    JSON.parse(fs.readFileSync(path.join(MODEL_DIR, 'tokenizer_config.json'), 'utf8'))
  )
  const order = texts.map((t) => ({ t, l: tokenizer.encode(t).ids.length })).sort((a, b) => a.l - b.l).map((x) => x.t)
  const ORDER_FILE = path.join(OUT_DIR, 'semantic-retro-emb-order.json')
  fs.writeFileSync(ORDER_FILE, JSON.stringify(order), 'utf8')
  const WORKERS = 5
  const t0 = Date.now()
  console.log(`parallel embed start: ${order.length} texts, ${WORKERS} workers`)
  await Promise.all(Array.from({ length: WORKERS }, (_, k) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve('packages/semantic/bench/semantic-retro.mjs'), 'embed-part', String(k), String(WORKERS)], { stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.on('data', (d) => process.stdout.write(d))
    child.stderr.on('data', (d) => process.stderr.write(d))
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`worker ${k} exit ${code}`))))
  })))
  const hashes = []
  const bufs = []
  for (let k = 0; k < WORKERS; k += 1) {
    hashes.push(...JSON.parse(fs.readFileSync(partIdxFile(k), 'utf8')))
    bufs.push(fs.readFileSync(partBinFile(k)))
    try { fs.unlinkSync(partIdxFile(k)); fs.unlinkSync(partBinFile(k)) } catch {}
  }
  fs.writeFileSync(EMB_BIN, Buffer.concat(bufs))
  fs.writeFileSync(EMB_IDX, JSON.stringify({ dim: 384, count: hashes.length, hashes }), 'utf8')
  try { fs.unlinkSync(ORDER_FILE) } catch {}
  console.log(`embed DONE: ${hashes.length} vectors in ${((Date.now() - t0) / 1000).toFixed(1)}s`)
}

function partBinFile(k) {
  return path.join(OUT_DIR, `semantic-retro-emb-part-${k}.f32`)
}
function partIdxFile(k) {
  return path.join(OUT_DIR, `semantic-retro-emb-part-${k}.json`)
}

async function runEmbedPart(k, workers) {
  const order = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'semantic-retro-emb-order.json'), 'utf8'))
  const per = Math.ceil(order.length / workers)
  const start = k * per
  const end = Math.min(order.length, start + per)
  const texts = order.slice(start, end)
  const req = createRequire(path.resolve('packages/semantic/package.json'))
  const mTok = await import(pathToFileURL(req.resolve('@huggingface/tokenizers')).href)
  const Tokenizer = mTok.Tokenizer ?? mTok.default?.Tokenizer
  const tokenizer = new Tokenizer(
    JSON.parse(fs.readFileSync(path.join(MODEL_DIR, 'tokenizer.json'), 'utf8')),
    JSON.parse(fs.readFileSync(path.join(MODEL_DIR, 'tokenizer_config.json'), 'utf8'))
  )
  const distDir = path.dirname(req.resolve('onnxruntime-web/wasm'))
  const ort = await import(pathToFileURL(path.join(distDir, 'ort.wasm.min.mjs')).href)
  ort.env.wasm.numThreads = 1
  ort.env.logLevel = 'error'
  ort.env.wasm.wasmPaths = pathToFileURL(distDir + path.sep).href
  const sess = await ort.InferenceSession.create(new Uint8Array(fs.readFileSync(path.join(MODEL_DIR, 'model_quantized.onnx'))), {
    executionProviders: ['wasm'], intraOpNumThreads: 3, interOpNumThreads: 1, graphOptimizationLevel: 'all'
  })
  const hasTT = sess.inputNames.includes('token_type_ids')
  const dim = 384
  const bin = new Float32Array(texts.length * dim)
  const hashes = new Array(texts.length)
  const BATCH = 16
  const t0 = Date.now()
  for (let s = 0; s < texts.length; s += BATCH) {
    const batch = texts.slice(s, s + BATCH)
    const encs = []
    let maxL = 1
    for (const text of batch) {
      const enc = tokenizer.encode(text)
      const ids = enc.ids.slice(0, MAX_LEN)
      const mask = enc.attention_mask.slice(0, MAX_LEN)
      if (ids.length === MAX_LEN) ids[MAX_LEN - 1] = 2
      if (ids.length === 0) { ids.push(1); mask.push(1) }
      encs.push({ ids, mask })
      if (ids.length > maxL) maxL = ids.length
    }
    const B = batch.length
    const ids64 = new BigInt64Array(B * maxL)
    const mask64 = new BigInt64Array(B * maxL)
    const tt64 = new BigInt64Array(B * maxL)
    for (let b = 0; b < B; b += 1) {
      const { ids, mask } = encs[b]
      for (let j = 0; j < ids.length; j += 1) {
        ids64[b * maxL + j] = BigInt(ids[j])
        mask64[b * maxL + j] = BigInt(mask[j])
      }
    }
    const feed = {
      input_ids: new ort.Tensor('int64', ids64, [B, maxL]),
      attention_mask: new ort.Tensor('int64', mask64, [B, maxL])
    }
    if (hasTT) feed.token_type_ids = new ort.Tensor('int64', tt64, [B, maxL])
    const out = await sess.run(feed)
    const hidden = (out.last_hidden_state || out[sess.outputNames[0]]).data
    for (let b = 0; b < B; b += 1) {
      const acc = new Float32Array(dim)
      let count = 0
      const { mask } = encs[b]
      for (let j = 0; j < maxL; j += 1) {
        const w = j < mask.length ? Number(mask[j]) : 0
        if (!w) continue
        count += w
        const base = (b * maxL + j) * dim
        for (let i = 0; i < dim; i += 1) acc[i] += hidden[base + i] * w
      }
      let norm = 0
      for (let i = 0; i < dim; i += 1) { acc[i] /= (count || 1); norm += acc[i] * acc[i] }
      norm = Math.sqrt(norm) || 1
      for (let i = 0; i < dim; i += 1) bin[(s + b) * dim + i] = acc[i] / norm
      hashes[s + b] = hashText(texts[s + b])
    }
    if (s % (BATCH * 20) === 0 || s + BATCH >= texts.length) {
      const done = Math.min(texts.length, s + BATCH)
      console.log(`[w${k}] ${done}/${texts.length} (${(done / ((Date.now() - t0) / 1000)).toFixed(0)}/s)`)
    }
  }
  await sess.release?.()
  fs.writeFileSync(partBinFile(k), Buffer.from(bin.buffer))
  fs.writeFileSync(partIdxFile(k), JSON.stringify(hashes), 'utf8')
}

function loadEmbeddings() {
  const meta = JSON.parse(fs.readFileSync(EMB_IDX, 'utf8'))
  const buf = fs.readFileSync(EMB_BIN)
  const f32 = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)
  const byHash = new Map()
  for (let i = 0; i < meta.hashes.length; i += 1) {
    byHash.set(meta.hashes[i], f32.subarray(i * meta.dim, (i + 1) * meta.dim))
  }
  return {
    byHash: (h) => byHash.get(h) ?? null,
    byText: (t) => byHash.get(hashText(t)) ?? null
  }
}

/** 未来行为弱标签（明确区分动作维，避免单一黑箱标签）：基于 nextTools 相对 prevTools 的变化。 */
export function behaviorFeatures(p) {
  const next = p.nextTools.slice(0, 6)
  const prev = p.prevTools.slice(-8)
  const prevTKeys = new Set(prev.filter((t) => t.t).map((t) => t.t))
  const prevPaths = new Set(prev.filter((t) => t.p).map((t) => t.p))
  const nextMeasure = next.filter((t) => t.k === 'm')
  const nextFailSame = nextMeasure.filter((t) => !t.ok && prevTKeys.has(t.t))
  const newTKeyNext = nextMeasure.some((t) => t.t && !prevTKeys.has(t.t))
  const searchNext = next.some((t) => t.k === 's')
  const newFileNext = next.some((t) => t.k === 'w' && t.p && !prevPaths.has(t.p))
  const repeatFailNext = nextFailSame.length >= 2
  const anyShift = newTKeyNext || searchNext || newFileNext
  const keepStuck = repeatFailNext && !anyShift
  return { newTKeyNext, searchNext, newFileNext, repeatFailNext, keepStuck, anyShift }
}

function pct(num, den) {
  return den > 0 ? `${((num / den) * 100).toFixed(1)}%` : '-'
}

function summarizeGroup(list) {
  const n = list.length
  if (n === 0) return { n: 0 }
  const c = { newTKeyNext: 0, searchNext: 0, newFileNext: 0, repeatFailNext: 0, keepStuck: 0, anyShift: 0 }
  for (const item of list) { const b = item.beh ?? item; for (const k of Object.keys(c)) if (b[k]) c[k] += 1 }
  return { n, ...c }
}

function variantSeries(point, kind) {
  const out = []
  for (const raw of point.lastRaws) {
    const v = snippetVariantsOf(raw).find((x) => x.kind === kind)?.text || ''
    if (!v) continue
    if (out.length > 0 && out[out.length - 1].text === v) continue
    out.push({ text: v, raw })
  }
  return out
}

function refVecFor(ser, emb, anchorMode) {
  if (anchorMode === 'first2') return meanUnitVector(ser.slice(0, 2).map((x) => emb.byText(x.text)))
  if (anchorMode === 'recent3') return meanUnitVector(ser.slice(Math.max(0, ser.length - 4), ser.length - 1).map((x) => emb.byText(x.text)))
  if (anchorMode === 'recent2') return meanUnitVector(ser.slice(Math.max(0, ser.length - 3), ser.length - 1).map((x) => emb.byText(x.text)))
  if (anchorMode === 'prevOnly') return emb.byText(ser[ser.length - 2].text)
  return null
}

function classifyWithRule(point, kind, anchorMode, thetaLow, thetaHigh, ruleMode, minLow, emb) {
  const ser = (point._ser ??= {})[kind] ?? (point._ser[kind] = variantSeries(point, kind))
  if (ser.length < 2) return { state: 'unknown', simRef: null, simPrev: null }
  const cur = emb.byText(ser[ser.length - 1].text)
  const prev = emb.byText(ser[ser.length - 2].text)
  const refVec = refVecFor(ser, emb, anchorMode)
  if (!cur || !prev || !refVec) return { state: 'unknown', simRef: null, simPrev: null }
  const simRef = cosineSim(cur, refVec)
  const simPrev = cosineSim(cur, prev)
  if (simRef === null || simPrev === null) return { state: 'unknown', simRef, simPrev }
  if (ruleMode === 'refOnly') {
    if (simRef < thetaLow) return { state: 'shift', simRef, simPrev }
    if (simRef >= thetaHigh) return { state: 'stay', simRef, simPrev }
    return { state: 'unknown', simRef, simPrev }
  }
  if (ruleMode === 'refOrPrev') {
    if (simRef < thetaLow || simPrev < thetaLow) return { state: 'shift', simRef, simPrev }
    if (simRef >= thetaHigh && simPrev >= thetaHigh) return { state: 'stay', simRef, simPrev }
    return { state: 'unknown', simRef, simPrev }
  }
  let lowStreak = 0
  for (let i = ser.length - 1; i >= Math.max(0, ser.length - minLow); i -= 1) {
    const v = emb.byText(ser[i].text)
    const s = v ? cosineSim(v, refVec) : null
    if (s === null || s >= thetaLow) { lowStreak = -999; break }
    lowStreak += 1
  }
  if (lowStreak >= minLow) return { state: 'shift', simRef, simPrev }
  if (simRef >= thetaHigh && simPrev >= thetaHigh) return { state: 'stay', simRef, simPrev }
  return { state: 'unknown', simRef, simPrev }
}

export async function runAnalyze() {
  const emb = loadEmbeddings()
  const req = createRequire(path.resolve('packages/semantic/package.json'))
  const mTok = await import(pathToFileURL(req.resolve('@huggingface/tokenizers')).href)
  const Tokenizer = mTok.Tokenizer ?? mTok.default?.Tokenizer
  const tokenizer = new Tokenizer(
    JSON.parse(fs.readFileSync(path.join(MODEL_DIR, 'tokenizer.json'), 'utf8')),
    JSON.parse(fs.readFileSync(path.join(MODEL_DIR, 'tokenizer_config.json'), 'utf8'))
  )
  const tokLen = (s) => tokenizer.encode(s).ids.length

  const lines = fs.readFileSync(DATA_FILE, 'utf8').split('\n')
  const rawPoints = []
  const quotes = []
  for (const l of lines) {
    if (!l) continue
    const o = JSON.parse(l)
    if (o.type === 'point') rawPoints.push(o)
    else if (o.type === 'quote') quotes.push(o)
  }
  const points = rawPoints
    .filter((p) => p.ring.every((h) => emb.byHash(h) !== null))
    .map((p) => ({ ...p, beh: behaviorFeatures(p), prod: evalSemanticTrack(p.ring, (h) => emb.byHash(h)) }))

  const outMd = []
  const w = (s = '') => outMd.push(s)
  w('# 真机语义回顾报告（paraphrase-multilingual-MiniLM-L12-v2，真实历史会话离线评测）')
  w('')
  const sessSet = new Set(points.map((p) => p.sess))
  w(`- 抽取评测点 ${points.length} 个（覆盖独立会话 ${sessSet.size} 个），其中失败上下文（近 12 动作含测量失败）${points.filter((p) => p.inFail).length}，M 类失败回路点（同一目标≥2次失败+编辑）${points.filter((p) => p.mlike).length}，注入-回应真实对 ${quotes.length} 对。`)
  const ringLens = points.map((p) => p.ring.length).sort((a, b) => a - b)
  w(`- 评测点 ring 长度 p10=${ringLens[Math.floor(ringLens.length * 0.1)]} p50=${ringLens[Math.floor(ringLens.length * 0.5)]} p90=${ringLens[Math.floor(ringLens.length * 0.9)]}；<4 段占比 ${pct(points.filter((p) => p.ring.length < 4).length, points.length)}，<3 段占比 ${pct(points.filter((p) => p.ring.length < 3).length, points.length)}。`)

  const groups = [
    ['全部点', points],
    ['mlike 点', points.filter((p) => p.mlike)],
    ['inFail 点', points.filter((p) => p.inFail)]
  ]
  w('')
  w('## 1. 旧判据快照（V0 slice(-280) + 前2段质心锚点 + 0.40/0.68 + 连续2段，真机回顾前历史版）在真机上的表现')
  w('')
  w('弱标签说明（代理标签，非人工真值）：基于当前打算之后 6 个工具动作相对之前 8 个工具动作的变化——')
  w('`newTKeyNext` 出现新测试目标；`searchNext` 发起搜索；`newFileNext` 改新文件；`anyShift` 三者任一（方向动作变化）；`keepStuck` 在同一旧目标上再失败≥2次且无任何方向动作变化。')
  w('')
  for (const [label, subset] of groups) {
    const base = summarizeGroup(subset.map((p) => p.beh))
    w(`### ${label}（基线：anyShift=${pct(base.anyShift, base.n)}，keepStuck=${pct(base.keepStuck, base.n)}，newTKey=${pct(base.newTKeyNext, base.n)}，search=${pct(base.searchNext, base.n)}）`)
    w('')
    w('| 现役判定 | 数量 | 占比 | anyShift | keepStuck | newTKeyNext | searchNext |')
    w('| --- | ---: | ---: | ---: | ---: | ---: | ---: |')
    for (const st of ['shift', 'stay', 'unknown']) {
      const sub = subset.filter((p) => p.prod.state === st)
      const g = summarizeGroup(sub.map((p) => p.beh))
      w(`| ${st} | ${sub.length} | ${pct(sub.length, subset.length)} | ${pct(g.anyShift, g.n)} | ${pct(g.keepStuck, g.n)} | ${pct(g.newTKeyNext, g.n)} | ${pct(g.searchNext, g.n)} |`)
    }
    w('')
  }

  let uMid = 0, uOneLow = 0, uOther = 0
  for (const p of points) {
    if (p.prod.state !== 'unknown') continue
    const { simAnchor, lowStreak } = p.prod
    if (lowStreak === 1 && simAnchor < SEM_DEFAULT_THRESHOLDS.thetaLow) uOneLow += 1
    else if (simAnchor !== null && simAnchor >= SEM_DEFAULT_THRESHOLDS.thetaLow && simAnchor < SEM_DEFAULT_THRESHOLDS.thetaHigh) uMid += 1
    else uOther += 1
  }
  const uTotal = points.filter((p) => p.prod.state === 'unknown').length
  w(`现役 unknown 分解（共 ${uTotal}）：沉默带 [0.40,0.68) 内 ${uMid}（${pct(uMid, uTotal)}）；只有 1 段低于 0.40（lowStreak=1 被连续 2 段拦下）${uOneLow}（${pct(uOneLow, uTotal)}）；其余（如 simPrev<0.68 导致不够 stay）${uOther}（${pct(uOther, uTotal)}）。`)
  w('')

  w('## 2. 相似度信号与未来方向动作变化的关系（信号本身有没有信息量）')
  w('')
  for (const [kind, anchorMode, modeLabel] of [
    ['V0', 'first2', '旧快照输入 + 前2段锚点 simRef'],
    ['V0', 'recent3', '旧快照输入 + 近3段滚动参照 simRef'],
    ['V0', 'prevOnly', '旧快照输入 + 相邻上一段 simPrev(=ref)'],
    ['V1', 'recent3', '尾1句(≤160字) + 近3段滚动参照'],
    ['V3', 'recent3', '尾3句(≤220字) + 近3段滚动参照']
  ]) {
    const scored = points.map((p) => ({ p, r: classifyWithRule(p, kind, anchorMode, 0.3, 0.7, 'refOnly', 2, emb) })).filter((x) => x.r.simRef !== null)
    w(`### ${modeLabel}（有效 n=${scored.length}）`)
    w('')
    w('| simRef 区间 | 占比 | anyShift | keepStuck | simPrev<0.40 占比 |')
    w('| --- | ---: | ---: | ---: | ---: |')
    const bins = [[0, 0.2], [0.2, 0.3], [0.3, 0.4], [0.4, 0.5], [0.5, 0.6], [0.6, 0.7], [0.7, 0.8], [0.8, 1.01]]
    for (const [lo, hi] of bins) {
      const sub = scored.filter((x) => x.r.simRef >= lo && x.r.simRef < hi)
      const g = summarizeGroup(sub.map((x) => ({ beh: x.p.beh })))
      const lowPrev = sub.filter((x) => (x.r.simPrev ?? 1) < 0.4).length
      w(`| [${lo}, ${hi}) | ${pct(sub.length, scored.length)} | ${pct(g.anyShift, g.n)} | ${pct(g.keepStuck, g.n)} | ${pct(lowPrev, sub.length)} |`)
    }
    w('')
  }

  w('## 3. 候选规则阈值扫描（全部点）')
  w('')
  w('规则：`refOnly` = simRef < θL → shift；`refOrPrev` = simRef<θL 或 simPrev<θL → shift；`streak` = 连续 minLow 段<θL → shift。stay 要求 simRef≥θH（refOrPrev/streak 额外要求 simPrev≥θH）。')
  w('')
  const candidates = [
    ['旧快照 first2+V0+streak2 (0.40/0.68)', 'V0', 'first2', 0.4, 0.68, 'streak', 2],
    ...[0.2, 0.25, 0.3, 0.35, 0.4].flatMap((tl) => [
      [`V0 recent3 refOnly θL=${tl} θH=0.68`, 'V0', 'recent3', tl, 0.68, 'refOnly', 1],
      [`V0 prevOnly refOnly θL=${tl} θH=0.68`, 'V0', 'prevOnly', tl, 0.68, 'refOnly', 1],
      [`V1 recent3 refOnly θL=${tl} θH=0.68`, 'V1', 'recent3', tl, 0.68, 'refOnly', 1]
    ]),
    ['V0 recent3 refOrPrev θL=0.35 θH=0.68', 'V0', 'recent3', 0.35, 0.68, 'refOrPrev', 1],
    ['V0 recent3 streak2 θL=0.35 θH=0.68', 'V0', 'recent3', 0.35, 0.68, 'streak', 2]
  ]
  w('| 方案 | shift占比 | shift内 anyShift | shift内 keepStuck | shift内 newTKey | stay占比 | stay内 keepStuck | mlike shift占比 | mlike shift内 keepStuck |')
  w('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
  for (const [name, kind, am, tl, th, rm, ml] of candidates) {
    const classified = points.map((p) => ({ p, st: classifyWithRule(p, kind, am, tl, th, rm, ml, emb).state }))
    const sh = classified.filter((x) => x.st === 'shift')
    const stay = classified.filter((x) => x.st === 'stay')
    const gSh = summarizeGroup(sh.map((x) => ({ beh: x.p.beh })))
    const gStay = summarizeGroup(stay.map((x) => ({ beh: x.p.beh })))
    const mlSh = sh.filter((x) => x.p.mlike)
    const mlKeep = mlSh.filter((x) => x.p.beh.keepStuck).length
    w(`| ${name} | ${pct(sh.length, classified.length)} | ${pct(gSh.anyShift, gSh.n)} | ${pct(gSh.keepStuck, gSh.n)} | ${pct(gSh.newTKeyNext, gSh.n)} | ${pct(stay.length, classified.length)} | ${pct(gStay.keepStuck, gStay.n)} | ${pct(mlSh.length, points.filter((p) => p.mlike).length)} | ${pct(mlKeep, mlSh.length)} |`)
  }
  w('')

  const rand = mulberry32(777)
  const bucketOf = (p) => {
    if (p.prod.state === 'shift') return 'A_prodShift'
    if (p.prod.state === 'stay') return 'B_prodStay'
    const r = classifyWithRule(p, 'V0', 'prevOnly', 0.3, 0.7, 'refOnly', 1, emb)
    if (r.simPrev !== null && r.simPrev < 0.3) return 'C_unknownLowPrev'
    return 'D_otherUnknown'
  }
  const byB = {}
  for (const p of points) (byB[bucketOf(p)] ??= []).push(p)
  const samplePicks = []
  const quotas = { A_prodShift: 25, B_prodStay: 25, C_unknownLowPrev: 35, D_otherUnknown: 20 }
  for (const [b, q] of Object.entries(quotas)) {
    const arr = (byB[b] || []).slice()
    for (let i = arr.length - 1; i > 0; i -= 1) { const j = Math.floor(rand() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]] }
    for (const p of arr.slice(0, q)) samplePicks.push({ p, b })
  }
  const linesOut = []
  const short = (s, n) => String(s ?? '').replace(/\s+/g, ' ').slice(0, n)
  for (let idx = 0; idx < samplePicks.length; idx += 1) {
    const { p, b } = samplePicks[idx]
    const ser = variantSeries(p, 'V0')
    const prev1 = ser.length >= 2 ? ser[ser.length - 2].text : ''
    const prev2 = ser.length >= 3 ? ser[ser.length - 3].text : ''
    const curSimRef = classifyWithRule(p, 'V0', 'recent3', 0.3, 0.7, 'refOnly', 1, emb)
    const curOnly = classifyWithRule(p, 'V0', 'prevOnly', 0.3, 0.7, 'refOnly', 1, emb)
    linesOut.push(`### S${idx + 1} [${b}] mlike=${p.mlike} turn=${p.turn} step=${p.step} ringLen=${p.ring.length} | prod=${p.prod.state}(a=${p.prod.simAnchor?.toFixed(3)},p=${p.prod.simPrev?.toFixed(3)},ls=${p.prod.lowStreak}) recent3Ref=${curSimRef.simRef?.toFixed(3)} simPrev=${curOnly.simPrev?.toFixed(3)} | beh: anyShift=${p.beh.anyShift} keepStuck=${p.beh.keepStuck} newTKey=${p.beh.newTKeyNext} search=${p.beh.searchNext}`)
    linesOut.push(`- 前2段: ${short(prev2, 150) || '（无）'}`)
    linesOut.push(`- 前1段: ${short(prev1, 180)}`)
    linesOut.push(`- 当前段: ${short(p.ringPlan.at(-1), 280)}`)
    linesOut.push(`- 随后动作: ${p.nextTools.slice(0, 5).map((t) => `${t.k}:${t.c || t.p || t.n}${t.ok === false ? '(FAIL)' : t.ok === true ? '(ok)' : ''}`).join(' ｜ ')}`)
    linesOut.push('')
  }
  fs.writeFileSync(path.join(OUT_DIR, 'semantic-human-sample.md'), linesOut.join('\n'), 'utf8')

  const qTok = quotes.map((q) => ({ injT: tokLen(q.inj), saidT: tokLen(q.said), q }))
  const injOver = qTok.filter((x) => x.injT > MAX_LEN).length
  const saidOver = qTok.filter((x) => x.saidT > MAX_LEN).length
  w('## 5. cite 语义对照在真实注入-回应上的表现（quoteThreshold=0.42）')
  w('')
  w(`注入-回应对共 ${quotes.length}；注入原文超 128 token 占 ${pct(injOver, quotes.length)}，said 超 128 token 占 ${pct(saidOver, quotes.length)}。`)
  w('')
  const qRows = quotes.map((q) => ({
    q,
    sFull: cosineSim(emb.byText(q.inj.slice(0, 4000)), emb.byText(q.said.slice(0, 4000))),
    sCore: cosineSim(emb.byText(q.injCore), emb.byText(q.said.slice(0, 4000)))
  })).filter((x) => x.sFull !== null && x.sCore !== null)
  for (const label of ['quoted=yes', 'quoted=no', 'total=0']) {
    const sub = qRows.filter((x) => (label === 'total=0' ? x.q.total === 0 : x.q.total > 0 && (label === 'quoted=yes' ? x.q.quoted : !x.q.quoted)))
    if (!sub.length) continue
    const th42Full = sub.filter((x) => x.sFull >= 0.42).length
    const th42Core = sub.filter((x) => x.sCore >= 0.42).length
    const selfAny = sub.filter((x) => x.q.self !== 'none').length
    w(`- ${label}（n=${sub.length}）：现役 sim(inj,said)≥0.42 占 ${pct(th42Full, sub.length)}，sim(injCore,said)≥0.42 占 ${pct(th42Core, sub.length)}；含判定标记 [判定=] 占 ${pct(selfAny, sub.length)}。`)
  }
  w('')
  w('按自述判定 self 分组看语义相似度均值与分布：')
  w('')
  w('| self | 数量 | sFull 均值/p50 | sCore 均值/p50 | sCore≥0.42 占比 | 8-gram quoted=yes 占比 |')
  w('| --- | ---: | --- | --- | ---: | ---: |')
  for (const sv of ['true', 'partial', 'false', 'none']) {
    const sub = qRows.filter((x) => x.q.self === sv)
    if (!sub.length) continue
    const avg = (arr) => (arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(3)
    const med = (arr) => { const s = arr.slice().sort((a, b) => a - b); return s[Math.floor(s.length / 2)].toFixed(3) }
    w(`| ${sv} | ${sub.length} | ${avg(sub.map((x) => x.sFull))} / ${med(sub.map((x) => x.sFull))} | ${avg(sub.map((x) => x.sCore))} / ${med(sub.map((x) => x.sCore))} | ${pct(sub.filter((x) => x.sCore >= 0.42).length, sub.length)} | ${pct(sub.filter((x) => x.q.quoted).length, sub.length)} |`)
  }
  w('')

  const cSample = []
  const poolQuotedNoHigh = qRows.filter((x) => !x.q.quoted && x.sFull >= 0.42)
  const poolQuotedNoLow = qRows.filter((x) => !x.q.quoted && x.sFull < 0.35)
  const poolQuotedYes = qRows.filter((x) => x.q.quoted)
  for (const [arr0, n] of [[poolQuotedNoHigh, 15], [poolQuotedNoLow, 15], [poolQuotedYes, 10]]) {
    const arr = arr0.slice()
    for (let i = arr.length - 1; i > 0; i -= 1) { const j = Math.floor(rand() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]] }
    cSample.push(...arr.slice(0, n))
  }
  const cl = []
  for (let i = 0; i < cSample.length; i += 1) {
    const { q, sFull, sCore } = cSample[i]
    cl.push(`### Q${i + 1} 8gramQuoted=${q.quoted} grams=${q.hits}/${q.total} ratio=${q.ratio?.toFixed(3)} self=${q.self} sFull=${sFull?.toFixed(3)} sCore=${sCore?.toFixed(3)}`)
    cl.push(`- injCore: ${short(q.injCore, 240)}`)
    cl.push(`- said 开头: ${short(q.said, 320)}`)
    cl.push('')
  }
  fs.writeFileSync(path.join(OUT_DIR, 'semantic-quote-sample.md'), cl.join('\n'), 'utf8')

  fs.writeFileSync(path.join(OUT_DIR, 'semantic-retro-report.md'), outMd.join('\n'), 'utf8')
  console.log(outMd.join('\n'))
  console.log('报告已写入:', path.join(OUT_DIR, 'semantic-retro-report.md'))
}

async function main() {
  const cmd = process.argv[2] || 'extract'
  if (cmd === 'extract') runExtract()
  else if (cmd === 'embed') await runEmbed()
  else if (cmd === 'embed-part') await runEmbedPart(Number(process.argv[3]), Number(process.argv[4]))
  else if (cmd === 'analyze') await runAnalyze()
  else throw new Error(`未知子命令 ${cmd}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1) })
}
