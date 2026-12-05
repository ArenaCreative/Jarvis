import type { MailMessage } from "./gmail.ts";
import { AUTOPAY, DELIVERY, PAID_RECEIPT, STRONG_AMOUNT, classifyMessage, extractDate, parseDueDate } from "./triage.ts";

// Bills and deliveries from mail, judged with triage.ts's own rules (classifyMessage already applies
// BILL / BILL_STRONG / the paid-receipt veto; no new "is this a bill" classifier). The output shape is
// consumed by jarvis-desktop (money.js); keep it stable.

export type Bill = { id: string; biller: string; amount: string | null; due: string | null; status: "due" | "autopay" | "paid" };
export type Carrier = "ups" | "usps" | "fedex" | "amazon";
export type Delivery = {
  id: string;
  sender: string;
  carrier: Carrier | null;
  tracking: string | null;
  expected: string | null;
  status: "shipped" | "out_for_delivery" | "delivered";
};

/** Gmail search for the last 30 days. */
export const MONEY_QUERY = "newer_than:30d -in:spam -in:trash";
export const MONEY_MAX = 300;

const SHIPPED = /(\bshipped\b|on its way|on the way|in transit)/i;
const OUT_FOR_DELIVERY = /(out for delivery|arriving today)/i;
const DELIVERED = /\b(was|has been|been|is now) delivered\b/i;
const NOT_DELIVERED = /(couldn'?t deliver|failed delivery|attempted delivery|not delivered)/i;
const UPS = /\b1Z[0-9A-Z]{16}\b/;
const USPS = /\b9[2345]\d{18,24}\b/;
const FEDEX = /\b(?:\d{12}|\d{15})\b/; // bare digits: only trusted when the mail says FedEx
const AMOUNT_WORDS = /(amount due|balance due|total due|minimum payment|payment (?:is )?due|new balance|statement balance|total|balance|amount|due)/gi;

const headOf = (m: MailMessage): string => `${m.subject}\n${m.snippet}`;
const textOf = (m: MailMessage): string => `${headOf(m)}\n${m.body}`;

function localDay(date: Date, plusDays = 0): string {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate() + plusDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Cheap pre-filter on headers + snippet, so only these messages get their bodies fetched. */
export function isMoneyCandidate(message: MailMessage): boolean {
  const signals = classifyMessage(message);
  if (signals.bill) return true;
  return !signals.marketing && (DELIVERY.test(headOf(message)) || SHIPPED.test(headOf(message)));
}

/** First amount right after (or, failing that, right before) an amount/balance/due word. Never guessed. */
export function billAmount(text: string): string | null {
  for (const [before, after] of [[0, 60], [40, 0]] as const) {
    AMOUNT_WORDS.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = AMOUNT_WORDS.exec(text)) !== null) {
      const start = Math.max(0, match.index - before);
      const found = STRONG_AMOUNT.exec(text.slice(start, match.index + match[0].length + after));
      if (found) return found[0].replace(/\s+/g, "");
    }
  }
  return null;
}

function toBill(message: MailMessage): Bill {
  const head = headOf(message);
  return {
    id: message.id,
    biller: message.fromName,
    amount: billAmount(textOf(message)),
    due: parseDueDate(textOf(message)),
    status: PAID_RECEIPT.test(head) ? "paid" : AUTOPAY.test(head) ? "autopay" : "due",
  };
}

const SENDER_CARRIERS: [RegExp, Carrier][] = [[/(^|\.)ups\.com$/, "ups"], [/(^|\.)usps\.com$/, "usps"], [/(^|\.)fedex\.com$/, "fedex"], [/(^|\.)amazon\.[a-z.]+$/, "amazon"]];

export function trackingOf(message: MailMessage): { carrier: Carrier | null; tracking: string | null } {
  const text = textOf(message);
  const ups = UPS.exec(text);
  if (ups) return { carrier: "ups", tracking: ups[0] };
  const usps = USPS.exec(text);
  if (usps) return { carrier: "usps", tracking: usps[0] };
  const fedexMentioned = /fedex/i.test(`${message.fromEmail} ${message.fromName} ${text}`);
  const fedex = fedexMentioned ? FEDEX.exec(text) : null;
  if (fedex) return { carrier: "fedex", tracking: fedex[0] };
  const domain = message.fromEmail.slice(message.fromEmail.lastIndexOf("@") + 1);
  return { carrier: SENDER_CARRIERS.find(([re]) => re.test(domain))?.[1] ?? null, tracking: null };
}

function deliveryStatus(head: string): Delivery["status"] {
  if (DELIVERED.test(head) && !NOT_DELIVERED.test(head)) return "delivered";
  return OUT_FOR_DELIVERY.test(head) ? "out_for_delivery" : "shipped";
}

function expectedDate(message: MailMessage, status: Delivery["status"]): string | null {
  if (status === "delivered") return null;
  const sent = new Date(message.date);
  const head = headOf(message);
  if (OUT_FOR_DELIVERY.test(head)) return localDay(sent);
  if (/arriving tomorrow/i.test(head)) return localDay(sent, 1);
  const text = textOf(message);
  const keyword = /(arriv\w*|deliver\w*|expected|estimated)\b/gi;
  let match: RegExpExecArray | null;
  while ((match = keyword.exec(text)) !== null) {
    const found = extractDate(text.slice(match.index, match.index + 80));
    if (found) return found;
  }
  return null;
}

function toDelivery(message: MailMessage): Delivery {
  const status = deliveryStatus(headOf(message));
  return { id: message.id, sender: message.fromName, ...trackingOf(message), expected: expectedDate(message, status), status };
}

/** One entry per parcel: later mails (out for delivery, delivered) update the earlier one. */
function mergeParcels(parcels: { date: number; delivery: Delivery }[]): Delivery[] {
  const merged = new Map<string, Delivery>();
  for (const { delivery } of [...parcels].sort((a, b) => a.date - b.date)) {
    const key = delivery.tracking ?? delivery.id;
    const old = merged.get(key);
    merged.set(key, old
      ? { ...delivery, carrier: delivery.carrier ?? old.carrier, expected: delivery.expected ?? old.expected }
      : delivery);
  }
  return [...merged.values()];
}

/** Full messages (bodies included) → bills and deliveries. A bill is never also listed as a delivery. */
export function buildMoney(messages: MailMessage[]): { bills: Bill[]; deliveries: Delivery[] } {
  const bills: Bill[] = [];
  const parcels: { date: number; delivery: Delivery }[] = [];
  for (const message of messages) {
    if (classifyMessage(message).bill) bills.push(toBill(message));
    else if (isMoneyCandidate(message)) parcels.push({ date: Date.parse(message.date) || 0, delivery: toDelivery(message) });
  }
  return { bills, deliveries: mergeParcels(parcels) };
}
