# -*- coding: utf-8 -*-
"""main.py 的相对导入分支：AstrBot 以包内模块加载时必须走 from . import ..."""
import importlib.util
import os
import sys
import types

PLUGIN_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def test_main_package_import_path(tmp_path, monkeypatch):
    monkeypatch.setenv("JJ_MEMORY_DIR", str(tmp_path))
    name = "mc_pkg_probe_ts"
    pkg = types.ModuleType(name)
    pkg.__path__ = [PLUGIN_DIR]
    sys.modules[name] = pkg
    spec = importlib.util.spec_from_file_location(name + ".main", os.path.join(PLUGIN_DIR, "main.py"))
    module = importlib.util.module_from_spec(spec)
    sys.modules[name + ".main"] = module
    try:
        spec.loader.exec_module(module)
        assert module.PLUGIN_NAME == "astrbot_plugin_memory_commit"
        assert hasattr(module, "MemoryCommitPlugin")
    finally:
        for key in list(sys.modules):
            if key == name or key.startswith(name + "."):
                sys.modules.pop(key, None)
