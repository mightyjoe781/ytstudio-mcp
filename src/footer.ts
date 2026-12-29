/** A saved block of text (links, hashtags, specs) that goes at the end of video descriptions. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { activeLogin } from "./auth.ts";

/** Each channel has its own footer. */
const footerFile = () => join(activeLogin().folder, "footer.json");

/** Old footers are kept so they can be swapped for the current one instead of piling up. */
export interface Footer {
  text: string;
  old: string[];
}

export async function readFooter(): Promise<Footer> {
  const file = footerFile();
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { text: "", old: [] };
    throw new Error(`Cannot read ${file}: ${(err as Error).message}`);
  }
}

export async function saveFooter(value: string): Promise<Footer> {
  const text = value.trim();
  if (/[<>]/.test(text)) throw new Error("The footer cannot contain < or >.");
  if ([...text].length > 3000) throw new Error("The footer is over 3000 characters, which leaves too little room.");
  const previous = await readFooter();
  const old = [...new Set([previous.text, ...previous.old])].filter((item) => item && item !== text);
  const footer = { text, old };
  await mkdir(activeLogin().folder, { recursive: true, mode: 0o700 });
  await writeFile(footerFile(), JSON.stringify(footer, null, 2));
  return footer;
}

export function applyFooter(description: string, footer: Footer): string {
  let body = description.trimEnd();
  // Longest first, in case one footer is the ending of another.
  const known = [footer.text, ...footer.old].filter(Boolean).sort((a, b) => b.length - a.length);
  const match = known.find((text) => body === text || body.endsWith(`\n${text}`));
  if (match) body = body.slice(0, -match.length).trimEnd();
  return [body, footer.text].filter(Boolean).join("\n\n");
}
