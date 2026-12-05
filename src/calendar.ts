import { join } from "node:path";
import { STATE_DIR } from "./config.ts";
import { authorize, getAccessToken, readToken, type GoogleService } from "./google-auth.ts";

// Google Calendar for Jarvis: read the user's day and add appointments.
// Uses its own token (calendar.events scope: events only, nothing else in the
// account) so Gmail access stays read-only and separate.

const API = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
export const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events";

const CALENDAR: GoogleService = {
  name: "Google Calendar",
  scope: CALENDAR_SCOPE,
  tokenPath: join(STATE_DIR, "calendar-token.json"),
  reconnect: "npm run jarvis -- calendar-auth",
};

const DEFAULT_DURATION_MIN = 60;
const MAX_DURATION_MIN = 24 * 60 * 14;
const MAX_TITLE = 200;
const MAX_TEXT = 2000;
const MAX_LIST_DAYS = 31;

// ---------------------------------------------------------------------------
// Pure: turning a request into a Google event, and events into summaries
// ---------------------------------------------------------------------------

/** What Jarvis (or the user) asks for. Times are local wall-clock: "2026-11-24T15:00" or a date "2026-11-24". */
export type EventInput = {
  summary: string;
  start: string;
  end?: string;
  durationMinutes?: number;
  location?: string;
  description?: string;
};

type Moment = { dateTime: string; timeZone: string } | { date: string };
export type GoogleEvent = { summary: string; location?: string; description?: string; start: Moment; end: Moment };

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;

/** Parses local wall-clock time into a UTC-based Date used only for arithmetic, or null if invalid. */
function wallClock(value: string, allowDateOnly: boolean): { at: Date; dateOnly: boolean } | null {
  const v = value.trim();
  const dt = DATETIME_RE.exec(v);
  const d = allowDateOnly ? DATE_RE.exec(v) : null;
  const m = dt ?? d;
  if (!m) return null;
  const [y, mo, day, h = "0", mi = "0", s = "0"] = m.slice(1).map((x) => x ?? "0");
  const at = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(day), Number(h), Number(mi), Number(s)));
  const valid = at.getUTCFullYear() === Number(y) && at.getUTCMonth() === Number(mo) - 1 && at.getUTCDate() === Number(day)
    && Number(h) < 24 && Number(mi) < 60;
  return valid ? { at, dateOnly: !dt } : null;
}

const pad = (n: number) => String(n).padStart(2, "0");
const formatDate = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const formatDateTime = (d: Date) => `${formatDate(d)}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim().slice(0, max);
  return text || undefined;
}

/** Validates an event request and builds the Google Calendar body. Throws a readable error. */
export function buildEvent(input: EventInput, timeZone: string): GoogleEvent {
  const summary = cleanText(input?.summary, MAX_TITLE);
  if (!summary) throw new Error("The appointment needs a title.");
  const start = wallClock(String(input.start ?? ""), true);
  if (!start) throw new Error(`Couldn't understand the start "${input.start}". Use YYYY-MM-DDTHH:MM or YYYY-MM-DD.`);
  const extras = {
    ...(cleanText(input.location, MAX_TEXT) ? { location: cleanText(input.location, MAX_TEXT) } : {}),
    ...(cleanText(input.description, MAX_TEXT) ? { description: cleanText(input.description, MAX_TEXT) } : {}),
  };

  if (start.dateOnly) {
    const end = input.end ? wallClock(String(input.end), true) : null;
    if (input.end && !end) throw new Error(`Couldn't understand the end "${input.end}".`);
    const lastDay = end ? end.at : start.at;
    if (lastDay < start.at) throw new Error("The end date must be on or after the start date.");
    const exclusiveEnd = new Date(lastDay.getTime() + 86_400_000);
    return { summary, ...extras, start: { date: formatDate(start.at) }, end: { date: formatDate(exclusiveEnd) } };
  }

  let endAt: Date;
  if (input.end) {
    const end = wallClock(String(input.end), false);
    if (!end) throw new Error(`Couldn't understand the end "${input.end}". Use YYYY-MM-DDTHH:MM.`);
    endAt = end.at;
  } else {
    const minutes = input.durationMinutes ?? DEFAULT_DURATION_MIN;
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_DURATION_MIN) {
      throw new Error("The duration must be a positive number of minutes.");
    }
    endAt = new Date(start.at.getTime() + minutes * 60_000);
  }
  if (endAt <= start.at) throw new Error("The end time must be after the start time.");
  return {
    summary,
    ...extras,
    start: { dateTime: formatDateTime(start.at), timeZone },
    end: { dateTime: formatDateTime(endAt), timeZone },
  };
}

const dayLabel = (d: Date) => d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
const timeLabel = (d: Date) => d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).replace(/ /g, " ");

/** "Tue, Nov 24 · 3:00 PM – 4:00 PM" / "Sat, Dec 26 – Mon, Dec 28 · all day" */
export function describeEvent(event: GoogleEvent): string {
  if ("date" in event.start && "date" in event.end) {
    const first = wallClock(event.start.date, true)!.at;
    const last = new Date(wallClock(event.end.date, true)!.at.getTime() - 86_400_000);
    return `${dayLabel(first)}${last > first ? ` – ${dayLabel(last)}` : ""} · all day`;
  }
  const start = wallClock((event.start as { dateTime: string }).dateTime, false)!.at;
  const end = wallClock((event.end as { dateTime: string }).dateTime, false)!.at;
  const sameDay = formatDate(start) === formatDate(end);
  return sameDay
    ? `${dayLabel(start)} · ${timeLabel(start)} – ${timeLabel(end)}`
    : `${dayLabel(start)} ${timeLabel(start)} – ${dayLabel(end)} ${timeLabel(end)}`;
}

type RawEvent = {
  id: string;
  summary?: string;
  location?: string;
  htmlLink?: string;
  start?: { date?: string; dateTime?: string };
  end?: { date?: string; dateTime?: string };
};

export type EventSummary = {
  id: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location: string | null;
  link: string | null;
};

export function toEventSummary(raw: RawEvent): EventSummary {
  return {
    id: raw.id,
    title: raw.summary?.trim() || "(no title)",
    start: raw.start?.dateTime ?? raw.start?.date ?? "",
    end: raw.end?.dateTime ?? raw.end?.date ?? "",
    allDay: Boolean(raw.start?.date && !raw.start?.dateTime),
    location: raw.location?.trim() || null,
    link: raw.htmlLink ?? null,
  };
}

// ---------------------------------------------------------------------------
// Google Calendar API
// ---------------------------------------------------------------------------

export const localTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

export function calendarConnected(): boolean {
  return readToken(CALENDAR) !== null;
}

export async function connectCalendar(): Promise<void> {
  await authorize(CALENDAR);
}

async function calendarRequest<T>(url: string, init: RequestInit = {}): Promise<T> {
  const token = await getAccessToken(CALENDAR);
  const res = await fetch(url, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 401) throw new Error(`Google Calendar rejected the stored sign-in. Run:  ${CALENDAR.reconnect}`);
    if (res.status === 403 && /accessNotConfigured|has not been used|is disabled/i.test(text)) {
      throw new Error("The Google Calendar API is not enabled for your Google Cloud project. Enable it at https://console.cloud.google.com/apis/library/calendar-json.googleapis.com and try again.");
    }
    throw new Error(`Google Calendar request failed (${res.status}): ${text.slice(0, 300)}`);
  }
  return JSON.parse(text) as T;
}

/** Events from the start of `from` (local date, default today) for `days` days. */
export async function listEvents(from: string | null, days: number): Promise<EventSummary[]> {
  const start = from ? wallClock(from, true) : null;
  if (from && !start?.dateOnly) throw new Error(`--from must be a date like 2026-11-24, got "${from}".`);
  const now = new Date();
  const first = start
    ? new Date(start.at.getUTCFullYear(), start.at.getUTCMonth(), start.at.getUTCDate())
    : new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const span = Math.max(1, Math.min(MAX_LIST_DAYS, Math.round(days)));
  const last = new Date(first.getFullYear(), first.getMonth(), first.getDate() + span);
  const q = new URLSearchParams({
    timeMin: first.toISOString(),
    timeMax: last.toISOString(),
    singleEvents: "true",
    orderBy: "startTime",
    maxResults: "100",
  });
  const body = await calendarRequest<{ items?: RawEvent[] }>(`${API}?${q}`);
  return (body.items ?? []).map(toEventSummary);
}

export async function createEvent(input: EventInput): Promise<EventSummary> {
  const event = buildEvent(input, localTimeZone());
  return toEventSummary(await calendarRequest<RawEvent>(API, { method: "POST", body: JSON.stringify(event) }));
}

export async function deleteEvent(id: string): Promise<void> {
  if (!/^[\w-]{1,1024}$/.test(id)) throw new Error("Invalid event id.");
  await calendarRequest<void>(`${API}/${encodeURIComponent(id)}`, { method: "DELETE" });
}
