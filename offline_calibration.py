# -*- coding: utf-8 -*-
"""Offline, advisory-only calibration contract for injection budget and cooling.

This module only does deterministic arithmetic/validation over content-free
aggregates. It never reads state, runs a model, edits config, or changes a gate.
Two stages are deliberately ordered: (A) injection budget (slots, total chars,
per-item cap), then (B) cooling minutes at the selected budget.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
from typing import Any

CONTRACT = "offline-calibration/v1"
RESULT_SCHEMA = "offline-calibration-result/v1"
SPLITS = ("train", "validation")
MACHINE_ID_CHARS = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.:-")

# Content-free monitoring buckets: labels are fixed constants, never text from memory.
BUCKET_DEFINITIONS = {
    "slots": [(2, "slots_1_2"), (4, "slots_3_4"), (8, "slots_5_8"), (None, "slots_gt_8")],
    "totalChars": [(160, "chars_le_160"), (320, "chars_161_320"), (420, "chars_321_420"), (640, "chars_421_640"), (None, "chars_gt_640")],
    "perItemChars": [(40, "item_le_40"), (80, "item_41_80"), (120, "item_81_120"), (None, "item_gt_120")],
    "cooldownMinutes": [(15, "cool_le_15"), (30, "cool_16_30"), (60, "cool_31_60"), (180, "cool_61_180"), (None, "cool_gt_180")],
    "latencyP95Ms": [(100, "lat_lt_100"), (300, "lat_100_300"), (1000, "lat_300_1000"), (None, "lat_ge_1000")],
}


class OfflineCalibrationContractError(ValueError):
    """Invalid or leaky input contract."""


def canonical_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def bucket_for(name: str, value: int | float) -> str:
    for upper, label in BUCKET_DEFINITIONS[name]:
        if upper is None or value <= upper:
            return label
    raise AssertionError("unreachable bucket")


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _fail(path: str, message: str) -> None:
    raise OfflineCalibrationContractError("%s: %s" % (path, message))


def _machine_id(value: Any, path: str) -> str:
    if not isinstance(value, str) or not (1 <= len(value) <= 80) or any(ch not in MACHINE_ID_CHARS for ch in value):
        _fail(path, "must be a machine id (letters/digits/_.:-)")
    return value


def _split(raw: Any, path: str) -> dict:
    if not isinstance(raw, dict):
        _fail(path, "must be an aggregate object")
    allowed = {"cases", "hits", "leakCount", "resurrectionCount", "injections", "repeatHits", "degradedCount", "latencyP95Ms"}
    unknown = sorted(set(raw) - allowed)
    if unknown:
        _fail(path, "content-free contract forbids field %s" % unknown[0])
    for key in ("cases", "hits", "leakCount", "resurrectionCount"):
        if key not in raw:
            _fail(path + "." + key, "is required")
    cases, hits = raw["cases"], raw["hits"]
    if not _is_int(cases) or cases < 1: _fail(path + ".cases", "must be a positive integer")
    if not _is_int(hits) or hits < 0 or hits > cases: _fail(path + ".hits", "must be 0..cases")
    for key in ("leakCount", "resurrectionCount"):
        if not _is_int(raw[key]) or raw[key] < 0: _fail(path + "." + key, "must be a non-negative integer")
    out = {key: raw[key] for key in ("cases", "hits", "leakCount", "resurrectionCount")}
    for key in ("injections", "repeatHits", "degradedCount"):
        if key in raw:
            if not _is_int(raw[key]) or raw[key] < 0: _fail(path + "." + key, "must be a non-negative integer")
            out[key] = raw[key]
    if "latencyP95Ms" in raw:
        value = raw["latencyP95Ms"]
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0: _fail(path + ".latencyP95Ms", "must be >=0")
        out["latencyP95Ms"] = value
    return out


def _splits(raw: Any, path: str) -> dict:
    if not isinstance(raw, dict) or set(raw) != set(SPLITS):
        _fail(path, "must contain exactly train and validation")
    return {name: _split(raw[name], path + "." + name) for name in SPLITS}


def validate_calibration_payload(payload: Any) -> dict:
    """Validate the content-free input and return a canonical copy (sorted ids)."""
    if not isinstance(payload, dict): _fail("$", "must be an object")
    allowed = {"schema", "datasetId", "plateauEpsilon", "budgetCandidates", "coolingCandidates"}
    unknown = sorted(set(payload) - allowed)
    if unknown: _fail("$", "unknown/content field %s is forbidden" % unknown[0])
    if payload.get("schema") != CONTRACT: _fail("$.schema", "must equal " + CONTRACT)
    dataset_id = payload.get("datasetId")
    if not isinstance(dataset_id, str) or not (1 <= len(dataset_id) <= 120) or any(ch not in MACHINE_ID_CHARS for ch in dataset_id):
        _fail("$.datasetId", "must be a short machine id")
    epsilon = payload.get("plateauEpsilon")
    if isinstance(epsilon, bool) or not isinstance(epsilon, (int, float)) or epsilon < 0 or epsilon > 0.5:
        _fail("$.plateauEpsilon", "must be between 0 and 0.5")
    raw_budgets = payload.get("budgetCandidates")
    raw_cooling = payload.get("coolingCandidates")
    if not isinstance(raw_budgets, list) or not raw_budgets: _fail("$.budgetCandidates", "must be a non-empty array")
    if not isinstance(raw_cooling, list) or not raw_cooling: _fail("$.coolingCandidates", "must be a non-empty array")
    budgets = []
    seen = set()
    for i, raw in enumerate(raw_budgets):
        path = "$.budgetCandidates[%d]" % i
        if not isinstance(raw, dict): _fail(path, "must be an object")
        if set(raw) != {"id", "slots", "totalChars", "perItemChars", "splits"}: _fail(path, "fields must be id/slots/totalChars/perItemChars/splits")
        cid = _machine_id(raw["id"], path + ".id")
        if cid in seen: _fail(path + ".id", "duplicate id")
        seen.add(cid)
        for key in ("slots", "totalChars", "perItemChars"):
            if not _is_int(raw[key]) or raw[key] < 1: _fail(path + "." + key, "must be a positive integer")
        if raw["perItemChars"] > raw["totalChars"]: _fail(path + ".perItemChars", "must be <= totalChars")
        budgets.append({"id": cid, "slots": raw["slots"], "totalChars": raw["totalChars"], "perItemChars": raw["perItemChars"], "splits": _splits(raw["splits"], path + ".splits")})
    cooling = []
    cooling_seen = set()
    for i, raw in enumerate(raw_cooling):
        path = "$.coolingCandidates[%d]" % i
        if not isinstance(raw, dict): _fail(path, "must be an object")
        if set(raw) != {"id", "budgetId", "cooldownMinutes", "splits"}: _fail(path, "fields must be id/budgetId/cooldownMinutes/splits")
        cid = _machine_id(raw["id"], path + ".id")
        if cid in cooling_seen: _fail(path + ".id", "duplicate id")
        cooling_seen.add(cid)
        bid = _machine_id(raw["budgetId"], path + ".budgetId")
        cooldown = raw["cooldownMinutes"]
        if isinstance(cooldown, bool) or not isinstance(cooldown, (int, float)) or cooldown < 0: _fail(path + ".cooldownMinutes", "must be >=0")
        cooling.append({"id": cid, "budgetId": bid, "cooldownMinutes": cooldown, "splits": _splits(raw["splits"], path + ".splits")})
    budget_ids = {b["id"] for b in budgets}
    if any(c["budgetId"] not in budget_ids for c in cooling): _fail("$.coolingCandidates", "budgetId must name a budget candidate")
    budgets.sort(key=lambda row: row["id"])
    cooling.sort(key=lambda row: row["id"])
    return {"schema": CONTRACT, "datasetId": dataset_id, "plateauEpsilon": epsilon, "budgetCandidates": budgets, "coolingCandidates": cooling}


def _hit_rate(agg: dict) -> float:
    return agg["hits"] / agg["cases"]


def _feasible(candidate: dict) -> bool:
    return all(candidate["splits"][split]["leakCount"] == 0 and candidate["splits"][split]["resurrectionCount"] == 0 for split in SPLITS)


def _rate_rows(candidate: dict) -> dict:
    return {name: round(_hit_rate(candidate["splits"][name]), 6) for name in SPLITS}


def evaluate_offline_calibration(payload: Any) -> dict:
    """Select a budget plateau first, then cooling within that exact budget."""
    data = validate_calibration_payload(payload)
    eps = float(data["plateauEpsilon"])
    rejected: list[dict] = []
    for c in data["budgetCandidates"]:
        if not _feasible(c): rejected.append({"stage": "budget", "id": c["id"], "reason": "leak_or_resurrection"})
    feasible_budgets = [c for c in data["budgetCandidates"] if _feasible(c)]
    if not feasible_budgets:
        return {"ok": False, "contract": CONTRACT, "errorCode": "NO_FEASIBLE_BUDGET", "rejectedCandidates": rejected, "advisoryOnly": True, "applied": False}
    best_budget_rate = max(_hit_rate(c["splits"]["validation"]) for c in feasible_budgets)
    budget_plateau = [c for c in feasible_budgets if _hit_rate(c["splits"]["validation"]) >= best_budget_rate - eps]
    budget_plateau.sort(key=lambda c: (c["slots"], c["totalChars"], c["perItemChars"], c["id"]))
    budget = budget_plateau[0]
    # Stage B is scoped to the selected budget ID; candidates for any other budget are ignored.
    stage_b_scoped = [c for c in data["coolingCandidates"] if c["budgetId"] == budget["id"]]
    feasible_cooling = []
    for c in stage_b_scoped:
        if _feasible(c): feasible_cooling.append(c)
        else: rejected.append({"stage": "cooling", "id": c["id"], "reason": "leak_or_resurrection"})
    if not feasible_cooling:
        return {"ok": False, "contract": CONTRACT, "errorCode": "NO_FEASIBLE_COOLING", "rejectedCandidates": rejected, "advisoryOnly": True, "applied": False}
    best_cooling_rate = max(_hit_rate(c["splits"]["validation"]) for c in feasible_cooling)
    cooling_plateau = [c for c in feasible_cooling if _hit_rate(c["splits"]["validation"]) >= best_cooling_rate - eps]
    cooling_plateau.sort(key=lambda c: (-c["cooldownMinutes"], c["id"]))
    cooling = cooling_plateau[0]
    normalized = canonical_json(data)
    return {
        "ok": True, "schema": RESULT_SCHEMA, "contract": CONTRACT,
        "datasetId": data["datasetId"], "inputSha256": hashlib.sha256(normalized.encode("utf-8")).hexdigest(),
        "plateauEpsilon": eps, "advisoryOnly": True, "applied": False,
        "hardConstraints": {"zeroLeakage": True, "zeroResurrection": True},
        "stageA": {"selectedBudgetId": budget["id"], "selected": {"slots": budget["slots"], "totalChars": budget["totalChars"], "perItemChars": budget["perItemChars"]}, "validationHitRate": round(best_budget_rate, 6), "trainHitRate": _rate_rows(budget)["train"], "plateauIds": sorted(c["id"] for c in budget_plateau), "selectionReason": "lowest_budget_within_plateau"},
        "stageB": {"selectedCoolingId": cooling["id"], "selectedCooldownMinutes": cooling["cooldownMinutes"], "budgetId": budget["id"], "validationHitRate": round(best_cooling_rate, 6), "trainHitRate": _rate_rows(cooling)["train"], "plateauIds": sorted(c["id"] for c in cooling_plateau), "selectionReason": "largest_cooldown_within_plateau"},
        "rejectedCandidates": rejected,
        "monitoringBuckets": {"slots": bucket_for("slots", budget["slots"]), "totalChars": bucket_for("totalChars", budget["totalChars"]), "perItemChars": bucket_for("perItemChars", budget["perItemChars"]), "cooldownMinutes": bucket_for("cooldownMinutes", cooling["cooldownMinutes"])},
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Offline advisory calibration (no auto-tune)")
    parser.add_argument("--input", required=True, help="offline-calibration/v1 JSON file")
    args = parser.parse_args(argv)
    try:
        payload = json.loads(Path(args.input).read_text(encoding="utf-8"))
        result = evaluate_offline_calibration(payload)
    except (OSError, ValueError, OfflineCalibrationContractError) as error:
        print(json.dumps({"ok": False, "errorCode": "INVALID_CONTRACT", "message": str(error)}, ensure_ascii=False))
        return 2
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))
    return 0 if result.get("ok") else 3


if __name__ == "__main__":
    raise SystemExit(main())
