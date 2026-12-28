import { get, send } from "./youtube.ts";

export type Privacy = "public" | "unlisted" | "private";

/** Read every page of a list endpoint. */
async function getAll(path: string, params: Record<string, string>): Promise<any[]> {
  const items: any[] = [];
  let pageToken = "";
  do {
    const page = await get(path, { ...params, maxResults: "50", ...(pageToken && { pageToken }) });
    items.push(...(page.items ?? []));
    pageToken = page.nextPageToken ?? "";
  } while (pageToken);
  return items;
}

export async function listPlaylists() {
  const items = await getAll("playlists", { part: "snippet,status,contentDetails", mine: "true" });
  return {
    playlists: items.map((item) => ({
      id: item.id as string,
      title: item.snippet.title as string,
      privacy: item.status.privacyStatus as Privacy,
      videos: item.contentDetails.itemCount as number,
    })),
  };
}

/** Ids of every video that is in at least one of the channel's playlists. */
export async function videosInPlaylists(): Promise<Set<string>> {
  const { playlists } = await listPlaylists();
  const contents = await Promise.all(
    playlists
      .filter((playlist) => playlist.videos > 0)
      .map((playlist) => getAll("playlistItems", { part: "contentDetails", playlistId: playlist.id })),
  );
  return new Set(contents.flat().map((item) => item.contentDetails.videoId));
}

export async function createPlaylist(title: string, description: string, privacy: Privacy) {
  const name = title.trim();
  const { playlists } = await listPlaylists();
  const existing = playlists.find((playlist) => playlist.title.toLowerCase() === name.toLowerCase());
  if (existing) return { created: false, note: "A playlist with this title already exists.", playlist: existing };

  const saved = await send("POST", "playlists", { part: "snippet,status" }, {
    snippet: { title: name, description },
    status: { privacyStatus: privacy },
  });
  return { created: true, playlist: { id: saved.id as string, title: name, privacy, videos: 0 } };
}

/**
 * Run one step per video and collect the outcomes. One at a time: this keeps the order,
 * and parallel writes to one playlist can conflict.
 */
async function forEachVideo(videoIds: string[], step: (videoId: string) => Promise<boolean>) {
  const changed: string[] = [];
  const skipped: string[] = [];
  const failed: { video_id: string; error: string }[] = [];
  for (const videoId of new Set(videoIds)) {
    try {
      ((await step(videoId)) ? changed : skipped).push(videoId);
    } catch (err) {
      failed.push({ video_id: videoId, error: (err as Error).message });
    }
  }
  if (failed.length && !changed.length && !skipped.length) throw new Error(failed[0].error);
  return { changed, skipped, failed };
}

async function findEntries(playlistId: string, videoId: string): Promise<any[]> {
  const items = await getAll("playlistItems", { part: "id,contentDetails", playlistId, videoId });
  // Entries get deleted based on this, so do not rely on the API's filter alone.
  return items.filter((item) => item.contentDetails.videoId === videoId);
}

export async function addToPlaylist(playlistId: string, videoIds: string[]) {
  const { changed, skipped, failed } = await forEachVideo(videoIds, async (videoId) => {
    if ((await findEntries(playlistId, videoId)).length) return false;
    await send("POST", "playlistItems", { part: "snippet" }, {
      snippet: { playlistId, resourceId: { kind: "youtube#video", videoId } },
    });
    return true;
  });
  return { added: changed, already_in_playlist: skipped, failed };
}

export async function removeFromPlaylist(playlistId: string, videoIds: string[]) {
  const { changed, skipped, failed } = await forEachVideo(videoIds, async (videoId) => {
    const entries = await findEntries(playlistId, videoId);
    for (const entry of entries) await send("DELETE", "playlistItems", { id: entry.id });
    return entries.length > 0;
  });
  return { removed: changed, not_in_playlist: skipped, failed };
}
