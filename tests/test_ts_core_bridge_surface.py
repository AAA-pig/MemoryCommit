# -*- coding: utf-8 -*-
"""Coverage-oriented unit tests for the thin Python bridge client (no Node spawn)."""
import json
import queue
import shutil
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import ts_core_bridge as tb  # noqa: E402


class Recorder(tb.TsCoreBridge):
    def __init__(self):
        self.calls = []
        self.responses = {}

    def request(self, op, args=None):
        self.calls.append((op, args))
        return self.responses.get(op, {})


def test_all_bridge_convenience_wrappers_build_their_arguments():
    b = Recorder()
    b.health(); b.record_source({"id": "s"}); b.commit_proposal({"runId": "r"})
    b.capture_snapshot(); b.capture_snapshot("run-1", "manual")
    b.egress({"sessionId": "s"})
    b.egress({"sessionId": "s"}, "candidate", ["i1"], slots=2, max_chars=300, cooldown_minutes=1.5, record_injection=False)
    b.search("q", 3); b.get_source("s"); b.list_sources("q", 3)
    b.list_personas(); b.persona_apply({"action": "add"}); b.persona_seed([])
    b.working_set(); b.working_set(2); b.working_rebalance(); b.working_rebalance(True, 2); b.working_capacity(3)
    b.flush_plan(); b.flush(); b.flush(True, 2); b.auto_sink("s")
    b.export_backup(); b.import_backup("text"); b.get_commit_log(3); b.get_access_summary(3); b.self_check()
    b.list_items(); b.list_confirmations(); b.get_confirmation_view("q")
    b.approve_confirmation("q", {"id": "o"}); b.reject_confirmation("q", {"id": "o"})
    b.reject_confirmation("q", {"id": "o"}, note="why")
    b.expire_confirmations(); b.expire_confirmations("2026-12-01T00:00:00.000Z")
    b.suppress_topic("t"); b.suppress_topic("t", subject="u")
    b.request_forget("i1"); b.request_forget_by_content("c"); b.list_deletion_requests()
    b.confirm_forget_request("delreq_1", {"id": "owner-1"})
    b.lift_suppression("sp"); b.list_suppressions(); b.get_rejections(3)
    b.observe_astrbot_event(SimpleNamespace(unified_msg_origin="umo", message_id="m1", sender_id="u"), "hello")
    b.approve_confirmations(["q1", "q2"], {"isOwner": True})
    b.expire_hypotheses(); b.expire_hypotheses("2026-12-01T00:00:00.000Z")
    b.request_false_positive_review("pk", "note"); b.list_leak_blocks(4)
    b.legacy_search("tea", 3); b.is_roleplay("s"); b.set_roleplay("s", True)
    b.dreaming_tick(30, True, "large")
    assert b.calls[0] == ("health", None)
    egress_args = [a for (op, a) in b.calls if op == "egress"][-1]
    assert egress_args["candidateOutput"] == "candidate" and egress_args["recordInjection"] is False
    assert egress_args["slots"] == 2 and egress_args["maxChars"] == 300 and egress_args["cooldownMinutes"] == 1.5
    assert egress_args["itemIds"] == ["i1"]
    assert [a for (op, a) in b.calls if op == "request_forget"][-1] == {"itemId": "i1"}
    assert [a for (op, a) in b.calls if op == "request_forget_by_content"][-1] == {"content": "c"}
    assert [a for (op, a) in b.calls if op == "confirm_forget_request"][-1]["requestId"] == "delreq_1"
    assert [a for (op, a) in b.calls if op == "reject_confirmation"][-1]["note"] == "why"
    assert [a for (op, a) in b.calls if op == "approve_confirmations"][-1]["queueIds"] == ["q1", "q2"]
    assert [a for (op, a) in b.calls if op == "request_false_positive_review"][-1] == {"passageKey": "pk", "note": "note"}
    assert [a for (op, a) in b.calls if op == "legacy_search"][-1] == {"query": "tea", "limit": 3}
    assert [a for (op, a) in b.calls if op == "set_roleplay"][-1] == {"sessionId": "s", "active": True}
    captures = [a for (op, a) in b.calls if op == "capture_snapshot"]
    assert captures[0] == {"cycle": "manual"} and captures[1] == {"cycle": "manual", "runId": "run-1"}
    ops = {op for op, _ in b.calls}
    assert {"health", "record_source", "commit_proposal", "search", "get_source", "persona_list",
            "working_set", "flush_plan", "backup_export", "commit_log", "self_check", "list_items",
            "get_confirmation_view", "approve_confirmation", "reject_confirmation", "expire_confirmations",
            "suppress_topic", "request_forget", "request_forget_by_content", "lift_suppression", "list_suppressions", "get_rejections"} <= ops


def test_event_message_id_default_state_and_timeout_bad_value(monkeypatch):
    assert tb._event_message_id(SimpleNamespace(message_id="top")) == "top"
    assert tb._event_message_id(SimpleNamespace(message_obj=SimpleNamespace(message_id="obj"))) == "obj"
    assert tb._event_message_id(SimpleNamespace()) == ""
    monkeypatch.setenv("JJ_MEMORY_TS_STATE", "X:/custom.json")
    assert tb.default_state_path() == "X:/custom.json"
    monkeypatch.delenv("JJ_MEMORY_TS_STATE")
    monkeypatch.setenv("JJ_STORAGE_ROOT", "E:/root")
    assert tb.default_state_path().replace("\\", "/") == "E:/root/active/state.json"
    b = tb.TsCoreBridge(state_path="x", timeout="not-a-number")
    assert b.timeout == 20.0


def test_context_manager_returns_self_and_closes():
    b = tb.TsCoreBridge(state_path="x")
    closed = []
    b.close = lambda: closed.append(True)
    assert b.__enter__() is b
    b.__exit__(None, None, None)
    assert closed == [True]


class _BadErr:
    def __iter__(self):
        raise RuntimeError("bad")


class _ErrProc:
    stderr = _BadErr()


def test_stderr_reader_survives_iteration_error():
    b = tb.TsCoreBridge(state_path="x")
    b._read_stderr(_ErrProc())  # exception is swallowed
    assert b._stderr_tail == []


class _BadStdin:
    def close(self):
        raise OSError("close")
    def write(self, _):
        raise RuntimeError("write")
    def flush(self):
        pass


class _Proc:
    stdin = _BadStdin()
    stdout = None
    stderr = None
    def poll(self):
        return None
    def wait(self, timeout=None):
        raise OSError("wait")
    def kill(self):
        raise OSError("kill")


def test_request_write_error_and_drop_process_exception_paths():
    b = tb.TsCoreBridge(state_path="x")
    b._proc = _Proc()
    with pytest.raises(tb.TsCoreBridgeError) as exc:
        b.request("health")
    assert exc.value.code == "BRIDGE_IO"
    assert b._proc is None


class _OkStdin:
    def __init__(self): self.writes = []
    def write(self, data): self.writes.append(data)
    def flush(self): pass
    def close(self): pass


class _OkProc:
    def __init__(self): self.stdin = _OkStdin()
    stdout = None
    stderr = None
    def poll(self): return None
    def wait(self, timeout=None): return 0
    def kill(self): pass


def test_request_timeout_remaining_zero_and_queue_timeout_paths():
    b = tb.TsCoreBridge(state_path="x")
    b._proc = _OkProc(); b.timeout = 0.0
    with pytest.raises(tb.TsCoreBridgeError) as e: b.request("health")
    assert e.value.code == "BRIDGE_TIMEOUT"
    b = tb.TsCoreBridge(state_path="x")
    b._proc = _OkProc(); b.timeout = 0.01
    with pytest.raises(tb.TsCoreBridgeError) as e: b.request("health")
    assert e.value.code == "BRIDGE_TIMEOUT"


def test_request_handles_process_exit_bad_json_and_wrong_id_then_success():
    b = tb.TsCoreBridge(state_path="x")
    b._lines = queue.Queue(); b._lines.put(None); b._proc = _OkProc()
    with pytest.raises(tb.TsCoreBridgeError) as e: b.request("health")
    assert e.value.code == "BRIDGE_EXITED"
    b = tb.TsCoreBridge(state_path="x"); b._seq = 5
    b._lines = queue.Queue()
    b._lines.put("not-json\n"); b._lines.put(json.dumps({"id": 999, "ok": True}) + "\n")
    b._lines.put(json.dumps({"id": 6, "ok": True, "result": {"pong": True}}) + "\n")
    b._proc = _OkProc()
    assert b.request("ping") == {"pong": True}


def test_request_surfaces_bridge_error_payload():
    b = tb.TsCoreBridge(state_path="x"); b._lines = queue.Queue()
    b._lines.put(json.dumps({"id": 1, "ok": False, "error": {"code": "NOPE", "message": "bad"}}) + "\n")
    b._proc = _OkProc()
    with pytest.raises(tb.TsCoreBridgeError) as e: b.request("bad")
    assert e.value.code == "NOPE" and "bad" in str(e.value)


class _NormalErr:
    stderr = ['line-a\n', 'line-b\n']


def test_stderr_reader_appends_and_keeps_tail():
    b = tb.TsCoreBridge(state_path='x')
    b._read_stderr(_NormalErr())
    assert b._stderr_tail == ['line-a', 'line-b']


def test_request_ignores_nonobject_json_and_rejects_protocol_mismatch_and_malformed_error():
    b = tb.TsCoreBridge(state_path="x")
    b._proc = _OkProc(); b._lines = queue.Queue()
    b._lines.put("[]\n")
    b._lines.put(json.dumps({"id": 1, "protocolVersion": tb.BRIDGE_PROTOCOL_VERSION, "ok": True, "result": {"ok": True}}) + "\n")
    assert b.request("ping") == {"ok": True}

    b = tb.TsCoreBridge(state_path="x"); b._proc = _OkProc(); b._lines = queue.Queue()
    b._lines.put(json.dumps({"id": 1, "protocolVersion": 999, "ok": True, "result": {}}) + "\n")
    with pytest.raises(tb.TsCoreBridgeError) as exc:
        b.request("ping")
    assert exc.value.code == "BRIDGE_PROTOCOL_MISMATCH"

    b = tb.TsCoreBridge(state_path="x"); b._proc = _OkProc(); b._lines = queue.Queue()
    b._lines.put(json.dumps({"id": 1, "ok": False, "error": "boom"}) + "\n")
    with pytest.raises(tb.TsCoreBridgeError) as exc:
        b.request("ping")
    assert exc.value.code == "BRIDGE_ERROR"


def test_timeout_drops_process_and_next_request_restarts_on_new_sequence():
    b = tb.TsCoreBridge(state_path="x")
    b._proc = _OkProc(); b.timeout = 0.0
    with pytest.raises(tb.TsCoreBridgeError) as exc:
        b.request("health")
    assert exc.value.code == "BRIDGE_TIMEOUT"
    assert b._proc is None
    assert b._seq == 1

    b._lines = queue.Queue(); b.timeout = 1.0
    restarted = []
    def fake_start():
        restarted.append(True)
        b._proc = _OkProc()
        b._lines.put(json.dumps({"id": b._seq + 1, "protocolVersion": tb.BRIDGE_PROTOCOL_VERSION, "ok": True, "result": {"restarted": True}}) + "\n")
    b._start = fake_start
    assert b.request("health") == {"restarted": True}
    assert restarted == [True]
    assert b._seq == 2


def test_task_f2_bridge_followup_wrappers():
    b = Recorder()
    b.follow_up_settings()
    b.follow_up_settings("s1")
    b.create_follow_up("s1", "drink water", "2026-12-20T01:00:00Z", "2026-12-20T02:00:00Z")
    b.cancel_follow_up("fu_1")
    b.cancel_follow_up("fu_1", "s1")
    b.set_follow_up_enabled(False)
    b.claim_due_follow_ups("s1")
    assert b.calls == [
        ("follow_up_settings", {}),
        ("follow_up_settings", {"sessionId": "s1"}),
        ("create_follow_up", {"sessionId": "s1", "content": "drink water",
                              "dueAtUtc": "2026-12-20T01:00:00Z", "expiresAtUtc": "2026-12-20T02:00:00Z"}),
        ("cancel_follow_up", {"id": "fu_1"}),
        ("cancel_follow_up", {"id": "fu_1", "sessionId": "s1"}),
        ("set_follow_up_enabled", {"enabled": False}),
        ("claim_due_follow_ups", {"sessionId": "s1"}),
    ]


def test_task_f2_retry_backoff_grows_and_resets(monkeypatch):
    now = [0.0]
    sleeps = []
    monkeypatch.setattr(tb.time, "monotonic", lambda: now[0])
    def fake_sleep(seconds):
        sleeps.append(seconds)
        now[0] += seconds
    monkeypatch.setattr(tb.time, "sleep", fake_sleep)
    b = tb.TsCoreBridge(state_path="x")
    b.timeout = 0.0
    b._proc = _OkProc()
    with pytest.raises(tb.TsCoreBridgeError) as first:
        b.request("health")
    assert first.value.code == "BRIDGE_TIMEOUT"
    assert b._consecutive_failures == 1 and b._retry_not_before == pytest.approx(0.25)
    b._proc = _OkProc()
    with pytest.raises(tb.TsCoreBridgeError) as second:
        b.request("health")
    assert second.value.code == "BRIDGE_TIMEOUT"
    assert b._consecutive_failures == 2
    assert sleeps == [0.25]
    b._lines = queue.Queue()
    b._lines.put(json.dumps({"id": 3, "protocolVersion": tb.BRIDGE_PROTOCOL_VERSION,
                             "ok": True, "result": {"ok": True}}) + "\n")
    b._proc = _OkProc()
    b.timeout = 1.0
    assert b.request("health") == {"ok": True}
    assert sleeps == [0.25, 0.5]
    assert b._consecutive_failures == 0 and b._retry_not_before == 0.0
    b.close()


def test_task_f2_real_bridge_reconnects_after_child_killed(tmp_path):
    node = shutil.which("node")
    cli = ROOT / "memorycommit" / "dist" / "bridge" / "cli.js"
    if not node or not cli.is_file():
        pytest.skip("Node bridge unavailable")
    b = tb.TsCoreBridge(state_path=str(tmp_path / "state.json"), timeout=20)
    try:
        assert b.health().get("tombstoneReplayCompleted") is True
        first = b._proc
        assert first is not None
        first_pid = first.pid
        first.kill()
        first.wait(timeout=5)
        assert b.health().get("tombstoneReplayCompleted") is True
        assert b._proc is not None and b._proc.pid != first_pid
    finally:
        b.close()


def test_supervisor_readonly_bridge_wrappers():
    b = Recorder()
    b.list_supervisor_events()
    b.list_supervisor_events(limit=4, kind="gate_rejection", code="SCHEMA_INVALID")
    b.summarize_supervisor_ledger()
    assert b.calls == [
        ("list_supervisor_events", {"limit": 50}),
        ("list_supervisor_events", {"limit": 4, "kind": "gate_rejection", "code": "SCHEMA_INVALID"}),
        ("summarize_supervisor_ledger", None),
    ]


def test_evolution_request_bridge_wrappers():
    b = Recorder()
    actor = {"id": "owner", "isOwner": True, "authenticated": True, "channelType": "owner_dm"}
    scope = {"kind": "supervisor_review", "targets": ["recommendation-code"]}
    b.submit_evolution_request(actor, title="Review", rationale_code="code", scope=scope, expires_at_utc="2026-12-20T11:00:00Z", requested_by="model")
    b.approve_evolution_request("evo_1", actor, "digest")
    b.execute_evolution_request("evo_1", actor, "digest")
    b.decline_evolution_request("evo_1", actor)
    b.list_evolution_requests(actor, status="proposed", limit=5)
    assert b.calls == [
        ("submit_evolution_request", {"actor": actor, "title": "Review", "rationaleCode": "code", "scope": scope, "expiresAtUtc": "2026-12-20T11:00:00Z", "requestedBy": "model"}),
        ("approve_evolution_request", {"requestId": "evo_1", "actor": actor, "scopeDigest": "digest"}),
        ("execute_evolution_request", {"requestId": "evo_1", "actor": actor, "scopeDigest": "digest"}),
        ("decline_evolution_request", {"requestId": "evo_1", "actor": actor}),
        ("list_evolution_requests", {"actor": actor, "limit": 5, "status": "proposed"}),
    ]
