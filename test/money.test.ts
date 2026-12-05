import assert from "node:assert/strict";
import test from "node:test";
import type { MailMessage } from "../src/gmail.ts";
import { billAmount, buildMoney, isMoneyCandidate } from "../src/money.ts";

let nextId = 0;
const SENT = "2030-12-04T12:00:00.000Z";

function mail(fromEmail: string, subject: string, snippet = "", body = "", date = SENT, fromName = ""): MailMessage {
  nextId += 1;
  return {
    id: `m${nextId}`, threadId: `t${nextId}`, fromName: fromName || fromEmail.split("@")[0] || "", fromEmail,
    subject, date, snippet, body, unread: true, important: false,
  };
}

// --- bills ----------------------------------------------------------------

test("each biller format gives amount, due date and status", () => {
  const { bills } = buildMoney([
    mail("ebill@duke-energy.com", "Your Duke Energy electric bill is ready", "Amount due $142.17 by Dec 9, 2030", "", SENT, "Duke Energy"),
    mail("noreply@raleighnc.gov", "Water bill available", "Your new bill is available.", "Total amount due: $1,234.56. Due date: 2030-12-15", SENT, "Raleigh Water"),
    mail("alerts@capitalone.com", "Your statement is ready", "View it online.", "Minimum payment $35.00 due 12/20/2030", SENT, "Capital One"),
  ]);
  assert.deepEqual(bills.map((b) => [b.biller, b.amount, b.due, b.status]), [
    ["Duke Energy", "$142.17", "2030-12-09", "due"],
    ["Raleigh Water", "$1,234.56", "2030-12-15", "due"],
    ["Capital One", "$35.00", "2030-12-20", "due"],
  ]);
});

test("a payment confirmation is not a bill", () => {
  const confirmation = mail("ebill@duke-energy.com", "Payment received - thank you", "We received your payment of $142.17.");
  assert.equal(isMoneyCandidate(confirmation), false);
  assert.deepEqual(buildMoney([confirmation]), { bills: [], deliveries: [] });
});

test("a bill that says it was paid has status paid", () => {
  const { bills } = buildMoney([mail("ebill@duke-energy.com", "Your Duke Energy bill", "Thank you for your payment of $50.00")]);
  assert.equal(bills[0]?.status, "paid");
});

test("autopay wording sets status autopay", () => {
  const { bills } = buildMoney([mail("ebill@duke-energy.com", "Your autopay payment is scheduled", "", "Amount: $88.10 will be drafted on 2030-12-12")]);
  assert.equal(bills[0]?.status, "autopay");
  assert.equal(bills[0]?.amount, "$88.10");
});

test("a missing amount or due date is null, never guessed", () => {
  const { bills } = buildMoney([mail("noreply@raleighnc.gov", "Your Raleigh Water bill is ready", "Log in to view it.", "Thanks for being a customer.")]);
  assert.equal(bills[0]?.amount, null);
  assert.equal(bills[0]?.due, null);
  assert.equal(billAmount("No money words here, only $5.00 somewhere"), null);
});

test("marketing is not a bill", () => {
  assert.equal(isMoneyCandidate(mail("offers@store.com", "Save 20% - sale ends tonight", "Shop now")), false);
});

// --- deliveries -----------------------------------------------------------

test("UPS out for delivery is today with its tracking number", () => {
  const { deliveries } = buildMoney([mail("pkginfo@ups.com", "Your package is out for delivery", "", "Tracking number 1Z999AA10123456784", SENT, "UPS")]);
  assert.deepEqual(deliveries[0], { id: deliveries[0]?.id, sender: "UPS", carrier: "ups", tracking: "1Z999AA10123456784", expected: "2030-12-04", status: "out_for_delivery" });
});

test("USPS shipped keeps the expected date", () => {
  const { deliveries } = buildMoney([mail("uspsinformeddelivery@usps.com", "Your package has shipped", "", "Tracking 9400111899223197428490. Expected delivery: 2030-12-07", SENT, "USPS")]);
  assert.equal(deliveries[0]?.carrier, "usps");
  assert.equal(deliveries[0]?.tracking, "9400111899223197428490");
  assert.equal(deliveries[0]?.expected, "2030-12-07");
  assert.equal(deliveries[0]?.status, "shipped");
});

test("FedEx delivered, from the FedEx sender", () => {
  const { deliveries } = buildMoney([mail("trackingupdates@fedex.com", "Your package was delivered", "", "Tracking number 123456789012")]);
  assert.equal(deliveries[0]?.carrier, "fedex");
  assert.equal(deliveries[0]?.tracking, "123456789012");
  assert.equal(deliveries[0]?.status, "delivered");
  assert.equal(deliveries[0]?.expected, null);
});

test("a bare 12-digit number in a non-FedEx mail is not a tracking number", () => {
  const { deliveries } = buildMoney([mail("orders@store.com", "Your order has shipped", "", "Order number 123456789012")]);
  assert.equal(deliveries[0]?.carrier, null);
  assert.equal(deliveries[0]?.tracking, null);
});

test("Amazon keeps the arriving date from the text, no tracking number", () => {
  const { deliveries } = buildMoney([mail("shipment-tracking@amazon.com", "Shipped: your order", "", "Arriving Dec 5, 2030", SENT, "Amazon")]);
  assert.equal(deliveries[0]?.carrier, "amazon");
  assert.equal(deliveries[0]?.tracking, null);
  assert.equal(deliveries[0]?.expected, "2030-12-05");
});

test("later mails about the same tracking number update one entry", () => {
  const { deliveries } = buildMoney([
    mail("pkginfo@ups.com", "Your package has shipped", "", "Tracking 1Z999AA10123456784. Estimated delivery 2030-12-04", "2030-12-02T12:00:00.000Z"),
    mail("pkginfo@ups.com", "Out for delivery", "", "Tracking 1Z999AA10123456784", SENT),
  ]);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]?.status, "out_for_delivery");
});
