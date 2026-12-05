"""Write what a daily brief pulled into the local Neo4j graph (run by Jarvis after the brief).

Input: one JSON object on stdin (from src/main/daily-brief.js syncPayload); nothing comes from
the command line and nothing is written to disk first:
  outlook_emails  [{id, from, fromAddress, subject, preview, received, importance}]  → (:Email {source: 'outlook'})
  meetings        [{source, id, title, start, end, allDay, location}]                  → (:Meeting)
  monday          [{id, name, board_id, status, due}]                                   → (:Task)<-[:ASSIGNED_TO]-(me)
  monday_me       {id, name}
  gmail           true → also new Gmail since the last sync (gmail_sync.sync_gmail, read-only)
Then embeds new or changed nodes and rebuilds the profile. Lighter than update_all.py: no full
monday import and no topic clustering. The last stdout line is a JSON summary.

Meetings are keyed like the manual calendar import (subject + '|' + local start), so the same
meeting is not added twice.
"""

import contextlib
import json
import sys
import traceback

from embed_graph import embed_missing_nodes, ensure_index
from import_outlook import contact, email_record, write_graph as write_emails
from kg_profile import build_profile, save_profile, write_json_atomic
from neo4j_conn import run_with_session
from update_all import STATE_PATH, load_state

MAX_ROWS = 500

MEETING_CONSTRAINT = "CREATE CONSTRAINT meeting_outlook_key IF NOT EXISTS FOR (m:Meeting) REQUIRE m.outlook_key IS UNIQUE"
UPSERT_MEETINGS = """
UNWIND $rows AS row
MERGE (m:Meeting {outlook_key: row.key})
SET m.embedding = CASE WHEN m.name = row.title THEN m.embedding END
SET m.name = row.title, m.start = localdatetime(row.start),
    m.end = CASE WHEN row.end IS NULL THEN null ELSE localdatetime(row.end) END,
    m.all_day = row.all_day, m.location = row.location, m.source = row.source
"""
UPSERT_TASKS = """
UNWIND $rows AS row
MERGE (t:Task {monday_id: row.id})
SET t.embedding = CASE WHEN t.name = row.name THEN t.embedding END
SET t.name = row.name, t.status = row.status, t.due = row.due
WITH t, row
OPTIONAL MATCH (b:Board {monday_id: row.board_id})
FOREACH (_ IN CASE WHEN b IS NULL THEN [] ELSE [1] END | MERGE (t)-[:ON_BOARD]->(b))
"""
ASSIGN_ME = """
MERGE (p:Person {monday_id: $me_id})
ON CREATE SET p.name = $me_name, p.source = 'monday'
WITH p
UNWIND $ids AS id
MATCH (t:Task {monday_id: id})
MERGE (p)-[:ASSIGNED_TO]->(t)
"""


def text(value, limit):
    return " ".join(str(value or "").split())[:limit]


def local_minute(value):
    """'2026-11-24T10:00' stays; '2026-11-24' (all day) → '2026-11-24T00:00'; anything else → None."""
    value = str(value or "")
    if len(value) == 10:
        value += "T00:00"
    return value[:16] if len(value) >= 16 and value[10] == "T" else None


def outlook_records(rows):
    out = []
    for m in rows[:MAX_ROWS]:
        if not m.get("id"):
            continue
        out.append(email_record(
            text(m.get("subject"), 300), contact(m.get("from"), m.get("fromAddress")), [], [],
            m.get("preview"), sent=m.get("received"), importance=m.get("importance"),
            message_id=f"outlook:{text(m['id'], 300)}", source="outlook",
        ))
    return out


def meeting_rows(rows):
    out = []
    for e in rows[:MAX_ROWS]:
        start = local_minute(e.get("start"))
        title = text(e.get("title"), 200) or "Meeting"
        if not start:
            continue
        out.append({
            "key": f"{title}|{start}", "title": title, "start": start, "end": local_minute(e.get("end")),
            "all_day": bool(e.get("allDay")), "location": text(e.get("location"), 200) or None,
            "source": "google" if e.get("source") == "google" else "outlook",
        })
    return out


def task_rows(rows):
    return [{"id": text(t.get("id"), 40), "name": text(t.get("name"), 300), "board_id": text(t.get("board_id"), 40),
             "status": text(t.get("status"), 80), "due": text(t.get("due"), 10) or None}
            for t in rows[:MAX_ROWS] if t.get("id") and t.get("name")]


def sync(session, payload):
    state = load_state()
    summary, errors = {}, {}

    def step(name, fn):
        try:
            summary[name] = fn()
        except (Exception, SystemExit) as err:  # one part failing must not stop the others
            errors[name] = str(err) or err.__class__.__name__
            traceback.print_exc()

    emails = outlook_records(payload.get("outlook_emails") or [])
    meetings = meeting_rows(payload.get("meetings") or [])
    tasks = task_rows(payload.get("monday") or [])
    me = payload.get("monday_me") or {}

    if emails:
        step("outlook", lambda: write_emails(session, emails))
    if meetings:
        def write_meetings():
            session.run(MEETING_CONSTRAINT).consume()
            session.run(UPSERT_MEETINGS, rows=meetings).consume()
            return len(meetings)
        step("meetings", write_meetings)
    if tasks:
        def write_tasks():
            session.run(UPSERT_TASKS, rows=tasks).consume()
            if me.get("id"):
                session.run(ASSIGN_ME, me_id=text(me["id"], 40), me_name=text(me.get("name"), 120),
                            ids=[t["id"] for t in tasks]).consume()
            return len(tasks)
        step("monday", write_tasks)
    if payload.get("gmail"):
        from gmail_sync import sync_gmail
        step("gmail", lambda: sync_gmail(session, state))

    def embed():
        ensure_index(session)
        return embed_missing_nodes(session)

    step("embed", embed)
    step("profile", lambda: save_profile(build_profile(session, state.get("me", []))) or "saved")
    write_json_atomic(STATE_PATH, state)
    return {**summary, "errors": errors}


def main():
    payload = json.loads(sys.stdin.read() or "{}")
    if not isinstance(payload, dict):
        sys.exit("sync_brief expects a JSON object on stdin.")
    with contextlib.redirect_stdout(sys.stderr):  # stdout carries only the JSON summary
        result = run_with_session(lambda s: sync(s, payload))
    print(json.dumps(result, default=str))


if __name__ == "__main__":
    main()
