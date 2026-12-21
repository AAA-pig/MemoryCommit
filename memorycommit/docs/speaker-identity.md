# Speaker identity — 2026-12-20

Goal: conversation history and memory reads must make it explicit who said what, including which turns are the assistant itself.

## Root causes

- `ts_core_integration.sender_of` read `event.sender_id` / `event.sender_name` attributes. AstrBot `AstrMessageEvent` exposes methods `get_sender_id()` / `get_sender_name()`, so the live path recorded `source.speaker="unknown"` (4 post-deploy sources confirmed).
- `MemorySource` had only the speaker ID. `sender_name` was accepted by the Python source builder but dropped; TS `platformMessageToMemorySource` and `materializeMemorySource` also did not carry a display name.
- AstrBot `conversations.content` messages contain only `{role, content}` (verified in the bounded DB snapshot), so histories had no sender label after v2 window replacement. The legacy `memory_speaker` table exists in v1.7 but has **0 rows**; no old speaker IDs/names exist to backfill.

## Fixes

- `sender_of` now reads attributes, falls back to AstrBot getter methods and then `message_obj.sender.user_id/nickname`; tests cover getter-only events.
- Added optional `MemorySource.speakerName`; Python `build_astrbot_source` and TS adapter/memory-core `RecordSourceInput`/`materializeMemorySource` preserve it. User sources store `speaker` = sender id + `speakerName` = nickname. Assistant sources keep `speaker: assistant` and never inherit a user nickname.
- In owner-DM histories every user turn is labeled `[说话人: 昵称 (id=ID)]`; assistant turns are `[说话人: 助手（自己）]`. Already-labeled content is not prefixed twice. Group history is left unchanged because per-message authors cannot be reliably recovered from AstrBot role/content history; never claim the current sender said old group turns.
- Memory search results (LLM `memory_search` and `/记忆 搜索`/`唤起`) now show `说话人:` from the hit evidence/supporting sources (`昵称 (id=...)`, `助手（自己）`, or `未记录`).
- Auto-injected promptBlock lines now also carry `[说话人: ...]` (via `buildSpeakerLabels` from state.sources); `budgetInjectionResult` counts label characters in the 420-char budget. `renderPromptMemoryBlock` defaults an omitted label map to `未记录`, so no memory silently loses attribution.
- Repaired the 4 live sources from a verified pre-repair state backup: `speaker=2070859779`, `speakerName=哈.` (matched to logs at their recorded timestamps). Backup `D:\jingjingMemory\active\logs\state-before-speaker-repair-20261220_130402.json`; state SHA before `6D057E1280DC68C81A0640E8216F851953F63FFD4AB89DA45878D546DF47058B`, after repair `EEB717B245165DFC4B14042BE03548D77C20FE8045D23B9B26C2996A42DEA5D8`. All 65 sources remain: 61 legacy imports have speaker `"user"` (shown `未记录`), 4 live sources now carry the owner ID/name. No old identity was fabricated.
- The AstrBot `provider_settings.identifier` toggle remains true (previous fix) and adds the current per-request `User ID/Nickname` system reminder.

## Files

`ts_core_integration.py`, `ts_core_bridge.py`, `memorycommit/src/core/types/source-item.ts`, `memorycommit/src/core/memory-core.ts`, `memorycommit/src/adapters/platform-adapter.ts`, plus Python and TS adapter tests.


## 2026-12-21 follow-up from real conversation

- Last night's real source (`...:979788595`) had speakerName in ConversationArchive but not in state.sources. `proposeFromUserMessage` copied archived source fields by hand and omitted the new `speakerName`; fixed with conditional copy and a regression test. Backfilled that one state source from archive record (`哈.`) after state backup; selfCheck ok. This bug was found by reviewing real-use instances.
