// Keeps settings, the download queue, watched playlists and the list of
// downloaded songs in one JSON file in the config folder.
const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  format: 'mp3',            // mp3 | m4a | opus
  bitrate: 320,             // for mp3
  folderTemplate: '{albumartist}/{album}/{track} - {title}',
  concurrency: 2,
  strictMatch: true,        // only save a song whose YouTube length matches Spotify
  tolerance: 3,             // allowed length difference, seconds
  preferYtMusic: true,      // search YouTube Music songs (studio tracks) first
  lyrics: true,             // save synced lyrics (.lrc) from lrclib.net
  playlistFiles: true,      // write .m3u8 playlist files
  watchHours: 6,
  spotifyClientId: '',
  spotifyClientSecret: '',
  market: 'IN',
  autoUpdateYtdlp: true,
  passwordHash: '',
};

class Store {
  constructor(dir) {
    this.file = path.join(dir, 'data.json');
    let d = {};
    try { d = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* first run */ }
    this.data = {
      settings: { ...DEFAULTS, ...(d.settings || {}) },
      jobs: d.jobs || [],
      watches: d.watches || [],
      library: d.library || {},
      sessions: d.sessions || {},
    };
    // Anything that was mid-download when the app stopped goes back in the queue.
    for (const j of this.data.jobs) for (const t of j.tracks) {
      if (['searching', 'downloading', 'converting'].includes(t.status)) { t.status = 'queued'; t.progress = 0; }
    }
    this.timer = null;
  }
  get settings() { return this.data.settings; }
  save(now = false) {
    clearTimeout(this.timer);
    const write = () => {
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data));
      fs.renameSync(tmp, this.file);
    };
    if (now) write(); else this.timer = setTimeout(write, 500);
  }
}

module.exports = { Store, DEFAULTS };
