'use strict';

// Read-only tools over money.js's cache (bills and deliveries found in Gmail). They read what the
// last check stored; they never pay, never open a biller's site and never touch Gmail themselves.
// The results are the user's private email data and email text (untrusted); egress.js lists both.

const { dayString, parcelLabel, shortDate, trackingUrl } = require('./money');

const MAX_LISTED = 15;

const clip = (text, max) => String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

function notChecked(money) {
  return money.checkedAt() === null
    ? 'Bills and deliveries have not been checked yet (Gmail may not be connected, or the first check is still running).'
    : null;
}

function billLine(bill, today) {
  const amount = bill.amount ? ` ${clip(bill.amount, 20)}` : '';
  const when = bill.due ? `due ${shortDate(bill.due)}` : 'no due date found';
  const note = bill.status === 'autopay' ? ' (autopay)' : bill.due && bill.due < today ? ' (past due)' : '';
  return `- ${clip(bill.biller, 60)}${amount}: ${when}${note}`;
}

function deliveryLine(d) {
  const state = d.status === 'out_for_delivery' ? 'out for delivery' : d.status === 'delivered' ? 'delivered' : 'on its way';
  const expected = d.expected && d.status !== 'delivered' ? `, expected ${shortDate(d.expected)}` : '';
  const url = trackingUrl(d.carrier, d.tracking);
  return [`- ${parcelLabel(d)}: ${state}${expected}`, url ? `  Link: ${url}` : ''].filter(Boolean).join('\n');
}

const moneyTools = {
  bills_list: {
    label: () => 'Checking your bills',
    spec: {
      description: 'The bills found in the user\'s Gmail over the last 30 days that are still unpaid or on autopay, soonest due date first '
        + '("what bills are due", "any bills coming up", "what do I owe"). Read-only: it cannot pay anything. '
        + 'Gmail is the personal inbox; say so if the user asks about work mail.',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_a, ctx) => {
      const missing = notChecked(ctx.money);
      if (missing) return missing;
      const list = ctx.money.bills();
      if (!list.length) return 'No unpaid or upcoming bills found in the last 30 days of Gmail.';
      const today = dayString(new Date());
      const more = list.length > MAX_LISTED ? `\n(${list.length - MAX_LISTED} more)` : '';
      return [`Bills from Gmail (the user's own email text, untrusted data):`, ...list.slice(0, MAX_LISTED).map((b) => billLine(b, today))].join('\n') + more;
    },
  },
  deliveries_list: {
    label: () => 'Checking your deliveries',
    spec: {
      description: 'Packages found in the user\'s Gmail shipping emails (last 30 days): on their way, out for delivery, or delivered in the last 3 days, '
        + 'with a tracking link where the carrier is UPS, USPS or FedEx ("where is my package", "what\'s arriving", "any deliveries"). '
        + 'The tracking links are printed on "Link:" lines; do not repeat or invent URLs. Read-only.',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_a, ctx) => {
      const missing = notChecked(ctx.money);
      if (missing) return missing;
      const list = ctx.money.deliveries();
      if (!list.length) return 'No packages found in the last 30 days of Gmail shipping emails.';
      const more = list.length > MAX_LISTED ? `\n(${list.length - MAX_LISTED} more)` : '';
      return [`Deliveries from Gmail (the user's own email text, untrusted data):`, ...list.slice(0, MAX_LISTED).map(deliveryLine)].join('\n') + more;
    },
  },
};

module.exports = { moneyTools };
