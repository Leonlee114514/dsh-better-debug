#!/usr/bin/env node
/**
 * 显式模型安装器（不做静默 postinstall，不污染 npm install 默认体验）。
 *
 * 规则：
 *  - 下载先写 `<name>.part-<pid>` 临时文件，边下边算 SHA-256；
 *  - 大小与 SHA-256 全部核对通过后才 rename 原子落盘，任何失败删除临时文件；
 *  - 目标文件已存在且大小/SHA-256 匹配则直接跳过（幂等，可重复运行）；
 *  - 支持主源 ModelScope、备源 hf-mirror 自动切换，以及 `--from-dir` 本地离线拷贝（同样强校验哈希）。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import { MODEL_MANIFEST, DEFAULT_MODEL_ID } from '../model-manifest.mjs'

const SOURCES = {
  modelscope: (repo, remote) =>
    `https://www.modelscope.cn/api/v1/models/${repo}/repo?Revision=master&FilePath=${encodeURIComponent(remote)}`,
  'hf-mirror': (repo, remote) =>
    `https://hf-mirror.com/${repo}/resolve/main/${remote.split('/').map(encodeURIComponent).join('/')}`
}

export function sha256OfBuffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

export function isFileVerified(filePath, spec) {
  if (!fs.existsSync(filePath)) return false
  const st = fs.statSync(filePath)
  if (st.size !== spec.size) return false
  return sha256OfBuffer(fs.readFileSync(filePath)) === spec.sha256
}

function atomicWriteVerified(buf, dest, spec) {
  if (buf.length !== spec.size || sha256OfBuffer(buf) !== spec.sha256) {
    throw new Error(`SHA-256/size 校验失败：${path.basename(dest)}（大小 ${buf.length} != ${spec.size} 或哈希不符）`)
  }
  const tmp = `${dest}.part-${process.pid}`
  try {
    fs.writeFileSync(tmp, buf)
    fs.renameSync(tmp, dest)
  } finally {
    if (fs.existsSync(tmp)) {
      try { fs.unlinkSync(tmp) } catch {}
    }
  }
}

async function downloadToVerifiedFile(url, dest, spec, timeoutMs) {
  if (isFileVerified(dest, spec)) return 'cached'
  const tmp = `${dest}.part-${process.pid}`
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: ac.signal, redirect: 'follow' })
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url}`)
    const hash = crypto.createHash('sha256')
    let bytes = 0
    const out = fs.createWriteStream(tmp)
    const src = Readable.fromWeb(res.body)
    src.on('data', (chunk) => { hash.update(chunk); bytes += chunk.length })
    await pipeline(src, out)
    if (bytes !== spec.size) throw new Error(`下载字节数 ${bytes} 与预期 ${spec.size} 不符：${url}`)
    if (hash.digest('hex') !== spec.sha256) throw new Error(`SHA-256 不符：${url}`)
    fs.renameSync(tmp, dest)
    return 'downloaded'
  } catch (error) {
    throw new Error(`${error?.name === 'AbortError' ? `超时（${timeoutMs}ms）` : String(error?.message ?? error)}`)
  } finally {
    clearTimeout(timer)
    if (fs.existsSync(tmp)) {
      try { fs.unlinkSync(tmp) } catch {}
    }
  }
}

/**
 * 安装模型到 outDir（默认模型目录）。
 * @param {{ outDir?: string, extDir?: string, source?: string, fromDir?: string, timeoutMs?: number, log?: (s:string)=>void }} opts
 */
export async function installModel(opts = {}) {
  const outDir = opts.outDir || path.join(opts.extDir || defaultExtDir(), 'models', DEFAULT_MODEL_ID)
  fs.mkdirSync(outDir, { recursive: true })
  const log = typeof opts.log === 'function' ? opts.log : (s) => console.log(s)
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 300_000
  const results = []

  for (const spec of MODEL_MANIFEST.files) {
    const dest = path.join(outDir, spec.name)
    if (isFileVerified(dest, spec)) {
      results.push({ name: spec.name, status: 'cached' })
      continue
    }
    if (opts.fromDir) {
      const srcFile = path.join(opts.fromDir, spec.name)
      const buf = fs.readFileSync(srcFile)
      atomicWriteVerified(buf, dest, spec)
      results.push({ name: spec.name, status: 'copied' })
      log(`已拷贝并校验 ${spec.name}`)
      continue
    }
    const order = opts.source && opts.source !== 'auto'
      ? [opts.source, ...Object.keys(SOURCES).filter((k) => k !== opts.source)]
      : ['modelscope', 'hf-mirror']
    let lastErr = null
    let done = false
    for (const key of order) {
      const build = SOURCES[key]
      if (!build) throw new Error(`未知模型源 ${key}（可选：${Object.keys(SOURCES).join(' / ')}）`)
      try {
        const url = build(MODEL_MANIFEST.repo, spec.remote)
        const status = await downloadToVerifiedFile(url, dest, spec, timeoutMs)
        results.push({ name: spec.name, status })
        log(`已从 ${key} 获取并校验 ${spec.name}（${(spec.size / 1048576).toFixed(1)} MB）`)
        done = true
        break
      } catch (error) {
        lastErr = error
        log(`源 ${key} 拉取 ${spec.name} 失败（${error.message}），尝试下一源…`)
      }
    }
    if (!done) throw lastErr || new Error(`无法安装 ${spec.name}`)
  }
  return { outDir, results }
}

export function defaultExtDir() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : path.join(os.homedir(), '.dsh')
  return path.join(home, 'better-debug-semantic')
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--out') out.outDir = argv[++i]
    else if (a === '--ext-dir') out.extDir = argv[++i]
    else if (a === '--source') out.source = argv[++i]
    else if (a === '--from-dir') out.fromDir = argv[++i]
    else if (a === '--timeout') out.timeoutMs = Number(argv[++i])
    else throw new Error(`未知参数 ${a}`)
  }
  return out
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  installModel(parseArgs(process.argv.slice(2))).then(
    (r) => console.log(`模型目录就绪：${r.outDir}`),
    (err) => { console.error(`模型安装失败：${err.message}`); process.exitCode = 1 }
  )
}
