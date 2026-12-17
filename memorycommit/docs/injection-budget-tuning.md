# 注入预算实测（Python，2026-12-17）

> `3 槽 / 420 字`是旧实现里顺手写的默认值，**不是本库实测得到的**。本文件记录一次可复现的 Python 参数扫描；
> 生产默认值以这里的测量为准。

## 方法

- 脚本：`tools/tune_injection_budget.py`（Python，经 `TsCoreBridge` 调 TS）。
- 查询：从 `legacy-archive/jingjing-memory/ledger.db` 的 `message` 表随机取 **200 条真实 user 消息**
  （4–300 字，seed=20261217，去重），不是人工编的 query。
- 状态：先复制 `D:\jingjingMemory\active\state.json` 到 `.temp/budget_eval_state.json`，只操作副本；
  `search` 用 `touch=False`；缓存了 200 条 query 的 top12 搜索结果。
- Egress：owner_dm 的测试上下文（`leakCheckerHealthy=True` 仅用于拿到 audience 允许项；未做真实注入）。
  `cooldown_minutes=0`、`recordInjection=False`——只测 slots / chars 预算，不改 active，也不混入冷却。
- 文本格式：采用恢复出的旧 `render_brief` 习惯，把每条记忆压到 **80 字**再计预算（`renderPromptMemoryBlock`）。
- 指标：平均选中条数、平均/ p95 输出字符、满槽率（`selected >= min(slots, eligible)` 的 query 占比）、
  `top1_in_selected_pct`（搜索第一名是否仍被选中）。

## 结果（最终 L-H 重建后的 state，sha256 ded93964…511a940；`STATE_UNCHANGED=True`）

200/200 条查询都有命中；每条 query 的 eligible=12（判定为允许的候选）。

| slots | max_chars | 平均选中 | 平均字 | p95 字 | 满槽率 | top1 保留 |
|---:|---:|---:|---:|---:|---:|---:|
| 3 | 300 | 3.0 | 238.0 | 266 | 100% | 100% |
| 3 | 420 | 3.0 | 238.0 | 266 | 100% | 100% |
| 4 | 360 | 4.0 | 321.5 | 355 | 100% | 100% |
| **4** | **420** | **4.0** | **321.5** | **355** | **100%** | **100%** |
| 5 | 420 | 4.545 | 364.9 | 413 | 54.5% | 100% |
| 5 | 480 | 5.0 | 405.1 | 444 | 100% | 100% |
| 6 | 600 | 6.0 | 489.2 | 533 | 100% | 100% |
| 3 | 10000（不限） | 3.0 | 238.0 | 266 | 100% | 100% |

其它预算（slots=5 固定）的 avg selected / avg chars：
120→1.14/84.3；180→2.085/161.7；240→2.495/191.9；300→3.295/259.8；360→4.13/330.8；
420→4.545/364.9；480 以上 →5/405.1（再高不再涨，受 slots=5 限制）。

## 结论 / 采用值

- **采用 `slots=4, max_chars=420, maxItemChars=80`**：同样 420 字预算下可 100% 装满 4 条（均值 321.5 字，p95 355），
  比旧猜的 3 槽多 1 条且仍留 65 字余量。
- 若坚持 3 槽，把预算降到 **300** 就够了（均值 238，p95 266，420 会浪费约 182 字）。
- 若想稳定 5 条，需要 **5 槽/480 字**（均值 405，p95 444）或更高。
- 生产：`JJ_MEMORY_INJECT_SLOTS=4`, `JJ_MEMORY_INJECT_MAX_CHARS=420`（host 默认；可用 env 覆盖）。
- 25 分钟冷却（`JJ_MEMORY_INJECT_COOLDOWN_MINUTES`）是暂留初值，未纳入本次扫描；不作为已实测结论。

## 限制

- 这是预算/排序资源利用率测试，没有人工相关性标注，不能证明“选 4 条比选 3 条回答更好”。
- 样本是旧库真实 user 消息的抽样；只有 owner_dm 允许集；没有跑真实本地 leak 模型（当前未部署）。
- 扫描前发现并修复：`bridge.egress` 之前按 state 插入序 not `itemIds` 排名序取预算 → 搜索第一名可能被挤掉；
  修复后 `top1_in_selected_pct` 才从 0–50% 变成 100%。测试：`src/tests/unit/injection-budget.test.ts`。
