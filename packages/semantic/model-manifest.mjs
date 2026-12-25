/**
 * 默认模型的钉死清单（与 HuggingFace Xenova 官方 LFS 元数据一致，经 ModelScope 镜像拉取后逐一校验 SHA-256）。
 * 权重绝不打进 npm 包，也不静默 postinstall 下载；由用户显式运行 install-model 或 install-local 安装。
 */
export const DEFAULT_MODEL_ID = 'paraphrase-multilingual-MiniLM-L12-v2'

export const MODEL_MANIFEST = Object.freeze({
  id: DEFAULT_MODEL_ID,
  repo: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
  files: Object.freeze([
    Object.freeze({
      name: 'model_quantized.onnx',
      remote: 'onnx/model_quantized.onnx',
      size: 118308126,
      sha256: '66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc'
    }),
    Object.freeze({
      name: 'tokenizer.json',
      remote: 'tokenizer.json',
      size: 17082913,
      sha256: 'b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441'
    }),
    Object.freeze({
      name: 'tokenizer_config.json',
      remote: 'tokenizer_config.json',
      size: 496,
      sha256: '3f5961b9ac86288cccdb97f32fb848d6187c78e1603958c53f3ea1f296b7d8a2'
    })
  ])
})

export const RUNTIME_DEPS = Object.freeze({
  '@huggingface/tokenizers': '0.3.0',
  'onnxruntime-web': '1.23.2'
})
