/**
 * dsh-better-debug-semantic 适配器入口（主包唯一动态 import 的文件）。
 *
 * 契约（主包 lib/semantic.js 消费）：
 *   createSemanticEngine({ modelDir, threads, timeoutMs }) -> Promise<{ embed(texts), dispose() }>
 *
 * 实现纪律：
 *  - 模块级单 worker 单例：多次 createSemanticEngine 复用同一 worker，模型只加载一次。
 *  - 立即返回引擎句柄、后台预加载模型：模型未就绪时 embed 立即 resolve null，不阻塞主包。
 *  - 推理线程固定 1；每次请求带 timeoutMs 超时与单调 requestId，迟到结果丢弃。
 *  - worker 崩溃（非 0 退出或 error）后最多后台重连 1 次；第二次崩溃永久停用至下次进程启动。
 */
import fs from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { DEFAULT_MODEL_ID } from './model-manifest.mjs'

function resolveModelFiles(modelDir) {
  if (typeof modelDir !== 'string' || modelDir.length === 0) return null
  const candidates = [modelDir, path.join(modelDir, DEFAULT_MODEL_ID)]
  for (const dir of candidates) {
    const modelPath = path.join(dir, 'model_quantized.onnx')
    const tokenizerPath = path.join(dir, 'tokenizer.json')
    const tokenizerConfigPath = path.join(dir, 'tokenizer_config.json')
    if (fs.existsSync(modelPath) && fs.existsSync(tokenizerPath) && fs.existsSync(tokenizerConfigPath)) {
      return { modelDir: dir, modelPath, tokenizerPath, tokenizerConfigPath }
    }
  }
  return null
}

// ── 模块级 worker 单例状态（同进程多个 engine 句柄共享）────────────────────────
let sharedWorker = null
let sharedReady = false
let refCount = 0
let permanentDead = false
let crashRetries = 0
let sharedInitKey = ''
let requestSeq = 1
const pending = new Map()

function failAllPending() {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer)
    entry.resolve(null)
  }
  pending.clear()
}

function spawnWorkerOnce(files) {
  const key = `${files.modelPath}|${files.tokenizerPath}`
  const w = new Worker(new URL('./worker.mjs', import.meta.url), {
    execArgv: [],
    workerData: {
      modelPath: files.modelPath,
      tokenizerPath: files.tokenizerPath,
      tokenizerConfigPath: files.tokenizerConfigPath
    }
  })
  sharedInitKey = key
  sharedReady = false

  w.on('message', (msg) => {
    if (!msg) return
    if (msg.type === 'ready') {
      sharedReady = true
      return
    }
    if (msg.type === 'fatal') {
      // 模型加载失败：杀掉 worker 走崩溃回退路径（不允许反复重连风暴）
      try { void w.terminate() } catch {}
      return
    }
    if (typeof msg.id === 'number' && pending.has(msg.id)) {
      const entry = pending.get(msg.id)
      pending.delete(msg.id)
      clearTimeout(entry.timer)
      entry.resolve(msg.ok === true && Array.isArray(msg.vectors) ? msg.vectors : null)
    }
  })

  const onCrash = () => {
    if (sharedWorker !== w) return
    sharedWorker = null
    sharedReady = false
    failAllPending()
    if (permanentDead) return
    if (crashRetries >= 1) {
      permanentDead = true
      return
    }
    // 后台只重试 1 次；若这次又崩，上面的 onCrash 会把 permanentDead 置 true
    crashRetries += 1
    try {
      spawnWorkerOnce(files)
    } catch {
      permanentDead = true
    }
  }
  w.on('error', onCrash)
  w.on('exit', (code) => {
    if (code !== 0 || sharedWorker === w) onCrash()
  })

  sharedWorker = w
  return w
}

function ensureWorker(files) {
  const key = `${files.modelPath}|${files.tokenizerPath}`
  if (sharedWorker !== null && sharedInitKey === key) return sharedWorker
  if (sharedWorker !== null) {
    const old = sharedWorker
    sharedWorker = null
    failAllPending()
    try { void old.terminate() } catch {}
  }
  if (permanentDead) return null
  // 显式换了 modelDir 重新开新引擎时，重置一次崩溃重试预算（用户主动换模型 ≠ 崩溃风暴）
  crashRetries = 0
  try {
    return spawnWorkerOnce(files)
  } catch {
    return null
  }
}

/**
 * @param {{ modelDir: string, threads?: number, timeoutMs?: number }} options
 */
export async function createSemanticEngine(options = {}) {
  const files = resolveModelFiles(options.modelDir)
  if (!files) {
    throw new Error(`semantic model files missing under ${String(options.modelDir)}`)
  }
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs >= 50 ? Math.round(options.timeoutMs) : 1500

  refCount += 1
  ensureWorker(files)

  let closed = false
  return {
    ready() {
      return !closed && sharedReady && sharedWorker !== null && !permanentDead
    },
    async embed(texts) {
      if (closed || permanentDead) return null
      if (!Array.isArray(texts) || texts.length === 0 || texts.length > 64) return null
      if (sharedWorker === null && ensureWorker(files) === null) return null
      // 模型还在后台加载：立即未命中返回 null，绝不排队阻塞 pre-step 后的队列
      if (!sharedReady || sharedWorker === null) return null
      const w = sharedWorker
      const id = requestSeq++
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id)
            resolve(null) // 超时丢弃迟到结果
          }
        }, timeoutMs)
        pending.set(id, { resolve, timer })
        try {
          w.postMessage({ id, texts: texts.map((t) => String(t ?? '')) })
        } catch {
          clearTimeout(timer)
          pending.delete(id)
          resolve(null)
        }
      })
    },
    async dispose() {
      if (closed) return
      closed = true
      refCount = Math.max(0, refCount - 1)
      if (refCount === 0 && sharedWorker !== null) {
        const w = sharedWorker
        sharedWorker = null
        sharedReady = false
        failAllPending()
        try { await w.terminate() } catch {}
      }
      if (refCount === 0) {
        permanentDead = false
        crashRetries = 0
        sharedInitKey = ''
      }
    }
  }
}

/** 仅供扩展自测模拟 worker 崩溃（生产代码不调用）。 */
export function _debugCrashWorkerForTest() {
  if (sharedWorker === null) return false
  // terminate() 以退出码 1 结束 worker，等价非零退出崩溃，且不向任何 OS pid 发信号。
  try { void sharedWorker.terminate() } catch {}
  return true
}
