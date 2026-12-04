// Spoty-YT: paste a Spotify link, get the songs as tagged audio files.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Store } = require('./lib/store');
const { Engine } = require('./lib/engine');
const spotify = require('./lib/spotify');
const apple = require('./lib/apple');
const yt = require('./lib/youtube');
const pkg = require('./package.json');

const PORT = Number(process.env.PORT) || 2810;
const CONFIG = path.resolve(process.env.CONFIG_DIR || '/config');
const MUSIC = path.resolve(process.env.MUSIC_DIR || '/music');
fs.mkdirSync(CONFIG, { recursive: true });
fs.mkdirSync(MUSIC, { recursive: true });

const store = new Store(CONFIG);
const engine = new Engine(store, { musicDir: MUSIC, configDir: CONFIG });
const PUBLIC = path.join(__dirname, 'public');

// ---- login ----

const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) => `${salt}:${crypto.scryptSync(pw, salt, 32).toString('hex')}`;
const checkPw = (pw, stored) => {
  const [salt, h] = String(stored).split(':');
  if (!salt || !h) return false;
  const a = Buffer.from(crypto.scryptSync(String(pw), salt, 32).toString('hex')), b = Buffer.from(h);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const envPw = process.env.APP_PASSWORD || '';
const needsLogin = () => !!(envPw || store.settings.passwordHash);
const passwordOk = pw => (envPw ? crypto.timingSafeEqual(Buffer.from(crypto.createHash('sha256').update(String(pw)).digest('hex')), Buffer.from(crypto.createHash('sha256').update(envPw).digest('hex'))) : checkPw(pw, store.settings.passwordHash));
const cookies = req => Object.fromEntries(String(req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const loggedIn = req => !needsLogin() || !!store.data.sessions[cookies(req).syt];
const tries = new Map();

// ---- helpers ----

function send(res, code, body, headers = {}) {
  const json = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(code, { 'content-type': json ? 'application/json' : 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(json ? JSON.stringify(body) : body);
}
const fail = (res, e, code = 400) => send(res, code, { error: e.message || String(e) });
function body(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > 1e6) { reject(new Error('Too big')); req.destroy(); } });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { reject(new Error('Bad JSON')); } });
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.opus': 'audio/ogg', '.jpg': 'image/jpeg', '.lrc': 'text/plain; charset=utf-8', '.m3u8': 'audio/x-mpegurl' };

function serveFile(req, res, file, download) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const h = { 'content-type': type, 'accept-ranges': 'bytes' };
    if (download) h['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`;
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (m) {
      const start = m[1] ? +m[1] : st.size - +m[2], end = m[1] && m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1;
      if (start >= st.size || start < 0) return send(res, 416, '', { 'content-range': `bytes */${st.size}` });
      res.writeHead(206, { ...h, 'content-range': `bytes ${start}-${end}/${st.size}`, 'content-length': end - start + 1 });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...h, 'content-length': st.size });
    fs.createReadStream(file).pipe(res);
  });
}

const inside = (root, rel) => { const p = path.resolve(root, rel); return p.startsWith(root + path.sep) ? p : null; };
const publicSettings = () => { const { passwordHash, spotifyClientSecret, ...s } = store.settings; return { ...s, spotifyClientSecret: spotifyClientSecret ? '••••••••' : '', hasPassword: needsLogin(), passwordFromEnv: !!envPw }; };

// ---- live updates (server-sent events) ----

const clients = new Set();
const broadcast = (type, data) => { const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`; for (const c of clients) c.write(msg); };
engine.on('update', d => broadcast('job', d));
engine.on('removed', id => broadcast('removed', { id }));
engine.on('reload', () => broadcast('reload', {}));
engine.on('watches', () => broadcast('watches', engine.watches));
setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 25000);

// ---- yt-dlp updates ----

let ytdlpVersion = null;
async function updateYtdlp() {
  const pip = process.env.YTDLP_PIP || '/opt/ytdlp/bin/pip';
  const r = fs.existsSync(pip)
    ? await yt.run(pip, ['install', '-q', '-U', 'yt-dlp[default]'])
    : await yt.run(yt.YTDLP, ['-U']);
  ytdlpVersion = await yt.version();
  return { ok: r.code === 0, version: ytdlpVersion, log: (r.err || r.out).trim().slice(-500) };
}
(async () => {
  ytdlpVersion = await yt.version();
  if (store.settings.autoUpdateYtdlp && process.env.NO_AUTO_UPDATE !== '1') {
    updateYtdlp().catch(() => {});
    setInterval(() => store.settings.autoUpdateYtdlp && updateYtdlp().catch(() => {}), 24 * 3600 * 1000);
  }
})();

// ---- routes ----

async function api(req, res, url) {
  const p = url.pathname, m = req.method;

  let mm;
  if (p === '/api/me') return send(res, 200, { loggedIn: loggedIn(req), needsLogin: needsLogin(), version: pkg.version });
  if (p === '/api/login' && m === 'POST') {
    const ip = req.socket.remoteAddress, now = Date.now();
    const t = (tries.get(ip) || []).filter(x => now - x < 10 * 60 * 1000);
    if (t.length >= 10) return fail(res, new Error('Too many tries, wait 10 minutes'), 429);
    const { password } = await body(req);
    if (!needsLogin() || !passwordOk(password || '')) { t.push(now); tries.set(ip, t); return fail(res, new Error('Wrong password'), 401); }
    const sid = crypto.randomBytes(24).toString('hex');
    store.data.sessions[sid] = { at: now };
    store.save();
    return send(res, 200, { ok: true }, { 'set-cookie': `syt=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000` });
  }
  if (p === '/api/logout' && m === 'POST') {
    delete store.data.sessions[cookies(req).syt]; store.save();
    return send(res, 200, { ok: true }, { 'set-cookie': 'syt=; Path=/; Max-Age=0' });
  }
  if (!loggedIn(req)) return fail(res, new Error('Please log in'), 401);

  if (p === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write('retry: 3000\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  if (p === '/api/status') {
    return send(res, 200, {
      version: pkg.version, ytdlp: ytdlpVersion, spotifyMode: spotify.hasKeys(store.settings) ? 'api' : 'embed',
      cookies: fs.existsSync(path.join(CONFIG, 'cookies.txt')), songs: Object.keys(engine.library).length,
    });
  }
  if (p === '/api/ytdlp/update' && m === 'POST') return send(res, 200, await updateYtdlp());

  if (p === '/api/resolve' && m === 'POST') {
    const { link } = await body(req);
    const col = await spotify.read(store.settings, link);
    col.tracks.forEach(t => { t.have = engine.hasFile(t.spotifyId); t.queued = engine.inQueue(t.spotifyId); });
    return send(res, 200, col);
  }

  if (p === '/api/search' && m === 'GET') {
    const kinds = (url.searchParams.get('type') || 'track,album,playlist,artist').split(',').filter(k => spotify.TYPES.includes(k));
    const opts = { limit: Math.max(1, Math.min(10, +url.searchParams.get('limit') || 10)), offset: Math.max(0, Math.min(190, +url.searchParams.get('offset') || 0)) };
    const q = url.searchParams.get('q');
    let r = null;
    // Spotify search needs working Web API keys (Premium); otherwise use Apple Music's free catalogue.
    if (spotify.hasKeys(store.settings)) {
      try { r = await spotify.search(store.settings, q, kinds.length ? kinds : undefined, opts); r.source = 'spotify'; } catch (e) { if (!e.noPremium) throw e; }
    }
    if (!r) r = await apple.search(store.settings, q, (kinds.length ? kinds : spotify.TYPES).filter(k => k !== 'playlist'), opts);
    r.tracks?.items.forEach(t => { t.have = engine.hasFile(t.spotifyId); t.queued = engine.inQueue(t.spotifyId); });
    return send(res, 200, r);
  }
  mm = p.match(/^\/api\/artist\/([A-Za-z0-9]{22}|am\d{1,15})$/);
  if (mm && m === 'GET') {
    const a = apple.valid(mm[1]) ? await apple.artist(store.settings, mm[1]) : await spotify.artist(store.settings, mm[1]);
    a.tracks.forEach(t => { t.have = engine.hasFile(t.spotifyId); t.queued = engine.inQueue(t.spotifyId); });
    return send(res, 200, a);
  }
  if (p === '/api/jobs' && m === 'GET') return send(res, 200, engine.jobs.map(j => engine.summary(j)));
  if (p === '/api/jobs' && m === 'POST') {
    const { link, trackIds, watch, songIds, name } = await body(req);
    if (songIds) {
      const ids = (Array.isArray(songIds) ? songIds : []).map(String);
      const sp = ids.filter(x => !apple.valid(x)), am = ids.filter(apple.valid);
      const found = [...(sp.length ? await spotify.readTracks(store.settings, sp) : []), ...(am.length ? await apple.readTracks(store.settings, am) : [])];
      const byId = Object.fromEntries(found.map(t => [t.spotifyId, t]));
      const tracks = ids.map(x => byId[x]).filter(Boolean);
      if (!tracks.length) throw new Error('Those songs could not be found');
      const col = { type: 'songs', name: String(name || '').slice(0, 100) || (tracks.length === 1 ? `${tracks[0].title} — ${tracks[0].artists.join(', ')}` : `${tracks.length} songs`), cover: tracks[0]?.cover || '', link: '', tracks };
      return send(res, 200, engine.summary(engine.createJob(col)));
    }
    const col = await spotify.read(store.settings, link);
    const j = engine.createJob(col, { trackIds });
    if (watch && col.type !== 'track') engine.addWatch(link).catch(() => {});
    return send(res, 200, engine.summary(j));
  }
  if (p === '/api/jobs/clear' && m === 'POST') { engine.clearFinished(); return send(res, 200, { ok: true }); }
  mm = p.match(/^\/api\/jobs\/(\w+)(?:\/(\w+))?(?:\/(\d+))?$/);
  if (mm) {
    const j = engine.jobs.find(x => x.id === mm[1]);
    if (!j) return fail(res, new Error('Not found'), 404);
    const [, , action, n] = mm;
    if (!action && m === 'GET') return send(res, 200, j);
    if (!action && m === 'DELETE') { engine.remove(j); return send(res, 200, { ok: true }); }
    if (action === 'cancel' && m === 'POST') { engine.cancel(j); return send(res, 200, { ok: true }); }
    if (action === 'retry' && m === 'POST') { engine.retry(j, n == null ? null : +n); return send(res, 200, { ok: true }); }
    if (action === 'replace' && m === 'POST' && n != null) { const { video } = await body(req); engine.replace(j, +n, video); return send(res, 200, { ok: true }); }
  }

  if (p === '/api/library' && m === 'GET') {
    const q = (url.searchParams.get('q') || '').toLowerCase();
    const list = Object.entries(engine.library).map(([id, l]) => ({ id, ...l }))
      .filter(l => !q || `${l.title} ${(l.artists || []).join(' ')} ${l.album}`.toLowerCase().includes(q))
      .sort((a, b) => b.addedAt - a.addedAt);
    return send(res, 200, list);
  }
  mm = p.match(/^\/api\/library\/(\w+)$/);
  if (mm && m === 'DELETE') { engine.deleteSong(mm[1]); return send(res, 200, { ok: true }); }

  if (p === '/api/watches' && m === 'GET') return send(res, 200, engine.watches);
  if (p === '/api/watches' && m === 'POST') { const { link } = await body(req); return send(res, 200, await engine.addWatch(link)); }
  mm = p.match(/^\/api\/watches\/(\w+)(?:\/(check|pause))?$/);
  if (mm) {
    const w = engine.watches.find(x => x.id === mm[1]);
    if (!w) return fail(res, new Error('Not found'), 404);
    if (!mm[2] && m === 'DELETE') { engine.removeWatch(w.id); return send(res, 200, { ok: true }); }
    if (mm[2] === 'check' && m === 'POST') return send(res, 200, await engine.checkWatch(w));
    if (mm[2] === 'pause' && m === 'POST') { w.paused = !w.paused; store.save(); engine.emit('watches'); return send(res, 200, w); }
  }

  if (p === '/api/settings' && m === 'GET') return send(res, 200, publicSettings());
  if (p === '/api/settings' && m === 'PUT') {
    const b = await body(req);
    const s = store.settings;
    const pick = (k, fn) => { if (b[k] !== undefined) s[k] = fn(b[k]); };
    pick('format', v => (['mp3', 'm4a', 'opus'].includes(v) ? v : 'mp3'));
    pick('bitrate', v => ([128, 192, 256, 320].includes(+v) ? +v : 320));
    pick('folderTemplate', v => String(v).trim().replace(/^\/+|\/+$/g, '').replace(/\.\.+/g, '') || '{albumartist}/{album}/{track} - {title}');
    pick('concurrency', v => Math.max(1, Math.min(6, +v || 2)));
    pick('strictMatch', v => !!v);
    pick('tolerance', v => Math.max(1, Math.min(30, +v || 3)));
    pick('preferYtMusic', v => !!v);
    pick('lyrics', v => !!v);
    pick('playlistFiles', v => !!v);
    pick('watchHours', v => Math.max(1, Math.min(168, +v || 6)));
    pick('market', v => String(v).toUpperCase().slice(0, 2) || 'IN');
    pick('autoUpdateYtdlp', v => !!v);
    pick('spotifyClientId', v => String(v).trim());
    if (b.spotifyClientSecret !== undefined && !/^•+$/.test(b.spotifyClientSecret)) s.spotifyClientSecret = String(b.spotifyClientSecret).trim();
    if (b.newPassword !== undefined && !envPw) {
      if (needsLogin() && !checkPw(b.currentPassword || '', s.passwordHash)) return fail(res, new Error('Current password is wrong'));
      s.passwordHash = b.newPassword ? hashPw(String(b.newPassword)) : '';
      store.data.sessions = {};
    }
    store.save(true);
    engine.pump();
    const out = publicSettings();
    if (b.newPassword) { const sid = crypto.randomBytes(24).toString('hex'); store.data.sessions[sid] = { at: Date.now() }; store.save(); return send(res, 200, out, { 'set-cookie': `syt=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000` }); }
    return send(res, 200, out);
  }

  // cookies.txt upload (for YouTube "confirm you're not a bot")
  if (p === '/api/cookies' && m === 'PUT') {
    const chunks = []; for await (const c of req) chunks.push(c);
    const txt = Buffer.concat(chunks).toString('utf8');
    if (!/^# (Netscape )?HTTP Cookie File/m.test(txt) && !/\t(TRUE|FALSE)\t/.test(txt)) return fail(res, new Error('That does not look like a cookies.txt file'));
    fs.writeFileSync(path.join(CONFIG, 'cookies.txt'), txt, { mode: 0o600 });
    return send(res, 200, { ok: true });
  }
  if (p === '/api/cookies' && m === 'DELETE') { fs.rmSync(path.join(CONFIG, 'cookies.txt'), { force: true }); return send(res, 200, { ok: true }); }

  return fail(res, new Error('Not found'), 404);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (url.pathname.startsWith('/files/')) {
      if (!loggedIn(req)) return send(res, 401, 'Please log in');
      const f = inside(MUSIC, decodeURIComponent(url.pathname.slice(7)));
      return f ? serveFile(req, res, f, url.searchParams.has('download')) : send(res, 404, 'Not found');
    }
    const f = inside(PUBLIC, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1)));
    return f ? serveFile(req, res, f) : send(res, 404, 'Not found');
  } catch (e) {
    if (!res.headersSent) fail(res, e);
  }
});
server.listen(PORT, () => console.log(`Spoty-YT ${pkg.version} on port ${PORT} (music: ${MUSIC}, config: ${CONFIG})`));
const stop = () => { store.save(true); process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
