import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseRepeat, nextOccurrence, startSeries, upcoming, describeRepeat, isHoliday } = require('../src/main/repeat.js');

// Calendar facts used below (checked against a real calendar): Tue Nov 24 2026; Sat Aug 15 2026;
// Sun Nov 15 2026; Sun Feb 28 2027; Tue Feb 29 2028; Sat Jul 4 2026 (observed Fri Jul 3).
const local = (y, mo, d, h = 9, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const after = (rule, y, mo, d, h = 0) => nextOccurrence(rule, local(y, mo, d, h));
const fields = (words) => { const { kind, days, interval, dates, lead, time, shift, holidays } = parseRepeat(words); return { kind, days, interval, dates, lead, time, shift, holidays }; };
const weekly = (days, time = '09:00') => ({ kind: 'weekly', days, interval: 1, dates: [], lead: 0, time, shift: 'none', holidays: false });
const monthly = (dates, extra = {}) => ({ kind: 'monthly', days: [], interval: 1, dates, lead: 0, time: '09:00', shift: 'before', holidays: false, ...extra });

test('parseRepeat reads weekly, daily and weekday phrases', () => {
  assert.deepEqual(fields('every tuesday'), weekly([2]));
  assert.deepEqual(fields('every Tuesday and Thursday'), weekly([2, 4]));
  assert.deepEqual(fields('every tuesdays at 7pm'), weekly([2], '19:00'));
  assert.deepEqual(fields('every monday at 3:30 pm'), weekly([1], '15:30'));
  assert.deepEqual(fields('every sunday at noon'), weekly([0], '12:00'));
  assert.deepEqual(fields('every tuesday morning'), weekly([2], '09:00'));
  assert.deepEqual(fields('every other friday'), { ...weekly([5]), interval: 2 });
  assert.deepEqual(fields('every weekday at 7am'), { ...weekly([], '07:00'), kind: 'weekdays', shift: 'after' });
  assert.deepEqual(fields('every day at 7'), { ...weekly([], '07:00'), kind: 'daily' });
  assert.equal(fields('daily').kind, 'daily');
});

test('parseRepeat reads monthly dates; the weekend shift defaults to "before" there only', () => {
  assert.deepEqual(fields('every month on the 1st'), monthly([1]));
  assert.deepEqual(fields('on the 15th and 30th of every month'), monthly([15, 30]));
  assert.deepEqual(fields('before the 15th and 30th of every month'), monthly([15, 30]));
  assert.deepEqual(fields('the 1st and 15th'), monthly([1, 15]));
  assert.deepEqual(fields('on the last day of every month'), monthly(['last']));
  assert.deepEqual(fields('3 days before the 1st of every month'), monthly([1], { lead: 3 }));
  assert.equal(parseRepeat('before the 15th and 30th of every month').words, 'before the 15th and 30th of every month');
});

test('parseRepeat reads weekend and holiday words', () => {
  assert.equal(fields('the 15th of every month, even on weekends').shift, 'none');
  assert.equal(fields("the 15th of every month even if it's a weekend").shift, 'none');
  assert.equal(fields('the 15th of every month, move it to Monday').shift, 'after');
  assert.equal(fields('the 15th of every month, the next business day').shift, 'after');
  assert.equal(fields('the 15th of every month, the business day before').shift, 'before');
  const holidays = fields('before the 15th of every month, also skip bank holidays');
  assert.equal(holidays.holidays, true);
  assert.deepEqual(holidays.dates, [15]);
  assert.equal(fields('every tuesday and skip federal holidays').shift, 'after', 'holidays on a weekly rule move it on');
});

test('parseRepeat refuses what it cannot do, with a readable message', () => {
  for (const words of ['the first monday of every month', 'every 2nd friday', 'every year on march 3', 'on my birthday', 'every 3 days', 'every 2 weeks']) {
    assert.throws(() => parseRepeat(words), /I can't repeat that yet/, words);
  }
  assert.throws(() => parseRepeat('sometimes'), /couldn't tell how often/);
  assert.throws(() => parseRepeat('every month'), /Which day of the month/);
  assert.throws(() => parseRepeat('the 35th of every month'), /no day 35/);
  assert.throws(() => parseRepeat(''), /How often/);
  assert.throws(() => parseRepeat('90 days before the 1st of every month'), /up to 60/);
});

test('a Saturday 15th rings Friday the 14th; a Sunday 15th rings Friday the 13th', () => {
  const rule = monthly([15]);
  assert.equal(after(rule, 2026, 8, 1), local(2026, 8, 14), 'Aug 15 2026 is a Saturday');
  assert.equal(after(rule, 2026, 11, 1), local(2026, 11, 13), 'Nov 15 2026 is a Sunday');
  assert.equal(after(rule, 2026, 12, 1), local(2026, 12, 15), 'Tuesday: unchanged');
  assert.equal(after(rule, 2026, 8, 14, 9), local(2026, 9, 15), 'strictly after: Aug 14 09:00 itself is not next');
});

test('day 30 in a short month is the last day, then the weekend shift applies', () => {
  const rule = monthly([30]);
  assert.equal(after(rule, 2027, 2, 1), local(2027, 2, 26), 'Feb 28 2027 is a Sunday → Friday the 26th');
  assert.equal(after(rule, 2028, 2, 1), local(2028, 2, 29), 'leap year: Feb 29 2028 is a Tuesday');
  assert.equal(after(monthly(['last']), 2026, 11, 24), local(2026, 11, 30));
  assert.deepEqual(upcoming(monthly(['last']), local(2026, 11, 24), 3).map((t) => new Date(t).getDate()), [30, 31, 29], 'Jan 31 2027 is a Sunday → Fri 29');
});

test('shift "after" goes to Monday; "none" stays on the weekend', () => {
  assert.equal(after(monthly([15], { shift: 'after' }), 2026, 8, 1), local(2026, 8, 17));
  assert.equal(after(monthly([15], { shift: 'none' }), 2026, 8, 1), local(2026, 8, 15));
});

test('two dates that land on the same day ring once', () => {
  const rule = monthly([14, 15]); // Aug 15 2026 is a Saturday → Friday Aug 14, the same day as the 14th
  const dates = upcoming(rule, local(2026, 8, 1), 2);
  assert.deepEqual(dates, [local(2026, 8, 14), local(2026, 9, 14)]);
});

test('a lead moves the date earlier, then the weekend shift applies', () => {
  const rule = parseRepeat('3 days before the 1st of every month');
  assert.equal(nextOccurrence(rule, local(2026, 11, 24, 14)), local(2026, 11, 27), 'Dec 1 − 3 = Sat Nov 28 → Fri Nov 27');
});

test('every other Friday counts from the first date, however the week falls', () => {
  const every2 = { ...weekly([5]), interval: 2 };
  const first = startSeries(every2, local(2026, 11, 24, 14)); // Tue → this Friday
  assert.equal(first.at, local(2026, 11, 27));
  assert.deepEqual(upcoming(every2, first.at, 3, first.anchor), [local(2026, 12, 11), local(2026, 12, 25), local(2027, 1, 8)]);
  assert.equal(startSeries(every2, local(2026, 11, 28, 12)).at, local(2026, 12, 4), 'said on a Saturday: the next Friday, not two weeks out');
});

test('9:00 stays 9:00 across the March and November daylight-saving changes', () => {
  const daily = { ...weekly([]), kind: 'daily' };
  for (const [y, mo, d] of [[2026, 3, 6], [2026, 10, 31], [2027, 3, 12], [2027, 11, 5]]) {
    for (const t of upcoming(daily, local(y, mo, d), 5)) {
      assert.equal(new Date(t).getHours(), 9);
      assert.equal(new Date(t).getMinutes(), 0);
    }
  }
});

test('weekdays skip the weekend; weekly lists several days in order', () => {
  const weekdays = { ...weekly([]), kind: 'weekdays', shift: 'after', time: '07:00' };
  assert.equal(nextOccurrence(weekdays, local(2026, 11, 27, 14)), local(2026, 11, 30, 7), 'Friday afternoon → Monday');
  assert.deepEqual(upcoming(weekly([2, 4]), local(2026, 11, 24, 14), 3), [local(2026, 11, 26), local(2026, 12, 1), local(2026, 12, 3)]);
});

test('US federal holidays: observed days, and a shifted date keeps moving past them', () => {
  const day = (y, mo, d) => isHoliday(new Date(y, mo - 1, d));
  assert.equal(day(2026, 7, 3), true, 'Jul 4 2026 is a Saturday: observed Friday');
  assert.equal(day(2026, 7, 4), false);
  assert.equal(day(2026, 11, 26), true, 'Thanksgiving 2026');
  assert.equal(day(2026, 12, 25), true);
  assert.equal(day(2027, 1, 18), true, 'MLK 2027');
  assert.equal(day(2026, 5, 25), true, 'Memorial Day 2026');
  assert.equal(day(2027, 12, 31), true, 'Jan 1 2028 is a Saturday: observed Dec 31');
  assert.equal(day(2026, 11, 27), false);
  assert.equal(after(monthly([4], { holidays: true }), 2026, 7, 1), local(2026, 7, 2), 'Sat Jul 4 → Fri Jul 3 (holiday) → Thu Jul 2');
  assert.equal(after(monthly([4]), 2026, 7, 1), local(2026, 7, 3), 'without the holiday rule: Friday');
});

test('describeRepeat says the rule back in words', () => {
  assert.equal(describeRepeat(parseRepeat('every tuesday')), 'every Tuesday at 9:00 AM');
  assert.equal(describeRepeat(parseRepeat('every tuesday and thursday at 7pm')), 'every Tuesday and Thursday at 7:00 PM');
  assert.equal(describeRepeat(parseRepeat('every other friday')), 'every other Friday at 9:00 AM');
  assert.equal(describeRepeat(parseRepeat('every weekday at 7am')), 'every weekday at 7:00 AM');
  assert.equal(describeRepeat(parseRepeat('every day at 7')), 'every day at 7:00 AM');
  assert.equal(describeRepeat(parseRepeat('before the 15th and 30th of every month')),
    'on the 15th and 30th (last day in short months) at 9:00 AM; on a weekend, the Friday before');
  assert.equal(describeRepeat(parseRepeat('the 1st of every month, move it to Monday')), 'on the 1st at 9:00 AM; on a weekend, the Monday after');
  assert.equal(describeRepeat(parseRepeat('on the last day of every month')), 'on the last day at 9:00 AM; on a weekend, the Friday before');
  assert.equal(describeRepeat(parseRepeat('3 days before the 1st of every month')), '3 days before the 1st at 9:00 AM; on a weekend, the Friday before');
  assert.equal(describeRepeat(parseRepeat('the 15th of every month, even on weekends')), 'on the 15th at 9:00 AM');
  assert.equal(describeRepeat(parseRepeat('the 15th of every month, skip bank holidays')),
    'on the 15th at 9:00 AM; on a weekend or a US holiday, the business day before');
});

test('a malformed stored rule is refused instead of looping or crashing', () => {
  assert.throws(() => nextOccurrence({ kind: 'monthly', dates: [], days: [], interval: 1, lead: 0, time: '09:00', shift: 'before' }, 0), /not valid/);
  assert.throws(() => nextOccurrence({ ...weekly([2]), time: '25:99' }, 0), /not valid/);
  assert.throws(() => nextOccurrence(null, 0), /not valid/);
});
