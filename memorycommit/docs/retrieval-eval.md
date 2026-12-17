# 长期检索质量评测（retrieval-eval/v2）

## 当前实现

- 入口脚本：仓库根 `retrieval_eval.py`（CLI 与可导入模块）。
- 单次运行把 state 复制到临时目录，用 `TsCoreBridge` 的 `search` + `touch:false` 查询副本；
  运行前后比较原 state SHA-256，不同则抛错。评测不写 accessCount / injectionRecency。
- 结果写 `<state_dir>/evaluation/`：
  - `retrieval-eval.jsonl`：每次追加一条摘要（timestamp、state hash、样本数、指标）。
  - `retrieval-eval-latest.json`：完整结果，含每条 case 的 query、rank、topK ids、latency。
- 默认 evaluation_dir 是 state 所在目录的 `evaluation/`（真实环境：`D:\jingjingMemory\active\evaluation`）。

## selfEcho 不是质量 Recall

- 按 `sha256('retrieval-eval-v1:'+item id)` 稳定抽样可检索 item；query=item.content，expected=该 id。
- 因为 query 就是内容本身，它只能发现索引/过滤回归，不能证明真实召回质量。
- v2 把它命名为 `selfEcho`，只报 top1Pct / MRR / latency；不再报 Recall@5/10。

## golden cases（真实评测）

- 路径：`<evaluation_dir>/golden_cases.jsonl`。每行：
  `{"query":"用户会怎么问","expectedItemIds":["item_xxxx"],"note":"可选"}`。
- 只有存在有效 golden case 时报告才有 `golden` 指标（Recall@5/10、top1、MRR、latency）；否则 `golden` 为 null。
- 自动 24h 调度只在 golden_cases.jsonl 至少 1 条有效 case 时启用；不会定时跑一个无法失败的 selfEcho。

## 自动运行

- `handle_request` 的 5 分钟 housekeeping 调用 `_maybe_schedule_retrieval_eval`。
- 若存在有效 golden 且距上次评测（jsonl mtime）超过 `JJ_MEMORY_RETRIEVAL_EVAL_INTERVAL_HOURS`（默认 24，0=关闭），
  用 `asyncio.create_task(asyncio.to_thread(run_retrieval_eval, ...))` 在后台跑，不阻塞聊天。
- `JJ_MEMORY_RETRIEVAL_EVAL_SAMPLE` 默认 30。无请求不跑。tests 的 conftest 把间隔设 0。

## 手动命令

```powershell
.\.venv\Scripts\python.exe retrieval_eval.py
.\.venv\Scripts\python.exe retrieval_eval.py --sample 30 --limit 10 --evaluation-dir .temp\eval
```

## 推荐节奏

- owner 从真实聊天失败补齐 golden；先固定 holdout 再调 BM25/半衰期/clue/graph 权重。
- 每改检索参数/迁移后手动跑并对比 jsonl 中的 stateSha256 与 golden 指标。
- 当前 golden schema 尚未支持 expectedEmpty 负例；负例先人工复核。

## 2026-12-17 旧 v1 smoke（改名前的 selfEcho 基线）

30 条 self 自命中：top1 100%、MRR 1.0、mean 151.17ms、p95 179.65ms，stateUnchanged:true。
这只是自匹配平滑基线，不再作为质量 Recall 报告。
