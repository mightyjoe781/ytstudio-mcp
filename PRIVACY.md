# Privacy policy

_Last updated: 29 December 2026_

ytstudio-mcp is an open source tool that runs on your own computer. It lets an AI assistant such as Claude manage your
YouTube channels when you ask it to. The developer runs no server and receives none of your data.

## What it accesses

With your permission, it uses the YouTube Data API to read and change your videos, live streams, thumbnails and
playlists, and to upload new videos. It only does this when you or your assistant use one of its tools.

To set a thumbnail, it can read the image you name or the one on your clipboard, and list recent image files in your
Downloads and Desktop folders.

To upload a video, it reads the video file you name and sends it to YouTube. It does not look for videos by itself.

## What it stores

These stay on your computer, in `~/.config/ytstudio-mcp`:

- your Google login token and OAuth client details, for each channel you log in to
- the name, handle and id of those channels
- the description footers you save, if any

It has no analytics, tracking or advertising.

## Who receives data

- **Google**, to carry out your requests. This includes the video files and images you upload.
- **The AI assistant you connect it to**, which receives the results, such as video titles, descriptions and image
  file names. That
  provider's own privacy policy applies.

Nothing is sold or shared with anyone else.

## Removing access

Remove the app at <https://myaccount.google.com/permissions> and delete the `~/.config/ytstudio-mcp` folder.

This tool uses YouTube API Services. See the [YouTube Terms of Service](https://www.youtube.com/t/terms) and the
[Google Privacy Policy](https://policies.google.com/privacy).

## Contact

Open an issue at <https://github.com/mightyjoe781/ytstudio-mcp/issues>.
