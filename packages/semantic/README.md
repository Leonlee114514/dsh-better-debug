# dsh-better-debug-semantic（可选语义检测增强扩展）

主包 `dsh-better-debug` 的**独立下载、默认不安装、默认关闭**的本地句向量增强扩展。

- **默认下载不带**：主包 `package.json` 不包含本包，也不含 `onnxruntime-web` / 模型权重依赖。
- **零 API 费用、零外发**：本机 WASM（`onnxruntime-web`）+ 单 worker（`threads=1`）跑 `paraphrase-multilingual-MiniLM-L12-v2` int8 句向量；运行时只算本地向量，不读外部 LLM。
- **职责边界**：扩展只做「文本 → 向量」。清洗、缓存、余弦、三态离散化（`stay` / `shift` / `unknown`）都在主包 `lib/semantic.js`。语义信号**永不**参与验证清账（不改 `blindWrites` / `verifies` / 补丁链）。

## 安装（npm 独立包，主包默认不带）

推荐直接用 npx 跑一次安装器（无需克隆仓库）：

```bash
npx --yes -p dsh-better-debug-semantic dsh-semantic-install
# 默认安装到 <DSH_HOME>/better-debug-semantic/：
#   adapter.mjs / worker.mjs / model-manifest.mjs / package.json / node_modules/
#   models/paraphrase-multilingual-MiniLM-L12-v2/（SHA-256 校验后原子落盘，已存在则跳过）
# 模型默认按 ModelScope → hf-mirror 顺序自动切换；也可加 --source hf-mirror 或 --source modelscope 指定优先源。
```

也可以在仓库 `packages/semantic` 目录或解压扩展 tar 包后本地执行 `npm install --omit=dev --no-audit --no-fund --no-package-lock && node scripts/install-local.mjs`。

离线环境可手动下载 `model_quantized.onnx`、`tokenizer.json`、`tokenizer_config.json` 后执行：

```bash
node scripts/install-local.mjs --from-dir /path/to/model-files
# 或已装好依赖、只补模型：npx --yes -p dsh-better-debug-semantic -c "node node_modules/dsh-better-debug-semantic/scripts/install-model.mjs --from-dir /path/to/model-files"
```

## 开关（唯一全局开关 `semanticEnabled` 默认 `false`，面板按钮也默认关）

有两种打开方式（都只开**只读观测**，绝不干预任何闸门判据）：

1. **面板按钮（最方便，默认关）**：装完主包并安装本扩展后，打开 `better-debug` 面板，右上角有「**语义观测：关**」按钮。点击确认后运行时起本地 worker 加载模型；再点关闭会立即 `dispose` 释放模型内存。这个按钮只改当前进程运行态、不写配置文件，重载宿主后回到配置文件默认（默认 `false`）。若面板提示「扩展未安装」，说明还没跑上面的安装器。
2. **配置文件（重载生效）**：在 `dsh-better-debug` 的配置里加 `{ "semanticEnabled": true }`（可选 `"semanticDir"` 指定非默认安装目录，默认找 `<DSH_HOME>/better-debug-semantic`）。

- **`semanticEnabled: false`（默认）**：完全不加载模型、不启动推理 worker（不占模型内存），不读 `reasoning` 进判据，走纯机械路径。
- **开启后的输出（纯只读观测）**：`meta-shadow-v2` 行带 `sem=stay|shift|unknown`（相对近期因果滚动参照的方向三态）；在 `cite` 旁异步补写 `cite-sem` 对照行（注入侧编码纯观察要点行，面板自动忽略这两类行、不污染统计）。
- **为什么不挂起 M**：句向量测的是话题域相似度，判不了「验证回路是否脱离」（真机 M 真候选本身极稀少且多是局部机制假设打转）；在取得候选点正面标定证据前，不让模型否决机械 M。开关的意义是低成本实验、攒真机观测数据。

## 独立测试

```bash
npm test   # 不进主包 npm test；其中真实模型冒烟要求已安装模型文件
```
