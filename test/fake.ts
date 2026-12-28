/** A logged-in config folder and a fake YouTube API. Import this before anything from src. */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach } from "node:test";

export const dir = await mkdtemp(join(tmpdir(), "ytstudio-test-"));
process.env.YTSTUDIO_CONFIG_DIR = dir;
const { saveLogin } = await import("../src/auth.ts");
await saveLogin({ client_id: "id", client_secret: "secret", refresh_token: "refresh" });

export const video = () => ({
  id: "abcdefghijk",
  snippet: {
    title: "Wrong title",
    description: "Old description",
    tags: ["ps5", "Live Stream"],
    categoryId: "20",
    defaultAudioLanguage: "hi",
  },
  status: {
    privacyStatus: "public",
    license: "youtube",
    embeddable: true,
    publicStatsViewable: true,
    selfDeclaredMadeForKids: false,
  } as any,
  paidProductPlacementDetails: { hasPaidProductPlacement: false } as any,
});

export type Call = { method: string; path: string; query: URLSearchParams; body: any };
export const fake: { calls: Call[]; respond: (call: Call) => { status?: number; body: unknown } } = {
  calls: [],
  respond: () => ({ body: {} }),
};

beforeEach(() => {
  fake.calls = [];
  fake.respond = () => ({ body: {} });
  globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "t", expires_in: 3600 });
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    const path = url.pathname.replace("/youtube/v3/", "/");
    const call = { method: init.method ?? "GET", path, query: url.searchParams, body };
    fake.calls.push(call);
    const res = fake.respond(call);
    return Response.json(res.body, { status: res.status ?? 200 });
  }) as typeof fetch;
});
