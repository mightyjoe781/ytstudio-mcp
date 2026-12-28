/** Calls every tool through a real MCP client. */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { dir, fake, video } from "./fake.ts";

const { server } = await import("../src/server.ts");
const client = new Client({ name: "test", version: "1" });
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
after(() => client.close());

async function call(name: string, args: object = {}): Promise<any> {
  const res: any = await client.callTool({ name, arguments: { ...args } });
  const text = res.content[0].text;
  if (res.isError) throw new Error(text);
  return JSON.parse(text);
}

const ID = "abcdefghijk";

test("get_video returns the metadata", async () => {
  fake.respond = () => ({ body: { items: [video()] } });
  const result = await call("get_video", { video_id: ID });
  assert.equal(result.title, "Wrong title");
  assert.equal(result.paid_promotion, false);
  assert.equal(result.studio_url, `https://studio.youtube.com/video/${ID}/edit`);
});

test("get_video explains bad and unknown ids", async () => {
  await assert.rejects(call("get_video", { video_id: "https://youtu.be/x" }), /11-character/);
  fake.respond = () => ({ body: { items: [] } });
  await assert.rejects(call("get_video", { video_id: ID }), /No video found/);
});

test("list_videos works on a channel with no uploads", async () => {
  fake.respond = ({ path }) => {
    if (path === "/channels") {
      return { body: { items: [{ contentDetails: { relatedPlaylists: { uploads: "UU" } } }] } };
    }
    if (path === "/playlistItems") {
      return { status: 404, body: { error: { message: "no", errors: [{ reason: "playlistNotFound" }] } } };
    }
    return { status: 403, body: { error: { message: "no", errors: [{ reason: "liveStreamingNotEnabled" }] } } };
  };
  assert.deepEqual(await call("list_videos"), { videos: [] });
});

test("update_video sends the edit", async () => {
  fake.respond = ({ method, body }) => ({ body: method === "PUT" ? body : { items: [video()] } });
  const result = await call("update_video", { video_id: ID, add_tags: ["gta 6"] });
  assert.deepEqual(result.video.tags, ["ps5", "Live Stream", "gta 6"]);
  assert.deepEqual(result.previous.tags, ["ps5", "Live Stream"]);
});

test("update_video writes nothing when nothing changes", async () => {
  fake.respond = () => ({ body: { items: [video()] } });
  assert.equal((await call("update_video", { video_id: ID })).updated, false);
  assert.ok(fake.calls.every((c) => c.method === "GET"));
});

test("set_thumbnail needs an absolute path", async () => {
  await assert.rejects(call("set_thumbnail", { video_id: ID, image_path: "thumb.png" }), /absolute path/);
  const jpg = join(dir, "t.jpg");
  await writeFile(jpg, Buffer.from([0xff, 0xd8, 0xff, 0]));
  assert.equal((await call("set_thumbnail", { video_id: ID, image_path: jpg })).updated, true);
});

test("list_playlists reads every page", async () => {
  fake.respond = ({ query }) => {
    const id = query.get("pageToken") ?? "first";
    const item = { id, snippet: { title: id }, status: { privacyStatus: "public" }, contentDetails: { itemCount: 1 } };
    return { body: { items: [item], nextPageToken: id === "first" ? "second" : undefined } };
  };
  const { playlists } = await call("list_playlists");
  assert.deepEqual(playlists.map((p: any) => p.id), ["first", "second"]);
});

test("add_to_playlist adds a video", async () => {
  assert.deepEqual((await call("add_to_playlist", { playlist_id: "PL", video_ids: [ID] })).added, [ID]);
});

test("API errors reach the client", async () => {
  fake.respond = () => ({ status: 403, body: { error: { message: "Out", errors: [{ reason: "quotaExceeded" }] } } });
  await assert.rejects(call("list_playlists"), /quotaExceeded.*resets at midnight/);
});
