import assert from "node:assert/strict";
import test from "node:test";
import { buildEvent, describeEvent, toEventSummary } from "../src/calendar.ts";

const TZ = "America/New_York";

test("a timed appointment defaults to one hour", () => {
  const event = buildEvent({ summary: "Dentist", start: "2026-11-24T15:00" }, TZ);
  assert.deepEqual(event, {
    summary: "Dentist",
    start: { dateTime: "2026-11-24T15:00:00", timeZone: TZ },
    end: { dateTime: "2026-11-24T16:00:00", timeZone: TZ },
  });
});

test("duration and end time are honoured, crossing midnight works", () => {
  assert.equal(buildEvent({ summary: "Call", start: "2026-11-24T09:30", durationMinutes: 15 }, TZ).end.dateTime, "2026-11-24T09:45:00");
  assert.equal(buildEvent({ summary: "Late show", start: "2026-11-24T23:30", durationMinutes: 90 }, TZ).end.dateTime, "2026-11-25T01:00:00");
  assert.equal(buildEvent({ summary: "Lunch", start: "2026-11-24T12:00", end: "2026-11-24T13:30" }, TZ).end.dateTime, "2026-11-24T13:30:00");
});

test("a date without a time is an all-day event (Google end date is exclusive)", () => {
  assert.deepEqual(buildEvent({ summary: "Mom's birthday", start: "2026-12-03" }, TZ), {
    summary: "Mom's birthday",
    start: { date: "2026-12-03" },
    end: { date: "2026-12-04" },
  });
  assert.deepEqual(buildEvent({ summary: "Trip", start: "2026-12-26", end: "2026-12-28" }, TZ).end, { date: "2026-12-29" });
});

test("location and notes are kept and trimmed", () => {
  const event = buildEvent({ summary: " Vet ", start: "2026-11-24T10:00", location: " 12 Main St ", description: "Bring records" }, TZ);
  assert.equal(event.summary, "Vet");
  assert.equal(event.location, "12 Main St");
  assert.equal(event.description, "Bring records");
});

test("invalid appointments are rejected with a clear reason", () => {
  assert.throws(() => buildEvent({ summary: "", start: "2026-11-24T10:00" }, TZ), /title/);
  assert.throws(() => buildEvent({ summary: "X", start: "next Tuesday" }, TZ), /start/);
  assert.throws(() => buildEvent({ summary: "X", start: "2026-02-30T10:00" }, TZ), /start/);
  assert.throws(() => buildEvent({ summary: "X", start: "2026-11-24T10:00", end: "2026-11-24T09:00" }, TZ), /after/);
  assert.throws(() => buildEvent({ summary: "X", start: "2026-11-24T10:00", durationMinutes: 0 }, TZ), /duration/);
});

test("events read back from Google become short summaries", () => {
  assert.deepEqual(
    toEventSummary({
      id: "e1",
      summary: "Standup",
      start: { dateTime: "2026-11-24T09:00:00-05:00" },
      end: { dateTime: "2026-11-24T09:15:00-05:00" },
      location: "Zoom",
      htmlLink: "https://www.google.com/calendar/event?eid=e1",
    }),
    { id: "e1", title: "Standup", start: "2026-11-24T09:00:00-05:00", end: "2026-11-24T09:15:00-05:00", allDay: false, location: "Zoom", link: "https://www.google.com/calendar/event?eid=e1" },
  );
  assert.equal(toEventSummary({ id: "e2", start: { date: "2026-12-03" }, end: { date: "2026-12-04" } }).title, "(no title)");
});

test("describeEvent reads naturally", () => {
  assert.equal(describeEvent(buildEvent({ summary: "Dentist", start: "2026-11-24T15:00" }, TZ)), "Tue, Nov 24 · 3:00 PM – 4:00 PM");
  assert.equal(describeEvent(buildEvent({ summary: "Trip", start: "2026-12-26", end: "2026-12-28" }, TZ)), "Sat, Dec 26 – Mon, Dec 28 · all day");
});
