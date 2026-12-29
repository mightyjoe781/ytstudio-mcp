import assert from "node:assert/strict";
import { appendFile, rm, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { call } from "./client.ts";
import { type Call, dir, fake } from "./fake.ts";

const { uploadVideo, videoType } = await import("../src/upload.ts");

const ID = "abcdefghijk";
const MB = 1024 * 1024;
const SESSION = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=session";
const FAST = { retryMs: 1 };
const MP4 = Buffer.from("\0\0\0\x20ftypisom\0\0\0\0", "latin1");
const file = join(dir, "short.mp4");
const args = { file_path: file, title: "Owl falls", privacy: "private" };
const plan: any = {
  ...args,
  description: "",
  category_id: "20",
  footer: true,
  made_for_kids: false,
  paid_promotion: false,
  altered_content: false,
  notify_subscribers: true,
  embeddable: true,
  license: "youtube",
};

/** Like YouTube: keeps what it receives and says how much it has. `onChunk` can misbehave first. */
function youtube(onChunk: (call: Call, number: number) => any = () => undefined, location = SESSION) {
  const received = { bytes: 0, chunks: 0, sessions: 0 };
  let video: any;
  fake.respond = async (c) => {
    if (c.path !== "/upload/videos") return { body: { items: [] } };
    if (c.method === "POST") {
      received.sessions++;
      video = { ...c.body, id: ID };
      return { headers: { location } };
    }
    const [, start, total] = c.headers.get("content-range")!.match(/^bytes (?:(\d+)-\d+|\*)\/(\d+)$/)!;
    if (start !== undefined) {
      assert.equal(Number(start), received.bytes, "must continue where the last chunk ended");
      const answer = await onChunk(c, ++received.chunks);
      if (answer) return answer;
      received.bytes += c.body.size;
    }
    if (received.bytes === Number(total)) return { status: 201, body: video };
    return { status: 308, headers: received.bytes ? { range: `bytes=0-${received.bytes - 1}` } : undefined };
  };
  return received;
}
const drop = () => {
  throw new Error("socket closed");
};
const resize = (size: number) => truncate(file, size);

beforeEach(async () => {
  await rm(join(dir, "footer.json"), { force: true });
  await writeFile(file, MP4);
});

test("upload_video sends the file with all its details", async () => {
  await call("description_footer", { text: "LINKS" });
  const image = join(dir, "u.jpg");
  await writeFile(image, Buffer.from([0xff, 0xd8, 0xff, 0]));
  youtube();
  const result = await call("upload_video", {
    ...args,
    description: "Finally",
    tags: ["sekiro"],
    publish_at: "2099-01-05T19:00:00+05:30",
    language: "en",
    notify_subscribers: false,
    thumbnail_path: image,
    playlist_id: "PL",
  });
  assert.equal(result.state, "done");
  assert.equal(result.video_id, ID);
  assert.equal(result.privacy, "private");
  assert.equal(result.publish_at, "2099-01-05T13:30:00.000Z");
  assert.deepEqual(result.warnings, []);
  assert.match(result.next_step, /Related video.*studio\.youtube\.com/);

  const [start, chunk] = fake.calls;
  assert.equal(start.query.get("uploadType"), "resumable");
  assert.equal(start.query.get("part"), "snippet,status,paidProductPlacementDetails");
  assert.equal(start.query.get("notifySubscribers"), "false");
  assert.equal(start.headers.get("x-upload-content-length"), "16");
  assert.equal(start.headers.get("x-upload-content-type"), "video/mp4");
  assert.deepEqual(start.body, {
    snippet: {
      title: "Owl falls",
      description: "Finally\n\nLINKS",
      tags: ["sekiro"],
      categoryId: "20",
      defaultLanguage: "en",
      defaultAudioLanguage: "en",
    },
    status: {
      privacyStatus: "private",
      publishAt: "2099-01-05T13:30:00.000Z",
      license: "youtube",
      embeddable: true,
      selfDeclaredMadeForKids: false,
      containsSyntheticMedia: false,
    },
    paidProductPlacementDetails: { hasPaidProductPlacement: false },
  });
  assert.equal(chunk.headers.get("content-range"), "bytes 0-15/16");
  assert.deepEqual(Buffer.from(await chunk.body.arrayBuffer()), MP4);
  assert.deepEqual(
    fake.calls.filter((c) => c.method === "POST").map((c) => c.path),
    ["/upload/videos", "/upload/thumbnails/set", "/playlistItems"],
  );
});

test("a large file is sent in chunks", async () => {
  await resize(20 * MB);
  const received = youtube();
  await call("upload_video", args);
  assert.deepEqual([received.bytes, received.chunks], [20 * MB, 3]);
  const sizes = fake.calls.filter((c) => c.method === "PUT").map((c) => c.body.size);
  assert.deepEqual(sizes, [8 * MB, 8 * MB, 4 * MB]);
});

test("a dropped connection continues in the same session", async () => {
  await resize(20 * MB);
  // The second chunk is lost, and after that YouTube has a short outage.
  const received = youtube((_, number) => (number === 2 ? drop() : number === 3 ? { status: 503, body: {} } : undefined));
  const result: any = await uploadVideo(plan, FAST);
  assert.equal(result.video_id, ID);
  assert.deepEqual([received.bytes, received.sessions], [20 * MB, 1]);
  assert.ok(fake.calls.some((c) => c.headers.get("content-range") === `bytes */${20 * MB}`));
});

test("a partly received chunk continues from the right byte", async () => {
  await resize(10 * MB);
  const received = youtube((_, number) => {
    if (number !== 1) return undefined;
    received.bytes = 3 * MB;
    return drop();
  });
  await uploadVideo(plan, FAST);
  assert.equal(fake.calls.at(-1)?.headers.get("content-range"), `bytes ${3 * MB}-${10 * MB - 1}/${10 * MB}`);
});

test("a lost final answer is asked for again instead of uploading twice", async () => {
  const received = youtube((c) => {
    received.bytes = c.body.size;
    return drop();
  });
  assert.equal(((await uploadVideo(plan, FAST)) as any).video_id, ID);
  assert.deepEqual([received.sessions, received.chunks], [1, 1]);
});

test("a failed upload says whether trying again is safe", async () => {
  await resize(20 * MB);
  const early = youtube(drop);
  await assert.rejects(uploadVideo(plan, FAST), /kept failing \(socket closed\).*safe to try again/);
  assert.equal(early.sessions, 1);
  await resize(MB);
  youtube(drop);
  await assert.rejects(uploadVideo(plan, FAST), /check list_videos before trying again/);
});

test("YouTube's refusal is passed on without retrying", async () => {
  const refusal = { status: 400, body: { error: { message: "Too many", errors: [{ reason: "uploadLimitExceeded" }] } } };
  const received = youtube(() => refusal);
  await assert.rejects(uploadVideo(plan, FAST), /uploadLimitExceeded/);
  assert.equal(received.chunks, 1);
  fake.respond = () => refusal;
  await assert.rejects(uploadVideo(plan, FAST), /uploadLimitExceeded.*safe to try again/);
});

test("bad input is rejected before anything is sent", async () => {
  await call("description_footer", { text: "LINKS" });
  const reject = (changes: object, reason: RegExp) => assert.rejects(call("upload_video", { ...args, ...changes }), reason);
  const text = join(dir, "key.mp4");
  await writeFile(text, "-----BEGIN PRIVATE KEY-----");
  const empty = join(dir, "empty.mp4");
  await writeFile(empty, "");
  await reject({ file_path: text }, /real MP4, MOV or WebM/);
  await reject({ file_path: empty }, /empty/);
  await reject({ file_path: join(dir, "none.mp4") }, /No video file/);
  await reject({ file_path: "short.mp4" }, /absolute path/);
  await reject({ file_path: "/etc/passwd" }, /\.mp4/);
  await reject({ privacy: undefined }, /privacy/);
  await reject({ title: "x".repeat(101) }, /101 characters/);
  await reject({ title: " " }, /empty/);
  await reject({ description: "x".repeat(4998) }, /5005 characters/);
  await reject({ tags: ["x".repeat(501)] }, /500/);
  await reject({ thumbnail_path: text }, /real PNG or JPEG/);
  const publish_at = "2099-01-05T19:00:00Z";
  await reject({ privacy: "public", publish_at }, /needs privacy "private"/);
  await reject({ publish_at: "2020-01-01T00:00:00Z" }, /in the future/);
  await reject({ publish_at: "2099-01-05T19:00:00" }, /publish_at/);
  assert.equal(fake.calls.length, 0);
});

test("photos, music and Matroska files are not videos for YouTube", () => {
  const type = (text: string) => videoType(Buffer.from(text, "latin1"));
  assert.equal(type("\0\0\0\x14ftypqt  "), "video/quicktime");
  assert.equal(type("\x1a\x45\xdf\xa3\x42\x82\x84webm"), "video/webm");
  for (const other of ["\0\0\0\x18ftypheic", "\0\0\0\x18ftypM4A ", "\x1a\x45\xdf\xa3\x42\x82\x88matroska", ""]) {
    assert.equal(type(other), undefined, other);
  }
});

test("the file is only sent to Google over https", async () => {
  for (const location of ["https://evil.example/x", "http://www.googleapis.com/x", "https://googleapis.com.evil.example/", ""]) {
    fake.calls = [];
    youtube(undefined, location);
    await assert.rejects(uploadVideo(plan, FAST), /unexpected upload address/);
    assert.deepEqual(fake.calls.map((c) => c.method), ["POST"]);
  }
});

test("a file that changes during the upload is not retried", async () => {
  await resize(20 * MB);
  // Reading the chunk is what fails in a real request.
  const received = youtube(async (c, number) => {
    if (number === 2) await appendFile(file, "more");
    await c.body.slice(0, 1).bytes().catch((cause: Error) => {
      throw new TypeError("fetch failed", { cause });
    });
  });
  await assert.rejects(uploadVideo(plan, FAST), /file changed.*safe to try again/);
  assert.equal(received.chunks, 2);
});

test("a slow upload carries on and finishes in upload_status", async () => {
  await resize(16 * MB);
  let release = () => {};
  const paused = new Promise<void>((resolve) => (release = resolve));
  youtube((_, number) => (number === 2 ? paused : undefined));
  const slow: any = await uploadVideo(plan, { waitMs: 50 });
  assert.deepEqual([slow.state, slow.progress], ["uploading", "50% of 16.8 MB"]);
  assert.equal((await call("upload_status", { upload_id: slow.upload_id })).state, "uploading");
  await assert.rejects(call("upload_video", args), /already being uploaded/);

  release();
  let status: any;
  do {
    await new Promise((resolve) => setTimeout(resolve, 5));
    status = await call("upload_status", { upload_id: slow.upload_id });
  } while (status.state === "uploading");
  assert.deepEqual([status.state, status.video_id], ["done", ID]);
});

test("a slow upload that fails is explained in upload_status", async () => {
  youtube(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return { status: 403, body: { error: { message: "no", errors: [{ reason: "forbidden" }] } } };
  });
  const { upload_id }: any = await uploadVideo(plan, { waitMs: 10 });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const status = await call("upload_status", { upload_id });
  assert.equal(status.state, "failed");
  assert.match(status.error, /forbidden.*list_videos/);
});

test("upload_status explains an unknown id", async () => {
  await assert.rejects(call("upload_status", { upload_id: "gone" }), /restarts.*list_videos/);
});

test("a problem after the upload is a warning", async () => {
  const image = join(dir, "w.jpg");
  await writeFile(image, Buffer.from([0xff, 0xd8, 0xff, 0]));
  youtube();
  const upload = fake.respond;
  fake.respond = (c) =>
    c.path === "/upload/videos" ? upload(c) : { status: 403, body: { error: { message: "no", errors: [{ reason: "forbidden" }] } } };
  const result = await call("upload_video", { ...args, thumbnail_path: image, playlist_id: "PL" });
  assert.equal(result.video_id, ID);
  assert.match(result.warnings[0], /thumbnail failed.*forbidden.*set_thumbnail again/);
  assert.match(result.warnings[1], /playlist failed.*forbidden/);
});

test("the upload tools are described correctly", async () => {
  const { client } = await import("./client.ts");
  const tools = Object.fromEntries((await client.listTools()).tools.map((tool) => [tool.name, tool.annotations]));
  const { readOnlyHint, destructiveHint, idempotentHint } = tools.upload_video!;
  assert.deepEqual([readOnlyHint, destructiveHint, idempotentHint], [false, false, false]);
  assert.equal(tools.upload_status?.readOnlyHint, true);
});
