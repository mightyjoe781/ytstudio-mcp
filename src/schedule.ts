import { applyFooter, readFooter } from "./footer.ts";
import { readImage } from "./images.ts";
import { type Privacy, addToPlaylist } from "./playlists.ts";
import { checkLimits, get, send, setThumbnail, updateVideo } from "./youtube.ts";

export interface StreamPlan {
  title: string;
  start_time: string;
  privacy: Privacy;
  description: string;
  tags?: string[];
  category_id: string;
  thumbnail_path?: string;
  playlist_id?: string;
  stream_key_name?: string;
}

/** Pick which saved stream key the stream uses. Never returns the secret key itself. */
async function pickStreamKey(name?: string): Promise<{ id: string; name: string } | undefined> {
  const res = await get("liveStreams", { part: "id,snippet", mine: "true", maxResults: "50" });
  const keys = (res.items ?? []).map((item: any) => ({ id: item.id, name: item.snippet.title }));
  const matches = name ? keys.filter((key: any) => key.name.toLowerCase() === name.toLowerCase()) : keys;
  if (matches.length === 1) return matches[0];
  if (!name && keys.length === 0) return undefined;
  const names = keys.map((key: any) => `"${key.name}"`).join(", ") || "none";
  throw new Error(
    matches.length === 0
      ? `No stream key is named "${name}". Available: ${names}.`
      : `Several stream keys match. Ask the user which one OBS uses and pass stream_key_name. Available: ${names}.`,
  );
}

export async function scheduleStream(plan: StreamPlan) {
  // Check everything first, so a bad input does not leave a half-made stream behind.
  if (Date.parse(plan.start_time) <= Date.now()) throw new Error("start_time must be in the future.");
  const description = applyFooter(plan.description, await readFooter());
  checkLimits({ title: plan.title, description, tags: plan.tags });
  if (plan.thumbnail_path) await readImage(plan.thumbnail_path);
  const key = await pickStreamKey(plan.stream_key_name);

  const { id } = await send("POST", "liveBroadcasts", { part: "snippet,status,contentDetails" }, {
    snippet: {
      title: plan.title.trim(),
      description,
      scheduledStartTime: new Date(plan.start_time).toISOString(),
      categoryId: plan.category_id,
    },
    status: { privacyStatus: plan.privacy, selfDeclaredMadeForKids: false },
    contentDetails: { enableAutoStart: true, enableAutoStop: true },
  });

  // The stream exists now, so later failures are reported instead of thrown. Throwing would invite a duplicate.
  const warnings: string[] = [];
  const attempt = async (what: string, step: () => Promise<unknown>) => {
    try {
      await step();
      return true;
    } catch (err) {
      warnings.push(`${what} failed: ${(err as Error).message}`);
      return false;
    }
  };
  const connected =
    key !== undefined &&
    (await attempt("Connecting the stream key", () =>
      send("POST", "liveBroadcasts/bind", { part: "id", id, streamId: key.id }),
    ));
  await attempt("Setting tags and paid promotion", () => updateVideo(id, { tags: plan.tags }));
  const { thumbnail_path, playlist_id } = plan;
  if (thumbnail_path) await attempt("Setting the thumbnail", () => setThumbnail(id, thumbnail_path));
  if (playlist_id) await attempt("Adding to the playlist", () => addToPlaylist(playlist_id, [id]));

  return {
    scheduled: true,
    video_id: id as string,
    url: `https://youtu.be/${id}`,
    studio_url: `https://studio.youtube.com/video/${id}/livestreaming`,
    next_step: connected
      ? `Start streaming in OBS with the stream key "${key.name}". YouTube goes live by itself.`
      : "No stream key is connected. In OBS, use Manage Broadcast to select this stream before starting.",
    warnings,
  };
}
