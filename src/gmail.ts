import { TOKEN_PATH } from "./config.ts";
import { authorize, getAccessToken as googleAccessToken, readToken as readGoogleToken, type GoogleService, type StoredToken } from "./google-auth.ts";

const API = "https://gmail.googleapis.com/gmail/v1/users/me";

/** Read-only. Jarvis can never send, delete or modify anything in your mailbox. */
export const SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

const GMAIL: GoogleService = { name: "Gmail", scope: SCOPE, tokenPath: TOKEN_PATH, reconnect: "npm run auth" };

export type MailMessage = {
  id: string;
  threadId: string;
  fromName: string;
  fromEmail: string;
  subject: string;
  date: string;
  snippet: string;
  body: string;
  unread: boolean;
  important: boolean;
};

export function readToken(): StoredToken | null {
  return readGoogleToken(GMAIL);
}

/** One-time browser sign-in with the read-only Gmail scope. @returns the connected address */
export async function runAuthFlow(): Promise<string> {
  return await fetchProfileEmail(await authorize(GMAIL));
}

export async function currentAccount(): Promise<string> {
  return await fetchProfileEmail(await getAccessToken());
}

async function fetchProfileEmail(accessToken: string): Promise<string> {
  const res = await fetch(`${API}/profile`, { headers: { authorization: `Bearer ${accessToken}` } });
  if (!res.ok) return "your account";
  const json = (await res.json()) as { emailAddress?: string };
  return json.emailAddress ?? "your account";
}

export async function getAccessToken(): Promise<string> {
  return await googleAccessToken(GMAIL);
}

const MAX_RETRIES = 5;
const PACE_MS = 150; // gap between reads, so a bulk fetch stays under Gmail's units-per-minute quota
const CONCURRENCY = 2;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isRateLimited(status: number, body: string): boolean {
  if (status === 429 || status === 500 || status === 503) return true;
  return status === 403 && /rate ?limit|quota|backend ?error/i.test(body);
}

/** GET with exponential backoff: Gmail answers bursts with 403/429, and a per-minute quota only frees up when its minute ends. */
async function api<T>(path: string, accessToken: string): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${API}${path}`, { headers: { authorization: `Bearer ${accessToken}` } });
    if (res.ok) return (await res.json()) as T;
    const body = await res.text();
    if (res.status === 401) {
      throw new Error("Gmail rejected the stored credentials. Run:  npm run auth");
    }
    if (isRateLimited(res.status, body) && attempt < MAX_RETRIES) {
      const retryAfter = Number(res.headers.get("retry-after"));
      const perMinute = /per minute/i.test(body);
      const waitMs = retryAfter > 0 ? retryAfter * 1000 : perMinute ? 61_000 : 2 ** attempt * 1000 + Math.random() * 500;
      await sleep(waitMs);
      continue;
    }
    throw new Error(`Gmail request failed (${res.status}): ${body.slice(0, 300)}`);
  }
}

/** Runs `fn` over `items` with a small worker pool and a pause between starts. Results keep input order. */
async function paced<I, O>(items: I[], fn: (item: I) => Promise<O>): Promise<O[]> {
  const out: O[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
      await sleep(PACE_MS);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
  return out;
}

type GmailPart = {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailPart[];
  headers?: { name: string; value: string }[];
};

type GmailMessage = {
  id: string;
  threadId: string;
  snippet?: string;
  labelIds?: string[];
  internalDate?: string;
  payload?: GmailPart;
};

function header(headers: { name: string; value: string }[], name: string): string {
  const found = headers.find((h) => h.name.toLowerCase() === name.toLowerCase());
  return found?.value ?? "";
}

function decode(data: string): string {
  return Buffer.from(data, "base64url").toString("utf8");
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function collect(part: GmailPart | undefined, plain: string[], html: string[]): void {
  if (!part) return;
  const data = part.body?.data;
  if (data) {
    if (part.mimeType === "text/plain") plain.push(decode(data));
    else if (part.mimeType === "text/html") html.push(decode(data));
  }
  for (const child of part.parts ?? []) collect(child, plain, html);
}

function parseSender(value: string): { name: string; email: string } {
  const match = value.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (match) return { name: match[1].trim(), email: match[2].trim().toLowerCase() };
  return { name: "", email: value.trim().toLowerCase() };
}

function toMailMessage(raw: GmailMessage): MailMessage {
  const headers = raw.payload?.headers ?? [];
  const sender = parseSender(header(headers, "from"));
  const plain: string[] = [];
  const html: string[] = [];
  collect(raw.payload, plain, html);

  const text = plain.join("\n").trim() || htmlToText(html.join("\n"));
  const labels = raw.labelIds ?? [];
  const dateHeader = header(headers, "date");
  const parsedDate = dateHeader ? new Date(dateHeader) : new Date(Number(raw.internalDate ?? Date.now()));

  return {
    id: raw.id,
    threadId: raw.threadId,
    fromName: sender.name || sender.email.split("@")[0] || "unknown",
    fromEmail: sender.email,
    subject: header(headers, "subject") || "(no subject)",
    date: Number.isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString(),
    snippet: (raw.snippet ?? "").replace(/\s+/g, " ").trim(),
    body: text.slice(0, 4000),
    unread: labels.includes("UNREAD"),
    important: labels.includes("IMPORTANT"),
  };
}

export type FetchOptions = {
  query: string;
  max: number;
  onProgress?: (done: number, total: number) => void;
};

export async function fetchInbox(options: FetchOptions): Promise<MailMessage[]> {
  const token = await getAccessToken();
  const listPath = `/messages?maxResults=${Math.min(options.max, 100)}&q=${encodeURIComponent(options.query)}`;
  const list = await api<{ messages?: { id: string }[] }>(listPath, token);
  const ids = (list.messages ?? []).map((m) => m.id).slice(0, options.max);
  if (ids.length === 0) return [];

  let done = 0;
  const messages = await paced(ids, async (id) => {
    const raw = await api<GmailMessage>(`/messages/${id}?format=full`, token);
    done += 1;
    options.onProgress?.(done, ids.length);
    return toMailMessage(raw);
  });

  return messages.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
}

async function listIds(query: string, max: number, token: string): Promise<string[]> {
  const ids: string[] = [];
  let pageToken = "";
  while (ids.length < max) {
    const page = `/messages?maxResults=${Math.min(100, max - ids.length)}&q=${encodeURIComponent(query)}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
    const list = await api<{ messages?: { id: string }[]; nextPageToken?: string }>(page, token);
    ids.push(...(list.messages ?? []).map((m) => m.id));
    if (!list.nextPageToken) break;
    pageToken = list.nextPageToken;
  }
  return ids.slice(0, max);
}

async function getMany(ids: string[], suffix: string, token: string): Promise<MailMessage[]> {
  return await paced(ids, async (id) => toMailMessage(await api<GmailMessage>(`/messages/${id}?${suffix}`, token)));
}

/** Headers and snippet only (body is ""), up to `max` messages across pages. */
export async function fetchMetadata(query: string, max: number): Promise<MailMessage[]> {
  const token = await getAccessToken();
  const ids = await listIds(query, max, token);
  return await getMany(ids, "format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date", token);
}

/** Full messages (with body) for the given ids. */
export async function fetchFull(ids: string[]): Promise<MailMessage[]> {
  return await getMany(ids, "format=full", await getAccessToken());
}
