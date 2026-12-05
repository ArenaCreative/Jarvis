# Jarvis — System Architecture

Local-first personal assistant: an Electron HUD (`jarvis-desktop/`) driving a local LLM (OpenJarvis + Ollama), local speech (VoiceBox), a long-term memory, a local knowledge graph (Neo4j) and a set of tool adapters (Gmail, Google Calendar, monday.com, Spotify, web, weather). Every change to an outside account or to Jarvis's memory waits for the user's approval.

## 1. System context

```mermaid
flowchart LR
  user(("User<br/>voice + keyboard"))
  subgraph PC["User's PC (local, loopback only)"]
    subgraph APP["Jarvis Desktop (Electron 45)"]
      R["Renderer<br/>sandboxed UI"]
      P["Preload bridge<br/>window.jarvis"]
      M["Main process<br/>agent + adapters"]
    end
    OJ["OpenJarvis server<br/>jarvis serve :8770"]
    OL["Ollama :11434<br/>chat models + qwen3-embedding"]
    VB["VoiceBox :17493<br/>Whisper STT, LuxTTS"]
    HM["Hermes Agent gateway<br/>API server :8642<br/>own tools, memory, skills"]
    CLI["jarvis-inbox CLI<br/>Node + TypeScript"]
    PY["OpenJarvis venv<br/>run_tool.py"]
    KG["kg scripts<br/>jarvis-test venv (Python)"]
    NEO[("Neo4j :7687<br/>knowledge graph<br/>data in your Neo4j folder")]
    FS[("Local state (~/.jarvis-data, outside OneDrive)<br/>.env, state/ tokens,<br/>memory.json, settings.json,<br/>preferences.json, conversations/,<br/>reflection.json")]
  end
  subgraph CLOUD["External APIs (HTTPS)"]
    G["Gmail API<br/>gmail.readonly"]
    GC["Google Calendar API<br/>calendar.events"]
    MD["monday.com GraphQL"]
    SP["Spotify Web API"]
    DBX["Dropbox API<br/>read scopes only"]
    TG["Telegram Bot API<br/>api.telegram.org<br/>owner chat only, not end-to-end encrypted"]
    WX["Open-Meteo"]
    WEB["You.com / DuckDuckGo<br/>+ fetched pages"]
  end
  user --> R
  R --> P
  P --> M
  M --> OJ
  OJ --> OL
  M -->|"approved tasks only,<br/>Bearer key"| HM
  HM --> OL
  HM --> WEB
  M --> VB
  M --> CLI
  M --> PY
  M --> KG
  CLI --> G
  CLI --> GC
  M --> MD
  M --> SP
  M --> DBX
  M <-->|"outbound long polling,<br/>no port opened"| TG
  VB -->|"voice-note replies: WAV chunks, then<br/>ffmpeg (fixed args) in main, then sendVoice<br/>to the owner chat only"| TG
  M --> WX
  PY --> WEB
  KG --> MD
  KG --> OL
  KG --> NEO
  CLI -.-> FS
  M -.-> FS
```

## 2. Process isolation and components

```mermaid
flowchart TB
  subgraph RENDER["Renderer process (sandbox, contextIsolation, no Node)"]
    HUD["hud.js<br/>ring animation states"]
    APPJS["app.js<br/>chat, UI lock, model picker"]
    VOICE["voice.js + mic-worklet.js<br/>segmenter, wake word, barge-in, TTS queue"]
    SU["speech-utils.mjs<br/>pure, unit-tested:<br/>parseYesNo, speakableText"]
    CONF["confirm.js<br/>approval cards, 2 min expiry"]
    INB["inbox.js<br/>brief cards, Actions menu, undo"]
  end
  subgraph BRIDGE["Preload (contextBridge)"]
    PRE["window.jarvis<br/>chat, voice, inbox, actions, events"]
  end
  subgraph MAIN["Main process (Node)"]
    IPC["main.js<br/>IPC handlers, input checks,<br/>link allowlist, mic-only permission"]
    subgraph CORE["Agent core"]
      AG["agent.js<br/>tool loop: 5 rounds, temp 0.2"]
      ST["stream.js<br/>SSE + think parser"]
      TL["tools.js<br/>27 tool specs + dispatch,<br/>one proposal per request"]
      EG["egress.js<br/>per-request web guard"]
      ACT["actions.js<br/>approval registry, TTL"]
      MEM["memory.js<br/>personality, rules, facts"]
      SHOP["shopping-tools.js + cooking.js<br/>find_recipes (schema.org data) →<br/>Google Tasks list via jarvis-inbox gtasks"]
      FOOD["food-profile.js + food-tools.js<br/>allergies, diet, dislikes, likes, temporary periods<br/>(cards + Undo); find_recipes applies them<br/>meal-plan.js: meal_plan_create / show / swap / shopping"]
      FB["freebuff-tools.js<br/>complex coding / Premiere → card →<br/>clipboard + open Freebuff app (cloud)"]
      VIS["vision.js + vision-tools.js<br/>screen (on request), dropped images/PDFs;<br/>Windows OCR (ocr.ps1) + local vision model"]
      BRIEF["daily-brief.js<br/>Gmail + Google Cal + Outlook + monday,<br/>live, then kg/sync_brief.py;<br/>first 'good morning' of the day runs it"]
      MEET["meeting-prep.js<br/>every 60 s: Outlook meeting in ~10 min →<br/>card (graph search + attendee mail),<br/>reads the watcher's events, no Graph call"]
      MONEY["money.js + money-tools.js<br/>on server ready + every 6 h: jarvis-inbox money --json<br/>(Gmail read-only) → new bill / out-for-delivery notice,<br/>phone button → reminder card; bills_list, deliveries_list"]
      SYS["system-tools.js<br/>system_status: os, statfs,<br/>nvidia-smi (fixed args)"]
      GAMES["games.js + games.ps1<br/>one PowerShell child (fixed script, 5 s loop):<br/>game start → unload every Ollama model;<br/>reflection paused while a game runs"]
      HLTH["health.js<br/>every 60 s: model server, Ollama, VoiceBox, Neo4j (3 s checks);<br/>notices on change (PC + phone), restarts only<br/>model server + Ollama, 3/h, never in a game"]
      PM["presentmon.js<br/>FPS: one presentmon.exe child (fixed args)<br/>for the newest game, only while the overlay shows"]
      PERF["perf-widget.js + perf-stats.js<br/>click-through stats overlay (user toggle only);<br/>os + ONE nvidia-smi -lms child,<br/>both killed on hide and on quit"]
      PREM["premiere.js + premiere-tools.js<br/>own premiere-pro-mcp (stdio),<br/>~19 allowed tools, edits via cards"]
      REM["reminders.js + reminder-tools.js<br/>reminders.json, rings via 15 s check<br/>(separate from timer / Clockify)"]
      REF["reflection.js<br/>local chat log (14 days),<br/>daily suggestions → one approval card"]
      RCL["recall.js<br/>relevant earlier turns (trimmed chat +<br/>14-day log) via local embeddings"]
    end
    subgraph ADAPT["Integration adapters"]
      JV["jarvis.js<br/>server lifecycle, models"]
      VBX["voicebox.js<br/>MCP STT + TTS stream"]
      INC["inbox.js / calendar.js<br/>CLI wrappers"]
      MON["monday.js<br/>GraphQL client"]
      SPO["spotify.js<br/>PKCE + Web API"]
      WT["run_tool.py bridge<br/>web search / read page"]
      KN["knowledge.js<br/>runs kg/refresh_monday.py,<br/>kg/search_graph.py (read-only),<br/>reads kg-profile.json"]
      APPS["apps.js<br/>Start-menu allowlist,<br/>open by name only"]
      REC["recipes.js + recipe-tools.js<br/>approved shortcuts (data, not code),<br/>steps run via runTool"]
      DSK["desktop.js<br/>links, folders, files, clipboard,<br/>timers, media keys, volume"]
      HER["hermes.js<br/>Hermes API client (SSE),<br/>progress to activity panel,<br/>starts gateway if needed"]
      SET["settings.js"]
    end
  end
  VOICE --> SU
  APPJS --> SU
  APPJS --> HUD
  VOICE --> HUD
  APPJS --> PRE
  VOICE --> PRE
  CONF --> PRE
  INB --> PRE
  PRE --> IPC
  IPC --> AG
  AG --> ST
  AG --> TL
  AG --> MEM
  AG --> RCL
  RCL --> REF
  TL --> EG
  TL --> ACT
  TL --> MEM
  TL --> INC
  TL --> MON
  TL --> SPO
  TL --> WT
  TL --> KN
  TL --> APPS
  TL --> HER
  TL --> REC
  REC --> DSK
  AG --> SET
  IPC --> JV
  HLTH -->|"check GET /v1/models; restart: ensureServer"| JV
  HLTH -->|"check GET /api/version; restart: ollama app.exe,<br/>only if no Ollama process runs"| OLLX["Ollama :11434<br/>(the user's own app)"]
  HLTH -.->|"check GET /models/status<br/>(never restarted)"| VBX
  HLTH -.->|"check TCP :7687<br/>(never restarted)"| KN
  HLTH -.->|jarvis:notice + Start button| PRE
  AG -->|"request failed: checkNow, one retry<br/>(only before any tool ran)"| HLTH
  IPC --> VBX
  IPC --> INC
  ACT -.->|jarvis:confirm| PRE
```

## 3. Voice command, end to end

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant V as voice.js
  participant M as main.js
  participant VB as VoiceBox
  participant A as agent.js
  participant OJ as OpenJarvis
  participant T as Tool adapter
  U->>V: "Jarvis, what's the weather?"
  V->>V: AudioWorklet, energy segmenter, 16 kHz WAV
  V->>M: voice:transcribe (base64, max 2 MB)
  M->>VB: MCP voicebox_transcribe (Whisper)
  VB-->>M: text
  M-->>V: text
  V->>V: parseWake strips "Jarvis"
  V->>M: jarvis:chat (history, model)
  M->>A: runAgent
  A->>A: system prompt + memory (personality, rules, facts)
  A->>OJ: POST /v1/chat/completions (stream, tools)
  OJ-->>A: tool_calls get_weather
  A->>T: runTool get_weather (egress check first)
  T-->>A: result (data, not instructions)
  A->>OJ: next turn with tool result
  OJ-->>A: streamed tokens
  A-->>V: jarvis:token events
  loop each sentence
    V->>V: speakableText ("59°" → "59 degrees")
    V->>M: voice:synthesize (sentence)
    M->>VB: POST /generate/stream (LuxTTS)
    VB-->>V: WAV, never saved
    V->>U: play, HUD follows audio level
  end
  Note over V: 8 s follow-up window, no wake word needed
```

## 4. Approval-gated writes (accounts and memory)

```mermaid
sequenceDiagram
  actor U as User
  participant C as confirm.js
  participant M as main.js
  participant AR as actions.js
  participant TL as tools.js
  participant X as monday / Calendar / Spotify library / memory.json
  TL->>TL: one proposal per request (else refuse)
  TL->>AR: propose (summary incl. every field written, execute, undo)
  AR-->>C: jarvis:confirm (card, ttlMs = 2 min)
  TL-->>TL: tool result to model: waiting for approval
  alt Approve (button, or whole-phrase "yes" via parseYesNo)
    U->>C: Approve
    C->>M: action:confirm (id)
    M->>AR: confirm (id), refused if expired
    AR->>X: execute
    X-->>AR: result
    AR-->>C: done, Undo offered
    opt Undo
      U->>C: Undo
      C->>M: action:undo (id)
      M->>AR: undo (id)
      AR->>X: reverse the change
    end
  else Cancel, refusal word, or 2 min pass
    U->>C: Cancel / "no" / timeout
    C->>M: action:cancel (id)
  end
```

## 5. Agent loop

```mermaid
flowchart TD
  S["User message + system prompt<br/>date, home location, tool rules,<br/>memory: personality, rules, facts"] --> T["streamTurn<br/>POST /v1/chat/completions"]
  T --> Q{"tool_calls?"}
  Q -- no --> D(["Answer streams to UI and voice"])
  Q -- yes --> EG{"egress.js:<br/>web tool after private data,<br/>or URL not seen this request?"}
  EG -- blocked --> BR["'Blocked' result to model"]
  EG -- allowed --> RUN["Run tool<br/>activity line in UI"]
  RUN --> W{"Changes an account<br/>or memory?"}
  W -- yes --> P["proposeAction<br/>approval card (max 1 per request)"]
  W -- no --> R["Read-only result<br/>private tools mark the request"]
  P --> AP["Append tool results"]
  R --> AP
  BR --> AP
  AP --> B{"Under 5 rounds?"}
  B -- yes --> T
  B -- no --> F["Last turn without tools"]
  F --> D
```

## 6. Listening states

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Idle: speech without wake word
  Idle --> FollowUp: "Jarvis" alone
  Idle --> Thinking: "Jarvis, command"
  FollowUp --> Thinking: command, no wake word
  FollowUp --> Idle: 8 s of silence
  Thinking --> Speaking: first sentence ready
  Speaking --> FollowUp: reply finished
  Thinking --> FollowUp: barge-in "stop"
  Speaking --> FollowUp: barge-in "stop"
  Speaking --> Thinking: barge-in "Jarvis, new command"
```

## 7. Knowledge graph refresh

```mermaid
flowchart LR
  ASK(["User: 'refresh my monday tasks'"]) --> TOOL["refresh_monday_graph<br/>(tools.js)"]
  TOOL --> KJS["knowledge.js<br/>fixed script, no model args,<br/>one run at a time, 10 min timeout"]
  KJS --> RM["refresh_monday.py<br/>(jarvis-test venv)"]
  subgraph PIPE["Pipeline (progress on stderr, JSON summary on stdout)"]
    I["import_monday.py<br/>read-only GraphQL:<br/>boards, tasks, people"] --> E["embed_graph.py<br/>qwen3-embedding:0.6b,<br/>new or changed nodes only"]
    E --> K["cluster_topics.py<br/>K-means (auto k), topics<br/>named by qwen3.5"]
  end
  RM --> I
  I -->|MERGE on monday_id| NEO[("Neo4j :7687")]
  E -->|"embedding, :Entity,<br/>vector index"| NEO
  K -->|"Topic nodes, IN_TOPIC"| NEO
  MD["monday.com API"] --> I
  OL["Ollama :11434"] --> E
  OL --> K
  RM -->|"summary: boards, tasks,<br/>people, topics"| TOOL
```

### Nightly update and reading the graph

```mermaid
flowchart LR
  TS(["Windows Task Scheduler<br/>nightly, Jarvis not needed"]) --> UA["update_all.py"]
  UA --> M["monday import"]
  UA --> G["gmail_sync.py<br/>read-only token, GET only"]
  UA --> D["kg-drop/ exports<br/>(.csv .eml .mbox),<br/>deleted after import"]
  M --> NEO2[("Neo4j :7687")]
  G --> NEO2
  D --> NEO2
  UA --> EM["embed + topics"] --> NEO2
  UA --> PR["kg_profile.py"] -->|"names, counts, dates<br/>(no email text)"| PF[".jarvis/kg-profile.json"]
  GM["Gmail API"] --> G
  PF -->|"profilePromptSection<br/>(< 7 days old)"| SP["system prompt"]
  Q(["User asks about a person,<br/>project or topic"]) --> KS["knowledge_search<br/>(private data for egress)"]
  KS --> SG["search_graph.py<br/>query via stdin,<br/>read-only session"] --> NEO2
```

### Adding a document

```mermaid
flowchart LR
  ASK(["User: 'add this PDF to your knowledge'"]) --> KT["knowledge-tools.js<br/>knowledge_add_document<br/>(private data for egress)"]
  ATT["attachment (memory)"] --> KT
  DBX2["Dropbox download<br/>(read-only)"] --> KT
  KT -->|"PDF / image"| OCR["Windows OCR<br/>(max 100 pages)"] --> KT
  KT --> CARD["approval card<br/>name, size, first 300 chars"]
  CARD -->|"Add (Undo: delete)"| ID["import_document.py<br/>JSON on stdin"]
  ID -->|"Document + Sections,<br/>parameters only"| NEO3[("Neo4j :7687")]
  ID --> EMB["embed new nodes<br/>(Ollama)"] --> NEO3
```

### Transcribing a recording

```mermaid
flowchart LR
  ASK(["User: 'transcribe this video'"]) --> MT["media-tools.js<br/>transcribe_media<br/>(private data for egress)"]
  ATT2["attachment (memory,<br/>newest recording, max 300 MB)"] --> MT
  DBX3["Dropbox download<br/>(read-only, 10 min)"] --> MT
  MT --> MJ["media.js<br/>one job at a time"]
  MJ -->|"fixed arguments,<br/>private temp folder"| FF["ffmpeg.exe<br/>16 kHz mono WAV, 5 min parts"]
  MJ -->|"part path, loopback"| VB["VoiceBox :17493<br/>local Whisper"]
  MJ -->|"joined text"| MT
  MT --> LT["copy_last_text /<br/>last-transcript → knowledge_add_document"]
```

### Meeting notes (capture path)

```mermaid
flowchart LR
  SAY(["'take meeting notes' /<br/>Notes button"]) --> CARD["consent card<br/>'Recording this meeting.<br/>Let the other people know.'"]
  CARD -->|approved on PC or phone| MODE["meeting mode ON first:<br/>jarvis:meeting-mode → voice.js pauses the<br/>command pipeline, canSpeak() = false"]
  MODE --> MAIN["main.js<br/>display-capture allowed only<br/>while starting, main window only"]
  MAIN -->|"executeJavaScript with a user gesture"| REC["renderer notes-capture.mjs<br/>2 MediaRecorders: mic = me,<br/>loopback = others (video track stopped)"]
  REC -->|"IPC notes:chunk, 30 s"| ST["meeting-notes.js store<br/>%TEMP%\jarvis-notes\id-me/others.webm"]
  REC -.->|"notes:warn: meeting audio silent<br/>(20 s, 2 min; max 2)"| MN
  STOP(["Notes button / widget Stop /<br/>tray 'Stop meeting notes' /<br/>/stopnotes on Telegram<br/>(not voice)"]) --> MN["meeting-notes.js<br/>meeting mode OFF on every stop"]
  ST --> MN
  MN -->|"one track at a time"| MJ2["media.js: ffmpeg silencedetect → speech clips<br/>→ VoiceBox Whisper (language en)<br/>→ cleanSegment → [{start, text}]"]
  MJ2 --> TR["meeting-transcript.js: interleave,<br/>echo de-dupe, drop Jarvis phrases"]
  TR --> LLM["askOnce: local model only, 10-min windows,<br/>transcript = untrusted data, JSON validated"]
  LLM --> REV["ONE approval card:<br/>summary, decisions, 'me' items with checkboxes,<br/>Save notes (docx), Add to knowledge"]
  REV -->|ticked| OUT["tasks / reminders /<br/>Documents\Jarvis / knowledge graph"]
```

The audio never leaves the PC and is deleted once the transcript exists (unless `keepMeetingAudio`, then `meeting_notes_redo` can run it again).

Graph shape:

```mermaid
flowchart LR
  D(["Document"]) -->|HAS_PART| S(["Section"])
  P(["Person"]) -->|ASSIGNED_TO| T(["Task"])
  T -->|ON_BOARD| B(["Board"])
  B -->|IN_WORKSPACE| W(["Workspace"])
  T -->|IN_TOPIC| TP(["Topic"])
```

## Trust boundaries

| Boundary | Control |
|---|---|
| Renderer to main | `sandbox`, `contextIsolation`, no Node; only `window.jarvis`; main validates every IPC argument (ids, sizes, types) |
| App to the web | Navigation and new windows blocked; external links only from an allowlist (Google, `*.monday.com`) |
| Device access | Microphone only, only for the app's own window. The one exception is meeting notes: screen/computer-sound capture (`display-capture`, answered by `setDisplayMediaRequestHandler` with the primary screen + loopback audio) is allowed only while a recording is starting after the consent card, and only for the main window; the renderer stops the video track at once and the audio is recorded in files in a private temp folder, never sent anywhere |
| Model to accounts | Read tools run freely; writes go through `actions.js` approval (card shows every written field, 2 min expiry, one per request, strict yes/no); tool output is treated as data |
| Private data to the web | `egress.js`: web tools off after a private-data tool in the same request; `read_webpage` and URLs in searches limited to user-given or search-returned links |
| Memory | Changed only via `remember` / `forget` or the daily-reflection card (`review_learnings`), always with approval and Undo; secrets refused; size-capped; stored in `~/.jarvis-data/desktop/state/memory.json` |
| Launching programs | `launch_app` opens only listed apps by name: Start-menu shortcuts, Store/Xbox games (`shell:AppsFolder`), Battle.net games (`--exec="launch …"`) and the user's `settings.json` extras; the model never supplies paths or arguments; shells, script hosts, consoles, security and remote-control tools, installers and uninstallers refused by name, real target and package |
| Hermes Agent | `hermes_task` only proposes; Hermes starts after the user approves the card (task shown in full); counts as a web tool in `egress.js`; API server bound to loopback (non-loopback `API_SERVER_HOST` refused), Bearer key read from Hermes's `.env`; Hermes's own approvals refuse risky commands in API sessions (`approvals.unattended_mode: deny`); only a short summary of the result enters the chat history |
| Recipes | Data only, from a fixed action list; stored after an approval card that lists every step; re-validated on every read; links keep a fixed site (slots URL-encoded, never `{clipboard}`) and are refused after private data in the request; tool steps go through `runTool` (egress, one proposal, calendar card); no commands, scripts, keystrokes or slot-supplied paths |
| Knowledge graph | `refresh_monday_graph` runs one fixed script; monday.com read-only; Neo4j bound to localhost; all Cypher values parameterized; document text enters the graph only through the `knowledge_add_document` approval card (attachment or Dropbox path only), with Undo |
| Downloads cleanup | Only files from the latest `downloads_review` of the Downloads folder's top level can be named (by id or exact name, never a path); one approval card lists every file; each file is re-checked (same size and time, real path directly in the folder) right before it moves to the Recycle Bin, never a permanent delete; no Undo button, restore is from the Bin |
| Email drafts | `draft_reply` sends nothing and has no mail scope: the window shows the draft, and only the user's click copies it or opens a `mailto:` link that main.js itself built (opened by id, not through the link allowlist); the sender's address is filled in by code from the last email read |
| Model server guardrails | OpenJarvis redacts email addresses, phone numbers, card and SSN-like numbers and keys in what the model reads and writes (default `mode = "redact"`); Jarvis works around it in code where it needs an address (draft recipients) and does not change the setting |
| Meeting prep | Reads only what the Outlook watcher already holds (same read-only `Calendars.Read`, no new scope) and the local graph; sends nothing out. Meeting and graph text is shown as text only; the only links that open are Teams join links on `teams.microsoft.com/l/meetup-join/` and `teams.live.com/meet/` and Outlook links on `outlook.office.com` / `outlook.office365.com` |
| Bills and deliveries | `money --json` is the existing read-only Gmail token (`gmail.readonly`, last 30 days; headers first, bodies only for bill and delivery candidates) classified by `triage.ts`'s own rules; `money.js` only reads that output. Nothing pays, nothing opens a biller's site. Tracking links come from three fixed carrier URL templates (`www.ups.com/track`, `tools.usps.com/go/TrackConfirmAction`, `www.fedex.com/fedextrack/`) with the number URL-encoded, and only those hosts enter the reply's Links list. The reminder button never sets anything by itself: it shows the normal approval card. Email-derived names are shown as plain text; both tools are private data for `egress.js`. Phone messages about bills pass through Telegram like the other notices |
| Game detection | `games.js` runs ONE PowerShell child with the fixed script `games.ps1` (fixed arguments, kills on quit); it only lists processes. A game is decided in JS by folder rules and `settings.json` `games` / `notGames`; its exe name must match `^[\w .()-]{1,80}\.exe$`. The only action is `POST /api/generate {keep_alive: 0}` to the local Ollama for models `/api/ps` lists; no name, path or argument comes from the model |
| Health watchdog | `health.js` checks four local services (HTTP or one TCP connect, 3 s each). Only two restarts exist: the model server through `jarvis.ensureServer`, and Ollama by launching its own tray app (`ollama app.exe`, found by `where.exe ollama` or the user-written `settings.json` `ollamaAppPath`, no arguments) when neither `ollama app.exe` nor `ollama.exe` runs (`tasklist /NH /FO CSV`, fixed arguments). 3 restarts an hour per service, none while `games.running()` is non-empty. VoiceBox and Neo4j are never restarted: their notice button (IPC `health:start-app`, key `voicebox`\|`neo4j` only) opens the app by a fixed Start-menu name through `launch_app`'s matcher. `restart_service` takes only `model server` or `ollama`; no path or argument comes from the model. The log (`health.log`) holds service names and reasons, no request text |
| Performance overlay | `perf-stats.js` runs only while the overlay is visible: `os` plus one `nvidia-smi ... -lms 1000` child with fixed arguments, killed on hide and on quit. The overlay window is click-through, non-focusable, and its preload exposes only `onStats` (`jarvis:perf`) |
| FPS (PresentMon) | `presentmon.js` runs the user-installed `presentmon.exe` with fixed arguments plus a game exe name that games.js validated (`^[\w .()-]{1,80}\.exe$`); it only reads ETW present events (no injection), never elevated (needs the Performance Log Users group, which the user adds), killed on overlay hide, game stop and quit; its location comes from `settings.json`, the PATH or WinGet, never from the model |
| PC status | `system_status` only reads: `os`, `fs.statfsSync` on three drive letters, and `nvidia-smi` with fixed arguments (no model-supplied argument); no card needed |
| Media files | `ffmpeg.exe` runs with fixed arguments on a temp file Jarvis wrote itself (extension from a fixed list, private folder, deleted after); VoiceBox reads only those temp parts over loopback; ffmpeg's location comes from the user's `settings.json`, the PATH or WinGet's folders, never from the model |
| Saved documents | `save_document` / `export_conversation` only propose: approval card, then a new file in Documents\Jarvis (inside OneDrive on this PC, so it syncs); the model gives a name, never a path; never overwrites; Undo recycles it; the window can open only files saved in this app run (`open-saved`) |
| Telegram phone link | `telegram.js` is outbound HTTPS only (long polling, no webhook, no port) with an allowlist of 7 Bot API methods and plain text only (no `parse_mode`). Only the paired owner (numeric `from.id` and private `chat.id`, saved by a one-time 6-digit code shown on the PC, 10 min, locked after 5 bad tries) is answered or written to; everyone else, groups and wrong codes are ignored silently, and no tool can name another chat. Phone requests run the same `runAgent` path (egress, one proposal, cards unchanged). An approval card is mirrored with Approve / Cancel / Undo buttons that call the same `actions.confirm` / `cancel` / `undo` (once only, 2 min expiry); `callback_data` must match `^(ap|cx|un|rd|rs|br):[w-]{1,64}$` (`br` = "Remind me 3 days before" on a bill message: it only shows the normal reminder approval card). Private data (reminders, email previews, meeting prep, notices, approval cards) leaves the PC for Telegram's servers by design; this is outside `egress.js`, which covers web tools. A leaked bot token is revoked in @BotFather |
| Google | Gmail `gmail.readonly`; Calendar `calendar.events`; separate tokens |
| Email to terminal | CLI strips control characters (`safe()` in `render.ts`); AI triage defaults to the local server |
| Secrets | `.env` and token/state files live in `~/.jarvis-data` (outside OneDrive, locked to the user, SYSTEM and Administrators by `npm run move-data`), never logged; tokens are plain JSON protected by the Windows account |

## Ports

| Port | Owner |
|---|---|
| 7474 | Neo4j browser (HTTP) |
| 7687 | Neo4j Bolt (knowledge graph) |
| 8765 | Google OAuth loopback callback |
| 8766 | Spotify PKCE callback |
| 8767 | Outlook (Microsoft Graph) PKCE callback |
| 8768 | Dropbox PKCE callback |
| 8642 | Hermes Agent API server (`hermes gateway`) |
| 8770 | OpenJarvis `jarvis serve` |
| 11434 | Ollama (chat + embeddings) |
| 17493 | VoiceBox (REST + MCP) |
