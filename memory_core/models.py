"""领域模型与标准返回结构（概念级，字段以 schema 评审为准）。"""
from dataclasses import dataclass, field
from typing import List, Optional

ITEM_TYPES = ("fact", "experience", "lesson", "opinion", "profile")
ITEM_STATUS = ("active", "archived")

# 提案状态：需要确认是正常挂起，不是异常
EXECUTED = "executed"
PENDING_CONFIRMATION = "pending_confirmation"
REJECTED = "rejected"


@dataclass
class ProposalResult:
    """propose_item 的标准返回。pending_confirmation 时带 proposal_id 供二次提交。"""
    status: str
    proposal_id: Optional[str] = None
    summary: str = ""
    impact: Optional[List[str]] = None
    item_id: Optional[str] = None


@dataclass
class RawSource:
    id: str
    content: str
    source_type: str
    subject_id: str
    scope: str
    session_id: str = ""
    source_time: Optional[str] = None
    received_at: str = ""
    status: str = "active"
    created_at: str = ""


@dataclass
class Item:
    id: str
    type: str
    content: str
    subject_id: str
    scope: str
    status: str = "active"
    verified: Optional[str] = None
    tags: str = ""
    event_time: Optional[str] = None
    revision: int = 1
    src_deleted: int = 0
    source_refs: List[str] = field(default_factory=list)
    created_at: str = ""
    updated_at: str = ""
