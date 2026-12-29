/**
 * The channels that are logged in. The first one lives in the config folder itself and each other one in
 * channels/<id>, with its own login and footer.
 */
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG_DIR, LOGIN_HINT, LoginExpiredError, type StoredLogin, readLogin, saveLogin, useLogin } from "./auth.ts";
import { get } from "./youtube.ts";

export interface Channel {
  id: string;
  title: string;
  handle?: string;
}
type LoggedIn = Partial<Channel> & { folder: string; problem?: string };

export const toChannel = (item: any): Channel => ({ id: item.id, title: item.snippet.title, handle: item.snippet.customUrl });

/** Ties the saved name to one login, so it is never trusted after the login was replaced. */
const fingerprint = (login: StoredLogin) => createHash("sha256").update(login.refresh_token).digest("hex").slice(0, 16);

const saveName = (folder: string, login: StoredLogin, channel: Channel) =>
  writeFile(join(folder, "channel.json"), JSON.stringify({ ...channel, login: fingerprint(login) }, null, 2));

async function savedName(folder: string): Promise<(Channel & { login: string }) | undefined> {
  try {
    return JSON.parse(await readFile(join(folder, "channel.json"), "utf8"));
  } catch {
    return undefined;
  }
}

export async function loginFolders(): Promise<string[]> {
  const extra = join(CONFIG_DIR, "channels");
  const names = await readdir(extra).catch(() => []);
  const folders = [CONFIG_DIR, ...names.sort().map((name) => join(extra, name))];
  const logins = await Promise.all(folders.map((folder) => readLogin(folder)));
  return folders.filter((_, i) => logins[i]);
}

async function identify(folder: string, fresh = false): Promise<Channel> {
  const login = (await readLogin(folder))!;
  const saved = await savedName(folder);
  if (!fresh && saved?.login === fingerprint(login)) return saved;
  const item = (await useLogin({ folder }, () => get("channels", { part: "snippet", mine: "true" }))).items?.[0];
  if (!item) throw new Error("This login has no YouTube channel.");
  const channel = toChannel(item);
  await saveName(folder, login, channel);
  return channel;
}

/** One broken login must not stop the others from being used. */
async function loggedIn(fresh = false): Promise<LoggedIn[]> {
  return Promise.all(
    (await loginFolders()).map(async (folder) => {
      try {
        const { id, title, handle } = await identify(folder, fresh);
        return { folder, id, title, handle };
      } catch (err) {
        const saved = await savedName(folder);
        return { folder, id: saved?.id, title: saved?.title, handle: saved?.handle, problem: (err as Error).message };
      }
    }),
  );
}

export async function listChannels() {
  return { channels: (await loggedIn(true)).map(({ folder, ...channel }) => channel) };
}

/** Find the login to use. With several channels the name is required, so nothing lands on the wrong one. */
export async function pickChannel(name?: string): Promise<{ folder: string; title?: string }> {
  const folders = await loginFolders();
  if (!folders.length) throw new Error(`Not logged in to YouTube. ${LOGIN_HINT}`);
  if (folders.length === 1 && !name) return { folder: folders[0] };

  const channels = await loggedIn();
  const names = channels.map((channel) => `"${channel.title ?? "unknown"}" (${channel.id ?? channel.problem})`).join(", ");
  if (!name) throw new Error(`Several channels are logged in. Ask the user which one if unsure, and pass channel. Available: ${names}.`);
  const wanted = name.trim().toLowerCase();
  const byId = channels.filter((channel) => channel.id === name.trim());
  const matches = byId.length
    ? byId
    : channels.filter(({ title, handle }) =>
        [title, handle, handle?.replace(/^@/, "")].some((value) => value?.toLowerCase() === wanted),
      );
  if (matches.length > 1) throw new Error(`Several channels are called "${name}". Pass the id instead. Available: ${names}.`);
  if (!matches.length) {
    throw new Error(`"${name}" is not logged in. Available: ${names}. Use youtube_login to add another channel.`);
  }
  return { folder: matches[0].folder, title: matches[0].title };
}

/** Save a new login: over the old one for the same channel, or next to the others. */
export async function saveChannel(login: StoredLogin, channel: Channel): Promise<void> {
  const folder = await folderFor(channel.id);
  await saveLogin(login, folder);
  await saveName(folder, login, channel);
}

async function folderFor(id: string): Promise<string> {
  if (!/^[\w-]+$/.test(id ?? "")) throw new Error("YouTube returned an unexpected channel id.");
  if (await readLogin(CONFIG_DIR)) {
    try {
      if ((await identify(CONFIG_DIR)).id === id) return CONFIG_DIR;
    } catch (err) {
      // An expired login that was never identified is of no use to anyone, so the new one takes its place.
      if (err instanceof LoginExpiredError) return CONFIG_DIR;
      throw new Error(`Could not check which channel is already logged in, so nothing was saved. ${(err as Error).message}`);
    }
  } else {
    // The folder may still hold the footer of a channel that was removed.
    const removed = await savedName(CONFIG_DIR);
    if (!removed || removed.id === id) return CONFIG_DIR;
  }
  return join(CONFIG_DIR, "channels", id);
}
