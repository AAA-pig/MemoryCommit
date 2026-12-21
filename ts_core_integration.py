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
    from .ts_core_bridge import TsCoreBridge, build_astrbot_egress_context, build_astrbot_source, _event_message_id
except ImportError:  # 平铺测试导入
    from ts_core_bridge import TsCoreBridge, build_astrbot_egress_context, build_astrbot_source, _event_message_id

_LOG = logging.getLogger("astrbot_plugin_memory_commit")
OWNER_ACTOR = {"id": "owner", "isOwner": True, "authenticated": True}
OWNER_DELETION_ACTOR = {**OWNER_ACTOR, "channelType": "owner_dm"}
_ROOT = os.environ.get("JJ_STORAGE_ROOT", "").strip() or "D:\\jingjingMemory"
DATA_DIR = Path(os.environ.get("JJ_MEMORY_DIR", "").strip() or _ROOT)
OWNERS_FILE = DATA_DIR / "owners.json"
BACKUP_DIR = DATA_DIR / "backup"
EXPORT_DIR = DATA_DIR / "exports"
OWNER_UMOS = frozenset(x.strip() for x in os.environ.get("JJ_MEMORY_OWNERS", "").split(",") if x.strip())
_OWNERS_CACHE: dict = {"text": None, "umos": OWNER_UMOS}
OWNER_DENY_TEXT = "不可用：记忆账本只在用户和助手的私聊里开放。"
# Frozen v1 config defaults; JJ_MEMORY_* env overrides remain highest precedence.
def _load_injection_defaults() -> tuple[int, int, float]:
    fallback = (4, 420, 25)
    configured = os.environ.get("JJ_MEMORY_RETRIEVAL_CONFIG", "").strip()
    path = Path(configured) if configured else Path(__file__).resolve().parent / "memorycommit" / "config" / "retrieval-injection.v1.json"
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return 4, 420, 25.0
    try:
        if raw.get("schema") != "memorycommit-retrieval-injection/v1" or raw.get("version") != 1:
            return 4, 420, 25.0
        injection = raw.get("injection") or {}
        slots, max_chars, cooldown = int(injection["slots"]), int(injection["max_chars"]), float(injection["cooldown_minutes"])
        if slots < 1 or max_chars < 1 or cooldown < 0:
            return 4, 420, 25.0
        return slots, max_chars, cooldown
    except (KeyError, TypeError, ValueError):
        return 4, 420, 25.0


_DEFAULT_INJECT = _load_injection_defaults()
try:
    INJECT_SLOTS = max(1, int(os.environ.get("JJ_MEMORY_INJECT_SLOTS", str(_DEFAULT_INJECT[0])) or _DEFAULT_INJECT[0]))
    INJECT_MAX_CHARS = max(80, int(os.environ.get("JJ_MEMORY_INJECT_MAX_CHARS", str(_DEFAULT_INJECT[1])) or _DEFAULT_INJECT[1]))
    INJECT_COOLDOWN_MINUTES = max(0.0, float(os.environ.get("JJ_MEMORY_INJECT_COOLDOWN_MINUTES", str(_DEFAULT_INJECT[2])) or _DEFAULT_INJECT[2]))
except ValueError:
    INJECT_SLOTS, INJECT_MAX_CHARS, INJECT_COOLDOWN_MINUTES = _DEFAULT_INJECT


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


def _is_group_umo(umo: object) -> bool:
    """AstrBot's GroupMessage marker, matched case-insensitively for isolation."""
    return "groupmessage" in str(umo or "").lower()


def is_owner(event) -> bool:
    # A UMO is a conversation, not a person. Every group member shares it, so a
    # GroupMessage UMO must never grant owner commands/tools, even if configured.
    if _is_group_umo(getattr(event, "unified_msg_origin", "")):
        return False
    return event.unified_msg_origin in _load_owners()


def is_group(event) -> bool:
    return _is_group_umo(event.unified_msg_origin)


def arg_after(event) -> str:
    raw = (event.get_message_str() or "").strip()
    parts = raw.split(None, 1)
    return parts[1].strip() if len(parts) > 1 else ""


def _event_sender_value(event, attr: str, getter: str, nested: str) -> str:
    value = getattr(event, attr, None)
    if not value:
        fn = getattr(event, getter, None)
        if callable(fn):
            try:
                value = fn()
            except Exception:
                value = None
    if not value:
        value = getattr(getattr(getattr(event, "message_obj", None), "sender", None), nested, None)
    return str(value or "").strip()


def sender_of(event) -> tuple:
    sid = _event_sender_value(event, "sender_id", "get_sender_id", "user_id")
    name = _event_sender_value(event, "sender_name", "get_sender_name", "nickname")
    return sid[:64], name[:64]
USAGE = (
    "用法：/记忆 [状态|搜索 <关键词>|待确认|候选|确认候选 <id1,id2>|看 <queueId>|确认 <queueId>|批量确认 <id1,id2>|"
    "拒绝 <queueId> [原因]|误报 [passageKey] [说明]|旧档 <关键词>|压制 <topicSlot>|删除 <原文>(=清除请求)|待清除|确认清除 <request_id>|远程D1 [开|关]|远程提取 [开|关]|计划 [加 <dueISO> <expiresISO> <内容>|取消 <id>|开|关]|监督|原话 [关键词]|人格 ...|"
    "容量 [N|确认]|冲刷 [确认]|沉淀|做梦 [small|large]|备份 [文件名]|导入 <文件名>|链 [N]|访问 [N]|导出 [文件名]|唤起 <关键词>|自检|帮助]"
)

_HOUSEKEEPING_INTERVAL_S = 300.0
_last_housekeeping: dict = {}
INJECT_LOG_ROTATE_LINES = 5000
_inject_log_lines: dict = {}


def _inject_log_path(bridge) -> Path | None:
    raw = os.environ.get("JJ_MEMORY_INJECT_LOG", "").strip()
    if raw:
        return Path(raw)
    state = str(getattr(bridge, "state_path", "") or "")
    return (Path(state).parent / "logs" / "inject-log.jsonl") if state else None


def _log_injection(bridge, text: str, result: dict) -> None:
    """系统级注入观测：只记计数/route/预算，不写正文；5000 行轮转，失败不挡聊天。"""
    try:
        path = _inject_log_path(bridge)
        if path is None:
            return
        ret = result.get("retrieval") or {}
        selected = ret.get("selectedIds") or []
        withheld = ret.get("withheldItemIds") or []
        stats = result.get("injectionBudget") or {}
        hit_count = int(ret.get("hitCount") or 0)
        rendered = len(selected)
        line = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime()),
            "outcome": "injected" if rendered > 0 else ("empty_prompt" if not str(text or "").strip() else "no_hit"),
            "query_len": len(str(text or "")),
            "budget": int(INJECT_MAX_CHARS),
            "inject_slots": int(INJECT_SLOTS),
            "route": str(ret.get("route") or "none"),
            "query_used": bool(ret.get("queryUsed")),
            "hit_count": hit_count,
            "rendered": rendered,
            "withheld": len(withheld),
            "dropped": max(0, hit_count - rendered - len(withheld)),
            "chars": len(str(result.get("promptBlock") or "")),
            "guard_active": bool(result.get("guardActive")),
            **{k: stats[k] for k in ("eligible", "selected", "skippedCooldown", "skippedSlots", "skippedBudget", "chars") if k in stats},
        }
        path.parent.mkdir(parents=True, exist_ok=True)
        key = str(path)
        count = _inject_log_lines.get(key)
        if count is None:
            count = sum(1 for _ in path.open(encoding="utf-8")) if path.exists() else 0
        count += 1
        if count > INJECT_LOG_ROTATE_LINES:
            backup = path.with_suffix(".1.jsonl")
            if backup.exists():
                backup.unlink()
            os.replace(str(path), str(backup))
            count = 1
        with path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(line, ensure_ascii=False) + "\n")
        _inject_log_lines[key] = count
    except Exception as e:
        _LOG.warning("[记忆账本 TS] 注入观测日志写失败: %r", e)

_DEGRADED_WARNING_INTERVAL_S = 600.0
_last_degraded_warning: dict = {}


def _warn_degraded_once(umo: str) -> None:
    now = time.monotonic()
    last = _last_degraded_warning.get(umo)
    if last is not None and now - float(last) < _DEGRADED_WARNING_INTERVAL_S:
        return
    _last_degraded_warning[umo] = now
    _LOG.warning("[记忆账本 TS] 候选回复出口检查降级：仅确定性规则（umo=%s）", umo)

async def _is_roleplay(bridge, umo: str) -> bool:
    fn = getattr(bridge, "is_roleplay", None)
    if fn is None:
        return False
    try:
        return bool(await asyncio.to_thread(fn, umo))
    except Exception as e:
        _LOG.warning("[记忆账本 TS] 读取扮演状态失败: %r", e)
        return False


async def _housekeeping(bridge) -> None:
    """每 5 分钟最多一次：到期 [C] 默认拒绝 + 过期假设归档。"""
    key = str(getattr(bridge, "state_path", "") or id(bridge))
    now = time.monotonic()
    last = _last_housekeeping.get(key)
    if last is not None and now - float(last) < _HOUSEKEEPING_INTERVAL_S:
        return
    _last_housekeeping[key] = now
    for method in ("expire_confirmations", "expire_hypotheses"):
        fn = getattr(bridge, method, None)
        if fn is None:
            continue
        try:
            await asyncio.to_thread(fn)
        except Exception as e:
            _LOG.warning("[记忆账本 TS] %s 失败: %r", method, e)
    dream_tick = getattr(bridge, "dreaming_tick", None)
    if dream_tick is not None:
        raw_interval = os.environ.get("JJ_MEMORY_DREAM_INTERVAL_MINUTES", "360").strip()
        try:
            dream_interval = float(raw_interval or 360)
        except ValueError:
            dream_interval = 360.0
        if dream_interval > 0:
            dream_cycle = os.environ.get("JJ_MEMORY_DREAM_CYCLE", "small").strip().lower()
            if dream_cycle not in ("small", "large"):
                dream_cycle = "small"
            try:
                await asyncio.to_thread(dream_tick, dream_interval, False, dream_cycle)
            except Exception as e:
                _LOG.warning("[记忆账本 TS] dreaming_tick 失败: %r", e)
    await _maybe_schedule_retrieval_eval(bridge)
    await _maybe_rebalance_working(bridge)
    await _maybe_daily_maintenance(bridge)


_WORKING_REBALANCE_COOLDOWN_S = 6 * 3600.0
_last_working_rebalance: dict = {}


async def _maybe_rebalance_working(bridge) -> None:
    """旧版每日维护的 TS 接回：有冷却，没超员时 Core 自己什么也不做。"""
    fn = getattr(bridge, "working_rebalance", None)
    if fn is None:
        return
    key = str(getattr(bridge, "state_path", "") or id(bridge))
    now = time.monotonic()
    last = _last_working_rebalance.get(key)
    if last is not None and now - float(last) < _WORKING_REBALANCE_COOLDOWN_S:
        return
    try:
        await asyncio.to_thread(fn, True)
    except Exception as e:
        _LOG.warning("[记忆账本 TS] 自动工作记忆换班失败: %r", e)
        return
    _last_working_rebalance[key] = now


_RETRIEVAL_EVAL_TASKS: set = set()
_retrieval_eval_attempts: dict = {}


def _retrieval_eval_interval_seconds() -> float:
    raw = os.environ.get("JJ_MEMORY_RETRIEVAL_EVAL_INTERVAL_HOURS", "24").strip()
    try:
        hours = float(raw or 24)
    except ValueError:
        hours = 24.0
    return max(0.0, hours) * 3600.0


def _retrieval_eval_done(task) -> None:
    _RETRIEVAL_EVAL_TASKS.discard(task)
    try:
        error = task.exception()
    except asyncio.CancelledError:
        return
    if error is not None:
        _LOG.warning("[记忆账本 TS] retrieval_eval 后台任务失败: %r", error)


async def _maybe_schedule_retrieval_eval(bridge) -> None:
    """Throttled background eval only; uses a state copy and never blocks a reply."""
    interval = _retrieval_eval_interval_seconds()
    if interval <= 0:
        return
    state_path = str(getattr(bridge, "state_path", "") or "")
    if not state_path:
        return
    try:
        retrieval_eval = _import_retrieval_eval()
        eval_dir = retrieval_eval.default_eval_dir(state_path)
        if not retrieval_eval.load_golden_cases(eval_dir):
            return  # selfEcho alone is not a quality Recall; do not schedule an unfallible job
        last = retrieval_eval.last_run_epoch(state_path)
    except Exception as e:
        _LOG.warning("[记忆账本 TS] retrieval_eval 准备失败: %r", e)
        return
    now = time.time()
    last_attempt = float(_retrieval_eval_attempts.get(state_path, 0.0))
    if (last is not None and now - last < interval) or now - last_attempt < interval:
        return
    _retrieval_eval_attempts[state_path] = now
    raw_sample = os.environ.get("JJ_MEMORY_RETRIEVAL_EVAL_SAMPLE", "30").strip()
    try:
        sample = max(1, int(raw_sample or 30))
    except ValueError:
        sample = 30
    task = asyncio.create_task(asyncio.to_thread(retrieval_eval.run_retrieval_eval, state_path, sample=sample))
    _RETRIEVAL_EVAL_TASKS.add(task)
    task.add_done_callback(_retrieval_eval_done)


def _import_retrieval_eval():
    """Load the plugin-local module even when AstrBot does not put its dir on sys.path."""
    import sys
    plugin_dir = os.path.dirname(os.path.abspath(__file__))
    if plugin_dir not in sys.path:
        sys.path.insert(0, plugin_dir)
    import retrieval_eval
    return retrieval_eval


def make_bridge() -> TsCoreBridge:
    return TsCoreBridge.from_env()


def _sender_of(event: Any):
    sid = str(getattr(event, "sender_id", "") or "").strip()
    name = str(getattr(event, "sender_name", "") or "").strip()
    return sid[:64], name[:64]


async def _health(bridge: TsCoreBridge) -> dict:
    return await asyncio.to_thread(bridge.health)


def _safe_speaker_label(value: str) -> str:
    return " ".join(str(value or "").split())[:64].replace("[", "［").replace("]", "］")


def _history_content_text(content: Any) -> str:
    """Flatten AstrBot message content parts to text; hidden think is not history."""
    if isinstance(content, str):
        return content
    if isinstance(content, dict):
        content = [content]
    if not isinstance(content, list):
        return ""
    parts = []
    for part in content:
        if isinstance(part, str):
            if part:
                parts.append(part)
        elif isinstance(part, dict) and part.get("type") == "text":
            text = part.get("text")
            if isinstance(text, str) and text:
                parts.append(text)
    return "\n".join(parts)


def _astrbot_history(req, sender_id: str = "", sender_name: str = "", group: bool = False) -> list:
    raw = getattr(req, "contexts", None)
    if not isinstance(raw, list):
        return []
    history = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        role = item.get("role")
        content = _history_content_text(item.get("content"))
        if role not in ("system", "user", "assistant", "tool") or not content:
            continue
        prefix = ""
        if role == "assistant":
            prefix = "[说话人: 助手（自己）] "
        elif role == "user" and not group and (sender_id or sender_name):
            sid = _safe_speaker_label(sender_id)
            sname = _safe_speaker_label(sender_name)
            who = sname if not sid else (f"{sname} (id={sid})" if sname else sid)
            prefix = f"[说话人: {who}] "
        if prefix and not content.lstrip().startswith(prefix):
            content = prefix + content
        history.append({"role": role, "content": content})
    return history


def _event_memory_text(event: Any) -> str:
    """Prefer the outline so an AstrBot Reply component is not lost."""
    getter = getattr(event, "get_message_outline", None)
    if callable(getter):
        try:
            outline = str(getter() or "")
            if outline.strip():
                return outline
        except Exception:
            pass
    return str(event.get_message_str() or "")


def _context_token_budget() -> int:
    raw = os.environ.get("JJ_MEMORY_CONTEXT_TOKEN_BUDGET", "4096")
    try:
        return max(64, int(raw or 4096))
    except (TypeError, ValueError):
        return 4096


async def handle_request(plugin, event, req, sender_of, is_group, is_owner) -> dict:
    """on_llm_request：交给 TS ConversationRuntime 决定窗口、检索、出口与注入。"""
    bridge = plugin.bridge
    await _housekeeping(bridge)
    umo = str(getattr(event, "unified_msg_origin", "") or "")
    text = _event_memory_text(event)
    record_group = os.environ.get("JJ_MEMORY_RECORD_GROUP", "0").strip() == "1"
    record_source = not (is_group(event) and not is_owner(event) and not record_group)
    sender_id, sender_name = sender_of(event)
    message_id = _event_message_id(event)
    source = None
    if text and record_source:
        roleplay = await _is_roleplay(bridge, umo)
        source = build_astrbot_source(
            umo=umo,
            sender_id=sender_id,
            text=text,
            sender_name=sender_name,
            role="user",
            message_id=message_id,
            group=is_group(event),
            owner=is_owner(event),
            frame="roleplay" if roleplay else "literal",
            is_roleplay=roleplay,
        )
    health = await _health(bridge)
    ctx = build_astrbot_egress_context(
        umo=umo,
        sender_id=sender_id,
        group=is_group(event),
        owner=is_owner(event),
        leak_checker_healthy=bool(health.get("leakCheckerHealthy")),
    )
    payload = {
        "sessionId": umo,
        "text": text,
        "context": ctx,
        "history": _astrbot_history(req, sender_id, sender_name, is_group(event)),
        "contextTokenBudget": _context_token_budget(),
        "injection": {
            "slots": INJECT_SLOTS,
            "maxChars": INJECT_MAX_CHARS,
            "cooldownMinutes": INJECT_COOLDOWN_MINUTES,
        },
        "messageId": message_id,
    }
    if source is not None:
        payload["source"] = source
    result = await asyncio.to_thread(bridge.conversation_request, payload)
    _log_injection(bridge, text, result)
    block = result.get("promptBlock") or ""
    if block:
        base = getattr(req, "system_prompt", "") or ""
        req.system_prompt = (base + "\n\n" + block) if base else block
    if not is_group(event) and is_owner(event) and umo:
        try:
            due = await asyncio.to_thread(bridge.claim_due_follow_ups, umo)
        except Exception as e:
            _LOG.warning("[记忆账本 TS] claim_due_follow_ups 失败: %r", e)
            due = {}
        claimed = due.get("claimed") or []
        if claimed:
            follow_block = "\n".join(
                "[owner 显式计划 %s · due %s] %s" % (
                    plan.get("id"), plan.get("dueAtUtc"), str(plan.get("content") or ""))
                for plan in claimed
            )
            base = getattr(req, "system_prompt", "") or ""
            req.system_prompt = (base + "\n\n" + follow_block) if base else follow_block
    # Do NOT assign result["window"].messages back to req.contexts: AstrBot
    # initializes run_context.messages from req.contexts and saves that list
    # to conversations.history, so overwriting it permanently truncates chat history.
    guards = getattr(plugin, "_pending_guard", None)
    if guards is None:
        guards = {}
        plugin._pending_guard = guards
    if result.get("guardActive") is True:
        guards[umo] = True
    else:
        guards.pop(umo, None)
    return result


async def handle_response(plugin, event, resp, sender_of, is_group, is_owner) -> dict | None:
    """on_llm_response：TS 做泄漏闸、落链并返回最终文本。"""
    bridge = plugin.bridge
    text = (getattr(resp, "completion_text", "") or "").strip()
    if not text:
        return None
    umo = str(getattr(event, "unified_msg_origin", "") or "")
    guards = getattr(plugin, "_pending_guard", None) or {}
    had_guard = bool(guards.pop(umo, False))
    record_assistant = not (is_group(event) and not is_owner(event) and os.environ.get("JJ_MEMORY_RECORD_GROUP", "0").strip() != "1")
    sender_id, sender_name = sender_of(event)
    roleplay = await _is_roleplay(bridge, umo) if record_assistant else False
    source = None
    if record_assistant:
        source = build_astrbot_source(
            umo=umo,
            sender_id=sender_id,
            text=text,
            sender_name=sender_name,
            role="assistant",
            message_id=_event_message_id(event),
            group=is_group(event),
            owner=is_owner(event),
            frame="roleplay" if roleplay else "literal",
            is_roleplay=roleplay,
        )
    request = {"sessionId": umo, "text": text}
    if source is not None:
        request["source"] = source
    try:
        result = await asyncio.to_thread(bridge.conversation_response, request)
    except Exception as e:
        if had_guard:
            _LOG.warning("[记忆账本 TS] 候选回复出口检查失败，改用安全回复: %r", e)
            try:
                resp.completion_text = "我现在不方便回答这个问题。"
            except Exception:
                pass
            if source is not None:
                safe_source = dict(source)
                safe_source["rawText"] = "我现在不方便回答这个问题。"
                try:
                    return await asyncio.to_thread(
                        bridge.conversation_response,
                        {"sessionId": umo, "text": safe_source["rawText"], "source": safe_source},
                    )
                except Exception:
                    return None
            return None
        raise
    if result.get("degraded") is True:
        _warn_degraded_once(umo)
    final_text = str(result.get("text") or text)
    if final_text != text:
        try:
            resp.completion_text = final_text
        except Exception:
            pass
    passage = result.get("passageKey")
    if result.get("blocked") and passage:
        passages = getattr(plugin, "_last_block_passage", None)
        if passages is None:
            passages = {}
            plugin._last_block_passage = passages
        passages[umo] = passage
    return result


def _status_text(health: dict) -> str:
    model = "已接入" if bool(health.get("leakCheckerHealthy")) else "未接入（注入照常；候选回复检查=仅确定性规则）"
    return (
        "记忆引擎：TS Core（唯一引擎）\n"
        "来源 %d 条 · 条目 %d 条 · 待确认 %d 条 · 拒绝记录 %d 条\n"
        "本地模型=%s · 墓碑回放完成=%s"
        % (
            int(health.get("sourceCount") or 0),
            int(health.get("itemCount") or 0),
            int(health.get("pendingConfirmationCount") or 0),
            int(health.get("rejectionCount") or 0),
            model,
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
        if h.get("speakerLabels"):
            lines[-1] += " · 说话人: " + " / ".join(str(x) for x in h["speakerLabels"])
    return "\n".join(lines)


def _speaker_label(source: dict) -> str:
    speaker = str(source.get("speaker") or "").strip()
    name = _safe_speaker_label(str(source.get("speakerName") or ""))
    if speaker == "assistant":
        return "助手（自己）"
    if speaker and speaker not in ("user", "unknown"):
        return "%s (id=%s)" % (name, _safe_speaker_label(speaker)) if name else "id=%s" % _safe_speaker_label(speaker)
    return "未记录"


async def _attach_speaker_labels(bridge, hits: list) -> list:
    """Add each hit's source-level speaker ID/name to the read-only search display."""
    cache = {}
    out = []
    for h in hits:
        item = h.get("item") or {}
        ids = []
        for span in item.get("evidenceSpans") or []:
            if isinstance(span, dict) and span.get("sourceId"):
                ids.append(str(span["sourceId"]))
        for source_id in item.get("supportingSourceIds") or []:
            ids.append(str(source_id))
        labels = []
        for source_id in dict.fromkeys(ids):
            if source_id not in cache:
                try:
                    cache[source_id] = await asyncio.to_thread(bridge.get_source, source_id)
                except Exception:
                    cache[source_id] = None
            source = cache[source_id]
            if isinstance(source, dict):
                label = _speaker_label(source)
                if label not in labels:
                    labels.append(label)
        out.append({**h, "speakerLabels": labels or ["未记录"]})
    return out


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


def _candidate_text(items: list) -> str:
    candidates = [it for it in items if it.get("status") == "candidate"]
    if not candidates:
        return "没有候选记忆。"
    lines = ["候选记忆 %d 条（owner 确认前不会自动转正；/记忆 确认候选 <id1,id2>）" % len(candidates)]
    for it in candidates[:30]:
        lines.append("%s · %s · %s" % (
            it.get("id"), it.get("kind"),
            str(it.get("content") or "").replace("\n", " ")[:80]))
    if len(candidates) > 30:
        lines.append("…还有 %d 条" % (len(candidates) - 30))
    return "\n".join(lines)


async def memory_command(plugin, arg: str, session_id: str = "") -> str:
    """处理 /记忆 <子命令>；main 已做 owner 门，group session 这里再拒一次。"""
    if _is_group_umo(session_id):
        return OWNER_DENY_TEXT
    bridge = plugin.bridge
    arg = (arg or "").strip()
    if arg == "" or arg == "状态":
        out = _status_text(await _health(bridge))
        try:
            items = await asyncio.to_thread(bridge.list_items)
            count = sum(1 for it in items if it.get("status") == "candidate")
            if count:
                out += "\n候选 %d 条待 owner 确认（/记忆 候选）" % count
        except Exception:
            pass
        return out
    sub, _, rest = arg.partition(" ")
    rest = rest.strip()
    if sub in ("帮助", "help"):
        return USAGE
    if sub == "搜索":
        if not rest:
            return "用法：/记忆 搜索 <关键词>"
        return await memory_search_text(plugin, rest, 5)
    if sub == "唤起":
        if not rest:
            return "用法：/记忆 搜索 <关键词>"
        hits = await asyncio.to_thread(bridge.search, rest, 5)
        hits = await _attach_speaker_labels(bridge, hits)
        return "唤起预览（只读预览，不注入）\n" + _hits_text(hits)
    if sub == "待确认":
        entries = [e for e in await asyncio.to_thread(bridge.list_confirmations) if e.get("status") == "pending"]
        candidates = [it for it in await asyncio.to_thread(bridge.list_items) if it.get("status") == "candidate"]
        if not entries:
            return ("没有待确认提案条目。\n" + _candidate_text(candidates)) if candidates else "没有待确认条目。"
        lines = ["待确认 %d 条（/记忆 看 <queueId>）" % len(entries)]
        for e in entries:
            lines.append("%s · %s · %s" % (e.get("id"), e.get("kind"), str(e.get("diff", {}).get("after", ""))[:60]))
        if candidates:
            lines.append("另有候选记忆 %d 条（/记忆 候选）" % len(candidates))
        return "\n".join(lines)
    if sub == "候选":
        items = await asyncio.to_thread(bridge.list_items)
        return _candidate_text(items)
    if sub == "确认候选":
        ids = [x for x in re.split(r"[\s,，]+", rest) if x]
        if not ids:
            return "用法：/记忆 确认候选 <id1,id2>"
        if len(ids) > 50:
            return "一次最多确认 50 条候选，请分批。"
        res = await asyncio.to_thread(bridge.promote_candidates, ids, "owner-confirmed-candidates")
        promoted = res.get("promotedIds") or []
        skipped = res.get("skipped") or []
        lines = []
        if promoted:
            lines.append("已确认候选 %d 条（auditId=%s）" % (len(promoted), res.get("auditId") or "-"))
        for miss in skipped[:10]:
            lines.append("跳过 %s：%s" % (miss.get("itemId"), miss.get("reason")))
        if not lines:
            return "没有确认任何候选。"
        return "\n".join(lines)
    if sub == "看":
        if not rest:
            return "用法：/记忆 看 <queueId>"
        view = await asyncio.to_thread(bridge.get_confirmation_view, rest.split()[0])
        return _view_text(view) if view else "没有这个 queueId。"
    if sub in ("确认", "批量确认"):
        ids = [x for x in re.split(r"[\s,，]+", rest) if x]
        if not ids:
            return "用法：/记忆 确认 <queueId> 或 /记忆 批量确认 <id1,id2>"
        if sub == "确认" and len(ids) == 1:
            res = await asyncio.to_thread(bridge.approve_confirmation, ids[0], OWNER_ACTOR)
            if res.get("ok"):
                return "已确认。%s" % (
                    "itemId=%s sourceId=%s" % (res.get("itemId"), res.get("confirmedSourceId"))
                )
            return "没确认：%s" % (res.get("reasonSummary") or res.get("reasonCode") or "未知原因")
        if len(ids) < 2:
            return "批量确认至少需要两个 queueId。"
        try:
            results = await asyncio.to_thread(bridge.approve_confirmations, ids, OWNER_ACTOR)
        except Exception as e:
            return "没批量确认（全部回滚）：%s" % e
        ok = [x for x in results if x.get("ok")]
        if len(ok) == len(ids):
            return "已批量确认 %d 条。" % len(ok)
        fails = ["%s: %s" % (x.get("queueId"), x.get("reasonSummary") or x.get("reasonCode") or "未知原因")
                 for x in results if not x.get("ok")]
        return "批量确认完成：成功 %d/%d；%s" % (len(ok), len(ids), "; ".join(fails))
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
    if sub == "误报":
        parts = rest.split(None, 1)
        key = parts[0] if parts else ""
        if not key:
            blocks = await asyncio.to_thread(bridge.list_leak_blocks, 10)
            if not blocks:
                return "没有泄漏阻断记录。"
            lines = ["最近泄漏阻断 %d 条（/记忆 误报 <passageKey> [说明]）" % len(blocks)]
            for b in blocks:
                lines.append("%s ×%s · %s · %s · %s" % (
                    b.get("passageKey"), b.get("count"), b.get("action"), b.get("rule"),
                    str(b.get("reason") or "")[:80]))
            return "\n".join(lines)
        note = parts[1] if len(parts) > 1 else ""
        res = await asyncio.to_thread(bridge.request_false_positive_review, key, note)
        if res.get("ok"):
            return "已提交误报复审：queueId=%s" % res.get("queueId")
        return "没提交误报复审：%s" % (res.get("reasonSummary") or "未知原因")
    if sub == "旧档":
        if not rest:
            return "用法：/记忆 旧档 <关键词>"
        try:
            found = await asyncio.to_thread(bridge.legacy_search, rest, 5)
        except Exception as e:
            return "旧档查询失败：%s" % e
        return _legacy_hits_text(found)
    if sub == "做梦":
        cycle = rest.lower() if rest.lower() in ("small", "large") else "small"
        try:
            res = await asyncio.to_thread(bridge.dreaming_tick, 0.0, True, cycle)
        except Exception as e:
            return "Dreaming 运行失败：%s" % e
        if res.get("status") == "completed":
            return "Dreaming 完成：cycle=%s proposals=%s accepted=%s rejected=%s" % (
                res.get("cycle"), res.get("proposalCount"), res.get("acceptedCount"), res.get("rejectedCount"))
        return "Dreaming 未完成：status=%s reason=%s" % (res.get("status"), res.get("reason") or "-")
    if sub == "扮演":
        if not session_id:
            return "无法识别会话，不能用扮演开关。"
        if rest in ("进入", "开", "开始", "on"):
            await asyncio.to_thread(bridge.set_roleplay, session_id, True)
            return "本会话已进入 roleplay：直到 /记忆 扮演 退出 前，新 Source 都标 frame=roleplay。"
        if rest in ("退出", "关", "结束", "off"):
            await asyncio.to_thread(bridge.set_roleplay, session_id, False)
            return "本会话已退出 roleplay，之后 Source 恢复 frame=literal。"
        active = await _is_roleplay(bridge, session_id)
        return "当前会话扮演状态：%s" % ("roleplay（/记忆 扮演 退出）" if active else "literal")
    if sub == "压制":
        if not rest:
            return "用法：/记忆 压制 <topicSlot>"
        rec = await asyncio.to_thread(bridge.suppress_topic, rest)
        return "已压制 topicSlot=%s（suppressionId=%s）。可用 /记忆 自检 或桥接口核实。" % (
            rec.get("topicSlot"), rec.get("suppressionId")
        )
    if sub == "远程D1":
        if rest in ("开", "开启", "on", "1"):
            await asyncio.to_thread(bridge.set_remote_d1_disclosure, True)
            return "已开启：remote 模型可在 owner 私聊接收 D1（仅 owner 私聊可用；D0 仍仅可信本地 endpoint）。"
        if rest in ("关", "关闭", "off", "0"):
            await asyncio.to_thread(bridge.set_remote_d1_disclosure, False)
            return "已关闭：remote 模型不再接收 D1；立即生效。"
        current = await asyncio.to_thread(bridge.model_access_settings)
        return "remote D1 = %s（用法：/记忆 远程D1 开|关）" % ("开启" if current.get("remoteD1Enabled") else "关闭")
    if sub == "远程提取":
        if rest in ("开", "开启", "on", "1"):
            await asyncio.to_thread(bridge.set_remote_archive_extraction, True)
            return "已开启：仅 raw archive extraction 任务可将原文发送到 remote endpoint；不授予 D0 记忆访问。"
        if rest in ("关", "关闭", "off", "0"):
            await asyncio.to_thread(bridge.set_remote_archive_extraction, False)
            return "已关闭 remote raw archive extraction（默认禁止）。"
        current = await asyncio.to_thread(bridge.model_access_settings)
        return "remote archive extraction = %s（用法：/记忆 远程提取 开|关）" % (
            "开启" if current.get("remoteArchiveExtractionEnabled") else "关闭")
    if sub == "计划":
        if rest in ("关", "关闭", "off", "0"):
            await asyncio.to_thread(bridge.set_follow_up_enabled, False)
            return "已关闭 owner 计划跟进；已存计划保留但不会触发，可再用 /记忆 计划 开 恢复。"
        if rest in ("开", "开启", "on", "1"):
            await asyncio.to_thread(bridge.set_follow_up_enabled, True)
            return "已开启 owner 计划跟进（仅本会话显式计划；仍受到期/冷却/每日上限约束）。"
        if rest.startswith("加 ") or rest == "加":
            parts = rest.split(None, 3)
            if len(parts) < 4:
                return "用法：/记忆 计划 加 <dueISO> <expiresISO> <内容>（时间为 UTC ISO，如 2026-12-20T01:00:00Z）"
            result = await asyncio.to_thread(bridge.create_follow_up, session_id, parts[3], parts[1], parts[2])
            if not result.get("ok"):
                return "未创建计划：%s（需 due<expires，且 expires 尚未过期；每会话最多 20 条待触发）" % result.get("reason")
            plan = result.get("plan") or {}
            return "已创建显式计划 %s：due=%s expires=%s" % (plan.get("id"), plan.get("dueAtUtc"), plan.get("expiresAtUtc"))
        if rest.startswith("取消 ") or rest == "取消":
            parts = rest.split(None, 1)
            if len(parts) < 2:
                return "用法：/记忆 计划 取消 <id>"
            res = await asyncio.to_thread(bridge.cancel_follow_up, parts[1], session_id)
            return "已取消计划 %s" % parts[1] if res.get("ok") else "未取消：%s" % (res.get("reason") or "unknown")
        state = await asyncio.to_thread(bridge.follow_up_settings, session_id)
        plans = state.get("plans") or []
        lines = ["owner 计划跟进=%s；冷却=%s 分钟；每日上限=%s" % (
            "开" if state.get("enabled") else "关", state.get("cooldownMinutes"), state.get("maxPerUtcDay"))]
        if not plans:
            lines.append("（本会话没有显式计划）")
        for plan in plans[:20]:
            lines.append("%s · %s · due=%s · expires=%s" % (
                plan.get("id"), plan.get("status"), plan.get("dueAtUtc"), plan.get("expiresAtUtc")))
            lines.append("  %s" % str(plan.get("content") or "").replace("\n", " ")[:200])
        return "\n".join(lines)
    if sub == "监督":
        snap = await asyncio.to_thread(bridge.supervision_snapshot, OWNER_DELETION_ACTOR)
        if not snap.get("ok"):
            return "监督快照被拒：%s" % (snap.get("reasonCode") or "unknown")
        return json.dumps(snap, ensure_ascii=False, separators=(",", ":"))
    if sub == "待清除":
        requests = await asyncio.to_thread(bridge.list_deletion_requests)
        pending = [r for r in requests if r.get("status") == "pending"]
        if not pending:
            return "没有待清除请求。"
        lines = ["待 owner 确认清除 %d 条（目标已压制，未删除）：" % len(pending)]
        for r in pending[:20]:
            lines.append("%s · itemId=%s · createdAt=%s" % (
                r.get("requestId"), r.get("itemId"), r.get("createdAtUtc")))
        return "\n".join(lines)
    if sub == "确认清除":
        if not rest:
            return "用法：/记忆 确认清除 <request_id>"
        res = await asyncio.to_thread(bridge.confirm_forget_request, rest, OWNER_DELETION_ACTOR)
        if res.get("ok"):
            reports = res.get("purgeReports") or []
            text = "已确认清除 requestId=%s（tombstoneId=%s；已核验 %d 个存储层，残差 0）" % (
                res.get("requestId"), res.get("tombstoneId"), len(reports))
            if reports:
                text += "\n已核验层：" + ", ".join(str(r.get("layerName") or "?") for r in reports)
            exclusions = res.get("excludedLocations") or []
            if exclusions:
                text += "\nPurge 范围之外（未修改、未验证）：" + "；".join(
                    str(e.get("description") or e.get("code") or "") for e in exclusions)
            backup = res.get("postPurgeBackup")
            if isinstance(backup, dict):
                text += "\nPost-purge backup：%s（checksumVerified=%s）" % (
                    backup.get("path"), backup.get("checksumVerified"))
            return text
        code = str(res.get("reasonCode") or "UNKNOWN")
        if code == "PURGE_INCOMPLETE":
            text = "未确认清除：PURGE_INCOMPLETE，Purge 覆盖验证失败；请求 %s 仍保持压制，不能报告清除成功。%s" % (
                rest, res.get("reasonSummary") or "")
            exclusions = res.get("excludedLocations") or []
            if exclusions:
                text += "\nPurge 范围之外（未修改、未验证）：" + "；".join(
                    str(e.get("description") or e.get("code") or "") for e in exclusions)
            return text
        return "未确认清除：%s %s" % (code, res.get("reasonSummary") or "")
    if sub == "删除":
        if not rest:
            return "用法：/记忆 删除 <原文>（只会创建清除请求，不会直接删除）"
        requests = await asyncio.to_thread(bridge.request_forget_by_content, rest)
        if not requests:
            return "没有找到完全匹配的记忆；未删除。可用 /记忆 搜索 <关键词> 找到 memory id。"
        ids = ", ".join(str(r.get("requestId")) for r in requests[:10])
        return "已创建 %d 个清除请求：%s。目标已压制但未删除；请 owner 用 /记忆 确认清除 <request_id> 逐条确认。" % (len(requests), ids)
    if sub == "原话":
        res = await asyncio.to_thread(bridge.message_history_search, rest, 8)
        srcs = res.get("records") or []
        if not srcs:
            return "（没有原文）"
        lines = []
        for s in srcs:
            when = str(s.get("at") or s.get("recordedAtUtc") or "")
            where = "旧原文" if s.get("legacy") else "当前原文"
            lines.append("[%s] %s %s：%s" % (
                when[11:16], where, s.get("speaker"),
                str(s.get("rawText", "")).replace("\n", " ")[:160],
            ))
        if res.get("expanded"):
            lines.append("覆盖提示：最近200条未命中，已扩窗到 %s 条" % res.get("scanned"))
        elif res.get("truncated"):
            lines.append("覆盖提示：只检查了 %s / 共 %s 条" % (res.get("scanned"), res.get("total")))
        chain = res.get("verification") or {}
        if chain:
            lines.append("旧原文链校验：ok=%s count=%s%s" % (
                chain.get("ok"), chain.get("count"),
                (" reason=" + str(chain.get("reason"))) if chain.get("reason") else ""))
        return "\n".join(lines)
    if sub == "人格":
        return await _persona_command(bridge, rest)
    if sub == "自检":
        health = await _health(bridge)
        chk = await asyncio.to_thread(bridge.self_check)
        return (_status_text(health) + "\nstatePath=%s" % health.get("statePath")
                + "\n自检 ok=%s · orphanSources=%s · invalidSpans=%s · orphanAccess=%s · auditUnaccounted=%s · eventSeqOk=%s\n%s"
                % (chk.get("ok"), chk.get("orphanSourceRefs"), chk.get("invalidEvidenceSpans"),
                   chk.get("orphanAccessLogEntries"), chk.get("auditUnaccounted"),
                   chk.get("eventSeqAtLeastMaxCreatedSeq"), json.dumps(chk.get("counts") or {}, ensure_ascii=False))) + (await _message_chain_text(bridge))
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


def _legacy_hits_text(found: dict) -> str:
    recs = found.get("records") or []
    if not recs:
        return "旧档（只读）未找到匹配。"
    lines = ["旧档（只读，不参与注入）共 %s 条，显示 %d 条" % (found.get("total"), len(recs))]
    for r in recs:
        lines.append("%s [%s] %s" % (
            r.get("legacyId"), r.get("legacyTable"),
            str(r.get("content") or "").replace("\n", " ")[:200]))
    return "\n".join(lines)


async def memory_search_text(plugin, query: str, limit: int = 5) -> str:
    if not (query or "").strip():
        return "请给出查询词。"
    try:
        lim = max(1, min(20, int(limit)))
    except (TypeError, ValueError):
        lim = 5
    hits = await asyncio.to_thread(plugin.bridge.search, query, lim)
    hits = await _attach_speaker_labels(plugin.bridge, hits)
    out = _hits_text(hits)
    try:
        legacy = await asyncio.to_thread(plugin.bridge.legacy_search, query, lim)
    except Exception as e:
        return out + "\n\n旧档查询失败：%s" % e
    if legacy.get("records"):
        out += "\n\n" + _legacy_hits_text(legacy)
    elif legacy.get("error"):
        out += "\n\n旧档查询失败：%s" % legacy.get("error")
    return out


async def memory_propose_text(
    plugin,
    event,
    content: str,
    candidate_kind: str = "experience",
    topic_slot: str = "general",
    reason: str = "",
    nominate: bool = False,
    importance_hint: float | None = None,
    quote: str = "",
) -> str:
    bridge = plugin.bridge
    umo = str(getattr(event, "unified_msg_origin", "") or "")
    content = (content or "").strip()
    if not content:
        return "memory_propose 需要非空 content。"
    payload = {
        "sessionId": umo,
        "text": (event.get_message_str() or "").strip(),
        "messageId": _event_message_id(event),
        "quote": quote,
        "content": content,
        "candidateKind": candidate_kind,
        "topicSlot": topic_slot or "general",
        "reason": reason,
        "nominateForConfirm": bool(nominate),
    }
    if importance_hint is not None:
        payload["importanceHint"] = importance_hint
    result = await asyncio.to_thread(bridge.conversation_propose, payload)
    if not result.get("ok"):
        return str(result.get("error") or "提案被拒：证据不足。")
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
                             topic_slot="general", reason="", nominate=False, quote=""):
    if not is_owner(event):
        return OWNER_DENY_TEXT
    try:
        return await memory_propose_text(plugin, event, content, candidate_kind,
                                         topic_slot, reason, nominate, quote=quote)
    except Exception as e:
        _LOG.warning("[记忆账本 TS] memory_propose 失败: %r", e)
        return "记忆提案失败：%s" % e


async def memory_write_text(plugin, event, content, tags="", level="day", importance=0.5, quote=""):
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
                                    False, hint, quote=quote)
    if any(x.startswith("type:") for x in tag_list):
        out += "；提醒：type: 前缀是内部标记，不参与建图。"
    return out


async def memory_request_forget_text(plugin, event, memory_id, reason=""):
    mid = str(memory_id or "").strip()
    if not mid:
        return "memory_request_forget 需要 memory_id。"
    res = await asyncio.to_thread(plugin.bridge.request_forget, mid)
    request_id = str(res.get("requestId") or "")
    return "已创建清除请求 %s（itemId=%s，status=%s）。该记忆已压制，未删除；请 owner 使用 /记忆 确认清除 %s。" % (
        request_id, res.get("itemId"), res.get("status"), request_id
    )


async def memory_deny_text(plugin, event, memory_id, why):
    mid = str(memory_id or "").strip()
    if not mid:
        return "memory_deny 需要 memory_id。"
    if not str(why or "").strip():
        return "memory_deny 需要 why（用户否认的原话或理由）。"
    res = await asyncio.to_thread(plugin.bridge.deny_item, mid, str(why)[:200])
    return "已标记 %s 为 contested（不再主动提起，不删除）。" % res.get("itemId")


async def memory_profile_text(plugin, event, fact, category="event", visibility="private", quote=""):
    fact = (fact or "").strip()
    if not fact:
        return "memory_profile 需要非空 fact。"
    if str(visibility or "private") not in ("private", "public"):
        return "visibility 只能是 private/public。"
    cat = str(category or "event").strip() or "event"
    return await memory_propose_text(plugin, event, fact, "profile", ("profile:%s" % cat)[:80],
                                     "legacy memory_profile; category=%s" % cat, False, quote=quote)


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


async def run_memory_write(plugin, event, content, tags="", level="day", importance=0.5, quote=""):
    if not is_owner(event):
        return OWNER_DENY_TEXT
    try:
        return await memory_write_text(plugin, event, content, tags, level, importance, quote=quote)
    except Exception as e:
        return _legacy_tool_error("memory_write", e)


async def run_memory_request_forget(plugin, event, memory_id, reason=""):
    if not is_owner(event):
        return OWNER_DENY_TEXT
    try:
        return await memory_request_forget_text(plugin, event, memory_id, reason)
    except Exception as e:
        return _legacy_tool_error("memory_request_forget", e)


async def run_memory_deny(plugin, event, memory_id, why):
    if not is_owner(event):
        return OWNER_DENY_TEXT
    try:
        return await memory_deny_text(plugin, event, memory_id, why)
    except Exception as e:
        return _legacy_tool_error("memory_deny", e)


async def run_memory_profile(plugin, event, fact, category="event", visibility="private", quote=""):
    if not is_owner(event):
        return OWNER_DENY_TEXT
    try:
        return await memory_profile_text(plugin, event, fact, category, visibility, quote=quote)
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


def _utf16_len(text: str) -> int:
    """JS String.length / slice offsets count UTF-16 code units, not Python code points."""
    return len((text or "").encode("utf-16-le")) // 2


async def _message_chain_text(bridge) -> str:
    try:
        chain = await asyncio.to_thread(bridge.verify_message_chain)
    except Exception as e:
        return "\n旧原文链校验失败：%s" % e
    return "\n旧原文链校验：ok=%s count=%s%s" % (
        chain.get("ok"), chain.get("count"),
        (" reason=" + str(chain.get("reason"))) if chain.get("reason") else "")


_daily_export_date: dict = {}


def _daily_export_dir(bridge) -> Path:
    state = Path(str(getattr(bridge, "state_path", "") or ""))
    try:
        production_active = (Path(DATA_DIR) / "active").resolve()
    except OSError:
        production_active = None
    if state.parent.resolve() == production_active:
        return EXPORT_DIR
    # Temp/test states (including temp active layouts) must not write the production export.
    if state.parent.name.lower() == "active":
        return state.parent.parent / "exports"
    return state.parent / "exports"


async def _maybe_daily_maintenance(bridge) -> None:
    """每天首次维护：原子刷新记忆账本.md，再按 180 天至少200条修剪 access_log。"""
    if not str(getattr(bridge, "state_path", "") or ""):
        return
    key = str(getattr(bridge, "state_path", "") or id(bridge))
    today = time.strftime("%Y-%m-%d")
    if _daily_export_date.get(key) == today:
        return
    try:
        items = await asyncio.to_thread(bridge.list_items)
        text = _export_markdown(items)
        export_dir = _daily_export_dir(bridge)
        export_dir.mkdir(parents=True, exist_ok=True)
        target = export_dir / "记忆账本.md"
        tmp = target.with_name(target.name + ".tmp")
        tmp.write_text(text, encoding="utf-8")
        os.replace(str(tmp), str(target))
        await asyncio.to_thread(bridge.prune_access_log, 180, 200)
        _daily_export_date[key] = today
    except Exception as e:
        _LOG.warning("[记忆账本 TS] 每日导出/access_log 修剪失败: %r", e)
