# dsh-better-debug

面向编码 Agent 的**卡住检测**插件（DeepSeek Harness / Cordis）。它订阅 agent 事件流，只用可复现的行为证据判断是否在无效迭代，并在下一次模型请求前追加一条观察与恢复建议。

![观测面板](https://raw.githubusercontent.com/Leonlee114514/dsh-better-debug/HEAD/docs/screenshot-overview.png)

- **不调 LLM**：判据是事件计数、路径匹配和字符串归一化。
- **不改 agent loop**：只追加一条用户消息，不拒绝、不拦截工具调用。
- **不拿模型自述当证据**：信号只读工具事件与写入变化；可选的 8-gram「引用」读数只进面板，不参与判据，也不外传数据。
- **观察，不是诊断**：提醒给出可数的事实、至多两条恢复动作和一个恢复条件；宁可漏报，不误打断正常迭代。

## 安装

需要 Node.js ≥ 20 与支持 bundle 的 DSH。

**兼容范围**：主测宿主 **DSH 0.4.0-rc.2**（0.4.0 系列）；`engines.dsh` 声明 `>=0.2.1-rc.5 <0.5.0`，0.5.0 起的宿主需重新验证后再放宽上界。

**桌面应用**：设置 → 内置插件 → 发现，搜索 `dsh-better-debug` 安装，重启应用。`desktop` profile 由 Electron 独占，命令行不能安装。

**其他 profile**（web / headless 等）：

```bash
dsh plugin --profile web add dsh-better-debug
# 本地构建验证可先 npm pack，再安装生成的 .tgz
npm run verify && npm pack
dsh plugin --profile web add ./dsh-better-debug-*.tgz
```

装完重启 DSH。包内已有 `cordis.patch.yml`，不要再手动挂同一个 id，否则提醒和日志会翻倍。加载成功时日志必有一行 `apply …`；没有它说明插件没有运行。

## 它会观察什么

| 层 | 信号 | 观察到的行为 | 默认 |
| --- | --- | --- | --- |
| 战术 | **A** 连续盲改（集中） | 同一处反复修改，中间没有有效验证 | 4 次 |
| 战术 | **B** 重复报错 | 同一工具、目标、错误指纹的失败 episode 重复出现 | 第 2 次 |
| 战术 | **C** 改完没验证（铺开） | 自上次测量后累计 N 处未验证写入，摊在多个文件上 | 4 处 |
| 方案 | **F** 错误族 · 实验性 | 同一目标上不断换出新错误，指纹多样且总次数够高 | 3 种 / 共 4 次 |
| 方案 | **O** 验证振荡 · 实验性 | 同一失败条目在成功之后复发，翻转之间有写入 | 第 3 次翻转 |
| 方案 | **P** 补丁链 · 实验性 | 连续「失败 → 改 → 仍失败」，且失败面没有收缩 | 连续 3 轮 |
| 元 | **M** 撞在同一层 | 同一条测量回路上连续「改 → 验证仍失败、失败面没缩小」 | 连续 3 轮 |

A 与 C 是同一个检测器的两个措辞面（**集中** / **铺开**），共用一份额度：同一批改动只提醒一次，两者同时够条件时只说集中那句（它会点文件名）。只有一次成功验证或一次搜索才重新武装。

普通提醒共享每轮预算（默认 3 条）；同一局面不重复提醒。M 看的是行为轨迹本身（同一回路连续 k 轮没有进展），不占普通预算、每轮至多一次。M 默认只记到达点（`metaGate: 'shadow'`），要真注入得显式改成 `'inject'`。F / O / P 是实验性信号，真实命中率有限，可按配置调高阈值或关闭。

## 怎样才算「验证过」

成功退出码不自动等于验证通过。插件分开记录两轴：`obtains`（取得了新事实）与 `verifies`（是否能证明改动正确）；只有全量、未遮蔽、可信的成功验证才算高置信绿。

- **默认白名单按 argv 语义判断**：`npm test`、`pytest -q`、`go test ./...`、`eslint .`、`tsc --noEmit` 等**显式全量**命令可信；只跑子集、带过滤或显式路径只记 `obtains`（medium）。
- 无法确认语义的未知选项按 `obtains`（medium）保守处理，不猜。只打印 `--help` / `--version` 的命令不算测量。
- `--fix`、`--watch`、更新快照等写模式先一票否决。管道、`|| true`、分号后的兜底等可能遮蔽退出码的写法降级。
- 探针脚本（`node probe.mjs`、`python _probe.py`）与 Python stdin 脚本只记 `obtains`（medium），不当作验证通过；`run_code` 根调用恒不算测量，真正的 PTC 子调用逐个按自己的工具名与参数判定。
- 自定义 `measureCommands` 保留显式正则的兼容路径。完整规则、正反例与残余边界见 [CHANGELOG.md](./CHANGELOG.md)。

写入侧靠工作区字节指纹观测：不管宿主编辑、shell 重定向还是脚本批量写，字节变了就算一次写入；内容指纹跨扫描保留，已跟踪文件在冷却后发生同长度、同 mtime 改写仍能识别。

## 配置

在 profile 的 `cordis.patch.yml` 里给 `better-debug` 加 `config:`；未写的键用默认值，数值越界会被钳制，非法正则回退默认并告警。`enabled: false` 关闭全部监听。

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 总开关 |
| `repeatEditThreshold` | `4` | A：同一处连续盲改到几次提醒（2–20） |
| `repeatErrorThreshold` | `2` | B：同一 episode 的失败次数（2–20） |
| `noVerifyWrites` | `4` | A/C 铺开面：自上次测量以来未验证写入几处后提醒（1–20） |
| `repeatFamilyThreshold` / `familyMinFingerprints` | `4` / `3` | F：总次数 / 不同指纹数 |
| `oscillationThreshold` | `3` | O：翻转几次提醒（2–10） |
| `patchChainThreshold` | `3` | P：连续几轮失败未收缩（2–10） |
| `metaNoProgressRounds` / `metaGate` | `3` / `shadow` | M：连续几轮无进展后开口 / `off`·`shadow`·`inject` 三档 |
| `maxInjectsPerTurn` | `3` | 每轮普通提醒预算（1–10，M 不受限） |
| `changedWindow` | `6` | 提醒后观察转向的步数窗口（1–30） |
| `decayEditsOnVerify` / `doneOnPresent` | `true` / `true` | 验证后清盲改 / `present` 后休眠 |
| `measureCommands` / `measureIntent` / `measureScripts` | `""` | 覆盖测量命令 / 意图 / 探针脚本词干正则 |
| `excludePaths` | `""` | 追加不计入盲改的路径正则（与内置默认取并集） |
| `watchWorkspace` | `true` | 开启工作区指纹观测 |
| `watchMaxFiles` / `watchMaxDepth` | `20000` / `12` | 扫描文件数与递归深度上限 |
| `watchBudgetMs` / `watchSlowStrikes` | `800` / `3` | 单次扫描预算 / 连续超支几次后降级 |
| `logFile` | `$DSH_HOME/logs/better-debug.log` | `""` 或 `false` 关闭落盘；支持 `~/`；默认通常位于 `~/.dsh/logs/` |
| `logMaxBytes` / `logKeep` | `2097152` / `2` | 单文件上限 / 保留的历史副本数 |
| `panel` | `true` | 只读面板路由 |
| `trialShadowPercent` / `trialSalt` | `0` / 内置 | 可选的探索性对照分桶；默认关闭，**不是因果试验** |

`trialShadowPercent > 0` 会在会话首次到达候选投递点时按哈希整段分到 treatment 或 shadow。它只产出描述性对照报告，不能证明提醒有效；指标与局限见 [docs/randomized-trial.md](./docs/randomized-trial.md)。

## 日志与面板

- 日志是事后验收入口：除 `apply` 外，典型行型有 `inject`、`measure`、`change`、`outcome`、`watch-degraded`、`self` 等，可直接 grep。
- 面板在 **设置 → better-debug**，只读、5 秒刷新；唯一的写操作是「重置计数」，它只追加一行 `reset`，不删历史。
- 「引用」只是与注入原文的文本重合读数；「提示后首动作」「转向率」也只描述行为，不能证明因果。
- 离线查看探索性对照：`npm run trial-report -- [日志路径] [--horizon N] [--json]`。

## 可选本地语义增强扩展（默认关闭）

主包默认形态保持纯机械判据、零模型依赖、不调任何外部 LLM。另有独立的可选扩展包 `dsh-better-debug-semantic`（仓库内 `packages/semantic/`，**不在主包默认安装范围内**），在本机用 WASM 句向量模型（`threads=1` worker，本地推理、零 API 费用、文本不外发）做方向判断与引用对照。

**只有一个全局开关 `semanticEnabled`（布尔，默认 `false`）**，开关的唯一区别就是「用不用 encoder 模型」：

- `false`（默认）：完全不加载模型、不启动推理 worker、不占模型内存（实测约 340–445 MB RSS），不读 `reasoning` 进判据，纯机械路径。
- `true`：后台 worker 加载 encoder 模型做**只读语义观测**（**不改变任何闸门是否注入**）：
  - M 方向三态：把当前打算句（整句切分、不硬切半句）与紧邻前序最多 3 段的因果滚动参照质心比对得到 `stay` / `shift` / `unknown`，记入 `meta-shadow-v2` 的 `sem=` 字段。**M 开不开口 100% 由机械判据决定，语义不挂起 M**——原因是「`shift` 挂起 M」缺乏在 M 候选到达点上的正面标定证据，且话题句向量判不了「验证回路是否脱离」（详见设计文档附录的真机回放与勘误）。
  - 引用向量对照：在原 `cite` 行旁异步补一行 `cite-sem`（`semQuoted` / `semScore`），注入侧编码纯观察要点行（避开 128-token 截断与模板稀释），`quoteThreshold=0.40` 仅作只读对照。面板忽略 `meta-shadow-v2` / `cite-sem` 附加行、不改 `citation` 口径。

**安装与打开方式**：扩展是独立 npm 包 `dsh-better-debug-semantic`，运行：

```bash
npx --yes -p dsh-better-debug-semantic dsh-semantic-install
```

即可把扩展与校验过 SHA-256 的模型装到 `<DSH_HOME>/better-debug-semantic/`（模型下载 ModelScope / hf-mirror 自动切换，也支持 `--from-dir` 离线安装）。装好后有两种打开方式：

1. **面板按钮（默认关，推荐实验用）**：打开 `better-debug` 面板，右上角有「**语义观测：关**」按钮——默认就是关闭状态；点击确认后运行时启动 worker 加载模型，再点关闭立即终止 worker、释放模型内存。按钮只改当前进程运行态、不写配置文件，重载宿主后回到配置文件默认（默认关）。若未装扩展按钮会提示「扩展未安装」，不影响主包任何功能。
2. **配置开关**：设 `semanticEnabled: true` 并重启/重载宿主（非默认安装目录可加 `semanticDir`）；改回 `false` 重载即释放模型内存。

M 本身开不开口仍由原有的 `metaGate`（默认 `shadow`）决定。未安装扩展、超时或崩溃时静默回退纯机械路径（每进程至多落一行 `semantic-unavailable`）。**语义信号永不参与验证清账**（不改 `blindWrites` / `verifies` / 补丁链 / P/O 计数）。完整契约见 [docs/semantic-addon-design.md](./docs/semantic-addon-design.md)。

## 边界

面向编码调试校准，不做任务类型识别；写作、设计等没有可运行验证回路的任务里信号不可靠。白名单是静态启发式，不读 `package.json` 脚本内部、runner 配置或任意 shell 展开。字节指纹只说明「文件变了」，不区分模型编辑、格式化器、`git checkout` 或用户在 IDE 保存。实验性信号仅供参考。未关闭问题与实测限制在 [KNOWN-ISSUES.md](./KNOWN-ISSUES.md)。

## 本地验证

```bash
npm run verify        # 语法、死代码、打包契约、全部单测（含 posix/linux/slow）与探针
npm run test:unit     # sim / trial / execution / watch / panel / client / pack-check / judge-health
node test/trial.mjs   # 可单独运行任一测试文件
npm run panel-audit   # 面板桶之和与比率的自洽性检查
```

自带 `assets/stuck-gate/SKILL.md` 提供提示词层的五步法（建回路、搜索、最小化、可证伪假设、换层）；可用 `~/.dsh/skills/stuck-gate/SKILL.md` 覆盖文案。

设计动机来自 over-commitment、Einstellung effect、intention reconsideration 与元认知监控；文献只解释「为什么看这些行为」，阈值来自事件统计。详见 [CHANGELOG.md](./CHANGELOG.md)、[KNOWN-ISSUES.md](./KNOWN-ISSUES.md) 与 docs/。

## License

[MIT](./LICENSE)
