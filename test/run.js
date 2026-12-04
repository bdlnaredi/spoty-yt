// End-to-end test with a fake Spotify, fake YouTube (yt-dlp) and fake lrclib.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFileSync } = require('child_process');
const assert = require('assert');

const T = fs.mkdtempSync(path.join(os.tmpdir(), 'syt-'));
const PORT = 28100 + Math.floor(Math.random() * 500), FAKE = PORT + 1;
const id = n => ('T' + n).padEnd(22, 'x');

// A tiny JPEG for cover art.
const jpg = path.join(T, 'c.jpg');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=orange:s=64x64', '-frames:v', '1', jpg]);

const album = {
  type: 'album', name: 'Test Album', subtitle: 'Various', releaseDate: { isoString: '2022-07-17T00:00:00Z' },
  coverArt: { sources: [{ url: `http://127.0.0.1:${FAKE}/img.jpg`, width: 640 }] },
  trackList: [
    { uri: `spotify:track:${id(1)}`, title: 'Tum Se Hi', subtitle: 'Mohit Chauhan', duration: 324000 },
    { uri: `spotify:track:${id(2)}`, title: 'Kesariya (From "Brahmastra")', subtitle: 'Arijit Singh', duration: 268000 },
    { uri: `spotify:track:${id(3)}`, title: 'Missing Song', subtitle: 'Nobody', duration: 200000 },
  ],
};
const yt = {
  music: {
    'tum se hi': [{ id: 'musicTSH001', title: 'Tum Se Hi', channel: 'Mohit Chauhan', real: 324 }],
  },
  search: {
    'tum se hi': [{ id: 'dialogTSH01', title: 'Tum Se Hi Full Video Song with Dialogue | Jab We Met', channel: 'Movies', real: 362 }],
    'kesariya': [
      { id: 'shortKES001', title: 'Kesariya #shorts status', channel: 'x', real: 59 },
      { id: 'dialogKES01', title: 'Kesariya Brahmastra Arijit Singh dialogue scene', channel: 'Movies', real: 301 },
      { id: 'lieKES00001', title: 'Kesariya', channel: 'Arijit Singh - Topic', listed: 268, real: 240 },
      { id: 'goodKES0001', title: 'Kesariya - Arijit Singh | Official Audio', channel: 'Sony Music India', real: 269 },
    ],
    'missing song': [
      { id: 'missA000001', title: 'Missing Song (Short Version)', channel: 'Nobody', real: 150 },
      { id: 'missB000001', title: 'Missing Song extended', channel: 'Nobody', real: 260 },
    ],
  },
  videos: {},
};
for (const t of [...Object.values(yt.music).flat(), ...Object.values(yt.search).flat()]) yt.videos[t.id] = t;
yt.videos.manualPick1 = { id: 'manualPick1', real: 200 };
fs.writeFileSync(path.join(T, 'yt.json'), JSON.stringify(yt));

const apiTracks = album.trackList.slice(0, 2).map((t, i) => ({
  id: t.uri.split(':').pop(), name: t.title, duration_ms: t.duration, track_number: i + 1, disc_number: 1, explicit: false, type: 'track',
  artists: [{ name: t.subtitle }], external_ids: { isrc: 'INX0000000' + i },
  album: { name: 'Test Album', release_date: '2022-07-17', total_tracks: 3, images: [{ url: `http://127.0.0.1:${FAKE}/img.jpg`, width: 640 }], artists: [{ name: 'Various' }] },
}));
let lyricCalls = 0;
let noPremium = false;
const searches = [];
const itunes = [];
const fake = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const json = o => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (u.pathname === '/img.jpg') { res.writeHead(200, { 'content-type': 'image/jpeg' }); return res.end(fs.readFileSync(jpg)); }
  if (u.pathname.startsWith('/embed/album/')) {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(`<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity: album } } } } })}</script></html>`);
  }
  // Fake Apple Music / iTunes catalogue
  const amTrack = { wrapperType: 'track', kind: 'song', trackId: 111, trackName: 'Tum Se Hi', artistName: 'Mohit Chauhan', collectionName: 'Jab We Met', collectionId: 500, trackNumber: 3, trackCount: 9, discNumber: 1, releaseDate: '2007-09-01T07:00:00Z', trackTimeMillis: 324000, trackExplicitness: 'notExplicit', artworkUrl100: `http://127.0.0.1:${FAKE}/am/100x100bb.jpg`, trackViewUrl: 'https://music.apple.com/in/song/111' };
  const amAlbum = { wrapperType: 'collection', collectionId: 500, collectionName: 'Jab We Met', artistName: 'Pritam', trackCount: 9, releaseDate: '2007-09-01T07:00:00Z', artworkUrl100: `http://127.0.0.1:${FAKE}/am/100x100bb.jpg` };
  const amArtist = { wrapperType: 'artist', artistId: 900, artistName: 'Mohit Chauhan', primaryGenreName: 'Bollywood' };
  if (u.pathname.startsWith('/am/')) { res.writeHead(200, { 'content-type': 'image/jpeg' }); return res.end(fs.readFileSync(jpg)); }
  if (u.pathname === '/search' && u.searchParams.get('term')) {
    itunes.push(Object.fromEntries(u.searchParams));
    const e = u.searchParams.get('entity');
    return json({ results: e === 'song' ? [amTrack] : e === 'album' ? [amAlbum] : [amArtist] });
  }
  if (u.pathname === '/lookup') {
    const i = u.searchParams.get('id'), e = u.searchParams.get('entity');
    if (i === '500') return json({ results: [amAlbum, amTrack] });
    if (i === '501') return json({ results: [{ ...amAlbum, collectionId: 501, collectionName: 'Raat Bhar - Single', trackCount: 1 }, { ...amTrack, trackId: 112, trackName: 'Raat Bhar', collectionId: 501, collectionName: 'Raat Bhar - Single', trackNumber: 1, trackCount: 1 }] });
    if (i === '900') return json({ results: e === 'album' ? [amArtist, amAlbum, { ...amAlbum, collectionId: 501, collectionName: 'Raat Bhar - Single', trackCount: 1 }] : [amArtist, amTrack] });
    return json({ results: i.split(',').includes('111') ? [amTrack] : [] });
  }
  if (noPremium && (u.pathname.startsWith('/v1/') || u.pathname === '/api/token')) { res.writeHead(403, { 'content-type': 'application/json' }); return res.end('{"error":{"status":403,"message":"Active premium subscription required for the owner of the app."}}'); }
  if (u.pathname === '/api/token') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ access_token: 'tok', expires_in: 3600 })); }
  const al = { id: id(9), name: 'Test Album', album_type: 'album', release_date: '2022-07-17', total_tracks: 3, images: [{ url: `http://127.0.0.1:${FAKE}/img.jpg`, width: 640 }], artists: [{ name: 'Various' }] };
  if (u.pathname === '/v1/search') {
    searches.push(Object.fromEntries(u.searchParams));
    const types = u.searchParams.get('type').split(','), off = +u.searchParams.get('offset');
    const o = {};
    if (types.includes('track')) o.tracks = { items: off ? [apiTracks[1]] : apiTracks, next: off ? null : 'more' };
    if (types.includes('album')) o.albums = { items: [al], next: null };
    if (types.includes('playlist')) o.playlists = { items: [null, { id: id(8), name: 'My Mix', owner: { display_name: 'me' }, images: [], tracks: { total: 2 } }], next: null };
    if (types.includes('artist')) o.artists = { items: [{ id: id(7), name: 'Arijit Singh', images: [], genres: ['filmi'] }], next: null };
    return json(o);
  }
  if (u.pathname === `/v1/artists/${id(7)}`) return json({ id: id(7), name: 'Arijit Singh', images: [], genres: ['filmi'] });
  if (u.pathname === `/v1/artists/${id(7)}/top-tracks`) return json({ tracks: [apiTracks[1]] });
  if (u.pathname === `/v1/artists/${id(7)}/albums`) return json({ items: [al, { ...al, id: id(6), name: 'One Single', album_type: 'single' }] });
  if (u.pathname === '/v1/tracks') return json({ tracks: u.searchParams.get('ids').split(',').map(x => apiTracks.find(t => t.id === x) || null) });
  if (u.pathname.startsWith('/v1/playlists/')) {
    assert.equal(req.headers.authorization, 'Bearer tok');
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ name: 'My Mix', owner: { display_name: 'me' }, images: [], tracks: { next: null, items: apiTracks.map(t => ({ track: t })) } }));
  }
  if (u.pathname === '/api/get') {
    lyricCalls++;
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ syncedLyrics: '[00:01.00] la la', plainLyrics: 'la la' }));
  }
  res.writeHead(404); res.end();
});

const base = `http://127.0.0.1:${PORT}`;
let jar = '';
async function call(p, method = 'GET', body) {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', cookie: jar }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) jar = sc.split(';')[0];
  const j = await r.json(); if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status }); return j;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitJob(jid, ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const j = await call('/api/jobs/' + jid); if (!j.tracks.some(t => ['queued', 'searching', 'downloading', 'converting'].includes(t.status))) return j; await sleep(300); }
  throw new Error('job did not finish');
}
const probe = f => parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', f]).toString());
const tags = f => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags:stream=codec_type,codec_name', '-of', 'json', f]).toString());

let srv;
(async () => {
  await new Promise(r => fake.listen(FAKE, r));
  srv = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT, CONFIG_DIR: path.join(T, 'config'), MUSIC_DIR: path.join(T, 'music'), NO_AUTO_UPDATE: '1',
      YTDLP_PATH: path.join(__dirname, 'fake-ytdlp.py'), FAKE_YT_DB: path.join(T, 'yt.json'),
      SPOTIFY_EMBED_BASE: `http://127.0.0.1:${FAKE}`, SPOTIFY_API_BASE: `http://127.0.0.1:${FAKE}/v1`, SPOTIFY_ACCOUNTS_BASE: `http://127.0.0.1:${FAKE}`, LRCLIB_BASE: `http://127.0.0.1:${FAKE}`, ITUNES_BASE: `http://127.0.0.1:${FAKE}` },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  for (let i = 0; i < 50; i++) { try { await call('/api/me'); break; } catch { await sleep(100); } }
  let ok = 0; const pass = m => { ok++; console.log('  ✓ ' + m); };

  const link = `https://open.spotify.com/album/${id(9)}?si=abc`;
  const col = await call('/api/resolve', 'POST', { link });
  assert.equal(col.tracks.length, 3); assert.equal(col.source, 'embed'); assert.equal(col.tracks[1].album, 'Test Album');
  pass('reads an album from the Spotify page without keys');

  let job = await waitJob((await call('/api/jobs', 'POST', { link })).id);
  const [a, b, c] = job.tracks;
  assert.equal(a.status, 'done', a.error); assert.equal(a.ytId, 'musicTSH001');
  pass('takes the YouTube Music studio track, not the longer video with dialogue');
  assert.equal(b.status, 'done', b.error); assert.equal(b.ytId, 'goodKES0001'); assert.equal(b.gotSeconds, 269);
  pass('measures the download, throws away a file 28s short, and uses the next exact match');
  assert.ok(!b.candidates.find(x => x.id === 'shortKES001').exact && !b.candidates.find(x => x.id === 'dialogKES01').exact);
  pass('marks the short and dialogue versions as not exact');
  assert.equal(c.status, 'failed'); assert.ok(c.noExact && /No exact match/.test(c.error)); assert.equal(c.candidates.length, 2);
  assert.ok(!fs.existsSync(path.join(T, 'music', 'Various', 'Test Album', '03 - Missing Song.mp3')));
  pass('saves nothing when no YouTube version has the right length, and lists the results to pick from');

  const f1 = path.join(T, 'music', b.path);
  assert.equal(b.path, 'Various/Test Album/02 - Kesariya (From _Brahmastra_).mp3');
  assert.ok(Math.abs(probe(f1) - 269) < 1.5);
  const tg = tags(f1); const ft = tg.format.tags;
  assert.equal(ft.title, 'Kesariya (From "Brahmastra")'); assert.equal(ft.artist, 'Arijit Singh'); assert.equal(ft.album, 'Test Album'); assert.equal(ft.album_artist, 'Various'); assert.equal(ft.track, '2/3'); assert.equal(ft.date, '2022');
  assert.ok(tg.streams.some(s => s.codec_type === 'video' && s.codec_name === 'mjpeg'));
  assert.ok(fs.existsSync(f1.replace('.mp3', '.lrc'))); assert.ok(fs.existsSync(path.join(path.dirname(f1), 'cover.jpg')));
  pass('MP3 has title, artist, album, track number, year, cover art, plus .lrc lyrics and folder cover.jpg');

  await call(`/api/jobs/${job.id}/replace/2`, 'POST', { video: 'https://youtu.be/manualPick1' });
  job = await waitJob(job.id);
  assert.equal(job.tracks[2].status, 'done', job.tracks[2].error); assert.ok(job.tracks[2].manual);
  pass('downloads a YouTube link you paste for a song with no exact match');

  // Range request for the player
  const r = await fetch(base + '/files/' + encodeURI(b.path), { headers: { range: 'bytes=0-99' } });
  assert.equal(r.status, 206); assert.equal((await r.arrayBuffer()).byteLength, 100);
  assert.equal((await fetch(base + '/files/..%2F..%2Fetc%2Fpasswd')).status, 404);
  pass('plays files in the browser and blocks paths outside the music folder');

  // Search without Spotify keys: Apple Music catalogue
  let am = await call('/api/search?q=' + encodeURIComponent('tum se hi') + '&type=track,artist,album,playlist&limit=6');
  assert.equal(am.source, 'apple'); assert.equal(itunes[0].country, 'IN'); assert.ok(!am.playlists);
  const amt = am.tracks.items[0];
  assert.equal(amt.spotifyId, 'am111'); assert.equal(amt.album, 'Jab We Met'); assert.equal(amt.trackNo, 3); assert.equal(amt.year, '2007'); assert.ok(amt.cover.endsWith('/600x600bb.jpg'));
  assert.equal(am.albums.items[0].link, 'am:album:500'); assert.equal(am.artists.items[0].id, 'am900');
  pass('without Spotify keys, search uses the free Apple Music catalogue (India store)');
  const amAlb = await call('/api/resolve', 'POST', { link: 'am:album:500' });
  assert.equal(amAlb.tracks[0].title, 'Tum Se Hi');
  const amArt = await call('/api/artist/am900');
  assert.equal(amArt.tracks.length, 1); assert.equal(amArt.albums.length, 1); assert.equal(amArt.singles[0].name, 'Raat Bhar');
  pass('Apple Music albums and artist pages open (top songs, albums, singles)');
  job = await waitJob((await call('/api/jobs', 'POST', { songIds: ['am111'], name: 'Picked songs' })).id);
  assert.equal(job.tracks[0].status, 'done', job.tracks[0].error); assert.equal(job.tracks[0].ytId, 'musicTSH001');
  const amFile = path.join(T, 'music', 'Mohit Chauhan', 'Jab We Met', '03 - Tum Se Hi.mp3');
  assert.ok(fs.existsSync(amFile)); assert.equal(tags(amFile).format.tags.comment, 'https://music.apple.com/in/song/111');
  pass('songs picked from Apple Music results download with the same exact YouTube matching');

  // With Spotify keys: a playlist via the Web API. Both songs already exist.
  await call('/api/settings', 'PUT', { spotifyClientId: 'id', spotifyClientSecret: 'secret' });
  const pl = `https://open.spotify.com/playlist/${id(8)}`;
  const pcol = await call('/api/resolve', 'POST', { link: pl });
  assert.equal(pcol.source, 'api'); assert.ok(pcol.tracks.every(t => t.have));
  job = await waitJob((await call('/api/jobs', 'POST', { link: pl })).id);
  assert.ok(job.tracks.every(t => t.status === 'exists'));
  const m3u = fs.readFileSync(path.join(T, 'music', 'Playlists', 'My Mix.m3u8'), 'utf8');
  assert.ok(m3u.includes('../Various/Test Album/01 - Tum Se Hi.mp3') && m3u.includes('#EXTINF:268,Arijit Singh'));
  pass('with Spotify keys reads a playlist, skips songs it already has and writes My Mix.m3u8');

  // Search
  let sr = await call('/api/search?q=' + encodeURIComponent('kesariya arijit') + '&type=track,artist,album,playlist&limit=6');
  assert.equal(searches[0].q, 'kesariya arijit'); assert.equal(searches[0].market, 'IN');
  assert.equal(sr.tracks.items.length, 2); assert.ok(sr.tracks.items[1].have); assert.equal(sr.tracks.items[1].album, 'Test Album');
  assert.equal(sr.albums.items[0].link, `https://open.spotify.com/album/${id(9)}`); assert.equal(sr.playlists.items.length, 1); assert.equal(sr.artists.items[0].name, 'Arijit Singh');
  pass('searches Spotify for songs, albums, playlists and artists, and marks songs already in the library');
  sr = await call('/api/search?q=x&type=track&offset=10&limit=10');
  assert.equal(searches[1].offset, '10'); assert.equal(sr.tracks.more, false);
  pass('"Load more" asks Spotify for the next page');
  const art = await call(`/api/artist/${id(7)}`);
  assert.equal(art.tracks[0].title, 'Kesariya (From "Brahmastra")'); assert.equal(art.albums.length, 1); assert.equal(art.singles.length, 1);
  pass('artist page has top songs, albums and singles');
  // Download picked songs: delete one first so it really downloads.
  await call(`/api/library/${id(1)}`, 'DELETE');
  job = await waitJob((await call('/api/jobs', 'POST', { songIds: [id(1), id(2)], name: 'Search: test' })).id);
  assert.equal(job.name, 'Search: test'); assert.equal(job.tracks[0].status, 'done', job.tracks[0].error); assert.equal(job.tracks[0].ytId, 'musicTSH001'); assert.equal(job.tracks[1].status, 'exists');
  assert.ok(fs.existsSync(path.join(T, 'music', 'Various', 'Test Album', '01 - Tum Se Hi.mp3')));
  pass('downloads songs picked from search results with the same exact matching');

  // Keys entered but Spotify refuses (no Premium): links fall back to player pages, search to Apple Music.
  noPremium = true;
  const fb = await call('/api/resolve', 'POST', { link: `https://open.spotify.com/album/${id(9)}` });
  assert.equal(fb.source, 'embed'); assert.equal(fb.tracks.length, 3);
  am = await call('/api/search?q=x&type=track');
  assert.equal(am.source, 'apple');
  pass('with keys but no Premium, Spotify links and search still work');
  noPremium = false;

  // Password
  await call('/api/settings', 'PUT', { newPassword: 'pw123' });
  jar = '';
  await assert.rejects(call('/api/jobs'), e => e.status === 401);
  await assert.rejects(call('/api/login', 'POST', { password: 'nope' }), e => e.status === 401);
  await call('/api/login', 'POST', { password: 'pw123' });
  await call('/api/jobs');
  const s = await call('/api/settings'); assert.equal(s.spotifyClientSecret, '••••••••'); assert.ok(!('passwordHash' in s));
  pass('password login works and secrets are never sent to the browser');

  console.log(`\n${ok} checks passed`);
  if (process.env.KEEP) { console.log('KEEP ' + base); return; }
  srv.kill(); fake.close();
  await new Promise(r => srv.once('exit', r));
  fs.rmSync(T, { recursive: true, force: true });
})().catch(e => { console.error('FAILED:', e); srv?.kill(); fake.close(); process.exit(1); });
