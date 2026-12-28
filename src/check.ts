import { readFooter } from "./footer.ts";
import { videosInPlaylists } from "./playlists.ts";
import { VIDEO_PARTS, get, listVideos } from "./youtube.ts";

const FILLER = new Set(
  "live stream streaming livestream broadcast video gameplay game gaming untitled test new my the a on obs ps4 ps5 pc".split(" "),
);

/** True when nothing is left of a title after removing the channel name, filler words and numbers. */
export function isGenericTitle(title: string, channelName = ""): boolean {
  const words = title
    .toLowerCase()
    .replace(channelName.toLowerCase(), " ")
    .split(/[^\p{L}\p{M}\p{N}]+/u);
  return words.every((word) => !word || /^\p{N}+$/u.test(word) || FILLER.has(word));
}

export function findProblems(video: any, context: { inPlaylist: boolean; footer: string }): string[] {
  const { snippet, status } = video;
  const description = snippet.description?.trim() ?? "";
  const problems: string[] = [];
  if (isGenericTitle(snippet.title, snippet.channelTitle)) problems.push("generic title");
  if (!description || description === context.footer) problems.push("empty description");
  else if (context.footer && !description.endsWith(context.footer)) problems.push("footer missing or outdated");
  if (!snippet.tags?.length) problems.push("no tags");
  if (video.contentDetails?.hasCustomThumbnail === false) problems.push("no custom thumbnail");
  if (!context.inPlaylist) problems.push("not in any playlist");
  if (status.selfDeclaredMadeForKids === undefined) problems.push("made for kids not answered");
  if (status.selfDeclaredMadeForKids === true) problems.push("marked as made for kids");
  if (video.paidProductPlacementDetails?.hasPaidProductPlacement === undefined) {
    problems.push("paid promotion not answered");
  }
  return problems;
}

export async function checkVideos(limit: number) {
  const [{ videos: listed }, inPlaylists, footer] = await Promise.all([
    listVideos(limit),
    videosInPlaylists(),
    readFooter(),
  ]);

  const details = new Map<string, any>();
  // The API takes at most 50 ids per request.
  for (let i = 0; i < listed.length; i += 50) {
    const id = listed.slice(i, i + 50).map((video) => video.id).join(",");
    const page = await get("videos", { part: `${VIDEO_PARTS},contentDetails`, id, maxResults: "50" });
    for (const video of page.items ?? []) details.set(video.id, video);
  }

  const results = listed
    .filter(({ id }) => details.has(id))
    .map(({ id, title, state }) => ({
      id,
      title,
      state,
      problems: findProblems(details.get(id), { inPlaylist: inPlaylists.has(id), footer: footer.text }),
    }));
  return { checked: results.length, needs_fixing: results.filter((video) => video.problems.length > 0) };
}
