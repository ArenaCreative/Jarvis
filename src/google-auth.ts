import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { config, ensureStateDir } from "./config.ts";

// Google sign-in shared by Gmail and Calendar. Each service keeps its own
// token file and scope, so Gmail stays read-only and Calendar access can be
// granted or removed on its own.

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";

export type StoredToken = {
  access_token: string;
  refresh_token?: string;
  expires_at: number;
  scope?: string;
};

/** Which Google service a token is for: its scope, where it lives, and how to reconnect. */
export type GoogleService = {
  name: string; // "Gmail", "Google Calendar"
  scope: string;
  tokenPath: string;
  reconnect: string; // command shown when sign-in is needed
};

export function readToken(service: GoogleService): StoredToken | null {
  if (!existsSync(service.tokenPath)) return null;
  try {
    return JSON.parse(readFileSync(service.tokenPath, "utf8")) as StoredToken;
  } catch {
    return null;
  }
}

function saveToken(service: GoogleService, token: StoredToken): void {
  ensureStateDir();
  writeFileSync(service.tokenPath, `${JSON.stringify(token, null, 2)}\n`, "utf8");
}

function base64url(input: Buffer): string {
  return input.toString("base64url");
}

async function postForm(url: string, form: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // fall through to the error below
  }
  if (!res.ok) {
    const detail = typeof parsed.error_description === "string"
      ? parsed.error_description
      : String(parsed.error ?? text.slice(0, 300));
    throw new Error(`Google token request failed (${res.status}): ${detail}`);
  }
  return parsed;
}

function openBrowser(url: string): void {
  // Not `cmd /c start`: cmd treats "&" as a command separator, which cut the
  // OAuth URL off after its first query parameter.
  const child = process.platform === "win32"
    ? spawn("rundll32", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore" })
    : process.platform === "darwin"
      ? spawn("open", [url], { detached: true, stdio: "ignore" })
      : spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
  child.on("error", () => {
    // The URL is printed anyway, so the user can paste it manually.
  });
  child.unref();
}

/**
 * One-time browser sign-in using Google's installed-app loopback flow (PKCE).
 * Saves the token for `service` and returns its access token.
 */
export async function authorize(service: GoogleService): Promise<string> {
  const { clientId, clientSecret, port } = config.google;
  if (!clientId || !clientSecret) {
    throw new Error(
      "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are missing.\n" +
        "Create an OAuth client (type: Desktop app) in Google Cloud Console and put both values in .env.",
    );
  }

  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  const state = base64url(randomBytes(16));

  const authUrl = new URL(AUTH_URL);
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", service.scope);
  authUrl.searchParams.set("access_type", "offline");
  authUrl.searchParams.set("prompt", "consent");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  const code = await new Promise<string>((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", redirectUri);
      if (url.pathname !== "/callback") {
        res.writeHead(404).end("Not found");
        return;
      }
      const returnedState = url.searchParams.get("state");
      const returnedCode = url.searchParams.get("code");
      const error = url.searchParams.get("error");

      const finish = (body: string, status = 200) => {
        res.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(body);
      };

      if (error) {
        finish(`<h2>Sign-in cancelled</h2><p>${error.replace(/[<>&"]/g, "")}</p>`, 400);
        server.close();
        reject(new Error(`Google returned: ${error}`));
        return;
      }
      if (returnedState !== state || !returnedCode) {
        finish("<h2>Invalid callback</h2><p>State mismatch. Try again.</p>", 400);
        server.close();
        reject(new Error("OAuth state mismatch — sign-in was not completed safely."));
        return;
      }
      finish(
        "<body style=\"font-family:system-ui;padding:3rem;background:#0b1020;color:#dbe7ff\">" +
          `<h2>Jarvis is connected to ${service.name}.</h2><p>You can close this tab.</p></body>`,
      );
      server.close();
      resolve(returnedCode);
    });

    server.on("error", (err: NodeJS.ErrnoException) => {
      reject(
        new Error(
          err.code === "EADDRINUSE"
            ? `Port ${port} is busy. Set JARVIS_OAUTH_PORT in .env to something else and retry.`
            : `Could not start the local sign-in server: ${err.message}`,
        ),
      );
    });

    server.listen(port, "127.0.0.1", () => {
      console.log(`\nOpening Google sign-in for ${service.name} in your browser…\n`);
      console.log("If it does not open, paste this URL:\n");
      console.log(`  ${authUrl.toString()}\n`);
      openBrowser(authUrl.toString());
    });
  });

  const token = await postForm(TOKEN_URL, {
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
    code_verifier: verifier,
  });

  const accessToken = String(token.access_token ?? "");
  const refreshToken = typeof token.refresh_token === "string" ? token.refresh_token : undefined;
  if (!accessToken || !refreshToken) {
    throw new Error("Google did not return a refresh token. Remove access at myaccount.google.com/permissions and retry.");
  }
  saveToken(service, {
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_at: Date.now() + Number(token.expires_in ?? 3600) * 1000,
    scope: typeof token.scope === "string" ? token.scope : service.scope,
  });
  return accessToken;
}

/** A valid access token for `service`, refreshing it when it is about to expire. */
export async function getAccessToken(service: GoogleService): Promise<string> {
  const token = readToken(service);
  if (!token) {
    throw new Error(`${service.name} is not connected yet.\nRun:  ${service.reconnect}`);
  }
  if (Date.now() < token.expires_at - 60_000) return token.access_token;
  if (!token.refresh_token) {
    throw new Error(`The stored ${service.name} token expired and cannot be refreshed.\nRun:  ${service.reconnect}`);
  }

  const refreshed = await postForm(TOKEN_URL, {
    client_id: config.google.clientId,
    client_secret: config.google.clientSecret,
    refresh_token: token.refresh_token,
    grant_type: "refresh_token",
  });

  const accessToken = String(refreshed.access_token ?? "");
  if (!accessToken) throw new Error(`Google did not return a new access token. Run:  ${service.reconnect}`);

  saveToken(service, {
    access_token: accessToken,
    refresh_token: token.refresh_token,
    expires_at: Date.now() + Number(refreshed.expires_in ?? 3600) * 1000,
    scope: token.scope,
  });
  return accessToken;
}
