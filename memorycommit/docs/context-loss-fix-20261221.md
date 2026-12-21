# 2026-12-21 上下文丢失与引用丢失根因修复

来源：桌面《鲸鲸自述_哪里卡_哪里空白_20261221.md》《MemoryCommit_待修问题_ToDo_20261221.md》，以及 12:18–12:27 `astrbot.log` / `data_v4.db` / `conversation-archive.jsonl` 交叉核对。

## 根因（可复现）

1. **AstrBot 的结构化 contexts 被 `_astrbot_history` 静默全部丢掉。** 真实 `conversations.content` 的 user/assistant `content` 是 parts list（`[{"type":"text","text":...},{"type":"think",...}]`），旧 filter 只接受 `isinstance(content, str)`。把当时真实的 46 条 history 喂给旧函数，只剩 28 条（27 tool + 1 str user），17 条 assistant 与 1 条 user 全部消失。
2. **Python 又把 `req.contexts` 覆写成 4096 token 的 `window.messages`。** AstrBot `tool_loop_agent_runner` 用 `request.contexts` 初始化 `run_context.messages`；`internal._save_to_history` 在回合结束后把 `run_context.messages` 写回 `conversations.content`。因此一次覆盖是**永久截断**，不是单次请求的临时窗口。12:27 的 conversations 只剩 46 条（2 user），12:18–12:22 及更早的大段对话不再在 history 中。
3. **引用原文在 `get_message_str()` 里被丢掉。** aiocqhttp 的 Reply component 在 `event.get_message_outline()` 中展开为 `[引用消息(画中人: …)] 这句`，而 `get_message_str()` 只返回 Plain 拼接的 `"这句"`。12:23:24 archive 的 rawText 只有 `"这句"`，模型没有任何依据知道引用的是哪句。
4. **普通 candidate 没有 owner 确认入口。** Core 有 `promoteCandidatesToActive`，但只有 `scripts/promote_legacy_candidates.mjs` 使用；`confirmationQueue` 是另一套高影响提案队列（当时 0 条）。`/记忆 待确认` 因此说“没有待确认条目”，而 item_000004/000005 仍是 candidate。不是准入闸没推进，是界面/桥没接。

## 修复

- `_astrbot_history` 解析 parts list：仅取 `type=="text"` 的文本（exclude think），多段用换行拼接；保留 speaker label；更新回归测试传入真实 AstrBot 形状。
- 删除 `req.contexts = result["window"]["messages"]` 写回。AstrBot 自己管理/压缩/保存历史；我们的 window 只作为返回值，不再更改对话历史。
- 新增 `_event_memory_text(event)`：优先 `get_message_outline()`（包含引用），否则 `get_message_str()`；作为 query + Source rawText 文本。
- 新增 bridge op `promote_candidates` → `core.promoteCandidatesToActive(itemIds, actor)`（带 promotionAudits）；Python `TsCoreBridge.promote_candidates`；`/记忆 候选`、`/记忆 确认候选 <id1,id2>`；`/记忆 待确认`/`/记忆 状态` 显示 candidate。
- 缺失通道的目标：不自动转正，仍需 owner 手确认（low risk，走已有审计记录）。

## 报告里的误报（不改）

- `[D1]` 是 **Disclosure Level（披露等级）** 前缀（`egress-pipeline.ts`、`injection-budget.ts` 的 `- [${item.disclosure}] ...`），不是相对日期 D1=昨天；11 月条目标 D1 正常。
- 12:22:56 / 12:22:58 的 `The message is empty; skipping the respond stage` 是**工具调用中间轮**：日志紧接 `Agent 使用工具: memory_search`，tool result 回来后同一轮 12:23:01 已发最终回复。不是模型空回复/丢消息。
- `ledger.py` / `wal_checkpoint` / flush 灰区：仓库里没有 `ledger.py` 活代码（只在旧 archive/备份）；当前 v2 是 TS Core + state.json，不存在这条 WAL 路径，不改。
- 旧库边界：现行 LegacyHistoryReader 只读，不能写 ledger。

## 数据修复（在 deploy 前执行）

- 见 apply 脚本：备份 `data_v4.db` → 用 `conversation-archive.jsonl` 的 192 条 user/assistant 重建被截断的 `conversations.content`（不含巨型 tool output）→ 验证 role 数、最早/最晚文本、JSON parse → 重启后由新代码运行。

## 验收

- tests: TS **313** passed; Python **96** passed; full gate ALL PASSED. Python coverage 92.88% line / 88.46% branch / 91.69% combined; TS 92.15% / 79.77% / 89.59%.
