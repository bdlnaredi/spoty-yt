// Search without Spotify keys, using the free Apple Music / iTunes catalogue
// (no account or key). Spotify only gives Web API access (and so search) to
// developers with Premium; Apple's catalogue has the same songs and lengths.
// Ids are "am" + Apple's number, e.g. am1440857781.

const BASE = process.env.ITUNES_BASE || 'https://itunes.apple.com';

async function get(path, params) {
  const r = await fetch(`${BASE}${path}?${new URLSearchParams(params)}`, { headers: { 'user-agent': 'Spoty-YT' } });
  if (r.status === 403 || r.status === 429) throw new Error('Apple Music search is busy, try again in a minute');
  if (!r.ok) throw new Error(`Apple Music search returned ${r.status}`);
  return (await r.json()).results || [];
}

const art = u => (u ? u.replace(/\/\d+x\d+(bb)?\.(jpg|png)$/, '/600x600bb.jpg') : '');
const year = d => (d ? String(d).slice(0, 4) : '');
const amId = n => 'am' + n;
const num = id => String(id || '').replace(/^am/, '');
const valid = id => /^am\d{1,15}$/.test(id);

function track(r) {
  return {
    spotifyId: amId(r.trackId), source: 'apple', url: r.trackViewUrl || '',
    title: r.trackName, artists: String(r.artistName || '').split(/\s*(?:,|&)\s*/).filter(Boolean),
    album: (r.collectionName || r.trackName).replace(/ - (Single|EP)$/, ''),
    albumArtist: r.collectionArtistName || String(r.artistName || '').split(/\s*(?:,|&)\s*/)[0] || '',
    trackNo: r.trackNumber || 1, trackTotal: r.trackCount || 0, discNo: r.discNumber || 1,
    year: year(r.releaseDate), durationMs: r.trackTimeMillis || 0, cover: art(r.artworkUrl100),
    explicit: r.trackExplicitness === 'explicit', isrc: '',
  };
}
function album(r) {
  const single = / - (Single|EP)$/.exec(r.collectionName || '');
  return {
    id: amId(r.collectionId), link: `am:album:${r.collectionId}`, name: (r.collectionName || '').replace(/ - (Single|EP)$/, ''),
    artists: [r.artistName], year: year(r.releaseDate), cover: art(r.artworkUrl100), total: r.trackCount || 0,
    kind: single ? 'single' : 'album',
  };
}

async function search(cfg, q, kinds, { limit = 10, offset = 0 } = {}) {
  q = String(q || '').trim().slice(0, 200);
  if (!q) throw new Error('Type something to search for');
  const country = cfg.market || 'IN';
  const want = Math.min(200, offset + limit + 1); // one extra tells us if there is more
  const out = {};
  const page = (list, map) => ({ items: list.slice(offset, offset + limit).map(map), more: list.length > offset + limit });
  const jobs = [];
  if (kinds.includes('track')) jobs.push(get('/search', { term: q, country, media: 'music', entity: 'song', limit: want }).then(l => { out.tracks = page(l.filter(r => r.trackId && r.kind === 'song'), track); }));
  if (kinds.includes('album')) jobs.push(get('/search', { term: q, country, media: 'music', entity: 'album', limit: want }).then(l => { out.albums = page(l.filter(r => r.collectionId), album); }));
  if (kinds.includes('artist')) jobs.push(get('/search', { term: q, country, media: 'music', entity: 'musicArtist', limit: want }).then(l => {
    out.artists = page(l.filter(r => r.artistId), r => ({ id: amId(r.artistId), link: '', name: r.artistName, cover: '', genres: r.primaryGenreName ? [r.primaryGenreName] : [] }));
  }));
  await Promise.all(jobs);
  out.source = 'apple';
  return out;
}

async function readAlbum(cfg, id) {
  const l = await get('/lookup', { id: num(id), entity: 'song', country: cfg.market || 'IN', limit: 200 });
  const head = l.find(r => r.wrapperType === 'collection');
  if (!head) throw new Error('Album not found');
  const tracks = l.filter(r => r.wrapperType === 'track' && r.kind === 'song').map(track)
    .sort((a, b) => a.discNo - b.discNo || a.trackNo - b.trackNo);
  const a = album(head);
  return { type: 'album', id: a.id, link: a.link, name: `${a.name} — ${head.artistName}`, cover: a.cover, tracks, source: 'apple' };
}

async function artist(cfg, id) {
  const country = cfg.market || 'IN';
  const [songs, albums] = await Promise.all([
    get('/lookup', { id: num(id), entity: 'song', country, limit: 25, sort: 'popular' }),
    get('/lookup', { id: num(id), entity: 'album', country, limit: 100 }),
  ]);
  const head = songs.find(r => r.wrapperType === 'artist') || albums.find(r => r.wrapperType === 'artist');
  if (!head) throw new Error('Artist not found');
  const seen = new Set();
  const list = albums.filter(r => r.wrapperType === 'collection').map(album)
    .filter(a => !seen.has(a.name.toLowerCase()) && seen.add(a.name.toLowerCase()))
    .sort((a, b) => (b.year || '').localeCompare(a.year || ''));
  return {
    id, link: '', name: head.artistName, cover: '', genres: head.primaryGenreName ? [head.primaryGenreName] : [],
    tracks: songs.filter(r => r.wrapperType === 'track' && r.kind === 'song').slice(0, 20).map(track),
    albums: list.filter(a => a.kind === 'album'), singles: list.filter(a => a.kind !== 'album'), source: 'apple',
  };
}

async function readTracks(cfg, ids) {
  ids = [...new Set(ids.filter(valid))].map(num);
  const tracks = [];
  for (let i = 0; i < ids.length; i += 100) {
    const l = await get('/lookup', { id: ids.slice(i, i + 100).join(','), country: cfg.market || 'IN' });
    tracks.push(...l.filter(r => r.wrapperType === 'track').map(track));
  }
  return tracks;
}

module.exports = { search, readAlbum, artist, readTracks, valid };
