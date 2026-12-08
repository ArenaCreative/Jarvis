---
description: Set up Jarvis on this computer (installs, models, voice, accounts) with the user's own accounts
---

You are setting up **Jarvis**, a local AI assistant, on this person's computer. Work step by step,
say what you are about to do before you do it, and keep your messages short and plain.

## Before you start: get the code

If this folder is not on the computer yet: the person needs an **accepted** invite to the ArenaCreative
organization on GitHub, plus Git (https://git-scm.com/downloads) and the GitHub CLI (https://cli.github.com).
Then run `gh auth login` (they sign in themselves), `gh auth setup-git`, and `gh repo clone ArenaCreative/Jarvis`.

## Ground rules (read first)

1. **Everything uses the person's OWN accounts and keys.** Never use, look for, or copy anyone else's keys. This repository contains none.
2. **Never ask the person to paste a secret into this chat** (API keys, client secrets, tokens, passwords). They paste those into the Jarvis window, under Settings, Connections. You only explain where to find them.
3. **Never read, print or commit** anything in `~/.jarvis-data`, any `.env` file, or `settings.json`.
4. Do not delete or overwrite the person's files. Ask before installing anything that needs administrator rights.
5. After each step, check that it worked (run the check shown) before moving on. If something fails, explain it in plain words and fix it or ask.

## Step 1: look at the computer

Find out the operating system (Windows or macOS), and check these, one command each:

- `node --version` (need 22.18 or newer; if missing or older, send them to https://nodejs.org and wait)
- `python3.13 --version` on macOS or `py -3.13 --version` on Windows (need Python 3.13 exactly; 3.14 does not work with the AI brain)
- `ollama --version`
- Graphics: on Windows `nvidia-smi` (an NVIDIA GPU with 8 GB or more is comfortable); on macOS the chip and memory (`sysctl -n machdep.cpu.brand_string`, `sysctl -n hw.memsize`). Apple Silicon with 16 GB or more is comfortable.
- Free disk space. About 25 GB is needed for models.

Tell the person what you found and what is missing.

## Step 2: install the programs that are missing

Install only what is missing, in this order. Give the person the link, wait for them to confirm, then verify.

1. **Node.js 22.18+**: https://nodejs.org
2. **Python 3.13**: https://www.python.org/downloads/ (Windows) or `brew install python@3.13` (macOS, Homebrew from https://brew.sh)
3. **Ollama**: https://ollama.com/download. Ask them to open it once. Verify: `ollama list` works.
4. **VoiceBox** (speech and the Jarvis voice): https://github.com/jamiepine/voicebox/releases. Install the build for their system (macOS: Apple Silicon build). Ask them to open it once and **add at least one voice** in VoiceBox. Verify: `curl http://127.0.0.1:17493/profiles` returns a list (it may be empty until they add a voice).
5. **ffmpeg** (optional, for transcribing audio and video): macOS `brew install ffmpeg`; Windows `winget install Gyan.FFmpeg`.
6. **Rust** (only if the next step asks for it): https://rustup.rs

## Step 3: the AI brain (OpenJarvis)

Create a Python 3.13 environment in the person's home folder and install the pinned requirements.

- Windows: `py -3.13 -m venv "%USERPROFILE%\OpenJarvis\.venv"` then `"%USERPROFILE%\OpenJarvis\.venv\Scripts\python" -m pip install -r requirements.txt`
- macOS: `python3.13 -m venv ~/OpenJarvis/.venv` then `~/OpenJarvis/.venv/bin/python -m pip install -r requirements.txt`

Run it from the repository root (that is where `requirements.txt` is). It builds a small Rust piece, so it can take several minutes. Verify the program exists: `~/OpenJarvis/.venv/bin/jarvis --version` (Windows: `Scripts\jarvis.exe`).

## Step 4: Jarvis itself

```
cd jarvis-desktop
npm install
```

Also run `npm install` in the repository root (the email tool). Then run the tests once: `node --import ./test/setup.mjs --test test/*.test.*` from `jarvis-desktop`. On macOS a few Windows-only tests may fail (app launching, PresentMon, Windows paths); that is expected, mention it and move on. Anything else failing: investigate.

## Step 5: optional knowledge graph

Ask: "Do you want the knowledge graph (search across mail, meetings and documents)? Jarvis works fine without it." Only if yes: they install Neo4j Desktop (https://neo4j.com/download/), then create the Python environment for its scripts:

- `python3.13 -m venv jarvis-desktop/jarvis-test` (Windows: `py -3.13 ...`)
- install `neo4j httpx numpy ollama scikit-learn` into it with that environment's pip

They enter the Neo4j address and password in Jarvis later, under Settings, Connections.

## Step 6: start Jarvis

Run `npm start` in `jarvis-desktop` (leave it running). The first-run wizard opens: it checks the same programs, asks about the person, and downloads the models (a chat model, a vision model and a small memory model). The downloads are large; tell the person it is fine to let them run.

Stay available while they go through the wizard. If they get stuck, help from what you can see.

## Step 7: accounts, only the ones they want

Recommended: **Google** (Gmail read-only, Calendar, Tasks) and **Spotify**. Optional: Outlook, Telegram, Dropbox, Clockify, monday.com.

For each one they pick, open Settings, Connections, that service's card in Jarvis; its steps are listed there. Walk them through creating **their own** developer app or key, one step at a time, and tell them exactly which box in the Jarvis window to paste each value into. Remind them once: Google testing-mode sign-ins last 7 days, then they sign in again.

## Step 8: finish

Confirm with the person:

- Jarvis answers in chat.
- Jarvis speaks (Settings, Profile, Voice, Preview).
- Each account they set up shows "Connected" in Settings, Connections.

Then summarize in a few lines what is installed, what was skipped, and how to start Jarvis next time (`cd jarvis-desktop && npm start`).
