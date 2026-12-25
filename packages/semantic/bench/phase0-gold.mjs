/**
 * Phase 0 金标余弦与机器开销基准（可复现脚本，不进 npm 包 files，不参与主包测试）。
 *
 * 前置：在 packages/semantic 目录执行 npm install --omit=dev --no-package-lock 并安装模型。
 * 运行：node bench/phase0-gold.mjs          # 默认模型 MiniLM-L12（约 25 秒）
 *       node bench/phase0-gold.mjs --e5     # 加跑 multilingual-e5-small（需另下该模型）
 *
 * 金标 gold.json 共 133 对，四类：
 *   paraphrase      44 对：同义换词复述同一打算
 *   topic-shift     44 对：明显话题/方向切换
 *   fine-shift      20 对：细粒度换方案（mutex↔CAS、SSR↔SSG 等）
 *   deep-dive-stay  25 对：深钻同一难题的专注推理（难负例）
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const distDir = path.dirname(require.resolve('onnxruntime-web/wasm'))
const ort = await import(pathToFileURL(path.join(distDir, 'ort.wasm.min.mjs')).href)
ort.env.wasm.numThreads = 1
ort.env.logLevel = 'error'
ort.env.wasm.wasmPaths = pathToFileURL(distDir + path.sep).href

const { Tokenizer } = await import('@huggingface/tokenizers')
const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const gold = JSON.parse(fs.readFileSync(path.join(HERE, 'gold.json'), 'utf8'))

const pct = (arr, p) => {
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.floor((s.length - 1) * p)))]
}
const stats = (arr) => ({
  n: arr.length,
  mean: +(arr.reduce((s, x) => s + x, 0) / arr.length).toFixed(4),
  min: +Math.min(...arr).toFixed(4),
  p50: +pct(arr, 0.5).toFixed(4),
  p90: +pct(arr, 0.9).toFixed(4),
  max: +Math.max(...arr).toFixed(4)
})

async function runOne(modelId, prefix) {
  const base = path.join(home, 'better-debug-semantic', 'models', modelId)
  const tok = new Tokenizer(
    JSON.parse(fs.readFileSync(path.join(base, 'tokenizer.json'), 'utf8')),
    JSON.parse(fs.readFileSync(path.join(base, 'tokenizer_config.json'), 'utf8'))
  )
  const rss0 = process.memoryUsage().rss
  const t0 = performance.now()
  const sess = await ort.InferenceSession.create(
    new Uint8Array(fs.readFileSync(path.join(base, 'model_quantized.onnx'))),
    { executionProviders: ['wasm'], intraOpNumThreads: 1, interOpNumThreads: 1, graphOptimizationLevel: 'all' }
  )
  const loadMs = +(performance.now() - t0).toFixed(1)
  const rssAfterLoad = process.memoryUsage().rss

  async function embed(text) {
    const e = tok.encode(prefix + text)
    const ids = e.ids.slice(0, 128).map((x) => BigInt(x))
    if (ids.length === 128) ids[127] = 2n
    const am = e.attention_mask.slice(0, 128).map((x) => BigInt(x))
    const feed = {
      input_ids: new ort.Tensor('int64', BigInt64Array.from(ids), [1, ids.length]),
      attention_mask: new ort.Tensor('int64', BigInt64Array.from(am), [1, ids.length])
    }
    if (sess.inputNames.includes('token_type_ids')) feed.token_type_ids = new ort.Tensor('int64', new BigInt64Array(ids.length), [1, ids.length])
    const out = await sess.run(feed)
    const hid = out.last_hidden_state || out[sess.outputNames[0]]
    const H = hid.dims[hid.dims.length - 1], L = hid.dims[hid.dims.length - 2]
    const acc = new Float32Array(H)
    let cnt = 0
    for (let i = 0; i < L; i += 1) {
      const w = e.attention_mask[i] ?? 1
      if (!w) continue
      cnt += w
      for (let j = 0; j < H; j += 1) acc[j] += hid.data[i * H + j] * w
    }
    let n = 0
    for (let j = 0; j < H; j += 1) { acc[j] /= cnt || 1; n += acc[j] * acc[j] }
    n = Math.sqrt(n) || 1
    for (let j = 0; j < H; j += 1) acc[j] /= n
    return acc
  }
  const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }
  await embed(gold[0].a)
  const lat = []
  for (let i = 0; i < 30; i += 1) { const s = performance.now(); await embed(gold[i].a); lat.push(performance.now() - s) }
  const m = new Map()
  for (const t of [...new Set(gold.flatMap((g) => [g.a, g.b]))]) m.set(t, await embed(t))
  const rssTotal = process.memoryUsage().rss
  const kinds = {}
  for (const g of gold) (kinds[g.kind] = kinds[g.kind] || []).push(+cos(m.get(g.a), m.get(g.b)).toFixed(4))
  const summary = {
    modelId, prefix, loadMs,
    rssLoadDeltaMB: +((rssAfterLoad - rss0) / 1048576).toFixed(1),
    rssTotalDeltaMB: +((rssTotal - rss0) / 1048576).toFixed(1),
    p50ms: +pct(lat, 0.5).toFixed(1), p95ms: +pct(lat, 0.95).toFixed(1),
    byKind: Object.fromEntries(Object.entries(kinds).map(([k, v]) => [k, stats(v)])),
    thetaHigh068FalseStayOnTopicShift: +(kinds['topic-shift'].filter((x) => x >= 0.68).length / kinds['topic-shift'].length).toFixed(3),
    thetaLow040RecallOnTopicShift: +(kinds['topic-shift'].filter((x) => x < 0.4).length / kinds['topic-shift'].length).toFixed(3),
    thetaLow040FalseBelowOnDeepDive: +(kinds['deep-dive-stay'].filter((x) => x < 0.4).length / kinds['deep-dive-stay'].length).toFixed(3)
  }
  console.log(JSON.stringify(summary, null, 2))
}

await runOne('paraphrase-multilingual-MiniLM-L12-v2', '')
if (process.argv.includes('--e5')) await runOne('multilingual-e5-small', 'query: ')
