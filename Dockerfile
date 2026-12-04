FROM node:22-alpine
RUN apk add --no-cache ffmpeg python3 su-exec tzdata \
 && python3 -m venv /opt/ytdlp \
 && /opt/ytdlp/bin/pip install --no-cache-dir -U "yt-dlp[default]" \
 && ln -s /opt/ytdlp/bin/yt-dlp /usr/local/bin/yt-dlp
WORKDIR /app
COPY package.json server.js entrypoint.sh ./
COPY lib ./lib
COPY public ./public
RUN chmod +x entrypoint.sh
# yt-dlp needs a JavaScript runtime for YouTube; Node is already here.
ENV PORT=2810 CONFIG_DIR=/config MUSIC_DIR=/music PUID=99 PGID=100 TZ=Asia/Kolkata \
    YTDLP_EXTRA_ARGS="--js-runtimes node"
EXPOSE 2810
VOLUME ["/config", "/music"]
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- http://127.0.0.1:${PORT}/api/me >/dev/null || exit 1
ENTRYPOINT ["/app/entrypoint.sh"]
