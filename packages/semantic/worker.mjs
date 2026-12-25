/**
 * 语义扩展推理 worker：单线程 WASM ONNX 推理 + 官方纯 JS tokenizer。
 * 模型只在 worker 内加载一次；主线程通过 postMessage 收发，绝不阻塞宿主事件循环。
 */
import { parentPort, workerData } from 'node:worker_threads'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const MAX_LEN = 128

async function initSession() {
  const require = createRequire(import.meta.url)
  const distDir = path.dirname(require.resolve('onnxruntime-web/wasm'))
  const ort = await import(pathToFileURL(path.join(distDir, 'ort.wasm.min.mjs')).href)
  ort.env.wasm.numThreads = 1
  ort.env.logLevel = 'error'
  // wasmPaths 必须是 file:// URL（Node ESM 加载器只认 scheme URL），尾部带斜杠。
  ort.env.wasm.wasmPaths = pathToFileURL(distDir + path.sep).href

  const { Tokenizer } = await import('@huggingface/tokenizers')
  const tokJson = JSON.parse(fs.readFileSync(workerData.tokenizerPath, 'utf8'))
  const tokCfg = JSON.parse(fs.readFileSync(workerData.tokenizerConfigPath, 'utf8'))
  const tokenizer = new Tokenizer(tokJson, tokCfg)

  const modelBytes = new Uint8Array(fs.readFileSync(workerData.modelPath))
  const session = await ort.InferenceSession.create(modelBytes, {
    executionProviders: ['wasm'],
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
    graphOptimizationLevel: 'all'
  })
  const hasTokenType = session.inputNames.includes('token_type_ids')

  async function embedOne(text) {
    const enc = tokenizer.encode(text)
    const idsNum = enc.ids.slice(0, MAX_LEN)
    const maskNum = enc.attention_mask.slice(0, MAX_LEN)
    if (idsNum.length === MAX_LEN) idsNum[MAX_LEN - 1] = 2 // </s>
    const len = idsNum.length
    if (len === 0) return null
    const ids64 = new BigInt64Array(len)
    const mask64 = new BigInt64Array(len)
    const tt64 = new BigInt64Array(len)
    for (let i = 0; i < len; i += 1) {
      ids64[i] = BigInt(idsNum[i])
      mask64[i] = BigInt(maskNum[i])
    }
    const feed = {
      input_ids: new ort.Tensor('int64', ids64, [1, len]),
      attention_mask: new ort.Tensor('int64', mask64, [1, len])
    }
    if (hasTokenType) feed.token_type_ids = new ort.Tensor('int64', tt64, [1, len])
    const out = await session.run(feed)
    const hidden = out.last_hidden_state || out[session.outputNames[0]]
    const dims = hidden.dims
    const H = dims[dims.length - 1]
    const L = dims[dims.length - 2]
    const acc = new Float32Array(H)
    let count = 0
    for (let i = 0; i < L; i += 1) {
      const w = Number(maskNum[i] ?? 1)
      if (!w) continue
      count += w
      for (let j = 0; j < H; j += 1) acc[j] += hidden.data[i * H + j] * w
    }
    let norm = 0
    for (let j = 0; j < H; j += 1) { acc[j] /= count || 1; norm += acc[j] * acc[j] }
    norm = Math.sqrt(norm) || 1
    for (let j = 0; j < H; j += 1) acc[j] /= norm
    return Array.from(acc)
  }
  return embedOne
}

const readyPromise = initSession()

// worker 内串行执行，保证并发消息不会在 ONNX session 上交错
let chain = Promise.resolve()

parentPort.on('message', (msg) => {
  if (!msg || typeof msg.id !== 'number') return
  const run = chain.then(async () => {
    try {
      const embedOne = await readyPromise
      const texts = Array.isArray(msg.texts) ? msg.texts : []
      const vectors = []
      for (const t of texts) vectors.push(await embedOne(String(t ?? '')))
      parentPort.postMessage({ id: msg.id, ok: true, vectors })
    } catch {
      parentPort.postMessage({ id: msg.id, ok: false })
    }
  })
  chain = run.catch(() => {})
})

readyPromise.then(
  () => { parentPort.postMessage({ type: 'ready' }) },
  (error) => { parentPort.postMessage({ type: 'fatal', message: String(error?.message ?? error) }) }
)
