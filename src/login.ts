/** Browser login, from the terminal (npm run login [-- client_secret.json]) or the youtube_login tool. */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile, readdir, stat } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR, readLogin, requestToken } from "./auth.ts";
import { loginFolders, saveChannel, toChannel } from "./channels.ts";

const SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl";
const TIMEOUT_MS = 5 * 60_000;
/** Chat apps give up on slow tools, so the login tool answers before that and finishes in the background. */
const CHAT_WAIT_MS = 45_000;

interface Client {
  client_id: string;
  client_secret: string;
}

async function readClientFile(path: string): Promise<Client> {
  const raw = await readFile(path, "utf8").catch(() => {
    throw new Error(`Cannot read ${path}. See "Setup" in README.md for how to create it.`);
  });
  let client: any;
  try {
    client = JSON.parse(raw).installed;
  } catch {
    // The parser's own message can quote part of the secret.
    throw new Error(`${path} is not valid JSON. Download it again.`);
  }
  if (!client?.client_id || !client?.client_secret) {
    throw new Error(`${path} is not a "Desktop app" OAuth client file.`);
  }
  return client;
}

/** The JSON file is only needed once: after that its details are saved with the login. */
export async function findClient(path?: string, downloads = join(homedir(), "Downloads")): Promise<Client> {
  if (path) return readClientFile(path);
  for (const folder of await loginFolders()) {
    const saved = await readLogin(folder);
    if (saved?.client_id && saved.client_secret) return saved;
  }

  const files = [join(CONFIG_DIR, "client_secret.json")];
  const names = await readdir(downloads).catch(() => []);
  files.push(...names.filter((name) => /^client_secret.*\.json$/.test(name)).map((name) => join(downloads, name)));
  const found: { file: string; modified: number }[] = [];
  for (const file of files) {
    const info = await stat(file).catch(() => undefined);
    if (info?.isFile()) found.push({ file, modified: info.mtimeMs });
  }
  found.sort((a, b) => b.modified - a.modified);
  if (!found.length) {
    throw new Error(
      "The first login needs a Google client file. Create a Desktop app OAuth client in the Google Cloud console " +
        "(see Setup in README.md), download its JSON to Downloads, then log in again.",
    );
  }
  return readClientFile(found[0].file);
}

/** Exchange Google's code for a login, check it reaches a channel, and save it. Returns the channel name. */
async function finishLogin(client: Client, code: string, verifier: string, redirectUri: string): Promise<string> {
  const token = await requestToken({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    client_id: client.client_id,
    client_secret: client.client_secret,
  });
  if (!token.refresh_token) throw new Error("Google did not return a refresh token. Run the login again.");

  const res = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", {
    headers: { authorization: `Bearer ${token.access_token}` },
    signal: AbortSignal.timeout(30_000),
  });
  const body: any = await res.json();
  if (!res.ok) throw new Error(`YouTube rejected the login: ${body.error?.message ?? `HTTP ${res.status}`}`);
  const channel = body.items?.[0];
  if (!channel) throw new Error("That account has no YouTube channel. Log in again and pick the channel account.");

  const { client_id, client_secret } = client;
  await saveChannel({ client_id, client_secret, refresh_token: token.refresh_token }, toChannel(channel));
  return channel.snippet.title;
}

let current: Server | undefined;

/** Open Google's login page. `done` resolves to the channel name once the user finishes. */
export async function startLogin(client: Client): Promise<{ url: string; done: Promise<string> }> {
  // Only the newest login counts, so an abandoned one cannot complete later.
  current?.close();
  current?.closeAllConnections();

  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const server = createServer();
  current = server;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const url = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent",
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  })}`;

  const done = new Promise<string>((resolve, reject) => {
    let answered = false;
    const timer = setTimeout(() => {
      reject(new Error("Login timed out after 5 minutes."));
      server.close();
    }, TIMEOUT_MS);
    server.on("close", () => {
      clearTimeout(timer);
      if (!answered) reject(new Error("This login was replaced by a newer one."));
    });
    server.on("request", async (req, res) => {
      const query = new URLSearchParams(req.url?.split("?")[1]);
      // Ignore favicon requests and anything that did not come from our own login.
      if (answered || query.get("state") !== state) {
        res.writeHead(404).end();
        return;
      }
      answered = true;
      const show = (text: string) =>
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8", connection: "close" }).end(text);
      try {
        const code = query.get("code");
        if (!code) throw new Error(`Google refused the login: ${query.get("error")}`);
        const channel = await finishLogin(client, code, verifier, redirectUri);
        show(`Logged in to "${channel}". You can close this tab.`);
        resolve(channel);
      } catch (err) {
        show(`Login failed: ${(err as Error).message}`);
        reject(err);
      } finally {
        server.close();
      }
    });
  });
  done.catch(() => {}); // Callers may stop waiting; the browser page shows the outcome either way.

  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  spawn(opener, [url], { stdio: "ignore" }).on("error", () => {});
  return { url, done };
}

export async function loginFromChat(waitMs = CHAT_WAIT_MS) {
  const { done } = await startLogin(await findClient());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const channel = await Promise.race([
    done,
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), waitMs);
    }),
  ]).finally(() => clearTimeout(timer));
  if (channel !== undefined) return { logged_in: true, channel };
  return {
    logged_in: false,
    note:
      "A Google login page is open in the user's browser. Ask them to finish it within 5 minutes. Google will warn " +
      "that the app is unverified: Advanced, then Go to ytstudio-mcp. Then carry on; do not call youtube_login again.",
  };
}

if (import.meta.main) {
  try {
    const { url, done } = await startLogin(await findClient(process.argv[2]));
    console.log(`Opening your browser. If nothing happens, open this URL:\n\n${url}\n`);
    console.log(`Logged in to "${await done}". Saved in ${CONFIG_DIR}`);
    process.exit(0);
  } catch (err) {
    console.error(`Login failed: ${(err as Error).message}`);
    process.exit(1);
  }
}
