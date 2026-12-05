"""Embed knowledge-graph nodes locally and search them by meaning.

Everything stays on this PC: embeddings come from Ollama (qwen3-embedding:0.6b),
vectors are stored in the local Neo4j instance.

Usage (from jarvis-desktop, with the jarvis-test venv):
  jarvis-test\\Scripts\\python kg\\embed_graph.py                   # embed nodes, then search
  jarvis-test\\Scripts\\python kg\\embed_graph.py "voice assistant" # custom search text

Env (optional): NEO4J_URI (default neo4j://127.0.0.1:7687), NEO4J_USER (default neo4j),
NEO4J_PASSWORD (asked for when not set; never stored or printed).
"""

import sys

import ollama

from neo4j_conn import run_with_session

EMBED_MODEL = "qwen3-embedding:0.6b"
DIMENSIONS = 1024
LABEL = "Entity"  # added to every embedded node so one vector index covers them all
INDEX_NAME = "entity_embedding"
TOP_K = 5
BATCH_SIZE = 64  # texts per Ollama embed call

CREATE_INDEX = f"""
CREATE VECTOR INDEX {INDEX_NAME} IF NOT EXISTS
FOR (n:{LABEL}) ON n.embedding
OPTIONS {{indexConfig: {{`vector.dimensions`: {DIMENSIONS}, `vector.similarity_function`: 'cosine'}}}}
"""

# Named nodes without an embedding yet.
FIND_UNEMBEDDED = """
MATCH (n) WHERE n.name IS NOT NULL AND n.embedding IS NULL
RETURN elementId(n) AS id, labels(n) AS labels, n.name AS name, n.description AS description
"""

SET_EMBEDDING = f"""
UNWIND $rows AS row
MATCH (n) WHERE elementId(n) = row.id
SET n:{LABEL}, n.embedding = row.embedding
"""

# Cypher 25 SEARCH clause (replaces the deprecated db.index.vector.queryNodes).
SEARCH = f"""
CYPHER 25
MATCH (node:{LABEL})
SEARCH node IN (VECTOR INDEX {INDEX_NAME} FOR $vector LIMIT $k) SCORE AS score
RETURN labels(node) AS labels, node.name AS name, round(score, 3) AS score
ORDER BY score DESC
"""


def node_text(labels, name, description):
    """Text that gets embedded: kind + name (+ description)."""
    kinds = ", ".join(label for label in labels if label != LABEL)
    text = f"{kinds}: {name}" if kinds else name
    return f"{text}. {description}" if description else text


def embed(texts):
    return ollama.embed(model=EMBED_MODEL, input=texts).embeddings


def embed_missing_nodes(session):
    records = list(session.run(FIND_UNEMBEDDED))
    if not records:
        print("All named nodes already have embeddings.")
        return 0
    texts = [node_text(r["labels"], r["name"], r["description"]) for r in records]
    for start in range(0, len(records), BATCH_SIZE):
        batch = records[start:start + BATCH_SIZE]
        vectors = embed(texts[start:start + BATCH_SIZE])
        rows = [{"id": r["id"], "embedding": v} for r, v in zip(batch, vectors)]
        session.run(SET_EMBEDDING, rows=rows).consume()
    shown = "; ".join(texts[:5]) + (f"; … (+{len(texts) - 5} more)" if len(texts) > 5 else "")
    print(f"Embedded {len(texts)} node(s): {shown}")
    return len(texts)


def search(session, text):
    vector = embed([text])[0]
    print(f'\nClosest nodes to "{text}":')
    for r in session.run(SEARCH, k=TOP_K, vector=vector):
        print(f"  {r['score']}  {', '.join(r['labels'])}  {r['name']}")


def ensure_index(session):
    session.run(CREATE_INDEX).consume()
    session.run("CALL db.awaitIndexes(60)").consume()


def main():
    query_text = " ".join(sys.argv[1:]) or "who builds the voice assistant?"

    def work(session):
        ensure_index(session)
        embed_missing_nodes(session)
        search(session, query_text)

    run_with_session(work)


if __name__ == "__main__":
    main()
