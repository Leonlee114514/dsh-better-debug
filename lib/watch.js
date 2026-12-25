/**
 * L1 观测面：工作区字节指纹。
 *
 * 为什么需要它 —— 白名单编码的是「作者对工作该怎么干的想象」，而那份想象里
 * 「编辑 = 调用 edit 工具」。任何找到更快路径的 agent（`python - <<'PY'` 批量改 CSS、
 * `bash` 里 `sed -i`、`pwsh` 里 `Set-Content`、heredoc 写文件）都会**无声地滑出观测面**：
 * `fs/write-intent|edit-intent|delete-intent` 一次不触发，`blindWrites` 恒 0，
 * C 的开口条件 `blindWrites >= noVerifyWrites` 永不成立，A 的 `streakEdits` 也是空的。
 * 实测 2026-12-11 那次会话：连改 5 次 CSS、全程 0 次 arm、0 次 inject。
 *
 * 判据换成「产物变了吗」——这个问题 agent 换任何工具都躲不掉。写入侧因此可以做成
 * **精确且形状无关**，测量侧继续保守（漏判即视为没测）：两侧的错误方向不对称，
 * 写入侧漏判等于整条通道死掉（这次的事故），测量侧漏判只是提醒来得早一点。
 *
 * 成本三级：
 *   1. 默认：`readdir` + `stat` 扫一遍，28 文件 / 152 MB 实测 < 50 ms；
 *   2. 超出 maxFiles / maxDepth：停止并置 truncated（**必须由调用方落日志**，
 *      否则插件自己也不知道自己瞎了 —— 这次最坏的地方就是日志里干干净净写着
 *      `suppress reason=done`）；
 *   3. 超出 deadlineMs：**扫到一半就停**并置 aborted。调用方必须丢弃这份部分结果
 *      （拿它当基线会把没扫到的文件全判成「被删了」，一次推高几千次盲改），
 *      保留旧基线、下一步重试。这是 0.4.1 修的 P0-2：预算过去是在扫描**完成之后**
 *      才判的，于是「超预算」这个结论的代价本身没有上限（20000 文件 ≈ 4 s）。
 */

/**
 * 目录名直接跳过：生成物、依赖、版本库。
 *
 * 这份名单是**唯一**来源 —— index.js 的 `DEFAULT_EXCLUDE_PATHS` 由它拼出来。
 * 0.4.0 两侧各写一份，于是 `target/`、`venv/`、`__pycache__/`、`vendor/` 只出现在
 * 扫描侧：L1 看不见这些目录里的写入，而 intent 侧照常计入盲改。同一次写入在两条
 * 通道里一个算一个不算，C 的阈值就变成了「取决于你用哪个工具写」（P1-2）。
 */
export const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.git',
  '.next',
  '.cache',
  '.turbo',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  'vendor'
])

/**
 * 点目录里**不该扫**的那些：缓存、工具状态、虚拟环境、版本库。
 *
 * 判据是「这个目录里的文件算不算你的工作」，不是「名字开头是不是点」。
 * `.github` / `.vscode` / `.devcontainer` / `.mindmaps` / `.claude` 里放的是真实
 * 项目文件，改了它们同样该被 L1 看见；而下面这些是工具自己的仓库，改了不代表
 * 你在改代码，两侧都不该计入。
 *
 * 名单从 SKIP_DIRS 派生 + 补上点开头的工具目录，避免再出现 0.4.0 那种
 * 「两侧各写一份、漂移之后一条通道算一条不算」的问题。
 */
export const DOT_SKIP_DIRS = new Set([
  ...[...SKIP_DIRS].filter((name) => name.startsWith('.')),
  '.next',
  '.nuxt',
  '.output',
  '.cache',
  '.parcel-cache',
  '.turbo',
  '.svelte-kit',
  '.venv',
  '.pnpm-store',
  '.yarn',
  '.npm',
  '.gradle',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  '.tox',
  '.eggs',
  '.idea',
  '.fleet',
  '.DS_Store',
  '.history',
  '.vite',
  '.rollup.cache',
  '.eslintcache',
  '.angular',
  '.terraform',
  '.serverless',
  '.docusaurus'
])

// 文件系统语义跟着平台走，不能在 Windows 上把 Linux 模拟用例也折了 —— sim 的测量范围
// 比较按 CASE_INSENSITIVE 走，两侧口径必须一致（test:linux 会真实覆盖 platform）。
const WATCH_FOLDS_CASE = process.platform === 'win32' || process.platform === 'darwin'

/**
 * 指纹里的路径一律 posix 分隔符；大小写按平台语义折叠（win32 / darwin 折，Linux 不折）。
 *
 * 两侧必须用同一个键：intent 给的是宿主原始大小写（模型可能写 `C:/Work/A.js`），
 * scan 拼的是 readdir 返回的大小写（可能 `c:/work/a.js`）。不折就会把同一处写入
 * 算两次，A 的 streakEdits 被劈成两条永不达阈值 —— 漏报方向。折叠口径与 index.js 的
 * CASE_INSENSITIVE 和 measureDirs 一致；Linux 上 `/Work/A.js` 与 `/work/a.js` 是两个文件。
 * 下面两条也是「与 intent 侧对齐」而不是「好看」：
 *   · **去尾斜杠**：`session.header.cwd` 允许带尾分隔符（`C:/work/`），而扫描拼键
 *     用的是 `${dir}/${name}` —— 不先削平就会得到 `C:/work//a.js`，与 intent 侧的
 *     `C:/work/a.js` 永不相等。同一处写入于是算两次，C 的阈值 4 被折算成 2（P1-1）。
 *   · **压重复斜杠**：保留开头的 UNC `//`，只压非首字符处的重复斜杠；
 *     `C://work` / `C:/work//a.js` 这类拼接产物照旧修好。
 */
export function normWatchPath(path) {
  const posix = String(path ?? '').replace(/\\/g, '/')
  // 压重复斜杠时**保留开头的 `//`**：UNC 路径（`//server/share/a.js`）折成
  // `/server/share/a.js` 之后仍然是个绝对路径，但语义已经变了；只在非首字符处折叠。
  const collapsed = posix.replace(/([^/])\/{2,}/g, '$1/')
  const trimmed = collapsed.replace(/\/+$/, '')
  // 整条路径就是根（`/`）时别折成空串：join 出来的 `"" + "/a.js"` 虽然也对，
  // 但日志里出现空串会让「根目录」与「路径没拿到」看起来一样。
  const unrooted = trimmed.length === 0 && collapsed.length > 0 ? '/' : trimmed
  return WATCH_FOLDS_CASE ? unrooted.toLowerCase() : unrooted
}

/**
 * 扫一遍工作区，返回 `{ entries: Map<path, {size, mtimeNs, hash?}>, truncated, aborted }`。
 *
 * 不追符号链接，不写文件。元数据（readdir + stat）决定哪些路径变了；内容哈希只给
 * 「热文件 / 上一代已有指纹 / 上一代之后变过或新出现」的路径，用来抓住元数据看不见的
 * 同长度同 mtime 改写。要跨扫描抓住它，调用方必须把上一代 entries 作为 `previous` 传入。
 *
 * 三种提前结束，语义必须分清（调用方的处置完全不同）：
 *   · `truncated` —— 撞到 maxFiles / maxDepth，是**结构性的**：换一步再扫也一样，
 *     所以调用方按会话记忆降级，不再重试；
 *   · `aborted` —— 撞到 deadlineMs，是**时间性的**：这一次慢了不代表下一次也慢，
 *     所以调用方**丢弃**这份结果（它缺文件，拿去 diff 会把没扫到的全判成删除），
 *     保留旧基线，下一步重试；
 *   · 抛错 —— 根目录不可读时向上抛，调用方按 scan-failed 显式降级，不能把空快照
 *     当成「工作区真的没有文件」；子目录不可读仍跳过该分支（尽力扫描）。
 */
export async function scanWorkspace(root, options = {}) {
  const {
    exclude,
    maxFiles = 20000,
    maxDepth = 12,
    readdir,
    stat,
    open,
    // 时间预算：**扫描过程中**就检查，而不是扫完再看耗时。
    // 0.4.0 的做法是 `await scanWorkspace(...)` 之后判 `elapsed > budget` ——
    // 于是「超预算」这个结论本身没有上限：20000 个文件的最坏路径要先付完约 4 s
    // 才拿到判决书，而 pre-step 是每一步都跑的路径。传 0 / 不传 = 不设限。
    deadlineMs = 0,
    // 调用方自己的审计日志 / 归档路径（规范化后）：它们不是模型的工作区写入。
    skipPaths,
    // 每处理多少个 dirent 看一次表。用计数而不是每个都 Date.now()：
    // 一次 now() 约 20 ns，但热路径上几十万次也是白花钱。
    deadlineCheckEvery = 64,
    // 热窗口：mtime 落在这段时间内的文件额外算一次内容指纹。
    // 默认 3 秒 —— 覆盖「连续几步快速改同一个文件」，而正常编辑的间隔远大于它。
    hotWindowMs = 3000,
    // 参与热哈希的最大文件尺寸。超过就只取首尾片段（见 probeHash）。
    hotHashMaxBytes = 8 * 1024 * 1024,
    // 上一代快照的 entries。传了它，内容指纹才是跨扫描的状态而不是一次性的时间采样：
    // 上一代有 hash 的继续算；上一代之后元数据变过或新出现的路径补算。
    // 首次建基线没有上一代，仍只热哈希（不给整棵工作区付全量读盘的成本）。
    previous
  } = options
  // 缺 fs 注入就**当场抛错**，不要静默返回空快照（P1-12）。
  //
  // 旧行为：`readdir` 是 undefined 时 `await readdir(...)` 抛 TypeError，
  // 而下面那个 `catch { continue }` 把它当成「目录不存在/没权限」吞掉 ——
  // 于是 scanWorkspace 一路 continue 到底，返回一个 **entries 为空**的快照。
  // 调用方拿它当基线，下一步 diff 全是「删除」，或者干脆什么都看不见；
  // 日志里没有任何异常，面板显示 L1 正常，实际整条通道静默失明。
  // 这是最坏的失败方式：不报错、不降级、只是不再看见。
  // 抛错会走 scanForWrites 的 `catch` → `watch-degraded reason=scan-failed`，
  // 面板与日志都能立刻看出「L1 挂了」，而不是以为它在工作。
  if (typeof readdir !== 'function' || typeof stat !== 'function') {
    throw new TypeError(
      'scanWorkspace: 缺少 fs 注入（readdir/stat 必须是函数）。' +
        '生产路径用 defaultIo()，测试请显式传 { readdir, stat, open }。'
    )
  }
  const nowNs = BigInt(Date.now()) * 1000000n
  const hotBefore = nowNs - BigInt(Math.max(0, hotWindowMs)) * 1000000n
  const entries = new Map()
  // root 先过 normWatchPath：调用方可能给 `C:/work/`（尾分隔符），
  // 而键是 `${dir}/${name}` —— 不削平会得到 `C:/work//a.js`，与 intent 侧的键
  // 永远对不上，同一处写入算两次（P1-1）。削平放在这里，扫描内部就只有一个形状。
  const rootPath = normWatchPath(root)
  const pending = [{ dir: rootPath, depth: 0 }]
  let visits = 0
  let truncated = false
  let aborted = false
  const startedAt = deadlineMs > 0 ? performance.now() : 0
  let checkedAt = 0

  while (pending.length > 0) {
    const { dir, depth } = pending.pop()
    let dirents
    try {
      dirents = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      // 根都拿不到（cwd 不存在 / 权限不足）不是「空工作区」：必须抛给调用方降级。
      // 子目录消失或没权限只影响那一支，继续扫其余目录。
      if (depth === 0) throw error
      continue
    }
    for (const dirent of dirents) {
      if (deadlineMs > 0 && ++checkedAt >= deadlineCheckEvery) {
        checkedAt = 0
        if (performance.now() - startedAt > deadlineMs) {
          aborted = true
          pending.length = 0
          break
        }
      }
      const abs = dir.endsWith('/') ? `${dir}${dirent.name}` : `${dir}/${dirent.name}`
      if (dirent.isDirectory()) {
        if (SKIP_DIRS.has(dirent.name)) continue
        // 点目录不是一刀切。
        //
        // 旧实现是 `if (dirent.name.startsWith('.')) continue` —— 整棵跳过**所有**
        // 点目录，而 intent 侧只按 SKIP_DIRS 排除。两侧对同一次写入给出相反结论：
        //   · `.github/workflows/ci.yml`、`.vscode/settings.json`、`.mindmaps/x.md`
        //     是真实项目文件，intent 侧照常计入盲改，L1 却永远看不见它们 ——
        //     改 CI 配置会持续推高 blindWrites，永远等不到 L1 的复核（误报）；
        //   · 更糟的是漏报：`sed -i` 改 `.github/workflows/ci.yml` 这类 intent
        //     看不见的写入，本来就是 L1 存在的唯一理由，点目录一跳过就彻底静默。
        //
        // 新口径按「这个目录里的文件算不算你的工作」判断，而不是按名字开头是不是点：
        // DOT_SKIP_DIRS 里的（缓存、工具状态、虚拟环境、版本库）两侧都不算，其余照扫。
        // 名单从 SKIP_DIRS 推导，不另起一份 —— 0.4.0 的教训就是两侧各写一份必然漂移。
        if (DOT_SKIP_DIRS.has(dirent.name)) continue
        if (depth + 1 > maxDepth) {
          truncated = true
          continue
        }
        pending.push({ dir: abs, depth: depth + 1 })
        continue
      }
      if (!dirent.isFile()) continue
      const path = normWatchPath(abs)
      if (exclude !== void 0 && exclude.test(path)) continue
      if (skipPaths?.has(path)) continue
      visits += 1
      if (visits > maxFiles) {
        truncated = true
        pending.length = 0
        break
      }
      let meta
      try {
        // `bigint: true` 不是为了大文件，而是为了**纳秒 mtime**。
        //
        // 毫秒精度会漏掉最典型的一类快速写入：同一文件、同一长度、同一毫秒内
        // 连改两次（`sed -i` 循环改 `#fff` → `#eee`、批量替换同长度 token）。
        // size 与 mtimeMs 都相同 → diff 认为没变 → 整批写入消失。
        // 那是漏判方向，正是这次要根治的那一类。
        meta = await stat(abs, { bigint: true })
      } catch {
        continue
      }
      const entry = { size: meta.size, mtimeNs: meta.mtimeNs }
      // 文件指纹的续期与补种。
      //
      // 为什么非补不可（实测，不是推测）：Windows 的 mtime 是**懒更新**的。
      // 同一个文件在极短时间内连续写两次、且长度相同时，第二次的 mtimeNs 可能与
      // 第一次**逐位相同** —— 实测连写 b/c/d/e 五个一字节内容，d 与 e 的
      // mtimeNs 都是 1796958104514075200n。那个形态下 size + mtime 完全看不见，
      // 整批 `sed -i` 循环改同长度 token 就是这么丢的。
      //
      // 但指纹不能只在 `mtime 还热` 时算：
      //   · 旧实现每一步独立拿 Date.now() 当判据。基线在热窗口里算了 hash，
      //     三秒后下一代不满足条件就不算；而 diff 要求两代都有 hash 才比较 ——
      //     已经拿到的人口下一秒就作废，同 length 同 mtime 的改写照样漏。
      //   · 反过来，基线时已经冷的文件没有 hash。它随后一次正常写入更新了 mtime，
      //     若下一代扫描时它又冷了，这一代不补 hash，下一次保持 mtime 的改写仍无上一代可比。
      // 现在按三代关系决定（previous = 上一代 entries）：
      //   (a) 上一代有 hash → 这一代继续算，供下一代逐位比较；
      //   (b) 上一代没有、但元数据变了或路径新出现 → 这次仍靠 size/mtime 判 changed，
      //       同时补上 hash 供下一代使用；
      //   (c) 没有上一代（首次基线）→ 只给 mtime 落在热窗口里的文件算，控制冷启动成本。
      //
      // 成本：一旦某路径进入 (a)/(b)，以后每次扫描都要读它（小文件全读、大文件首尾片段）。
      // 这是看见「同 mtime 改写」必须付的代价；deadlineMs 仍负责在失控前停下并降级。
      // 已知边界：冷基线里从没热过、也从没改过元数据的文件没有 hash；
      // 若它的第一次改写就同时保持 size 与 mtime（utimes 回拨/移植旧文件），
      // 仍然只能靠元数据，看不见内容。要覆盖它就得在基线全量哈希，成本不合算。
      const before = previous === void 0 ? void 0 : previous.get(path)
      const carried = before?.hash !== void 0
      const changedOrNew =
        previous !== void 0 &&
        (before === void 0 || before.size !== meta.size || before.mtimeNs !== meta.mtimeNs)
      if (open !== void 0 && (meta.mtimeNs >= hotBefore || carried || changedOrNew)) {
        try {
          entry.hash = await probeHash(abs, meta.size, open, hotHashMaxBytes)
        } catch {
          // 读不了就不给哈希：diff 退化成 size + mtime，不会因此多算。
        }
      }
      entries.set(path, entry)
    }
  }

  return { entries, truncated, aborted }
}

/**
 * 两代指纹之间的差异 = 这一段时间里**工作区真的变了**的路径。
 *
 * 口径是 `size + mtimeNs`（纳秒），不读内容：
 *   · mtime 变了而 size 没变 → 仍然算一次写入。那个方向会多算（编辑器自动保存、
 *     no-op 重写），而多算的代价只是 C 提前一次开口 —— 与「整条通道失明」相比
 *     完全可以接受；
 *   · size 与 mtimeNs 都没变 → 没有元数据变化。对「同长度、同纳秒」的两次写入，
 *     Windows 的懒更新 mtime 实测会漏（不是注释旧稿以为的「不可达」）；所以
 *     scanWorkspace 必须收到 previous，让两代都能拿到内容指纹（见 scan 内的续期规则），
 *     这里两代都有 hash 且不同就判 changed。没有 previous 或指纹缺失时退化为元数据比较。
 *
 * 删除**不算**「改」：它单独落在 `removed` 里，不进 `changed`。
 *
 * 为什么必须分开：`changed` 会被 `noteWrite` 逐条计入 `blindWrites`，而 C 的语义是
 * 「你写了一堆没验证过的新内容」。删文件不是新内容 —— 它恰恰经常是收尾清场
 * （`AGENTS.md` C2 要求的那一步）。0.4.3 的真机误报就出在这里：
 *   step 15 `rm -f .probe_body*.py pipeline/pipe.py.bak-20261213`（删 5 个临时文件）
 *   step 16 diff → `writes=5 blind=5` → 越过阈值 → 开口
 *   「自上次测量以来已经变更了 5 处，中间没有跑过任何验证」。
 *
 * 反方向的顾虑（「真做重构删模块时会不会漏报」）不成立：删掉模块之后，引用它的
 * 那些文件的**内容**照样会变，那些变化仍然进 `changed`，C 仍然会开口。
 * 而按命令文本识别 `rm` 会漏 `python -c "os.remove(…)"`、`git clean -fd`、
 * `Set-Content` 覆盖成空文件这一整族 —— 口径必须落在「结果」而不是「命令」上。
 *
 * 返回 `{ changed, removed }`：调用侧对两者**不同对待**（removed 只记日志与解除
 * 交付态，不推盲改计数）。保留在同一个返回值里，是为了让「这一步到底动了什么」
 * 只有一个来源，不必扫两遍。
 */
export function diffWorkspace(prev, next) {
  const changed = []
  const removed = []
  for (const [path, meta] of next) {
    const before = prev.get(path)
    if (before === void 0 || before.size !== meta.size || before.mtimeNs !== meta.mtimeNs) {
      changed.push(path)
      continue
    }
    // size 与 mtime 都相同，但两代都有内容指纹且不同 → 真的改了。
    // 这正是 Windows 懒更新 mtime 掩盖掉的那一类（同长度、同 tick 的连续写入）。
    if (meta.hash !== void 0 && before.hash !== void 0 && meta.hash !== before.hash) {
      changed.push(path)
    }
  }
  for (const path of prev.keys()) {
    if (!next.has(path)) removed.push(path)
  }
  return { changed, removed }
}

/**
 * 一个文件的内容指纹：小文件全读，大文件只读首尾各一段。
 *
 * 全读 152 MB 的 PNG 每一步都跑一遍是不可接受的（那是 poster-frank 那次会话的
 * 真实规模）。但对「大文件被改了一个字节」的场景，首尾片段足够 —— 何况大文件的
 * 重写几乎必然同时改 size（位图、PDF、压缩包）。
 *
 * 返回 `size:首段:末段` 的十六进制摘要，够短、可比、无需存内容。
 */
async function probeHash(abs, size, open, maxBytes) {
  const { createHash } = await import('node:crypto')
  const hash = createHash('sha1')
  const handle = await open(abs, 'r')
  try {
    const total = Number(size)
    // 循环读满目标字节数（或读到 EOF），只哈希实际读到的字节：
    // 短读或文件在 stat 后被截断时，allocUnsafe 未填充尾部是脏内存，哈希值不可复现。
    const readFilled = async (buf, position) => {
      let offset = 0
      while (offset < buf.length) {
        const { bytesRead } = await handle.read(buf, offset, buf.length - offset, position + offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      return buf.subarray(0, offset)
    }
    if (total <= maxBytes) {
      const buf = Buffer.allocUnsafe(total)
      if (total > 0) hash.update(await readFilled(buf, 0))
      else hash.update(buf.subarray(0, 0))
    } else {
      const chunk = 256 * 1024
      const head = Buffer.allocUnsafe(chunk)
      hash.update(await readFilled(head, 0))
      const tail = Buffer.allocUnsafe(Math.min(chunk, total - chunk))
      hash.update(await readFilled(tail, total - tail.length))
    }
  } finally {
    await handle.close()
  }
  return hash.digest('hex')
}

/** 真实 fs 绑定。测试要打桩时直接传 `{ readdir, stat, open }`。 */
export async function defaultIo() {
  const fs = await import('node:fs/promises')
  return { readdir: fs.readdir, stat: fs.stat, open: fs.open }
}
