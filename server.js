'use strict';
// KaraYT: a small local server. It keeps the songbook and queue, and talks to YouTube.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const sea = require('node:sea');

const API = process.env.YT_API || 'https://www.googleapis.com/youtube/v3';
const OEMBED = process.env.YT_OEMBED || 'https://www.youtube.com/oembed';
const VERSION = '12';
const FIRST_CODE = 10001;
const DAY = 86400000;

// ---------- files ----------
function dataDir() {
  if (process.env.VIDEOKE_DATA) return process.env.VIDEOKE_DATA;
  const beside = sea.isSea() ? path.dirname(process.execPath) : __dirname;
  try {
    const t = path.join(beside, '.write-test');
    fs.writeFileSync(t, ''); fs.unlinkSync(t);
    return beside;
  } catch {
    const d = path.join(process.env.LOCALAPPDATA || os.homedir(), 'Videoke');
    fs.mkdirSync(d, { recursive: true });
    return d;
  }
}
const DIR = dataDir();
const BOOK = path.join(DIR, 'songbook.json');
const SETTINGS = path.join(DIR, 'settings.json');
const SESSION = path.join(DIR, 'session.json');
const CACHE = path.join(DIR, 'search-cache.json');

function load(file, fallback) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
  try { return { ...fallback, ...JSON.parse(text.replace(/^\uFEFF/, '')) }; }
  catch {
    // Never overwrite a file we could not read: keep a copy first.
    const copy = file.replace(/\.json$/, `-damaged-${Date.now()}.json`);
    fs.copyFileSync(file, copy);
    console.log(`  ${path.basename(file)} could not be read. A copy was kept as ${path.basename(copy)}.`);
    return fallback;
  }
}
function save(file, obj) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(obj, null, 1));
  fs.renameSync(file + '.tmp', file);
}
const book = load(BOOK, { nextCode: FIRST_CODE, channels: [], songs: [] });
const settings = load(SETTINGS, { youtubeKey: '' });
settings.options = { countdown: true, score: true, sounds: true, soundVolume: 70, ...settings.options };
const cache = load(CACHE, {});
const byCode = new Map(book.songs.map(s => [s.code, s]));
const byVideo = new Map(book.songs.map(s => [s.videoId, s]));
for (const s of book.songs) if (s.code >= book.nextCode) book.nextCode = s.code + 1;

// ---------- titles ----------
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = s => s.replace(/&(#\d+|#x[\da-f]+|\w+);/gi, (m, e) =>
  e[0] === '#' ? String.fromCodePoint(/^#x/i.test(e) ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e.toLowerCase()] ?? m);
const NOISE = /karaoke|videoke|instrumental|minus\s*one|lyrics?|with(out)?\s+vocals?|\bHD\b|\b4K\b|\bHQ\b/i;
function clean(raw) {
  let t = raw.replace(/[([{【][^)\]}】]*[)\]}】]/g, m => NOISE.test(m) ? ' ' : m);
  t = t.split(/\s*[|•]\s*/).filter((p, i, a) => a.length === 1 || !/^\W*((karaoke|videoke|instrumental|version|lyrics?|HD|4K|HQ|with|minus|one|video|official)\W*)+$/i.test(p)).join(' - ');
  t = t.replace(/\b(karaoke|videoke)\s*(version|video|hd)?\b/gi, ' ')
    .replace(/\b(minus\s*one|with lyrics|HD|HQ|4K)\b/g, ' ')
    .replace(/\s+/g, ' ').replace(/(\s*[-–—:|~]\s*)+$/, '').replace(/^(\s*[-–—:|~]\s*)+/, '')
    .replace(/\s[-–—]\s(?:[-–—]\s)+/g, ' - ').trim();
  return t || raw.trim();
}
const norm = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// ---------- YouTube ----------
class Oops extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
async function yt(resource, params) {
  if (!settings.youtubeKey) throw new Oops('Add your YouTube key in Settings first.');
  let r, j;
  try {
    r = await fetch(`${API}/${resource}?${new URLSearchParams(params)}`,
      { headers: { 'X-goog-api-key': settings.youtubeKey }, signal: AbortSignal.timeout(20000) });
    j = await r.json();
  } catch { throw new Oops('Could not reach YouTube. Check your internet connection.', 502); }
  if (r.ok) return j;
  const reason = j.error?.errors?.[0]?.reason || j.error?.status || '';
  const detail = JSON.stringify(j.error?.details || '') + (j.error?.message || '');
  if (/quota|rateLimit|RESOURCE_EXHAUSTED/i.test(reason)) throw new Oops(resource === 'search'
    ? "Today's YouTube searches are used up. You can still use the songbook, or paste a YouTube link." : "Today's YouTube limit is used up. Try again tomorrow.", 429);
  if (/API_KEY_INVALID|API key not valid/i.test(detail + reason)) throw new Oops('YouTube did not accept the key. Check it in Settings.');
  if (/accessNotConfigured|SERVICE_DISABLED/i.test(detail + reason)) throw new Oops('Turn on "YouTube Data API v3" for your key in Google Cloud, then try again.');
  if (r.status === 404) throw new Oops('YouTube could not find that channel or playlist.', 404);
  throw new Oops('YouTube said: ' + (j.error?.message || r.status).toString().replace(/<[^>]+>/g, ''), 502);
}
const ID = /^[\w-]{11}$/;
function videoIdFrom(text) {
  try {
    const u = new URL(/^https?:/i.test(text) ? text : 'https://' + text);
    const h = u.hostname.replace(/^(www|m|music)\./, '');
    let id;
    if (h === 'youtu.be') id = u.pathname.slice(1).split('/')[0];
    else if (h === 'youtube.com') id = u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/)?.[1];
    return ID.test(id || '') ? id : null;
  } catch { return null; }
}
async function findSource(text) {
  text = text.trim();
  const list = text.match(/[?&]list=([\w-]+)/)?.[1];
  if (list) {
    const p = (await yt('playlists', { part: 'snippet,contentDetails', id: list })).items?.[0];
    if (!p) throw new Oops('YouTube could not find that playlist. It may be private.', 404);
    return { playlist: list, name: p.snippet.title, picture: p.snippet.thumbnails?.default?.url, videos: p.contentDetails?.itemCount };
  }
  const q = { part: 'snippet,contentDetails,statistics' };
  const uc = text.match(/(?:^|\/channel\/)(UC[\w-]{22})/)?.[1];
  const user = text.match(/\/user\/([^/?#]+)/)?.[1];
  const handle = text.match(/(?:^|\/)@([^/?#\s]+)/)?.[1];
  if (uc) q.id = uc;
  else if (handle) q.forHandle = '@' + decodeURIComponent(handle);
  else if (user) q.forUsername = user;
  else throw new Oops('Paste a channel link that has an @name in it, like youtube.com/@channelname, or a playlist link.');
  const c = (await yt('channels', q)).items?.[0];
  if (!c) throw new Oops('YouTube could not find that channel. Check the link.', 404);
  return { playlist: c.contentDetails.relatedPlaylists.uploads, name: c.snippet.title, picture: c.snippet.thumbnails?.default?.url, videos: +c.statistics?.videoCount || undefined };
}
async function listPlaylist(id, onCount) {
  const ids = [];
  let pageToken;
  do {
    const p = { part: 'contentDetails', playlistId: id, maxResults: 50 };
    if (pageToken) p.pageToken = pageToken;
    const j = await yt('playlistItems', p);
    for (const i of j.items || []) if (ID.test(i.contentDetails?.videoId || '')) ids.push(i.contentDetails.videoId);
    pageToken = j.nextPageToken;
    onCount(ids.length);
  } while (pageToken);
  return [...new Set(ids)];
}
const seconds = d => { const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(d || ''); return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) : 0; };
// YouTube does not label Shorts, so use what it does tell us: shape, length and the #shorts tag.
function isShort(v) {
  const s = seconds(v.contentDetails?.duration), w = +v.player?.embedWidth, h = +v.player?.embedHeight;
  return s <= 185 && ((w > 0 && h >= w) || /#shorts?\b/i.test(v.snippet.title));
}
// Most channels also have a hidden playlist holding only their Shorts.
async function listShorts(playlist) {
  if (!/^UU(?!SH|LF)/.test(playlist)) return new Set();
  try { return new Set(await listPlaylist('UUSH' + playlist.slice(2), () => {})); }
  catch (e) { if (e.status === 404) return new Set(); throw e; }
}
async function details(ids, onCount) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const j = await yt('videos', { part: 'snippet,status,contentDetails,player', maxHeight: 720, id: ids.slice(i, i + 50).join(','), maxResults: 50 });
    for (const v of j.items || []) {
      const s = seconds(v.contentDetails?.duration);
      out.set(v.id, { title: v.snippet.title, channel: v.snippet.channelTitle, ok: v.status?.embeddable !== false, songLength: s >= 60 && s <= 900, short: isShort(v) });
    }
    onCount?.(Math.min(i + 50, ids.length));
  }
  return out;
}
function addSong({ videoId, title, channel, src = 'manual' }) {
  const have = byVideo.get(videoId);
  if (have) return have;
  const s = { code: book.nextCode++, title: clean(title), channel, videoId, src, added: new Date().toISOString().slice(0, 10) };
  book.songs.push(s); byCode.set(s.code, s); byVideo.set(videoId, s);
  return s;
}

// ---------- import and update ----------
let job = { busy: false, text: '', error: false };
const tell = (text, busy = true, error = false) => { job = { busy, text, error }; broadcast(); };
function startJob(fn) {
  if (job.busy) throw new Oops('An import is already running.', 409);
  tell('Asking YouTube…');
  fn().then(t => tell(t, false), e => { if (!(e instanceof Oops)) console.error(e); tell(e instanceof Oops ? e.message : 'Something went wrong. Try again.', false, true); });
}
const KARAOKE = /karaoke|videoke|karaoké|minus[\s-]*one|instrumental|sing[\s-]*along|カラオケ|노래방|伴奏/i;
async function importSource(src) {
  const all = await listPlaylist(src.playlist, n => tell(`${src.name}: found ${n} videos…`));
  const hidden = new Set(book.hidden);
  const ids = all.filter(i => !byVideo.has(i) && !hidden.has(i));
  const shorts = await listShorts(src.playlist);
  const info = await details(ids, n => tell(`${src.name}: checking ${n} of ${ids.length}…`));
  let added = 0;
  const skip = { shorts: 0, other: 0, blocked: 0, length: 0, gone: 0 };
  for (const id of ids.reverse()) { // oldest first, so new uploads always get the highest codes
    const v = info.get(id);
    if (!v) skip.gone++;
    else if (v.short || shorts.has(id)) skip.shorts++;
    else if (!src.all && !KARAOKE.test(v.title)) skip.other++;
    else if (!v.ok) skip.blocked++;
    else if (!v.songLength) skip.length++;
    else { addSong({ videoId: id, ...v, src: src.playlist }); added++; }
  }
  const known = book.channels.find(c => c.playlist === src.playlist);
  if (known) { known.name = src.name; known.all = !!src.all; known.updated = new Date().toISOString(); }
  else book.channels.push({ playlist: src.playlist, name: src.name, all: !!src.all, updated: new Date().toISOString() });
  save(BOOK, book);
  return { added, skip, shorts, found: all.length, had: all.length - ids.length };
}
// Songs saved by version 1 have no src, so those are matched by channel name.
const fromChannel = c => s => s.src ? s.src === c.playlist : s.channel === c.name;
function removeChannel(id) {
  if (job.busy) throw new Oops('Wait for the import to finish first.', 409);
  const c = book.channels.find(x => x.playlist === id);
  if (!c) throw new Oops('That channel is not in your songbook.', 404);
  const gone = new Set(book.songs.filter(fromChannel(c)));
  for (const s of gone) { byCode.delete(s.code); byVideo.delete(s.videoId); }
  book.songs = book.songs.filter(s => !gone.has(s)); // nextCode stays, so old codes are never reused
  book.channels = book.channels.filter(x => x !== c);
  queue = queue.filter(i => byCode.has(i.code));
  save(BOOK, book); changed();
  tell(`${c.name}: removed ${plural(gone.size, 'song')}.`, false);
  return {};
}
const plural = (n, w) => `${n.toLocaleString('en')} ${w}${n === 1 ? '' : 's'}`;
async function doImport(link, all) {
  const src = { ...await findSource(link), all };
  const r = await importSource(src);
  const why = [[r.had, 'already added or deleted by you'], [r.skip.shorts, r.skip.shorts === 1 ? 'Short' : 'Shorts'], [r.skip.other, 'without "karaoke" in the title'], [r.skip.blocked, 'blocked from playing in other apps'],
    [r.skip.length, 'shorter than 1 minute or longer than 15'], [r.skip.gone, 'private or deleted']].filter(x => x[0]).map(x => `${x[0].toLocaleString('en')} ${x[1]}`);
  return `${src.name}: found ${plural(r.found, 'video')}, added ${plural(r.added, 'song')}.` + (why.length ? ` Not added: ${why.join(', ')}.` : '');
}
async function doUpdate() {
  let added = 0; const failed = [], shorts = new Set();
  const old = book.songs.map(s => s.videoId);
  for (const c of book.channels) {
    try { const r = await importSource({ playlist: c.playlist, name: c.name, all: c.all }); added += r.added; for (const i of r.shorts) shorts.add(i); }
    catch (e) { if (e.status === 404) failed.push(c.name); else throw e; }
  }
  const info = await details(old, n => tell(`Rechecking old songs: ${n} of ${old.length}…`));
  let gone = 0, cut = 0;
  for (const id of old) {
    const s = byVideo.get(id), v = info.get(id);
    if (!s) continue; // deleted while we were checking
    if (s.src !== 'manual' && (v?.short || shorts.has(id))) { byCode.delete(s.code); byVideo.delete(id); cut++; continue; }
    if (!v || !v.ok) { s.bad = 'gone'; gone++; }
    else { if (s.bad === 'gone') delete s.bad; if (!s.edited) s.title = clean(v.title); s.channel = v.channel; }
  }
  if (cut) { book.songs = book.songs.filter(s => byCode.has(s.code)); queue = queue.filter(i => byCode.has(i.code)); changed(); }
  save(BOOK, book);
  return `Added ${plural(added, 'new song')}. ${cut ? `Removed ${plural(cut, 'Short')}. ` : ''}${gone ? plural(gone, 'song') + ' no longer available.' : 'All old songs still work.'}` + (failed.length ? ` Not found: ${failed.join(', ')}.` : '');
}

// ---------- sharing ----------
// The shared file has songs and channels only: no key, favorites or history.
function exportBook() {
  return { videokeSongbook: 1, made: new Date().toISOString(), channels: book.channels,
    songs: book.songs.filter(s => !s.bad).map(({ code, title, channel, videoId, src, added, edited }) => ({ code, title, channel, videoId, src, added, edited })) };
}
function importBook(file) {
  if (job.busy) throw new Oops('Wait for the channel import to finish first.', 409);
  if (!Array.isArray(file.songs)) throw new Oops('That is not a KaraYT songbook file.');
  const text = (v, max) => typeof v === 'string' ? v.trim().slice(0, max) : '';
  const list = v => typeof v === 'string' && /^[\w-]{2,64}$/.test(v) ? v : undefined;
  const hidden = new Set(book.hidden), fresh = new Map();
  let had = 0;
  for (const s of file.songs) {
    if (!s || typeof s !== 'object' || !ID.test(s.videoId) || !text(s.title, 200)) continue;
    if (byVideo.has(s.videoId) || hidden.has(s.videoId)) { had++; continue; }
    fresh.set(s.videoId, { code: Number.isInteger(s.code) && s.code >= FIRST_CODE && s.code <= 9999999 ? s.code : 0, title: text(s.title, 200), channel: text(s.channel, 100), videoId: s.videoId,
      src: list(s.src), added: new Date().toISOString().slice(0, 10), edited: s.edited === true || undefined });
  }
  if (!had && !fresh.size) throw new Oops('There are no songs in that file.');
  if (book.songs.length) fs.copyFileSync(BOOK, path.join(DIR, 'songbook-backup.json'));
  // Keep the codes from the file. Only songs whose code is already taken get a new one.
  const moved = [];
  const add = s => { book.songs.push(s); byCode.set(s.code, s); byVideo.set(s.videoId, s); if (s.code >= book.nextCode) book.nextCode = s.code + 1; };
  for (const s of fresh.values()) if (s.code && !byCode.has(s.code)) add(s); else moved.push(s);
  for (const s of moved) { s.code = book.nextCode; add(s); }
  for (const c of Array.isArray(file.channels) ? file.channels : []) {
    const id = list(c?.playlist);
    if (id && !book.channels.some(x => x.playlist === id)) book.channels.push({ playlist: id, name: text(c.name, 100) || 'Channel', all: c.all === true, updated: Number.isNaN(Date.parse(c.updated)) ? new Date().toISOString() : new Date(c.updated).toISOString() });
  }
  save(BOOK, book);
  tell(`Songbook file: added ${plural(fresh.size, 'song')}.` + (had ? ` ${had.toLocaleString('en')} skipped because you already have or deleted them.` : '') + (moved.length ? ` ${plural(moved.length, 'song')} got a new code because the old one was taken.` : ''), false);
  return { message: `Added ${plural(fresh.size, 'song')}` };
}

// ---------- queue ----------
let current = null, queue = [], qid = 0, paused = false, counted = 0;
let volume = 100, scoring = 0;
const clients = new Set();
{ // pick up where we left off if the app was closed by accident
  const old = load(SESSION, { at: 0, volume: 100, queue: [] });
  volume = old.volume;
  if (Date.now() - old.at < 3 * 3600000) queue = old.queue.filter(i => byCode.has(i.code)).map(i => ({ ...i, qid: ++qid }));
  current = queue.shift() || null;
}
const lan = () => {
  const all = Object.values(os.networkInterfaces()).flat().filter(n => n.family === 'IPv4' && !n.internal).map(n => n.address);
  return all.find(a => a.startsWith('192.168.')) || all.find(a => a.startsWith('10.')) || all[0] || null;
};
const state = () => ({ current, queue, paused, volume, job, options: settings.options, count: book.songs.length, hasKey: !!settings.youtubeKey, version: VERSION,
  channels: book.channels.map(c => ({ id: c.playlist, name: c.name, updated: c.updated, songs: book.songs.filter(fromChannel(c)).length })),
  phone: lan() ? `http://${lan()}:${port}` : null });
const send = (ev, data) => { for (const c of clients) c.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); };
const broadcast = () => send('state', state());
function changed() {
  save(SESSION, { at: Date.now(), volume, queue: [...(current ? [current] : []), ...queue] });
  broadcast();
}
function reserve(song, singer, first) {
  const item = { qid: ++qid, code: song.code, title: song.title, videoId: song.videoId, singer: str(singer, 30).trim() };
  if (!current) { current = item; paused = false; } else if (first) queue.unshift(item); else queue.push(item);
  changed();
  const place = queue.indexOf(item) + 1;
  return { message: !place ? `Now playing ${song.title}` : place === 1 ? `${song.title} is next` : `Reserved ${song.title}, number ${place} in line` };
}
function next(id) {
  // Only the song that is really playing can be skipped, so two clicks at once skip one song.
  if (current && current.qid === id) { current = queue.shift() || null; paused = false; changed(); }
  return {};
}

// ---------- routes ----------
const str = (v, max = 500) => typeof v === 'string' ? v.slice(0, max) : '';
const view = s => ({ code: s.code, title: s.title, channel: s.channel, bad: !!s.bad, fav: !!s.fav, plays: s.plays || 0 });
const songOr404 = c => { const s = byCode.get(Number(c)); if (!s) throw new Oops(`There is no song ${str(String(c), 10)}.`, 404); return s; };
const GET = {
  '/api/find': q => {
    const words = norm(q.get('q') || '').split(' ').filter(Boolean), t = words.join(' ');
    const show = q.get('show'), ch = q.get('channel');
    const c = book.channels.find(x => x.playlist === ch), mine = c && fromChannel(c);
    const from = Math.max(0, Number(q.get('from')) || 0);
    const hits = book.songs.filter(s => {
      if (show === 'fav' && !s.fav) return false;
      if (show === 'sung' && !s.last) return false;
      if (mine && !mine(s)) return false;
      const hay = norm(s.title) + ' ' + s.code + ' ' + norm(s.channel || '');
      return words.every(w => hay.includes(w));
    });
    const rank = s => String(s.code) === t ? 0 : norm(s.title).startsWith(t) ? 1 : norm(s.title).includes(t) ? 2 : 3;
    const abc = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
    if (show === 'sung' && !t) hits.sort((a, b) => b.last - a.last);
    else if (show === 'new' && !t) hits.sort((a, b) => b.code - a.code);
    else hits.sort((a, b) => !!a.bad - !!b.bad || rank(a) - rank(b) || abc.compare(a.title, b.title));
    return { total: hits.length, songs: hits.slice(from, from + 60).map(view) };
  },
  '/api/code': q => { const s = byCode.get(+q.get('c')); return { song: s ? view(s) : null }; },
  '/api/youtube': async q => {
    const text = str(q.get('q'), 100).trim();
    if (!text) throw new Oops('Type a song first.');
    const k = norm(text), hit = Object.hasOwn(cache, k) && cache[k];
    if (hit && Date.now() - hit.at < 28 * DAY) return { videos: hit.videos };
    const j = await yt('search', { part: 'snippet', type: 'video', videoEmbeddable: 'true', maxResults: 25, q: /karaoke|videoke/i.test(text) ? text : text + ' karaoke' });
    let videos = (j.items || []).filter(i => ID.test(i.id?.videoId || '')).map(i => ({ videoId: i.id.videoId, title: decode(i.snippet.title), channel: decode(i.snippet.channelTitle) }));
    const info = await details(videos.map(v => v.videoId)).catch(() => new Map());
    videos = videos.filter(v => !info.get(v.videoId)?.short);
    for (const c in cache) if (Date.now() - cache[c].at > 28 * DAY) delete cache[c];
    cache[k] = { at: Date.now(), videos }; save(CACHE, cache);
    return { videos };
  },
};
const POST = {
  '/api/reserve': b => {
    const s = songOr404(b.code);
    if (s.bad && !b.retry) throw new Oops(`${s.title} could not be played before.`);
    return reserve(s, b.singer, b.first === true);
  },
  '/api/random': b => {
    const busy = new Set([current, ...queue].filter(Boolean).map(i => i.code));
    const ok = book.songs.filter(s => !s.bad && !busy.has(s.code));
    if (!ok.length) throw new Oops('There are no songs to pick from yet.');
    return reserve(ok[crypto.randomInt(ok.length)], b.singer);
  },
  '/api/reserve-video': b => {
    if (!ID.test(str(b.videoId)) || !str(b.title)) throw new Oops('That video could not be added.');
    const s = addSong({ videoId: b.videoId, title: str(b.title, 200), channel: str(b.channel, 100) });
    save(BOOK, book);
    return reserve(s, b.singer);
  },
  '/api/reserve-link': async b => {
    const id = videoIdFrom(str(b.link).trim());
    if (!id) throw new Oops('That does not look like a YouTube video link.');
    if (!byVideo.has(id)) {
      let r;
      try { r = await fetch(`${OEMBED}?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + id)}`, { signal: AbortSignal.timeout(15000) }); }
      catch { throw new Oops('Could not reach YouTube. Check your internet connection.', 502); }
      if (!r.ok) throw new Oops('YouTube does not allow that video to play in other apps, or it was removed.');
      const j = await r.json();
      addSong({ videoId: id, title: j.title, channel: j.author_name }); save(BOOK, book);
    }
    return reserve(byVideo.get(id), b.singer);
  },
  '/api/favorite': b => { const s = songOr404(b.code); if (b.on) s.fav = true; else delete s.fav; save(BOOK, book); return { message: b.on ? `${s.title} added to favorites` : `${s.title} removed from favorites` }; },
  // While the score is showing, Skip means "skip the score", not the next singer's song.
  '/api/next': b => { if (Date.now() < scoring) { send('control', { do: 'continue' }); return {}; } return next(b.qid); },
  '/api/remove': b => { queue = queue.filter(i => i.qid !== b.qid); changed(); return {}; },
  '/api/clear': () => { queue = []; changed(); return { message: 'Queue cleared' }; },
  '/api/move': b => {
    const i = queue.findIndex(x => x.qid === b.qid);
    if (i > 0) { const [x] = queue.splice(i, 1); queue.splice(b.to === 'top' ? 0 : i - 1, 0, x); changed(); }
    return {};
  },
  '/api/control': b => {
    if (b.do === 'volume') { const v = Math.round(Number(b.value)); if (v >= 0 && v <= 100) { volume = v; changed(); } }
    else if (b.do === 'pause' || b.do === 'restart') send('control', { do: b.do });
    return {};
  },
};
const LOCAL_POST = { // only from the PC itself
  '/api/finished': b => { next(b.qid); scoring = b.score === true ? Date.now() + 20000 : 0; return {}; },
  '/api/score-done': () => { scoring = 0; return {}; },
  '/api/played': b => {
    const s = current?.qid === b.qid && byVideo.get(current.videoId);
    if (s && counted !== b.qid) { counted = b.qid; delete s.bad; s.plays = (s.plays || 0) + 1; s.last = Date.now(); save(BOOK, book); }
    return {};
  },
  '/api/paused': b => { if (current?.qid === b.qid && paused !== !!b.paused) { paused = !!b.paused; broadcast(); } return {}; },
  '/api/failed': b => {
    if (current?.qid === b.qid) { const s = byVideo.get(current.videoId); if (s) { s.bad = 'play'; save(BOOK, book); } }
    return next(b.qid);
  },
  '/api/rename': b => {
    const s = songOr404(b.code), t = str(b.title, 200).trim();
    if (!t) throw new Oops('Type a title first.');
    s.title = t; s.edited = true; save(BOOK, book);
    for (const i of [current, ...queue]) if (i?.code === s.code) i.title = t;
    changed(); return { message: 'Title saved' };
  },
  '/api/delete-song': b => {
    const s = songOr404(b.code);
    byCode.delete(s.code); byVideo.delete(s.videoId); book.songs.splice(book.songs.indexOf(s), 1);
    // Remember it, so the next update does not bring it back.
    if (s.src !== 'manual') (book.hidden ??= []).push(s.videoId);
    queue = queue.filter(i => i.code !== s.code); save(BOOK, book); changed();
    return { message: `Deleted ${s.title}` };
  },
  '/api/option': b => { if (Object.hasOwn(settings.options, str(b.name))) {
    const v = Math.round(Number(b.value));
    if (b.name !== 'soundVolume') settings.options[b.name] = b.on === true; else if (v >= 0 && v <= 100) settings.options.soundVolume = v;
    save(SETTINGS, settings); broadcast(); } return {}; },
  '/api/key': b => { settings.youtubeKey = str(b.key, 200).trim(); save(SETTINGS, settings); broadcast(); return { message: settings.youtubeKey ? 'Key saved' : 'Key removed' }; },
  '/api/preview': async b => {
    const l = str(b.link).trim(); if (!l) throw new Oops('Paste a channel or playlist link first.');
    const s = await findSource(l);
    return { name: s.name, picture: s.picture, videos: s.videos, known: book.channels.some(c => c.playlist === s.playlist) };
  },
  '/api/import': b => { const l = str(b.link).trim(); if (!l) throw new Oops('Paste a channel link first.'); startJob(() => doImport(l, b.all === true)); return {}; },
  '/api/import-book': importBook,
  '/api/remove-channel': b => removeChannel(str(b.id)),
  '/api/update': () => { if (!book.channels.length) throw new Oops('Import a channel first.'); startJob(doUpdate); return {}; },
};

const file = n => sea.isSea() ? sea.getAsset(n, 'utf8') : fs.readFileSync(path.join(__dirname, n), 'utf8');
// Your own recordings go in a "sounds" folder next to the app. Otherwise the built-in sounds play.
const audio = n => fs.existsSync(path.join(DIR, 'sounds', n)) ? fs.readFileSync(path.join(DIR, 'sounds', n)) : sea.isSea() ? Buffer.from(sea.getRawAsset(n)) : fs.readFileSync(path.join(__dirname, 'snd', n));
const PAGE = () => file('index.html');
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
function printable() {
  const songs = book.songs.filter(s => !s.bad).sort((a, b) => a.title.localeCompare(b.title, 'en', { numeric: true }));
  let letter = '', rows = '';
  for (const s of songs) {
    const l = (norm(s.title)[0] || '#').toUpperCase(), g = /[A-Z]/.test(l) ? l : '#';
    if (g !== letter) { letter = g; rows += `<h2>${g}</h2>`; }
    rows += `<p><b>${s.code}</b><span>${esc(s.title)}</span></p>`;
  }
  return `<!doctype html><meta charset="utf-8"><title>Songbook</title><style>body{font:11pt/1.35 "Segoe UI",Arial,sans-serif;margin:12mm;color:#111}h1{font-size:20pt;margin:0}header{display:flex;justify-content:space-between;align-items:center;margin-bottom:6mm}main{columns:2;column-gap:10mm}h2{font-size:14pt;margin:4mm 0 1mm;border-bottom:1px solid #999;break-after:avoid}p{display:flex;gap:4mm;margin:0;padding:.6mm 0;break-inside:avoid}b{font-variant-numeric:tabular-nums}button{font:inherit;padding:8px 16px}@media print{button{display:none}body{margin:0}}</style><header><h1>Songbook</h1><button onclick="print()">Print</button></header><main>${rows || 'No songs yet.'}</main>`;
}
const isLocal = req => /^(::1|127\.|::ffff:127\.)/.test(req.socket.remoteAddress || '');
const HEAD = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'DENY' };
function body(req, max = 10000) {
  return new Promise((ok, no) => {
    let t = ''; req.setEncoding('utf8');
    req.on('data', d => { t += d; if (t.length > max) { no(new Oops('Too long.', 413)); req.destroy(); } });
    req.on('end', () => { try { const j = JSON.parse(t || '{}'); ok(j && typeof j === 'object' ? j : {}); } catch { no(new Oops('Bad request.')); } });
    req.on('error', no);
  });
}
const server = http.createServer(async (req, res) => {
  const json = (code, o) => { res.writeHead(code, { ...HEAD, 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(o)); };
  const html = t => { res.writeHead(200, { ...HEAD, 'Content-Type': 'text/html; charset=utf-8' }); res.end(t); };
  try {
    // Only answer to this PC's own addresses, so other websites cannot reach the app.
    if (!/^(localhost|\d+\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/.test(req.headers.host || '')) throw new Oops('Not found.', 404);
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (req.method === 'GET') {
      if (p === '/') return html(PAGE().replace('__ROLE__', isLocal(req) && !u.searchParams.has('remote') ? 'player' : 'remote'));
      if (p === '/api/export' && isLocal(req)) {
        res.writeHead(200, { ...HEAD, 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="karayt-songbook-${new Date().toISOString().slice(0, 10)}.json"` });
        return res.end(JSON.stringify(exportBook()));
      }
      if (p === '/snd/score.mp3' || p === '/snd/voice.mp3') {
        let sound; try { sound = audio(p.slice(5)); } catch { throw new Oops('Not found.', 404); }
        res.writeHead(200, { ...HEAD, 'Content-Type': 'audio/mpeg' }); return res.end(sound);
      }
      if (p === '/qr.js') { res.writeHead(200, { ...HEAD, 'Content-Type': 'text/javascript; charset=utf-8' }); return res.end(file('qr.js')); }
      if (p === '/songbook') return html(printable());
      if (p === '/api/hello') return json(200, { app: 'videoke' });
      if (p === '/api/events') {
        res.writeHead(200, { ...HEAD, 'Content-Type': 'text/event-stream' });
        res.write(`event: state\ndata: ${JSON.stringify(state())}\n\n`);
        clients.add(res); req.on('close', () => clients.delete(res));
        return;
      }
      if (Object.hasOwn(GET, p)) return json(200, await GET[p](u.searchParams));
    }
    if (req.method === 'POST') {
      if (!/^application\/json/.test(req.headers['content-type'] || '')) throw new Oops('Bad request.', 415);
      const local = Object.hasOwn(LOCAL_POST, p);
      if (local && !isLocal(req)) throw new Oops('Do this on the PC.', 403);
      if (local || Object.hasOwn(POST, p)) return json(200, await (local ? LOCAL_POST : POST)[p](await body(req, p === '/api/import-book' ? 4e7 : undefined)));
    }
    throw new Oops('Not found.', 404);
  } catch (e) {
    if (!(e instanceof Oops)) console.error(e);
    if (!res.headersSent) json(e.status || 500, { error: e instanceof Oops ? e.message : 'Something went wrong.' });
  }
});
setInterval(() => { for (const c of clients) c.write(': hi\n\n'); }, 25000).unref();

// ---------- start ----------
let port = +process.env.PORT || 3000;
const lastPort = port + 20;
function openBrowser() {
  const url = `http://localhost:${port}`;
  if (process.env.NO_OPEN) return;
  if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { windowsHide: true }).on('error', () => {});
  else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore' }).on('error', () => {});
}
server.on('error', async e => {
  if (e.code === 'EADDRINUSE' || e.code === 'EACCES') {
    const other = await fetch(`http://localhost:${port}/api/hello`, { signal: AbortSignal.timeout(1500) }).then(r => r.json()).catch(() => null);
    if (other?.app === 'videoke') { console.log('KaraYT is already running.'); openBrowser(); setTimeout(() => process.exit(0), 1500); return; }
    if (port < lastPort) { port++; server.listen(port); return; }
  }
  console.log('KaraYT could not start:', e.message);
  setTimeout(() => process.exit(1), 15000);
});
server.on('listening', () => {
  console.log(`\n  KaraYT is running. Keep this window open while you sing.\n\n  On this PC:   http://localhost:${port}`);
  if (lan()) console.log(`  On a phone:   http://${lan()}:${port}   (same Wi-Fi)`);
  console.log(`  Songbook:     ${BOOK}\n\n  Close this window to stop.\n`);
  openBrowser();
});
server.listen(port);
