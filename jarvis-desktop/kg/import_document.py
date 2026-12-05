"""Add one document to the local knowledge graph, or remove it (run by Jarvis after the user approves).

Input: one JSON object on stdin (from src/main/knowledge-tools.js); nothing comes from the command line:
  {key, name, source: "upload"|"dropbox", path?, text}  → (:Document)-[:HAS_PART]->(:Section), then embed
  {key, delete: true}                                   → removes that document and its sections
key is "upload:<sha256 of the file>" or the Dropbox lower-case path. Adding the same key again
replaces its sections. The last stdout line is a JSON summary.
"""

import contextlib
import json
import re
import sys

from embed_graph import embed_missing_nodes, ensure_index
from neo4j_conn import run_with_session

MAX_TEXT_CHARS = 200_000
CHUNK_CHARS = 1500
OVERLAP_CHARS = 200
DESCRIPTION_CHARS = 400
UPLOAD_KEY = re.compile(r"upload:[0-9a-f]{64}")

CONSTRAINT = "CREATE CONSTRAINT document_doc_key IF NOT EXISTS FOR (d:Document) REQUIRE d.doc_key IS UNIQUE"
# One statement, so a re-added document is never left half replaced.
WRITE = """
MERGE (d:Document {doc_key: $key})
ON CREATE SET d.added = datetime()
SET d.name = $name, d.source = $source, d.path = $path, d.description = $description, d.embedding = null
WITH d
CALL (d) {
  MATCH (d)-[:HAS_PART]->(old:Section)
  DETACH DELETE old
}
UNWIND $sections AS row
CREATE (d)-[:HAS_PART]->(:Section {section_key: row.key, name: row.name, description: row.text,
                                   order: row.order, source: $source, path: $path})
"""
EXISTS = "MATCH (d:Document {doc_key: $key}) RETURN count(d) AS found"
DELETE = """
MATCH (d:Document {doc_key: $key})
OPTIONAL MATCH (d)-[:HAS_PART]->(s:Section)
DETACH DELETE s, d
"""


def chunk_text(text, size=CHUNK_CHARS, overlap=OVERLAP_CHARS):
    """Pieces of at most size chars that repeat about overlap chars. Each ends at the last paragraph
    break in its second half, else a line break, else a space, else exactly at size."""
    text = re.sub(r"\n{3,}", "\n\n", text.replace("\r\n", "\n")).strip()
    chunks, start = [], 0
    while start < len(text):
        end = min(start + size, len(text))
        if end < len(text):
            for separator in ("\n\n", "\n", " "):
                cut = text.rfind(separator, start + size // 2, end)
                if cut != -1:
                    end = cut
                    break
        chunks.append(text[start:end].strip())
        if end == len(text):
            break
        back = end - overlap
        space = re.compile(r"\s").search(text, back, end)  # start the repeat on a whole word
        start = space.end() if space else back
    return [c for c in chunks if c]


def validate(payload):
    """The cleaned payload, or ValueError."""
    if not isinstance(payload, dict):
        raise ValueError("import_document expects a JSON object on stdin.")
    key = payload.get("key")
    if not isinstance(key, str) or not (UPLOAD_KEY.fullmatch(key) or (key.startswith("/") and len(key) <= 1000)):
        raise ValueError("The document key is missing or not valid.")
    if payload.get("delete") is True:
        return {"key": key, "delete": True}
    source = payload.get("source")
    if source != ("upload" if key.startswith("upload:") else "dropbox"):
        raise ValueError("The document source does not match its key.")
    name = " ".join(str(payload.get("name") or "").split())[:200]
    if not name:
        raise ValueError("The document has no name.")
    text = payload.get("text")
    if not isinstance(text, str) or not text.strip():
        raise ValueError("The document has no text.")
    if len(text) > MAX_TEXT_CHARS:
        raise ValueError(f"The document is too long (over {MAX_TEXT_CHARS} characters).")
    path = payload.get("path")
    return {"key": key, "name": name, "source": source, "text": text.strip(),
            "path": str(path)[:1000] if path else None}


def section_rows(key, name, text):
    return [{"key": f"{key}#{i}", "name": f"{name} part {i}", "text": chunk, "order": i}
            for i, chunk in enumerate(chunk_text(text), 1)]


def apply(session, doc):
    if doc.get("delete"):
        session.run(DELETE, key=doc["key"]).consume()
        return {"deleted": True}
    session.run(CONSTRAINT).consume()
    replaced = session.run(EXISTS, key=doc["key"]).single()["found"] > 0
    sections = section_rows(doc["key"], doc["name"], doc["text"])
    session.run(WRITE, key=doc["key"], name=doc["name"], source=doc["source"], path=doc["path"],
                description=" ".join(doc["text"].split())[:DESCRIPTION_CHARS], sections=sections).consume()
    summary = {"sections": len(sections), "replaced": replaced}
    try:  # the document is saved either way; the nightly update embeds whatever is left
        ensure_index(session)
        summary["embedded"] = embed_missing_nodes(session)
    except Exception as err:
        summary["embed_error"] = str(err) or err.__class__.__name__
    return summary


def main():
    try:
        doc = validate(json.loads(sys.stdin.read() or "{}"))
    except ValueError as err:
        sys.exit(str(err))
    with contextlib.redirect_stdout(sys.stderr):  # stdout carries only the JSON summary
        result = run_with_session(lambda s: apply(s, doc))
    print(json.dumps(result))


if __name__ == "__main__":
    main()
