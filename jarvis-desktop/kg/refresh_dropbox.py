"""Dropbox → knowledge graph on demand, for Jarvis's scan_dropbox tool (src/main/knowledge.js).

Same sync as the nightly update_all.py step (dropbox_sync.py, read-only), then embeds the new
nodes. The cursor is saved after every page, so a cut-off first scan resumes next time.
Progress goes to stderr; the last stdout line is the JSON summary
{"files", "folders", "deleted", "full_scan", "embedded"} (or {"skipped": ...}).
"""

import contextlib
import json
import sys

from dropbox_sync import sync_dropbox
from embed_graph import embed_missing_nodes, ensure_index
from kg_profile import write_json_atomic
from neo4j_conn import run_with_session
from update_all import STATE_PATH, load_state


def refresh(session):
    state = load_state()

    def save():
        # Only the Dropbox keys: the nightly run may have updated other keys meanwhile.
        write_json_atomic(STATE_PATH, {**load_state(), "dropbox_cursor": state.get("dropbox_cursor"), "dropbox_root": state.get("dropbox_root")})

    summary = sync_dropbox(session, state, save=save)
    if "skipped" in summary:
        return summary
    ensure_index(session)
    return {**summary, "embedded": embed_missing_nodes(session)}


def main():
    with contextlib.redirect_stdout(sys.stderr):  # keep stdout for the JSON summary only
        summary = run_with_session(refresh)
    print(json.dumps(summary))


if __name__ == "__main__":
    main()
