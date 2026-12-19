# -*- coding: utf-8 -*-
"""Offline two-stage calibration contract tests (pure math, no auto-tuning)."""
import copy
import json

import pytest

import offline_calibration as oc


def _agg(cases=100, hits=90, leaks=0, resurrections=0, **extra):
    return {"cases": cases, "hits": hits, "leakCount": leaks, "resurrectionCount": resurrections, **extra}


def _payload():
    return {
        "schema": "offline-calibration/v1",
        "datasetId": "synthetic-calibration-v1",
        "plateauEpsilon": 0.05,
        "budgetCandidates": [
            {"id": "b-low", "slots": 2, "totalChars": 160, "perItemChars": 40, "splits": {"train": _agg(hits=80), "validation": _agg(hits=80)}},
            {"id": "b-mid", "slots": 4, "totalChars": 420, "perItemChars": 80, "splits": {"train": _agg(hits=84), "validation": _agg(hits=90)}},
            {"id": "b-high", "slots": 6, "totalChars": 600, "perItemChars": 100, "splits": {"train": _agg(hits=85), "validation": _agg(hits=88)}},
            {"id": "b-leak", "slots": 8, "totalChars": 800, "perItemChars": 120, "splits": {"train": _agg(hits=95), "validation": _agg(hits=99, leaks=1)}},
        ],
        "coolingCandidates": [
            {"id": "c-short", "budgetId": "b-mid", "cooldownMinutes": 10, "splits": {"train": _agg(hits=80), "validation": _agg(hits=82)}},
            {"id": "c-mid", "budgetId": "b-mid", "cooldownMinutes": 25, "splits": {"train": _agg(hits=85), "validation": _agg(hits=90)}},
            {"id": "c-long", "budgetId": "b-mid", "cooldownMinutes": 60, "splits": {"train": _agg(hits=84), "validation": _agg(hits=87)}},
            {"id": "c-leak", "budgetId": "b-mid", "cooldownMinutes": 120, "splits": {"train": _agg(hits=95), "validation": _agg(hits=99, resurrections=1)}},
            {"id": "c-wrong-budget", "budgetId": "b-high", "cooldownMinutes": 5, "splits": {"train": _agg(hits=99, leaks=0), "validation": _agg(hits=99)}},
        ],
    }


def test_two_stage_plateau_selection_and_hard_zero_constraints():
    result = oc.evaluate_offline_calibration(_payload())
    assert result["ok"] is True
    assert result["advisoryOnly"] is True and result["applied"] is False
    assert result["stageA"]["selectedBudgetId"] == "b-mid"
    assert result["stageA"]["plateauIds"] == ["b-high", "b-mid"]
    assert result["stageB"]["selectedCoolingId"] == "c-long"
    assert result["stageB"]["selectedCooldownMinutes"] == 60
    assert result["stageB"]["plateauIds"] == ["c-long", "c-mid"]
    assert result["stageB"]["budgetId"] == "b-mid"
    rejected_ids = {(row["stage"], row["id"]) for row in result["rejectedCandidates"]}
    assert ("budget", "b-leak") in rejected_ids and ("cooling", "c-leak") in rejected_ids
    assert all(row["id"] != "c-wrong-budget" for row in result["rejectedCandidates"])
    assert result["hardConstraints"] == {"zeroLeakage": True, "zeroResurrection": True}
    assert result["monitoringBuckets"] == {"slots": "slots_3_4", "totalChars": "chars_321_420", "perItemChars": "item_41_80", "cooldownMinutes": "cool_31_60"}
    assert "query" not in json.dumps(result) and "content" not in json.dumps(result)


def test_calibration_input_is_strictly_content_free_and_requires_train_validation_split():
    leaky_input = _payload()
    leaky_input["budgetCandidates"][0]["splits"]["validation"]["rawText"] = "private text"
    with pytest.raises(oc.OfflineCalibrationContractError, match="content-free"):
        oc.evaluate_offline_calibration(leaky_input)
    missing_split = _payload()
    del missing_split["budgetCandidates"][0]["splits"]["validation"]
    with pytest.raises(oc.OfflineCalibrationContractError, match="train and validation"):
        oc.evaluate_offline_calibration(missing_split)
    extra_top = _payload()
    extra_top["queries"] = ["private query"]
    with pytest.raises(oc.OfflineCalibrationContractError, match="unknown/content field"):
        oc.evaluate_offline_calibration(extra_top)


def test_calibration_hash_is_reproducible_for_candidate_order_and_cli_skeleton(tmp_path, capsys):
    forward = oc.evaluate_offline_calibration(_payload())
    reverse = copy.deepcopy(_payload())
    reverse["budgetCandidates"].reverse()
    reverse["coolingCandidates"].reverse()
    backward = oc.evaluate_offline_calibration(reverse)
    assert forward["inputSha256"] == backward["inputSha256"]
    assert forward["stageA"] == backward["stageA"] and forward["stageB"] == backward["stageB"]
    path = tmp_path / "calibration.json"
    path.write_text(json.dumps(_payload()), encoding="utf-8")
    assert oc.main(["--input", str(path)]) == 0
    printed = json.loads(capsys.readouterr().out)
    assert printed["stageA"]["selectedBudgetId"] == "b-mid"
    assert printed["applied"] is False


def test_calibration_returns_no_feasible_result_when_hard_zero_constraint_rejects_every_candidate():
    payload = _payload()
    for candidate in payload["budgetCandidates"]:
        candidate["splits"]["train"]["leakCount"] = 1
    result = oc.evaluate_offline_calibration(payload)
    assert result["ok"] is False and result["errorCode"] == "NO_FEASIBLE_BUDGET"
    assert result["applied"] is False and result["advisoryOnly"] is True
