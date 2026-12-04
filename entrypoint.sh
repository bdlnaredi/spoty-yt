#!/bin/sh
# Runs the app as PUID:PGID (Unraid: 99:100, nobody:users) so files in the
# music share have the right owner. yt-dlp lives in /opt/ytdlp so it can
# update itself.
set -e
mkdir -p "$CONFIG_DIR" "$MUSIC_DIR"
chown -R "$PUID:$PGID" "$CONFIG_DIR" /opt/ytdlp 2>/dev/null || true
chown "$PUID:$PGID" "$MUSIC_DIR" 2>/dev/null || true
umask "${UMASK:-002}"
exec su-exec "$PUID:$PGID" node /app/server.js
