# AstrBot 接口约定（MemoryCommit TS Core）

状态：**TS 适配器契约 + stdio JSON-lines 桥 + AstrBot 薄宿主已收敛为唯一引擎，常开**。
旧 Python Ledger / memory_core 已删除。TS 适配器在 `src/adapters/platform-adapter.ts`，
桥程序在 `src/bridge/cli.ts`（编译后 `dist/bridge/cli.js`），Python 客户端是插件根的
`ts_core_bridge.py`，插件接线层是 `ts_core_integration.py`。

## 边界

- AstrBot / QQ / NapCat / Console 都只是可替换的 I/O 适配器：只读事件、只送
  `MemorySource` / proposal / `EgressContext`，不直接读写下层的 `CoreState` 文件。
- 所有写入、状态迁移、压制、确认、出口裁决仍然只能在 `MemoryCore`（`src/core/memory-core.ts`）。
- owner 口径与 Python 插件一致：只认 owner 私聊 UMO（`owners.json` / `JJ_MEMORY_OWNERS` 条目）。任何包含 `GroupMessage` 的 UMO 即使列入 owners 也永远不是 owner；owner 命令和 LLM 工具只在 owner 私聊可用。群聊仍用 `unified_msg_origin` 是否包含 `GroupMessage` 判定（同 `ts_core_integration.is_group`）。
- 插件的 `ts_core_integration.sender_of(event)` 先读属性，再调用 AstrBot 的 `get_sender_id()` / `get_sender_name()`，最后回退 `message_obj.sender`；给出 sender id/name。

## AstrBot 事件 → `AstrBotEventSnapshot`

`AstrBotAdapter.normalize(event, nowUtc)` 消费这个结构（字段名沿用 AstrBot 插件所见）：

| AstrBot 事件字段 | AstrBotEventSnapshot | 结果 |
|---|---|---|
| `event.unified_msg_origin` | `unifiedMsgOrigin` | `MemorySource.sessionId` / `EgressContext.sessionId` |
| `sender_of(event)` 的 sender_id（AstrBot getter） | `senderId` | `MemorySource.speaker`（user 消息） |
| `sender_of(event)` 的 sender_name | `senderName` | `MemorySource.speakerName`（可选的显示称呼，不参与证据判定；assistant 不继承） |
| `event.get_message_str()` | `messageText` | `MemorySource.rawText`（**逐字，不 strip**） |
| `event.message_id` | `messageId` | `id = "astrbot:<umo>:<id>"`；缺省时用 nowUtc 拼 id |
| `event.timestamp`（秒或毫秒，可选） | `timestamp` | `validTimeUtc` + `timeQuality`；缺/坏 → unknown |
| - | `frame`、`isRoleplaySegment` | 默认 `literal` / false；扮演段请显式传 `roleplay` + true |
| - | `role`（`user` / `assistant` / `tool`） | assistant 的 `speaker` 固定为 `assistant` |
| - | `isOwnerVerified`（可选） | 不传就按 `ownerUnifiedMsgOrigins.includes(umo)` 判定 |

## 映射结果

- **owner 私聊**：`channelType = "owner_dm"`，`presentParticipants = [senderId]`，
  `allowedAudience = [senderId]`。
- **群聊**（UMO 含 `GroupMessage`）：`channelType = "group"`，
  `presentParticipants = [senderId, "unknown"]`，`allowedAudience = []`。
- **非 owner 私聊**：`channelType = "unknown"`，`allowedAudience = []`。
- `toMemorySource` 返回 `MemorySource`：`provenance: "live"`、`frame` 默认 literal、
  `validTimeUtc`、`timeQuality`、`recordedAtUtc = nowUtc`。
- `toEgressContext(event, leakCheckerHealthy)` 返回 `EgressContext`。

## 最小接入顺序（以后接 Python 桥时）

```ts
import {
  AstrBotAdapter,
  MemoryCore,
  renderPromptMemoryBlock,
} from 'memorycommit-core';

const adapter = new AstrBotAdapter({
  ownerUnifiedMsgOrigins: ownerUmos, // 来自 owners.json 的 unified_msg_origin 列表
});
const core = /* openMemoryCore(active state path) 或 new MemoryCore(...) */;

// 1) 收到一条 AstrBot 消息：只翻译成 Source，然后走 Core 唯一入口。
const source = adapter.toMemorySource(eventSnapshot, nowUtc());
await core.recordSource(source);

// 2) 要注入 prompt 前：先建快照（proposal 必须绑定 inputSnapshotHash）。
const snapshot = await core.captureSnapshot({ runId, cycle: 'manual' });
//    （模型只能看 snapshot；产出 proposal 后传 core.commitProposal(proposal)）

// 3) 出口闸：request-side 注入只受 audience 约束；leakCheckerHealthy 只影响候选回复检查。未部署时 owner_dm 仍按 audience 注入（候选回复只跑 deterministic 并 degraded）。
const healthy = await core.isLeakCheckerHealthy();
const egress = await core.runEgress({
  items: candidateItems,
  context: adapter.toEgressContext(eventSnapshot, healthy),
  candidateOutput, // 可选：对模型即将发出的候选回复做 leak 检查
});
if (!egress.memoryInjectionActive) {
  // 明确的“无记忆注入”状态，不要假装有记忆
  console.log(egress.statusBanner); // "no memory injection — ..."
} else {
  promptChunk = renderPromptMemoryBlock(egress);
}

// 4) 用户确认 / 拒绝 [C]：必须经已认证的 owner 通道。
await core.approveConfirmation(queueId, { id: ownerId, isOwner: true, authenticated: true });
```

> 上面的 `MemoryCore` 构造/存储打开细节见主 README；`eventSnapshot` 是从 AstrBot
> 的事件对象抽出的 `AstrBotEventSnapshot`（不要直接把 Python 对象传过来）。

## 当前 TS 引擎接线（唯一引擎，常开）

```
AstrBot main.py（薄宿主，62 行）
  ├─ /记忆 → ts_core_integration.run_command → 子命令 → TsCoreBridge.request
  ├─ LLM 工具 memory_search / memory_propose
  ├─ on_llm_request → handle_request_safe
  │     → record user Source（record_source）
  │     → health（leakCheckerHealthy?）
  │     → search(query) → egress(context, itemIds) → promptBlock 追加 req.system_prompt
  ├─ on_llm_response → handle_response_safe → record assistant Source
  └─ terminate → close_bridge → 关闭 Node 子进程
```

先 `cd memorycommit; npm run build` 生成 `dist/bridge/cli.js`。没有引擎开关：TS Core 是唯一
记忆引擎，旧 ledger 已从仓库删除。所有 gate、确认、出口、搜索、persona 都在 TS Core。

环境变量：

| 变量 | 默认 | 作用 |
|---|---|---|
| `JJ_MEMORY_DIR` | `D:\jingjingMemory` | 数据目录覆盖（owners/backup/exports）；默认跟随 `JJ_STORAGE_ROOT` |
| `JJ_MEMORY_OWNERS` | 空 | owner `unified_msg_origin` 列表，逗号分隔 |
| `JJ_MEMORY_TS_STATE` | `D:\jingjingMemory\active\state.json` | TS Core JSON 状态文件 |
| `JJ_STORAGE_ROOT` | `D:\jingjingMemory` | 唯一根：active/、legacy-archive/、backup/、exports/、owners.json |
| `JJ_LEGACY_JINGJING_DIR` | `<root>\legacy-archive\jingjing-memory` | 旧 jingjing-memory 只读路径覆盖 |
| `JJ_MEMORY_TS_NODE` | `node` | Node 可执行文件 |
| `JJ_MEMORY_TS_SCRIPT` | 插件根 → `memorycommit/dist/bridge/cli.js` | bridge CLI |
| `JJ_MEMORY_TS_TIMEOUT` | `20` | 单次 bridge 请求超时秒数 |
| `JJ_MEMORY_TS_LOCAL_ENDPOINT` | 空 | 本地 Qwen endpoint；空 → health=false（request-side 注入不受影响，候选回复仅确定性规则/degraded） |
| `JJ_MEMORY_TS_LOCAL_MODEL` | `qwen2.5-3b-instruct` | 本地模型名 |

TS bridge 协议：一行一个 JSON 请求（`{"id":1,"op":"health","args":{}}`），一行一个回复
（`{"id":1,"ok":true,"result":{...}}` 或 `ok:false,error:{code,message}`）。支持
`ping / health / record_source / capture_snapshot / commit_proposal / list_items /
list_confirmations / get_confirmation_view / approve_confirmation / reject_confirmation /
expire_confirmations / suppress_topic / request_forget / request_forget_by_content / list_deletion_requests / confirm_forget_request / lift_suppression /
list_suppressions / get_rejections / egress / search / get_source / list_sources /
persona_list / persona_apply / persona_seed`。

宿主命令（owner）：`/记忆` 子命令（状态 / 搜索 / 待确认 / 看 / 确认 / 拒绝 / 压制 / 删除 /
原话 / 人格 / 容量 / 冲刷 / 沉淀 / 备份 / 导入 / 链 / 访问 / 自检）。
环境变量 `JJ_MEMORY_AUTO_SINK_EVERY=N` 开启每 N 条回复自动沉淀摘要索引。LLM 工具：`memory_search`、`memory_propose`（必填 quote，取当前用户消息逐字子串的 UTF-16 span，Core 决定 candidate/active/pending_confirm）；`memory_write` / `memory_profile` 同样必填 quote。

限制与诚实状态：

- 千问未部署 → `health.leakCheckerHealthy=false`；request-side owner_dm 仍按 audience 注入（candidate 标 `[unconfirmed]`），candidate-output 只跑 deterministic 规则并标 degraded。
- `D:\jingjingMemory\legacy-archive` 只读，旧数据未被删除；ledger 已受控迁入 active（L-H 后 895 candidate + 181 summary views）。
- 旧 Python 的 BM25 / 工作记忆 / 冲刷 / 自动沉淀 / JSONL 备份不在 Lean 范围里。
- `leakCheckerHealthy` 来自 `core.isLeakCheckerHealthy()` 的真实探活，不要硬编码 true；它不再关闭 request-side 注入。


## 自主旧库查询（memory_search 只读补充）

- `memory_search` LLM 工具和 `/记忆 搜索` 现在除 active 搜索外，还调用 `bridge.legacy_search` 查询旧 `ledger.db` 与旧 `memory_core.db`。
- 旧档结果带 `archive=true` / `legacyTable`（`memory`、`profile`、`memory_core`），开头标“旧档（只读，不参与注入）”；不写入、不提升、不算 Active Memory、不可当 evidence。
- 旧 `memory_core.db` 只以 `DatabaseSync({readOnly:true})` + `PRAGMA query_only=ON` 读取 `mc_item`（1002 条，包含原 active 没有的 107 条）；不改旧库，不绕过 owner 门。
- `/记忆 唤起` 仍只预览实际 active 注入，不把旧档算进注入；`memory_search` 拒绝非 owner、群聊。
- Default Active search still excludes `migrationRunId` items.
