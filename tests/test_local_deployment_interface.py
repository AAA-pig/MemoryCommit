# -*- coding: utf-8 -*-
"""Local-first deployment interface: real CLI probes, owner boundaries and graceful shutdown."""
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import ts_core_bridge as tb  # noqa: E402

OWNER = {"id": "owner-1", "isOwner": True, "authenticated": True, "channelType": "owner_dm"}


def test_local_deployment_probes_snapshot_boundaries_and_real_graceful_shutdown(tmp_path):
    bridge = tb.TsCoreBridge(state_path=str(tmp_path / "state.json"), timeout=20)
    try:
        live = bridge.liveness_probe()
        assert live["ok"] is True and live["alive"] is True and live["probe"] == "liveness"
        assert "statePath" not in json.dumps(live)
        ready = bridge.readiness_probe()
        assert ready["probe"] == "readiness" and "checks" in ready
        assert "statePath" not in json.dumps(ready)
        bridge.observe_astrbot_message(
            umo="owner:FriendMessage:1", sender_id="owner-1", text="SECRET_LOCAL_DEPLOY_RAW", message_id="m1", owner=True,
        )
        denied = bridge.supervision_snapshot({**OWNER, "channelType": "group"})
        assert denied["ok"] is False and denied["reasonCode"] == "OWNER_CHANNEL_REQUIRED"
        denied_auth = bridge.supervision_snapshot({**OWNER, "authenticated": False})
        assert denied_auth["ok"] is False
        snapshot = bridge.supervision_snapshot(OWNER)
        assert snapshot["ok"] is True and snapshot["schema"] == "local-supervision/v1"
        text = json.dumps(snapshot, ensure_ascii=False)
        assert "SECRET_LOCAL_DEPLOY_RAW" not in text
        assert "statePath" not in text
        assert snapshot["counts"]["sources"] == 1
        bad_shutdown = bridge.request_graceful_shutdown({**OWNER, "channelType": "group"})
        assert bad_shutdown["ok"] is False and bad_shutdown["reasonCode"] == "OWNER_CHANNEL_REQUIRED"
        assert bridge._proc is not None and bridge._proc.poll() is None
        accepted = bridge.request_graceful_shutdown(OWNER)
        assert accepted["ok"] is True and accepted["accepted"] is True
        process = bridge._proc
        assert process is not None
        assert process.wait(timeout=5) == 0
    finally:
        bridge.close()


def test_local_deployment_probe_rejects_unknown_arguments(tmp_path):
    bridge = tb.TsCoreBridge(state_path=str(tmp_path / "state.json"), timeout=20)
    try:
        with pytest.raises(tb.TsCoreBridgeError) as err:
            bridge.request("liveness_probe", {"unexpected": True})
        assert err.value.code == "BAD_REQUEST"
    finally:
        bridge.close()
