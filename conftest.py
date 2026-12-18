# -*- coding: utf-8 -*-
"""测试环境：最小 AstrBot 假外壳 + 仓内临时目录。"""
import importlib.util
import os
import shutil
import sys
import tempfile
import types
from pathlib import Path

import pytest

# On this Windows sandbox, directories created with Python's 0700 mode inherit a
# DACL that denies the creating user the right to list them (WinError 5).
# pytest's tmp_path uses mkdtemp/0700, so normalise directory creation mode here.
if os.name == "nt":
    _original_os_mkdir = os.mkdir

    def _mkdir_with_listable_mode(path, mode=0o777, *args, **kwargs):
        del mode
        return _original_os_mkdir(path, 0o777, *args, **kwargs)

    os.mkdir = _mkdir_with_listable_mode


class _Anything:
    """吃任意属性、任意调用；单参数单可调用对象时当装饰器透传。"""

    def __init__(self, *a, **kw):
        pass

    def __getattr__(self, name):
        return _Anything()

    def __call__(self, *a, **kw):
        if len(a) == 1 and not kw and callable(a[0]):
            return a[0]
        return _Anything()


class _Filter(_Anything):
    def command(self, *a, **kw):
        return _Anything()

    def event_message_type(self, *a, **kw):
        return _Anything()

    def llm_tool(self, *a, **kw):
        return _Anything()


class _Star:
    def __init__(self, *a, **kw):
        pass


class _Context:
    def __init__(self, *a, **kw):
        pass


def _install_stub():
    if importlib.util.find_spec("astrbot") is not None:
        return
    astrbot = types.ModuleType("astrbot")
    api = types.ModuleType("astrbot.api")
    api.logger = _Anything()
    event = types.ModuleType("astrbot.api.event")
    event.AstrMessageEvent = type("AstrMessageEvent", (), {})
    event.filter = _Filter()
    star = types.ModuleType("astrbot.api.star")
    star.Context = _Context
    star.Star = _Star
    star.register = _Anything()
    api.event = event
    api.star = star
    astrbot.api = api
    for name, mod in (("astrbot", astrbot), ("astrbot.api", api),
                      ("astrbot.api.event", event), ("astrbot.api.star", star)):
        sys.modules[name] = mod


_install_stub()

# Automatic background retrieval evaluations are explicitly tested; keep other tests quiet.
os.environ.setdefault("JJ_MEMORY_RETRIEVAL_EVAL_INTERVAL_HOURS", "0")


@pytest.fixture(scope="session", autouse=True)
def _sandbox_session_env():
    # The repository .temp directory can be access-restricted in this sandbox;
    # use an ignored workspace-local directory for pytest temp files instead.
    tmp_dir = Path(__file__).resolve().parent / ".test-tmp-pytest-2" / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    orig_tempdir = tempfile.tempdir
    tempfile.tempdir = str(tmp_dir)
    try:
        yield
    finally:
        tempfile.tempdir = orig_tempdir
        shutil.rmtree(tmp_dir, ignore_errors=True)
