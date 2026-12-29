/** Uploads a video file from this computer, using Google's resumable protocol so a dropped connection can continue. */
import { randomUUID } from "node:crypto";
import { openAsBlob } from "node:fs";
import { stat } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { activeLogin, getAccessToken } from "./auth.ts";
import { applyFooter, readFooter } from "./footer.ts";
import { readImage } from "./images.ts";
import { type Privacy, addToPlaylist } from "./playlists.ts";
import {
  UPLOAD_API,
  VIDEO_PARTS,
  YouTubeError,
  checkLimits,
  futureTime,
  readError,
  sendThumbnail,
} from "./youtube.ts";

/** Must be a multiple of 256 KiB. Small enough that a slow connection finishes one before the timeout. */
const CHUNK_BYTES = 8 * 1024 * 1024;
const CHUNK_TIMEOUT_MS = 5 * 60_000;
const MAX_BYTES = 256 * 1024 ** 3;
const MAX_FAILURES = 5;
/** Chat apps give up on slow tools, so answer before that and keep uploading. */
const CHAT_WAIT_MS = 45_000;

export interface UploadPlan {
  file_path: string;
  title: string;
  description: string;
  tags?: string[];
  category_id: string;
  privacy: Privacy;
  publish_at?: string;
  playlist_id?: string;
  thumbnail_path?: string;
  footer: boolean;
  made_for_kids: boolean;
  paid_promotion: boolean;
  altered_content: boolean;
  notify_subscribers: boolean;
  language?: string;
  embeddable: boolean;
  license: "youtube" | "creativeCommon";
}

interface Upload {
  id: string;
  path: string;
  folder: string;
  channel?: string;
  total: number;
  sent: number;
  /** Once the last byte has been sent, a video may exist even if YouTube's answer never arrived. */
  sentAll: boolean;
  state: "uploading" | "done" | "failed";
  result?: object;
  error?: string;
}

const uploads = new Map<string, Upload>();

export function videoType(bytes: Uint8Array): string | undefined {
  const text = Buffer.from(bytes).toString("latin1");
  if (text.startsWith("\x1a\x45\xdf\xa3") && text.includes("webm")) return "video/webm";
  if (text.slice(4, 8) !== "ftyp") return undefined;
  const brand = text.slice(8, 12);
  // Photos and music from Apple devices use the same container.
  if (/^(hei|hev|mif1|msf1|avi|M4A|M4B)/.test(brand)) return undefined;
  return brand === "qt  " ? "video/quicktime" : "video/mp4";
}

async function openVideo(path: string) {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`No video file at ${path}`);
  if (info.size === 0) throw new Error("The video file is empty.");
  if (info.size > MAX_BYTES) throw new Error("The video is over YouTube's 256 GB limit.");
  // Reads from disk only as it is sent, and fails if the file changes in the meantime.
  const file = await openAsBlob(path);
  const type = videoType(await file.slice(0, 64).bytes());
  if (!type) throw new Error("The file must be a real MP4, MOV or WebM video.");
  return { file, type };
}

/** Ask YouTube where to send the file. No video exists until the whole file has arrived there. */
async function startSession(plan: UploadPlan, body: object, file: Blob, type: string): Promise<string> {
  const query = new URLSearchParams({
    uploadType: "resumable",
    part: VIDEO_PARTS,
    notifySubscribers: String(plan.notify_subscribers),
  });
  const res = await fetch(`${UPLOAD_API}videos?${query}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${await getAccessToken()}`,
      "content-type": "application/json; charset=UTF-8",
      "x-upload-content-length": String(file.size),
      "x-upload-content-type": type,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  }).catch((err) => {
    throw new Error(`Could not reach YouTube (${err.message}).`);
  });
  if (!res.ok) throw await readError(res);
  const location = res.headers.get("location") ?? "";
  const url = URL.canParse(location) ? new URL(location) : undefined;
  // The file and the login go to this address, so it must be Google's.
  if (url?.protocol !== "https:" || !url.hostname.endsWith(".googleapis.com")) {
    throw new Error(`YouTube gave an unexpected upload address (${url?.host || "none"}).`);
  }
  return url.href;
}

async function put(url: string, range: string, chunk?: Blob, type?: string): Promise<Response> {
  return fetch(url, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${await getAccessToken()}`,
      "content-range": range,
      ...(type && { "content-type": type }),
    },
    body: chunk,
    redirect: "manual", // 308 means "send more" here, not a redirect.
    signal: AbortSignal.timeout(CHUNK_TIMEOUT_MS),
  });
}

/** Send the file in chunks. After a failure, ask how much arrived and continue from there. */
async function sendFile(upload: Upload, url: string, file: Blob, type: string, retryMs: number): Promise<any> {
  const { total } = upload;
  let failures = 0;
  let asking = false;
  for (;;) {
    let problem: string;
    let waitMs = 0;
    try {
      const end = Math.min(upload.sent + CHUNK_BYTES, total);
      if (!asking && end === total) upload.sentAll = true;
      const res = asking
        ? await put(url, `bytes */${total}`)
        : await put(url, `bytes ${upload.sent}-${end - 1}/${total}`, file.slice(upload.sent, end), type);
      if (res.ok) {
        const video: any = await res.json();
        if (video.id) return video;
        throw new Error("YouTube's answer had no video id");
      }
      if (res.status === 308) {
        const received = Number(res.headers.get("range")?.match(/-(\d+)$/)?.[1] ?? -1) + 1;
        await res.body?.cancel();
        const progress = received > upload.sent;
        upload.sent = received;
        if (progress) failures = 0;
        // No progress is normal when only asking, unless everything arrived and YouTube is still finishing.
        if ((progress || asking) && received < total) {
          asking = false;
          continue;
        }
        problem = received < total ? "YouTube did not accept the data" : "YouTube has not confirmed the video yet";
      } else {
        const error = await readError(res);
        if (res.status < 500 && res.status !== 408 && res.status !== 429) throw error;
        problem = error.message;
        waitMs = Math.min(Number(res.headers.get("retry-after")) || 0, 60) * 1000;
      }
    } catch (err) {
      if (err instanceof YouTubeError) throw err;
      if ((err as any).cause?.name === "NotReadableError") throw new Error("The file changed or was removed during the upload.");
      problem = (err as Error).message;
    }
    if (++failures > MAX_FAILURES) throw new Error(`The upload kept failing (${problem}).`);
    await sleep(Math.max(waitMs, retryMs * 2 ** (failures - 1)));
    asking = true;
  }
}

async function finish(plan: UploadPlan, image: Awaited<ReturnType<typeof readImage>> | undefined, video: any) {
  // The video exists now, so later failures are reported instead of thrown. Throwing would invite a duplicate.
  const id: string = video.id;
  const warnings: string[] = [];
  const saved = video.status ?? {};
  if (saved.privacyStatus && saved.privacyStatus !== plan.privacy) {
    warnings.push(`YouTube made the video ${saved.privacyStatus} instead of ${plan.privacy}.`);
  }
  if (image) {
    await sendThumbnail(id, image).catch((err) =>
      warnings.push(
        `Setting the thumbnail failed: ${err.message} YouTube only accepts one for a Short after processing it, ` +
          "so try set_thumbnail again in a few minutes.",
      ),
    );
  }
  if (plan.playlist_id) {
    await addToPlaylist(plan.playlist_id, [id]).catch((err) => warnings.push(`Adding to the playlist failed: ${err.message}`));
  }
  const studio_url = `https://studio.youtube.com/video/${id}/edit`;
  return {
    video_id: id,
    url: `https://youtu.be/${id}`,
    studio_url,
    privacy: saved.privacyStatus ?? plan.privacy,
    publish_at: saved.publishAt ?? plan.publish_at ?? null,
    warnings,
    next_step:
      "YouTube may need a few minutes to process the video. The API cannot set a Short's \"Related video\", so if this " +
      `is a clip from a stream, ask the user to pick that stream at ${studio_url}`,
  };
}

function report(upload: Upload) {
  const { id: upload_id, state, sent, total, result, error } = upload;
  const channel = upload.channel && { channel: upload.channel };
  if (state === "failed") return { ...channel, upload_id, state, error };
  if (state === "done") return { ...channel, upload_id, state, ...result };
  return {
    ...channel,
    upload_id,
    state,
    progress: `${Math.floor((sent / total) * 100)}% of ${(total / 1e6).toFixed(1)} MB`,
    note: "Still uploading in the background. Check upload_status in a minute, and do not call upload_video again.",
  };
}

export async function uploadVideo(plan: UploadPlan, { waitMs = CHAT_WAIT_MS, retryMs = 1000 } = {}) {
  // Check everything first, so a bad input never leaves a wrong video on the channel.
  if (plan.publish_at && plan.privacy !== "private") {
    throw new Error('publish_at needs privacy "private". YouTube makes the video public at that time.');
  }
  const publishAt = plan.publish_at && futureTime("publish_at", plan.publish_at);
  const title = plan.title.trim();
  const description = plan.footer ? applyFooter(plan.description, await readFooter()) : plan.description;
  const tags = plan.tags?.map((tag) => tag.trim()).filter(Boolean);
  checkLimits({ title, description, tags });
  // Read now, because the clipboard may hold something else by the time the upload is done.
  const image = plan.thumbnail_path ? await readImage(plan.thumbnail_path) : undefined;
  const { file, type } = await openVideo(plan.file_path);
  const { folder, title: channel } = activeLogin();
  const running = [...uploads.values()].find(
    (item) => item.state === "uploading" && item.path === plan.file_path && item.folder === folder,
  );
  if (running) throw new Error(`This file is already being uploaded. Use upload_status with upload_id ${running.id}.`);

  const body = {
    snippet: {
      title,
      description,
      tags,
      categoryId: plan.category_id,
      defaultLanguage: plan.language,
      defaultAudioLanguage: plan.language,
    },
    status: {
      privacyStatus: plan.privacy,
      publishAt,
      license: plan.license,
      embeddable: plan.embeddable,
      selfDeclaredMadeForKids: plan.made_for_kids,
      containsSyntheticMedia: plan.altered_content,
    },
    paidProductPlacementDetails: { hasPaidProductPlacement: plan.paid_promotion },
  };
  const upload: Upload = {
    id: randomUUID(),
    path: plan.file_path,
    folder,
    channel,
    total: file.size,
    sent: 0,
    sentAll: false,
    state: "uploading",
  };
  uploads.set(upload.id, upload);
  const job = (async () => {
    try {
      const video = await sendFile(upload, await startSession(plan, body, file, type), file, type, retryMs);
      upload.result = await finish(plan, image, video);
      upload.state = "done";
    } catch (err) {
      const hint = upload.sentAll
        ? "The video may still have been created: check list_videos before trying again."
        : "No video was created, so it is safe to try again.";
      upload.error = `${(err as Error).message} ${hint}`;
      upload.state = "failed";
    }
  })();

  const timer = new AbortController();
  await Promise.race([job, sleep(waitMs, undefined, { signal: timer.signal })]).finally(() => timer.abort());
  if (upload.state === "failed") throw new Error(upload.error);
  return report(upload);
}

export function uploadStatus(id: string) {
  const upload = uploads.get(id);
  if (!upload) {
    throw new Error(
      `No upload with id ${id}. Uploads are forgotten when the server restarts, which also stops unfinished ones. ` +
        "Check list_videos to see if the video is there before uploading it again.",
    );
  }
  return report(upload);
}
