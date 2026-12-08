# -*- coding: utf-8 -*-
"""P3 覆盖率补齐：sink.py / persona_cmd.py / main.py / memory_commands.py 的失败守卫与边界分支。

策略：
- sink.py 的编排函数（_sink_watermark / _write_sink_marks / _sink_gap_line / cmd_sink_backfill）
  以「受控替身 self + 替身 ledger」直接调用，精确触发各 except/continue/break 守卫——这些
  函数本就把常量与 auto_sink_summary/sink_anchor 当参数注入，替身驱动是正当单测，不是假断言。
- sink.py:389（wm_start_min == wm_end_max 的单值水位文案）在真实 Ledger 下不可达
  （recent_messages/count_messages_after 均 seq 严格 > after_seq，故 new_wm 必 > wm），
  属退化格式守卫；用替身把新旧水位构造成相等来真实触发该分支，不删逻辑、不加 pragma。
- persona_cmd.py 的 resolve OSError / 非普通文件守卫用 monkeypatch 故障注入真实触发。
- main.py / memory_commands.py 的兜底用真实插件 + monkeypatch 注入失败触发。
每条都做过回退实验（改坏被测守卫必红，还原 sha256 一致）。数据边界：全部 tmp，绝不碰线上库。
"""
import asyncio
import contextlib
import os
import re as _re
import sys
import time as _time
from pathlib import Path

import pytest

import sink
import persona_cmd

PLUGIN_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UMO = "123:FriendMessage:1"


# == 真实插件 harness（main / memory_commands / persona_reply 用）==============

@pytest.fixture()
def mod(tmp_path, monkeypatch):
    monkeypatch.setenv("JJ_MEMORY_DIR", str(tmp_path))
    monkeypatch.setenv("JJ_MEMORY_OWNERS", UMO)
    monkeypatch.setenv("JJ_MEMORY_MAINTAIN_EVERY", "20")
    monkeypatch.delenv("JJ_MEMORY_AUTO_SINK_EVERY", raising=False)
    sys.path.insert(0, PLUGIN_DIR)
    sys.modules.pop("main", None)
    import main
    yield main
    sys.modules.pop("main", None)


@pytest.fixture()
def plugin(mod):
    return mod.MemoryCommitPlugin(None)


class _Ev:
    def __init__(self, text="", umo=UMO):
        self._text = text
        self.unified_msg_origin = umo

    def get_message_str(self):
        return self._text

    def plain_result(self, text):
        return text


class _Req:
    def __init__(self, prompt="", system_prompt=""):
        self.prompt = prompt
        self.system_prompt = system_prompt


# == sink.py 替身 self / ledger ==============================================

class _FakeLed:
    def __init__(self, sessions=None, pending=None, count=None, fail=(), meta=None):
        self._sessions = sessions if sessions is not None else [{"session_id": "s1"}]
        self._pending = pending if pending is not None else [
            {"seq": 1, "role": "user", "content": "空调", "at": "t"}]
        self._count = count if count is not None else len(self._pending)
        self._fail = set(fail)
        self._meta = dict(meta or {})
        self.written = []

    def message_sessions(self):
        if "sessions" in self._fail:
            raise RuntimeError("sessions boom")
        return self._sessions

    def count_messages_after(self, wm, session_id=""):
        if "count" in self._fail:
            raise RuntimeError("count boom")
        return self._count

    def recent_messages(self, limit=20, after_seq=0, session_id=""):
        if "recent" in self._fail:
            raise RuntimeError("recent boom")
        return self._pending

    def meta_get(self, k, default=""):
        return self._meta.get(k, default)

    def meta_set(self, k, v):
        if "meta_set" in self._fail:
            raise RuntimeError("meta boom")
        self._meta[k] = v

    def latest_message_seq(self):
        return 9

    def restricted_auto_write(self):
        return contextlib.nullcontext()

    def remember(self, summary, **kw):
        if "remember" in self._fail:
            raise RuntimeError("remember boom")
        self.written.append(summary)
        return {"memory_id": "m1"}


class _FakeSelf:
    def __init__(self, led, wm=0):
        self.ledger = led
        self._wm = wm
        self.failures = []

    def _sink_watermark(self, sid, default_to_latest=True):
        return self._wm

    def _write_sink_marks(self, sid, new_wm):
        self.ledger.meta_set("pfx:" + sid, str(new_wm))

    def _note_failure(self, msg, e):
        self.failures.append((msg, str(e)))


def _backfill(fake_self, text="记忆补沉", summary_fn=None):
    ev = _Ev(text)

    async def go():
        return [x async for x in sink.cmd_sink_backfill(
            fake_self, ev, "自动沉淀", "type:auto_sink", 20,
            summary_fn if summary_fn is not None else sink.auto_sink_summary,
            _re, sink.sink_anchor)]
    return "\n".join(str(x) for x in asyncio.run(go()))


# -- _sink_watermark：坏整数兜底 / 初始化写回失败 ------------------------------

def test_sink_watermark_bad_int_falls_through():
    s = _FakeSelf(_FakeLed(meta={"pfx:s1": "notanint"}))
    assert sink._sink_watermark(s, "s1", False, "pfx:") == 0          # 276-277


def test_sink_watermark_init_set_fails():
    s = _FakeSelf(_FakeLed(fail={"meta_set"}))
    assert sink._sink_watermark(s, "s1", True, "pfx:") == 9           # 283-284
    assert s.failures[0][0] == "沉淀水位初始化失败"


def test_write_sink_marks_fails():
    s = _FakeSelf(_FakeLed(fail={"meta_set"}))
    sink._write_sink_marks(s, "s1", 5, "at_meta", "pfx:", _time)      # 295-296
    assert s.failures[0][0] == "沉淀水位写回失败"


def test_sink_gap_line_count_fails():
    led = _FakeLed(fail={"count"})
    s = _FakeSelf(led)
    out = sink._sink_gap_line(s, 0, "at_meta")                        # 312-313
    assert "未建索引 ? 条" in out and s.failures[0][0] == "沉淀统计失败"


# -- cmd_sink_backfill：各失败守卫 / 预算 break / 空摘要 / 退化水位 --------------

def test_backfill_sessions_fail():
    s = _FakeSelf(_FakeLed(fail={"sessions"}))
    out = _backfill(s)                                                # 326-329
    assert "补沉失败：列会话出错" in out and s.failures[0][0] == "补沉列会话失败"


def test_backfill_budget_break_across_sessions():
    # 外层预算 break（336-337）：预算用尽后，后续会话连「计数」都不进入。
    # 内层 break（360）只挡批内循环，挡不住进入会话计数——单看批/条数会被它遮住，
    # 故以「第二个会话是否被计数」咬住外层 break：去掉它 s2 也会被计数 → 红。
    class _Led(_FakeLed):
        def __init__(self):
            super().__init__(sessions=[{"session_id": "s1"}, {"session_id": "s2"}])
            self.counted = []

        def count_messages_after(self, wm, session_id=""):
            self.counted.append(session_id)
            return super().count_messages_after(wm, session_id=session_id)
    led = _Led()
    s = _FakeSelf(led)
    out = _backfill(s, "记忆补沉 1")                                   # 337
    assert "补沉完成：1 批 1 条" in out
    assert led.counted == ["s1"]


def test_backfill_count_fail_continues():
    s = _FakeSelf(_FakeLed(fail={"count"}))
    out = _backfill(s)                                                # 347-349
    assert "没有待补的原文" in out and s.failures[0][0] == "补沉计数失败"


def test_backfill_recent_fail_continues():
    s = _FakeSelf(_FakeLed(fail={"recent"}))
    out = _backfill(s)                                                # 356-358
    assert "没有待补的原文" in out and s.failures[0][0] == "补沉取原文失败"


def test_backfill_empty_summary_breaks():
    s = _FakeSelf(_FakeLed())
    out = _backfill(s, summary_fn=lambda rows, anchor="": "")         # 366
    assert "没有待补的原文" in out and s.ledger.written == []


def test_backfill_remember_fail_breaks():
    s = _FakeSelf(_FakeLed(fail={"remember"}))
    out = _backfill(s)                                                # 373-375
    assert "没有待补的原文" in out and s.failures[0][0] == "补沉写索引失败"


def test_backfill_equal_watermark_single_value_seg():
    # 退化守卫：真实 Ledger 下 new_wm 必 > wm，此分支不可达；替身构造相等水位真实触发。
    led = _FakeLed(pending=[{"seq": 5, "role": "user", "content": "空调", "at": "t"}], count=1)
    s = _FakeSelf(led, wm=5)
    out = _backfill(s)                                                # 389
    assert "水位 seq 5" in out and "→" not in out


# == persona_cmd.py：默认读取器 / resolve OSError / 非普通文件 =================

def test_persona_reply_default_file_reader(plugin, tmp_path, monkeypatch):
    d = tmp_path / "pf"
    d.mkdir()
    (d / "ok.txt").write_text("[70] 默认读取器来的\n", encoding="utf-8")
    monkeypatch.setattr(persona_cmd, "PERSONA_FILES_DIR", d)
    out = persona_cmd.persona_reply(plugin, "导入文件 ok.txt")          # 55,57,58
    assert "已手写写入 1 条" in out
    assert plugin.ledger.list_persona()[0]["content"] == "默认读取器来的"


def test_read_persona_file_resolve_oserror(mod, tmp_path, monkeypatch):
    d = tmp_path / "pf"
    d.mkdir()
    (d / "a.txt").write_text("x", encoding="utf-8")
    orig = Path.resolve

    def fake_resolve(self, strict=False):
        if strict:
            raise OSError("模拟磁盘错误")
        return orig(self, strict=strict)
    monkeypatch.setattr(Path, "resolve", fake_resolve)
    with pytest.raises(mod.LedgerError, match="打不开"):
        persona_cmd.read_persona_file("a.txt", base=d)                 # 165-166


def test_read_persona_file_not_regular(mod, tmp_path, monkeypatch):
    d = tmp_path / "pf"
    d.mkdir()
    (d / "a.txt").write_text("x", encoding="utf-8")
    monkeypatch.setattr(Path, "is_file", lambda self: False)
    with pytest.raises(mod.LedgerError, match="没找到文件"):
        persona_cmd.read_persona_file("a.txt", base=d)                 # 173


# == main.py：_auto_sink 空摘要兜底 / terminate 关 core 连接兜底 ================

def test_auto_sink_empty_summary_returns_empty(mod, plugin, monkeypatch):
    monkeypatch.setattr(mod, "AUTO_SINK_EVERY", 1)
    monkeypatch.setattr(mod, "auto_sink_summary", lambda rows, anchor="": "")
    plugin.ledger.meta_set(mod.SINK_SEQ_PREFIX + UMO, "0")
    plugin.ledger.append_message("user", "空调", session_id=UMO)
    assert plugin._auto_sink(UMO) == {}                                # 320


def test_terminate_core_close_swallowed(mod, plugin):
    class _BadClose:
        def close(self):
            raise RuntimeError("close boom")
    plugin._core_cx = _BadClose()
    asyncio.run(plugin.terminate())                                    # 801-802


# == memory_commands.py：注入时水位初始化失败只计数 ============================

def test_inject_watermark_init_failure_noted(mod, plugin, monkeypatch):
    monkeypatch.setattr(mod, "AUTO_SINK_EVERY", 1)

    def boom(*a, **k):
        raise RuntimeError("wm boom")
    monkeypatch.setattr(plugin, "_sink_watermark", boom)
    before = plugin.failures.total()
    asyncio.run(plugin.inject_memory(_Ev("空调"), _Req("空调")))        # 241-242
    assert plugin.failures.total() > before
