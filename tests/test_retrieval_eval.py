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
    monkeypatch.setattr(ti.time, "monotonic", lambda: 1.0)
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


@requires_node
def test_retrieval_eval_v4_expected_empty_categories_and_sanitized_output(tmp_path):
    state = _seed_state(tmp_path)
    before = hashlib.sha256(state.read_bytes()).hexdigest()
    item_id = next(iter(json.loads(state.read_text(encoding="utf-8"))["items"]))
    evdir = tmp_path / "evaluation-v4"
    evdir.mkdir()
    private = "PRIVATE_QUERY_SENTINEL_f1_9a3b"
    cases = [
        {"caseId": "positive", "query": f"apples {private}", "expectedItemIds": [item_id], "caseType": "positive"},
        {"caseId": "ambiguous", "query": "apples", "expectedItemIds": [item_id], "caseType": "ambiguous"},
        {"caseId": "stale", "query": "apples", "expectedItemIds": [item_id], "forbiddenItemIds": ["legacy-item:old"], "caseType": "conflicting_stale"},
        {"caseId": "scene", "query": "apples", "expectedItemIds": [item_id], "forbiddenItemIds": ["other-scene"], "caseType": "subject_scene_separated"},
        {"caseId": "disclosure", "query": "apples", "expectedItemIds": [item_id], "caseType": "disclosure_gated"},
        {"caseId": "negative", "query": "banana smoothie", "expectedEmpty": True, "caseType": "negative"},
        {"caseId": "negative-private", "query": private, "expectedEmpty": True, "caseType": "negative"},
    ]
    (evdir / "golden_cases.jsonl").write_text(
        "\n".join(json.dumps(case) for case in cases) + "\n", encoding="utf-8"
    )
    report = retrieval_eval.run_retrieval_eval(
        state, evaluation_dir=evdir, sample=0, limit=10, now_utc="2026-12-17T00:00:00.000Z"
    )
    assert report["schema"] == "retrieval-eval/v4"
    assert report["stateUnchanged"] is True
    assert hashlib.sha256(state.read_bytes()).hexdigest() == before
    assert report["negative"]["cases"] == 2
    assert report["negative"]["passed"] == 2
    for category in ("positive", "ambiguous", "conflicting_stale", "subject_scene_separated", "disclosure_gated", "negative"):
        assert category in report["byCaseType"], category
    latest = (evdir / "retrieval-eval-latest.json").read_text(encoding="utf-8")
    trend = (evdir / "retrieval-eval.jsonl").read_text(encoding="utf-8")
    raw = json.dumps(report, ensure_ascii=False)
    assert private not in raw and private not in latest and private not in trend
    assert "user likes apples" not in raw and "I like apples." not in raw
    for row in report["cases"]:
        assert "query" not in row and "note" not in row
        assert len(row["querySha256"]) == 64
    assert report["cases"][-2]["expectedEmpty"] is True
    assert report["cases"][-2]["passed"] is True
    assert report["cases"][-2]["topKCount"] == 0
    assert report["cases"][0]["querySha256"] == hashlib.sha256(cases[0]["query"].encode("utf-8")).hexdigest()
    assert report["cases"][0]["passed"] is True


@requires_node
def test_retrieval_eval_invalidates_golden_cases_after_confirmed_purge(tmp_path):
    state = _seed_state(tmp_path)
    item_id = next(iter(json.loads(state.read_text(encoding="utf-8"))["items"]))
    with TsCoreBridge(state_path=str(state), timeout=30.0) as bridge:
        request = bridge.request_forget(item_id)
        confirmed = bridge.confirm_forget_request(request["requestId"], ti.OWNER_DELETION_ACTOR)
        assert confirmed["ok"] is True
    evdir = tmp_path / "evaluation-purge"
    evdir.mkdir()
    cases = [
        {"caseId": "purged-positive", "query": "apples", "expectedItemIds": [item_id], "caseType": "positive"},
        {"caseId": "still-valid-negative", "query": "no-match-anywhere-zzz", "expectedEmpty": True, "caseType": "negative"},
    ]
    (evdir / "golden_cases.jsonl").write_text("\n".join(json.dumps(c) for c in cases) + "\n", encoding="utf-8")
    report = retrieval_eval.run_retrieval_eval(
        state, evaluation_dir=evdir, sample=5, limit=10, now_utc="2026-12-17T00:00:00.000Z"
    )
    assert report["goldenInvalidated"] == 1
    assert report["goldenInvalidatedCases"] == [{"caseId": "purged-positive", "reason": "expected_item_purged"}]
    assert report["golden"]["cases"] == 1
    assert [row["caseId"] for row in report["cases"] if row["kind"] == "golden"] == ["still-valid-negative"]
    assert all(row.get("caseId") != "purged-positive" for row in report["cases"])


def test_retrieval_eval_imports_when_plugin_dir_missing_from_sys_path(monkeypatch):
    plugin_dir = Path(ti.__file__).resolve().parent
    saved_module = sys.modules.get("retrieval_eval")
    monkeypatch.setattr(sys, "path", [p for p in sys.path if Path(p or ".").resolve() != plugin_dir])
    sys.modules.pop("retrieval_eval", None)
    try:
        loaded = ti._import_retrieval_eval()
        assert Path(loaded.__file__).resolve() == plugin_dir / "retrieval_eval.py"
        assert str(plugin_dir) in sys.path
    finally:
        if saved_module is not None:
            sys.modules["retrieval_eval"] = saved_module
