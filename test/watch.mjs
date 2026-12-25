// L1 观测面（工作区字节指纹）的行为验证。
//
// 这一组用例存在的理由：0.3.9 及以前的写入判据是**工具调用形状**
// （`fs/write-intent|edit-intent|delete-intent`、`run_code` 里的 `tools.write(...)`）。
// 任何不经过这些形状的写入 —— `python - <<'PY'` 批量改 CSS、`bash` 里 `sed -i`、
// `pwsh` 里 `Set-Content`、任意 heredoc 写文件 —— 都是**完全静默**的盲区：
//   blindWrites 恒 0 → C 的开口条件 `blindWrites >= noVerifyWrites` 永不成立
//   streakEdits 恒空 → A 也数不到
// 实测 2026-12-11 那次会话连改 5 次 CSS，全程 0 arm、0 inject，日志干净得像一切正常。
//
// 用例分四组：
//   1. 形状无关 —— 没有 intent、没有 write 工具调用，纯字节变化也必须推高计数；
//   2. 不双计 —— intent 与指纹看到同一处写入时只能算一次；
//   3. 不抵消清零（**最关键**）—— 测量把计数清零之后，L1 的迟到归因不能把那次
//      测量之前的写入又补回来。这条守住「测量完成后的计数重置与重新上膛」。
//   4. 可观测 —— 目录太大/扫不动时必须落 watch-degraded，不能自己瞎了还说正常。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scanWorkspace, diffWorkspace, normWatchPath } from '../lib/watch.js'
import { apply } from '../lib/index.js'

const results = []
function check(label, pass, detail) {
  results.push({ label, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail ? '  — ' + detail : ''}`)
}

// ── 假 ctx：只实现 apply 用到的那几个面（与 test/sim.mjs 同形）──────────
function makeCtx() {
  const listeners = new Map()
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    on(evt, cb) {
      if (!listeners.has(evt)) listeners.set(evt, [])
      listeners.get(evt).push(cb)
    },
    async emitPlain(evt, ...args) {
      for (const cb of listeners.get(evt) ?? []) await cb(...args)
    },
    async emitWaterfall(evt, ...args) {
      const cbs = listeners.get(evt) ?? []
      const next = args.pop()
      const step = async (i) => {
        if (i >= cbs.length) return next()
        return cbs[i](...args, () => step(i + 1))
      }
      return step(0)
    },
    inject: () => ({ dispose() {}, then() {} })
  }
  return ctx
}

/** 收集落盘的日志行（apply 的 record 走 logFile，这里用临时文件读回来）。 */
function makeLog() {
  const dir = mkdtempSync(join(tmpdir(), 'bd-watch-log-'))
  const file = join(dir, 'bd.log')
  return {
    file,
    read() {
      try {
        return require$read(file)
      } catch {
        return ''
      }
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}
function require$read(file) {
  // 同步读：用例里只在事件派发之后读一次，不值得为它上 async。
  const { readFileSync } = process.getBuiltinModule('node:fs')
  return readFileSync(file, 'utf8')
}

/**
 * 等落盘。`record()` 是 `void record(...)` 的 fire-and-forget 写队列，
 * 事件派发返回时日志**可能还没写出去** —— 用例立刻 readFileSync 会读到空。
 * 这不是产品缺陷（真机上没人同一 tick 读日志），但会让用例假红。
 */
const flush = () => new Promise((r) => setTimeout(r, 80))

const dir = () => mkdtempSync(join(tmpdir(), 'bd-watch-'))
const touch = (root, rel, body) => {
  const abs = join(root, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, body, 'utf8')
  return abs
}

// ── 1. scanWorkspace / diffWorkspace 的纯函数行为 ─────────────────────
//
// P1-12 的第一条就在这里：缺 fs 注入必须当场抛错。
//
// 旧行为是静默返回空快照 —— readdir 是 undefined → TypeError → 被
// 「目录不存在/没权限」那个 catch 吞掉 → 一路 continue → entries 为空。
// 调用方拿它当基线，diff 全成删除或全成「什么都没变」，日志无异常、
// 面板显示正常，实际 L1 已经瞎了。这条用例锁住「不报错就不许装正常」。
{
  let threw = ''
  try {
    await scanWorkspace('.', {})
  } catch (error) {
    threw = String(error?.message ?? error)
  }
  check(
    'L1 扫描器：缺 fs 注入必须抛错，不许静默返回空快照',
    /缺少 fs 注入/.test(threw),
    threw.length === 0 ? '没有抛错（静默失明）' : threw.slice(0, 120)
  )
}
{
  const root = dir()
  touch(root, 'a.css', 'x{color:red}')
  touch(root, 'src/b.js', 'export const a = 1')
  touch(root, 'node_modules/c/index.js', 'ignored')
  touch(root, '.git/HEAD', 'ignored')

  const io = await import('node:fs/promises')
  const snap = await scanWorkspace(root, { readdir: io.readdir, stat: io.stat })
  const keys = [...snap.entries.keys()].map((p) => p.slice(root.replace(/\\/g, '/').length + 1))
  check('L1 扫描：只收普通文件，跳过 node_modules / .git', !keys.some((k) => k.includes('node_modules') || k.includes('.git')), keys.join(','))
  check('L1 扫描：收齐工作区里的源码', keys.includes('a.css') && keys.includes('src/b.js'), keys.join(','))
  check('L1 扫描：未被截断', snap.truncated === false)

  // 隐藏目录两侧必须同一判据（B 类）。
  //
  // 旧实现：扫描侧 `if (dirent.name.startsWith('.')) continue` 整棵跳过**所有**点目录，
  // 而 intent 侧只按 SKIP_DIRS 排除 —— 于是 `.github/workflows/ci.yml`、
  // `.vscode/settings.json`、`.mindmaps/x.md` 这类**真实项目文件**在 intent 侧照常
  // 计入盲改，L1 却永远看不见它们。两个后果：
  //   · 误报：改 CI 配置、改编辑器设置都在推高 blindWrites，却永远等不到 L1 的复核；
  //   · 漏报（更糟）：`sed -i .github/workflows/ci.yml` 这类**intent 看不见**的写入
  //     本来就是 L1 存在的理由，点目录一跳过，这类写入彻底静默。
  //
  // 新口径：点目录不是一刀切。项目配置类（`.github` / `.vscode` / …）照常扫，
  // 缓存与工具状态类（`.next` / `.cache` / `.turbo` / `.venv` / `.git` …）两侧都不算。
  {
    const root2 = dir()
    touch(root2, '.github/workflows/ci.yml', 'on: push')
    touch(root2, '.vscode/settings.json', '{}')
    touch(root2, '.gitignore', 'node_modules')
    touch(root2, '.next/cache/x.json', '{}')
    touch(root2, '.turbo/run.log', 'x')
    touch(root2, '.pnpm-store/v3/x', 'x')
    touch(root2, 'src/ok.js', 'x')
    const io2 = await import('node:fs/promises')
    const snapDot = await scanWorkspace(root2, { readdir: io2.readdir, stat: io2.stat })
    const dotKeys = [...snapDot.entries.keys()].map((p) => p.slice(root2.replace(/\\/g, '/').length + 1))
    check(
      'L1 扫描：项目配置类点目录照常扫（.github / .vscode）',
      dotKeys.includes('.github/workflows/ci.yml') && dotKeys.includes('.vscode/settings.json'),
      dotKeys.join(',')
    )
    check(
      'L1 扫描：缓存与工具状态类点目录仍然跳过（.next / .turbo / .pnpm-store）',
      !dotKeys.some((k) => k.startsWith('.next/') || k.startsWith('.turbo/') || k.startsWith('.pnpm-store/')),
      dotKeys.join(',')
    )
    check('L1 扫描：根目录下的点文件照常收（.gitignore 不是目录）', dotKeys.includes('.gitignore'), dotKeys.join(','))
  }

  // 改一个字节 → 只有那一处出现在 diff 里
  touch(root, 'a.css', 'x{color:blue}')
  const snap2 = await scanWorkspace(root, { readdir: io.readdir, stat: io.stat })
  const { changed, removed } = diffWorkspace(snap.entries, snap2.entries)
  check(
    'L1 差异：只有真正变了的路径被报出来',
    changed.length === 1 && changed[0].endsWith('/a.css'),
    changed.map((p) => p.slice(root.length)).join(',')
  )
  check(
    'L1 差异：没有删除时 removed 为空',
    removed.length === 0,
    removed.map((p) => p.slice(root.length)).join(',')
  )

  // 删除**不是**「改」：它必须单独落在 removed 里，不能混进 changed。
  //
  // 这条断言过去写的是「删除也算一次改动」，而那个口径直接导致 0.4.3 的误报：
  // 一次 `rm -f .probe_body*.py pipeline/pipe.py.bak-20261213` 清掉 5 个临时文件，
  // diff 把 5 个消失的路径塞进 changed → blindWrites=5 → 越过阈值 → C 开口说
  // 「自上次测量以来已经变更了 5 处，中间没有跑过任何验证」。而那正是 AGENTS.md
  // C2 要求做的收尾清场。C 的语义是「你写了一堆没验证过的东西」，删文件不是这个语义。
  rmSync(join(root, 'src/b.js'))
  const snap3 = await scanWorkspace(root, { readdir: io.readdir, stat: io.stat })
  const diff3 = diffWorkspace(snap2.entries, snap3.entries)
  check(
    'L1 差异：删除落在 removed 里，不混进 changed',
    diff3.removed.some((p) => p.endsWith('/b.js')) &&
      !diff3.changed.some((p) => p.endsWith('/b.js')),
    `changed=[${diff3.changed.map((p) => p.slice(root.length)).join(',')}] ` +
      `removed=[${diff3.removed.map((p) => p.slice(root.length)).join(',')}]`
  )

  // 排除规则：excludePaths 命中的路径不进指纹（生成物 / 日志 / 锁文件）
  const { DEFAULT_EXCLUDE_PATHS_FOR_TEST } = { DEFAULT_EXCLUDE_PATHS_FOR_TEST: /(^|\/)(out|dist|node_modules)\// }
  touch(root, 'out/report.txt', 'generated')
  const snap4 = await scanWorkspace(root, {
    readdir: io.readdir,
    stat: io.stat,
    exclude: DEFAULT_EXCLUDE_PATHS_FOR_TEST
  })
  check(
    'L1 排除：excludePaths 命中的生成物不进指纹',
    ![...snap4.entries.keys()].some((p) => p.includes('/out/')),
    [...snap4.entries.keys()].map((p) => p.slice(root.length)).join(',')
  )

  // 降级：文件数上限
  for (let i = 0; i < 30; i += 1) touch(root, `many/f${i}.js`, String(i))
  const snap5 = await scanWorkspace(root, { readdir: io.readdir, stat: io.stat, maxFiles: 5 })
  check('L1 降级：超过 maxFiles 时置 truncated', snap5.truncated === true, `count=${snap5.entries.size}`)
  rmSync(root, { recursive: true, force: true })
}

// ── 2. 形状无关：没有 intent、没有 write 工具，纯字节变化也要推高 blindWrites
{
  const root = dir()
  touch(root, 'style.css', 'a{}')
  const io = await import('node:fs/promises')

  const ctx = makeCtx()
  const log = makeLog()
  apply(ctx, {
    logFile: log.file,
    watchWorkspace: true,
    watchIo: io,
    noVerifyWrites: 4,
    repeatEditThreshold: 4
  })
  const session = { id: 's-shape', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })

  const stepOf = async (n, mutate) => {
    const decision = await ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn: 1, step: n, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
    if (mutate !== void 0) mutate()
    return decision
  }

  // 步 1：只建基线
  await stepOf(1)
  // 步 2..6：每步用「非 intent 的方式」改一次文件（模拟 python heredoc / sed -i）
  const bodies = ['b{}', 'c{}', 'd{}', 'e{}', 'f{}']
  let last
  for (let i = 0; i < bodies.length; i += 1) {
    last = await stepOf(i + 2, () => {
      writeFileSync(join(root, 'style.css'), bodies[i], 'utf8')
    })
  }

  await flush()

  const text = log.read()
  // 第 4 次写入发生在步 5 内 → 步 6 的 pre-step 里 diff 出来 → blind=4 → arm
  check(
    'L1 形状无关：纯字节写入累计到阈值就上膛（arm 行存在）',
    / arm session=s-shape /.test(text),
    (text.match(/ arm .*/) ?? ['no arm'])[0].slice(0, 100)
  )
  check(
    'L1 形状无关：watch 行记录了写入数与来源',
    / watch session=s-shape .*source=fs-fingerprint/.test(text),
    (text.match(/ watch .*/) ?? ['no watch'])[0].slice(0, 120)
  )
  check(
    'L1 形状无关：到第 5 次写入时 C 开口（信号落进 messages）',
    last.messages.some((m) => m.source?.kind === 'dsh-better-debug' && /没有跑过任何验证|验证|测试|命令/.test(m.content[0].text)),
    `messages=${last.messages.length} text=${JSON.stringify(last.messages.map((m) => m.content?.[0]?.text?.slice(0, 80)))}`
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 3. 不双计：intent 与指纹看到同一处写入，只算一次 ────────────────────
{
  const root = dir()
  touch(root, 'a.js', 'v1')
  const io = await import('node:fs/promises')

  const ctx = makeCtx()
  const log = makeLog()
  apply(ctx, { logFile: log.file, watchWorkspace: true, watchIo: io, noVerifyWrites: 99 })
  const session = { id: 's-dedup', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })

  const pre = async (n) => {
    const decision = await ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn: 1, step: n, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
    return decision
  }
  const intentWrite = async (rel) => {
    const abs = join(root, rel)
    await ctx.emitWaterfall(
      'fs/edit-intent',
      abs,
      { agent: { session } },
      () => {
        writeFileSync(abs, 'v2', 'utf8')
      }
    )
  }

  await pre(1) // 基线
  await pre(2)
  await intentWrite('a.js') // 宿主自己的 edit：intent 记一次，字节也变了
  await pre(3) // 指纹在步 3 看到差异，回填到步 2 → 键相同 → 不重复

  await flush()

  const armLine = / arm session=s-dedup .*writes=(\d+)/.exec(log.read())
  // 只有 1 次写入：阈值 99 不会 arm，所以这里改看 watch 行有没有重复计数
  await flush()
  const watchLines = (log.read().match(/ watch session=s-dedup .*writes=(\d+)/g) ?? [])
  check(
    'L1 不双计：同一处写入 intent + 指纹只算一次（没有 watch 二次计数）',
    watchLines.length === 0,
    watchLines.length === 0 ? 'watch 行 0 条（全部被 intent 去重吃掉了）' : watchLines.join(' | ')
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 3b. 同一步内多次写同一文件：intent 每次都要计数（A 的输入）──────────
//
// 这条守的是 0.4.0 引入的真回归：`noteWrite` 的去重键是 `step|path`，
// 一个 step 内第二次写同一路径会直接 return false，于是 `streakEdits`
// 每路径每步最多 +1 —— `repeatEditThreshold` 默认 4 实际变成「4 个不同
// step」，A 信号在 0.4.x 上完全失效（0.3.9 会响）。
//
// 去重键本身必须保留（它是 intent 与 L1 之间的跨通道去重，见上一组用例），
// 但**只有 L1 侧允许被它挡下**：intent 的语义是「一次调用一次」，同一
// step 内改四次就是四次编辑，这与「一处写入被两条通道各看一次」是两件事。
{
  const root = dir()
  touch(root, 'a.js', 'v0')
  const io = await import('node:fs/promises')

  const ctx = makeCtx()
  const log = makeLog()
  // noVerifyWrites 拉高：本组只关心 A，不想让 C 抢先开口混淆断言。
  apply(ctx, { logFile: log.file, watchWorkspace: true, watchIo: io, noVerifyWrites: 99 })
  const session = { id: 's-samestep', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })

  const pre = async (n) =>
    ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn: 1, step: n, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )

  await pre(1) // 基线
  // 步 2：同一文件改 4 次（内容各不同，宿主 edit 的真实形态：每次一个 intent）
  const abs = join(root, 'a.js')
  for (let i = 1; i <= 4; i++) {
    await ctx.emitWaterfall(
      'fs/edit-intent',
      abs,
      { agent },
      () => {
        writeFileSync(abs, `v${i}`, 'utf8')
      }
    )
  }
  const decision = await pre(2)

  await flush()

  const logText = log.read()
  check(
    'L1 同一步多编辑：同一文件在同一步内改 4 次 → A 开口（与 0.3.9 一致）',
    decision.messages.some((m) => m.content[0].text.includes('累计改了 4 次')),
    `messages=${decision.messages.length} signalsA=${/signals=A/.test(logText) ? 'yes' : 'no'}`
  )
  // 只断言「开口了」不够：去重键塌成 1 次时 worstStreak 也会是 1，
  // 必须钉住计数本身 —— 这是 0.4.0 真回归与正确实现的唯一分界。
  const streak = /worstStreak=(\d+)/.exec(logText)
  check(
    'L1 同一步多编辑：4 次写入各算一次（worstStreak=4，不是 1）',
    streak !== null && Number(streak[1]) === 4,
    streak === null ? '(日志无 worstStreak)' : `worstStreak=${streak[1]}`
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 4. 不抵消清零：测量之后 blindWrites 必须真的是 0，且能重新上膛 ──────
{
  const root = dir()
  touch(root, 'a.js', 'v1')
  const io = await import('node:fs/promises')

  const ctx = makeCtx()
  const log = makeLog()
  apply(ctx, { logFile: log.file, watchWorkspace: true, watchIo: io, noVerifyWrites: 3 })
  const session = { id: 's-settle', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })

  const pre = async (n) => {
    const decision = await ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn: 1, step: n, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
    return decision
  }
  const bash = async (n, command, text, isError = false) => {
    await ctx.emitPlain('session/event', session, {
      type: 'tool/call',
      data: { turn: 1, step: n, callId: `c${n}`, name: 'ops_bash', arguments: { command, description: '跑一下' } }
    })
    await ctx.emitPlain('session/event', session, {
      type: 'tool/result',
      data: {
        turn: 1,
        step: n,
        message: {
          id: `m${n}`,
          role: 'tool',
          toolCallId: `c${n}`,
          isError,
          source: { kind: 'tool', callId: `c${n}` },
          content: [{ type: 'text', text }]
        }
      }
    })
  }

  await pre(1) // 基线
  // 步 2：写两次（用字节改，不走 intent），blindWrites=2
  await pre(2)
  writeFileSync(join(root, 'a.js'), 'v2', 'utf8')
  writeFileSync(join(root, 'b.js'), 'w1', 'utf8')
  // 步 3：diff 看到 2 处 → blind=2；同一步里再跑一次测量
  await pre(3)
  await bash(3, 'npm test', '[exit code: 0]')
  // 步 4：这一步的 diff 只应看到「步 3 内」的变化，而步 3 的写入发生在测量之前
  //       → 必须被清零水位吃掉，不能把 blind 推回非零
  const afterSettle = await pre(4)

  await flush()

  const settleLine = / measure session=s-settle .*cleared=\d+/.exec(log.read())
  check(
    'L1 不抵消清零：测量之后不再有 watch 行把旧写入补回来',
    afterSettle.messages.length === 0,
    `注入条数=${afterSettle.messages.length}`
  )

  // 重新上膛：再来 3 次纯字节写入，必须重新 arm 并开口
  await pre(5)
  writeFileSync(join(root, 'a.js'), 'v3', 'utf8')
  writeFileSync(join(root, 'b.js'), 'w2', 'utf8')
  writeFileSync(join(root, 'c.js'), 'x1', 'utf8')
  // 这三处写在步 5 内 → 步 6 的 pre-step diff 出来 → blind=3 = 阈值 → 同一步里开口。
  const rearm = await pre(6)
  check(
    'L1 不抵消清零：清零后重新攒够次数仍会上膛并开口',
    rearm.messages.some((m) => m.content[0].text.includes('没有跑过任何验证')),
    `messages=${rearm.messages.length}`
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 4b. 删除不是盲改：`rm -f` 清掉 N 个文件不能推高 blindWrites ────────
//
// 这条守的是 0.4.3 真机误报的直接根因（turn=103 step=15）：
//   `rm -f .probe_body*.py pipeline/pipe.py.bak-20261213` 删掉 5 个临时文件，
//   下一步 diff 报 `writes=5 blind=5` → arm → 开口说「已经变更了 5 处，中间没有
//   跑过任何验证」。而那正是 AGENTS.md C2 明确要求做的收尾清场。
//
// 判据是「产物的字节变了」这个整体口径（用户已确认方向正确），只把「消失」
// 这一种变化从**盲改计数**里摘出去：C 数的是「未验证的新内容」，删文件不是。
{
  const root = dir()
  // 6 个待删文件 + 1 个留下的，阈值 4 —— 删除若计入必然撞线。
  for (const name of ['p1.py', 'p2.py', 'p3.py', 'p4.py', 'p5.py', 'keep.js']) {
    touch(root, name, 'x')
  }
  const io = await import('node:fs/promises')
  const ctx = makeCtx()
  const log = makeLog()
  apply(ctx, { logFile: log.file, watchWorkspace: true, watchIo: io, noVerifyWrites: 4 })
  const session = { id: 's-rm', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })

  const pre = (n) =>
    ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn: 1, step: n, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )

  await pre(1) // 基线
  // 步 2：模拟 `rm -f p1.py … p5.py`（5 个文件消失）
  for (const name of ['p1.py', 'p2.py', 'p3.py', 'p4.py', 'p5.py']) {
    rmSync(join(root, name))
  }
  const afterRm = await pre(3)
  await flush()

  const text = log.read()
  check(
    'L1 删除不是盲改：rm 掉 5 个文件不推高 blindWrites（不上膛、不开口）',
    !/ arm session=s-rm /.test(text) &&
      !afterRm.messages.some((m) => m.source?.kind === 'dsh-better-debug'),
    `arm=${/ arm session=s-rm /.test(text)} messages=${afterRm.messages.length} ` +
      `lines=${(text.match(/( watch| arm) session=s-rm .*/g) ?? []).join(' | ').slice(0, 200)}`
  )
  check(
    'L1 删除不是盲改：删除仍然落一行 watch-removed（可观测，不是静默丢弃）',
    / watch-removed session=s-rm .*removed=5/.test(text),
    (text.match(/ watch-removed .*/) ?? ['no line'])[0].slice(0, 140)
  )

  // 反向守卫：删除之后**真改内容**仍然要计数。摘掉删除不能顺手把 L1 关掉。
  await pre(4)
  writeFileSync(join(root, 'keep.js'), 'y1', 'utf8')
  writeFileSync(join(root, 'keep2.js'), 'y2', 'utf8')
  await pre(5)
  writeFileSync(join(root, 'keep.js'), 'y3', 'utf8')
  writeFileSync(join(root, 'keep2.js'), 'y4', 'utf8')
  const rearm = await pre(6)
  await flush()
  check(
    'L1 删除不是盲改：删除之后真实写入照常计数并开口（没有把 L1 一起关掉）',
    rearm.messages.some((m) => m.content[0].text.includes('没有跑过任何验证')),
    `messages=${rearm.messages.length}`
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 5. 可观测：扫不动时必须落 watch-degraded，而不是静默 ────────────────
{
  const root = dir()
  touch(root, 'a.js', 'v1')
  const ctx = makeCtx()
  const log = makeLog()
  // maxFiles 的合法下限是 100（num(…, 20000, 100, 200000)），传 1 会被钳到 100。
  // 用例要造出「真的超限」，所以按下限 +1 造 101 个文件。
  apply(ctx, { logFile: log.file, watchWorkspace: true, watchMaxFiles: 100 })
  const session = { id: 's-degrade', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  for (let i = 0; i < 101; i += 1) touch(root, `pad/f${i}.js`, String(i))
  await ctx.emitWaterfall(
    'agent/pre-step',
    { agent, turn: 1, step: 1, signal: { aborted: false } },
    () => ({ kind: 'enter', messages: [] })
  )
  await flush()
  check(
    'L1 可观测：目录超限时落 watch-degraded（插件知道自己瞎了）',
    / watch-degraded session=s-degrade .*reason=too-large/.test(log.read()),
    (log.read().match(/ watch-degraded .*/) ?? ['no line'])[0].slice(0, 120)
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 6. 开关：watchWorkspace: false 必须真的回到纯形状判据 ────────────────
{
  const root = dir()
  touch(root, 'a.css', 'v1')
  const io = await import('node:fs/promises')
  const ctx = makeCtx()
  const log = makeLog()
  apply(ctx, { logFile: log.file, watchWorkspace: false, watchIo: io, noVerifyWrites: 3 })
  const session = { id: 's-off', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  for (let n = 1; n <= 5; n += 1) {
    await ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn: 1, step: n, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
    if (n >= 2) writeFileSync(join(root, 'a.css'), `v${n}`, 'utf8')
  }
  await flush()
  check(
    'L1 开关：watchWorkspace=false 时一行 watch 都不落（真的回到纯形状判据）',
    !/ watch session=s-off /.test(log.read()),
    (log.read().match(/ watch .*/) ?? ['no watch line'])[0].slice(0, 80)
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 7a. 时长预算：扫完了但慢 → 记 watch-slow，结果**照常采用**，不降级 ────
//
// 0.4.0 在这里直接按会话永久降级，实测是错的：真机日志里 41 个文件的一次扫描
// 花了 303 ms（预算 300，超 3 ms）就把整个会话的观测面关掉，而稳态成本只有
// 4–13 ms —— 那 3 ms 是冷启动 + 热哈希的一次性开销，不是结构性超标。
//
// 本组守三件事：
//   1. 超支但结果完整 → 落 watch-slow（带 elapsed / budget / strikes），不落 degraded；
//   2. 那份结果**照常用于 diff**（下一步的写入必须能被看见）；
//   3. 连击未达阈值前，一直不降级。
// 这里用注入 IO 人为拖慢 stat，才能在测试里稳定复现「完整但超时」。
{
  const root = dir()
  touch(root, 'a.js', 'v1')
  const real = await import('node:fs/promises')
  const io = {
    readdir: real.readdir,
    stat: async (...args) => {
      await new Promise((r) => setTimeout(r, 60))
      return real.stat(...args)
    },
    open: real.open
  }
  const ctx = makeCtx()
  const log = makeLog()
  apply(ctx, {
    logFile: log.file,
    watchWorkspace: true,
    watchIo: io,
    watchBudgetMs: 20,
    watchSlowStrikes: 5
  })
  const session = { id: 's-slow', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  const pre = (step) =>
    ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn: 1, step, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  await pre(1)
  await flush()
  const line = log.read()
  check(
    'L1 时长预算：扫完但超预算时落 watch-slow（带 elapsed / budget / strikes）',
    / watch-slow session=s-slow .*budget=20ms .*strikes=1\/5/.test(line),
    (line.match(/ watch-slow .*/) ?? ['no line'])[0].slice(0, 140)
  )
  check(
    'L1 时长预算：单次超预算**不**降级（一次慢是时间性的，不是结构性）',
    !/ watch-degraded session=s-slow /.test(line),
    (line.match(/ watch-degraded .*/) ?? ['no degraded line'])[0].slice(0, 120)
  )

  // 结果照常采用：步 1 建基线，步 2 里写一个文件，步 3 的 diff 必须看见它。
  writeFileSync(join(root, 'a.js'), 'v2', 'utf8')
  await pre(2)
  await flush()
  await pre(3)
  await flush()
  check(
    'L1 时长预算：超预算但结果完整时，那份结果照常用于 diff（写入仍被看见）',
    / watch session=s-slow .*writes=1/.test(log.read()),
    (log.read().match(/ watch session=s-slow .*/) ?? ['no watch line'])[0].slice(0, 140)
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 7b. 时长预算：连续超支达到阈值才降级；中间按时完成则连击清零 ────────
//
// 「结构性超标」的证据是**连续**多次超支，不是一次。这里验证两件事：
//   · 连击达标 → 落 watch-degraded reason=slow（带 strikes），此后不再扫；
//   · 连击被一次按时完成打断 → 重新从 1 数起（不降级）。
{
  const root = dir()
  touch(root, 'a.js', 'v1')
  const real = await import('node:fs/promises')
  // 拖慢开关：能在「慢」与「快」之间切，用来造出「连击被按时完成打断」。
  let slow = true
  const io = {
    readdir: real.readdir,
    stat: async (...args) => {
      if (slow) await new Promise((r) => setTimeout(r, 60))
      return real.stat(...args)
    },
    open: real.open
  }
  const ctx = makeCtx()
  const log = makeLog()
  apply(ctx, {
    logFile: log.file,
    watchWorkspace: true,
    watchIo: io,
    watchBudgetMs: 20,
    watchSlowStrikes: 2
  })
  const session = { id: 's-strike', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  const pre = (step) =>
    ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn: 1, step, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })

  // 步 1 慢（strikes=1）→ 步 2 快（清零）→ 步 3 慢（重新从 1 数）→ 不降级。
  await pre(1)
  await flush()
  slow = false
  await pre(2)
  await flush()
  slow = true
  await pre(3)
  await flush()
  check(
    'L1 时长预算：连击被一次按时完成打断后重新数，不降级',
    !/ watch-degraded session=s-strike /.test(log.read()),
    (log.read().match(/ watch-degraded .*/) ?? ['no degraded line'])[0].slice(0, 120)
  )
  check(
    'L1 时长预算：打断后重新从 strikes=1 数起',
    / watch-slow session=s-strike .*strikes=1\/2/.test(log.read()),
    (log.read().match(/ watch-slow .*/) ?? ['no slow line'])[0].slice(0, 140)
  )

  // 步 4 再慢 → 连击 2 = 阈值 → 降级。
  await pre(4)
  await flush()
  check(
    'L1 时长预算：连续超支达到阈值时降级，reason=slow 带 strikes',
    / watch-degraded session=s-strike .*reason=slow .*strikes=2/.test(log.read()),
    (log.read().match(/ watch-degraded .*/) ?? ['no degraded line'])[0].slice(0, 140)
  )

  // 降级按会话记忆：换一轮不再重扫（不重复付成本）。
  await ctx.emitPlain('session/event', session, { type: 'turn/end', data: { turn: 1 } })
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 2 } })
  await pre(1)
  await flush()
  const degradeLines = (log.read().match(/ watch-degraded session=s-strike /g) ?? []).length
  check(
    'L1 时长预算：降级按会话记住，下一轮不再重扫（不重复付成本）',
    degradeLines === 1,
    `watch-degraded 行数=${degradeLines}（应为 1）`
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 7b. 时长预算：扫到一半就被砍 → 丢弃结果、保留旧基线、下一步重试 ────
//
// 这是 P0-2 的另一半。abort 时若把**部分结果**当基线，下一步 diff 会把没扫到的
// 文件全判成「被删除」—— 一次推高几千次盲改，比不扫更糟。所以必须：不更新基线、
// 不按会话降级（下一步还要试）、只落一行让人知道这一步没看见。
{
  const root = dir()
  touch(root, 'a.js', 'v1')
  const io = await import('node:fs/promises')
  const ctx = makeCtx()
  const log = makeLog()
  // 预算 20 ms（合法下限）；1000 个文件在这个预算里必然被砍在半路。
  apply(ctx, { logFile: log.file, watchWorkspace: true, watchIo: io, watchBudgetMs: 20 })
  const session = { id: 's-abort', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  for (let i = 0; i < 1000; i += 1) touch(root, `pad/f${i}.js`, 'x'.repeat(200))
  await ctx.emitWaterfall(
    'agent/pre-step',
    { agent, turn: 1, step: 1, signal: { aborted: false } },
    () => ({ kind: 'enter', messages: [] })
  )
  await flush()
  const line = log.read()
  check(
    'L1 时长预算：扫描被预算砍断时落 watch-abort（带 elapsed / budget / files）',
    / watch-abort session=s-abort .*reason=budget .*budget=20ms/.test(line),
    (line.match(/ watch-abort .*/) ?? ['no line'])[0].slice(0, 160)
  )
  check(
    'L1 时长预算：单次 abort 不降级（时间性的失败，下一步要重试）',
    !/ watch-degraded session=s-abort /.test(line),
    (line.match(/ watch-degraded .*/) ?? ['no degraded line'])[0].slice(0, 120)
  )
  check(
    'L1 时长预算：abort 也计入连击（0.4.6 缺陷 D：过去 abort 完全不碰 strikes）',
    / watch-abort session=s-abort .*strikes=1\/3/.test(line),
    (line.match(/ watch-abort .*/) ?? ['no abort line'])[0].slice(0, 160)
  )
  check(
    'L1 时长预算：abort 之后一步都不记写入（缺文件的结果绝不能拿去 diff）',
    !/ watch session=s-abort /.test(line) && !/ arm session=s-abort /.test(line),
    (line.match(/ watch session=s-abort .*/) ?? ['no watch line'])[0].slice(0, 120)
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 7b-2. 连续 abort 必须升到降级（0.4.6 缺陷 D）────────────────────────
//
// 真机现场：148 步里 131 步被预算砍断，面板只显示「17 步观测」，而插件
// 从不降级、从不报警 —— 那是最严重的失明，却被记成「没事发生」。
// 判据：连续 watchSlowStrikes 次 abort → watch-degraded reason=abort。
{
  const root = dir()
  touch(root, 'a.js', 'v1')
  const io = await import('node:fs/promises')
  const ctx = makeCtx()
  const log = makeLog()
  apply(ctx, {
    logFile: log.file,
    watchWorkspace: true,
    watchIo: io,
    watchBudgetMs: 20,
    watchSlowStrikes: 2
  })
  const session = { id: 's-abort2', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  for (let i = 0; i < 1000; i += 1) touch(root, `pad/f${i}.js`, 'x'.repeat(200))
  for (const step of [1, 2, 3]) {
    await ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn: 1, step, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
    await flush()
  }
  const text = log.read()
  check(
    'L1 时长预算：连续 abort 达到阈值时降级，reason=abort 带 strikes',
    / watch-degraded session=s-abort2 .*reason=abort .*strikes=2/.test(text),
    (text.match(/ watch-degraded .*/) ?? ['no degraded line'])[0].slice(0, 160)
  )
  const aborts = (text.match(/ watch-abort session=s-abort2 /g) ?? []).length
  check(
    'L1 时长预算：降级后不再继续刷 abort 行（只记到降级那一步）',
    aborts === 1,
    'watch-abort 行数=' + aborts + '（应为 1：第 2 次就降级了）'
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 7c. turn 间隙：基线跨 turn 保留，但只跳过上个 turn 已由 intent 记过账的路径 ──
//
// P0-1 的核心。基线跨 turn 保留才有「上轮最后一步 → 本轮第一步」这个窗口；
// 而那个窗口里混着两类写入，处置必须分开：
//   · 上轮经 fs/*-intent 记过账的 —— 再算一次就是双计，C 的阈值 4 被折算成 2；
//   · heredoc / sed -i / Set-Content 那些 intent 看不见的 —— 上轮最后一个 step
//     之后没有任何 pre-step 能 diff 到它们，**这里是唯一的机会**。
// 所以不是整段丢弃、也不是整段计入，而是按路径排除已知的那部分。
{
  const root = dir()
  touch(root, 'a.js', 'v1')
  const io = await import('node:fs/promises')
  const ctx = makeCtx()
  const log = makeLog()
  apply(ctx, { logFile: log.file, watchWorkspace: true, watchIo: io, noVerifyWrites: 99 })
  const session = { id: 's-gap', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  const pre = async (turn, n) =>
    ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn, step: n, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )

  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  await pre(1, 1) // 基线
  await pre(1, 2) // 步 2 起才开始 diff
  // 上轮最后一步之后发生两处写入：
  //   · a.js 走 intent（上轮已记账，gap 里必须跳过）
  //   · b.js 纯字节（intent 看不见，gap 里必须抓住 —— 这是唯一机会）
  const absA = join(root, 'a.js')
  await ctx.emitWaterfall('fs/edit-intent', absA, { agent }, () => {
    writeFileSync(absA, 'v2', 'utf8')
  })
  writeFileSync(join(root, 'b.js'), 'raw', 'utf8')
  await ctx.emitPlain('session/event', session, { type: 'turn/end', data: { turn: 1 } })

  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 2 } })
  await pre(2, 1)
  await flush()

  const text = log.read()
  check(
    'L1 turn 间隙：落 watch-gap 行（seen / skipped / kept 三项可对账）',
    / watch-gap session=s-gap step=1 fromTurn=1 seen=2 skipped=1 kept=1/.test(text),
    (text.match(/ watch-gap .*/) ?? ['no gap line'])[0].slice(0, 160)
  )
  check(
    'L1 turn 间隙：纯字节写入在 gap 里被抓住（b.js 计入盲改）',
    / watch session=s-gap step=1 writes=1 /.test(text),
    (text.match(/ watch session=s-gap .*/) ?? ['no watch line'])[0].slice(0, 140)
  )
  check(
    'L1 turn 间隙：intent 记过账的路径不被 gap 二次计数（a.js 不出现）',
    !/ watch session=s-gap .*a\.js/.test(text),
    (text.match(/ watch session=s-gap .*a\.js.*/) ?? ['a.js 未出现在 watch 行'])[0].slice(0, 140)
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 7c2. 跨 turn 的清零水位：step 换坐标系，不能拿旧步号比新步号 ──────────
//
// §2 H。`lastSettleStep` 是**步号**，而步号每个 turn 从 1 重新开始。它不进 CARRY 时，
// 新 turn 里恒为 undefined ⇒ 「上轮先写后测、本轮 gap 里又把那笔写入捡回来」这条
// 抵消路径敞着。
//
// 但**原样塞进 CARRY 是错的**，而且错得更狠：本轮第一步的 `atStep` 恒为 0，
// `0 <= 上轮步号` 永远成立 ⇒ 整个 turn 间隙（P0-1 刚修好的那个窗口）被一刀切掉，
// 单步 turn 再次全程 L1 失效 —— 用一个更严重的问题换掉一个较轻的问题。
//
// 正确口径：水位必须带上它属于哪一轮，只在**同一轮**内比较。
//   · 同轮：写入发生在清零之前 → 已被那次测量消费 → 跳过（§4 的守卫，不能破）；
//   · 跨轮：坐标系已换 → 不比较，照常计入（P0-1 的窗口，不能破）。
{
  const root = dir()
  touch(root, 'a.js', 'v1')
  const io = await import('node:fs/promises')
  const ctx = makeCtx()
  const log = makeLog()
  apply(ctx, { logFile: log.file, watchWorkspace: true, watchIo: io, noVerifyWrites: 99 })
  const session = { id: 's-water', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  const pre = async (turn, n) =>
    ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn, step: n, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
  const bash = async (turn, n, command, text) => {
    await ctx.emitPlain('session/event', session, {
      type: 'tool/call',
      data: { turn, step: n, callId: `c${turn}-${n}`, name: 'ops_bash', arguments: { command, description: '跑一下' } }
    })
    await ctx.emitPlain('session/event', session, {
      type: 'tool/result',
      data: {
        turn,
        step: n,
        message: {
          id: `m${turn}-${n}`,
          role: 'tool',
          toolCallId: `c${turn}-${n}`,
          isError: false,
          source: { kind: 'tool', callId: `c${turn}-${n}` },
          content: [{ type: 'text', text }]
        }
      }
    })
  }

  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  await pre(1, 1) // 基线
  await pre(1, 2)
  // 步 2 内写一处（纯字节，intent 看不见），步 3 的 pre-step 才 diff 到。
  writeFileSync(join(root, 'a.js'), 'v2', 'utf8')
  await pre(1, 3)
  // 步 3 内**先写、再测**：这是最常见的形态，也是 §4 那条守卫存在的理由。
  // 这笔写入被这次测量清零消费掉；随后 turn 结束。
  writeFileSync(join(root, 'a.js'), 'v3', 'utf8')
  await bash(1, 3, 'npm test', '[exit code: 0]')
  await ctx.emitPlain('session/event', session, { type: 'turn/end', data: { turn: 1 } })

  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 2 } })
  await pre(2, 1)
  await flush()

  const text = log.read()
  // 断言收窄到**第二轮**：turn 1 步 3 那条 watch 行是合法的（v1→v2 是步 2 的写入，
  // 步 3 的 pre-step 才 diff 到，那时还没测量）。真正要锁的是「turn 2 的 gap 不许
  // 再把 v1→v3 那笔已被测量消费的写入捡回来」—— 只看 gap 行之后的 watch 行。
  const gapAt = text.indexOf('watch-gap session=s-water')
  const afterGap = gapAt < 0 ? '' : text.slice(gapAt)
  check(
    'L1 跨轮水位：上轮已由测量消费的写入，本轮 gap 不许把它捡回来',
    !/ watch session=s-water /.test(afterGap),
    (text.match(/ watch(-gap)? session=s-water .*/g) ?? ['no watch line（水位跨轮生效）']).join(' || ').slice(0, 200)
  )
  check(
    'L1 跨轮水位：gap 行自己声明按上轮水位跳过（可审计）',
    /watch-gap session=s-water .*settled=turn1\/step3/.test(text),
    (text.match(/ watch-gap session=s-water .*/) ?? ['no watch-gap line'])[0].slice(0, 200)
  )
  check(
    'L1 跨轮水位：gap 行记下被水位吞掉的差异数，不只是 kept=0',
    /watch-gap session=s-water .*settled=turn1\/step3 consumed=1(?:\s|$)/.test(text),
    (text.match(/ watch-gap session=s-water .*/) ?? ['no watch-gap line'])[0].slice(0, 200)
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 7c2b. 跨轮但 settledAcrossGap=false：旧 lastSettleStep 不许误吞新 turn 首步 ──
//
// 7c2 锁的是 `settledAcrossGap === true` 提前 return 的那条路。若上轮清零发生在
// **基线之前**（`lastSettleStep < prevStep`），`settledAcrossGap` 为 false，代码
// 落穿到下面的 `atStep <= s.lastSettleStep` 判断 —— 那里不带轮次，新 turn 第一步
// `atStep = 0` 照样被上轮步号吞掉。同轮水位只比同轮，跨轮只由上面的 gap 分支裁决。
{
  const root = dir()
  touch(root, 'a.js', 'v1')
  touch(root, 'b.js', 'v1')
  const io = await import('node:fs/promises')
  const ctx = makeCtx()
  const log = makeLog()
  apply(ctx, { logFile: log.file, watchWorkspace: true, watchIo: io, noVerifyWrites: 99 })
  const session = { id: 's-water-b', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  const pre = async (turn, n) =>
    ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn, step: n, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
  const bash = async (turn, n, command, text) => {
    await ctx.emitPlain('session/event', session, {
      type: 'tool/call',
      data: { turn, step: n, callId: `cb${turn}-${n}`, name: 'ops_bash', arguments: { command, description: '跑一下' } }
    })
    await ctx.emitPlain('session/event', session, {
      type: 'tool/result',
      data: {
        turn,
        step: n,
        message: {
          id: `mb${turn}-${n}`,
          role: 'tool',
          toolCallId: `cb${turn}-${n}`,
          isError: false,
          source: { kind: 'tool', callId: `cb${turn}-${n}` },
          content: [{ type: 'text', text }]
        }
      }
    })
  }

  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  await pre(1, 1) // 基线
  await bash(1, 2, 'npm test', '[exit code: 0]') // 步 2 就地绿测量：lastSettleTurn=1, lastSettleStep=2
  await pre(1, 3) // 把基线刷到步 3（prevStep = 3 > lastSettleStep = 2）
  // 基线之后、turn 结束之前，intent 看不见的写入（heredoc / sed -i 形态）
  writeFileSync(join(root, 'a.js'), 'v2-after-settle', 'utf8')
  writeFileSync(join(root, 'b.js'), 'v2-after-settle', 'utf8')
  await ctx.emitPlain('session/event', session, { type: 'turn/end', data: { turn: 1 } })

  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 2 } })
  await pre(2, 1)
  await flush()

  const text = log.read()
  const gapLine = (text.match(/ watch-gap session=s-water-b .*/g) ?? []).find((l) => l.includes('fromTurn=1')) ?? ''
  const gapAt = text.indexOf(gapLine)
  const afterGap = gapAt < 0 ? '' : text.slice(gapAt)
  check(
    'L1 跨轮落穿：清零早于基线时不走 settled 跳过分支（前置条件）',
    gapLine.includes('seen=2 skipped=0 kept=2') && !gapLine.includes('settled='),
    gapLine || 'no watch-gap line'
  )
  check(
    'L1 跨轮落穿：新 turn 第一步的写入不被上轮 lastSettleStep 吞掉',
    / watch session=s-water-b .*writes=2\b/.test(afterGap) && !/watch-settled session=s-water-b/.test(text),
    (text.match(/ watch(?:-gap|-settled)? session=s-water-b .*/g) ?? ['no watch lines']).join(' || ').slice(0, 260)
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 7c3. 同轮内水位仍然生效（7c2 的反向守卫）────────────────────────────
//
// 7c2 把「跨轮比较」摘掉了。这条锁住摘的方向：**同一轮内**「先写、后测」那笔写入
// 已经被那次测量消费，下一步的 diff 不许把它补回来 —— 否则清零被抵消，
// C 的起跑线永远不是 0（这是 §4 原本就守着的东西，不能因为 7c2 一起松掉）。
{
  const root = dir()
  touch(root, 'a.js', 'v1')
  const io = await import('node:fs/promises')
  const ctx = makeCtx()
  const log = makeLog()
  apply(ctx, { logFile: log.file, watchWorkspace: true, watchIo: io, noVerifyWrites: 99 })
  const session = { id: 's-water2', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  const pre = async (n) =>
    ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn: 1, step: n, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  await pre(1)
  await pre(2)
  // 步 2 内写 → 步 3 的 pre-step 才看见，回填 atStep=2。
  writeFileSync(join(root, 'a.js'), 'v2', 'utf8')
  await pre(3)
  // 步 3 里测量（atStep=3）→ 水位 = 3。
  await ctx.emitPlain('session/event', session, {
    type: 'tool/call',
    data: { turn: 1, step: 3, callId: 'c3', name: 'ops_bash', arguments: { command: 'npm test', description: '跑一下' } }
  })
  await ctx.emitPlain('session/event', session, {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 3,
      message: {
        id: 'm3',
        role: 'tool',
        toolCallId: 'c3',
        isError: false,
        source: { kind: 'tool', callId: 'c3' },
        content: [{ type: 'text', text: '[exit code: 0]' }]
      }
    }
  })
  // 步 3 内再写一处 → 步 4 的 pre-step 回填 atStep=3 ≤ 水位 3 → 必须跳过。
  writeFileSync(join(root, 'a.js'), 'v3', 'utf8')
  await pre(4)
  await flush()

  const text = log.read()
  check(
    'L1 同轮水位：测量之前/同一步的写入不被下一步补回来（清零不被抵消）',
    !/ watch session=s-water2 step=[4-9]/.test(text),
    (text.match(/ watch session=s-water2 .*/) ?? ['watch 行 0 条（水位生效）'])[0].slice(0, 140)
  )
  check(
    'L1 同轮水位：被水位压下的迟到差异落 watch-settled，能区分「没写」与「看见但没计」',
    / watch-settled session=s-water2 step=4 at3 suppressed=1 reason=same-step-boundary/.test(text),
    (text.match(/ watch-settled session=s-water2 .*/) ?? ['no watch-settled line'])[0].slice(0, 180)
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 7c4. 同一步「先批量写、后跑绿的测试」不许在下一步补成盲改（L1-4）──────
//
// heredoc / sed -i 批量写 8 个文件，一次 intent 都不触发；同一步里另一个工具调用
// 跑 `npm test` 通过。settler 的 cleared=0（这些路径从没进过 streakEdits），
// 若「兑现上膛」只认 cleared，这一步就什么都不记，下一步的 diff 把这 8 处
// 当成「改了没验证」重新上膛 —— 正是 L1-4 的误报。
// 判据必须是「这次测量就在会话 cwd 里跑」（inPlace），而不是「清掉了几个账本」。
{
  const root = dir()
  touch(root, 'a.js', 'v1')
  const io = await import('node:fs/promises')
  const ctx = makeCtx()
  const log = makeLog()
  apply(ctx, { logFile: log.file, watchWorkspace: true, watchIo: io, noVerifyWrites: 99 })
  const session = { id: 's-same', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  const pre = async (n) =>
    ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn: 1, step: n, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  await pre(1)
  await pre(2)
  // 步 2 内：批量写 8 个文件（无 intent），随后同一步里跑一条绿的测试。
  for (let i = 0; i < 8; i += 1) writeFileSync(join(root, `h${i}.js`), `v${i}`, 'utf8')
  await ctx.emitPlain('session/event', session, {
    type: 'tool/call',
    data: { turn: 1, step: 2, callId: 'c2', name: 'ops_bash', arguments: { command: 'npm test', description: '跑一下' } }
  })
  await ctx.emitPlain('session/event', session, {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 2,
      message: {
        id: 'm2',
        role: 'tool',
        toolCallId: 'c2',
        isError: false,
        source: { kind: 'tool', callId: 'c2' },
        content: [{ type: 'text', text: '[exit code: 0]' }]
      }
    }
  })
  await pre(3)
  await flush()

  const text = log.read()
  check(
    'L1-4 同一步先写后测：被绿测试消费的批量写入不进盲改',
    !/ watch session=s-same .*blind=[1-9]/.test(text),
    (text.match(/ watch session=s-same .*/) ?? ['watch 行 0 条'])[0].slice(0, 160)
  )
  check(
    'L1-4 同一步先写后测：吞掉的差异落 watch-settled（可审计）',
    / watch-settled session=s-same step=3 at2 suppressed=8 reason=same-step-boundary/.test(text),
    (text.match(/ watch-settled session=s-same .*/) ?? ['no watch-settled line'])[0].slice(0, 180)
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 7c5. 反方向：测量没有覆盖那批写入时，L1 必须照实计数 ────────────────────
//
// 7c4 的裁决依赖 `inPlace`（测量就在会话 cwd 里跑）。这条钉住它的边界：
// 同一批无 intent 的写入之后，跑的却是 `cd sub && npm test` —— 候选目录只剩
// cwd/sub，既清不到根目录那 8 个文件（cleared=0），也不构成就地测量，于是
// settled=false、不设 lastSettleStep。下一步的 diff 必须把这 8 处计成盲改，
// 否则「改了根目录、只测了子目录」也会被同一步的测量洗白。
{
  const root = dir()
  touch(root, 'a.js', 'v1')
  const io = await import('node:fs/promises')
  const ctx = makeCtx()
  const log = makeLog()
  apply(ctx, { logFile: log.file, watchWorkspace: true, watchIo: io, noVerifyWrites: 99 })
  const session = { id: 's-part', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  const pre = async (n) =>
    ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn: 1, step: n, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  await pre(1)
  await pre(2)
  for (let i = 0; i < 8; i += 1) writeFileSync(join(root, `p${i}.js`), `v${i}`, 'utf8')
  await ctx.emitPlain('session/event', session, {
    type: 'tool/call',
    data: {
      turn: 1,
      step: 2,
      callId: 'c2',
      name: 'ops_bash',
      arguments: { command: 'cd sub && npm test', description: '只跑子目录' }
    }
  })
  await ctx.emitPlain('session/event', session, {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 2,
      message: {
        id: 'm2',
        role: 'tool',
        toolCallId: 'c2',
        isError: false,
        source: { kind: 'tool', callId: 'c2' },
        content: [{ type: 'text', text: '[exit code: 0]' }]
      }
    }
  })
  await pre(3)
  await flush()

  const text = log.read()
  check(
    'L1-4 边界：测量没覆盖的写入照实计盲改（不借同一步测量洗白）',
    / watch session=s-part .*blind=8/.test(text),
    (text.match(/ watch session=s-part .*/) ?? ['watch 行 0 条'])[0].slice(0, 160)
  )
  check(
    'L1-4 边界：非就地测量不落 watch-settled（没有水位可压）',
    !/ watch-settled session=s-part /.test(text),
    (text.match(/ watch-settled session=s-part .*/) ?? ['no watch-settled line'])[0].slice(0, 180)
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 7d. 尾斜杠：cwd 带尾分隔符时 intent 与指纹的键必须对齐 ────────────────
//
// P1-1。`session.header.cwd` 允许给 `C:/work/`，而扫描拼键是 `${dir}/${name}` ——
// 不先削平就得到 `C:/work//a.js`，与 intent 侧的 `C:/work/a.js` 永不相等，
// 同一处写入算两次。Windows 上必然发生，POSIX 上永远测不出来。
{
  const root = dir()
  touch(root, 'a.js', 'v1')
  const io = await import('node:fs/promises')
  const ctx = makeCtx()
  const log = makeLog()
  apply(ctx, { logFile: log.file, watchWorkspace: true, watchIo: io, noVerifyWrites: 99 })
  // cwd 带尾斜杠（posix 形状，与 header.cwd 的真实取值一致）。
  const session = { id: 's-slash', header: { cwd: root.replace(/\\/g, '/') + '/', origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  const pre = async (n) =>
    ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn: 1, step: n, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  await pre(1)
  await pre(2)
  const abs = join(root, 'a.js')
  await ctx.emitWaterfall('fs/edit-intent', abs, { agent }, () => {
    writeFileSync(abs, 'v2', 'utf8')
  })
  await pre(3) // 指纹看到差异 → 回填到步 2 → 键与 intent 对齐 → 不重复
  await flush()

  const text = log.read()
  check(
    'L1 尾斜杠：cwd 带尾分隔符时同一处写入只算一次（没有 watch 二次计数）',
    !/ watch session=s-slash /.test(text),
    (text.match(/ watch session=s-slash .*/) ?? ['watch 行 0 条（键已对齐）'])[0].slice(0, 140)
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 7e. 排除目录两侧同口径：target/ venv/ __pycache__/ vendor/ 都不该算盲改 ──
//
// P1-2。0.4.0 的目录名单写了两份，`target/` 只在扫描侧：L1 看不见那里的写入，
// intent 侧照常计入 —— 同一次写入两条通道一个算一个不算，
// C 的阈值变成「取决于你用哪个工具写」。现在两侧共用 SKIP_DIRS。
{
  const root = dir()
  mkdirSync(join(root, 'target'), { recursive: true })
  touch(root, 'target/x.js', 'v1')
  const io = await import('node:fs/promises')
  const ctx = makeCtx()
  const log = makeLog()
  apply(ctx, { logFile: log.file, watchWorkspace: true, watchIo: io, noVerifyWrites: 3, repeatEditThreshold: 3 })
  const session = { id: 's-excl', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  const pre = async (n) =>
    ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn: 1, step: n, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  await pre(1)
  const abs = join(root, 'target/x.js')
  // 5 次 intent 写入 + 5 次纯字节写入，全部落在被排除目录里。
  for (let n = 2; n <= 6; n += 1) {
    await pre(n)
    await ctx.emitWaterfall('fs/edit-intent', abs, { agent }, () => {
      writeFileSync(abs, `i${n}`, 'utf8')
    })
    writeFileSync(abs, `w${n}`, 'utf8')
  }
  await pre(7)
  await flush()

  const text = log.read()
  check(
    'L1 排除同口径：target/ 里的写入两侧都不计入（不 arm、不开口）',
    !/ arm session=s-excl /.test(text) && !/ watch session=s-excl /.test(text),
    (text.match(/( arm| watch) session=s-excl .*/) ?? ['no arm / watch line'])[0].slice(0, 140)
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 7f. 冷文件的内容指纹必须跨代保留（不是只在热窗口里活三秒）─────────────
//
// 旧实现每一步独立按 Date.now() - hotWindowMs 决定算不算哈希：
//   · 第一代在热窗口里算了 hash；三秒后下一代不算 → diff 要求两代都有 hash，直接放过；
//   · 第一代是冷基线、第二代正常写入 → 第二代可能已经冷了、拿不到 hash，
//     下一次「同长度、保持 mtime」的写入就没有上一代指纹可比。
// 指纹是状态，不是一次性的时间采样：上一代有就继续算；上一代之后变过/新出现的文件，
// 这一代补算，供下一代比较。
{
  const root = dir()
  const abs = touch(root, 'watched.js', 'aaaa')
  const key = normWatchPath(abs)
  const io = await import('node:fs/promises')
  const fixed = 1700000000
  await io.utimes(abs, fixed, fixed)
  const first = await scanWorkspace(root, {
    readdir: io.readdir,
    stat: io.stat,
    open: io.open,
    // 只是让第一个基线拿到 hash，模拟「创建时还热」；后两代都明确用冷窗口。
    hotWindowMs: 3650 * 24 * 60 * 60 * 1000
  })
  const born = first.entries.get(key)
  check('L1 冷文件指纹：基线有 hash', typeof born?.hash === 'string', `hash=${born?.hash?.slice(0, 12)}`)

  await io.writeFile(abs, 'bbbb', 'utf8')
  await io.utimes(abs, fixed, fixed)
  const second = await scanWorkspace(root, {
    readdir: io.readdir,
    stat: io.stat,
    open: io.open,
    hotWindowMs: 0,
    previous: first.entries
  })
  const moved = second.entries.get(key)
  check(
    'L1 冷文件指纹：同长度、同 mtime 的改写，冷却后仍保留 hash 并判为 changed',
    typeof moved?.hash === 'string' &&
      moved.hash !== born.hash &&
      moved.size === born.size &&
      moved.mtimeNs === born.mtimeNs &&
      diffWorkspace(first.entries, second.entries).changed.includes(key),
    `sameMeta=${moved?.size === born.size && moved?.mtimeNs === born.mtimeNs} hash=${moved?.hash?.slice(0, 12)}`
  )

  const third = await scanWorkspace(root, {
    readdir: io.readdir,
    stat: io.stat,
    open: io.open,
    hotWindowMs: 0,
    previous: second.entries
  })
  check(
    'L1 冷文件指纹：没有改动的一代仍把 hash 交给下一代（不是一次命中就丢）',
    typeof third.entries.get(key)?.hash === 'string' &&
      diffWorkspace(second.entries, third.entries).changed.length === 0
  )

  await io.writeFile(abs, 'cccc', 'utf8')
  await io.utimes(abs, fixed, fixed)
  const fourth = await scanWorkspace(root, {
    readdir: io.readdir,
    stat: io.stat,
    open: io.open,
    hotWindowMs: 0,
    previous: third.entries
  })
  check(
    'L1 冷文件指纹：第三代冷扫描仍能看见同 mtime 的第二次改写',
    fourth.entries.get(key)?.hash !== third.entries.get(key)?.hash &&
      diffWorkspace(third.entries, fourth.entries).changed.includes(key)
  )
  rmSync(root, { recursive: true, force: true })
}

{
  // 冷基线本身没有 hash（成本边界）：之后正常写入改了 mtime → 这次能靠元数据判变，
  // 并且必须顺手补 hash。下一次改写即使保持新 mtime，也已经有人口可比。
  const root = dir()
  const abs = touch(root, 'seeded.js', 'aaaa')
  const key = normWatchPath(abs)
  const io = await import('node:fs/promises')
  const fixed = 1700000000
  await io.utimes(abs, fixed, fixed)
  const cold = await scanWorkspace(root, {
    readdir: io.readdir,
    stat: io.stat,
    open: io.open,
    hotWindowMs: 0
  })
  await io.writeFile(abs, 'warm', 'utf8')
  await io.utimes(abs, fixed + 100, fixed + 100)
  const changed = await scanWorkspace(root, {
    readdir: io.readdir,
    stat: io.stat,
    open: io.open,
    hotWindowMs: 0,
    previous: cold.entries
  })
  const seeded = changed.entries.get(key)
  check(
    'L1 冷文件指纹：已经冷了才发生的正常写入，也在这一代补上 hash',
    cold.entries.get(key)?.hash === undefined &&
      typeof seeded?.hash === 'string' &&
      diffWorkspace(cold.entries, changed.entries).changed.includes(key),
    `coldHash=${cold.entries.get(key)?.hash} seeded=${seeded?.hash?.slice(0, 12)}`
  )

  await io.writeFile(abs, 'lazy', 'utf8')
  await io.utimes(abs, fixed + 100, fixed + 100)
  const lazy = await scanWorkspace(root, {
    readdir: io.readdir,
    stat: io.stat,
    open: io.open,
    hotWindowMs: 0,
    previous: changed.entries
  })
  check(
    'L1 冷文件指纹：补上的 hash 让下一次同 mtime 改写可见',
    lazy.entries.get(key)?.hash !== seeded?.hash &&
      diffWorkspace(changed.entries, lazy.entries).changed.includes(key)
  )
  rmSync(root, { recursive: true, force: true })
}

{
  // 上一代之后新出现的文件同样要补 hash，哪怕它出现时 mtime 就已经很旧
  // （mv 一个旧文件进来、解压保留时间戳、工具写回旧 mtime）。
  const root = dir()
  const io = await import('node:fs/promises')
  const empty = await scanWorkspace(root, { readdir: io.readdir, stat: io.stat, open: io.open })
  const abs = touch(root, 'arrived.js', 'aaaa')
  const key = normWatchPath(abs)
  const fixed = 1700000000
  await io.utimes(abs, fixed, fixed)
  const arrived = await scanWorkspace(root, {
    readdir: io.readdir,
    stat: io.stat,
    open: io.open,
    hotWindowMs: 0,
    previous: empty.entries
  })
  check(
    'L1 冷文件指纹：新路径即使 mtime 很旧也补 hash',
    typeof arrived.entries.get(key)?.hash === 'string' &&
      diffWorkspace(empty.entries, arrived.entries).changed.includes(key)
  )
  await io.writeFile(abs, 'bbbb', 'utf8')
  await io.utimes(abs, fixed, fixed)
  const rewritten = await scanWorkspace(root, {
    readdir: io.readdir,
    stat: io.stat,
    open: io.open,
    hotWindowMs: 0,
    previous: arrived.entries
  })
  check(
    'L1 冷文件指纹：新路径落基后的同 mtime 改写可见',
    rewritten.entries.get(key)?.hash !== arrived.entries.get(key)?.hash &&
      diffWorkspace(arrived.entries, rewritten.entries).changed.includes(key)
  )
  rmSync(root, { recursive: true, force: true })
}

{
  // 生产接线：scanForWrites 必须真的把上一代 entries 交给 scanWorkspace。
  // 只测纯函数会漏掉「算法会算，调用方没传上一代」这一类假绿。
  const root = dir()
  const io = await import('node:fs/promises')
  const ctx = makeCtx()
  const log = makeLog()
  apply(ctx, { logFile: log.file, watchWorkspace: true, watchIo: io, noVerifyWrites: 99 })
  const session = { id: 's-coldhash', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  const pre = async (n) =>
    ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn: 1, step: n, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  await pre(1) // 空基线
  const fixed = 1700000000
  const abs = join(root, 'late.js')
  writeFileSync(abs, 'aaaa', 'utf8')
  await io.utimes(abs, fixed, fixed) // 新文件出现时就是旧的
  await pre(2)
  await io.writeFile(abs, 'bbbb', 'utf8')
  await io.utimes(abs, fixed, fixed) // 相同长度、相同 mtime
  await pre(3)
  await flush()
  const lines = (log.read().match(/ watch session=s-coldhash .*/g) ?? []).map((line) => line.trim())
  check(
    'L1 冷文件指纹：跨步 cold 文件的新增与同 mtime 改写都记进盲写',
    lines.some((line) => /^watch .*step=2 writes=1 .*blind=1 /.test(line)) &&
      lines.some((line) => /^watch .*step=3 writes=1 .*blind=2 /.test(line)),
    lines.join(' | ') || 'watch 行 0 条'
  )
  log.cleanup()
  rmSync(root, { recursive: true, force: true })
}

// ── 7f. 内部日志及其归档不得被 L1 当成工作区写入 ───────────────────────────
{
  const root = dir()
  touch(root, 'a.js', 'v1')
  const io = await import('node:fs/promises')
  const ctx = makeCtx()
  const logPath = join(root, 'audit.jsonl')
  apply(ctx, { logFile: logPath, logKeep: 2, watchWorkspace: true, watchIo: io, noVerifyWrites: 99 })
  const session = { id: 's-selflog', header: { cwd: root, origin: 'user', delegationDepth: 0 } }
  const agent = { session }
  const pre = async (n) =>
    ctx.emitWaterfall(
      'agent/pre-step',
      { agent, turn: 1, step: n, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
  await flush()
  await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  await pre(1)
  // 模拟轮转留下的归档：它们原本也在工作区里，不是模型写的。
  writeFileSync(`${logPath}.1`, 'archived\n', 'utf8')
  writeFileSync(`${logPath}.baseline`, 'baseline\n', 'utf8')
  writeFileSync(join(root, 'a.js'), 'v2', 'utf8')
  await pre(2) // 只有 a.js 是真实写入；本次 record 又会追加 audit.jsonl
  await flush()
  await pre(3) // 日志已增长，若没排除就会在这里被算成盲写
  await flush()
  const text = require$read(logPath)
  const watches = text.match(/ watch session=s-selflog .*/g) ?? []
  check(
    'L1 自观测隔离：日志、轮转归档与 baseline 的变化不记盲写，只有真实源码写入计一次',
    watches.length === 1 &&
      /step=2 writes=1 paths=1 total=1 blind=1/.test(watches[0]) &&
      !/watch session=s-selflog step=3/.test(text),
    watches.join(' | ') || 'watch 行 0 条'
  )
  check(
    'L1 自观测隔离：审计日志仍正常落盘（不是靠关闭日志来避免自计数）',
    text.includes('watch session=s-selflog') && text.includes('source=fs-fingerprint'),
    `日志 ${text.length} B`
  )
  rmSync(root, { recursive: true, force: true })
}

// ── 7g. 拿不到或读不了工作区必须显式降级，不能静默当作 0 写入 ───────────────
{
  const io = await import('node:fs/promises')
  const ctx = makeCtx()
  const log = makeLog()
  const missing = join(dir(), 'gone')
  rmSync(missing, { recursive: true, force: true })
  apply(ctx, { logFile: log.file, watchWorkspace: true, watchIo: io })
  const noCwd = { id: 's-no-cwd', header: { origin: 'user', delegationDepth: 0 } }
  const badRoot = { id: 's-bad-root', header: { cwd: missing, origin: 'user', delegationDepth: 0 } }
  const pre = async (session, n) =>
    ctx.emitWaterfall(
      'agent/pre-step',
      { agent: { session }, turn: 1, step: n, signal: { aborted: false } },
      () => ({ kind: 'enter', messages: [] })
    )
  for (const session of [noCwd, badRoot]) {
    await ctx.emitPlain('session/event', session, { type: 'turn/start', data: { turn: 1 } })
    await pre(session, 1)
    await pre(session, 2) // 已降级的会话不重复刷同一行
    await flush()
  }
  const text = log.read()
  const degraded = (id) => (text.match(new RegExp(` watch-degraded session=${id} `, 'g')) ?? []).length
  check(
    'L1 cwd 缺失：没有 header.cwd 时落 reason=no-cwd，不伪装成观测了 0 处写入',
    / watch-degraded session=s-no-cwd step=1 reason=no-cwd(?:\s|$)/.test(text) && degraded('s-no-cwd') === 1,
    (text.match(/ watch-degraded session=s-no-cwd .*/) ?? ['no line'])[0].slice(0, 150)
  )
  check(
    'L1 cwd 不存在：根目录 readdir 失败走 reason=scan-failed error=ENOENT，且只报一次',
    / watch-degraded session=s-bad-root step=1 reason=scan-failed error=ENOENT(?:\s|$)/.test(text) &&
      degraded('s-bad-root') === 1,
    (text.match(/ watch-degraded session=s-bad-root .*/) ?? ['no line'])[0].slice(0, 150)
  )
  check(
    'L1 降级诚实：两条降级路径都没有伪造 watch 写入行',
    !/ watch session=s-no-cwd /.test(text) && !/ watch session=s-bad-root /.test(text),
    text.slice(0, 220)
  )
  log.cleanup()
  rmSync(missing, { recursive: true, force: true })
}

// ── 8. 路径口径：指纹与 intent 用同一套 posix 分隔符，大小写跟平台语义 ───────
const watchCaseInsensitive = process.platform === 'win32' || process.platform === 'darwin'
const caseKey = (path) => (watchCaseInsensitive ? path.toLowerCase() : path)
check(
  'L1 路径：反斜杠一律折成正斜杠',
  normWatchPath('C:\\work\\src\\a.js') === caseKey('C:/work/src/a.js'),
  normWatchPath('C:\\work\\src\\a.js')
)
check(
  'L1 路径：尾斜杠削平（C:/work/ 与 C:/work 同键）',
  normWatchPath('C:/work/') === caseKey('C:/work') && normWatchPath('C:/work') === caseKey('C:/work'),
  `${normWatchPath('C:/work/')} / ${normWatchPath('C:/work')}`
)
check(
  'L1 路径：拼接产生的重复斜杠压掉（C:/work//a.js → C:/work/a.js）',
  normWatchPath('C:/work//a.js') === caseKey('C:/work/a.js'),
  normWatchPath('C:/work//a.js')
)
const upperDrive = normWatchPath('C:/Work/Src/A.js')
const lowerDrive = normWatchPath('c:\\work\\src\\a.js')
const upperUnc = normWatchPath('//SERVER/Share/a.js')
const lowerUnc = normWatchPath('//server/share/A.js')
check(
  watchCaseInsensitive
    ? 'L1 路径：Windows/macOS 折大小写（intent 与指纹才会去重）'
    : 'L1 路径：区分大小写平台不折（C:Work 与 c:work 保留原样）',
  watchCaseInsensitive
    ? upperDrive === lowerDrive && upperUnc === lowerUnc
    : upperDrive !== lowerDrive && upperUnc !== lowerUnc,
  `${upperDrive} | ${lowerDrive} || ${upperUnc} | ${lowerUnc}`
)
check(
  'L1 路径：POSIX 大小写按平台语义保留或折叠；根不折坏',
  normWatchPath('/Work/Repo/A.js') === caseKey('/Work/Repo/A.js') && normWatchPath('/') === '/',
  `${normWatchPath('/Work/Repo/A.js')} / ${normWatchPath('/')}`
)

// L1 指纹短读/截断防护：mock open 每次只读 7 字节（且文件被截断，实际比 stat.size 短），
// hash 必须等于实际字节流的 sha1，不能把 allocUnsafe 未填充的脏尾部算进去。
{
  const { createHash } = await import('node:crypto')
  const content = Buffer.from('probe-hash-short-read-content-0123456789')
  const root = '/work'
  const fakeIo = (declaredSize) => ({
    readdir: async () => [{ name: 'a.bin', isDirectory: () => false, isFile: () => true }],
    stat: async () => ({ size: declaredSize, mtimeNs: BigInt(Date.now()) * 1000000n }),
    open: async () => ({
      read: async (buf, offset, length, position) => {
        const slice = content.subarray(position, position + Math.min(length, 7))
        slice.copy(buf, offset)
        return { bytesRead: slice.length, buffer: buf }
      },
      close: async () => {}
    })
  })
  const full = await scanWorkspace(root, { ...fakeIo(content.length), hotWindowMs: 60000 })
  const truncated = await scanWorkspace(root, { ...fakeIo(content.length + 20), hotWindowMs: 60000 })
  const expected = createHash('sha1').update(content).digest('hex')
  const fullHash = full.entries.get(normWatchPath('/work/a.bin'))?.hash
  const truncHash = truncated.entries.get(normWatchPath('/work/a.bin'))?.hash
  check(
    'L1 指纹：短读分块循环读满、文件截断只哈希实读字节（不混入未初始化尾部）',
    fullHash === expected && truncHash === expected,
    `full=${fullHash?.slice(0, 12)} trunc=${truncHash?.slice(0, 12)} expected=${expected.slice(0, 12)}`
  )
}

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  console.log('FAILED:', failed.map((r) => r.label).join(' | '))
  process.exit(1)
}
