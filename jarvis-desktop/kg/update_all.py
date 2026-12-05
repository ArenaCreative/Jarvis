"""Nightly knowledge-graph update, meant for Windows Task Scheduler (Jarvis does not need to run).

Steps (each runs even if an earlier one failed; failures are logged):
  monday   import boards/tasks/people from monday.com (read-only)
  gmail    new Gmail since the last run (read-only, jarvis-inbox's sign-in; first run: 30 days)
  dropbox  Dropbox file/folder list (read-only; first run lists everything, then only changes)
  drop     import every export in kg-drop (~/.jarvis-data/desktop/kg-drop) (Outlook .csv, .eml, Gmail .mbox),
           then delete it (it holds mail; the graph now has it)
  embed    embed new or changed nodes (Ollama, local)
  topics   regroup tasks into topics
  profile  rebuild kg-profile.json, the short profile Jarvis keeps in mind

State (last Gmail sync time, Dropbox cursor, the user's own addresses): ~/.jarvis-data/desktop/state/kg-state.json.
Log: ~/.jarvis-data/desktop/state/kg-update.log (one line per run: time + summary, no mail content).
The last stdout line is the JSON summary; exit code 1 when any step failed.

Usage: jarvis-test\\Scripts\\python kg\\update_all.py
"""

import contextlib
import json
import sys
import traceback
from datetime import datetime
from pathlib import Path

from cluster_topics import refresh_topics
from dropbox_sync import sync_dropbox
from embed_graph import embed_missing_nodes, ensure_index
from import_monday import counts as monday_counts, fetch_monday, write_graph as write_monday
from import_outlook import read_export, write_graph as write_emails
from jarvis_paths import KG_DROP_DIR, STATE_DIR
from neo4j_conn import run_with_session
from kg_profile import build_profile, save_profile, write_json_atomic

STATE_PATH = STATE_DIR / "kg-state.json"
LOG_PATH = STATE_DIR / "kg-update.log"
DROP_DIR = KG_DROP_DIR
DROP_TYPES = {".csv", ".eml", ".mbox"}
MAX_LOG_LINES = 500


def load_state():
    try:
        return json.loads(STATE_PATH.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        return {}


def append_log(line):
    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    lines = LOG_PATH.read_text(encoding="utf-8").splitlines() if LOG_PATH.exists() else []
    LOG_PATH.write_text("\n".join([*lines, line][-MAX_LOG_LINES:]) + "\n", encoding="utf-8")


def drop_files():
    if not DROP_DIR.exists():
        DROP_DIR.mkdir(parents=True)
        return []
    return sorted(p for p in DROP_DIR.iterdir() if p.is_file() and p.suffix.lower() in DROP_TYPES)


def update(session):
    state = load_state()
    summary, errors = {}, {}

    def step(name, fn):
        try:
            summary[name] = fn()
        except (Exception, SystemExit) as err:  # one failing source must not stop the others
            errors[name] = str(err) or err.__class__.__name__
            traceback.print_exc()

    def monday():
        boards = fetch_monday()
        write_monday(session, boards)
        return monday_counts(boards)

    def gmail():
        from gmail_sync import sync_gmail  # only needs the network when this step runs
        return sync_gmail(session, state)

    def drop():
        imported, failed = [], {}
        for path in drop_files():
            try:
                write_emails(session, read_export(path))
            except (Exception, SystemExit) as err:  # leave the file for the user to look at
                failed[path.name] = str(err) or err.__class__.__name__
                continue
            path.unlink()  # the export holds mail; it is in the graph now
            imported.append(path.name)
        if failed:
            raise RuntimeError(f"imported {imported}, could not import {failed}")
        return {"files": imported}

    def embed():
        ensure_index(session)
        return embed_missing_nodes(session)

    def topics():
        return [{"name": t["name"], "size": t["size"]} for t in refresh_topics(session)]

    step("monday", monday)
    step("gmail", gmail)
    step("dropbox", lambda: sync_dropbox(session, state))
    step("drop", drop)
    step("embed", embed)
    step("topics", topics)
    step("profile", lambda: save_profile(build_profile(session, state.get("me", []))) or "saved")
    write_json_atomic(STATE_PATH, state)
    return {**summary, "errors": errors}


def main():
    started = datetime.now().isoformat(timespec="seconds")
    with contextlib.redirect_stdout(sys.stderr):  # stdout carries only the JSON summary
        try:
            result = run_with_session(update)
        except SystemExit as err:  # Neo4j unreachable / bad password: nothing ran
            result = {"errors": {"neo4j": str(err)}}
    brief = {k: (v if k in ("errors", "monday", "embed") else "ok") for k, v in result.items()}
    append_log(f"{started} {json.dumps(brief, default=str)}")
    print(json.dumps(result, default=str))
    sys.exit(1 if result.get("errors") else 0)


if __name__ == "__main__":
    main()
