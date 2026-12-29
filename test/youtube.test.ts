import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { dir, fake, video } from "./fake.ts";

const yt = await import("../src/youtube.ts");
const { addToPlaylist } = await import("../src/playlists.ts");

test("a title change keeps every other snippet field and sends nothing else", () => {
  const { parts, body } = yt.buildUpdate(video(), { title: "GTA 6 - Part 1" });
  assert.deepEqual(parts, ["snippet"]);
  assert.deepEqual(body.snippet, { ...video().snippet, title: "GTA 6 - Part 1", defaultLanguage: undefined });
});

test("unanswered questions default to no, keeping the other status fields", () => {
  const v = video();
  delete v.status.selfDeclaredMadeForKids;
  delete v.paidProductPlacementDetails;
  const { parts, body } = yt.buildUpdate(v, {});
  assert.deepEqual(parts, ["status", "paidProductPlacementDetails"]);
  assert.equal(body.status.selfDeclaredMadeForKids, false);
  assert.equal(body.status.embeddable, true);
  assert.equal(body.status.publicStatsViewable, true);
  assert.equal(body.status.privacyStatus, "public");
  assert.equal(body.paidProductPlacementDetails.hasPaidProductPlacement, false);
});

test("an existing yes survives an edit and changes only when asked", () => {
  const v = video();
  v.status.selfDeclaredMadeForKids = true;
  v.paidProductPlacementDetails.hasPaidProductPlacement = true;
  assert.deepEqual(yt.buildUpdate(v, { title: "New" }).parts, ["snippet"]);
  const { body } = yt.buildUpdate(v, { made_for_kids: false, paid_promotion: false });
  assert.equal(body.status.selfDeclaredMadeForKids, false);
  assert.equal(body.paidProductPlacementDetails.hasPaidProductPlacement, false);
});

test("a future schedule is kept and a past one is dropped", () => {
  const v = video();
  v.status = { ...v.status, privacyStatus: "private", publishAt: "2027-01-01T00:00:00Z" };
  const publishAt = (now: string) =>
    yt.buildUpdate(v, { made_for_kids: true }, Date.parse(now)).body.status.publishAt;
  assert.equal(publishAt("2026-12-01T00:00:00Z"), "2027-01-01T00:00:00Z");
  assert.equal(publishAt("2027-02-01T00:00:00Z"), undefined);
});

test("status fields survive a change to one of them", () => {
  const v = video();
  v.status = { ...v.status, privacyStatus: "private", publishAt: "2099-01-01T00:00:00Z", containsSyntheticMedia: true };
  assert.deepEqual(yt.buildUpdate(v, { made_for_kids: true }).body.status, { ...v.status, selfDeclaredMadeForKids: true });
  assert.deepEqual(yt.buildUpdate(v, { altered_content: false }).body.status, { ...v.status, containsSyntheticMedia: false });
  assert.deepEqual(yt.buildUpdate(v, { title: "New" }).parts, ["snippet"]);
  // YouTube does not return this answer, and keeps it when it is left out.
  delete v.status.containsSyntheticMedia;
  assert.equal(yt.buildUpdate(v, { made_for_kids: true }).body.status.containsSyntheticMedia, undefined);
});

test("a private video can be published or scheduled", () => {
  const v = video();
  v.status.privacyStatus = "private";
  const status = (changes: object) => yt.buildUpdate(v, changes).body.status;
  assert.equal(status({ privacy: "public" }).privacyStatus, "public");
  assert.equal(status({ publish_at: "2099-01-05T19:00:00+05:30" }).publishAt, "2099-01-05T13:30:00.000Z");
  v.status.publishAt = "2099-01-05T13:30:00Z";
  assert.equal(status({ publish_at: "2099-01-05T19:00:00+05:30" }), undefined);
  assert.equal(status({ privacy: "public" }).publishAt, undefined);
});

test("only a private video that was never public can be scheduled", () => {
  const publish_at = "2099-01-05T19:00:00Z";
  assert.throws(() => yt.buildUpdate(video(), { publish_at }), /needs a private video/);
  assert.throws(() => yt.buildUpdate(video(), { publish_at, privacy: "private" }), /already public/);
  const v = video();
  v.status.privacyStatus = "private";
  assert.throws(() => yt.buildUpdate(v, { publish_at, privacy: "public" }), /needs a private video/);
  assert.throws(() => yt.buildUpdate(v, { publish_at: "2020-01-01T00:00:00Z" }), /in the future/);
});

test("tags can be added, removed and replaced without duplicates", () => {
  const tags = (changes: object) => yt.buildUpdate(video(), changes).body.snippet.tags;
  assert.deepEqual(tags({ add_tags: ["GTA 6", "PS5"], remove_tags: ["live stream"] }), ["ps5", "GTA 6"]);
  assert.deepEqual(tags({ tags: ["a1", " a1 ", ""] }), ["a1"]);
  assert.deepEqual(tags({ tags: [] }), []);
});

test("limits are checked before calling YouTube", () => {
  assert.throws(() => yt.buildUpdate(video(), { title: "x".repeat(101) }), /101 characters/);
  assert.throws(() => yt.buildUpdate(video(), { title: " " }), /empty/);
  assert.throws(() => yt.buildUpdate(video(), { description: "a > b" }), /cannot contain/);
  assert.throws(() => yt.buildUpdate(video(), { tags: Array.from({ length: 60 }, (_, i) => `long tag ${i}`) }), /500/);
  assert.equal(yt.tagLength(["ps5", "gta 6"]), 3 + 7 + 1);
});

test("updateVideo returns the previous values", async () => {
  fake.respond = ({ method, body }) => ({ body: method === "PUT" ? body : { items: [video()] } });
  const result: any = await yt.updateVideo("abcdefghijk", { title: "Right title" });
  assert.deepEqual(result.previous, { title: "Wrong title" });
  assert.equal(result.video.title, "Right title");
  assert.equal(fake.calls.at(-1)?.query.get("part"), "snippet");
});

test("listVideos puts live streams first, without duplicates", async () => {
  fake.respond = ({ path, query }) => {
    if (path.endsWith("/liveBroadcasts")) {
      return { body: { items: query.get("broadcastStatus") === "active" ? [{ id: "live", snippet: { title: "L" } }] : [] } };
    }
    if (path.endsWith("/channels")) {
      return { body: { items: [{ contentDetails: { relatedPlaylists: { uploads: "UU" } } }] } };
    }
    const item = (videoId: string) => ({ snippet: { title: videoId, resourceId: { videoId } } });
    return { body: { items: [item("live"), item("old")] } };
  };
  const { videos } = await yt.listVideos(10);
  assert.deepEqual(videos.map((v: any) => [v.id, v.state]), [["live", "live"], ["old", "uploaded"]]);
});

test("addToPlaylist skips videos already there and reports partial failures", async () => {
  fake.respond = ({ method, query, body }) => {
    if (method === "GET") return { body: { items: query.get("videoId") === "old" ? [{ id: "x", contentDetails: { videoId: "old" } }] : [] } };
    if (body.snippet.resourceId.videoId === "bad") {
      return { status: 404, body: { error: { message: "Video <b>not</b> found", errors: [{ reason: "videoNotFound" }] } } };
    }
    return { body: {} };
  };
  const result = await addToPlaylist("PL", ["new", "old", "bad", "new"]);
  assert.deepEqual(result.added, ["new"]);
  assert.deepEqual(result.already_in_playlist, ["old"]);
  assert.match(result.failed[0].error, /videoNotFound\): Video not found/);
});

test("setThumbnail uploads real images and rejects other files", async () => {
  fake.respond = () => ({ body: {} });
  const png = join(dir, "thumb.png");
  await writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]));
  await yt.setThumbnail("abcdefghijk", png);
  assert.equal(fake.calls[0].path, "/upload/thumbnails/set");
  assert.equal(fake.calls[0].body.length, 6);

  const notImage = join(dir, "fake.png");
  await writeFile(notImage, "not an image");
  await assert.rejects(yt.setThumbnail("abcdefghijk", notImage), /real PNG or JPEG/);
  await assert.rejects(yt.setThumbnail("abcdefghijk", join(dir, "missing.png")), /No image file/);
});
