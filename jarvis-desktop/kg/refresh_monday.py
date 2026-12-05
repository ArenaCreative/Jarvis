"""Full monday.com refresh of the local knowledge graph, for Jarvis to run unattended.

Steps: import boards/tasks/people from monday.com (read-only), embed new or changed
nodes, regroup tasks into topics. Progress goes to stderr; the last stdout line is a
JSON summary: {"boards", "tasks", "people", "embedded", "topics": [{"name", "size"}]}.

Needs MONDAY_API_TOKEN and NEO4J_PASSWORD in jarvis-desktop/.env.
"""

import contextlib
import json
import sys

from cluster_topics import refresh_topics
from embed_graph import embed_missing_nodes, ensure_index
from import_monday import counts, fetch_monday, write_graph
from neo4j_conn import run_with_session


def refresh(session):
    boards = fetch_monday()  # inside the session, so a Neo4j problem fails before the slow fetch
    write_graph(session, boards)
    ensure_index(session)
    embedded = embed_missing_nodes(session)
    topics = refresh_topics(session)
    return {**counts(boards), "embedded": embedded,
            "topics": [{"name": t["name"], "size": t["size"]} for t in topics]}


def main():
    with contextlib.redirect_stdout(sys.stderr):  # keep stdout for the JSON summary only
        summary = run_with_session(refresh)
    print(json.dumps(summary))


if __name__ == "__main__":
    main()
