"""Monday Pulse: a prioritized scan of one group on one monday.com board.

Read-only on monday.com (GraphQL queries only). Jarvis runs it at weekday startup through
jarvis-desktop/src/main/monday-pulse.js; it can also be run by hand:

  jarvis-test\\Scripts\\python kg\\monday_pulse.py         # the formatted summary
  jarvis-test\\Scripts\\python kg\\monday_pulse.py --json  # the same data as one JSON line

The board and group default to "Creative Projects" / "Creative Requests - Jeff Managing"
(override with --board / --group or MONDAY_PULSE_BOARD / MONDAY_PULSE_GROUP).

Rules:
  - only items in that group;
  - ON HOLD and finished items ("Completed", "Complete", "Done") are left out;
  - buckets by the first date (or timeline) column: overdue, due today, due this week
    (through Sunday), upcoming (after this week), no due date;
  - stagnant = no update for more than STALE_DAYS days (the item's updated_at);
  - priority: Critical, High, Medium or Low from the dates and staleness, raised (never
    lowered) by a "priority" status column when the board has one;
  - the summary lists Critical and High first, then the remaining buckets.

Token: MONDAY_API_TOKEN from the environment or jarvis-desktop/.env (never printed).
"""

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import jarvis_paths

API_URL = "https://api.monday.com/v2"
API_VERSION = "2024-10"
TIMEOUT_S = 30
PAGE_SIZE = 200
DEFAULT_BOARD = "Creative Projects"
DEFAULT_GROUP = "Creative Requests - Jeff Managing"
EXCLUDED_STATUSES = {"on hold", "completed", "complete", "done"}
STALE_DAYS = 3
MAX_SECTION = 6
PRIORITY_ORDER = {"critical": 0, "high": 1, "medium": 2, "low": 3}
BOARD_PRIORITY_WORDS = {
    "critical": "critical", "urgent": "critical", "blocker": "critical", "p0": "critical",
    "high": "high", "p1": "high",
    "medium": "medium", "normal": "medium", "p2": "medium",
    "low": "low", "p3": "low",
}

# JARVIS_ENV_FILE lets tests point at another (or a missing) settings file.
ENV_PATH = jarvis_paths.ENV_PATH

BOARDS_QUERY = f"""query ($page: Int!) {{ me {{ account {{ slug }} }}
  boards(limit: 100, page: $page, state: active) {{ id name type columns {{ id title type }}
    groups {{ id title }} }} }}"""
ITEMS_QUERY = f"""query ($id: [ID!], $group: String) {{
  boards(ids: $id) {{ items_page(limit: {PAGE_SIZE}, query_params: {{
    rules: [{{ column_id: "group", compare_value: [$group], operator: any_of }}] }}) {{
    cursor items {{ id name updated_at group {{ id title }}
      column_values {{ id type text value }} }} }} }} }}"""
NEXT_ITEMS_QUERY = f"""query ($cursor: String!) {{
  next_items_page(limit: {PAGE_SIZE}, cursor: $cursor) {{
    cursor items {{ id name updated_at group {{ id title }}
      column_values {{ id type text value }} }} }} }}"""


class PulseError(Exception):
    """A problem worth showing the user as one line (no token, no board, API error)."""


# ---------- settings ----------

def read_setting(key, default=""):
    """A value from the environment, else from jarvis-desktop/.env (or JARVIS_ENV_FILE), else default."""
    value = os.environ.get(key, "").strip()
    if value or not ENV_PATH.exists():
        return value or default
    try:
        lines = ENV_PATH.read_text(encoding="utf-8").splitlines()
    except OSError:
        return default
    for line in lines:
        name, sep, raw = line.partition("=")
        if sep and name.strip() == key:
            return raw.strip().strip('"').strip("'") or default
    return default


# ---------- monday.com (read-only) ----------

def gql(query, variables=None):
    token = read_setting("MONDAY_API_TOKEN")
    if not token:
        raise PulseError("No MONDAY_API_TOKEN in the environment or jarvis-desktop/.env.")
    request = urllib.request.Request(
        API_URL,
        data=json.dumps({"query": query, "variables": variables or {}}).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": token, "API-Version": API_VERSION},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_S) as res:
            body = json.loads(res.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as err:
        if err.code == 401:
            raise PulseError("monday.com rejected the API token. Check MONDAY_API_TOKEN in jarvis-desktop/.env.")
        raise PulseError(f"monday.com: HTTP {err.code}")
    except urllib.error.URLError as err:
        raise PulseError(f"Cannot reach monday.com: {err.reason}")
    except (json.JSONDecodeError, UnicodeDecodeError):
        raise PulseError("monday.com returned something that is not JSON.")
    if body.get("errors") or body.get("error_message"):
        detail = "; ".join(e.get("message", "") for e in body.get("errors") or []) or body.get("error_message")
        raise PulseError(f"monday.com error: {detail}")
    return body.get("data") or {}


def fetch_boards(gql_fn):
    """Every active regular board (subitem boards and docs are skipped)."""
    boards, page, slug = [], 1, ""
    while True:
        data = gql_fn(BOARDS_QUERY, {"page": page})
        slug = ((data.get("me") or {}).get("account") or {}).get("slug") or slug
        batch = data.get("boards") or []
        boards += [b for b in batch if b.get("type") == "board"]
        if len(batch) < 100:
            return boards, slug
        page += 1


def fetch_items(gql_fn, board_id, group_id):
    """Every item in the group, following next_items_page cursors (the group rule filters server-side)."""
    data = gql_fn(ITEMS_QUERY, {"id": [str(board_id)], "group": str(group_id)})
    page = ((data.get("boards") or [{}])[0].get("items_page")) or {}
    items = list(page.get("items") or [])
    while page.get("cursor"):
        page = gql_fn(NEXT_ITEMS_QUERY, {"cursor": page["cursor"]}).get("next_items_page") or {}
        items.extend(page.get("items") or [])
        if not page.get("items"):
            break
    return items


# ---------- pure helpers (unit-tested) ----------

def norm(value):
    return re.sub(r"\s+", " ", str(value or "").strip().lower())


def clean_text(value, limit=140):
    """Item text without control characters, on one line (it is shown, never interpreted)."""
    text = re.sub(r"[\x00-\x1f\x7f]", " ", str(value or ""))
    text = re.sub(r"\s+", " ", text).strip()
    return text[:limit] or "(untitled)"


def match_key(value):
    """Name matching ignores case, spacing and punctuation: "Creative Requests- Jeff Managing"
    matches "Creative Requests - Jeff Managing"."""
    return re.sub(r"[^a-z0-9]+", "", norm(value))


def pick_by_name(entries, query, what):
    """One entry by name: exact, then starts-with, then contains. Raises when none or several match."""
    wanted = match_key(query)
    if not wanted:
        raise PulseError(f"Which {what}?")
    keys = [(e, match_key(e.get("name") or e.get("title"))) for e in entries]
    tiers = [
        [e for e, key in keys if key == wanted],
        [e for e, key in keys if key.startswith(wanted)],
        [e for e, key in keys if wanted in key],
    ]
    for matches in tiers:
        if len(matches) == 1:
            return matches[0]
        if len(matches) > 1:
            names = ", ".join(clean_text(e.get("name") or e.get("title"), 60) for e in matches[:6])
            raise PulseError(f'"{query}" matches several {what}s: {names}. Which one?')
    options = ", ".join(clean_text(e.get("name") or e.get("title"), 60) for e in entries[:8])
    raise PulseError(f'No {what} called "{query}".' + (f" Options include: {options}." if options else ""))


def parse_date(text):
    """The date at the start of a date or timeline column value ("2026-11-25" / "2026-11-25 - ...")."""
    head = str(text or "").strip()[:10]
    try:
        return date.fromisoformat(head)
    except ValueError:
        return None


def parse_timestamp(value):
    """monday's updated_at ("2026-11-20T10:00:00Z"); naive values are taken as UTC."""
    raw = str(value or "").strip().replace("Z", "+00:00")
    try:
        stamp = datetime.fromisoformat(raw)
    except ValueError:
        return None
    return stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)


def column_of(item, kind, columns, skip_priority=False):
    """The first value of a column type (status/date/timeline/people), skipping a priority column.
    Types and titles come from the board's columns: a ColumnValue has no title field."""
    for value in item.get("column_values") or []:
        column = columns.get(str(value.get("id"))) or {}
        if column.get("type") != kind:
            continue
        if skip_priority and "priority" in norm(column.get("title")):
            continue
        return value
    return None


def excluded_status(status):
    return norm(status) in EXCLUDED_STATUSES


def week_end(today):
    """The Sunday of the current calendar week."""
    return today + timedelta(days=6 - today.weekday())


def base_priority(bucket, days_overdue, stagnant):
    if bucket == "overdue":
        return "critical" if days_overdue >= 3 else "high"
    if bucket == "today":
        return "high"
    if bucket == "week":
        return "high" if stagnant else "medium"
    if bucket == "none" and stagnant:
        return "medium"
    return "low"


def board_priority(item, columns):
    """A "priority" status/colour column's label as a level, or None."""
    for value in item.get("column_values") or []:
        column = columns.get(str(value.get("id"))) or {}
        if column.get("type") not in ("status", "color") or "priority" not in norm(column.get("title")):
            continue
        return BOARD_PRIORITY_WORDS.get(norm(value.get("text")))
    return None


def to_task(item, today, now, columns, url=""):
    """One item as a task with its bucket, staleness and priority (excluded items return None)."""
    status = clean_text((column_of(item, "status", columns, skip_priority=True) or {}).get("text"), 80)
    if excluded_status(status):
        return None

    due = None
    for kind in ("date", "timeline"):
        due = parse_date((column_of(item, kind, columns) or {}).get("text"))
        if due:
            break

    if due is None:
        bucket, days_overdue = "none", 0
    elif due < today:
        bucket, days_overdue = "overdue", (today - due).days
    elif due == today:
        bucket, days_overdue = "today", 0
    elif due <= week_end(today):
        bucket, days_overdue = "week", 0
    else:
        bucket, days_overdue = "upcoming", 0

    updated = parse_timestamp(item.get("updated_at"))
    age_days = None if updated is None else max(0, int((now - updated).total_seconds() // 86400))
    stagnant = age_days is not None and age_days > STALE_DAYS

    priority = base_priority(bucket, days_overdue, stagnant)
    from_board = board_priority(item, columns)
    if from_board and PRIORITY_ORDER[from_board] < PRIORITY_ORDER[priority]:
        priority = from_board

    people = column_of(item, "people", columns)
    assignees = [clean_text(name, 60) for name in re.split(r",\s*", (people or {}).get("text") or "") if name.strip()]

    return {
        "id": str(item.get("id")),
        "name": clean_text(item.get("name")),
        "status": status,
        "assignees": assignees,
        "due": due.isoformat() if due else None,
        "bucket": bucket,
        "days_overdue": days_overdue,
        "age_days": age_days,
        "stagnant": stagnant,
        "priority": priority,
        "url": url,
    }


def build_pulse(items, group, board=None, slug="", today=None, now=None):
    """The whole scan: tasks, counts and the formatted summary. Pure: no network."""
    now = now or datetime.now(timezone.utc)
    today = today or now.astimezone().date()
    board = board or {"id": "", "name": DEFAULT_BOARD}
    board_id = str(board.get("id") or "")
    group_id = str(group.get("id") or "")
    columns = {str(c.get("id")): c for c in board.get("columns") or []}
    tasks = []
    for item in items:
        if group_id and str((item.get("group") or {}).get("id")) != group_id:
            continue
        url = f"https://{slug}.monday.com/boards/{board_id}/pulses/{item.get('id')}" if slug and board_id else ""
        task = to_task(item, today, now, columns, url)
        if task is not None:
            tasks.append(task)
    # Critical and High first, then the soonest due date (undated tasks last), then by name.
    tasks.sort(key=lambda t: (
        PRIORITY_ORDER[t["priority"]],
        t["due"] or "9999-12-31",
        t["name"].lower(),
    ))

    counts = {
        "open": len(tasks),
        "overdue": sum(t["bucket"] == "overdue" for t in tasks),
        "today": sum(t["bucket"] == "today" for t in tasks),
        "week": sum(t["bucket"] == "week" for t in tasks),
        "upcoming": sum(t["bucket"] == "upcoming" for t in tasks),
        "no_due": sum(t["bucket"] == "none" for t in tasks),
        "stagnant": sum(t["stagnant"] for t in tasks),
        "critical": sum(t["priority"] == "critical" for t in tasks),
        "high": sum(t["priority"] == "high" for t in tasks),
    }
    counts["need_attention"] = counts["critical"] + counts["high"]

    for task in tasks:
        task["due_label"] = due_label(task, today)
        task["age_label"] = age_label(task)

    pulse = {
        "day": today.isoformat(),
        "day_label": today.strftime("%a %d %b %Y"),
        "board": {
            "id": board_id,
            "name": clean_text(board.get("name"), 80),
            "url": f"https://{slug}.monday.com/boards/{board_id}" if slug and board_id else "",
        },
        "group": {"id": str(group.get("id") or ""), "title": clean_text(group.get("title"), 80)},
        "counts": counts,
        "tasks": tasks,
    }
    pulse["text"] = format_summary(pulse)
    return pulse


def due_label(task, today):
    due = parse_date(task.get("due"))
    if due is None:
        return "no due date"
    if task["bucket"] == "overdue":
        days = task["days_overdue"]
        return f"due {due.strftime('%a %d %b')} ({days} day{'' if days == 1 else 's'} overdue)"
    if task["bucket"] == "today":
        return "due today"
    if task["bucket"] == "week":
        days = (due - today).days
        return f"due {due.strftime('%a %d %b')} (in {days} day{'' if days == 1 else 's'})"
    return f"due {due.strftime('%a %d %b')}"


def age_label(task):
    days = task.get("age_days")
    if days is None:
        return ""
    if days == 0:
        return "updated today"
    return f"updated {days} day{'' if days == 1 else 's'} ago"


def task_line(task, index):
    parts = [f"[{task['priority'].upper()}] {task['name']}", task["due_label"]]
    if task["age_label"]:
        parts.append(task["age_label"])
    if task["assignees"]:
        parts.append(", ".join(task["assignees"]))
    return f"  {index}. " + " | ".join(parts)


def section(title, tasks):
    if not tasks:
        return []
    lines = ["", f"{title} ({len(tasks)})"]
    lines += [task_line(task, i) for i, task in enumerate(tasks[:MAX_SECTION], 1)]
    if len(tasks) > MAX_SECTION:
        lines.append(f"  ... and {len(tasks) - MAX_SECTION} more")
    return lines


def format_summary(pulse):
    """The concise, prioritized text: what needs doing first, then the rest by bucket."""
    counts = pulse["counts"]
    board, group = pulse["board"]["name"], pulse["group"]["title"]
    lines = [
        f"MONDAY PULSE - {pulse['day_label']}",
        f"{board} > {group}",
    ]
    if not counts["open"]:
        lines.append("Nothing open in this group.")
        return "\n".join(lines)

    parts = [f"{counts['open']} open", f"{counts['overdue']} overdue", f"{counts['today']} due today",
             f"{counts['week']} due this week", f"{counts['upcoming']} upcoming"]
    counts_line = ", ".join(parts)
    if counts["stagnant"]:
        counts_line += f"; {counts['stagnant']} not updated in over {STALE_DAYS} days"
    lines.append(counts_line)

    listed = set()
    attention = [t for t in pulse["tasks"] if t["priority"] in ("critical", "high")]
    lines += section("CRITICAL / HIGH - do these first", attention)
    listed.update(t["id"] for t in attention)

    # Every task due today is High, so it is already in the list above; the counts line says how many.
    rest = [t for t in pulse["tasks"] if t["bucket"] == "week" and t["id"] not in listed]
    lines += section("DUE THIS WEEK", rest)
    listed.update(t["id"] for t in rest)

    stagnant = [t for t in pulse["tasks"]
                if t["stagnant"] and t["id"] not in listed and t["bucket"] in ("week", "none")]
    lines += section(f"STAGNANT - no update in over {STALE_DAYS} days", stagnant)
    listed.update(t["id"] for t in stagnant)

    upcoming = [t for t in pulse["tasks"] if t["bucket"] == "upcoming" and t["id"] not in listed]
    lines += section("UPCOMING", upcoming)
    listed.update(t["id"] for t in upcoming)

    undated = [t for t in pulse["tasks"] if t["id"] not in listed]
    lines += section("NO DUE DATE", undated)

    if pulse["board"]["url"]:
        lines += ["", f"Board: {pulse['board']['url']}"]
    return "\n".join(lines)


# ---------- the scan ----------

def fetch_pulse(board_name, group_name):
    boards, slug = fetch_boards(gql)
    board = pick_by_name(boards, board_name, "board")
    group = pick_by_name(board.get("groups") or [], group_name, "group")
    items = fetch_items(gql, board["id"], group["id"])
    return build_pulse(items, group, board=board, slug=slug)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Prioritized Monday Pulse for one monday.com board group.")
    parser.add_argument("--json", action="store_true", help="print one JSON line instead of the summary")
    parser.add_argument("--board", default=read_setting("MONDAY_PULSE_BOARD", DEFAULT_BOARD))
    parser.add_argument("--group", default=read_setting("MONDAY_PULSE_GROUP", DEFAULT_GROUP))
    args = parser.parse_args(argv)

    try:
        pulse = fetch_pulse(args.board, args.group)
    except PulseError as err:
        sys.exit(f"Monday Pulse: {err}")
    print(json.dumps(pulse) if args.json else pulse["text"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
