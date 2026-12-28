import { readFile, stat } from "node:fs/promises";
import { getAccessToken } from "./auth.ts";
import { applyFooter, readFooter } from "./footer.ts";

const API = "https://www.googleapis.com/youtube/v3/";
const UPLOAD_API = "https://www.googleapis.com/upload/youtube/v3/";
const MAX_THUMBNAIL_BYTES = 50 * 1024 * 1024;
export const VIDEO_PARTS = "snippet,status,paidProductPlacementDetails";

/** Long enough for a large thumbnail on a slow connection. */
const TIMEOUT_MS = 60_000;

type Params = Record<string, string>;

export class YouTubeError extends Error {
  reason: string;
  constructor(reason: string, message: string) {
    super(`YouTube API error (${reason}): ${message}`);
    this.reason = reason;
  }
}

async function request(url: string, params: Params, init: RequestInit = {}): Promise<any> {
  const token = await getAccessToken();
  const res = await fetch(`${url}?${new URLSearchParams(params)}`, {
    ...init,
    headers: { ...init.headers, authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch((err) => {
    const hint = init.method ? " The change may still have gone through: check before trying again." : "";
    throw new Error(`Could not reach YouTube (${err.message}).${hint}`);
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = body.error?.errors?.[0]?.reason ?? `HTTP ${res.status}`;
    // Google puts HTML links in some messages.
    const message = String(body.error?.message ?? res.statusText).replace(/<[^>]+>/g, "");
    const hint = reason === "quotaExceeded" ? " The daily quota resets at midnight Pacific time." : "";
    throw new YouTubeError(reason, message + hint);
  }
  return body;
}

export const get = (path: string, params: Params) => request(API + path, params);

export const send = (method: "POST" | "PUT" | "DELETE", path: string, params: Params, body?: unknown) =>
  request(API + path, params, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

// ---------- videos ----------

export interface VideoChanges {
  title?: string;
  description?: string;
  tags?: string[];
  add_tags?: string[];
  remove_tags?: string[];
  category_id?: string;
  made_for_kids?: boolean;
  paid_promotion?: boolean;
  /** Add the saved footer. On by default when the description changes. */
  footer?: boolean;
}

export function describeVideo(video: any) {
  const { snippet = {}, status = {} } = video;
  return {
    id: video.id,
    title: snippet.title,
    description: snippet.description ?? "",
    tags: snippet.tags ?? [],
    category_id: snippet.categoryId,
    privacy: status.privacyStatus,
    made_for_kids: status.selfDeclaredMadeForKids ?? null,
    paid_promotion: video.paidProductPlacementDetails?.hasPaidProductPlacement ?? null,
    url: `https://youtu.be/${video.id}`,
    studio_url: `https://studio.youtube.com/video/${video.id}/edit`,
  };
}

/** YouTube's own count: tags with spaces cost 2 extra (quotes), plus one separator between tags. */
export function tagLength(tags: string[]): number {
  return tags.reduce((sum, tag) => sum + [...tag].length + (tag.includes(" ") ? 2 : 0), Math.max(0, tags.length - 1));
}

function editTags(current: string[], changes: VideoChanges): string[] {
  const removed = new Set(changes.remove_tags?.map((tag) => tag.trim().toLowerCase()));
  const seen = new Set<string>();
  return [...(changes.tags ?? current), ...(changes.add_tags ?? [])]
    .map((tag) => tag.trim())
    .filter((tag) => {
      const key = tag.toLowerCase();
      if (!key || removed.has(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** Check text against YouTube's limits before sending anything. */
export function checkLimits({ title, description, tags }: Pick<VideoChanges, "title" | "description" | "tags">): void {
  if (title !== undefined) {
    if (!title.trim()) throw new Error("title cannot be empty.");
    checkText("title", title.trim(), 100);
  }
  if (description !== undefined) checkText("description", description, 5000);
  if (tags && tagLength(tags) > 500) {
    throw new Error(`tags add up to ${tagLength(tags)} characters; YouTube allows 500. Remove some.`);
  }
}

function checkText(name: string, value: string, max: number): void {
  const length = [...value].length;
  if (length > max) throw new Error(`${name} is ${length} characters; YouTube allows ${max}.`);
  if (/[<>]/.test(value)) throw new Error(`${name} cannot contain < or >.`);
}

/**
 * Build a videos.update request. YouTube clears or resets most fields left out of a part,
 * so every part we send carries all of its current writable values.
 *
 * "Not for kids" and "no paid promotion" are filled in when never answered. An existing
 * "yes" is only changed when asked, so fixing a title cannot drop a sponsorship disclosure.
 */
export function buildUpdate(current: any, changes: VideoChanges, now = Date.now()): { parts: string[]; body: any } {
  const { snippet, status } = current;
  const parts: string[] = [];
  const body: any = { id: current.id };

  const editsTags = changes.tags || changes.add_tags || changes.remove_tags;
  if (changes.title !== undefined || changes.description !== undefined || changes.category_id || editsTags) {
    const next = {
      title: changes.title?.trim() ?? snippet.title,
      description: changes.description ?? snippet.description ?? "",
      tags: editsTags ? editTags(snippet.tags ?? [], changes) : snippet.tags,
      categoryId: changes.category_id ?? snippet.categoryId,
      defaultLanguage: snippet.defaultLanguage,
      defaultAudioLanguage: snippet.defaultAudioLanguage,
    };
    // Only what is being edited: an untouched field is already accepted by YouTube.
    checkLimits({ title: changes.title, description: changes.description, tags: editsTags ? next.tags : undefined });
    parts.push("snippet");
    body.snippet = next;
  }

  const kids = changes.made_for_kids ?? status.selfDeclaredMadeForKids ?? false;
  if (kids !== status.selfDeclaredMadeForKids) {
    parts.push("status");
    // YouTube rejects a schedule that has already passed, so only a live one is sent back.
    const scheduled = status.publishAt && Date.parse(status.publishAt) > now;
    body.status = {
      privacyStatus: status.privacyStatus,
      publishAt: scheduled ? status.publishAt : undefined,
      license: status.license,
      embeddable: status.embeddable,
      publicStatsViewable: status.publicStatsViewable,
      selfDeclaredMadeForKids: kids,
    };
  }

  const currentPaid = current.paidProductPlacementDetails?.hasPaidProductPlacement;
  const paid = changes.paid_promotion ?? currentPaid ?? false;
  if (paid !== currentPaid) {
    parts.push("paidProductPlacementDetails");
    body.paidProductPlacementDetails = { hasPaidProductPlacement: paid };
  }

  return { parts, body };
}

async function fetchVideo(videoId: string): Promise<any> {
  const video = (await get("videos", { part: VIDEO_PARTS, id: videoId })).items?.[0];
  if (!video) throw new Error(`No video found with id ${videoId}. Use list_videos to find the right id.`);
  return video;
}

export const getVideo = async (videoId: string) => describeVideo(await fetchVideo(videoId));

export async function updateVideo(videoId: string, changes: VideoChanges) {
  const current = await fetchVideo(videoId);
  const description = changes.description ?? (changes.footer ? (current.snippet.description ?? "") : undefined);
  if (description !== undefined && changes.footer !== false) {
    changes = { ...changes, description: applyFooter(description, await readFooter()) };
  }
  const { parts, body } = buildUpdate(current, changes);
  const before = describeVideo(current);
  if (parts.length === 0) return { updated: false, note: "Nothing to change.", video: before };

  // The response only holds the parts we sent. Reading the video again could return stale data.
  const saved = await send("PUT", "videos", { part: parts.join(",") }, body);
  const after = describeVideo({ ...current, ...saved });
  // Old values of whatever changed, so an edit can be undone.
  const previous = Object.fromEntries(
    Object.entries(before).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify((after as any)[key])),
  );
  return { updated: true, previous, video: after };
}

/** Streams that are live or upcoming are not reliably in the uploads playlist. */
async function listStreams(broadcastStatus: "active" | "upcoming"): Promise<any[]> {
  try {
    const res = await get("liveBroadcasts", {
      part: "id,snippet,status",
      broadcastStatus,
      maxResults: "10",
    });
    return res.items ?? [];
  } catch (err) {
    if (err instanceof YouTubeError && err.reason === "liveStreamingNotEnabled") return [];
    throw err;
  }
}

export interface ListedVideo {
  id: string;
  title: string;
  state: "live" | "upcoming" | "uploaded";
  privacy?: string;
  date?: string;
}

export async function listVideos(limit: number) {
  const [live, upcoming, channels] = await Promise.all([
    listStreams("active"),
    listStreams("upcoming"),
    get("channels", { part: "contentDetails", mine: "true" }),
  ]);
  const uploads = channels.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!uploads) throw new Error("The logged-in account has no YouTube channel.");
  const recent = await get("playlistItems", {
    part: "snippet,status",
    playlistId: uploads,
    maxResults: String(limit),
  }).catch((err) => {
    // A channel with no uploads yet has no uploads playlist.
    if (err instanceof YouTubeError && err.reason === "playlistNotFound") return { items: [] };
    throw err;
  });

  const videos = new Map<string, ListedVideo>();
  const add = (id: string, item: any, state: ListedVideo["state"], date?: string) => {
    if (videos.has(id)) return;
    videos.set(id, { id, title: item.snippet.title, state, privacy: item.status?.privacyStatus, date });
  };
  for (const item of live) add(item.id, item, "live", item.snippet.actualStartTime);
  for (const item of upcoming) add(item.id, item, "upcoming", item.snippet.scheduledStartTime);
  for (const item of recent.items ?? []) {
    add(item.snippet.resourceId.videoId, item, "uploaded", item.snippet.publishedAt);
  }
  return { videos: [...videos.values()] };
}

// ---------- thumbnails ----------

export function imageType(bytes: Uint8Array): "image/png" | "image/jpeg" | undefined {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  return undefined;
}

export async function readThumbnail(imagePath: string) {
  const info = await stat(imagePath).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`No image file at ${imagePath}`);
  if (info.size > MAX_THUMBNAIL_BYTES) throw new Error("The image is over YouTube's 50 MB limit.");
  const image = await readFile(imagePath);
  const type = imageType(image);
  if (!type) throw new Error("The thumbnail must be a real PNG or JPEG file. Convert it first.");
  return { image, type };
}

export async function setThumbnail(videoId: string, imagePath: string) {
  const { image, type } = await readThumbnail(imagePath);
  await request(
    `${UPLOAD_API}thumbnails/set`,
    { videoId, uploadType: "media" },
    { method: "POST", headers: { "content-type": type }, body: image },
  );
  return { updated: true, video_id: videoId, studio_url: `https://studio.youtube.com/video/${videoId}/edit` };
}
