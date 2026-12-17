# -*- coding: utf-8 -*-
"""Read-only retrieval evaluation harness tests."""
import asyncio
import hashlib
import json
import shutil
from pathlib import Path
import sys

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import retrieval_eval
import ts_core_integration as ti
from ts_core_bridge import TsCoreBridge

NODE = shutil.which("node")
BRIDGE = ROOT / "memorycommit" / "dist" / "bridge" / "cli.js"
requires_node = pytest.mark.skipif(not NODE or not BRIDGE.is_file(), reason="Node bridge unavailable")


def _seed_state(tmp_path):
    state = tmp_path / "state.json"
    with TsCoreBridge(state_path=str(state), timeout=30.0) as b:
        src = b.observe_astrbot_message(
            umo="eval:FriendMessage:u", sender_id="user", text="I like apples.", message_id="eval-m1", owner=True,
        )
        snap = b.capture_snapshot("eval-run", "manual")
        receipt = b.commit_proposal({
            "runId": "eval-run", "actorId": "test", "actorType": "model",
            "inputSnapshotHash": snap["snapshotHash"], "candidateKind": "fact", "subject": "user",
            "topicSlot": "preference.food", "content": "user likes apples",
            "evidenceSpans": [{"sourceId": src["id"], "startOffset": 0,
                                "endOffset": len("I like apples."), "quotedText": "I like apples."}],
            "reason": "eval test",
        })["receipt"]
        assert receipt["accepted"] is True, receipt
    return state


@requires_node
def test_retrieval_eval_self_recall_golden_trend_and_state_unchanged(tmp_path):
    state = _seed_state(tmp_path)
    before = hashlib.sha256(state.read_bytes()).hexdigest()
    evdir = tmp_path / "evaluation"
    evdir.mkdir()
    golden = {"query": "apples", "expectedItemIds": ["legacy-item:missing"], "note": "deliberate miss"}
    (evdir / "golden_cases.jsonl").write_text(json.dumps(golden) + "\n", encoding="utf-8")

    report = retrieval_eval.run_retrieval_eval(state, evaluation_dir=evdir, sample=5, limit=10, now_utc="2026-12-17T00:00:00.000Z")
    assert report["stateUnchanged"] is True
    assert report["stateSha256"] == before
    assert hashlib.sha256(state.read_bytes()).hexdigest() == before
    assert report["selfEcho"]["cases"] == 1
    assert report["selfEcho"]["top1Pct"] == 100.0
    assert "recallAt5Pct" not in report["selfEcho"]
    assert report["golden"]["cases"] == 1
    assert report["golden"]["recallAt10Pct"] == 0.0
    assert report["golden"]["mrr"] == 0.0
    assert "all" not in report
    assert (evdir / "retrieval-eval.jsonl").read_text(encoding="utf-8").count("\n") == 1
    assert json.loads((evdir / "retrieval-eval-latest.json").read_text(encoding="utf-8"))["selfEcho"]["top1Pct"] == 100.0
    assert retrieval_eval.last_run_epoch(state, evdir) is not None


@requires_node
def test_housekeeping_schedules_retrieval_eval_in_background_and_throttles(tmp_path, monkeypatch):
    state = _seed_state(tmp_path)
    bridge = TsCoreBridge(state_path=str(state), timeout=30.0)
    calls = []
    monkeypatch.setenv("JJ_MEMORY_RETRIEVAL_EVAL_INTERVAL_HOURS", "1")
    monkeypatch.setattr(ti, "_last_housekeeping", {})
    monkeypatch.setattr(ti, "_retrieval_eval_attempts", {})
    monkeypatch.setattr(retrieval_eval, "run_retrieval_eval", lambda path, sample=30: calls.append((path, sample)) or {})
    async def go():
        await ti._housekeeping(bridge)
        await asyncio.sleep(0)
        for task in list(ti._RETRIEVAL_EVAL_TASKS):
            await task
        assert not calls  # no golden set => selfEcho is not scheduled
        evdir = retrieval_eval.default_eval_dir(state)
        evdir.mkdir(exist_ok=True)
        (evdir / "golden_cases.jsonl").write_text('{"query":"apples","expectedItemIds":["i"]}\n', encoding="utf-8")
        ti._last_housekeeping.clear()
        await ti._housekeeping(bridge)
        await asyncio.sleep(0)
        for task in list(ti._RETRIEVAL_EVAL_TASKS):
            await task
        await ti._housekeeping(bridge)
        await asyncio.sleep(0)
        for task in list(ti._RETRIEVAL_EVAL_TASKS):
            await task
    try:
        asyncio.run(go())
    finally:
        bridge.close()
    assert len(calls) == 1
    assert calls[0][0] == str(state)
