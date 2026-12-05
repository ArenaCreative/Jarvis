import {
  buildEvent, calendarConnected, connectCalendar, createEvent, deleteEvent, describeEvent, listEvents, localTimeZone,
  type EventInput,
} from "./calendar.ts";
import { config, googleConfigured } from "./config.ts";
import {
  buildShoppingList, connectTasks, createShoppingList, deleteList, tasksConnected, type ShoppingInput,
} from "./google-tasks.ts";
import { demoMessages } from "./demo.ts";
import { fetchFull, fetchInbox, fetchMetadata, readToken, runAuthFlow } from "./gmail.ts";
import { MONEY_MAX, MONEY_QUERY, buildMoney, isMoneyCandidate } from "./money.ts";
import { loadPreferences, parseOp, updatePreferences } from "./preferences.ts";
import { itemToJson, renderBriefing } from "./render.ts";
import { triage } from "./triage.ts";

type Parsed = {
  command: string;
  days: number;
  max: number;
  json: boolean;
  unread: boolean;
  query: string | null;
  demo: boolean;
  noAi: boolean;
  op: string | null;
  sub: string | null; // calendar sub-command
  daysGiven: boolean;
  from: string | null;
  id: string | null;
};

const HELP = `
  ◈ JARVIS — tells you what in your inbox actually needs you

  Usage
    npm run jarvis                 Brief me on the last ${config.defaults.days} days of inbox
    npm run jarvis -- --days=7     Look further back
    npm run jarvis -- auth         One-time Gmail sign-in
    npm run jarvis -- status       Show connection state
    npm run jarvis -- --demo       See a briefing on sample emails (no setup)

  Options
    --days=N        Days of email to scan (default ${config.defaults.days})
    --max=N         Max emails to read (default ${config.defaults.max})
    --unread        Only unread email
    --query="..."   Your own Gmail search query, e.g. "from:chase OR from:att"
    --no-ai         Skip the model, use the built-in rules only
    --json          Machine-readable output
    --demo          Use bundled sample emails instead of Gmail

  Teaching the brief (saved in .jarvis/preferences.json)
    npm run jarvis -- prefs                       Show what it has learned
    npm run jarvis -- prefs --op='{"kind":"sender","email":"a@b.com","value":"ignore"}'
        value: ignore | now | soon | later | null (forget)
    npm run jarvis -- prefs --op='{"kind":"email","id":"<emailId>","ignored":true}'
    Every change prints the op that undoes it.

  Bills and deliveries (read-only, last 30 days)
    npm run jarvis -- money --json                 { bills: [...], deliveries: [...] }

  Google Calendar (separate sign-in, events only)
    npm run jarvis -- calendar-auth                One-time Calendar sign-in
    npm run jarvis -- calendar status --json       Connection state
    npm run jarvis -- calendar list [--from=YYYY-MM-DD] [--days=N] --json
    npm run jarvis -- calendar preview --op='{"summary":"Dentist","start":"2026-11-24T15:00"}'
    npm run jarvis -- calendar add --op='{"summary":"Dentist","start":"2026-11-24T15:00","durationMinutes":60}'
    npm run jarvis -- calendar delete --id=<eventId>

  Google Tasks: shopping lists (separate sign-in, Tasks only)
    npm run jarvis -- gtasks-auth                  One-time Google Tasks sign-in
    npm run jarvis -- gtasks status --json         Connection state
    npm run jarvis -- gtasks preview --op='{"title":"Groceries","items":["Milk","Eggs"]}'
    npm run jarvis -- gtasks create --op='{"title":"Groceries","items":["Milk"],"recipeUrl":"https://…","recipeTitle":"…"}'
    npm run jarvis -- gtasks delete-list --id=<listId>
`;

/** Google Tasks sub-commands (shopping lists). All output JSON for the desktop app. */
async function runGtasks(parsed: Parsed): Promise<void> {
  const readOp = (): ShoppingInput => {
    if (!parsed.op) fail("--op is required.");
    try {
      return JSON.parse(parsed.op) as ShoppingInput;
    } catch {
      fail("--op must be JSON.");
    }
  };
  switch (parsed.sub) {
    case "status":
      console.log(JSON.stringify({ googleConfigured: googleConfigured(), connected: tasksConnected() }));
      return;
    case "preview":
      // Validates and tidies without touching Google, for the confirm card.
      console.log(JSON.stringify({ list: buildShoppingList(readOp()) }));
      return;
    case "create":
      console.log(JSON.stringify(await createShoppingList(readOp())));
      return;
    case "delete-list":
      if (!parsed.id) fail("--id is required.");
      await deleteList(parsed.id);
      console.log(JSON.stringify({ ok: true }));
      return;
    default:
      fail(`Unknown gtasks command "${parsed.sub ?? ""}". Run: npm run jarvis -- --help`);
  }
}

/** Calendar sub-commands. All output JSON for the desktop app. */
async function runCalendar(parsed: Parsed): Promise<void> {
  const readOp = (): EventInput => {
    if (!parsed.op) fail("--op is required.");
    try {
      return JSON.parse(parsed.op) as EventInput;
    } catch {
      fail("--op must be JSON.");
    }
  };
  switch (parsed.sub) {
    case "status":
      console.log(JSON.stringify({ googleConfigured: googleConfigured(), connected: calendarConnected() }));
      return;
    case "list": {
      const events = await listEvents(parsed.from, parsed.daysGiven ? parsed.days : 1);
      console.log(JSON.stringify({ timeZone: localTimeZone(), events }, null, 2));
      return;
    }
    case "preview": {
      // Validates and normalizes without touching Google, for the confirm card.
      const event = buildEvent(readOp(), localTimeZone());
      console.log(JSON.stringify({ event, when: describeEvent(event) }));
      return;
    }
    case "add": {
      const input = readOp();
      const when = describeEvent(buildEvent(input, localTimeZone()));
      console.log(JSON.stringify({ event: await createEvent(input), when }));
      return;
    }
    case "delete":
      if (!parsed.id) fail("--id is required.");
      await deleteEvent(parsed.id);
      console.log(JSON.stringify({ ok: true }));
      return;
    default:
      fail(`Unknown calendar command "${parsed.sub ?? ""}". Run: npm run jarvis -- --help`);
  }
}

function fail(message: string): never {
  console.error(`\n  ${message}\n`);
  process.exit(1);
}

function parseArgs(argv: string[]): Parsed {
  const parsed: Parsed = {
    command: "brief",
    days: config.defaults.days,
    max: config.defaults.max,
    json: false,
    unread: false,
    query: null,
    demo: false,
    noAi: false,
    op: null,
    sub: null,
    daysGiven: false,
    from: null,
    id: null,
  };
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const [rawKey, inlineValue] = arg.slice(2).split("=", 2);
    const key = rawKey ?? "";
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        i += 1;
        return next;
      }
      return "";
    };

    switch (key) {
      case "days":
        parsed.days = Math.max(1, Number(takeValue()) || parsed.days);
        parsed.daysGiven = true;
        break;
      case "from":
        parsed.from = takeValue() || null;
        break;
      case "id":
        parsed.id = takeValue() || null;
        break;
      case "max":
        parsed.max = Math.max(1, Math.min(200, Number(takeValue()) || parsed.max));
        break;
      case "query":
        parsed.query = takeValue() || null;
        break;
      case "unread":
        parsed.unread = true;
        break;
      case "json":
        parsed.json = true;
        break;
      case "demo":
        parsed.demo = true;
        break;
      case "no-ai":
        parsed.noAi = true;
        break;
      case "op":
        parsed.op = takeValue() || null;
        break;
      case "help":
        positional.push("help");
        break;
      default:
        fail(`Unknown option --${key}. Run: npm run jarvis -- --help`);
    }
  }

  if (positional[0]) parsed.command = positional[0];
  if (positional[1]) parsed.sub = positional[1];
  return parsed;
}

function buildQuery(parsed: Parsed): string {
  if (parsed.query) return parsed.query;
  const parts = [`newer_than:${parsed.days}d`, "in:inbox", "-category:promotions", "-category:social", "-category:forums"];
  if (parsed.unread) parts.push("is:unread");
  return parts.join(" ");
}

async function showStatus(json: boolean): Promise<void> {
  const token = readToken();
  if (json) {
    console.log(JSON.stringify({ googleConfigured: googleConfigured(), connected: Boolean(token) }));
    return;
  }
  const lines = [
    "",
    `  ${"Gmail credentials (client id/secret)".padEnd(36)} ${googleConfigured() ? "set" : "missing — see .env.example"}`,
    `  ${"Gmail sign-in".padEnd(36)} ${token ? `connected, token valid ${new Date(token.expires_at).toLocaleString()}` : "not connected — run: npm run auth"}`,
    `  ${"Access scope".padEnd(36)} read-only (gmail.readonly)`,
    `  ${"AI triage".padEnd(36)} ${config.ai.key ? `${config.ai.model} via ${config.ai.baseUrl}` : "off — add OPENAI_API_KEY to .env (rules still work)"}`,
    `  ${"Default window".padEnd(36)} last ${config.defaults.days} days, max ${config.defaults.max} emails`,
    "",
  ];
  console.log(lines.join("\n"));
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));

  if (parsed.command === "help") {
    console.log(HELP);
    return;
  }

  if (parsed.command === "auth") {
    const account = await runAuthFlow();
    console.log(`\n  Connected ${account}. Read-only access. Try:  npm run jarvis\n`);
    return;
  }

  if (parsed.command === "status") {
    await showStatus(parsed.json);
    return;
  }

  if (parsed.command === "calendar-auth") {
    await connectCalendar();
    console.log("\n  Connected Google Calendar (events only). Try:  npm run jarvis -- calendar list --json\n");
    return;
  }

  if (parsed.command === "calendar") {
    await runCalendar(parsed);
    return;
  }

  if (parsed.command === "gtasks-auth") {
    await connectTasks();
    console.log("\n  Connected Google Tasks (Tasks only). Try:  npm run jarvis -- gtasks status --json\n");
    return;
  }

  if (parsed.command === "gtasks") {
    await runGtasks(parsed);
    return;
  }

  if (parsed.command === "money") {
    if (!readToken()) fail("Gmail is not connected yet.\n  Run:  npm run auth");
    // Headers first; only the bill and delivery candidates get their bodies fetched.
    const candidates = (await fetchMetadata(MONEY_QUERY, MONEY_MAX)).filter(isMoneyCandidate);
    const full = candidates.length ? await fetchFull(candidates.map((m) => m.id)) : [];
    console.log(JSON.stringify({ generatedAt: new Date().toISOString(), ...buildMoney(full) }, null, 2));
    return;
  }

  if (parsed.command === "prefs") {
    if (!parsed.op) {
      console.log(JSON.stringify(loadPreferences(), null, 2));
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(parsed.op);
    } catch {
      fail("--op must be JSON.");
    }
    const undo = updatePreferences(parseOp(raw));
    console.log(JSON.stringify({ ok: true, undo }));
    return;
  }

  if (parsed.command !== "brief") {
    fail(`Unknown command "${parsed.command}". Run: npm run jarvis -- --help`);
  }

  const query = parsed.demo ? "demo inbox" : buildQuery(parsed);
  let messages;

  if (parsed.demo) {
    messages = demoMessages();
  } else {
    if (!readToken()) {
      fail("Gmail is not connected yet.\n  Run:  npm run auth\n  Or see the briefing on sample emails first:  npm run jarvis -- --demo");
    }
    if (!parsed.json) {
      process.stdout.write(`\n  ${`Reading mail · ${query}`}\n`);
    }
    messages = await fetchInbox({
      query,
      max: parsed.max,
      onProgress: (done, total) => {
        if (parsed.json || !process.stdout.isTTY) return;
        process.stdout.write(`\r  Reading mail · ${done}/${total} messages${" ".repeat(12)}`);
      },
    });
    if (!parsed.json) process.stdout.write("\r" + " ".repeat(70) + "\r");
  }

  if (messages.length === 0) {
    if (parsed.json) {
      console.log(JSON.stringify({ generatedAt: new Date().toISOString(), query, scanned: 0, mode: "rules", items: [] }, null, 2));
    } else {
      console.log(`\n  Nothing new in the inbox for "${query}". You're all clear.\n`);
    }
    return;
  }

  if (!parsed.json) {
    process.stdout.write(`  Thinking${parsed.noAi || !config.ai.key ? "" : ` · ${config.ai.model}`}\n`);
  }

  const briefing = await triage(messages, {
    useAi: !parsed.noAi,
    preferences: loadPreferences(),
    onNote: (note) => console.error(`  ${note}`),
  });

  if (parsed.json) {
    console.log(
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          query,
          scanned: briefing.scanned,
          mode: briefing.mode,
          headline: briefing.headline,
          note: briefing.note ?? null,
          items: briefing.items.map(itemToJson),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (!parsed.demo) {
    process.stdout.write("\r" + " ".repeat(70) + "\r");
  }
  console.log(renderBriefing(briefing, { query }));
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`\n  ${message}\n`);
  process.exit(1);
});
