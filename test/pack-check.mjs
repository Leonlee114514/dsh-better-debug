// pack-check 发布契约自检的端到端测试：
// 把真实脚本拷进临时目录，配一份受控 package.json，用子进程跑真实退出码与 stderr。
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const results = []
function check(label, pass, detail) {
  results.push({ label, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail ? '  — ' + detail : ''}`)
}

const dir = mkdtempSync(join(tmpdir(), 'better-debug-pack-check-'))
try {
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  mkdirSync(join(dir, 'test'), { recursive: true })
  mkdirSync(join(dir, 'assets', 'stuck-gate'), { recursive: true })
  mkdirSync(join(dir, 'web'), { recursive: true })
  cpSync(join(process.cwd(), 'scripts', 'pack-check.mjs'), join(dir, 'scripts', 'pack-check.mjs'))
  writeFileSync(join(dir, 'test', 'sim.mjs'), '// ok\n')
  writeFileSync(join(dir, 'bundle.patch'), 'patch\n')
  writeFileSync(join(dir, 'client.js'), 'export {}\n')
  writeFileSync(join(dir, 'assets', 'stuck-gate', 'SKILL.md'), '# skill\n')
  writeFileSync(join(dir, 'web', 'index.html'), '<html></html>\n')

  const basePkg = () => ({
    name: 'fixture',
    version: '1.0.0',
    dsh: { bundle: { patch: './bundle.patch' } },
    exports: { './client': './client.js' },
    files: ['test', 'assets', 'web', 'bundle.patch', 'client.js'],
    scripts: { test: 'node test/sim.mjs' }
  })
  const run = (scripts) => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...basePkg(), scripts }, null, 2))
    return spawnSync(process.execPath, [join(dir, 'scripts', 'pack-check.mjs')], { encoding: 'utf8' })
  }

  const okRun = run({ test: 'node test/sim.mjs' })
  check('pack-check: 合法脚本路径通过（退出码 0）', okRun.status === 0, `status=${okRun.status} err=${okRun.stderr}`)

  const typoRun = run({ test: 'node test/sim.mjs && node test/smi.mjs' })
  check(
    'pack-check: scripts 引用不存在的文件路径时必须报错（不得静默跳过）',
    typoRun.status !== 0 && `${typoRun.stderr}${typoRun.stdout}`.includes('test/smi.mjs'),
    `status=${typoRun.status} out=${(typoRun.stderr || typoRun.stdout).trim().slice(0, 160)}`
  )

  // 保守边界：包名子路径（如 ts-node/register）含 '/' 但不是仓库文件，不要求本地存在。
  const pkgSubpathRun = run({ test: 'node --import ts-node/register test/sim.mjs' })
  check(
    'pack-check: 包加载器子路径（非 ./ 相对路径、非脚本扩展名）不误判为缺失文件',
    pkgSubpathRun.status === 0,
    `status=${pkgSubpathRun.status} err=${pkgSubpathRun.stderr.slice(0, 160)}`
  )
} finally {
  rmSync(dir, { recursive: true, force: true })
}

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) process.exit(1)
