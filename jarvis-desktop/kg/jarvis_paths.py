"""The one place the kg scripts learn where Jarvis's private files live (no dependencies)."""

import os
from pathlib import Path

# Where Jarvis's private files live: outside OneDrive, in ~/.jarvis-data (JARVIS_DATA_DIR overrides,
# used by tests). Until `npm run move-data` has run, the old in-project folders are used ("legacy").
# Mirrors src/main/paths.js and the jarvis-inbox src/config.ts.
_PROJECT = Path(__file__).resolve().parent.parent
_OVERRIDE = os.environ.get("JARVIS_DATA_DIR")
DATA_ROOT = Path(_OVERRIDE) if _OVERRIDE else Path.home() / ".jarvis-data"
LEGACY = not _OVERRIDE and not (DATA_ROOT / "desktop").exists() and (
    (_PROJECT / ".jarvis").exists() or (_PROJECT / ".env").exists())
DESKTOP_DIR = _PROJECT if LEGACY else DATA_ROOT / "desktop"
STATE_DIR = _PROJECT / ".jarvis" if LEGACY else DESKTOP_DIR / "state"
KG_DROP_DIR = DESKTOP_DIR / "kg-drop"
INBOX_DIR = _PROJECT.parent if LEGACY else DATA_ROOT / "inbox"  # holds .env
INBOX_STATE_DIR = INBOX_DIR / ".jarvis" if LEGACY else INBOX_DIR / "state"
# JARVIS_ENV_FILE lets tests point at another (or a missing) settings file.
ENV_PATH = Path(os.environ.get("JARVIS_ENV_FILE") or DESKTOP_DIR / ".env")
