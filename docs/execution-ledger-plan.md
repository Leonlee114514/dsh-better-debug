# 执行账本与测量判定实施计划

## 范围与不变量

本轮修复真实会话中 `python - <<'PY'` 被漏判测量、测量日志无法精确归因到注入的问题。引用率的语义判读不在本轮范围内。

必须保持：七信号阈值与提示文案、`isMeasurement()` 的布尔返回、`createMeasureSettler()` 的完整结算语义、失败测试仍为测量、目录管辖、PTC 根/子调用去重、旧日志解析和已有面板 API。

## 兼容设计

1. 新增纯数据 `ExecutionLedger`：按 session + callId 记录 call/result，保留 session、turn、step、ptcParent、tool、args、cwd、完整结果文本、isError、exitCode。活动调用与已完成调用分开，turn 边界结束并清理；不另建第二份结算状态。
2. 新增 `classifyExecution()`，返回 `status`、`rule`、`confidence`、`ok`。`confirmed` 是原布尔判据已确认的测量；`candidate` 只用于可见性与人工复核；`not-measurement` 是普通执行；`unknown` 用于无法关联的结果。`candidate` 绝不进入 `settleMeasure()`。
3. `tool/call` 和 `tool/result` 是唯一的采集与结算入口。确认测量仍调用原 `createMeasureSettler()`，不在账本里复制盲改、O/P 或错误族逻辑。
4. measure 日志保留原字段，追加可选 `callId/status/rule/confidence/inj`。新日志优先按 inj 回填，旧日志才按 session + turn 就近回填。candidate 计入“待确认”，不计入确认测量的 ok/failed 分母。
5. 面板显示 `candidate:<tool>` 与 `unknown:<tool>`；不改变已确认测量的显示。聚合 API 输出 `telemetryAnomaly`（同一 callId 的 confirmed execution 与 measure 未成对的条数），不根据原始会话重新推导。

## 实施与验证

- 先添加回归测试：真实 WSL stdin heredoc、普通 `ls`、候选测量不洗白、孤儿 result、PTC 去重、跨 turn 清理、measure inj 关联、旧/新日志与面板兼容。
- 再接入账本与面板，最后更新语法检查清单和文档。
- 验收：`npm run verify`；审查 `git diff --check` 与完整 diff；确认没有新增临时探针或无关文件。
