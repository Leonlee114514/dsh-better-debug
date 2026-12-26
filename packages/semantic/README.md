# dsh-better-debug-semantic（可选语义检测增强扩展）

主包 `dsh-better-debug` 的**独立下载、默认不安装、默认关闭**的本地句向量增强扩展。

- **默认下载不带**：主包 `package.json` 不包含本包，也不含 `onnxruntime-web` / 模型权重依赖。
- **零 API 费用、零外发**：本机 WASM（`onnxruntime-web`）+ 单 worker（`threads=1`）跑 `paraphrase-multilingual-MiniLM-L12-v2` int8 句向量；运行时只算本地向量，不读外部 LLM。
- **职责边界**：扩展只做「文本 → 向量」。清洗、缓存、余弦、三态离散化（`stay` / `shift` / `unknown`）都在主包 `lib/semantic.js`。语义信号**永不**参与验证清账（不改 `blindWrites` / `verifies` / 补丁链）。

## 安装（在本目录执行）

```bash
npm install --omit=dev --no-audit --no-fund --no-package-lock
node scripts/install-local.mjs
# 默认安装到 <DSH_HOME>/better-debug-semantic/：
#   adapter.mjs / worker.mjs / model-manifest.mjs / package.json / node_modules/
#   models/paraphrase-multilingual-MiniLM-L12-v2/（SHA-256 校验后原子落盘，已存在则跳过）
```

离线环境可手动下载 `model_quantized.onnx`、`tokenizer.json`、`tokenizer_config.json` 后执行：

```bash
node scripts/install-local.mjs --from-dir /path/to/model-files
# 或只装模型：node scripts/install-model.mjs --from-dir /path/to/model-files
```

## 主包配置（只有一个全局开关，默认 `false`）

在 `dsh-better-debug` 的配置里加：

```json
{
  "semanticEnabled": true
}
```

- **`semanticEnabled: false`（默认）**：完全不加载模型、不启动推理 worker（不占模型内存），不读 `reasoning` 进判据，走纯机械路径。把它从 `true` 改回 `false` 并重载宿主会终止 worker、释放模型内存。
- **`semanticEnabled: true`**：启动本地 worker 加载模型做**只读语义观测**（无论 `metaGate` 是 `shadow` 还是 `inject`，M 是否注入都 100% 由机械判据决定）：
  - `meta-shadow-v2` 行带 `sem=stay|shift|unknown`（相对近期因果滚动参照的方向三态）；在 `cite` 旁异步补写 `cite-sem` 对照行（注入侧编码纯观察要点行，面板自动忽略这两类行、不污染统计）。
  - **为什么不挂起 M**：`shift` 挂起 M 尚缺乏在「M 真正候选到达点」上的正面精度标定（此前 139 条标签取自广义 `inFail` 语境而非 M 候选点），且旧向量实现有自相关锚点、硬切半句等缺陷；在取得候选点证据前保守起见不让模型否决机械 M。开关打开的意义是低成本实验、攒真机观测数据。
- 扩展若装在非默认目录，可加可选路径参数 `"semanticDir": "你的安装目录"`（默认识别 `<DSH_HOME>/better-debug-semantic`）。

## 独立测试

```bash
npm test   # 不进主包 npm test；其中真实模型冒烟要求已安装模型文件
```
