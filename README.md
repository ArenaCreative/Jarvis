# Jarvis

A personal AI assistant that runs on your own computer. It talks and listens, keeps a memory
of what you tell it, and can work with your mail, calendar, tasks and music, using **your own**
accounts. The AI models run locally, so your chats stay on your machine.

- A glass-and-teal desktop HUD with a chat, voice (say "Jarvis"), reminders, a planner and weather.
- A settings window (the cog at the top right) for your profile, models, connections and memory.
- First-run setup that checks your computer and walks you through every account.
- About 85 tools: email triage, calendar, tasks, timers, web search, documents, meeting notes and more.

## Is my computer good enough?

| | Windows | macOS |
| --- | --- | --- |
| Status | Main platform, fully supported | Supported, newer and less tested |
| Chip / GPU | NVIDIA GPU with 8 GB or more of memory is comfortable (16 GB is best) | Apple Silicon (M1 or newer), 16 GB or more of memory |
| Disk | About 25 GB free for models | About 25 GB free for models |
| Software | Node.js 22.18 or newer, Ollama, VoiceBox, Python 3.13 | Same |

The first-run setup shows what your computer can run. Weaker computers work with smaller
models, just more slowly.

**Windows only:** opening installed apps by voice, volume and media keys, the game-mode GPU
saver, the FPS overlay and exact-text OCR. On a Mac Jarvis reads images with the vision model
instead, and the rest simply stays out of the way.

## Install

### First, get the code

The repository is private, so you need an invite to the **ArenaCreative** organization on GitHub,
and you need to accept it (check your email, or <https://github.com/ArenaCreative>).

1. Install **[Git](https://git-scm.com/downloads)** and the **[GitHub CLI](https://cli.github.com)**.
2. Open a new terminal and run:

   ```bash
   gh auth login
   gh auth setup-git
   gh repo clone ArenaCreative/Jarvis
   cd Jarvis
   ```

### The easy way: with Claude Code

1. Install [Claude Code](https://claude.com/claude-code) and open this folder in it.
2. Type `/setup-jarvis`. (If that command is not listed, say: "Follow SETUP-WITH-CLAUDE-CODE.md".)

Claude Code checks your computer, installs what is missing, starts Jarvis, and helps with
each account. It never needs your passwords or keys in the chat: you paste those into the
Jarvis window yourself.

### By hand

1. Install **Node.js 22.18 or newer** from <https://nodejs.org>.
2. Install **[Ollama](https://ollama.com/download)** and open it once.
3. Install **[VoiceBox](https://github.com/jamiepine/voicebox/releases)**, open it once and add a voice.
4. Install the AI brain (OpenJarvis) into a Python 3.13 environment:

   ```bash
   # Windows
   py -3.13 -m venv %USERPROFILE%\OpenJarvis\.venv
   %USERPROFILE%\OpenJarvis\.venv\Scripts\python -m pip install -r requirements.txt
   # macOS
   python3.13 -m venv ~/OpenJarvis/.venv
   ~/OpenJarvis/.venv/bin/python -m pip install -r requirements.txt
   ```

   It needs a Rust toolchain to build one piece. If pip complains, install Rust from <https://rustup.rs> and retry.
5. Install Jarvis and start it:

   ```bash
   cd jarvis-desktop
   npm install
   npm start
   ```

The first time, the setup wizard opens. Everything else (models, accounts) happens inside it.

## Your accounts, your keys

Nothing in this project contains anyone's keys. For Google, Spotify, Outlook, Dropbox and the
rest you create a free developer app under **your own** account and paste its ID into
**Settings, Connections**. Each card has the exact steps and a button that hands the walkthrough
to Claude Code.

- **Recommended:** Google (Gmail read-only, Calendar, Tasks) and Spotify.
- **Optional:** Outlook / Microsoft 365, Telegram (use Jarvis from your phone), Dropbox
  (read-only), Clockify, monday.com, and Neo4j (a knowledge graph; Jarvis works fine without it).

Keys are stored encrypted with your operating system's secure storage (Windows, or the macOS
Keychain). They live in a private folder in your home directory (`~/.jarvis-data`), never in
the project, and the project is set up so they can't be committed by accident.

## Safety design

Every write to an account or to memory shows an approval card first. Gmail, Outlook and
Dropbox are read-only. Web tools are blocked after private data in the same request. Jarvis
never sends email by itself.

## Updating

```bash
git pull
cd jarvis-desktop && npm install
```

Your profile, memory and keys are in `~/.jarvis-data`, so updates never touch them.

## Troubleshooting

- **"Ollama is not running"** in setup: open the Ollama app, then press Re-check.
- **Jarvis can't speak:** open VoiceBox, make sure it has a voice, then pick it in Settings, Profile.
- **Google sign-in says the app is unverified:** add your own Google address as a test user on the consent screen. While in testing mode, sign-ins expire after 7 days.
- **Port 8765, 8766, 8767 or 8768 is busy:** those are the local sign-in ports; close whatever uses them and retry.
- **The brain does not start (red in setup):** confirm the OpenJarvis environment from step 4 exists, or run `/setup-jarvis`.
- Run the tests with `cd jarvis-desktop && node --import ./test/setup.mjs --test test/*.test.*`.

## More

- [How the inbox command-line tool works](docs/inbox-cli.md)
- [Architecture](docs/ARCHITECTURE.md)
