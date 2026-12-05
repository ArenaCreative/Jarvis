import { join } from "node:path";
import { STATE_DIR } from "./config.ts";
import { authorize, getAccessToken, readToken, type GoogleService } from "./google-auth.ts";

// Google Tasks for Jarvis's shopping lists: one Tasks list per shopping list, one checkbox task
// per item, so the list shows up in the Google Tasks app on the user's phone.
// Google Keep has no API for personal Gmail accounts, which is why this is Tasks.
// Uses its own token (tasks scope: Google Tasks only, nothing else in the account), like Calendar.

const API = "https://tasks.googleapis.com/tasks/v1";
export const TASKS_SCOPE = "https://www.googleapis.com/auth/tasks";

const GOOGLE_TASKS: GoogleService = {
  name: "Google Tasks",
  scope: TASKS_SCOPE,
  tokenPath: join(STATE_DIR, "tasks-token.json"),
  reconnect: "npm run jarvis -- gtasks-auth",
};

const MAX_TITLE = 100;
const MAX_ITEM = 200;
const MAX_ITEMS = 100;
const MAX_URL = 2000;

// ---------------------------------------------------------------------------
// Pure: validating a shopping list
// ---------------------------------------------------------------------------

export type ShoppingInput = { title: string; items: string[]; recipeUrl?: string; recipeTitle?: string };
export type ShoppingList = { title: string; items: string[]; recipe: { title: string; url: string } | null };

const clean = (value: unknown, max: number) =>
  String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

/** Validates and tidies a list: title, 1–100 distinct items, an optional http(s) recipe link. */
export function buildShoppingList(input: ShoppingInput): ShoppingList {
  const title = clean(input?.title, MAX_TITLE) || "Shopping list";
  if (!Array.isArray(input?.items)) throw new Error("items must be a list.");
  const seen = new Set<string>();
  const items: string[] = [];
  for (const raw of input.items) {
    const item = clean(raw, MAX_ITEM).replace(/^[-*•☐\[\]\s]+/, "");
    const key = item.toLowerCase();
    if (!item || seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }
  if (!items.length) throw new Error("The shopping list has no items.");
  if (items.length > MAX_ITEMS) throw new Error(`A list can hold at most ${MAX_ITEMS} items.`);
  let recipe: ShoppingList["recipe"] = null;
  if (input.recipeUrl) {
    let url: URL;
    try {
      url = new URL(String(input.recipeUrl));
    } catch {
      throw new Error("The recipe link is not a valid URL.");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("The recipe link must be http or https.");
    if (url.href.length > MAX_URL) throw new Error("The recipe link is too long.");
    recipe = { title: clean(input.recipeTitle, MAX_TITLE) || "Recipe", url: url.href };
  }
  return { title, items, recipe };
}

// ---------------------------------------------------------------------------
// Google Tasks API
// ---------------------------------------------------------------------------

export function tasksConnected(): boolean {
  return readToken(GOOGLE_TASKS) !== null;
}

export async function connectTasks(): Promise<void> {
  await authorize(GOOGLE_TASKS);
}

async function tasksRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await getAccessToken(GOOGLE_TASKS);
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 401) throw new Error(`Google Tasks rejected the stored sign-in. Run:  ${GOOGLE_TASKS.reconnect}`);
    if (res.status === 403 && /accessNotConfigured|has not been used|is disabled/i.test(text)) {
      throw new Error("The Google Tasks API is not enabled for your Google Cloud project. Enable it at https://console.cloud.google.com/apis/library/tasks.googleapis.com and try again.");
    }
    throw new Error(`Google Tasks request failed (${res.status}): ${text.slice(0, 300)}`);
  }
  return JSON.parse(text) as T;
}

/**
 * Creates the list and its tasks, in order (each inserted after the previous one).
 * The recipe link, if any, is the first task, with the URL in its notes (tap it on the phone).
 */
export async function createShoppingList(input: ShoppingInput): Promise<{ listId: string; title: string; count: number }> {
  const list = buildShoppingList(input);
  const created = await tasksRequest<{ id: string; title: string }>("/users/@me/lists", {
    method: "POST",
    body: JSON.stringify({ title: list.title }),
  });
  const listPath = `/lists/${encodeURIComponent(created.id)}/tasks`;
  const rows: Array<{ title: string; notes?: string }> = [
    ...(list.recipe ? [{ title: `Recipe: ${list.recipe.title}`, notes: list.recipe.url }] : []),
    ...list.items.map((title) => ({ title })),
  ];
  let previous: string | null = null;
  try {
    for (const row of rows) {
      const q: string = previous ? `?previous=${encodeURIComponent(previous)}` : "";
      const task: { id: string } = await tasksRequest<{ id: string }>(`${listPath}${q}`, { method: "POST", body: JSON.stringify(row) });
      previous = task.id;
    }
  } catch (err) {
    await deleteList(created.id).catch(() => {}); // never leave a half-filled list behind
    throw err;
  }
  return { listId: created.id, title: created.title, count: list.items.length };
}

export async function deleteList(id: string): Promise<void> {
  if (!/^[\w-]{1,200}$/.test(id)) throw new Error("Invalid list id.");
  await tasksRequest<void>(`/users/@me/lists/${encodeURIComponent(id)}`, { method: "DELETE" });
}
