# 审查探针（2026-12-16）

对应报告：`../CODE-REVIEW-2026-12-16.md`

运行方式（必须在 `review-probes/` 内，脚本按 `../lib/` 相对导入）：

```bash
cd review-probes
node probe-final.mjs          # §2 A：测量白名单缺 flag 维度，7 条命令被洗白
node probe-heredoc2.mjs       # §2 C：heredoc 体文本泄漏进探针判定
node probe-checkcount.mjs     # §2 B：npm run check 拆 24 条，逐条只 2 条被判测量
node probe-cleared0.mjs       # §2 D：dirs.size === 0 清空全部 streakEdits
node probe-whichbranch.mjs    # §2 E：跨目录守卫走的是 cleared 分支，不是 inPlace
node probe-verdict-shape.mjs  # §2 F：measureVerdict 空 code 分支返回裸 false
node probe-rot2.mjs           # §4.2 P：rotationCount 切文件不清零
node probe-panelperf.mjs      # §1.1：面板首读/增量耗时（同时打印当前聚合快照）
node probe-real.mjs           # 真机会话形态复现（默认 measureScripts，不覆盖）
node probe-report.mjs         # 报告自检：31 处 file:line 逐条验行 + 旧结论残留检查
```

`probe-report.mjs` 是**回归门**：改完报告后跑它，任何引用的行号越界或残留已推翻结论都会 exit 1。

其余 `.probe-a4f2-*.mjs`（工作区根目录）是一次性探索脚本，未收进本目录。
