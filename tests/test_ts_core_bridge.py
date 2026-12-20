# -*- coding: utf-8 -*-
"""MemoryCommit TS bridge 的 Python 侧接口测试。

真实启动 Node 桥（dist/bridge/cli.js）做最小端到端：health / 记 Source /
快照 / 提 proposal / owner_dm 无模型注入 / 进程重启。Node 缺失时跳过。
"""
import os
import shutil
import sys
from pathlib import Path

import pytest

PLUGIN_DIR = Path(__file__).resolve().parent.parent
if str(PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(PLUGIN_DIR))

from ts_core_bridge import (  # noqa: E402
    TsCoreBridge,
    TsCoreBridgeError,
    build_astrbot_egress_context,
    build_astrbot_source,
)

NODE = shutil.which("node")
BRIDGE_SCRIPT = PLUGIN_DIR / "memorycommit" / "dist" / "bridge" / "cli.js"
requires_node = pytest.mark.skipif(
    not NODE or not BRIDGE_SCRIPT.is_file(),
    reason="Node or built memorycommit bridge is unavailable",
)


def test_build_astrbot_source_maps_group_owner_and_assistant_fields():
    group = build_astrbot_source(
        umo="aiocqhttp:GroupMessage:99",
        sender_id="10086",
        sender_name="群友",
        text="群里说句话",
        message_id="m1",
        group=True,
        now_utc="2026-12-01T10:00:00.000Z",
    )
    assert group["sessionId"] == "aiocqhttp:GroupMessage:99"
    assert group["speaker"] == "10086"
    assert group["speakerName"] == "群友"
    assert group["audience"] == ["10086", "unknown"]
    assert group["id"] == "astrbot:aiocqhttp:GroupMessage:99:m1"
    assert group["rawText"] == "群里说句话"
    assert group["validTimeUtc"] == "2026-12-01T10:00:00.000Z"
    assert group["timeQuality"] == "exact"
    assert group["provenance"] == "live"

    assistant = build_astrbot_source(
        umo="u", sender_id="10086", sender_name="群友", text="回复", role="assistant", owner=True
    )
    assert assistant["speaker"] == "assistant"
    assert "speakerName" not in assistant
    assert assistant["audience"] == ["10086"]

    assistant_with_mid = build_astrbot_source(
        umo="u", sender_id="10086", text="回复", role="assistant", message_id="m1", owner=True
    )
    assert assistant_with_mid["id"] == "astrbot:u:m1:assistant"
    assert assistant_with_mid["id"] != "astrbot:u:m1"

    no_mid = build_astrbot_source(umo="u", sender_id="u", text="x")
    assert no_mid["id"].startswith("astrbot:u:")
    assert len(no_mid["id"]) > len("astrbot:u:")


def test_build_astrbot_egress_context_matches_ts_adapter_semantics():
    owner = build_astrbot_egress_context(
        umo="u", sender_id="owner", group=False, owner=True, leak_checker_healthy=False
    )
    assert owner == {
        "sessionId": "u",
        "channelType": "owner_dm",
        "presentParticipants": ["owner"],
        "allowedAudience": ["owner"],
        "leakCheckerHealthy": False,
        "modelTrust": "remote",
    }
    group = build_astrbot_egress_context(
        umo="g", sender_id="10086", group=True, owner=False, leak_checker_healthy=True
    )
    assert group["channelType"] == "group"
    assert group["presentParticipants"] == ["10086", "unknown"]
    assert group["allowedAudience"] == []
    stranger = build_astrbot_egress_context(
        umo="s", sender_id="10086", group=False, owner=False, leak_checker_healthy=True
    )
    assert stranger["channelType"] == "unknown"


def test_bridge_without_script_reports_not_built_without_spawning(tmp_path):
    bridge = TsCoreBridge(
        state_path=str(tmp_path / "state.json"),
        script_path=str(tmp_path / "does-not-exist.js"),
    )
    with pytest.raises(TsCoreBridgeError) as exc:
        bridge.health()
    assert getattr(exc.value, "code", "") == "BRIDGE_NOT_BUILT"
    bridge.close()


@requires_node
def test_ts_core_bridge_end_to_end_health_source_snapshot_commit_egress_restart(tmp_path):
    state_path = str(tmp_path / "state.json")
    bridge = TsCoreBridge(state_path=state_path, node_path=NODE, timeout=30.0)
    try:
        health = bridge.health()
        assert health["leakCheckerHealthy"] is False
        assert health["sourceCount"] == 0
        assert health["statePath"] == state_path

        source = bridge.observe_astrbot_message(
            umo="aiocqhttp:FriendMessage:42",
            sender_id="user",
            sender_name="owner",
            text="I like apples.",
            message_id="m1",
            owner=True,
        )
        assert source["id"] == "astrbot:aiocqhttp:FriendMessage:42:m1"
        assert source["speakerName"] == "owner"

        snap = bridge.capture_snapshot(run_id="py-run-1", cycle="manual")
        assert snap["runId"] == "py-run-1"
        assert snap["sourceIds"] == [source["id"]]
        assert len(snap["snapshotHash"]) == 64

        proposal = {
            "runId": "py-run-1",
            "actorId": "python-test",
            "actorType": "model",
            "inputSnapshotHash": snap["snapshotHash"],
            "candidateKind": "fact",
            "subject": "user",
            "topicSlot": "preference.food",
            "content": "user likes apples",
            "evidenceSpans": [
                {
                    "sourceId": source["id"],
                    "startOffset": 0,
                    "endOffset": len("I like apples."),
                    "quotedText": "I like apples.",
                }
            ],
            "reason": "python bridge test",
        }
        receipt = bridge.commit_proposal(proposal)["receipt"]
        assert receipt["accepted"] is True
        assert receipt["resultingStatus"] == "candidate"
        assert len(bridge.list_items()) == 1

        context = build_astrbot_egress_context(
            umo="aiocqhttp:FriendMessage:42",
            sender_id="user",
            group=False,
            owner=True,
            leak_checker_healthy=False,
        )
        egress = bridge.egress(context)
        assert egress["memoryInjectionActive"] is True
        assert "user likes apples" in (egress.get("promptBlock") or "")
        assert "no memory injection" not in (egress.get("promptBlock") or "")

        with pytest.raises(TsCoreBridgeError) as exc:
            bridge.request("not-an-op")
        assert getattr(exc.value, "code", "") == "BAD_REQUEST"

        bridge.close()
        # A closed bridge restarts its Node child on the next request.
        assert bridge.health()["itemCount"] == 1
    finally:
        bridge.close()
