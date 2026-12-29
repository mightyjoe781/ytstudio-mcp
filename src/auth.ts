import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// `||` so an empty variable cannot put the login file in the current folder.
export const CONFIG_DIR = process.env.YTSTUDIO_CONFIG_DIR || join(homedir(), ".config", "ytstudio-mcp");
export const TOKEN_FILE = join(CONFIG_DIR, "token.json");
const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const LOGIN_HINT = "Use the youtube_login tool, or ask the user to run `npm run login` in the ytstudio-mcp folder.";

export interface StoredLogin {
  client_id: string;
  client_secret: string;
  refresh_token: string;
}

/** Which login the current tool call uses. The title is only set when several channels are logged in. */
interface ActiveLogin {
  folder: string;
  title?: string;
}
const active = new AsyncLocalStorage<ActiveLogin>();
/** Run work with one channel's login and footer, including anything it leaves running in the background. */
export const useLogin = <T>(login: ActiveLogin, work: () => Promise<T>): Promise<T> => active.run(login, work);
export const activeLogin = (): ActiveLogin => active.getStore() ?? { folder: CONFIG_DIR };

export class LoginExpiredError extends Error {}

export interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
}

export async function requestToken(params: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(30_000),
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = `${body.error ?? `HTTP ${res.status}`}: ${body.error_description ?? "no details"}`;
    if (body.error === "invalid_grant") {
      throw new LoginExpiredError(
        `Google login expired or was revoked (${reason}). ${LOGIN_HINT} ` +
          "If this happens every 7 days, the Google Cloud app is still in Testing: publish it to Production.",
      );
    }
    throw new Error(`Google token request failed (${reason})`);
  }
  return body;
}

export async function saveLogin(login: StoredLogin, folder = CONFIG_DIR): Promise<void> {
  const file = join(folder, "token.json");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  // The mode only applies to new files, so a leftover one must go first.
  await rm(tmp, { force: true });
  await writeFile(tmp, JSON.stringify(login, null, 2), { mode: 0o600, flag: "wx" });
  await rename(tmp, file);
}

export async function readLogin(folder = activeLogin().folder): Promise<StoredLogin | undefined> {
  try {
    return JSON.parse(await readFile(join(folder, "token.json"), "utf8"));
  } catch {
    return undefined;
  }
}

const cache = new Map<string, { token: string; expiresAt: number }>();

/** Re-reads the login file each time, so a new login works without restarting the server. */
export async function getAccessToken(): Promise<string> {
  const login = await readLogin();
  if (!login) throw new Error(`Not logged in to YouTube. ${LOGIN_HINT}`);
  const cached = cache.get(login.refresh_token);
  if (cached && Date.now() < cached.expiresAt) return cached.token;

  const res = await requestToken({ ...login, grant_type: "refresh_token" });
  cache.set(login.refresh_token, { token: res.access_token, expiresAt: Date.now() + (res.expires_in - 60) * 1000 });
  return res.access_token;
}
