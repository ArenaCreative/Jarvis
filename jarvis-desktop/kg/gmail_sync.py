"""Read new Gmail messages for the knowledge graph, using jarvis-inbox's read-only sign-in.

Read-only: the token (inbox state token.json, made by `npm run auth`) has the
gmail.readonly scope, and this module only calls GET endpoints. The token file is only read:
a fresh access token is requested with the stored refresh token and kept in memory.
Client id/secret come from the inbox .env (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).

Used by update_all.py; returns records in import_outlook.py's format (source 'gmail').
"""

import base64
import json
import time
import urllib.error
import urllib.parse
import urllib.request
from email import policy
from email.parser import BytesParser
from pathlib import Path

from import_outlook import read_message
from jarvis_paths import INBOX_DIR, INBOX_STATE_DIR
from neo4j_conn import read_setting

TOKEN_PATH = INBOX_STATE_DIR / "token.json"
ROOT_ENV = INBOX_DIR / ".env"
TOKEN_URL = "https://oauth2.googleapis.com/token"
API = "https://gmail.googleapis.com/gmail/v1/users/me"
READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly"
FIRST_RUN_DAYS = 30
MAX_PER_RUN = 500
TIMEOUT_S = 30


RETRIES = 5
QUOTA_WAIT_S = 61
PAUSE_BETWEEN_READS_S = 0.25  # stays well under Gmail's per-user units-per-minute quota
RATE_LIMITED =("ratelimitexceeded", "userratelimitexceeded", "quotaexceeded", "backenderror")


def error_reason(detail):
    """Google's reason: API errors are {"error": {"message"}}, OAuth ones {"error": "...", "error_description"}."""
    try:
        body = json.loads(detail)
        error = body.get("error", "")
        if isinstance(error, dict):
            return str(error.get("message", ""))
        return ": ".join(str(part) for part in (error, body.get("error_description", "")) if part)
    except (ValueError, AttributeError):
        return ""


def _request(url, data=None, token=None):
    """GET (or the token POST) with backoff: Gmail answers bulk reads with 403/429 rate limits."""
    for attempt in range(RETRIES + 1):
        req = urllib.request.Request(url, data=data)
        if token:
            req.add_header("Authorization", f"Bearer {token}")
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT_S) as res:
                return json.loads(res.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            detail = err.read().decode("utf-8", "replace")
            limited = err.code in (429, 500, 503) or (err.code == 403 and any(r in detail.lower() for r in RATE_LIMITED))
            if limited and attempt < RETRIES:
                # A per-minute quota only frees up when its minute is over; short waits just fail again.
                time.sleep(QUOTA_WAIT_S if "per minute" in detail.lower() else 2 ** attempt)
                continue
            raise RuntimeError(f"Gmail HTTP {err.code}: {error_reason(detail)[:200]}") from None


def access_token():
    """A fresh access token from the stored refresh token (nothing is written back)."""
    if not TOKEN_PATH.exists():
        raise RuntimeError("No Gmail sign-in. Run `npm run auth` in the repo root once.")
    stored = json.loads(TOKEN_PATH.read_text(encoding="utf-8"))
    if READONLY_SCOPE not in str(stored.get("scope", "")).split():
        raise RuntimeError("The Gmail token is not the read-only one; refusing to use it.")
    client_id = read_setting("GOOGLE_CLIENT_ID", env_path=ROOT_ENV)
    client_secret = read_setting("GOOGLE_CLIENT_SECRET", env_path=ROOT_ENV)
    if not (client_id and client_secret and stored.get("refresh_token")):
        raise RuntimeError("Gmail sign-in is incomplete (client id/secret or refresh token missing).")
    body = urllib.parse.urlencode({
        "client_id": client_id, "client_secret": client_secret,
        "refresh_token": stored["refresh_token"], "grant_type": "refresh_token",
    }).encode("ascii")
    try:
        return _request(TOKEN_URL, data=body)["access_token"]
    except RuntimeError as err:
        if "invalid_grant" in str(err):
            raise RuntimeError("Gmail sign-in expired. Run npm run auth in the Jarvis folder.") from None
        raise


def search_query(after_epoch):
    """Gmail search: mail since the last sync (or the last FIRST_RUN_DAYS), without spam/trash."""
    since = f"after:{int(after_epoch)}" if after_epoch else f"newer_than:{FIRST_RUN_DAYS}d"
    return f"{since} -in:spam -in:trash -in:chats"


def message_ids(token, query, limit=MAX_PER_RUN):
    ids, page = [], None
    while len(ids) < limit:
        params = {"q": query, "maxResults": min(100, limit - len(ids))}
        if page:
            params["pageToken"] = page
        data = _request(f"{API}/messages?{urllib.parse.urlencode(params)}", token=token)
        ids += [m["id"] for m in data.get("messages", [])]
        page = data.get("nextPageToken")
        if not page:
            break
    return ids[:limit]


def parse_raw(raw_b64):
    raw = base64.urlsafe_b64decode(raw_b64 + "=" * (-len(raw_b64) % 4))
    return read_message(BytesParser(policy=policy.default).parsebytes(raw), source="gmail")


def fetch_new(after_epoch):
    """New Gmail since after_epoch. Returns (emails, my_address, next_after, error).
    next_after: save it as the next after_epoch once the emails are in the graph; it is None
    when the fetch stopped early (error says why), so the next run asks for the same span again
    and the emails already read are still imported now (re-importing them is harmless)."""
    started_at = time.time()
    token = access_token()
    me = _request(f"{API}/profile", token=token).get("emailAddress", "").lower()
    emails = []
    try:
        for msg_id in message_ids(token, search_query(after_epoch)):
            data = _request(f"{API}/messages/{urllib.parse.quote(msg_id)}?format=raw", token=token)
            emails.append(parse_raw(data["raw"]))
            time.sleep(PAUSE_BETWEEN_READS_S)
    except RuntimeError as err:
        return emails, me, None, str(err)
    return emails, me, started_at, None


def sync_gmail(session, state):
    """New Gmail into the graph; updates state ("gmail_after", "me"). Used by update_all.py
    (nightly) and sync_brief.py (after a daily brief). Raises when the fetch stopped early,
    after importing what it read (the next run asks for the same span again)."""
    from import_outlook import write_graph

    emails, me, next_after, error = fetch_new(state.get("gmail_after"))
    result = write_graph(session, emails) if emails else {"emails": 0}
    if me:
        state["me"] = sorted({*state.get("me", []), me})
    if error:
        raise RuntimeError(f"stopped after {len(emails)} email(s): {error}")
    state["gmail_after"] = next_after  # only after the emails are in the graph
    return result
