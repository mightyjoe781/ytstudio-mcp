import { isAbsolute } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as youtube from "./youtube.ts";

export const server = new McpServer(
  { name: "ytstudio", version: "0.1.0" },
  {
    instructions:
      "Edits videos and streams on the user's own YouTube channel. Edits are live immediately. " +
      "The API cannot set the 'Game title' field: when the game changes, update the title, description and tags, " +
      "then give the user the video's studio_url so they can pick the game there.",
  },
);

const READ = { readOnlyHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };

const videoId = z
  .string()
  .regex(/^[\w-]{11}$/, "Expected an 11-character video id, not a URL")
  .describe("11-character video id, e.g. dQw4w9WgXcQ");

const reply = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });

server.registerTool(
  "list_videos",
  {
    description: "List live and upcoming streams, then the most recent uploads and past streams.",
    inputSchema: { limit: z.number().int().min(1).max(50).default(10).describe("How many recent uploads to include") },
    annotations: READ,
  },
  async ({ limit }) => reply(await youtube.listVideos(limit)),
);

server.registerTool(
  "get_video",
  {
    description: "Get a video's title, description, tags, category, privacy, made-for-kids and paid-promotion settings.",
    inputSchema: { video_id: videoId },
    annotations: READ,
  },
  async ({ video_id }) => reply(await youtube.getVideo(video_id)),
);

server.registerTool(
  "update_video",
  {
    description:
      "Change a video or stream's title, description, tags or category. Fields you leave out stay as they are. " +
      "Also marks the video 'not made for kids' and 'no paid promotion' if those were never answered; with only " +
      "video_id it does just that. An existing 'yes' stays unless you pass false. Returns the previous values.",
    inputSchema: {
      video_id: videoId,
      title: z.string().optional().describe("Max 100 characters"),
      description: z.string().optional().describe("Replaces the whole description. Max 5000 characters"),
      tags: z.array(z.string()).optional().describe("Replaces all tags. Max 500 characters in total"),
      add_tags: z.array(z.string()).optional().describe("Tags to add"),
      remove_tags: z.array(z.string()).optional().describe("Tags to remove"),
      category_id: z.string().regex(/^\d+$/).optional().describe("YouTube category id. Gaming is 20"),
      made_for_kids: z.boolean().optional().describe("Only pass this to change an existing answer"),
      paid_promotion: z.boolean().optional().describe("Only pass this to change an existing answer"),
    },
    annotations: WRITE,
  },
  async ({ video_id, ...changes }) => reply(await youtube.updateVideo(video_id, changes)),
);

server.registerTool(
  "set_thumbnail",
  {
    description: "Upload a local PNG or JPEG as the video's thumbnail. 1280x720 (16:9) works best.",
    inputSchema: {
      video_id: videoId,
      image_path: z.string().refine(isAbsolute, "Must be an absolute path").describe("Absolute path to the image"),
    },
    annotations: WRITE,
  },
  async ({ video_id, image_path }) => reply(await youtube.setThumbnail(video_id, image_path)),
);

server.registerTool(
  "list_playlists",
  { description: "List the channel's playlists with their ids.", annotations: READ },
  async () => reply(await youtube.listPlaylists()),
);

server.registerTool(
  "add_to_playlist",
  {
    description: "Add one or more videos to a playlist. Videos already in it are skipped.",
    inputSchema: {
      playlist_id: z.string().min(1).describe("Playlist id from list_playlists"),
      video_ids: z.array(videoId).min(1).max(50),
    },
    annotations: { ...WRITE, destructiveHint: false },
  },
  async ({ playlist_id, video_ids }) => reply(await youtube.addToPlaylist(playlist_id, video_ids)),
);

if (import.meta.main) await server.connect(new StdioServerTransport());
