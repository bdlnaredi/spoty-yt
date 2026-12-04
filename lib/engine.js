// The download queue: finds each song on YouTube, downloads it, tags it and
// files it in the music folder. Also checks watched playlists for new songs.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const spotify = require('./spotify');
const yt = require('./youtube');

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const LRCLIB = process.env.LRCLIB_BASE || 'https://lrclib.net';
const ACTIVE = ['searching', 'downloading', 'converting'];
const FINISHED = ['done', 'exists', 'failed', 'canceled', 'skipped'];
const EXT = { mp3: 'mp3', m4a: 'm4a', opus: 'opus' };

const clean = s => String(s ?? '').replace(/[\/\\:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').replace(/^[\s.]+|[\s.]+$/g, '').slice(0, 120) || '_';
const fmtTime = sec => { sec = Math.round(sec || 0); return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`; };
const newId = () => crypto.randomBytes(6).toString('hex');

class Engine extends EventEmitter {
  constructor(store, { musicDir, configDir }) {
    super();
    this.store = store;
    this.music = musicDir;
    this.config = configDir;
    this.tmp = path.join(configDir, 'tmp');
    this.running = 0;
    this.controls = new Map();
    fs.rmSync(this.tmp, { recursive: true, force: true });
    fs.mkdirSync(this.tmp, { recursive: true });
    this.store.data.jobs.forEach(j => this.refresh(j));
    setTimeout(() => this.pump(), 100);
    this.watchTimer = setInterval(() => this.checkWatches().catch(() => {}), 10 * 60 * 1000);
    setTimeout(() => this.checkWatches().catch(() => {}), 30 * 1000);
  }

  get cfg() { return { ...this.store.settings, cookiesFile: path.join(this.config, 'cookies.txt') }; }
  get jobs() { return this.store.data.jobs; }
  get library() { return this.store.data.library; }

  // ---- jobs ----

  summary(j) {
    const { tracks, ...rest } = j;
    return { ...rest, total: tracks.length };
  }

  refresh(j) {
    const c = { queued: 0, active: 0, done: 0, exists: 0, failed: 0, canceled: 0, skipped: 0 };
    for (const t of j.tracks) ACTIVE.includes(t.status) ? c.active++ : (c[t.status] = (c[t.status] || 0) + 1);
    j.counts = c;
    const left = c.queued + c.active;
    j.status = j.canceled ? 'canceled' : left === 0 ? (c.failed ? 'finished with errors' : 'done') : c.active ? 'running' : 'queued';
    j.progress = j.tracks.length ? Math.round(j.tracks.reduce((a, t) => a + (FINISHED.includes(t.status) ? 100 : t.status === 'converting' ? 95 : t.status === 'downloading' ? (t.progress || 0) * 0.9 : 0), 0) / j.tracks.length) : 100;
  }

  changed(j, idx) {
    this.refresh(j);
    this.store.save();
    this.emit('update', { job: this.summary(j), idx, track: idx == null ? undefined : j.tracks[idx] });
  }

  inQueue(id) {
    return this.jobs.some(j => !j.canceled && j.tracks.some(t => t.spotifyId === id && (t.status === 'queued' || ACTIVE.includes(t.status))));
  }

  hasFile(id) {
    const l = this.library[id];
    return !!(l && fs.existsSync(path.join(this.music, l.path)));
  }

  createJob(col, { trackIds, watchId } = {}) {
    const pick = trackIds ? new Set(trackIds) : null;
    const tracks = col.tracks.filter(t => !pick || pick.has(t.spotifyId)).map(t => ({ ...t, status: 'queued', progress: 0 }));
    if (!tracks.length) throw new Error('No songs picked');
    const j = {
      id: newId(), name: col.name, type: col.type, link: col.link, cover: col.cover, createdAt: Date.now(), watchId: watchId || null,
      playlist: col.type === 'playlist' || col.type === 'album' ? { name: col.name, ids: col.tracks.map(t => t.spotifyId) } : null,
      tracks,
    };
    this.jobs.unshift(j);
    this.changed(j);
    this.pump();
    return j;
  }

  cancel(j) {
    j.canceled = true;
    j.tracks.forEach((t, i) => {
      if (t.status === 'queued') t.status = 'canceled';
      this.controls.get(`${j.id}:${i}`)?.abort();
    });
    this.changed(j);
  }

  remove(j) {
    if (!j.canceled) this.cancel(j);
    this.store.data.jobs = this.jobs.filter(x => x !== j);
    this.store.save();
    this.emit('removed', j.id);
  }

  clearFinished() {
    this.store.data.jobs = this.jobs.filter(j => j.counts.queued + j.counts.active > 0);
    this.store.save();
    this.emit('reload');
  }

  retry(j, idx) {
    j.canceled = false;
    j.tracks.forEach((t, i) => {
      if ((idx == null || idx === i) && (t.status === 'failed' || t.status === 'canceled')) { t.status = 'queued'; t.error = ''; t.progress = 0; }
    });
    this.changed(j);
    this.pump();
  }

  // Wrong song? Download this track again from a YouTube link the user picked.
  replace(j, idx, video) {
    const id = yt.videoId(video);
    if (!id) throw new Error('That is not a YouTube link');
    const t = j.tracks[idx];
    if (!t || ACTIVE.includes(t.status)) throw new Error('That song is busy');
    j.canceled = false;
    Object.assign(t, { status: 'queued', progress: 0, error: '', forceVideo: id, manual: true });
    this.changed(j, idx);
    this.pump();
  }

  // ---- worker ----

  pump() {
    const max = Math.max(1, Math.min(6, Number(this.store.settings.concurrency) || 2));
    while (this.running < max) {
      let found = null;
      for (const j of [...this.jobs].reverse()) { // oldest first
        if (j.canceled) continue;
        const idx = j.tracks.findIndex(t => t.status === 'queued');
        if (idx >= 0) { found = [j, idx]; break; }
      }
      if (!found) return;
      const [j, idx] = found;
      j.tracks[idx].status = 'searching';
      this.running++;
      this.processTrack(j, idx).finally(() => { this.running--; this.pump(); });
    }
  }

  buildPath(t) {
    const tpl = this.store.settings.folderTemplate || '{albumartist}/{album}/{track} - {title}';
    const v = {
      title: t.title, artist: t.artists[0] || 'Unknown artist', artists: t.artists.join(', '),
      album: t.album || t.title, albumartist: t.albumArtist || t.artists[0] || 'Unknown artist',
      track: String(t.trackNo || 1).padStart(2, '0'), disc: String(t.discNo || 1), year: t.year || '',
    };
    return tpl.split('/').map(part => clean(part.replace(/\{(\w+)\}/g, (_, k) => v[k.toLowerCase()] ?? ''))).join('/');
  }

  async processTrack(j, idx) {
    const t = j.tracks[idx];
    const key = `${j.id}:${idx}`;
    const ctl = new AbortController();
    this.controls.set(key, ctl);
    const tmp = path.join(this.tmp, key.replace(':', '-'));
    const cfg = this.cfg;
    const fmt = EXT[cfg.format] ? cfg.format : 'mp3';
    let lastEmit = 0;
    const tick = (force) => { const n = Date.now(); if (force || n - lastEmit > 400) { lastEmit = n; this.changed(j, idx); } };
    try {
      tick(true);
      const forced = t.forceVideo;
      if (!forced && this.hasFile(t.spotifyId)) {
        Object.assign(t, { status: 'exists', path: this.library[t.spotifyId].path, progress: 100 });
        return;
      }
      await spotify.trackDetails(cfg, t);
      const rel = `${this.buildPath(t)}.${EXT[fmt]}`;
      const abs = path.join(this.music, rel);
      if (!forced && fs.existsSync(abs)) {
        Object.assign(t, { status: 'exists', path: rel, progress: 100 });
        this.addToLibrary(t, rel);
        return;
      }
      const tol = Math.max(1, Number(cfg.tolerance) || 3);
      const want = t.durationMs / 1000;
      // Which videos to try, in order. A video the user picked is used as it is.
      let tryList;
      if (forced) {
        tryList = [{ id: forced, title: '', channel: '', manual: true }];
        Object.assign(t, { ytTitle: '', ytChannel: '', score: null });
      } else {
        const found = await yt.search(cfg, t);
        if (ctl.signal.aborted) throw new Error('Canceled');
        t.candidates = found.slice(0, 8).map(({ id, title, channel, duration, score, off, exact, music }) => ({ id, title, channel, duration, score, off, exact, music }));
        if (!found.length) throw new Error('Not found on YouTube');
        tryList = cfg.strictMatch !== false ? found.filter(c => c.exact).slice(0, 3) : found.slice(0, 3);
        if (!tryList.length) {
          t.noExact = true;
          throw new Error(`No exact match: every YouTube result is a different length from Spotify (${fmtTime(want)}), so it may be cut, extended or have dialogue. Pick one below or paste a YouTube link.`);
        }
      }
      let src = null, rejected = [];
      for (const c of tryList) {
        t.ytId = c.id;
        Object.assign(t, { ytTitle: c.title, ytChannel: c.channel, score: c.score ?? null, ytMusic: !!c.music, progress: 0 });
        t.status = 'downloading';
        tick(true);
        fs.rmSync(tmp, { recursive: true, force: true });
        const file = await yt.download(cfg, c.id, tmp, { signal: ctl.signal, onProgress: p => { t.progress = p; tick(); } });
        // Check the real length of what was downloaded, not just what the search said.
        const got = await yt.probeDuration(file);
        t.gotSeconds = got == null ? null : Math.round(got);
        if (c.manual || cfg.strictMatch === false || got == null || !want || Math.abs(got - want) <= tol) { src = file; break; }
        rejected.push(`${c.title || c.id} (${fmtTime(got)})`);
      }
      if (!src) {
        t.noExact = true;
        throw new Error(`Downloaded audio was a different length from Spotify (${fmtTime(want)}): ${rejected.join(', ')}. Not saved. Pick another below or paste a YouTube link.`);
      }
      t.noExact = false;
      t.status = 'converting';
      tick(true);
      const cover = await this.fetchCover(t, tmp);
      await this.convert(src, cover, abs, t, fmt, ctl.signal);
      if (cover) {
        const folderCover = path.join(path.dirname(abs), 'cover.jpg');
        if (!fs.existsSync(folderCover) && t.album !== t.title) fs.copyFileSync(cover, folderCover);
      }
      if (cfg.lyrics) await this.saveLyrics(t, abs).catch(() => {});
      Object.assign(t, { status: 'done', path: rel, progress: 100, error: '' });
      this.addToLibrary(t, rel);
    } catch (e) {
      t.status = ctl.signal.aborted ? 'canceled' : 'failed';
      t.error = ctl.signal.aborted ? '' : e.message;
    } finally {
      delete t.forceVideo;
      this.controls.delete(key);
      fs.rmSync(tmp, { recursive: true, force: true });
      tick(true);
      this.maybeFinish(j);
    }
  }

  addToLibrary(t, rel) {
    this.library[t.spotifyId] = {
      path: rel, title: t.title, artists: t.artists, album: t.album, year: t.year, durationMs: t.durationMs,
      cover: t.cover, ytId: t.ytId || this.library[t.spotifyId]?.ytId || '', addedAt: Date.now(),
    };
  }

  async fetchCover(t, dir) {
    const urls = [t.cover, t.ytId && `https://i.ytimg.com/vi/${t.ytId}/hqdefault.jpg`].filter(Boolean);
    for (const u of urls) {
      try {
        const r = await fetch(u);
        if (!r.ok) continue;
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length < 100 || buf[0] !== 0xff || buf[1] !== 0xd8) continue; // JPEG only
        const f = path.join(dir, 'cover.jpg');
        fs.writeFileSync(f, buf);
        return f;
      } catch { /* try the next */ }
    }
    return null;
  }

  convert(src, cover, out, t, fmt, signal) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const part = out + '.part';
    const srcExt = path.extname(src).slice(1).toLowerCase();
    const meta = {
      title: t.title, artist: t.artists.join(', '), album_artist: t.albumArtist, album: t.album,
      track: t.trackTotal > 1 ? `${t.trackNo}/${t.trackTotal}` : String(t.trackNo || 1), disc: String(t.discNo || 1),
      date: t.year, comment: t.url || `https://open.spotify.com/track/${t.spotifyId}`, isrc: t.isrc,
    };
    const a = ['-hide_banner', '-loglevel', 'error', '-y', '-i', src];
    const embedCover = cover && fmt !== 'opus';
    if (embedCover) a.push('-i', cover, '-map', '0:a:0', '-map', '1:v:0', '-c:v', 'copy', '-disposition:v:0', 'attached_pic', '-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)');
    else a.push('-map', '0:a:0', '-vn');
    if (fmt === 'mp3') a.push('-c:a', 'libmp3lame', '-b:a', `${[128, 192, 256, 320].includes(+this.store.settings.bitrate) ? this.store.settings.bitrate : 320}k`, '-id3v2_version', '3', '-f', 'mp3');
    else if (fmt === 'm4a') a.push(...(srcExt === 'm4a' || srcExt === 'mp4' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '256k']), '-movflags', '+faststart', '-f', 'ipod');
    else a.push(...(srcExt === 'webm' || srcExt === 'opus' ? ['-c:a', 'copy'] : ['-c:a', 'libopus', '-b:a', '160k']), '-f', 'ogg');
    for (const [k, v] of Object.entries(meta)) if (v) a.push('-metadata', `${k}=${v}`);
    a.push(part);
    return yt.run(FFMPEG, a, { signal }).then(r => {
      if (r.code !== 0) { fs.rmSync(part, { force: true }); throw new Error('Converting failed: ' + r.err.trim().split('\n').pop()); }
      fs.renameSync(part, out);
    });
  }

  async saveLyrics(t, abs) {
    const q = new URLSearchParams({ artist_name: t.artists[0] || '', track_name: yt.coreTitle(t.title), album_name: t.album || '', duration: String(Math.round(t.durationMs / 1000)) });
    const headers = { 'user-agent': 'Spoty-YT (https://github.com/bdlnaredi/spoty-yt)' };
    let r = await fetch(`${LRCLIB}/api/get?${q}`, { headers });
    let rec = r.ok ? await r.json() : null;
    if (!rec || (!rec.syncedLyrics && !rec.plainLyrics)) {
      r = await fetch(`${LRCLIB}/api/search?${new URLSearchParams({ track_name: yt.coreTitle(t.title), artist_name: t.artists[0] || '' })}`, { headers });
      const list = r.ok ? await r.json() : [];
      rec = list.find(x => x.syncedLyrics && Math.abs((x.duration || 0) - t.durationMs / 1000) < 5) || list.find(x => x.syncedLyrics || x.plainLyrics);
    }
    const text = rec?.syncedLyrics || rec?.plainLyrics;
    if (text) { fs.writeFileSync(abs.replace(/\.[^.]+$/, '.lrc'), text); t.lyrics = rec.syncedLyrics ? 'synced' : 'plain'; }
  }

  maybeFinish(j) {
    if (j.tracks.some(t => t.status === 'queued' || ACTIVE.includes(t.status))) return;
    j.finishedAt = Date.now();
    if (j.playlist && j.type === 'playlist' && this.store.settings.playlistFiles) this.writePlaylist(j.playlist.name, j.playlist.ids);
    this.changed(j);
  }

  // Writes Playlists/<name>.m3u8 next to the music, for Plex, Jellyfin or any player.
  writePlaylist(name, ids) {
    const lines = ['#EXTM3U'];
    for (const id of ids) {
      const l = this.library[id];
      if (!l || !fs.existsSync(path.join(this.music, l.path))) continue;
      lines.push(`#EXTINF:${Math.round((l.durationMs || 0) / 1000)},${(l.artists || []).join(', ')} - ${l.title}`, `../${l.path}`);
    }
    if (lines.length === 1) return;
    const dir = path.join(this.music, 'Playlists');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${clean(name)}.m3u8`), lines.join('\n') + '\n');
  }

  // ---- watched playlists ----

  get watches() { return this.store.data.watches; }

  async addWatch(link) {
    const col = await spotify.read(this.cfg, link);
    if (col.type === 'track') throw new Error('Only playlists, albums and artists can be watched');
    let w = this.watches.find(x => x.link === col.link);
    if (!w) { w = { id: newId(), link: col.link, type: col.type, name: col.name, cover: col.cover, addedAt: Date.now() }; this.watches.push(w); }
    await this.checkWatch(w, col);
    return w;
  }

  async checkWatch(w, col) {
    try {
      col = col || await spotify.read(this.cfg, w.link);
      Object.assign(w, { name: col.name, cover: col.cover, songs: col.tracks.length, error: '' });
      const fresh = col.tracks.filter(t => !this.hasFile(t.spotifyId) && !this.inQueue(t.spotifyId)).map(t => t.spotifyId);
      w.lastNew = fresh.length;
      if (fresh.length) this.createJob(col, { trackIds: fresh, watchId: w.id });
      else if (col.type === 'playlist' && this.store.settings.playlistFiles) this.writePlaylist(col.name, col.tracks.map(t => t.spotifyId));
    } catch (e) { w.error = e.message; }
    w.lastChecked = Date.now();
    this.store.save();
    this.emit('watches');
    return w;
  }

  async checkWatches() {
    const every = Math.max(1, Number(this.store.settings.watchHours) || 6) * 3600 * 1000;
    for (const w of this.watches) if (!w.paused && Date.now() - (w.lastChecked || 0) >= every) await this.checkWatch(w);
  }

  removeWatch(id) {
    this.store.data.watches = this.watches.filter(w => w.id !== id);
    this.store.save();
    this.emit('watches');
  }

  // ---- library ----

  deleteSong(id) {
    const l = this.library[id];
    if (!l) return;
    const abs = path.join(this.music, l.path);
    fs.rmSync(abs, { force: true });
    fs.rmSync(abs.replace(/\.[^.]+$/, '.lrc'), { force: true });
    // Tidy empty folders up to the music folder.
    let d = path.dirname(abs);
    while (d.startsWith(this.music) && d !== this.music) {
      const left = fs.existsSync(d) ? fs.readdirSync(d).filter(f => f !== 'cover.jpg') : [];
      if (left.length) break;
      fs.rmSync(d, { recursive: true, force: true });
      d = path.dirname(d);
    }
    delete this.library[id];
    this.store.save();
  }
}

module.exports = { Engine, clean };
