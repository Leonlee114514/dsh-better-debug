#!/usr/bin/env node
/**
 * 本地安装器：把扩展运行文件与运行时依赖落到约定扩展目录（默认 <DSH_HOME>/better-debug-semantic），
 * 并下载/复用钉死模型。主包可设 semanticEnabled=true（可选 semanticDir 指向自定义目录），
 * 或直接在本包观测面板点「语义观测」按钮运行时开启（默认关、只读观测、不改判据）。
 *
 * 用法（在 packages/semantic 目录或全局安装后的 bin 下执行）：
 *   node scripts/install-local.mjs [--target <extDir>] [--skip-npm] [--skip-model] [--from-dir <模型离线目录>]
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { installModel, defaultExtDir } from './install-model.mjs'
import { RUNTIME_DEPS } from '../model-manifest.mjs'

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const RUNTIME_FILES = ['adapter.mjs', 'worker.mjs', 'model-manifest.mjs']

export async function installLocal(opts = {}) {
  const target = path.resolve(opts.target || defaultExtDir())
  fs.mkdirSync(target, { recursive: true })
  for (const f of RUNTIME_FILES) {
    fs.copyFileSync(path.join(PKG_DIR, f), path.join(target, f))
  }

  const pkgFile = path.join(target, 'package.json')
  let pkg = {}
  if (fs.existsSync(pkgFile)) {
    try { pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8')) } catch { pkg = {} }
  }
  pkg.name = pkg.name || 'better-debug-semantic-runtime'
  pkg.private = true
  pkg.type = 'module'
  pkg.dependencies = { ...(pkg.dependencies || {}), ...RUNTIME_DEPS }
  fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

  if (!opts.skipNpm) {
    // 优先用当前 node 直接执行 npm-cli.js：避开 Windows .cmd 必须 shell:true 的限制与告警。
    const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    const isWin = process.platform === 'win32'
    const cmd = fs.existsSync(npmCli) ? process.execPath : (isWin ? 'npm.cmd' : 'npm')
    const args = fs.existsSync(npmCli)
      ? [npmCli, 'install', '--omit=dev', '--no-audit', '--no-fund', '--no-package-lock']
      : ['install', '--omit=dev', '--no-audit', '--no-fund', '--no-package-lock']
    const res = spawnSync(cmd, args, {
      cwd: target,
      stdio: 'inherit',
      shell: !fs.existsSync(npmCli) && isWin,
      timeout: Number.isFinite(opts.npmTimeoutMs) ? opts.npmTimeoutMs : 180_000
    })
    if (res.error || res.status !== 0) {
      throw new Error(`在 ${target} 安装运行时依赖失败（${res.error ? res.error.message : `exit ${res.status}`}）`)
    }
  }

  let model = null
  if (!opts.skipModel) {
    model = await installModel({
      extDir: target,
      fromDir: opts.fromDir,
      source: opts.source,
      timeoutMs: opts.timeoutMs,
      log: opts.log
    })
  }
  return { target, adapterPath: path.join(target, 'adapter.mjs'), model }
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--target') out.target = argv[++i]
    else if (a === '--skip-npm') out.skipNpm = true
    else if (a === '--skip-model') out.skipModel = true
    else if (a === '--from-dir') out.fromDir = argv[++i]
    else if (a === '--source') out.source = argv[++i]
    else throw new Error(`未知参数 ${a}`)
  }
  return out
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  installLocal(parseArgs(process.argv.slice(2))).then(
    (r) => {
      console.log(`扩展已安装到：${r.target}`)
      console.log(`主包插件配置：{ "semanticEnabled": true${r.target.endsWith('better-debug-semantic') ? '' : `, "semanticDir": ${JSON.stringify(r.target)}`} }`)
    },
    (err) => { console.error(`本地扩展安装失败：${err.message}`); process.exitCode = 1 }
  )
}
