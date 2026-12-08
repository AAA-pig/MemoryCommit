"""词法检索：独立 tokenize + BM25，候选数 LEXICAL_CANDIDATES 与 Agent 池预算解耦。"""
import math
import re

LEXICAL_CANDIDATES = 9  # 词法召回条数（与 AGENT_POOL_BUDGET 解耦）

_CJK = re.compile(r"[一-鿿]")
_ASCII = re.compile(r"[a-z0-9]+")

# 停用词表（与 ledger_core.STOPWORDS 同口径，新 Core 自包含、不反向依赖旧模块）。
# 单字虚词撞不出实义，两字皆虚词的 bigram（「在吗」「的我」）更是纯噪声。
STOPWORDS = {
    "的", "了", "是", "在", "我", "你", "他", "她", "它", "和", "就", "也",
    "都", "又", "还", "这", "那", "有", "没", "不", "很", "吗", "呢", "吧",
    "啊", "呀", "哦", "嗯", "把", "被", "给", "让", "对", "从", "到", "会",
}


def tokenize(text):
    text = (text or "").lower()
    toks = _ASCII.findall(text)
    cjk = _CJK.findall(text)
    toks.extend(c for c in cjk if c not in STOPWORDS)          # 单字停用词不进 token
    toks.extend(a + b for a, b in zip(cjk, cjk[1:])            # CJK bigram
                if not (a in STOPWORDS and b in STOPWORDS))    # 两字皆停用词则丢
    return toks


def _bm25(query_tokens, docs, k1=1.5, b=0.75):
    n = len(docs)
    if n == 0:
        return []
    avgdl = sum(len(d) for d in docs) / n or 1.0
    df = {}
    for d in docs:
        for t in set(d):
            df[t] = df.get(t, 0) + 1
    scores = []
    for d in docs:
        dl = len(d) or 1
        tf = {}
        for t in d:
            tf[t] = tf.get(t, 0) + 1
        s = 0.0
        for t in query_tokens:
            if t not in tf:
                continue
            idf = math.log(1 + (n - df[t] + 0.5) / (df[t] + 0.5))
            s += idf * (tf[t] * (k1 + 1)) / (tf[t] + k1 * (1 - b + b * dl / avgdl))
        scores.append(s)
    return scores


def lexical_search(cx, query, scope, limit=LEXICAL_CANDIDATES, include_archived=False):
    qt = tokenize(query)
    if not qt:
        return []  # 空检索词不召回，避免按新鲜度排出无关项
    q = "SELECT * FROM mc_item WHERE scope=?"
    args = [scope]
    if not include_archived:
        q += " AND status='active'"
    rows = [dict(r) for r in cx.execute(q, args)]
    docs = [tokenize(r["content"] + " " + (r["tags"] or "")) for r in rows]
    scores = _bm25(qt, docs)
    ranked = sorted(zip(rows, scores), key=lambda x: x[1], reverse=True)
    out = []
    for r, s in ranked[:limit]:
        if s <= 0:
            continue
        d = dict(r)
        d["score"] = s
        out.append(d)
    return out
