// The weather, local time and calendar cards across the top of the window (the Clockify card is deck.js).
// The clock ticks on the second; weather comes from the main process
// (home location, cached there) and refreshes every 10 minutes.

const WEATHER_REFRESH_MS = 10 * 60_000;
const WEATHER_RETRY_MS = 60_000;

import { drawWeatherIcon } from './weather-icons.js';

const $ = (id) => document.getElementById(id);
const DAY_MS = 24 * 3600_000;

function renderClock(now) {
  const h24 = now.getHours();
  const h12 = h24 % 12 || 12;
  $('clock-hm').textContent = `${h12}:${String(now.getMinutes()).padStart(2, '0')}`;
  $('clock-ampm').textContent = h24 < 12 ? 'AM' : 'PM';
  $('clock-sec').textContent = String(now.getSeconds()).padStart(2, '0');
  $('clock-day').textContent = `${now.toLocaleDateString('en-US', { weekday: 'short' })} ${now.getDate()}`.toUpperCase();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  $('clock-dayfill').style.width = `${(Math.min(1, (now.getTime() - dayStart) / DAY_MS) * 100).toFixed(2)}%`; // how much of the day is gone
  $('date-day').textContent = String(now.getDate());
  $('date-month').textContent = now.toLocaleDateString('en-US', { month: 'long' });
  $('date-year').textContent = String(now.getFullYear());
  $('date-weekday').textContent = now.toLocaleDateString('en-US', { weekday: 'long' });
  renderCalendar(now);
}

// The sidebar calendar: a dial that fills with the month's progress, and this week's days (Mon-Sun).
let calendarDay = '';
function renderCalendar(now) {
  const key = now.toDateString();
  if (key === calendarDay) return; // only when the day changes
  calendarDay = key;
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const deg = Math.min(359.9, (360 * now.getDate()) / daysInMonth);
  const rad = (d) => (d * Math.PI) / 180;
  const R = 31;
  const x = R * Math.sin(rad(deg));
  const y = -R * Math.cos(rad(deg));
  const thursday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 4 - (now.getDay() || 7)); // ISO week number
  const weekNo = Math.ceil(((thursday - new Date(thursday.getFullYear(), 0, 1)) / DAY_MS + 1) / 7);
  $('cal-weekno').textContent = `WEEK ${weekNo}`;
  $('cal-arc').setAttribute('d', `M 0 ${-R} A ${R} ${R} 0 ${deg > 180 ? 1 : 0} 1 ${x.toFixed(2)} ${y.toFixed(2)}`);

  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
  const days = ['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((letter, i) => {
    const d = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i);
    const cell = document.createElement('span');
    if (d.toDateString() === key) cell.className = 'today';
    const l = document.createElement('b');
    l.textContent = letter;
    const n = document.createElement('i');
    n.textContent = String(d.getDate());
    cell.append(l, n);
    return cell;
  });
  $('cal-week').replaceChildren(...days);
}

function startClock() {
  const tick = () => {
    const now = new Date();
    renderClock(now);
    setTimeout(tick, 1000 - now.getMilliseconds() + 5); // stay on the second boundary
  };
  tick();
}

const weekday = (isoDate) => new Date(`${isoDate}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short' }).toUpperCase();
const sentence = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const hourLabel = (h) => `${h % 12 || 12}${h < 12 ? 'am' : 'pm'}`;

function renderWeather({ place, now, days, rainPeak }) {
  const today = days[0];
  $('wx-place').textContent = place.name;
  $('wx-temp').textContent = String(now.temp);
  $('wx-hi').textContent = today ? String(today.high) : '--';
  $('wx-lo').textContent = today ? String(today.low) : '--';
  $('wx-feels').textContent = `${now.feels}°`;
  const rain = today ? today.rain : 0;
  $('wx-rain').textContent = rain > 0 && rainPeak && rainPeak.prob > 0 ? `${rainPeak.prob}% at ${hourLabel(rainPeak.hour)}` : `${rain}%`;
  $('wx-cond').textContent = sentence(now.condition);
  drawWeatherIcon($('wx-icon'), now.code, now.condition);
  $('wx-days').replaceChildren(...days.map((d) => {
    const li = document.createElement('li');
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('viewBox', '0 0 48 48');
    icon.setAttribute('class', 'fc-ico');
    drawWeatherIcon(icon, d.code, d.condition);
    const text = document.createElement('span');
    text.textContent = `${weekday(d.date)} ${d.high}/${d.low}°`;
    li.title = sentence(d.condition);
    li.append(icon, text);
    return li;
  }));
  $('weather').classList.remove('unavailable');
}

async function refreshWeather() {
  let next = WEATHER_REFRESH_MS;
  try {
    const res = await window.jarvis.weather();
    if (!res.ok) throw new Error(res.error);
    renderWeather(res);
  } catch (err) {
    $('weather').classList.add('unavailable');
    $('wx-cond').textContent = 'Weather unavailable';
    $('wx-days').replaceChildren();
    $('weather').title = String(err.message || err);
    next = WEATHER_RETRY_MS;
  }
  setTimeout(refreshWeather, next);
}

export function startInfoBar() {
  startClock();
  refreshWeather();
}
