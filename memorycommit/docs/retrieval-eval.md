# 长期检索质量评测（retrieval-eval/v1）

## 当前实现

- 入口脚本：仓库根 `retrieval_eval.py`（CLI 与可导入模块）。
- 单次运行把 state 复制到临时目录，以 `TsCoreBridge` 对副本用 `search` + `touch:false` 查询；
  每次运行前后都做原 state SHA-256，必须相同，否则抛错。
- 结果写 `<state_dir>/evaluation/`：
  - `retrieval-eval.jsonl`：每次追加一条摘要（timestamp、state哈希、样本数、指标、耗时）。
  - `retrieval-eval-latest.json`：完整结果（含每条 case 的 query、rank、topK ids、latency）。
- 默认 `evaluation_dir` = state 所在目录的 `evaluation/`（真实环境即 `D:\jingjingMemory\active\evaluation`）。

## 自动运行

- `handle_request` 的 5 分钟 housekeeping 到期时调用 `_maybe_schedule_retrieval_eval`。
- 若距上次评测（jsonl mtime）超过 `JJ_MEMORY_RETRIEVAL_EVAL_INTERVAL_HOURS`（默认 24，0=关闭），
  用 `asyncio.create_task(asyncio.to_thread(run_retrieval_eval, ...))` 在后台跑，不阻塞聊天。
- `JJ_MEMORY_RETRIEVAL_EVAL_SAMPLE` 默认 30。
- 没有请求活动时不会跑（请求驱动的节流，不是独立 cron）；同一进程有防重入 + 上次触发时间。
- tests 的 `conftest.py` 设 `JJ_MEMORY_RETRIEVAL_EVAL_INTERVAL_HOURS=0`，不影响生产默认值。

## 两类 case

1. **self-recall（自动）**：从 statuses active/candidate/contested、非 autoSink、未过期、正文非空的
   item 中，按 `sha256("retrieval-eval-v1:"+id)` 稳定抽样。query=item.content，expected=该 item id。
   指标：Recall@5、Recall@10、top1、MRR、平均/p95 latency。它衡量**索引/排序/过滤的回归**，
   100% 是正常基线，不证明真实聊天满意度。
2. **golden cases（人工）**：`evaluation/golden_cases.jsonl`，每行 JSON：
   `{"query":"用户会怎么问","expectedItemIds":["item_xxxx"],"note":"可选"}`。
   支持多 expected id；报告里 `golden` 是独立指标分组。用户真实失败请先补一条 golden 再改检索。

## 手动命令

```powershell
..venvScriptspython.exe retrieval_eval.py
..venvScriptspython.exe retrieval_eval.py --sample 30 --limit 10 --evaluation-dir D:path	oeval
```

## 长期使用的推荐节奏

- 默认每天一次；每改检索参数/迁移后手动跑一次并对比 jsonl 里的 `stateSha256` 与指标。
- 对 goldens：owner 抽样历史问题，先固定 holdout 再调 BM25/半衰期/clue/graph 权重。
- 负例：用 `golden_cases.jsonl` 可以记录“应为空结果”的 query 吗？当前版本只算 expectedIds 命中；
  负例先用外部笔记+人工复核，之后可加 `expectedEmpty` 字段（当前 schema 尚未支持）。
- 长期增长：评测不写 accessCount、不写 injectionRecency，不污染 active state。

## 2026-12-17 smoke（真实 state 的副本）

30 条 self-recall：top1 100%、MRR 1.0、mean latency 151.17ms、p95 179.65ms，`stateUnchanged:true`。
这只是自召回平滑基线，不能当作真实用户满意度结论。
