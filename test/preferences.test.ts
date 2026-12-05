import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { MailMessage } from "../src/gmail.ts";
import { applyOp, emptyPreferences, loadPreferences, parseOp, savePreferences, type Preferences } from "../src/preferences.ts";
import { triage } from "../src/triage.ts";

let nextId = 0;
function mail(fromEmail: string, subject: string, snippet = ""): MailMessage {
  nextId += 1;
  return {
    id: `p${nextId}`, threadId: `t${nextId}`, fromName: "Sender", fromEmail, subject,
    date: new Date().toISOString(), snippet, body: "", unread: true, important: false,
  };
}

const rulesOnly = (preferences: Preferences) => ({ useAi: false, preferences });

// --- ops and undo ---------------------------------------------------------

test("every op returns an undo that restores the previous state", () => {
  const start = applyOp(emptyPreferences(), { kind: "sender", email: "a@x.com", value: "soon" }).prefs;
  const ops = [
    parseOp({ kind: "sender", email: "a@x.com", value: "now" }), // overwrite
    parseOp({ kind: "sender", email: "b@x.com", value: "ignore" }), // new
    parseOp({ kind: "sender", email: "a@x.com", value: null }), // forget
    parseOp({ kind: "email", id: "abc123", ignored: true }),
  ];
  for (const op of ops) {
    const { prefs: changed, undo } = applyOp(start, op);
    assert.notDeepEqual(changed, start, JSON.stringify(op));
    assert.deepEqual(applyOp(changed, undo).prefs, start, JSON.stringify(op));
  }
});

test("applyOp does not mutate its input", () => {
  const prefs = emptyPreferences();
  applyOp(prefs, { kind: "sender", email: "a@x.com", value: "ignore" });
  applyOp(prefs, { kind: "email", id: "m1", ignored: true });
  assert.deepEqual(prefs, emptyPreferences());
});

test("sender emails are normalized", () => {
  assert.deepEqual(parseOp({ kind: "sender", email: "  Bills@Duke-Energy.com ", value: "now" }), {
    kind: "sender", email: "bills@duke-energy.com", value: "now",
  });
});

test("invalid ops are rejected", () => {
  assert.throws(() => parseOp({ kind: "sender", email: "not-an-email", value: "now" }));
  assert.throws(() => parseOp({ kind: "sender", email: "a@x.com", value: "urgent" }));
  assert.throws(() => parseOp({ kind: "email", id: "../../etc/passwd", ignored: true }));
  assert.throws(() => parseOp({ kind: "delete-everything" }));
});

test("preferences survive a save and load", () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-prefs-"));
  try {
    const path = join(dir, "preferences.json");
    const prefs = applyOp(emptyPreferences(), { kind: "sender", email: "a@x.com", value: "later" }).prefs;
    savePreferences(prefs, path);
    assert.deepEqual(loadPreferences(path), prefs);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- the brief honors them ---------------------------------------------------

test("ignored sender and ignored email are left out of the brief", async () => {
  const bill = mail("ebill@duke-energy.com", "Your Duke Energy bill is ready", "Amount due $90");
  const alert = mail("no-reply@accounts.google.com", "Security alert");
  let prefs = applyOp(emptyPreferences(), { kind: "sender", email: "ebill@duke-energy.com", value: "ignore" }).prefs;
  prefs = applyOp(prefs, { kind: "email", id: alert.id, ignored: true }).prefs;

  const briefing = await triage([bill, alert], rulesOnly(prefs));
  assert.equal(briefing.items.length, 0);
  assert.equal(briefing.scanned, 2);
});

test("a sender priority overrides the rules' priority", async () => {
  const bill = mail("ebill@duke-energy.com", "Your Duke Energy bill is ready");
  const prefs = applyOp(emptyPreferences(), { kind: "sender", email: "ebill@duke-energy.com", value: "later" }).prefs;
  const [item] = (await triage([bill], rulesOnly(prefs))).items;
  assert.equal(item?.priority, "later");
  assert.equal(item?.category, "bill");
});

test("mail from a sender marked Critical shows up even when the rules skip it", async () => {
  const note = mail("mom@example.com", "Photos from the weekend", "Here they are");
  assert.equal((await triage([note], rulesOnly(emptyPreferences()))).items.length, 0);

  const prefs = applyOp(emptyPreferences(), { kind: "sender", email: "mom@example.com", value: "now" }).prefs;
  const [item] = (await triage([note], rulesOnly(prefs))).items;
  assert.equal(item?.priority, "now");
  assert.equal(item?.emailId, note.id);
});
