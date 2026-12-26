#!/usr/bin/env node
/**
 * 真机人工标签标定评估：读取 M 语境人工标签（batch1 无偏分层 + batch2 正例富集），
 * 对比历史旧判据快照（V0 slice(-280) + first2 + 0.40/0.68 + streak2）。注意：标签样本抽自 inFail 广义语境而非 M 候选到达点，
 * 输出的精确率/误报率只描述该广义池，不能直接当作 M 候选点精度。
 * 与候选「近期参照/相邻相似度」特征的精确率、召回与 stay 误报率。
 *
 * 子命令：
 *   node packages/semantic/bench/semantic-score.mjs score
 *   node packages/semantic/bench/semantic-score.mjs sample2
 *   node packages/semantic/bench/semantic-score.mjs embed2
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { cleanPlanReasoning, meanUnitVector, cosineSim, evalSemanticTrack } from '../../../lib/semantic.js'
import { planSnippetV4 } from './semantic-audit.mjs'

const HOME_DIR = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const OUT_DIR = path.join(HOME_DIR, 'logs', 'shadow-review')
const MODEL_DIR = path.join(HOME_DIR, 'better-debug-semantic', 'models', 'paraphrase-multilingual-MiniLM-L12-v2')
const MAX_LEN = 128

function hashCode(s) {
  return crypto.createHash('sha256').update(String(s ?? ''), 'utf8').digest('hex').slice(0, 32)
}

function loadBinMap(idxFile, binFile) {
  if (!fs.existsSync(idxFile) || !fs.existsSync(binFile)) return new Map()
  const meta = JSON.parse(fs.readFileSync(idxFile, 'utf8'))
  const buf = fs.readFileSync(binFile)
  const f32 = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)
  const map = new Map()
  for (let i = 0; i < meta.hashes.length; i += 1) map.set(meta.hashes[i], f32.subarray(i * meta.dim, (i + 1) * meta.dim))
  return map
}

function loadAllEmb() {
  const map = loadBinMap(path.join(OUT_DIR, 'semantic-retro-emb-index.json'), path.join(OUT_DIR, 'semantic-retro-emb.f32'))
  for (const [k, v] of loadBinMap(path.join(OUT_DIR, 'semantic-audit-emb-index.json'), path.join(OUT_DIR, 'semantic-audit-emb.f32'))) {
    if (!map.has(k)) map.set(k, v)
  }
  return map
}

function trackFeaturesFromTexts(texts, map) {
  const vecs = []
  for (const t of texts) {
    const v = map.get(hashCode(t))
    if (!v) return null
    vecs.push(v)
  }
  if (vecs.length < 2) return null
  const cur = vecs[vecs.length - 1]
  const prev = vecs[vecs.length - 2]
  const f = { simPrev: cosineSim(cur, prev), n: vecs.length }
  for (const K of [2, 3, 4, 5, 8]) {
    const before = vecs.slice(Math.max(0, vecs.length - 1 - K), vecs.length - 1)
    if (before.length === 0) { f['cent' + K] = null; f['max' + K] = null; continue }
    f['cent' + K] = cosineSim(cur, meanUnitVector(before))
    const sims = before.map((v) => cosineSim(cur, v)).filter((x) => x !== null).sort((a, b) => b - a)
    f['max' + K] = sims[0] ?? null
    f['top2_' + K] = sims.length >= 2 ? (sims[0] + sims[1]) / 2 : (sims[0] ?? null)
  }
  return f
}

function v4SeriesTexts(lastRaws) {
  const out = []
  for (const raw of lastRaws) {
    const t = planSnippetV4(raw)
    if (!t) continue
    if (out.length > 0 && out[out.length - 1] === t) continue
    out.push(t)
  }
  return out
}

function evalRuleOnItems(items, featureOf, ruleFn) {
  const nonAmbig = items.filter((x) => x.label !== 'ambig')
  let tp = 0, fp = 0, fn = 0, tn = 0
  for (const it of nonAmbig) {
    const f = featureOf(it)
    if (!f) { if (it.label === 'shift') fn += 1; else tn += 1; continue }
    const st = ruleFn(f)
    if (st === 'shift') { if (it.label === 'shift') tp += 1; else fp += 1 }
    else if (it.label === 'shift') fn += 1
    else tn += 1
  }
  const prec = tp + fp > 0 ? tp / (tp + fp) : null
  const rec = tp + fn > 0 ? tp / (tp + fn) : null
  const fpr = fp + tn > 0 ? fp / (fp + tn) : null
  return { tp, fp, fn, tn, prec, rec, fpr }
}

function fmtRuleRes(name, r) {
  const p = (x) => (x === null ? '-' : (x * 100).toFixed(1) + '%')
  return `${name.padEnd(38)} TP=${String(r.tp).padStart(2)} FP=${String(r.fp).padStart(2)} FN=${String(r.fn).padStart(2)} TN=${String(r.tn).padStart(3)} 精确率=${p(r.prec)} 召回=${p(r.rec)} stay误报=${p(r.fpr)}`
}

function pct1(num, den) {
  return den > 0 ? ((num / den) * 100).toFixed(1) + '%' : '-'
}

function loadAllLabeled() {
  const map = loadAllEmb()
  const items1 = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'semantic-audit-items.json'), 'utf8'))
  const labels1 = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'semantic-audit-labels.json'), 'utf8')).labels
  const sheet = fs.readFileSync(path.join(OUT_DIR, 'semantic-audit-sheet.md'), 'utf8')
  const sheetSim = [...sheet.matchAll(/^### L(\d+) .*\| simPrev=([-\d.]+) /gm)].map((m) => ({ n: Number(m[1]), sp: m[2] }))
  const merged = []
  for (let i = 0; i < items1.length; i += 1) {
    const key = 'L' + (i + 1)
    if (!labels1[key]) continue
    if (sheetSim[i] && (sheetSim[i].n !== i + 1 || sheetSim[i].sp !== items1[i].simPrev.toFixed(3))) {
      throw new Error(`标签顺序错位 ${key}`)
    }
    merged.push({ ...items1[i], label: labels1[key], batch: 1, idxLabel: key })
  }
  if (fs.existsSync(path.join(OUT_DIR, 'semantic-audit-labels-2.json'))) {
    const items2 = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'semantic-audit-items-2.json'), 'utf8'))
    const labels2 = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'semantic-audit-labels-2.json'), 'utf8')).labels
    const sheet2 = fs.readFileSync(path.join(OUT_DIR, 'semantic-audit-sheet-2.md'), 'utf8')
    const s2 = [...sheet2.matchAll(/^### M(\d+) .*\| simPrev=([-\d.]+)/gm)].map((m) => ({ n: Number(m[1]), sp: m[2] }))
    for (let i = 0; i < items2.length; i += 1) {
      const key = 'M' + (i + 1)
      if (!labels2[key]) continue
      if (s2[i] && (s2[i].n !== i + 1 || s2[i].sp !== items2[i].simPrev.toFixed(3))) throw new Error(`batch2 标签错位 ${key}`)
      merged.push({ ...items2[i], label: labels2[key], batch: 2, idxLabel: key })
    }
  }
  for (const it of merged) {
    it.fV0 = trackFeaturesFromTexts(it.ringPlan.slice(-9), map)
    it.fV4 = trackFeaturesFromTexts(v4SeriesTexts(it.lastRaws), map)
  }
  return { map, merged }
}

export function runScore() {
  const { merged } = loadAllLabeled()
  const b1 = merged.filter((x) => x.batch === 1)
  const lines = []
  const w = (s = '') => lines.push(s)
  w('# 真机人工标签语义判据标定报告')
  w('')
  const c1 = { stay: 0, shift: 0, ambig: 0 }
  for (const x of b1) c1[x.label] += 1
  w(`第一批（M 语境按 simPrev 分桶无偏分层抽样）：${b1.length} 条 —— shift=${c1.shift} (${(c1.shift / b1.length * 100).toFixed(1)}%)，stay=${c1.stay}，ambig=${c1.ambig}。`)
  if (merged.some((x) => x.batch === 2)) {
    const b2 = merged.filter((x) => x.batch === 2)
    const c2 = { stay: 0, shift: 0, ambig: 0 }
    for (const x of b2) c2[x.label] += 1
    w(`第二批（正例富集抽样，仅用于精确率/误报形态评估）：${b2.length} 条 —— shift=${c2.shift}，stay=${c2.stay}，ambig=${c2.ambig}。`)
  }
  w('')

  for (const [title, predFn] of [
    ['旧判据快照 prod（V0 + first2 + 0.40/0.68 + streak2，已撤回挂起）', (it) => it.prodState],
    ['朴素相邻段 simPrev < 0.40（单段即 shift）', (it) => (it.fV0?.simPrev ?? 1) < 0.4 ? 'shift' : 'stay'],
    ['近3段质心 cent3 < 0.40（单段）', (it) => (it.fV0?.cent3 ?? 1) < 0.4 ? 'shift' : 'stay']
  ]) {
    w(`## ${title}`)
    w('')
    for (const [sub, list] of [
      ['第一批无偏 M 语境（非 ambig）', b1.filter((x) => x.label !== 'ambig')],
      ['全部人工非 ambig 样本（含 batch2 富集）', merged.filter((x) => x.label !== 'ambig')],
      ['其中 mlike 子集', merged.filter((x) => x.label !== 'ambig' && x.mlike)]
    ]) {
      const r = evalRuleOnItems(list, (it) => ({ p: predFn(it) }), (f) => f.p)
      w(`- ${sub}：${fmtRuleRes('', r).slice(40)}（其中 shift 计数 TP=${r.tp} FP=${r.fp} FN=${r.fn} TN=${r.tn}）`)
    }
    const amb = merged.filter((x) => x.label === 'ambig')
    w(`- ambig 样本（n=${amb.length}）被判 shift 数：${amb.filter((it) => predFn(it) === 'shift').length}`)
    w('')
  }

  const allNonAmbig = merged.filter((x) => x.label !== 'ambig')
  w('## 候选单阈值规则扫描（按 stay 误报率 ≤8% 优先、召回最高排序）')
  w('')
  const specs = []
  for (const [tag, fKey] of [['V0', 'fV0'], ['V4', 'fV4']]) {
    for (const feat of ['simPrev', 'cent2', 'cent3', 'cent4', 'cent5', 'max3', 'max4', 'max5', 'max8', 'top2_4', 'top2_5']) {
      for (let th = 0.1; th <= 0.7; th += 0.02) {
        const t = +th.toFixed(3)
        const r = evalRuleOnItems(allNonAmbig, (it) => it[fKey], (f) => (f[feat] !== null && f[feat] < t ? 'shift' : 'stay'))
        specs.push({ name: `${tag}.${feat}<${t}`, r })
      }
    }
  }
  specs.sort((a, b) => {
    const fa = a.r.fpr ?? 1, fb = b.r.fpr ?? 1
    const aOk = fa <= 0.08 ? 0 : 1, bOk = fb <= 0.08 ? 0 : 1
    if (aOk !== bOk) return aOk - bOk
    if ((b.r.rec ?? 0) !== (a.r.rec ?? 0)) return (b.r.rec ?? 0) - (a.r.rec ?? 0)
    return fa - fb
  })
  for (const s of specs.slice(0, 25)) w('- ' + fmtRuleRes(s.name, s.r))

  w('')
  w('## 特征值分布（shift 正例逐个值 vs stay 分位数）')
  w('')
  const shifts = merged.filter((x) => x.label === 'shift')
  const stays = merged.filter((x) => x.label === 'stay')
  for (const [fKey, feat] of [['fV0', 'simPrev'], ['fV0', 'cent3'], ['fV0', 'cent5'], ['fV0', 'max5'], ['fV0', 'max8'], ['fV0', 'top2_5'], ['fV4', 'simPrev'], ['fV4', 'cent3'], ['fV4', 'max5']]) {
    const sVals = shifts.map((x) => x[fKey]?.[feat]).filter((v) => v !== null && v !== undefined).sort((a, b) => a - b)
    const stVals = stays.map((x) => x[fKey]?.[feat]).filter((v) => v !== null && v !== undefined).sort((a, b) => a - b)
    const q = (arr, p) => arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))].toFixed(3) : '-'
    w(`- ${fKey}.${feat}：shift [${sVals.map((v) => v.toFixed(2)).join(', ')}]；stay p5/p10/p25/p50=${q(stVals, 0.05)}/${q(stVals, 0.1)}/${q(stVals, 0.25)}/${q(stVals, 0.5)}`)
  }
  w('')
  w('## 人工标 shift 正例明细')
  w('')
  for (const it of shifts) {
    w(`- ${it.idxLabel} (b${it.batch}, mlike=${it.mlike}) prod=${it.prodState}(a=${it.prodAnchor?.toFixed(2)}) | V0 p=${it.fV0?.simPrev?.toFixed(3)} c3=${it.fV0?.cent3?.toFixed(3)} m5=${it.fV0?.max5?.toFixed(3)} m8=${it.fV0?.max8?.toFixed(3)} | V4 p=${it.fV4?.simPrev?.toFixed(3)} c3=${it.fV4?.cent3?.toFixed(3)} m5=${it.fV4?.max5?.toFixed(3)}`)
    w(`  当前V0: ${it.ringPlan.at(-1)}`)
    w(`  上一V0: ${it.ringPlan.at(-2) || ''}`)
  }
  fs.writeFileSync(path.join(OUT_DIR, 'semantic-calibration-report.md'), lines.join('\n'), 'utf8')
  console.log(lines.join('\n'))
}

export function runSample2() {
  const map = loadAllEmb()
  const lines = fs.readFileSync(path.join(OUT_DIR, 'semantic-retro-dataset.jsonl'), 'utf8').split('\n')
  const allPoints = []
  for (const l of lines) { if (l) { const o = JSON.parse(l); if (o.type === 'point') allPoints.push(o) } }
  const items1 = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'semantic-audit-items.json'), 'utf8'))
  const usedIds = new Set(items1.map((x) => x.id))
  const cand = allPoints.filter((p) => p.inFail && p.ring.length >= 4 && !usedIds.has(p.id) && p.lastRaws.length >= 3)
  const seen = new Set()
  const uniq = cand.filter((p) => {
    const k = p.ringPlan.slice(-3).join('||') + '::' + (p.nextTools[0]?.c || '')
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
  const scored = uniq.map((p) => {
    const cur = map.get(hashCode(p.ringPlan.at(-1)))
    const prev = map.get(hashCode(p.ringPlan.at(-2)))
    return { p, sp: cosineSim(cur, prev) }
  }).filter((x) => x.sp !== null)
  let seed = 998877
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }
  const shuffle = (arr) => { const a = arr.slice(); for (let i = a.length - 1; i > 0; i -= 1) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]] } return a }
  const lowSp = shuffle(scored.filter((x) => x.sp < 0.22))
  const midSp = shuffle(scored.filter((x) => x.sp >= 0.22 && x.sp < 0.4))
  const searchNext = shuffle(scored.filter((x) => x.p.nextTools.slice(0, 3).some((t) => t.k === 's')))
  const picked = []
  const pids = new Set()
  const take = (arr, n) => {
    let c = 0
    for (const x of arr) {
      if (c >= n) break
      if (pids.has(x.p.id)) continue
      if (picked.filter((y) => y.p.sess === x.p.sess).length >= 2) continue
      pids.add(x.p.id)
      picked.push(x)
      c += 1
    }
  }
  take(lowSp, 28)
  take(midSp, 18)
  take(searchNext, 18)
  const outItems = picked.map(({ p, sp }) => ({
    id: p.id, sess: p.sess, turn: p.turn, step: p.step, mlike: p.mlike,
    simPrev: sp,
    prodState: evalSemanticTrack(p.ring, (h) => map.get(h)).state,
    prodAnchor: evalSemanticTrack(p.ring, (h) => map.get(h)).simAnchor,
    ringPlan: p.ringPlan, lastRaws: p.lastRaws, prevTools: p.prevTools, nextTools: p.nextTools
  }))
  fs.writeFileSync(path.join(OUT_DIR, 'semantic-audit-items-2.json'), JSON.stringify(outItems, null, 1), 'utf8')
  const tset = new Set()
  for (const it of outItems) for (const raw of it.lastRaws) { const t = planSnippetV4(raw); if (t) tset.add(t) }
  fs.writeFileSync(path.join(OUT_DIR, 'semantic-audit-texts-2.json'), JSON.stringify(Array.from(tset)), 'utf8')

  const md = []
  for (let i = 0; i < outItems.length; i += 1) {
    const it = outItems[i]
    const raws = it.lastRaws
    md.push(`### M${i + 1} | mlike=${it.mlike} ringLen=${it.ringPlan.length} | prod=${it.prodState}(a=${it.prodAnchor?.toFixed(2)}) simPrev=${it.simPrev.toFixed(3)}`)
    for (let k = Math.max(0, raws.length - 3); k < raws.length; k += 1) {
      const tag = k === raws.length - 1 ? '当前' : k === raws.length - 2 ? '上一' : '上二'
      let tail = cleanPlanReasoning(raws[k])
      if (tail.length > 520) tail = tail.slice(tail.length - 520)
      md.push(`- ${tag}raw: ${tail.replace(/\s+/g, ' ')}`)
    }
    md.push(`- 之前动作: ${it.prevTools.slice(-4).map((t) => `${t.k}:${t.c || t.p || t.n}${t.ok === false ? '(FAIL)' : ''}`).join(' | ')}`)
    md.push(`- 之后动作: ${it.nextTools.slice(0, 5).map((t) => `${t.k}:${t.c || t.p || t.n}${t.ok === false ? '(FAIL)' : ''}`).join(' | ')}`)
    md.push('')
  }
  fs.writeFileSync(path.join(OUT_DIR, 'semantic-audit-sheet-2.md'), md.join('\n'), 'utf8')
  console.log(`第二批富集样本 ${outItems.length} 条已生成，待编码 V4 文本 ${tset.size}`)
}

export async function runEmbed2() {
  const map = loadAllEmb()
  const rawTexts = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'semantic-audit-texts-2.json'), 'utf8'))
  const texts = rawTexts.filter((t) => !map.has(hashCode(t)))
  if (texts.length === 0) { console.log('batch2 V4 全部已在缓存'); return }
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
    executionProviders: ['wasm'], intraOpNumThreads: 8, interOpNumThreads: 1, graphOptimizationLevel: 'all'
  })
  const hasTT = sess.inputNames.includes('token_type_ids')
  const order = texts.map((t) => ({ t, l: tokenizer.encode(t).ids.length })).sort((a, b) => a.l - b.l).map((x) => x.t)
  const bin = new Float32Array(order.length * 384)
  const hashes = []
  const t0 = Date.now()
  for (let s = 0; s < order.length; s += 16) {
    const batch = order.slice(s, s + 16)
    const encs = batch.map((text) => {
      const e = tokenizer.encode(text)
      const ids = e.ids.slice(0, MAX_LEN)
      const mask = e.attention_mask.slice(0, MAX_LEN)
      if (ids.length === MAX_LEN) ids[MAX_LEN - 1] = 2
      return { ids, mask }
    })
    const maxL = Math.max(1, ...encs.map((e) => e.ids.length))
    const ids64 = new BigInt64Array(batch.length * maxL)
    const mask64 = new BigInt64Array(batch.length * maxL)
    const tt64 = new BigInt64Array(batch.length * maxL)
    for (let b = 0; b < batch.length; b += 1) {
      for (let j = 0; j < encs[b].ids.length; j += 1) { ids64[b * maxL + j] = BigInt(encs[b].ids[j]); mask64[b * maxL + j] = BigInt(encs[b].mask[j]) }
    }
    const feed = { input_ids: new ort.Tensor('int64', ids64, [batch.length, maxL]), attention_mask: new ort.Tensor('int64', mask64, [batch.length, maxL]) }
    if (hasTT) feed.token_type_ids = new ort.Tensor('int64', tt64, [batch.length, maxL])
    const out = await sess.run(feed)
    const hidden = (out.last_hidden_state || out[sess.outputNames[0]]).data
    for (let b = 0; b < batch.length; b += 1) {
      const acc = new Float32Array(384)
      let count = 0
      for (let j = 0; j < maxL; j += 1) {
        const w = j < encs[b].mask.length ? Number(encs[b].mask[j]) : 0
        if (!w) continue
        count += w
        for (let i = 0; i < 384; i += 1) acc[i] += hidden[(b * maxL + j) * 384 + i] * w
      }
      let norm = 0
      for (let i = 0; i < 384; i += 1) { acc[i] /= (count || 1); norm += acc[i] * acc[i] }
      norm = Math.sqrt(norm) || 1
      for (let i = 0; i < 384; i += 1) bin[(s + b) * 384 + i] = acc[i] / norm
      hashes.push(hashCode(batch[b]))
    }
  }
  await sess.release?.()
  // 追加写入 AUDIT_BIN（原 AUDIT 文件属于同一会话刚生成，读回合并去重后重写）
  const oldMeta = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'semantic-audit-emb-index.json'), 'utf8'))
  const oldBuf = fs.readFileSync(path.join(OUT_DIR, 'semantic-audit-emb.f32'))
  const oldF32 = new Float32Array(oldBuf.buffer, oldBuf.byteOffset, oldBuf.byteLength / 4)
  const allH = oldMeta.hashes.slice(), allB = [oldBuf]
  const exist = new Set(allH)
  const keep = [], keepB = []
  for (let i = 0; i < hashes.length; i += 1) {
    if (exist.has(hashes[i])) continue
    exist.add(hashes[i])
    keep.push(hashes[i])
    keepB.push(Buffer.from(bin.buffer.slice(i * 384 * 4, (i + 1) * 384 * 4)))
  }
  fs.writeFileSync(path.join(OUT_DIR, 'semantic-audit-emb.f32'), Buffer.concat([oldBuf, ...keepB]))
  fs.writeFileSync(path.join(OUT_DIR, 'semantic-audit-emb-index.json'), JSON.stringify({ dim: 384, count: allH.length + keep.length, hashes: [...allH, ...keep] }), 'utf8')
  console.log(`batch2 编码完成：新增 ${keep.length}，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cmd = process.argv[2] || 'score'
  const run = () => {
    if (cmd === 'score') runScore()
    else if (cmd === 'sample2') runSample2()
    else if (cmd === 'embed2') return runEmbed2()
  }
  Promise.resolve().then(run).then(() => process.exit(0), (e) => { console.error(e); process.exit(1) })
}
