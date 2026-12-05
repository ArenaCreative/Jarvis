import type { ActionItem, Briefing, Priority } from "./triage.ts";
import { daysUntil } from "./triage.ts";

const color = process.stdout.isTTY && !process.env.NO_COLOR;

function paint(code: string, text: string): string {
  return color ? `\x1b[${code}m${text}\x1b[0m` : text;
}

/**
 * Email text (subject, sender name, AI-written notes) is untrusted: control
 * characters in it could clear the screen, move the cursor or retitle the
 * terminal. Replace them before printing.
 */
export function safe(text: string | undefined): string {
  return String(text ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}

const dim = (s: string) => paint("2", s);
const bold = (s: string) => paint("1", s);
const red = (s: string) => paint("31", s);
const green = (s: string) => paint("32", s);
const yellow = (s: string) => paint("33", s);
const blue = (s: string) => paint("34", s);
const magenta = (s: string) => paint("35", s);
const cyan = (s: string) => paint("36", s);

const CATEGORY_LABEL: Record<string, string> = {
  bill: "BILL",
  deadline: "DEADLINE",
  reply: "REPLY",
  meeting: "MEETING",
  security: "SECURITY",
  delivery: "DELIVERY",
  other: "CHECK",
};

function categoryPaint(category: string, text: string): string {
  switch (category) {
    case "bill":
      return yellow(text);
    case "security":
      return red(text);
    case "reply":
      return blue(text);
    case "deadline":
      return magenta(text);
    case "meeting":
      return cyan(text);
    case "delivery":
      return green(text);
    default:
      return dim(text);
  }
}

function formatDate(iso: string): string {
  const date = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function dueLabel(iso: string): string {
  const days = daysUntil(iso);
  if (Number.isNaN(days)) return formatDate(iso);
  if (days < 0) return `${red(`overdue ${Math.abs(days)}d`)} (${formatDate(iso)})`;
  if (days === 0) return `${red("due today")} (${formatDate(iso)})`;
  if (days === 1) return `${yellow("due tomorrow")} (${formatDate(iso)})`;
  const tone = days <= 3 ? red : days <= 7 ? yellow : dim;
  return `${tone(`in ${days}d`)} (${formatDate(iso)})`;
}

function ago(iso: string): string {
  const diff = Date.now() - Date.parse(iso);
  if (Number.isNaN(diff)) return "";
  const hours = Math.round(diff / 3_600_000);
  if (hours < 1) return "just now";
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? "yesterday" : `${days}d ago`;
}

function countLabel(count: number): string {
  return count === 1 ? "1 thing needs you" : `${count} things need you`;
}

const SECTION_TITLE: Record<Priority, string> = {
  now: "NOW",
  soon: "SOON",
  later: "LATER",
  fyi: "FYI",
};

function renderItem(item: ActionItem, index: number): string[] {
  const lines: string[] = [];
  const badge = categoryPaint(item.category, bold(CATEGORY_LABEL[item.category] ?? "CHECK"));
  const extras: string[] = [];
  if (item.amount) extras.push(bold(safe(item.amount)));
  if (item.dueDate) extras.push(dueLabel(item.dueDate));
  const meta = extras.length ? `  ${dim("·")}  ${extras.join(dim("  ·  "))}` : "";

  lines.push(`  ${dim(String(index).padStart(2, " "))}. ${badge}${meta}`);
  lines.push(`      ${bold(safe(item.title))}`);
  lines.push(`      ${dim(`${safe(item.message.fromName)} <${safe(item.message.fromEmail)}> · ${ago(item.message.date)}`)}`);
  if (item.why) lines.push(`      ${safe(item.why)}`);
  lines.push(`      ${green("→")} ${safe(item.action)}`);
  lines.push(`      ${dim(`https://mail.google.com/mail/u/0/#inbox/${item.message.threadId}`)}`);
  lines.push("");
  return lines;
}

export type RenderOptions = {
  query: string;
  generatedAt?: Date;
};

export function renderBriefing(briefing: Briefing, options: RenderOptions): string {
  const out: string[] = [];
  const now = options.generatedAt ?? new Date();
  const stamp = now.toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" });
  const rule = dim("  " + "─".repeat(64));

  out.push("");
  out.push(`  ${bold(cyan("◈ JARVIS"))} ${dim("·")} ${dim("inbox intelligence")}`);
  out.push(`  ${dim(`${stamp} · ${briefing.scanned} emails scanned · ${options.query}`)}`);
  out.push("");

  const actionable = briefing.items.filter((i) => i.priority !== "fyi");

  if (briefing.items.length === 0) {
    out.push(`  ${green(bold("Nothing needs you."))} ${dim("The inbox is quiet — no bills, deadlines or unanswered asks.")}`);
    out.push("");
    out.push(rule);
    out.push(`  ${dim(`Triaged ${briefing.scanned} emails · ${briefing.mode === "ai" ? "AI judgement" : "built-in rules"}`)}`);
    out.push("");
    return out.join("\n");
  }

  out.push(`  ${bold(countLabel(actionable.length || briefing.items.length))}`);
  if (briefing.headline) out.push(`  ${dim(safe(briefing.headline))}`);
  out.push("");

  let index = 0;
  for (const priority of ["now", "soon", "later", "fyi"] as Priority[]) {
    const group = briefing.items.filter((i) => i.priority === priority);
    if (group.length === 0) continue;
    out.push(rule);
    out.push(`  ${priority === "now" ? red(bold(SECTION_TITLE[priority])) : bold(SECTION_TITLE[priority])} ${dim(`(${group.length})`)}`);
    out.push("");
    for (const item of group) {
      index += 1;
      out.push(...renderItem(item, index));
    }
  }

  out.push(rule);
  const ignored = Math.max(0, briefing.scanned - briefing.items.length);
  out.push(
    `  ${dim(`Ignored ${ignored} email(s): newsletters, receipts, notifications and noise.`)}`,
  );
  out.push(
    `  ${dim(`Triaged by ${briefing.mode === "ai" ? "AI" : "built-in rules"} · read-only access · nothing was sent or deleted.`)}`,
  );
  if (briefing.note) out.push(`  ${yellow(briefing.note)}`);
  out.push("");
  return out.join("\n");
}

export function itemToJson(item: ActionItem) {
  return {
    emailId: item.emailId,
    priority: item.priority,
    category: item.category,
    title: item.title,
    why: item.why,
    dueDate: item.dueDate,
    amount: item.amount,
    action: item.action,
    source: item.source,
    from: `${item.message.fromName} <${item.message.fromEmail}>`,
    fromEmail: item.message.fromEmail,
    subject: item.message.subject,
    received: item.message.date,
    link: `https://mail.google.com/mail/u/0/#inbox/${item.message.threadId}`,
  };
}
