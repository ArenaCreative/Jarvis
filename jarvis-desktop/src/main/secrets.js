'use strict';

// Keys and tokens the user types in Settings > Connections. Each value is encrypted with the operating
// system's secure storage through Electron's safeStorage (Windows DPAPI, the macOS Keychain, or the Linux
// keyring), so a copied file is useless on another computer or account. The file lives in the private
// data folder, never in the project.
//
// When secure storage is not available (some Linux setups) values are kept readable by the user only and
// encrypted() says false, so the settings window can say so plainly.
//
// Integrations read their keys from process.env, so injectEnv() copies the stored keys there. A real
// environment variable always wins over a stored key.

const fs = require('node:fs');
const path = require('node:path');

const KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

function createSecretStore({ file, safeStorage = null } = {}) {
  const canEncrypt = () => {
    try { return Boolean(safeStorage?.isEncryptionAvailable?.()); } catch { return false; }
  };

  function readAll() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return raw && typeof raw === 'object' && raw.items && typeof raw.items === 'object' ? raw.items : {};
    } catch {
      return {};
    }
  }

  function writeAll(items) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, items }, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  const checkKey = (key) => {
    if (!KEY_RE.test(String(key))) throw new Error('Not a valid key name.');
  };

  return {
    encrypted: canEncrypt,
    keys: () => Object.keys(readAll()),
    has: (key) => Object.prototype.hasOwnProperty.call(readAll(), key),
    get(key) {
      const item = readAll()[key];
      if (!item || typeof item.v !== 'string') return '';
      try {
        return item.e ? safeStorage.decryptString(Buffer.from(item.v, 'base64')) : Buffer.from(item.v, 'base64').toString('utf8');
      } catch {
        return ''; // copied from another computer or account: unreadable, so treated as not set
      }
    },
    set(key, value) {
      checkKey(key);
      const text = String(value ?? '').trim();
      if (!text) return this.delete(key);
      if (text.length > 4000) throw new Error('That value is too long.');
      const items = readAll();
      const enc = canEncrypt();
      items[key] = { e: enc, v: (enc ? safeStorage.encryptString(text) : Buffer.from(text, 'utf8')).toString('base64') };
      writeAll(items);
      return undefined;
    },
    delete(key) {
      const items = readAll();
      if (key in items) { delete items[key]; writeAll(items); }
    },
  };
}

/** Puts every stored key into process.env unless a real environment variable already sets it. */
function injectEnv(store, env = process.env) {
  for (const key of store.keys()) {
    if (env[key]) continue;
    const value = store.get(key);
    if (value) env[key] = value;
  }
}

module.exports = { createSecretStore, injectEnv, KEY_RE };
