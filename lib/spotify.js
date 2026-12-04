// Reads song lists from Spotify links. Spotify is only used for the names,
// cover art and track details; the audio itself comes from YouTube.
//
// Two ways to read Spotify:
//  - With a Spotify developer Client ID and Secret (Settings), the official
//    Web API gives full details: album, track number, year, ISRC.
//  - Without them, the public embed player pages are read. These have the
//    song names, artists, lengths and cover art, but no album for songs in a
//    playlist, and long playlists may be cut short.

const API = process.env.SPOTIFY_API_BASE || 'https://api.spotify.com/v1';
const ACCOUNTS = process.env.SPOTIFY_ACCOUNTS_BASE || 'https://accounts.spotify.com';
const EMBED = process.env.SPOTIFY_EMBED_BASE || 'https://open.spotify.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

const TYPES = ['track', 'album', 'playlist', 'artist'];

function parseLink(input) {
  const s = String(input || '').trim();
  let m = s.match(/^spotify:(track|album|playlist|artist):([A-Za-z0-9]{22})$/);
  if (!m) m = s.match(/open\.spotify\.com\/(?:intl-[a-z]{2}(?:-[A-Za-z]{2})?\/)?(?:embed\/)?(track|album|playlist|artist)\/([A-Za-z0-9]{22})/);
  return m ? { type: m[1], id: m[2] } : null;
}

// Share links like spotify.link/abc or spotify.app.link/abc redirect to the
// real open.spotify.com address.
async function resolveLink(input) {
  const direct = parseLink(input);
  if (direct) return direct;
  const s = String(input || '').trim();
  if (/^https?:\/\/(spotify\.link|spotify\.app\.link)\//i.test(s)) {
    const r = await fetch(s, { redirect: 'follow', headers: { 'user-agent': UA } });
    const found = parseLink(r.url) || parseLink(await r.text());
    if (found) return found;
  }
  throw new Error('That is not a Spotify song, album, playlist or artist link');
}

// ---- Web API (with Client ID and Secret) ----

let token = null;
async function getToken(cfg) {
  if (token && token.key === cfg.spotifyClientId && token.expires > Date.now() + 30000) return token.value;
  const r = await fetch(`${ACCOUNTS}/api/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: 'Basic ' + Buffer.from(`${cfg.spotifyClientId}:${cfg.spotifyClientSecret}`).toString('base64'),
    },
    body: 'grant_type=client_credentials',
  });
  if (r.status === 403) throw Object.assign(new Error('Spotify refused the keys (Premium needed)'), { noPremium: true });
  if (!r.ok) throw new Error(`Spotify did not accept the Client ID and Secret (${r.status}). Check them in Settings.`);
  const j = await r.json();
  token = { key: cfg.spotifyClientId, value: j.access_token, expires: Date.now() + (j.expires_in || 3600) * 1000 };
  return token.value;
}

async function api(cfg, pathOrUrl) {
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : API + pathOrUrl;
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(url, { headers: { authorization: 'Bearer ' + (await getToken(cfg)) } });
    if (r.status === 429) {
      const wait = Math.min(30, Number(r.headers.get('retry-after')) || 2);
      await new Promise(res => setTimeout(res, wait * 1000));
      continue;
    }
    if (r.status === 401) { token = null; continue; }
    if (r.status === 403) throw Object.assign(new Error('Spotify refused the Web API request. It now needs Premium on the developer account; links and search work without keys.'), { noPremium: true });
    if (r.status === 404) throw new Error('Spotify could not find that link. It may be private, or a Spotify-made playlist that the Web API does not share; try again with the Spotify keys removed in Settings.');
    if (!r.ok) throw new Error(`Spotify returned ${r.status}`);
    return r.json();
  }
  throw new Error('Spotify is busy, try again in a minute');
}

const bestImage = imgs => (imgs || []).slice().sort((a, b) => (b.width || 0) - (a.width || 0))[0]?.url || '';
const year = d => (d ? String(d).slice(0, 4) : '');

function fromApiTrack(t, album) {
  const al = album || t.album || {};
  return {
    spotifyId: t.id,
    title: t.name,
    artists: (t.artists || []).map(a => a.name),
    album: al.name || t.name,
    albumArtist: (al.artists || t.artists || [])[0]?.name || '',
    trackNo: t.track_number || 1,
    trackTotal: al.total_tracks || 0,
    discNo: t.disc_number || 1,
    year: year(al.release_date),
    durationMs: t.duration_ms || 0,
    cover: bestImage(al.images),
    explicit: !!t.explicit,
    isrc: t.external_ids?.isrc || '',
  };
}

async function viaApi(cfg, { type, id }) {
  if (type === 'track') {
    const t = await api(cfg, `/tracks/${id}`);
    const tr = fromApiTrack(t);
    return { type, id, name: `${tr.title} — ${tr.artists.join(', ')}`, cover: tr.cover, tracks: [tr] };
  }
  if (type === 'album') {
    const al = await api(cfg, `/albums/${id}`);
    const items = [...al.tracks.items];
    let next = al.tracks.next;
    while (next) { const p = await api(cfg, next); items.push(...p.items); next = p.next; }
    // Simplified album tracks have no ISRC; fetch full tracks in batches of 50.
    const full = {};
    for (let i = 0; i < items.length; i += 50) {
      const ids = items.slice(i, i + 50).map(t => t.id).filter(Boolean).join(',');
      if (!ids) continue;
      try { (await api(cfg, `/tracks?ids=${ids}`)).tracks.forEach(t => t && (full[t.id] = t)); } catch { /* details are optional */ }
    }
    const tracks = items.map(t => fromApiTrack({ ...t, external_ids: full[t.id]?.external_ids }, al));
    return { type, id, name: `${al.name} — ${(al.artists || []).map(a => a.name).join(', ')}`, cover: bestImage(al.images), tracks };
  }
  if (type === 'playlist') {
    const pl = await api(cfg, `/playlists/${id}?fields=name,owner(display_name),images,tracks(next,items(track(id,name,type,is_local,duration_ms,explicit,track_number,disc_number,external_ids,artists(name),album(name,release_date,total_tracks,images,artists(name)))))`);
    const items = [...pl.tracks.items];
    let next = pl.tracks.next;
    while (next) { const p = await api(cfg, next); items.push(...p.items); next = p.next; }
    const tracks = items.map(i => i.track).filter(t => t && t.id && t.type !== 'episode' && !t.is_local).map(t => fromApiTrack(t));
    return { type, id, name: pl.name, owner: pl.owner?.display_name || '', cover: bestImage(pl.images), tracks };
  }
  if (type === 'artist') {
    const ar = await api(cfg, `/artists/${id}`);
    const top = await api(cfg, `/artists/${id}/top-tracks?market=${cfg.market || 'IN'}`);
    return { type, id, name: `${ar.name} — top songs`, cover: bestImage(ar.images), tracks: top.tracks.map(t => fromApiTrack(t)) };
  }
  throw new Error('Unsupported link');
}

// ---- Embed pages (no keys) ----

function findEntity(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return null;
  if (node.entity && typeof node.entity === 'object' && (node.entity.type || node.entity.trackList)) return node.entity;
  for (const v of Object.values(node)) { const f = findEntity(v, depth + 1); if (f) return f; }
  return null;
}

async function embedEntity(type, id) {
  const r = await fetch(`${EMBED}/embed/${type}/${id}`, { headers: { 'user-agent': UA, 'accept-language': 'en' } });
  if (r.status === 404) throw new Error('Spotify could not find that link. Is it private?');
  if (!r.ok) throw new Error(`Spotify returned ${r.status}`);
  const html = await r.text();
  const m = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('Could not read the Spotify page. Add Spotify keys in Settings for a more reliable way.');
  const ent = findEntity(JSON.parse(m[1]));
  if (!ent) throw new Error('Could not read the Spotify page. Add Spotify keys in Settings for a more reliable way.');
  return ent;
}

const embedCover = e => {
  const src = e.coverArt?.sources || e.visualIdentity?.image || e.images || [];
  return src.slice().sort((a, b) => (b.width || b.maxWidth || 0) - (a.width || a.maxWidth || 0))[0]?.url || '';
};
const splitArtists = s => String(s || '').split(/,\s*/).map(x => x.trim()).filter(Boolean);
const idFromUri = u => String(u || '').split(':').pop();

function fromEmbedTrack(e) {
  const title = e.name || e.title || '';
  const artists = Array.isArray(e.artists) && e.artists.length ? e.artists.map(a => a.name) : splitArtists(e.subtitle);
  return {
    spotifyId: e.id || idFromUri(e.uri),
    title, artists,
    album: title, albumArtist: artists[0] || '',
    trackNo: 1, trackTotal: 1, discNo: 1,
    year: year(e.releaseDate?.isoString || e.releaseDate),
    durationMs: e.duration || 0,
    cover: embedCover(e),
    explicit: !!(e.isExplicit || e.explicit),
    isrc: '',
  };
}

async function viaEmbed({ type, id }) {
  const e = await embedEntity(type, id);
  if (type === 'track') {
    const tr = fromEmbedTrack(e);
    return { type, id, name: `${tr.title} — ${tr.artists.join(', ')}`, cover: tr.cover, tracks: [tr] };
  }
  const list = e.trackList || [];
  const cover = embedCover(e);
  if (type === 'album') {
    const albumArtist = splitArtists(e.subtitle)[0] || '';
    const tracks = list.map((t, i) => ({
      spotifyId: idFromUri(t.uri), title: t.title, artists: splitArtists(t.subtitle),
      album: e.name || e.title, albumArtist, trackNo: i + 1, trackTotal: list.length, discNo: 1,
      year: year(e.releaseDate?.isoString), durationMs: t.duration || 0, cover, explicit: !!t.isExplicit, isrc: '',
    }));
    return { type, id, name: `${e.name || e.title} — ${e.subtitle || ''}`.replace(/ — $/, ''), cover, tracks };
  }
  // Playlists and artists: each song is treated as a single until its own
  // page is read just before downloading (needsDetails), for its cover and year.
  const tracks = list.map(t => ({
    spotifyId: idFromUri(t.uri), title: t.title, artists: splitArtists(t.subtitle),
    album: t.title, albumArtist: splitArtists(t.subtitle)[0] || '', trackNo: 1, trackTotal: 1, discNo: 1,
    year: '', durationMs: t.duration || 0, cover: '', explicit: !!t.isExplicit, isrc: '', needsDetails: true,
  }));
  const name = type === 'artist' ? `${e.name || e.title} — top songs` : (e.name || e.title);
  return { type, id, name, owner: type === 'playlist' ? e.subtitle || '' : '', cover, tracks };
}

// Fills in cover and year for a song read from a playlist page without keys.
async function trackDetails(cfg, tr) {
  if (!tr.needsDetails) return tr;
  try {
    let done = false;
    if (hasKeys(cfg)) { try { Object.assign(tr, fromApiTrack(await api(cfg, `/tracks/${tr.spotifyId}`))); done = true; } catch { /* fall back to the player page */ } }
    if (!done) {
      const d = fromEmbedTrack(await embedEntity('track', tr.spotifyId));
      tr.cover = d.cover || tr.cover; tr.year = d.year || tr.year;
    }
  } catch { /* keep what we have */ }
  delete tr.needsDetails;
  return tr;
}

const hasKeys = cfg => !!(cfg.spotifyClientId && cfg.spotifyClientSecret);

// ---- search (needs the Web API keys) ----

const KEYS_NEEDED = 'Search needs Spotify keys. Add a free Client ID and Secret in Settings (see the README). Pasting links works without them.';
const link = (type, id) => `https://open.spotify.com/${type}/${id}`;
const albumCard = a => ({ id: a.id, link: link('album', a.id), name: a.name, artists: (a.artists || []).map(x => x.name), year: year(a.release_date), cover: bestImage(a.images), total: a.total_tracks || 0, kind: a.album_type || 'album' });

// kinds: any of track, album, playlist, artist. Returns up to `limit` of each,
// starting at `offset`, with `more` flags for "Load more".
async function search(cfg, q, kinds = ['track', 'album', 'playlist', 'artist'], { limit = 10, offset = 0 } = {}) {
  if (!hasKeys(cfg)) throw new Error(KEYS_NEEDED);
  q = String(q || '').trim().slice(0, 200);
  if (!q) throw new Error('Type something to search for');
  const params = new URLSearchParams({ q, type: kinds.join(','), limit: String(limit), offset: String(offset), market: cfg.market || 'IN' });
  const r = await api(cfg, `/search?${params}`);
  const out = {};
  if (r.tracks) out.tracks = { items: r.tracks.items.filter(Boolean).map(t => ({ ...fromApiTrack(t), link: link('track', t.id) })), more: !!r.tracks.next };
  if (r.albums) out.albums = { items: r.albums.items.filter(Boolean).map(albumCard), more: !!r.albums.next };
  if (r.playlists) out.playlists = { items: r.playlists.items.filter(Boolean).map(p => ({ id: p.id, link: link('playlist', p.id), name: p.name, owner: p.owner?.display_name || '', cover: bestImage(p.images), total: p.tracks?.total || p.items?.total || 0 })), more: !!r.playlists.next };
  if (r.artists) out.artists = { items: r.artists.items.filter(Boolean).map(a => ({ id: a.id, link: link('artist', a.id), name: a.name, cover: bestImage(a.images), genres: (a.genres || []).slice(0, 3) })), more: !!r.artists.next };
  return out;
}

// An artist's page: top songs plus their albums and singles.
async function artist(cfg, id) {
  if (!hasKeys(cfg)) throw new Error(KEYS_NEEDED);
  const [ar, top, albums] = await Promise.all([
    api(cfg, `/artists/${id}`),
    api(cfg, `/artists/${id}/top-tracks?market=${cfg.market || 'IN'}`),
    api(cfg, `/artists/${id}/albums?include_groups=album,single,compilation&limit=50&market=${cfg.market || 'IN'}`).catch(() => ({ items: [] })),
  ]);
  const seen = new Set();
  const list = albums.items.filter(a => a && !seen.has(a.name.toLowerCase() + a.album_type) && seen.add(a.name.toLowerCase() + a.album_type)).map(albumCard);
  return {
    id, link: link('artist', id), name: ar.name, cover: bestImage(ar.images), genres: (ar.genres || []).slice(0, 4),
    tracks: top.tracks.map(t => ({ ...fromApiTrack(t), link: link('track', t.id) })),
    albums: list.filter(a => a.kind === 'album'), singles: list.filter(a => a.kind !== 'album'),
  };
}

// Songs picked one by one (from search results), read in batches of 50.
async function readTracks(cfg, ids) {
  ids = [...new Set((ids || []).filter(x => /^[A-Za-z0-9]{22}$/.test(x)))];
  if (!ids.length) throw new Error('No songs picked');
  if (hasKeys(cfg)) {
    try {
      const tracks = [];
      for (let i = 0; i < ids.length; i += 50) {
        const r = await api(cfg, `/tracks?ids=${ids.slice(i, i + 50).join(',')}&market=${cfg.market || 'IN'}`);
        tracks.push(...r.tracks.filter(Boolean).map(t => fromApiTrack(t)));
      }
      return tracks;
    } catch (e) { if (!e.noPremium) throw e; }
  }
  // No keys, or Spotify refused them: read each song's player page.
  const tracks = [];
  for (const id of ids) tracks.push(fromEmbedTrack(await embedEntity('track', id)));
  return tracks;
}

async function read(cfg, link) {
  const am = /^am:album:(\d+)$/.exec(String(link || '').trim());
  if (am) return require('./apple').readAlbum(cfg, am[1]);
  const ref = await resolveLink(link);
  let col, usedApi = false;
  if (hasKeys(cfg)) {
    try { col = await viaApi(cfg, ref); usedApi = true; } catch (e) { if (!e.noPremium) throw e; }
  }
  if (!col) col = await viaEmbed(ref);
  if (!col.tracks.length) throw new Error('No songs found at that link');
  col.link = `https://open.spotify.com/${ref.type}/${ref.id}`;
  col.source = usedApi ? 'api' : 'embed';
  return col;
}

module.exports = { parseLink, resolveLink, read, trackDetails, hasKeys, search, artist, readTracks, TYPES };
