import { readAggregate } from '../lib/panel.js'
import { writeFileSync, renameSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const d = mkdtempSync(join(tmpdir(), 'rot2-'))
const A = join(d, 'a.log'), B = join(d, 'b.log')
writeFileSync(A, 'x'.repeat(200))
readAggregate(A)
renameSync(A, A + '.1')                       // 真轮转
writeFileSync(A, 'y'.repeat(20))
const r2 = readAggregate(A)
console.log('A 轮转后 rotation.count =', r2.log.rotation?.count)
writeFileSync(B, '2026-12-16T00:00:00.000Z inject session=s turn=1 step=1 inj=1 signals=C kind=inject\n')
const r3 = readAggregate(B)
console.log('切到全新文件 B：rotation =', JSON.stringify(r3.log.rotation))
renameSync(B, B + '.1'); writeFileSync(B, 'z'.repeat(20))
const r4 = readAggregate(B)
console.log('B 自己轮转一次后 rotation.count =', r4.log.rotation?.count, '← 应为 1')
rmSync(d, { recursive: true, force: true })
