"""Import monday.com boards, tasks and people into the local Neo4j graph, then embed them.

Read-only on monday.com (GraphQL queries only). Re-running updates existing nodes
(matched on monday_id) instead of duplicating them; changed tasks get re-embedded.

Graph:
  (:Board {monday_id, name})-[:IN_WORKSPACE]->(:Workspace {name})
  (:Task {monday_id, name, group, status, due})-[:ON_BOARD]->(:Board)
  (:Person {monday_id, name})-[:ASSIGNED_TO]->(:Task)

Usage (from jarvis-desktop, with the jarvis-test venv):
  jarvis-test\\Scripts\\python kg\\import_monday.py            # import + embed
  jarvis-test\\Scripts\\python kg\\import_monday.py --dry-run  # only show what monday.com returns

Token: MONDAY_API_TOKEN from the environment or jarvis-desktop/.env (never printed).
Jarvis runs the whole refresh (import, embed, topics) through refresh_monday.py.
"""

import json
import sys

import httpx

from embed_graph import embed_missing_nodes, ensure_index
from neo4j_conn import read_setting, run_with_session

API_URL = "https://api.monday.com/v2"
API_VERSION = "2024-10"
TIMEOUT_S = 30
PAGE_SIZE = 200
MAX_ITEMS_PER_BOARD = 5000

BOARDS_PAGE_SIZE = 100
BOARDS_QUERY = f"""query ($page: Int!) {{ boards(limit: {BOARDS_PAGE_SIZE}, page: $page, state: active) {{
  id name type workspace {{ name }} columns {{ id type }} }} }}"""
USERS_QUERY = "query { users(limit: 500) { id name } }"
ITEM_FIELDS = "cursor items { id name group { title } column_values { id text value } }"
FIRST_PAGE = f"""query ($id: [ID!]) {{ boards(ids: $id) {{ items_page(limit: {PAGE_SIZE}) {{ {ITEM_FIELDS} }} }} }}"""
NEXT_PAGE = f"""query ($cursor: String!) {{ next_items_page(limit: {PAGE_SIZE}, cursor: $cursor) {{ {ITEM_FIELDS} }} }}"""

CONSTRAINTS = [
    "CREATE CONSTRAINT board_monday_id IF NOT EXISTS FOR (n:Board) REQUIRE n.monday_id IS UNIQUE",
    "CREATE CONSTRAINT task_monday_id IF NOT EXISTS FOR (n:Task) REQUIRE n.monday_id IS UNIQUE",
    "CREATE CONSTRAINT person_monday_id IF NOT EXISTS FOR (n:Person) REQUIRE n.monday_id IS UNIQUE",
]

UPSERT_BOARD = """
MERGE (b:Board {monday_id: $id})
SET b.embedding = CASE WHEN b.description = $description THEN b.embedding END
SET b.name = $name, b.description = $description, b.source = 'monday'
WITH b WHERE $workspace IS NOT NULL
MERGE (w:Workspace {name: $workspace})
MERGE (b)-[:IN_WORKSPACE]->(w)
"""

# Clears a task's embedding when its text changed, and rebuilds its assignments.
UPSERT_TASKS = """
MATCH (b:Board {monday_id: $board})
UNWIND $tasks AS t
MERGE (task:Task {monday_id: t.id})
SET task.embedding = CASE WHEN task.description = t.description THEN task.embedding END
SET task.name = t.name, task.group = t.group, task.status = t.status, task.due = t.due,
    task.description = t.description, task.source = 'monday'
MERGE (task)-[:ON_BOARD]->(b)
WITH task, t
CALL (task) { MATCH (task)<-[old:ASSIGNED_TO]-() DELETE old }
WITH task, t
UNWIND t.people AS p
MERGE (person:Person {monday_id: p.id})
SET person.name = p.name, person.source = 'monday'
MERGE (person)-[:ASSIGNED_TO]->(task)
"""


# ---------- monday.com (read-only) ----------

def make_gql(client, token):
    def gql(query, variables=None):
        res = client.post(API_URL, json={"query": query, "variables": variables or {}},
                          headers={"Authorization": token, "API-Version": API_VERSION})
        if res.status_code == 401:
            sys.exit("monday.com rejected the API token. Check MONDAY_API_TOKEN in jarvis-desktop/.env.")
        body = res.json() if res.content else {}
        if res.status_code != 200 or body.get("errors") or body.get("error_message"):
            detail = "; ".join(e.get("message", "") for e in body.get("errors") or []) or body.get("error_message")
            sys.exit(f"monday.com error: {detail or f'HTTP {res.status_code}'}")
        return body["data"]
    return gql


def fetch_boards(gql):
    """All active regular boards (subitem boards, docs and custom objects are skipped)."""
    boards, page = [], 1
    while True:
        batch = gql(BOARDS_QUERY, {"page": page})["boards"]
        boards += [b for b in batch if b.get("type") == "board"]
        if len(batch) < BOARDS_PAGE_SIZE:
            return boards
        page += 1


def fetch_items(gql, board_id):
    page = gql(FIRST_PAGE, {"id": [board_id]})["boards"][0]["items_page"]
    items = list(page["items"])
    while page.get("cursor") and len(items) < MAX_ITEMS_PER_BOARD:
        page = gql(NEXT_PAGE, {"cursor": page["cursor"]})["next_items_page"]
        items.extend(page["items"])
    return items[:MAX_ITEMS_PER_BOARD]


def first_column_id(columns, col_type):
    return next((c["id"] for c in columns if c["type"] == col_type), None)


def people_ids(raw_value):
    """Person ids from a people column's JSON value (teams are skipped)."""
    try:
        entries = json.loads(raw_value or "{}").get("personsAndTeams") or []
    except (json.JSONDecodeError, AttributeError):
        return []
    return [str(e["id"]) for e in entries if e.get("kind") == "person" and "id" in e]


def to_task(item, board_name, columns, user_names):
    values = {v["id"]: v for v in item.get("column_values") or []}
    text_of = lambda col_type: (values.get(first_column_id(columns, col_type)) or {}).get("text") or ""
    people_col = values.get(first_column_id(columns, "people")) or {}
    people = [{"id": pid, "name": user_names.get(pid, f"monday user {pid}")}
              for pid in people_ids(people_col.get("value"))]
    task = {"id": str(item["id"]), "name": item["name"], "group": (item.get("group") or {}).get("title") or "",
            "status": text_of("status"), "due": text_of("date"), "people": people}
    details = [f"task on board {board_name}"]
    details += [f"group {task['group']}"] if task["group"] else []
    details += [f"status {task['status']}"] if task["status"] else []
    details += [f"due {task['due']}"] if task["due"] else []
    details += [f"assigned to {', '.join(p['name'] for p in people)}"] if people else []
    task["description"] = ", ".join(details)
    return task


def fetch_monday():
    token = read_setting("MONDAY_API_TOKEN")
    if not token:
        sys.exit("No MONDAY_API_TOKEN found in the environment or jarvis-desktop/.env.")
    with httpx.Client(timeout=TIMEOUT_S) as client:
        gql = make_gql(client, token)
        user_names = {str(u["id"]): u["name"] for u in gql(USERS_QUERY)["users"]}
        boards = []
        for b in fetch_boards(gql):
            items = fetch_items(gql, str(b["id"]))
            boards.append({
                "id": str(b["id"]), "name": b["name"],
                "workspace": (b.get("workspace") or {}).get("name"),
                "tasks": [to_task(i, b["name"], b["columns"], user_names) for i in items],
            })
    return boards


# ---------- Neo4j ----------

def write_graph(session, boards):
    for statement in CONSTRAINTS:
        session.run(statement).consume()
    for board in boards:
        description = f"monday.com board in workspace {board['workspace']}" if board["workspace"] else "monday.com board"
        session.run(UPSERT_BOARD, id=board["id"], name=board["name"],
                    description=description, workspace=board["workspace"]).consume()
        if board["tasks"]:
            session.run(UPSERT_TASKS, board=board["id"], tasks=board["tasks"]).consume()


def counts(boards):
    people = {p["id"] for b in boards for t in b["tasks"] for p in t["people"]}
    return {"boards": len(boards), "tasks": sum(len(b["tasks"]) for b in boards), "people": len(people)}


def summarize(boards):
    for b in boards:
        print(f"  {b['name']}: {len(b['tasks'])} task(s)")
    c = counts(boards)
    print(f"{c['boards']} board(s), {c['tasks']} task(s), {c['people']} assigned people.")


def main():
    boards = fetch_monday()
    summarize(boards)
    if "--dry-run" in sys.argv[1:]:
        print("Dry run: nothing written to Neo4j.")
        return

    def work(session):
        write_graph(session, boards)
        ensure_index(session)
        embed_missing_nodes(session)

    run_with_session(work)
    print("Imported into Neo4j.")


if __name__ == "__main__":
    main()
