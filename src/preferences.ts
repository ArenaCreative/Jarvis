import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureStateDir, STATE_DIR } from "./config.ts";

// What the person has taught the brief. Lives next to the OAuth token in
// .jarvis/ (gitignored) and is applied on every triage run.

export const PREFERENCES_PATH = join(STATE_DIR, "preferences.json");

/** "ignore" hides a sender; a priority always shows their mail at that level. */
export type SenderRule = "ignore" | "now" | "soon" | "later";

export type Preferences = {
  version: 1;
  senders: Record<string, SenderRule>;
  ignoredEmails: string[];
};

/** One change. `value: null` / `ignored: false` remove the rule. */
export type PreferenceOp =
  | { kind: "sender"; email: string; value: SenderRule | null }
  | { kind: "email"; id: string; ignored: boolean };

const SENDER_RULES: SenderRule[] = ["ignore", "now", "soon", "later"];
const MAX_IGNORED_EMAILS = 5000;

export function emptyPreferences(): Preferences {
  return { version: 1, senders: {}, ignoredEmails: [] };
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Validates untrusted input (from the CLI or a file) into an op, or throws. */
export function parseOp(raw: unknown): PreferenceOp {
  const op = (raw ?? {}) as Record<string, unknown>;
  if (op.kind === "sender") {
    const email = typeof op.email === "string" ? normalizeEmail(op.email) : "";
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error("Invalid sender email.");
    const value = op.value === null ? null : (op.value as SenderRule);
    if (value !== null && !SENDER_RULES.includes(value)) throw new Error("Invalid sender rule.");
    return { kind: "sender", email, value };
  }
  if (op.kind === "email") {
    const id = typeof op.id === "string" ? op.id.trim() : "";
    if (!/^[\w-]{1,128}$/.test(id)) throw new Error("Invalid email id.");
    return { kind: "email", id, ignored: op.ignored === true };
  }
  throw new Error('Preference op must have kind "sender" or "email".');
}

/** Applies an op without mutating; returns the new state and the op that undoes it. */
export function applyOp(prefs: Preferences, op: PreferenceOp): { prefs: Preferences; undo: PreferenceOp } {
  if (op.kind === "sender") {
    const previous = prefs.senders[op.email] ?? null;
    const { [op.email]: _removed, ...rest } = prefs.senders;
    const senders = op.value === null ? rest : { ...rest, [op.email]: op.value };
    return { prefs: { ...prefs, senders }, undo: { kind: "sender", email: op.email, value: previous } };
  }
  const wasIgnored = prefs.ignoredEmails.includes(op.id);
  const others = prefs.ignoredEmails.filter((id) => id !== op.id);
  const ignoredEmails = op.ignored ? [...others, op.id].slice(-MAX_IGNORED_EMAILS) : others;
  return { prefs: { ...prefs, ignoredEmails }, undo: { kind: "email", id: op.id, ignored: wasIgnored } };
}

export function loadPreferences(path = PREFERENCES_PATH): Preferences {
  if (!existsSync(path)) return emptyPreferences();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Preferences>;
    const senders: Record<string, SenderRule> = {};
    for (const [email, rule] of Object.entries(raw.senders ?? {})) {
      if (SENDER_RULES.includes(rule)) senders[normalizeEmail(email)] = rule;
    }
    const ignoredEmails = Array.isArray(raw.ignoredEmails)
      ? raw.ignoredEmails.filter((id): id is string => typeof id === "string")
      : [];
    return { version: 1, senders, ignoredEmails };
  } catch {
    throw new Error(`Could not read ${path}. Fix or delete it to start over.`);
  }
}

export function savePreferences(prefs: Preferences, path = PREFERENCES_PATH): void {
  ensureStateDir();
  // Write-then-rename so a crash mid-write never leaves a half file.
  const temp = `${path}.tmp`;
  writeFileSync(temp, `${JSON.stringify(prefs, null, 2)}\n`, "utf8");
  renameSync(temp, path);
}

/** Loads, applies and saves one op. @returns the op that undoes it. */
export function updatePreferences(op: PreferenceOp): PreferenceOp {
  const { prefs, undo } = applyOp(loadPreferences(), op);
  savePreferences(prefs);
  return undo;
}

export function senderRule(prefs: Preferences, fromEmail: string): SenderRule | null {
  return prefs.senders[normalizeEmail(fromEmail)] ?? null;
}

export function isIgnored(prefs: Preferences, message: { id: string; fromEmail: string }): boolean {
  return prefs.ignoredEmails.includes(message.id) || senderRule(prefs, message.fromEmail) === "ignore";
}
