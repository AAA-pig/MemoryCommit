# -*- coding: utf-8 -*-
"""AstrBot 薄宿主与 TS MemoryCommit Core 之间的接线层。

main.py 只负责 AstrBot 注册/hook；真正的记忆逻辑（写入闸、确认队列、出口闸、
搜索、persona）全部在 Node 的 memorycommit TS Core 里。本模块把 bridge 的
JSON 结果转成插件命令/工具的中文回复。
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
from pathlib import Path
from typing import Any

try:
    from .ts_core_bridge import TsCoreBridge, build_astrbot_egress_context
except ImportError:  # 平铺测试导入
    from ts_core_bridge import TsCoreBridge, build_astrbot_egress_context

_LOG = logging.getLogger("astrbot_plugin_memory_commit")
OWNER_ACTOR = {"id": "owner", "isOwner": True, "authenticated": True}
_ROOT = os.environ.get("JJ_STORAGE_ROOT", "").strip() or "D:\\jingjingMemory"
DATA_DIR = Path(os.environ.get("JJ_MEMORY_DIR", "").strip() or _ROOT)
OWNERS_FILE = DATA_DIR / "owners.json"
BACKUP_DIR = DATA_DIR / "backup"
EXPORT_DIR = DATA_DIR / "exports"
OWNER_UMOS = frozenset(x.strip() for x in os.environ.get("JJ_MEMORY_OWNERS", "").split(",") if x.strip())
_OWNERS_CACHE: dict = {"text": None, "umos": OWNER_UMOS}
OWNER_DENY_TEXT = "不可用：记忆账本只在用户和助手的私聊里开放。"
# Measured on 200 real historical user messages (see docs/injection-budget-tuning.md).
# Cooldown is still a configurable provisional default — it was not part of that sweep.
try:
    INJECT_SLOTS = max(1, int(os.environ.get("JJ_MEMORY_INJECT_SLOTS", "4") or 4))
    INJECT_MAX_CHARS = max(80, int(os.environ.get("JJ_MEMORY_INJECT_MAX_CHARS", "420") or 420))
    INJECT_COOLDOWN_MINUTES = max(0.0, float(os.environ.get("JJ_MEMORY_INJECT_COOLDOWN_MINUTES", "25") or 25))
except ValueError:
    INJECT_SLOTS, INJECT_MAX_CHARS, INJECT_COOLDOWN_MINUTES = 4, 420, 25


def _load_owners() -> frozenset:
    try:
        text = OWNERS_FILE.read_text(encoding="utf-8")
    except OSError:
        return OWNER_UMOS
    if text == _OWNERS_CACHE["text"]:
        return _OWNERS_CACHE["umos"]
    try:
        raw = json.loads(text)
    except ValueError as e:
        _LOG.warning("owners.json 解析不了，暂时只认环境变量：%s", e)
        _OWNERS_CACHE.update(text=text, umos=OWNER_UMOS)
        return OWNER_UMOS
    if isinstance(raw, dict):
        raw = raw.get("owners", [])
    if not isinstance(raw, list):
        _LOG.warning("owners.json 期望字符串列表，实际是 %s", type(raw).__name__)
        _OWNERS_CACHE.update(text=text, umos=OWNER_UMOS)
        return OWNER_UMOS
    umos = frozenset(set(OWNER_UMOS) | {x.strip() for x in raw if isinstance(x, str) and x.strip()})
    _OWNERS_CACHE.update(text=text, umos=umos)
    return umos


def is_owner(event) -> bool:
    return event.unified_msg_origin in _load_owners()


def is_group(event) -> bool:
    return "GroupMessage" in (event.unified_msg_origin or "")


def arg_after(event) -> str:
    raw = (event.get_message_str() or "").strip()
    parts = raw.split(None, 1)
    return parts[1].strip() if len(parts) > 1 else ""


def sender_of(event) -> tuple:
    sid = str(getattr(event, "sender_id", "") or "").strip()
    name = str(getattr(event, "sender_name", "") or "").strip()
    return sid[:64], name[:64]
USAGE = (
    "用法：/记忆 [状态|搜索 <关键词>|待确认|看 <queueId>|确认 <queueId>|"
    "拒绝 <queueId> [原因]|压制 <topicSlot>|删除 <原文>|原话 [关键词]|人格 ...|"
    "容量 [N|确认]|冲刷 [确认]|沉淀|备份 [文件名]|导入 <文件名>|链 [N]|访问 [N]|导出 [文件名]|唤起 <关键词>|自检|帮助]"
)


def make_bridge() -> TsCoreBridge:
    return TsCoreBridge.from_env()


def _sender_of(event: Any):
    sid = str(getattr(event, "sender_id", "") or "").strip()
    name = str(getattr(event, "sender_name", "") or "").strip()
    return sid[:64], name[:64]


async def _health(bridge: TsCoreBridge) -> dict:
    return await asyncio.to_thread(bridge.health)


async def handle_request(plugin, event, req, sender_of, is_group, is_owner) -> dict:
    """on_llm_request：记录 user Source → 搜索 → 出口闸 → 拼 system_prompt。"""
    bridge = plugin.bridge
    umo = str(getattr(event, "unified_msg_origin", "") or "")
    text = event.get_message_str() or ""
    if text:
        sender_id, sender_name = sender_of(event)
        source = await asyncio.to_thread(
            bridge.observe_astrbot_event,
            event,
            text,
            role="user",
            sender_id=sender_id,
            sender_name=sender_name,
            group=is_group(event),
            owner=is_owner(event),
        )
        plugin._last_sources[umo] = source

    health = await _health(bridge)
    sender_id, _ = sender_of(event)
    ctx = build_astrbot_egress_context(
        umo=umo,
        sender_id=sender_id,
        group=is_group(event),
        owner=is_owner(event),
        leak_checker_healthy=bool(health.get("leakCheckerHealthy")),
    )
    query = text[:300]
    hits = await asyncio.to_thread(bridge.search, query, 5) if query else []
    hits = [h for h in hits if (h.get("item") or {}).get("status") != "contested"]
    item_ids = [h["item"]["id"] for h in hits]
    egress = await asyncio.to_thread(bridge.egress, ctx, None, item_ids,
        slots=INJECT_SLOTS, max_chars=INJECT_MAX_CHARS, cooldown_minutes=INJECT_COOLDOWN_MINUTES)
    block = egress.get("promptBlock") or ""
    if block:
        base = getattr(req, "system_prompt", "") or ""
        req.system_prompt = (base + "\n\n" + block) if base else block
    return egress


async def handle_response(plugin, event, resp, sender_of, is_group, is_owner) -> dict | None:
    """on_llm_response：把助手回复作为 assistant Source 记入 TS Core。"""
    bridge = plugin.bridge
    text = (getattr(resp, "completion_text", "") or "").strip()
    if not text:
        return None
    sender_id, sender_name = sender_of(event)
    return await asyncio.to_thread(
        bridge.observe_astrbot_event,
        event,
        text,
        role="assistant",
        sender_id=sender_id,
        sender_name=sender_name,
        group=is_group(event),
        owner=is_owner(event),
    )


def _status_text(health: dict) -> str:
    return (
        "记忆引擎：TS Core（唯一引擎）\n"
        "来源 %d 条 · 条目 %d 条 · 待确认 %d 条 · 拒绝记录 %d 条\n"
        "leakCheckerHealthy=%s · 墓碑回放完成=%s"
        % (
            int(health.get("sourceCount") or 0),
            int(health.get("itemCount") or 0),
            int(health.get("pendingConfirmationCount") or 0),
            int(health.get("rejectionCount") or 0),
            bool(health.get("leakCheckerHealthy")),
            bool(health.get("tombstoneReplayCompleted")),
        )
    )


def _hits_text(hits: list) -> str:
    if not hits:
        return "（没有命中）"
    lines = []
    for h in hits:
        item = h.get("item") or {}
        lines.append(
            "[%s] %s（id=%s, kind=%s, status=%s, score=%.2f）"
            % (
                item.get("disclosure", "?"),
                str(item.get("content", "")).replace("\n", " ")[:200],
                item.get("id", "?"),
                item.get("kind", "?"),
                item.get("status", "?"),
                float(h.get("score") or 0.0),
            )
        )
        if h.get("match"):
            lines[-1] += " · %s" % h.get("match")
            if h.get("clue"):
                lines[-1] += ":" + str(h.get("clue"))[:24]
    return "\n".join(lines)


def _export_markdown(items: list) -> str:
    lines = ["# MemoryCommit export", "", "- items: %d" % len(items)]
    for it in sorted(items, key=lambda x: (str(x.get("createdAtUtc") or ""), str(x.get("id") or ""))):
        lines.append("")
        lines.append("## [%s] %s" % (it.get("status", "?"), str(it.get("content") or "").split("\n")[0][:80]))
        lines.append("- id: %s · kind: %s · disclosure: %s · topicSlot: %s" % (
            it.get("id", "?"), it.get("kind", "?"), it.get("disclosure", "?"), it.get("topicSlot", "?")))
        lines.append("- createdAtUtc: %s · importanceHint: %s · workingTier: %s · corePinned: %s" % (
            it.get("createdAtUtc", "?"), it.get("importanceHint", "-"), it.get("workingTier", 0), it.get("corePinned", False)))
        if it.get("legacyTags"):
            lines.append("- legacyTags: " + ", ".join(str(x) for x in it.get("legacyTags") or []))
        if it.get("autoSink"):
            lines.append("- autoSink: true（摘要索引，不参与注入）")
        lines.append("")
        lines.append(str(it.get("content") or ""))
    return "\n".join(lines) + "\n"


def _view_text(view: dict) -> str:
    lines = [
        "queueId=%s · kind=%s · status=%s" % (view.get("queueId"), view.get("kind"), view.get("status")),
        "diff 前：%s" % (view.get("diff", {}).get("before") or "（无）"),
        "diff 后：%s" % (view.get("diff", {}).get("after") or "（无）"),
    ]
    for span in view.get("evidenceSpans") or []:
        lines.append("逐字证据[%s]: %s" % (span.get("sourceId"), span.get("quotedText")))
    if view.get("harnessDomain"):
        lines.append("highImpactDomain=%s" % view.get("harnessDomain"))
    if view.get("highImpactDomain"):
        lines.append("highImpactDomain=%s" % view.get("highImpactDomain"))
    if view.get("ownerPrompt"):
        lines.append("ownerPrompt: %s" % view.get("ownerPrompt"))
    if view.get("reasonSummary"):
        lines.append("原因：%s" % view.get("reasonSummary"))
    lines.append("到期：%s" % view.get("expiresAtUtc"))
    return "\n".join(lines)


async def _persona_command(bridge: TsCoreBridge, rest: str) -> str:
    if not rest:
        entries = await asyncio.to_thread(bridge.list_personas)
        if not entries:
            return "（没有 persona 设定）"
        return "\n".join(
            "%s %s [%s] %s (prio=%s)" % (
                e.get("partition"), e.get("id"), e.get("key"), e.get("content"), e.get("priority")
            )
            for e in entries
        )
    parts = [p.strip() for p in rest.split("|")]
    op = parts[0]
    request: dict = {"actor": "jingjing_owner", "partition": "self"}
    if op == "加" and len(parts) >= 3:
        request.update({"action": "add", "key": parts[1], "content": parts[2]})
        if len(parts) >= 4 and parts[3]:
            request["priority"] = float(parts[3])
    elif op == "改" and len(parts) >= 3:
        request.update({"action": "edit", "id": parts[1], "content": parts[2]})
        if len(parts) >= 4 and parts[3]:
            request["priority"] = float(parts[3])
    elif op == "删" and len(parts) >= 2:
        request.update({"action": "delete", "id": parts[1]})
    elif op == "排" and len(parts) >= 2:
        request.update({"action": "reorder", "order": [x for x in parts[1].split(",") if x]})
    else:
        return "人格用法：/记忆 人格 加|key|content[|priority] / 改|id|content / 删|id / 排|id1,id2"
    result = await asyncio.to_thread(bridge.persona_apply, request)
    if not result.get("ok"):
        return "没改成：%s" % (result.get("reasonSummary") or result.get("reasonCode") or "未知原因")
    return "已更新 persona_self（owner）。"


def _working_text(plan: dict) -> str:
    lines = ["工作记忆：容量 %s，已占 %s，超员 %s" % (
        plan.get("capacity"), plan.get("occupied"), plan.get("overflow", 0)
    )]
    for e in plan.get("keep") or []:
        lines.append("● %s  activation=%.3f recent=%s tier=%s  %s" % (
            e.get("itemId"), float(e.get("activation") or 0), e.get("recentHits"),
            e.get("workingTier"), str(e.get("content") or "")[:50]))
    if plan.get("demote"):
        lines.append("待降级: " + ", ".join(plan.get("demote") or []))
    if plan.get("promote"):
        lines.append("待复出: " + ", ".join(plan.get("promote") or []))
    return "\n".join(lines)


def _flush_text(plan: list) -> str:
    if not plan:
        return "冲刷量全是 0，没有该处理的记忆。"
    lines = ["待冲刷 %d 条（/记忆 冲刷 确认 执行）：" % len(plan)]
    for p in plan[:20]:
        lines.append("%s · %s · pressure=%s · retention=%s · 积压=%s · %s" % (
            p.get("itemId"), p.get("action"), p.get("pressure"), p.get("retention"),
            p.get("flushAmount"), str(p.get("contentPreview") or "")[:50]))
    if len(plan) > 20:
        lines.append("…还有 %d 条" % (len(plan) - 20))
    return "\n".join(lines)


async def memory_command(plugin, arg: str, session_id: str = "") -> str:
    """处理 /记忆 <子命令>；main 已做 owner 门。"""
    bridge = plugin.bridge
    arg = (arg or "").strip()
    if arg == "" or arg == "状态":
        return _status_text(await _health(bridge))
    sub, _, rest = arg.partition(" ")
    rest = rest.strip()
    if sub in ("帮助", "help"):
        return USAGE
    if sub in ("搜索", "唤起"):
        if not rest:
            return "用法：/记忆 搜索 <关键词>"
        hits = await asyncio.to_thread(bridge.search, rest, 5)
        return (("唤起预览（只读；leakCheckerHealthy=false 时不会注入）\n" if sub == "唤起" else "") + _hits_text(hits))
    if sub == "待确认":
        entries = [e for e in await asyncio.to_thread(bridge.list_confirmations) if e.get("status") == "pending"]
        if not entries:
            return "没有待确认条目。"
        lines = ["待确认 %d 条（/记忆 看 <queueId>）" % len(entries)]
        for e in entries:
            lines.append("%s · %s · %s" % (e.get("id"), e.get("kind"), str(e.get("diff", {}).get("after", ""))[:60]))
        return "\n".join(lines)
    if sub == "看":
        if not rest:
            return "用法：/记忆 看 <queueId>"
        view = await asyncio.to_thread(bridge.get_confirmation_view, rest.split()[0])
        return _view_text(view) if view else "没有这个 queueId。"
    if sub == "确认":
        if not rest:
            return "用法：/记忆 确认 <queueId>"
        res = await asyncio.to_thread(bridge.approve_confirmation, rest.split()[0], OWNER_ACTOR)
        if res.get("ok"):
            return "已确认。%s" % (
                "itemId=%s sourceId=%s" % (res.get("itemId"), res.get("confirmedSourceId"))
            )
        return "没确认：%s" % (res.get("reasonSummary") or res.get("reasonCode") or "未知原因")
    if sub == "拒绝":
        if not rest:
            return "用法：/记忆 拒绝 <queueId> [原因]"
        parts = rest.split(" ", 1)
        res = await asyncio.to_thread(
            bridge.reject_confirmation, parts[0], OWNER_ACTOR,
            parts[1] if len(parts) > 1 else None,
        )
        if res.get("ok"):
            return "已拒绝 %s" % parts[0]
        return "没拒绝成：%s" % (res.get("reasonSummary") or res.get("reasonCode") or "未知原因")
    if sub == "压制":
        if not rest:
            return "用法：/记忆 压制 <topicSlot>"
        rec = await asyncio.to_thread(bridge.suppress_topic, rest)
        return "已压制 topicSlot=%s（suppressionId=%s）。可用 /记忆 自检 或桥接口核实。" % (
            rec.get("topicSlot"), rec.get("suppressionId")
        )
    if sub == "删除":
        if not rest:
            return "用法：/记忆 删除 <原文>"
        rec = await asyncio.to_thread(bridge.add_tombstone, rest)
        return "已写入墓碑：tombstoneId=%s" % rec.get("tombstoneId")
    if sub == "原话":
        srcs = await asyncio.to_thread(bridge.list_sources, rest, 8)
        if not srcs:
            return "（没有原文）"
        return "\n".join(
            "[%s] %s：%s" % (
                str(s.get("recordedAtUtc", ""))[11:16],
                s.get("speaker"),
                str(s.get("rawText", "")).replace("\n", " ")[:160],
            )
            for s in srcs
        )
    if sub == "人格":
        return await _persona_command(bridge, rest)
    if sub == "自检":
        health = await _health(bridge)
        chk = await asyncio.to_thread(bridge.self_check)
        return (_status_text(health) + "\nstatePath=%s" % health.get("statePath")
                + "\n自检 ok=%s · orphanSources=%s · invalidSpans=%s · orphanAccess=%s · auditUnaccounted=%s · eventSeqOk=%s\n%s"
                % (chk.get("ok"), chk.get("orphanSourceRefs"), chk.get("invalidEvidenceSpans"),
                   chk.get("orphanAccessLogEntries"), chk.get("auditUnaccounted"),
                   chk.get("eventSeqAtLeastMaxCreatedSeq"), json.dumps(chk.get("counts") or {}, ensure_ascii=False)))
    if sub == "导出":
        name = rest.strip() or ("memory_export_%s.md" % time.strftime("%Y%m%d_%H%M%S"))
        if Path(name).name != name or not name:
            return "导出文件名只能是纯文件名。"
        EXPORT_DIR.mkdir(parents=True, exist_ok=True)
        target = EXPORT_DIR / name
        if target.exists():
            return "已存在同名导出，不覆盖：%s" % target
        items = await asyncio.to_thread(bridge.list_items)
        text = _export_markdown(items)
        target.write_text(text, encoding="utf-8")
        return "已导出：%s（%d 条）" % (target, len(items))
    if sub == "链":
        try:
            limit = max(1, min(50, int(rest or 20)))
        except ValueError:
            limit = 20
        log = await asyncio.to_thread(bridge.get_commit_log, limit)
        lines = ["最近提交回执 %d 条 / 拒绝 %d 条（只读）" % (len(log.get("receipts") or []), len(log.get("rejections") or []))]
        for r in (log.get("receipts") or [])[:20]:
            lines.append("%s %s → %s%s%s" % (r.get("loggedAtUtc"), r.get("proposalId"), r.get("resultingStatus"),
                (" item=" + str(r.get("itemId"))) if r.get("itemId") else "",
                (" (" + str(r.get("reasonCode"))) + ")" if r.get("reasonCode") else ""))
        for e in (log.get("rejections") or [])[:20]:
            lines.append("%s 拒 %s：%s" % (e.get("timestampUtc"), e.get("reasonCode"), str(e.get("reasonSummary") or "")[:100]))
        return "\n".join(lines)
    if sub == "访问":
        try:
            limit = max(1, min(50, int(rest or 10)))
        except ValueError:
            limit = 10
        rows = await asyncio.to_thread(bridge.get_access_summary, limit)
        if not rows:
            return "没有访问记录（迁移前 access_count 已保留在条目里，可直接看 /记忆 搜索）。"
        return "\n".join("访问 %s 次 · %s%s · %s" % (r.get("accessCount"), r.get("itemId"),
            (" · " + str(r.get("lastAccessedAtUtc"))) if r.get("lastAccessedAtUtc") else " · seq=" + str(r.get("lastAccessSeq")),
            str(r.get("contentPreview") or "")[:80]) for r in rows)
    if sub == "容量":
        parts = rest.split()
        if not rest:
            return _working_text(await asyncio.to_thread(bridge.working_set))
        if parts and parts[0] == "确认":
            res = await asyncio.to_thread(bridge.working_rebalance, True)
            return ("工作记忆换班：降 %d 条（%s），升 %d 条（%s）。\n%s" % (
                len(res.get("demoted") or []), ", ".join(res.get("demoted") or []),
                len(res.get("promoted") or []), ", ".join(res.get("promoted") or []),
                _working_text(res)))
        try:
            n = int(parts[0])
        except (ValueError, IndexError):
            return "用法：/记忆 容量 [N|确认]"
        cap = await asyncio.to_thread(bridge.working_capacity, n)
        return "工作记忆容量已设为 %d。" % cap
    if sub == "冲刷":
        if rest.strip() == "确认":
            res = await asyncio.to_thread(bridge.flush, True)
            return ("已冲刷：降 %d 条，归档 %d 条。" % (
                len(res.get("demoted") or []), len(res.get("archived") or [])))
        return _flush_text(await asyncio.to_thread(bridge.flush_plan))
    if sub == "沉淀":
        res = await asyncio.to_thread(bridge.auto_sink, session_id)
        if res.get("created"):
            return "已自动沉淀摘要索引：itemId=%s" % res.get("itemId")
        return "这次没有新的原文可沉淀（%s）。" % (res.get("reason") or "unknown")
    if sub == "备份":
        name = rest.strip() or ("memory_commit_backup_%s.jsonl" % time.strftime("%Y%m%d_%H%M%S"))
        if Path(name).name != name or not name:
            return "备份文件名只能是纯文件名。"
        BACKUP_DIR.mkdir(parents=True, exist_ok=True)
        target = BACKUP_DIR / name
        if target.exists():
            return "已存在同名备份，不覆盖：%s" % target
        text = await asyncio.to_thread(bridge.export_backup)
        target.write_text(text, encoding="utf-8")
        return "已备份：%s（%d 字）" % (target, len(text))
    if sub == "导入":
        name = rest.strip()
        if not name or Path(name).name != name:
            return "用法：/记忆 导入 <backup文件名>"
        target = BACKUP_DIR / name
        if not target.exists():
            return "找不到备份：%s" % target
        res = await asyncio.to_thread(bridge.import_backup, target.read_text(encoding="utf-8"))
        return "已导入备份：%s（exportedAtUtc=%s）" % (name, res.get("exportedAtUtc"))
    return "不认识的子命令 %r。%s" % (sub, USAGE)


async def memory_search_text(plugin, query: str, limit: int = 5) -> str:
    if not (query or "").strip():
        return "请给出查询词。"
    hits = await asyncio.to_thread(plugin.bridge.search, query, int(limit))
    return _hits_text(hits)


async def memory_propose_text(
    plugin,
    event,
    content: str,
    candidate_kind: str = "experience",
    topic_slot: str = "general",
    reason: str = "",
    nominate: bool = False,
    importance_hint: float | None = None,
) -> str:
    bridge = plugin.bridge
    umo = str(getattr(event, "unified_msg_origin", "") or "")
    content = (content or "").strip()
    if not content:
        return "memory_propose 需要非空 content。"
    source = (getattr(plugin, "_last_sources", {}) or {}).get(umo)
    if not source:
        return "没有当前消息的 Source（需要先经过 on_llm_request），无法提案。"
    raw = source.get("rawText") or ""
    if not raw:
        return "当前 Source 没有原文，无法生成 evidence span。"
    snap = await asyncio.to_thread(bridge.capture_snapshot, None, "manual")
    proposal = {
        "runId": snap["runId"],
        "actorId": "astrbot-model",
        "actorType": "model",
        "inputSnapshotHash": snap["snapshotHash"],
        "candidateKind": candidate_kind,
        "subject": source.get("speaker") or "user",
        "topicSlot": topic_slot or "general",
        "content": content,
        "evidenceSpans": [
            {
                "sourceId": source["id"],
                "startOffset": 0,
                "endOffset": len(raw),
                "quotedText": raw,
            }
        ],
        "reason": reason or "model proposed through AstrBot memory_propose",
        "nominateForConfirm": bool(nominate),
        **({"importanceHint": importance_hint} if importance_hint is not None else {}),
    }
    result = await asyncio.to_thread(bridge.commit_proposal, proposal)
    receipt = result.get("receipt") or {}
    if receipt.get("accepted"):
        return "已提交提案：accepted=True status=%s itemId=%s queueId=%s reasonCode=%s" % (
            receipt.get("resultingStatus"), receipt.get("itemId"), receipt.get("queueId"), receipt.get("reasonCode")
        )
    return "提案被拒：%s %s（proposalId=%s）" % (
        receipt.get("reasonCode"), receipt.get("reasonSummary"), receipt.get("proposalId")
    )


# ---------------------------------------------------------------------------
# main.py 的薄入口：所有门、异常与日志都放在这里（main 不承担逻辑）。
# ---------------------------------------------------------------------------

async def handle_request_safe(plugin, event, req):
    if not is_owner(event) and not is_group(event):
        return {}
    try:
        return await handle_request(plugin, event, req, sender_of, is_group, is_owner)
    except Exception as e:
        _LOG.warning("[记忆账本 TS] 注入失败: %r", e)
        return {}


async def handle_response_safe(plugin, event, resp):
    if not is_owner(event) and not is_group(event):
        return None
    try:
        result = await handle_response(plugin, event, resp, sender_of, is_group, is_owner)
        await _maybe_auto_sink(plugin, event)
        return result
    except Exception as e:
        _LOG.warning("[记忆账本 TS] 回复落链失败: %r", e)
        return None


async def _maybe_auto_sink(plugin, event):
    raw = os.environ.get("JJ_MEMORY_AUTO_SINK_EVERY", "0").strip()
    try:
        every = max(0, int(raw or 0))
    except ValueError:
        every = 0
    if every <= 0:
        return
    counts = getattr(plugin, "_auto_sink_turns", None)
    if counts is None:
        counts = {}
        plugin._auto_sink_turns = counts
    umo = str(getattr(event, "unified_msg_origin", "") or "")
    counts[umo] = counts.get(umo, 0) + 1
    if counts[umo] % every == 0:
        await asyncio.to_thread(plugin.bridge.auto_sink, umo)


async def run_command(plugin, event):
    if not is_owner(event):
        return OWNER_DENY_TEXT
    try:
        return await memory_command(plugin, arg_after(event), str(getattr(event, "unified_msg_origin", "") or ""))
    except Exception as e:
        _LOG.warning("[记忆账本 TS] /记忆 失败: %r", e)
        return "记忆命令失败：%s" % e


async def run_memory_search(plugin, event, query, limit=5):
    if not is_owner(event):
        return OWNER_DENY_TEXT
    try:
        return await memory_search_text(plugin, query, limit)
    except Exception as e:
        _LOG.warning("[记忆账本 TS] memory_search 失败: %r", e)
        return "记忆搜索失败：%s" % e


async def run_memory_propose(plugin, event, content, candidate_kind="experience",
                             topic_slot="general", reason="", nominate=False):
    if not is_owner(event):
        return OWNER_DENY_TEXT
    try:
        return await memory_propose_text(plugin, event, content, candidate_kind,
                                         topic_slot, reason, nominate)
    except Exception as e:
        _LOG.warning("[记忆账本 TS] memory_propose 失败: %r", e)
        return "记忆提案失败：%s" % e


async def memory_write_text(plugin, event, content, tags="", level="day", importance=0.5):
    text = (content or "").strip()
    if not text:
        return "memory_write 需要非空 content。"
    tag_list = [x.strip() for x in re.split(r"[,，、;；\s]+", str(tags or "")) if x.strip()]
    topic = next((x for x in tag_list if not x.startswith("type:")), "general")
    if str(level or "day") not in ("topic", "day", "week", "month", "quarter", "year"):
        level = "day"
    try:
        hint = max(0.0, min(1.0, float(importance)))
    except (TypeError, ValueError):
        hint = 0.5
    out = await memory_propose_text(plugin, event, text, "experience", topic[:80],
                                    "legacy memory_write; level=%s; tags=%s" % (level, tags or ""),
                                    False, hint)
    if any(x.startswith("type:") for x in tag_list):
        out += "；提醒：type: 前缀是内部标记，不参与建图。"
    return out


async def memory_forget_text(plugin, event, memory_id, reason=""):
    mid = str(memory_id or "").strip()
    if not mid:
        return "memory_forget 需要 memory_id。"
    res = await asyncio.to_thread(plugin.bridge.forget_item, mid, str(reason or ""))
    return "已遗忘 %s（tombstoneId=%s）" % (res.get("itemId"), res.get("tombstoneId"))


async def memory_deny_text(plugin, event, memory_id, why):
    mid = str(memory_id or "").strip()
    if not mid:
        return "memory_deny 需要 memory_id。"
    if not str(why or "").strip():
        return "memory_deny 需要 why（用户否认的原话或理由）。"
    res = await asyncio.to_thread(plugin.bridge.deny_item, mid, str(why)[:200])
    return "已标记 %s 为 contested（不再主动提起，不删除）。" % res.get("itemId")


async def memory_profile_text(plugin, event, fact, category="event", visibility="private"):
    fact = (fact or "").strip()
    if not fact:
        return "memory_profile 需要非空 fact。"
    if str(visibility or "private") not in ("private", "public"):
        return "visibility 只能是 private/public。"
    cat = str(category or "event").strip() or "event"
    return await memory_propose_text(plugin, event, fact, "profile", ("profile:%s" % cat)[:80],
                                     "legacy memory_profile; category=%s" % cat, False)


async def memory_persona_text(plugin, event, action="list", id="", content="", priority=None):
    act = str(action or "list").strip().lower()
    if act == "list":
        entries = await asyncio.to_thread(plugin.bridge.list_personas)
        rows = [e for e in entries if e.get("partition") == "self"]
        if not rows:
            return "还没有任何自我设定。"
        return "\n".join("%s · 权重 %s · %s" % (e.get("id"), e.get("priority", 0), e.get("content", ""))
                          for e in rows)
    if act in ("add", "update", "remove", "edit", "delete"):
        return "模型无权改 persona_self；请 owner 用 /记忆 人格 加|改|删。"
    return "不认识的 action：%s，只能 list / add / update / remove。" % act


def _legacy_tool_error(name, exc):
    _LOG.warning("[记忆账本 TS] %s 失败: %r", name, exc)
    return "记忆工具失败：%s" % exc


async def run_memory_write(plugin, event, content, tags="", level="day", importance=0.5):
    if not is_owner(event):
        return OWNER_DENY_TEXT
    try:
        return await memory_write_text(plugin, event, content, tags, level, importance)
    except Exception as e:
        return _legacy_tool_error("memory_write", e)


async def run_memory_forget(plugin, event, memory_id, reason=""):
    if not is_owner(event):
        return OWNER_DENY_TEXT
    try:
        return await memory_forget_text(plugin, event, memory_id, reason)
    except Exception as e:
        return _legacy_tool_error("memory_forget", e)


async def run_memory_deny(plugin, event, memory_id, why):
    if not is_owner(event):
        return OWNER_DENY_TEXT
    try:
        return await memory_deny_text(plugin, event, memory_id, why)
    except Exception as e:
        return _legacy_tool_error("memory_deny", e)


async def run_memory_profile(plugin, event, fact, category="event", visibility="private"):
    if not is_owner(event):
        return OWNER_DENY_TEXT
    try:
        return await memory_profile_text(plugin, event, fact, category, visibility)
    except Exception as e:
        return _legacy_tool_error("memory_profile", e)


async def run_memory_persona(plugin, event, action="list", id="", content="", priority=None):
    if not is_owner(event):
        return OWNER_DENY_TEXT
    try:
        return await memory_persona_text(plugin, event, action, id, content, priority)
    except Exception as e:
        return _legacy_tool_error("memory_persona", e)


def close_bridge(plugin) -> None:
    try:
        plugin.bridge.close()
    except Exception as e:
        _LOG.warning("[记忆账本 TS] 关闭 bridge 失败: %r", e)
