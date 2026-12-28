import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { call } from "./client.ts";
import { type Call, dir, fake, video } from "./fake.ts";

const { applyFooter } = await import("../src/footer.ts");
const { findProblems, isGenericTitle } = await import("../src/check.ts");

const ID = "abcdefghijk";
const apiError = (status: number, reason: string) => ({
  status,
  body: { error: { message: reason, errors: [{ reason }] } },
});
const playlist = (id: string, title: string) => ({
  id,
  snippet: { title },
  status: { privacyStatus: "public" },
  contentDetails: { itemCount: 1 },
});
const writes = () => fake.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`);

beforeEach(() => rm(join(dir, "footer.json"), { force: true }));

// ---------- footer ----------

test("applyFooter adds, keeps and replaces the footer", () => {
  const footer = { text: "new links", old: ["old links"] };
  assert.equal(applyFooter("Hi", footer), "Hi\n\nnew links");
  assert.equal(applyFooter("Hi\n\nnew links", footer), "Hi\n\nnew links");
  assert.equal(applyFooter("Hi\n\nold links\n", footer), "Hi\n\nnew links");
  assert.equal(applyFooter("", footer), "new links");
  assert.equal(applyFooter("Hi\n\nold links", { text: "", old: ["old links"] }), "Hi");
  assert.equal(applyFooter("my old links", footer), "my old links\n\nnew links");
});

test("description_footer saves and reads", async () => {
  assert.deepEqual(await call("description_footer"), { footer: "" });
  await call("description_footer", { text: " discord.gg/x \n" });
  assert.deepEqual(await call("description_footer"), { footer: "discord.gg/x" });
  await assert.rejects(call("description_footer", { text: "<b>" }), /cannot contain/);
});

test("update_video adds the footer only when it should", async () => {
  await call("description_footer", { text: "LINKS" });
  fake.respond = ({ method, body }) => ({ body: method === "PUT" ? body : { items: [video()] } });
  const description = async (args: object) =>
    (await call("update_video", { video_id: ID, ...args })).video.description;
  assert.equal(await description({ description: "New" }), "New\n\nLINKS");
  assert.equal(await description({ description: "New", footer: false }), "New");
  assert.equal(await description({ title: "Only title" }), "Old description");
  assert.equal(await description({ footer: true }), "Old description\n\nLINKS");
});

test("the footer counts towards the description limit", async () => {
  await call("description_footer", { text: "LINKS" });
  fake.respond = () => ({ body: { items: [video()] } });
  await assert.rejects(call("update_video", { video_id: ID, description: "x".repeat(4998) }), /5005 characters/);
});

// ---------- check_videos ----------

test("generic titles are recognised", () => {
  for (const title of ["SMK Live Stream", "PS5 Broadcast", "Untitled", "2026-12-28", "Live Stream #4"]) {
    assert.equal(isGenericTitle(title, "SMK"), true, title);
  }
  for (const title of ["GTA 6 Live Stream", "Elden Ring - Malenia", "जीटीए लाइव"]) {
    assert.equal(isGenericTitle(title, "SMK"), false, title);
  }
});

test("findProblems lists everything wrong and nothing on a good video", () => {
  const good: any = video();
  good.snippet.title = "GTA 6 - Part 1";
  good.contentDetails = { hasCustomThumbnail: true };
  assert.deepEqual(findProblems(good, { inPlaylist: true, footer: "" }), []);
  assert.deepEqual(findProblems(good, { inPlaylist: true, footer: "LINKS" }), ["footer missing or outdated"]);

  const bad = {
    snippet: { title: "Live Stream", description: "LINKS" },
    status: {},
    contentDetails: { hasCustomThumbnail: false },
  };
  assert.deepEqual(findProblems(bad, { inPlaylist: false, footer: "LINKS" }), [
    "generic title",
    "empty description",
    "no tags",
    "no custom thumbnail",
    "not in any playlist",
    "made for kids not answered",
    "paid promotion not answered",
  ]);
});

test("check_videos reports only videos with problems and writes nothing", async () => {
  const item = (videoId: string) => ({ snippet: { title: videoId, resourceId: { videoId } } });
  fake.respond = ({ path, query }) => {
    if (path === "/channels") return { body: { items: [{ contentDetails: { relatedPlaylists: { uploads: "UU" } } }] } };
    if (path === "/playlists") return { body: { items: [playlist("PL", "GTA 6")] } };
    if (path === "/playlistItems") {
      const items = query.get("playlistId") === "UU" ? [item("good"), item("bad")] : [{ contentDetails: { videoId: "good" } }];
      return { body: { items } };
    }
    if (path === "/videos") return { body: { items: [{ ...video(), id: "bad" }, { ...video(), id: "good" }] } };
    return { body: { items: [] } };
  };
  const result = await call("check_videos");
  assert.equal(result.checked, 2);
  assert.deepEqual(result.needs_fixing.map((v: any) => [v.id, v.problems]), [["bad", ["not in any playlist"]]]);
  assert.deepEqual(writes(), []);
});

// ---------- playlists ----------

test("create_playlist creates once", async () => {
  fake.respond = ({ method }) => ({ body: method === "POST" ? { id: "NEW" } : { items: [playlist("PL", "GTA 6")] } });
  const existing = await call("create_playlist", { title: "gta 6" });
  assert.deepEqual([existing.created, existing.playlist.id], [false, "PL"]);
  assert.deepEqual(writes(), []);

  const created = await call("create_playlist", { title: "Elden Ring" });
  assert.deepEqual([created.created, created.playlist.id], [true, "NEW"]);
  assert.equal(fake.calls.at(-1)?.body.status.privacyStatus, "public");
});

const entry = (id: string, videoId = ID) => ({ id, contentDetails: { videoId } });

test("remove_from_playlist removes every copy and reports videos not there", async () => {
  fake.respond = ({ method, query }) => {
    if (method === "DELETE") return { body: {} };
    return { body: { items: query.get("videoId") === ID ? [entry("e1"), entry("e2"), entry("other", "zzzzzzzzzzz")] : [] } };
  };
  const result = await call("remove_from_playlist", { playlist_id: "PL", video_ids: [ID, "zzzzzzzzzzz"] });
  assert.deepEqual(result, { removed: [ID], not_in_playlist: ["zzzzzzzzzzz"], failed: [] });
  assert.deepEqual(
    fake.calls.filter((c) => c.method === "DELETE").map((c) => c.query.get("id")),
    ["e1", "e2"],
  );
});

// ---------- schedule_stream ----------

const plan = { title: "GTA 6 - Part 2", start_time: "2099-01-05T19:00:00+05:30", privacy: "public" };
const scheduleApi =
  (keys: string[]) =>
  ({ method, path, body }: Call): { status?: number; body: unknown } => {
    if (path === "/liveStreams") return { body: { items: keys.map((title) => ({ id: `id-${title}`, snippet: { title } })) } };
    if (path === "/liveBroadcasts") return { body: { id: ID } };
    if (path === "/videos") return { body: method === "PUT" ? body : { items: [{ ...video(), paidProductPlacementDetails: undefined }] } };
    return { body: {} };
  };

test("schedule_stream sets everything and connects the stream key", async () => {
  await call("description_footer", { text: "LINKS" });
  const image = join(dir, "s.jpg");
  await writeFile(image, Buffer.from([0xff, 0xd8, 0xff, 0]));
  fake.respond = scheduleApi(["OBS"]);
  const result = await call("schedule_stream", {
    ...plan,
    description: "Part 2",
    tags: ["gta 6"],
    thumbnail_path: image,
    playlist_id: "PL",
  });
  assert.deepEqual(result.warnings, []);
  assert.match(result.next_step, /"OBS"/);
  assert.deepEqual(writes(), [
    "POST /liveBroadcasts",
    "POST /liveBroadcasts/bind",
    "PUT /videos",
    "POST /upload/thumbnails/set",
    "POST /playlistItems",
  ]);
  const sent = (path: string) => fake.calls.find((c) => c.path === path && c.method !== "GET")!;
  assert.deepEqual(sent("/liveBroadcasts").body, {
    snippet: {
      title: "GTA 6 - Part 2",
      description: "Part 2\n\nLINKS",
      scheduledStartTime: "2099-01-05T13:30:00.000Z",
      categoryId: "20",
    },
    status: { privacyStatus: "public", selfDeclaredMadeForKids: false },
    contentDetails: { enableAutoStart: true, enableAutoStop: true },
  });
  assert.equal(sent("/liveBroadcasts/bind").query.get("streamId"), "id-OBS");
  assert.deepEqual(sent("/videos").body.snippet.tags, ["gta 6"]);
  assert.equal(sent("/videos").body.paidProductPlacementDetails.hasPaidProductPlacement, false);
});

test("schedule_stream creates nothing when the input is wrong", async () => {
  fake.respond = scheduleApi(["OBS", "Phone"]);
  await assert.rejects(call("schedule_stream", plan), /Several stream keys.*"OBS", "Phone"/);
  await assert.rejects(call("schedule_stream", { ...plan, stream_key_name: "PC" }), /No stream key is named "PC"/);
  const named = { ...plan, stream_key_name: "obs" };
  await assert.rejects(call("schedule_stream", { ...named, start_time: "2020-01-01T00:00:00Z" }), /in the future/);
  await assert.rejects(call("schedule_stream", { ...named, start_time: "2099-01-01T00:00:00" }), /start_time/);
  await assert.rejects(call("schedule_stream", { ...named, thumbnail_path: join(dir, "none.png") }), /No image file/);
  await assert.rejects(call("schedule_stream", { ...named, title: "x".repeat(101) }), /101 characters/);
  assert.deepEqual(writes(), []);
});

test("schedule_stream reports later failures as warnings", async () => {
  const api = scheduleApi(["OBS"]);
  fake.respond = (c) => (c.path === "/liveBroadcasts/bind" ? apiError(403, "forbidden") : api(c));
  const result = await call("schedule_stream", plan);
  assert.equal(result.video_id, ID);
  assert.match(result.warnings[0], /stream key failed.*forbidden/);
  assert.match(result.next_step, /No stream key is connected/);
});

test("schedule_stream works without a saved stream key", async () => {
  fake.respond = scheduleApi([]);
  const result = await call("schedule_stream", plan);
  assert.deepEqual(result.warnings, []);
  assert.match(result.next_step, /Manage Broadcast/);
});
