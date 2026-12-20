# 自主旧档只读查询（LLM 可调用）

日期：2026-12-20。起因：用户要求 bot 必须随时可自主查询旧库，不能只依赖 owner `/记忆 旧档` 指令。

## 实现

- `memorycommit/src/core/legacy-history/memory-core-history-reader.ts`：新 `LegacyMemoryCoreHistoryReader`，以 `DatabaseSync({readOnly:true})` + `PRAGMA query_only=ON` 只读搜索旧 `legacy-archive/jingjing-memory/memory_core.db` 的 `mc_item.content`（大小写不敏感），最多 limit（1–20），结果标 `archive=true, legacyTable=memory_core, legacyId=memory-core:<id>` 和 `LEGACY_MEMORY_CORE_NOTICE`。缺库/坏库是软失败并返回 error，不阻断 active 搜索。
- `bridge.ts` `legacy_search`：合并 `LegacyHistoryReader`（ledger.db 的 memory/profile）与 `LegacyMemoryCoreHistoryReader`（memory_core.db）结果，并返回 `memoryCore {available, readOnly, total}`；旧库均只读，不写回。
- `ts_core_integration.py`：`memory_search_text`（LLM `memory_search` 工具、`/记忆 搜索`）先返回 active 命中，再附加“旧档（只读，不参与注入）”结果；包含 `legacyId` 与 `[legacyTable]`。`/记忆 唤起` 保持 active-only 实际注入预览。
- 接口/权限未放宽：`memory_search`、`/记忆 搜索` 仍是 owner-only；群聊/非 owner 不调用 legacy_search。旧档不是 Active Memory、不自动注入、不可作为证据；默认 active 搜索仍排除 `migrationRunId`。

## 旧 memory_core.db 的 107 条

旧 v1.7 在 `JJ_MEMORY_USE_NEW_CORE=1` 下实际用的是 legacy `memory_core.db`（1002 条 active mc_item）。v2 active state 的迁移源是旧 ledger，只有 895 条内容重合，因此 `1002 − 895 = 107` 条此前在 v2 无入口。107 条里 102 条在 `mc_legacy_map` 中没有映射（102 条均为 experience；其中 67 条带 auto_sink 标签），5 条有 map 但 active 已没有对应内容；日期从 12/8 到 12/19。现在它们同旧 ledger 一样，可以通过 `memory_search` / `/记忆 搜索` / `/记忆 旧档` 的只读 `legacy_search` 查到（来源标 memory_core），不改旧库或 active。
