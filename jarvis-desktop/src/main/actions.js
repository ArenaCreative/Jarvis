'use strict';

// Changes Jarvis wants to make on the user's behalf (calendar events, Monday
// tasks, ...). A tool only *proposes*: the user sees a card and must approve
// it (button or a spoken/typed "yes") before execute() runs. A completed
// action may offer undo().

const { randomUUID } = require('node:crypto');

/**
 * @typedef {object} ActionResult
 * @property {string} doneTitle    card title once done, e.g. "Added: Dentist"
 * @property {string} [spoken]     what Jarvis says once done
 * @property {string} [memory]     note added to the conversation history
 * @property {string} [text]       full result shown on the card (e.g. a Hermes report)
 * @property {string} [link]       URL to open the result
 * @property {string} [linkLabel]
 * @property {() => Promise<void>} [undo]
 * @property {string} [undoneTitle]
 */

// An unanswered card stops being approvable after this long, so a much later
// "ok" (or a stray click) cannot run a change the user has forgotten about.
const PENDING_TTL_MS = 2 * 60_000;

/**
 * @param {(channel: string, payload: object) => void} send
 * @param {{ now?: () => number, ttlMs?: number }} [options] clock and expiry, overridable for tests
 */
function createActionRegistry(send, { now = Date.now, ttlMs = PENDING_TTL_MS } = {}) {
  const pending = new Map(); // id → { execute, expiresAt }
  const undos = new Map(); // id → { undo, undoneTitle }

  /**
   * Shows an approval card; nothing happens until confirm(id).
   * `choices` ([{ id, label, checked }]) become checkboxes on the card; execute({ selected }) gets the ids
   * ticked when the user approved (the defaults when approved from the phone or by a spoken "yes").
   * `ttl` overrides how long the card stays approvable (meeting notes take longer to read).
   * @param {{ heading: string, title: string, details: string[], confirmLabel?: string, choices?: { id: string, label: string, checked: boolean }[], ttl?: number, execute: (o: { selected: string[] }) => Promise<ActionResult> }} action
   * @returns {string} id
   */
  function propose({ heading, title, details, confirmLabel = 'Approve', choices = [], ttl = ttlMs, execute, onCancel }) {
    const id = randomUUID();
    pending.set(id, { execute, expiresAt: now() + ttl, choices, onCancel });
    send('jarvis:confirm', { id, heading, title, details: details.filter(Boolean), confirmLabel, ...(choices.length ? { choices } : {}), ttlMs: ttl });
    return id;
  }

  async function confirm(id, picked) {
    const entry = pending.get(id);
    if (!entry) throw new Error('That request is no longer pending.');
    pending.delete(id);
    if (now() > entry.expiresAt) throw new Error('That request expired. Ask me again if you still want it.');
    const known = new Set(entry.choices.map((c) => c.id));
    const selected = Array.isArray(picked)
      ? picked.filter((p) => known.has(p))
      : entry.choices.filter((c) => c.checked).map((c) => c.id);
    const { undo, undoneTitle, ...result } = await entry.execute({ selected });
    if (undo) undos.set(id, { undo, undoneTitle: undoneTitle || 'Undone' });
    return { ...result, canUndo: Boolean(undo) };
  }

  function cancel(id) {
    const entry = pending.get(id);
    pending.delete(id);
    try { entry?.onCancel?.(); } catch { /* best effort */ }
  }

  async function undo(id) {
    const entry = undos.get(id);
    if (!entry) throw new Error('Nothing to undo.');
    undos.delete(id);
    await entry.undo();
    return { undoneTitle: entry.undoneTitle };
  }

  /** True while the card can still be confirmed (not answered, not cancelled, not expired). */
  const isPending = (id) => pending.has(id) && now() <= pending.get(id).expiresAt;

  return { propose, confirm, cancel, undo, isPending };
}

module.exports = { createActionRegistry };
