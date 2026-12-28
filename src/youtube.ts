import { readFile, stat } from "node:fs/promises";
import { getAccessToken } from "./auth.ts";

const API = "https://www.googleapis.com/youtube/v3/";
const UPLOAD_API = "https://www.googleapis.com/upload/youtube/v3/";
const MAX_THUMBNAIL_BYTES = 50 * 1024 * 1024;
const VIDEO_PARTS = "snippet,status,paidProductPlacementDetails";

type Params = Record<string, string>;

export class YouTubeError extends Error {
  reason: string;
  constructor(reason: string, message: string) {
    super(`YouTube API error (${reason}): ${message}`);
    this.reason = reason;
  }
}

async function request(url: string, params: Params, init: RequestInit = {}): Promise<any> {
  const res = await fetch(`${url}?${new URLSearchParams(params)}`, {
    ...init,
    headers: { ...init.headers, authorization: `Bearer ${await getAccessToken()}` },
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

const get = (path: string, params: Params) => request(API + path, params);

const send = (method: "POST" | "PUT", path: string, params: Params, body: unknown) =>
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
    if (changes.title !== undefined) {
      if (!next.title) throw new Error("title cannot be empty.");
      checkText("title", next.title, 100);
    }
    if (changes.description !== undefined) checkText("description", next.description, 5000);
    if (editsTags && tagLength(next.tags) > 500) {
      throw new Error(`tags add up to ${tagLength(next.tags)} characters; YouTube allows 500. Remove some.`);
    }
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

  const videos = new Map<string, object>();
  const add = (id: string, item: any, state: string, date?: string) => {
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

export async function setThumbnail(videoId: string, imagePath: string) {
  const info = await stat(imagePath).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`No image file at ${imagePath}`);
  if (info.size > MAX_THUMBNAIL_BYTES) throw new Error("The image is over YouTube's 50 MB limit.");
  const image = await readFile(imagePath);
  const type = imageType(image);
  if (!type) throw new Error("The thumbnail must be a real PNG or JPEG file. Convert it first.");

  await request(
    `${UPLOAD_API}thumbnails/set`,
    { videoId, uploadType: "media" },
    { method: "POST", headers: { "content-type": type }, body: image },
  );
  return { updated: true, video_id: videoId, studio_url: `https://studio.youtube.com/video/${videoId}/edit` };
}

// ---------- playlists ----------

export async function listPlaylists() {
  const playlists: object[] = [];
  let pageToken = "";
  do {
    const page = await get("playlists", {
      part: "snippet,status,contentDetails",
      mine: "true",
      maxResults: "50",
      ...(pageToken && { pageToken }),
    });
    for (const item of page.items ?? []) {
      playlists.push({
        id: item.id,
        title: item.snippet.title,
        privacy: item.status.privacyStatus,
        videos: item.contentDetails.itemCount,
      });
    }
    pageToken = page.nextPageToken ?? "";
  } while (pageToken);
  return { playlists };
}

export async function addToPlaylist(playlistId: string, videoIds: string[]) {
  const added: string[] = [];
  const already_in_playlist: string[] = [];
  const failed: { video_id: string; error: string }[] = [];
  // One at a time: this keeps the order, and parallel inserts into one playlist can conflict.
  for (const videoId of new Set(videoIds)) {
    try {
      const existing = await get("playlistItems", { part: "id", playlistId, videoId });
      if (existing.items?.length) {
        already_in_playlist.push(videoId);
        continue;
      }
      await send("POST", "playlistItems", { part: "snippet" }, {
        snippet: { playlistId, resourceId: { kind: "youtube#video", videoId } },
      });
      added.push(videoId);
    } catch (err) {
      failed.push({ video_id: videoId, error: (err as Error).message });
    }
  }
  if (failed.length && !added.length && !already_in_playlist.length) throw new Error(failed[0].error);
  return { added, already_in_playlist, failed };
}
