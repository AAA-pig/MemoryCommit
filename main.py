# -*- coding: utf-8 -*-
"""AstrBot shell for the TS Core-only MemoryCommit engine (I/O only)."""
from __future__ import annotations

from astrbot.api.event import AstrMessageEvent, filter
from astrbot.api.star import Context, Star, register

try:
    from . import ts_core_integration as _ts
except ImportError:
    import ts_core_integration as _ts

PLUGIN_NAME = "astrbot_plugin_memory_commit"
PLUGIN_VERSION = "2.0.0"

@register(PLUGIN_NAME, "助手", "记忆账本（TS Core 唯一引擎）", PLUGIN_VERSION)
class MemoryCommitPlugin(Star):
    def __init__(self, context: Context):
        super().__init__(context)
        self.bridge = _ts.make_bridge()

    @filter.command("记忆")
    async def cmd_memory(self, event: AstrMessageEvent):
        """记忆账本（TS Core）：/记忆 [状态|搜索|待确认|确认|...]"""
        yield event.plain_result(await _ts.run_command(self, event))
    @filter.llm_tool(name="memory_search")
    async def memory_search(self, event: AstrMessageEvent, query: str, limit: int = 5) -> str:
        """搜索 MemoryCommit 当前记忆（TS Core），并同时只读查询旧档（ledger / memory_core）。\n\n        Args:\n            query(string): 搜索词\n            limit(int): 最多返回几条，默认 5\n        """
        return await _ts.run_memory_search(self, event, query, limit)
    @filter.llm_tool(name="memory_propose")
    async def memory_propose(self, event: AstrMessageEvent, content: str, quote: str, candidate_kind: str = "experience", topic_slot: str = "general", reason: str = "", nominate: bool = False) -> str:
        """向 TS Core 提交记忆提案；Core 决定 candidate / active / pending_confirm。\n\n        Args:\n            content(string): 要记住的内容\n            quote(string): 必填；当前用户消息中支持该提案的原文逐字片段，不能编造\n            candidate_kind(string): fact/profile/experience/state/hypothesis/lesson/opinion\n            topic_slot(string): 主题槽位（防同槽位复活）\n            reason(string): 为什么要记\n            nominate(bool): true=单次陈述送 owner 确认队列\n        """
        return await _ts.run_memory_propose(self, event, content, candidate_kind, topic_slot, reason, nominate, quote=quote)
    @filter.llm_tool(name="memory_write")
    async def memory_write(self, event: AstrMessageEvent, content: str, quote: str, tags: str = "", level: str = "day", importance: float = 0.5) -> str:
        """旧接口：写入一条记忆提案（与 memory_propose 同一闸门，仍走 candidate/确认队列）。\n\n        Args:\n            content(string): 要记住的事\n            quote(string): 必填；当前用户消息中支持该提案的原文逐字片段\n            tags(string): 概念标签，逗号分隔；首标签当 topic_slot\n            level(string): topic/day/week/month/quarter/year\n            importance(float): 0-1，仅作排序提示（不能钉住）\n        """
        return await _ts.run_memory_write(self, event, content, tags, level, importance, quote=quote)
    @filter.llm_tool(name="memory_request_forget")
    async def memory_request_forget(self, event: AstrMessageEvent, memory_id: str, reason: str = "") -> str:
        """请求遗忘一条记忆：只创建待 owner 确认的清除请求，不能永久删除。\n\n        Args:\n            memory_id(string): 记忆编号，来自 memory_search 结果\n            reason(string): 可选说明（不会存入墓碑）\n        """
        return await _ts.run_memory_request_forget(self, event, memory_id, reason)
    @filter.llm_tool(name="memory_deny")
    async def memory_deny(self, event: AstrMessageEvent, memory_id: str, why: str) -> str:
        """用户否认一条记忆时把它标为 contested（只标记，不删除）。\n\n        Args:\n            memory_id(string): 记忆编号，来自 memory_search 结果\n            why(string): 用户否认的原话或理由\n        """
        return await _ts.run_memory_deny(self, event, memory_id, why)
    @filter.llm_tool(name="memory_profile")
    async def memory_profile(self, event: AstrMessageEvent, fact: str, quote: str, category: str = "event", visibility: str = "private") -> str:
        """记一条关于用户的画像（仍是 candidate kind=profile，由 Core 的准入/出口闸决定）。\n\n        Args:\n            fact(string): 关于用户的事实\n            quote(string): 必填；当前用户消息中支持该画像的原文逐字片段\n            category(string): preference / identity / event / relation / dislike\n            visibility(string): private/public；披露由 Core 决定，模型不能强制公开\n        """
        return await _ts.run_memory_profile(self, event, fact, category, visibility, quote=quote)
    @filter.llm_tool(name="memory_persona")
    async def memory_persona(self, event: AstrMessageEvent, action: str = "list", id: str = "", content: str = "", priority: int | None = None) -> str:
        """查看 persona_self（只读）。模型无权修改自我设定，owner 用 /记忆 人格。\n\n        Args:\n            action(string): 仅 list；其余 action 会被安全拒绝\n            id(string): 保留参数\n            content(string): 保留参数\n            priority(int): 保留参数\n        """
        return await _ts.run_memory_persona(self, event, action, id, content, priority)
    @filter.on_llm_request()
    async def inject_memory(self, event: AstrMessageEvent, req) -> None:
        await _ts.handle_request_safe(self, event, req)
    @filter.on_llm_response()
    async def record_reply(self, event: AstrMessageEvent, resp) -> None:
        await _ts.handle_response_safe(self, event, resp)
    async def terminate(self):
        _ts.close_bridge(self)
