# -*- coding: utf-8 -*-
"""AstrBot → MemoryCommit TS Core 的薄桥客户端。

只负责把 JSON 行请求通过 stdin 发给 Node 的 `memorycommit/dist/bridge/cli.js`
并从 stdout 读 JSON 回复。裁决、写入、出口闸仍全在 TS Core 里，本模块不做
任何记忆策略判断。main.py 始终使用 TS Core；没有独立启用开关。
"""
from __future__ import annotations

import json
import os
import queue
import subprocess
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


BRIDGE_PROTOCOL_VERSION = 1


class TsCoreBridgeError(RuntimeError):
    """Node 桥返回 ok=false、超时或进程不可用。"""

    def __init__(self, message: str, code: str = "BRIDGE_ERROR"):
        super().__init__(message)
        self.code = code


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _event_message_id(event: Any) -> str:
    """AstrBot 的 message_id 位置随版本不同：顶层 / message_obj 都试。"""
    mid = getattr(event, "message_id", "")
    if not mid:
        obj = getattr(event, "message_obj", None)
        mid = getattr(obj, "message_id", "") if obj is not None else ""
    return str(mid or "")


def build_astrbot_source(
    *,
    umo: str,
    sender_id: str,
    text: str,
    sender_name: str = "",
    role: str = "user",
    message_id: str = "",
    group: bool = False,
    owner: bool = False,
    now_utc: str | None = None,
    frame: str = "literal",
    is_roleplay: bool = False,
) -> dict:
    """把一条 AstrBot 事件字段映射为 TS Core 的 RecordSourceInput。"""
    now = now_utc or utc_now_iso()
    sid = str(sender_id or "unknown")
    if message_id:
        # One AstrBot event is used for both the user message and its assistant reply.
        # They must not share the same immutable Source id; keep the old user form.
        source_id = "astrbot:%s:%s%s" % (umo, message_id, ":assistant" if role == "assistant" else "")
    else:
        source_id = "astrbot:%s:%s" % (umo, uuid.uuid4().hex)
    speaker = "assistant" if role == "assistant" else sid
    audience = [sid, "unknown"] if group else [sid]
    return {
        "id": source_id,
        "sessionId": str(umo or ""),
        "speaker": speaker,
        **({"speakerName": str(sender_name).strip()[:64]} if role != "assistant" and str(sender_name or "").strip() else {}),
        "audience": audience,
        "rawText": text,
        "frame": frame,
        "isRoleplaySegment": bool(is_roleplay),
        "validTimeUtc": now,
        "timeQuality": "exact",
        "recordedAtUtc": now,
        "provenance": "live",
    }


def build_astrbot_egress_context(
    *,
    umo: str,
    sender_id: str,
    group: bool,
    owner: bool,
    leak_checker_healthy: bool,
    model_trust: str = "remote",
) -> dict:
    """与 TS AstrBotAdapter 同口径：群聊/非授权 = restricted；owner 私聊 = owner_dm。

    AstrBot's primary conversation model is remote/untrusted by default; only an
    explicitly allowlisted 127.0.0.1 endpoint may be passed as trusted_local.
    """
    sid = str(sender_id or "unknown")
    if group:
        channel_type, present, allowed = "group", [sid, "unknown"], []
    elif owner:
        channel_type, present, allowed = "owner_dm", [sid], [sid]
    else:
        channel_type, present, allowed = "unknown", [sid], []
    return {
        "sessionId": str(umo or ""),
        "channelType": channel_type,
        "presentParticipants": present,
        "allowedAudience": allowed,
        "leakCheckerHealthy": bool(leak_checker_healthy),
        "modelTrust": str(model_trust or "unknown"),
    }


def default_state_path() -> str:
    env = os.environ.get("JJ_MEMORY_TS_STATE", "").strip()
    if env:
        return env
    root = os.environ.get("JJ_STORAGE_ROOT", "").strip() or "D:\\jingjingMemory"
    return str(Path(root) / "active" / "state.json")


class TsCoreBridge:
    """持久子进程 JSON-lines 客户端。线程安全；失败可重启进程。"""

    def __init__(
        self,
        *,
        state_path: str | None = None,
        script_path: str | None = None,
        node_path: str | None = None,
        timeout: float | None = None,
        env: dict | None = None,
    ):
        env = dict(os.environ if env is None else env)
        self.state_path = str(state_path or default_state_path())
        self.script_path = str(
            script_path
            or env.get("JJ_MEMORY_TS_SCRIPT")
            or (Path(__file__).resolve().parent / "memorycommit" / "dist" / "bridge" / "cli.js")
        )
        self.node_path = str(node_path or env.get("JJ_MEMORY_TS_NODE") or "node")
        raw_timeout = timeout if timeout is not None else env.get("JJ_MEMORY_TS_TIMEOUT", "20")
        try:
            self.timeout = max(0.1, float(raw_timeout))
        except (TypeError, ValueError):
            self.timeout = 20.0
        self._env = env
        self._proc: subprocess.Popen | None = None
        self._lines: queue.Queue = queue.Queue()
        self._stderr_tail: list[str] = []
        self._lock = threading.RLock()
        self._seq = 0
        self._consecutive_failures = 0
        self._retry_not_before = 0.0
        try:
            self._retry_backoff_base = max(0.0, float(env.get("JJ_MEMORY_TS_RETRY_BACKOFF_SECONDS", "0.25") or 0.25))
        except (TypeError, ValueError):
            self._retry_backoff_base = 0.25
        self._retry_backoff_max = 5.0

    @classmethod
    def from_env(cls, data_dir: Any = None) -> "TsCoreBridge":
        """data_dir 保留给调用方兼容；状态路径按 TS 方案走 active 目录。"""
        del data_dir
        return cls()

    # -- process lifecycle -------------------------------------------------

    def _start(self) -> None:
        if not Path(self.script_path).is_file():
            raise TsCoreBridgeError(
                "TS bridge 脚本不存在：%s（先在 memorycommit 里 npm run build）" % self.script_path,
                "BRIDGE_NOT_BUILT",
            )
        self._lines = queue.Queue()
        self._stderr_tail = []
        kwargs: dict = {}
        if os.name == "nt":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        proc = subprocess.Popen(
            [self.node_path, self.script_path, "--state", self.state_path],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            env=self._env,
            **kwargs,
        )
        self._proc = proc
        threading.Thread(target=self._read_stdout, args=(proc, self._lines), daemon=True).start()
        threading.Thread(target=self._read_stderr, args=(proc,), daemon=True).start()

    def _read_stdout(self, proc, lines: "queue.Queue") -> None:
        try:
            if proc.stdout is not None:
                for line in proc.stdout:
                    lines.put(line)
        finally:
            lines.put(None)

    def _read_stderr(self, proc) -> None:
        try:
            if proc.stderr is not None:
                for line in proc.stderr:
                    self._stderr_tail.append(line.rstrip())
                    del self._stderr_tail[:-20]
        except Exception:
            pass

    def _alive(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    def _drop_process(self) -> None:
        proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            if proc.stdin is not None:
                proc.stdin.close()
        except Exception:
            pass
        try:
            proc.wait(timeout=1.0)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

    def close(self) -> None:
        with self._lock:
            self._drop_process()
            self._consecutive_failures = 0
            self._retry_not_before = 0.0

    def __enter__(self) -> "TsCoreBridge":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    # -- protocol ----------------------------------------------------------

    def request(self, op: str, args: dict | None = None) -> Any:
        """Send one op with a bounded reconnect backoff; successful calls reset it."""
        with self._lock:
            wait = self._retry_not_before - time.monotonic()
            if wait > 0:
                time.sleep(wait)
            try:
                result = self._request_locked(op, args)
            except TsCoreBridgeError as exc:
                if exc.code in ("BRIDGE_IO", "BRIDGE_TIMEOUT", "BRIDGE_EXITED", "BRIDGE_NOT_BUILT"):
                    self._consecutive_failures += 1
                    delay = min(self._retry_backoff_max, self._retry_backoff_base * (2 ** (self._consecutive_failures - 1)))
                    self._retry_not_before = time.monotonic() + delay
                raise
            self._consecutive_failures = 0
            self._retry_not_before = 0.0
            return result

    def _request_locked(self, op: str, args: dict | None = None) -> Any:
        """发送一个 JSON 行 op，返回 result；ok=false 抛 TsCoreBridgeError。"""
        if not self._alive():
            self._drop_process()
            self._start()
        assert self._proc is not None and self._proc.stdin is not None
        self._seq += 1
        rid = self._seq
        payload = {"id": rid, "op": op, "args": args or {}}
        try:
            self._proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
            self._proc.stdin.flush()
        except Exception as exc:
            self._drop_process()
            raise TsCoreBridgeError("写 TS bridge 失败：%r" % (exc,), "BRIDGE_IO") from exc

        deadline = time.monotonic() + self.timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                self._drop_process()
                raise TsCoreBridgeError("TS bridge 超时：op=%s" % op, "BRIDGE_TIMEOUT")
            try:
                line = self._lines.get(timeout=remaining)
            except queue.Empty:
                self._drop_process()
                raise TsCoreBridgeError("TS bridge 超时：op=%s" % op, "BRIDGE_TIMEOUT")
            if line is None:
                tail = " | ".join(self._stderr_tail[-3:])
                self._drop_process()
                raise TsCoreBridgeError(
                    "TS bridge 进程退出（op=%s）：%s" % (op, tail), "BRIDGE_EXITED"
                )
            try:
                message = json.loads(line)
            except Exception:
                continue
            if not isinstance(message, dict):
                continue
            if message.get("id") != rid:
                continue
            if message.get("protocolVersion") not in (None, BRIDGE_PROTOCOL_VERSION):
                raise TsCoreBridgeError(
                    "TS bridge 协议版本不匹配：%r" % (message.get("protocolVersion"),),
                    "BRIDGE_PROTOCOL_MISMATCH",
                )
            if not message.get("ok"):
                err = message.get("error")
                if not isinstance(err, dict):
                    err = {}
                raise TsCoreBridgeError(
                    str(err.get("message") or "TS bridge 返回失败"),
                    str(err.get("code") or "BRIDGE_ERROR"),
                )
            return message.get("result")

    # -- convenience ops ---------------------------------------------------

    def health(self) -> dict:
        return self.request("health")

    def liveness_probe(self) -> dict:
        return self.request("liveness_probe")

    def readiness_probe(self) -> dict:
        return self.request("readiness_probe")

    def supervision_snapshot(self, actor: dict) -> dict:
        return self.request("supervision_snapshot", {"actor": actor})

    def request_graceful_shutdown(self, actor: dict) -> dict:
        return self.request("request_graceful_shutdown", {"actor": actor})

    def record_source(self, source: dict) -> dict:
        return self.request("record_source", {"source": source})

    def capture_snapshot(self, run_id: str | None = None, cycle: str = "manual") -> dict:
        args: dict = {"cycle": cycle}
        if run_id:
            args["runId"] = run_id
        return self.request("capture_snapshot", args)

    def commit_proposal(self, proposal: dict) -> dict:
        return self.request("commit_proposal", {"proposal": proposal})

    def egress(
        self,
        context: dict,
        candidate_output: str | None = None,
        item_ids: list[str] | None = None,
        *,
        slots: int | None = None,
        max_chars: int | None = None,
        cooldown_minutes: float | None = None,
        record_injection: bool | None = None,
    ) -> dict:
        args: dict = {"context": context}
        if candidate_output is not None:
            args["candidateOutput"] = candidate_output
        if item_ids is not None:
            args["itemIds"] = list(item_ids)
        if slots is not None:
            args["slots"] = int(slots)
        if max_chars is not None:
            args["maxChars"] = int(max_chars)
        if cooldown_minutes is not None:
            args["cooldownMinutes"] = float(cooldown_minutes)
        if record_injection is not None:
            args["recordInjection"] = bool(record_injection)
        return self.request("egress", args)

    def conversation_request(self, payload: dict) -> dict:
        return self.request("conversation_request", payload)

    def conversation_response(self, payload: dict) -> dict:
        return self.request("conversation_response", payload)

    def conversation_propose(self, payload: dict) -> dict:
        return self.request("conversation_propose", payload)

    def session_summary_get(self, session_id: str) -> Any:
        return self.request("session_summary_get", {"sessionId": session_id}).get("summary")

    def session_summary_set(self, session_id: str, content: str) -> dict:
        return self.request("session_summary_set", {"sessionId": session_id, "content": content})

    def list_archive(self, query: str = "", limit: int = 8) -> list:
        return self.request("list_archive", {"query": query, "limit": int(limit)}).get("records") or []

    def message_history_search(self, query: str = "", limit: int = 8) -> dict:
        return self.request("message_history_search", {"query": query, "limit": int(limit)})

    def verify_message_chain(self) -> dict:
        return self.request("verify_message_chain")

    def prune_access_log(self, keep_days: int = 180, keep_per_memory: int = 200) -> dict:
        return self.request("prune_access_log", {"keepDays": int(keep_days), "keepPerMemory": int(keep_per_memory)})

    def search(self, query: str, limit: int = 10) -> list:
        return self.request("search", {"query": query, "limit": int(limit)}).get("hits") or []

    def get_source(self, source_id: str) -> dict | None:
        return self.request("get_source", {"sourceId": source_id}).get("source")

    def list_sources(self, query: str = "", limit: int = 8) -> list:
        return self.request("list_sources", {"query": query, "limit": int(limit)}).get("sources") or []

    def list_personas(self) -> list:
        return self.request("persona_list").get("entries") or []

    def persona_apply(self, request: dict) -> dict:
        return self.request("persona_apply", {"request": request})

    def persona_seed(self, seed: list) -> list:
        return self.request("persona_seed", {"seed": seed}).get("entries") or []

    def working_set(self, capacity: int | None = None) -> dict:
        args = {"capacity": capacity} if capacity is not None else {}
        return self.request("working_set", args)

    def working_rebalance(self, apply: bool = False, capacity: int | None = None) -> dict:
        args: dict = {"apply": bool(apply)}
        if capacity is not None:
            args["capacity"] = capacity
        return self.request("working_rebalance", args)

    def working_capacity(self, capacity: int) -> int:
        return int(self.request("working_capacity", {"capacity": int(capacity)}).get("capacity") or 0)

    def flush_plan(self) -> list:
        return self.request("flush_plan").get("plan") or []

    def flush(self, apply: bool = False, limit: int = 50) -> dict:
        return self.request("flush", {"apply": bool(apply), "limit": int(limit)})

    def auto_sink(self, session_id: str) -> dict:
        return self.request("auto_sink", {"sessionId": session_id})

    def export_backup(self) -> str:
        return str(self.request("backup_export").get("text") or "")

    def import_backup(self, text: str) -> dict:
        return self.request("backup_import", {"text": text})

    def get_commit_log(self, limit: int = 20) -> dict:
        return self.request("commit_log", {"limit": int(limit)})

    def get_access_summary(self, limit: int = 10) -> list:
        return self.request("access_summary", {"limit": int(limit)}).get("entries") or []

    def self_check(self) -> dict:
        return self.request("self_check")

    def list_items(self) -> list:
        return self.request("list_items").get("items") or []

    def list_confirmations(self) -> list:
        return self.request("list_confirmations").get("entries") or []

    def promote_candidates(self, item_ids: list[str], actor: str = "owner") -> dict:
        return self.request("promote_candidates", {"itemIds": list(item_ids), "actor": actor})

    def get_confirmation_view(self, queue_id: str) -> Any:
        return self.request("get_confirmation_view", {"queueId": queue_id}).get("view")

    def approve_confirmation(self, queue_id: str, actor: dict) -> dict:
        return self.request("approve_confirmation", {"queueId": queue_id, "actor": actor})

    def reject_confirmation(self, queue_id: str, actor: dict, note: str | None = None) -> dict:
        args: dict = {"queueId": queue_id, "actor": actor}
        if note is not None:
            args["note"] = note
        return self.request("reject_confirmation", args)

    def expire_confirmations(self, now_utc: str | None = None) -> list:
        args = {"nowUtc": now_utc} if now_utc else {}
        return self.request("expire_confirmations", args).get("expiredQueueIds") or []

    def approve_confirmations(self, queue_ids: list[str], actor: dict) -> list:
        return self.request("approve_confirmations", {"queueIds": list(queue_ids), "actor": actor}).get("results") or []

    def expire_hypotheses(self, now_utc: str | None = None) -> list:
        args = {"nowUtc": now_utc} if now_utc else {}
        return self.request("expire_hypotheses", args).get("expiredItemIds") or []

    def request_false_positive_review(self, passage_key: str, note: str = "") -> dict:
        return self.request("request_false_positive_review", {"passageKey": passage_key, "note": note})

    def list_leak_blocks(self, limit: int = 10) -> list:
        return self.request("list_leak_blocks", {"limit": int(limit)}).get("blocks") or []

    def legacy_search(self, query: str, limit: int = 5) -> dict:
        return self.request("legacy_search", {"query": query, "limit": int(limit)})

    def dreaming_tick(self, interval_minutes: float = 360.0, force: bool = False, cycle: str = "small") -> dict:
        return self.request("dreaming_tick", {
            "intervalMinutes": float(interval_minutes), "force": bool(force), "cycle": cycle,
        })

    def is_roleplay(self, session_id: str) -> bool:
        return bool(self.request("get_roleplay", {"sessionId": session_id}).get("active"))

    def set_roleplay(self, session_id: str, active: bool) -> bool:
        return bool(self.request("set_roleplay", {"sessionId": session_id, "active": bool(active)}).get("active"))

    def suppress_topic(self, topic_slot: str, subject: str | None = None) -> dict:
        args: dict = {"topicSlot": topic_slot}
        if subject is not None:
            args["subject"] = subject
        return self.request("suppress_topic", args)

    def request_forget(self, item_id: str) -> dict:
        return self.request("request_forget", {"itemId": item_id})

    def confirm_forget_request(self, request_id: str, actor: dict) -> dict:
        return self.request("confirm_forget_request", {"requestId": request_id, "actor": actor})

    def list_deletion_requests(self) -> list:
        return self.request("list_deletion_requests").get("requests") or []
    def model_access_settings(self) -> dict:
        return self.request("model_access_settings")

    def set_remote_d1_disclosure(self, enabled: bool) -> dict:
        return self.request("set_remote_d1_disclosure", {"enabled": bool(enabled)})

    def set_remote_archive_extraction(self, enabled: bool) -> dict:
        return self.request("set_remote_archive_extraction", {"enabled": bool(enabled)})

    def submit_evolution_request(self, actor: dict, *, title: str, rationale_code: str, scope: dict, expires_at_utc: str, requested_by: str | None = None, model_objection: bool | None = None) -> dict:
        args: dict = {"actor": actor, "title": title, "rationaleCode": rationale_code, "scope": scope, "expiresAtUtc": expires_at_utc}
        if requested_by is not None:
            args["requestedBy"] = requested_by
        if model_objection is not None:
            args["modelObjection"] = bool(model_objection)
        return self.request("submit_evolution_request", args)

    def approve_evolution_request(self, request_id: str, actor: dict, scope_digest: str) -> dict:
        return self.request("approve_evolution_request", {"requestId": request_id, "actor": actor, "scopeDigest": scope_digest})

    def execute_evolution_request(self, request_id: str, actor: dict, scope_digest: str) -> dict:
        return self.request("execute_evolution_request", {"requestId": request_id, "actor": actor, "scopeDigest": scope_digest})

    def decline_evolution_request(self, request_id: str, actor: dict) -> dict:
        return self.request("decline_evolution_request", {"requestId": request_id, "actor": actor})

    def list_evolution_requests(self, actor: dict, status: str | None = None, limit: int = 100) -> dict:
        args: dict = {"actor": actor, "limit": int(limit)}
        if status is not None:
            args["status"] = status
        return self.request("list_evolution_requests", args)

    def list_supervisor_events(self, limit: int = 50, kind: str | None = None, code: str | None = None) -> dict:
        args: dict = {"limit": int(limit)}
        if kind is not None:
            args["kind"] = kind
        if code is not None:
            args["code"] = code
        return self.request("list_supervisor_events", args)

    def summarize_supervisor_ledger(self) -> dict:
        return self.request("summarize_supervisor_ledger")

    def follow_up_settings(self, session_id: str | None = None) -> dict:
        args = {"sessionId": session_id} if session_id is not None else {}
        return self.request("follow_up_settings", args)

    def create_follow_up(self, session_id: str, content: str, due_at_utc: str, expires_at_utc: str) -> dict:
        return self.request("create_follow_up", {
            "sessionId": session_id, "content": content,
            "dueAtUtc": due_at_utc, "expiresAtUtc": expires_at_utc,
        })

    def cancel_follow_up(self, followup_id: str, session_id: str | None = None) -> dict:
        args: dict = {"id": followup_id}
        if session_id is not None:
            args["sessionId"] = session_id
        return self.request("cancel_follow_up", args)

    def set_follow_up_enabled(self, enabled: bool) -> dict:
        return self.request("set_follow_up_enabled", {"enabled": bool(enabled)})

    def claim_due_follow_ups(self, session_id: str) -> dict:
        return self.request("claim_due_follow_ups", {"sessionId": session_id})


    def deny_item(self, item_id: str, why: str = "") -> dict:
        return self.request("deny_item", {"itemId": item_id, "why": why})

    def request_forget_by_content(self, content: str) -> list:
        return self.request("request_forget_by_content", {"content": content}).get("requests") or []

    def lift_suppression(self, suppression_id: str) -> bool:
        return bool(self.request("lift_suppression", {"suppressionId": suppression_id}).get("lifted"))

    def list_suppressions(self) -> list:
        return self.request("list_suppressions").get("suppressions") or []

    def get_rejections(self, limit: int = 50) -> list:
        return self.request("get_rejections", {"limit": int(limit)}).get("entries") or []

    # -- AstrBot convenience -----------------------------------------------

    def observe_astrbot_message(
        self,
        *,
        umo: str,
        sender_id: str,
        sender_name: str = "",
        text: str,
        role: str = "user",
        message_id: str = "",
        group: bool = False,
        owner: bool = False,
        now_utc: str | None = None,
        frame: str = "literal",
        is_roleplay: bool = False,
    ) -> dict:
        source = build_astrbot_source(
            umo=umo,
            sender_id=sender_id,
            sender_name=sender_name,
            text=text,
            role=role,
            message_id=message_id,
            group=group,
            owner=owner,
            now_utc=now_utc,
            frame=frame,
            is_roleplay=is_roleplay,
        )
        return self.record_source(source)

    def observe_astrbot_event(
        self,
        event: Any,
        text: str,
        *,
        role: str = "user",
        sender_id: str = "",
        sender_name: str = "",
        group: bool = False,
        owner: bool = False,
        frame: str = "literal",
        is_roleplay: bool = False,
    ) -> dict:
        """从 AstrBot 事件对象提取会话与消息 id，再送 Source。"""
        return self.observe_astrbot_message(
            umo=str(getattr(event, "unified_msg_origin", "") or ""),
            sender_id=str(sender_id or getattr(event, "sender_id", "") or ""),
            sender_name=str(sender_name or getattr(event, "sender_name", "") or ""),
            text=text,
            role=role,
            message_id=_event_message_id(event),
            group=bool(group),
            owner=bool(owner),
            frame=frame,
            is_roleplay=is_roleplay,
        )
