'use strict';

// Weather from Open-Meteo (free, no key). One fetch gives structured data used
// by the get_weather tool (as text for the model) and the HUD's weather panel.

const WEATHER_CODES = {
  0: 'clear', 1: 'mostly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'freezing fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 61: 'light rain', 63: 'rain', 65: 'heavy rain',
  66: 'freezing rain', 67: 'heavy freezing rain', 71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains',
  80: 'light showers', 81: 'showers', 82: 'heavy showers', 85: 'snow showers', 86: 'heavy snow showers',
  95: 'thunderstorms', 96: 'thunderstorms with hail', 99: 'severe thunderstorms with hail',
};
const REQUEST_TIMEOUT_MS = 15_000;
const US_STATES = { nc: 'north carolina', sc: 'south carolina', va: 'virginia', ny: 'new york', ca: 'california', tx: 'texas', fl: 'florida', ga: 'georgia', wa: 'washington' };

async function getJson(url, signal) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const res = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

/** "Raleigh, NC" → best matching place. Open-Meteo searches by name only, so the rest picks among matches. */
async function geocode(location, signal) {
  const [name, ...rest] = location.split(',').map((s) => s.trim()).filter(Boolean);
  const hint = rest.join(' ').toLowerCase();
  const data = await getJson(`https://geocoding-api.open-meteo.com/v1/search?count=10&language=en&name=${encodeURIComponent(name)}`, signal);
  const places = data.results || [];
  if (!places.length) throw new Error(`Couldn't find a place called "${location}".`);
  const wanted = US_STATES[hint] || hint;
  return places.find((p) => wanted && [p.admin1, p.country, p.country_code].some((v) => String(v || '').toLowerCase().includes(wanted))) || places[0];
}

const condition = (code) => WEATHER_CODES[code] || 'unknown';

/** The hour of today (0-23) with the highest chance of rain, and that chance. Null when the hourly data is missing. */
function peakRain(hourly, today) {
  if (!hourly?.time || !hourly.precipitation_probability) return null;
  let best = null;
  hourly.time.forEach((t, i) => {
    if (!String(t).startsWith(today)) return;
    const prob = hourly.precipitation_probability[i];
    if (typeof prob === 'number' && (!best || prob > best.prob)) best = { hour: Number(String(t).slice(11, 13)), prob };
  });
  return best;
}

/** Current conditions and a 3-day forecast (Fahrenheit, mph, inches). */
async function fetchWeather(location, signal) {
  const place = await geocode(location, signal);
  const q = new URLSearchParams({
    latitude: place.latitude,
    longitude: place.longitude,
    current: 'temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max',
    hourly: 'precipitation_probability',
    temperature_unit: 'fahrenheit',
    wind_speed_unit: 'mph',
    precipitation_unit: 'inch',
    timezone: 'auto',
    forecast_days: '3',
  });
  const w = await getJson(`https://api.open-meteo.com/v1/forecast?${q}`, signal);
  const c = w.current;
  const rainPeak = peakRain(w.hourly, w.daily.time[0]);
  return {
    place: { name: place.name, region: place.admin1 || '', country: place.country_code || '' },
    now: {
      time: c.time,
      temp: Math.round(c.temperature_2m),
      feels: Math.round(c.apparent_temperature),
      humidity: c.relative_humidity_2m,
      wind: Math.round(c.wind_speed_10m),
      precip: c.precipitation,
      code: c.weather_code,
      condition: condition(c.weather_code),
    },
    rainPeak,
    days: w.daily.time.map((date, i) => ({
      date,
      code: w.daily.weather_code[i],
      condition: condition(w.daily.weather_code[i]),
      high: Math.round(w.daily.temperature_2m_max[i]),
      low: Math.round(w.daily.temperature_2m_min[i]),
      rain: w.daily.precipitation_probability_max[i] ?? 0,
    })),
  };
}

/** Text for the model. Plain "°" (the user's rule: say "degrees", not "degrees Fahrenheit"); the unit is stated once. */
function formatWeather({ place, now, days }) {
  const label = [place.name, place.region, place.country].filter(Boolean).join(', ');
  return [
    `Weather for ${label} (local time ${now.time}; all temperatures are Fahrenheit):`,
    `Now: ${now.temp}° (feels like ${now.feels}°), ${now.condition}, humidity ${now.humidity}%, wind ${now.wind} mph, precipitation ${now.precip} in.`,
    ...days.map((d) => `${d.date}: ${d.condition}, high ${d.high}°, low ${d.low}°, ${d.rain}% chance of rain.`),
  ].join('\n');
}

module.exports = { fetchWeather, formatWeather, WEATHER_CODES };
