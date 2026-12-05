import assert from "node:assert/strict";
import test from "node:test";
import type { MailMessage } from "../src/gmail.ts";
import { classifyMessage, ruleTriage } from "../src/triage.ts";

let nextId = 0;

function mail(fromEmail: string, subject: string, snippet = "", body = ""): MailMessage {
  nextId += 1;
  return {
    id: `m${nextId}`,
    threadId: `t${nextId}`,
    fromName: fromEmail.split("@")[0] ?? "",
    fromEmail,
    subject,
    date: new Date().toISOString(),
    snippet,
    body,
    unread: true,
    important: false,
  };
}

function triageOne(message: MailMessage) {
  return ruleTriage([message])[0] ?? null;
}

// --- bills and statements -------------------------------------------------

test("utility bills are flagged as bills", () => {
  const cases = [
    mail("ebill@duke-energy.com", "Your Duke Energy electric bill is ready", "Amount due $142.17 by Dec 9"),
    mail("noreply@raleighnc.gov", "Raleigh Water - Water bill available", "Your new bill is available to view."),
    mail("donotreply@enbridgegas.com", "Enbridge Gas - your gas bill", "Your statement for service at 12 Main St."),
  ];
  for (const message of cases) {
    const item = triageOne(message);
    assert.equal(item?.category, "bill", message.subject);
  }
});

test("credit card statements are bills even without an amount", () => {
  const item = triageOne(mail("americanexpress@welcome.americanexpress.com", "Your statement is now available", "Your Platinum Card statement is ready to view online."));
  assert.equal(item?.category, "bill");
  assert.equal(item?.priority, "soon");
});

test("bill amount and due date come from the body", () => {
  const item = triageOne(mail("ebill@duke-energy.com", "Your bill is ready", "View your bill", "Amount due: $98.40. Payment due by Dec 20, 2026."));
  assert.equal(item?.amount, "$98.40");
  assert.equal(item?.dueDate, "2026-12-20");
});

test("disconnection and past-due notices are bills, priority now", () => {
  const cases = [
    mail("raleighwater_donotreply@raleighnc.gov", "City of Raleigh - Pending Disconnection", "Account: 123 Service Address: 1 Main St"),
    mail("noreply@allergypartners.com", "Final Reminder: Your balance is now past due", "Payment Past Due Pay Now"),
  ];
  for (const message of cases) {
    const item = triageOne(message);
    assert.equal(item?.category, "bill", message.subject);
    assert.equal(item?.priority, "now", message.subject);
  }
});

test("payment receipts are not bills, even when the body mentions a due date", () => {
  const receipt = mail("raleighwater_donotreply@payments.raleighnc.gov", "City of Raleigh - Payment Received", "Thank you for your payment.", "Please note your bill due date is Nov 4. Please confirm your account details.");
  assert.equal(triageOne(receipt), null);
});

test("a rewards statement from a bulk sender is not a bill", () => {
  assert.equal(triageOne(mail("avis@e.avis.com", "Jeffrey, your Avis account statement is available.", "View your profile today.")), null);
});

test("a premium due from a bulk sender is still a bill", () => {
  const item = triageOne(mail("ambetter@email.ambetterhealth.com", "It's time to pay your premium, Jeffrey!", "Pay today to stay covered."));
  assert.equal(item?.category, "bill");
});

test("marketing from a biller is not a bill", () => {
  assert.equal(triageOne(mail("donotreply@enbridgegas.com", "Don't lose power during outages", "Get a standby generator. Pay your bill online.")), null);
});

// --- security -------------------------------------------------------------

test("sign-in and 2-step alerts are security, priority now", () => {
  for (const subject of ["Security alert", "2-Step Verification turned on", "New sign-in to your account", "Your password was changed"]) {
    const item = triageOne(mail("no-reply@accounts.google.com", subject, "If this was you, you don't need to do anything."));
    assert.equal(item?.category, "security", subject);
    assert.equal(item?.priority, "now", subject);
  }
});

test("new accounts and app access are security, priority soon", () => {
  const cases = [
    mail("james@mail.freebuff.app", "Welcome to Freebuff", "Your account is ready."),
    mail("hello@ollama.com", "Thank you for joining Ollama", ""),
    mail("noreply-accounts@google.com", "You shared some Google Account data with workos.com", ""),
  ];
  for (const message of cases) {
    const item = triageOne(message);
    assert.equal(item?.category, "security", message.subject);
    assert.equal(item?.priority, "soon", message.subject);
  }
});

test("security words in a marketing body do not make it a security alert", () => {
  const knives = mail("hello@benchmade.com", "20% Off Select Knives + Free Hat", "Shop the sale", "Protect your account from fraudulent activity. Verify your email to get offers.");
  assert.equal(triageOne(knives), null);
});

// --- marketing noise --------------------------------------------------------

test("sales, card offers and promos are dropped", () => {
  const noise = [
    mail("information@drsquatch.com", "The PRE-SALE is officially ON (gifts included)", "Soap you'll love"),
    mail("samsung@innovations.samsungusa.com", "Meet Samsung Galaxy Card. Enjoy a 0% intro APR offer.", ""),
    mail("americanexpress@member.americanexpress.com", "Add an Additional Card Member", "Earn more rewards when you add a card member."),
    mail("americanexpress@member.americanexpress.com", "Enroll in American Express® CreditSecure®", "Help protect against fraud alert"),
    mail("noreply@uber.com", "Save up to $10 on orders $50+", "Offer expires Sunday"),
    mail("customerservice@email.crabplace.com", "Thanksgiving Is Next Week: Your Order-By Dates", "Order by Nov 24"),
    mail("promo@promo.newegg.com", "Black Friday Sale Starts Now", ""),
  ];
  for (const message of noise) {
    assert.equal(triageOne(message), null, message.subject);
  }
});

test("policy updates from a bank's bulk domain are not replies", () => {
  assert.equal(triageOne(mail("americanexpress@welcome.americanexpress.com", "We're updating our website Terms of Service", "Please review the changes.")), null);
});

test("a statement credit offer is not a statement", () => {
  const signals = classifyMessage(mail("capitalone@notification.capitalone.com", "Get a $200 statement credit", "Limited time offer"));
  assert.equal(signals.bill, false);
});

test("mailing-list mail with request-style wording is not a reply or meeting", () => {
  const vet = mail("service@dvmreach.com", "We would love to see Lila again", "It's time for Lila's checkup", "Please confirm your appointment. To unsubscribe click here.");
  assert.equal(triageOne(vet), null);
});

test("person-to-person requests still come through", () => {
  const item = triageOne(mail("sam@example.com", "Contract", "Could you please review and sign by Friday?"));
  assert.equal(item?.category === "reply" || item?.category === "deadline", true);
});
