import type { MailMessage } from "./gmail.ts";

function at(daysFromNow: number, hour = 9): Date {
  const date = new Date();
  date.setDate(date.getDate() + daysFromNow);
  date.setHours(hour, 12, 0, 0);
  return date;
}

function long(date: Date): string {
  return date.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
}

function message(
  id: string,
  fromName: string,
  fromEmail: string,
  subject: string,
  daysAgo: number,
  text: string,
): MailMessage {
  return {
    id,
    threadId: id,
    fromName,
    fromEmail,
    subject,
    date: at(-daysAgo).toISOString(),
    snippet: text.replace(/\s+/g, " ").slice(0, 140),
    body: text,
    unread: true,
    important: false,
  };
}

/** A realistic inbox so the briefing can be seen before Gmail is connected. */
export function demoMessages(): MailMessage[] {
  return [
    message(
      "demo-bill-att",
      "AT&T",
      "billing@att.com",
      "Your AT&T wireless bill is ready",
      0,
      `Hi there,

Your November wireless bill is now available.

Amount due: $84.20
Payment due date: ${long(at(3))}
Autopay: OFF

Please make a payment by the due date to avoid a late fee of $5.00.
View and pay your bill online.

This is an automated message. Unsubscribe from billing reminders.`,
    ),
    message(
      "demo-bill-chase",
      "Chase",
      "no-reply@alertsp.chase.com",
      "Your payment is due soon",
      1,
      `Your credit card statement is ready.

Statement balance: $1,284.55
Minimum payment due: $41.00
Payment due date: ${long(at(11))}

Pay online or set up autopay to avoid interest charges.`,
    ),
    message(
      "demo-insurance",
      "Northwind Auto Insurance",
      "policies@northwindauto.com",
      "Your auto policy renews soon",
      2,
      `Your auto insurance policy renews on ${long(at(10))}.

Renewal premium: $142.00 per month
Coverage: full comprehensive

No action is required if you want to keep the same coverage — the renewal will process automatically. Reply if you want to change your deductible.`,
    ),
    message(
      "demo-lease",
      "Dana Whitfield",
      "dana@maplewoodproperties.com",
      "Lease renewal — need your answer",
      1,
      `Hi,

We're preparing next year's leases. Please confirm whether you intend to renew your lease at Maplewood for another 12 months,
and let us know if you'd like the same terms.

I need an answer by ${long(at(6))} so I can hold your unit.

Thanks,
Dana`,
    ),
    message(
      "demo-deck",
      "Priya Raman",
      "priya@northstar.io",
      "Can you review the deck before tomorrow's client call?",
      0,
      `Hey — can you take a look at the Q4 deck before our client call tomorrow at 10?

Mostly want your eyes on slides 12-18, the pricing section. Let me know if anything looks off.

Thanks!`,
    ),
    message(
      "demo-security",
      "Google",
      "no-reply@accounts.google.com",
      "Security alert: new sign-in on Windows",
      0,
      `We noticed a new sign-in to your Google Account on a Windows device.

If this was you, no action is needed.
If you don't recognise this activity, secure your account now: review recent activity and change your password.

You can also see security activity at myaccount.google.com/notifications.`,
    ),
    message(
      "demo-dentist",
      "Bright Smile Dental",
      "frontdesk@brightsmiledental.com",
      "Reminder: appointment on Tuesday",
      2,
      `This is a reminder for your cleaning appointment on ${long(at(4))} at 2:30 PM with Dr. Alvarez.

Please confirm your appointment by replying to this email, or call us to reschedule.

Bright Smile Dental`,
    ),
    message(
      "demo-package",
      "UPS",
      "mcinfo@ups.com",
      "Your package is out for delivery",
      0,
      `Your package is out for delivery and should arrive by 8:00 PM today.

Tracking number: 1Z999AA10123456784
Signature required: yes

If you're not home, we'll attempt delivery again tomorrow.`,
    ),
    message(
      "demo-newsletter",
      "Fieldnote Supply",
      "hello@fieldnotesupply.com",
      "50% off everything this weekend only",
      1,
      `Our biggest sale of the season ends Sunday.

Take 50% off notebooks, pens and desk gear. Free shipping over $50.

Shop the sale. Unsubscribe from marketing emails.`,
    ),
    message(
      "demo-receipt",
      "Uber",
      "receipts@uber.com",
      "Your Thursday trip receipt",
      2,
      `Thanks for riding with Uber.

Total: $18.40
Trip: Downtown to Airport, 24 min

You can view your receipt in the app.`,
    ),
  ];
}
