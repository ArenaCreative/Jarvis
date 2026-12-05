import { config } from "./config.ts";
import type { MailMessage } from "./gmail.ts";
import { emptyPreferences, isIgnored, senderRule, type Preferences } from "./preferences.ts";

export type Priority = "now" | "soon" | "later" | "fyi";
export type Category = "bill" | "deadline" | "reply" | "meeting" | "security" | "delivery" | "other";

export type ActionItem = {
  emailId: string;
  priority: Priority;
  category: Category;
  title: string;
  why: string;
  dueDate: string | null;
  amount: string | null;
  action: string;
  source: "ai" | "rules";
  message: MailMessage;
};

export type Briefing = {
  headline: string;
  items: ActionItem[];
  scanned: number;
  mode: "ai" | "rules";
  note?: string;
};

const PRIORITY_ORDER: Record<Priority, number> = { now: 0, soon: 1, later: 2, fyi: 3 };
const CATEGORIES: Category[] = ["bill", "deadline", "reply", "meeting", "security", "delivery", "other"];

// ---------------------------------------------------------------------------
// Rule-based triage. Always available, no API key, no network beyond Gmail.
// ---------------------------------------------------------------------------

// Classification looks at the subject and snippet only. Bodies carry footers
// ("pay your bill online", "fraud protection", "unsubscribe") that made
// marketing look like bills and security alerts. The body is still used for
// details: amount and due date.

// Utilities and card issuers whose statements must never be missed. Matched
// on the sender's domain (or any subdomain of it).
const KNOWN_BILLERS = [
  "duke-energy.com", // electric
  "raleighnc.gov", // water
  "enbridgegas.com", "dominionenergy.com", "psncenergy.com", // gas
  "americanexpress.com", "aexp.com", "capitalone.com", "chase.com", "citi.com", "discover.com",
  "bankofamerica.com", "wellsfargo.com", "synchrony.com", "synchronybank.com", "barclaycardus.com", "usbank.com",
];

export const BILL = /(statement (is )?(now )?(ready|available)|new statement|monthly statement|your (\w+ )?statement\b|e-?bill\b|paperless bill|bill (is )?(now )?(ready|available|due)|your (\w+ ){0,2}bill\b|\b(electric|water|gas|utility|power) bill\b|amount due|payment (is )?due|payment reminder|minimum payment|balance due|past due|auto-?pay|scheduled payment|invoice|overdue|final notice|disconnect(ion)?|shut-?off notice|service interruption|pay your premium|premium (is )?due)/i;
export const BILL_STRONG = /(amount due|payment (is )?due|minimum payment|balance due|past due|statement (is )?(now )?(ready|available)|bill (is )?(now )?(ready|available))/i;
// Money actually owed: what a bulk sender must say before it counts as a bill.
const MONEY_OWED = /(amount due|payment (is )?due|minimum payment|balance due|past due|overdue|pay your premium|premium (is )?due)/i;
// Service at risk or already late: always "now".
const BILL_URGENT = /(disconnect|shut-?off|service interruption|past due|overdue|final (notice|reminder)|late fee|collections?)/i;
// Confirmations of money already paid are not bills.
export const PAID_RECEIPT = /(payment (was |has been )?(received|posted|processed|confirmation)|thank(s| you) for your payment|we('ve| have) received your payment|your receipt)/i;
// Autopay wording (also part of BILL): the bill is handled, nothing to pay by hand.
export const AUTOPAY = /(auto-?pay|scheduled payment)/i;
export const STRONG_AMOUNT = /(?:[$£€]\s?\d[\d,]*(?:\.\d{2})?|\b\d[\d,]*\.\d{2}\s?(?:USD|EUR|GBP)\b)/;
const REPLY = /(can you|could you|please (confirm|review|sign|approve|reply|let me know|advise|send|check)|let me know|action (is )?required|need(s)? your (input|approval|response|reply|decision)|waiting (on|for) (you|your)|respond by|rsvp|your thoughts|thoughts\?|confirm (by|that|your|the)|sign (and|&) (return|send))/i;
const DEADLINE = /\b(due (by|on|date)|deadline|expires?\b|expiring|last day|no later than|before (midnight|end of|tomorrow|the (call|meeting|deadline))|by (monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|tonight|end of (day|week|month)))\b/i;
// Something happened to an account: act now.
const SECURITY_ALERT = /(security alert|critical security|sign-?in (attempt|alert|activity|from)|new sign-?in|new log-?in|log-?in (alert|attempt|notification|from)|logged in from|new device|unrecognized (device|sign-?in|log-?in)|suspicious|unusual (activity|sign-?in)|unauthorized|password (was |has been )?(changed|reset)|reset your password|2-step verification|two-?(step|factor)|verification code|security code|one-?time (pass)?code|account (is )?(locked|suspended|compromised)|fraud(ulent)? (alert|activity|detected))/i;
// A new account or app access tied to your email: confirm it was you.
const ACCOUNT_CHANGE = /(welcome to\b|thanks? (you )?for (joining|signing up|creating)|account (has been )?(created|opened)|your new account|verify your (email|account)|confirm your (email|account|sign-?up)|activate your account|shared (some )?(google )?account data with|new app (connected|access)|granted access)/i;
export const DELIVERY = /(out for delivery|arriving (today|tomorrow)|was delivered|couldn'?t deliver|signature required|failed delivery|attempted delivery|reschedule (your )?delivery)/i;
const MEETING = /(appointment|invitation|meeting|reschedul|calendar (invite|request)|zoom meeting|teams meeting|booked (for|on)|your (visit|session) (is|on))/i;
const PROMO = /(% off|\bsale\b|black friday|cyber monday|\bdeals?\b|save (up to|\$|on)|\$\d+ off|cash ?back|free (shipping|gift|month|trial|hat|item)|limited time|ends (soon|tonight|today)|last chance|shop now|new arrivals|intro apr|0% (intro )?apr|pre-?(approved|qualified)|exclusive (offer|savings|member)|promo code|coupon|gift (ideas|recs|guide)|get up to|newsletter|webinar|unsubscribe)/i;
// Bulk-mail senders: promo@…, offers@…, or e./email./mailer. style subdomains.
const PROMO_SENDER_LOCAL = /^(promo|promos|offers?|deals|sales?|marketing|news|newsletter|rewards|specials|shop)\b/i;
const PROMO_SENDER_DOMAIN = /^(e\d*|em|email|emails|mail|mailer|mailing|news|promo|promos|offers|marketing|innovations|comms|communication|send|shop|info|welcome|member)\./i;
const BULK_FOOTER = /(unsubscribe|email preferences|manage (your )?(email |communication |notification )?(preferences|subscriptions)|opt[- ]out|you('re| are) receiving this (email|message)|this (email|message) was sent to)/i;
const URGENT = /\b(asap|urgent|immediately|today|tonight|eod|end of day|tomorrow|this morning)\b/i;
// Matched anywhere in the address: "raleighwater_donotreply@", "no.reply.alerts@".
const NOREPLY = /(^|[._+-])(no[._-]?reply|do[._-]?not[._-]?reply|notifications?|alerts?|automated|mailer-daemon|bounce)([._+-]|@)/i;

export type Signals = {
  marketing: boolean;
  bill: boolean;
  security: "alert" | "account" | null;
  knownBiller: boolean;
};

function senderParts(email: string): { local: string; domain: string } {
  const at = email.lastIndexOf("@");
  return { local: email.slice(0, at).toLowerCase(), domain: email.slice(at + 1).toLowerCase() };
}

function isKnownBiller(domain: string): boolean {
  return KNOWN_BILLERS.some((d) => domain === d || domain.endsWith(`.${d}`));
}

/** What kind of mail this is, judged from sender, subject and snippet. Shared by the rules and the AI guard. */
export function classifyMessage(message: MailMessage): Signals {
  const head = `${message.subject}\n${message.snippet}`;
  const { local, domain } = senderParts(message.fromEmail);
  const knownBiller = isKnownBiller(domain);
  const promoText = PROMO.test(head);
  // Snippets often start with call-to-action text ("Pay your bill online"), so
  // the subject decides; the snippet only adds strong, specific bill phrases.
  // "Statement credit" is card-offer language, not a statement.
  const subject = message.subject.replace(/statement credits?/gi, "");
  const bulkSender = PROMO_SENDER_LOCAL.test(local) || PROMO_SENDER_DOMAIN.test(domain);
  const billLike = BILL.test(subject) ||
    BILL_STRONG.test(message.snippet) ||
    // Known billers get a looser test: any non-promotional statement/bill/payment subject.
    (knownBiller && !promoText && /\b(statement|bill|billing|payment|balance)\b/i.test(subject));
  // A bulk sender that isn't a known biller (e.g. a rewards "statement") must name money owed.
  const bill = billLike && !PAID_RECEIPT.test(subject) && (!bulkSender || knownBiller || MONEY_OWED.test(head));
  const marketing = promoText || bulkSender;
  // Real alerts say so in the subject; marketing copy borrows the words in the body.
  // "Welcome"-style mail only counts when it isn't a pitch.
  const security = SECURITY_ALERT.test(message.subject)
    ? "alert"
    : ACCOUNT_CHANGE.test(message.subject) && !promoText ? "account" : null;
  return { marketing, bill, security, knownBiller };
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH_RE = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?/i;
const ISO_RE = /\b(\d{4})-(\d{2})-(\d{2})\b/;
const US_RE = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/;
const DUE_KEYWORD = /(due(?:\s+(?:date|by|on))?|deadline|expires?(?:\s+on)?|no later than|renews?(?:\s+on)?|respond by|before|by)\b/gi;

function isoDate(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (Number.isNaN(date.getTime()) || date.getUTCMonth() !== month - 1) return null;
  return date.toISOString().slice(0, 10);
}

function withYear(year: number | undefined, month: number, day: number): string | null {
  if (year) return isoDate(year < 100 ? 2000 + year : year, month, day);
  const now = new Date();
  const thisYear = isoDate(now.getUTCFullYear(), month, day);
  if (!thisYear) return null;
  // A date more than three months in the past almost certainly means next year.
  if (Date.parse(thisYear) < Date.now() - 90 * 86_400_000) {
    return isoDate(now.getUTCFullYear() + 1, month, day);
  }
  return thisYear;
}

export function extractDate(text: string): string | null {
  const iso = ISO_RE.exec(text);
  if (iso) {
    const value = isoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    if (value) return value;
  }
  const month = MONTH_RE.exec(text);
  if (month) {
    const index = MONTHS.findIndex((m) => m.startsWith((month[1] ?? "").toLowerCase().slice(0, 3)));
    if (index >= 0) {
      const value = withYear(month[3] ? Number(month[3]) : undefined, index + 1, Number(month[2]));
      if (value) return value;
    }
  }
  const us = US_RE.exec(text);
  if (us) {
    const value = withYear(us[3] ? Number(us[3]) : undefined, Number(us[1]), Number(us[2]));
    if (value) return value;
  }
  return null;
}

export function parseDueDate(text: string): string | null {
  DUE_KEYWORD.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DUE_KEYWORD.exec(text)) !== null) {
    const start = Math.max(0, match.index - 30);
    const window = text.slice(start, Math.min(text.length, match.index + 90));
    const found = extractDate(window);
    if (found) return found;
  }
  return null;
}

export function daysUntil(iso: string): number {
  const now = new Date();
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const target = Date.parse(`${iso}T00:00:00Z`);
  if (Number.isNaN(target)) return Number.NaN;
  return Math.round((target - today) / 86_400_000);
}

function shortDate(iso: string): string {
  const date = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function firstAmount(text: string): string | null {
  const match = STRONG_AMOUNT.exec(text);
  return match ? match[0].replace(/\s+/g, "") : null;
}

function cleanSubject(subject: string): string {
  return subject.replace(/^((re|fwd|fw|aw)\s*:\s*)+/i, "").trim() || "(no subject)";
}

function priorityFor(category: Category, dueDate: string | null, text: string, signals: Signals): Priority {
  const days = dueDate ? daysUntil(dueDate) : Number.NaN;
  if (category === "security") return signals.security === "account" ? "soon" : "now";
  if (category === "bill") {
    if (BILL_URGENT.test(text)) return "now";
    if (!Number.isNaN(days) && days <= 3) return "now";
    if (!Number.isNaN(days) && days <= 7) return "soon";
    return Number.isNaN(days) ? "soon" : "later";
  }
  if (category === "deadline") {
    if (!Number.isNaN(days) && days <= 2) return "now";
    if (!Number.isNaN(days) && days <= 7) return "soon";
    return "later";
  }
  if (category === "reply") return URGENT.test(text) ? "now" : "soon";
  if (category === "meeting") return !Number.isNaN(days) && days <= 2 ? "soon" : "later";
  if (category === "delivery") return "later";
  return "fyi";
}

function actionFor(category: Category, sender: string): string {
  switch (category) {
    case "bill":
      return "Pay it before the due date, and double-check autopay is on.";
    case "security":
      return "Confirm the activity was you; if not, change the password and revoke sessions.";
    case "reply":
      return `Reply to ${sender}.`;
    case "deadline":
      return "Do what it asks before the deadline passes.";
    case "meeting":
      return "Accept, decline or reschedule it.";
    case "delivery":
      return "Check tracking or reschedule the delivery.";
    default:
      return "Skim it and decide if it needs anything from you.";
  }
}

function ruleItem(message: MailMessage): ActionItem | null {
  const signals = classifyMessage(message);
  const head = `${message.subject}\n${message.snippet}`;
  const text = `${head}\n${message.body}`;
  const security = signals.security !== null;
  const bill = signals.bill;
  const dueDate = parseDueDate(text);

  // Bulk mail (marketing, automated senders, anything with a mailing-list
  // footer) only matters when it is a bill or a security notice; a delivery
  // update is the one other exception. People writing to you have no footer.
  const automated = signals.marketing || NOREPLY.test(message.fromEmail) ||
    BULK_FOOTER.test(`${message.snippet}\n${message.body}`);
  const delivery = DELIVERY.test(automated ? head : text);
  if (automated && !bill && !security && !(delivery && !signals.marketing)) return null;

  const reply = !automated && REPLY.test(text);
  const deadline = !automated && DEADLINE.test(text);
  const meeting = !automated && MEETING.test(text);
  if (!bill && !security && !reply && !deadline && !delivery && !meeting) return null;

  const category: Category = security ? "security" : bill ? "bill" : deadline && dueDate ? "deadline" : reply ? "reply" : meeting ? "meeting" : delivery ? "delivery" : "other";
  const amount = category === "bill" ? firstAmount(text) : null;
  const days = dueDate ? daysUntil(dueDate) : Number.NaN;

  let why: string;
  if (category === "bill") {
    const kind = /statement/i.test(head) ? "statement" : "bill";
    const lead = amount ? `${kind === "statement" ? "Statement" : "Bill"} for ${amount}` : `New ${kind} from ${message.fromName}`;
    if (!dueDate || Number.isNaN(days)) why = `${lead}; open it to check the amount and due date.`;
    else if (days < 0) why = `${lead}, ${plural(Math.abs(days), "day")} overdue (${shortDate(dueDate)}).`;
    else if (days === 0) why = `${lead}, due today.`;
    else why = `${lead}, due in ${plural(days, "day")} (${shortDate(dueDate)}).`;
  } else if (category === "security") {
    why = signals.security === "account"
      ? "A new account or app access was set up with your email."
      : "Sign-in or security change on your account.";
  } else if (category === "deadline") {
    why = dueDate ? `Has a deadline on ${shortDate(dueDate)}.` : "Mentions a deadline.";
  } else if (category === "reply") {
    why = `Asks for something from you${dueDate ? ` by ${shortDate(dueDate)}` : ""}.`;
  } else if (category === "meeting") {
    why = "A meeting or appointment wants your confirmation.";
  } else if (category === "delivery") {
    why = "A delivery needs your attention.";
  } else {
    why = "Mentions something that may need a decision.";
  }

  return {
    emailId: message.id,
    priority: priorityFor(category, dueDate, text, signals),
    category,
    title: cleanSubject(message.subject),
    why,
    dueDate,
    amount,
    action: category === "security" && signals.security === "account"
      ? "If you didn't sign up or grant this, remove the access and secure the account."
      : actionFor(category, message.fromName),
    source: "rules",
    message,
  };
}

export function ruleTriage(messages: MailMessage[]): ActionItem[] {
  const items: ActionItem[] = [];
  for (const message of messages) {
    const item = ruleItem(message);
    if (item) items.push(item);
  }
  return items;
}

// ---------------------------------------------------------------------------
// AI triage: same job, better judgement. Any OpenAI-compatible endpoint.
// ---------------------------------------------------------------------------

type AiItem = {
  emailId: string;
  priority: Priority;
  category: Category;
  title?: string;
  why?: string;
  dueDate?: string | null;
  amount?: string | null;
  action?: string;
};

const SYSTEM_PROMPT = `You are Jarvis, a chief-of-staff agent that triages a person's inbox.
You read emails and report ONLY what needs the person's attention.

Decide case by case whether an email needs action.

Always include:
- Bills and statements: utility bills (electric, water, gas, internet), credit card statements, insurance premiums, payment due or failed notices.
  Category "bill". A statement with no amount or due date in the email still counts.
- Security: sign-in or login alerts, new device, password changes, 2-step verification changes,
  verification codes, suspicious activity (priority "now"); new accounts created with the
  person's email or a new app given account access (priority "soon"). Category "security".
- Deadlines, replies people are waiting for, meetings to confirm, deliveries needing action.

Never include: sales, discounts, coupons, product launches, credit card or loan OFFERS
(intro APR, pre-approved, balance transfer), rewards promos, newsletters, surveys,
social notifications, terms-of-service updates, already-paid receipts, pure FYI.

Rules:
- Use only the emailId values given to you. Never invent one.
- Resolve relative dates ("by Friday", "next week") to YYYY-MM-DD using today's date.
- priority: "now" = today/this week or a sign-in/security alert; "soon" = next 1-2 weeks; "later" = further out; "fyi" = useful but not actionable.
- category: one of bill, deadline, reply, meeting, security, delivery, other.
- amount: the exact figure with currency if a bill, else null.
- why: one short sentence on what it is and why it matters.
- action: one imperative sentence telling the person what to do.
- Be terse. No pleasantries. Empty items array is a valid, good answer.

Return strict JSON only, shaped like:
{"headline":"one-line summary of the inbox","items":[{"emailId":"...","priority":"now","category":"bill","title":"...","why":"...","dueDate":"2026-11-24","amount":"$84.20","action":"..."}]}`;

function compactMessage(message: MailMessage): string {
  const body = message.body.replace(/\r/g, "").replace(/\n{2,}/g, "\n").slice(0, 1800);
  return [
    `emailId: ${message.id}`,
    `from: ${message.fromName} <${message.fromEmail}>`,
    `received: ${message.date.slice(0, 10)}`,
    `subject: ${message.subject}`,
    `snippet: ${message.snippet}`,
    `body: ${body}`,
  ].join("\n");
}

function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function callModel(userContent: string, allowJsonMode = true): Promise<unknown> {
  const body: Record<string, unknown> = {
    model: config.ai.model,
    temperature: 0.1,
    max_tokens: 2000,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: userContent },
    ],
  };
  if (allowJsonMode) body.response_format = { type: "json_object" };

  const res = await fetch(`${config.ai.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.ai.key}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(config.ai.timeoutMs),
  });

  if (!res.ok) {
    const text = await res.text();
    if (allowJsonMode && (res.status === 400 || res.status === 422)) {
      return callModel(userContent, false);
    }
    throw new Error(`Model request failed (${res.status}): ${text.slice(0, 300)}`);
  }

  const json = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
  const content = json.choices?.[0]?.message?.content;
  const text = typeof content === "string" ? content : JSON.stringify(content ?? "");
  const parsed = parseJsonLoose(text);
  if (!parsed) throw new Error("Model returned something that was not JSON.");
  return parsed;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function sanitizeItems(raw: unknown, validIds: Set<string>): { headline: string; items: AiItem[] } {
  const root = (raw ?? {}) as Record<string, unknown>;
  const list = Array.isArray(root.items) ? root.items : [];
  const items: AiItem[] = [];

  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const emailId = asString(row.emailId);
    if (!emailId || !validIds.has(emailId)) continue;

    const priority = asString(row.priority) as Priority | null;
    const category = asString(row.category) as Category | null;
    items.push({
      emailId,
      priority: priority && priority in PRIORITY_ORDER ? priority : "later",
      category: category && CATEGORIES.includes(category) ? category : "other",
      title: asString(row.title) ?? undefined,
      why: asString(row.why) ?? undefined,
      dueDate: asString(row.dueDate),
      amount: asString(row.amount),
      action: asString(row.action) ?? undefined,
    });
  }

  return { headline: asString(root.headline) ?? "", items };
}

async function aiTriage(messages: MailMessage[]): Promise<{ headline: string; items: AiItem[] }> {
  const validIds = new Set(messages.map((m) => m.id));
  const collected: AiItem[] = [];
  let headline = "";
  const batchSize = 15;

  for (let i = 0; i < messages.length; i += batchSize) {
    const batch = messages.slice(i, i + batchSize);
    const today = new Date().toISOString().slice(0, 10);
    const content = [
      `Today is ${today}.`,
      `Triage these ${batch.length} emails. Report only what needs the person's attention.`,
      "",
      batch.map(compactMessage).join("\n\n---\n\n"),
    ].join("\n");

    const parsed = sanitizeItems(await callModel(content), validIds);
    collected.push(...parsed.items);
    if (!headline && parsed.headline) headline = parsed.headline;
  }

  return { headline, items: collected };
}

function sortItems(items: ActionItem[]): ActionItem[] {
  return [...items].sort((a, b) => {
    const byPriority = PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority];
    if (byPriority !== 0) return byPriority;
    const aDue = a.dueDate ? Date.parse(a.dueDate) : Number.POSITIVE_INFINITY;
    const bDue = b.dueDate ? Date.parse(b.dueDate) : Number.POSITIVE_INFINITY;
    if (aDue !== bDue) return aDue - bDue;
    return Date.parse(b.message.date) - Date.parse(a.message.date);
  });
}

export type TriageOptions = {
  useAi: boolean;
  onNote?: (note: string) => void;
  /** What the person has taught the brief (ignored senders/emails, sender priorities). */
  preferences?: Preferences;
};

/** An item for mail the rules skipped but whose sender the person marked important. */
function pinnedItem(message: MailMessage, priority: Priority): ActionItem {
  const signals = classifyMessage(message);
  const category: Category = signals.security ? "security" : signals.bill ? "bill" : "other";
  return {
    emailId: message.id,
    priority,
    category,
    title: cleanSubject(message.subject),
    why: `From ${message.fromName || message.fromEmail}, a sender you marked as important.`,
    dueDate: null,
    amount: null,
    action: category === "other" ? "Read it and decide what it needs." : actionFor(category, message.fromName),
    source: "rules",
    message,
  };
}

/** Sender priorities the person set win over both the rules and the model. */
function applySenderPriorities(items: ActionItem[], messages: MailMessage[], prefs: Preferences): ActionItem[] {
  const byId = new Map(items.map((item) => [item.emailId, item]));
  for (const message of messages) {
    const rule = senderRule(prefs, message.fromEmail);
    if (rule === null || rule === "ignore") continue;
    const existing = byId.get(message.id);
    byId.set(message.id, existing ? { ...existing, priority: rule } : pinnedItem(message, rule));
  }
  return sortItems([...byId.values()]);
}

export async function triage(allMessages: MailMessage[], options: TriageOptions): Promise<Briefing> {
  const prefs = options.preferences ?? emptyPreferences();
  // Ignored mail is dropped before anything else, so it never reaches the model.
  const messages = allMessages.filter((message) => !isIgnored(prefs, message));
  const finish = (items: ActionItem[]) => applySenderPriorities(items, messages, prefs);
  const ruleItems = ruleTriage(messages);

  if (!options.useAi || !config.ai.key) {
    return {
      headline: "",
      items: finish(ruleItems),
      scanned: allMessages.length,
      mode: "rules",
      note: options.useAi && !config.ai.key ? "No AI key set — used the built-in rules." : undefined,
    };
  }

  try {
    const ai = await aiTriage(messages);
    const byId = new Map(messages.map((m) => [m.id, m]));
    const ruleById = new Map(ruleItems.map((item) => [item.emailId, item]));
    const merged = new Map<string, ActionItem>();

    for (const item of ai.items) {
      const message = byId.get(item.emailId);
      if (!message) continue;
      // Models (small local ones especially) flag sales as important; the
      // classifier has the final say on marketing.
      const signals = classifyMessage(message);
      if (signals.marketing && !signals.bill && !signals.security) continue;
      // A bill or security notice the rules caught keeps its category and is never downgraded.
      const rule = ruleById.get(item.emailId);
      const ruleIsCritical = rule !== undefined && (rule.category === "bill" || rule.category === "security");
      if (ruleIsCritical && item.category !== rule.category) {
        merged.set(item.emailId, rule);
        continue;
      }
      const priority = ruleIsCritical && PRIORITY_ORDER[rule.priority] < PRIORITY_ORDER[item.priority]
        ? rule.priority
        : item.priority;
      merged.set(item.emailId, {
        emailId: item.emailId,
        priority,
        category: item.category,
        title: item.title?.trim() || cleanSubject(message.subject),
        why: item.why ?? "",
        dueDate: item.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(item.dueDate) ? item.dueDate : null,
        amount: item.amount ?? null,
        action: item.action ?? actionFor(item.category, message.fromName),
        source: "ai",
        message,
      });
    }

    // The rules catch concrete things (a stated amount, a due date) that a
    // model can gloss over, so anything it missed still makes the briefing.
    for (const item of ruleItems) {
      if (!merged.has(item.emailId)) merged.set(item.emailId, item);
    }

    return {
      headline: ai.headline,
      items: finish([...merged.values()]),
      scanned: allMessages.length,
      mode: "ai",
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    options.onNote?.(`AI triage failed (${reason}). Fell back to the built-in rules.`);
    return {
      headline: "",
      items: finish(ruleItems),
      scanned: allMessages.length,
      mode: "rules",
      note: `AI triage failed: ${reason}`,
    };
  }
}
