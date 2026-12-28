# ytstudio-mcp

A small MCP server for fixing YouTube videos and streams from Claude: titles, descriptions, tags, thumbnails and playlists.

| Tool | What it does |
|---|---|
| `list_videos` | Live and upcoming streams, then recent uploads |
| `get_video` | Current metadata of one video |
| `update_video` | Title, description, tags (replace, add or remove), category |
| `set_thumbnail` | Upload a local PNG or JPEG |
| `list_playlists` | Playlists and their ids |
| `add_to_playlist` | Add one or more videos, skipping duplicates |

**Defaults:** `update_video` also marks a video "not made for kids" and "no paid promotion" if those were never
answered. If one is already set to "yes", it stays until you ask to change it.

**Game title:** the YouTube API cannot set it. The tools return a `studio_url` so you can pick the game there.

**Undo:** `update_video` returns the previous values of whatever it changed.

## Setup

Needs Node 24.2 or newer.

### 1. Create a Google OAuth client (once)

In the [Google Cloud console](https://console.cloud.google.com):

1. Create a project and enable **YouTube Data API v3**.
2. Set up the **OAuth consent screen** with audience **External**.
3. **Publish the app** so its status is **In production**. In "Testing", Google expires the login every 7 days.
   You don't need to submit it for verification for personal use.
4. Create an OAuth client of type **Desktop app** and download its JSON file.

### 2. Log in (once)

```bash
npm install
npm run login -- ~/Downloads/client_secret_XXXX.json
```

Pick the channel's account. Google warns that the app is unverified because it is your own: choose
**Advanced**, then continue. The login is saved to `~/.config/ytstudio-mcp/token.json`, readable only by you.
You can delete the downloaded JSON afterwards.

### 3. Add it to Claude Code

```bash
claude mcp add ytstudio -s user -- node "$PWD/src/server.ts"
```

Custom thumbnails need a phone-verified channel: <https://www.youtube.com/verify>.

## Development

```bash
npm test
npm run typecheck
```
