---
AIGC:
  ContentProducer: '001191110102MAD55U9H0F10002'
  ContentPropagator: '001191110102MAD55U9H0F10002'
  Label: '1'
  ProduceID: '29d49e63-3177-46c8-a5e2-df0787e00293'
  PropagateID: '29d49e63-3177-46c8-a5e2-df0787e00293'
  ReservedCode1: '99b38df7-f016-429b-b780-4e4ce9ffc375'
  ReservedCode2: '99b38df7-f016-429b-b780-4e4ce9ffc375'
---

# 记忆账本（astrbot_plugin_memory_commit）

外置记忆插件：记忆存在 AstrBot 之外的独立 SQLite + 一份可直读的 Markdown，换插件、换版本、换机器都不丢。核心是「提交链 + 分层检索 + 信息冲刷」。

## 核心机制

- **写入只能进提交**：每次 insert / update / delete 都必须先进一个提交，父提交必须等于当时的 HEAD，否则拒绝——用数据库本身做 CAS。
- **行级快照**：一个提交挂一串 `commit_row`，按提交内序号记下每行 before / after，任何改动都能回溯到「改前 / 改后 / 哪个提交」。
- **HEAD 展开成当前状态**：当前记忆 = 从第一条提交重放到 HEAD；`materialize(head)` 能拿到任意一刻的全貌。
- **检索**：中文双字滑窗切词 + BM25（k1=1.5, b=0.75）+ 30 天半衰期（`0.5 ** (天数/30)`）。无语义向量、断网可用；单字查询在 BM25 里必空，回退子串命中兜底。
- **联想**：线索（`clue`）按 IDF 加权当枢纽（查询 → 线索 → 记忆），再沿标签连边（`memory_link`）最多走两步，每多一步分量减半。
- **工作记忆分级**：一级有名额（默认 3，`JJ_MEMORY_WORKING_CAPACITY`），超员按「此刻有多清楚」挤到零级；零级检索仍可达，最近 3 天被想起 ≥2 次（`REVIVE_HITS`）升回一级。
- **信息冲刷**：冲刷量 = 当前最大创建序号 − 该记忆最后访问序号；保留指数 `R = 重要性 × (1+log2(1+线索数)) × (1+log2(1+访问次数))`，压力 ≥1 才降一级，一次只降一级。
- **画像**：`preference / identity / event / relation / dislike` 五类，重复提及累加权重；默认 `private` 只在主人私聊注入。

## 唤起流程

每次请求大模型前，`on_llm_request` 先唤起一轮压进系统提示：**检索**（直接命中）→ **联想**（线索 + 图谱）→ **激活**（无 query 时「新鲜 × 重要」冒头）。命中会 `touch` 延后遗忘。

- 同一条记忆 25 分钟冷却；注入总长默认 420 字。
- 检索落空走 fallback（只取 `limit//2`），被冷却挡光标 `fallback_blocked`。
- `type:auto_sink` 的沉淀条目只是原文索引，不进注入、不参与建图。
- 唤起抛任何异常只记 warning，不影响正常回复。

## 表结构

| 表 | 作用 |
|---|---|
| `mcommit` | 记忆提交（id / parent / message / created_at） |
| `commit_row` | 提交内行级快照（表 / 操作 / before / after） |
| `memory` | 当前记忆（层级 / 等级 / 重要性 / 摘要 / 标签 / 访问序号） |
| `clue` / `memory_clue` | 概念线索，内容 UNIQUE，靠关联表挂到各处 |
| `memory_link` | 概念关联边（from / to / concept / strength） |
| `profile` | 画像事实（五类，重复提及累加权重） |
| `profile_visibility` | 画像可见性（v8）：`private` 默认，`public` 才进群聊画像块 |
| `core_rule` | 人格分区（v7）：`self`（可改）/ `core`（只读） |
| `memory_speaker` | 记忆 ↔ 说话人（v8）：群聊反查「这句话谁说的」 |
| `user_attitude` | 坏感度（v8）：按用户 ID 记 0–4 级与原因，手动设置 |
| `access_log` | 访问痕迹，不进提交链，只喂衰减计算 |
| `message` | 原文链：`digest` 哈希链锁起来，改一字整条对不上，不进提交链 |
| `creative` | 创作项目归档（v6，旁路表）：不进提交链、不参与检索 |
| `meta` | HEAD、计数器、`schema_version` |

新 Core（V1.1）的表一律 `mc_` 前缀独立 schema，与上表解耦。

## 指令

| 指令 | 说明 |
|---|---|
| `/记忆 [关键词]` | 看账本状态，或检索（最多 5 条） |
| `/记忆唤起 [关键词]` | 预览此刻会自动想起什么（不改状态） |
| `/记忆访问 [id]` | 看一条记忆被想起过几次、因为什么 |
| `/记忆链` | 最近 10 个提交 |
| `/记忆冲刷 [确认]` | 预览要降级/淘汰谁；加「确认」真的执行 |
| `/记忆容量 [确认\|N]` | 看工作记忆名额；「确认」换班，「N」临时改名额 |
| `/记忆压缩 [保留条数]` | 把久远提交并成一条基线，默认保留最近 10 条 |
| `/记忆导出` | 导出 Markdown（给人翻） |
| `/记忆备份 [文件名]` | 导出 JSONL（给机器搬家）。只落专用备份目录，参数只当文件名，同名不覆盖 |
| `/记忆自检` | 重载后跑一遍：链有没有断、投影对不对、库能不能写 |
| `/人格 [加\|改\|删\|导入\|导入文件]` | 看/改人格设定；基础设定只读 |
| `/坏感度 用户ID [0-4] [原因]` | 查/设坏感度，手动设置，主人的等级不许改 |
| `/记忆原话 [关键词]` | 翻原文链（最多 8 条） |

## LLM 工具

仅限授权会话（配在 `JJ_MEMORY_OWNERS`）：

| 工具 | 说明 |
|---|---|
| `memory_write` | 写一条记忆，带标签、层级、重要性 |
| `memory_search` | BM25 + 图谱检索 |
| `memory_forget` | 遗忘一条（本身也是一次提交） |
| `memory_deny` | 用户否认一条：只标争议降权，不删除 |
| `memory_profile` | 记画像事实，带 `visibility`（`private`/`public`） |
| `memory_persona` | 查/加/改/删「我是谁」的自我设定 |

## 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `JJ_MEMORY_DIR` | `%USERPROFILE%\.local\share\jingjing-memory` | 账本和导出文件放哪 |
| `JJ_MEMORY_OWNERS` | （空，必须配置） | 授权会话，形如 `平台:消息类型:会话ID`，逗号分隔 |
| `JJ_MEMORY_AUTO_SINK_EVERY` | `0`（关） | 每 N 轮自动把原文折成一条 day 级索引记忆（不进系统提示） |
| `JJ_MEMORY_WORKING_CAPACITY` | `3` | 一级工作记忆名额 |
| `JJ_MEMORY_PROFILE_REFRESH` | `3600` | 画像层隔多少秒注入一次 |
| `JJ_MEMORY_AUTO_COMPACT` | `0`（关） | 提交数超过多少条自动压一次 |
| `JJ_MEMORY_AUTO_COMPACT_KEEP` | `10` | 自动压缩保留最近几条 |
| `JJ_MEMORY_USE_NEW_CORE` | `0` | 置 `1` 切换到新 Core（单向切换，读写独立 `memory_core.db`） |
| `JJ_MEMORY_DURABILITY` | `NORMAL` | 持久化等级 |
| `JJ_MEMORY_MAINTAIN_EVERY` | `20` | 维护节奏 |

名单也可写在 `DATA_DIR/owners.json`：`{"owners": ["123:FriendMessage:1000000000"]}`，两边取并集，推荐用文件（每次调用重读，改完下一轮生效）。

## 版本号

各管一件事，别混着看：

| 版本号 | 单一来源 | 管什么 |
|---|---|---|
| 插件版本 `1.7.0` | `pyproject.toml` 与 `metadata.yaml` | 发布版本，两处必须一致 |
| `SCHEMA_VERSION = 8` | `ledger_schema.py` | 库的表结构 |
| `DUMP_VERSION = 6` | `ledger_core.py` | 备份文件的排版 |
| `CORE_API_VERSION = 4` | `ledger_core.py` | 宿主能调的公开接口 |
| 新 Core 版本 `1.0.0` | `memory_core/__init__.py` | 新子系统发布版本 |
| `MC_SCHEMA_VERSION = 1` | `memory_core/storage.py` | 新 `mc_` 表结构 |

改表结构只动 `SCHEMA_VERSION`，换备份排版只动 `DUMP_VERSION`，公开方法改签名只动 `CORE_API_VERSION`——三者互不代偿。结构版本只升不降，库比代码新直接抛 `LedgerError`。

`meta.schema_version` 跟着库走，老库缺这个键认成 0 号自动升到当前版本；当前是 **v8**：v6 加 `creative`，v7 给 `core_rule` 加人格分区三列，v8 加群聊三张表。

## 新 Core（V1.1）

`memory_core/` 是独立演进的纯 Python 子系统，不 import astrbot，版本口径与旧 Ledger 解耦。经 `JJ_MEMORY_USE_NEW_CORE=1` 由 `adapter.py::NewCoreEngine` 做**单向切换**（绝不双写，读写独立 `memory_core.db`，旧 `ledger.db` 原样保留作回滚保底）。能力涵盖：原文/认知分离、提案挂起确认、停用词过滤 + 时间衰减 + 一跳图谱召回、日期时间检索、6 语义生命周期与墓碑化、只读迁移、检索遥测评估。

## 备份与搬家

- `/记忆备份` 写 JSONL：头一行文件头（格式/结构/接口版本 + 行数清单），之后一行一条，尾部 `__eof__`。导入 v2+ 严格校验，落库前先在临时库预演 `health_check`，通过才切换。
- `load_jsonl()` 默认只肯往空库灌，覆盖要显式 `replace=True`；替换式恢复只清空备份真正带来的表。
- **新版代码能读旧备份，旧版读不了新备份**：先升级代码再导入。
- 分层是死的：`ledger.py` 只 import 标准库，`main.py` 只做适配。换宿主时 `ledger.py` 原样带走，重写一个外壳即可。

## 测试

```bash
python -m pytest tests/ -q
```

不依赖 AstrBot 主体，也不依赖网络。数量以验证命令实际结果为准。

### 覆盖率

生产门禁只统计 `ledger.py` / `main.py`，行 + 分支**双 100%**（`conftest.py` 不随插件发布，不计入门禁）：

```bash
python -m coverage run --branch --source=. -m pytest -q
python -m coverage report --include="ledger.py,main.py" -m
python -m coverage report --include="ledger.py,main.py" --fail-under=100
```

只需 `coverage`，不用 pytest-cov。Windows 用封装脚本（共用 `tools/resolve_python.ps1` 探测解释器）：

```powershell
.\tools\coverage_check.ps1
.\tools\coverage_check.ps1 -Python "C:\path\to\python.exe"
.\tools\coverage_check.ps1 -IncludeConftest   # conftest 也计入 100% 门禁
```

覆盖数据是本机测量产物，不是源码，`.coverage*` 已进 `.gitignore`。只请在沙盒/副本里跑，别在运行中的插件目录跑。

## clone 之后：启用提交拦截

仓库带的 `.githooks/pre-commit` 挡住账本、备份、观测日志被误提交，但 clone 下来默认关着，必须手动接一次：

```bash
git config core.hooksPath .githooks
powershell -ExecutionPolicy Bypass -File tools/setup-hooks.ps1   # Windows
sh tools/setup-hooks.sh                                          # Linux / macOS
```

拦 `*.db`、`*.db-wal`、`*.db-shm`、`*.sqlite*`、`*.jsonl`、`*.log`、`data/`、`backup/`、`记忆账本*`。这不是安全边界，只是防手滑；真防 push 要靠远端权限或分支保护。
