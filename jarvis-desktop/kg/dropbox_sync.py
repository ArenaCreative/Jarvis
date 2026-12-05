"""Mirror the user's Dropbox file and folder list into the knowledge graph, read-only.

First run: lists the whole Dropbox (names, paths, sizes, dates; never file contents). Dropbox
returns a cursor with every page; it is saved in kg-state.json ("dropbox_cursor") as soon as
that page is in the graph, so later runs only fetch what changed since, and an interrupted
first scan resumes where it stopped. Deleted or moved items are removed from the graph.

Read-only: only the list_folder endpoints are called (check_endpoint), with the token Jarvis
made (~/.jarvis-data/desktop/state/dropbox-token.json, read scopes only, "connect Dropbox"). The token
file is only read; a fresh access token is requested with its refresh token and kept in memory.

Graph: (:File {dropbox_path, path, name, size, modified, ext, description})-[:IN_FOLDER]->(:Folder),
(:Folder)-[:IN_FOLDER]->(:Folder); both source 'dropbox', keyed on the lower-case path.
Used by update_all.py (nightly) and refresh_dropbox.py (Jarvis's "scan my Dropbox").
"""

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from jarvis_paths import STATE_DIR
from neo4j_conn import read_setting

TOKEN_PATH = STATE_DIR / "dropbox-token.json"
TOKEN_URL = "https://api.dropboxapi.com/oauth2/token"
API = "https://api.dropboxapi.com/2"
READ_ENDPOINTS = {"users/get_current_account", "files/list_folder", "files/list_folder/continue"}
PAGE_LIMIT = 2000  # Dropbox's maximum per page
WRITE_BATCH = 500
RETRIES = 5
TIMEOUT_S = 60


class DropboxReset(Exception):
    """The saved cursor is no longer valid; Dropbox asks for a full listing."""


def check_endpoint(endpoint):
    if endpoint not in READ_ENDPOINTS:
        raise ValueError(f"Dropbox sync is read-only; {endpoint} is not allowed.")


def _call(url, data, headers):
    """POST with backoff on 429/5xx. Returns parsed JSON."""
    for attempt in range(RETRIES + 1):
        req = urllib.request.Request(url, data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT_S) as res:
                return json.loads(res.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            detail = err.read().decode("utf-8", "replace")
            if err.code in (429, 500, 503) and attempt < RETRIES:
                time.sleep(int(err.headers.get("Retry-After") or 2 ** attempt))
                continue
            if err.code == 409 and '"reset' in detail:
                raise DropboxReset() from None
            if err.code == 401:
                raise RuntimeError("Dropbox sign-in expired. Say \"connect Dropbox\" in Jarvis to sign in again.") from None
            try:
                summary = json.loads(detail).get("error_summary") or detail
            except ValueError:
                summary = detail
            raise RuntimeError(f"Dropbox HTTP {err.code}: {str(summary)[:200]}") from None
    raise RuntimeError("Dropbox kept asking to slow down.")


def access_token():
    """A fresh access token from the stored refresh token (nothing is written back)."""
    stored = json.loads(TOKEN_PATH.read_text(encoding="utf-8"))
    app_key = read_setting("DROPBOX_APP_KEY")
    if not (app_key and stored.get("refresh_token")):
        raise RuntimeError("Dropbox sign-in is incomplete (DROPBOX_APP_KEY or refresh token missing).")
    body = urllib.parse.urlencode({"grant_type": "refresh_token", "refresh_token": stored["refresh_token"], "client_id": app_key})
    return _call(TOKEN_URL, body.encode("ascii"), {"Content-Type": "application/x-www-form-urlencoded"})["access_token"]


def path_root(account):
    """The team space root for Business accounts (their files live there, not in the often empty
    home folder); None for personal accounts, which need no Dropbox-API-Path-Root header."""
    info = account.get("root_info") or {}
    root, home = info.get("root_namespace_id"), info.get("home_namespace_id")
    return str(root) if root and root != home else None


def root_header(root):
    return {"Dropbox-API-Path-Root": json.dumps({".tag": "root", "root": root})} if root else {}


def make_post():
    token = access_token()
    auth = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    check_endpoint("users/get_current_account")
    root = path_root(_call(f"{API}/users/get_current_account", b"null", auth))
    headers = {**auth, **root_header(root)}

    def post(endpoint, body):
        check_endpoint(endpoint)
        return _call(f"{API}/{endpoint}", json.dumps(body).encode("utf-8"), headers)

    post.root = root  # a cursor only belongs to the root it was made for (sync_dropbox)
    return post


def pages(post, cursor):
    """(entries, cursor) per page: everything when cursor is None, else only the changes."""
    if cursor:
        page = post("files/list_folder/continue", {"cursor": cursor})
    else:
        page = post("files/list_folder", {"path": "", "recursive": True, "include_deleted": False, "limit": PAGE_LIMIT})
    while True:
        yield page.get("entries", []), page["cursor"]
        if not page.get("has_more"):
            return
        page = post("files/list_folder/continue", {"cursor": page["cursor"]})


def _parent(path_lower):
    parent = path_lower.rsplit("/", 1)[0]
    return parent or None


def node_rows(entries):
    """Dropbox entries → rows for the graph writes."""
    files, folders, deleted = [], [], []
    for e in entries:
        tag, path = e.get(".tag"), e.get("path_lower")
        if not path:
            continue
        if tag == "deleted":
            deleted.append(path)
        elif tag == "folder":
            folders.append({"path": path, "id": e.get("id"), "name": e.get("name"), "display": e.get("path_display"), "parent": _parent(path)})
        elif tag == "file":
            display = e.get("path_display") or path
            where = display.rsplit("/", 1)[0]
            name = e.get("name") or display.rsplit("/", 1)[-1]
            files.append({
                "path": path, "id": e.get("id"), "name": name, "display": display, "parent": _parent(path),
                "size": e.get("size"), "modified": e.get("server_modified"),
                "ext": name.rsplit(".", 1)[-1].lower() if "." in name else "",
                "description": f"In {where}" if where else "In the top level of Dropbox",
            })
    return {"files": files, "folders": folders, "deleted": deleted}


INDEXES = [
    "CREATE INDEX dropbox_file_path IF NOT EXISTS FOR (n:File) ON (n.dropbox_path)",
    "CREATE INDEX dropbox_folder_path IF NOT EXISTS FOR (n:Folder) ON (n.dropbox_path)",
]
UPSERT_FOLDERS = """
UNWIND $rows AS r
MERGE (d:Folder {dropbox_path: r.path})
SET d.name = r.name, d.path = r.display, d.dropbox_id = r.id, d.source = 'dropbox'
WITH d, r WHERE r.parent IS NOT NULL
MERGE (p:Folder {dropbox_path: r.parent}) ON CREATE SET p.source = 'dropbox'
MERGE (d)-[:IN_FOLDER]->(p)
"""
UPSERT_FILES = """
UNWIND $rows AS r
MERGE (f:File {dropbox_path: r.path})
SET f.name = r.name, f.path = r.display, f.dropbox_id = r.id, f.source = 'dropbox', f.size = r.size,
    f.modified = datetime(r.modified), f.ext = r.ext, f.description = r.description
WITH f, r WHERE r.parent IS NOT NULL
MERGE (p:Folder {dropbox_path: r.parent}) ON CREATE SET p.source = 'dropbox'
MERGE (f)-[:IN_FOLDER]->(p)
"""
# A deleted folder takes everything under it. One query per label so the path index is used.
DELETE = [f"""
UNWIND $paths AS p
MATCH (n:{label}) WHERE n.dropbox_path = p OR n.dropbox_path STARTS WITH p + '/'
DETACH DELETE n
""" for label in ("File", "Folder")]
CLEAR = [f"MATCH (n:{label} {{source: 'dropbox'}}) CALL (n) {{ DETACH DELETE n }} IN TRANSACTIONS OF 5000 ROWS"
         for label in ("File", "Folder")]


def write_page(session, rows):
    if rows["deleted"]:
        for query in DELETE:
            session.run(query, paths=rows["deleted"]).consume()
    for query, key in ((UPSERT_FOLDERS, "folders"), (UPSERT_FILES, "files")):  # folders first: files link to them
        for start in range(0, len(rows[key]), WRITE_BATCH):
            session.run(query, rows=rows[key][start:start + WRITE_BATCH]).consume()


def sync_dropbox(session, state, post=None, save=None):
    """Dropbox changes into the graph; keeps state["dropbox_cursor"] current page by page.
    save(): called after each page, so a killed run still resumes there (refresh_dropbox.py).
    Skips quietly when Dropbox is not connected (post given = tests)."""
    if post is None:
        if not TOKEN_PATH.exists():
            return {"skipped": "Dropbox not connected"}
        post = make_post()
    for query in INDEXES:
        session.run(query).consume()
    root = getattr(post, "root", None)
    if state.get("dropbox_cursor") and state.get("dropbox_root") != root:
        _clear(session, state)  # the cursor lists another folder tree (e.g. home before the team space)
    state["dropbox_root"] = root
    totals = {"files": 0, "folders": 0, "deleted": 0, "full_scan": not state.get("dropbox_cursor")}
    try:
        _sync_pages(session, state, post, totals, save)
    except DropboxReset:
        _clear(session, state)
        totals["full_scan"] = True
        _sync_pages(session, state, post, totals, save)
    return totals


def _clear(session, state):
    for query in CLEAR:
        session.run(query).consume()
    state.pop("dropbox_cursor", None)


def _sync_pages(session, state, post, totals, save):
    for entries, cursor in pages(post, state.get("dropbox_cursor")):
        rows = node_rows(entries)
        write_page(session, rows)
        state["dropbox_cursor"] = cursor  # only once the page is in the graph
        if save:
            save()
        for key in ("files", "folders", "deleted"):
            totals[key] += len(rows[key])
