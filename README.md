# ytstudio-mcp

A small MCP server for managing YouTube videos and streams from Claude. It fixes titles, descriptions, tags,
thumbnails and playlists, uploads videos and Shorts, and schedules OBS streams with the right details from the start.

## Features

| Tool | What it does |
|---|---|
| `list_channels` | The channels that are logged in |
| `list_videos` | Live and upcoming streams, then recent uploads |
| `check_videos` | Finds recent videos with a generic title, missing tags, no playlist and similar problems |
| `get_video` | Current details of one video |
| `update_video` | Title, description, tags (replace, add or remove), category, privacy and publish time |
| `upload_video` | Upload an MP4, MOV or WebM file with its details, thumbnail and playlist set |
| `upload_status` | Progress or result of an upload that is still running |
| `set_thumbnail` | Upload a PNG or JPEG from a file or the clipboard |
| `find_images` | The newest images in Downloads and on the Desktop |
| `description_footer` | Save links and hashtags to add to the end of descriptions |
| `list_playlists` | Playlists and their ids |
| `create_playlist` | Create a playlist, unless one with that title exists |
| `add_to_playlist` | Add one or more videos, skipping duplicates |
| `remove_from_playlist` | Take videos out of a playlist |
| `schedule_stream` | Schedule a stream for OBS with title, tags, thumbnail and playlist set |
| `youtube_login` | Log in, or add another channel, from the chat |

Things you can ask Claude:

- "Check my last 10 streams and fix what's wrong"
- "Change the title of my last stream to ... and add these tags"
- "Upload ~/Downloads/shorts/owl.mp4 as a private Short and publish it tomorrow at 6pm"
- "Upload this Short to my second channel"
- "Schedule a GTA 6 stream for tomorrow at 7pm with this thumbnail"

## Good to know

- **Defaults:** videos are marked "not made for kids" and "no paid promotion" when edited, if those were never
  answered. An existing "yes" stays until you ask to change it.
- **Undo:** `update_video` returns the previous values of whatever it changed.
- **Thumbnails from chat:** Claude cannot pass on an image attached to the chat. On macOS, copy the image and ask Claude
  to use the clipboard. Otherwise save it to Downloads and ask for the latest image there.
- **Logging in again:** ask Claude to "log in to YouTube". The Google JSON file is only needed the first time.
- **Several channels:** ask Claude to "log in to YouTube" again and pick the other channel, which can be on another Google
  account. Then say which channel you mean. With more than one logged in, every tool needs the channel and refuses to
  guess, and every answer says which one it used.
- **Footer:** each channel has its own, added to every new description. After you change it, a video's old footer is
  replaced the next time its description is edited.
- **Scheduled streams:** the stream goes live when OBS starts sending with the connected stream key. It ends about a
  minute after OBS stops, including after a long connection drop.
- **Uploads:** they continue in the background if they take longer than about 45 seconds, and resume after a dropped
  connection. Keep Claude open until they finish. If the result is unclear, look at your videos before trying again, so you
  do not get two copies.
- **Upload limit:** YouTube allows 100 uploads a day, shared by all your channels, like the 10,000 units. Uploads do not
  count towards those units.
- **Shorts:** YouTube turns a vertical video of up to 3 minutes into a Short. It only accepts a custom thumbnail after
  processing it, and the API cannot set "Related video", so pick the stream at the `studio_url`.
- **Publishing later:** `publish_at` only works on a private video that was never public.
- **Altered content:** YouTube saves the answer but does not return it, so `get_video` usually shows `null`.
- **Game title:** the YouTube API cannot set it. The tools return a `studio_url` so you can pick the game there.

## Setup

Needs Node 24.2 or newer.

### 1. Create a Google OAuth client (once)

In the [Google Cloud console](https://console.cloud.google.com):

1. Create a project and enable **YouTube Data API v3**.
2. Set up the **OAuth consent screen** with audience **External**.
3. On the **Branding** page, fill in:

   | Field | Value |
   |---|---|
   | App name | `ytstudio-mcp` |
   | Support and developer email | Your own |
   | Logo | Leave empty, since adding one can trigger verification |
   | Home page | `https://github.com/mightyjoe781/ytstudio-mcp` |
   | Privacy policy | `https://github.com/mightyjoe781/ytstudio-mcp/blob/main/PRIVACY.md` |
   | Terms of Service | Leave empty |
   | Authorised domain | `github.com` |

4. On the **Audience** page, click **Publish app** and check that the status is **In production**.
5. On the **Clients** page, create a client of type **Desktop app** and download its JSON file.

> **Don't skip publishing.** It is what makes this a one-time login. While the app is in "Testing", Google expires the
> login every 7 days and you have to log in again.

**"Branding verification issues"?** Google may say the home page is not registered to you. Click **Cancel** and carry on.
Verification is optional for personal use, and only the **In production** status matters.

### 2. Log in (once)

```bash
git clone git@github.com:mightyjoe781/ytstudio-mcp.git
cd ytstudio-mcp
npm install
npm run login -- ~/Downloads/client_secret_XXXX.json
```

1. Pick the account or channel you want to manage.
2. Google warns that it hasn't verified the app. That is expected, because it is your own: choose **Advanced**, then
   **Go to ytstudio-mcp (unsafe)**.
3. Allow the YouTube permission. The terminal then shows `Logged in to "<your channel>"`.

The login is saved to `~/.config/ytstudio-mcp/token.json`, readable only by you. Channels you add later are saved in
`~/.config/ytstudio-mcp/channels/`, one folder each. To remove a channel from this computer, delete its `token.json`. You can delete the downloaded JSON
afterwards. If you logged in while the app was still in "Testing", publish it and log in once more.

### 3. Add it to Claude

Claude Code and the desktop app keep separate lists, so add it to each one you use.

**Claude Code**, from the `ytstudio-mcp` folder:

```bash
claude mcp add ytstudio -s user -- node "$PWD/src/server.ts"
```

**Claude desktop app:**

1. Open **Settings → Developer → Edit Config**. On macOS the file is
   `~/Library/Application Support/Claude/claude_desktop_config.json`.
2. Add `ytstudio` under `mcpServers`, keeping anything already in the file:

   ```json
   {
     "mcpServers": {
       "ytstudio": {
         "command": "/opt/homebrew/bin/node",
         "args": ["/full/path/to/ytstudio-mcp/src/server.ts"]
       }
     }
   }
   ```

   Use full paths, because the app may not find `node` by name. `which node` and `pwd` print yours.
3. Quit the app completely (Cmd+Q on macOS) and open it again.

To test it, ask Claude to "check my last 3 videos". That changes nothing.

Custom thumbnails need a phone-verified channel: <https://www.youtube.com/verify>.

## Security

- Each `token.json` in `~/.config/ytstudio-mcp` gives control of a YouTube channel, more than these tools use, because Google
  has no narrower permission for editing videos. Never share or commit it. To cut off access, remove the app at
  <https://myaccount.google.com/permissions>.
- Keep Claude's permission prompts on for the tools that change things. Read-only tools are safe to always allow.
- Check which image Claude is about to use before approving `set_thumbnail`, especially from the clipboard.
- Only approve `upload_video` for a file you chose, and check its path and privacy first. A public upload is visible right
  away. Files are only sent to Google, and only if they really are videos.
- The server only talks to Google, and stream keys are never read or shown.

## Development

```bash
npm test
npm run typecheck
```
