#!/usr/bin/env node
/** npm bin 入口（独立放在 bin/ 下，避免发布清单规范化剥离 bin）。 */
import { installLocal } from '../scripts/install-local.mjs'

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

try {
  const r = await installLocal(parseArgs(process.argv.slice(2)))
  console.log(`扩展已安装到：${r.target}`)
  console.log('打开方式：better-debug 面板右上角「语义观测」按钮（默认关），或配置 { "semanticEnabled": true } 并重载宿主。')
} catch (err) {
  console.error(`本地扩展安装失败：${err.message}`)
  process.exitCode = 1
}
