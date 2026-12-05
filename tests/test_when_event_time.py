# -*- coding: utf-8 -*-
"""注入里那句时间话（`_when`）的契约。

背景：原来一律用 created_at，于是「两周前发生、今天才入库」的事会被说成
「几分钟前的事」，时间跟内容对不上，读起来像编的。改成先认 start_time。

另一半是解析失败：human_ago 走 _parse_time，解析不出来会退回「现在」。
所以时间字段写坏的老记忆（B 站同步脚本旧格式、手改过的行）会被说成
「刚刚的事」——比原来那个谎还大。这条现在必须说「时间不明」。

回退实验：把 _when 里那两个 _parse_time_cached 判断删掉、退回
`human_ago(rec or ev)`，本文件 4 条会红。
"""
import os
import sys
import time

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import ledger as L  # noqa: E402
from ledger_recall import _when  # noqa: E402


def _iso(days_ago=0.0, hours_ago=0.0):
    return time.strftime("%Y-%m-%dT%H:%M:%S",
                         time.localtime(time.time() - days_ago * 86400 - hours_ago * 3600))


class WhenTest(object):
    def _row(self, **kw):
        base = {"start_time": "", "created_at": ""}
        base.update(kw)
        return base

    def test_event_time_wins_when_different_day(self):
        # 事情发生在上周，今天才记账：说的是「1 周前的事」，不是「刚刚记下的」
        r = self._row(start_time=_iso(days_ago=9), created_at=_iso())
        assert _when(r, human_ago=L.human_ago) == "1 周前的事"

    def test_same_day_stays_recorded(self):
        # 同一天发生同一天记，本来就是一回事，别把话拆成两句。
        # 日期必须写死：用「N 小时前」在凌晨会把两个时间推到不同日期，
        # 这条测试会假红（曾经真的红过）。
        ev = "2026-01-15T12:00:00"
        rec = "2026-01-15T13:00:00"
        r = self._row(start_time=ev, created_at=rec)
        got = _when(r, human_ago=L.human_ago)
        assert got == L.human_ago(rec) + "记下的"
        assert "的事" not in got

    def test_no_start_time_falls_back_to_created_at(self):
        r = self._row(created_at=_iso(days_ago=3))
        assert _when(r, human_ago=L.human_ago) == "3 天前记下的"

    def test_tail_is_kept_for_sunk_memories(self):
        r = self._row(start_time=_iso(days_ago=9), created_at=_iso())
        assert _when(r, human_ago=L.human_ago, tail="（沉下去了）") == "1 周前的事（沉下去了）"

    def test_broken_start_time_does_not_claim_just_now(self):
        """时间字段写坏的老行不能说成「刚刚的事」——退回记账时间。"""
        r = self._row(start_time="2026/11/28 12:00", created_at=_iso(days_ago=3))
        got = _when(r, human_ago=L.human_ago)
        assert got == "3 天前记下的"
        assert "刚刚" not in got

    def test_both_broken_says_time_unknown(self):
        r = self._row(start_time="不是时间", created_at="")
        assert _when(r, human_ago=L.human_ago) == "时间不明的事"

    def test_16_digit_legacy_format_is_unparsable_not_just_now(self):
        # B 站同步脚本旧版写的 16 位无秒格式，2026-11-17 那批数据修复的就是它
        r = self._row(start_time="2026-11-01 08:30", created_at=_iso(days_ago=3))
        assert _when(r, human_ago=L.human_ago) == "3 天前记下的"


class WhenIntegrationTest(object):
    def test_render_brief_says_event_time(self, tmp_path):
        """走真库：事件时间进注入，不是记账时间。"""
        led = L.Ledger(str(tmp_path / "ledger.db"))
        led.remember("两周前在咖啡馆打烊后擦杯子", start_time=_iso(days_ago=14),
                     importance=0.7, tags="杯子")
        led.remember("今天说的一句话", importance=0.4)
        result = led.activate(query="擦杯子")
        text = led.render_brief(result)
        # 只断言出现的那条：14 天前的事就说「2 周前的事」，绝不说「刚刚的事」
        assert "2 周前的事" in text
        assert "刚刚的事" not in text
