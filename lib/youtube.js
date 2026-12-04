// Finds a song on YouTube and downloads its audio with yt-dlp.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';

function run(cmd, args, { onLine, signal } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', buf = '';
    const kill = () => p.kill('SIGKILL');
    signal?.addEventListener('abort', kill, { once: true });
    p.stdout.on('data', d => {
      out += d;
      if (onLine) { buf += d; const lines = buf.split(/\r?\n|\r/); buf = lines.pop(); lines.forEach(onLine); }
    });
    p.stderr.on('data', d => { err += d; if (err.length > 20000) err = err.slice(-10000); });
    p.on('error', e => reject(e.code === 'ENOENT' ? new Error(`${cmd} is not installed`) : e));
    p.on('close', code => {
      signal?.removeEventListener('abort', kill);
      if (signal?.aborted) return reject(new Error('Canceled'));
      resolve({ code, out, err });
    });
  });
}

function baseArgs(cfg) {
  const a = ['--no-warnings', '--no-playlist', '--ignore-config'];
  if (cfg.cookiesFile && fs.existsSync(cfg.cookiesFile)) a.push('--cookies', cfg.cookiesFile);
  if (process.env.YTDLP_EXTRA_ARGS) a.push(...process.env.YTDLP_EXTRA_ARGS.split(/\s+/).filter(Boolean));
  return a;
}

function explainError(err) {
  const e = String(err || '');
  if (/confirm you.re not a bot|sign in to confirm/i.test(e)) return 'YouTube asked to confirm this is not a bot. Put a cookies.txt from a logged-in browser in the config folder (see README).';
  if (/HTTP Error 429|Too Many Requests/i.test(e)) return 'YouTube is limiting downloads (too many requests). Wait a while or add cookies.txt.';
  if (/Video unavailable|Private video/i.test(e)) return 'That YouTube video is unavailable';
  if (/age/i.test(e) && /restricted|confirm your age/i.test(e)) return 'Age-restricted on YouTube. Add cookies.txt to allow it.';
  const last = e.trim().split('\n').filter(l => /ERROR/.test(l)).pop() || e.trim().split('\n').pop() || 'yt-dlp failed';
  return last.replace(/^ERROR:\s*/, '').slice(0, 300);
}

// ---- matching ----

const norm = s => ' ' + String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim() + ' ';

// "Tum Hi Ho (From "Aashiqui 2")" -> "Tum Hi Ho"; "Song - Remastered 2011" -> "Song"
const coreTitle = t => String(t || '')
  .replace(/\s*[([](feat|ft|with|from)\b[^)\]]*[)\]]/gi, '')
  .replace(/\s+-\s+(from|remaster(ed)?|\d{4} remaster|mono|stereo|single version|radio edit)\b.*$/i, '')
  .trim();

// Versions that are not the studio track. Movie "video songs" often have
// dialogue at the start or end, and "status"/"short" uploads are cut down.
const NOISE = ['live', 'cover', 'karaoke', 'remix', 'instrumental', '8d', 'slowed', 'reverb', 'sped up', 'nightcore',
  'reaction', 'teaser', 'trailer', 'tutorial', 'lesson', 'mashup', 'lofi', 'lo fi', 'bass boosted', 'acoustic', 'unplugged',
  'reprise', 'dialogue', 'dialogues', 'scene', 'movie scene', 'full movie', 'video song', 'full video', 'promo', 'status',
  'whatsapp status', 'ringtone', 'short', 'shorts', 'edit', 'extended', 'version', 'clip', 'jukebox', 'audio jukebox',
  'cut', 'loop', 'hour', '1 hour', '10 hours', 'female version', 'male version', 'sad version', 'lyrical'];
// Words that are fine to see even though they look like noise above.
const OK_WITH = { lyrical: true };

function score(c, t) {
  const ch = c.channel || c.uploader || '';
  const hay = norm(`${c.title} ${ch}`);
  const ttl = norm(t.title);
  const words = norm(coreTitle(t.title)).trim().split(' ').filter(w => w.length > 0);
  const hit = words.filter(w => hay.includes(` ${w} `)).length / Math.max(1, words.length);
  let s = hit * 40;
  const artistHits = (t.artists || []).filter(a => a && hay.includes(norm(a))).length;
  if (artistHits) s += 15 + Math.min(10, (artistHits - 1) * 5);
  if (/ - topic$/i.test(ch)) s += 15;
  else if (/vevo$/i.test(ch.replace(/\s/g, ''))) s += 8;
  if (/official (audio|video|music video|lyric)/i.test(c.title)) s += 4;
  if (c.duration && t.durationMs) {
    const d = Math.abs(c.duration - t.durationMs / 1000);
    s += d <= 3 ? 30 : d <= 8 ? 20 : d <= 15 ? 8 : d <= 30 ? -10 : -40;
  }
  for (const n of NOISE) if (hay.includes(` ${n} `) && !ttl.includes(` ${n} `)) s -= OK_WITH[n] ? 5 : 25;
  if (c.music) s += 20; // a YouTube Music song: the studio audio, same as Spotify
  return Math.round(s);
}

// How far the YouTube length is from the Spotify length, in seconds.
const offBy = (c, t) => (c.duration && t.durationMs ? Math.abs(c.duration - t.durationMs / 1000) : null);

const parse = (out, extra = {}) => out.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } })
  .filter(c => c && c.id && /^[\w-]{11}$/.test(c.id) && !/\/shorts\//.test(c.url || ''))
  .map(c => ({ id: c.id, title: c.title || c.track || '', channel: c.channel || c.uploader || (c.artists || []).join(', ') || '', duration: Math.round(c.duration || 0), ...extra }));

async function searchOnce(cfg, query, n = 8) {
  const r = await run(YTDLP, [...baseArgs(cfg), '--flat-playlist', '--dump-json', '--skip-download', `ytsearch${n}:${query}`]);
  if (r.code !== 0 && !r.out.trim()) throw new Error(explainError(r.err));
  return parse(r.out);
}

// YouTube Music "Songs" results are the official studio tracks (the ones
// from "Artist - Topic" channels), so they match Spotify's audio exactly.
async function searchMusic(cfg, query, n = 6) {
  const url = `https://music.youtube.com/search?q=${encodeURIComponent(query)}#songs`;
  const r = await run(YTDLP, [...baseArgs(cfg), '--flat-playlist', '--dump-json', '--skip-download', '--playlist-end', String(n), url]);
  return r.code === 0 || r.out.trim() ? parse(r.out, { music: true }) : [];
}

// Search results sometimes leave out the length; ask YouTube for it.
async function fillDuration(cfg, c) {
  if (c.duration) return c;
  const r = await run(YTDLP, [...baseArgs(cfg), '--dump-json', '--skip-download', `https://www.youtube.com/watch?v=${c.id}`]);
  try { const j = JSON.parse(r.out.trim().split('\n').pop()); c.duration = Math.round(j.duration || 0); c.channel = c.channel || j.channel || ''; } catch { /* unknown */ }
  return c;
}

// Returns candidates best first, each with `off` (seconds away from the
// Spotify length) and `exact` (within the allowed difference).
async function search(cfg, t) {
  const tol = Math.max(1, Number(cfg.tolerance) || 3);
  const artist = t.artists[0] || '';
  const q = `${coreTitle(t.title)} ${t.artists.slice(0, 2).join(' ')}`;
  const seen = new Set();
  let list = [];
  const add = arr => { for (const c of arr) if (!seen.has(c.id)) { seen.add(c.id); list.push(c); } };
  const rate = async () => {
    for (const c of list.slice(0, 12)) if (!c.duration) await fillDuration(cfg, c);
    list.forEach(c => { c.score = score(c, t); c.off = offBy(c, t); c.exact = c.off != null && c.off <= tol; });
    list.sort((a, b) => (b.exact - a.exact) || (b.score - a.score));
  };
  const good = () => list.some(c => c.exact && c.score >= 60);

  if (cfg.preferYtMusic !== false) { try { add(await searchMusic(cfg, q)); } catch { /* fall back to normal search */ } await rate(); }
  if (!good()) { add(await searchOnce(cfg, `${artist} - ${coreTitle(t.title)}`)); await rate(); }
  if (!good()) { add(await searchOnce(cfg, `${q} official audio`)); await rate(); }
  if (!good() && t.isrc) { add(await searchOnce(cfg, `"${t.isrc}"`, 5)); await rate(); }
  return list;
}

function videoId(input) {
  const s = String(input || '').trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  const m = s.match(/(?:v=|youtu\.be\/|\/shorts\/|\/embed\/|\/live\/)([\w-]{11})/);
  return m ? m[1] : null;
}

async function download(cfg, id, dir, { onProgress, signal } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const r = await run(YTDLP, [...baseArgs(cfg), '-f', 'bestaudio[ext=m4a]/bestaudio/best', '--newline',
    '--progress-template', 'download:P %(progress._percent_str)s',
    '-o', path.join(dir, 'src.%(ext)s'), `https://www.youtube.com/watch?v=${id}`], {
    signal,
    onLine: l => { const m = l.match(/^P\s*([\d.]+)%/); if (m && onProgress) onProgress(Number(m[1])); },
  });
  const file = fs.readdirSync(dir).find(f => /^src\.(?!part$)[\w]+$/.test(f) && !f.endsWith('.part'));
  if (r.code !== 0 || !file) throw new Error(explainError(r.err));
  return path.join(dir, file);
}

async function version() {
  try { const r = await run(YTDLP, ['--version']); return r.code === 0 ? r.out.trim() : null; } catch { return null; }
}

// Length of a downloaded file in seconds, measured with ffprobe.
async function probeDuration(file) {
  const r = await run(process.env.FFPROBE_PATH || 'ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file]);
  const d = parseFloat(r.out);
  return Number.isFinite(d) ? d : null;
}

module.exports = { run, search, download, version, videoId, score, coreTitle, explainError, probeDuration, YTDLP };
