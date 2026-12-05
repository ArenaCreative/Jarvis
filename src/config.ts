import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Private files live outside OneDrive in ~/.jarvis-data/inbox (JARVIS_DATA_DIR overrides, used by tests).
// Until jarvis-desktop's `npm run move-data` has run, the old in-repo .env and .jarvis/ are used.
const DATA_ROOT = process.env.JARVIS_DATA_DIR || join(homedir(), ".jarvis-data");
const LEGACY =
  !process.env.JARVIS_DATA_DIR &&
  !existsSync(join(DATA_ROOT, "inbox")) &&
  (existsSync(join(ROOT, ".jarvis")) || existsSync(join(ROOT, ".env")));
export const DATA_DIR = LEGACY ? ROOT : join(DATA_ROOT, "inbox"); // holds .env
export const STATE_DIR = LEGACY ? join(ROOT, ".jarvis") : join(DATA_DIR, "state");
export const TOKEN_PATH = join(STATE_DIR, "token.json");

function loadEnvFile(): void {
  const envPath = join(DATA_DIR, ".env");
  if (!existsSync(envPath)) return;
  try {
    process.loadEnvFile(envPath);
  } catch {
    // A malformed .env should not stop the tool; missing values are reported later.
  }
}

loadEnvFile();

function num(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const config = {
  google: {
    clientId: (process.env.GOOGLE_CLIENT_ID ?? "").trim(),
    clientSecret: (process.env.GOOGLE_CLIENT_SECRET ?? "").trim(),
    port: num(process.env.JARVIS_OAUTH_PORT, 8765),
  },
  ai: {
    key: (process.env.OPENAI_API_KEY ?? process.env.JARVIS_AI_KEY ?? "").trim(),
    // Default is the local OpenJarvis server, so email never leaves the PC unless a
    // hosted endpoint is set on purpose with JARVIS_AI_BASE_URL.
    baseUrl: (process.env.JARVIS_AI_BASE_URL || "http://127.0.0.1:8770/v1").replace(/\/+$/, ""),
    model: (process.env.JARVIS_AI_MODEL ?? "deepseek-v4-flash").trim(),
    // Local models can be much slower than hosted ones; allow a longer wait.
    timeoutMs: num(process.env.JARVIS_AI_TIMEOUT_MS, 90_000),
  },
  defaults: {
    days: num(process.env.JARVIS_DAYS, 3),
    max: num(process.env.JARVIS_MAX, 40),
  },
};

export function ensureStateDir(): void {
  mkdirSync(STATE_DIR, { recursive: true });
}

export function googleConfigured(): boolean {
  return Boolean(config.google.clientId && config.google.clientSecret);
}
