"""新 Core 稳定门面：聚合各服务，供适配层/Agent 调用，不依赖 astrbot。"""
from . import storage, sources, items, relations, revision, permissions, budget, workflow, evaluation


class CoreAPI:
    def __init__(self, cx):
        self.cx = cx

    # 原始材料
    def save_raw_source(self, content, source_type, subject_id, scope, **kw):
        return sources.save_raw_source(self.cx, content, source_type, subject_id, scope, **kw)

    def get_raw_source(self, raw_id, scope=None):
        return sources.get_raw_source(self.cx, raw_id, scope)

    def list_raw_sources(self, scope, **kw):
        return sources.list_raw_sources(self.cx, scope, **kw)

    # 认知对象
    def create_item(self, type, content, source_refs, subject_id, scope, **kw):
        return items.create_item(self.cx, type, content, source_refs, subject_id, scope, **kw)

    def get_item(self, item_id, scope):
        return items.get_item(self.cx, item_id, scope)

    def list_items(self, scope, **kw):
        return items.list_items(self.cx, scope, **kw)

    def archive_item(self, item_id, scope):
        return items.archive_item(self.cx, item_id, scope)

    # 关系 / 修订 / 映射
    def add_relation(self, src, dst, kind, scope):
        return relations.add_relation(self.cx, src, dst, kind, scope)

    def check_dependencies(self, item_id):
        return relations.check_dependencies(self.cx, item_id)

    def revise_item(self, item_id, content, reason, scope):
        return revision.revise_item(self.cx, item_id, content, reason, scope)

    def map_legacy(self, legacy_id, new_id, kind):
        return revision.map_legacy(self.cx, legacy_id, new_id, kind)

    def lookup_new(self, legacy_id, kind):
        return revision.lookup_new(self.cx, legacy_id, kind)

    # 预算 / 权限
    def stats(self, scope=None):
        return budget.stats(self.cx, scope)

    def is_escalated(self, subject_id, op_kind):
        return permissions.is_escalated(self.cx, subject_id, op_kind)

    # 工作流（提案持久化 + 确认）
    def propose(self, op_kind, payload, scope, **kw):
        return workflow.propose(self.cx, op_kind, payload, scope, **kw)

    def commit_proposal(self, proposal_id, operator=""):
        return workflow.commit_proposal(self.cx, proposal_id, operator)

    def cancel_proposal(self, proposal_id, operator="", reason=""):
        return workflow.cancel_proposal(self.cx, proposal_id, operator, reason)

    def get_proposal(self, proposal_id):
        return workflow.get_proposal(self.cx, proposal_id)

    def list_proposals(self, scope, status=None):
        return workflow.list_proposals(self.cx, scope, status)

    # 检索遥测评估（方案 5.4）
    def record_eval(self, query_len, candidates, hits, **kw):
        return evaluation.record_eval(self.cx, query_len, candidates, hits, **kw)

    def evaluation_summary(self):
        return evaluation.summarize_eval(self.cx)
