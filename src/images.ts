/** Finds thumbnail images on this computer, since images attached to a chat never reach the server. */
import { execFile } from "node:child_process";
import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const MAX_BYTES = 50 * 1024 * 1024;
const run = promisify(execFile);
/** Hex doubles the size of the image. */
const osascript = async (script: string) =>
  (await run("osascript", ["-e", script], { maxBuffer: MAX_BYTES * 2 + 1024, timeout: 30_000 })).stdout.trim();

export function imageType(bytes: Uint8Array): "image/png" | "image/jpeg" | undefined {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  return undefined;
}

async function readFromDisk(path: string): Promise<Uint8Array<ArrayBuffer>> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`No image file at ${path}`);
  if (info.size > MAX_BYTES) throw new Error("The image is over YouTube's 50 MB limit.");
  return new Uint8Array(await readFile(path));
}

async function readClipboard(): Promise<Uint8Array<ArrayBuffer>> {
  if (process.platform !== "darwin") throw new Error("Reading the clipboard only works on macOS. Save the image first.");
  const contents = await osascript("clipboard info");
  // A file copied in Finder also offers its icon as an image, so look for the file first.
  if (contents.includes("furl")) return readFromDisk(await osascript("POSIX path of (the clipboard as «class furl»)"));
  if (!/PNGf|TIFF|JPEG/.test(contents)) throw new Error("There is no image on the clipboard. Ask the user to copy it.");
  const hex = (await osascript("the clipboard as «class PNGf»")).match(/PNGf([0-9A-F]+)/)?.[1];
  if (!hex) throw new Error("Could not read the image on the clipboard. Save it to Downloads instead.");
  return new Uint8Array(Buffer.from(hex, "hex"));
}

export async function readImage(source: string) {
  const image = source === "clipboard" ? await readClipboard() : await readFromDisk(source);
  if (image.length > MAX_BYTES) throw new Error("The image is over YouTube's 50 MB limit.");
  const type = imageType(image);
  if (!type) throw new Error("The thumbnail must be a real PNG or JPEG file. Convert it first.");
  return { image, type };
}

export async function recentImages(folders = ["Downloads", "Desktop"].map((name) => join(homedir(), name))) {
  const images: { path: string; modified: string; size_kb: number }[] = [];
  const unreadable: string[] = [];
  for (const folder of folders) {
    const names = await readdir(folder).catch(() => {
      unreadable.push(folder);
      return [];
    });
    for (const name of names.filter((name) => /^[^.].*\.(png|jpe?g)$/i.test(name))) {
      const path = join(folder, name);
      const info = await stat(path).catch(() => undefined);
      if (!info?.isFile()) continue;
      images.push({ path, modified: info.mtime.toISOString(), size_kb: Math.ceil(info.size / 1024) });
    }
  }
  images.sort((a, b) => b.modified.localeCompare(a.modified));
  return { images: images.slice(0, 10), ...(unreadable.length && { could_not_read: unreadable }) };
}
