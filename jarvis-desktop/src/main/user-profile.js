'use strict';

// The user's profile (Settings > Profile): name, nicknames, standing rules. Stored as JSON in the private
// state folder (never in the project, never shipped). The home location is NOT stored here: it stays
// in settings.json (homeLocation) because weather and the daily update already read it from there.
//
// addressSuffix() is how Jarvis addresses the user in canned lines: ", boss" or "" (nothing is assumed).

const fs = require('node:fs');
const path = require('node:path');
const { statePath } = require('./paths');

const MAX_NAME = 60;
const MAX_NICKNAMES = 8;
const MAX_RULES = 1500;

const profilePath = () => statePath('profile.json');

const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, max);

/** "sir, boss ,chief" (or an array) to a short, de-duplicated list. */
function parseNicknames(value) {
  const parts = Array.isArray(value) ? value : String(value ?? '').split(',');
  const seen = new Set();
  const out = [];
  for (const p of parts) {
    const n = clean(p, MAX_NAME);
    if (n && !seen.has(n.toLowerCase())) { seen.add(n.toLowerCase()); out.push(n); }
    if (out.length >= MAX_NICKNAMES) break;
  }
  return out;
}

function normalize(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    name: clean(r.name, MAX_NAME),
    nicknames: parseNicknames(r.nicknames),
    rules: String(r.rules ?? '').replace(/\r\n/g, '\n').trim().slice(0, MAX_RULES),
  };
}

function read() {
  try { return normalize(JSON.parse(fs.readFileSync(profilePath(), 'utf8'))); } catch { return normalize({}); }
}

/** Saves the given fields over the stored profile and returns the result. */
function write(patch) {
  const next = normalize({ ...read(), ...(patch || {}) });
  const file = profilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, file);
  return next;
}

/** ", boss" for a canned line. A nickname if there are any, else the name, else nothing. */
function addressSuffix(profile = read(), random = Math.random) {
  const pool = profile.nicknames.length ? profile.nicknames : profile.name ? [profile.name] : [];
  return pool.length ? `, ${pool[Math.floor(random() * pool.length)]}` : '';
}

/** The part of the system prompt that carries the profile. */
function promptSection(profile = read()) {
  const lines = [];
  if (profile.name) lines.push(`The user's name is ${profile.name}.`);
  if (profile.nicknames.length) {
    lines.push(`They like being addressed as: ${profile.nicknames.join(', ')}. Use one now and then, not in every reply.`);
  }
  if (profile.rules) lines.push(`Standing rules the user wrote in their profile (always follow them):\n${profile.rules}`);
  return lines.join('\n');
}

module.exports = { read, write, normalize, parseNicknames, addressSuffix, promptSection, profilePath };
