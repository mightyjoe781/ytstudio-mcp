import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const CONFIG_DIR = process.env.YTSTUDIO_CONFIG_DIR ?? join(homedir(), ".config", "ytstudio-mcp");
export const TOKEN_FILE = join(CONFIG_DIR, "token.json");
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const LOGIN_HINT = "Ask the user to run `npm run login` in the ytstudio-mcp folder.";

export interface StoredLogin {
  client_id: string;
  client_secret: string;
  refresh_token: string;
}

export interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
}

export async function requestToken(params: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(TOKEN_URL, { method: "POST", body: new URLSearchParams(params) });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = `${body.error ?? `HTTP ${res.status}`}: ${body.error_description ?? "no details"}`;
    if (body.error === "invalid_grant") {
      throw new Error(
        `Google login expired or was revoked (${reason}). ${LOGIN_HINT} ` +
          "If this happens every 7 days, the Google Cloud app is still in Testing: publish it to Production.",
      );
    }
    throw new Error(`Google token request failed (${reason})`);
  }
  return body;
}

export async function saveLogin(login: StoredLogin): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${TOKEN_FILE}.tmp`;
  await writeFile(tmp, JSON.stringify(login, null, 2), { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, TOKEN_FILE);
}

let cached: { token: string; refreshToken: string; expiresAt: number } | undefined;

/** Re-reads the login file each time, so a new login works without restarting the server. */
export async function getAccessToken(): Promise<string> {
  let login: StoredLogin;
  try {
    login = JSON.parse(await readFile(TOKEN_FILE, "utf8"));
  } catch {
    throw new Error(`Not logged in to YouTube. ${LOGIN_HINT}`);
  }
  if (cached && cached.refreshToken === login.refresh_token && Date.now() < cached.expiresAt) return cached.token;

  const res = await requestToken({ ...login, grant_type: "refresh_token" });
  cached = {
    token: res.access_token,
    refreshToken: login.refresh_token,
    expiresAt: Date.now() + (res.expires_in - 60) * 1000,
  };
  return cached.token;
}
