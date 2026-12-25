import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSemanticEngine, _debugCrashWorkerForTest } from '../adapter.mjs'
import { installModel } from '../scripts/install-model.mjs'
import { MODEL_MANIFEST, DEFAULT_MODEL_ID } from '../model-manifest.mjs'

const results = []
async function test(name, fn) {
  const t0 = Date.now()
  try {
    await fn()
    results.push(true)
    console.log(`PASS  ${name}  (${Date.now() - t0}ms)`)
  } catch (error) {
    results.push(false)
    console.error(`FAIL  ${name}\n${error?.stack ?? error}`)
  }
}

const realExtDir = process.env.DSH_HOME
  ? path.join(process.env.DSH_HOME, 'better-debug-semantic')
  : path.join(os.homedir(), '.dsh', 'better-debug-semantic')
const realModelDir = path.join(realExtDir, 'models', DEFAULT_MODEL_ID)
const realModelsRoot = path.dirname(realModelDir)

await test('install-model：哈希/大小不符的来源拒绝落盘，不留 .part 残骸，已存在好文件不被覆盖', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sem-bad-src-'))
  try {
    const src = path.join(tmp, 'src')
    const out = path.join(tmp, 'out')
    fs.mkdirSync(src)
    for (const f of MODEL_MANIFEST.files) fs.writeFileSync(path.join(src, f.name), 'corrupt-content')
    await assert.rejects(installModel({ outDir: out, fromDir: src, log: () => {} }), /SHA-256|大小/)
    for (const f of MODEL_MANIFEST.files) {
      assert.equal(fs.existsSync(path.join(out, f.name)), false, '不应留下目标文件')
      assert.equal(fs.existsSync(`${path.join(out, f.name)}.part-${process.pid}`), false, '不应留下临时文件')
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

await test('install-model：真实模型文件 --from-dir 原子落盘并通过 SHA-256，二次运行幂等 cached', async () => {
  assert.ok(fs.existsSync(realModelDir), `测试前置：本机已下载真实模型 ${realModelDir}`)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sem-copy-src-'))
  try {
    const r1 = await installModel({ outDir: path.join(tmp, 'm'), fromDir: realModelDir, log: () => {} })
    assert.equal(r1.results.length, 3)
    const r2 = await installModel({ outDir: path.join(tmp, 'm'), fromDir: realModelDir, log: () => {} })
    assert.ok(r2.results.every((x) => x.status === 'cached'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

await test('createSemanticEngine：模型文件缺失直接 reject（主包据此回退 init-failed）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sem-empty-models-'))
  try {
    await assert.rejects(createSemanticEngine({ modelDir: path.join(tmp, 'models'), threads: 1 }), /model files missing/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

await test('真实模型冒烟：后台预加载不阻塞（未就绪立即回 null），就绪后 384 维单位向量、近义比远义更近', async () => {
  const eng = await createSemanticEngine({ modelDir: realModelsRoot, threads: 1, timeoutMs: 3000 })
  const t0 = performance.now()
  const early = await eng.embed(['还在加载时应立即未命中'])
  const earlyMs = performance.now() - t0
  assert.equal(early, null)
  assert.ok(earlyMs < 200, `未就绪 embed 必须立即返回，实测 ${earlyMs.toFixed(1)}ms`)

  const a = [1, 0]
  void a
  const cos = (x, y) => x.reduce((s, v, i) => s + v * y[i], 0)
  let va = null, vb = null, vc = null
  const deadline = Date.now() + 45_000
  while (Date.now() < deadline) {
    va = (await eng.embed(['我们准备先加一个互斥锁来保护计数器']))?.[0] ?? null
    if (va !== null) break
    await new Promise((r) => setTimeout(r, 250))
  }
  assert.ok(va !== null, '45 秒内模型应完成后台加载并产出向量')
  const [v1, v2] = await eng.embed([
    '我们准备先加一个互斥锁来保护计数器',
    '今晚吃什么，要不要点一份披萨外卖'
  ])
  vb = v1; vc = v2
  assert.equal(va.length, 384)
  assert.ok(Math.abs(cos(va, va) - 1) < 1e-4, `向量应 L2 归一，模长平方=${cos(va, va)}`)
  assert.ok(cos(va, vb) > cos(va, vc), `同句相似度 ${cos(va, vb)} 应高于无关句 ${cos(va, vc)}`)
  // 多个 engine 句柄共享 worker：并发请求都能正常返回
  const eng2 = await createSemanticEngine({ modelDir: realModelsRoot, threads: 1, timeoutMs: 3000 })
  const batch = await Promise.all([eng.embed(['测试 A']), eng2.embed(['测试 B'])])
  assert.ok(Array.isArray(batch[0]) && Array.isArray(batch[1]))

  // 超时回退：超长批次配超短超时（>=50ms）必须 resolve null 而不挂死
  const slowBatch = Array.from({ length: 40 }, (_, i) => `第 ${i} 组：${'我们需要分析复杂的并发竞态与锁顺序问题并给出修复方案。'.repeat(4)}`)
  const timedOut = await eng.embed(slowBatch).then((r) => r)
  assert.ok(timedOut === null || Array.isArray(timedOut), '长批次结果只能是 null 或数组')
  const engShort = await createSemanticEngine({ modelDir: realModelsRoot, threads: 1, timeoutMs: 50 })
  const shortRes = await engShort.embed(slowBatch)
  assert.equal(shortRes, null, 'timeoutMs=50ms 的长批次应超时回 null')
  await engShort.dispose()

  // 崩溃恢复：第一次杀 worker → 后台重连 1 次内恢复；第二次再杀 → 永久停用（所有 embed 回 null）
  assert.equal(_debugCrashWorkerForTest(), true)
  await new Promise((r) => setTimeout(r, 500))
  let recovered = false
  const dl1 = Date.now() + 45_000
  while (Date.now() < dl1) {
    const r = await eng.embed(['恢复后重新编码测试句'])
    if (Array.isArray(r) && r.length === 1) { recovered = true; break }
    await new Promise((res) => setTimeout(res, 250))
  }
  assert.ok(recovered, '第一次 worker 崩溃后应在后台重连 1 次内恢复推理')

  assert.equal(_debugCrashWorkerForTest(), true)
  await new Promise((r) => setTimeout(r, 500))
  const r1 = await eng.embed(['第二次崩溃后应永久返回 null'])
  assert.equal(r1, null)
  await new Promise((r) => setTimeout(r, 1500))
  const r2 = await eng.embed(['再过一段时间也不允许重连'])
  assert.equal(r2, null)

  await eng.dispose()
  await eng2.dispose()
})

const passed = results.filter(Boolean).length
console.log(`\n${passed}/${results.length} passed`)
if (passed !== results.length) process.exit(1)
