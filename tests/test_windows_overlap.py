# -*- coding: utf-8 -*-
"""时间窗互不重叠的判定：时间写坏 ≠ 时间不同。

refactor-log.md:197 记的那个既有缺陷——两条记忆的 window.from/to 都是同一个
非法字符串时，_windows_overlap 走 _parse_time，解析失败退回 time.time()，
四次调用拿到递增的四个「现在」，算出来「窗互不重叠」，classify_conflict
判成 temporal。也就是两条完全一样、都写坏了的记忆互相矛盾。

修法：走 _parse_time_cached，解析不出就是 0，和「没写时间窗」同等对待，
返回 True 不误分。

回退实验：把 ledger.py 的 _windows_overlap 改回 _parse_time(...)，本文件
第 1、3 条会红。
"""
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import ledger as L  # noqa: E402

BAD = "2026/11/28 12:00"          # 斜杠格式，_parse_time_cached 不认
OK_A = "2026-11-28T09:00:00"
OK_B = "2026-11-28T18:00:00"


def _w(f, t):
    return {"from": f, "to": t}


class WindowsOverlapTest(object):
    def test_both_windows_broken_is_unknown_not_disjoint(self):
        """refactor-log.md:197 的原场景：两边同一串非法时间，不许判成不重叠。"""
        assert L._windows_overlap(_w(BAD, BAD), _w(BAD, BAD)) is True

    def test_valid_windows_still_compared(self):
        # 真不重叠的还得判 false，不能为了修上面那条把判定废掉
        assert L._windows_overlap(_w("2026-11-01", "2026-11-02"),
                                  _w("2026-11-05", "2026-11-06")) is False
        assert L._windows_overlap(_w(OK_A, OK_B), _w("2026-11-28T17:00:00",
                                                     "2026-11-28T20:00:00")) is True

    def test_one_side_broken_is_unknown(self):
        # 一边写坏、一边正常：判不出，不是「不重叠」
        assert L._windows_overlap(_w(BAD, BAD), _w("2026-11-05", "2026-11-06")) is True

    def test_empty_window_is_unknown(self):
        assert L._windows_overlap(_w("", ""), _w("2026-11-05", "2026-11-06")) is True

    def test_non_string_values_do_not_crash(self):
        assert L._windows_overlap(_w(None, 0), _w("2026-11-05", "2026-11-06")) is True

    def test_euler_window_containment(self):
        # 一天完全包住另一天：算重叠
        assert L._windows_overlap(_w("2026-11-01", "2026-11-30"),
                                  _w("2026-11-10", "2026-11-10")) is True


class ClassifyConflictBadWindowTest(object):
    def test_classify_conflict_does_not_call_bad_windows_temporal(self):
        """走到 classify_conflict：两条同文但时间窗都写坏，不该判 temporal。"""
        cond = {"window": {"from": BAD, "to": BAD}}
        verdict = L.classify_conflict(
            "空调开 26 度", "空调开 24 度",
            a_cond=cond, b_cond=cond,
        )
        assert verdict != "temporal", verdict

    def test_classify_conflict_still_sees_real_temporal(self):
        # 对照：窗真不重叠、词面互斥，temporal 照旧可达（没把整条路堵死）
        va = {"window": {"from": "2026-07-01", "to": "2026-07-02"}}
        vb = {"window": {"from": "2026-12-01", "to": "2026-12-02"}}
        verdict = L.classify_conflict("想吃热的", "想吃冷的",
                                      a_cond=va, b_cond=vb)
        assert verdict == "temporal", verdict
