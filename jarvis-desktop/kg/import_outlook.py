"""Import Outlook or Gmail emails you exported by hand into the local Neo4j graph, then embed them.

Nothing connects to Outlook, Microsoft or Google: this reads files on this PC and writes only to the
local graph. Re-running updates existing emails (matched on outlook_key) instead of duplicating
them; an email whose text changed gets re-embedded.

Input (one of):
  - a .csv from classic Outlook (File > Open & Export > Import/Export > Export to a file >
    Comma Separated Values). Classic Outlook leaves the date out of this export.
  - a folder of .eml files (Outlook on the web / new Outlook: open a message > ... > Download).
  - a .mbox from Google Takeout (Gmail). Spam and Trash are skipped; the newest MAX_EMAILS are kept.

Graph:
  (:Email {outlook_key, name: subject, description: body excerpt, sent, importance, source: 'outlook'|'gmail'})
  (:Person)-[:SENT]->(:Email)-[:TO|CC]->(:Person)
  People are matched to existing Person nodes by email, else by name (so monday.com people are
  reused); others are created with source 'outlook'.

Usage (from jarvis-desktop, with the jarvis-test venv):
  jarvis-test\\Scripts\\python kg\\import_outlook.py "C:\\path\\inbox.csv"
  jarvis-test\\Scripts\\python kg\\import_outlook.py "C:\\path\\eml-folder" --dry-run   # only show what was read

Email text is untrusted data; it is stored as text and never run.
"""

import csv
import hashlib
import html
import mailbox
import re
import sys
from email import policy
from email.parser import BytesParser
from email.utils import getaddresses, parsedate_to_datetime
from pathlib import Path

MAX_EXCERPT_CHARS = 1000  # body text kept for search/embedding; the full mail stays in Outlook
MAX_EMAILS = 5000

# Where the quoted earlier messages of a reply start (same idea as outlook-tools.js readableBody).
QUOTE_START = re.compile(
    r"^(?:-{2,}\s*Original Message\s*-{2,}|_{8,}|From:\s.+\n(?:Sent|Date):\s|On .{6,120}wrote:\s*$)",
    re.IGNORECASE | re.MULTILINE,
)
CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")

CONSTRAINT = "CREATE CONSTRAINT email_outlook_key IF NOT EXISTS FOR (n:Email) REQUIRE n.outlook_key IS UNIQUE"

ALL_PEOPLE = "MATCH (p:Person) RETURN elementId(p) AS id, p.name AS name, p.email AS email"
ADD_EMAIL_TO_PERSON = """
UNWIND $rows AS row
MATCH (p:Person) WHERE elementId(p) = row.id
SET p.email = row.email
"""
CREATE_PEOPLE = """
UNWIND $rows AS row
CREATE (p:Person {name: row.name, email: row.email, source: row.source})
RETURN row.key AS key, elementId(p) AS id
"""
UPSERT_EMAILS = """
UNWIND $rows AS e
MERGE (m:Email {outlook_key: e.key})
SET m.embedding = CASE WHEN m.description = e.description AND m.name = e.subject THEN m.embedding END
SET m.name = e.subject, m.description = e.description, m.sent = e.sent,
    m.importance = e.importance, m.source = e.source
"""
# Relationship types cannot be parameters, so one query per type (module constants only).
LINK = {
    rel: f"""
UNWIND $rows AS row
MATCH (p:Person) WHERE elementId(p) = row.person
MATCH (m:Email {{outlook_key: row.key}})
MERGE {pattern}
"""
    for rel, pattern in {
        "SENT": "(p)-[:SENT]->(m)",
        "TO": "(m)-[:TO]->(p)",
        "CC": "(m)-[:CC]->(p)",
    }.items()
}


# ---------- reading the export ----------

def clean_body(text):
    """The new part of a message: no quoted thread, no control characters, capped."""
    text = CONTROL.sub("", str(text or "").replace("\r\n", "\n").replace("\r", "\n"))
    quote = QUOTE_START.search(text)
    if quote and quote.start() > 0:
        text = text[: quote.start()]
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    return text[:MAX_EXCERPT_CHARS]


def html_to_text(markup):
    text = re.sub(r"(?is)<(script|style).*?</\1>", " ", markup)
    text = re.sub(r"(?i)<br\s*/?>|</p>|</div>", "\n", text)
    return html.unescape(re.sub(r"<[^>]+>", " ", text))


def contact(name, address):
    """{email, name} or None. Exchange-internal addresses (/o=...) are not emails, so only the name is kept."""
    name = (name or "").strip().strip('"')
    address = (address or "").strip().lower()
    email = address if re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", address) else ""
    if not email and not name:
        return None
    return {"email": email, "name": name or email}


def split_list(names, addresses):
    """Contacts from Outlook's ';'-separated name and address columns."""
    names = (names or "").split(";")
    addresses = (addresses or "").split(";")
    count = max(len(names), len(addresses))
    names += [""] * (count - len(names))
    addresses += [""] * (count - len(addresses))
    return [c for c in (contact(n, a) for n, a in zip(names, addresses)) if c]


def make_key(*parts):
    return "sha1:" + hashlib.sha1("\x1f".join(parts).encode("utf-8")).hexdigest()


def email_record(subject, sender, to, cc, body, sent=None, importance=None, message_id="", source="outlook"):
    subject = (subject or "").strip() or "(no subject)"
    body = clean_body(body)
    return {
        "key": (message_id or "").strip() or make_key(sender["email"] if sender else "", subject, body[:500]),
        "subject": subject[:300],
        "description": body,
        "sent": sent,
        "importance": (importance or "").strip().lower() or None,
        "sender": sender,
        "to": to,
        "cc": cc,
        "source": source,
    }


def read_csv(path):
    raw = Path(path).read_bytes()
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = raw.decode("cp1252", errors="replace")  # classic Outlook often writes ANSI
    out = []
    reader = csv.DictReader(text.splitlines(keepends=True))
    columns = set(reader.fieldnames or [])
    if "Start Date" in columns or "From: (Address)" not in columns:
        raise ValueError(f"{Path(path).name} is not an Outlook mail export (a calendar export goes in with the "
                         "LOAD CSV queries in Neo4j Browser).")
    for row in reader:
        def get(column):
            return row.get(column) or ""
        out.append(email_record(
            get("Subject"),
            contact(get("From: (Name)"), get("From: (Address)")),
            split_list(get("To: (Name)"), get("To: (Address)")),
            split_list(get("CC: (Name)"), get("CC: (Address)")),
            get("Body"),
            importance=get("Importance"),
        ))
    return out


def read_eml(path):
    with Path(path).open("rb") as f:
        return read_message(BytesParser(policy=policy.default).parse(f))


SKIPPED_GMAIL_LABELS = {"spam", "trash"}


def read_mbox(path):
    """Messages from a Google Takeout .mbox, without Spam and Trash."""
    box = mailbox.mbox(str(path), factory=lambda f: BytesParser(policy=policy.default).parse(f), create=False)
    out = []
    try:
        for msg in box:
            labels = {label.strip().lower() for label in str(msg["X-Gmail-Labels"] or "").split(",")}
            if labels & SKIPPED_GMAIL_LABELS:
                continue
            out.append(read_message(msg, source="gmail"))
    finally:
        box.close()
    out.sort(key=lambda e: e["sent"] or "", reverse=True)  # newest first, so the cap keeps recent mail
    return out


def read_message(msg, source="outlook"):
    """One parsed email.message.EmailMessage as an email record."""
    def people(header):
        return [c for c in (contact(n, a) for n, a in getaddresses(msg.get_all(header, []))) if c]

    part = msg.get_body(preferencelist=("plain", "html"))
    body = ""
    if part is not None:
        try:
            body = part.get_content()
        except (LookupError, ValueError):  # unknown charset or broken encoding: keep the headers
            body = ""
        if part.get_content_type() == "text/html":
            body = html_to_text(body)
    sent = None
    try:
        sent = parsedate_to_datetime(msg["Date"]).isoformat() if msg["Date"] else None
    except (TypeError, ValueError):
        pass
    senders = people("From")
    return email_record(
        msg["Subject"], senders[0] if senders else None, people("To"), people("Cc"),
        body, sent=sent, importance=msg["Importance"], message_id=msg["Message-ID"] or "", source=source,
    )


def read_export(path):
    path = Path(path)
    if path.is_dir():
        files = sorted(path.glob("*.eml"))
        if not files:
            sys.exit(f"No .eml files in {path}.")
        emails = [read_eml(f) for f in files]
    elif path.suffix.lower() == ".csv":
        emails = read_csv(path)
    elif path.suffix.lower() == ".eml":
        emails = [read_eml(path)]
    elif path.suffix.lower() == ".mbox":
        emails = read_mbox(path)
    else:
        sys.exit("Give a .csv exported from Outlook, a .eml file, a folder of .eml files, or a Gmail .mbox.")
    unique = {e["key"]: e for e in emails}  # the same message exported twice counts once
    return list(unique.values())[:MAX_EMAILS]


# ---------- writing the graph ----------

def person_key(c):
    return c["email"] or f"name:{c['name'].lower()}"


def resolve_people(session, emails):
    """Map each contact to a Person elementId: existing by email, else by name, else a new node."""
    contacts, sources = {}, {}
    for e in emails:
        for c in [e["sender"], *e["to"], *e["cc"]]:
            if c:
                contacts.setdefault(person_key(c), c)
                sources.setdefault(person_key(c), e["source"])
    by_email, by_name = {}, {}
    for r in session.run(ALL_PEOPLE):
        if r["email"]:
            by_email.setdefault(r["email"].lower(), r["id"])
        if r["name"]:
            by_name.setdefault(r["name"].lower(), {"id": r["id"], "email": r["email"]})
    ids, add_email, new = {}, [], []
    for key, c in contacts.items():
        if c["email"] and c["email"] in by_email:
            ids[key] = by_email[c["email"]]
        elif c["name"].lower() in by_name:
            found = by_name[c["name"].lower()]
            ids[key] = found["id"]
            if c["email"] and not found["email"]:
                add_email.append({"id": found["id"], "email": c["email"]})
        else:
            new.append({"key": key, "name": c["name"], "email": c["email"] or None, "source": sources[key]})
    if add_email:
        session.run(ADD_EMAIL_TO_PERSON, rows=add_email).consume()
    if new:
        ids.update({r["key"]: r["id"] for r in session.run(CREATE_PEOPLE, rows=new)})
    return ids, len(new)


def write_graph(session, emails):
    session.run(CONSTRAINT).consume()
    ids, created = resolve_people(session, emails)
    rows = [{k: e[k] for k in ("key", "subject", "description", "sent", "importance", "source")} for e in emails]
    session.run(UPSERT_EMAILS, rows=rows).consume()
    links = {"SENT": [], "TO": [], "CC": []}
    for e in emails:
        if e["sender"]:
            links["SENT"].append({"person": ids[person_key(e["sender"])], "key": e["key"]})
        for rel, people in (("TO", e["to"]), ("CC", e["cc"])):
            links[rel] += [{"person": ids[person_key(c)], "key": e["key"]} for c in people]
    for rel, rel_rows in links.items():
        if rel_rows:
            session.run(LINK[rel], rows=rel_rows).consume()
    return {"emails": len(emails), "people_created": created}


def summarize(emails):
    senders = {person_key(e["sender"]) for e in emails if e["sender"]}
    dated = sum(1 for e in emails if e["sent"])
    print(f"Read {len(emails)} email(s) from {len(senders)} sender(s); {dated} with a date.")


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if not args:
        sys.exit(__doc__)
    emails = read_export(args[0])
    summarize(emails)
    if "--dry-run" in sys.argv[1:]:
        print("Dry run: nothing written to Neo4j.")
        return

    # Imported here so --dry-run needs neither Neo4j nor Ollama.
    from embed_graph import embed_missing_nodes, ensure_index
    from neo4j_conn import run_with_session

    def work(session):
        result = write_graph(session, emails)
        ensure_index(session)
        result["embedded"] = embed_missing_nodes(session)
        return result

    result = run_with_session(work)
    print(f"Imported into Neo4j: {result['emails']} email(s), {result['people_created']} new person node(s), "
          f"{result['embedded']} node(s) embedded.")


if __name__ == "__main__":
    main()
