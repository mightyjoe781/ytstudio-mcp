import assert from "node:assert/strict";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { call, client } from "./client.ts";
import { type Call, dir, fake, video } from "./fake.ts";

const { saveLogin } = await import("../src/auth.ts");
const { saveChannel } = await import("../src/channels.ts");
const { findClient } = await import("../src/login.ts");

const ID = "abcdefghijk";
const MAIN = { id: "UCmain", title: "Games", handle: "@games" };
const SECOND = { id: "UCsecond", title: "Music", handle: "@tunes" };
const login = (refresh_token: string) => ({ client_id: "id", client_secret: "secret", refresh_token });
const second = join(dir, "channels", SECOND.id);
const tokenOf = async (folder: string) => JSON.parse(await readFile(join(folder, "token.json"), "utf8")).refresh_token;
const usedBy = (c: Call) => c.headers.get("authorization")?.replace("Bearer token-", "");

/** YouTube answers for whichever channel the token belongs to. */
const owners: Record<string, typeof MAIN> = { main: MAIN, "main-new": MAIN, second: SECOND, "second-new": SECOND };
const answer = (c: Call) => {
  const { id, title, handle } = owners[usedBy(c)!];
  if (c.path === "/channels") return { body: { items: [{ id, snippet: { title, customUrl: handle } }] } };
  if (c.path === "/videos") return { body: c.method === "PUT" ? c.body : { items: [video()] } };
  return { body: {} };
};
const reset = async () => {
  for (const name of ["channels", "channel.json", "footer.json"]) await rm(join(dir, name), { recursive: true, force: true });
};

// Starts like an existing install: one login from before channels had names.
beforeEach(async () => {
  await reset();
  await saveLogin(login("main"));
  fake.respond = answer;
});
after(reset);

test("one channel works as before, without naming it", async () => {
  const result = await call("get_video", { video_id: ID });
  assert.equal(result.channel, undefined);
  assert.deepEqual(fake.calls.map((c) => c.path), ["/videos"]);
});

test("a second channel is added next to the first", async () => {
  await saveChannel(login("second"), SECOND);
  assert.deepEqual([await tokenOf(dir), await tokenOf(second)], ["main", "second"]);
  assert.equal((await stat(join(second, "token.json"))).mode & 0o777, 0o600);
  assert.deepEqual(await call("list_channels"), { channels: [MAIN, SECOND] });
});

test("logging in to a known channel again only replaces its own login", async () => {
  await saveChannel(login("second"), SECOND);
  await saveChannel(login("second-new"), SECOND);
  await saveChannel(login("main-new"), MAIN);
  assert.deepEqual([await tokenOf(dir), await tokenOf(second)], ["main-new", "second-new"]);
});

test("every channel tool refuses to guess between two channels", async () => {
  await saveChannel(login("second"), SECOND);
  await call("list_channels");
  fake.calls = [];
  const file = join(dir, "guess.mp4");
  const args: Record<string, object> = {
    get_video: { video_id: ID },
    update_video: { video_id: ID, title: "New" },
    set_thumbnail: { video_id: ID, image_path: "/x.png" },
    upload_video: { file_path: file, title: "New", privacy: "private" },
    create_playlist: { title: "New" },
    add_to_playlist: { playlist_id: "PL", video_ids: [ID] },
    remove_from_playlist: { playlist_id: "PL", video_ids: [ID] },
    schedule_stream: { title: "New", start_time: "2099-01-01T00:00:00Z", privacy: "private" },
  };
  const { tools } = await client.listTools();
  const local = ["list_channels", "find_images", "upload_status", "youtube_login"];
  for (const { name } of tools.filter((tool) => !local.includes(tool.name))) {
    await assert.rejects(call(name, args[name]), /Several channels.*"Games" \(UCmain\), "Music" \(UCsecond\)/, name);
  }
  assert.equal(fake.calls.length, 0);
});

test("a channel is found by name, handle or id", async () => {
  await saveChannel(login("second"), SECOND);
  for (const channel of ["music", "@Tunes", "tunes", "UCsecond"]) {
    fake.calls = [];
    const result = await call("update_video", { channel, video_id: ID, title: "New" });
    assert.equal(result.channel, "Music");
    assert.ok(fake.calls.filter((c) => c.path === "/videos").every((c) => usedBy(c) === "second"), channel);
  }
  await assert.rejects(call("list_videos", { channel: "Cooking" }), /not logged in.*"Games"/);
});

test("a wrong name is refused even with one channel", async () => {
  await assert.rejects(call("update_video", { channel: "Music", video_id: ID, title: "New" }), /not logged in/);
  assert.ok(fake.calls.every((c) => c.method === "GET"));
});

test("channels with the same name need the id", async () => {
  await saveChannel(login("second"), { ...SECOND, title: "Games" });
  await assert.rejects(call("list_playlists", { channel: "Games" }), /Several channels are called/);
  assert.equal((await call("get_video", { channel: "UCsecond", video_id: ID })).channel, "Games");
});

test("calls for two channels at the same time do not mix", async () => {
  await saveChannel(login("second"), SECOND);
  fake.respond = async (c) => {
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 5));
    return answer(c);
  };
  await Promise.all(
    ["Games", "Music", "Games", "Music"].map((channel) => call("update_video", { channel, video_id: ID, title: channel })),
  );
  const writes = fake.calls.filter((c) => c.method === "PUT");
  assert.equal(writes.length, 4);
  for (const c of writes) assert.equal(usedBy(c), c.body.snippet.title === "Music" ? "second" : "main");
});

test("each channel has its own footer", async () => {
  await saveChannel(login("second"), SECOND);
  await call("description_footer", { channel: "Games", text: "GAME LINKS" });
  assert.deepEqual(await call("description_footer", { channel: "Music" }), { channel: "Music", footer: "" });
  const { video: edited } = await call("update_video", { channel: "Games", video_id: ID, description: "Hi" });
  assert.equal(edited.description, "Hi\n\nGAME LINKS");
});

test("an upload stays on its channel, also in the background", async () => {
  await saveChannel(login("second"), SECOND);
  const file = join(dir, "channel.mp4");
  await writeFile(file, Buffer.from("\0\0\0\x20ftypisom", "latin1"));
  fake.respond = (c) => {
    if (c.path !== "/upload/videos") return answer(c);
    return c.method === "POST" ? { headers: { location: "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=x" } } : { body: { id: ID } };
  };
  const plan = { channel: "Music", file_path: file, title: "Song", privacy: "private", playlist_id: "PL" };
  const result = await call("upload_video", plan);
  assert.deepEqual([result.channel, result.video_id], ["Music", ID]);
  assert.equal((await call("upload_status", { upload_id: result.upload_id })).channel, "Music");
  const sent = fake.calls.filter((c) => c.path !== "/channels");
  assert.ok(sent.length >= 4 && sent.every((c) => usedBy(c) === "second"));
});

test("a login replaced by an older version is looked up again", async () => {
  await saveChannel(login("main"), MAIN);
  await saveLogin(login("second"));
  assert.deepEqual((await call("list_channels")).channels, [SECOND]);
  await assert.rejects(call("get_video", { channel: "Games", video_id: ID }), /"Games" is not logged in/);
});

test("a broken login is reported and does not stop the other channel", async () => {
  await saveChannel(login("second"), SECOND);
  await saveLogin(login("expired"));
  const { channels } = await call("list_channels");
  assert.match(channels[0].problem, /expired or was revoked/);
  assert.equal((await call("get_video", { channel: "Music", video_id: ID })).channel, "Music");
});

test("nothing is saved when the existing channel cannot be checked", async () => {
  fake.respond = () => ({ status: 500, body: {} });
  await assert.rejects(saveChannel(login("second"), SECOND), /nothing was saved/);
  assert.equal(await tokenOf(dir), "main");
});

test("an expired login that was never named is replaced", async () => {
  await saveLogin(login("expired"));
  await saveChannel(login("second"), SECOND);
  assert.equal(await tokenOf(dir), "second");
});

test("a removed channel's footer does not pass to another channel", async () => {
  await saveChannel(login("main"), MAIN);
  await rm(join(dir, "token.json"));
  await saveChannel(login("second"), SECOND);
  assert.equal(await tokenOf(second), "second");
  assert.equal((await findClient(undefined, join(dir, "none"))).client_id, "id");
});

test("an unsafe channel id cannot choose a folder", async () => {
  await mkdir(join(dir, "channels"), { recursive: true });
  await assert.rejects(saveChannel(login("second"), { ...SECOND, id: "../../x" }), /unexpected channel id/);
});
