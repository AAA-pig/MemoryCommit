# -*- coding: utf-8 -*-
"""Regressions for the reviewer-confirmed end-to-end safety gaps."""
import asyncio
import shutil
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import ts_core_integration as ti  # noqa: E402
from ts_core_bridge import TsCoreBridge, TsCoreBridgeError  # noqa: E402

UMO = "audit:FriendMessage:audit-user"
NODE = shutil.which("node")
BRIDGE = ROOT / "memorycommit" / "dist" / "bridge" / "cli.js"
requires_node = pytest.mark.skipif(not NODE or not BRIDGE.is_file(), reason="Node bridge unavailable")


class Event:
    def __init__(self, text, message_id="m1"):
        self.text = text
        self.message_id = message_id
        self.unified_msg_origin = UMO
        self.sender_id = "audit-user"
        self.sender_name = "audit-user"

    def get_message_str(self):
        return self.text


@pytest.fixture(autouse=True)
def owned(monkeypatch, tmp_path):
    monkeypatch.setattr(ti, "OWNER_UMOS", frozenset({UMO}))
    monkeypatch.setattr(ti, "_OWNERS_CACHE", {"text": None, "umos": frozenset({UMO})})
    monkeypatch.setattr(ti, "OWNERS_FILE", tmp_path / "owners.json")
    monkeypatch.setenv("JJ_MEMORY_AUTO_SINK_EVERY", "0")


def _plugin(bridge):
    return SimpleNamespace(bridge=bridge)


def _bridge(tmp_path):
    return TsCoreBridge(state_path=str(tmp_path / "state.json"), timeout=30.0)


async def _observe(plugin, event):
    await ti.handle_request_safe(plugin, event, SimpleNamespace(system_prompt=""))


@requires_node
def test_assistant_reply_lands_with_distinct_source_id(tmp_path):
    with _bridge(tmp_path) as bridge:
        plugin = _plugin(bridge)
        event = Event("I like apples.", "same1")
        asyncio.run(_observe(plugin, event))
        assert asyncio.run(ti.handle_response_safe(plugin, event, SimpleNamespace(completion_text="Sure."))) is not None
        health = bridge.health()
        assert health["archiveRecordCount"] == 2
        assert health["sourceCount"] == 0  # raw chatter stays outside Active Memory
        ids = [s["id"] for s in bridge.list_archive("", 10)]
        assert len(set(ids)) == 2
        assert any(i.endswith(":same1:assistant") for i in ids)


@requires_node
def test_unicode_evidence_span_uses_utf16_offsets(tmp_path):
    with _bridge(tmp_path) as bridge:
        plugin = _plugin(bridge)
        event = Event("I love apples 🍎.", "unicode1")
        asyncio.run(_observe(plugin, event))
        out = asyncio.run(ti.run_memory_propose(plugin, event, "User loves apples", "fact", "food", quote="I love apples 🍎."))
        assert "已提交提案" in out
        assert ti._utf16_len(event.text) == len(event.text) + 1


@requires_node
def test_bridge_forget_deny_methods_exist_and_work_end_to_end(tmp_path):
    with _bridge(tmp_path) as bridge:
        plugin = _plugin(bridge)
        event = Event("I prefer tea.", "d1")
        asyncio.run(_observe(plugin, event))
        assert "已提交提案" in asyncio.run(ti.run_memory_propose(plugin, event, "User prefers tea", "fact", "drink", quote="I prefer tea."))
        item = bridge.list_items()[0]
        denied = asyncio.run(ti.run_memory_deny(plugin, event, item["id"], "用户说记错了"))
        assert "contested" in denied
        assert bridge.list_items()[0]["status"] == "contested"
        pre_purge_backup = bridge.export_backup()
        forgotten = asyncio.run(ti.run_memory_request_forget(plugin, event, item["id"], "用户要求删"))
        assert "已创建清除请求" in forgotten
        assert bridge.list_items()[0]["status"] == "suppressed"
        assert bridge.search("tea", 5) == []
        pending = bridge.list_deletion_requests()
        assert len(pending) == 1 and pending[0]["status"] == "pending"
        confirmed = asyncio.run(ti.memory_command(plugin, "确认清除 " + pending[0]["requestId"], UMO))
        assert "已确认清除" in confirmed
        assert bridge.list_items() == []
        assert bridge.search("tea", 5) == []
        assert bridge.list_deletion_requests()[0]["status"] == "confirmed"
        assert bridge.list_archive("tea", 5) == []
        counts = bridge.self_check()["counts"]
        assert counts["tombstones"] == 1
        assert counts["items"] == 0
        assert bridge.list_sources("tea", 5) == []
        assert bridge.list_archive("", 5) == []
        assert bridge.request("archive_read_after", {"cursor": "0", "limit": 100})["records"] == []
        post_snapshot = bridge.capture_snapshot(run_id="post-purge-read", cycle="manual")
        assert post_snapshot["itemIds"] == [] and post_snapshot["sourceIds"] == []
        restored = bridge.import_backup(pre_purge_backup)
        assert restored["imported"] is True
        assert restored["blockedByTombstone"] >= 1
        assert bridge.list_items() == []
        assert bridge.list_sources("tea", 5) == []
        assert bridge.search("tea", 5) == []
        restored_snapshot = bridge.capture_snapshot(run_id="post-restore-read", cycle="manual")
        assert restored_snapshot["itemIds"] == [] and restored_snapshot["sourceIds"] == []


@requires_node
def test_tombstone_blocks_same_event_reobservation_after_confirmed_purge(tmp_path):
    with _bridge(tmp_path) as bridge:
        plugin = _plugin(bridge)
        event = Event("I prefer tea.", "d3")
        asyncio.run(_observe(plugin, event))
        assert "已提交提案" in asyncio.run(ti.run_memory_propose(plugin, event, "User prefers tea", "fact", "drink", quote="I prefer tea."))
        item = bridge.list_items()[0]
        request = bridge.request_forget(item["id"])
        confirmed = asyncio.run(ti.memory_command(plugin, "确认清除 " + request["requestId"], UMO))
        assert "已确认清除" in confirmed
        assert bridge.list_items() == []
        # Re-observe the same AstrBot event (the archive sync path) after the
        # tombstone exists: raw source may be re-observed, but the memory item
        # must not be resurrected by the bridge/proposal path.
        asyncio.run(_observe(plugin, event))
        again = asyncio.run(ti.run_memory_propose(plugin, event, "User prefers tea", "fact", "drink", quote="I prefer tea."))
        assert "accepted=True status=pending_confirm" in again
        assert "BLOCKED_RESURRECTION" in again
        pending = bridge.list_items()
        assert len(pending) == 1 and pending[0]["status"] == "pending_confirm"
        assert bridge.search("tea", 5) == []


@requires_node
def test_legacy_delete_command_creates_request_without_tombstone(tmp_path):
    with _bridge(tmp_path) as bridge:
        plugin = _plugin(bridge)
        event = Event("I prefer tea.", "d2")
        asyncio.run(_observe(plugin, event))
        asyncio.run(ti.run_memory_propose(plugin, event, "User prefers tea", "fact", "drink", quote="I prefer tea."))
        item = bridge.list_items()[0]
        out = asyncio.run(ti.memory_command(plugin, "删除 " + item["content"], UMO))
        assert "清除请求" in out and "未删除" in out
        assert bridge.list_items()[0]["status"] == "suppressed"
        assert bridge.search("tea", 5) == []
        assert bridge.list_deletion_requests()[0]["status"] == "pending"
        counts = bridge.self_check()["counts"]
        assert counts["tombstones"] == 0
        assert counts["suppressions"] >= 1


@requires_node
def test_old_backup_cannot_restore_request_suppressed_item(tmp_path):
    with _bridge(tmp_path) as bridge:
        plugin = _plugin(bridge)
        event = Event("I prefer tea.", "b1")
        asyncio.run(_observe(plugin, event))
        asyncio.run(ti.run_memory_propose(plugin, event, "User prefers tea", "fact", "drink", quote="I prefer tea."))
        old_backup = bridge.export_backup()
        bridge.request_forget(bridge.list_items()[0]["id"])
        result = bridge.import_backup(old_backup)
        assert result["blockedByTombstone"] >= 1
        assert bridge.list_items() == []
        assert bridge.search("tea", 5) == []
        counts = bridge.self_check()["counts"]
        assert counts["suppressions"] >= 1
        assert counts["tombstones"] == 0


@requires_node
def test_two_bridges_do_not_lose_each_others_writes(tmp_path):
    state_path = str(tmp_path / "state.json")
    a = TsCoreBridge(state_path=state_path, timeout=30.0)
    b = TsCoreBridge(state_path=state_path, timeout=30.0)
    try:
        a.observe_astrbot_message(umo=UMO, sender_id="a", text="first source", message_id="lock-a", owner=True)
        b.observe_astrbot_message(umo=UMO, sender_id="b", text="second source", message_id="lock-b", owner=True)
        reopened = TsCoreBridge(state_path=state_path, timeout=30.0)
        try:
            assert reopened.health()["sourceCount"] == 2
        finally:
            reopened.close()
    finally:
        a.close()
        b.close()


@requires_node
def test_legacy_archive_path_is_rejected_by_cli_state_path(tmp_path, monkeypatch):
    root = tmp_path / "fake-root"
    legacy = root / "legacy-archive" / "jingjing-memory"
    legacy.mkdir(parents=True)
    monkeypatch.setenv("JJ_STORAGE_ROOT", str(root))
    b = TsCoreBridge(state_path=str(legacy / "state.json"), timeout=30.0)
    try:
        with pytest.raises(TsCoreBridgeError):
            b.health()
        assert not (legacy / "state.json").exists()
    finally:
        b.close()


@requires_node
def test_unobserved_new_message_cannot_reuse_previous_evidence(tmp_path):
    with _bridge(tmp_path) as bridge:
        plugin = _plugin(bridge)
        old = Event("I prefer tea.", "old-mid")
        asyncio.run(_observe(plugin, old))
        assert "已提交提案" in asyncio.run(ti.run_memory_propose(plugin, old, "User prefers tea", "fact", "drink", quote="I prefer tea."))
        fresh = Event("Something else.", "not-observed")
        out = asyncio.run(ti.run_memory_propose(plugin, fresh, "User prefers coffee", "fact", "drink"))
        assert "不一致" in out
        assert len(bridge.list_items()) == 1
        same_id_new_text = Event("Different words.", "old-mid")
        out2 = asyncio.run(ti.run_memory_propose(plugin, same_id_new_text, "User prefers coffee", "fact", "drink"))
        assert "不一致" in out2
        assert len(bridge.list_items()) == 1


@requires_node
def test_owner_dm_response_is_not_rewritten_by_own_injected_items(tmp_path, monkeypatch):
    with _bridge(tmp_path) as bridge:
        plugin = _plugin(bridge)
        event = Event("I enjoy reading books.", "c1")
        asyncio.run(_observe(plugin, event))
        asyncio.run(ti.run_memory_propose(plugin, event, "User enjoys reading books", "fact", "reading", quote="I enjoy reading books."))
        ask = Event("reading", "c2")
        asyncio.run(_observe(plugin, ask))
        assert not (getattr(plugin, "_pending_guard", {}) or {}).get(UMO)
        resp = SimpleNamespace(completion_text="User enjoys reading books")
        asyncio.run(ti.handle_response_safe(plugin, ask, resp))
        assert resp.completion_text == "User enjoys reading books"


@requires_node
def test_restricted_audience_response_checks_withheld_items_and_rewrites_in_chinese(tmp_path):
    with _bridge(tmp_path) as bridge:
        plugin = _plugin(bridge)
        event = Event("I enjoy reading books.", "c1")
        asyncio.run(_observe(plugin, event))
        asyncio.run(ti.run_memory_propose(plugin, event, "User enjoys reading books", "fact", "reading", quote="I enjoy reading books."))
        item_id = bridge.list_items()[0]["id"]
        group_event = Event("reading", "g1")
        group_event.unified_msg_origin = "audit:GroupMessage:group1"
        asyncio.run(_observe(plugin, group_event))
        assert plugin._pending_guard[group_event.unified_msg_origin] is True
        resp = SimpleNamespace(completion_text="User enjoys reading books")
        asyncio.run(ti.handle_response_safe(plugin, group_event, resp))
        assert resp.completion_text == "这个我就不展开了。"
        assert plugin._pending_guard == {}


@requires_node
def test_roleplay_state_is_persisted_and_marks_new_sources(tmp_path):
    with _bridge(tmp_path) as bridge:
        plugin = _plugin(bridge)
        assert "已进入 roleplay" in asyncio.run(ti.memory_command(plugin, "扮演 进入", UMO))
        ev = Event("I am a wizard.", "rp1")
        asyncio.run(_observe(plugin, ev))
        source = next(s for s in bridge.list_archive("", 20) if s.get("rawText") == "I am a wizard.")
        assert source["frame"] == "roleplay" and source["isRoleplaySegment"] is True
        # A fresh bridge process must see the persisted state, not just in-memory host state.
        second = _bridge(tmp_path)
        try:
            assert second.is_roleplay(UMO) is True
            assert "已退出 roleplay" in asyncio.run(ti.memory_command(plugin, "扮演 退出", UMO))
        finally:
            second.close()
        ev2 = Event("I am a person.", "rp2")
        asyncio.run(_observe(plugin, ev2))
        source2 = next(s for s in bridge.list_archive("", 20) if s.get("rawText") == "I am a person.")
        assert source2["frame"] == "literal" and source2["isRoleplaySegment"] is False


@requires_node
def test_quote_is_required_verbatim_and_sets_the_span(tmp_path):
    with _bridge(tmp_path) as bridge:
        plugin = _plugin(bridge)
        event = Event("I like apples and pears.", "quote1")
        asyncio.run(_observe(plugin, event))
        missing = asyncio.run(ti.run_memory_propose(plugin, event, "User likes apples", "fact", "food"))
        assert "需要 quote" in missing
        wrong = asyncio.run(ti.run_memory_propose(plugin, event, "User likes apples", "fact", "food", quote="not in source"))
        assert "逐字子串" in wrong
        out = asyncio.run(ti.run_memory_propose(plugin, event, "User likes apples", "fact", "food", quote="like apples"))
        assert "已提交提案" in out
        item = bridge.list_items()[0]
        span = item["evidenceSpans"][0]
        assert span["quotedText"] == "like apples"
        assert span["startOffset"] == 2 and span["endOffset"] == 13


@requires_node
def test_group_nonowner_sources_are_not_recorded_unless_opted_in(tmp_path, monkeypatch):
    monkeypatch.delenv("JJ_MEMORY_RECORD_GROUP", raising=False)
    with _bridge(tmp_path) as bridge:
        plugin = _plugin(bridge)
        ev = Event("group chat message", "group-m1")
        ev.unified_msg_origin = "audit:GroupMessage:group1"
        asyncio.run(_observe(plugin, ev))
        assert bridge.health()["archiveRecordCount"] == 0
        asyncio.run(ti.handle_response_safe(plugin, ev, SimpleNamespace(completion_text="group reply")))
        assert bridge.health()["archiveRecordCount"] == 0

        monkeypatch.setenv("JJ_MEMORY_RECORD_GROUP", "1")
        ev2 = Event("group chat message opt in", "group-m2")
        ev2.unified_msg_origin = ev.unified_msg_origin
        asyncio.run(_observe(plugin, ev2))
        assert bridge.health()["archiveRecordCount"] == 1
        asyncio.run(ti.handle_response_safe(plugin, ev2, SimpleNamespace(completion_text="group reply opted")))
        assert bridge.health()["archiveRecordCount"] == 2


@requires_node
def test_cli_store_layout_controls_purge_scope_and_post_purge_backup(tmp_path, monkeypatch):
    monkeypatch.setenv("JJ_STORAGE_ROOT", str(tmp_path))
    bridge = TsCoreBridge(timeout=30.0)
    try:
        plugin = _plugin(bridge)
        event = Event("I prefer blueberries.", "layout-matrix-1")
        asyncio.run(_observe(plugin, event))
        assert "已提交提案" in asyncio.run(ti.run_memory_propose(
            plugin, event, "User prefers blueberries", "fact", "food", quote="I prefer blueberries."
        ))
        item = bridge.list_items()[0]
        asyncio.run(ti.run_memory_request_forget(plugin, event, item["id"], "layout matrix"))
        request_id = bridge.list_deletion_requests()[0]["requestId"]
        assert "已确认清除" in asyncio.run(ti.memory_command(plugin, "确认清除 " + request_id, UMO))
        receipt = bridge.list_deletion_requests()[0]
        assert receipt["status"] == "confirmed"
        assert Path(receipt["postPurgeBackup"]["path"]).resolve().parent == (tmp_path / "backup").resolve()
        assert Path(receipt["postPurgeBackup"]["path"]).is_file()
        layer_names = [row["layerName"] for row in receipt["purgeReports"]]
        assert "managed-backups" in layer_names and "conversation-archive" in layer_names
        assert any(entry["code"] == "sealed_legacy_archive" for entry in receipt["excludedLocations"])
    finally:
        bridge.close()
