# Spoty-YT

Paste a Spotify link and get the songs as properly tagged audio files in your music folder.

Spotify is only used to read the song list (names, artists, album, length, cover art). The audio comes from YouTube, matched to the **same studio track** that is on Spotify.

![Queue](docs/queue.png)

## Search

Type a name in the box on the Download tab instead of a link. It shows **songs, artists and albums** (and playlists when using Spotify search). Use the chips to see just one kind, then **Load more**.

- Tick songs from any results or artist page. Your picks stay ticked while you move around, so you can collect songs from several searches, then press **Download**. Or tap ⬇ on a single song.
- Tick the box on **albums, singles, EPs and playlists** to pick several at once, or use **Pick all** on a section (for example all of an artist's singles). Picked albums and songs download together; each album gets its own entry in the Queue.
- Tap an **album** to see its songs and download all or some of them.
- Tap an **artist** to see their top songs, albums, and singles/EPs.
- Songs you already have show **In library**.

**Where results come from.** Spotify only lets developers with **Premium** use its Web API, which includes search. So by default search uses the free **Apple Music catalogue** for your country (India store by default; change Country in Settings). It needs no account or keys and has the same songs with the same lengths. Songs are still downloaded from YouTube with the same exact matching. If you add Spotify keys from a Premium account, Spotify's own search is used instead, including playlists. If Spotify refuses the keys, it falls back to Apple Music automatically.

Pasting Spotify links (songs, albums, playlists) always works without keys or Premium.

![Search](docs/search.png)

## Exact matching (no cut, short or dialogue versions)

YouTube is full of versions of a song that aren't the real track: movie "video songs" with dialogue at the start or end, cut-down "status" clips, extended edits, lyric videos with intros, live versions, remixes. Spoty-YT avoids them like this:

1. **YouTube Music first.** It searches YouTube Music *songs*. These are the official studio tracks from "Artist – Topic" channels, the same audio Spotify has.
2. **Length must match.** A result counts only if its length is within **3 seconds** of the Spotify length (you can change this in Settings). Cut and short versions are shorter; dialogue and extended versions are longer.
3. **Checked after download.** The downloaded file is measured with ffprobe, not trusted from the search page. If it's the wrong length it's thrown away and the next exact match is tried (up to 3).
4. **Noise words** in the YouTube title lower the score: dialogue, scene, video song, full video, short, status, live, cover, remix, slowed, reverb, 8D, karaoke, lofi, jukebox, and others. They don't count if the Spotify title has the same word (for example "Unplugged").
5. **Nothing wrong gets saved.** If no YouTube version has the right length, the song is marked **"No exact match"**. The Queue shows the YouTube results with their lengths. Tap **Use** on one or paste any YouTube link.

Any saved song also has a **Wrong version?** box where you can paste the right YouTube link to replace it.

## What else it does

- Song, album, playlist, artist (top songs) and `spotify.link` short links
- MP3 (128–320 kbps), M4A or Opus. M4A and Opus aren't re-encoded.
- Tags: title, artists, album, album artist, track/disc number, year, ISRC (with Spotify keys), plus embedded cover art and a folder `cover.jpg`
- Synced lyrics saved as `.lrc` next to each song (from lrclib.net), which Plex and Jellyfin read
- Playlists written as `Playlists/<name>.m3u8` for Plex, Jellyfin or any player
- **Watched playlists**: new songs added on Spotify are downloaded automatically (every 6 hours by default)
- Skips songs you already have
- Library page with search, play in browser, download to your phone, delete
- Optional password, works on a phone (add to home screen)
- yt-dlp updates itself daily, because YouTube changes often

Default folder layout: `Album Artist/Album/01 - Title.mp3`. You can change it in Settings with `{albumartist} {artist} {artists} {album} {track} {disc} {year} {title}`.

## Install on Unraid

```
wget -O /boot/config/plugins/dockerMan/templates-user/my-Spoty-YT.xml https://raw.githubusercontent.com/bdlnaredi/spoty-yt/main/unraid/spoty-yt.xml
```

Then go to **Docker → Add Container**, pick **Spoty-YT**, set the music folder and click Apply. Open `http://SERVER-IP:2810`.

The image is `ghcr.io/bdlnaredi/spoty-yt:latest`. After the first build, set the package to **Public** on GitHub (Packages → spoty-yt → Package settings) so Unraid can pull it without logging in.

### Docker Compose

```yaml
services:
  spoty-yt:
    image: ghcr.io/bdlnaredi/spoty-yt:latest
    ports: ["2810:2810"]
    volumes:
      - ./config:/config
      - /path/to/music:/music
    environment:
      - PUID=1000
      - PGID=1000
      # - APP_PASSWORD=change-me
    restart: unless-stopped
```

## Spotify keys (optional, needs Spotify Premium)

Spotify only gives Web API keys to accounts with Premium. Without keys, Spoty-YT reads Spotify's public player pages for pasted links and uses Apple Music for search. That works fine, but playlist songs come without their album name (each is filed as a single), and very long playlists may be cut short.

With keys from a Premium account you get Spotify search (with playlists) and full details:
1. Go to developer.spotify.com → Dashboard → **Create app** (any name; Redirect URI `http://127.0.0.1:8888/callback` (Spotify rejects it without a port; it is never used); tick Web API).
2. Copy the **Client ID** and **Client Secret** into Spoty-YT → Settings.

## "Sign in to confirm you're not a bot"

If YouTube starts refusing downloads with that message:
1. In a browser on your PC, log in to YouTube.
2. Export cookies for youtube.com with an extension such as "Get cookies.txt LOCALLY".
3. Upload the file in Settings → cookies.txt (or put it at `/config/cookies.txt`).

Use a spare Google account for this if you can.

## Settings reference

| Setting | Default | What it does |
|---|---|---|
| Exact match only | on | Only save songs whose length matches Spotify |
| Allowed difference | 3 s | How close the length must be |
| YouTube Music first | on | Search official studio tracks first |
| Format | MP3 320 | mp3 / m4a / opus |
| Songs at a time | 2 | Parallel downloads |
| Check watched lists every | 6 h | How often watched playlists are checked |

Environment: `PORT` (2810), `MUSIC_DIR` (/music), `CONFIG_DIR` (/config), `APP_PASSWORD`, `PUID`/`PGID` (99/100), `YTDLP_EXTRA_ARGS`.

## Troubleshooting

| Problem | Fix |
|---|---|
| Many songs say "No exact match" | Normal for rare songs, which may only exist on YouTube as video versions. Pick one from the list, or raise the allowed difference to 5–8 s. |
| A Spotify playlist says not found | It may be private. Spotify-made playlists (like "Today's Top Hits") can't be read with keys. Remove the keys to read them from the player page. |
| Every download fails | Settings → yt-dlp → Update now. If it says "not a bot", add cookies.txt. |
| Files owned by root | Check PUID/PGID (Unraid: 99/100). |

## Tests

`node test/run.js` runs the whole app against a fake Spotify and fake YouTube. It covers a dialogue version, a short version, a result whose real length differs from what search said, a song with no exact match, tagging, playlists and login.

Only download music you have the right to download.

## License

MIT
