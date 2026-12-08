"""MemoryCommit V1 纯 Python Core。

严禁 import astrbot。新表/新模型在独立 mc_ schema 演进。
6B 并行接入：旧 Ledger 仍是 6 工具/14 指令/2 钩子的生产引擎（旧
SCHEMA_VERSION=8 / DUMP_VERSION=6 / CORE_API_VERSION=4 与提交链格式不动），
新 Core 作为并行子系统挂载，自有版本口径 __version__ / MC_SCHEMA_VERSION。
"""
from .testing import isolated_db

__version__ = "1.0.0"

__all__ = ["isolated_db", "__version__"]
