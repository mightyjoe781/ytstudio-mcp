import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { call } from "./client.ts";
import { dir, fake, video } from "./fake.ts";

const { TOKEN_FILE, saveLogin } = await import("../src/auth.ts");
const ROOT = join(import.meta.dirname, "..");
const ID = "abcdefghijk";

/** Run the login script with a harmless stand-in for the browser. */
async function startLogin(clientFile: string) {
  const folder = await mkdtemp(join(tmpdir(), "ytstudio-login-"));
  for (const name of ["open", "xdg-open"]) {
    await writeFile(join(folder, name), "#!/bin/sh\n");
    await chmod(join(folder, name), 0o755);
  }
  const file = join(folder, "client.json");
  await writeFile(file, clientFile);
  const child = spawn(process.execPath, [join(ROOT, "src/login.ts"), file], {
    env: { ...process.env, YTSTUDIO_CONFIG_DIR: folder, PATH: `${folder}${delimiter}${process.env.PATH}` },
  });
  const login = { child, output: "", exited: new Promise((resolve) => child.on("close", resolve)) };
  child.stdout.on("data", (data) => (login.output += data));
  child.stderr.on("data", (data) => (login.output += data));
  return login;
}

function sendRaw(port: number, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let response = "";
    const socket = connect(port, "127.0.0.1", () => socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
    socket.on("data", (data) => (response += data)).on("end", () => resolve(response)).on("error", reject);
  });
}

test("login ignores malformed and forged callbacks", async () => {
  const login = await startLogin('{"installed":{"client_id":"a","client_secret":"b"}}');
  try {
    while (!/accounts\.google\.com\S+\n/.test(login.output)) await new Promise((r) => setTimeout(r, 20));
    const url = new URL(login.output.match(/https:\/\/accounts\.google\.com\S+/)![0]);
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    const redirect = new URL(url.searchParams.get("redirect_uri")!);
    assert.equal(redirect.hostname, "127.0.0.1");
    for (const path of ["//", "/", "/?code=stolen", "/?code=stolen&state=wrong"]) {
      assert.match(await sendRaw(Number(redirect.port), path), /^HTTP\/1\.1 404/, path);
    }
    assert.equal(login.child.exitCode, null);
  } finally {
    login.child.kill();
    await login.exited;
  }
});

test("a broken client file never prints the secret", async () => {
  const login = await startLogin('{"installed":{"client_secret":SECRETVALUE}}');
  await login.exited;
  assert.match(login.output, /not valid JSON/);
  assert.doesNotMatch(login.output, /SECRET/);
});

test("the login file is private even if a readable leftover exists", async () => {
  await writeFile(`${TOKEN_FILE}.tmp`, "", { mode: 0o644 });
  await saveLogin({ client_id: "id", client_secret: "secret", refresh_token: "refresh" });
  assert.equal((await stat(TOKEN_FILE)).mode & 0o777, 0o600);
});

test("an empty config variable falls back to the home folder", async () => {
  const child = spawn(process.execPath, ["-e", "import('./src/auth.ts').then((m) => console.log(m.TOKEN_FILE))"], {
    cwd: ROOT,
    env: { ...process.env, YTSTUDIO_CONFIG_DIR: "" },
  });
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  await new Promise((resolve) => child.on("close", resolve));
  assert.match(output, /\.config.ytstudio-mcp.token\.json/);
});

test("unsupported options are rejected instead of ignored", async () => {
  fake.respond = () => ({ body: { items: [video()] } });
  await assert.rejects(call("update_video", { video_id: ID, privacy: "private" }), /privacy/);
  assert.equal(fake.calls.length, 0);
});

test("errors never contain credentials", async () => {
  fake.respond = () => ({ status: 401, body: { error: { message: "Invalid Credentials", errors: [{ reason: "authError" }] } } });
  const login = JSON.parse(await readFile(TOKEN_FILE, "utf8"));
  await assert.rejects(call("list_playlists"), (err: Error) => !err.message.includes(login.refresh_token) && /authError/.test(err.message));
});

test("a private text file cannot be uploaded as a thumbnail", async () => {
  await mkdir(join(dir, "ssh"), { recursive: true });
  const key = join(dir, "ssh", "id.png");
  await writeFile(key, "-----BEGIN PRIVATE KEY-----");
  await assert.rejects(call("set_thumbnail", { video_id: ID, image_path: key }), /real PNG or JPEG/);
  assert.equal(fake.calls.length, 0);
});

test("a failed write warns that it may have gone through", async () => {
  const working = globalThis.fetch;
  globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
    if (init.method === "PUT") throw new Error("timed out");
    return working(input, init);
  }) as typeof fetch;
  fake.respond = () => ({ body: { items: [video()] } });
  await assert.rejects(call("update_video", { video_id: ID, title: "New" }), /may still have gone through/);
});
