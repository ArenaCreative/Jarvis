"""A short profile of the user built from the knowledge graph, for Jarvis's system prompt.

Only names, counts and dates: no email or meeting text, so nothing a sender wrote can end up
in every conversation. Written to ~/.jarvis-data/desktop/state/kg-profile.json by update_all.py and
read by src/main/knowledge.js (profilePromptSection).
"""

import json
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path

from jarvis_paths import STATE_DIR

PROFILE_PATH = STATE_DIR / "kg-profile.json"
MAX_NAME = 80

# People the user deals with most: emails both ways, meetings (weighted), shared tasks.
TOP_PEOPLE = """
MATCH (p:Person) WHERE p.email IS NULL OR NOT toLower(p.email) IN $me
OPTIONAL MATCH (p)-[:SENT]->(sent:Email)
WITH p, count(sent) AS sent
OPTIONAL MATCH (p)<-[:TO|CC]-(got:Email)
WITH p, sent, count(got) AS received
OPTIONAL MATCH (p)-[:ATTENDS|ORGANIZED]->(m:Meeting)
WITH p, sent, received, count(m) AS meetings
OPTIONAL MATCH (p)-[:ASSIGNED_TO]->(t:Task)
WITH p, sent, received, meetings, count(t) AS tasks
WITH p, sent, received, meetings, tasks, sent + received + 2 * meetings + tasks AS score
WHERE score > 0
RETURN p.name AS name, sent, received, meetings, tasks
ORDER BY score DESC LIMIT 10
"""
TOP_TOPICS = "MATCH (t:Topic) RETURN t.name AS name, t.size AS size ORDER BY t.size DESC LIMIT 8"
UPCOMING = """
MATCH (m:Meeting) WHERE m.start IS :: LOCAL DATETIME
  AND m.start >= localdatetime() AND m.start < localdatetime() + duration({days: 7})
RETURN m.name AS name, toString(m.start) AS start ORDER BY m.start LIMIT 8
"""
COUNTS = """
CALL () { MATCH (n:Email) RETURN count(n) AS emails }
CALL () { MATCH (n:Meeting) RETURN count(n) AS meetings }
CALL () { MATCH (n:Task) RETURN count(n) AS tasks }
CALL () { MATCH (n:Person) RETURN count(n) AS people }
RETURN emails, meetings, tasks, people
"""


def short(text):
    text = " ".join(str(text or "").split())
    return text if len(text) <= MAX_NAME else text[: MAX_NAME - 1] + "…"


def build_profile(session, me=()):
    me = [m.lower() for m in me if m]
    counts = session.run(COUNTS).single()
    return {
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "counts": dict(counts) if counts else {},
        "people": [{**dict(r), "name": short(r["name"])} for r in session.run(TOP_PEOPLE, me=me)],
        "topics": [{"name": short(r["name"]), "size": r["size"]} for r in session.run(TOP_TOPICS)],
        "upcoming": [{"name": short(r["name"]), "start": r["start"]} for r in session.run(UPCOMING)],
    }


def write_json_atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
    os.replace(tmp, path)


def save_profile(profile):
    write_json_atomic(PROFILE_PATH, profile)
