// 报告自检：抽出报告里全部 `file:line` 引用，逐条验证行号存在且非空。
import { readFileSync } from 'node:fs'
import { chdir } from 'node:process'
chdir('..')
const md = readFileSync('CODE-REVIEW-2026-12-16.md', 'utf8')
const re = /(lib\/[\w.-]+\.js|web\/index\.html|test\/[\w.-]+\.mjs|scripts\/[\w.-]+\.mjs):(\d+)(?:-(\d+))?/g
const seen = new Map()
let m
while ((m = re.exec(md))) {
  const key = `${m[1]}:${m[2]}`
  if (!seen.has(key)) seen.set(key, m[3] ? Number(m[3]) : Number(m[2]))
}
let bad = 0, empty = 0
for (const [key, endLn] of seen) {
  const [f, ln] = key.split(':')
  let src
  try { src = readFileSync(f, 'utf8').split('\n') } catch { console.log(`✗ 文件不存在: ${f}`); bad++; continue }
  const n = Number(ln)
  if (n > src.length) { console.log(`✗ ${key} 超出文件长度 ${src.length}`); bad++; continue }
  const line = src[n - 1] ?? ''
  if (line.trim() === '') { empty++; console.log(`· ${key} 是空行/注释边界: "${line}"`) }
}
console.log(`引用总数 ${seen.size}｜越界 ${bad}｜空行 ${empty}`)
// 残留旧结论检查
const stale = ['31 条 abort 里只有 1 次', '阈值反着', '§4.2 死字段与未消费']
let s2 = 0
for (const s of stale) if (md.includes(s)) { console.log(`✗ 残留旧结论: "${s}"`); s2++ }
console.log(s2 === 0 ? '✓ 无残留旧结论' : '')
process.exit(bad || s2 ? 1 : 0)
