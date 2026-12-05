'use strict';

// Bills and deliveries from Gmail (read-only). The jarvis-inbox CLI (`money --json`, see inbox.js)
// reads the last 30 days and does the classifying with triage.ts's rules; this module runs it on server
// ready and every 6 hours, keeps the last result in money.json (the "cache") plus what it already told
// the user about (the "seen" map), and raises:
//   a new bill with a due date  → a PC notice + a phone message with "Remind me 3 days before"
//   a parcel out for delivery   → a PC notice + a phone message
//   an "Arriving" line for the daily brief (deliveries expected today or tomorrow)
// Nothing here pays a bill or opens a biller's site. Bill and sender names are email text: shown as
// plain text only. The first check ever only learns what exists; it announces nothing.

const fs = require('node:fs');
const path = require('node:path');

const { statePath } = require('./paths');
const STATE_PATH = statePath('money.json');
const CHECK_EVERY_MS = 6 * 3600_000;
const DELIVERED_KEPT_MS = 3 * 24 * 3600_000;
const SEEN_KEPT_MS = 90 * 24 * 3600_000;
const REMIND_DAYS_BEFORE = 3;
const REMIND_HOUR = 10;
const MAX_TRACKING = 40;
const CALLBACK_ID = /^[\w-]{1,64}$/; // telegram.js CALLBACK allows ids like this

const clip = (text, max) => String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const pad = (n) => String(n).padStart(2, '0');
const dayString = (date, plusDays = 0) => {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate() + plusDays);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const shortDate = (iso) => (ISO_DAY.test(iso || '')
  ? new Date(`${iso}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  : 'no date');

// Fixed carrier templates; the tracking number is the only variable part and is always encoded.
const TRACKING_URLS = {
  ups: 'https://www.ups.com/track?tracknum=',
  usps: 'https://tools.usps.com/go/TrackConfirmAction?tLabels=',
  fedex: 'https://www.fedex.com/fedextrack/?trknbr=',
};

/** Tracking page for a carrier, or null (unknown carrier such as Amazon, or no usable number). */
function trackingUrl(carrier, tracking) {
  const base = TRACKING_URLS[carrier];
  const number = String(tracking ?? '').trim();
  return base && number && number.length <= MAX_TRACKING ? `${base}${encodeURIComponent(number)}` : null;
}

const parcelKey = (d) => d.tracking || d.id;

/** The reminder a bill's button proposes: "Pay <biller> <amount>, due <date>", 3 days before at 10:00. */
function reminderFor(bill, now = new Date()) {
  const text = `Pay ${clip(bill.biller, 60)}${bill.amount ? ` ${clip(bill.amount, 20)}` : ''}, due ${shortDate(bill.due)}`;
  const target = ISO_DAY.test(bill.due || '') ? new Date(`${bill.due}T${pad(REMIND_HOUR)}:00:00`) : null;
  if (target) target.setDate(target.getDate() - REMIND_DAYS_BEFORE);
  if (target && !Number.isNaN(target.getTime()) && target > now) {
    const when = `${dayString(target)}T${pad(REMIND_HOUR)}:00`;
    return { text, when, line: `Rings ${shortDate(dayString(target))} at ${REMIND_HOUR} AM, ${REMIND_DAYS_BEFORE} days before it is due.` };
  }
  return { text, when: 'later', line: 'The due date is close, so it rings in about an hour.' };
}

function billText(bill) {
  return `New bill: ${clip(bill.biller, 60)}${bill.amount ? ` ${clip(bill.amount, 20)}` : ''}, due ${shortDate(bill.due)}.`;
}

function parcelLabel(d) {
  const carrier = d.carrier ? `${String(d.carrier).toUpperCase()} ` : '';
  return `${clip(d.sender, 60)} package${d.tracking ? ` (${carrier}${clip(d.tracking, MAX_TRACKING)})` : ''}`;
}

/**
 * @param {object} deps
 * @param {() => Promise<{ bills: object[], deliveries: object[] } | null>} deps.run  money --json; null = Gmail not connected
 * @param {(channel: string, payload: object) => void} deps.send
 * @param {(a: object) => string} deps.proposeAction  actions.propose
 * @param {{ add(o: { text: string, when: string }): { id: string }, remove(id: string): unknown }} deps.reminders
 * @param {string} [deps.file]
 * @param {() => Date} [deps.now]
 * @param {(err: Error) => void} [deps.onError]
 */
function createMoney(deps) {
  const {
    file = STATE_PATH, now = () => new Date(), onError = () => {},
    setInterval: setTimer = setInterval, clearInterval: clearTimer = clearInterval,
  } = deps;
  let timer = null;
  let running = false;
  let lastError = '';

  function read() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return {
        seen: raw.seen && typeof raw.seen === 'object' ? raw.seen : {},
        bills: Array.isArray(raw.bills) ? raw.bills : [],
        deliveries: Array.isArray(raw.deliveries) ? raw.deliveries : [],
        checkedAt: Number.isFinite(raw.checkedAt) ? raw.checkedAt : null,
      };
    } catch {
      return { seen: {}, bills: [], deliveries: [], checkedAt: null }; // no file or a broken one: first run
    }
  }

  function write(state) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  /** One pass: fetch, announce what is new, remember. */
  async function check() {
    if (running) return false;
    running = true;
    try {
      const result = await deps.run();
      if (!result) return false;
      const t = now();
      const ms = t.getTime();
      const today = dayString(t);
      const state = read();
      const first = state.checkedAt === null;
      const seen = Object.fromEntries(Object.entries(state.seen).filter(([, at]) => ms - at < SEEN_KEPT_MS));
      const announce = [];

      for (const bill of result.bills) {
        const key = `bill:${bill.id}`;
        if (seen[key]) continue;
        seen[key] = ms;
        if (!first && bill.status === 'due' && ISO_DAY.test(bill.due || '')) announce.push({ kind: 'bill', bill });
      }
      for (const d of result.deliveries) {
        const key = parcelKey(d);
        if (d.status === 'delivered' && !seen[`done:${key}`]) seen[`done:${key}`] = ms;
        const fresh = !d.expected || d.expected >= dayString(t, -1);
        if (d.status === 'out_for_delivery' && !seen[`out:${key}`]) {
          seen[`out:${key}`] = ms;
          if (!first && fresh) announce.push({ kind: 'parcel', delivery: d });
        }
      }

      const bills = result.bills.filter((b) => b.status !== 'paid' && (!ISO_DAY.test(b.due || '') || b.due >= today));
      const deliveries = result.deliveries.filter((d) => d.status !== 'delivered' || ms - (seen[`done:${parcelKey(d)}`] ?? ms) < DELIVERED_KEPT_MS);
      write({ seen, bills, deliveries, checkedAt: ms });
      lastError = '';
      for (const item of announce) notify(item);
      return true;
    } catch (err) {
      if (err.message !== lastError) onError(err);
      lastError = err.message;
      return false;
    } finally {
      running = false;
    }
  }

  /** PC notice (local: the phone gets its own message below) + the phone message of kind "bills". */
  function notify(item) {
    if (item.kind === 'bill') {
      const text = billText(item.bill);
      deps.send('jarvis:notice', { text, local: true });
      const keyboard = CALLBACK_ID.test(item.bill.id)
        ? [[{ text: `Remind me ${REMIND_DAYS_BEFORE} days before`, callback_data: `br:${item.bill.id}` }]]
        : undefined;
      deps.send('jarvis:bill', { text, keyboard });
      return;
    }
    const text = `Out for delivery: ${parcelLabel(item.delivery)}.`;
    deps.send('jarvis:notice', { text, local: true });
    deps.send('jarvis:bill', { text });
  }

  /** Shows the normal approval card for a reminder about one of the cached bills (never sets it by itself). */
  function proposeReminder(billId) {
    const bill = read().bills.find((b) => b.id === billId);
    if (!bill) throw new Error('I no longer have that bill. Ask me for your bills again.');
    const plan = reminderFor(bill, now());
    deps.proposeAction({
      heading: 'Set a reminder?',
      title: plan.text,
      details: [plan.line],
      confirmLabel: 'Set it',
      execute: async () => {
        const reminder = deps.reminders.add({ text: plan.text, when: plan.when });
        return {
          doneTitle: `Reminder set: ${plan.text}`,
          undo: async () => { deps.reminders.remove(reminder.id); },
          undoneTitle: 'Reminder removed',
        };
      },
    });
    return 'Reminder card shown.';
  }

  /** Cached bills that still matter (due or on autopay), soonest due date first, no date last. */
  function bills() {
    return read().bills
      .filter((b) => b.status !== 'paid')
      .sort((a, b) => String(a.due || '9999').localeCompare(String(b.due || '9999')));
  }

  const deliveries = () => read().deliveries;

  /** Parcels expected today or tomorrow that have not arrived. */
  function arriving(date = now()) {
    const days = [dayString(date), dayString(date, 1)];
    return deliveries().filter((d) => d.status !== 'delivered' && days.includes(d.expected));
  }

  function start() {
    if (timer) return;
    check();
    timer = setTimer(() => { check(); }, CHECK_EVERY_MS);
    timer.unref?.();
  }

  function stop() {
    if (timer) clearTimer(timer);
    timer = null;
  }

  return { start, stop, check, bills, deliveries, arriving, proposeReminder, checkedAt: () => read().checkedAt };
}

module.exports = { createMoney, trackingUrl, reminderFor, billText, parcelLabel, shortDate, dayString, CHECK_EVERY_MS, TRACKING_URLS };
