"""Agent 候选池：严格按 (session_id, scope) 隔离，带 TTL 清理，容量与词法召回解耦。"""
import time

from . import retrieval

AGENT_POOL_BUDGET = 30  # 池总容量（跨来源），独立于 LEXICAL_CANDIDATES=9


class CandidatePool:
    def __init__(self, ttl=300.0, clock=time.time, capacity=AGENT_POOL_BUDGET):
        self.ttl = ttl
        self.clock = clock
        self.capacity = capacity
        self._store = {}  # (session_id, scope) -> {"created": ts, "cands": [...]}

    def _key(self, session_id, scope):
        return (session_id, scope)

    def put(self, session_id, scope, cands):
        self._store[self._key(session_id, scope)] = {
            "created": self.clock(), "cands": list(cands)[:self.capacity]}

    def get(self, session_id, scope):
        ent = self._store.get(self._key(session_id, scope))
        if ent is None:
            return []
        if self.clock() - ent["created"] > self.ttl:
            del self._store[self._key(session_id, scope)]  # TTL 到期即清
            return []
        return ent["cands"]

    def cleanup(self):
        now = self.clock()
        for k in [k for k, e in self._store.items() if now - e["created"] > self.ttl]:
            del self._store[k]

    def build_from_lexical(self, cx, session_id, scope, query):
        cands = retrieval.lexical_search(cx, query, scope)
        self.put(session_id, scope, cands)
        return self.get(session_id, scope)
