# -*- coding: utf-8 -*-
"""候选池口径（P1）：注入条数和候选池条数必须分开算。

背景：搜索、线索桥、兜底三条路线原来各写一个 `slots * 3`，兜底还多套了
`max(..., 6)`。数字散在三处的后果是一处改了另两处不知道，而且没人说得清
「9」到底是凭什么定的。

实测（2133 次真实注入、1024 条真库记忆）：单次检索命中中位数 262 条，但
BM25 分数断崖式下跌——≥top×0.9 的中位只有 1 条，×0.7 是 2 条，×0.5 才 5 条。
注入 3 条时第 3 名还有第 1 名的 73% 分；池子扩到第 9 名只剩 42%。
所以池子取 slots×3 是「卡在分数还有意义的地方」，不是越大越好。
"""
import importlib
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import ledger_core as C  # noqa: E402


class CandidatePoolTest(object):
    def test_default_slots_give_nine(self):
        # slots=3 是默认注入条数，池子就该是 9
        assert C.candidate_pool_size(3) == 9

    def test_has_floor(self):
        # slots 给 1 时池子不能塌成 3：太少候选会让兜底整轮空转
        assert C.candidate_pool_size(1) == C.CANDIDATE_POOL_MIN
        assert C.candidate_pool_size(0) == C.CANDIDATE_POOL_MIN

    def test_scales_with_slots(self):
        assert C.candidate_pool_size(5) == 5 * C.CANDIDATE_POOL_FACTOR
        assert C.candidate_pool_size(10) == 10 * C.CANDIDATE_POOL_FACTOR

    @pytest.mark.parametrize("bad", ["", "x", None, -5, 0, "-3"])
    def test_never_raises(self, bad):
        """脏输入不许炸：这个值直接喂给 recall(limit=...)，炸了整轮注入就没了。"""
        assert C.candidate_pool_size(bad) >= 1

    def test_string_number_works(self):
        assert C.candidate_pool_size("4") == 4 * C.CANDIDATE_POOL_FACTOR

    def test_pool_is_always_bigger_than_injection(self):
        """池子必须严格大于注入条数，否则「排序截断前先筛掉沉淀」那道就没意义。"""
        for slots in range(1, 12):
            assert C.candidate_pool_size(slots) > slots
