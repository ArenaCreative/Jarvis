# Jarvis inbox tool (command line)

A local agent that reads your Gmail (read-only) and tells you what actually needs
action: bills to pay, deadlines, things people are waiting on you for, security
alerts and deliveries. Everything else is summarised as noise and ignored.

```
  ◈ JARVIS · inbox intelligence
  Saturday, November 21, 2026 · 24 emails scanned · newer_than:3d in:inbox

  3 things need you

  ────────────────────────────────────────────────────────────────
  NOW (2)

   1. BILL  ·  $84.20  ·  in 3d (Nov 24)
      Your AT&T wireless bill is ready
      AT&T <billing@att.com> · just now
      Bill for $84.20 due in 3 day(s).
      → Pay it before the due date, and double-check autopay is on.
      https://mail.google.com/mail/u/0/#inbox/...
```

## How it works

1. `auth` — one-time Google sign-in with the **`gmail.readonly`** scope. Jarvis can
   read mail; it can never send, delete, label or modify anything. The refresh token
   is stored in `.jarvis/token.json` on your machine only.
2. `brief` — searches your inbox for a time window, reads each message, and triages it.
3. Triage runs two ways:
   - **Built-in rules** (always on, no API key): recognises bills with amounts and due
     dates, payment failures, deadlines, reply requests, meeting confirmations,
     sign-in alerts and deliveries. Marketing, newsletters and receipts are dropped.
   - **AI judgement** (optional, much sharper): any OpenAI-compatible endpoint, e.g.
     the Freebuff API. It resolves things like "by Friday" into real dates and judges
     whether a mail actually needs you. The rules still run and backfill anything the
     model misses, so a bill is never silently lost.

## Setup

### 1. Gmail access (one time, ~5 minutes)

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create a project
   (or pick an existing one).
2. **APIs & Services → Library →** enable **Gmail API**.
3. **APIs & Services → OAuth consent screen** → External → fill in the app name and
   your email → add yourself under **Test users**.
4. **APIs & Services → Credentials → Create credentials → OAuth client ID** →
   application type **Desktop app**.
5. Copy the client ID and client secret into `.env`:

```bash
cp .env.example .env
```

```dotenv
GOOGLE_CLIENT_ID=xxxx.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=xxxx
```

### 2. Connect

```bash
npm install
npm run auth
```

A browser opens; approve the read-only Gmail scope. The refresh token lands in
`.jarvis/token.json` (gitignored).

### 3. First briefing

```bash
npm run jarvis
```

No Gmail set up yet? See it working on bundled sample emails:

```bash
npm run jarvis -- --demo
```

## Optional: smarter triage

Add an AI key to `.env`. The Freebuff API is OpenAI-compatible; create a key at
<https://freebuff.com/account/api>, then:

```dotenv
OPENAI_API_KEY=your-key
# JARVIS_AI_BASE_URL=https://freebuff.com/api/v1/paid
# JARVIS_AI_MODEL=deepseek-v4-flash
```

Any other OpenAI-compatible provider works by changing `JARVIS_AI_BASE_URL` and
`JARVIS_AI_MODEL`. Without a key, the rules-only mode still catches bills, deadlines
and reply requests.

## Commands and flags

| Command | What it does |
| --- | --- |
| `npm run jarvis` | Briefing on the last 3 days of inbox |
| `npm run jarvis -- --days=7` | Wider window |
| `npm run jarvis -- --unread` | Only unread mail |
| `npm run jarvis -- --query="from:chase OR from:att"` | Your own Gmail search |
| `npm run jarvis -- --json` | Machine-readable output (for scripts) |
| `npm run jarvis -- --no-ai` | Rules only, even if a key is set |
| `npm run jarvis -- status` | Connection and configuration state |
| `npm run jarvis -- auth` | (Re)connect Gmail |
| `npm run jarvis -- --demo` | Sample inbox, no setup |

## Run it every morning

Windows Task Scheduler:

```bat
schtasks /create /tn "Jarvis morning brief" /sc daily /st 07:30 ^
  /tr "cmd /c cd /d <path to Jarvis> && npm run jarvis >> jarvis.log 2>&1"
```

macOS/Linux cron:

```cron
30 7 * * * cd ~/jarvis-inbox && /usr/bin/env node src/index.ts >> jarvis.log 2>&1
```

## Privacy

- Read-only scope; nothing is ever sent, deleted or modified.
- Mail content is only sent to the model endpoint **if** you configure an AI key.
  With `--no-ai` (or no key), nothing leaves your machine except Gmail API calls.
- Google access can be revoked any time at <https://myaccount.google.com/permissions>;
  then delete `.jarvis/token.json`.

## Troubleshooting

- **`Gmail is not connected yet`** — run `npm run auth`.
- **`redirect_uri_mismatch` / invalid client** — the OAuth client must be type
  **Desktop app**, and the Gmail API must be enabled on that project.
- **`Port 8765 is busy`** — set `JARVIS_OAUTH_PORT` in `.env` to another port.
- **Sign-in blocked ("app not verified")** — add your Google account under
  **Test users** on the consent screen.
- **AI triage failed** — the briefing still renders from the rules; the error is shown
  under the list. Check the key, model name and base URL.
