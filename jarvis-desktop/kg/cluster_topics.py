"""Group tasks into topics with K-means on their embeddings, all on this PC.

Reads Task nodes that have an embedding, clusters them, asks the local chat model
(Ollama) to name each cluster, and writes:
  (:Topic {topic_id, name, size})<-[:IN_TOPIC]-(:Task)
Old Topic nodes are replaced on every run.

Usage (from jarvis-desktop, with the jarvis-test venv):
  jarvis-test\\Scripts\\python kg\\cluster_topics.py        # pick the number of topics automatically
  jarvis-test\\Scripts\\python kg\\cluster_topics.py --k 12 # fixed number of topics
"""

import argparse

import numpy as np
import ollama
from sklearn.cluster import KMeans
from sklearn.metrics import silhouette_score

from neo4j_conn import run_with_session

NAMING_MODEL = "qwen3.5:latest"
K_RANGE = range(6, 31, 2)          # candidate topic counts for the automatic choice
SILHOUETTE_SAMPLE = 2000           # nodes sampled when scoring a k
EXAMPLES_PER_TOPIC = 15            # task names shown to the model when naming a topic
SEED = 42

READ_TASKS = """
MATCH (t:Task) WHERE t.embedding IS NOT NULL
RETURN elementId(t) AS id, t.name AS name, t.embedding AS embedding
"""

CLEAR_TOPICS = "MATCH (topic:Topic) DETACH DELETE topic"

WRITE_TOPICS = """
UNWIND $topics AS row
CREATE (topic:Topic {topic_id: row.topic_id, name: row.name, size: row.size})
WITH topic, row
UNWIND row.task_ids AS task_id
MATCH (t) WHERE elementId(t) = task_id
CREATE (t)-[:IN_TOPIC]->(topic)
"""


def normalize(vectors):
    """Unit-length rows, so Euclidean K-means matches cosine similarity."""
    norms = np.linalg.norm(vectors, axis=1, keepdims=True)
    return vectors / np.where(norms == 0, 1, norms)


def choose_k(vectors):
    """The k in K_RANGE with the best silhouette score (how well separated the clusters are)."""
    best_k, best_score = K_RANGE[0], -1.0
    for k in K_RANGE:
        if k >= len(vectors):
            break
        labels = KMeans(n_clusters=k, n_init="auto", random_state=SEED).fit_predict(vectors)
        score = silhouette_score(vectors, labels, sample_size=min(SILHOUETTE_SAMPLE, len(vectors)),
                                 random_state=SEED)
        print(f"  k={k:2d}  silhouette {score:.3f}")
        if score > best_score:
            best_k, best_score = k, score
    return best_k


def cluster(vectors, k):
    model = KMeans(n_clusters=k, n_init="auto", random_state=SEED).fit(vectors)
    return model.labels_, model.cluster_centers_


def representative_names(names, vectors, labels, centers, topic):
    """Task names closest to the topic's center, most typical first, without repeats."""
    members = np.flatnonzero(labels == topic)
    order = members[np.argsort(-(vectors[members] @ centers[topic]))]
    seen, picked = set(), []
    for i in order:
        if names[i] not in seen:
            seen.add(names[i])
            picked.append(names[i])
        if len(picked) == EXAMPLES_PER_TOPIC:
            break
    return picked


def name_topic(examples, fallback):
    prompt = ("These tasks belong to one group. Reply with only a short topic name "
              "(2 to 5 words, no quotes, no punctuation at the end).\n\n" + "\n".join(f"- {e}" for e in examples))
    try:
        reply = ollama.chat(model=NAMING_MODEL, messages=[{"role": "user", "content": prompt}],
                            think=False, options={"temperature": 0.2})
    except ollama.ResponseError as err:
        print(f"  (could not name topic: {err.error})")
        return fallback
    name = reply.message.content.strip().splitlines()[0].strip(" .\"'") if reply.message.content else ""
    return name[:60] or fallback


def build_topics(ids, names, vectors, k=None):
    vectors = normalize(np.asarray(vectors, dtype=np.float32))
    if k is None:
        print("Choosing the number of topics:")
        k = choose_k(vectors)
    labels, centers = cluster(vectors, k)
    centers = normalize(centers)
    topics = []
    for topic in range(k):
        examples = representative_names(names, vectors, labels, centers, topic)
        member_ids = [ids[i] for i in np.flatnonzero(labels == topic)]
        topics.append({"topic_id": topic, "name": name_topic(examples, f"Topic {topic + 1}"),
                       "size": len(member_ids), "task_ids": member_ids, "examples": examples[:3]})
    return sorted(topics, key=lambda t: -t["size"])


def refresh_topics(session, k=None):
    """Recluster all embedded tasks and replace the Topic nodes. Returns the topics, largest first."""
    rows = list(session.run(READ_TASKS))
    if len(rows) < 10:
        print(f"Only {len(rows)} embedded task(s); import more data first.")
        return []
    print(f"Clustering {len(rows)} tasks.")
    topics = build_topics([r["id"] for r in rows], [r["name"] for r in rows],
                          [r["embedding"] for r in rows], k)
    session.run(CLEAR_TOPICS).consume()
    session.run(WRITE_TOPICS, topics=[{key: v for key, v in t.items() if key != "examples"} for t in topics]).consume()
    print(f"\n{len(topics)} topics written to Neo4j:")
    for t in topics:
        print(f"  {t['size']:5d}  {t['name']}   e.g. {'; '.join(t['examples'])}")
    return topics


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--k", type=int, help="number of topics (default: chosen automatically)")
    args = parser.parse_args()
    run_with_session(lambda session: refresh_topics(session, args.k))


if __name__ == "__main__":
    main()
