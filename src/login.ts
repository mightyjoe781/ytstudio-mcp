/** One-time browser login: npm run login [-- path/to/client_secret.json] */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { CONFIG_DIR, TOKEN_FILE, requestToken, saveLogin } from "./auth.ts";

const SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl";
const TIMEOUT_MS = 5 * 60_000;

async function main(): Promise<void> {
  const secretPath = process.argv[2] ?? join(CONFIG_DIR, "client_secret.json");
  const raw = await readFile(secretPath, "utf8").catch(() => {
    throw new Error(`Cannot read ${secretPath}. See "Setup" in README.md for how to create it.`);
  });
  let client: any;
  try {
    client = JSON.parse(raw).installed;
  } catch {
    // The parser's own message can quote part of the secret.
    throw new Error(`${secretPath} is not valid JSON. Download it again.`);
  }
  if (!client?.client_id || !client?.client_secret) {
    throw new Error(`${secretPath} is not a "Desktop app" OAuth client file.`);
  }

  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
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

  const codePromise = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Login timed out after 5 minutes.")), TIMEOUT_MS);
    server.on("request", (req, res) => {
      const query = new URLSearchParams(req.url?.split("?")[1]);
      // Ignore favicon requests and anything that did not come from our own login.
      if (query.get("state") !== state) {
        res.writeHead(404).end();
        return;
      }
      clearTimeout(timer);
      const code = query.get("code");
      res.writeHead(200, { "content-type": "text/plain", connection: "close" });
      res.end(code ? "Google responded. You can close this tab and go back to the terminal." : "Login was cancelled.");
      if (code) resolve(code);
      else reject(new Error(`Google refused the login: ${query.get("error")}`));
    });
  });

  console.log(`Opening your browser. If nothing happens, open this URL:\n\n${authUrl}\n`);
  if (process.platform === "darwin") spawn("open", [authUrl], { stdio: "ignore" }).on("error", () => {});
  else if (process.platform === "linux") spawn("xdg-open", [authUrl], { stdio: "ignore" }).on("error", () => {});

  const code = await codePromise.finally(() => server.close());
  const token = await requestToken({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    client_id: client.client_id,
    client_secret: client.client_secret,
  });
  if (!token.refresh_token) throw new Error("Google did not return a refresh token. Run the login again.");

  // Confirm the login reaches a channel before saving it.
  const res = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", {
    headers: { authorization: `Bearer ${token.access_token}` },
    signal: AbortSignal.timeout(30_000),
  });
  const body: any = await res.json();
  if (!res.ok) throw new Error(`YouTube rejected the login: ${body.error?.message ?? `HTTP ${res.status}`}`);
  const channel = body.items?.[0];
  if (!channel) throw new Error("That account has no YouTube channel. Log in again and pick the channel account.");

  await saveLogin({
    client_id: client.client_id,
    client_secret: client.client_secret,
    refresh_token: token.refresh_token,
  });
  console.log(`Logged in to "${channel.snippet.title}". Saved to ${TOKEN_FILE}`);
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(`Login failed: ${err.message}`);
    process.exit(1);
  },
);
