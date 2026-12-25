/**
 * 可选「语义检测增强扩展」主包侧薄封装与纯函数判据（默认全关）。
 *
 * 红线（docs/semantic-addon-design.md）：
 *  - 主包零运行时依赖、零模型权重；只在 cfg.semantic.enabled === true 时才动态 import 扩展 adapter。
 *  - 扩展只产向量（embed(texts)）；清洗、缓存、余弦、三态离散化全在这里的纯函数里。
 *  - 三态回退：未安装、未加载完、超时、异常、畸形向量一律归「无证据」（null / unknown），
 *    不抛进事件链、不阻塞 pre-step、每桥只落一次 semantic-unavailable 诊断。
 *  - 同步判据点绝不 await 推理：只读已缓存向量；未命中投后台异步编码，当前步返回 unknown。
 *  - 语义输出绝不修改 blindWrites / verifies / settled / measureArmed 或 P/O 计数。
 */

import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { SIGNAL_TEXT, metaMessageText } from './text.js'

// 阈值标定依据（Phase 0 实测 2026-12-26，paraphrase-multilingual-MiniLM-L12-v2 int8，maxLen=128，mean pooling + L2）：
//  - 44 对明显话题/方向切换：余弦 p90=0.358、次高 0.381，仅 1 条离群 0.575；thetaLow=0.40 覆盖 43/44（97.7%）。
//  - 25 对深钻同一难题：最低 0.434，thetaLow=0.40 下 0/25（0%）落入离开阈值；再要求连续 2 段，进一步防抖动翻面。
//  - stay 高置信持续重合取 thetaHigh=0.68 且要求与锚点、上一段同时 ≥0.68：明显换话题在 ≥0.68 区间 0/44 误判。
//  - quoteThreshold=0.42：把同义改写（≈0.65）与「插件提醒不用管」类元评论（≈0.17）、无关回复（≈0.25）分开；
//    仅作 cite 日志只读对照字段，不改面板 citation 口径。
export const SEM_DEFAULT_THRESHOLDS = Object.freeze({
  thetaHigh: 0.68,
  thetaLow: 0.4,
  minLowStreak: 2,
  quoteThreshold: 0.42,
  maxChars: 280
})

const CACHE_LIMIT = 512

function templateLineSet() {
  const raw = [
    ...Object.values(SIGNAL_TEXT),
    ...metaMessageText(0).split('\n'),
    '这不是「再试一次」能解决的问题了。下一步之前先写三段话（总共不超过 12 行）：',
    '1) 你已经试过的方案清单，以及它们共享的那个假设；',
    '2) 一个机制上不同的方案——换数据结构、换库、换责任层、或先造最小复现再重写，四选一，说明它为什么绕开了之前所有的墙；',
    '3) 如果写不出第 2 条，说明缺的是现场而不是尝试：列出你需要用户补充的一份具体产物（日志 / 最小复现 / 环境信息）。',
    '自上次测量以来已经变更了 {n} 处，中间没有跑过任何验证。',
    '完整五条：skill `stuck-gate`。',
    '恢复条件：拿到一条新的测量结果或一条外部事实后，继续动手即可。'
  ]
  const set = new Set()
  for (const line of raw) {
    const key = normalizeFrameLine(line)
    if (key.length >= 6) set.add(key)
  }
  return set
}

function normalizeFrameLine(line) {
  return String(line ?? '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()
}

let cachedTemplateKeys = null
function frameKeys(extraFrameLines) {
  if (cachedTemplateKeys === null) cachedTemplateKeys = templateLineSet()
  if (!Array.isArray(extraFrameLines) || extraFrameLines.length === 0) return cachedTemplateKeys
  const out = new Set(cachedTemplateKeys)
  for (const line of extraFrameLines) {
    const k = normalizeFrameLine(line)
    if (k.length >= 6) out.add(k)
  }
  return out
}

/** 剔除模板复述行、better-debug 框架行与空行/分隔线；返回清洗后的多行文本。 */
export function cleanPlanReasoning(text, extraFrameLines = []) {
  const keys = frameKeys(extraFrameLines)
  const kept = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const t = line.trim()
    if (t.length === 0) continue
    if (t.includes('[better-debug]')) continue
    if (/^(?:[-*_]{3,}|#+\s*[-*_]*)$/.test(t)) continue
    const norm = normalizeFrameLine(t)
    if (norm.length === 0) continue
    if (norm.length >= 6 && keys.has(norm)) continue
    // 模板里带 {n} 占位符的行：模型复述时把数字换掉，去数字后再比对一次模板骨架
    if (norm.replace(/\d+/g, '').length >= 8) {
      let isFrame = false
      for (const k of keys) if (k.replace(/\d+/g, '') === norm.replace(/\d+/g, '')) { isFrame = true; break }
      if (isFrame) continue
    }
    kept.push(t)
  }
  return kept.join('\n')
}

/** 取清洗后尾部 1–2 句作为「当前打算句」，避免前部背景铺垫主导向量方向。 */
export function planSnippetOf(reasoning, extraFrameLines = [], maxChars = SEM_DEFAULT_THRESHOLDS.maxChars) {
  const cleaned = cleanPlanReasoning(reasoning, extraFrameLines)
  if (cleaned.length === 0) return ''
  const parts = cleaned
    .split(/(?<=[。！？!?])\s*|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 6)
  const tail = parts.slice(-2).join(' ')
  const limit = Number.isFinite(maxChars) && maxChars >= 40 ? Math.floor(maxChars) : SEM_DEFAULT_THRESHOLDS.maxChars
  return tail.length > limit ? tail.slice(tail.length - limit) : tail
}

export function l2Normalize(vec) {
  if (!Array.isArray(vec) && !(vec instanceof Float32Array)) return null
  if (vec.length === 0) return null
  let sum = 0
  for (let i = 0; i < vec.length; i += 1) {
    const v = Number(vec[i])
    if (!Number.isFinite(v)) return null
    sum += v * v
  }
  if (!(sum > 0)) return null
  const inv = 1 / Math.sqrt(sum)
  const out = new Float32Array(vec.length)
  for (let i = 0; i < vec.length; i += 1) out[i] = Number(vec[i]) * inv
  return out
}

export function cosineSim(a, b) {
  if ((!Array.isArray(a) && !(a instanceof Float32Array)) || (!Array.isArray(b) && !(b instanceof Float32Array))) return null
  if (a.length === 0 || a.length !== b.length) return null
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]), y = Number(b[i])
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    dot += x * y; na += x * x; nb += y * y
  }
  if (!(na > 0) || !(nb > 0)) return null
  return dot / Math.sqrt(na * nb)
}

export function meanUnitVector(vecs) {
  if (!Array.isArray(vecs) || vecs.length === 0) return null
  const first = vecs[0]
  if (!Array.isArray(first) && !(first instanceof Float32Array)) return null
  const dim = first.length
  if (dim === 0) return null
  const acc = new Float32Array(dim)
  for (const v of vecs) {
    if ((!Array.isArray(v) && !(v instanceof Float32Array)) || v.length !== dim) return null
    for (let i = 0; i < dim; i += 1) {
      const x = Number(v[i])
      if (!Number.isFinite(x)) return null
      acc[i] += x
    }
  }
  return l2Normalize(Array.from(acc))
}

export function hashText(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 32)
}

/**
 * 由最近若干打算句的 hash 列表（旧→新）计算三态（纯函数，只读 getVec，不写外部状态）。
 * 锚点取序列前 2 段的均值质心（代表本轮候选回路开始时的方案方向）；
 * shift 要求尾部连续 minLowStreak 段相对锚点低于 thetaLow；stay 要求当前段与锚点、上一段均 ≥thetaHigh。
 */
export function evalSemanticTrack(hashes, getVec, opts = SEM_DEFAULT_THRESHOLDS) {
  const thetaHigh = Number.isFinite(opts?.thetaHigh) ? opts.thetaHigh : SEM_DEFAULT_THRESHOLDS.thetaHigh
  const thetaLow = Number.isFinite(opts?.thetaLow) ? opts.thetaLow : SEM_DEFAULT_THRESHOLDS.thetaLow
  const minLow = Number.isInteger(opts?.minLowStreak) && opts.minLowStreak >= 1 ? opts.minLowStreak : SEM_DEFAULT_THRESHOLDS.minLowStreak
  const unknown = { state: 'unknown', simAnchor: null, simPrev: null, lowStreak: 0 }
  if (!Array.isArray(hashes) || hashes.length < 2 || typeof getVec !== 'function') return unknown
  // 锚点固定取前 2 段质心：回路开始时的前两段打算代表初始方向，后续转向段不应反过来稀释锚点。
  const anchorCentroid = meanUnitVector([getVec(hashes[0]), getVec(hashes[1])])
  if (anchorCentroid === null) return unknown
  const cur = getVec(hashes[hashes.length - 1])
  const prev = getVec(hashes[hashes.length - 2])
  if (cur == null || prev == null) return unknown
  const simAnchor = cosineSim(cur, anchorCentroid)
  const simPrev = cosineSim(cur, prev)
  if (simAnchor === null || simPrev === null) return unknown
  let lowStreak = 0
  for (let i = hashes.length - 1; i >= 0; i -= 1) {
    const v = getVec(hashes[i])
    const sim = v == null ? null : cosineSim(v, anchorCentroid)
    if (sim === null || sim >= thetaLow) break
    lowStreak += 1
  }
  if (lowStreak >= minLow) return { state: 'shift', simAnchor, simPrev, lowStreak }
  if (simAnchor >= thetaHigh && simPrev >= thetaHigh) return { state: 'stay', simAnchor, simPrev, lowStreak }
  return { state: 'unknown', simAnchor, simPrev, lowStreak }
}

/** 权限物理隔离：不接收会话状态 s，只回离散建议。 */
export function semanticRoundAdvice({ tri, mechFailRounds, smallChange } = {}) {
  return {
    skipRound: tri === 'shift',
    suggestCandidate: tri === 'stay' && Number(mechFailRounds) >= 3 && smallChange === true
  }
}

export function semanticQuoteVerdict(injectionVec, saidVec, opts = SEM_DEFAULT_THRESHOLDS) {
  const sim = cosineSim(injectionVec, saidVec)
  if (sim === null || !Number.isFinite(sim)) return { semQuoted: 'unknown', semScore: '-' }
  const th = Number.isFinite(opts?.quoteThreshold) ? opts.quoteThreshold : SEM_DEFAULT_THRESHOLDS.quoteThreshold
  return { semQuoted: sim >= th ? 'yes' : 'no', semScore: sim.toFixed(3) }
}

/** 解析扩展入口 adapter.mjs 的绝对路径（纯路径计算，不做 IO；正斜杠统一，pathToFileURL 直接可用）。 */
export function resolveSemanticEntry(semanticCfg, env = process.env) {
  const dir = typeof semanticCfg?.dir === 'string' ? semanticCfg.dir.trim().replace(/\\/g, '/') : ''
  if (dir.length > 0) {
    const p = dir.endsWith('.mjs') ? dir : `${dir.replace(/\/+$/, '')}/adapter.mjs`
    // 同时认 C:/ 与 / 两种绝对形式（跨平台测试 shim 下 path.resolve 不识别另一种方言）
    return /^(?:[A-Za-z]:\/|\/)/.test(p) ? p : path.resolve(p).replace(/\\/g, '/')
  }
  const homeRaw = env && typeof env.DSH_HOME === 'string' && env.DSH_HOME.length > 0 ? env.DSH_HOME : path.join(os.homedir(), '.dsh')
  const home = homeRaw.replace(/\\/g, '/').replace(/\/+$/, '')
  return `${home}/better-debug-semantic/adapter.mjs`
}

function withTimeout(promise, ms, onTimeout) {
  let timer
  let expired = false
  const timeoutP = new Promise((resolve) => {
    timer = setTimeout(() => { expired = true; onTimeout?.(); resolve(null) }, ms)
  })
  return Promise.race([
    Promise.resolve(promise).then((v) => (expired ? null : v), () => null),
    timeoutP
  ]).finally(() => clearTimeout(timer))
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// 扩展可选实现 ready() 报告模型是否加载完成。未就绪时桥接在后台串行队列里短暂轮询等待，
// 避免模型冷加载那几秒里提交的文本拿到「未就绪 null」而被永久丢弃缓存（主线程绝不等待）。
async function waitEngineReady(eng, maxWaitMs, isAborted) {
  if (!eng || typeof eng.ready !== 'function') return true
  const deadline = Date.now() + maxWaitMs
  while (Date.now() < deadline) {
    if (isAborted()) return false
    let ok = false
    try { ok = eng.ready() === true } catch { return false }
    if (ok) return true
    await sleepMs(200)
  }
  return false
}

function isPlainVectorArray(vecs, count) {
  if (!Array.isArray(vecs) || vecs.length !== count || count === 0) return false
  const dim = Array.isArray(vecs[0]) ? vecs[0].length : 0
  if (dim === 0) return false
  for (const v of vecs) {
    if (!Array.isArray(v) && !(v instanceof Float32Array)) return false
    if (v.length !== dim) return false
    for (let i = 0; i < dim; i += 1) if (!Number.isFinite(Number(v[i]))) return false
  }
  return true
}

/**
 * 主包侧语义桥：串行后台队列 + 超时 + L2 归一化向量缓存（上限 512，插入序淘汰）。
 * deps.importModule / deps.fsStatSync 仅供测试注入；生产走真实动态 import 与文件检查。
 */
export function createSemanticBridge({ semanticCfg, onDiag, deps = {} } = {}) {
  const enabled = semanticCfg?.enabled === true
  const timeoutMs = Number.isFinite(semanticCfg?.timeoutMs) ? Math.max(100, Math.round(semanticCfg.timeoutMs)) : 1500
  const entryPath = resolveSemanticEntry(semanticCfg)
  const importModule = deps.importModule || ((url) => import(url))
  const reportDiag = typeof onDiag === 'function' ? onDiag : () => {}

  const cache = new Map()
  const inFlight = new Set()
  let enginePromise = null
  let unavailable = false
  let diagSent = false
  let queue = Promise.resolve()
  let disposed = false

  function markUnavailable(code) {
    unavailable = true
    if (!diagSent) {
      diagSent = true
      try { reportDiag(code) } catch {}
    }
  }

  function remember(hash, vec) {
    if (cache.has(hash)) cache.delete(hash)
    cache.set(hash, vec)
    while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value)
  }

  function ensureEngine() {
    if (!enabled || unavailable || disposed) return Promise.resolve(null)
    if (enginePromise !== null) return enginePromise
    enginePromise = (async () => {
      try {
        const mod = await importModule(pathToFileURL(entryPath).href)
        if (!mod || typeof mod.createSemanticEngine !== 'function') {
          markUnavailable('bad-adapter')
          return null
        }
        const eng = await withTimeout(
          Promise.resolve().then(() => mod.createSemanticEngine({
            modelDir: path.join(path.dirname(entryPath), 'models'),
            threads: 1,
            timeoutMs
          })),
          Math.max(timeoutMs, 5000)
        )
        if (eng === null || !eng || typeof eng.embed !== 'function') {
          markUnavailable('init-failed')
          return null
        }
        return eng
      } catch (error) {
        markUnavailable(error?.code === 'ERR_MODULE_NOT_FOUND' ? 'entry-missing' : 'load-failed')
        return null
      }
    })()
    return enginePromise
  }

  function runBatch(items) {
    const runP = queue.then(async () => {
      try {
        const eng = await ensureEngine()
        if (!eng || unavailable || disposed) return null
        const readyOk = await waitEngineReady(eng, 20_000, () => disposed || unavailable)
        if (!readyOk) return null
        const out = await withTimeout(Promise.resolve().then(() => eng.embed(items.map((x) => x.text))), timeoutMs)
        if (out === null || !isPlainVectorArray(out, items.length)) return null
        const normVecs = []
        for (let i = 0; i < items.length; i += 1) {
          const vec = l2Normalize(out[i])
          if (vec === null) return null
          normVecs.push(vec)
        }
        for (let i = 0; i < items.length; i += 1) remember(items[i].h, normVecs[i])
        return normVecs
      } catch {
        // 单次推理异常静默回退 null；只有引擎加载阶段错误会把桥标成不可用
        return null
      } finally {
        for (const item of items) inFlight.delete(item.h)
      }
    }).catch(() => null)
    queue = runP.then(() => {}, () => {})
    return runP
  }

  const bridge = {
    start() {
      if (!enabled || disposed) return
      void ensureEngine()
    },
    submitTexts(texts) {
      if (!enabled || disposed || unavailable || !Array.isArray(texts)) return
      const items = []
      for (const t of texts) {
        const text = String(t ?? '').trim()
        if (text.length === 0) continue
        const h = hashText(text)
        if (cache.has(h) || inFlight.has(h)) continue
        inFlight.add(h)
        items.push({ h, text })
      }
      if (items.length > 0) void runBatch(items)
    },
    async embedAsync(texts) {
      if (!enabled || disposed || unavailable || !Array.isArray(texts) || texts.length === 0) return null
      const items = []
      for (const t of texts) {
        const text = String(t ?? '').trim()
        if (text.length === 0) return null
        const h = hashText(text)
        items.push({ h, text })
      }
      // 已在缓存中的直接取缓存向量；缺的才排进串行队列编码
      const missing = []
      for (const it of items) {
        if (cache.has(it.h)) continue
        if (!inFlight.has(it.h)) {
          inFlight.add(it.h)
          missing.push(it)
        }
      }
      if (missing.length > 0) {
        const done = await runBatch(missing)
        if (done === null && missing.some((it) => !cache.has(it.h))) return null
      }
      return items.map((it) => bridge.vecByHash(it.h))
    },
    async quoteAsync(injectionText, saidText, opts) {
      const vecs = await bridge.embedAsync([injectionText, saidText])
      if (!Array.isArray(vecs) || vecs.length !== 2) return semanticQuoteVerdict(null, null, opts)
      return semanticQuoteVerdict(vecs[0], vecs[1], opts)
    },
    vecByText(text) {
      if (!enabled || unavailable) return null
      return cache.get(hashText(String(text ?? '').trim())) ?? null
    },
    vecByHash(hash) {
      if (!enabled || unavailable || typeof hash !== 'string') return null
      return cache.get(hash) ?? null
    },
    trackFor(hashes, opts) {
      if (!enabled || unavailable) return { state: 'unknown', simAnchor: null, simPrev: null, lowStreak: 0 }
      return evalSemanticTrack(hashes, (h) => bridge.vecByHash(h), opts)
    },
    quoteFor(injectionText, saidText, opts) {
      return semanticQuoteVerdict(bridge.vecByText(injectionText), bridge.vecByText(saidText), opts)
    },
    async whenIdle() {
      await enginePromise?.catch(() => {})
      await queue.catch(() => {})
    },
    async dispose() {
      disposed = true
      await queue.catch(() => {})
      if (enginePromise) {
        const eng = await enginePromise.catch(() => null)
        if (eng && typeof eng.dispose === 'function') {
          try { await eng.dispose() } catch {}
        }
      }
      cache.clear()
    }
  }
  return bridge
}
