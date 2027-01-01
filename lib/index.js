import { appendFile, mkdir, readFile, rename, stat } from 'node:fs/promises'
import { readFileSync, existsSync } from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { dirname, join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { registerPanel, compactLogLine } from './panel.js'
import {
  messageText,
  metaMessageText,
  estimateTokens,
  injectionQuoteRatio,
  parseSelfReport
} from './text.js'
import { scanWorkspace, diffWorkspace, normWatchPath, defaultIo, SKIP_DIRS, DOT_SKIP_DIRS } from './watch.js'
import { ExecutionLedger } from './execution.js'
import { trialArmFor, DEFAULT_TRIAL_SALT } from './trial.js'
import { createSemanticBridge, planSnippetOf, hashText, resolveSemanticEntry } from './semantic.js'

/**
 * dsh-better-debug — 卡住闸门的代码版。
 *
 * 背景：方法论（Mnemon `d713a6e6`）与 `stuck-gate` 技能都是**自觉条款**——
 * 模型得先想起来自己卡住了，条款才会生效。可「想不起来」正是卡住时的症状本身。
 * 这个插件把其中**能被事件证明**的部分升级成代码闸门：不看模型说了什么，
 * 只看它做了什么。
 *
 * 三个信号（用户 2026-11-06 定稿：只做 1+2+4，收尾清零归 dsh-turn-cleanup）：
 *   A 同一文件重复盲改 —— `fs/write|edit|delete-intent` 按路径计数「自上次测量以来」，第 N 次（默认 4）
 *   B 同一错误 episode —— 工具 + 目标 + 归一化指纹三者相同，第 N 次（默认 2）
 *   C 改完不测量又动手 —— 盲改 N 处没测量只进入 armed（默认 4），**下一次写入之后**才说
 *
 * v0.2 的四处语义修正（依据 2026-11-14 评审）：
 *   1. 「工具被调用」≠「测量完成」：`ops_bash` 先按命令/描述判是不是测量，
 *      且只在**结果返回后**才清零盲改计数 —— `edit → ls → edit → edit` 不再被洗白。
 *   2. 测量是**意图 + 结果**两段：`exitCode != 0` 的失败测试仍然是有效测量（它给了新事实）。
 *   3. C 不再按步数闹钟打断阅读：arm 之后要等**真的又写了一次**才开口。
 *   4. B 按 episode 计数（工具 + 目标 + 指纹），一次无关搜索不再永久关掉全部 B 提醒。
 *
 * 不做的事：
 *   - 不做「我猜是」措辞检测（插件看不见模型内心独白，留给 skill 自检）
 *   - 不做收尾探针清零（归 dsh-turn-cleanup）
 *   - 不用 `{kind:'reject'}`（那会把整个 turn 变成 no-op），只往 messages 尾部追加一条
 *   - 不对子会话生效（`origin === 'subagent'` 或 `delegationDepth > 0` 直接跳过）
 *   - 不做 no-op 写入判定：intent 只带 freshness token（`createIfAbsent` /
 *     `replaceIfVersion`），不带内容。`tool/result.meta.diffs` 能事后判「diff 为空」，
 *     但真机 5327 次带 diffs 的写入里 no-op 只有 1 次，不值得为它加一条判据。
 *
 * D 段例外（AGENTS.md）：读出本 turn 最后一条用户原话，命中「别搜 / 直接改 / 不用搜」
 * 这类**祈使句**就整 turn 静音 —— 用户显式要求硬来的时候不再提醒。唯一例外是 M
 * （同一个做法已经失败 N 次）：那说的不是「你没验证」，而是「这条路走不通」，
 * 恰恰在最想硬来的时候最该说。描述性说法（「我快速试一下这个假设」）不算。
 *
 * 幂等：同一局面不重复念；拿到有效测量后重新武装，再犯可以再说一次，
 * 但每 turn 有总预算（默认 3 次）。
 */

export const name = 'dsh-better-debug'
// 一个都不声明 —— 这是刻意的。
//
// cordis 的 `Fiber._refresh()` 只要 `inject` 里有一个服务拿不到，就把 epoch 置成
// INACTIVE 并**直接不执行 apply**：没有报错、没有日志、插件在面板里看起来"装上了"，
// 实际一行代码都没跑。`skills` 由 `@deepseek-ai/dsh-skill` 提供，用户裁剪过的
// profile、别的发行版、或只是没启用那个包时，它就不在 —— 而闸门本身根本不需要它。
//
// 所以两个可选服务（skills / webServer）都改用 `ctx.inject([...], cb)` 动态订阅：
// 服务在就挂上，不在就只是少一个可选功能，闸门照常工作。
export const inject = []

/** 自带技能的名字。注入文本里写的就是它，改这里要同步改 assets 与 text.js。 */
const BUNDLED_SKILL_NAME = 'stuck-gate'
const BUNDLED_SKILL_RANK = 600 // = BUNDLED_SKILL_RANK，与 dsh-skill-office 一致
const ASSET_ROOT = fileURLToPath(new URL('../assets/', import.meta.url))

/**
 * 默认日志文件名。**不能**用 `${name}.log`（那是 `dsh-better-debug.log`）：
 * 文档、面板、老用户手配的路径都写 `better-debug.log`，两处不一致时
 * 用户按文档去翻目录会扑空，而且旧测试的 `endsWith('better-debug.log')`
 * 对 `dsh-better-debug.log` 也成立 —— 断言绿着，文件却不在文档说的位置。
 */
const DEFAULT_LOG_NAME = 'better-debug.log'

/** 全局调用一次就能拿到外部先验的那些工具。 */
export const SEARCH_TOOLS = new Set([
  'web_search',
  'research',
  'advanced_search',
  'multi_search',
  'platform_search',
  'domain_search',
  'cache_search',
  'video_search'
])

/**
 * 语义上「一定在测量」的工具，不需要再看参数。
 *
 * `lsp_diagnostics` 是**宿主可选**的：它由 dsh-lsp-actions 提供，不是每个装了这个插件的人
 * 都有（本机 2026-11-24 已卸载）。留在集合里没有代价 —— 集合只回答「这个名字出现时算不算测量」，
 * 工具根本不存在时这条判定永远不会被问到；而哪天宿主真装了它，分类天然就是对的。
 * 需要小心的是**文案**：别把可选工具写成模型的首选回路（见 lib/text.js 的 A 动作）。
 */
export const HARD_MEASURE_TOOLS = new Set(['lsp_diagnostics', 'verify', 'run_tests', 'run_test'])

/** 要按参数再判一次的工具（`ops_bash` 既能跑测试也能 `ls`）。 */
export const SOFT_MEASURE_TOOLS = new Set(['ops_bash', 'bash', 'shell', 'pwsh'])

/**
 * 会改动仓库那类工具。
 *
 * `delete` 也在这里：它走 `fs/write-intent`（`dsh-tool-fs`），写入侧本来就被 intent 兜住，
 * 但分类漏了它就会让 `lastAction` 与面板把一次真实的删除显示成 `other`。
 */
export const EDIT_TOOLS = new Set(['edit', 'write', 'ops_write', 'str_replace', 'apply_patch', 'notebook_edit', 'delete'])

/**
 * 只读工具：读文件、列目录、按模式找文件。
 *
 * 名单只有一个用途：`classifyTool` 把它们归进 `read` 桶，让面板的动作分布如实。
 * 它们**不是**转向动作 —— 读文件只取得本地现状，既不是新的外部事实也不是验证结果，
 * 所以 tool/call 处理里读文件不记 `change`、也不清 `futile`（F4 起）。
 */
export const READ_TOOLS = new Set([
  'read',
  'ops_read_files',
  'ops_inspect_local_file',
  // `ops_` 前缀的同族：本机实际在用的是这两个，只有裸 `grep`/`glob` 时
  // 1 418 次真实读动作（ops_grep 1 263 + ops_glob 155）全部落进 `other`，
  // 而同一个调用包进 `run_code` 里反而被认成转向 —— 不能靠「包一层」才认账。
  'ops_grep',
  'ops_glob',
  'glob',
  'grep'
])

/**
 * 默认「这条命令算测量」的判据。
 *
 * 误判的两个方向都真实存在：把 `ls` 当验证会**漏报**盲改（v0.1.2 的问题）；
 * 把 `npm test` 当验证则可能**误报**「你在打通关」——所以判据要窄，
 * 且宁可漏判（不说）也不要错判（乱说）。用户可用 `measureCommands` 覆盖。
 *
 * **0.3.9 把整张表从「子串」改成「命令头」。** 旧版每个条目都是无锚点的子串正则，
 * 于是 `cat package.json | grep jest`、`ls node_modules/.bin/tsc`、
 * `npm install eslint --save-dev`、`git log --grep=pytest`、`echo "run pytest later"`
 * **全部**被判成测量（实测 7 条里 6 条误判）——而测量是唯一能把 C 的盲改计数清零、
 * 把 A 重新上膛的动作，等于给了「改 N 处没验证」一条一行 `cat` 的洗白路径。
 *
 * 现在每条都锚在**命令头**（`^` + 可选 `cd X &&` 前缀），管道/重定向的下游一律不算
 * （下游是「读结果」，不是「跑验证」）。新增的判据一律照这个形状写。
 *
 * 一个特例：`git diff --stat` 被移出默认值。它是**只读统计**，不改工作区、
 * 不产生任何新事实，把它算成验证等于「看一眼改动就算测过了」。如果确实有人依赖它，
 * 放进 `cfg.measureCommands` 的用户追加项，不要留在默认值里。
 */
const MEASURE_HEAD = [
  // 包管理器脚本：`npm test` / `pnpm run lint` / `yarn build` / `bun test`
  '(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?(?:test|verify|check|lint|typecheck|build)\\b',
  // 直接调 runner：`npx jest` / `vitest run` / `tsc --noEmit` / `eslint .`
  '(?:npx\\s+)?(?:jest|vitest|mocha|pytest|tsc|eslint|mypy|ruff)\\b',
  // `ruff check` 的 `check` 是可选的（`ruff .` 也合法），单独列出来避免上面那条漏。
  'ruff\\s+(?:check\\b)?',
  // 语言自带的测试入口
  'node\\s+--test\\b',
  // `node --check f.js`：只解析、不执行，是**语法验证**。
  //
  // 0.3.9 把整张表改成命令头锚点后漏了这一条，于是出现粒度倒挂：`npm run check`
  // （内容就是逐个 `node --check`）算测量，而逐个跑 `node --check` 不算 ——
  // 一条命令跑 24 个文件算 1 次，分 24 条跑算 0 次。方向是漏认，代价是闸门在
  // 真做过语法验证之后仍然开口（误报）。这也是本插件开发者最常用的 red 信号。
  //
  // 只认 `--check` / `--check=` 这一种**只解析不执行**的形态：`--inspect` /
  // `--watch` / `-e` 都不在这里，不许被顺带认成验证。
  'node\\s+--check(?:=|\\s|$)',
  'node\\s+test[/\\\\]',
  'python\\s+-m\\s+(?:pytest|unittest)\\b',
  'go\\s+(?:test|vet|build)\\b',
  'cargo\\s+(?:test|check|clippy|build)\\b',
  'dotnet\\s+(?:test|build)\\b'
].join('|')

/**
 * 命令头：允许 `cd X && ` 这种常见前缀，也允许 `sudo`/`env` 之类的前导词。
 *
 * 不允许多条命令串联（`a && b` 里的 `b` 不算）——`npm test && ls` 里的 `ls` 不是测量，
 * 而 `cd proj && npm test` 里的 `npm test` 是。判据只看**第一条**命令。
 */
export const DEFAULT_MEASURE_COMMANDS = new RegExp(
  '^\\s*(?:(?:cd|pushd)\\s+(?:\"[^\"]*\"|\'[^\']*\'|\\S+)\\s*&&\\s*)?' +
    '(?:' + MEASURE_HEAD + ')',
  'i'
)

// 管道/重定向的下游不需要单独的守卫：命令头锚点已经天然挡住它。
// `cat x | grep jest` 的命令头是 `cat`（不在白名单）→ false；
// `npm test | grep FAIL` 的命令头是 `npm test` → true，而整条命令确实跑了测试。
// 两者都正确，多一条 MEASURE_PIPE_GUARD 反而是永不触发的死代码（lint 会报）。

/**
 * 命令本身看不出来时，退一步看模型的 `description`（ops_bash 必填）。
 * 这是「自称在测量」，弱于命令，但比把 `ls` 当验证强。
 */
const DEFAULT_MEASURE_INTENT = '验证|测试|复现|统计|测量|诊断|跑一遍|看看结果|verify|test|repro|measure|diagnos'

/**
 * 「运行一个探针脚本」也算测量 —— 但只认探针语义的文件名。
 *
 * stuck-gate 的标准动作是「写一个几秒能跑完、当前就 red 的最小探针，然后跑它」，
 * 真机上的形态是 `python _probe_body.py`、`node probe.mjs`、`pwsh -File .\verify.ps1`：
 * 命令里一个白名单关键词都没有，于是 0.3.8 之前一条 measure 行都记不上。
 * 2026-12-02 13:17 那次 C 提醒就是这么漏掉的 —— 模型刚写完 `_probe_body.py`
 * 并立刻运行（拿到了「末尾有空段落」这个新事实），插件仍报 `measured=no`。
 *
 * 判据仍然要窄，两道闸一起过才算：
 *   1. 被执行的必须是**脚本文件**（带源码扩展名，且前面紧挨着解释器）；
 *   2. 文件名去扩展名后带探针语义（probe / diag / verify / check / test …）。
 * 跑 `_rewrite_b.py` 这类改写脚本不算 —— 它不产生新事实，认了等于把 C 洗白；
 * `grep _probe_body.py` 这类**读**探针也不算 —— 那正是「把 ls 当验证」的翻版。
 * 用户可用 `measureScripts` 覆盖。
 */
const DEFAULT_MEASURE_SCRIPTS =
  '(?:^|[._\\- ])(?:probe|diag|diagnose|verify|check|measure|bench|repro|inspect|ana|assert|test|spec)(?:[._\\- ]|$)'

/**
 * 会「跑一个脚本文件」的解释器。判据是 basename 去扩展名后的词干 ——
 * 真机上解释器经常带全路径且带 `.exe`（`…/dependencies/python/python.exe`）。
 */
const SCRIPT_RUNNERS = new Set([
  'py', 'deno', 'bun', 'tsx', 'ts-node', 'ts-node-esm', 'cmd', 'ksh',
  'ruby', 'perl', 'php', 'lua', 'rscript', 'julia', 'dotnet', 'java', 'groovy'
])
const PYTHON_PROBE_BOOL_FLAGS = new Set(['-u', '-B', '-E', '-s', '-S', '-I', '-P', '-O', '-OO', '-q', '-b', '-d', '-v'])
const PYTHON_PROBE_VALUE_FLAGS = new Set(['-W', '-X'])
const NODE_PROBE_BOOL_FLAGS = new Set([
  '--enable-source-maps', '--no-warnings', '--trace-warnings', '--throw-deprecation', '--trace-deprecation',
  '--trace-uncaught', '--trace-exit', '--abort-on-uncaught-exception', '--preserve-symlinks',
  '--preserve-symlinks-main', '--no-deprecation', '--pending-deprecation', '--experimental-vm-modules',
  '--experimental-strip-types', '--experimental-transform-types', '--openssl-legacy-provider'
])
const NODE_PROBE_VALUE_FLAGS = new Set([
  '--require', '-r', '--import', '--loader', '--experimental-loader', '--env-file', '--env-file-if-exists',
  '--conditions', '-C', '--title'
])
const PWSH_PROBE_BOOL_FLAGS = new Set(['-nologo', '-noprofile', '-noninteractive', '-sta', '-mta', '-noexit'])
const PWSH_PROBE_VALUE_FLAGS = new Set([
  '-executionpolicy', '-ep', '-windowstyle', '-workingdirectory', '-configurationname', '-outputformat',
  '-inputformat', '-custompipename'
])
const SHELL_PROBE_FLAGS = new Set(['e', 'u', 'x', 'v', 'f', 'k', 'm', 'a', 'b', 'l', 'p', 'r'])

/** 解释器的启动参数必须逐个认识；未知 flag 一律拒绝，宁可漏认也不把 --version / -c 当执行探针。 */
function probeInvocationMatches(tokens, cfg) {
  if (tokens.length < 2) return false
  const head = commandBaseName(tokens[0].text)
  const args = tokens.slice(1)
  if (/^(?:python(?:\d+(?:\.\d+)?)?|pypy(?:3)?)$/.test(head)) {
    for (let i = 0; i < args.length;) {
      const t = args[i].text
      if (t === '--') return args[i + 1] !== void 0 && probeScriptName(args[i + 1].text, cfg)
      if (t === '-' || t === '-c' || t === '-m' || t === '--version' || t === '--help' || t === '-h' || t === '-V') return false
      if (PYTHON_PROBE_BOOL_FLAGS.has(t)) { i += 1; continue }
      if (PYTHON_PROBE_VALUE_FLAGS.has(t)) { i += 2; continue }
      if (/^-[WX].+/.test(t)) { i += 1; continue }
      if (t.startsWith('-')) return false
      return probeScriptName(t, cfg)
    }
    return false
  }
  if (head === 'node' || head === 'nodejs') {
    for (let i = 0; i < args.length;) {
      const t = args[i].text
      if (t === '--') return args[i + 1] !== void 0 && probeScriptName(args[i + 1].text, cfg)
      if (!t.startsWith('-')) return probeScriptName(t, cfg)
      const eq = t.indexOf('=')
      const name = eq < 0 ? t : t.slice(0, eq)
      if (NODE_PROBE_BOOL_FLAGS.has(name) && eq < 0) { i += 1; continue }
      if (NODE_PROBE_VALUE_FLAGS.has(name)) {
        if (eq >= 0) { i += 1; continue }
        if (i + 1 >= args.length) return false
        i += 2
        continue
      }
      return false
    }
    return false
  }
  if (head === 'pwsh' || head === 'powershell') {
    for (let i = 0; i < args.length;) {
      const t = args[i].text.toLowerCase()
      if (t === '-file' || t === '-f') return args[i + 1] !== void 0 && probeScriptName(args[i + 1].text, cfg)
      if (PWSH_PROBE_BOOL_FLAGS.has(t)) { i += 1; continue }
      if (PWSH_PROBE_VALUE_FLAGS.has(t)) { i += 2; continue }
      if (t.startsWith('-')) return false
      return probeScriptName(args[i].text, cfg)
    }
    return false
  }
  if (head === 'bash' || head === 'sh' || head === 'zsh' || head === 'dash' || head === 'fish' || head === 'ksh') {
    for (let i = 0; i < args.length;) {
      const t = args[i].text
      if (t === '--') return args[i + 1] !== void 0 && probeScriptName(args[i + 1].text, cfg)
      if (t === '--version' || t === '--help') return false
      if (/^--[a-z-]+$/.test(t)) {
        if (['--noprofile', '--norc', '--posix', '--restricted', '--login'].includes(t)) { i += 1; continue }
        return false
      }
      if (/^-[A-Za-z]+$/.test(t)) {
        const flags = t.slice(1)
        if ([...flags].some((ch) => !SHELL_PROBE_FLAGS.has(ch) && ch !== 'o')) return false
        i += 1
        if (flags.includes('o')) i += 1
        continue
      }
      if (t.startsWith('-')) return false
      return probeScriptName(t, cfg)
    }
    return false
  }
  if (head === 'cmd') {
    for (let i = 0; i < args.length;) {
      const t = args[i].text.toLowerCase()
      if (['/d', '/q', '/s', '/a', '/u', '/b'].includes(t)) { i += 1; continue }
      if (t === '/c' || t === '/k') return args[i + 1] !== void 0 && probeScriptName(args[i + 1].text, cfg)
      if (t.startsWith('/')) return false
      return probeScriptName(args[i].text, cfg)
    }
    return false
  }
  if (!SCRIPT_RUNNERS.has(head)) return false
  // 其余解释器只认裸的 `runner probe.ext`，不猜未列出的启动选项语义。
  return !args[0].text.startsWith('-') && probeScriptName(args[0].text, cfg)
}

/** `…/dependencies/python/python.exe` → `python`；`./x.mjs` → `x`。 */
function stemOf(word) {
  const base = String(word).replace(/\\/g, '/').split('/').pop() ?? ''
  return base.replace(EXT_TAIL, '').replace(/\.exe$/i, '')
}

/**
 * 这个脚本名带探针语义吗（去扩展名、只看 basename）。
 *
 * `cfg.measureScripts` 缺失时用默认值兜底：`isMeasurement` 是**导出的**公共判据，
 * 单测与外部调用方只传 `{measureCommands, measureIntent}`（test/sim.mjs 的 cfgLike
 * 就是两字段）。缺一个字段就 TypeError，等于把这个判据从公共 API 里弄坏。
 */
function probeScriptName(path, cfg) {
  const normalized = String(path).replace(/\\/g, '/')
  if (!EXT_TAIL.test(normalized.replace(/^\.?[\\/]+/, ''))) return false
  const pattern = cfg?.measureScripts ?? new RegExp(DEFAULT_MEASURE_SCRIPTS, 'i')
  return pattern.test(stemOf(normalized))
}

/**
 * 命令里有没有「解释器 + 探针脚本」这一对。
 *
 * 只认紧跟在解释器后面（跳过 `-NoProfile`/`-File`/`--flag` 这类选项）的那个脚本，
 * 不接受「命令行里随便某个 .py 长得像探针」—— 否则 `git commit -m "_probe.py"`
 * 或 `grep _probe_body.py` 都会变成测量。
 */
function runsProbeScript(command, cfg) {
  // 每段只看命令头（含 ENV 赋值与已知包装器之后的位置），不再在 echo/grep 的文本参数里找解释器。
  for (const segment of splitSegments(command)) {
    const tokens = splitCommandTokens(segment).filter((token) => !token.sep)
    const first = scriptCommandArgs(tokens)
    if (first >= 0 && probeInvocationMatches(tokens.slice(first), cfg)) return true
  }
  return false
}

/**
 * 不该计入「盲改」的路径：生成物、锁文件、日志、构建产物。
 *
 * 目录名单**不在这里重复**，从 `watch.js` 的 `SKIP_DIRS` 拼出来。0.4.0 两侧各写一份，
 * 结果 `target/`、`venv/`、`__pycache__/`、`vendor/` 只在扫描侧生效：L1 看不见这些
 * 目录里的写入，intent 侧照常计入 —— 同一次写入两条通道一个算一个不算，
 * C 的阈值变成「取决于你用哪个工具写」（P1-2）。
 *
 * 为什么是「扫描侧向 intent 侧看齐」而不是反过来：`SKIP_DIRS` 里的每一条都是
 * 「改它本来就不该触发『你有没有测』」的目录，两侧的语义判断本来就该一致；
 * 差异只可能来自漏抄。
 */
// 两侧共用一份名单：SKIP_DIRS（生成物 / 依赖）∪ DOT_SKIP_DIRS（点开头的工具目录）。
// 扫描侧已经在 DOT_SKIP_DIRS 上收口，intent 侧必须同步 —— 否则 `.next/x.json`
// 会被 intent 计入盲改、L1 又看不见，正是 B 类那个「同一次写入两条通道结论相反」。
const EXCLUDE_DIR_ALT = [...new Set([...SKIP_DIRS, ...DOT_SKIP_DIRS])]
  .sort()
  .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|')

const DEFAULT_EXCLUDE_PATHS = [
  `(^|[/\\\\])(${EXCLUDE_DIR_ALT})[/\\\\]`,
  '(^|[/\\\\])(package-lock\\.json|pnpm-lock\\.yaml|yarn\\.lock|bun\\.lockb)$',
  '\\.(log|lock|map|min\\.js)$'
].join('|')

/**
 * D 段例外：用户显式要求别折腾。
 *
 * 中英双语：仓库有 README.en.md，英文用户说 “just do it, skip the search” 时必须得到
 * 和中文用户一样的待遇。原来只有中文条目，同一句话换个语言就静音失效 —— 而静音失败
 * 的方向是「多提醒」，用户明确说了别折腾却继续被提醒，是最刺人的那种误报。
 *
 * 匹配纪律：宁窄勿宽。下面每条都要求祈使语气（直接改 / 别搜 / just do it / skip the
 * search），不匹配描述性用法（“我先搜一下再改” / “I searched before editing”）。
 * 误静音会让整个 turn 失去保护，比漏静音一次更贵。
 */
//
// 每条都必须**落在祈使位置**上，这是上面那条纪律的实现方式，也是 0.3.6 修的缺陷：
// 旧版把 `先试试` / `快速试` / `别折腾` / `不用搜` 裸放进来，实测 8 条描述性句子
// 全部命中（「我先试试复现一下」「我快速试一下这个假设」「不用搜索我也知道根因」
// 「这个文件我直接改过了」），整个 turn 因此静音 —— 恰好违反了本函数自己的注释。
// 现在：`不用搜(?!索)` 挡住「不用搜索」这种描述；`直接改` 后面必须**不是**完成态或
// 宾语化形态（`改过了` / `改完了` / `改一下这个函数` / `改了那一行`）；`先试试` 只认
// `先试试直接改`（`先试试改这个参数` 是「换个参数试试」这个假设，不是「别验证」）；
// `快速试` / `quick try` / 裸 `别折腾` 直接删掉 —— 它们描述的是「动作快慢」而不是
// 「别验证」，静音它们等于替用户取消保护。
//
// `直接改` 的 lookahead 在 0.3.9 从 `(?!过)` 扩到一整组：只挡「过」时，
// 「我已经直接改完了，你看看」「直接改了那一行，测试过了」「直接改一下这个函数」
// 三条**全都被判成祈使句**，整轮静音。这三条的共同点是「在陈述已经做的事 / 在做
// 具体改动」，没有一条是「授权跳过验证」—— 而 quiet 的语义只有后者。
const QUIET_PATTERN =
  /别搜(?!索)|不要搜|不用搜(?!索)|先别搜|直接改(?!过|了|完|好|一下|下|这|那|它)|别折腾了|先试试直接改|don'?t\s+(?:search|bother\s+searching)|no\s+need\s+to\s+search|skip\s+(?:the\s+)?search(?:ing)?|stop\s+searching|just\s+(?:do\s+it|edit|fix\s+it|make\s+the\s+change|change\s+it)/i

/**
 * O 记住多少个「绿过的失败指纹」。
 *
 * 太小会把交替振荡（A/B 两个断言互相踩）挤出窗口，太大则让很久以前的
 * 一次失败也被当成「回来了」。4 够覆盖 A/B/C 三个断言互相踩的常见形态。
 */
const RECENT_FAIL_LIMIT = 4
// M：无进展链的滑动窗口。锚点只保留最近几轮的失败集合，否则链条一长，锚点里
// 早就不再出现的旧目标会让「同一目标」恒不成立（修掉 A 之后停在 B 上打转反而不响）。
const NO_PROGRESS_WINDOW = 5

function toRegExp(source, fallback, onInvalid) {
  if (typeof source !== 'string' || source.trim().length === 0) return fallback
  try {
    return new RegExp(source, 'i')
  } catch (error) {
    // README 承诺「传入非法正则回退内置默认并记 warn」，但 catch 只 return 过。
    // 静默回退是最坏的一种：用户以为自己把 measureCommands 收窄了，实际还在用全量默认，
    // 于是「怎么还在误判」永远查不出来。这里必须把原串和错误一起吐出去。
    if (typeof onInvalid === 'function') {
      try {
        onInvalid(`invalid regex ${JSON.stringify(source)}: ${error?.message ?? error}`)
      } catch {}
    }
    return fallback
  }
}

/**
 * `excludePaths` 专用：用户给的正则**并集**内置默认，而不是整体替换。
 *
 * 为什么不能替换（P1-11）：这个键的语义是「别把这些当我的代码」，而内置默认
 * 排除的是 `node_modules` / 锁文件 / `*.log` / `*.map` 这类**任何项目都成立**
 * 的东西。用户只要写一个自己的生成目录（`excludePaths: '(^|/)gen/'`），
 * 默认那一条就整体失效 —— 实测 `dist/` `__pycache__/` `target/` 全部回到
 * 「算盲改」的行列，一个构建产物就能把 blindWrites 推过线。
 * 而用户写这个键时想的是「再加一个」，不是「只留这一个」。
 *
 * 非法正则仍然回退默认并记 warn（与 toRegExp 同一纪律）。
 */
function toRegExpUnion(source, fallback, onInvalid) {
  if (typeof source !== 'string' || source.trim().length === 0) return fallback
  try {
    new RegExp(source, 'i')
  } catch (error) {
    if (typeof onInvalid === 'function') {
      try {
        onInvalid(`invalid regex ${JSON.stringify(source)}: ${error?.message ?? error}`)
      } catch {}
    }
    return fallback
  }
  // 两条规则都带 `i`，合并时用非捕获组，避免改变量词/分支的结合顺序。
  return new RegExp(`(?:${fallback.source})|(?:${source})`, 'i')
}

/** `~` / `~/x` → 家目录。用户手写配置时最爱用的写法，Windows 上也认。 */
function expandHome(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/**
 * 当前进程是不是测试进程。
 *
 * 判据取「显式环境变量」而不是嗅探 argv / 调用栈：后者在插件被 require 进
 * 别人的测试时也会命中，把真实用户的数据一起关掉。宁可少认（测试自己声明），
 * 也不要误认（把生产日志关掉 —— 那等于面板全空，比污染更难查）。
 */
function isTestProcess() {
  // `0` 是显式豁免：测试里要验证「默认路径长什么样」时用它关掉守卫。
  if (process.env.BETTER_DEBUG_TEST === '0') return false
  if (process.env.BETTER_DEBUG_TEST === '1') return true
  if (process.env.NODE_ENV === 'test') return true
  // 直接跑测试文件（`node test/panel.mjs`）是最常见的污染场景：
  // 这时没有 NODE_ENV，也没有 --test，但 argv[1] 就在 test/ 目录里。
  if (process.argv.includes('--test')) return true
  return process.argv.slice(1).some((arg) => /[\\/]test[\\/][^\\/]+\.(?:mjs|cjs|js)$/.test(String(arg)))
}

/**
 * 日志落到哪个文件。
 *
 * v0.2.0 之前默认是空字符串 = 完全不落盘。后果对新用户很致命：
 * 装完、重启、打开面板，**四张卡全是 0**，看起来像「插件根本没工作」——
 * 而想看到数据必须自己配一个绝对路径，绝大多数人不会配。
 * 默认必须开箱就有数据。
 *
 *   undefined / 没写     → $DSH_HOME/logs/better-debug.log（与 dsh-turn-cleanup 一致）
 *   "" 或 false（显式）  → 不落盘，留一个干净的退出闸（测试也用它）
 *   "~/x.log"           → 展开家目录
 *   "C:/x.log"          → 原样
 */
export function resolveLogFile(raw) {
  if (raw.logFile === false) return ''
  if (typeof raw.logFile === 'string') {
    const trimmed = raw.logFile.trim()
    if (trimmed.length === 0) return ''
    return expandHome(trimmed)
  }
  // 测试进程绝不写默认路径。
  //
  // 2026-11-28 就是这么被污染的：有人跑了一次没传 logFile 的 apply（走默认分支），
  // 3 526 行 fixture 混进生产日志，面板上「31.5% 的会话是测试」——
  // 更糟的是它们**看起来完全正常**，只是数字全错。默认路径是唯一一个
  // 「不写配置也会被写」的地方，所以守卫只能加在这里。
  // 显式传了路径的（测试通常传 tmpdir）不受影响。
  if (isTestProcess()) return ''
  // 目录要绝对：DSH_HOME 允许被写成相对路径（用户手写配置时很常见），
  // 而日志路径若跟着相对，就会解析到**进程当下的 cwd**——插件跑在 DSH 主机进程里，
  // 那个 cwd 由用户从哪儿启动决定，事后没人猜得到日志写去了哪。
  const home = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'))
  return join(home, 'logs', DEFAULT_LOG_NAME)
}

function normalizeConfig(config, onInvalidRegex, onConfigWarn = onInvalidRegex) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const warnCfg = typeof onConfigWarn === 'function' ? onConfigWarn : onInvalidRegex
  if (raw.semanticEnabled !== void 0 && typeof raw.semanticEnabled !== 'boolean') {
    warnCfg?.('semanticEnabled 必须是布尔值（true=启用本地 encoder 只读语义观测 / false=纯机械不用模型），已回退 false')
  }
  let legacySemEnabled
  let legacySemDir = ''
  if (raw.semantic !== void 0) {
    if (typeof raw.semantic === 'boolean') {
      legacySemEnabled = raw.semantic
      warnCfg?.('配置键 semantic 布尔写法已统一更名为 semanticEnabled，请改用 semanticEnabled')
    } else if (raw.semantic !== null && typeof raw.semantic === 'object') {
      legacySemEnabled = raw.semantic.enabled === true
      if (typeof raw.semantic.dir === 'string') legacySemDir = raw.semantic.dir.trim()
      warnCfg?.('旧的 semantic 对象（含 mode 子开关）已合并为单一全局开关 semanticEnabled：开=用 encoder 做只读观测，关=不用模型零额外开销')
    }
  }
  const semEnabled = typeof raw.semanticEnabled === 'boolean' ? raw.semanticEnabled : legacySemEnabled === true
  const semDir = typeof raw.semanticDir === 'string'
    ? raw.semanticDir.trim()
    : (typeof raw.semanticDir !== 'undefined' ? (warnCfg?.('semanticDir 必须是字符串路径，已回退默认目录'), '') : legacySemDir)
  // 一律取整再钳制：这些键全是「第几次 / 几份 / 几个」的计数语义，小数没有意义，
  // 而轮转循环按 `index === 1` 认主文件 —— logKeep=2.5 时序列是 2.5 / 1.5 / 0.5，
  // 判等永不成立，主文件一次都不会被 rename 走，轮转静默失效（实测：单文件涨到
  // 180 KB 仍然 0 个轮转副本）。先 round 再 clamp，保证钳制后仍是整数。
  const num = (value, fallback, min, max) =>
    Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : fallback
  return {
    enabled: raw.enabled !== false,
    // A 默认 4 次（原 3）：3 次里有一次常是「同一处的连带改动」（改函数 + 改调用点 +
    // 补测试），把它读成盲改会让 A 在还有回路的时候先开口。4 次才排除掉这种连带。
    repeatEditThreshold: num(raw.repeatEditThreshold, 4, 2, 20),
    repeatErrorThreshold: num(raw.repeatErrorThreshold, 2, 2, 20),
    // C 的判据是「盲改次数」，不是「过了几步」（0.3.5 换轴）。
    // 旧键 noVerifySteps 仍然读入（老配置不能静默失效），但默认值从 2 步变成 4 次写入 ——
    // 两者不可换算，所以改名而不是沿用旧名。apply 里对旧键单独记一行 warn。
    // 4 而不是 3：C 的开口点在「上膛之后又写」，3 次时上膛落在第 3 次写入，紧接着的
    // 第 4 次往往就是「再改一处再跑」的正常节奏，被当成盲改继续会误伤；4 次上膛、
    // 第 5 次写入才开口，留给一次性局部重构（改 4 处再跑测试）余地。
    noVerifyWrites: num(raw.noVerifyWrites ?? raw.noVerifySteps, 4, 1, 20),
    // 一次测量（结果返回）就清零连续盲改计数：有测量回路的收敛不算卡住。
    decayEditsOnVerify: raw.decayEditsOnVerify !== false,
    // present 成功之后休眠闸门，下一次写入重新唤醒：修掉交付后误触发。
    doneOnPresent: raw.doneOnPresent !== false,
    // 每 turn 最多说几次：拿到测量后允许重新武装，但不能变成连击。
    maxInjectsPerTurn: num(raw.maxInjectsPerTurn, 3, 1, 10),
    // 注入后盯多少步，看模型有没有真的转去验证/搜索（面板的 steps 就靠它）。
    changedWindow: num(raw.changedWindow, 6, 1, 30),
    // ── v0.3 方案层四面的阈值。全部按编码调试校准（见 README「适用范围」）。
    // F：同一 (工具|目标) 上换着花样报错。两种数同时成立才算——只看总次数会把
    // 「同一个错反复撞墙」（那是 B）误判成「错误在漂移」。
    repeatFamilyThreshold: num(raw.repeatFamilyThreshold, 4, 3, 20),
    familyMinFingerprints: num(raw.familyMinFingerprints, 3, 2, 10),
    // O：同一组验证在 ok/fail 之间来回翻。翻转必须夹着写入，否则是 flaky 观察。
    oscillationThreshold: num(raw.oscillationThreshold, 3, 2, 10),
    // P：连续「验证失败 → 修改 → 验证仍失败」的轮数（patch debt）。
    patchChainThreshold: num(raw.patchChainThreshold, 3, 2, 10),
    // M：同一个失败上连续几轮没有进展（失败面既不缩小、也没有换到全新目标）
    // 才允许说「推倒重建」。旧键 metaAfterFutile 数的是「提醒有没有被搭理」——
    // 那是插件自己的投递管道，与「卡在同一层」没有必然关系（真机 29 条 futile
    // 里 15 条来自同一场 29 次注入的会话），已废弃；apply 会对旧键单独告警。
    metaNoProgressRounds: num(raw.metaNoProgressRounds, 3, 2, 10),
    // M 的三档开关：
    //   'off'    —— 完全关掉（连诊断行都不写）；
    //   'shadow' —— 默认。算出「本该响」的到达点并落 meta-shadow 行，不注入。
    //                真机回放里这类链条太稀（93 个会话只有 1 条到 2 轮），
    //                没有足够事件证明精度，先积累到达点、人工核过再开；
    //   'inject' —— 真注入。旧配置的 `metaGate: true`（「开」）也映射到这一档。
    metaGate:
      raw.metaGate === false
        ? 'off'
        : raw.metaGate === true || raw.metaGate === 'inject'
          ? 'inject'
          : 'shadow',
    // P-M2：meta-shadow-v2 宽口径并行观测（核心目标键 + 非零失败事实），默认跟随 shadow。
    // 只落观测行，绝不打开 M 的注入。
    metaShadowV2: typeof raw.metaShadowV2 === 'boolean' ? raw.metaShadowV2 : raw.metaGate !== false && raw.metaGate !== 'off',
    // 自述要求（`[判定=属实|部分属实|误报]`）默认**不**进注入：它是观察者效应，标记还会出现在用户可见输出里。
    // 只在显式 `selfReport: true` 时追加；面板的 self 统计仍可读旧日志里的标记。
    selfReport: raw.selfReport === true,
    // 唯一全局语义开关：false=完全不加载/不用 encoder（零模型开销）；true=加载 encoder 并用其三态参与 M 方向过滤。
    // 无 mode 子开关；M 本身是否向模型投递提醒仍由 metaGate 决定（正交关系）。
    semanticEnabled: semEnabled,
    semanticDir: semDir,
    // 判「这条命令是不是测量」。给字符串覆盖，给了坏正则就回退默认。
    measureCommands: toRegExp(raw.measureCommands, DEFAULT_MEASURE_COMMANDS, onInvalidRegex),
    measureIntent: toRegExp(raw.measureIntent, new RegExp(DEFAULT_MEASURE_INTENT, 'i'), onInvalidRegex),
    // 判「这次执行的是不是一个探针脚本」（`python _probe_body.py`、`node probe.mjs`）。
    // 和 measureCommands 分开：命令白名单match整条命令行，这一条只match脚本词干。
    measureScripts: toRegExp(raw.measureScripts, new RegExp(DEFAULT_MEASURE_SCRIPTS, 'i'), onInvalidRegex),
    // 不计入盲改的路径（生成物 / 锁文件 / 日志）。
    //
    // 用并集而不是替换（P1-11）：用户写自己的生成目录时，内置默认那一条必须继续
    // 生效 —— 否则 `node_modules` / 锁文件 / `*.log` 全部回到「算盲改」行列。
    excludePaths: toRegExpUnion(raw.excludePaths, new RegExp(DEFAULT_EXCLUDE_PATHS, 'i'), onInvalidRegex),
    // ── 日志体积上限（P1-10 / A1）。单文件无上限追加，一年 2.4 MB，
    // 面板每 5 秒同步全量读一次 → 单请求 180 ms 阻塞 webServer 线程。
    // 默认 2 MiB 在真实使用里约等于两三个月；钳制下限 64 KiB 是为了让测试
    // 能在几行日志内就触发轮转，上限 64 MiB 是「别把用户盘写爆」的粗护栏。
    logMaxBytes: num(raw.logMaxBytes, 2 * 1024 * 1024, 64 * 1024, 64 * 1024 * 1024),
    // 保留几份历史（.1/.2/…）。9 份 × 2 MiB = 18 MiB 上限，够查一周的回溯。
    logKeep: num(raw.logKeep, 2, 1, 9),
    logFile: resolveLogFile(raw),
    // 可选会话级随机试验：0=关闭（默认行为不变）；1..100=首次原将投递时抽到 shadow 的百分比。
    // shadow 会话此后整段静默，作为「关掉提醒策略」的对照。分配与结局见 lib/trial.js。
    trialShadowPercent: num(raw.trialShadowPercent, 0, 0, 100),
    trialSalt: typeof raw.trialSalt === 'string' && raw.trialSalt.trim().length > 0
      ? raw.trialSalt.trim().slice(0, 128)
      : DEFAULT_TRIAL_SALT,
    // 面板是纯只读视图；关掉它不影响闸门。
    panel: raw.panel !== false,
    // ── L1 观测面（0.4.0）。判据从「调用了哪个编辑工具」换成「工作区字节变了」。
    //
    // 为什么必须有：intent 三条通道（write/edit/delete）只覆盖宿主自己的文件工具。
    // `python - <<'PY'` 批量改 CSS、`bash` 里 `sed -i`、`pwsh` 里 `Set-Content`、
    // 任何 heredoc 写文件 —— 一次 intent 都不触发，blindWrites 恒 0，C 的开口条件
    // 永不成立，A 的 streakEdits 也是空的。实测 2026-12-11 那次会话连改 5 次 CSS，
    // 全程 0 arm、0 inject，而日志干净得像一切正常。
    //
    // 默认开：这是 C 与 A 的**唯一**不依赖工具形状的输入。关掉它等于回到
    // 「只有 edit 工具算改文件」，而那条路已经证明会让整条通道失明。
    watchWorkspace: raw.watchWorkspace !== false,
    // 指纹扫描的上限。超出就置 truncated 并落一行 watch-degraded ——
    // 「插件自己也不知道自己瞎了」是这次事故最坏的部分，必须可观测。
    watchMaxFiles: num(raw.watchMaxFiles, 20000, 100, 200000),
    watchMaxDepth: num(raw.watchMaxDepth, 12, 1, 40),
    // 单次扫描的时间预算。pre-step 是**每步都跑**的路径，一次 700 ms 的扫描会把
    // 每一步都拖慢（实测 5000 文件的目录 727 ms）。超预算就落日志 ——
    // 不做局部分片：分片意味着「这一块看不见」，那正是静默失明。
    //
    // 默认值 0.4.0 是 300 ms，实测太紧：真机日志里 41 个文件的一次扫描花了 303 ms
    // （超 3 ms）就把整个会话的观测面永久关掉了，而稳态成本其实只有 4–13 ms ——
    // 那 303 ms 是冷启动 + 热哈希的一次性开销，不是结构性超标。1608 个文件的冷扫
    // 是 495 ms，同样在 300 下必死。800 ms 覆盖真实仓库的冷扫；最坏情况的代价由
    // watchSlowStrikes 封顶（连续 3 次超支才降级，之后一步都不再付）。
    watchBudgetMs: num(raw.watchBudgetMs, 800, 20, 5000),
    // 连续几次超预算才认定「结构性超标」并降级。
    //
    // 一次超支是时间性的（冷启动、磁盘抖动、刚改完一批文件触发热哈希），
    // 拿它永久关掉观测面等于把「插件瞎了」当成「没事发生」。连续多次才是结构性的。
    // 冷却：中间只要有一次按时完成就清零（见 scanForWrites）。
    watchSlowStrikes: num(raw.watchSlowStrikes, 3, 1, 20),
    // 测试与嵌入式宿主可以注入 IO：`{readdir, stat}` 直接透传，不走 node:fs。
    // sim.mjs 的 cwd 是 `C:/work` 这种虚拟路径，真 stat 会一路 ENOENT ——
    // 那样每条 L1 用例都只能断言「什么都没发生」，等于没测。
    watchIo: raw.watchIo !== null && typeof raw.watchIo === 'object' ? raw.watchIo : void 0
    // 刻意没有「扫描间隔」这个键：时间去抖会让一次 diff 横跨两步，而差异只能归到
    // 一个 step 上 —— 与 intent 侧的 `step|path` 去重键对不齐，同一处写入被算两次。
    // 节流改按 step 去重（同一个 step 重入时不再扫），那是精确的。
  }
}

/** 与 dsh-workspace-changes / dsh-turn-cleanup 同一套判定：子会话不管。 */
function eligible(session) {
  const header = session === null || session === void 0 ? void 0 : session.header
  if (header === null || header === void 0) return false
  const { origin, delegationDepth } = header
  if (origin === 'subagent' || (delegationDepth ?? 0) > 0) return false
  return true
}

/**
 * fs intent 的 target → 绝对路径。
 *
 * DSH 0.4.0 起 `FsTarget.targetKey` 的契约是 opaque key（本地后端为 realpath，
 * 远程后端可以是 URI）；`displayPath` 才是给人看的路径。本地后端两者都指向
 * 同一个绝对路径，优先用 targetKey 以保持与工作区扫描（realpath）同一口径；
 * targetKey 不是绝对路径时退回 displayPath（相对路径/URI 仍会被入口拒绝）。
 */
function targetPath(target) {
  if (typeof target === 'string') return target
  if (target === null || target === void 0) return void 0
  const key = target.targetKey
  if (typeof key === 'string' && key.length > 0 && isAbsPath(key)) return key
  const display = target.displayPath
  if (typeof display === 'string' && display.length > 0 && isAbsPath(display)) return display
  return typeof key === 'string' && key.length > 0 ? key : void 0
}

/**
 * 是否是绝对路径 —— **两种方言都认**。
 *
 * `node:path` 的 `isAbsolute` 是平台相关的：在 Linux/macOS 上
 * `isAbsolute('C:/work/a.js')` 是 **false**，在 Windows 上
 * `isAbsolute('/home/u/a.js')` 是 true。这个插件后面所有的判据
 * （`errorFingerprint` / `errorTargetOf` / `measureDirs`）都同时认 `C:/` 与 `/`
 * 两种写法，唯独入口这道闸用平台函数，就会出现「判据说它见过这个路径、
 * 但计数从来没加上」的自相矛盾。
 *
 * 真实会踩到的三种情况：远程/SSH 会话把 Windows 路径带进 POSIX 宿主、
 * 配置里写死了另一种方言、以及 CI 在三个 OS 上跑同一套用例。
 * 所以这里只问「它是不是从根开始的」，不问「根长得像不像本机的」。
 */
export function isAbsPath(path) {
  if (typeof path !== 'string' || path.length === 0) return false
  // `/x`、`\\server\share`、`C:/x`、`C:\x`、`//server/share`
  return /^(?:[A-Za-z]:[\\/]|[\\/])/.test(path)
}

/**
 * 比较路径前要不要折叠大小写。
 *
 * Windows 与 macOS 的默认文件系统不区分大小写，`C:/Work/a.js` 与 `c:/work/a.js`
 * 是同一个文件；Linux 区分，它们是两个不同文件。折叠错了的后果**不对称**：
 *   · 在不区分的系统上不折叠 → 同一个文件被当成两个，A 少报一次（漏）；
 *   · 在区分的系统上折叠     → 两个不同文件被当成一个，B 误报（狼来了）。
 * 后者正是这道闸门最不能犯的错，所以按平台判，而不是无条件 `toLowerCase()`。
 * macOS 有人会装区分大小写的 APFS，那种机器上这里会少报 —— 仍然是安全方向。
 */
export const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin'

/** 需要拿路径做相等/前缀比较时统一走这里，别直接 `toLowerCase()`。 */
function foldCase(text) {
  return CASE_INSENSITIVE ? text.toLowerCase() : text
}

/**
 * 剥掉 `file://` URL 头，把它变回普通路径。
 *
 * node 在 Windows 上抛异常时栈里写的是 `file:///C:/Users/.../a.mjs:12:29`，
 * 在 POSIX 上是 `file:///home/u/.../a.mjs:12:29`。不剥的话，路径正则先撞上
 * scheme 里的 `e:`，`file:///C:/a.mjs` 会被认成目标 `"e:///c"` —— 所有 Windows 栈
 * 就此塌成同一个 episode，B 信号对任何三次不同文件的报错都会误报。
 */
function stripFileUrl(text) {
  return String(text ?? '')
    .replace(/file:\/\/\/(?=[A-Za-z]:[\\/])/gi, '')
    .replace(/file:\/\/(?=\/)/gi, '')
}

/** 规整成一个可比对的目录：posix 分隔符、去尾斜杠、按平台折叠大小写。 */
// 源码扩展名白名单。识别「裸相对路径」必须靠扩展名：编译器喷的是 `src/a.ts(12,9)`、
// `tests/test_a.py::test_foo`、`src/main.rs:12:9`，而 `7/8`、`and/or`、`TCP/IP`、`12/25`
// 这类文本里到处都是斜杠，只看「像不像路径」必然误判。
const SOURCE_EXTENSIONS = [
  'ts', 'tsx', 'mts', 'cts', 'js', 'mjs', 'cjs', 'jsx',
  'go', 'rs', 'py', 'pyi', 'cs', 'fs', 'vb', 'java', 'kt', 'kts', 'scala', 'groovy', 'clj',
  'swift', 'm', 'mm', 'rb', 'php', 'pl', 'lua', 'dart', 'ex', 'exs', 'erl', 'hs', 'ml',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hxx',
  'vue', 'svelte', 'astro', 'sql', 'sh', 'bash', 'zsh', 'ps1', 'bat',
]
// 路径原子：一个路径段里允许出现的字符。
//
// 0.3.4 用的是「ASCII 单词字符」类（字母、数字、下划线、点、@、加号、减号），于是
// `C:/work/项目/src/a.ts(12,9)` 只截到 `C:/work/`、`测试.ts(12,9)` 直接截成空串
// （第四轮缺陷 A）。中文 / 日文 / 西里尔文件名恰恰是最容易出现在真实项目里的那批。
//
// 这里改成取反类：只要不是空白、引号、括号、列表分隔符、位置标记分隔符，就算路径字符。
// 非 ASCII 天然被接受；`(12,9)`、`::test_foo`、引号、逗号、分号这些位置标记与列举
// 分隔符天然被挡掉 —— 不必再枚举「哪些字符算路径」，枚举法天生漏字符。
const PATH_ATOM = '[^\\s"\'`(){}<>,;:=|*?\\\\/]'
const PATH_ATOM_RE = new RegExp(`^(?:${PATH_ATOM})$`)
const isPathAtom = (ch) => ch !== undefined && PATH_ATOM_RE.test(ch)

// 前置必须是行首或分隔符（避免从 `xx/src/a.ts` 中间截出 `src/a.ts`），
// 后置必须是分隔符或行尾（避免把 `src/a.tsx` 截成 `src/a.ts`）。
//
// 分隔符**两种都要认**：Windows 上 tsc / cargo / pytest 打出来的相对路径是
// `src\\lib\\a.ts(12,9)`。只认 `/` 的话，在 Windows 上跑这三家编译器时目标全是空串 ——
// 与 0.3.0「抽不出目标 → 整族塌陷」是同一个后果，只是换成只有 Windows 才触发
// （本机就是 Windows，所以这条反而不会被本机漏掉；漏掉它的是只写了 `/` 的用例）。
const SOURCE_EXT_PATTERN = SOURCE_EXTENSIONS.join('|')
const REL_LEAD = "(?<=^|[\\s\"'`(\\[=,;\\\\])"
const REL_TAIL = "(?=$|[\\s\"'`()\\[\\]:;,<\\\\]|::)"
const REL_SOURCE = new RegExp(
  `${REL_LEAD}(?:${PATH_ATOM}+[\\\\/])+${PATH_ATOM}+\\.(?:${SOURCE_EXT_PATTERN})${REL_TAIL}`,
  'im',
)

// 根目录下的裸文件名：`a.ts(12,9): error TS2322: ...`。
//
// REL_SOURCE 要求「目录 + 文件名」，于是 tsc 在仓库根目录打出来的诊断目标全是空串 ——
// 目标一空就没有任何位置可剥，行号漂移继续进身份，同一个错误改一行就变成新错误
// （第三轮缺陷 1）。裸文件名必须认，但只在**后面紧跟位置标记**时认：
// 散文里的 `a.ts` 不是路径，`a.ts(12,9)` / `a.ts:10` / `test_a.py::x` 才是。
const BARE_SOURCE = new RegExp(
  `${REL_LEAD}${PATH_ATOM}+\\.(?:${SOURCE_EXT_PATTERN})(?=\\s*[(:])`,
  'im',
)

// 路径是否已经以源码扩展名收尾 —— matchSpacedAbsolute / matchSpacedBare 靠它决定
// 「这个空格还在路径里吗」。
const EXT_TAIL = new RegExp(`\\.(?:${SOURCE_EXT_PATTERN})$`, 'i')

// 裸文件名的右锚点：扩展名后面紧跟位置标记（括号、双冒号、冒号加数字）。
const BARE_ANCHOR = new RegExp(
  `\\.(?:${SOURCE_EXT_PATTERN})(?=\\s*(?:\\(|::|:\\d))`,
  'gi',
)

// 绝对路径 / `./` 相对路径的开头。
// 盘符前面不能是单词字符：`https://example.com/a/b.html` 里的 `s://` 形状上就是一个
// 盘符路径，抽出来会得到 `s://mypy.readthedocs.io/...` 这种「目标」—— mypy 的 note 里
// 常年挂着文档链接，于是同一处 error 只因附注里的 URL 不同就换了一个目标（第四轮缺陷 C
// 的第二面，基线 0.3.4 上同样成立）。
// 反斜杠相对路径的前置同样不能是 `/` 或单词字符：URL 里的 `//host/a/b.html`
// 否则会被当成「`./` 省略了点」的相对路径，抽出一个以 `//` 开头的假目标。
// 裸 \`/\` 分支必须排除「紧跟在 \`]\` 后面」的位置：\`src/app/[id]/page.tsx\` 里的
// \`/page.tsx\` 是路由段的分隔符，不是路径起点（第五轮缺陷 C 的相对形态）。
const ABS_HEAD = /(?:(?<![\w])[A-Za-z]:[\\/]|(?<![\w.\/:\]])\.{0,2}\/)/g

/**
 * 带空格的绝对路径：`C:/work/My Project/src/a.ts(12,9)`。
 *
 * 通用绝对路径正则见空白就停，只截到 `c:/work/my`（第三轮缺陷 2）。剩下的
 * `Project/src/a.ts(12,9)` 留在消息里，位置数字继续参与身份 —— 同一个错误只要编辑器
 * 把行往下推一行，身份就变了：B 永远攒不够次数，P 把每一轮都当成「修出了下一个错误」。
 *
 * 这里改成**以源码扩展名做右锚点、向右吃路径**：只有「空格后面还能续成路径段」并且
 * 「已经吃到的部分还没以扩展名收尾」时才吃这个空格。于是
 * `C:/work/a.ts: error: cannot open` 不会把 `: error: cannot open` 吃进来。
 */
function matchSpacedAbsolute(raw) {
  ABS_HEAD.lastIndex = 0
  for (let hit = ABS_HEAD.exec(raw); hit !== null; hit = ABS_HEAD.exec(raw)) {
    const start = hit.index
    let cursor = start + hit[0].length
    let end = cursor
    while (cursor < raw.length) {
      const ch = raw[cursor]
      if (isPathAtom(ch) || ch === '/' || ch === '\\') {
        cursor += 1
        end = cursor
        continue
      }
      if (ch === ' ') {
        const gap = /^ +/.exec(raw.slice(cursor))
        const next = cursor + gap[0].length
        const after = raw[next]
        const eaten = raw.slice(start, end)
        if (after !== undefined && isPathAtom(after) && !EXT_TAIL.test(eaten)) {
          cursor = next
          continue
        }
      }
      break
    }
    const token = raw.slice(start, end)
    if (token.length > hit[0].length) return { token, index: start }
  }
  return null
}

/**
 * 带空格的裸文件名：`my file.ts(12,9)`。
 *
 * 0.3.4 的 BARE_SOURCE 只吃「ASCII 单词字符 + 扩展名」，于是 `my file.ts` 塌成
 * `file.ts` —— `my file.ts` / `other file.ts` / `third file.ts` 三个不同文件变成同一个
 * 目标（第四轮缺陷 B）：P 把「逐个修独立文件」误报成补丁链，B 把不同文件的同一个报错
 * 误报成「同一个操作重复报错」。
 *
 * 修法同样是**以扩展名做右锚点、向左吃**：先定位「扩展名 + 位置标记」，再向左吃
 * 路径原子、目录分隔符与单空格。三条约束保证不越界：
 *   1. 空格段数只受 MAX_GAP_SEGMENTS 限制，不再硬编码「两段」；
 *   2. 左边那段如果**已经以扩展名收尾**就停（`a.ts b.ts(12,9)` 只认 `b.ts`）；
 *   3. 目录分隔符可以一直向左吃，但每段都做同样的收尾检查；
 *   4. 碰到诊断前缀词（ERROR in / FAILED at / see …）就停：不猜自然语言前缀。
 */
const MAX_GAP_SEGMENTS = 4

// 诊断前缀词：向左回溯时碰到这些词就停。不猜自然语言，只认已列举的前缀语法，
// 否则 'ERROR in my file.ts' 会把 'in' 吃进目标（第五轮缺陷 B）。
const LEFT_STOP_WORDS = new Set([
  'in', 'at', 'on', 'from', 'for', 'with', 'by', 'via', 'to', 'of', 'the', 'a', 'an',
  'and', 'or', 'not', 'is', 'was', 'were', 'be', 'been', 'being',
  'error', 'errors', 'failed', 'fail', 'failure', 'warning', 'warn', 'warnings',
  'see', 'open', 'opened', 'read', 'reading', 'write', 'writing', 'load', 'loading',
  'parse', 'parsing', 'while', 'during', 'when', 'where', 'which', 'that', 'this',
  'into', 'under', 'over', 'after', 'before', 'then', 'than', 'also', 'but', 'if',
])

function segmentStartAt(raw, end) {
  let pos = end
  while (pos > 0 && isPathAtom(raw[pos - 1])) pos -= 1
  return pos
}

/**
 * 从 start 向左把同一个路径的剩余部分吃回来。
 *
 * 只吃三种东西：路径原子、目录分隔符、单空格。四种情况立刻停：
 *   - 空格段数超过 maxGaps（防跑飞，不表达「文件名最多几个词」）；
 *   - 左边那段已经以源码扩展名收尾（'a.ts b.ts(12,9)' 只认 'b.ts'）；
 *   - 左边那段是诊断前缀词（'ERROR in my file.ts' 只认 'my file.ts'）；
 *   - 左边那段的左边界是冒号（'error TS2322: my file.ts' 里的 TS2322 是代码不是路径）。
 */
function extendLeft(raw, start, maxGaps) {
  let pos = start
  let gaps = 0
  for (;;) {
    if (pos <= 0) return pos
    const sep = raw[pos - 1]
    if (sep === '/' || sep === '\\') {
      const segStart = segmentStartAt(raw, pos - 1)
      if (segStart === pos - 1) return pos
      if (segStart > 0 && raw[segStart - 1] === ':') return pos
      if (EXT_TAIL.test(raw.slice(segStart, pos - 1))) return pos
      pos = segStart
      continue
    }
    if (sep !== ' ') return pos
    if (gaps >= maxGaps) return pos
    let spaceStart = pos
    while (spaceStart > 0 && raw[spaceStart - 1] === ' ') spaceStart -= 1
    if (pos - spaceStart > 1) return pos
    const segStart = segmentStartAt(raw, spaceStart)
    if (segStart === spaceStart) return pos
    if (segStart > 0 && raw[segStart - 1] === ':') return pos
    const segment = raw.slice(segStart, spaceStart)
    // 这里**不能**用 foldCase：词表判的是自然语言，不是路径。foldCase 在 Linux 上
    // 不折叠，于是 `FAIL test/pay.test.js` 里的 `FAIL` 匹配不到词表里的 `fail`，
    // 回溯会把它吃进 token，目标变成 `FAIL test/pay.test.js` —— 同一个文件在
    // Windows 与 Linux 上得到两个不同目标（linux 轮测试实测）。大小写折叠在这里
    // 无条件成立，与文件系统是否区分大小写无关。
    if (LEFT_STOP_WORDS.has(segment.toLowerCase())) return pos
    if (EXT_TAIL.test(segment)) return pos
    pos = segStart
    gaps += 1
  }
}

function matchSpacedBare(raw) {
  BARE_ANCHOR.lastIndex = 0
  for (let hit = BARE_ANCHOR.exec(raw); hit !== null; hit = BARE_ANCHOR.exec(raw)) {
    const tailEnd = hit.index + hit[0].length
    let start = hit.index
    while (start > 0 && isPathAtom(raw[start - 1])) start -= 1
    start = extendLeft(raw, start, MAX_GAP_SEGMENTS)
    const token = raw.slice(start, tailEnd)
    if (token.length > hit[0].length) return { token, index: start }
  }
  return null
}

/**
 * 剥掉 token 尾部的「位置标记」，只留路径本身。四种形态都必须认，少一种就会让
 * 同一个文件的不同报错落进不同族（或因尾部残留而整条识别失败）：
 *   1. pytest 的 `tests/test_a.py::test_foo`
 *   2. tsc / C# 的 `src/a.ts(12,9)`
 *   3. go / python / rust 的 `main.go:12:5`、`a.py:12`
 *   4. 某些工具多吐一个尾冒号：`a.py:12:`
 */
function stripLocators(token) {
  return String(token ?? '')
    // 前导装饰字符：vitest 的 ` ❯ test/a.test.js`（U+276F）、jest 的 `●`，
    // 以及 `>` / `→` / `×` 这类行首标记。只剥尾部会让它们跟着路径进目标，
    // 于是同一个文件在不同 reporter 下变成两个目标（第五轮缺陷）。
    .replace(/^[\s>\u276f\u203a\u00bb\u25cf\u00d7\u2715\u2717\u2192\u2a2f\u25b6\u2716\u2713\u2714\u221a]+/, '')
    .replace(/::.*$/, '')
    .replace(/\(\s*\d+(?:\s*,\s*\d+)*\s*\)$/, '')
    .replace(/(?::\d+)+:?$/, '')
    .replace(/:\s*$/, '')
}

/**
 * 规整成一个可比对的目录：posix 分隔符、去尾斜杠、**统一盘符方言**、按平台折叠大小写。
 *
 * 盘符方言是实测到的真 bug（0.3.6 修）：Git Bash / MSYS 里 `cd /c/Users/… && npm test`
 * 给出的候选是 `/c/users/…`，WSL 里 `cd /mnt/c/Users/…` 给出的是 `/mnt/c/users/…`，
 * 而写入侧记的是 `C:/Users/…`，两者永不相交 ⇒ `cleared`
 * 恒 0 ⇒ 上膛状态永不解除 ⇒ C 在同一个现场反复开口。真实日志 266 条 measure 里
 * 238 条（89.5%）是 cleared=0，C 占比 72.5%、命中率 8.3% 都是这一条的后果。
 *
 * 归一化对**比较双方同时生效**（候选目录与 streakEdits 键都要过 normDir/dirOf），
 * 所以一台 POSIX 机器上真有个叫 `/c/…` 的目录也不会失配 —— 两边会被折成同一个
 * 形状。唯一代价是 `/c/work` 与 `C:/work` 在 POSIX 上撞在一起，碰撞方向是「多清一次
 * 盲改计数」（漏报一次），不是误报。
 */
function normDir(path) {
  let normalized = String(path ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
  // `/c/Users/x` → `c:/Users/x`。首段必须是单个字母，`/opt/…`、`/usr/…`、`/tmp/…` 不动。
  const msys = /^\/([A-Za-z])(?=\/|$)/.exec(normalized)
  if (msys !== null) normalized = msys[1] + ':' + normalized.slice(2)
  // `/mnt/c/Users/x` → `c:/Users/x`：WSL 里跑命令时的方言
  // （`wsl.exe -e bash -c 'cd /mnt/c/…'`）。同样只认单字母挂载点，`/mnt/data/…` 不动。
  const wsl = /^\/mnt\/([A-Za-z])(?=\/|$)/.exec(normalized)
  if (wsl !== null) normalized = wsl[1] + ':' + normalized.slice(6)
  return foldCase(normalized)
}

/**
 * 文件路径 → 它所在的目录。
 *
 * 注意别把**目录**喂进来：`dirOf('C:/other')` 会返回 `'c:'`（把 other 当成文件名取了父目录），
 * 而 `'c:'` 作为前缀能匹配整个 C 盘 —— 一次无关目录的测试就会把所有文件的盲改计数洗白。
 * 目录一律走 `normDir`，只有编辑/写入的**文件路径**才走这里。
 */
function dirOf(path) {
  const normalized = String(path ?? '').replace(/\\/g, '/')
  const cut = normalized.lastIndexOf('/')
  return normDir(cut > 0 ? normalized.slice(0, cut) : normalized)
}

/**
 * 盘符根：`c:` / `d:` 这种「没有目录层次」的候选。
 *
 * 它作为前缀能匹配整个盘 —— `candidate.startsWith('c:/')` 对 C 盘上任何文件都成立，
 * 一次测量就把全部盲改计数洗白（实测 4 条清到 1 条）。两侧都可能拿到它：
 * 命令里出现根下文件时 dirOfMatch 剥出 `c:`，编辑落在根下文件时 dirOf 也只能给 `c:`。
 * 所以 settler 里对这两个形态只做精确匹配。
 */
// 大小写两种都要认：win32/darwin 上 normDir 会折成小写（`c:`），linux 变体不折（`C:`），
// 而「盘符根」这个语义与主机是不是大小写敏感无关 —— 写成 /^[a-z]:$/ 会让 linux 变体
// 上守卫整个失效（实测该变体三条盘符根断言全红）。
const BARE_DRIVE = /^[a-z]:$/i

/**
 * 命令里抓到的路径 → 它管得到的目录。
 *
 * 与 `dirOf` 的区别只有一条：**末段看不出是文件时，它自己就是目录**。
 * `dirOf` 只该吃文件路径，但命令文本里 `C:/work` 和 `C:/work/a.ts` 长得一样，
 * 一律按文件处理会把 `npm test -- C:/a.ts` 剥成 `c:`（`C:/a.ts` 的父目录就是盘符根），
 * 而 `c:` 作为前缀能匹配整个 C 盘 —— 一次测量洗白所有 Windows 路径的盲改计数，
 * C 信号在 C 盘上基本失效（实测 4 条 streakEdits 被清到 1 条）。
 *
 * 判据用「末段含 `.`」：`a.test.js` / `main.py` / `x.tar.gz` 是文件；
 * `src` / `work` / `projB` 是目录。误判方向是安全的 —— 把文件当目录只会少清一层
 * （该清的没清，C 宁可多问一次），把目录当文件会多清整盘（该问的不问）。
 * 真正无扩展名的可执行文件（`C:/tools/node`）因此按目录算，最多少清一次。
 */
function dirOfMatch(raw) {
  const normalized = String(raw ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
  const cut = normalized.lastIndexOf('/')
  const last = cut >= 0 ? normalized.slice(cut + 1) : normalized
  if (last.length > 0 && last.includes('.')) return dirOf(normalized)
  return normDir(normalized)
}

/**
 * 一次工具调用归成某一类，面板据此算「注入后模型换动作了吗」。
 * `measure` 由调用方算好传进来：`ops_bash` 的归类取决于参数，不看参数归不了类。
 */
export function classifyTool(name, measure) {
  if (typeof name !== 'string') return 'other'
  if (SEARCH_TOOLS.has(name)) return 'search'
  if (HARD_MEASURE_TOOLS.has(name)) return 'verify'
  // 父 run_code 只是编排壳，不是已发生的执行。代码里出现 npm test 不代表它跑过，
  // 真实执行事实由 tool/ptc-dispatch* 子事件各自携带工具名与参数，父调用恒归 other。
  if (name === 'run_code') return 'other'
  if (SOFT_MEASURE_TOOLS.has(name)) return measure === true ? 'verify' : 'shell'
  // 读文件/搜内容有自己的桶，不再冒充 other。
  // 以前 READ_TOOLS 只用来判 change 行要不要记（「读也是收集信息」），
  // 但归类仍落到 other —— 于是面板上 `turned.byClass.search` 结构性恒 0、
  // `other` 桶被 read/grep/glob 灌满（实测 25/64 = 39%），
  // 「提醒后模型到底去干什么了」这个问题反而看不见。
  // 放在 EDIT 之前：read 不在 EDIT_TOOLS 里，顺序只为读起来顺。
  if (READ_TOOLS.has(name)) return 'read'
  if (EDIT_TOOLS.has(name)) return 'edit'
  if (name === 'skill') return 'method'
  return 'other'
}

/** 这条 `ops_bash` 调用算不算一次测量（意图层，结果层还要看 exitCode）。 */
export function isMeasurement(name, args, cfg) {
  return measureVerdict(name, args, cfg).measure
}

/**
 * 「这条调用算不算测量」的**带理由**版本。
 *
 * 为什么要拆：`isMeasurement` 只回一个布尔，而 `measure` 行里还有一个 `rule=`
 * 字段要写「是哪一条判据开的口」。以前调用方只传 `measure`，`rule` 恒为空，
 * 于是 `lib/execution.js:33` 的 `call.rule ?? 'legacy-measurement'` 兜底命中 ——
 * 真机日志里 179 条 measure 行**全部**写着 `rule=legacy-measurement`。
 *
 * 这不是显示问题：`legacy` 这个名字的意思是「老路径兜底」，读日志的人（和面板）
 * 会得出「所有测量都来自旧的模糊判据」，而实际上它们全是命令白名单 / 探针脚本命中。
 * 更要紧的是 `confidence`：`description` 自称测量是六条判据里**最弱**的一条
 * （模型自己说「我在测量」），过去也被写成 `high`。
 *
 * 判据顺序 = 证据强度顺序，第一个命中的就是 `rule`：
 *   hard-tool          专用测量工具（lsp_diagnostics / verify / run_tests）→ high
 *   command-whitelist  命令命中白名单（npm test / node --test / pytest…）→ high
 *   script-whitelist   script_path 命中白名单 → high
 *   probe-script       解释器后面跟着探针脚本（`python _probe.py`）→ high
 *   ptc-root           PTC 父 run_code 的源码不是执行事实 → none（子派发再判）
 *   python-stdin-*     stdin heredoc（在 classifyExecution 里判）→ high/medium
 *   description-intent 只剩「自称在测量」→ **low**（唯一一条 low）
 */
// ── 改文件 / 永不退出 / 只装依赖的 flag：让「跑过」与「验证过」脱钩
//
// 命令头锚点挡住了 `cat x | grep jest`，但**挡不住带 flag 的真命令**。这是 A 类
// （改 N 处没验证）最省力的一条洗白路径，而且全是日常命令：
//
//   npx eslint --fix src/     命令头确实是 eslint，但它改文件，不产出「我的改动对不对」
//   ruff check --fix .        同上
//   cargo clippy --fix        同上
//   npm test -- --watch       永不退出，拿不到结论
//   jest --updateSnapshot     改快照文件，等于把断言改成当前输出
//   mypy . --install-types    装包，不是类型检查的结论
//
// 实测（修前）：上面六条全部 measure=true，并把 streakEdits 清空、blindWrites 归零、
// 武装解除 —— 一次 `--fix` 就能让「改 3 处没验证」变成「已验证」。
// 反例 `prettier --write .` 因为根本不在白名单里反而保住了状态，说明白名单是唯一
// 防线，而它缺 flag 维度。
//
// 方向要分清：这里否决的是**测量身份**（这条命令不产生关于正确性的新事实），
// 不是「这条命令非法」。被否决的命令仍然算一次普通执行，也仍然会进 shell/edit 统计。
const WRITE_MODE_FLAGS = new Set([
  '--fix',
  '--fix-only',
  '--write',
  '--watch',
  '--watchall',
  '--updatesnapshot',
  '--update-snapshots',
  '--install-types',
  '--allow-dirty',
  '--add-noqa'
])

// 包管理器的 `--` 之后是**转发给脚本**的真 flag（`npm test -- --watch` 确实进 watch 模式），
// 所以对这些命令头，分隔符之后仍然要查。
const FORWARDING_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun'])

// `-u` 在 jest/vitest 里是「更新快照」，在 python 里是「不缓冲输出」——
// 短 flag 只在快照工具上才否决，避免顺手杀掉 `python -u`。
const SNAPSHOT_RUNNERS = new Set(['jest', 'vitest', 'mocha'])

// 解析真正的命令头时要跳过的包装词：`npx eslint` / `pnpm exec eslint` / `sudo env X=1 npm test`。
const COMMAND_WRAPPERS = new Set([
  'sudo',
  'env',
  'time',
  'command',
  'exec',
  'npx',
  'bunx',
  'pnpx',
  'nice',
  'nohup'
])

function commandBaseName(token) {
  if (typeof token !== 'string' || token.length === 0) return ''
  const tail = token.split(/[\\/]/).pop() ?? ''
  return tail.replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase()
}

/**
 * 把一条命令行切成 token，认得单/双引号与 `&& || ;` 分隔符。
 *
 * 引号信息必须保留：`pytest -k "--fix"` 里的 `--fix` 是**取值**不是 flag，
 * 而 `npm test -- --watch` 里的 `--watch` 是**真 flag**。两者字面一样，
 * 区别只在有没有被引号包住、以及命令头会不会转发。
 */
function splitCommandTokens(command) {
  const tokens = []
  let cur = ''
  let quoted = false
  let inQuote = ''
  const flush = () => {
    if (cur.length > 0 || quoted) tokens.push({ text: cur, quoted })
    cur = ''
    quoted = false
  }
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (inQuote) {
      if (ch === '\\' && inQuote === '"' && i + 1 < command.length) {
        const next = command[i + 1]
        // shell 双引号里只转义这几个字符；Windows 路径的 `\U`/`\p` 必须保留反斜杠。
        if ('"\\$`\n'.includes(next)) { cur += next; i += 1; continue }
        cur += ch
        continue
      }
      if (ch === inQuote) {
        inQuote = ''
        continue
      }
      cur += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch
      quoted = true
      continue
    }
    if (/\s/.test(ch)) {
      flush()
      continue
    }
    if (ch === '&' || ch === '|' || ch === ';') {
      flush()
      if ((ch === '&' || ch === '|') && command[i + 1] === ch) i += 1
      tokens.push({ text: ch, quoted: false, sep: true })
      continue
    }
    cur += ch
  }
  flush()
  return tokens
}

/**
 * 按 `&&` / `||` / `;` / 换行切段，**但引号里的分隔符不算**。
 *
 * 为什么不能直接 `command.split(/&&|\|\||;|\n/)`：`echo "a; npm test"` 会被切成
 * `echo "a` 与 ` npm test"`，第二段命中白名单 → 一条只打印字符串的 echo 被判成
 * 测量。同理 `git commit -m "a; npm test"`、`node -e "…; npm test"`。
 * 这类形态在真机上大量存在（提交信息、脚本参数、文档字符串里都会写命令名），
 * 认错的方向是**把提到当执行**，正是 C 类那条纪律要堵的洞。
 *
 * 单引号 / 双引号 / 反引号都按「整段引号内不切」处理；反斜杠转义跳过下一个字符。
 * 这不追求 shell 语法的完备（那需要真正的 parser），只保证**引号里的分隔符不会被
 * 当成命令边界** —— 这个方向上宁可不切（少认几段），也不能多切（凭空认成测量）。
 */
function splitSegments(command) {
  const out = []
  let cur = ''
  let quote = ''
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (quote.length > 0) {
      cur += ch
      if (ch === '\\' && i + 1 < command.length) {
        cur += command[i + 1]
        i += 1
        continue
      }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      cur += ch
      continue
    }
    if (ch === '\\' && i + 1 < command.length) {
      cur += ch + command[i + 1]
      i += 1
      continue
    }
    if (ch === '&' || ch === '|' || ch === ';' || ch === '\n') {
      // `&&` / `||` 是两个字符，一次吃掉。
      if ((ch === '&' || ch === '|') && command[i + 1] === ch) i += 1
      out.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  out.push(cur)
  return out
}

/**
 * 命令里**任一段**命中白名单就算测量。
 *
 * 旧实现只把整条命令丢给 `^…` 锚定的白名单，于是只有第一段能被认出来：
 *   · `echo hi && npm test`  —— 命令头是 echo，判「没测量」；
 *   · `cd src\neslint .`     —— 第一段是 cd，第二段落在锚点之外。
 * 两种都是真机常见形态（跑前先打印、先切目录），判错的代价是**漏认测量**：
 * C 在真跑过测试之后仍然开口，属于误报，方向与 A 类相反但同样刺人。
 *
 * 必须与 `writeModeReason` 共用 `splitSegments`：否决看到三段而白名单只看到一段，
 * `echo hi && eslint . --fix` 就会从缝里漏成测量（A 类 P0 复活）。
 */
function anySegmentMatches(command, re) {
  if (typeof command !== 'string' || command.length === 0) return false
  if (re.test(command)) return true
  for (const segment of splitSegments(command)) {
    const trimmed = segment.trim()
    if (trimmed.length === 0) continue
    if (re.test(trimmed)) return true
  }
  return false
}

/**
 * 这条命令是不是「改文件 / 永不退出 / 只装依赖」——是则返回原因，否则空串。
 *
 * 只查命令行里**真处于 flag 位置**的 token：被引号包住的、以及 `--` 之后跟在
 * 不转发参数的命令头后面的，都是取值不是 flag。
 */
export function writeModeReason(command) {
  if (typeof command !== 'string' || command.length === 0) return ''
  for (const segment of splitSegments(command)) {
    const tokens = splitCommandTokens(segment).filter((t) => !t.sep)
    if (tokens.length === 0) continue
    // 跳过 `FOO=1` 前缀与 `npx` / `sudo` 之类的包装词，找到真正的命令头。
    let i = 0
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i].text)) i += 1
    while (i < tokens.length && COMMAND_WRAPPERS.has(commandBaseName(tokens[i].text))) i += 1
    const head = commandBaseName(tokens[i]?.text ?? '')
    if (head.length === 0) continue
    const sub = commandBaseName(tokens[i + 1]?.text ?? '')
    // 子命令形态：`cargo fix` / `go fix` / `dotnet format` 没有 --fix 这个 flag。
    if (head === 'cargo' && sub === 'fix') return 'cargo fix 会改写源码'
    if (head === 'go' && sub === 'fix') return 'go fix 会改写源码'
    if (head === 'dotnet' && sub === 'format') return 'dotnet format 会改写源码'
    let afterSeparator = false
    for (let k = i + 1; k < tokens.length; k += 1) {
      const token = tokens[k]
      if (token.text === '--') {
        afterSeparator = true
        continue
      }
      if (!token.text.startsWith('-')) continue
      // 引号里的 `--fix` 是取值（`pytest -k "--fix"`）；只有会转发参数的命令头
      // 在 `--` 之后仍按 flag 处理（`npm test -- --watch`）。
      if (token.quoted && !(afterSeparator && FORWARDING_RUNNERS.has(head))) continue
      if (afterSeparator && !FORWARDING_RUNNERS.has(head)) continue
      const low = token.text.toLowerCase()
      if (WRITE_MODE_FLAGS.has(low)) return low + ' 让命令改文件或永不退出'
      if (low === '-u' && (SNAPSHOT_RUNNERS.has(head) || (afterSeparator && FORWARDING_RUNNERS.has(head)))) {
        return '-u 会更新快照'
      }
    }
  }
  return ''
}

// ── 验证的「可信绿」：退出码与验证范围都要真的来自这次验证 ─────────────────
//
// measure=true 只说明命令看起来像测量。`npm test || true` 同样跑过测试，但绿色退出码
// 可以完全来自 true；`jest -t one` / `pytest -k one` 也真的跑过测试，却只跑了一个子集。
// 两者都取得了新事实（obtains=true），不能据此清掉连续编辑/盲改的账（verifies=false）。
// 这里只识别确定的形态；识别不了的不假装可信，也不把普通的 `npm test` 降级。

// 只选一部分测试/项目/目标跑：仍可能证明这部分通过，不能声称整个改动已验证。
const VERIFY_SCOPE_FLAGS = {
  jest: new Set([
    '--testnamepattern', '--testpathpattern', '--testpathpatterns', '--testmatch', '--testregex',
    '--runtestsbypath', '--onlychanged', '--onlychangedfiles', '--changedsince', '--changedfileswithancestor',
    '--findrelatedtests', '--lastfailed', '--onlyfailures', '--passwithnotests', '--shard',
    '--selectprojects', '--projects', '--testpathignorepatterns', '--modulepathignorepatterns', '--roots',
    '--listtests', '--version', '--help', '-h'
  ]),
  vitest: new Set([
    '--testnamepattern', '--test-name-pattern', '--changed', '--shard',
    '--passwithnotests', '--project', '--dir', '--root', '--list', '--version', '--help', '-h'
  ]),
  mocha: new Set([
    '--grep', '--fgrep', '--grep-invert', '--invert', '--spec', '--exclude', '--ignore',
    '--version', '--help', '-h'
  ]),
  node: new Set([
    '--test-name-pattern', '--test-skip-pattern', '--test-only', '--test-shard'
  ]),
  pytest: new Set([
    '-k', '-m', '--deselect', '--ignore', '--ignore-glob', '--lf', '--last-failed',
    '--collect-only', '--co', '--setup-only', '--setup-plan', '--version', '--help', '-h'
  ]),
  go: new Set(['-run', '--run', '-skip', '--skip', '-short', '--short', '-list', '--list', '--help', '-h', '-help']),
  // --tests / --benches 覆盖所有对应目标，不缩小；不在这里列。
  cargo: new Set([
    '--lib', '--bins', '--bin', '--test', '--bench', '--example', '--examples',
    '--doc', '--no-run', '--package', '--exclude', '--version', '--help', '-h'
  ]),
  dotnet: new Set(['--filter', '--no-build', '--list-tests', '--version', '--help', '-h'])
}
// --tests / --benches 是「所有测试 / 所有基准目标」；上面为简化把它们列为子集是保守的。
// 选项值（不是要跑的测试/文件）要被跳过，否则 `pytest -n auto tests/` 会把 auto 当测试范围。
const VERIFY_VALUE_FLAGS = {
  jest: new Set([
    '-c', '--config', '--preset', '--testenvironment', '--testenvironmentoptions', '--testrunner',
    '--testsequencer', '--resolver', '--transform', '--transformignorepatterns', '--setupfiles',
    '--setupfilesafterenv', '--snapshotresolver', '--snapshotformat', '--reporters', '--reporter',
    '--outputfile', '--maxworkers', '--minworkers', '--maxconcurrency', '--testtimeout', '--slowtestthreshold',
    '--seed', '--cachedirectory', '--coveragedirectory', '--coveragereporters', '--collectcoveragefrom',
    '--rootdir', '--moduledirectories', '--extension', '--testsequencer', '--workerthreads'
  ]),
  vitest: new Set([
    '-c', '--config', '--root', '--dir', '--environment', '--pool', '--pooloptions', '--maxworkers', '--minworkers',
    '--testtimeout', '--hooktimeout', '--teardowntimeout', '--bail', '--retry', '--reporter', '--outputfile',
    '--browser', '--mode', '--include', '--exclude', '--project', '--api'
  ]),
  mocha: new Set([
    '-r', '--require', '-R', '--reporter', '-O', '--reporter-option', '--reporter-options', '-u', '--ui',
    '-t', '--timeout', '-s', '--slow', '--retries', '--jobs', '--extension', '--opts', '--config', '--package',
    '--loader', '--node-option', '--global', '--file', '--ignore', '--exclude', '--spec'
  ]),
  node: new Set([
    '--test-reporter', '--test-reporter-destination', '--test-concurrency', '--test-timeout', '--test-isolation',
    '--test-coverage-lines', '--test-coverage-functions', '--test-coverage-branches'
  ]),
  pytest: new Set([
    '-c', '--config-file', '-o', '--override-ini', '-r', '--rootdir', '--confcutdir', '--maxfail', '--tb', '--durations',
    '--durations-min', '-n', '--numprocesses', '--dist', '--tx', '--maxprocesses', '--junitxml', '--junit-xml',
    '--result-log', '--xml', '--html', '--cov', '--cov-report', '--cov-config', '--cov-fail-under', '--timeout',
    '--log-level', '--log-file', '--log-format', '--log-date-format', '--log-cli-level', '--capture', '--color',
    '-W', '--pythonwarnings', '-p', '--basetemp', '--import-mode', '--benchmark-save', '--benchmark-json'
  ]),
  go: new Set([
    '-timeout', '--timeout', '-count', '--count', '-p', '-parallel', '-cpu', '-bench', '-benchtime',
    '-coverprofile', '-cpuprofile', '-memprofile', '-blockprofile', '-mutexprofile', '-trace', '-o', '-exec',
    '-tags', '--tags', '-ldflags', '-gcflags', '-asmflags', '-gccgoflags', '-vet', '-buildmode', '-compiler', '-mod',
    '-modfile', '-overlay', '-pgo', '-coverpkg', '-covermode'
  ]),
  cargo: new Set([
    '-j', '--jobs', '--color', '--message-format', '--manifest-path', '--target-dir', '--target', '-F', '--features',
    '--profile', '--config', '--lockfile-path', '-Z', '--timings', '--crate-type'
  ]),
  dotnet: new Set([
    '-c', '--configuration', '-f', '--framework', '-r', '--runtime', '-o', '--output', '-v', '--verbosity', '-l',
    '--logger', '--results-directory', '--diag', '--collect', '--settings', '--test-adapter-path', '--arch', '--os',
    '--environment', '--blame-hang-timeout', '--blame-hang-dump-type', '--blame-crash-dump-type', '--deps-file'
  ])
}
const JS_SCOPE_FLAGS = new Set([
  ...VERIFY_SCOPE_FLAGS.jest, ...VERIFY_SCOPE_FLAGS.vitest, ...VERIFY_SCOPE_FLAGS.mocha,
  '--grep-invert', '--only-changed', '--last-failed', '--if-present'
])
const JS_VALUE_FLAGS = new Set([
  ...VERIFY_VALUE_FLAGS.jest, ...VERIFY_VALUE_FLAGS.vitest, ...VERIFY_VALUE_FLAGS.mocha,
  '--config', '--project', '--grep', '--workers', '--reporter', '--output', '--timeout', '--retries',
  '--max-failures', '--repeat-each', '--metadata', '--global-timeout', '--trace', '--video', '--screenshot'
])
function scriptCommandArgs(tokens) {
  // 跳过 FOO=1 前缀与包装器，返回真命令头所在下标；未识别返回 -1。
  let i = 0
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i].text)) i += 1
  while (i < tokens.length && COMMAND_WRAPPERS.has(commandBaseName(tokens[i].text))) i += 1
  return i < tokens.length ? i : -1
}

/** 去掉重定向及其目标，避免 `pytest -q > out 2>&1` 的 out/1 被当成测试路径。引号内原样保留。 */
function withoutShellRedirects(text) {
  let out = ''
  let quote = ''
  for (let i = 0; i < text.length;) {
    const ch = text[i]
    if (quote.length > 0) {
      out += ch
      i += 1
      if (ch === '\\' && quote === '"' && i < text.length) { out += text[i]; i += 1; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; i += 1; continue }
    if (ch === '\\' && i + 1 < text.length) { out += ch + text[i + 1]; i += 2; continue }
    let j = i
    if (/[0-9]/.test(ch)) {
      while (/[0-9]/.test(text[j] ?? '')) j += 1
      if (text[j] !== '>' && text[j] !== '<') { out += text.slice(i, j); i = j; continue }
    }
    if (ch === '&' && text[i + 1] === '>') j = i + 1
    // PowerShell 的 `*>` / `*>>`（全体重定向到文件）与 `2>&1` 一样要整个剥掉，
    // 否则 `npm run verify *> ` 会留下一个孤立的 `*`，被当成「只测指定文件」→
    // partial-scope 降级，真机惯用写法永远换不来一次 verifies。
    else if (ch === '*' && text[i + 1] === '>') j = i + 1
    else if (text[j] !== '>' && text[j] !== '<') { out += ch; i += 1; continue }
    const op = text[j]
    if (op === '<' && text[j + 1] === '<' && text[j + 2] === '<') j += 3
    else if (text[j + 1] === op) { j += 2; if (op === '<' && text[j] === '-') j += 1 } // >> / << / <<-
    else if (op === '>' && text[j + 1] === '|') j += 2 // >| 覆盖重定向
    else j += 1
    let duplicated = false
    if (op === '>' && text[j] === '&') {
      duplicated = true
      j += 1
      while (/[0-9-]/.test(text[j] ?? '')) j += 1
    } else if (op === '<' && text[j] === '&') {
      duplicated = true
      j += 1
      while (/[0-9-]/.test(text[j] ?? '')) j += 1
    }
    if (!duplicated) {
      while (text[j] === ' ' || text[j] === '\t') j += 1
      if (text[j] === '"' || text[j] === "'") {
        const targetQuote = text[j]
        j += 1
        while (j < text.length && text[j] !== targetQuote) {
          if (text[j] === '\\' && targetQuote === '"' && j + 1 < text.length) j += 1
          j += 1
        }
        if (j < text.length) j += 1
      } else {
        while (j < text.length && !/[\s;|&<>]/.test(text[j])) j += 1
      }
    }
    out += ' '
    i = j
  }
  return out
}

/** 只给已经确定是测量命令的段降级。返回原因，不命中返回空串。 */
function verificationScopeReason(segment) {
  const tokens = splitCommandTokens(withoutShellRedirects(segment)).filter((t) => !t.sep)
  const first = scriptCommandArgs(tokens)
  if (first < 0) return ''
  let i = first
  let family = ''
  let restFrom = -1
  let forwarded = false
  let head = commandBaseName(tokens[i].text)
  if (FORWARDING_RUNNERS.has(head)) {
    const sub = commandBaseName(tokens[i + 1]?.text ?? '')
    if (sub !== 'test' && sub !== 'run') return ''
    // npm/pnpm 自己的 --if-present：脚本不存在时也能成功退出、一条测试都没跑。
    const separator = tokens.findIndex((t, k) => k > i + 1 && t.text === '--')
    const ownEnd = separator < 0 ? tokens.length : separator
    for (let k = i + 2; k < ownEnd; k += 1) {
      if (tokens[k].text.toLowerCase() === '--if-present') return '--if-present 允许脚本缺失时直接成功'
    }
    if (separator < 0) return ''
    i = separator
    restFrom = separator + 1
    family = 'forwarded'
    forwarded = true
  } else if (/^python(?:\d+(?:\.\d+)?)?$/.test(head) && tokens[i + 1]?.text === '-m') {
    const module = (tokens[i + 2]?.text ?? '').toLowerCase()
    if (module !== 'pytest') return ''
    family = 'pytest'
    restFrom = i + 3
  } else if (head === 'pytest' || head === 'py.test') {
    family = 'pytest'
    restFrom = i + 1
  } else if (head === 'jest' || head === 'vitest' || head === 'mocha') {
    family = head
    restFrom = i + 1
  } else if (head === 'node') {
    // node --test 用位置参数挑文件；node --check 不是测试运行，别把它的文件名当子集。
    if (!tokens.slice(i + 1).some((t) => t.text === '--test')) return ''
    family = 'node'
    restFrom = i + 1
  } else if (head === 'go' && tokens[i + 1]?.text === 'test') {
    family = 'go'
    restFrom = i + 2
  } else if (head === 'cargo' && tokens[i + 1]?.text === 'test') {
    family = 'cargo'
    restFrom = i + 2
  } else if (head === 'dotnet' && tokens[i + 1]?.text === 'test') {
    family = 'dotnet'
    restFrom = i + 2
  } else return ''
  if (restFrom < 0 || restFrom >= tokens.length) return ''
  const rest = tokens.slice(restFrom)
  const scopeFlags = forwarded ? JS_SCOPE_FLAGS : VERIFY_SCOPE_FLAGS[family]
  const valueFlags = forwarded ? JS_VALUE_FLAGS : VERIFY_VALUE_FLAGS[family]
  const positionals = []
  for (let k = 0; k < rest.length; k += 1) {
    const low = rest[k].text.toLowerCase()
    if (low === '--') {
      // 选项终止符：后面的普通参数是位置参数（runner 自己的 -- 或 forwarded 之后的第二层）。
      if (k + 1 < rest.length) positionals.push(...rest.slice(k + 1).map((t) => t.text))
      break
    }
    if (!low.startsWith('-')) {
      // vitest 的 `run` 是子命令，不是文件过滤器。
      if (family === 'vitest' && k === 0 && low === 'run') continue
      positionals.push(rest[k].text)
      continue
    }
    const name = low.includes('=') ? low.slice(0, low.indexOf('=')) : low
    if (scopeFlags.has(name)) return `${rest[k].text} 只选择部分测试或直接中止验证`
    if (name === '--if-present' && forwarded) return '--if-present 允许脚本缺失时直接成功'
    const attachedPytestFilter = (family === 'pytest' || forwarded) &&
      ((low.startsWith('-k') && !low.startsWith('--')) || (low.startsWith('-m') && !low.startsWith('--')))
    if (attachedPytestFilter) return `${rest[k].text} 只选择部分测试`
    if ((family === 'jest' || family === 'vitest' || forwarded) && low.startsWith('-t')) {
      return `${rest[k].text} 只按名称筛测试`
    }
    if ((family === 'jest' || family === 'vitest' || forwarded) && (low === '-o' || /^-o[^n]/.test(low))) {
      return `${rest[k].text} 只运行与变更相关的测试`
    }
    if (family === 'go' && (low === '-run' || low.startsWith('-run=') || low === '--run' || low.startsWith('--run=') ||
      low === '-skip' || low.startsWith('-skip=') || low.startsWith('--skip=') || low.startsWith('-list') ||
      low.startsWith('--list') || low === '-short' || low === '--short')) {
      return `${rest[k].text} 只选择部分 Go 测试`
    }
    if (family === 'mocha' && low.startsWith('-g')) return `${rest[k].text} 只按名称筛测试`
    if (forwarded && low.startsWith('-g')) return `${rest[k].text} 把名称过滤转发给测试 runner`
    if (family === 'cargo' && (low === '-p' || low.startsWith('-p=') || /^-p[a-z0-9_-]+$/.test(low))) {
      return `${rest[k].text} 只检查/测试部分 crate`
    }
    // 值带在等号里不占下一个 token；否则跳过选项值。
    if (!low.includes('=') && valueFlags.has(name)) k += 1
  }
  if (positionals.length === 0) return ''
  if (family === 'go') {
    const all = positionals.some((p) => p === './...' || p === '...' || p === 'all')
    const onlyDot = positionals.every((p) => p === '.')
    if (!all && !onlyDot) return `只测试指定包：${positionals.join(' ')}`
    return ''
  }
  return `只运行指定文件/目标：${positionals.join(' ')}`
}

// ── 默认白名单的 argv 语义分类（P0-4）────────────────────────────────────────
//
// 整串正则只回答「字符串像不像某条命令」，回答不了「这条命令实际会干什么」：
// `pytest --version` 前缀命中白名单却一条测试都没跑；`jest --runInBand --unknown`
// 里未知选项的含义只有该 runner 知道。默认清单改为按 argv 判：只认命令头与
// 已知语义的选项；help/version 直接不是测量；缩小范围是 partial；未知选项保守
// 降到 medium。最高档只说「受信 runner 在执行范围内成功返回」。
const ARGV_HELP_VERSION = new Set(['-h', '--help', '-help', '--version', '-version', '-?', '/?'])
const ARGV_JS_SAFE = new Set([
  '--runinband', '--ci', '--verbose', '--silent', '--coverage', '--detectopenhandles',
  '--forceexit', '--json', '--bail', '--no-cache', '--cache', '--colors', '--color',
  '--no-colors', '--expand', '--notify', '--logheapusage', '--nostacktrace', '--run',
  '--allowonly', '--no-file-parallelism', '--fileparallelism', '--isolate', '--no-isolate',
  '--recursive', '--no-color', '--exit', '--parallel', '--check-leaks', '--full-trace',
  '--inline-diffs', '--no-diff', '--no-timeouts', '--forbid-only', '--forbid-pending'
])
const ARGV_RUFF_SCOPE = new Set([
  '--select', '--ignore', '--extend-select', '--extend-ignore', '--per-file-ignores',
  '--exclude', '--extend-exclude', '--exit-zero'
])
const ARGV_OPTION_SPECS = {
  forwarded: { safe: ARGV_JS_SAFE, values: JS_VALUE_FLAGS, scope: JS_SCOPE_FLAGS, shortSafe: 'i' },
  jest: {
    safe: ARGV_JS_SAFE, values: VERIFY_VALUE_FLAGS.jest, scope: VERIFY_SCOPE_FLAGS.jest,
    shortSafe: 'i', info: new Set(['-v'])
  },
  vitest: {
    safe: ARGV_JS_SAFE, values: VERIFY_VALUE_FLAGS.vitest, scope: VERIFY_SCOPE_FLAGS.vitest,
    shortSafe: '', info: new Set(['-v'])
  },
  mocha: {
    safe: ARGV_JS_SAFE, values: VERIFY_VALUE_FLAGS.mocha, scope: VERIFY_SCOPE_FLAGS.mocha,
    shortSafe: 'b', info: new Set(['-V'])
  },
  pytest: {
    safe: new Set([
      '--quiet', '--verbose', '--exitfirst', '--no-header', '--no-summary', '--disable-warnings',
      '--disable-pytest-warnings', '--strict-markers', '--strict-config', '--full-trace',
      '--showlocals', '--no-cov', '--continue-on-collection-errors', '--runxfail'
    ]),
    values: new Set([...VERIFY_VALUE_FLAGS.pytest, '-r']), scope: VERIFY_SCOPE_FLAGS.pytest,
    shortSafe: 'qvxlsraAfFE', info: new Set(['-V'])
  },
  eslint: {
    safe: new Set([
      '--no-ignore', '--quiet', '--no-warn-ignored', '--no-error-on-unmatched-pattern',
      '--cache', '--no-cache', '--debug', '--stats', '--exit-on-fatal-error', '--no-config-lookup',
      '--no-eslintrc'
    ]),
    values: new Set([
      '-c', '--config', '-f', '--format', '-o', '--output-file', '--ext',
      '--env', '--global', '--parser', '--parser-options', '--plugin',
      '--resolve-plugins-relative-to', '--max-warnings', '--cache-location', '--cache-strategy'
    ]),
    scope: new Set(['--ignore-pattern', '--rule', '--stdin', '--stdin-filename']), shortSafe: '', info: new Set(['-v'])
  },
  tsc: {
    safe: new Set([
      '--noemit', '--noemitonerror', '--strict', '--skiplibcheck', '--incremental', '--diagnostics',
      '--extendeddiagnostics', '--pretty', '--force', '--verbose', '--build', '-b', '--listemittedfiles',
      '--listfiles', '--traceresolution', '--noerrortruncation'
    ]),
    values: new Set([
      '-p', '--project', '--target', '--module', '--moduleresolution', '--lib', '--jsx', '--outdir',
      '--rootdir', '--outfile', '--tsbuildinfofile'
    ]),
    scope: new Set(), shortSafe: '', info: new Set(['-v', '--showconfig'])
  },
  ruff: {
    // 不含 --show-files / --show-settings：它们只列文件/打印配置就退出，根本不跑 lint。
    safe: new Set([
      '--no-cache', '--no-fix', '--statistics', '--show-fixes',
      '--preview', '--isolated', '--quiet', '-q', '--verbose', '-v', '--no-respect-gitignore'
    ]),
    values: new Set([
      '--config', '--output-format', '--output-file', '--line-length', '--target-version',
      '--fixable', '--unfixable', '--stdin-filename'
    ]),
    scope: ARGV_RUFF_SCOPE, shortSafe: 'qv', info: new Set(['-V'])
  },
  mypy: {
    safe: new Set([
      '--ignore-missing-imports', '--strict', '--no-strict-optional', '--strict-optional',
      '--no-incremental', '--incremental', '--no-site-packages', '--show-error-codes', '--pretty',
      '--no-error-summary', '--show-error-end', '--hide-error-context', '--no-color-output', '--no-color',
      '--check-untyped-defs', '--disallow-untyped-defs', '--disallow-incomplete-defs',
      '--disallow-any-generics', '--warn-redundant-casts', '--warn-unused-ignores', '--no-pretty'
    ]),
    values: new Set([
      '--config-file', '--python-executable', '--python-version', '--cache-dir',
      '--enable-error-code', '--disable-error-code'
    ]),
    scope: new Set(['--exclude', '--follow-imports']), shortSafe: '', info: new Set(['-V'])
  },
  node: {
    safe: new Set(['--test', '--check', '--watch=false']),
    values: VERIFY_VALUE_FLAGS.node, scope: VERIFY_SCOPE_FLAGS.node, shortSafe: '', info: new Set(['-v'])
  },
  go: {
    safe: new Set(['-v', '-race', '-a', '-json', '-failfast', '-cover', '-x', '-work']),
    values: VERIFY_VALUE_FLAGS.go, scope: new Set([...VERIFY_SCOPE_FLAGS.go, '-c', '--c']), shortSafe: '', info: new Set()
  },
  cargo: {
    safe: new Set([
      '--release', '--all-features', '--no-default-features', '--tests', '--benches', '--all-targets',
      '--workspace', '--all', '--locked', '--offline', '--frozen', '--quiet', '-q', '--verbose', '-v'
    ]),
    values: VERIFY_VALUE_FLAGS.cargo, scope: VERIFY_SCOPE_FLAGS.cargo, shortSafe: '', info: new Set(['-V'])
  },
  dotnet: {
    safe: new Set(['--no-restore', '--nologo', '-nologo', '--no-dependencies']),
    values: VERIFY_VALUE_FLAGS.dotnet, scope: VERIFY_SCOPE_FLAGS.dotnet, shortSafe: '', info: new Set()
  },
  unittest: {
    safe: new Set(['-v', '-b', '-c', '-f', '--verbose', '--buffer', '--catch', '--failfast', '--locals']),
    values: new Set(), scope: new Set(['-s', '-p', '-t', '-k', '--start-directory', '--pattern', '--top-level-directory']),
    shortSafe: '', info: new Set()
  },
  pkg: {
    safe: new Set(['--silent', '-s', '--quiet', '--no-color', '--workspaces', '--include-workspace-root']),
    values: new Set(['--loglevel', '--prefix', '--workspace', '--color']),
    scope: new Set(['--if-present']), shortSafe: '', info: new Set()
  }
}

function scanArgvOptions(rest, spec) {
  const out = { info: '', limited: null, unknown: '', positionals: [], tail: [] }
  for (let k = 0; k < rest.length; k += 1) {
    const original = rest[k].text
    if (original === '--') { out.tail = rest.slice(k + 1).map((t) => t.text); break }
    if (original === '-' || !original.startsWith('-')) { out.positionals.push(original); continue }
    const eq = original.indexOf('=')
    const rawName = eq >= 0 ? original.slice(0, eq) : original
    const name = rawName.toLowerCase()
    const isInfo = (set, raw) => set !== undefined && (set.has(name) || (raw !== undefined && set.has(raw)))
    if (ARGV_HELP_VERSION.has(name) || isInfo(spec.info, rawName)) {
      if (out.info.length === 0) out.info = rawName
      continue
    }
    if (isInfo(spec.scope, rawName)) {
      if (out.limited === null) out.limited = { rule: 'partial-scope', reason: `${rawName} 只选择部分范围或改变验证含义` }
      continue
    }
    if (isInfo(spec.values, rawName)) {
      if (eq < 0) {
        if (k + 1 >= rest.length) {
          if (out.limited === null) out.limited = { rule: 'unknown-option', reason: `${rawName} 缺少取值` }
        } else k += 1
      }
      continue
    }
    if (isInfo(spec.safe, rawName)) continue
    if (!name.startsWith('--') && /^-[A-Za-z]+$/.test(rawName) && spec.shortSafe.length > 0 &&
      [...rawName.slice(1)].every((c) => spec.shortSafe.includes(c))) continue
    if (out.unknown.length === 0) out.unknown = original
  }
  return out
}

function argvWhitelistDescriptor(tokens) {
  const first = scriptCommandArgs(tokens)
  if (first < 0) return null
  const words = tokens.slice(first)
  const head = commandBaseName(words[0].text)
  const args = words.slice(1)
  const arg = (i) => (args[i]?.text ?? '').toLowerCase()
  const one = (family, mode, scan) => ({
    family, mode, groups: [{ role: 'main', tokens: scan, spec: ARGV_OPTION_SPECS[family] }]
  })
  const scripts = new Set(['test', 'verify', 'check', 'lint', 'typecheck', 'build'])
  if (FORWARDING_RUNNERS.has(head)) {
    let used = 0
    let script = arg(0)
    if (script === 'run') { script = arg(1); used = 2 } else if (scripts.has(script)) used = 1
    if (used === 0 || !scripts.has(script)) return null
    const rest = args.slice(used)
    const sep = rest.findIndex((t) => t.text === '--')
    const own = sep >= 0 ? rest.slice(0, sep) : rest
    const groups = [{ role: 'own', tokens: own, spec: ARGV_OPTION_SPECS.pkg }]
    if (sep >= 0) groups.push({ role: 'forwarded', tokens: rest.slice(sep + 1), spec: ARGV_OPTION_SPECS.forwarded })
    return { family: 'forwarded', mode: 'pkg', groups }
  }
  if (['jest', 'vitest', 'mocha', 'pytest', 'py.test', 'eslint', 'tsc', 'mypy'].includes(head)) {
    const family = head === 'py.test' ? 'pytest' : head
    let scan = args
    if (head === 'vitest' && arg(0) === 'run') scan = args.slice(1)
    return one(family, family, scan)
  }
  if (head === 'node') {
    if (arg(0) === '--test') return one('node', 'node-test', args)
    if (/^--check(?:=|$)/.test(arg(0))) return one('node', 'node-check', args)
    if (args[0] && /^test[\\/]/.test(args[0].text)) return one('node', 'node-script', args.slice(1))
    return null
  }
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(head) && arg(0) === '-m') {
    if (arg(1) === 'pytest') return one('pytest', 'pytest', args.slice(2))
    if (arg(1) === 'unittest') {
      const rest = args.slice(2)
      const hasDiscover = (rest[0]?.text ?? '').toLowerCase() === 'discover'
      return one('unittest', hasDiscover ? 'unittest-discover' : 'unittest', hasDiscover ? rest.slice(1) : rest)
    }
    return null
  }
  if (head === 'ruff') {
    if (arg(0) === 'check') return one('ruff', 'ruff', args.slice(1))
    if (args.length === 0 || arg(0).startsWith('-') || !['format', 'server', 'linter', 'clean', 'rule', 'config', 'analyze'].includes(arg(0))) {
      return one('ruff', 'ruff', args)
    }
    return null
  }
  if (head === 'go' && ['test', 'vet', 'build'].includes(arg(0))) return one('go', 'go', args.slice(1))
  if (head === 'cargo' && ['test', 'check', 'clippy', 'build'].includes(arg(0))) {
    return one('cargo', arg(0) === 'test' ? 'cargo-test' : 'cargo-other', args.slice(1))
  }
  if (head === 'dotnet' && ['test', 'build'].includes(arg(0))) {
    return one('dotnet', arg(0) === 'test' ? 'dotnet-test' : 'dotnet-other', args.slice(1))
  }
  return null
}

function argvPositionalLimit(desc, scans) {
  const main = scans.find((s) => s.role === 'main') ?? scans.find((s) => s.role === 'own')
  if (!main) return ''
  const pos = main.positionals
  const joined = (xs) => xs.join(' ')
  if (desc.mode === 'pkg') return pos.length > 0 ? `只运行指定文件/目标：${joined(pos)}` : ''
  if (desc.mode === 'eslint') {
    const all = [...pos, ...main.tail]
    if (all.some((p) => p === '.' || p === './')) return ''
    return all.length === 0 ? '未指定要检查的全量目标' : `只检查指定文件/目录：${joined(all)}`
  }
  if (desc.mode === 'ruff') {
    const all = [...pos, ...main.tail]
    return all.length > 0 && !all.some((p) => p === '.' || p === './') ? `只检查指定文件/目录：${joined(all)}` : ''
  }
  if (desc.mode === 'mypy') {
    const all = [...pos, ...main.tail]
    return all.length > 0 && !all.every((p) => p === '.' || p === './') ? `只检查指定文件/目录：${joined(all)}` : ''
  }
  if (desc.mode === 'tsc') {
    const all = [...pos, ...main.tail]
    return all.length > 0 ? `只检查指定文件：${joined(all)}` : ''
  }
  if (desc.mode === 'node-check') {
    const all = [...pos, ...main.tail]
    const attached = main.tokens?.some((t) => /^--check=/i.test(t.text)) ?? false
    const count = all.length + (attached ? 1 : 0)
    return count === 1 ? '' : count === 0 ? '--check 缺少要检查的文件' : '只检查第一个文件，其余参数不参与语法验证'
  }
  if (desc.mode === 'go') {
    const all = [...pos, ...main.tail]
    if (all.length === 0) return ''
    const allPackages = all.some((p) => p === './...' || p === '...' || p === 'all')
    const onlyDot = all.every((p) => p === '.')
    return allPackages || onlyDot ? '' : `只测试/检查指定包：${joined(all)}`
  }
  if (desc.mode === 'cargo-other') return pos.length > 0 ? `只检查/构建指定目标：${joined(pos)}` : ''
  if (desc.mode === 'dotnet-other') return pos.length > 0 ? `只检查指定项目/目标：${joined(pos)}` : ''
  if (desc.mode === 'unittest' || desc.mode === 'unittest-discover') {
    return pos.length > 0 ? `只运行指定测试模块：${joined(pos)}` : ''
  }
  return ''
}

function classifyDefaultWhitelistStage(segment) {
  const tokens = splitCommandTokens(withoutShellRedirects(segment)).filter((t) => !t.sep)
  const desc = argvWhitelistDescriptor(tokens)
  if (desc === null) return { hit: false }
  const scans = desc.groups.map((g) => ({ role: g.role, ...scanArgvOptions(g.tokens, g.spec) }))
  const info = scans.find((s) => s.info.length > 0)
  if (info) return { hit: true, kind: 'info', reason: `${info.info} 只打印帮助/版本，不执行验证` }
  const scope = verificationScopeReason(segment)
  if (scope.length > 0) return { hit: true, kind: 'limited', rule: 'partial-scope', reason: scope }
  const limited = scans.find((s) => s.limited !== null)
  if (limited) return { hit: true, kind: 'limited', rule: limited.limited.rule, reason: limited.limited.reason }
  const unknown = scans.find((s) => s.unknown.length > 0)
  if (unknown) return { hit: true, kind: 'limited', rule: 'unknown-option', reason: `未识别的选项 ${unknown.unknown}，无法确认它是否缩小或改变了验证` }
  const posReason = argvPositionalLimit(desc, scans)
  if (posReason.length > 0) return { hit: true, kind: 'limited', rule: 'partial-scope', reason: posReason }
  return { hit: true, kind: 'trusted' }
}

/**
 * PowerShell 管道语义：`pytest | Select-Object -Last 5` 之后 `$LASTEXITCODE` 仍是原生程序的退出码
 * （pwsh 对原生可执行文件在管道中保留 LASTEXITCODE），与 POSIX `|` 吞掉退出码不同。
 * 只对 `pwsh` 工具的调用生效；ops_bash / bash 保持原判据。
 */
const PWSH_PIPE_CONSUMER = /^(?:Select-Object|Select|Where-Object|Where|ForEach-Object|ForEach|%|\?|Out-String|Out-Host|Out-Default|Out-Null|Format-Table|Format-List|Format-Wide|Format-Custom|Sort-Object|Sort|Get-Unique|Group-Object|Measure-Object|Tee-Object|ConvertTo-Json|ConvertTo-Csv|ConvertFrom-Json)\b/i
const PWSH_EXIT_ECHO = /^(?:"[^"]*\$LASTEXITCODE[^"]*"|'[^']*\$LASTEXITCODE[^']*'|Write-(?:Output|Host)\s+[^;|]*\$LASTEXITCODE[^;|]*|echo\s+[^;|]*\$LASTEXITCODE[^;|]*|exit\s+\$LASTEXITCODE)$/i

/** 这条管道之后是不是只剩输出整形 cmdlet；是则原生命令的退出码没有丢失。 */
function pwshPipeKeepsExit(stages, i) {
  let j = i + 1
  while (j < stages.length) {
    if (!PWSH_PIPE_CONSUMER.test(stages[j].text)) return false
    const op = stages[j].opAfter
    if (op === '|' || op === '|&') { j += 1; continue }
    return j === stages.length - 1
  }
  return false
}

function defaultWhitelistVerdict(command, powershell = false) {
  const stages = shellStages(command)
  let trusted = false
  let limit = null
  let infoReason = ''
  const reject = (rule, reason) => { if (limit === null) limit = { rule, reason } }
  for (let i = 0; i < stages.length; i += 1) {
    const stage = stages[i]
    const classified = classifyDefaultWhitelistStage(stage.text)
    if (!classified.hit) continue
    if (classified.kind === 'info') {
      if (infoReason.length === 0) infoReason = classified.reason
      continue
    }
    const prev = i > 0 ? stages[i - 1].opAfter : ''
    const next = stage.opAfter
    const hasNext = i + 1 < stages.length
    if (prev === '||') { reject('masked-exit', '验证在 || 右侧，前段成功时它不会执行'); continue }
    if (next === '&') { reject('masked-exit', '验证被放到后台，退出码不参与整条命令'); continue }
    if (hasNext && (next === '||' || next === '|' || next === '|&')) {
      const keeps = powershell && (next === '|' || next === '|&') && pwshPipeKeepsExit(stages, i)
      if (!keeps) { reject('masked-exit', '验证失败会被 || 或管道后段吞掉'); continue }
    }
    if (hasNext && (next === ';' || next === '\n')) {
      const echoOnly = powershell && i === stages.length - 2 && PWSH_EXIT_ECHO.test(stages[i + 1].text)
      if (!echoOnly) { reject('masked-exit', '验证之后的命令会覆盖它的退出码'); continue }
    }
    let recovered = false
    if (next === '&&') {
      for (let j = i + 1; j < stages.length; j += 1) {
        const after = stages[j].opAfter
        const more = j + 1 < stages.length
        if (after === '&') {
          reject('masked-exit', '验证之后的 && 链被放到后台，shell 退出码不反映验证失败')
          recovered = true
          break
        }
        if (more && (after === '||' || after === ';' || after === '\n')) {
          reject('masked-exit', '验证之后的 && 链还能被后续命令兜底或覆盖退出码')
          recovered = true
          break
        }
      }
    }
    if (recovered) continue
    if (classified.kind === 'limited') { reject(classified.rule, classified.reason); continue }
    trusted = true
  }
  if (trusted) return { matched: true, trusted: true }
  if (limit !== null) return { matched: true, verdict: limitedVerdict(limit) }
  if (infoReason.length > 0) {
    return {
      matched: true,
      verdict: { obtains: false, verifies: false, measure: false, rule: 'help-version', confidence: 'none', reason: infoReason }
    }
  }
  return { matched: false }
}

/**
 * 切出顶层 shell 阶段，保留每段之后的控制符。`splitSegments` 只给字符串不给操作符，
 * 无法区分 `npm test && echo ok`（绿必来自测试）与 `npm test || true`（绿可能来自 true）。
 * 引号/反斜杠内不算控制符；heredoc 正文已在调用前抹掉。
 */
function shellStages(command) {
  const stages = []
  let cur = ''
  let quote = ''
  const flush = (opAfter) => {
    const text = cur.trim()
    if (text.length > 0) {
      stages.push({ text, opAfter })
      cur = ''
    }
  }
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (quote.length > 0) {
      cur += ch
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        cur += command[i + 1]
        i += 1
        continue
      }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      cur += ch
      continue
    }
    if (ch === '\\' && i + 1 < command.length) {
      if (command[i + 1] === '\n') { i += 1; continue }
      cur += ch + command[i + 1]
      i += 1
      continue
    }
    if (ch === '\n') { flush('\n'); continue }
    if (ch === ';') { flush(';'); continue }
    if (ch === '&') {
      if (command[i + 1] === '&') { flush('&&'); i += 1; continue }
      // 2>&1 / &>file 是重定向，不会把命令放到后台。
      if (cur.endsWith('>') || cur.endsWith('<') || command[i + 1] === '>') { cur += ch; continue }
      flush('&')
      continue
    }
    if (ch === '|') {
      if (command[i + 1] === '|') { flush('||'); i += 1; continue }
      if (cur.endsWith('>')) { cur += ch; continue } // >| 是覆盖重定向
      if (command[i + 1] === '&') { flush('|&'); i += 1; continue }
      flush('|')
      continue
    }
    cur += ch
  }
  flush('')
  return stages
}

/** 这条已验证命令的成功是否可能被 shell 吞掉/短路；返回原因或空串。 */
function verificationLimitReason(command, cfg) {
  const stages = shellStages(command)
  const isVerify = (text) => cfg.measureCommands.test(text)
  let trusted = false
  let limit = null
  const reject = (rule, reason) => { if (limit === null) limit = { rule, reason } }
  for (let i = 0; i < stages.length; i += 1) {
    const stage = stages[i]
    if (!isVerify(stage.text)) continue
    const prev = i > 0 ? stages[i - 1].opAfter : ''
    const next = stage.opAfter
    const hasNext = i + 1 < stages.length
    if (prev === '||') { reject('masked-exit', '验证在 || 右侧，前段成功时它不会执行'); continue }
    if (next === '&') { reject('masked-exit', '验证被放到后台，退出码不参与整条命令'); continue }
    if (hasNext && (next === '||' || next === '|' || next === '|&')) {
      reject('masked-exit', '验证失败会被 || 或管道后段吞掉'); continue
    }
    if (hasNext && (next === ';' || next === '\n')) {
      reject('masked-exit', '验证之后的命令会覆盖它的退出码'); continue
    }
    // `验证 && 后续` 不只看紧邻的一段：整条 && 链仍可能被后面的 || 兜底、
    // 被 ; / 换行接到另一条命令之后，或被末尾的 & 整体后台化。
    // 例如 `npm test && echo ok || true` 与 `npm test && echo ok; true` 都会给绿色。
    let recovered = false
    if (next === '&&') {
      for (let j = i + 1; j < stages.length; j += 1) {
        const after = stages[j].opAfter
        const more = j + 1 < stages.length
        if (after === '&') {
          reject('masked-exit', '验证之后的 && 链被放到后台，shell 退出码不反映验证失败')
          recovered = true
          break
        }
        if (more && (after === '||' || after === ';' || after === '\n')) {
          reject('masked-exit', '验证之后的 && 链还能被后续命令兜底或覆盖退出码')
          recovered = true
          break
        }
      }
    }
    if (recovered) continue
    const scope = verificationScopeReason(stage.text)
    if (scope.length > 0) { reject('partial-scope', scope); continue }
    trusted = true
  }
  return trusted ? null : limit
}

function limitedVerdict(limit) {
  return { obtains: true, verifies: false, measure: true, rule: limit.rule, confidence: 'medium', reason: limit.reason }
}

/**
 * 抹掉 heredoc 的正文，只留下真正会执行的命令行骨架。
 *
 * `cat > x.sh <<'EOF'\npython probe.py\nEOF` 干的事只有一件：把那段文本写进文件。
 * 它一个进程都没起，更没跑那个探针 —— 但旧实现把整条命令（含正文）丢给
 * runsProbeScript，正文里的 `python probe.py` 于是被当成本次执行：一次写入直接
 * 变成一次测量，C 被洗白。
 *
 * 保留终止行之后的命令：`<<EOF` 只吞到终止行为止，后面接的 `npm test` 是真跑的
 * 第二条命令。终止符必须独占一行（允许前导空白，`<<-` 形态允许 tab）。
 *
 * 不是 heredoc 的 `<<` 不处理：`1<<2` 是移位，`a << b` 在 shell 里也不成立。
 * 判据要求 `<<` 后面紧跟一个合法的 word（可带引号），否则原样保留。
 */
export function stripHeredocBodies(command) {
  if (typeof command !== 'string' || !command.includes('<<')) return command
  const lines = command.split('\n')
  const out = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    out.push(line)
    i += 1
    // 一行里可能有多个 heredoc（`cat <<A <<B`），但它们的正文是**顺序**拼接的。
    // 这里按出现顺序逐个吞，够用且不会误吞：真实命令行里多 heredoc 极少。
    const openers = [...line.matchAll(/<<(-?)\s*(?:'([^']*)'|"([^"]*)"|([\w.-]+))/g)]
    for (const opener of openers) {
      const strip = opener[1] === '-'
      const marker = (opener[2] ?? opener[3] ?? opener[4] ?? '').trim()
      if (marker.length === 0) continue
      while (i < lines.length) {
        const body = strip ? lines[i].replace(/^\t+/, '') : lines[i]
        const isEnd = body.trim() === marker
        i += 1
        if (isEnd) break
      }
    }
  }
  return out.join('\n')
}

export function measureVerdict(name, args, cfg) {
  // 一个布尔装不下两个问题。
  //
  //   obtains —— 这次执行有没有向模型交回一条它此前没有的事实？
  //              （跑了、有输出、有退出码。`--fix` 不算：它交回的是被改过的文件。）
  //   verifies —— 这条事实能不能回答「改动对不对」？
  //              （只有 high 证据才能：全量、无遮蔽、未因未知选项降级的验证。
  //               探针脚本、内联 stdin、description-intent 都只取得事实，不证明正确。）
  //
  // 两个问题对应两条闸门，混用一个布尔时必然有一边判错：
  //   · A（同一处连续改了 N 次）问的是「你有没有验证过你的修法」→ 看 verifies。
  //     过去 `description-intent` 也算，于是模型在 description 里写一句「测试一下」
  //     就能把 A 的计数清零，而它一个断言都没跑。
  //   · obtains 不解除任何闸门（0.5.1 起 A 与 C 合成一笔账，都只看 verifies）。
  //     旧注释在这里写「C 看 obtains」、在 createMeasureSettler 里写「obtains 能清 C 的账」，
  //     那是 0.4.x 的残留，与实现相反：代码一直是 `if (cfg.decayEditsOnVerify && checked)`。
  //     一条 `--fix` 改变的是文件，不是「这批改动对不对」这个结论 ——
  //     C 的原话「中间没有跑过任何验证」在它之后仍然成立。
  //
  // `measure` 保留为 obtains 的别名：`isMeasurement` 是导出的公共判据，外部调用方
  // 与日志里 `status=confirmed` 的既有口径都挂在它上面，拆语义不该顺手改掉那个口径。
  const NO = { obtains: false, verifies: false, measure: false, rule: 'not-measurement', confidence: 'none' }
  const YES = (rule, confidence = 'high') => ({
    obtains: true,
    // 只有 high 才升到 verifies。medium（候选脚本）/ low（自称）都只算「看见了点东西」。
    verifies: confidence === 'high',
    measure: true,
    rule,
    confidence
  })
  if (HARD_MEASURE_TOOLS.has(name)) return YES('hard-tool')
  // 父 run_code 的参数只有编排源码，不是已执行命令。注释、字符串、动态变量、
  // 未执行分支都可能让静态解析把「提到 npm test」误判为「跑过 npm test」。
  // 真正执行的是 tool/ptc-dispatch 子调用：它们被改写成普通工具事件，各自过同一判据。
  if (name === 'run_code') return { ...NO, rule: 'ptc-root' }
  if (!SOFT_MEASURE_TOOLS.has(name)) return NO
  // 命令原文，以及**去掉 heredoc 正文**之后的可执行骨架。
  //
  // 后续每一条判据都看骨架，不看原文：`cat > x.sh <<'EOF' … npm test … EOF`
  // 里的 `npm test` 是文件内容，不是这次执行。否决与白名单都基于骨架，
  // 才能保证「写脚本」与「跑脚本」不会被混成一件事。
  const rawCommand = typeof args?.command === 'string' ? args.command : ''
  const command = rawCommand.length > 0 ? stripHeredocBodies(rawCommand) : ''
  const script = typeof args?.script_path === 'string' ? args.script_path : ''
  const description = typeof args?.description === 'string' ? args.description : ''
  // 改文件 / watch / 装依赖的 flag 一票否决：这条命令跑过不等于验证过。
  // 放在最前面而不是跟在某条判据后面，是因为它会同时污染 command-whitelist、
  // probe-script 与 description-intent 三条路（`eslint . --fix` 三条都能命中）。
  // 被否决时仍回自己的 rule，日志里才分得清「压根不是命令」与「是命令但不验证」。
  if (command.length > 0) {
    const veto = writeModeReason(command)
    if (veto.length > 0) {
      return { obtains: true, verifies: false, measure: false, rule: 'write-mode', confidence: 'none', reason: veto }
    }
  }
  if (command.length > 0 && cfg.measureCommands === DEFAULT_MEASURE_COMMANDS) {
    const semantic = defaultWhitelistVerdict(command, name === 'pwsh')
    if (semantic.matched) return semantic.trusted ? YES('command-whitelist') : semantic.verdict
  } else if (command.length > 0 && anySegmentMatches(command, cfg.measureCommands)) {
    // 用户自定义 measureCommands 保持显式正则语义；范围/遮蔽仍由下面同一套判据降级。
    const limit = verificationLimitReason(command, cfg)
    return limit === null ? YES('command-whitelist') : limitedVerdict(limit)
  }
  if (script.length > 0 && anySegmentMatches(script, cfg.measureCommands)) {
    // script_path 与 command 走同一套范围/遮蔽判据：`npm test || true` 的退出码被兜底，
    // 不能因为是 script_path 字段就跳过 verificationLimitReason 直接给 high。
    const limit = verificationLimitReason(script, cfg)
    return limit === null ? YES('script-whitelist') : limitedVerdict(limit)
  }
  // 白名单之外的第二条路：跑一个**带探针语义的脚本文件**。
  //
  // 2026-12-02 13:17 的真机案例：模型写完 `_probe_body.py` 立刻执行
  // `cd "…/江苏省英才计划" && "…/python/python.exe" _probe_body.py`，
  // 拿到了「每篇末尾有空段落」这个新事实 —— 但命令里一个白名单关键词都没有，
  // 于是 isMeasurement 判 false，measure 行根本没落盘，面板「测量」格停在 `—`，
  // 面板还会把它算成 `class=shell`（看起来像「提醒后仍在瞎跑命令」）。
  if (command.length > 0 && runsProbeScript(command, cfg)) return { ...YES('probe-script', 'medium'), verifies: false }
  if (script.length > 0 && probeScriptName(script, cfg)) return { ...YES('probe-script', 'medium'), verifies: false }
  // 只剩「自称在测量」这一条弱证据时，要求它同时不像读文件/列目录。
  // 这是六条判据里唯一一条**听模型自己说**的，所以 confidence 只能是 low：
  // 它开口时 C 会被洗白，而证据只有一句 description。过去它和命令白名单一样记 high。
  if (description.length > 0 && cfg.measureIntent.test(description)) {
    if (!/^\s*(ls|dir|cat|type|head|tail)\b/i.test(command)) return YES('description-intent', 'low')
  }
  return NO
}

/**
 * 宿主把工具参数以**原始 JSON 字符串**落进 `tool/call`。
 *
 * `dsh-session/src/types.ts` 的类型就是 `arguments: string`，`dsh-tools/src/batch.ts:247`
 * 原样 append 模型产出的那串 JSON；解析只发生在执行侧（`batch.ts:98` 的 parseArguments），
 * 结果**不回写事件**。唯一的例外是 PTC 子调用（`tool/ptc-dispatch-start`），它给的是对象。
 *
 * 旧版这里写成 `typeof data.arguments === 'object' ? data.arguments : {}`，于是每一条
 * 原生工具调用都拿到空对象：`isMeasurement` 读不到 `command`、恒判非测量，
 * 真机 95 330 条 `tool/call` 里原生 `bash`/`pwsh` 一条 `measure` 行都没产出过。
 */
function parseToolArgs(raw) {
  if (raw !== null && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return {}
  const text = raw.trim()
  if (text.length === 0) return {}
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    // 模型偶发产出坏 JSON，执行侧同样退回原始串。这里给空对象，
    // 让调用方按「参数未知」处理，不让一条畸形事件打断整条事件链。
    return {}
  }
}

/**
 * 抹掉注释与字符串字面量，只留可执行骨架。
 *
 * PTC 写入识别只能看骨架：整段原文里出现 `writeFile` 很可能是在**读**源码、
 * grep 这个词、或者注释里提了一句。真机统计里旧正则命中 208 次，其中 19 次是
 * 这种纯文本误命中，同时漏掉 75 次 `tools.edit` 真写入。
 */
function stripCodeTrivia(code) {
  if (typeof code !== 'string' || code.length === 0) return ''
  let out = ''
  let i = 0
  const n = code.length
  while (i < n) {
    const ch = code[i]
    if (ch === '/' && code[i + 1] === '/') {
      while (i < n && code[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      i += 1
      while (i < n) {
        if (code[i] === '\\') { i += 2; continue }
        if (code[i] === quote) { i += 1; break }
        i += 1
      }
      // 留一个占位符，避免 `a+.b` 这种拼接被粘成新标识符。
      out += '""'
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/**
 * PTC 代码里「真的在写文件」的调用形状。
 *
 * 只认调用，不认名字：`/\.write\s*\(/` 会命中 `stdout.write`，所以逐个列白名单；
 * `fs.write`/`fs.writeSync` 保留（探针脚本里确实这么写），但要求前面是 `fs`。
 * `tools.edit` 是实际最常用的一条，旧版漏得最多。
 */
const PTC_WRITE_CALL =
  /\btools\s*\.\s*(?:write|edit|apply_patch|ops_write|notebook_edit)\s*\(|\bwriteFile(?:Sync)?\s*\(|\bappendFile(?:Sync)?\s*\(|\bfs\s*\.\s*(?:write|writeSync)\s*\(/

/**
 * 这次测量「管得到」哪些目录。
 *
 * `workdir` 本身是目录（直接规整）；命令里出现的路径可能是文件也可能是目录，
 * 一律按目录处理（`npm test -- src/a.test.js` 的父目录同样是它的管辖范围）。
 */
export function measureDirs(args, cwd) {
  const dirs = new Set()
  // `workdir` 优先，其次是**会话工作目录**。
  //
  // 为什么必须带上 cwd：裸 `npm test` 的参数里一个路径都没有，旧实现给出空集合，
  // settler 于是走 `dirs.size === 0` 分支把 **全部** streakEdits 清掉 —— 在 A 项目
  // 跑一次绿测试，B 项目里改完没验证的记录也一起被洗白，C 的计数直接归零。
  // 会话的 cwd 就是这次测量的真实管辖范围（`session.header.cwd`，宿主自己也是
  // 这么读的：dsh-agent-loop / dsh-api-session-controller 都取 `session.header.cwd`）。
  //
  // 参数顺序上 cwd 是可选的：老调用方（测试、外部使用者）不传就还是旧行为，
  // 但**插件内部一律传**。少传的代价是「清洗白」这个方向，不是多报。
  const workspace = normDir(args?.workdir) || normDir(cwd)
  const collect = (text, base = workspace) => {
    if (typeof text !== 'string' || text.length === 0) return
    // `cd <dir> && npm test`：这里那段路径本身就是目录，不能交给 dirOf（会多剥一层，
    // 让 `cd ~/projB` 变成 `~`，于是兄弟目录的测量洗白了 projA 的盲改计数）。
    let rest = text
    for (const match of text.matchAll(/\bcd\s+("[^"]+"|'[^']+'|[^\s&;|]+)/gi)) {
      const raw = match[1].replace(/^["']|["']$/g, '')
      if (raw.length > 0) {
        const expanded = raw.startsWith('~') ? expandHome(raw) : raw
        // `cd src` 这种相对写法要靠 workdir 才能落地；两者都缺就跳过，
        // 否则 `cd ..` 会变成一个恒不匹配的目录名，白占一个候选。
        const dir = isAbsPath(expanded)
          ? normDir(expanded)
          : base.length > 0
            ? normDir(join(base, expanded))
            : ''
        if (dir.length > 0) {
          dirs.add(dir)
          // **cd 一旦出现，它就把管辖范围整体搬走了。**
          //
          // 旧实现只是「额外加一个候选」，`workspace` 仍然留在集合里，而匹配是
          // `candidate.startsWith(dir+'/') || dir.startsWith(candidate+'/')` ——
          // 只要候选含 cwd，任何一次测量都能命中 cwd 下的一切。于是
          // `cd C:/other && npm test` 会把本目录的 streakEdits 全清掉：
          // 「在 B 项目跑一次绿测试，A 项目改完没验证的记录被一起洗白」。
          //
          // 真机证据：历史日志里 `signals=C` 有 253 条，其中 58 条同时记着
          // `measured=yes`（23%）—— 「改了没测量」与「这一步测过」同时成立，
          // 最自然的解释就是测量发生在另一个目录、被 cwd 无条件纳入后算到了本目录头上。
          //
          // 判定在 `leadsWithCd`（收集前算好），这里只负责把 cd 目标收进候选。
        }
      }
      rest = rest.split(match[0]).join(' ')
    }
    // 剥掉重定向目标（如 `npm test > C:/other/out.log`），否则输出文件所在目录会被当成
    // 测量管辖目录，把别的目录的盲改/编辑账一起洗掉。引号内路径保留原样。
    rest = withoutShellRedirects(rest)
    // 用 dirOfMatch 而不是 dirOf：命令里的路径可能是目录（`tsc -p C:/work`），
    // 一律按文件剥父目录会把候选退化成盘符根，进而洗白整盘（见 dirOfMatch 注释）。
    for (const match of rest.matchAll(/[A-Za-z]:[\\/][^\s"'`;,)]+|\/(?:[\w.-]+\/)+[\w.-]*/g)) {
      // `https://mypy.readthedocs.io/en/stable` 里的 `s://…` 长得就像盘符路径，
      // 过去会变成一个叫 `s://mypy.readthedocs.io/en/stable` 的候选目录。URL 永远不是工作目录。
      if (match[0].includes('://')) continue
      dirs.add(dirOfMatch(match[0]))
    }
  }
  // 先把 cwd 记下来，等命令解析完再决定它是否仍在管辖范围内。
  //
  // 判据：**第一条有内容的段是不是 cd**。
  //   · `cd C:/other && npm test` —— 第一条就是 cd，工作目录被整体搬走，
  //     workspace 不再参与（否则等于给「在别处跑测试」开洗白通道）；
  //   · `npm test && cd sub && npm test` —— 第一条在 workspace 里跑，
  //     workspace 必须留着，否则真跑过的账清不掉（方向相反：C 多报）。
  const firstSegment = splitSegments(typeof args?.command === 'string' ? args.command : '')
    .map((s) => s.trim())
    .find((s) => s.length > 0)
  const leadsWithCd = typeof firstSegment === 'string' && /^cd\s+\S/i.test(firstSegment)
  collect(args?.command)
  collect(args?.script_path)
  // 命令里没有 cd 时，workspace 就是默认管辖范围（裸 `npm test` 的形态）。
  // 有 cd 时它已经被搬走，不再加入 —— 否则等于给「在别处跑测试」开了洗白通道。
  if (!leadsWithCd && workspace.length > 0) dirs.add(workspace)
  // 父 run_code 的 code 是编排源码，不是某一次实际执行的命令或目录事实。
  // 测量只可能来自 tool/ptc-dispatch* 子派发；届时的子调用 args 带真实的
  // command / script_path / workdir，由上面的普通路径解析即可，无需解析父源码。
  return dirs
}

/**
 * O 的「同一组验证」身份：工具名 + 规范化命令。
 *
 * 为什么必须压空白：`npm  test` / `npm test ` / 换行写成多行，是同一条命令；
 * 不归一化的话每次敲法不同就是新 key，O 永远数不到一起。
 * 没有命令时（只给 script_path 的调用、或 lsp_diagnostics 这类无命令工具）退化成目录集合，
 * 这样「同一个 workspace 反复跑诊断」仍然算同一组验证。
 */
export function measureKey(tool, args, cwd) {
  // `??` 链必须三段：PTC 根调用的参数只有 { code }，没有 command / script_path。
  // 少了 code 时所有 run_code 调用都退化成 `run_code|`（measureDirs 也读不出目录），
  // 于是 O 把「npm test」和「cargo build」当成同一组验证 —— 两条独立回路来回翻转
  // 会被读成「同一组验证在 ok/fail 之间振荡」，O 在 PTC 会话里等于常亮。
  const raw = args?.command ?? args?.script_path ?? args?.code ?? ''
  // code 里换行有语义（`await` 分行写），不能像命令行那样把空白全压掉：
  // 压掉之后两条只差分行的不同脚本会撞成同一个 key。只收行内空白、保留行结构。
  const script = String(raw)
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
  // 命令里没有路径时，**必须**把会话 cwd 带进 key。
  //
  // 旧实现 `measureKey('bash', {command:'npm test', workdir:'C:/projA'})` 与
  // `{...'D:/projB'}` 都返回 `"bash|npm test"` —— 两个项目的测试共用一条 O series，
  // 「A 项目翻转 → B 项目翻转」被读成「同一条回路在振荡」。
  //
  // 带 workdir 时拼在命令后面（不同目录的同名命令是两条独立回路）；不带时用 cwd 兜底。
  // cwd 只影响**兜底**，不改变「命令本身相同就算同一组」这条主判据。
  const scope = normDir(args?.workdir) || normDir(cwd)
  if (script.length > 0) return scope.length > 0 ? `${tool}|${script}|${scope}` : `${tool}|${script}`
  // 无命令参数的工具（如 lsp_diagnostics）先退到**文件级** path / file_path：
  // 退到目录集合会让「对 a.ts 诊断恒红 → 对 b.ts 诊断恒绿」共用一条 O series，
  // 把两个文件各自稳定的状态读成同一组验证在振荡（SIG-7 真正的关闭条件）。
  const rawPath = typeof args?.path === 'string' ? args.path : typeof args?.file_path === 'string' ? args.file_path : ''
  const cleanPath = rawPath.trim().replace(/^['"]|['"]$/g, '')
  if (cleanPath.length > 0) {
    const absPath = isAbsPath(cleanPath) ? cleanPath : scope.length > 0 ? join(scope, cleanPath) : cleanPath
    return `${tool}|file:${normDir(absPath)}`
  }
  return `${tool}|${[...measureDirs(args, cwd)].sort().join(',')}`
}

/**
 * 错误文本 → 稳定指纹。目标不是「相等」而是「同一类」：
 * 报错变的是行号、时间戳、临时路径、内存地址，不变的是异常类和消息骨架。
 */
export function errorFingerprint(text) {
  const lines = stripFileUrl(text).split('\n')
  // 取窗口的起点必须是**第一条真正的失败锚点行**，不能是文本开头。
  // 旧实现是 `.slice(0, 6)`：pytest 的前 6 行恒为会话头（`platform ...` /
  // `rootdir:` / `plugins:` / `collected N items`），jest 的前几行是 `RUNS`/`PASS`
  // 进度行 —— 于是两个完全不同的失败拿到同一个指纹（S1，实测 pytest 两个用例
  // 塌成 234f392b7ecf182d）。先跳过会话头/进度行/聚合行，再取 6 行窗口。
  let start = 0
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.replace(/\r$/, '').trim()
    if (line.length === 0) continue
    if (isAggregateLine(line)) continue
    if (PYTEST_PROGRESS.test(line)) continue
    if (LOGGER_NOISE.test(line)) continue
    if (RUNNER_NOISE.test(line)) continue
    if (PASS_LINE.test(line)) continue
    if (looksLikeFailure(line)) {
      start = index
      break
    }
  }
  const head = lines.slice(start, start + 6).join('\n')
  // 这里**不再做数字归一化**（旧的第 690 行 `.replace(/\d+(?:\.\d+)?/g, '<n>')`）。
  // 位置类数字（`:12:29`、`(12,9)`、`line 12`）已经被上面两条路径规则整体吃进 `<path>`，
  // 剩下的数字是**失败语义**：`case-1`/`case-2`、`TS2322`、`expected 3 to be 4`。
  // 把它们归一，健康 TDD 每轮换用例名就会被 B 当成「同一个错重复 N 次」（实测误报），
  // 同时 F 数「不同指纹数」永远数不到 3 种（实测漏报）—— 同一个 bug 的两个方向。
  // 这也让本函数与 failureItemFingerprint（:979）口径一致：后者刻意保留数字，见 :975。
  const normalized = head
    .replace(/\b[0-9a-f]{8,}\b/gi, '<hex>')
    .replace(/[A-Za-z]:\\[^\s"']+/g, '<path>')
    .replace(/(?<![\w.])\.{0,2}\/[^\s"']{6,}/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300)
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16)
}

/**
 * 报错文本里的「目标」——第一个像路径的东西，数字归一化后保留。
 *
 * B 的 episode key 需要它：`open 'C:/work/a.js'` 与 `open 'C:/work/b.js'`
 * 是同一类 ENOENT，但不是同一个 episode，不能合并计数（否则两个文件各错一次
 * 就被当成「同一个报错吃了两次」）。
 */
/**
 * 在一段文本里找第一个源码路径，返回 token 本身、它在文本里的位置、以及
 * **剥过 `file://` 前缀之后**的文本。
 *
 * 单独抽出来是因为调用方还需要「路径后面紧跟的那段位置标记」：
 * `src/a.ts(12,9): error TS2322: ...` 里要留的是 `error TS2322: ...`，
 * 而不是把 `(12,9)` 也算进失败身份（同一错误仅行号漂移就变成另一条失败）。
 */
function extendRelativeHit(raw, hit) {
  const start = extendLeft(raw, hit.index, MAX_GAP_SEGMENTS)
  if (start >= hit.index) return { token: hit[0], index: hit.index }
  return { token: raw.slice(start, hit.index + hit[0].length), index: start }
}

/**
 * 这个位置是否落在 `//` 行注释里（`://` 是 URL，不算注释）。
 *
 * 报错正文里常带注释：`at // see src/a.ts:12:3`、`//comment src/b.ts:3:1`。
 * 不区分的话 token 会抽成 `// see src/a.ts` —— 目标键变成一个注释短语，
 * 同一个错换个注释就换了身份（B/F 的 episode 与错误族被拆散，SIG-5）。
 * 只按「同一行、token 起点之前」判定，跨行栈帧不受影响。
 */
function inLineComment(text, index) {

  const lineStart = text.lastIndexOf('\n', index - 1) + 1
  const before = text.slice(lineStart, index)
  const hit = before.indexOf('//')
  if (hit >= 0 && !(hit > 0 && before[hit - 1] === ':')) return true
  return text.startsWith('//', index)
}

function matchSourceToken(text) {
  const raw = stripFileUrl(text)

  // ① 绝对路径或 `./` 相对路径：V8 栈帧、ENOENT 的引号路径、go/python/eslint 的 path:line。
  //    终止符含 `(`：`a.cs(12,9)` 的括号行号交给 stripLocators，正则不该跨过去。
  //    先试「带空格的绝对路径」：通用正则在第一个空格就停，会把
  //    `C:/work/My Project/src/a.ts` 截成 `c:/work/my`（第三轮缺陷 2）。
  const spaced = matchSpacedAbsolute(raw)
  // 绝对路径 / 根相对路径。**不再因为「带空格的绝对路径已命中」就跳过**：候选一律生成，
  // 最后由覆盖关系裁决（第八轮终审缺陷 1）。
  const absolute = /(?:(?<![\w])[A-Za-z]:[\\/]|(?<![\w.\/:\]])(?!\/\/)\.{0,2}\/)[^\s"';()]+/i.exec(raw)
  // ② 裸相对路径：编译器最爱这么写（tsc 的 `src/a.ts(12,9)`、pytest 的 `tests/test_a.py::x`）。
  //    必须靠「目录 + 已知源码扩展名」来认，否则 `7/8`、`and/or`、`TCP/IP` 都会被当路径。
  // 相对路径与「绝对路径的 \`/x\` 后缀分支」可能同时命中，此时取**覆盖更长**的那个：
  // \`src/app/[id]/page.tsx\` 的 REL_SOURCE 命中全长，而绝对路径正则只抢到 \`/page.tsx\`
  // （第五轮缺陷 C 的相对形态）。只按固定优先级返回会让后缀片段赢过完整路径。
  const relativeHit = REL_SOURCE.exec(raw)
  const relative = relativeHit === null ? null : extendRelativeHit(raw, relativeHit)
  // ③ 根目录裸文件名：`a.ts(12,9)`、`test_a.py::x`。只在紧跟位置标记时认（第三轮缺陷 1）。
  //    先试「带空格的裸文件名」：`my file.ts(12,9)` 只吃 `[\w.@+-]+` 会塌成 `file.ts`，
  //    于是 `my file.ts` / `other file.ts` / `third file.ts` 三个不同文件变成同一个目标
  //    （第四轮缺陷 B）：P 把「逐个修独立文件」误报成补丁链，B 把不同文件的同一个报错
  //    误报成「同一个操作重复报错」。
  const relativeWins = relative !== null && (absolute === null || relative.token.length > absolute[0].length)
  const spacedBare = spaced === null && absolute === null && relative === null ? matchSpacedBare(raw) : null
  const bare = spaced === null && absolute === null && relative === null && spacedBare === null ? BARE_SOURCE.exec(raw) : null
  // 候选**全部**生成，再按「覆盖关系」裁决，而不是谁先命中就返回谁。
  //
  // 早先是 `spaced` 一命中就 return：`src/项目/[...slug]/page.tsx(12,9)` 里那个裸 `/`
  // 分支在 `项目` 后面命中（`\\w` 只覆盖 ASCII，中文不算词字符，lookbehind 放行），
  // 于是目标被截成 `/[...slug]/page.tsx` —— 同一个文件写成 ASCII 目录就没事，
  // 写成中文目录就换身份，位置漂移判定全线失效（第八轮终审缺陷 1）。
  //
  // 通用规则：一个候选若**起点落在另一个候选内部、且被它完整覆盖**，它就是那个更长
  // 候选的后缀碎片，淘汰。这与语言、字符集无关，纯看区间包含关系。
  const ordered = []
  if (spaced !== null) ordered.push(spaced)
  const abs = absolute === null ? null : { token: absolute[0], index: absolute.index }
  if (relativeWins) {
    ordered.push(relative)
    if (abs !== null) ordered.push(abs)
  } else {
    if (abs !== null) ordered.push(abs)
    if (relative !== null) ordered.push(relative)
  }
  if (spacedBare !== null) ordered.push(spacedBare)
  if (bare !== null) ordered.push({ token: bare[0], index: bare.index })

  for (const cand of ordered) {
    // 落在行注释里的候选一律不算：`at // see src/a.ts:12:3` 过去抽成 `// see src/a.ts`，
    // 目标键变成注释短语 —— 同一个错换个注释就换身份（SIG-5）。URL 的 `://` 已由
    // inLineComment 排除，且 absolute 候选的 lookbehind 本身就不吃它。
    if (inLineComment(raw, cand.index)) continue
    const end = cand.index + cand.token.length
    const covered = ordered.some((other) => other !== cand
      && other.token.length > cand.token.length
      && other.index <= cand.index
      && other.index + other.token.length >= end)
    if (!covered) return { token: cand.token, index: cand.index, raw }
  }
  return { token: '', index: -1, raw }
}

/**
 * 多行输出的「锚点正文」：洗掉那些**带路径却不说明哪一条失败了**的行。
 *
 * 只在多行输入上生效（单行调用原样返回，主循环逐行调它时零开销、零行为变化）。
 * 为什么必须有：pytest 的 `rootdir: C:/work/proj` 是正文里第一个路径，jest 的
 * `RUNS test/a.test.js` 同理 —— 直接取「第一个路径」会把整段失败的目标记到
 * 项目根或一个**通过了**的文件上（第五轮缺陷，实测）。
 */
function anchorText(text) {
  const raw = String(text ?? '')
  if (!raw.includes('\n')) return raw
  return raw
    .split('\n')
    .filter((rawLine) => {
      const line = rawLine.replace(/\r$/, '').trim()
      if (line.length === 0) return false
      if (RUNNER_NOISE.test(line)) return false
      if (LOGGER_NOISE.test(line)) return false
      if (PYTEST_PROGRESS.test(line)) return false
      // 通过行同理：jest 的 `PASS  test/a.test.js` 是**过了**的文件，把它当成整段
      // 失败的目标，B 会对着一个没有失败的文件说「这个错重复了 N 次」。
      if (PASS_LINE.test(line)) return false
      return true
    })
    .join('\n')
}

// ── P-M1：核心测试目标键（只供 M 的新观测口径使用，O/P 仍用旧 measureKey）──────
//
// 为什么不用句向量相似度归并命令：真机里相邻验证命令相似度 0.90 的往往正是
// `node test/panel.mjs` 与 `node test/sim.mjs` 这种不同测试文件；而同一回路重试
// 真正变化的是 `cd` 前缀、`| tail -N` 参数、重定向目标这些**可机械剥离的包装层**。
// 这里只用确定性 shell 分词（复用 splitSegments / splitCommandTokens / stripHeredocBodies）
// 提取 runner + 测试目标文件，绝不把整条原始命令字符串当身份，也不退化成目录粗键。
const TARGET_PKG_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const TARGET_TEST_RUNNERS = new Set(['jest', 'vitest', 'mocha', 'pytest'])
// 值与测试文件路径无关、但后面跟一个独立 token 的选项（防把 `-k foo` 的 `foo` 当测试文件）。
const TARGET_VALUE_FLAGS = new Set(['-t', '-k', '-g', '--grep', '-f', '--testnamepattern', '--reporter', '--config', '-c', '--root', '-r', '-w', '--workspace'])

function cleanDotSegments(p) {
  const leadSlash = p.startsWith('/')
  const isUnc = p.startsWith('//')
  const out = []
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..' && !out[out.length - 1].endsWith(':')) out.pop()
      continue
    }
    out.push(part)
  }
  const prefix = isUnc ? '//' : leadSlash ? '/' : ''
  const body = out.join('/')
  return body ? `${prefix}${body}` : prefix
}

function normTargetDir(rawDir, baseDir) {
  const raw = String(rawDir ?? '').trim().replace(/^['"]|['"]$/g, '')
  if (raw.length === 0) return baseDir
  if (isAbsPath(raw)) return cleanDotSegments(normDir(raw))
  if (baseDir.length === 0) return cleanDotSegments(normDir(raw))
  return cleanDotSegments(`${baseDir}/${raw.replace(/\\/g, '/')}`)
}

/** 从非 flag 参数里取测试目标路径/模式；--flag=value 直接跳过，重定向目标不当测试文件。 */
function pickTargetArg(tokens, startIdx) {
  for (let j = startIdx; j < tokens.length; j += 1) {
    const tok = tokens[j]
    if (tok.startsWith('>')) break
    if (tok.startsWith('-')) {
      const key = tok.split('=')[0].toLowerCase()
      if (!tok.includes('=') && TARGET_VALUE_FLAGS.has(key)) j += 1
      continue
    }
    return tok
  }
  return ''
}

function matchTestSegment(segTokens, segDir) {
  const tokens = segTokens.map((t) => t.text)
  let i = 0
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i += 1
  while (i < tokens.length && (COMMAND_WRAPPERS.has(commandBaseName(tokens[i])) || commandBaseName(tokens[i]) === 'pnpm' && tokens[i + 1] === 'exec')) {
    if (commandBaseName(tokens[i]) === 'pnpm') i += 1
    i += 1
  }
  const head = commandBaseName(tokens[i])
  if (head.length === 0) return null

  if (TARGET_PKG_MANAGERS.has(head)) {
    let subIdx = i + 1
    const script = tokens[subIdx] === 'run' ? tokens[subIdx + 1] : tokens[subIdx]
    if (script !== 'test' && script !== 'verify') return null
    const label = `${head} ${script}`
    return { runnerKey: `${head}:${script}`, target: `script:${script}`, label, segDir, isCheck: false }
  }

  if (head === 'node') {
    const sub = tokens[i + 1] ?? ''
    if (sub === '--check' || sub.startsWith('--check=')) {
      const file = pickTargetArg(tokens, i + 2)
      if (file.length === 0 || file.startsWith('node')) return null
      const cleanFile = file.replace(/\\/g, '/')
      const target = isAbsPath(cleanFile) ? cleanDotSegments(normDir(cleanFile)) : cleanDotSegments(`${segDir}/${cleanFile}`)
      return { runnerKey: 'node-check', target, label: file, segDir, isCheck: true }
    }
    if (sub === '--test') {
      const file = pickTargetArg(tokens, i + 2)
      const target = file.length > 0
        ? (isAbsPath(file) ? cleanDotSegments(normDir(file)) : cleanDotSegments(`${segDir}/${file.replace(/\\/g, '/')}`))
        : '__default__'
      return { runnerKey: 'node-test', target, label: file || 'node --test', segDir, isCheck: false }
    }
    const scriptIdx = i + 1
    const scriptRaw = (tokens[scriptIdx] ?? '').replace(/\\/g, '/')
    if (!tokens[scriptIdx] || tokens[scriptIdx].startsWith('-') || !(scriptRaw.startsWith('test/') || scriptRaw.includes('/test/') || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(scriptRaw))) {
      return null
    }
    const target = isAbsPath(scriptRaw) ? cleanDotSegments(normDir(scriptRaw)) : cleanDotSegments(`${segDir}/${scriptRaw}`)
    return { runnerKey: 'node-script', target, label: scriptRaw, segDir, isCheck: false }
  }

  if (head === 'python' || /^python\d+(?:\.\d+)?$/.test(head) || head === 'py') {
    if (tokens[i + 1] === '-m' && (tokens[i + 2] === 'pytest' || tokens[i + 2] === 'unittest')) {
      const runnerKey = tokens[i + 2]
      const file = pickTargetArg(tokens, i + 3)
      const target = file.length > 0 && !file.startsWith('>') && runnerKey === 'pytest'
        ? (isAbsPath(file) ? cleanDotSegments(normDir(file)) : cleanDotSegments(`${segDir}/${file.replace(/\\/g, '/')}`))
        : (file || '__default__')
      return { runnerKey, target, label: file || runnerKey, segDir, isCheck: false }
    }
    return null
  }

  if (TARGET_TEST_RUNNERS.has(head)) {
    let start = i + 1
    if (head === 'vitest' && tokens[start] === 'run') start += 1
    const file = pickTargetArg(tokens, start)
    const target = file.length > 0
      ? (isAbsPath(file) ? cleanDotSegments(normDir(file)) : cleanDotSegments(`${segDir}/${file.replace(/\\/g, '/')}`))
      : '__default__'
    return { runnerKey: head, target, label: file || head, segDir, isCheck: false }
  }

  if (head === 'go' && tokens[i + 1] === 'test') {
    const pkg = pickTargetArg(tokens, i + 2)
    return { runnerKey: 'go-test', target: pkg || '__default__', label: pkg || 'go test', segDir, isCheck: false }
  }
  if (head === 'cargo' && tokens[i + 1] === 'test') {
    const pkg = pickTargetArg(tokens, i + 2)
    return { runnerKey: 'cargo-test', target: pkg || '__default__', label: pkg || 'cargo test', segDir, isCheck: false }
  }
  return null
}

function measureTargetParts(tool, args, cwd) {
  const raw = typeof args?.command === 'string' ? args.command : ''
  if (raw.length === 0) return null
  const stripped = stripHeredocBodies(raw)
  const segments = splitSegments(stripped)
  const baseDir = normTargetDir(args?.workdir || cwd || '', '')
  let segDir = baseDir
  const matches = []
  for (const segment of segments) {
    const segTokens = splitCommandTokens(segment).filter((t) => !t.sep)
    if (segTokens.length === 0) continue
    const firstHead = commandBaseName(segTokens[0].text)
    if (firstHead === 'cd' || firstHead === 'pushd') {
      const dirTok = segTokens.find((t, idx) => idx > 0 && !t.text.startsWith('-'))
      if (dirTok) segDir = normTargetDir(dirTok.text, segDir)
      continue
    }
    const m = matchTestSegment(segTokens, segDir)
    if (m !== null) matches.push(m)
  }
  if (matches.length === 0) return null
  // 一条链里既跑 --check 又跑真测试时，主测试目标是真测试（剥掉前面常换的 --check 文件噪音）；
  // 同类型多段串联时取最后一段（后执行的测试目标离结果最近）。
  const nonCheck = matches.filter((m) => !m.isCheck)
  const chosen = (nonCheck.length > 0 ? nonCheck : matches).at(-1)
  const toolClass = /bash|pwsh|shell|powershell|cmd/i.test(String(tool ?? '')) ? 'shell' : String(tool ?? '')
  const key = `${toolClass}|${chosen.runnerKey}|${chosen.target}|${chosen.segDir}`
  return { key, target: chosen.label, scope: chosen.segDir }
}

export function measureTargetKey(tool, args, cwd) {
  return measureTargetParts(tool, args, cwd)?.key ?? ''
}

const SHELL_WRAPPER_ECHO_LINE = /Invoke-Expression|\$LASTEXITCODE|\$__s\s*=|\$__ok\s*=/i

const PASS_DISPLAY_LINE = /^(?:PASS\b|✓|✔|ok\s+\d+\s+-)/i
const STRONG_FAIL_DISPLAY_LINE = /^(?:FAILED\b|FAIL\b|×|✗|✖|not ok\b)/i

/**
 * 展示用失败样本（只用于 M / meta-shadow-v2 的 sample 展示，绝不参与 failSet 或计数判据）。
 * 真机教训（回放 Q1/Q2）：`oneLine(text,160)` 直接取 stdout 前 160 字，会把 `PASS ... "Error: ..."`
 * 通过行当成「最近一条」展示给模型，或漏出 `rite-Output` PTY 包装残句。
 * 优先级：FAIL/FAILED/× 失败头行 → 异常/错误特征行 → 清洗后的尾部有效行（最多 2 行，160 字内）。
 */
export function failureSampleOf(text) {
  const raw = String(text ?? '')
  if (raw.trim().length === 0) return ''
  const cleaned = []
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    if (SHELL_WRAPPER_ECHO_LINE.test(line)) continue
    if (/\brite-output\b/i.test(line) || line.includes('__DSH_PERSISTENT_PWSH')) continue
    if (/^\[[^\]]*exit code[^\]]*\]\s*$/i.test(line)) continue
    cleaned.push(line)
  }
  const candidates = cleaned.filter((l) => !PASS_DISPLAY_LINE.test(l))
  const strong = candidates.filter((l) => STRONG_FAIL_DISPLAY_LINE.test(l))
  const picked = strong.length > 0
    ? strong.slice(0, 2)
    : (() => {
        const exc = candidates.filter((l) => EXC_TYPE.test(l) || looksLikeFailure(l))
        return exc.length > 0 ? exc.slice(0, 2) : candidates.slice(-2)
      })()
  const source = picked.length > 0 ? picked : (cleaned.length > 0 ? cleaned.slice(-2) : [raw.trim()])
  return oneLine(source.join(' | '), 160)
}

/** shadow 展示用 sample：与 M 共用真失败行选取（不改判据 text 与计数）。 */
function shadowSampleOf(text) {
  return failureSampleOf(text)
}

/** 记录写入路径环（上限 256 条），供 meta-shadow-v2 的 scope 内本地写入口径查询。 */
function appendWritePathLog(s, path) {
  if (!Array.isArray(s.writePathLog)) s.writePathLog = []
  s.writePathLog.push({ seq: s.writeSeq, path: path ? cleanDotSegments(normDir(path)) : '' })
  if (s.writePathLog.length > 256) s.writePathLog.splice(0, s.writePathLog.length - 256)
}

export function errorTargetOf(text) {
  const { token } = matchSourceToken(anchorText(text))
  if (token.length === 0) return ''
  const path = stripLocators(token).replace(/\\/g, '/')
  if (path.length === 0) return ''
  // 只剥末尾的行号列号（`a.mjs:12:29` → `a.mjs`）。**不要**把路径里每个数字都归一：
  // `a1.js` 与 `a2.js`、`proj1/` 与 `proj2/` 是两个不同位置，归一后会把它们塌成一个 episode。
  // 大小写按平台折叠，和 normDir 同理：在区分大小写的系统上折叠会把 a.js 与 A.js
  // 合成同一个 episode，把两个不同文件各错一次误报成「同一个报错吃了两次」。
  return foldCase(path)
}

/**
 * 报错文本抽不出目标时的兜底：从工具调用参数里取这次操作作用在哪个文件上（SIG-2）。
 *
 * 为什么要它：`old_string was not found in file`、`npm ERR! code ELIFECYCLE` 这类报错的
 * **正文里没有路径**，`errorTargetOf` 返回空串 → 收集端的 `familyKey` 为空 → 错误族永远
 * 建不起来，F 实际上一直由 B 在代替（B 的 key 带指纹，所以还能响）。工具调用的参数比
 * 报错文案可靠得多：那次操作打在哪个文件上是确定的。
 *
 * 只认明确的**文件**参数，**不认 `workdir`** —— 目录级目标会把同一个项目里互不相关的报错
 * 塌成一族（组 45 的「四个无关项目」反例就是这么来的）。`command` 只用来抽里面出现的
 * 路径，抽不出就返回空串，让 F 继续沉默（沉默是安全方向）。
 */
const TARGET_ARG_KEYS = ['path', 'file_path', 'notebook_path', 'script_path', 'target_file']

function errorTargetFromArgs(args) {
  if (args === null || typeof args !== 'object') return ''
  for (const key of TARGET_ARG_KEYS) {
    const value = args[key]
    if (typeof value !== 'string') continue
    // 与 errorTargetOf 的收尾保持一致：剥位置标记、反斜杠转正斜杠、按平台折大小写。
    // 两边不统一的话，同一个文件会因「来自文本」与「来自参数」而变成两个目标。
    const path = stripLocators(value.trim()).replace(/\\/g, '/')
    if (path.length > 0) return foldCase(path)
  }
  if (typeof args.command === 'string') return errorTargetOf(args.command)
  return ''
}

/** 这一行像不像一条失败记录。只用来决定「要不要把它算进失败集合」。 */
/**
 * 日志噪声：与「哪一条失败了」无关的行。同一个断言失败、每次多一行这种日志，
 * 不该被算成不同的失败（深审缺陷 6）。
 */
const LOGGER_NOISE = /^(?:warn(?:ing)?|info|debug|trace|verbose|notice|log)\b[:\s]|\b(?:deprecat|experimental|npm warn|node:warning)\b/i

/**
 * 测试 runner 的**会话头与进度行**：带路径、带数字，但不说明「哪一条失败了」。
 *
 *   pytest  `===== test session starts =====` / `platform win32 -- Python 3.12.10, pytest-8.3.4`
 *           `rootdir: C:/work/proj` / `plugins: cov-5.0.0` / `collected 2 items`
 *   jest    `RUNS  test/a.test.js`（正在跑，不是失败）
 *
 * 不排除的后果是双向的：`errorTargetOf` 会把第一个路径当成整段失败的目标（实测 jest 取到
 * 通过文件的 `test/a.test.js`、pytest 取到 `c:/work/proj`），`failureSetOf` 会给每条
 * 进度行造一个假条目（实测 pytest 5 条里 3 条是会话头噪声）。**必须**在结构层排除。
 *
 * 判据只看行首形态，不看正文：等号/短横线包起来的标题行、`key: value` 形式的会话配置、
 * `collected N items`、`RUNS <path>`。
 */
const RUNNER_NOISE =
  /^[=\u2500]{3,}.*[=\u2500]{3,}$|^(?:platform|rootdir|plugins?|collected)\b\s*[:\uFF1A]|^collected\s+\d+\s+items?\b|^\s*RUNS?\s+\S|^={3,}|={3,}$|^\s*(?:Start at|Duration|Ran all test suites)\b|^>\s+\S+@\S+(?:\s|$)|^>\s+(?:tsc|node|npx|npm|pnpm|yarn|vitest|jest|pytest|cargo|go|dotnet|make)\b|^Found\s+\d+\s+errors?\b|^Errors\s+Files\b|^\s*\d+\s+\S+:\d+\s*$/i

/**
 * 通过行：报告「这一条过了」，不是失败。
 *
 * jest 把通过与失败并列打印，只差一个前缀（U+2713 是通过，U+2717 是失败）。
 * 早先靠「通过行里没有失败关键词」侥幸躲过集合 —— 用例名本身带关键词时就不灵了：
 * 「勾 + handles TypeError gracefully」一旦被认成失败，同一份输出会多出一条
 * （jest 的失败块本来就已贡献一条），集合身份随用例名变化，收缩判定与 O 的
 * 「旧失败回来」全部失真。
 *
 * 判据只看行首前缀：正文里出现 PASS / ok 这些词不算。
 */
// `\u25b6` 是 node:test spec reporter 的**套件起始**标记（`\u25b6 TypeError handling`），
// 与 `\u2714` 的成功标记同属「结构行」：它说的是「下面开始一个套件」，不是「这一行失败了」。
// 上一版把异常类型名当成通用失败词之后，这行靠词表命中进了集合；词表收紧后它又会掉进
// 兜底分支（整段哈希）—— 两个方向都是假的，所以要在结构层就排除。
const PASS_LINE = /^(?:[\u2713\u2714\u221a\u25b6]\s*|PASS\b|ok\s+\d+\b)/

/**
 * jest 的**裸文件表头**：`FAIL src/a.test.js`（路径之后什么都没有）。
 *
 * 它带路径、带 `FAIL`，于是 `looksLikeFailure` 为真、`errorTargetOf` 给出目标，
 * 直接进了 items。但它的身份是 `路径|sha256("FAIL")` —— 与**具体哪条用例失败**
 * 无关。后果是整个文件的 N 条失败塌成一条恒定条目（实测 2 个用例、不同断言 →
 * 集合 size 恒为 1），O 的复发交集恒非空、P 的收缩判定恒「没收缩」，
 * 于是 O 在健康节奏里误报、P 在 jest 项目里永不开口。
 *
 * 所以裸表头是**目标上下文**，不是失败条目：记下目标给后面的 `●` 用例块用。
 * 但「路径之后还有内容」的表头（`FAIL src/a.test.ts > suite > case 1`、
 * vitest 的 `❯ test/pay.test.js (3 tests | 1 failed)`）**不在此列** —— 那些
 * 行自带用例名或统计，是真正的失败陈述，必须照旧成条（`case 1` / `case 2`
 * 靠它分开，见 sim 的「vitest 述语里的用例序号仍要分开」）。
 * `PASS path` 已由 PASS_LINE 排除，这里只接 FAIL。
 */
const JEST_FILE_HEADER = /^FAIL\s+\S+\s*$/

/**
 * vitest 的**文件表头**：` ❯ test/pay.test.js (3 tests | 1 failed) 12ms`。
 *
 * 与 jest 的裸表头同一个角色、同一个陷阱：它带路径、带 `1 failed`，于是
 * `looksLikeFailure` 为真、直接成了条目 —— 而它的身份是
 * `路径|sha256("(3 tests | 1 failed)")`，**与具体哪条用例失败无关**。
 * 一个文件里 1 条失败与 2 条失败得到同一个指纹（实测），换一条用例也还是同一个，
 * 于是 P 的收缩判据永远看不到收缩、O 的复发交集恒非空。F8 的第二个面。
 *
 * 所以它只贡献目标，条目由下面的 `×` 用例行各自产出。
 */
const VITEST_FILE_HEADER = /^[\u276f\u203a]\s+\S+\s+\(\d+\s+tests?\b[^)]*\)/

/**
 * 用例块表头：jest 的 `● my suite › one`、vitest 的 `× pay rejects expired card 8ms`。
 *
 * `●` 行本身不含 error/fail 关键词，也不匹配 EXC_TYPE，所以 `looksLikeFailure`
 * 不认它 —— 0.3.8 及以前这一整块被丢掉，文件里所有失败共用表头那一条身份。
 * 认出它之后，每块各自成一条条目：名字 + 块内消息 + 栈帧位置。
 *
 * 收 `●` 与 `×`（U+00D7，vitest 的失败用例行），**不收 `✕` / `✗`**：
 *   · jest 尾部的 `✕ 用例名 (2 ms)` 是**汇总清单**，`●` 块已经逐条产出过，
 *     两边都收会把同一条失败数成两条；
 *   · `✗` 是 TAP / mocha 的记号，TAP 已有协议层分支（`not ok` + YAML 诊断块）。
 *
 * 排除 `● Console` / `● Cannot log after tests are done`：那是 jest 的控制台捕获块，
 * 不是失败用例。
 */
const JEST_CASE_HEADER = /^(?:\u25cf|\u00d7)\s+(.+)$/
const JEST_NON_FAILURE_CASE = /^(?:Console|Cannot log after tests are done|Cannot log after the tests? have completed)/i

/**
 * 异常**类型名**作为失败信号，但只在它确实在渲染一条异常消息时才算：
 * `TypeError: x is not a function` 是消息，`  TypeError handling` 是套件名。
 *
 * 上一版把 typeerror 直接塞进 looksLikeFailure 的词表，于是「这一行里出现了异常类型名」
 * 就等于「这一行是失败」——全绿的 node:test 输出里 `▶ TypeError handling` 与
 * `ℹ fail 0` 一起把集合从 1 条撑到 2 条，套件改名又换一次指纹。
 * 类型名后面必须紧跟冒号或行尾，才是异常消息的形态。
 */
// 只列 JS 内置名是不够的：Python 的 ValueError / KeyError / IndexError、Java 的
// NullPointerException、Ruby 的 RuntimeError 都是「行首异常类名 + 冒号」，而它们里的
// `Error` 前面是单词字符（Value|Error），通用词表里的 \b(error|exception)\b 卡在词边界上
// 匹配不到 —— 于是整段异常输出退成兜底分支，三条失败塌成一条（第五轮缺陷 E）。
// 判据改成「行首附近有 *Error / *Exception / *Exit / *Interrupt，且后面紧跟冒号或行尾」，
// 仍然要求那个冒号/行尾，套件标题（`▶ TypeError handling`）不会被误认成消息。
//
// 量词必须是**有界**的，而且不能靠惰性量词退让（0.3.6 修）：`[\w.]*?` 接 `\b` 时，
// 在一条不含任何异常名的超长行上，正则引擎会为每一个起始位置逐列重试到行尾 —— O(n²)。
// 这一行来自工具输出，长度不受控：hex dump / 压缩过的 bundle 被 cat 出来时单行可达
// 几十 KB。实测 50 000 字符 3 974 ms、100 000 字符 18 725 ms，全程同步阻塞主循环。
// 加 `(?<![\w.])` 之后每个起始位置先做一次常数判定即可剪枝，再把名字长度限死 64
// （真实异常类名远短于此），80 KB 输入降到 0.6 ms，12 例判定结果与有界前完全一致。
const EXC_TYPE = /(?<![\w.])[\w.]{0,64}(?:Error|Exception|Exit|Interrupt)\b(?=\s*:|\s*$)/

function looksLikeFailure(line) {
  // 内置异常类型名本身就是失败信号：`TypeError: x is not a function` 里既没有
  // error 也没有 fail，早先只靠末尾「一条都不像」的兜底分支接住 —— 那条兜底会把
  // 整段输出压成一个条目，同一份输出里的两条异常就塌成一条（多错误输出读不出差异）。
  if (EXC_TYPE.test(line)) return true
  return /\b(?:error|errors|fatal|fail|failing|failed|failure|exception|panic|traceback|assert|assertion)\b|✗|✖/i.test(line)
}

/**
 * 一次失败的验证输出 → 失败条目集合。
 *
 * P 原来的判据是「失败 → 有写入 → 仍失败」，只比写入序号，于是这三种健康形状全被误判：
 * 逐个修独立文件（改 m1 → m2 报错）、收敛中的清扫（10 → 9 → 8 个错）、以及最讽刺的
 * 「同一个错完全没变」。区别不在「有没有失败」，而在**失败面有没有收缩**。
 *
 * 条目 = `目标|那一行的指纹`。目标取自这一行自己的路径，退化时用整段的第一个路径
 * （`AssertionError: case-one failed` 这种没有路径的表头，靠下一行的栈帧定位）。
 */
/**
 * 单条失败行的身份指纹：**保留数字**，只归一化路径与长十六进制串。
 *
 * 为什么不能用 errorFingerprint：它把数字全折成 `<n>`，于是
 * `AssertionError: case-1 not implemented` 与 `case-2 ...` 拿到同一个指纹。
 * 后果有两处，都是误报：
 *   · 健康 TDD 每轮换用例名的「新失败」被当成「旧失败回来了」→ O 数到翻转；
 *   · 失败集合身份相同 → failEpisodes 把三轮不同的红累加成一个 episode → B 也开口。
 * 集合身份要回答的是「这一条失败和那一条是不是同一条」，数字是内容的一部分，
 * 不能抹掉（深审第五节验收：健康 TDD 必须仍然零注入）。
 *
 * 反过来，**栈帧行不算失败条目**：不同错误常常落在同一行同一列
 * （`at C:/work/test/a.test.mjs:4:9`），把它算进去会让所有失败都「看起来回来过」。
 * 目标已经由 target 单独承载，栈帧只贡献噪声。
 */
/**
 * 紧跟在路径后面的「位置标记」，按位置切掉。
 *
 * 早期版本按正则在整个字符串上剥，于是**消息里的数字**也一起被剥：`case-1` 与
 * `case-2` 成了同一条失败。但反过来「数字全保留」也不行 —— 编译器打出来的诊断行
 * 自带源位置，`src/a.ts(12,9)` 与 `src/a.ts(13,9)` 是完全同一个错误，只是编辑器
 * 把行往下推了一行，指纹却不同：B 永远攒不够次数，P 把每一轮都当成「修出了下一个
 * 错误」（第二轮深审缺陷 1）。
 *
 * 所以位置只在**它确实跟在路径后面**时剥，消息里的数字一律保留。
 */
function cutLocatorAt(text, at) {
  const rest = text.slice(at)
  const patterns = [
    /^\s*\(\s*\d+(?:\s*[,:]\s*\d+)*\s*\)/, // tsc / C#：`(12,9)`
    /^(?::\d+){1,3}:?/, // go / rust / python：`:12:5`
    /^["']?\s*,?\s*\bline\s+\d+(?:\s*,\s*in\s+[^\s,)]+)?/i, // python：`", line 10, in test_case`
    /^\s*:\s*line\s+\d+/i, // jest / vitest：`: line 12`
    // webpack / eslint 的「空格 + 行:列」范围：`./src/index.js 5:0-20`。
    // 只认紧跟在路径后面的这种形态 —— 位置在前、范围在后，形状明确，
    // 不会像「数字全归一」那样把消息里的 `case-1` 也吃掉（第三轮缺陷 3）。
    /^\s+\d+:\d+(?:-\d+(?::\d+)?)?(?=\s|$)/
  ]
  for (const pattern of patterns) {
    const hit = pattern.exec(rest)
    if (hit !== null && hit[0].length > 0) return text.slice(0, at) + text.slice(at + hit[0].length)
  }
  return text
}

/**
 * 栈帧的方言。同一份输出里，V8 的 `at file:10:1` 与 Python 的 `File "x.py", line 10`
 * 与 pytest 的 `tests/a.py:10: in test_one` 混在一起，绑定方向完全不同：
 * V8 是「消息在前、帧在后」，Python/pytest 是「帧在前、消息在后」。
 * 只按位置猜方向会把后一条失败的帧借给前一条（第五轮缺陷 D）。
 */
function frameKindOf(line) {
  if (/^at\s+\S/.test(line)) return 'at'
  if (/^File\s+["']/.test(line)) return 'file'
  if (/^\S+:\d+(?::\d+)?:\s+in\s+\S/.test(line)) return 'pytest'
  return 'other'
}

/** 把一条诊断行里的路径连同它后面的位置标记一起删掉，只留消息。 */
function stripPathAndLocator(line, target) {
  if (target.length === 0) return line
  let out = line
  const forms = target.includes('\\') ? [target] : [target, target.replace(/\//g, '\\')]
  for (const form of forms) {
    let from = 0
    for (;;) {
      const haystack = CASE_INSENSITIVE ? out.toLowerCase() : out
      const needle = CASE_INSENSITIVE ? form.toLowerCase() : form
      const at = haystack.indexOf(needle, from)
      if (at === -1) break
      out = cutLocatorAt(out, at + form.length)
      out = out.slice(0, at) + out.slice(at + form.length)
      from = Math.max(0, at)
      if (from >= out.length) break
    }
  }
  return out
}

/**
 * 把「每次运行都会变、但并不代表另一个失败」的读数归一化。
 *
 * 与 errorFingerprint 的全量 `<n>` 折叠**不是一回事**：`case-1` / `case-2`、`TS2322`、
 * `expected 3 to be 4` 里的数字是失败**内容**，抹掉就等于把两个不同的失败并成一条。
 * 这里只动那些带单位或带协议形状的仪器读数：耗时、端口、pid、时间戳、短十六进制。
 *
 * 为什么必须动：同一条失败每轮都换一次指纹（`(took 37ms)` → `(took 41ms)`、
 * `ECONNREFUSED 127.0.0.1:3001` → `:3002`）时，O 永远数不到「同一个失败回来了」，
 * P 的 shrunk/unchanged 双双失效、chain 一路涨到 5，B 的 episode 被拆成 N 份。
 * 实测两个只差 4 毫秒的失败拿到 `829ff8d1…` 与 `f5bbf7c6…` 两个不同身份。
 *
 * 判据刻意保守：**裸数字一律不动**，宁可漏归几个读数，也不吃掉消息里的用例编号。
 */
function normalizeVolatile(text) {
  let out = String(text ?? '')
  // 网络地址整体归成一个词：只吃端口会把 `127.0.0.1:3001` 的 IP 留下来，
  // `3001`/`3002` 换一次仍然换指纹。
  out = out.replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, '<addr>')
  out = out.replace(/\b(?:localhost|0\.0\.0\.0|\[::1\])(?::\d{1,5})?\b/gi, '<addr>')
  // 耗时：必须紧跟时间单位。`3 ms` 与 `37ms` 都算，裸 `3` 不算。
  //
  // 单位表必须含裸 `s`：go 的 `--- FAIL: TestA (0.00s)` 与 `FAIL\tpkg/a\t0.01s`
  // 用的就是它，漏掉之后每跑一次就换一次指纹 —— 同一个失败永远认不出来
  // （实测 `0.01s` vs `0.42s` 两个集合只有一条相同，其余全变）。
  //
  // 前导 `\b` 是必须的：没有它，`case1s` / `item2ms` 里的 `1s` / `2ms` 会被当成耗时
  // 吃掉，把「失败内容里的数字」误归成仪器噪声 —— 那正是 0.3.1 里 O 与 B 双误报的
  // 那条口径。`\b` 要求数字前面是非单词字符（空格、tab、冒号、括号都算），
  // 于是 `0.01s` 命中、`case1s` 不命中。
  out = out.replace(/\b(\d+(?:\.\d+)?\s?)(?:ns|us|\u00b5s|ms|secs?|seconds?|mins?|s)\b/gi, '<dur>')
  // 没有单位但形如读数的那几个键名（TAP 的 `duration_ms: 269.2532`）。
  out = out.replace(/\b(duration_ms|duration|elapsed|took|pid|port)\s*[:=]?\s*\d+(?:\.\d+)?\b/gi, '$1=<num>')
  // ISO 时间戳。
  out = out.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}[\d.]*Z?\b/g, '<ts>')
  // 短十六进制（长串由下面的 `<hex>` 规则接管，这里是 `0x1f` 这种两位地址）。
  out = out.replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
  return out
}

/**
 * 单条失败行的身份指纹：**路径、源位置、易变读数都剥离，失败内容里的数字一律保留**。
 *
 * 三个不同的信息必须分开处理：
 *   · 源位置（`:12:29`、`(12,9)`、`line 12`）是定位噪声 —— 编辑器改一行就会整体漂移，
 *     同一处的同一个错误不该因此变成「新错误」，也不该让收缩判定失效；
 *   · 易变读数（`(took 37ms)`、`ECONNREFUSED 127.0.0.1:3001`、`duration_ms: 269.2532`）是
 *     仪器噪声 —— 同一处同一个失败每轮都换一次读数，不归一会让 O 永远数不到「同一个
 *     失败回来了」、P 的 shrunk/unchanged 双双失效、B 的 episode 被拆成 N 份；
 *   · 失败内容里的数字（`case-1` / `case-2`、`TS2322`、`expected 3 to be 4`）是失败语义 ——
 *     全量归一化会把它们塌成同一条，健康 TDD 每轮换用例名的「新失败」就会被当成
 *     「旧失败回来了」（0.3.1 的 O 与 B 双误报就是这么来的）。
 *
 * 前两类由 stripPathAndLocator 与 normalizeVolatile 顺序处理，第三类交给下面的流水线
 * 原样保留：归一化只认带单位或带协议形状的读数，裸数字一律不动。
 */
function failureItemFingerprint(line, target = '') {
  // 仪表（行尾 `[ 45%]`）必须在指纹这一层就剥掉，不能只靠兜底分支（算法层深审 D9）：
  // `E       assert 500 == 200   [ 45%]` 走的是 items/loose 通道，换个百分比就换身份，
  // O 永远等不到「旧失败回来」。放这里等于给所有通道统一加一道闸，代价是一次 endsWith 判定。
  const normalized = normalizeVolatile(stripPathAndLocator(stripProgressDecor(line), target))
    .replace(/\b[0-9a-f]{8,}\b/gi, '<hex>')
    .replace(/\s+/g, ' ')
    .replace(/^[\s:,\-–—|>]+/, '')
    .trim()
    .slice(0, 240)
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16)
}

/**
 * 这一行是**栈帧**还是失败本体？
 *
 * 早期版本只认 JS 的 `at ...`，于是 Python 的 `File "...", line 10, in test_case`
 * 被当成失败条目：两个完全不同的断言只要共用同一个栈帧，集合身份就一模一样 ——
 * 不同错误被合并成「同一个错重复 2 次」，而健康 TDD 反过来被当成「旧失败回来了」
 * 数到翻转（第二轮深审缺陷 2，两个方向相反、都错）。
 *
 * 栈帧不是失败本体，但它承载**目标**：`AssertionError: case-one` 这类没有路径的
 * 异常消息要靠前面的栈帧定位。所以调用方要记下它、却不要把它算成一条条目。
 */
function isFrameLine(line) {
  if (/^at\s+\S/.test(line)) return true // JS / TS 栈帧
  if (/^File\s+["']/.test(line)) return true // Python 栈帧
  if (/^Traceback\s+\(most\s+recent\s+call\s+last\)/i.test(line)) return true // Python 表头
  if (/^-->\s/.test(line)) return true // Rust / go 的定位箭头
  if (/^\s*\|/.test(line)) return true // 带 | 的源码片段
  if (/^\S+:\d+(?::\d+)?:\s+in\s+\S/.test(line)) return true // pytest：`tests/a.py:10: in test_case`
  if (/^\S+:\d+(?::\d+)?\s*$/.test(line)) return true // 只有路径 + 行号，没有消息
  return false
}

/**
 * 聚合行：说的是「一共几个」，不是「哪一条失败了」。
 *
 * 典型：eslint 的 `✖ 10 problems (10 errors, 0 warnings)`、jest 的
 * `Tests: 1 failed, 1 total`、pytest 的 `1 failed, 2 passed in 0.31s`。
 * 这些行的措辞随剩余数量变化，收进集合会让 10 错与 9 错的集合互不包含、
 * 收缩判定失效（实测用例 42 就是这么红的）。
 *
 * 但它们**又必须**在缺陷 2 的修法之后继续被排除：那时无路径的失败行不再被整批丢掉，
 * 于是这条过滤是唯一的防线。
 */
// 汇总行还有一批**不带冒号**的写法，各个 runner 各有一套：
//   mocha   `  1 passing (5ms)` / `  2 failing`
//   vitest  ` Test Files  1 passed (1)` / `      Tests  2 passed (2)`
//   node:test `  ℹ tests 2` / `  ℹ pass 2` / `  ℹ fail 0` / `  ℹ duration_ms 5.1`
//   TAP     `TAP version 13`
// 早期只认带冒号的 `Tests: 2 passed`，于是上面这些**全绿**输出仍然各造一条失败条目：
// 一份全绿的 mocha/vitest 运行会被读成「有一个失败」，每换个耗时数字就换一次指纹。
// 这些都是统计，不是失败 —— 无论有没有冒号。
const AGGREGATE_LINE =
  /^(?:[\u2716\u2717\u00d7\u2715\u2713]\s*)?\d+\s*(?:problems?|errors?|warnings?|failures?|tests?|suites?|snapshots?|passed|failed)\b|^\s*(?:Test\s+Suites?|Tests|Snapshots?|Time|Ran|Duration|Files?)\s*[:\uff1a]|^(?:Test\s+Suites?|Tests?)\s+(?:failed|passed|skipped)\b|^(?:ERROR|WARNING)\s+in\s+\S+\s+\d+:\d+/i
/**
 * 汇总行里**不带冒号**的那一批（mocha / vitest / node:test / TAP 各有一套写法）：
 *   mocha      `  1 passing (5ms)` / `  2 failing`
 *   vitest     ` Test Files  1 passed (1)` / `      Tests  2 passed (2)`
 *   node:test  `  ℹ tests 2` / `  ℹ pass 2` / `  ℹ fail 0` / `  ℹ duration_ms 5.1`
 *   TAP        `TAP version 13`
 * 早期只认带冒号的 `Tests: 2 passed`，于是上面这些**全绿**输出仍然各造一条失败条目：
 * 一份全绿的 mocha / vitest 运行被读成「有一个失败」，每换个耗时数字就换一次指纹。
 * 这些都是统计，不是失败 —— 无论有没有冒号。
 */
const SUMMARY_LINE =
  /^\s*\d+\s+(?:passing|failing|pending)\b|^\s*(?:Test\s+)?Files?\s+\d+\s+(?:passed|failed)\b|^\s*Tests\s+\d+\s+(?:passed|failed|skipped)\b|^\u2139\s+\w+|^TAP\s+version\b/i

/** 汇总行判定：带冒号的旧形态与不带冒号的新形态合起来算。 */
function isAggregateLine(line) {
  return AGGREGATE_LINE.test(line) || SUMMARY_LINE.test(line)
}

/**
 * 失败清单里的**统计行**：`FAILED tests/ - 2 failed`、`ERROR tests/a.py::test_x`。
 *
 * 它当初被塞进 AGGREGATE_LINE，是因为带 `FAILED` 的行一度也被当成「失败条目」收进集合；
 * 但 AGGREGATE_LINE 是**结构白名单**（命中即 continue），于是 pytest 的 short summary
 * 形态（`pytest -q --tb=no` / `--tb=line` / `unittest -q`）唯一的失败清单被整条吃掉：
 * 一行 `FAILED tests/test_a.py::test_login - AssertionError: 3 != 4` 在进 errorTargetOf
 * 之前就没了，集合空到只能返回 FAILSET_OPAQUE（算法层深审 D2）。
 *
 * 只给 tailLooksFailed 与 hasFailureEvidence 用：那里要的正是「这段输出在报失败」这个
 * 统计语义。条目收集（failureSetOf）必须**看见**这些行 —— 带 `- <message>` 时它们就是
 * 失败本体，由 isShortSummaryLine 分支单独处理。
 */
const TALLY_LINE = /^(?:FAILED|ERROR)\s+\S+::/

/** pytest short summary 的清单行：`FAILED <path>::<case> - <message>` / `ERROR <path>::<case>`。 */
function isShortSummaryLine(line) {
  return TALLY_LINE.test(line) && errorTargetOf(line).length > 0
}

/**
 * 清单行里 ` - ` 之后的那段才是失败消息；没有消息（`ERROR path::case`）时退到
 * 「整行去掉目标」，这样同一文件上的不同用例仍能得到不同身份。
 *
 * **用例名必须显式折进消息**，不能指望「整行去掉目标」兜住：`FAILED path::case - msg`
 * 走了 ` - ` 分支，剩下的只有 `msg`，于是 `::test_one` 与 `::test_two` 只要断言文字
 * 相同就得到同一个指纹 —— 一个文件里的多条失败又塌成一条（实测 size 2 → 1）。
 * 这与第四轮缺陷 D（栈帧作用域）是同一条道理：目标相同、用例不同的两条失败，
 * 区分它们的**只有用例名**。
 */
function shortSummaryMessage(line, target) {
  // `::` 之后到 ` - `（或行尾）之间就是作用域链，可能是 `Class::case`。
  const scopeMatch = /::([^\s-][^\n]*?)(?:\s+-\s+|$)/.exec(line)
  const scope = scopeMatch !== null ? scopeMatch[1].trim() : ''
  const dash = line.indexOf(' - ')
  const message = dash >= 0 ? line.slice(dash + 3).trim() : stripPathAndLocator(line, target)
  if (scope.length === 0) return message
  return message.length > 0 ? `${message} ::${scope}` : `::${scope}`
}

/**
 * TAP 是**结构化协议**，不是自由文本：
 *   `TAP version 13`  版本头
 *   `# Subtest: ...` / `# tests 1` / `# pass 1` / `# fail 0` / `# duration_ms ...`
 *                    诊断注释与统计，`#` 后面才是内容
 *   `1..1`            计划行
 *   `---` … `...`     YAML 诊断块（缩进可有可无）
 * 这些行都不带路径，于是整批漏进兜底分支，被当成「一整段失败」——
 * 一份**全绿**的 TAP 输出因此也造出条目，耗时一改就换一次指纹（终审缺陷 2）。
 */
const TAP_VERSION = /^\s*TAP version \d+/m
// `not ok` 本身就是失败标记：它不依赖上下文，也不必等协议头出现。
const TAP_NOT_OK = /^not ok\b/i
const TAP_COMMENT = /^#\s/
const TAP_PLAN = /^\d+\.\.\d+(?:\s|$)/
const TAP_YAML_OPEN = /^---$/
const TAP_YAML_CLOSE = /^\.\.\.$/
// YAML 诊断块里只有这几个键承载语义消息。`duration_ms` / `type` / `stack` / `at` 是
// 元数据与位置，收进身份就会让「耗时变一点」变成「换了一个失败」。
const TAP_YAML_MESSAGE = /^(?:error|message|expected|actual|operator)\s*:\s*(.*)$/i

/**
 * pytest 的进度行是仪表，不是诊断：
 *   `tests/test_a.py .. [100%]` / `tests/test_a.py .F. [ 66%]`
 *   `tests/test_a.py::test_one FAILED [ 50%]`
 * 它带路径，于是「含路径 → 进集合」把整行收进去；一行里几个点、跑到几成每轮都在变，
 * 全绿的 pytest 因此被读成「有一个失败」（终审缺陷 3）。
 *
 * 判据只能是**结构**：路径 + 进度记号 + 结尾的百分比方括号。
 * `tests/test_a.py:12: error: expected 100%` 没有方括号，仍要算真诊断。
 */
// 路径段是可选的：pytest 在非 tty（CI、管道）下把文件名省掉，只留纯进度图案
// `..F.   [100%]`。旧写法的 `^\S+` 强制要求文件名在前，于是 quiet 形态认不出、
// 掉进兜底分支被整段哈希成一条假条目 —— 「同一份失败、只换进度图案」得到四个不同身份
// （算法层深审 D3 实测 1db905fa… / 3fac6819… / 0becd728… / d8049cf0…）。
// 现在两段都可选：`<path> ..F  [ 66%]`、`..F.   [100%]`、`path::case FAILED [ 50%]` 都算仪表。
// `\S+` 仍然一次吃完路径（不留惰性量词）：40 KB 填充行 0.4 ms，判定只放宽不退让。
const PYTEST_PROGRESS =
  /^\s*(?:\S+\s+)?(?:[.FEsxX]+|PASSED|FAILED|SKIPPED|XFAIL|XPASS|ERROR)\s*\[\s*\d+%\]$/

/**
 * 这一行的严重级别。`'warning'` 表示「它能定位到文件，但不是这次失败」。
 *
 * 为什么必须有这道闸：0.3.3 的分支是「含路径 → 直接进集合」，于是 ESLint 的
 * `src/a.js:1:1  warning  'first' is defined but never used  no-unused-vars`
 * 也成了失败条目 —— 同一个 error 一字不变、只有无关 warning 的变量名在变，
 * 集合就每轮不同：B 认不出来（不是同一个集合），P 反而把 warning 的变化
 * 解释成「修出了下一个错误」（实测 C1 在 step4 注入 P，第三轮缺陷 4）。
 *
 * 判据只能看**消息开头**：严重级别是行首一个独立列/前缀，不是正文里出现的词。
 * 否则 `AssertionError: warning total mismatch` 这种正话里的「warning」会被误杀。
 */
function severityOf(line, target) {
  const rest = target.length > 0 ? stripPathAndLocator(line, target) : line
  // 去掉路径之后，严重级别前面通常还剩分隔符：eslint 是两个空格，
  // tsc/csc 是 `: `，go vet 是 `: `。都剥掉再看开头。
  const lead = rest.replace(/^[\s:：,;|>-]+/, '')
  if (/^(?:warnings?|warn)\b/i.test(lead)) return 'warning'
  // `warning TS6196` / `warning CS0168` / `W0001`
  if (/^(?:W\d{3,5}\b|warnings?\s+[A-Z]{1,4}\d{2,5}\b)/i.test(lead)) return 'warning'
  // mypy / pyright 的 note 是**附加上下文**：它解释上一条 error 为什么发生，
  // 不是另一条失败。带上路径的 note 会被「含路径 → 进集合」直接收进去，
  // 于是同一处 error 一字不变、只有 note 指向的声明名在变，集合就每轮不同 ——
  // P 把 note 的变化读成「修出了下一个错误」（第四轮缺陷 C）。
  if (/^notes?\s*[:：]/i.test(lead)) return 'note'
  return ''
}

/**
 * 失败集合的第四种状态：**有失败，但解析不出身份**。
 *
 * `failureSetOf` 返回空集合原本只有一个含义 —— 这份输出里没有失败（全绿 TAP、
 * 只有通过行、纯噪声）。但解析不出条目还有第二个来源：输出被截断、只有
 * `[exit code: 1]`、崩溃信息格式不认识。两者混在一起时，下游把「认不出来」
 * 当成了「失败面收缩了」：
 *
 *   · P 的 `shrunk` 判据见到 `current.size === 0` 且 `previous.size > 0` 就成立，
 *     于是「修完错误 A、下一个错误 B 认不出来」被读成收敛，repairChain 直接清零；
 *   · O 的复发交集永远为空，交替振荡里只要有一轮认不出就断链；
 *   · episode 不建（`failureSetKey` 返回空串），B 也数不到。
 *
 * 所以空集合要带上「未知」标记：集合内容仍为空（大小、交集、指纹语义都不变），
 * 但三处调用方看到标记就**保持原状**，不要把它当作「失败面变了」的证据。
 */
export const FAILSET_OPAQUE = Symbol('failureSet.opaque')

/** 这个失败集合是「有失败但解析不出身份」，而不是「没有失败」。 */
export function isOpaqueFailSet(items) {
  return items instanceof Set && items[FAILSET_OPAQUE] === true
}

// mocha 的 `2 failing`、eslint 的 `2 errors` 这类「非零失败统计」被 SUMMARY_LINE /
// AGGREGATE_LINE 收在聚合行里，但它们不是中性汇总，而是失败结论本身。
const NONZERO_FAIL_SUMMARY = /\b[1-9]\d*\s+(?:failing|failures?|errors?)\b/i

/** 这段输出里到底有没有失败的迹象（用于区分「空」与「未知」）。 */
function hasFailureEvidence(raw) {
  const exit = exitCodeOf(raw)
  if (exit !== void 0 && exit !== 0) return true
  const text = String(raw ?? '')
  // `npm ERR! code ELIFECYCLE` 是 npm 自身的生命周期失败，但不含 error/fail 整词。
  // 放在这里（而非 looksLikeFailure）让它走 FAILSET_OPAQUE「不动账本」，
  // 而不是压出一个位置恒定的 hash 假条目去推进 P 的补丁链。
  if (/^\s*npm ERR!/m.test(text)) return true
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    if (LOGGER_NOISE.test(line) || RUNNER_NOISE.test(line)) continue
    if (NONZERO_FAIL_SUMMARY.test(line)) return true
    if (PASS_LINE.test(line) || isAggregateLine(line)) continue
    if (looksLikeFailure(line)) return true
  }
  return false
}

/**
 * 没有退出码时，用**尾部裁决**判断这次测量到底成不成功（δ）。
 *
 * `ops_bash` 会把 `[exit code: N]` 写进正文，持久 `pwsh` 终端不会 —— 于是
 * 「跑了一遍、最后一行是 3 failures」被判成 ok：O 数不到翻转，A/C 的盲改计数
 * 被一次失败测量洗白（真机日志里 128 条 exit 未知的测量中有 96 条来自 pwsh）。
 *
 * 判据刻意保守：只看尾部 3 条有效行（跳过栈帧、日志噪声、通过行、聚合行），
 * 命中 `0 failed` / `passed` 一律判成功。宁可漏认一次失败，也不要把全绿输出
 * 翻成失败 —— 后者会伪造出整条 P 补丁链。
 */
function tailLooksFailed(text) {
  const lines = String(text ?? '')
    .split('\n')
    .map((line) => line.replace(/\r$/, '').trim())
    .filter((line) => line.length > 0)
  let inspected = 0
  for (let index = lines.length - 1; index >= 0 && inspected < 3; index -= 1) {
    const line = lines[index]
    if (/^\[exit code: /i.test(line)) continue
    if (isFrameLine(line) || LOGGER_NOISE.test(line) || RUNNER_NOISE.test(line)) continue
    // short summary 的清单行**是可裁决的**（它就是失败本身）：不能当聚合行跳过，
    // 否则 pytest `-q --tb=no` 的尾部整片被跳光，见下面 return 前的说明（D7）。
    const tally = TALLY_LINE.test(line)
    const failSummary = NONZERO_FAIL_SUMMARY.test(line)
    if (!tally && !failSummary && (PASS_LINE.test(line) || isAggregateLine(line))) continue
    inspected += 1
    if (/\b0 (?:failed|failures?|errors?)\b/i.test(line)) return false
    if (/\bpassed\b/i.test(line) && !/\b(?:failed|failing|fail)\b/i.test(line)) return false
    return looksLikeFailure(line)
  }
  // 尾部一条可裁决的行都没有（全被栈帧/噪声/聚合行跳过）：**不能直接说成功**。
  // pytest 的 short summary 形态（`-q --tb=no`）尾部只有一行 `FAILED path::case - …`，
  // 旧实现把它当聚合行跳过、于是 inspected 停在 0 并 return false ⇒ `ok = true`，
  // 一次真实的失败被读成通过，O 数不到翻转、A/C 的盲改计数被洗白（算法层深审 D7）。
  // 退回整段证据：最坏情况是认错成失败走 FAILSET_OPAQUE，那是「保持原状」，
  // 比「把红读成绿」安全一个量级。
  return hasFailureEvidence(text)
}

/**
 * 去掉行尾的进度仪表 `[ 66%]`。
 *
 * 单独成函数是因为它必须在**兜底分支**里跑，而那里正好会喂进几十 KB 的填充行：
 * 正则 `/\s*\[\s*\d+%\]\s*$/` 在没有方括号的行上会为每个起始位置回溯到行尾（O(n²)），
 * 先用 endsWith/charCodeAt 做常数剪枝，正则只在确实以 `]` 结尾时才跑。
 */
function stripProgressDecor(line) {
  // 用 trimEnd() 而不是 /\s+$/：后者在「结尾有一大片空白」的行上是 O(n²)
  // —— 每个起点都要先贪心吃完剩余空白再回退验证行尾（CPU profile 实测
  // 一条 40 000 空格的行上 95.9% 的采样都停在这个正则里，整段从 1 ms 变 2.2 s）。
  // trimEnd 的空白集合与 \s 一致（WhiteSpace + LineTerminator），语义不变。
  const trimmed = line.trimEnd()
  if (!trimmed.endsWith(']')) return line
  const cut = trimmed.lastIndexOf('[')
  if (cut < 0) return line
  if (!/^\[\s*\d+\s*%\]$/.test(trimmed.slice(cut))) return line
  return trimmed.slice(0, cut).trimEnd()
}

export function failureSetOf(text) {
  const raw = stripFileUrl(String(text ?? ''))
  // 整段的退化目标（没有栈帧可依时，无路径的失败行回落到它）。errorTargetOf 自己
  // 会先洗掉 runner 的会话头，所以这里直接传原文即可。
  const whole = errorTargetOf(raw)
  const items = new Set()
  const loose = new Set()
  // short summary 的清单行（`FAILED path::case - msg`）。**单独一档**，不是并列条目：
  // 它常常是上面详细失败块的重述（完整 `=== FAILURES ===` 输出里两者都在），
  // 直接并进 items 会把一条失败数成两条（算法层深审 D2 的第一版实现就是这么红的）。
  // 只有在 items 与 loose 都认不出任何东西时，它才是唯一的身份来源。
  const tally = new Set()
  // 最近一条栈帧的目标：给后面没有路径的异常消息定位。
  let frameTarget = ''
  // 栈帧的**作用域**：pytest 的 \`in test_case\` 与 \`FAILED path::test_case\`。
  // 两个不同用例落在同一文件、同一行、同一句 \`assert False\` 上，只有用例名不同 ——
  // 用例名不进身份，两条不同失败就塌成一条，健康 TDD 的「新失败」被读成「旧失败回来了」
  // （第四轮缺陷 D）。用例名只折进指纹哈希，不新增条目（集合仍只含一条）。
  let frameScope = ''
  // 无路径的失败行先挂起，等最近的栈帧落定归属；frames 记录每个栈帧的行号，
  // 用来判断「这条消息的栈帧在它前面还是后面」（Python 在前，V8 在后）。
  const pending = []
  const frames = []
  // 诊断块编号：空行是块边界。归属只在**同一块内**匹配 —— 否则 pytest 失败块的 E 行
  // 会去绑下一块里那条 V8 异常的栈帧，目标与作用域各自来自不同块（第四轮缺陷 D/E 的
  // 交叉面）。同一块内找不到栈帧时仍回落到全量，兼容「消息与栈帧之间空一行」的写法。
  let block = 0
  // 是否正处在一条栈帧的**上下文块**里（pytest 的 `def ...` / `> assert ...` / `E ...`，
  // Python traceback 的源码回显行）。整块都只贡献上下文，只有 `E` 诊断行例外。
  let inFrameBlock = false
  // TAP 是唯一「自带协议头」的方言：看到 `TAP version N` 就按结构逐行分类，
  // 而不是等这些行掉进兜底分支被当成一整段失败。
  const tapMode = TAP_VERSION.test(raw)
  let tapInYaml = false
  // 最近一条 `not ok` 的待定条目：YAML 诊断块里的语义消息要折进它的文本，
  // 这样「失败是什么」仍然进身份，而 `duration_ms` 不进。
  let tapLast = null
  // ── jest / vitest：文件表头给目标，`●` / `×` 用例块各自成条 ──
  //
  // 旧实现把 `FAIL path`、`❯ path (3 tests | 1 failed)` 当成失败条目，于是整个文件的
  // 失败塌成一条恒定身份（`路径|sha256("FAIL")`、`路径|sha256("(3 tests | 1 failed)")`），
  // `● one` / `● two` / `× one` / `× two` 谁都不单独成条。这里改成
  // 「表头只记目标、每个用例块攒自己的消息」，块结束时产出一条。
  let jestFileTarget = ''
  let jestCase = null
  /** 把当前用例块落成一条条目。块没有消息也没有位置时按「该文件失败了一次」记。 */
  const flushJestCase = () => {
    if (jestCase === null) return
    const at = jestCase.frameAt.length > 0 ? jestCase.frameAt : jestFileTarget.length > 0 ? jestFileTarget : whole
    // 用例名必须进身份：两个用例落在同一文件同一行、断言文字逐字相同时，
    // 只有名字不同（与 pytest 的 `::scope` 同一个道理，第四轮缺陷 D）。
    const body = jestCase.parts.join('\n')
    const text = body.length > 0 ? `${jestCase.name}\n${body}` : jestCase.name
    items.add(`${at}|${failureItemFingerprint(text)}`)
    jestCase = null
  }
  for (const [lineNo, rawLine] of raw.split('\n').entries()) {
    const line = rawLine.replace(/\r$/, '').trim()
    // 空行是**诊断块的边界**：pytest 失败块之后隔一行再来一条裸 V8 异常，
    // 那条异常不属于上面那个用例。早先把空行当成「继续」处理，于是 inFrameBlock
    // 一直为真，裸异常的缩进行被当成回显丢掉、作用域也继续沿用上一块
    // （第四轮缺陷 D 的第二个面）。
    if (line.length === 0) {
      inFrameBlock = false
      block += 1
      continue
    }
    if (/^\[exit code: /i.test(line)) continue
    // ── jest：文件表头是**目标上下文**，`●` 用例块才是失败条目 ──
    //
    // `FAIL src/a.test.js` 带路径带 FAIL，于是旧实现直接 `items.add(路径|sha256("FAIL"))`：
    // 整个文件的 N 条失败塌成一条恒定身份（实测 2 个用例、不同断言 → size 恒为 1）。
    // O 的复发交集恒非空、P 的收缩判定恒「没收缩」 —— 一个信号误报、一个永不开口，
    // 根因都在这里。所以表头只记目标，不产条目。
    if (JEST_FILE_HEADER.test(line) || VITEST_FILE_HEADER.test(line)) {
      flushJestCase()
      const headerTarget = errorTargetOf(line)
      if (headerTarget.length > 0) jestFileTarget = headerTarget
      continue
    }
    if (JEST_CASE_HEADER.test(line)) {
      const caseName = JEST_CASE_HEADER.exec(line)[1].trim()
      flushJestCase()
      // `● Console` / `● Cannot log after tests are done` 是控制台捕获块，不是失败用例。
      if (!JEST_NON_FAILURE_CASE.test(caseName)) {
        jestCase = { name: caseName, parts: [], frameAt: '', line: lineNo }
      }
      continue
    }
    // 用例块内部：只收**语义消息**（`Expected: 2` / `expect(...).toBe(...)`），
    // 栈帧只贡献位置。块内的空行是 jest 的排版，不是块边界 —— 上面那个空行分支
    // 只是 `continue`，不会打断这里的累积。
    if (jestCase !== null) {
      if (isFrameLine(line)) {
        const caseAt = errorTargetOf(line)
        if (caseAt.length > 0 && jestCase.frameAt.length === 0) jestCase.frameAt = caseAt
        continue
      }
      if (isAggregateLine(line) || PASS_LINE.test(line) || LOGGER_NOISE.test(line) || RUNNER_NOISE.test(line)) continue
      jestCase.parts.push(line)
      continue
    }
    // ── TAP：先按协议结构分类，再谈失败 ──
    //
    // `# …` 是注释/统计、`1..N` 是计划、`---`…`...` 是 YAML 诊断块 —— 它们都不带路径，
    // 早期实现让它们整批漏进兜底分支，于是**全绿的 TAP 输出也造出一条失败**，
    // 而且 `duration_ms` 每跑一次就换一次指纹（终审缺陷 2）。
    if (tapMode) {
      if (tapInYaml) {
        if (TAP_YAML_CLOSE.test(line)) {
          tapInYaml = false
          continue
        }
        const pair = TAP_YAML_MESSAGE.exec(line)
        if (pair !== null && tapLast !== null) {
          const value = pair[1].replace(/^['"]|['"]$/g, '').trim()
          if (value.length > 0) tapLast.text = tapLast.text + ' ' + value
        }
        continue
      }
      if (TAP_YAML_OPEN.test(line)) {
        tapInYaml = true
        continue
      }
      if (TAP_COMMENT.test(line)) continue
      if (TAP_PLAN.test(line)) continue
      if (TAP_NOT_OK.test(line)) {
        const item = { line: lineNo, text: line, block, echo: false }
        pending.push(item)
        tapLast = item
        continue
      }
    }
    // ── pytest 进度行：仪表，不是诊断 ──
    //
    // `tests/test_a.py .. [100%]` 带路径，于是「含路径 → 进集合」把它收进去；
    // 一行里有几个点、跑到几成每轮都在变 —— 全绿的 pytest 因此被读成「有一个失败」，
    // 而身份还会随进度数字抖动（终审缺陷 3）。判据只能是结构：路径 + 进度记号 + 百分比方括号。
    if (PYTEST_PROGRESS.test(line)) continue
    if (isFrameLine(line)) {
      const frameAt = errorTargetOf(line)
      if (frameAt.length > 0) frameTarget = frameAt
      // 作用域是**这一帧自己的**，不能继承上一帧的。
      //
      // 一个输出里可以先后出现 pytest 的失败块与一条裸的 V8 异常：pytest 块以
      // "in test_one" 结尾之后再来一条 AssertionError + at a.test.mjs:4:9，若 scope
      // 沿用上一帧，这条 JS 异常的身份就被染上 ::test_one —— 同一个错误在「输出里
      // 有没有 pytest 块」两种情形下得到两个身份，收缩判定失效。
      const scopeHit = /\bin\s+(\S+)\s*$/.exec(line)
      frameScope = scopeHit !== null ? scopeHit[1] : ''
      frames.push({ at: frameTarget, scope: frameScope, line: lineNo, block, kind: frameKindOf(line) })
      inFrameBlock = true
      continue
    }
    // ── 栈帧上下文块内部：只有 `E` 行是诊断，其余都是回显 ──
    //
    // pytest 的失败块长这样：
    //     tests/test_a.py:10: in test_case
    //         def test_case():
    //     >       assert case == expected          ← 回显，逐字相同
    //     E       AssertionError: case-one        ← 诊断，每轮不同
    // 早期只跳过「紧跟栈帧且有缩进」的**一行**，于是 `def test_case():` 被跳过、
    // `> assert` 却漏进集合 —— 它带 assert 所以 looksLikeFailure 为真，而且每轮逐字
    // 相同，两个完全不同的断言因此有了公共条目，O 的条目交集判据把健康 TDD 读成
    // 「旧失败回来了」（第三轮缺陷 5）。
    const echo = /^([>E<])\s+/.exec(rawLine)
    if (inFrameBlock && echo !== null) {
      if (echo[1] !== 'E') continue // `> assert` / `< ...` 都是回显
      // `E` 行：剥掉标记，当作顶格的诊断消息处理（下面照常走分类）。
      const message = rawLine.slice(echo[0].length).trim()
      if (message.length > 0 && looksLikeFailure(message)) pending.push({ line: lineNo, text: message, block, echo: true })
      continue
    }
    // 块内的缩进行（`    def test_case():`、`    assert case == expected`）同样是回显。
    // 判据只能是结构性的：缩进 + 紧跟在栈帧之后 —— 真正的诊断消息顶格写。
    if (inFrameBlock && /^\s/.test(rawLine)) continue
    inFrameBlock = false
    const lineTarget = errorTargetOf(line)
    // ── 先分类，再决定要不要进集合 ──
    //
    // 「含路径」只能提供目标，不能单独证明这一行是失败。0.3.3 的分支直接
    // `if (lineTarget.length > 0) items.add(...)`，于是 ESLint 的 warning 行
    // （`src/a.js:1:1  warning  'first' is defined but never used`）也进了集合 ——
    // 同一个 error 一字不变、只有无关 warning 的变量名在变，集合就每轮不同：
    // B 认不出来，P 把 warning 的变化解释成「修出了下一个错误」（第三轮缺陷 4）。
    // 清单行（`FAILED path::case - msg`）不许被聚合规则吃掉：它带的是**哪一条失败**，
    // 不是「一共几个」（算法层深审 D2）。TALLY_LINE 已从 AGGREGATE_LINE 拆出，
    // 这里再显式放行一次，防止将来的聚合规则又把 `FAILED` 前缀收回去。
    if (!TALLY_LINE.test(line) && isAggregateLine(line)) continue
    if (LOGGER_NOISE.test(line)) continue
    // runner 的会话头（pytest 的 rootdir: / collected N items）与进度行（jest 的
    // RUNS <path>）带路径却不说明失败，留着会给每条造一个假条目。
    if (RUNNER_NOISE.test(line)) continue
    // 通过行（jest 的「勾 + 用例名」、TAP 的 ok N、jest 的 PASS 文件头）不是失败。
    if (PASS_LINE.test(line)) continue
    const severity = severityOf(line, lineTarget)
    // warning 与 note 都只是「能定位，但不是这次失败」。note 尤其危险：
    // mypy 的 note 紧跟在 error 后面、带同一个路径，收进集合就多出一条随文案变化的条目。
    if (severity !== '') continue
    // pytest short summary 的清单行：`FAILED <path>::<case> - <message>`。
    // 它带路径、带 `FAILED`，但 ` - ` 之后才是这条失败的语义；整行进指纹会把
    // 「同一断言、换一句消息」读成新失败（算法层深审 D2/D9）。
    if (isShortSummaryLine(line)) {
      tally.add(`${lineTarget}|${failureItemFingerprint(shortSummaryMessage(line, lineTarget), lineTarget)}`)
      continue
    }
    if (lineTarget.length > 0) {
      // 只有路径、没有消息的行是**目标上下文**，不是失败本体。
      //
      // 典型：eslint 的文件头行 `C:\p\src\a.js`（后面才是 `1:5 error …`）、
      // tsc 的 `--> src/a.ts:12:9`。它们带路径，于是走这条通道进了 items，
      // 指纹是 `sha256("")[0:16]` —— 一个**每轮恒定**的条目。
      // 后果是 O 的复发交集恒非空：健康 TDD 每轮换一个全新错误，交集却因为
      // 这条空消息条目永远非空，flips 数到 3 → 误报振荡（实测 flips 3 vs 0）。
      // 所以它只贡献目标，不产条目。
      const messageOnly = stripPathAndLocator(line, lineTarget).replace(/^[\s:：,;|>-]+/, '').trim()
      if (messageOnly.length === 0) continue
      items.add(`${lineTarget}|${failureItemFingerprint(line, lineTarget)}`)
      continue
    }
    // 无路径行：其余「像失败」的先放候选，等这一遍走完再决定。
    if (looksLikeFailure(line)) pending.push({ line: lineNo, text: line, block, echo: false })
  }
  // 有自带路径的诊断行（tsc / lint / go / cargo）→ 用它们，**再补上异常消息**。
  //
  // 0.3.2 在这里直接 `return items`，把 loose 全丢了。于是 Python 的
  // `AssertionError: case-one` 从不出现在集合里，只有栈帧进来（当时栈帧还被当成
  // 失败条目）—— 两个断言共用栈帧就成了同一条失败（缺陷 2）。现在栈帧只贡献目标，
  // 异常消息是条目本身，两者都不能少。
  // 无路径的失败行落定归属：**先看它后面的栈帧，再看它前面的**。
  //
  // 两种生态的栈帧位置正好相反：V8 是「消息在前、`at ...` 在后」，Python 是
  // 「`File ..., line N, in f` 在前、`AssertionError: ...` 在后」。早期实现只记
  // 「最近一条栈帧」，于是 `AssertionError: shared / at a:10 / AssertionError: shared / at b:20`
  // 里第二条消息沿用了第一条的栈帧目标，两个不同文件上的两条异常塌成一条 ——
  // 收缩判定把「两个错误变一个」看成「同一个错误没变」（第四轮缺陷 E）。
  //
  // 顺序也要固定：先算完这一遍所有帧，再逐条落定，不能边扫边定。
  const settle = () => {
    for (const item of pending) {
      const own = frames.filter((frame) => frame.block === item.block)
      const pool = own.length > 0 ? own : frames
      const after = pool.find((frame) => frame.line > item.line)
      const before = [...pool].reverse().find((frame) => frame.line < item.line)
      // 绑定方向由**方言**决定，不能一律后帧优先（第五轮缺陷 D）：
      //   · `E` 行是帧块内部的诊断 —— 它前面那一帧就是它自己的帧（pytest 帧在前）
      //   · 后面的帧是 `at ...`（V8 形态）→ 消息在前，用它
      //   · 后面的帧是 `File "x.py", line N` / `x.py:10: in f` → 那是**下一条**异常
      //     自己的帧，借给这一条就会把两条失败绑到同一目标上（实测 D 组 size=1）
      const preferAfter = item.echo !== true && after !== void 0 && after.kind === 'at'
      const frame = preferAfter ? after : before !== void 0 ? before : after
      const at = frame !== void 0 && frame.at.length > 0 ? frame.at : whole
      // 用例名（作用域）折进指纹，但不新增条目：同一文件同一行的两个不同用例
      // 必须给出两个不同身份（第四轮缺陷 D），集合大小仍受 sim 54e 约束为 1。
      const text = frame !== void 0 && frame.scope.length > 0 ? `${item.text} ::${frame.scope}` : item.text
      loose.add(`${at}|${failureItemFingerprint(text)}`)
    }
    pending.length = 0
  }
  settle()
  flushJestCase()
  if (items.size > 0) {
    for (const item of loose) items.add(item)
    return items
  }
  // 整段都没有路径（jest 的「● 用例名 / 期望 / 实际」、裸的 AssertionError）：
  // 这时只能按「像失败的行」认，聚合行与日志噪声仍然被排除在外。
  if (loose.size > 0) return loose
  // 只有清单行认得出（pytest `-q --tb=no` / `--tb=line` / `unittest -q` 的 short summary）：
  // 这时它就是这次的失败面。放在 items/loose 之后，是因为详细失败块与清单行列在一起
  // 时清单行只是重述，不能把一条失败数成两条。
  if (tally.size > 0) return tally
  // 一条都不像（连断言关键词都没有）：退到「去掉日志噪声之后的整段」。
  //
  // 不能直接拿整段原文算指纹：同一个失败、每次多一行 `Warning: renderer notice-N`，
  // 身份就变了，O 永远等不到「旧失败回来」（深审缺陷 6 的另一半 —— 目标抽得出来时靠
  // 集合身份解决，抽不出来时得靠这里把噪声滤掉）。
  // 套件标题（mocha 的 `  my suite`、vitest 的 `  src/a.test.js > my suite`）没有标记、
  // 没有路径、也没有失败关键词，却能走到这里：它后面那条用例行被 PASS_LINE 排掉之后，
  // 整段就只剩这个标题，于是**一份全绿的 mocha 运行被读成一条失败**。
  // 判据只能是结构性的：一行「不像失败」且**紧跟一条通过行** —— 那是在给下面的用例起名，
  // 不是失败本身。反例 `AssertionError: x` 紧跟 `✔` 时仍保留：looksLikeFailure 为真。
  const trimmed = raw
    .split('\n')
    .map((line) => line.replace(/\r$/, '').trim())
    .filter((line) => line.length > 0)
  const core = []
  let fbYaml = false
  for (const [index, line] of trimmed.entries()) {
    if (/^\[exit code: /i.test(line)) continue
    // 裸 jest 表头在兜底分支里同样只是目标：主循环刚把它挡在 items 之外，这里若又
    // 以「整段」的名义捡回来，F8 的幻影条目就换个通道复活（实测 `FAIL test/pay.test.js`
    // 单独一行 → `test/pay.test.js|7adbe87f4be8b5e2`，恒定身份）。
    // 挡掉之后 core 为空，走下面的「有失败证据但认不出」→ FAILSET_OPAQUE，
    // 既不伪造条目，也不让 P 把「认不出」读成「收缩了」。
    if (JEST_FILE_HEADER.test(line) || VITEST_FILE_HEADER.test(line)) continue
    if (isFrameLine(line)) continue
    // 同一批结构行在兜底分支里也必须排除：主循环跳过了它们，兜底若再捡回来，
    // 「全绿 TAP / 全绿 pytest 返回空集合」就又破功（终审缺陷 2、3）。
    if (tapMode) {
      if (fbYaml) {
        if (TAP_YAML_CLOSE.test(line)) fbYaml = false
        continue
      }
      if (TAP_YAML_OPEN.test(line)) {
        fbYaml = true
        continue
      }
      if (TAP_COMMENT.test(line) || TAP_PLAN.test(line)) continue
    }
    if (PYTEST_PROGRESS.test(line)) continue
    if (LOGGER_NOISE.test(line)) continue
    if (RUNNER_NOISE.test(line)) continue
    // 通过行不是失败 —— 兜底分支也不能把它捡回来（jest 的 `PASS path` 单独出现时，
    // 主循环刚把它排除，这里又会以「整段」的名义造出一条条目）。
    if (PASS_LINE.test(line)) continue
    // 聚合行（`Tests: 2 passed`）也只是统计：全绿的输出若只剩它，不该造出一条失败。
    if (isAggregateLine(line)) continue
    const next = trimmed[index + 1]
    if (next !== void 0 && PASS_LINE.test(next) && !looksLikeFailure(line)) continue
    // 兜底条目里不留仪表：行尾的 `[ 66%]` 是跑到几成，不是失败内容（算法层深审 D9）。
    // 主循环已经靠 PYTEST_PROGRESS 挡掉整行进度图案，这里防的是「诊断行恰好也带方括号」。
    // 判定顺序是**先看行尾字符再看方括号**：`/\s*\[…%\]\s*$/` 直接跑在一条 40 KB 的
    // 空格填充行上会为每个起点重试一次（实测把性能用例从 <10 ms 拖到超时），
    // endsWith 是一次常数判定，能把它整批剪掉。
    core.push(stripProgressDecor(line))
  }
  // 全段都只是通过行 / 聚合行 / 噪声：这份输出里没有失败，返回空集合比造一条假条目诚实。
  //
  // 但「空」与「未知」必须分开（β）。`core.length === 0` 有两种来源：真的全绿，
  // 和「确实失败了，但一条都解析不出来」—— 输出被截断到只剩 `[exit code: 1]`、
  // 崩溃信息不是认识的格式、失败行全被上面的噪声过滤吃掉。后者若也返回空集合，
  // P 的 shrunk 判据会把 `{A} → 认不出` 读成「失败面收缩了」并清掉补丁链。
  if (core.length === 0) {
    if (!hasFailureEvidence(raw)) return items
    const opaque = new Set()
    opaque[FAILSET_OPAQUE] = true
    return opaque
  }
  // 兜底：整段都没认出条目，只能拿「去掉噪声之后的整段」当一条身份。
  //
  // 这里必须是**最后一步**（算法层深审 D9）：`core` 里若还留着仪表（进度图案、
  // `[ 66%]`、`(5ms)`），换个图案就换身份，O 永远等不到「旧失败回来」。
  //
  // 但在造条目之前先问一句：`core` 里**有没有一条真的像失败**？
  //
  // 走到这里的前提是 items / loose / tally 三条通道全空 —— 也就是没有任何一行被认成
  // 失败。此时 `core` 里剩下的必然只是「没被噪声规则过滤掉的中性行」：go 的
  // `ok  pkg  0.003s`、cargo 的 `Compiling x` / `Finished dev profile`、dotnet 的
  // `Build succeeded.`、eslint 只剩文件头的 `C:\p\src\a.js`。拿它们压出来的条目
  // 每轮恒定不变（实测指纹分别落在 `|159ed6323e1a4caa` 这类位置），于是 O 的复发
  // 交集恒非空：健康 TDD 每轮换一个全新错误，交集却永远非空，flips 数到 3 → 误报振荡。
  //
  // 所以判据与上面 `core.length === 0` 分支**完全一致**：没有失败迹象 → 空集合（真的全绿）；
  // 有失败迹象（退出码非 0、或有像失败的行被前面的规则吃掉了）→ FAILSET_OPAQUE，
  // 保持「空」与「未知」的区分，不让 P 的 shrunk 判据把「认不出」读成「收缩了」。
  if (!core.some((line) => looksLikeFailure(line))) {
    if (!hasFailureEvidence(raw)) return items
    const opaque = new Set()
    opaque[FAILSET_OPAQUE] = true
    return opaque
  }
  items.add(`${whole}|${failureItemFingerprint(core.join('\n'))}`)
  return items
}

/**
 * 失败集合的稳定身份：把 `目标|指纹` 排序后哈希。
 *
 * 为什么要有它：`errorFingerprint(整段输出)` 会把无关的 warning 也算进去，
 * 于是「同一个失败、每次多一行 warning」被当成不同的失败 —— O 永远等不到「旧失败回来」
 * （深审缺陷 6）。集合身份只看**失败条目本身**，warning 不在其列。
 */
export function failureSetKey(items) {
  if (!(items instanceof Set) || items.size === 0) return ''
  return createHash('sha256').update([...items].sort().join('\n'), 'utf8').digest('hex').slice(0, 16)
}

/**
 * 失败条目集合里出现过哪些目标（`目标|指纹` 的前半段）。
 *
 * P 需要它来判断「换现场」：逐个修四个**独立文件**的单条 tsc 错误时，集合大小恒为 1，
 * 只有目标在换 —— 那是把不同地方分别修好，不是「打补丁换出下一个错」。
 * 只看集合大小会把它判成补丁链（实测误报）。
 */
export function failureTargetsOf(items) {
  const targets = new Set()
  if (!(items instanceof Set)) return targets
  for (const item of items) {
    const text = String(item)
    const cut = text.indexOf('|')
    if (cut > 0) targets.add(text.slice(0, cut))
  }
  return targets
}

/** 从 tool/result 的事件数据里拔出人能读的错误摘要。 */
function errorTextOf(data) {
  const message = data?.message
  const parts = []
  if (typeof message?.content === 'string') parts.push(message.content)
  else if (Array.isArray(message?.content)) {
    for (const block of message.content) {
      if (block && typeof block.text === 'string') parts.push(block.text)
    }
  }
  if (data?.error && typeof data.error.message === 'string') parts.push(data.error.message)
  return parts.join('\n').trim()
}

/** 结果文本 → 退出码。ops_bash 把 `[exit code: N]` 写在正文里。 */
export function exitCodeOf(text) {
  const raw = String(text ?? '')
  // 工具输出里完全可能有日志/测试打印的假标记；真正的退出码标记由执行器追加在末尾。
  // 取最后一条，否则 `console.log('[exit code: 0]')` 后真实失败也被读成绿色。
  let last
  for (const match of raw.matchAll(/\[exit code:\s*(-?\d+)\]/gi)) last = match
  if (last !== undefined) return Number(last[1])
  let alternate
  for (const match of raw.matchAll(/\bexit(?:ed)?\s+(?:with\s+)?(?:code|status)\s*[:=]?\s*(-?\d+)/gi)) alternate = match
  if (alternate !== undefined) return Number(alternate[1])
  return void 0
}

function oneLine(text, limit) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

/**
 * 解析 SKILL.md：frontmatter 只取 description，正文原样作为 content。
 * 和 dsh-skill-office 的 parseSkill 同形，但**不引 yaml 依赖**——
 * 只认「description: xxx」这一行的最小正则，因为我们自己写这个文件、格式可控。
 * 一旦用户换成带多行 YAML（description: |）的版本，退化为「整段 frontmatter 当描述」也比炸掉强。
 */
function parseBundledSkill(raw, path) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw)
  if (frontmatter?.[1] === undefined) throw new Error(`no YAML frontmatter in ${path}`)
  const block = frontmatter[1]
  let description = ''

  // 单行 description："..." 或 '...' 或裸值
  const inline = /^description:\s*(.+)$/m.exec(block)
  if (inline?.[1] !== undefined) {
    description = inline[1].trim()
    const quoted = /^(["'])([\s\S]*)\1$/.exec(description)
    if (quoted?.[2] !== undefined) {
      // 反转义：YAML 双引号串里 \" 与 \\ 是转义，单引号里 '' 是转义
      description =
        quoted[1] === '"'
          ? quoted[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\')
          : quoted[2].replace(/''/g, "'")
    }
  }

  // 块标量 description: |  — 取到下一个非缩进行为止
  if (description.length === 0) {
    const blockStyle = /^description:\s*[|>][-+]?\s*$/m.exec(block)
    if (blockStyle !== null) {
      const after = block.slice(blockStyle.index + blockStyle[0].length)
      const lines = []
      for (const line of after.split(/\r?\n/)) {
        if (line.length === 0) {
          lines.push('')
          continue
        }
        if (!/^\s/.test(line)) break
        lines.push(line.trim())
      }
      description = lines.join(' ').trim()
    }
  }

  if (description.length === 0) throw new Error(`no description in ${path}`)
  const body = raw.slice(frontmatter[0].length).trim()
  if (body.length === 0) throw new Error(`empty body in ${path}`)
  return { description, body }
}

/**
 * 把 assets/stuck-gate/SKILL.md 注册成 bundled 技能。
 *
 * 为什么 rank 用 600（= BUNDLED_SKILL_RANK）：`~/.dsh/skills` 是 USER_DSH_RANK=400，
 * 数值小的优先。用户自己放了一份同名技能时，他那份说话——这是对的，
 * 他显式覆盖了我们的默认文案。只有他没放，才用打包的这份。
 */
function registerBundledSkill(ctx, log) {
  const skills = ctx.skills
  if (skills === undefined || skills === null || typeof skills.registerProvider !== 'function') {
    log('skills service absent, bundled skill not registered')
    return
  }

  const directory = join(ASSET_ROOT, BUNDLED_SKILL_NAME)
  const locator = join(directory, 'SKILL.md')
  const resourceBase = directory.split(sep).join('/')

  // 启动时就解析一次：文件缺了/坏了应该在 apply 期就留痕，而不是等模型来调。
  const parsed = parseBundledSkill(readFileSync(locator, 'utf8'), locator)
  const candidate = {
    name: BUNDLED_SKILL_NAME,
    description: parsed.description,
    invocation: { modelInvocable: true, userInvocable: true },
    provider: name,
    source: 'bundled',
    rank: BUNDLED_SKILL_RANK,
    resourceBase: { kind: 'directory', path: resourceBase },
    locator
  }
  let cachedBody = parsed.body

  const provider = {
    name,
    list: () => Promise.resolve([candidate]),
    async get(_candidate, options) {
      // get 支持 signal；重读文件让用户改 assets 里的文案后无需重启。
      try {
        const raw = await readFile(locator, { encoding: 'utf8', signal: options?.signal })
        cachedBody = parseBundledSkill(raw, locator).body
      } catch (error) {
        // 读不到就退回启动时那份，别让一次 IO 抖动把技能变成不可用。
        if (options?.signal?.aborted === true) throw error
      }
      const { rank: _rank, locator: _locator, ...summary } = candidate
      return { ...summary, content: cachedBody }
    }
  }

  // 把 disposer 交回去：ctx.inject 的回调可能因为服务换代而重跑，
  // 重跑时不先摘掉上一代就会在 catalog 里堆出同名 provider。
  log(`bundled skill registered: ${BUNDLED_SKILL_NAME} <- ${locator}`)
  return ctx.skills.registerProvider(() => provider)
}

/**
 * PTC 执行器（`run_code`）内部的每一次 `tools.xxx()` 都**不**走 `tool/call`：
 * DSH 0.4.0 的 PTC 工具注册表（dsh-tool-registry-ptc，旧包名 dsh-tool-executor-ptc）
 * 对每次 `tools.xxx()` 只 append `tool/ptc-dispatch-start`（发起）与
 * `tool/ptc-dispatch`（结算）这两类 log-only 事件。插件原先只认 tool/call，
 * 于是「用 run_code 写文件 / 跑测试 / 搜索」这一整层对它完全不可见：
 * 转向不算转向（futile 假增长 → M 误报）、失败不进 episode、盲改计数不涨。
 *
 * 这里把两类事件**改写成 tool/call 与 tool/result 的形状**，让后面整段记账原样复用，
 * 不复制任何判据。settle 事件的字段（isError / content / error）与 tool/result 同一套词汇。
 *
 * 根 run_code 为什么**不**塞进 SOFT_MEASURE_TOOLS：isMeasurement 的 SOFT 分支读的是
 * `command` / `script_path` / `description`，根调用三样都没有，进去就恒判非测量。
 * 它的测量判定在 isMeasurement 里单独一条（code 命中命令白名单），归类在 classifyTool 里
 * 单独一条（measure → verify，否则 other）。至于「根的粗归类会洗白所有路径」那个顾虑：
 * measureDirs 已经会从 `code` 里抽路径，settler 的 settled 才需要 dirs 命中才清零，
 * 所以只有「code 里根本没有路径」的一次跑测试才会全局结算 —— 那是真跑过测试，不算洗白。
 */
/** 把 PTC 的 log-only 派发事件映射成插件已经在记的 tool/call、tool/result。 */
function eventViewOf(event) {
  const type = event?.type
  const raw = event?.data ?? {}
  if (type === 'tool/ptc-dispatch-start') {
    if (typeof raw.subCallId !== 'string' || typeof raw.name !== 'string') return void 0
    return {
      type: 'tool/call',
      data: {
        callId: raw.subCallId,
        name: raw.name,
        arguments: raw.arguments,
        // 子事件不带 step：由 tool/call 分支回落 s.pendingStep（pre-step 落的当前步）。
        step: void 0,
        ptcParent: typeof raw.parentCallId === 'string' ? raw.parentCallId : ''
      }
    }
  }
  if (type === 'tool/ptc-dispatch') {
    if (typeof raw.subCallId !== 'string') return void 0
    return {
      type: 'tool/result',
      data: {
        message: {
          isError: raw.isError === true,
          content: raw.content,
          source: { kind: 'tool', callId: raw.subCallId }
        },
        ...(raw.error === void 0 ? {} : { error: raw.error }),
        step: void 0,
        ptcParent: typeof raw.parentCallId === 'string' ? raw.parentCallId : ''
      }
    }
  }
  return { type, data: raw }
}

/**
 * 测量结果到达 → 连续盲改状态清零（可选择只清它管得到的路径）。
 *
 * 为什么要按目录过滤：`npm test` 在 `C:/other` 跑完，不能替 `C:/work/src/x.js`
 * 洗白——那道闸门守的是「这个文件改完没测」，别的目录的测试不是它的测量。
 *
 * 只依赖 cfg（体内 ctx. / state. / record( 各 0 次），所以能整段抽成模块级工厂：
 * 194 行的状态机不再必须经过 apply 才能被测（P1-8）。
 */
export function createMeasureSettler({ cfg }) {
  return (s, { tool, args, ok, exit, atStep, text, cwd, obtains, verifies, measure, partial = false }) => {
    const dirs = measureDirs(args, cwd)
    // 两个轴在这里分流，不是一回事：
    //
    //   verifies —— 这条事实回答了「改动对不对」。只有它能动账本：
    //               A 的 streakEdits（同一处改了 N 次却一次没验证）与
    //               C 的 blindWrites（上膛之后又写 = 盲飞）在 0.5.1 起是同一笔账。
    //   obtains  —— 这次执行交回了模型此前没有的东西（跑了、有输出、有退出码）。
    //               它**不解任何闸门**，只进观测（`lastMeasure` 与 `measure` 行）。
    //
    // 旧实现只有一个布尔，于是 `description-intent`（模型在 description 里写
    // 「测试一下」）既能清 A 也能清 C —— 一条自述洗白两条闸门。拆开之后，
    // 自述只算 obtains（它确实做了一件事），账本原样保留。
    //
    // 缺省按 verifies 处理：老调用方（测试、外部使用者）只传 measure，
    // 那时的语义就是「算测量」，不该因为拆轴而静默变成「什么都不算」。
    const got = obtains === void 0 ? verifies !== false : obtains === true
    const checked = verifies === void 0 ? measure !== false : verifies === true
    const blindAtEntry = s.blindWrites ?? 0
    let amnestyTags = []
    // 只有「属于验证」且「执行成功」才叫验证通过。obtains-only 的成功
    // （格式化、--fix、只打印的脚本）只记 lastMeasure，不得清零验证语义的计数器。
    const verifiedOk = ok && checked
    let cleared = 0
    // 与 cleared 同源但不看 ok：这次测量实际删掉了几条现场。它只用于「解除武装」——
    // 一次**失败**但确实测到现场的测量，仍然消费掉了这轮盲改（不是「没测过」）；
    // 而 cleared 才算「带来了新事实」，A / C 的重新武装都只认它（D5/D13）。
    let touched = 0
    // 这次测量有没有**兑现上膛**：清掉了某些路径、写的是位置未知的 PTC 内容、
    // 或本身是无目录限定的测量（裸 `npm test` 本来管全部路径）。
    // 三处共用同一个判断（解除武装 / 清盲改计数 / C 的重新武装），先算一次。
    let settled = false
    // 清 streakEdits 不看 ok：A/P 的语义是「中间**没有任何测量**」，跑一次红的测试
    // 也是一次测量（拿到的是「错在哪一行」这个事实），现场因此不再是盲的。
    //
    // 但「解除上膛」和「A 重新武装」必须看 ok（D5/D13）：一次失败测量不产生
    // 「这批改动被验证过」这个新事实，旧版无条件清账的实测后果是
    // 「真正相关但失败的测量把 blindWrites 洗成 0，真正无关的反而保住」。
    // 清账只看 verifies。
    //
    // `obtains && !verifies` 的三种形态（`--fix` 改了文件、`description` 自称在测、
    // stdin 脚本只 print）都被挡在门外：它们**确实做了事**，但做的事不能回答
    // 「改动对不对」。旧实现里 `--fix` 与自述都能清账，那正是 A 类 P0 —— 一次
    // `eslint --fix` 就把「改 3 处没验证」洗成「已验证」。拆轴之后这条路径消失，
    // 且没有新增任何洗白入口：两轴取交集才动账本，方向只会更严。
    // A 与 C 都只看 verifies，不看 obtains —— 这条与审查报告 §7-1 的建议**不同**，
    // 理由是文案与判据必须一致：
    //
    //   C 的原话是「自上次测量以来已经变更了 N 处，中间没有跑过任何验证」。
    //   `eslint --fix` 跑完，那句话**仍然成立** —— 它改了文件，没有验证任何东西。
    //   让 obtains 去解 C 的武装，就会出现「一条 --fix 之后 C 沉默，而它本该说
    //   的话完全没变」：判据松了，文案还留在原地，两者对不上。
    //
    // 那 obtains 拆出来干什么？给另外三个读者用，它们各自需要不同的轴：
    //   · 日志与面板：`status=obtained` 让「跑了 12 次 --fix」显示成「12 次只取得
    //     事实」，而不是混进 `measures.total` 冒充「12 次验证」—— 这恰恰是本插件
    //     要指出的那种假回路，混在一起就再也指不出来；
    //   · `rule=write-mode`：日志里能区分「压根不是命令」与「是命令但不产出结论」；
    //   · `lastMeasure`：结算器把两轴一起记下来，面板/审计能回答「上一次到底验证了
    //     没有」，而不是只知道「跑过点什么」。
    //
    // 一句话：**闸门看 verifies，观测看两轴。** 单布尔时代的问题是「观测层被迫
    // 用闸门的布尔去描述事实」，于是面板只能把 --fix 数成验证；拆开之后闸门不放宽
    // 一条，观测层第一次能说真话。
    if (cfg.decayEditsOnVerify && checked) {
      if (dirs.size === 0) {
        // 「无候选目录」不等于「管全部路径」。
        //
        // 旧实现在这里清空全部 streakEdits，理由是「裸 `npm test` 没有路径参数，
        // 所以它覆盖整个工作区」。那个推理缺一步：**得先知道工作区在哪**。
        // measureDirs 在有 cwd / workdir 时一定会把它放进候选，所以 `dirs.size === 0`
        // 的真实含义是「既没有路径线索、也没有工作目录线索」—— 也就是**最不知道
        // 这次测量管得到哪里**的那一次。把它读成「覆盖全部」，结果是越失明洗得越干净：
        // 宿主没给 cwd 的调用（老接口、测试、外部使用者）一条命令就能清掉所有账本。
        //
        // 新口径：无法归因就不归因，只记 lastMeasure。方向是 C 多问一次，不是多清。
        // 唯一的例外在下面 settled 那一支：PTC 写入（ptcWrites）位置本来就未知，
        // 任何测量都是它唯一能拿到的证据。
        cleared = 0
        touched = 0
      } else {
        for (const path of [...s.streakEdits.keys()]) {
          const dir = dirOf(path)
          let hit = false
          // 盘符根（`c:`）只做精确匹配，前缀两分支一律跳过。
          //
          // 候选侧：命令里出现根下文件（`npm test -- C:/a.ts`）时，dirOfMatch 按
          // 「末段含点 = 文件」剥一层，剥出来的候选就是 `c:`。按前缀匹配等于「C 盘上所有
          // 文件都被这条测量覆盖」，实测 4 条 streakEdits 一次清到 1 条 —— C 在 C 盘上基本失效。
          //
          // 编辑侧：落在 `c:/a.ts` 这类根下文件的 dirOf 也只能给 `c:`，反向的
          // `candidate.startsWith(dir + '/')` 会把 `c:/work` 里的测量算成它的测量。
          //
          // 保守方向与 dirOfMatch 一致：**少清一次**（C 多问一次），不是多清。代价是显式整盘测量
          // （`{workdir: 'C:/'}`）不再洗白子目录 —— 那种跑法本来也测不到子目录里的项目。
          for (const candidate of dirs) {
            const bare = BARE_DRIVE.test(candidate) || BARE_DRIVE.test(dir)
            const related = dir === candidate ||
              (!bare && (dir.startsWith(`${candidate}/`) || candidate.startsWith(`${dir}/`)))
            if (related) {
              hit = true
              break
            }
          }
          if (hit) {
            s.streakEdits.delete(path)
            cleared += 1
            touched += 1
          }
        }
      }
      // 只要测到了一条，上膛状态就解除：C 的前提是「改了 N 处一次都没测」，
      // 测过了前提就没了。这里过去要求 streakEdits 被清空才算测过 —— 带 workdir 的
      // 测量只清它管得到的目录，剩下一条没清就保留武装，于是同一个 turn 里
      // 反复上膛反复开口（实测同一 turn 最多响 3 次）。
      //
      // 解除条件不能只看 cleared：cleared 只由「按路径清 streakEdits」产生，而
      // PTC 写入（run_code 里的 tools.write）按设计不进 streakEdits（位置未知）。
      // 于是纯 PTC 会话里 cleared 恒为 0，measureArmed / wroteWhileArmed 永远是
      // true，C 退化成「每次写入都开口」—— 实测两次成功测量 cleared=0 之后
      // blindWrites 仍在涨。
      //
      // 现在的口径：测量返回本身就是「上膛这件事已经兑现了」。位置未知的写入
      // （ptcWrites）没有可匹配的目录，任何测量都是它唯一能拿到的证据；dirs 为空
      // 的测量（裸 npm test）本来就管全部路径。只有「带 workdir 的测量」才按目录
      // 过滤 —— 它不该替别的目录洗白，所以那一支仍然要 cleared > 0。
      // `ok` 是「新事实」的硬条件（D5）：跑一次红的测试，改完没测这个前提原样成立。
      //
      // 第四支「就地测量」补的是 cleared 的归因盲区：一次**成功**的测量如果一条路径
      // 都没清到（cleared === 0），旧口径认为它「没带来新事实」，blindWrites 原样保留。
      // 可当测量就在会话 cwd 里跑、命令里又没指向别处时，它至少证明了「这个工作区在
      // 当前状态下是好的」—— 真机 step 9/10 的 `node check_i2i_client.cjs` 正是这种：
      // 确实是验证，cleared=0，于是之后任何一次写入都在旧计数上继续累加，直到撞线。
      //
      // 边界必须收紧到「唯一候选目录就是 cwd」：`cd C:/other && npm test` 会产生两个
      // 候选，不算就地 —— 那等于允许别的项目替这个项目洗白，test/sim.mjs 的反向守卫
      // （`settler 目录不匹配：没有 PTC 写入时武装保留`）锁着这条。
      // `cwd` 缺省时 sessionDir 为空 → inPlace 恒 false，老调用方行为不变。
      const sessionDir = normDir(cwd)
      const inPlace = sessionDir.length > 0 && dirs.size === 1 && dirs.has(sessionDir)
      // `dirs.size === 0` 已经从这一支拿掉了：它以前表示「无目录限定的测量管全部路径」，
      // 但那句话的前提是知道工作区。没有候选目录时我们**不知道**这次测量覆盖了哪里，
      // 于是它既不能清账（上面那一支），也不能算兑现。留下来的只有 ptcWrites ——
      // 位置未知的写入本来就只能靠「跑过任何一次测量」来兑现。
      // `checked` 是硬条件：obtains-only 的成功（`eslint --fix .`、`prettier --write`、
      // 只打印的探针）不是验证，不能兑现上膛、更不能把 blindWrites 清零。
      // 旧式 `settled = ok && (cleared>0||ptcWrites>0||inPlace)` 漏了它：cleared 分支被
      // checked 挡着，但 inPlace（唯一候选目录就是 cwd）与 ptcWrites 分支不看 checked，
      // 于是一条 `eslint --fix .` 就把「改了 4 处没验证」洗成 0 —— 与 30n 测试声称的
      // 「武装保留」相反。obtains-only 既不清账也不解武装：它改的是文件，不是结论。
      settled = ok && checked && (cleared > 0 || s.ptcWrites > 0 || inPlace)
      amnestyTags = settled
        ? [...(cleared > 0 ? ['dirs'] : []), ...(s.ptcWrites > 0 ? ['ptc'] : []), ...(inPlace ? ['inPlace'] : [])]
        : []
      // 失败但测到了现场（touched > 0）也要解，否则同一批盲改会被同一条红测试反复消费。
      // touched 只在 checked 分支里累加，所以它本身就蕴含 checked。
      if (settled || touched > 0) {
        s.measureArmed = false
        s.wroteWhileArmed = false
        s.blindWrites = 0
        s.partialMeasureCount = 0
        s.ptcWrites = 0
        // L1 的迟到归因必须以这一刻为界。
        //
        // 工作区指纹是在**下一个 pre-step** 里 diff 出来的，而归因回填到写入真正发生的
        // 那一步。于是「同一步里先写、再跑测试」这个最常见的形态会这样：
        //   步 N：write → blindWrites=4；接着 npm test → 清零，measureArmed=false
        //   步 N+1 的 pre-step：diff 看到那个文件变了 → 回填到步 N → blindWrites 又变 1
        // 清零被一次**早于测量**的写入抵消，重新上膛的起跑线因此不是 0。
        // 记下清零发生的步号，回填到 ≤ 它的写入一律不再计数。
        //
        // 代价是同一步内「测量之后又改」也会被跳过（少算一次，方向安全：C 只会晚一步响）。
        if (Number.isFinite(Number(atStep))) {
          s.lastSettleStep = Number(atStep)
          s.lastSettleTurn = s.turn
        }
      }
    }
    // 局部测试（partial-scope）不动防洗白账，但记入本盲写周期的「跑过局部验证」次数，
    // 让 AC 开口时说的是「跑过局部测试、尚未完整验证」，而不是与事实相反的「没跑过任何验证」。
    if (partial === true) s.partialMeasureCount = (s.partialMeasureCount ?? 0) + 1
    // 两轴一起记：`lastMeasure` 是审计与面板回答「上一次到底验证了没有」的唯一来源。
    // 只记 `measure` 的话，一条 `--fix` 与一次 `npm test` 在事后长得一模一样。
    s.lastMeasure = { tool, ok, exit, atStep, obtains: got, verifies: checked }
    // A/C 合一（2026-12-24）：这两笔账本来就是同一笔 —— 「自上次测量以来改了 N 处、
    // 中间没有验证」。旧版 A 用 `cleared > 0` 重新武装、C 用 `settled`，于是同一次
    // 测量可能只还回其中一个额度，同一句观察换个话术还能再说一遍。
    //
    // 现在只有一个 AC 槽，重新武装也只有一条规则：这次测量确实兑现了「看过现场」
    // 这件事（settled）。旧版两条纪律原样保留，方向一条都没松：
    //   · `verifiedOk` 是硬条件（D5）—— 失败的测量不产生「这批改动被验证过」这个新
    //     事实，而红线本身恰恰是「这批改动没被验证过」最强的证据之一；
    //   · obtains-only 的成功（`--fix` / `prettier --write` / 只打印的探针）不重新武装：
    //     它改了文件，但没有回答「改动对不对」。
    // 「按目录清掉了几条路径」仍是 settled 的一部分，所以「在 D:/other 跑一次测试、
    // C:/work/a.js 一条没清」也不会洗白 —— 无候选目录的那一支压根不清账（见上）。
    if (verifiedOk && settled) s.fired.AC = 0
    // F 的重新武装：一次成功验证就是这个错误族的「新事实」，族还留着（历史仍然有效），
    // 但允许它再开口一次。obtains-only 的成功不是验证，不能重新武装。
    if (verifiedOk) {
      s.fired.F = 0
      // O 不在这里重新武装：振荡里每隔一次就是 ok，按 ok 重新武装等于每次翻转都
      // 重说一遍同一件事（实测一个 turn 里连发三条一样的 O）。它的重新武装放在
      // 「flips 被清零」的那一刻 —— 那条回路真的稳住了，下次再振荡才算新的一轮。
      // P 也一起重新武装：验证终于通过了，这一串补丁到此结束，下次再连起来是新的链。
      s.fired.P = 0
      // 一次成功验证也把 M 的无效计数清零：这说明提醒之后确实有人把局面推动过。
      s.futile = 0
    }
    // ── O：同一组验证在 ok/fail 之间翻转。必须夹着写入，纯测量翻转是 flaky。
    //
    // 判据不是「颜色变了」，而是「**一个已经绿过的失败又回来了**」。
    // 健康 TDD 每一轮的红都是**新的**失败（新用例没写实现），颜色同样来回变，
    // 但指纹在换 —— 那是进展，不是来回推。
    //
    // 为什么记的是「近期失败指纹集合」而不是「上一次的指纹」：最典型的振荡是
    // 改 A 让 B 红、改 B 又让 A 红，指纹按 A/B/A/B 轮换。只比对上一个指纹的话，
    // 每次 fail 都被当成「新失败」而清零，这种形态永远数不到（实测四面全哑）。
    // 集合只要**曾经绿过一次**的失败又出现就算一次推回原地，容量小、FIFO，
    // 这样健康 TDD 仍然计不到（它的每个红都是从没出现过的指纹）。
    //
    // 翻转计数记在 series 上：换一条命令（换一组用例）本来就是另一条回路，
    // 不该合并计数。
    const seriesKey = measureKey(tool, args, cwd)
    const prevSeries = s.measureSeries.get(seriesKey)
    const series = prevSeries ?? { lastOk: ok, lastWriteSeq: s.writeSeq, mWriteSeq: s.writeSeq, flips: 0, recentFailSets: [] }
    // 失败集合只算一次，下面三处（O 的复发交集、失败测量记账、P 的收缩判据）共用。
    // 它们原先各自调一遍 failureSetOf —— 同一份文本被完整解析三次，实测 98 KB 的
    // vitest 输出单次 2.66 ms、三次 7.97 ms，而失败测量是最热的路径（第五轮缺陷）。
    // 空文本仍退化成空集合，三处的语义与原来逐字等价。
    const failSet = ok || typeof text !== 'string' || text.length === 0 ? new Set() : failureSetOf(text)
    // 「有失败但解析不出身份」（β）：集合是空的，但**不代表**失败面收缩了。
    // 下面三处调用方看到它必须保持原状 —— O 不记复发、episode 不建（由 size 天然挡掉），
    // P 既不清 chain 也不推 lastFailSet，否则「{A} → 认不出」会被读成收敛。
    const opaque = isOpaqueFailSet(failSet)
    if (!ok) {
      // 判「同一个失败回来了」用的是**条目交集**，不是整集合身份相等。
      //
      // 两步都走过：先用整段输出指纹（无关 warning 一多就认不出，深审缺陷 6），
      // 再改成整集合哈希（失败集合稍微变一点也认不出）。后者的问题在于真实局面上
      // 极少有「集合一模一样地回来」——更常见的是老失败里又添了一条新的：
      // `{A} → 绿 → {A,B} → 绿 → {A,C} → 绿 → {A,D}` 是 A 一直在复发，整集合哈希
      // 却每次都不同，于是十轮都不说话（第二轮深审缺陷 3）。
      //
      // 交集判据同时守住两头：健康 TDD 的每个红都是新条目，与历史零交集 → 计不到；
      // `{A} → 绿 → {B}` 也确实不是复发 → 不算。
      if (failSet.size > 0) {
        const seen = Array.isArray(prevSeries?.recentFailSets) ? prevSeries.recentFailSets : []
        const recurring =
          prevSeries !== void 0 &&
          prevSeries.lastOk === true &&
          s.writeSeq > prevSeries.lastWriteSeq &&
          seen.some((past) => Array.isArray(past) && past.some((item) => failSet.has(item)))
        if (recurring) series.flips = (prevSeries.flips ?? 0) + 1
        // 这条回路回到「稳住了」的状态就重新武装**它自己**。
        //
        // 不能清全局 s.fired.O：0.3.0 就是这么写的，于是任何一条**新**回路首次 ok
        // （flips 天然是 0）都会把别人的静音解除，同一个局面连说两遍（实测 step 12/13
        // 连续两步文案逐字相同）。静音属于「这一条回路」这个粒度。
        if (series.flips === 0) series.announced = false
        // 新集合只是入队，**不**清零：交替振荡里 A、B 都在队列内，
        // 从第三次失败起就能连续计数；健康 TDD 的新失败永远不在队列里，仍然计不到。
        series.recentFailSets = [...seen, [...failSet]].slice(-RECENT_FAIL_LIMIT)
      }
    } else if (prevSeries !== void 0 && prevSeries.lastOk === true) {
      // 连续两次 ok = 这条回路稳了。清零并重新武装它自己（下次再振荡是新的故事）。
      series.flips = 0
      series.announced = false
    }
    series.lastOk = ok
    series.lastWriteSeq = s.writeSeq
    s.measureSeries.set(seriesKey, series)

    // ── 失败测量的重复记账（深审缺陷 1）。
    //
    // s.errors 只收 isError:true 的工具错误；`npm test` 返回 1 是 isError:false 的
    // **测量失败**，过去从不进任何重复计数 —— 于是 P 的 unchanged 分支把链清零之后，
    // 同一个失败一字未变地重复八轮也换不来一条提醒。这里按「回路 + 失败集合身份」记一份，
    // 交给 B 那条「同一个错重复 N 次」的观察接管。
    //
    // 关键限定：**只有连续失败才算重复**。这条回路一旦绿过，它名下的 episode 全部作废 ——
    // 「失败 → 绿 → 同一个失败」不是「同一个错重复 N 次」，那是振荡（O 负责），
    // 用 B 去说会与 O 撞车（实测健康 TDD 与 40 号交替振荡用例都因此多出一条 B）。
    if (ok) {
      for (const key of [...s.failEpisodes.keys()]) {
        if (key.startsWith(`${seriesKey}|`)) s.failEpisodes.delete(key)
      }
    } else {
      const failSetKey = failureSetKey(failSet)
      if (failSetKey !== '') {
        const episodeKey = `${seriesKey}|${failSetKey}`
        const seenEpisode = s.failEpisodes.get(episodeKey)
        if (seenEpisode === void 0) {
          s.failEpisodes.set(episodeKey, {
            count: 1,
            sample: oneLine(text, 160),
            searchBaseline: 0,
            firstClock: s.clock
          })
        } else {
          seenEpisode.count += 1
          seenEpisode.lastClock = s.clock
        }
      }
      // 失败测量也要推进幂等状态（第二轮深审缺陷 4）。
      //
      // 通用幂等闸只比 writeSeq / errorSeq：`npm test` 失败既不写入、又不是
      // isError:true，于是「失败 → 提醒 → 再失败到阈值」这一段 writeSeq 与 errorSeq
      // 全都没动，闸门用「什么都没变」把第二次提醒挡掉（实测 4a 只注入 1 次，
      // 本该 2 次）。给失败测量一个自己的单调序号，三项任一变化都算「局面变了」。
      //
      // **无条件推进**，不挂在 `failSetKey !== ''` 里面（P1-11 / A4）。曾经只在解析出
      // 至少一条条目时才加一，于是 vitest 崩溃、输出被截断、只有 exit code 1 而认不出
      // 失败行的那些运行，failSeq 一动不动 —— 闸门把「真的失败了一轮」读成「什么都没
      // 发生」，第二次提醒被自己挡掉。解析不出条目是解析器的能力边界，不是「局面没变」
      // 的证据。推进本身不会造成噪音：光打开幂等闸不产生注入，还得有 A/B/C 之一真的
      // 命中（A 要 streakEdits、B 要 episode、C 要上膛），空集合时 B 天然数不到。
      s.failSeq += 1
    }
    // ── P：连续「失败 → 写入 → 仍失败」，且**失败面没有收缩**。
    //
    // 只比写入序号是不够的（0.3.0 的原始判据）：它把三种健康形状全判成补丁链 ——
    // 逐个修独立文件（改 m1 之后 m2 才报错）、收敛中的清扫（10 → 9 → 8 个错）、
    // 以及「同一个错完全没变」。区别不在有没有失败，而在失败面有没有收缩：
    //   · 集合严格变小（当前 ⊆ 上一次且更小）→ 在收敛，chain 直接归零；
    //   · 集合完全没变 → 这一轮什么都没推动，不算「修出了下一个失败」，不计数；
    //   · 变了但没变小（换成别的错、或多出新的）→ 这才是补丁链。
    // 补丁链只由真正的验证结果推进或清零。obtains-only 的成功不清零；
    // 它的失败也不能掉进 else-if 被当成「失败面收缩」。
    if (verifiedOk) {
      // 绿只清它所属回路（repairSeriesKey）的补丁链：跑一遍 eslint 绿了，不该抹掉
      // npm test 回路正在累计的补丁链。repairSeriesKey 为空兼容直接预置状态的旧调用方。
      if (s.repairSeriesKey === void 0 || s.repairSeriesKey === seriesKey) {
        s.repairChain = 0
        s.reportedRepairChain = 0
        s.lastFailSet = new Set()
        s.repairSeriesKey = void 0
      }
    } else if (checked && s.writeSeq > s.lastFailWriteSeq && !opaque && failSet.size > 0) {
      // `!opaque`：这一轮的失败集合解析不出身份时，**什么都不动**。
      //
      // 曾经的空集合走的是下面这条分支：`current.size === 0` 让 shrunk 成立
      // （`0 < previous.size` 且 `[] ⊆ previous`），于是「修掉了错误 A、下一个错误 B
      // 的格式不认识」被读成「失败面收缩了」，repairChain 直接清零 —— 真正的补丁链
      // 只要中间夹一次认不出的输出就断。同理不能推 lastFailSet：把空集合存成基准，
      // 下一轮任何失败都会显得「变大」，反而伪造链。
      //
      // `repairSeriesKey`：补丁链只属于同一条验证回路（measureKey）。交替跑 npm test /
      // tsc / lint 各自修出下一个错，不是同一条补丁链；无文件目标的断言也能在同回路内正常成链。
      const sameSeries = s.repairSeriesKey === void 0 || s.repairSeriesKey === seriesKey
      const previous = sameSeries && s.lastFailSet instanceof Set ? s.lastFailSet : new Set()
      const current = failSet
      const unchanged =
        previous.size > 0 && current.size === previous.size && [...current].every((item) => previous.has(item))
      const shrunk =
        previous.size > 0 && current.size < previous.size && [...current].every((item) => previous.has(item))
      // 「换现场」：这次的失败全都落在**本 turn 从未出现过**的目标上。逐个修四个独立文件
      // 就是这个形状（集合大小恒为 1，只有路径在换），把它算成补丁链就是误报。
      //
      // 比的是 s.seenFailTargets（见过的所有目标），不是「上一轮的失败目标」。
      // 只比上一轮时，A→B→A→B 这种旧现场循环里每一轮的当前目标都不在上一轮里，
      // 于是每一轮都被判成「换了新现场」→ chain 反复清零 → 十轮都不说话（深审缺陷 2）。
      const currentTargets = failureTargetsOf(current)
      const movedSite =
        sameSeries &&
        s.seenFailTargets.size > 0 &&
        currentTargets.size > 0 &&
        ![...currentTargets].some((target) => s.seenFailTargets.has(target))
      for (const target of currentTargets) s.seenFailTargets.add(target)
      // unchanged（一字未变）必须**清零**，不能只是「不计数」。
      //
      // 不清零的话 A→A(不变)→B→C 会把四轮说成「连续 3 轮每一轮都修出了下一个失败」，
      // 而中间那一轮根本没换失败（深审缺陷 3）。换回路或首次失败时 previous 为空集，
      // 这一轮只是**建基线**，不是「改了一轮还没修好」—— 与 M 的 mBaselined 同理（off-by-one）。
      const nextChain =
        previous.size === 0 ? 0 : (unchanged || shrunk || movedSite ? 0 : s.repairChain + 1)
      s.repairChain = nextChain
      if (nextChain === 0 || !sameSeries) s.reportedRepairChain = 0
      s.repairSeriesKey = seriesKey
      s.lastFailWriteSeq = s.writeSeq
      s.lastFailSet = current
    }
    // ── M：同一个失败上连续几轮「改了但失败面没缩小」。
    //
    // 与 P 共用同一份失败集合，判据却相反：P 要的是「每轮都修出了下一个失败」
    // （unchanged 清零），M 要的是「改了 k 轮、失败面原样没动」（unchanged 必须计数）。
    // 所以 M 自己维护 per-series 的计数器，不借用 repairChain —— P 调阈值或改语义时
    // 不会顺手把 M 的触发条件带偏。
    //
    // 一条回路（measureKey）上的「一轮」= 先改了点东西（writeSeq 增长）、再验证、
    // 仍然失败且失败集合可解析。没改就重跑同一个失败不算一轮（那是 B 的「撞墙」），
    // 也不算断链：模型只是又看了一眼现场。
    if (verifiedOk) {
      // 验证通过：整条无进展链结束，下次再连起来是新的故事。
      series.mRounds = 0
      series.mBaselined = false
      series.mWindows = []
      series.mAnchor = []
      series.mLastSet = []
      series.mWriteSeq = s.writeSeq
      series.mTargets = []
      series.mSample = ''
    } else if (checked && !ok && !opaque && failSet.size > 0) {
      const current = failSet
      const targets = failureTargetsOf(current)
      const shortTargets = [...targets]
        .map((target) => target.split(/[/\\]+/).pop() ?? target)
        .filter((name) => name.length > 0)
        .slice(0, 3)
      // 展示兜底：失败条目自身无路径前缀时（mTargets 仅供展示与 mark，不进 mWindows/mAnchor/mRounds），
      // 用核心测试目标键的被测文件补齐「现场」（真机回放 Q1/Q2 曾出现 targets 为空）。
      if (shortTargets.length === 0) {
        const fallbackTarget = measureTargetParts(tool, args, cwd)?.target ?? ''
        if (fallbackTarget) shortTargets.push(fallbackTarget)
      }
      const displaySample = failureSampleOf(text)
      if (series.mBaselined !== true) {
        // 首次观测到的失败是**基线**，不是「无进展第 1 轮」：没有上一轮失败集合，
        // 谈不上「失败面没缩小」。否则测试前的无关写入会让首次失败直接垫成第 1 轮，
        // 模型只改了 2 轮就被说成「你已经改到第 3 轮」（P1-4 off-by-one）。
        series.mBaselined = true
        series.mRounds = 0
        series.mLastSet = [...current]
        series.mWriteSeq = s.writeSeq
        series.mWindows = [[...targets]]
        series.mAnchor = [...targets]
        series.mSample = displaySample
        series.mTargets = shortTargets
      } else {
        const lastSeq = Number.isFinite(series.mWriteSeq) ? series.mWriteSeq : -1
        if (s.writeSeq > lastSeq) {
          const previous = new Set(Array.isArray(series.mLastSet) ? series.mLastSet : [])
          // 收缩：当前失败全部落在上一轮里且更少 —— 修掉了一些，是进展。
          const shrunk =
            previous.size > 0 && current.size < previous.size && [...current].every((item) => previous.has(item))
          // 「换现场」按**滑动窗口**的锚点判，不按「本 turn 见过的所有目标」。
          // 用全量目标集合会让链条一长就永远判成「在推进」（旧目标早就不再出现，
          // 每一轮的新目标都「从未见过」）；只用上一轮又会让 A→B→A→B 循环每轮清零。
          const anchor = new Set(Array.isArray(series.mAnchor) ? series.mAnchor : [])
          const movedSite =
            anchor.size > 0 && targets.size > 0 && ![...targets].some((target) => anchor.has(target))
          series.mRounds = shrunk || movedSite ? 0 : (Number(series.mRounds) || 0) + 1
          const windows = Array.isArray(series.mWindows) ? series.mWindows : []
          windows.push([...targets])
          series.mWindows = windows.slice(-NO_PROGRESS_WINDOW)
          series.mAnchor = [...new Set(series.mWindows.flat())]
          series.mLastSet = [...current]
          series.mWriteSeq = s.writeSeq
          // 注入时要把「你三轮都撞在哪个错上」递过去；失败集合只存 `目标|指纹`，
          // 所以这里单独留一行原文（截断 160 字符）。
          series.mSample = displaySample
          series.mTargets = shortTargets
        }
      }
    }
    s.lastSettleDiag = {
      blindBefore: blindAtEntry,
      amnesty: amnestyTags.length === 1 ? amnestyTags[0] : amnestyTags.length > 1 ? 'mixed' : 'none'
    }

    // P-M2：meta-shadow-v2 候选状态（只更新 s.mShadowV2，落盘在 pre-step）。
    // 与现役 M 不同：回路键用核心测试目标键（管道包装变不碎），失败前提吃非零结果事实
    // （!ok，允许 masked-exit 等非 verifies 通道进入观测），不要求 checked / verifies。
    const tInfo = measureTargetParts(tool, args, cwd)
    if (tInfo !== null) {
      if (!(s.mShadowV2 instanceof Map)) s.mShadowV2 = new Map()
      const map = s.mShadowV2
      if (ok) {
        // 同一核心目标绿退出：连续失败候选结束，删掉该键条目（其它目标不受影响）。
        map.delete(tInfo.key)
      } else {
        let st = map.get(tInfo.key)
        const failItems = failSet instanceof Set ? [...failSet] : []
        const cleanFail = !opaque && failItems.length > 0
        if (!st) {
          st = {
            key: tInfo.key, target: tInfo.target, scope: tInfo.scope,
            lastWriteSeq: s.writeSeq ?? 0,
            exitRounds: 0, localRounds: 0, setRounds: 0,
            lastSet: cleanFail ? failItems : null,
            sample: shadowSampleOf(text), lastMark: ''
          }
          map.set(tInfo.key, st)
          while (map.size > 64) map.delete(map.keys().next().value)
        } else {
          const curSeq = s.writeSeq ?? st.lastWriteSeq
          if (curSeq > st.lastWriteSeq) {
            st.exitRounds += 1
            const scopePrefix = tInfo.scope.length > 0 ? `${tInfo.scope}/` : ''
            const logPaths = Array.isArray(s.writePathLog) ? s.writePathLog : []
            const hasLocal = logPaths.some(
              (w) => w && w.seq > st.lastWriteSeq && w.path && (w.path === tInfo.scope || (scopePrefix && w.path.startsWith(scopePrefix)))
            )
            if (hasLocal) st.localRounds += 1
            if (cleanFail && Array.isArray(st.lastSet) && st.lastSet.length > 0) {
              const prev = new Set(st.lastSet)
              const shrunk = prev.size > 0 && failItems.length < prev.size && failItems.every((x) => prev.has(x))
              if (!shrunk) st.setRounds += 1
            }
          }
          st.lastWriteSeq = Math.max(st.lastWriteSeq, curSeq)
          if (cleanFail) st.lastSet = failItems
          st.target = tInfo.target
          st.sample = shadowSampleOf(text)
        }
      }
    }
    s.clock += 1
    return cleared
  }
}

/**
 * 仲裁同一 step 命中的信号：只决定「这次真正送谁、谁让位」，不碰 state。
 *
 * 候选每步从实时证据独立评估；`fired` 的累加只发生在信号真正送达之后
 * （测量成功/搜索后的重新武装是另外的规则，不由这里碰）。旧实现把
 * 「压掉」写成给被压信号的 fired 加一，于是 B/C/F 从未到达模型就失去额度，
 * 之后即使换了新事实、更该开口也永远静默。
 *
 * 让位规则只剩一条「更具体」：P 压 F（补丁链在制造下一个失败）；P/F 赢家压 B
 * （变种/链比单个错具体）。
 *
 * 旧的「同一现场」那一条（A/B 在，C 让位）已随 A/C 合一删除：A 与 C 现在是同一个
 * 检测器的两个措辞面（集中 / 铺开），共用一个 fired 槽，同一步至多送一条。留着
 * 「C 让 B」只会让「改了 5 处没验证」在 B 命中时被静音 —— 那两句话说的不是同一件事。
 * 归一取 `a ?? c`：集中比铺开具体，两者意外同时出现时只说集中的那句。
 * O 独立，总与赢家一起送；O 的自我节流是 series.announced，成功送达后才记。
 * 被压的信号不排队，下一步有新事实会重新评估。
 */
export function arbitrateSignals(candidates) {
  const byKind = new Map()
  for (const candidate of candidates ?? []) {
    if (candidate !== null && typeof candidate === 'object' && typeof candidate.kind === 'string' && !byKind.has(candidate.kind)) {
      byKind.set(candidate.kind, candidate)
    }
  }
  // A/C 是同一条信号的两个措辞面，归成一个位置。
  const ac = byKind.get('A') ?? byKind.get('C')
  const b = byKind.get('B')
  const f = byKind.get('F')
  const p = byKind.get('P')
  const o = byKind.get('O')
  const winner = p ?? f
  const signals = []
  const deferred = []

  if (ac !== void 0) signals.push(ac)
  if (b !== void 0 && winner === void 0) signals.push(b)

  if (winner !== void 0) signals.push(winner)
  if (winner !== void 0 && winner === p && f !== void 0) {
    deferred.push({ signal: f, by: 'P', reason: 'patch-chain' })
  }
  if (winner !== void 0 && b !== void 0) {
    deferred.push({ signal: b, by: winner.kind, reason: 'more-specific' })
  }
  if (o !== void 0) signals.push(o)

  return { signals, deferred }
}

/** 只记真正送达的信号。O 用候选携带的 series 引用；M 与普通信号同走 fired 表。 */
export function markDelivered(s, signals) {
  for (const signal of signals) {
    if (signal.kind === 'O') {
      if (signal.series !== null && typeof signal.series === 'object') signal.series.announced = true
      continue
    }
    // A/C 合一：两种话术共用同一个额度。写成 `s.fired[signal.kind]` 会凭空造出
    // `fired.A` / `fired.C` 两个键，而闸门读的是 `fired.AC` —— 于是投递成功却从不
    // 扣额度，同一批改动能被两种话术各说一遍（这正是合一要消掉的那个重复）。
    const slot = signal.kind === 'A' || signal.kind === 'C' ? 'AC' : signal.kind
    s.fired[slot] = (s.fired[slot] ?? 0) + 1
    // 只有真正送达才推进已上报基线：投递失败/被预算挡下时不更新，避免「扣了额度却没说出口」。
    if (signal.kind === 'P' && Number.isFinite(Number(signal.n))) {
      s.reportedRepairChain = Number(signal.n)
    } else if (signal.kind === 'F' && signal.family && typeof signal.family === 'object') {
      signal.family.reportedFingerprints = signal.family.fingerprints.size
    }
  }
}

/**
 * 把一条注入真正送出去：埋 pending、写日志、拼消息。
 *
 * 抽出来是因为 M 与普通信号走同一条投递路径，但**不进**普通预算计数——
 * 计数在调用方做，这里只管「发出去 + 记下来」，免得两条路径的日志形状漂移。
 *
 * 只依赖 ctx 与 record（体内 cfg. / stateFor / eligible / turnState 各 0 次），
 * 所以整段能抽成模块级工厂：日志形状与消息形状可直接断言，不必跑完一整轮（P1-8）。
 */
export function createDeliverer({ ctx, record }) {
  return async (session, { turn, step, decision, s, text, tag, inj, extra }) => {
    // 埋点：等注入之后的第一条工具调用 / 第一个转向动作。
    // 放在 lastFireMark 之后：这次注入确实发生了，才值得收结果。
    //
    // 新注入进来，本 turn 之前那些**还没被判定的**就作废了：模型只回一句自述，
    // 它答的是最新那条。这里就地打标（而不是在 assistant/message 里每次重算
    // 「谁最晚」），因为「被取代」是投递时刻的事实，不是消息到达时刻的猜测 ——
    // 后者会在 owner 判完后把旧的那条扶回来，拿后面几句闲话给它落 none。
    for (const old of s.pendings) {
      if (old.turn !== turn) continue
      if (old.selfVerdict !== void 0) continue
      old.selfSuperseded = true
    }
    s.pendings.push({
      inj,
      tag,
      turn,
      atStep: Number(step),
      // 步数口径：模型在一「步」里可能连发好几个工具调用，而注入本身也是在某一步内发生的。
      // 用 `stepNow - atStep` 算，同一步里的第一个动作永远是 0 —— 实测真机日志里
      // steps=0 占绝大多数，中位数因此恒为 0，面板上「中位 0 步」读起来像仪表坏了。
      // 改用工具调用序号（clock）的差：同一步内也是 ≥1，且语义就是「隔了几次动作」。
      atClock: s.clock,
      before: s.lastAction,
      firstSeen: false,
      first: void 0,
      changed: false,
      // 注入原文。assistant/message 到达时要拿它和模型自己的话比对，
      // 判「有没有引用这条观察」——原文不存下来就无从比对。
      text,
      // 引用判定只记一次（第一次反应），未判定时保持 undefined 而不是 false：
      // 「还没说话」和「说了但没引用」是两回事，混在一起会把引用率压低。
      cited: void 0
    })

    try {
      ctx.logger?.info?.(
        `dsh-better-debug: inject session=${session.id} turn=${turn} step=${step} signals=${tag}`
      )
    } catch {}
    // 日志是唯一的验收面。A 按 streakEdits 判定，必须把那个数单独写出来；
    // worstEdits 仍是本 turn 累计次数（面板沿用，不改形状）。
    let worstEdits = 0
    for (const count of s.edits.values()) if (count > worstEdits) worstEdits = count
    let worstStreak = 0
    for (const count of s.streakEdits.values()) if (count > worstStreak) worstStreak = count
    let worstErrors = 0
    let errorSample = ''
    for (const entry of s.errors.values()) {
      if (entry.count > worstErrors) {
        worstErrors = entry.count
        errorSample = entry.sample
      }
    }
    await record(
      `inject session=${session.id} turn=${turn} step=${step} signals=${tag} inj=${inj} ` +
        `chars=${text.length} tokens=${estimateTokens(text)} ` +
        `blind=${s.blindWrites} ` +
        `files=${s.edits.size} worstEdits=${worstEdits} worstStreak=${worstStreak} ` +
        `worstErrors=${worstErrors} ` +
        `searched=${s.searchedThisTurn} ` +
        `measured=${s.lastMeasure === void 0 ? 'no' : `yes:${s.lastMeasure.tool}:${s.lastMeasure.ok ? 'ok' : 'fail'}`}` +
        (extra ? ` ${extra}` : '') +
        (errorSample ? ` sample=${JSON.stringify(errorSample.slice(0, 80))}` : '')
    )

    return {
      ...decision,
      messages: [
        ...decision.messages,
        {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text }],
          // 自报家门，便于 UI 折叠与去重；必须是稳定的 kind 字符串。
          source: { kind: 'dsh-better-debug' }
        }
      ]
    }
  }
}

// execution 行落盘只服务于审计回看与面板短字段统计：args/text 全量写盘会让单行
// 膨胀到几十 KB～数 MB，轮转因此被大输出加速触发。这里截断**写进日志的副本**，
// 不碰参与 runOk / settleMeasure 判定的原始 text 与 args。
// 注意必须保证 args 仍是合法 JSON 对象字面量：parseLine 靠括号/引号配对给三个
// 载荷定界并抹成空格遮罩，硬切 JSON 字符串会导致括号不闭合、连带吞掉后面的字段。
const EXEC_LOG_TEXT_HEAD = 1024
const EXEC_LOG_TEXT_TAIL = 1024
const EXEC_LOG_ARG_VALUE = 512
const EXEC_LOG_ARGS_JSON = 4096

function capExecutionText(text) {
  const value = String(text ?? '')
  const budget = EXEC_LOG_TEXT_HEAD + EXEC_LOG_TEXT_TAIL
  if (value.length <= budget) return value
  return (
    value.slice(0, EXEC_LOG_TEXT_HEAD) +
    `\n…[truncated ${value.length - budget} chars]…\n` +
    value.slice(value.length - EXEC_LOG_TEXT_TAIL)
  )
}

function capExecutionArgs(args) {
  const json = JSON.stringify(args ?? {}, (_key, value) =>
    typeof value === 'string' && value.length > EXEC_LOG_ARG_VALUE
      ? `${value.slice(0, EXEC_LOG_ARG_VALUE)}…`
      : value
  )
  if (typeof json !== 'string') return '{}'
  if (json.length <= EXEC_LOG_ARGS_JSON) return json
  // 字段极多 / 嵌套数组把总长撑爆时，连 preview 一起序列化，保证输出仍是合法 JSON 对象。
  return JSON.stringify({ truncated: true, preview: json.slice(0, EXEC_LOG_ARGS_JSON) })
}

// 同一进程内写同一个 logFile 的所有 writer 实例共享一条写队列与字节游标：
// 插件热重载（旧实例队列里还有未落盘的写）或多实例指向同一 logFile 时，若各自排队，
// 两个实例的 rotateLog 会同时 readFile 同一份最老归档、重复压进 .baseline，
// 并互相 rename 覆盖 —— 实测 Windows 上 100 行被计成 332 行、丢 8 行、报 4 次 EPERM。
// 注意：这只能串行化**本进程内**的写；跨进程共写同一 logFile 仍需外部避免。
const logWriterStates = new Map()

function writerStateFor(logFile) {
  const resolved = resolve(logFile)
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
  let state = logWriterStates.get(key)
  if (state === undefined) {
    state = { queue: Promise.resolve(), logDirReady: false, logBytes: -1, warnedLogFailure: false }
    logWriterStates.set(key, state)
  }
  return state
}

// P1-10：写端从 apply 里抽出来。轮转与 A12 的 mkdir 去重都是纯文件系统逻辑，
// 只依赖 cfg 与 ctx.logger；抽成模块级工厂后可以直接喂临时目录断言「到阈值就轮转」
// 「轮转后最老一份被丢弃」「目录只 mkdir 一次」，不必把整个 apply 状态机跑起来。
export function createLogWriter({ cfg, ctx }) {
  const rotateLog = async () => {
    // 从最老的一份开始挪：log.(n-1) → log.n，最后 log → log.1。
    // rename 在 POSIX 与 Windows（MOVEFILE_REPLACE_EXISTING）上都会覆盖目标，
    // 所以最老那份自然被丢弃，不需要先 unlink。
    // 份数必须取整：`normalizeConfig` 已经 round 过，但这里是唯一直接消费它的
    // 循环，就地再夹一次，避免以后有人绕过 normalizeConfig 直接构造 cfg。
    const keep = Math.max(1, Math.trunc(cfg.logKeep))
    // 丢弃最老归档之前先把它读进内存：轮转是存储策略，不是用户点了重置，
    // 计数不能跟着归档一起消失。重命名完成后把它的「计数必需字段」压进
    // `<log>.baseline`，读端按 baseline → 归档 → 主文件重放。
    // 顺序：先读 → 再 rename → 最后写 baseline。若在 rename 与写 baseline 之间
    // 崩溃，最坏是少计一份归档；反过来（先写 baseline 再 rename）一旦 rename
    // 失败重试就会把同一份归档压两遍 —— 多计比少计更难纠正。
    let dropped = null
    try {
      dropped = await readFile(`${cfg.logFile}.${keep}`, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    for (let index = keep; index >= 1; index -= 1) {
      const from = index === 1 ? cfg.logFile : `${cfg.logFile}.${index - 1}`
      try {
        await rename(from, `${cfg.logFile}.${index}`)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
    }
    if (dropped !== null) {
      const compacted = dropped.split('\n').map(compactLogLine).filter((row) => row.trim().length > 0)
      if (compacted.length > 0) {
        await appendFile(`${cfg.logFile}.baseline`, `${compacted.join('\n')}\n`, 'utf8')
      }
    }
  }
  // 串行化写队列：未串行时多个并发 record 会同时读到旧的 logBytes、一起触发轮转，
  // 把同一份被丢弃的归档反复压进 .baseline（实测一次并发 30 次），并互相 rename 丢行。
  // 队列挂在按路径共享的 state 上，因此跨 writer 实例也串行。
  // 外部 record 仍返回可 await 的 Promise（panel 测试与调用方 await 时等到真实落盘）。
  const writeRecord = async (line, state) => {
    if (cfg.logFile.length === 0) return
    try {
      // A12：目录建一次就够了，不必每条日志都做一次 mkdir 系统调用。写失败时把它
      // 打回 false（目录被删、盘被拔），下一次写会重试一次而不是永久放弃。
      if (!state.logDirReady) {
        await mkdir(dirname(cfg.logFile), { recursive: true })
        state.logDirReady = true
      }
      // logBytes 是内存里的游标，-1 表示未知（首次写、或上一次写失败），未知时用一次
      // stat 补上，之后靠自增，不必每条 stat。
      if (state.logBytes < 0) {
        try {
          state.logBytes = (await stat(cfg.logFile)).size
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
          state.logBytes = 0
        }
      }
      if (state.logBytes >= cfg.logMaxBytes) {
        await rotateLog()
        state.logBytes = 0
      }
      const chunk = `${new Date().toISOString()} ${line}\n`
      await appendFile(cfg.logFile, chunk, 'utf8')
      state.logBytes += Buffer.byteLength(chunk, 'utf8')
    } catch (error) {
      // 写失败后内存游标不再可信（可能已经 rename 走、也可能整条没写进去）。
      state.logBytes = -1
      state.logDirReady = false
      // 落盘失败只 warn 一次：目录不可写（权限、只读盘、路径写错）时，
      // 每次事件都 warn 会把 stdout 刷爆；一次不说又会变成「插件装了但面板永远空着」。
      if (state.warnedLogFailure) return
      state.warnedLogFailure = true
      try {
        ctx.logger?.warn?.(
          `better-debug: 写不进日志 ${cfg.logFile}（${error?.code ?? error?.message ?? error}）；` +
            '闸门仍然工作，但面板和事后验收都看不到数据。把 logFile 指到一个可写目录，或设为 "" 显式关闭。'
        )
      } catch {}
    }
  }
  const record = (line) => {
    if (cfg.logFile.length === 0) return Promise.resolve()
    const state = writerStateFor(cfg.logFile)
    const next = state.queue.then(() => writeRecord(line, state), () => writeRecord(line, state))
    state.queue = next.catch(() => {})
    return next
  }
  return { record }
}

export function apply(ctx, config) {
  // 非法正则的告警要在 record 建好之后才能落盘，所以先在这里收集。
  const invalidRegexes = []
  const cfg = normalizeConfig(config, (message) => invalidRegexes.push(message), (message) => invalidRegexes.push(message))

  // L1 扫描会看到自己写进工作区的审计日志（及其轮转归档）；那些字节不是模型改动。
  // record() 写的是原始 cfg.logFile，归一化规则必须与 noteWrite / scanWorkspace 一致。
  const watchInternalPaths = new Set()
  if (cfg.logFile.length > 0) {
    // 已是绝对路径就原样归一化，不再交给 resolve：POSIX 路径方言认不出宿主给的
    // `C:\...`，会把绝对路径当相对段重新拼到 cwd 下，排除集合与扫描键就错位了。
    const logAbs = /^(?:[A-Za-z]:|[\\/]{2})/.test(cfg.logFile) ? cfg.logFile : resolve(cfg.logFile)
    for (const suffix of ['', '.baseline', ...Array.from({ length: cfg.logKeep }, (_, i) => `.${i + 1}`)]) {
      watchInternalPaths.add(normWatchPath(`${logAbs}${suffix}`))
    }
  }

  // 与 warnedLogFailure 同一纪律：同一个故障只喊一次，否则每写一个文件就刷一条。
  let warnedIntentFailure = false
  // 写端整体抽到 createLogWriter（P1-10 轮转 / A12 mkdir 去重）。
  const { record } = createLogWriter({ cfg, ctx })

  // README 承诺「三个正则键传入非法正则会回退内置默认并记 warn」。回退是静默的，
  // 不说出来用户永远查不到「我明明收窄了 measureCommands，怎么还在误判」。
  for (const message of invalidRegexes) {
    void record(`config: ${message}`)
    try {
      ctx.logger?.warn?.(`better-debug: ${message}；该键已回退内置默认。`)
    } catch {}
  }

  // 0.3.5 把 C 的判据从「步数」换成「盲改次数」，配置键随之改名。
  // 旧键仍然读入（老配置不能静默失效），但**默认值变了**（2 步 → 3 次写入，现在 4），
  // 而且两者不可换算 —— 不说出来，用户会以为自己的调参还在生效。
  if (config !== null && typeof config === 'object' && config.noVerifySteps !== void 0 && config.noVerifyWrites === void 0) {
    const message =
      `noVerifySteps 已改名为 noVerifyWrites（C 现在数「盲改次数」而不是「步数」），` +
      `本次仍按旧键值 ${cfg.noVerifyWrites} 生效；请改成 noVerifyWrites。`
    void record(`config: ${message}`)
    try {
      ctx.logger?.warn?.(`better-debug: ${message}`)
    } catch {}
  }

  // M 的判据换成行为轨迹（同一回路连续几轮没有进展）后，旧键不再有任何读取点。
  // 静默忽略比改名更糟：用户把 metaAfterFutile 从 2 调到 3 会以为阈值生效，
  // 实际跑的是 metaNoProgressRounds 的默认 3 —— 完全不同的量纲。
  if (
    config !== null &&
    typeof config === 'object' &&
    config.metaAfterFutile !== void 0 &&
    config.metaNoProgressRounds === void 0
  ) {
    const message =
      `metaAfterFutile 已废弃（M 现在数「同一回路连续几轮没有进展」，不再是「提醒有没有被搭理」），` +
      `本次按 metaNoProgressRounds=${cfg.metaNoProgressRounds} 生效；请改用 metaNoProgressRounds / metaGate。`
    void record(`config: ${message}`)
    try {
      ctx.logger?.warn?.(`better-debug: ${message}`)
    } catch {}
  }

  if (!cfg.enabled) {
    void record('disabled by config, no gate installed')
    return
  }

  /**
   * L1 的 IO 绑定：只在第一次真的需要扫描时才 `import('node:fs/promises')`。
   *
   * 惰性而不是顶层 import，是为了让「关掉 watchWorkspace 的宿主」与「在纯内存里
   * 跑闸门的单测」根本不碰文件系统 —— 后者尤其重要：sim.mjs 的 cwd 是 `C:/work`
   * 这种虚拟路径，真去 stat 会一路 ENOENT。
   *
   * 扫描结果缓存一次就够：fs 的 readdir/stat 在进程内不会换实现。测试要打桩时
   * 直接调 `scanWorkspace(root, {readdir, stat})`，不必走这里。
   */
  /**
   * 结构性降级（目录太大 / 扫描太慢）按**会话**记忆一次。
   *
   * 为什么不能只记在 turn 状态里：状态是每 turn 新建的，于是每换一轮就重新付一次
   * 727 ms 的扫描成本，换来的仍然还是「降级」—— 纯亏。而配置在会话期间不会变，
   * 所以这个判断是稳定的。`scan-failed` 不进这里：它可能是瞬时的（权限刚变、
   * 目录正在被删），下一轮重试是对的。
   *
   * 放在 apply 的闭包里而不是模块级：模块级会在热重载与同进程多实例之间串味。
   */
  const watchStickyDegraded = new Set()
  const markWatchDegraded = (id) => {
    // 上限护栏：进程活很久、会话很多时这个 Set 会一直长。降级是「配置决定的稳定
    // 事实」，丢掉旧键最坏只是多扫一次、再判一次降级 —— 方向安全。
    if (watchStickyDegraded.size >= 256) watchStickyDegraded.clear()
    watchStickyDegraded.add(id)
  }

  /**
   * 连续超预算的次数，按会话计。
   *
   * 为什么需要连击而不是「一次超支就降级」：一次超支是**时间性**的 —— 冷启动、
   * 刚改完一批文件触发热哈希、磁盘抖动。0.4.0 拿它永久关掉观测面，实测代价是
   * 「41 个文件 303 ms」把整个会话变瞎，而稳态只要 4–13 ms。
   *
   * 语义：超支 +1，按时完成清零。达到 watchSlowStrikes 才降级。
   * 与 watchStickyDegraded 分开：这个是「还没定性的嫌疑」，那个是「已经定性」。
   */
  const watchSlowStrikes = new Map()

  let watchIo
  const ensureWatchIo = async () => {
    if (cfg.watchIo !== void 0) return cfg.watchIo
    if (watchIo !== void 0) return watchIo
    watchIo = await defaultIo()
    return watchIo
  }

  // 把自带的 stuck-gate 技能注册进 catalog，否则别人装了这个插件，
  // 注入文本末尾那句「完整五条：skill `stuck-gate`」就是指向空气。
  //
  // 但 `skills` 服务不是所有宿主都有（见文件顶 inject 的注释），所以这里
  // 动态订阅：服务在就注册，不在就只是少一个可选功能。
  // 整段包 try/catch：技能注册失败（老版本 DSH、用户自己放了一份同名技能）
  // 不该让闸门本身失效。
  const mountSkill = (skillCtx) => {
    try {
      registerBundledSkill(skillCtx ?? ctx, (line) => void record(line))
    } catch (error) {
      void record(`skill register failed: ${error?.message ?? error}`)
    }
  }
  try {
    if (typeof ctx.inject === 'function') ctx.inject(['skills'], mountSkill)
    else mountSkill(ctx)
  } catch (error) {
    void record(`skill register failed: ${error?.message ?? error}`)
  }

  // 每次热重载/启动都留一行，验收靠它判断「插件到底加载了没有」。
  // ctx.logger 只进 Electron 主进程 stdout，事后没法 grep，所以必须有落盘旁路。
  void record(
    `apply pid=${process.pid} logFile=${cfg.logFile} ` +
      `A=${cfg.repeatEditThreshold} B=${cfg.repeatErrorThreshold} C=${cfg.noVerifyWrites} ` +
      `budget=${cfg.maxInjectsPerTurn} window=${cfg.changedWindow} panel=${cfg.panel} ` +
      // v0.3 的六个新键必须落在启动行里：热重载后要能一眼看出「新代码到底读到的是
      // 默认值还是 profile 里覆盖过的值」，否则阈值不生效时无从判断是代码还是配置。
      `F=${cfg.repeatFamilyThreshold}/${cfg.familyMinFingerprints} ` +
      `O=${cfg.oscillationThreshold} P=${cfg.patchChainThreshold} ` +
      `M=${cfg.metaNoProgressRounds}/${cfg.metaGate} ` +
      // 轮转档位同理：日志忽然只剩最后几行时，第一件事是确认是「被轮转了」而不是「写挂了」。
      `logMax=${cfg.logMaxBytes} logKeep=${cfg.logKeep} trialShadowPct=${cfg.trialShadowPercent} ` +
      `sem=${cfg.semanticEnabled ? 'on' : 'off'}`
  )

  // 语义桥：默认 cfg.semanticEnabled=false 时为 null，零 worker、零文件 IO。
  // 支持面板运行时开关：开时后台加载本地 encoder 做只读观测；关时 dispose 终止 worker、释放模型内存。
  // 语义只产 sem= / cite-sem 观测日志，永不干预 M 或其它闸门判据与验证清账；面板切换不改配置文件。
  let semanticBridge = null
  let lastSemanticDiag = ''
  const makeSemanticBridge = () => createSemanticBridge({
    semanticCfg: { enabled: true, dir: cfg.semanticDir, timeoutMs: 1500 },
    onDiag: (reason) => {
      const cleanReason = String(reason ?? 'unknown').replace(/[^\w-]/g, '').slice(0, 40) || 'unknown'
      lastSemanticDiag = cleanReason
      void record(`semantic-unavailable reason=${cleanReason}`)
    }
  })
  const semanticInstalled = () => {
    try { return existsSync(resolveSemanticEntry({ dir: cfg.semanticDir })) } catch { return false }
  }
  const semanticState = () => ({
    enabled: cfg.semanticEnabled === true,
    running: semanticBridge !== null,
    installed: semanticInstalled(),
    diag: lastSemanticDiag || null
  })
  if (cfg.semanticEnabled) {
    semanticBridge = makeSemanticBridge()
    semanticBridge.start()
  }
  const setSemanticEnabledRuntime = async (next) => {
    if (next === false) {
      cfg.semanticEnabled = false
      const old = semanticBridge
      semanticBridge = null
      if (old !== null) await old.dispose().catch(() => {})
    } else if (next === true) {
      cfg.semanticEnabled = true
      if (semanticBridge === null) {
        lastSemanticDiag = ''
        semanticBridge = makeSemanticBridge()
        semanticBridge.start()
      }
    }
    return semanticState()
  }
  // 卸载/热重载必须释放当前可能存在的 worker（包括运行期才由面板开启的桥），宿主才会等内存释放完。
  try { ctx.on('dispose', () => semanticBridge !== null ? semanticBridge.dispose() : void 0) } catch {}

  // 面板：挂 /better-debug（观测为主；唯一语义开关只切只读观测 worker，不改判据）。
  // 用动态注入而不是加进 `export const inject` —— 后者是结构性变更，
  // 热重载会失败、且会让没有 webServer 的宿主连闸门都装不上。
  // 注意 mount 必须用注入回调收到的子 ctx：cordis 里没 inject 的 ctx 读服务会抛
  // `cannot get property "webServer" without inject`，外层 ctx 是拿不到 webServer 的。
  if (cfg.panel) {
    const mount = (webCtx) => {
      try {
        registerPanel(webCtx ?? ctx, () => cfg, {
          getSemanticState: semanticState,
          setSemanticEnabled: setSemanticEnabledRuntime
        })
      } catch (error) {
        void record(`panel register failed: ${error?.message ?? error}`)
      }
    }
    try {
      if (typeof ctx.inject === 'function') ctx.inject(['webServer'], mount)
      else mount(ctx)
    } catch (error) {
      void record(`panel unavailable: ${error?.message ?? error}`)
    }
  }

  /** session → 本 turn 的全部观测。turn/start 重置。 */
  const state = new Map()

  /**
   * session → Promise<arm>。会话级固定、跨 turn 保留；随机化只发生在首次本应投递时。
   * 缓存的是写入 Promise 而非臂名：并发候选必须一起等到分配行落盘后再继续，
   * 否则后到的执行日志可能先于 trial 行被分析器看到，整段随访被算丢。
   */
  const trialArms = new Map()
  const trialArmOf = (session, turn, step, s, candidate) => {
    if (cfg.trialShadowPercent <= 0) return Promise.resolve('treatment')
    const prior = trialArms.get(session)
    if (prior !== void 0) return prior
    const arm = trialArmFor(session.id, cfg.trialSalt, cfg.trialShadowPercent)
    const pending = record(
      `trial session=${session.id} turn=${turn} step=${step} clock=${s.clock} arm=${arm} ` +
        `shadowPct=${cfg.trialShadowPercent} candidate=${candidate}`
    ).then(() => arm)
    trialArms.set(session, pending)
    return pending
  }

  /**
   * session → Map<信号指纹, 已提醒次数>。**跨 turn** 保留，turn/end 不清。
   *
   * 为什么不是恢复跨 turn 的阈值累计：那会让第 3 个 turn 之后永久报警（同一件事
   * 一旦发生过就再也回不到零）。这里只记「这件事被提醒过几次」，作用是让人和模型
   * 看见「这不是新问题」——实测有个 session 在 26 个 turn 里反复命中同一个坑、
   * 注入 31 次，每次文案都是「第一次」。
   */
  const seen = new Map()

  /**
   * turn 边界上**必须活下去**的字段（F7 / SIG-1）。
   *
   * 判据一条：这个字段描述的是「整个会话的历史」还是「本 turn 的记账」。
   *   · `measureSeries` / `errorFamilies` / `failEpisodes` 是慢变量：一条回路翻转几次、
   *     一个目标上漂过几种错、同一个失败重复几轮 —— 都跨 turn；
   *   · `repairChain` / `lastFailSet` / `seenFailTargets` 是 P 的三件套：补丁链可以横跨
   *     几个 turn（用户中途问一句再继续改），「上一次失败面」指的是**上一次测量**；
   *   · `clock` / `writeSeq` / `errorSeq` / `failSeq` 是单调计数器。它们必须跨 turn 递增，
   *     否则 carry 过来的 `lastFailWriteSeq` / `series.lastWriteSeq` 会比新 turn 的
   *     `writeSeq` 大，`s.writeSeq > prevSeries.lastWriteSeq` 恒假 —— 那不是「没变化」，
   *     是坐标系换了原点。所以计数器跟着 carry，而不是重新从 0 数。
   *
   * 反过来，`fired` / `injectionsThisTurn` / `pendings` / `quiet` / `edits` / `streakEdits`
   * 一律重置：它们是「本 turn 说了几次、还能说几次」的预算，跨 turn 累积等于永久静音。
   */
  const CARRY = [
    'measureSeries',
    'errorFamilies',
    'failEpisodes',
    'repairChain',
    'reportedRepairChain',
    'repairSeriesKey',
    'lastFailWriteSeq',
    'lastFailSet',
    'seenFailTargets',
    'clock',
    'lastSearchClock',
    'writeSeq',
    'errorSeq',
    'failSeq',
    // 幂等水位线与 M 已发局面跨 turn 保留：慢状态（failEpisodes/measureSeries）带过来了，
    // 若把 lastFireMark 重置成 undefined，新 turn 的 pre-step 会在零新证据下立刻重放 B/M。
    // 携带它不会永久静音——任何一次新写入/新报错/新失败测量都会推进 seq 重新打开闸门。
    'lastFireMark',
    'lastMetaFiredMark',
    'lastMetaShadow',
    // P-M2：核心目标键的 shadow 候选与最近写入路径环都是慢变量，跨 turn 延续。
    'mShadowV2',
    'writePathLog',
    // L1 基线与它的归属 turn（P0-1）。
    //
    // 0.4.0 把它排除在 CARRY 之外，理由是「跨 turn 的写入不该算到新 turn 头上」——
    // 方向没错，代价却是**每 turn 白丢一个 diff 窗口**：turn/start 重建后 prev 恒为
    // undefined，第一步只建基线就 return，而这一步里发生的写入没有任何后续步骤能看见。
    // 单步 turn（改完就汇报，最常见）因此全程 L1 失效；多步 turn 固定丢掉
    // 「最后一次改完直接收尾」那一笔 —— 恰恰是最该被记下的那一笔。
    //
    // 现在的口径：基线跨 turn 保留，跨 turn 的那一次 diff 单独标记（见 watchGapPaths），
    // 只跳过「上个 turn 已经由 intent 记过账的路径」，其余照样计入盲改。
    'watchBase',
    'watchBaseTurn',
    'watchBaseStep',
    'watchGapPaths',
    // 清零水位与它所属的轮次（§2 H）。
    //
    // 这两个必须成对跨 turn 存活：gap diff 要判断「上一轮在基线之后清过零吗」，
    // 而判断依据就是 `lastSettleTurn === prevTurn`。只搬步号不搬轮次，比较就会
    // 变成拿两套坐标系相减（新 turn 的 atStep 恒为 0，恒 ≤ 上轮步号）；
    // 两个都不搬，gap 永远看不到上轮清过零，7c2 那条抵消路径敞着。
    'lastSettleStep',
    'lastSettleTurn'
  ]

  const fresh = (turn, carry) => {
    const executions = new ExecutionLedger()
    return Object.assign({
    turn,
    /** 本 turn 累计编辑次数（按路径），只用于日志的 worstEdits。 */
    edits: new Map(),
    /**
     * 连续盲改：自上次**测量结果**以来对同一路径的编辑次数。
     * 一次测量结果返回就清零（或只清它管得到的那些路径）——有回路的收敛不该算打转。
     */
    streakEdits: new Map(),
    /**
     * 自上次**测量结果**以来的盲改次数（跨文件、跨步，全局标量）。
     *
     * 为什么不用「步数」：0.3.5 及以前用「当前步号 - 最后一次写入的步号」当判据，
     * 而那个起点每次写入都会刷新 —— 于是每步都改时差值恒为 1 永不触发（漏报），
     * 「改 → 读一眼 → 改」时差值恒为 2 立刻上膛（误报）。实测 182 条 arm 行的
     * 间隔全部等于 2，唯一值，正是这个轴的产物。
     *
     * 真正要数的是「写了几处还没验证」：读文件、搜索、思考都不该稀释它，
     * 也不该由步号去推断（步号里既有动作也有静默）。只有测量结果能把它清零。
     */
    blindWrites: 0,
    /** 本盲写周期内跑过的局部测试（partial-scope）次数；AC 文案据此区分「没测」与「只测了局部」。 */
    partialMeasureCount: 0,
    /** 盲改次数到了 noVerifyWrites：只上膛，不开口。 */
    measureArmed: false,
    /**
     * 其中有多少次来自 PTC（run_code 里的 tools.write）。这些写入没有可匹配的
     * 路径（代码文本里看不出写到哪），所以它们不进 streakEdits，也永远等不到
     * 一次「按目录清掉」；测量一返回就得算数，否则 C 在纯 PTC 会话里只会越攒越多。
     */
    ptcWrites: 0,
    /** 上膛之后真的又写了一次 —— 这时才该说话。 */
    wroteWhileArmed: false,
    /** 最近一次测量：{tool, ok, exit, atStep}，注入文本与日志都用它。 */
    lastMeasure: void 0,
    pendingStep: void 0,
    /** 原始执行账本；calls 保留为活动调用别名，旧结算路径不改变。 */
    executions,
    calls: executions.calls,
    /**
     * PTC 记账：根 run_code 的 callId 集合，以及「这个根下面已经有子调用结算过」的集合。
     *
     * 为什么要去重：run_code 的根调用在程序抛错时也是 isError:true，而真正失败的
     * 那个子调用（比如 tools.edit 的 old_string not found）已经单独记过一次账。
     * 两条都记 → 同一次失败被数两遍，B/F 的计数直接翻倍。
     */
    ptcRoots: new Set(),
    /** 已经有子调用**失败**结算过的根 callId。 */
    ptcFailed: new Set(),
    /** episode key → {count, sample, tool, target, firstClock}。 */
    errors: new Map(),
    /** 单调时钟：工具调用/报错/搜索/测量各推进一格，用来判「搜索是否晚于 episode」。 */
    clock: 0,
    lastSearchClock: 0,
    searchedThisTurn: false,
    writeSeq: 0,
    errorSeq: 0,
    /**
     * 失败测量的单调序号（第二轮深审缺陷 4）。
     *
     * 通用幂等闸判的是「局面有没有变」，0.3.2 只比 writeSeq / errorSeq —— 而
     * 「`npm test` 又失败了一次」两者都不变（它不是写入，也不是 isError:true）。
     * 于是「失败 → 提醒 → 再失败到阈值」这个形状里，第二次提醒会被闸门当成
     * 「什么都没发生」直接挡掉。失败测量自己推进一格，闸门才算看得见它。
     */
    failSeq: 0,
    /**
     * 本 turn 每个信号已真正送达的次数；测量/搜索可重置以重新武装。
     * 只在 deliver 成功后累加送达的赢家，被仲裁压下的候选不扣额度（F4）。
     * O 故意不在表里：它的守卫是 oscillatedSeries.announced（D10）。
     */
    // A/C 合一（2026-12-24）：只有 `AC` 一个槽。旧版 A、C 各占一格，同一笔账
    // 「自上次测量以来改了 N 处没验证」于是有两个额度、两套重新武装规则，
    // 一次测量可能只还回其中一个 —— 同一句观察换个话术能再说一遍。
    fired: { AC: 0, B: 0, F: 0, P: 0, M: 0 },
    injectionsThisTurn: 0,
    /** 上次提醒时的 {writeSeq, errorSeq, failSeq}；三者都没变说明白提醒了。 */
    lastFireMark: void 0,
    lastMetaFiredMark: void 0,
    /** 最近一次动作 {name, cls}，注入时记进 outcome 的 before=。 */
    lastAction: void 0,
    quiet: false,
    /** 交付态：present **成功返回**之后置 true，下一次写入重新置 false。 */
    done: false,
    /**
     * F：错误族。key 是 `${tool}|${target}`（**不含指纹**），value 累积这个目标上
     * 出现过多少种指纹、各几次。
     *
     * 为什么族 key 不用指纹：F 要观察的正是「同一个目标上错误在变种」，用指纹做 key
     * 每个变种都是独立 episode，永远数不到一起，F 就退化成 B 的复制品。
     */
    errorFamilies: new Map(),
    /**
     * O：同一组验证的结果序列。key 是工具名 + 规范化命令，value 记上次 ok、
     * 当时的 writeSeq、以及**这条回路自己**的翻转次数。
     *
     * 为什么翻转次数挂在 key 上而不是全局一个数：O 的文案说的是「同一组验证」。
     * 健康 TDD 每轮换一个失败用例（`npm test -- a.test.js` → `-- b.test.js`），
     * 每组各自红转绿一次是进展；把它们加在一起算成「来回推」就是误报。
     */
    measureSeries: new Map(),
    mShadowV2: new Map(),
    writePathLog: [],
    /** P：连续「失败 → 写入 → 再失败」的轮数。一次 ok 测量清零。 */
    repairChain: 0,
    /** P 已实际送达过的链高基线：防止 fired 按 turn 重置后，把跨 turn 的旧链当新证据重播。 */
    reportedRepairChain: 0,
    repairSeriesKey: void 0,
    /** P：上次记链时的 writeSeq，防止同一段写入被重复计一轮。 */
    lastFailWriteSeq: 0,
    /** P：上一次失败验证的条目集合（`目标|指纹`）。比它小＝在收敛，等于它＝没推动。 */
    lastFailSet: new Set(),
    /**
     * P：本 turn 里**曾经出现过**的失败目标（滚雪球，不清零）。
     *
     * `movedSite` 只跟「上一次的失败目标」比是不够的：A→B→A→B 这种旧现场循环里
     * 每一轮的当前目标都不在上一轮里，于是每一轮都被判成「换了个新现场」→ chain 反复清零
     * → 十轮都不说话（深审缺陷 2）。改成跟「见过的所有目标」比：只有当前失败全部
     * 落在前所未见的目标上，才算真的换了现场。
     */
    seenFailTargets: new Set(),
    /**
     * 失败测量的重复 episode：key 是 `measureKey|失败集合指纹`，value 记重复次数与
     * 「最近一次被搜索时的计数」。
     *
     * 为什么要单独一份：`s.errors` 只收 isError:true 的工具错误，而「npm test 返回 1」
     * 是 isError:false 的**测量失败**，从来进不了那里（深审缺陷 1 的机制）。于是 P 的
     * unchanged 分支把链清零后，没有任何信号接手 —— 同一个失败一字未变地重复八轮，
     * 一条提醒都没有。这份 episode 让 B 那条「同一个错重复 N 次」的观察也能覆盖测量失败。
     */
    failEpisodes: new Map(),
    /**
     * M：无效注入计数。一条注入的 pending 在窗口内**没有**转向就被移除 → +1；
     * 出现转向（changed=true）或任意一次 ok 测量 → 清零。
     */
    futile: 0,
    /** 本 turn M 是否已经说过（M 每 turn 至多一次，且不占普通预算）。 */
    metaFiredThisTurn: false,
    /**
     * 注入后等着的收尾：每条注入一个 pending，只记第一条后续动作（立刻落盘），
     * 再在窗口内盯第一个真正的转向动作（verify/search）落一条 change 行。
     */
    pendings: [],
    /**
     * L1 指纹基线：上一次扫到的工作区 `Map<path, {size, mtimeNs, hash?}>`。
     *
     * **跨 turn 保留**（进 CARRY，P0-1）。0.4.0 只在本 turn 内累积，理由是「跨 turn
     * 的写入不该算到新 turn 头上」——方向对，但实现把整个窗口丢了：turn/start 重建后
     * `prev` 恒为 undefined，第一步只建基线就 return，**这一步里发生的写入没有任何
     * 后续步骤能看见**。单步 turn（改完直接汇报）因此全程 L1 失效，多步 turn 固定
     * 丢掉「最后一次改完收尾」那一笔。
     *
     * 跨 turn 归因的正确做法不是丢基线，而是给那一次 diff 打标记（`watchBaseTurn`
     * + `watchGapPaths`），见 scanForWrites 里的 gap 分支。
     */
    watchBase: void 0,
    /** `watchBase` 是哪一轮建的。跨 turn 的第一笔 diff 据此识别「这是 turn 间隙」。 */
    watchBaseTurn: void 0,
    /**
     * `watchBase` 是在那一轮的**哪一步**建的（与 `watchBaseTurn` 成对）。
     *
     * 唯一用途：判断上一轮的清零水位是否落在基线之后。gap diff 覆盖的是
     * 「基线那一刻 → 本 turn 第一步」之间的全部字节变化，而其中发生在清零水位
     * **之前**的那些已经被那次测量消费掉了；只有水位在基线之前时，gap 里才可能
     * 有「测量之后又改」的真盲改。没有这个步号就无法区分两者。
     */
    watchBaseStep: void 0,
    /**
     * turn 间隙里那些「上个 turn 已经由 intent 记过账」的路径。
     *
     * 只用于跨 turn 的那一次 diff：这些路径的变化是**上个 turn 的写入**，本 turn
     * 还没动过手，算进来等于替用户上膛。除此之外的路径（上个 turn 用 heredoc /
     * `sed -i` 改的、intent 侧看不见的那些）照常计入 —— 那正是 L1 存在的理由。
     */
    watchGapPaths: void 0,
    /** 上次扫描过的 step（按 step 去重，同一个 step 重入时不再扫）。 */
    watchAt: void 0,
    /** 指纹已降级（目录太大 / 太深）—— 只告警一次，之后不再尝试。 */
    watchDegraded: false,
    /** 本 turn L1 观测到的写入次数（与 intent 侧去重后的净值），日志与面板都读它。 */
    watchWrites: 0,
    /**
     * 已记账的写入键 `step|path`：intent 与 L1 共用，保证一处写入只算一次。
     *
     * 只在本 turn 内有效（不进 CARRY）：跨 turn 留着会让「上一个 turn 写过同一路径」
     * 把本 turn 的第一次写入吞掉 —— 而那时闸门已经重新上膛，该算是新事实。
     */
    writeSeen: new Set(),
    /**
     * 最近一次「测量把 blindWrites 清零」发生在哪一步、哪一轮。
     *
     * L1 的差异是延迟一步才看到的（步 N 的写入在步 N+1 的 pre-step 里被发现），
     * 回填时若跨过了这次清零，就会把一次**早于测量**的写入重新算成盲改 ——
     * 清零被抵消，重新上膛的起跑线不是 0。见 createMeasureSettler 里的说明。
     *
     * **必须成对使用。** 步号每个 turn 从 1 重新开始，只比步号等于拿两套坐标系
     * 相减：新 turn 第一步回填的 `atStep` 恒为 0，`0 <= 上轮步号` 永远成立，
     * 整个 turn 间隙被一刀切掉（§2 H 的反面 —— 修一个洞挖一个更大的）。
     * 同轮比较要求 `lastSettleTurn === s.turn`；跨轮的那一半由 gap 分支用
     * `watchBaseStep` 单独判断，见 scanForWrites。
     */
    lastSettleStep: void 0,
    /** `lastSettleStep` 属于哪一轮。跨 turn 保留，但只在同轮内参与比较。 */
    lastSettleTurn: void 0,
    /**
     * 已经由 PTC 探针（`run_code` 里的 tools.write）数过的 step。
     *
     * PTC 写入的**位置**在代码文本里看不出来，所以它走的是「位置未知」分支：直接
     * 推 blindWrites + ptcWrites，不进 streakEdits。而 L1 会在下一个 pre-step
     * 把同一个文件 diff 出来 —— 两条通道各记一次就是双计。
     * 这个集合是唯一的仲裁：该 step 已被 PTC 记账 → L1 跳过该 step 的归属。
     */
    /**
     * 本 turn 由 **intent 通道**记过账的路径。
     *
     * 唯一用途：turn 边界上的那次 diff（gap diff）要跳过它们。gap 覆盖的是
     * 「上个 turn 最后一步 → 这个 turn 第一步」之间的字节变化，其中经 intent 的
     * 那些写入上个 turn 已经计过一次，再算就是双计；而 heredoc / `sed -i` 那些
     * intent 看不见的写入恰恰只有这一次机会被看见（上个 turn 的最后一个 step
     * 没有任何后续 pre-step 去 diff 它）。
     *
     * 只在本 turn 内累积，turn/end 时复制进 `watchGapPaths`。
     */
    intentPaths: new Set(),
    ptcWriteSteps: new Set()
  }, carry === void 0 ? {} : Object.fromEntries(CARRY.map((key) => [key, carry[key]])))
  }

  const stateFor = (session) => {
    let s = state.get(session)
    if (s === void 0) {
      s = fresh(void 0)
      state.set(session, s)
    }
    return s
  }

  /**
   * 插件可能在本 turn 中途热加载而错过 turn/start，此时也要开始记账。
   *
   * 跨 turn 的字段由 `fresh(turn, s)` 带过去（见 CARRY）：换 turn 只重置预算与收尾队列，
   * 不重置「这条回路翻转过几次」这种慢变量。
   */
  const turnState = (session, turn) => {
    const s = stateFor(session)
    if (turn !== void 0 && s.turn !== turn) {
      state.set(session, fresh(turn, s))
      return state.get(session)
    }
    return s
  }

  /**
   * 测量结果到达 → 连续盲改状态清零（可选择只清它管得到的路径）。
   *
   * 为什么要按目录过滤：`npm test` 在 `C:/other` 跑完，不能替 `C:/work/src/x.js`
   * 洗白——那道闸门守的是「这个文件改完没测」，别的目录的测试不是它的测量。
   */
  // 只依赖 cfg，抽成模块级工厂才能直接喂输入断言（P1-8）。
  const settleMeasure = createMeasureSettler({ cfg })

  ctx.on('session/event', (session, event) => {
    if (event === null || event === void 0) return
    // PTC 子调用在会话里只有 log-only 的派发事件（tool/ptc-dispatch[-start]）。
    // 统一换成 tool/call / tool/result 的视图，后面整段记账原样复用。
    const view = eventViewOf(event)
    if (view === void 0) return
    const data = view.data ?? {}
    if (view.type === 'turn/start') {
      // carry：上一 turn 的慢变量带进来，预算与收尾队列重置（见 CARRY）。
      state.set(session, fresh(data.turn, state.get(session)))
      return
    }
    if (view.type === 'turn/end') {
      const s = state.get(session)
      // **不删** —— 删了就等于「每 turn 从零开始」，那正是 F7 / SIG-1 的根因：
      // O 判的是同一条回路反复翻转、P 判的是补丁链、F 判的是同一目标上的错误变种，
      // 三者的语义都是跨 turn 的，实现却只在 turn 内看。实测真机 P 只响过 1 次、
      // F 与 O 各 0 次，正是这个轴造成的。
      //
      // 保留时把 turn 级字段清空（turn=undefined 会让下一次 turnState 重建），
      // 只留 CARRY 里那几个。会话真正结束由 session/disposed 收拾。
      //
      // L1 的基线跨 turn 保留（P0-1），但要给下一次 diff 留两个标记：
      //   · `watchBaseTurn` 记住基线是哪一轮建的 —— 下一轮第一步据此识别「这是 turn 间隙」；
      //   · `watchGapPaths` 记住本 turn 已经由 intent 记过账的路径 —— gap 里跳过它们，
      //     其余（heredoc / sed -i / Set-Content 那些 intent 看不见的）照常计入。
      // 不做这件事的代价是**每 turn 白丢一个窗口**：单步 turn 全程 L1 失效。
      if (s !== void 0 && (s.turn === void 0 || s.turn === data.turn)) {
        if (s.watchBase !== void 0) s.watchBaseTurn = data.turn
        s.watchGapPaths = s.intentPaths
        state.set(session, fresh(void 0, s))
      }
      return
    }
    if (view.type === 'user/message') {
      // 只认真正的人话（source.kind === 'user'），插件自己注入的不算。
      const source = data.source ?? {}
      if (source.kind !== 'user') return
      const blocks = Array.isArray(data.content) ? data.content : []
      const text = blocks
        .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
      if (text.length === 0) return
      const s = stateFor(session)
      // 用户明确说「别搜/直接改」→ 整 turn 静音（D 段例外）。
      if (QUIET_PATTERN.test(text)) s.quiet = true
      return
    }
    if (view.type === 'assistant/message') {
      // 「模型听了吗」的唯一硬证据。
      //
      // 面板过去的观测量只有「提示后第一个动作」，但它证明不了因果：真机实测注入后
      // 首动作是测量的比例 16.7%，而同一会话里随便挑一个 step 的基础概率就有 17.5%
      // （p = 1.000）——两者统计上无法区分。能区分的只有模型自己写下的 reasoning：
      // 它有没有复述注入里那条**具体的观察**（那个数字、那个文件、那个报错）。
      //
      // 判据窄到只认注入独有片段，见 text.js 的 injectionQuoteRatio。
      const s = state.get(session)
      if (s === void 0) return
      const message = data.message ?? {}
      const blocks = Array.isArray(message.content) ? message.content : []
      if (semanticBridge !== null) {
        // 只有显式开启 semanticEnabled 才读 reasoning 进语义观测；三态只落观测日志，不进任何闸门判据。
        const reasoningText = blocks
          .filter((block) => block && block.type === 'reasoning' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('\n')
        const snippet = planSnippetOf(reasoningText)
        if (snippet.length > 0) {
          const h = hashText(snippet)
          semanticBridge.submitTexts([snippet])
          const prevHashes = Array.isArray(s.semSnippets) ? s.semSnippets : []
          if (prevHashes.at(-1) !== h) s.semSnippets = [...prevHashes, h].slice(-16)
        }
      }
      if (!Array.isArray(s.pendings) || s.pendings.length === 0) return
      // 思考与正文都算：不同模型把「我看到了 X」放的位置不一样，
      // 只读 reasoning 会漏掉直接说在正文里的那一类。
      const said = blocks
        .filter(
          (block) =>
            block &&
            (block.type === 'reasoning' || block.type === 'text') &&
            typeof block.text === 'string'
        )
        .map((block) => block.text)
        .join('\n')
      if (said.length === 0) return

      // 一个 turn 里可能注入过不止一条（不同信号各自开口，预算允许时）。
      // 模型只回**一句**自述，它答的是最新那条 —— 让每条 pending 都去认领同一个
      // 标记，等于把一句回答记成两次判定，误报率的分母凭空翻倍。
      // 所以只让「最新的、没被取代的、还没判定的」那条参与判定；其余的留
      // undefined（不写行），既不冒充「没自述」也不冒充「属实」。
      //
      // 「被取代」在**投递时**打标（`selfSuperseded`），不在这里每次重算「谁最晚」：
      // 后者会在 owner 判完之后把旧的那条重新扶成 owner，拿后面几句闲话给它落
      // none —— 那条注入从没被给过机会，却被记成「模型跳过了要求」，分子分母一起
      // 被污染（实测：同一条 turn 里 `verdict=true` 与 `verdict=none` 同时出现）。
      //
      // 也不能反过来用「本 turn 有一条判完就整 turn 收口」：那会误杀**顺序作答**。
      // #1 在第 4 步被回答、#2 第 8 步才注入、模型第 9 步又回一句 —— 两次独立作答，
      // 两条都该落行；按 turn 收口会让 #2 永远拿不到判定（也实测过）。
      // 两个方向各有一条测试守着，改任意一边都会红。
      let selfOwner
      for (const pending of s.pendings) {
        if (pending.turn !== data.turn) continue
        if (pending.selfVerdict !== void 0) continue
        if (pending.selfSuperseded === true) continue
        if (selfOwner === void 0 || (pending.atClock ?? 0) > (selfOwner.atClock ?? 0)) selfOwner = pending
      }

      for (const pending of s.pendings) {
        // 只比同一 turn：跨 turn 的那条注入早被 turn/end 清掉了，留着比也是错配。
        if (pending.turn !== data.turn) continue

        // ── 自述判定（0.4.5 · 仅本地开发）
        //
        // 位置在 cite 之前，且**不受 `pending.cited !== void 0` 影响**：两者回答的
        // 不是同一个问题。cite 问「模型有没有复述那条观察」，自述问「模型认为这条
        // 提醒说对了没有」。一次注入只回一句自述，但可能压根不复述观察（那是正常
        // 的 —— 它用自己的话说了同一件事），所以不能共用一个「已判定」闸。
        //
        // 给两次机会再判「没自述」：推理块与正文块可能是两条独立的 assistant/message
        // （不同模型分块方式不同）。第一次没找到标记就立刻记 none，会把
        // 「先思考、后作答」的那类模型系统性算成不配合。
        if (pending === selfOwner) {
          const report = parseSelfReport(said)
          if (report !== null) {
            pending.selfVerdict = report.verdict
            void record(
              `self session=${session.id} turn=${pending.turn} step=${data.step ?? '-'} ` +
                `inj=${pending.inj} after=${pending.tag} verdict=${report.verdict} tries=${(pending.selfTries ?? 0) + 1} ` +
                `note=${JSON.stringify(report.note.slice(0, 120))}`
            )
          } else {
            pending.selfTries = (pending.selfTries ?? 0) + 1
            if (pending.selfTries >= 2) {
              // 记 none 而不是丢弃：沉默本身是信号（模型跳过了要求）。
              // 与 `true` 严格分开 —— 混在一起会把误报率稀释掉。
              pending.selfVerdict = 'none'
              void record(
                `self session=${session.id} turn=${pending.turn} step=${data.step ?? '-'} ` +
                  `inj=${pending.inj} after=${pending.tag} verdict=none tries=${pending.selfTries} note=""`
              )
            }
          }
        }

        // 只记第一次反应。后面再说话不代表「读到这条注入的第一反应」，
        // 而且模型会在同一步里连发多条 assistant/message，重复记会把分母翻倍。
        if (pending.cited !== void 0) continue
        const verdict = injectionQuoteRatio(pending.text, said)
        // total === 0：这条注入全是框架语，没有可比对的独有片段。
        // 不写行、留 undefined —— 「判不出」绝不能记成「没引用」，否则凭空压低引用率。
        if (verdict.total === 0) continue
        pending.cited = verdict.quoted
        pending.citeRatio = verdict.ratio
        void record(
          `cite session=${session.id} turn=${pending.turn} step=${data.step ?? '-'} ` +
            `inj=${pending.inj} after=${pending.tag} ` +
            `quoted=${verdict.quoted ? 'yes' : 'no'} ` +
            `grams=${verdict.hits}/${verdict.total} ` +
            `ratio=${verdict.ratio.toFixed(3)}`
        )
        if (semanticBridge !== null) {
          // 新到的 said 首次出现时不在缓存，同步读缓存恒为 unknown；异步算完补一行 cite-sem，
          // panel 显式解析并在 push 跳过，不碰 cite 原行、不进 log.lines、不改 citation 比率。
          const cid = session.id, cTurn = pending.turn, cStep = data.step ?? '-', cInj = pending.inj, cTag = pending.tag
          void semanticBridge.quoteAsync(pending.text, said).then((q) => {
            void record(
              `cite-sem session=${cid} turn=${cTurn} step=${cStep} inj=${cInj} after=${cTag} ` +
                `semQuoted=${q.semQuoted} semScore=${q.semScore}`
            )
          }).catch(() => {})
        }
      }
      return
    }
    if (view.type === 'tool/call') {
      const s = stateFor(session)
      const args = parseToolArgs(data.arguments)
      const verdict = measureVerdict(data.name, args, cfg)
      const measure = verdict.measure
      // 归类与 measure 行、结算器同一口径：只有 verifies===true 才算「转向验证」。
      // 局部测试（partial-scope）measure=true 但 verifies=false，若按 measure 归 verify，
      // 会出现面板记「强证据验证转向」而同一次运行既不写 measure 行、也不清 AC 账。
      const cls = classifyTool(data.name, verdict.verifies === true)
      const ptcParent = typeof data.ptcParent === 'string' ? data.ptcParent : ''
      if (typeof data.callId === 'string' && typeof data.name === 'string') {
        const inj = [...s.pendings].reverse().find((pending) => pending.turn === (data.turn ?? s.turn))?.inj ?? ''
        s.executions.start({
          sessionId: session.id,
          turn: data.turn ?? s.turn,
          step: Number.isFinite(Number(data.step)) ? Number(data.step) : s.pendingStep,
          callId: data.callId,
          tool: data.name,
          name: data.name,
          args,
          ptcParent,
          inj,
          measure,
          // 两轴跟着调用一起落账：结算器（createMeasureSettler）与
          // classifyExecution 都要读它们，缺一个就退化成单轴口径。
          obtains: verdict.obtains,
          verifies: verdict.verifies,
          // 判据与置信度必须跟着调用一起带下去：`measure` 行里的 `rule=` 读的是
          // `call.rule`，不传就永远是 `legacy-measurement`（0.4.5 之前 179/179 条都是）。
          rule: verdict.rule,
          confidence: verdict.confidence,
          reason: verdict.reason ?? '',
          cwd: session.header?.cwd
        })
        if (ptcParent.length > 0) s.ptcRoots.add(ptcParent)
      }
      s.clock += 1

      // PTC 根调用里的写入：`await tools.write(...)` 不经过 fs/write-intent，
      // 于是「在 run_code 里连写 12 个文件」曾经是零注入的完全盲区。
      // 不区分路径、不计 streakEdits —— 宁可多算一次盲改，也不能让整条
      // A/C 通道在 PTC 里失明。
      //
      // 但**只认骨架**：旧版直接对整段原文跑 `/(?:[.]write\s*\(|writeFile|appendFile|fs\.write)/`，
      // 于是读源码（把 `writeFile` 当字符串贴回来）、grep 这个词、注释里提一句，
      // 都算一次盲改；而真正在用的 `tools.edit({...})` 反而一次都不算。
      // 现在先抹掉注释与字符串，再要求是**调用形状**。
      if (
        data.name === 'run_code' &&
        typeof args?.code === 'string' &&
        PTC_WRITE_CALL.test(stripCodeTrivia(args.code))
      ) {
        // 身份用 `ptc:<callId>`：不可能是真实路径，所以它进不了 streakEdits 的路径匹配
        // （那是刻意的 —— 代码文本里看不出写到哪），但 blindWrites / writeSeq 照常推。
        const ptcStep = Number.isFinite(Number(data.step)) ? Number(data.step) : void 0
        const key = `${ptcStep === void 0 ? '?' : ptcStep}|ptc:${data.callId ?? '-'}`
        if (!s.writeSeen.has(key)) {
          s.writeSeen.add(key)
          s.blindWrites += 1
          s.ptcWrites += 1
          s.writeSeq += 1
          appendWritePathLog(s, '')
          if (s.measureArmed) s.wroteWhileArmed = true
        }
        // 该 step 的 L1 差异归 PTC 所有：同一个文件稍后被 diff 出来时不再重复记一次。
        if (ptcStep !== void 0) s.ptcWriteSteps.add(ptcStep)
      }

      // 注入后第一条工具调用，就是「模型听没听」的第一层证据。
      // 记下来、当场收尾：只收第一条，晚到的动作不能把早先的原地打转盖掉。
      const at = Number(data.step)
      // PTC 子事件不带 step：退回 pre-step 落下的当前步。窗口判定的精度不变
      // （同一 step 内发起的子调用归到这一 step），比直接放弃判定强。
      const stepNow = Number.isFinite(at)
        ? at
        : ptcParent.length > 0 && Number.isFinite(s.pendingStep)
          ? s.pendingStep
          : void 0
      // 「隔了几次动作」：clock 每次工具调用 +1，注入时记下当时的 clock。
      // 同一步内连发多个调用也算数，所以最小值是 1（第一个动作就是 1），不再是 0。
      // 老 pending（升级前埋的、没有 atClock）退回按步算，至少不为负。
      const clockSteps = (pending) => {
        if (!Number.isFinite(pending.atClock)) {
          return stepNow === void 0 ? 0 : Math.max(0, stepNow - pending.atStep)
        }
        return Math.max(1, s.clock - pending.atClock)
      }
      for (const pending of s.pendings) {
        if (pending.firstSeen === false && typeof data.name === 'string') {
          pending.firstSeen = true
          pending.first = { name: data.name, cls }
          void record(
            `outcome session=${session.id} turn=${pending.turn} inj=${pending.inj} after=${pending.tag} ` +
              `first=${data.name} class=${cls} steps=${clockSteps(pending)} ` +
              // searched 以前写在 inject 行上，而那一行是在**注入的瞬间**写的：
              // 搜索还没发生，所以它恒为 false（实测 129/129 全 false），
              // 面板「已搜」列等于一列装饰。挪到 outcome 行 —— 这时已经看到第一个动作，
              // 才可能有话可说。`|| searchNow` 是因为标志位在本次循环之后才置位，
              // 第一个动作本身就是搜索时不能漏掉。
              `searched=${s.searchedThisTurn === true || SEARCH_TOOLS.has(data.name) ? 'true' : 'false'} ` +
              `before=${pending.before?.name ?? '-'}`
          )
        }
        // 第二层：窗口内第一个真正的转向动作（验证 / 搜索 / 方法论）。
        // 读文件只是取得本地现状，既不是新的外部事实也不是验证结果，不清 futile。
        // classifyTool 仍把 read 单列一桶供面板看动作分布；这里不再拿它当「转向」。
        if (
          pending.changed === false &&
          (cls === 'verify' || cls === 'search' || cls === 'method') &&
          typeof data.name === 'string'
        ) {
          pending.changed = true
          // 有一次真的转向 → 之前攒的无效计数作废：M 说的「提醒没换来转向」不成立了。
          if (s.futile !== 0) s.futile = 0
          void record(
            `change session=${session.id} turn=${pending.turn} inj=${pending.inj} after=${pending.tag} ` +
              `tool=${data.name} class=${cls} steps=${clockSteps(pending)}`
          )
        }
      }
      // 收掉已经看过第一动作、又超出窗口的 pending；窗口内继续等转向。
      //
      // 顺手记面板指标 futile：一条注入看过第一动作、窗口内**没等到**转向就被移除。
      // 它不再驱动 M —— M 的判据换成了同一条回路上的行为轨迹（见 settler 的 M 段）。
      // 只数「看过第一动作」的那些：还没人搭理的 pending 是进行中的观察，不是失败。
      // 窗口未知（stepNow 缺失）时不做判定，宁可漏计也不误计。
      const kept = []
      for (const pending of s.pendings) {
        // 已经转过向的，收尾工作早就写完了，直接移除（不参与 futile 计数）。
        if (pending.changed === true) continue
        const expired =
          pending.firstSeen === true &&
          stepNow !== void 0 &&
          stepNow > pending.atStep + cfg.changedWindow
        if (!expired) {
          kept.push(pending)
          continue
        }
        s.futile += 1
        void record(
          `futile session=${session.id} turn=${pending.turn} inj=${pending.inj} after=${pending.tag} ` +
            `count=${s.futile} window=${cfg.changedWindow}`
        )
      }
      s.pendings = kept

      s.lastAction = { name: data.name, cls }
      // 交付态：present **结果成功后**才休眠；调用发起就休眠会把失败的 present 当交付。
      if (SEARCH_TOOLS.has(data.name)) {
        s.searchedThisTurn = true
        s.lastSearchClock = s.clock
        // 搜索是外部先验，和测量同级：重新武装 A / C / F。
        //
        // F 必须在这里重新武装，不能像原来那样写在「同族又错一次」的分支里：
        // 那个分支的条件是 `lastSearchClock > family.firstClock`，而族一旦被搜索过，
        // 收集端就会用**同一个条件**把它整族跳过 —— 于是「重新武装」永远落在一个
        // 不会被读到的位置。真正需要重新武装的是**下一个族**（换了目标之后又堆出一串
        // 新报错），它的 firstClock 在搜索之后，靠族内比较永远为假。
        // A/C 合一：搜索拿到的是一次外部事实，和成功验证同级 —— 它同样作废「这批
        // 改动没被验证」的旧账，所以还回的是同一个 AC 额度，不再分两次还。
        s.fired.AC = 0
        s.fired.B = 0
        s.fired.F = 0
        // 重复 episode 同理：搜索之后要重新攒够次数才再说（深审缺陷 4）。
        //
        // 不能只把触发条件改成 `lastSearchClock > lastClock` —— 那样搜索后第一次复发
        // 就满足了总数阈值，把「拿到外部事实之后又撞了一次」当成「重复报错 N 次」。
        // 记下搜索当时的计数，之后只数「搜索之后新攒的次数」：
        // 搜索的语义是「拿到外部事实了，之前的重复不算数」——但**之后**的重复仍然要算数。
        // 0.3.1 用的是 entry.firstClock（episode 首次出现的时钟），那是一次搜索终生免责：
        // 搜索后同一个错再重复六次也不响。改成记一个基线，
        // 有效重复次数 = 当前计数 − 基线，重新攒够阈值才报。
        for (const entry of s.errors.values()) entry.searchBaseline = entry.count
        for (const episode of s.failEpisodes.values()) episode.searchBaseline = episode.count
      }
      return
    }
    if (view.type === 'tool/result') {
      const s = stateFor(session)
      const callId = data.message?.source?.callId
      const call = typeof callId === 'string' ? s.calls.get(callId) : void 0
      const text = errorTextOf(data)
      const exit = exitCodeOf(text)
      // 方括号 `[exit code: N]` 由执行器追加在末尾（取最后一条），可信度最高；
      // 没有方括号时正文里的 `exit status: 0` 只是被测程序自己打印的日志文字，
      // 尾部有真实失败时必须让位（否则一行回显就把失败测试洗成绿）。
      let bracketExit
      for (const match of text.matchAll(/\[exit code:\s*(-?\d+)\]/gi)) bracketExit = Number(match[1])
      const runOk = data.message?.isError !== true && data.error === void 0 &&
        (bracketExit !== void 0 ? bracketExit === 0 : (exit === 0 || exit === void 0) && !tailLooksFailed(text))
      const executionOk = runOk
      const execution = s.executions.finish(callId, {
        isError: data.message?.isError === true || data.error !== void 0,
        exitCode: exit,
        ok: executionOk,
        text
      })
      const isError = data.message?.isError === true || data.error !== void 0
      const ptcParent = typeof data.ptcParent === 'string' ? data.ptcParent : ''
      if (ptcParent.length > 0 && isError === true) s.ptcFailed.add(ptcParent)
      s.clock += 1
      void record(
        `execution session=${session.id} turn=${execution.turn ?? s.turn ?? '-'} ` +
          `step=${execution.step ?? data.step ?? '-'} callId=${callId ?? '-'} ` +
          `ptcParent=${execution.ptcParent || data.ptcParent || '-'} tool=${execution.tool} ` +
          `inj=${execution.inj || '-'} ` +
          `args=${capExecutionArgs(execution.args)} isError=${execution.result?.isError === true} ` +
          `exit=${exit === void 0 ? '-' : exit} cwd=${JSON.stringify(execution.cwd ?? '')} ` +
          `status=${execution.verdict.status} rule=${execution.verdict.rule} ` +
          `confidence=${execution.verdict.confidence} ok=${execution.verdict.ok} ` +
          // 两轴必须落盘：日志是事后唯一能回答「这条 --fix 到底算不算验证」的地方，
          // 只写 status 的话 `obtained` 与 `confirmed` 的差别要靠猜 rule 才读得出来。
          `obtains=${execution.verdict.obtains === true} verifies=${execution.verdict.verifies === true} ` +
          `text=${JSON.stringify(capExecutionText(text))}`
      )

      // 测量必须**等到结果**才清零：发起就清零等于把「打算测」当成「测过了」。
      //
      // 入口条件从 `status === 'confirmed'` 放宽到「确认 或 取得事实」：
      // `obtained`（`--fix` 改了文件 / 探针只打印 / 自述在测）也要进结算器 ——
      // 不是为了让它清账（它清不了，`checked` 在 settleMeasure 里会把账本挡住），
      // 而是为了让 `lastMeasure` 记下「上一次执行取得了事实但没有验证」。
      // 不进这个入口，审计与面板就只能看到「什么都没发生」，而它确实动过文件。
      if ((execution.verdict.status === 'confirmed' || execution.verdict.status === 'obtained') && call !== void 0) {
        // δ：没有退出码不等于成功，正文回显的非方括号退出码也不是执行器结论。
        // runOk 与上面 execution 行的 ok 共用同一判定，保证日志与 measure 结算不分裂。
        const ok = runOk
        // 失败身份不在这里算：settleMeasure 内部用 failureSetOf 算一次、三处复用
        // （O 的复发交集 / 失败测量记账 / P 的收缩判据）。早先这里还额外算一次
        // errorFingerprint 传进去，而 settleMeasure 从未读过它 —— 一次白算的整段解析。
        const cleared = settleMeasure(s, {
          tool: call.name,
          args: call.args,
          ok,
          exit,
          atStep: Number(data.step),
          text,
          // 两轴分流：只有 verifies 能动账本 —— 0.5.1 起 A 的 streakEdits 与 C 的
          // blindWrites 是同一笔账（`fired.AC`），都由它清；obtains 不解任何闸门，
          // 只让 `lastMeasure` 记下「取得了事实但没有验证」。
          obtains: execution.verdict.obtains === true,
          verifies: execution.verdict.verifies === true,
          partial: execution.verdict.rule === 'partial-scope',
          // 会话工作目录 = 这次测量的真实管辖范围。裸 `npm test` 的参数里没有路径，
          // 不给 cwd 就会走「dirs 为空 → 清全部 streakEdits」分支，把别的项目洗白。
          cwd: session.header?.cwd
        })
        // `measure` 行是**回路**的账：只有 verifies 才写。
        //
        // 这一行同时被三处消费 —— 面板的 `measures.total`、注入行的
        // `measured=yes` 回填、以及 `telemetryAnomaly` 的 callId 配对。三者问的
        // 都是同一个问题：「这条注入之后，有没有人真的验证过」。把 `--fix` 写进
        // 来，那三处就会一起把「改了 4 处然后格式化了一下」读成「验证过了」——
        // 正是本插件要指出的那种假回路，从这里漏进来最隐蔽：面板数字是对的，
        // 只是它数的是另一件事。
        //
        // `--fix` 的事实已经由上面那条 `execution ... status=obtained obtains=true
        // verifies=false` 落盘，面板的 `measures.obtained` 单独读它。两处不重不漏。
        if (execution.verdict.verifies === true) {
          void record(
            `measure session=${session.id} turn=${s.turn ?? '-'} inj=${call.inj || '-'} ` +
              `callId=${callId} status=${execution.verdict.status} confidence=${execution.verdict.confidence} ` +
              `rule=${execution.verdict.rule} tool=${call.name} ok=${ok} ` +
              `exit=${exit === void 0 ? '-' : exit} cleared=${cleared} ` +
              `blindBefore=${s.lastSettleDiag?.blindBefore ?? 0} amnesty=${s.lastSettleDiag?.amnesty ?? 'none'}`
          )
        }
        if (typeof callId === 'string') s.calls.delete(callId)
        // 失败的测试也是有效测量：它给了新事实，不该继续算「盲改」。所以这里不 return。
      }
      // 交付态：present 的结果回来了，且不是报错 —— 现在才算交付完成。
      if (call?.name === 'present' && isError !== true) {
        s.done = true
        if (typeof callId === 'string') s.calls.delete(callId)
        return
      }
      if (!isError) {
        if (typeof callId === 'string') s.calls.delete(callId)
        return
      }
      if (text.length === 0) return
      // PTC 去重：根 run_code 的失败只是「里面某个子调用抛了」的回声，那个子调用已经
      // 单独记过账（tool/ptc-dispatch 带 isError）。再记一遍等于把同一次失败数两遍。
      if (
        typeof callId === 'string' &&
        s.ptcRoots.has(callId) &&
        s.ptcFailed.has(callId)
      ) {
        s.calls.delete(callId)
        return
      }
      const fingerprint = errorFingerprint(text)
      // SIG-2：正文抽不出目标时回落到调用参数。`old_string was not found in file`、
      // `npm ERR! code ELIFECYCLE` 这类报错正文里没有路径，只靠正文则 familyKey 恒为空，
      // 错误族永远建不起来，F 退化成 B 的复读。参数里那次操作打在哪个文件上是确定的。
      const textTarget = errorTargetOf(text)
      const target = textTarget.length > 0 ? textTarget : errorTargetFromArgs(call?.args)
      const tool = call?.name ?? 'tool'
      const key = `${tool}|${target}|${fingerprint}`
      const prev = s.errors.get(key)
      s.errorSeq += 1
      if (prev === void 0) {
        s.errors.set(key, {
          count: 1,
          sample: oneLine(text, 160),
          tool,
          target,
          firstClock: s.clock
        })
      } else {
        prev.count += 1
        prev.lastClock = s.clock
      }
      // ── F：错误族。同一 (工具|目标) 上出现多少种**不同**指纹。
      // 与 B 的分工：B 数「同一个错重复几次」，F 数「同一个目标换了几个错」——
      // 后者才是方案层固着的信号（改来改去只换来下一个错误）。
      //
      // 抽不出目标（`target === ''`）时**不进族**：那等于把「所有没路径的报错」当成
      // 同一个目标。实测这么干会把四个完全不同项目的 tsc 报错（0.3.0 的正则认不出
      // `src/a.ts(12,9)` 形式）在第 5 步报成「同一个目标上已经出现 4 种不同报错」。
      // F 的前提是「同一个目标」，前提不成立就不该开口 —— B 仍然能用（它的 key 带指纹）。
      const familyKey = target.length > 0 ? `${tool}|${target}` : ''
      const family = familyKey.length > 0 ? s.errorFamilies.get(familyKey) : void 0
      if (familyKey.length === 0) {
        // 没有目标：只留 B 的记账，不参与 F。
      } else if (family === void 0) {
        s.errorFamilies.set(familyKey, {
          count: 1,
          fingerprints: new Set([fingerprint]),
          sample: oneLine(text, 160),
          tool,
          target,
          firstClock: s.clock,
          // 「最近一次真的换了个新错」的时钟。搜索免疫要比的是它，不是 firstClock：
          // 拿首次出现比，会让一次搜索把这一族**终生**免责（0.3.0 的缺陷）。
          lastNewClock: s.clock
        })
      } else {
        family.count += 1
        if (!family.fingerprints.has(fingerprint)) {
          family.fingerprints.add(fingerprint)
          family.lastNewClock = s.clock
        }
        family.lastClock = s.clock
        // 这里**不**做「被搜索过就重新武装」：收集端已经用
        // `lastSearchClock > family.lastNewClock` 把整族跳过了，族内再减 fired.F
        // 是永远读不到的分支。重新武装在 tool/call 的搜索分支里统一做。
      }
      if (typeof callId === 'string') s.calls.delete(callId)
    }
  })

  ctx.on('session/disposed', (session) => {
    state.delete(session)
    trialArms.delete(session)
    // 跨 turn 的「提醒过几次」随会话一起消失：它描述的是这个会话的历史，
    // 不是全局事实。留着只会在 id 复用时把新会话标成「第 7 次」。
    seen.delete(session.id)
    // L1 的会话级降级记忆同理：会话没了，这个键也没意义。不删的话它只能靠
    // 256 上限被动清空，而那会把「还活着的会话」一起忘掉（多扫一次、再判一次
    // 降级，方向安全但纯亏）。
    watchStickyDegraded.delete(session.id)
    watchSlowStrikes.delete(session.id)
  })

  // 同一文件反复改：只认变更意图，不认「读」。prepend 保证在别的消费者之前拿到原始 target。
  //
  // 三个 intent 共用一段记账 —— 宿主把「改文件」拆成三条不同的 waterfall，只订一条就会漏账：
  //   fs/write-intent  ← write / delete / apply_patch(create、move 目标) / str_replace_editor.create
  //   fs/edit-intent   ← edit / apply_patch(update、move 源) / str_replace_editor.replace|insert
  //   fs/delete-intent ← apply_patch(delete)
  // 0.3.6 只订了 write-intent，于是原生 edit 这条通道整条失明：真机 5365 次 edit、
  // 一次都没有进过 A / C 的计数，而它在模型的行为里是最常见的改法。
  //
  // 时序：宿主是「先取 intent 再执行」（dsh-tool-fs/lib/index.js:1523 → :1524），
  // 所以 next() 返回之后才轮到 provider 落盘。但 next() 抛错就等于这次改动没发生
  // （权限拒绝、版本冲突、old_string 找不到），那种情况不该推高盲改计数。
  const recordMutation = (target, actor) => {
    const session = actor === null || actor === void 0 ? void 0 : actor.agent?.session
    if (session === void 0 || session === null) return
    const abs = targetPath(target)
    if (abs === void 0) return
    if (!isAbsPath(abs)) return
    // 生成物 / 锁文件 / 日志不算盲改：改它们本来就不该触发「你有没有测」。
    if (cfg.excludePaths.test(abs.replace(/\\/g, '/'))) return
    const s = stateFor(session)
    noteWrite(s, abs, s.pendingStep, 'intent')
  }

  /**
   * 一次写入的记账 —— **intent 与 L1（工作区指纹）共用这唯一一处**。
   *
   * 为什么必须共用：两条通道看到的可能是同一处写入（宿主自己的 edit 工具同时
   * 触发 fs/edit-intent 和文件字节变化）。分别记账等于一处写入算两次，C 的阈值
   * 4 次就被折算成 2 次真写入 —— 那是误报方向，比漏报更刺人。
   *
   * 去重键是 `step|path`：intent 在写入发生的 step 上记账，L1 在**下一步**的
   * pre-step 里 diff 出来、回填到它实际发生的 step（`step - 1`）。两边的键因此
   * 天然对齐，同一处写入只会加一次。
   *
   * step 未知（插件中途热加载、PTC 子事件）时退化成 `?|path`：同一 step 内多次写
   * 同一文件仍然各算一次，只是跨 step 的去重失效 —— 那个方向是少算，安全。
   */
  const noteWrite = (s, rawAbs, step, source) => {
    // 路径口径必须与 L1 完全一致，否则**同一处写入会被算两次**。
    //
    // intent 侧给的是宿主原始路径（Windows 上是 `C:\work\src\a.js`），L1 侧来自
    // 扫描、已经是 posix 分隔符。两边不归一，`step|path` 就永远对不上，去重直接失效
    // —— 宿主自己的 edit 工具一次写会被算成两次，C 的阈值 4 被折算成 2，提前开口。
    // 这是 Windows 上必然发生、POSIX 上永远测不出来的偏差，所以归一放在唯一的记账口。
    const abs = normWatchPath(rawAbs)
    const key = `${step === void 0 ? '?' : step}|${abs}`
    // 去重键只管「同一处写入被两条通道各看一次」，不能拿来合并同一步内的多次编辑。
    //
    // intent 的语义是「一次调用一次」：宿主 edit 工具在同一个 step 里改同一个文件
    // 四次，就是四次反复修改，A 的输入必须是 4。L1 的语义是「一步之内字节变了一次」：
    // 它只能看见最终状态，看不见中间那三次，所以它必须让位给已经记过账的 intent
    // ——否则同一处写入会被算两次，C 的阈值 4 被折算成 2。
    //
    // 这两件事共用同一个键，但**让位方向只有一个**。写成「source==='watch' 才登记、
    // 否则跳过」会把 intent 自己挡在门外（streakEdits 每路径每步最多 +1，
    // repeatEditThreshold=4 于是实际要求 4 个不同 step，A 在 0.4.x 上完全失效）。
    const alreadySeen = s.writeSeen.has(key)
    if (alreadySeen && source === 'watch') return false
    s.writeSeen.add(key)
    // 只有 intent 通道需要这个集合：gap diff 用它区分「上个 turn 已经计过的写入」。
    // L1 记的路径本来就只在 gap 之后才被看见，不需要再排除自己。
    if (source === 'intent' && s.intentPaths !== void 0) s.intentPaths.add(abs)
    s.edits.set(abs, (s.edits.get(abs) ?? 0) + 1)
    s.streakEdits.set(abs, (s.streakEdits.get(abs) ?? 0) + 1)
    s.writeSeq += 1
    appendWritePathLog(s, abs)
    if (source === 'watch') s.watchWrites += 1
    // 上膛之后又动手了 —— C 的开口条件就是这一下。
    if (s.measureArmed) s.wroteWhileArmed = true
    // 又开始改了 → 交付态解除，闸门重新武装。
    s.done = false
    // 「上一条动作」也要算上写入本身：写入走的是 fs/*-intent，
    // 不一定有对应的 tool/call（直接写文件、别的插件代写都会这样）。
    // 不记这一步的话，注入行的 before= 会空成 '-'，面板就没法说「从改转到了测」。
    s.lastAction = { name: 'write', cls: 'edit' }
    // 盲改计数：写入本身就把这个数往上推，与步号无关 —— 读多少次都不会稀释它，
    // 只有测量结果（createMeasureSettler）能清零。
    s.blindWrites += 1
    return true
  }

  /**
   * 三条 intent 共用的外壳：先放行、再记账，记账失败只落日志不冒泡。
   *
   * 这里过去是空的 `catch {}`：这段里任何一环抛错（stateFor 建状态、
   * excludePaths 正则、Map 操作、宿主给的 target 形状不对），写入计数、streakEdits、
   * writeSeq 就一起静默丢失，而闸门看起来一切正常 —— 只是永远不开口。
   * A 信号的输入**只**来自这些 handler，所以一次静默失败等于整条 A 通道断掉，
   * 且没有任何外部症状可查。落一行 intent-failed 让面板/事后验收能看见，
   * warn 只报一次（每次写都报会刷屏）。
   */
  const guardIntent = async (event, target, actor, next) => {
    const intent = await next()
    try {
      recordMutation(target, actor)
    } catch (error) {
      void record(
        `intent-failed event=${event} target=${String(target)} error=${error?.code ?? error?.message ?? error}`
      )
      if (!warnedIntentFailure) {
        warnedIntentFailure = true
        try {
          ctx.logger?.warn?.(
            `better-debug: ${event} 处理失败（${error?.code ?? error?.message ?? error}）；` +
              'A 信号（同一文件连续改）对这些写入不可见，其余信号不受影响。'
          )
        } catch {}
      }
    }
    return intent
  }

  for (const intentEvent of ['fs/write-intent', 'fs/edit-intent', 'fs/delete-intent']) {
    ctx.on(intentEvent, (target, actor, next) => guardIntent(intentEvent, target, actor, next), {
      prepend: true
    })
  }

  // 只依赖 ctx 与 record，抽成模块级工厂才能直接断言日志/消息形状（P1-8）。
  /**
   * 一条信号的「同一件事」指纹。只用于 seen 计数，不参与任何判据。
   *
   * C 用 blindWrites 的水位当现场标识（D14）：同一份「改了几处没测量」的现场重复开口
   * 本来就是这个信号最典型的失败形态，旧版给 C 返回空 key，于是面板上的「本会话第 N 次」
   * 对 C 恒为空 —— 同一现场喊三遍也看不出来。现在按 `C|n` 计数，n 就是当次的 blindWrites。
   * 其余按 detail 里的**现场标识**取：A 是文件基名，B/F 是报错样本前 40 字，
   * P 是轮数无关的常量（同一串补丁链说第二遍就该标第 2 次），O 同理。
   */
  const fingerprintOf = (signal) => {
    if (signal.kind === 'C') return `C|${Number.isFinite(Number(signal.n)) ? Number(signal.n) : 0}`
    const detail = typeof signal.detail === 'string' ? signal.detail : ''
    if (signal.kind === 'A') return `A|${detail}`
    if (signal.kind === 'P') return 'P|chain'
    if (signal.kind === 'O') return 'O|series'
    return `${signal.kind}|${detail.slice(0, 40)}`
  }

  /** 只看不记：这批信号里最「老」的那条会是本会话第几次。 */
  const seenTimes = (sessionId, signals) => {
    const bucket = seen.get(sessionId)
    let times = 1
    for (const signal of signals) {
      const key = fingerprintOf(signal)
      if (key.length === 0 || bucket === void 0) continue
      const count = (bucket.get(key) ?? 0) + 1
      if (count > times) times = count
    }
    return times
  }

  /**
   * 投递成功之后再记账。
   *
   * 顺序不能反：投递失败（deliver 抛错）还先记账，下次就会谎报「第 2 次」。
   */
  const commitSeen = (sessionId, signals) => {
    let bucket = seen.get(sessionId)
    if (bucket === void 0) {
      bucket = new Map()
      seen.set(sessionId, bucket)
    }
    for (const signal of signals) {
      const key = fingerprintOf(signal)
      if (key.length === 0) continue
      bucket.set(key, (bucket.get(key) ?? 0) + 1)
    }
  }

  const deliver = createDeliverer({ ctx, record })

  /**
   * L1：扫描工作区，把「上一步之后字节变了」的路径补记成写入。
   *
   * 归因规则（与 noteWrite 的去重键严格对齐）：
   *   · 差异在 step N 的 pre-step 里被看到 → 写入实际发生在 **N-1** 步内，
   *     所以按 `N-1` 记账。宿主自己的 edit 工具在 step N-1 内触发 intent 时，
   *     `pendingStep` 也是 N-1 → 两边键相同 → 只算一次。
   *   · 该 step 已被 PTC 记账（ptcWriteSteps）→ 整步跳过：PTC 写入位置未知，
   *     已经按「一次」推过 blindWrites，L1 再记就是双计。
   *
   * 失败/降级必须落日志：这次事故最坏的地方不是漏判，而是插件自己也不知道自己瞎了。
   */
  const scanForWrites = async (s, session, step) => {
    if (!cfg.watchWorkspace) return
    if (s.watchDegraded) return
    if (watchStickyDegraded.has(session.id)) return
    const root = session.header?.cwd
    if (typeof root !== 'string' || root.length === 0) {
      s.watchDegraded = true
      markWatchDegraded(session.id)
      void record(`watch-degraded session=${session.id} step=${step} reason=no-cwd`)
      try {
        ctx.logger?.warn?.(
          'better-debug: 会话没有可用的工作区 cwd，无法观测写入，已停止该会话的工作区扫描 —— ' +
            'C/A 仍可依据工具调用形状工作，但文件指纹不再计数。'
        )
      } catch {}
      return
    }
    // 每步只扫一次。**不用时间去抖**：跳过一步会让下一次 diff 横跨两步，
    // 而差异只能归到一个 step 上 —— 与 intent 侧的 `step|path` 键对不齐，
    // 同一处写入就会被算两次（误报方向）。按 step 去重才是精确的。
    const stepKey = step === void 0 ? '?' : step
    if (s.watchAt === stepKey) return
    s.watchAt = stepKey
    let snapshot
    try {
      // 必须用**返回值**：注入 IO 时（cfg.watchIo）本地变量 watchIo 一直是 undefined，
      // 上一版在这里读 watchIo.readdir 直接 TypeError，而异常被 catch 成
      // watch-degraded —— 表面上「插件知道自己瞎了」，实际上每步都在瞎。
      const io = await ensureWatchIo()
      const startedAt = performance.now()
      snapshot = await scanWorkspace(root, {
        exclude: cfg.excludePaths,
        maxFiles: cfg.watchMaxFiles,
        maxDepth: cfg.watchMaxDepth,
        // 预算**在扫描内部**生效（P0-2）。0.4.0 是扫完之后再判 elapsed，于是
        // 「超预算」的代价本身没有上限：20000 文件 ≈ 4 s 的 pre-step 阻塞。
        // 留一点余量给 readdir 之外的收尾，避免刚好卡在边界上。
        deadlineMs: cfg.watchBudgetMs,
        readdir: io.readdir,
        stat: io.stat,
        open: io.open,
        // 上一代指纹必须交给扫描器：跨代的 hash 才能续期、元数据变过/新出现的路径
        // 才能补种。只传 open 不传 previous，就是「每步重新看 Date.now 掷骰子」的旧行为。
        previous: s.watchBase,
        skipPaths: watchInternalPaths
      })
      const elapsed = performance.now() - startedAt
      if (snapshot.aborted) {
        // **丢弃**这份结果。它缺文件，拿它当基线会让下一步的 diff 把没扫到的
        // 全部判成「被删除」—— 一次推高几千次盲改，比不扫更糟。
        // 这是时间性的失败（这一次慢不代表下次也慢），所以保留旧基线、下一步重试。
        //
        // 但**连续**被砍断就是结构性的（0.4.6 修复 D）：0.4.5 在这里直接 return，
        // 连超支连击都不碰，于是「每一步都被预算砍断」这种最严重的失明反而永远
        // 升不到降级。真机日志 131 条 watch-abort、面板只看到 17 步观测 ——
        // 读的人会以为「扫了 17 步，没事」，实际是 148 步里 131 步什么都没看见。
        // 现在的口径与 watch-slow 共用同一个连击计数器：abort 也 +1，
        // 连续 cfg.watchSlowStrikes 次就降级（reason=abort），并说清是哪种失明。
        const strikes = (watchSlowStrikes.get(session.id) ?? 0) + 1
        if (strikes >= cfg.watchSlowStrikes) {
          watchSlowStrikes.delete(session.id)
          s.watchDegraded = true
          markWatchDegraded(session.id)
          void record(
            `watch-degraded session=${session.id} step=${step} reason=abort ` +
              `elapsed=${Math.round(elapsed)}ms budget=${cfg.watchBudgetMs}ms ` +
              `files=${snapshot.entries.size} strikes=${strikes}`
          )
          try {
            ctx.logger?.warn?.(
              `better-debug: 工作区指纹扫描连续 ${strikes} 次被预算砍断（本次 ${Math.round(elapsed)} ms，` +
                `预算 ${cfg.watchBudgetMs} ms，${snapshot.entries.size} 个文件），已停止扫描 —— ` +
                '改文件不再被观测。调大 watchBudgetMs，或把生成物目录加进 excludePaths。'
            )
          } catch {}
          return
        }
        if (watchSlowStrikes.size >= 256) watchSlowStrikes.clear()
        watchSlowStrikes.set(session.id, strikes)
        void record(
          `watch-abort session=${session.id} step=${step} reason=budget ` +
            `elapsed=${Math.round(elapsed)}ms budget=${cfg.watchBudgetMs}ms ` +
            `files=${snapshot.entries.size} strikes=${strikes}/${cfg.watchSlowStrikes}`
        )
        return
      }
      if (elapsed > cfg.watchBudgetMs) {
        // 扫完了、结果完整，只是慢。
        //
        // 0.4.0 在这里直接按会话永久降级 —— 实测那是个错误：真机日志里 41 个文件
        // 的一次扫描花了 303 ms（预算 300，超 3 ms），整个会话的观测面就此关掉，
        // 而稳态成本只有 4–13 ms。超支是**时间性**的（冷启动、刚改完一批文件触发
        // 热哈希、磁盘抖动），拿一次超支断定「结构性超标」，代价是把「插件瞎了」
        // 记成「没事发生」—— 正是 0.4.0 事故的同一个形状。
        //
        // 现在的口径分两段：
        //   · 结果完整 → **照常采用**（它没缺文件，拿去 diff 是安全的），只记
        //     `watch-slow` 让人知道这一步花了多久；
        //   · 连续 watchSlowStrikes 次超支 → 才是结构性超标，降级并停扫。
        // 中间只要有一次按时完成就清零：那是「这次确实只是抖了一下」的证据。
        const strikes = (watchSlowStrikes.get(session.id) ?? 0) + 1
        if (strikes >= cfg.watchSlowStrikes) {
          watchSlowStrikes.delete(session.id)
          s.watchDegraded = true
          markWatchDegraded(session.id)
          void record(
            `watch-degraded session=${session.id} step=${step} reason=slow ` +
              `elapsed=${Math.round(elapsed)}ms budget=${cfg.watchBudgetMs}ms ` +
              `files=${snapshot.entries.size} strikes=${strikes}`
          )
          try {
            ctx.logger?.warn?.(
              `better-debug: 工作区指纹扫描连续 ${strikes} 次超预算（本次 ${Math.round(elapsed)} ms，` +
                `预算 ${cfg.watchBudgetMs} ms，${snapshot.entries.size} 个文件），已停止扫描 —— ` +
                '改文件不再被观测。调大 watchBudgetMs，或把生成物目录加进 excludePaths。'
            )
          } catch {}
          return
        }
        if (watchSlowStrikes.size >= 256) watchSlowStrikes.clear()
        watchSlowStrikes.set(session.id, strikes)
        void record(
          `watch-slow session=${session.id} step=${step} ` +
            `elapsed=${Math.round(elapsed)}ms budget=${cfg.watchBudgetMs}ms ` +
            `files=${snapshot.entries.size} strikes=${strikes}/${cfg.watchSlowStrikes}`
        )
        // 注意这里**不 return**：完整结果继续往下走，照常 diff 与记账。
      } else if (watchSlowStrikes.has(session.id)) {
        // 按时完成 = 上一次超支确实是时间性的，连击清零。
        watchSlowStrikes.delete(session.id)
      }
    } catch (error) {
      s.watchDegraded = true
      void record(
        `watch-degraded session=${session.id} step=${step} reason=scan-failed ` +
          `error=${error?.code ?? error?.message ?? error}`
      )
      try {
        ctx.logger?.warn?.(
          `better-debug: 工作区指纹扫描失败（${error?.code ?? error?.message ?? error}）；` +
            '改文件不再被观测，C/A 只剩工具调用形状这一条输入。'
        )
      } catch {}
      return
    }
    if (snapshot.truncated) {
      // 只降级一次：每步都刷一条日志会把面板和磁盘一起灌满。
      s.watchDegraded = true
      markWatchDegraded(session.id)
      void record(
        `watch-degraded session=${session.id} step=${step} reason=too-large ` +
          `maxFiles=${cfg.watchMaxFiles} maxDepth=${cfg.watchMaxDepth}`
      )
      return
    }
    const prev = s.watchBase
    const prevTurn = s.watchBaseTurn
    const prevStep = s.watchBaseStep
    s.watchBase = snapshot.entries
    s.watchBaseTurn = s.turn
    s.watchBaseStep = Number.isFinite(Number(step)) ? Number(step) : void 0
    if (prev === void 0) {
      // 没有基线（首次扫描，或降级后恢复）→ 这一步只建基线，没有 diff。
      // 顺手把跨轮留下的 `watchGapPaths` 丢掉：它对应的是上一轮的 intent 记账，
      // 而那一轮的字节变化已经无从比较了 —— 留着会让未来某个间隙误跳过路径。
      s.watchGapPaths = void 0
      return
    }
    // `changed` = 内容/大小/mtime 变了的；`removed` = 这一步消失的。
    //
    // 两者**分开对待**：删除不进 `blindWrites`。C 的语义是「你写了一堆没验证过的
    // 新内容」，而删文件不是新内容 —— 它经常正是 AGENTS.md C2 要求的收尾清场
    // （0.4.3 真机误报：`rm -f .probe_body*.py …` 删 5 个临时文件 → blind=5 → 开口）。
    // 删除仍然要落一行 `watch-removed` 并解除交付态：静默丢弃会让「删了却没人知道」
    // 和「插件根本没看见」无法区分，那是我们最不能接受的失败方式。
    const diff = diffWorkspace(prev, snapshot.entries)
    let changed = diff.changed
    const removedPaths = diff.removed
    // **turn 间隙**：基线是上一轮建的，这次 diff 覆盖「上轮最后一步 → 本轮第一步」。
    //
    // 这个窗口里混着两类写入，必须分开对待：
    //   · 上轮经 fs/*-intent 记过账的 —— 那次记账发生在上轮，与这个窗口重叠，
    //     再算一次就是双计（C 的阈值 4 被折算成 2，提前开口）。
    //   · heredoc / `sed -i` / `Set-Content` 这类 intent 看不见的 —— 上轮最后一个
    //     step 之后没有任何 pre-step 能 diff 到它们，**这里是唯一的机会**。
    // 所以不是「整段丢弃」也不是「整段计入」，而是按路径排除已知的那部分。
    if (prevTurn !== void 0 && prevTurn !== s.turn) {
      const already = s.watchGapPaths
      const before = changed.length
      if (already !== void 0) changed = changed.filter((path) => !already.has(path))
      s.watchGapPaths = void 0
      // 上一轮在**基线之后**清过零 → 这个间隙里的字节变化已经被那次测量消费过。
      //
      // 7c2 的现场：turn 1 步 3 里「先写 v3、再跑 npm test」，settler 把 blindWrites
      // 清成 0；turn 结束；turn 2 第一步的 gap diff 又看到 a.js 变了（v1→v3），
      // 于是把它当成本 turn 的盲改重新上膛 —— 一次**早于测量**的写入把清零抵消掉。
      // 同轮那半边由 lastSettleStep 守着（§4），跨轮这半边原先完全敞着。
      //
      // 判据用 `>= prevStep`：清零发生在基线那一刻或之后，间隙里的变化才可能被它
      // 消费。清零早于基线时（`< prevStep`）不能跳 —— 那时基线本身已经拍在清零
      // 之后，间隙里出现的差异必然是「测量之后又改」，那是真盲改。
      //
      // 方向：整段跳过会漏掉「上轮最后一步在测量之后又改了一处」。与同轮那条守卫
      // 同一个取舍 —— 少算一次，C 只会晚一步响；而多算一次会凭空上膛。
      const settledAcrossGap =
        s.lastSettleTurn !== void 0 &&
        s.lastSettleTurn === prevTurn &&
        s.lastSettleStep !== void 0 &&
        (prevStep === void 0 || s.lastSettleStep >= prevStep)
      const afterSettle = settledAcrossGap ? 0 : changed.length
      void record(
        `watch-gap session=${session.id} step=${step} fromTurn=${prevTurn} ` +
          `seen=${before} skipped=${before - changed.length} kept=${afterSettle}` +
          (settledAcrossGap ? ` settled=turn${prevTurn}/step${s.lastSettleStep} consumed=${changed.length}` : '')
      )
      if (settledAcrossGap) return
    }
    // 删除单独处理：只落一行日志，**不**推 blindWrites、**不**解除交付态。
    //
    // 为什么不动 `s.done`：交付之后删掉临时文件（正是 C2 要求的收尾清场）不该让闸门
    // 重新武装 —— 那会把「present → rm 探针」变成一条新的误报路径。
    // 为什么不让删除清零计数：那样 `git checkout .` 就成了洗白盲改的后门。
    // 两件事都不做，只留可观测的一行，让「删了但没人知道」与「插件根本没看见」可区分。
    if (removedPaths.length > 0) {
      const counted = removedPaths.filter((path) => !cfg.excludePaths.test(path))
      void record(
        `watch-removed session=${session.id} step=${step} removed=${counted.length} ` +
          `paths=${removedPaths.length} source=fs-fingerprint`
      )
    }
    if (changed.length === 0) return
    const atStep = Number.isFinite(Number(step)) ? Math.max(0, Number(step) - 1) : void 0
    if (atStep !== void 0 && s.ptcWriteSteps.has(atStep)) {
      // PTC 已经为这一步记过一次（位置未知），这里不重复。
      return
    }
    // 这次差异发生在**测量清零之前**的那个 step 里 → 它已经被那次测量消费掉了。
    //
    // 不做这一步判断，会踩到最要命的那条：同一步里「先写、后跑测试」，
    // settler 已经把 blindWrites 清成 0，L1 在下一步的 diff 里又把同一处写入补回来
    // —— 测量后的计数重置与重新上膛全部失效，C 的起跑线永远不是 0。
    //
    // 只在**同一轮**内比较：跨轮时步号坐标系已换（新 turn 首步 `atStep` 恒为 0），
    // 间隙由上面的 `settledAcrossGap` 分支裁决；`settledAcrossGap=false` 落穿到这里
    // 说明上轮清零早于基线，间隙差异是「测量之后又改」，不许被旧 `lastSettleStep` 吞掉。
    if (
      atStep !== void 0 &&
      s.lastSettleTurn !== void 0 &&
      s.lastSettleTurn === s.turn &&
      s.lastSettleStep !== void 0 &&
      atStep <= s.lastSettleStep
    ) {
      // pre-step 只有步骤边界快照：同一步里「先测量、后写」也会落在这里，与「先写、后测」
      // 字节形状相同，不能安全归属。保留保守丢弃，但把被吞掉的差异数落盘，区分真的没写。
      const suppressed = changed.filter(
        (path) => !cfg.excludePaths.test(path) && !s.writeSeen.has(`${atStep}|${path}`)
      ).length
      if (suppressed > 0) {
        void record(
          `watch-settled session=${session.id} step=${step} at${atStep} ` +
            `suppressed=${suppressed} reason=same-step-boundary`
        )
      }
      return
    }
    let added = 0
    for (const path of changed) {
      if (cfg.excludePaths.test(path)) continue
      if (noteWrite(s, path, atStep, 'watch')) added += 1
    }
    if (added > 0) {
      // `writes` 是这一步的净增（去重后），`total` 是本 turn L1 累计看见的次数 ——
      // 后者让「L1 在工作但全被 intent 去重吃掉」和「L1 根本没跑」可区分。
      void record(
        `watch session=${session.id} step=${step} writes=${added} ` +
          `paths=${changed.length} total=${s.watchWrites} blind=${s.blindWrites} source=fs-fingerprint`
      )
    }
  }

  ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
    const decision = await next()
    try {
      if (decision.kind === 'reject') return decision
      if (signal?.aborted) return decision
      const session = agent?.session
      if (session === null || session === void 0) return decision
      if (!eligible(session)) return decision

      const s = turnState(session, turn)
      // L1：先把「上一步内字节变了」的路径补记成写入，**再**走任何早退。
      //
      // 位置必须在 done / quiet / 幂等闸之前：那几处 return 都会跳过记账，
      // 而 heredoc / sed -i / Set-Content 这类写入恰恰可以发生在 present 之后
      // （「结论 → 其实还差一版」）。记在早退之后等于把交付后的改动全部丢掉。
      await scanForWrites(s, session, step)
      // 写入发生在 step 内部，所以这里把当前 step 记下来给 write-intent 用。
      s.pendingStep = step

      // quiet（用户明确要求「直接改、别搜」）不在这里早退：M 是唯一该保留的信号，见下面 M 块之后。
      // 交付态：present 已成功，且之后没有新的写入 →
      // 本轮没有「下一次尝试」，闸门不该再落（修掉「结论 → 一串工具调用」倒挂）。
      // 留一行 suppress，让「闸门醒着但故意不出声」和「闸门根本没挂上」可区分。
      if (cfg.doneOnPresent && s.done) {
        if (!s.fired.done) {
          s.fired.done = 1
          void record(`suppress session=${session.id} turn=${turn} step=${step} reason=done`)
        }
        return decision
      }

      // M 必须排在**通用幂等闸之前**，但理由与旧版不同（旧版数的是插件自己的投递管道）。
      // 现在的输入是行为轨迹：同一回路连续 k 轮「写入 → 验证 → 仍失败，失败面没缩小」。
      // 这条轨迹每轮都在动 writeSeq / failSeq，通用幂等拦不住它，也确实不该拦：
      // 它就是 M 想说的那个局面本身。M 自己的闸是 fired.M < 1 + metaFiredThisTurn。
      // ── M：元闸门。优先级最高，且**不占** maxInjectsPerTurn 普通预算。
      //
      // 为什么单独一条：A/B/C/F/O/P 说的都是「你又做了同一件事」，M 说的是
      // 「同一个失败你已经改了 k 轮、失败面原样没动」——后者是元层面的，再叠一句
      // 战术观察只会让消息更长、更不像人话。所以 M 独立成条、每 turn 至多一次。
      //
      // 为什么不再用 futile：真机日志里 29 条 futile 有 15 条来自同一个越堆越长的会话，
      // 它量的是「提醒发出去后模型没转向」，而不变量（失败集合有没有缩小）根本没进判据，
      // 于是插件自己的噪音也被算成「模型卡住了」。
      // 语义观测：本轮离散三态只算一次（同步读缓存，不 await）；缓存未命中为 unknown。
      const semTrack = semanticBridge !== null
        ? semanticBridge.trackFor(Array.isArray(s.semSnippets) ? s.semSnippets : [])
        : null
      if (cfg.metaGate !== 'off' && s.fired.M < 1 && !s.metaFiredThisTurn) {
        let worst
        for (const series of s.measureSeries.values()) {
          const rounds = Number(series.mRounds) || 0
          if (rounds < cfg.metaNoProgressRounds) continue
          const targets = Array.isArray(series.mTargets) ? series.mTargets : []
          const sample = typeof series.mSample === 'string' ? series.mSample : ''
          const mark = `${rounds}|${targets.join(',')}|${sample}`
          // 同一局面已经真正投递过 M（跨 turn 也算）：mark 没变就不再开口。
          if (mark === s.lastMetaFiredMark) continue
          if (worst === void 0 || rounds > worst.rounds) worst = { rounds, series, targets, sample, mark }
        }
        if (worst !== void 0) {
          const { targets, sample, mark } = worst
          // shadow：算到达点、记日志、不注入。判据换过一次血，必须先看真机到达点
          // （哪条回路、几轮、什么错）再开闸；同一局面重复记没有信息量，按 mark 去重。
          //
          // **不 return**：shadow 说的只是「M 这一条不注入」，A/B/C/F/O/P 该开口照开。
          // 曾经在这里 `return decision`，等于让一个还没上线的信号把整层都静音了
          // （实测 P 的四条用例同时变成 injections=0）。
          let shadow = cfg.metaGate === 'shadow'
          if (shadow) {
            if (s.lastMetaShadow !== mark) {
              s.lastMetaShadow = mark
              void record(
                `meta-shadow session=${session.id} turn=${turn} step=${step} rounds=${worst.rounds} ` +
                  `targets=${targets.join(',')} sample=${sample}`
              )
            }
          } else if ((await trialArmOf(session, turn, step, s, 'M')) === 'shadow') {
            shadow = true
          }
          // 语义只读观测（2026-12-26 定稿）：M 是否注入只由机械判据决定，encoder 不挂起或静默 M。
          // 依据：目前尚没有在「M 候选到达点」上标定过的语义精度证据（此前 139 条标签抽自广义 inFail 语境而非 M 候选点），
          // 保守起见不让未标定模型否决机械 M；semTrack 仅用于 meta-shadow-v2 的 sem= 观测字段。
          if (!shadow) {
            const text = metaMessageText(
              { rounds: worst.rounds, targets, sample },
              { selfReport: cfg.selfReport === true }
            )
            const inj = createHash('sha256')
              .update(`${session.id}|${turn}|${step}|M|${s.injectionsThisTurn}`)
              .digest('hex')
              .slice(0, 8)
            const next = await deliver(session, {
              turn,
              step,
              decision,
              s,
              text,
              tag: 'M',
              inj,
              extra: `rounds=${worst.rounds} targets=${targets.join(',')}`
            })
            // 状态只记真正发生过的事：deliver 抛错时 M 没到达模型，不能提前扣掉唯一额度。
            markDelivered(s, [{ kind: 'M' }])
            s.metaFiredThisTurn = true
            s.lastMetaFiredMark = mark
            s.lastFireMark = { writeSeq: s.writeSeq, errorSeq: s.errorSeq, failSeq: s.failSeq }
            return next
          }
        }
      }

      // quiet：用户说了「直接改 / 别搜 / 先试试改」，A/B/C/F/O/P 全部静音 —— 那是用户的
      // 明确意图，再提醒「你没测量」只是复述他的决定。但 M 必须保留（D15）：M 说的是
      // 「同一个做法已经失败 N 次，考虑换个方法」，而 quiet 恰恰是最容易一路走到黑的状态。
      // P-M2：meta-shadow-v2 并行观测落盘。独立现役 M 的额度（fired.M）与 quiet 早退：
      // 它只是 shadow 观测，不注入、不改闸门，也不污染面板指标（panel.js 显式跳过）。
      if (cfg.metaShadowV2 && s.mShadowV2 instanceof Map) {
        for (const st of s.mShadowV2.values()) {
          if (st.exitRounds < cfg.metaNoProgressRounds && st.localRounds < cfg.metaNoProgressRounds && st.setRounds < cfg.metaNoProgressRounds) continue
          // 去重键包含语义三态（仅开关开启时非空）：否则机械轮数未变时 sem 从 stay→shift 的转移会被 lastMark 吞掉，
          // 日志里只留下首次到达时的缓存态，造成观测采样偏差。semanticEnabled=false 时键与旧版逐字节一致。
          const mark = `${st.exitRounds}|${st.localRounds}|${st.setRounds}` + (semTrack !== null ? `|${semTrack.state}` : '')
          if (st.lastMark === mark) continue
          st.lastMark = mark
          void record(
            `meta-shadow-v2 session=${session.id} turn=${turn} step=${step} ` +
              `target=${JSON.stringify(st.target)} scope=${JSON.stringify(st.scope)} ` +
              `exitRounds=${st.exitRounds} localRounds=${st.localRounds} setRounds=${st.setRounds} ` +
              `sample=${JSON.stringify(st.sample || '')}` +
              (semTrack !== null ? ` sem=${semTrack.state}` : '')
          )
        }
      }

      // 所以早退点放在 M 之后、通用幂等闸之前：quiet 时不上膛、不发普通信号。
      if (s.quiet) return decision

      // 上一次提醒之后既没多写一次、也没多吃一个错 —— 再说一遍只是噪音。
      // 模型需要的是「新事实」，不是「更严厉的同一句话」。
      if (
        s.lastFireMark !== void 0 &&
        s.lastFireMark.writeSeq === s.writeSeq &&
        s.lastFireMark.errorSeq === s.errorSeq &&
        (s.lastFireMark.failSeq ?? -1) === s.failSeq
      ) {
        return decision
      }

      // C 的上膛：盲改累计到 N 次还没测量，**只上膛不开口**。阅读和思考不该被打断，
      // 只有「上膛之后又动手」才说明它要带着没有回路的状态继续改。
      if (!s.measureArmed && s.blindWrites >= cfg.noVerifyWrites) {
        s.measureArmed = true
        void record(`arm session=${session.id} turn=${turn} step=${step} writes=${s.blindWrites}`)
      }

      if (s.injectionsThisTurn >= cfg.maxInjectsPerTurn) return decision

      const signals = []

      // A/C：同一笔账 —— 「自上次测量以来改了 N 处、中间没有验证」，两种措辞面。
      //
      // 集中（A）：单一路径改到 repeatEditThreshold，模型在一个点上打转；
      // 铺开（C）：总量到 noVerifyWrites 且摊在 ≥2 个文件上，一次改一片没回头看。
      // 两者共用 fired.AC 一个额度：同一批改动只该被说一次，换句话术不该再说一遍。
      // 集中优先 —— 它更具体（点了文件名），而铺开那句只是总量。
      //
      // 每次 pre-step 都判定：turn 以写入收尾时（末班车）照样开口 —— 宁可晚说一句，
      // 也不静音。批次边界（「改完再判」）曾实现成硬闸，代价是末班车整批失明，已撤。
      if (s.fired.AC < 1) {
        let worstPath
        let worst = 0
        for (const [path, count] of s.streakEdits) {
          if (count > worst) {
            worst = count
            worstPath = path
          }
        }
        if (worst >= cfg.repeatEditThreshold) {
          const base = worstPath.split(/[/\\]+/).pop() ?? worstPath
          signals.push({ kind: 'A', n: worst, detail: `（${base}）` })
        } else if (s.blindWrites >= cfg.noVerifyWrites && (s.edits.size >= 2 || s.ptcWrites > 0)) {
          // PTC 写入的身份是 `ptc:<callId>`，不是真实路径：它既不进 streakEdits 也不进
          // edits，于是「只在 run_code 里写文件」的现场 `edits.size` 恒为 0。空路径不等于
          // 「只改了一个文件」—— 把它算作「没铺开」，整条 PTC 通道就会在合并后的铺开
          // 判据下永久失明（0.3.5 修过的那个盲区换一种形式回来）。有 PTC 写入时按铺开
          // 处理：数量是真的，只是位置不可知。
          const m = s.partialMeasureCount ?? 0
          signals.push(m > 0 ? { kind: 'C', n: s.blindWrites, m, variant: 'partial' } : { kind: 'C', n: s.blindWrites })
        }
      }

      // B：同一个 error episode（工具 + 目标 + 指纹）重复，且这个 episode 之后没搜过。
      //
      // 两份来源：
      //   · s.errors     —— isError:true 的工具错误；
      //   · s.failEpisodes —— isError:false 的**测量失败**（`npm test` 返回 1）。
      // 后者过去无人接管：P 的 unchanged 分支清零后，同一个失败重复八轮都没有提醒（深审缺陷 1）。
      //
      // 两边的「搜索免疫」都按**搜索之后的净次数**算，不按 firstClock 一刀切：
      // 一次搜索就给整个 episode 终生免责，等于把「做过一次外部检索」当成「这个问题
      // 已经解决了」；而实际上搜索之后又撞了六次，恰恰说明事实没解决问题（深审缺陷 4）。
      if (s.fired.B < 1) {
        let worst
        let worstCount = 0
        for (const entry of s.errors.values()) {
          const effective = entry.count - (entry.searchBaseline ?? 0)
          if (effective < cfg.repeatErrorThreshold) continue
          if (effective > worstCount) {
            worstCount = effective
            worst = entry
          }
        }
        // 候选独立于 P / F 评估，不在这里提前让位。
        //
        // 这里过去是 `if (s.repairChain >= 1) break` —— 补丁链一到 1 就整层跳过
        // failEpisodes，而 P 要 3 才开口。于是第 2 轮这条「同一个失败又来了」
        // 既不算 B（被 break 掉）也不发 P（没到阈值），**整个窗口完全静默**：
        // 把 patchChainThreshold 抬到 10 让 P 永不开口，四轮「失败→改→仍失败」
        // 一条注入都没有。最该提醒的两轮被两边的门槛夹成了真空。
        //
        // 现在只要够阈值就生成 B 候选；P 或 F 同 step 真正胜出时由仲裁让 B 让位，
        // 被压不扣 fired.B。链上的第 2 轮照常由 B 开口，到第 3 轮交给 P。
        // 注意 P/F 即使存在也不在这里跳过 failEpisodes：fired.B 仍为 0 时，
        // 它们让位之后的下一步（有新事实）还要让 B 能重新成为候选。
        for (const episode of s.failEpisodes.values()) {
          const effective = episode.count - (episode.searchBaseline ?? 0)
          if (effective < cfg.repeatErrorThreshold) continue
          if (effective > worstCount) {
            worstCount = effective
            worst = episode
          }
        }
        if (worst !== void 0) {
          signals.push({ kind: 'B', n: worstCount, detail: `报错：${worst.sample}` })
        }
      }

      // C 的候选已并入上面的 A/C 块（同一个额度、同一笔账，只换措辞面）。
      //
      // 旧版这里还要再看 measureArmed && wroteWhileArmed（两段式）：先攒够 blindWrites
      // 上膛，然后必须**再写一次**才开口。真机上 183 个上膛 turn 里有 68 个最终没开口，
      // 其中 60 个整 turn 一条注入都没有 —— 第二次写入根本没发生（模型上膛后就去跑
      // 命令、或者直接收工）。开口组的强证据转向率 10.4%，未开口组只有 2.9%：
      // C 有效，漏的是开口时机而不是判据太松。measureArmed / wroteWhileArmed 两个
      // 字段保留（面板与日志仍读它们），只是不再是 C 的门槛。

      // F：同一个目标上错误在变种（不同指纹 ≥ familyMinFingerprints，总次数 ≥ repeatFamilyThreshold）。
      // 与 B 同时命中是可能的：B 说「这一个错重复了」，F 说「这里已经换了几种错」。
      // 两者一起出现时信息不重复，但会让消息变长——所以 F 候选胜出时压掉 B（见仲裁）。
      let familyHit
      if (s.fired.F < 1) {
        for (const family of s.errorFamilies.values()) {
          if (family.fingerprints.size < cfg.familyMinFingerprints) continue
          if (family.count < cfg.repeatFamilyThreshold) continue
          // 跨 turn 旧账不重播：已经送达过的指纹规模不再开口，除非族里真的长出了新指纹。
          if (family.fingerprints.size <= (family.reportedFingerprints ?? 0)) continue
          // 搜索免疫按「最近一次出现**新**指纹」算，不是按族首次出现。
          // 用 firstClock 的话一次搜索就把这一族终生免责（0.3.0 的缺陷）：
          // 搜到外部事实之后照样可能继续换错，那才更该说。
          if (s.lastSearchClock > (family.lastNewClock ?? family.firstClock)) continue
          if (familyHit === void 0 || family.count > familyHit.count) familyHit = family
        }
      }

      // O：同一组验证在 ok/fail 之间翻转，且每次翻转之间都有写入。
      // 逐条回路看：换命令（换失败用例）是进展，不是来回推。
      // 静音也逐条回路记（series.announced），不用全局 s.fired.O —— 全局那份会被
      // 别的回路首次 ok 误解除，同一局面连说两遍。
      let oscillated = 0
      let oscillatedSeries = null
      for (const series of s.measureSeries.values()) {
        if (series.announced === true) continue
        if (series.flips >= cfg.oscillationThreshold && series.flips > oscillated) {
          oscillated = series.flips
          oscillatedSeries = series
        }
      }

      // P：连续「验证失败 → 写入 → 仍失败」。
      // 除了本 turn 未报过（fired.P），还要求链高超过了上次实际送达的基线，
      // 否则 fired 随 turn 重置后，一次普通写入（无新测试）就会把旧链再说一遍。
      let chain = 0
      if (
        s.fired.P < 1 &&
        s.repairChain >= cfg.patchChainThreshold &&
        s.repairChain > (s.reportedRepairChain ?? 0)
      ) chain = s.repairChain

      // 候选只追加，不在这里压人、不写 fired：P 与 F 都够阈值就都交给仲裁。
      // 同时命中时 P 胜出，F 只是本 step 让位，下一步有新事实可以再开口。
      if (familyHit !== void 0) {
        // detail 按规格带 target 与最近一条 sample。target 即使看起来在 sample 里出现过
        // 也照写：sample 是截断过的一行，模型未必看得出那是同一个现场。
        const where =
          familyHit.target !== void 0 && familyHit.target.length > 0 ? `目标：${familyHit.target} ` : ''
        signals.push({
          kind: 'F',
          n: familyHit.fingerprints.size,
          m: familyHit.count,
          detail: `${where}报错：${familyHit.sample}`,
          family: familyHit
        })
      }
      if (chain > 0) signals.push({ kind: 'P', n: chain })
      // O 的候选带活引用；series.announced 只在真正送达后由 markDelivered 写。
      if (oscillated > 0) signals.push({ kind: 'O', n: oscillated, series: oscillatedSeries })

      const { signals: deliverable, deferred } = arbitrateSignals(signals)
      if (deliverable.length === 0) return decision

      // 先把「要发什么」算完，再投递，**投递成功之后**才落状态。
      //
      // 旧版顺序相反：先 `injectionsThisTurn += 1` / 写 `lastFireMark` / 累加 fired，
      // 再 await deliver。deliver 一旦抛错（当前实现里它自己吞掉了日志异常，所以今天
      // 不会抛 —— 但这条路径上任何一步将来变成可抛都会踩到），catch 只 return decision：
      // 预算被白吃一格，`lastFireMark` 又让幂等闸认定「这一步已经说过了」，于是这条
      // 从没到达模型的提醒把后续同样的局面全部静音。状态只能记录真正发生过的事。
      const seq = s.injectionsThisTurn + 1
      const times = seenTimes(session.id, deliverable)
      const text = messageText(deliverable, times, { selfReport: cfg.selfReport === true })
      const tag = deliverable.map((signal) => signal.kind).join('+')
      // 随机化在候选已确定、即将投递时进行；影子臂不扣额度、不写 pending、不调用 deliver。
      if ((await trialArmOf(session, turn, step, s, tag)) === 'shadow') return decision
      const inj = createHash('sha256')
        .update(`${session.id}|${turn}|${step}|${tag}|${seq}`)
        .digest('hex')
        .slice(0, 8)
      const next = await deliver(session, { turn, step, decision, s, text, tag, inj, extra: '' })

      // 只给真正送达的信号记账；O 记在候选携带的 series 上，不设 fired.O（D10）。
      // 被压的候选根本不加 fired、不排队：下一步有新事实会重新独立评估。
      // 对同一现场让位的信号（例如 P 压 F、F 压 B）留一条 defer 日志，只作观测，不改额度。
      markDelivered(s, deliverable)
      for (const item of deferred) {
        void record(
          `defer session=${session.id} turn=${turn} step=${step} signal=${item.signal.kind} by=${item.by} reason=${item.reason}`
        )
      }
      s.wroteWhileArmed = false
      s.injectionsThisTurn = seq
      s.lastFireMark = { writeSeq: s.writeSeq, errorSeq: s.errorSeq, failSeq: s.failSeq }
      commitSeen(session.id, deliverable)
      return next
    } catch (error) {
      try {
        ctx.logger?.warn?.(`dsh-better-debug: pre-step error: ${error?.message ?? error}`)
      } catch {}
      return decision
    }
  }, { prepend: true })
}

export default { name, inject, apply }
