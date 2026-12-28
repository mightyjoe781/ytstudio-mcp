# ytstudio-mcp

A small MCP server for managing YouTube videos and streams from Claude. It fixes titles, descriptions, tags,
thumbnails and playlists, and schedules OBS streams with the right details from the start.

## Features

| Tool | What it does |
|---|---|
| `list_videos` | Live and upcoming streams, then recent uploads |
| `check_videos` | Finds recent videos with a generic title, missing tags, no playlist and similar problems |
| `get_video` | Current details of one video |
| `update_video` | Title, description, tags (replace, add or remove) and category |
| `set_thumbnail` | Upload a local PNG or JPEG |
| `description_footer` | Save links and hashtags to add to the end of descriptions |
| `list_playlists` | Playlists and their ids |
| `create_playlist` | Create a playlist, unless one with that title exists |
| `add_to_playlist` | Add one or more videos, skipping duplicates |
| `remove_from_playlist` | Take videos out of a playlist |
| `schedule_stream` | Schedule a stream for OBS with title, tags, thumbnail and playlist set |

Things you can ask Claude:

- "Check my last 10 streams and fix what's wrong"
- "Change the title of my last stream to ... and add these tags"
- "Schedule a GTA 6 stream for tomorrow at 7pm with this thumbnail"

## Good to know

- **Defaults:** videos are marked "not made for kids" and "no paid promotion" when edited, if those were never
  answered. An existing "yes" stays until you ask to change it.
- **Undo:** `update_video` returns the previous values of whatever it changed.
- **Footer:** added to every new description. After you change it, a video's old footer is replaced the next time
  its description is edited.
- **Scheduled streams:** the stream goes live when OBS starts sending with the connected stream key. It ends about a
  minute after OBS stops, including after a long connection drop.
- **Game title:** the YouTube API cannot set it. The tools return a `studio_url` so you can pick the game there.

## Setup

Needs Node 24.2 or newer.

### 1. Create a Google OAuth client (once)

In the [Google Cloud console](https://console.cloud.google.com):

1. Create a project and enable **YouTube Data API v3**.
2. Set up the **OAuth consent screen** with audience **External**.
3. On the **Branding** page, fill in the two links Google requires. Your fork or this repo works:
   - Home page: `https://github.com/mightyjoe781/ytstudio-mcp`
   - Privacy policy: `https://github.com/mightyjoe781/ytstudio-mcp/blob/main/PRIVACY.md`
   - Authorised domain: `github.com`. Leave the logo empty, since adding one can trigger verification.
4. **Publish the app** so its status is **In production**. In "Testing", Google expires the login every 7 days.
   You don't need to submit it for verification for personal use.
5. Create an OAuth client of type **Desktop app** and download its JSON file.

### 2. Log in (once)

```bash
git clone git@github.com:mightyjoe781/ytstudio-mcp.git
cd ytstudio-mcp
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

## Security

- `~/.config/ytstudio-mcp/token.json` gives control of your YouTube channel, more than these tools use, because Google
  has no narrower permission for editing videos. Never share or commit it. To cut off access, remove the app at
  <https://myaccount.google.com/permissions>.
- Keep Claude's permission prompts on for the tools that change things. Read-only tools are safe to always allow.
- The server only talks to Google, and stream keys are never read or shown.

## Development

```bash
npm test
npm run typecheck
```
