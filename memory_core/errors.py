"""Core 异常。需要确认是正常返回（models.ProposalResult），不在此抛异常。"""


class MemoryCoreError(Exception):
    """Core 基础异常。"""


class SourceRequiredError(MemoryCoreError):
    """事实认知缺少来源。"""


class NotFoundError(MemoryCoreError):
    """对象不存在或不在当前 scope（不泄露跨 scope 存在性）。"""


class ScopeError(MemoryCoreError):
    """越权 / scope 不匹配。"""
