"""Shared helpers for the kg scripts: settings from the desktop .env (~/.jarvis-data/desktop/.env) and the Neo4j connection.

Settings (environment first, then jarvis-desktop/.env; never printed):
  NEO4J_URI (default neo4j://127.0.0.1:7687), NEO4J_USER (default neo4j), NEO4J_PASSWORD.
Without NEO4J_PASSWORD the password is asked for, but only when run in a terminal;
Jarvis runs these scripts unattended, so it needs NEO4J_PASSWORD in .env.
"""

import getpass
import os
import sys
from pathlib import Path

import ollama
from neo4j import READ_ACCESS, WRITE_ACCESS, GraphDatabase
from neo4j.exceptions import AuthError, ServiceUnavailable

from jarvis_paths import ENV_PATH, INBOX_DIR, INBOX_STATE_DIR, KG_DROP_DIR, STATE_DIR  # noqa: F401 (re-exported)


def read_setting(key, default="", env_path=None):
    """A value from the environment, else from jarvis-desktop/.env (or env_path), else default."""
    env_path = Path(env_path) if env_path else ENV_PATH
    value = os.environ.get(key, "").strip()
    if value or not env_path.exists():
        return value or default
    for line in env_path.read_text(encoding="utf-8").splitlines():
        name, sep, raw = line.partition("=")
        if sep and name.strip() == key:
            return raw.strip().strip('"').strip("'") or default
    return default


def neo4j_password(user):
    password = read_setting("NEO4J_PASSWORD")
    if password:
        return password
    if not sys.stdin.isatty():
        sys.exit("No NEO4J_PASSWORD in jarvis-desktop/.env, so the knowledge graph can't be updated unattended.")
    return getpass.getpass(f"Neo4j password for {user}: ")


def run_with_session(work, read_only=False):
    """Open a session, call work(session), and turn common failures into readable exits.
    read_only: the session refuses writes (used when Jarvis searches the graph)."""
    uri = read_setting("NEO4J_URI", "neo4j://127.0.0.1:7687")
    user = read_setting("NEO4J_USER", "neo4j")
    password = neo4j_password(user)
    try:
        with GraphDatabase.driver(uri, auth=(user, password)) as driver:
            driver.verify_connectivity()
            mode = READ_ACCESS if read_only else WRITE_ACCESS
            with driver.session(default_access_mode=mode) as session:
                return work(session)
    except AuthError:
        sys.exit("Neo4j rejected the username or password.")
    except ServiceUnavailable:
        sys.exit(f"Cannot reach Neo4j at {uri}. Is the instance started in Neo4j Desktop?")
    except ollama.ResponseError as err:
        sys.exit(f"Ollama error: {err.error}. Is the model pulled (ollama list)?")
