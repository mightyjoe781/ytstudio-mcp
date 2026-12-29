/** Things that touch this computer: the clipboard, image folders and the browser login. */
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { beforeEach, test } from "node:test";
import { call } from "./client.ts";
import { dir, fake } from "./fake.ts";

const { recentImages } = await import("../src/images.ts");
const { findClient, loginFromChat, startLogin } = await import("../src/login.ts");
const { TOKEN_FILE, saveLogin } = await import("../src/auth.ts");

const ID = "abcdefghijk";
const LOGIN = { client_id: "id", client_secret: "secret", refresh_token: "refresh" };

// Stand-ins, so tests never open a browser or read the real clipboard.
const bin = await mkdtemp(join(tmpdir(), "ytstudio-bin-"));
async function command(name: string, script: string) {
  await writeFile(join(bin, name), `#!/bin/sh\n${script}\n`);
  await chmod(join(bin, name), 0o755);
}
await command("open", "");
await command("xdg-open", "");
process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
beforeEach(() => saveLogin(LOGIN));

// ---------- images ----------

const mac = { skip: process.platform !== "darwin" };

test("set_thumbnail uploads the image on the clipboard", mac, async () => {
  await command("osascript", `case "$2" in "clipboard info") echo "«class PNGf», 6";; *) echo "«data PNGf89504E470102»";; esac`);
  await call("set_thumbnail", { video_id: ID, image_path: "clipboard" });
  assert.deepEqual([...fake.calls[0].body], [0x89, 0x50, 0x4e, 0x47, 1, 2]);
});

test("a file copied in Finder is used instead of its icon", mac, async () => {
  const jpg = join(dir, "copied.jpg");
  await writeFile(jpg, Buffer.from([0xff, 0xd8, 0xff, 9]));
  await command("osascript", `case "$2" in "clipboard info") echo "«class furl», 9, «class PNGf», 6";; *furl*) echo "${jpg}";; *) echo "«data PNGf89504E47»";; esac`);
  await call("set_thumbnail", { video_id: ID, image_path: "clipboard" });
  assert.equal(fake.calls[0].body[3], 9);
});

test("a clipboard without an image is explained", mac, async () => {
  await command("osascript", `echo "string, 5"`);
  await assert.rejects(call("set_thumbnail", { video_id: ID, image_path: "clipboard" }), /no image on the clipboard/);
  assert.equal(fake.calls.length, 0);
});

test("recentImages lists the newest images only", async () => {
  const folder = join(dir, "pictures");
  await mkdir(folder);
  for (const [i, name] of ["old.png", "new.JPG", "notes.txt", ".hidden.png"].entries()) {
    await writeFile(join(folder, name), "x");
    await utimes(join(folder, name), 1000 + i, 1000 + i);
  }
  const result = await recentImages([folder, join(dir, "missing")]);
  assert.deepEqual(result.images.map((image) => image.path), [join(folder, "new.JPG"), join(folder, "old.png")]);
  assert.deepEqual(result.could_not_read, [join(dir, "missing")]);
});

// ---------- login ----------

/** Answer like Google would, by calling the login's local address. */
const callback = (url: string, params: Record<string, string>) => {
  const query = new URL(url).searchParams;
  return realFetch(`${query.get("redirect_uri")}/?${new URLSearchParams({ state: query.get("state")!, ...params })}`);
};
const realFetch = globalThis.fetch;

test("a finished login is saved and shown in the browser", async () => {
  const fakeFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string, init: RequestInit = {}) =>
    input.includes("oauth2") ? Response.json({ access_token: "t", expires_in: 3600, refresh_token: "new" }) : fakeFetch(input, init)) as typeof fetch;
  fake.respond = () => ({ body: { items: [{ id: "UCmine", snippet: { title: "My channel" } }] } });
  const { url, done } = await startLogin(LOGIN);
  assert.match(await (await callback(url, { code: "c" })).text(), /Logged in to "My channel"/);
  assert.equal(await done, "My channel");
  assert.equal(JSON.parse(await readFile(TOKEN_FILE, "utf8")).refresh_token, "new");
});

test("a refused login keeps the old one", async () => {
  const { url, done } = await startLogin(LOGIN);
  assert.match(await (await callback(url, { error: "access_denied" })).text(), /access_denied/);
  await assert.rejects(done, /access_denied/);
  assert.equal(JSON.parse(await readFile(TOKEN_FILE, "utf8")).refresh_token, "refresh");
});

test("a new login cancels the previous one", async () => {
  const first = await startLogin(LOGIN);
  const second = await startLogin(LOGIN);
  await assert.rejects(first.done, /replaced/);
  await callback(second.url, { error: "stop" });
  await assert.rejects(second.done);
});

test("the login tool answers before the user has finished", async () => {
  const result: any = await loginFromChat(10);
  assert.equal(result.logged_in, false);
  assert.match(result.note, /browser/);
  const cleanup = await startLogin(LOGIN);
  await callback(cleanup.url, { error: "stop" });
});

test("the client file is only needed for the first login", async () => {
  const downloads = await mkdtemp(join(tmpdir(), "ytstudio-downloads-"));
  assert.equal((await findClient(undefined, downloads)).client_id, "id");

  await rm(TOKEN_FILE);
  await assert.rejects(findClient(undefined, downloads), /first login needs a Google client file/);
  await writeFile(
    join(downloads, "client_secret_1.apps.googleusercontent.com.json"),
    '{"installed":{"client_id":"downloaded","client_secret":"s"}}',
  );
  assert.equal((await findClient(undefined, downloads)).client_id, "downloaded");
});

test("the login tool and slash command are named youtube_login", async () => {
  const { client } = await import("./client.ts");
  const names = (await client.listTools()).tools.map((tool) => tool.name);
  assert.ok(names.includes("youtube_login") && !names.includes("login"));
  assert.deepEqual((await client.listPrompts()).prompts.map((prompt) => prompt.name), ["youtube_login"]);
});
