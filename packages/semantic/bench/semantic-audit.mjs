#!/usr/bin/env node
/**
 * 真机人工标注标定工具：在 M 相关语境（近 12 工具含失败测量）按 simPrev 分桶等距抽样，
 * 展示未硬切残句的完整上下文供人工标 shift / stay / ambig，再对候选判据算精确率/召回/覆盖率。
 *
 * 子命令：
 *   node packages/semantic/bench/semantic-audit.mjs sample   # 生成标注表 + 基础语料统计
 *   node packages/semantic/bench/semantic-audit.mjs embed    # 增量编码候选变体文本（轮转分片并行）
 *   node packages/semantic/bench/semantic-audit.mjs score    # 读取 labels 后评估候选规则
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { cleanPlanReasoning, meanUnitVector, cosineSim, SEM_DEFAULT_THRESHOLDS, evalSemanticTrack } from '../../../lib/semantic.js'

const HOME_DIR = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const OUT_DIR = path.join(HOME_DIR, 'logs', 'shadow-review')
const DATA_FILE = path.join(OUT_DIR, 'semantic-retro-dataset.jsonl')
const RETRO_TEXTS_FILE = path.join(OUT_DIR, 'semantic-retro-texts.json')
const RETRO_BIN = path.join(OUT_DIR, 'semantic-retro-emb.f32')
const RETRO_IDX = path.join(OUT_DIR, 'semantic-retro-emb-index.json')
const AUDIT_TEXTS = path.join(OUT_DIR, 'semantic-audit-texts.json')
const AUDIT_BIN = path.join(OUT_DIR, 'semantic-audit-emb.f32')
const AUDIT_IDX = path.join(OUT_DIR, 'semantic-audit-emb-index.json')
const AUDIT_SAMPLE_JSON = path.join(OUT_DIR, 'semantic-audit-items.json')
const LABELS_FILE = path.join(OUT_DIR, 'semantic-audit-labels.json')
const MODEL_DIR = path.join(HOME_DIR, 'better-debug-semantic', 'models', 'paraphrase-multilingual-MiniLM-L12-v2')
const MAX_LEN = 128

function hashCode(str) {
  // 与 lib/semantic.js 的 hashText 一致（sha256 前 32 hex）
  return crypto.createHash('sha256').update(String(str ?? ''), 'utf8').digest('hex').slice(0, 32)
}
import crypto from 'node:crypto'

function loadBinMap(idxFile, binFile) {
  const meta = JSON.parse(fs.readFileSync(idxFile, 'utf8'))
  const buf = fs.readFileSync(binFile)
  const f32 = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)
  const map = new Map()
  for (let i = 0; i < meta.hashes.length; i += 1) map.set(meta.hashes[i], f32.subarray(i * meta.dim, (i + 1) * meta.dim))
  return map
}

function loadAllEmb() {
  const map = loadBinMap(RETRO_IDX, RETRO_BIN)
  if (fs.existsSync(AUDIT_IDX)) {
    const extra = loadBinMap(AUDIT_IDX, AUDIT_BIN)
    for (const [k, v] of extra) if (!map.has(k)) map.set(k, v)
  }
  return map
}

/**
 * 候选输入 V4（真机改进版打算句）：
 *  - 清洗模板行后按句/行切分，丢弃过短碎片（< 20 字符或 < 5 个英文词）与纯文件名行号残句；
 *  - 相邻完全重复句去重；
 *  - 从尾部取最多 2 句，但总长度不超过 maxChars 时按「整句」往前减，绝不按字符硬切半句；
 *  - 单句仍超长时从尾部保留 maxChars，向前对齐到空格或标点边界，避免英文切半词。
 */
export function planSnippetV4(reasoning, maxChars = 240) {
  const cleaned = cleanPlanReasoning(reasoning)
  if (!cleaned) return ''
  const rawParts = cleaned
    .split(/(?<=[。！？!?])\s*|\n+|(?<=[.;])\s+(?=[A-Z（「"'])/)
    .map((s) => s.trim())
    .filter(Boolean)
  const parts = []
  for (const s of rawParts) {
    if (s.length < 20 && !/[A-Za-z]/.test(s)) continue
    if (s.length < 14) continue
    if (parts.length > 0 && parts[parts.length - 1] === s) continue
    parts.push(s)
  }
  if (parts.length === 0) return ''
  const chosen = []
  let total = 0
  for (let i = parts.length - 1; i >= 0 && chosen.length < 2; i -= 1) {
    const s = parts[i]
    if (total + s.length + 1 > maxChars && chosen.length >= 1) break
    chosen.unshift(s)
    total += s.length + 1
  }
  let tail = chosen.join(' ')
  if (tail.length > maxChars) {
    tail = tail.slice(tail.length - maxChars)
    const cut = tail.search(/[\s,，、;；:：)）\]】`]/u)
    if (cut >= 0 && cut < maxChars * 0.35) tail = tail.slice(cut + 1).trim()
  }
  return tail.trim()
}

/** 判断是否为家务/记忆/压缩元动作主导的片段（仅统计与对照，不作为语义判据本身的硬规则）。 */
export function isChoreSnippet(text) {
  const t = String(text || '')
  return /mnemon_document|mnemon_subagent_result|hot memory|sourcePaths|durable (rule|user)|Let me (write|create) (the )?doc|let me write in (Chinese|中文)|in-voice|FORMAT LOCK/i.test(t)
}

export function runSample() {
  const map = loadAllEmb()
  const lines = fs.readFileSync(DATA_FILE, 'utf8').split('\n')
  const allPoints = []
  for (const l of lines) {
    if (!l) continue
    const o = JSON.parse(l)
    if (o.type === 'point') allPoints.push(o)
  }
  // 全量 snippet 语料统计：长度与家务占比（用 ringPlan）
  const snippetLens = []
  let choreCount = 0, totalSnips = 0, tinyCount = 0
  const seenSnip = new Set()
  for (const p of allPoints) {
    for (const s of p.ringPlan) {
      if (seenSnip.has(s)) continue
      seenSnip.add(s)
      totalSnips += 1
      snippetLens.push(s.length)
      if (isChoreSnippet(s)) choreCount += 1
      if (s.length < 25) tinyCount += 1
    }
  }
  snippetLens.sort((a, b) => a - b)
  console.log('去重打算片段数:', totalSnips,
    '长度 p10/p50/p90:', snippetLens[Math.floor(totalSnips * 0.1)], snippetLens[Math.floor(totalSnips * 0.5)], snippetLens[Math.floor(totalSnips * 0.9)],
    '<25字占比:', (tinyCount / totalSnips).toFixed(3), '家务/记忆类占比:', (choreCount / totalSnips).toFixed(3))

  // M 相关语境：inFail（近 12 动作有测量失败）或 mlike
  const mctx = allPoints.filter((p) => p.inFail && p.ring.length >= 3)
  // 计算每点的 recent3Ref 与 simPrev（V0 文本向量已在缓存里）
  const scored = mctx.map((p) => {
    const texts = p.ringPlan.slice(-4)
    const cur = map.get(hashCode(texts[texts.length - 1]))
    const prev = map.get(hashCode(texts[texts.length - 2]))
    const before = texts.slice(0, -1).slice(-3)
    const ref = meanUnitVector(before.map((t) => map.get(hashCode(t))).filter(Boolean))
    return { p, simPrev: cosineSim(cur, prev), simRef3: cosineSim(cur, ref), prod: evalSemanticTrack(p.ring, (h) => map.get(h)) }
  }).filter((x) => x.simPrev !== null)

  // 按 simPrev 分桶等距抽样 100 个（每桶 20 个），确保低/中/高相似都有代表
  const bins = [[-1, 0.2], [0.2, 0.3], [0.3, 0.4], [0.4, 0.55], [0.55, 0.75], [0.75, 1.01]]
  // 每桶 18 个，共 ~108
  const chosen = []
  const used = new Set()
  const seenContent = new Set()
  const uniqueScored = scored.filter((x) => {
    const key = x.p.ringPlan.slice(-3).join('||') + '::' + (x.p.nextTools[0]?.c || '')
    if (seenContent.has(key)) return false
    seenContent.add(key)
    return true
  })
  let seed = 1234567
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }
  for (const [lo, hi] of bins) {
    const sub = uniqueScored.filter((x) => x.simPrev >= lo && x.simPrev < hi)
    for (let i = sub.length - 1; i > 0; i -= 1) { const j = Math.floor(rnd() * (i + 1)); [sub[i], sub[j]] = [sub[j], sub[i]] }
    let added = 0
    for (const x of sub) {
      if (added >= 18) break
      // 按会话轻度去重（同一会话最多 3 个，避免单会话主导）
      const sameSess = chosen.filter((c) => c.p.sess === x.p.sess).length
      if (sameSess >= 3 || used.has(x.p.id)) continue
      used.add(x.p.id)
      chosen.push(x)
      added += 1
    }
  }

  // 同时保存用于编码 V4 变体的原始 lastRaws（已有缓存包含 V0/V1/V3，这里收集 V4 新增文本）
  const textsToEmbed = new Set()
  for (const x of chosen) {
    for (const raw of x.p.lastRaws) {
      const t = planSnippetV4(raw)
      if (t) textsToEmbed.add(t)
    }
  }
  fs.writeFileSync(AUDIT_TEXTS, JSON.stringify(Array.from(textsToEmbed)), 'utf8')
  fs.writeFileSync(AUDIT_SAMPLE_JSON, JSON.stringify(chosen.map(({ p, simPrev, simRef3, prod }) => ({
    id: p.id, sess: p.sess, turn: p.turn, step: p.step, mlike: p.mlike,
    simPrev, simRef3, prodState: prod.state, prodAnchor: prod.simAnchor,
    ringPlan: p.ringPlan, lastRaws: p.lastRaws, prevTools: p.prevTools, nextTools: p.nextTools
  })), null, 1), 'utf8')

  const md = []
  const short = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)
  const chosenSorted = chosen.map((x, i) => ({ x, i }))
  for (let i = 0; i < chosenSorted.length; i += 1) {
    const { x } = chosenSorted[i]
    const p = x.p
    const raws = p.lastRaws
    md.push(`### L${i + 1} | mlike=${p.mlike} ringLen=${p.ring.length} | prod=${prodLabel(x.prod)}(a=${x.prod.simAnchor?.toFixed(2)},p=${x.prod.simPrev?.toFixed(2)},ls=${x.prod.lowStreak}) simPrev=${x.simPrev.toFixed(3)} simRef3=${x.simRef3.toFixed(3)}`)
    // 给出未按 280 硬切的最近 3 段完整清洗文本（各取尾部最多 420 字，向前找句号边界）
    for (let k = Math.max(0, raws.length - 3); k < raws.length; k += 1) {
      const tag = k === raws.length - 1 ? '当前' : k === raws.length - 2 ? '上一' : '上二'
      const c = cleanPlanReasoning(raws[k])
      let tail = c
      if (c.length > 460) {
        tail = c.slice(c.length - 460)
        const dot = tail.search(/[。！？.!?]\s*/u)
        if (dot >= 0 && dot < 180) tail = tail.slice(dot + 1)
      }
      md.push(`- ${tag}raw: ${tail.replace(/\s+/g, ' ')}`)
    }
    md.push(`- V0片段: ${short(p.ringPlan.at(-1), 260)}`)
    md.push(`- 之前动作: ${p.prevTools.slice(-4).map((t) => `${t.k}:${t.c || t.p || t.n}${t.ok === false ? '(FAIL)' : ''}`).join(' | ')}`)
    md.push(`- 之后动作: ${p.nextTools.slice(0, 5).map((t) => `${t.k}:${t.c || t.p || t.n}${t.ok === false ? '(FAIL)' : ''}`).join(' | ')}`)
    md.push('')
  }
  fs.writeFileSync(path.join(OUT_DIR, 'semantic-audit-sheet.md'), md.join('\n'), 'utf8')
  console.log(`审计样本 ${chosen.length} 条 -> ${path.join(OUT_DIR, 'semantic-audit-sheet.md')}；V4 待编码新文本 ${textsToEmbed.size} 条`)
}

function prodLabel(p) { return p.state }

export async function runEmbedAudit() {
  await parallelEncodeMerge({
    newTexts: JSON.parse(fs.readFileSync(AUDIT_TEXTS, 'utf8')),
    outBin: AUDIT_BIN, outIdx: AUDIT_IDX, bucketFile: path.join(OUT_DIR, 'semantic-audit-emb-buckets.json'),
    outPrefix: 'semantic-audit-part', scriptPath: path.resolve('packages/semantic/bench/semantic-audit.mjs')
  })
}

export async function runEmbedRetroDelta() {
  await parallelEncodeMerge({
    newTexts: JSON.parse(fs.readFileSync(RETRO_TEXTS_FILE, 'utf8')),
    outBin: RETRO_BIN, outIdx: RETRO_IDX, bucketFile: path.join(OUT_DIR, 'semantic-retro-delta-buckets.json'),
    outPrefix: 'semantic-retro-delta-part', scriptPath: path.resolve('packages/semantic/bench/semantic-audit.mjs')
  })
}

async function parallelEncodeMerge({ newTexts, outBin, outIdx, bucketFile, outPrefix, scriptPath }) {
  const { spawn } = await import('node:child_process')
  const oldMap = new Map()
  if (fs.existsSync(outIdx) && fs.existsSync(outBin)) {
    const m = loadBinMap(outIdx, outBin)
    for (const [k, v] of m) oldMap.set(k, new Float32Array(v))
  }
  const uniqueNew = []
  const seenNew = new Set()
  for (const t of newTexts) {
    const h = hashCode(t)
    if (oldMap.has(h) || seenNew.has(h)) continue
    seenNew.add(h)
    uniqueNew.push(t)
  }
  const req = createRequire(path.resolve('packages/semantic/package.json'))
  const mTok = await import(pathToFileURL(req.resolve('@huggingface/tokenizers')).href)
  const Tokenizer = mTok.Tokenizer ?? mTok.default?.Tokenizer
  const tokenizer = new Tokenizer(
    JSON.parse(fs.readFileSync(path.join(MODEL_DIR, 'tokenizer.json'), 'utf8')),
    JSON.parse(fs.readFileSync(path.join(MODEL_DIR, 'tokenizer_config.json'), 'utf8'))
  )
  const WORKERS = 6
  const buckets = Array.from({ length: WORKERS }, () => [])
  const lengths = uniqueNew.map((t) => ({ t, l: tokenizer.encode(t).ids.length })).sort((a, b) => a.l - b.l)
  for (let j = 0; j < lengths.length; j += 1) buckets[j % WORKERS].push(lengths[j].t)
  fs.writeFileSync(bucketFile, JSON.stringify(buckets), 'utf8')
  const t0 = Date.now()
  await Promise.all(buckets.map((b, k) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, 'embed-part', String(k), String(WORKERS), bucketFile, outPrefix], { stdio: ['ignore', 'pipe', 'pipe'] })
    child.stderr.on('data', (d) => process.stderr.write(d))
    child.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`part ${k} exit ${c}`))))
  })))
  const allHashes = [], allVecs = []
  for (const [h, v] of oldMap) { allHashes.push(h); allVecs.push(v) }
  for (let k = 0; k < WORKERS; k += 1) {
    const pf = path.join(OUT_DIR, `${outPrefix}-${k}.json`)
    const bf = path.join(OUT_DIR, `${outPrefix}-${k}.f32`)
    const hs = JSON.parse(fs.readFileSync(pf, 'utf8'))
    const buf = fs.readFileSync(bf)
    const f32 = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)
    for (let i = 0; i < hs.length; i += 1) {
      if (oldMap.has(hs[i])) continue
      allHashes.push(hs[i])
      allVecs.push(new Float32Array(f32.subarray(i * 384, (i + 1) * 384)))
      oldMap.set(hs[i], true)
    }
    fs.unlinkSync(pf); fs.unlinkSync(bf)
  }
  const bin = new Float32Array(allHashes.length * 384)
  for (let i = 0; i < allVecs.length; i += 1) bin.set(allVecs[i], i * 384)
  fs.writeFileSync(outBin, Buffer.from(bin.buffer))
  fs.writeFileSync(outIdx, JSON.stringify({ dim: 384, count: allHashes.length, hashes: allHashes }), 'utf8')
  try { fs.unlinkSync(bucketFile) } catch {}
  console.log(`编码完成：新增 ${uniqueNew.length}，合并后总向量 ${allHashes.length}，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`)
}

async function runEmbedPart(k, workers, bucketFile = path.join(OUT_DIR, 'semantic-audit-emb-buckets.json'), outPrefix = 'semantic-audit-part') {
  const buckets = JSON.parse(fs.readFileSync(bucketFile, 'utf8'))
  const texts = buckets[k]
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
    executionProviders: ['wasm'], intraOpNumThreads: 2, interOpNumThreads: 1, graphOptimizationLevel: 'all'
  })
  const hasTT = sess.inputNames.includes('token_type_ids')
  const dim = 384
  const bin = new Float32Array(texts.length * dim)
  const hashes = new Array(texts.length)
  const BATCH = 12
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
      for (let j = 0; j < encs[b].ids.length; j += 1) {
        ids64[b * maxL + j] = BigInt(encs[b].ids[j])
        mask64[b * maxL + j] = BigInt(encs[b].mask[j])
      }
    }
    const feed = { input_ids: new ort.Tensor('int64', ids64, [B, maxL]), attention_mask: new ort.Tensor('int64', mask64, [B, maxL]) }
    if (hasTT) feed.token_type_ids = new ort.Tensor('int64', tt64, [B, maxL])
    const out = await sess.run(feed)
    const hidden = (out.last_hidden_state || out[sess.outputNames[0]]).data
    for (let b = 0; b < B; b += 1) {
      const acc = new Float32Array(dim)
      let count = 0
      for (let j = 0; j < maxL; j += 1) {
        const w = j < encs[b].mask.length ? Number(encs[b].mask[j]) : 0
        if (!w) continue
        count += w
        for (let i = 0; i < dim; i += 1) acc[i] += hidden[(b * maxL + j) * dim + i] * w
      }
      let norm = 0
      for (let i = 0; i < dim; i += 1) { acc[i] /= (count || 1); norm += acc[i] * acc[i] }
      norm = Math.sqrt(norm) || 1
      for (let i = 0; i < dim; i += 1) bin[(s + b) * dim + i] = acc[i] / norm
      hashes[s + b] = hashCode(texts[s + b])
    }
  }
  await sess.release?.()
  fs.writeFileSync(path.join(OUT_DIR, `${outPrefix}-${k}.f32`), Buffer.from(bin.buffer))
  fs.writeFileSync(path.join(OUT_DIR, `${outPrefix}-${k}.json`), JSON.stringify(hashes), 'utf8')
}

async function main() {
  const cmd = process.argv[2] || 'sample'
  if (cmd === 'sample') runSample()
  else if (cmd === 'embed') await runEmbedAudit()
  else if (cmd === 'embed-part') await runEmbedPart(Number(process.argv[3]), Number(process.argv[4]), process.argv[5], process.argv[6])
  else if (cmd === 'embed-retro-delta') await runEmbedRetroDelta()
  else throw new Error(`未知命令 ${cmd}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1) })
}

