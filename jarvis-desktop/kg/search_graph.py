"""Read-only search of the knowledge graph for Jarvis (src/main/knowledge.js searchGraph).

Input: one JSON object on stdin, {"query": "..."}; nothing comes from the command line.
Output: the last stdout line is JSON {"results": [...]}: the closest nodes by meaning (plus
exact name matches), each with up to 8 connected nodes. The Neo4j session is read-only.
"""

import contextlib
import json
import sys

from embed_graph import INDEX_NAME, LABEL, embed
from neo4j_conn import run_with_session

TOP_K = 8
CANDIDATES = 300  # nearest nodes considered before mixing types or filtering by kind
MAX_PER_KIND = 4
KINDS = {"Email", "Meeting", "Task", "Person", "Board", "Topic", "File", "Folder", "Document", "Section"}
SOURCES = {"gmail", "outlook"}  # Email.source: personal mail is Gmail, work mail is Outlook
MAX_QUERY_CHARS = 300
MAX_DESCRIPTION = 400
SECTION_CHARS = 1500  # a document section is the answer itself (import_document.py CHUNK_CHARS)
FULL_SECTIONS = 3  # more would not fit in one tool result

FIELDS = """
elementId(n) AS id, [l IN labels(n) WHERE l <> 'Entity'] AS labels, n.name AS name,
left(coalesce(n.description, ''), CASE WHEN n:Section THEN $section_chars ELSE $max_desc END) AS description,
head([(d:Document)-[:HAS_PART]->(n) | d.name]) AS document, n.status AS status,
toString(n.due) AS due, toString(n.sent) AS sent, toString(n.start) AS start, n.source AS source,
n.email AS email, n.path AS path, toString(n.modified) AS modified
"""
EXACT = f"""
MATCH (n) WHERE n.name IS NOT NULL AND toLower(n.name) = toLower($text)
RETURN {FIELDS}, 1.0 AS score LIMIT 3
"""
SEARCH = f"""
CYPHER 25
MATCH (n:{LABEL})
SEARCH n IN (VECTOR INDEX {INDEX_NAME} FOR $vector LIMIT $k) SCORE AS score
RETURN {FIELDS}, round(score, 3) AS score
ORDER BY score DESC
"""
KIND_SEARCH = f"""
MATCH (n:{LABEL}) WHERE n.embedding IS NOT NULL AND $kind IN labels(n) AND ($source IS NULL OR n.source = $source)
WITH n, vector.similarity.cosine(n.embedding, $vector) AS score
ORDER BY score DESC LIMIT $k
RETURN {FIELDS}, round(score, 3) AS score
"""
LINKS = """
UNWIND $ids AS id
MATCH (n) WHERE elementId(n) = id
CALL (n) {
  MATCH (n)-[r]-(m) WHERE m.name IS NOT NULL
  WITH r, m, toString(coalesce(m.start, m.sent, m.due)) AS at
  ORDER BY at DESC
  RETURN collect({rel: type(r), outgoing: startNode(r) = n,
                  labels: [l IN labels(m) WHERE l <> 'Entity'], name: m.name, at: at})[0..8] AS links
}
RETURN id, links
"""


def pick(candidates, kind=None):
    """Top results, nearest first. With a kind, only that node type; otherwise at most
    MAX_PER_KIND of one type, so 3,600 tasks cannot crowd out emails and meetings."""
    out, per_kind = [], {}
    for r in candidates:
        label = (r["labels"] or ["Node"])[0]
        if kind and label != kind:
            continue
        if not kind and per_kind.get(label, 0) >= MAX_PER_KIND:
            continue
        per_kind[label] = per_kind.get(label, 0) + 1
        out.append(r)
        if len(out) == TOP_K:
            break
    return out


def trim_descriptions(results):
    """The first FULL_SECTIONS sections keep their whole text; later ones are cut like everything else."""
    sections = 0
    for r in results:
        sections += "Section" in (r["labels"] or [])
        if sections > FULL_SECTIONS or "Section" not in (r["labels"] or []):
            r["description"] = r["description"][:MAX_DESCRIPTION]
    return results


def search(session, query, kind=None, source=None):
    query = " ".join(str(query or "").split())[:MAX_QUERY_CHARS]
    kind = kind if kind in KINDS else None
    if kind == "Document":
        kind = "Section"  # a Document node holds only a short preview; what it says is in its sections
    source = source if source in SOURCES and kind else None
    if not query:
        return []
    found = {}
    limits = {"max_desc": MAX_DESCRIPTION, "section_chars": SECTION_CHARS}
    for r in session.run(EXACT, text=query, **limits):
        if not source or r["source"] == source:
            found[r["id"]] = dict(r)
    vector = embed([query])[0]
    if kind:  # exact ranking within one type: the index's nearest few may hold none of it
        rows = session.run(KIND_SEARCH, vector=vector, kind=kind, source=source, k=TOP_K, **limits)
    else:
        rows = session.run(SEARCH, vector=vector, k=CANDIDATES, **limits)
    for r in rows:
        found.setdefault(r["id"], dict(r))
    results = trim_descriptions(pick(found.values(), kind))
    links = {r["id"]: r["links"] for r in session.run(LINKS, ids=[r["id"] for r in results])}
    for r in results:
        r["links"] = links.get(r["id"], [])
        del r["id"]
    return results


def main():
    request = json.loads(sys.stdin.read() or "{}")
    with contextlib.redirect_stdout(sys.stderr):  # stdout carries only the JSON answer
        results = run_with_session(lambda s: search(s, request.get("query"), request.get("kind"), request.get("source")), read_only=True)
    print(json.dumps({"results": results}, default=str))


if __name__ == "__main__":
    main()
