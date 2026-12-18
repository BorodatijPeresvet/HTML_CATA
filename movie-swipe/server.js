// Kinoswipe home server: serves the page and keeps shared votes and the family's own films in SQLite.
// No dependencies (node:sqlite, Node 22.5+). Env: PORT (default 8080), DATA_DIR (default ./data).
const http = require('http');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { lookup, findPoster, downloadImage, setStore } = require('./lookup');

const PORT = +process.env.PORT || 8080;
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'kinoswipe.db');
const OLD_FILE = path.join(DATA_DIR, 'state.json');
const POSTER_DIR = path.join(DATA_DIR, 'posters'); // posters of the family's own films, served at /mposters/
const TYPES = { '.html': 'text/html; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.js': 'text/javascript', '.json': 'application/json', '.ico': 'image/x-icon' };

fs.mkdirSync(POSTER_DIR, { recursive: true });
const db = new DatabaseSync(DB_FILE);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS movies (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL DEFAULT '',
    year        TEXT NOT NULL DEFAULT '',
    url         TEXT NOT NULL DEFAULT '',
    source      TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    data        TEXT NOT NULL,             -- the whole object as the page sent it
    added_at    TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS members (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL DEFAULT '',
    data       TEXT NOT NULL,              -- name and votes (r1, r2)
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS lookups (       -- films found by link, so a link is looked up once
    url      TEXT PRIMARY KEY,
    data     TEXT NOT NULL,                  -- {t, y, d, img}
    found_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS posters (       -- one row per own film once its poster was looked for
    movie_id TEXT PRIMARY KEY,
    status   TEXT NOT NULL,                  -- ok | none (nothing found) | error (try again on restart)
    file     TEXT NOT NULL DEFAULT '',       -- in /data/posters
    source   TEXT NOT NULL DEFAULT '',       -- where the picture came from
    page     TEXT NOT NULL DEFAULT '',       -- the Wikipedia article found for the film
    extract  TEXT NOT NULL DEFAULT '',       -- its first lines: the description when the film has none
    tried_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
for (const col of ['page', 'extract']) { // databases made before these columns
  try { db.exec(`ALTER TABLE posters ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`); } catch (e) {}
}

const q = {
  movies: db.prepare('SELECT data FROM movies ORDER BY added_at, id'),
  members: db.prepare('SELECT data FROM members ORDER BY id'),
  getMeta: db.prepare('SELECT v FROM meta WHERE k = ?'),
  setMeta: db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'),
  putMovie: db.prepare(`INSERT INTO movies (id, title, year, url, source, description, data) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET title = excluded.title, year = excluded.year, url = excluded.url,
      source = excluded.source, description = excluded.description, data = excluded.data, updated_at = datetime('now')`),
  putMember: db.prepare(`INSERT INTO members (id, name, data) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, data = excluded.data, updated_at = datetime('now')`),
  delMovie: db.prepare('DELETE FROM movies WHERE id = ?'),
  delMember: db.prepare('DELETE FROM members WHERE id = ?'),
  movie: db.prepare('SELECT data FROM movies WHERE id = ?'),
  posterInfo: db.prepare("SELECT movie_id, status, file, page, extract FROM posters WHERE status IN ('ok', 'none')"),
  getPoster: db.prepare('SELECT status, file FROM posters WHERE movie_id = ?'),
  setPoster: db.prepare(`INSERT INTO posters (movie_id, status, file, source, page, extract) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(movie_id) DO UPDATE SET status = excluded.status, file = excluded.file, source = excluded.source,
      page = excluded.page, extract = excluded.extract, tried_at = datetime('now')`),
  delPoster: db.prepare('DELETE FROM posters WHERE movie_id = ?'),
  needPoster: db.prepare("SELECT id FROM movies WHERE id NOT IN (SELECT movie_id FROM posters WHERE status IN ('ok', 'none')) ORDER BY added_at, id"),
};

{
  const get = db.prepare('SELECT data FROM lookups WHERE url = ?');
  const set = db.prepare('INSERT OR REPLACE INTO lookups (url, data) VALUES (?, ?)');
  setStore({ get: u => { const r = get.get(u); return r ? JSON.parse(r.data) : null; }, set: (u, r) => set.run(u, JSON.stringify(r)) });
}

const str = v => (v == null ? '' : String(v));
const meta = (k, fallback) => { const r = q.getMeta.get(k); return r ? JSON.parse(r.v) : fallback; };
const rev = () => meta('rev', 0);
const bump = () => { const r = rev() + 1; q.setMeta.run('rev', JSON.stringify(r)); return r; };

function putMovie(m) { q.putMovie.run(m.id, str(m.t), str(m.y), str(m.u), str(m.g), str(m.d), JSON.stringify(m)); }
// --- posters of own films: looked for one at a time in the background ---
const sleep = ms => new Promise(r => setTimeout(r, ms));
const posterQueue = new Set();
const posterTries = new Map(); // id -> failed attempts in this run
let postersRunning = false, postersNew = false, lastBump = 0;
function tellClients() { postersNew = false; lastBump = Date.now(); bump(); } // pages re-read the state on a new rev
function wantPoster(id) { posterQueue.add(id); runPosters(); }
async function runPosters() {
  if (postersRunning) return;
  postersRunning = true;
  try {
    while (posterQueue.size) {
      const id = posterQueue.values().next().value; posterQueue.delete(id);
      const row = q.movie.get(id);
      if (!row || ['ok', 'none'].includes(q.getPoster.get(id)?.status)) continue;
      const m = JSON.parse(row.data);
      try {
        const f = await findPoster(m);
        if (!f?.img) {
          q.setPoster.run(id, 'none', '', '', f?.page || '', f?.d || '');
          if (f?.page) postersNew = true;
          console.log(f ? 'No poster, article found:' : 'Not found:', m.t, m.y || '');
          continue;
        }
        const { buf, ext } = await downloadImage(f.img);
        if (!q.movie.get(id)) continue; // deleted meanwhile
        const file = `${id}.${ext}`, tmp = path.join(POSTER_DIR, file + '.tmp');
        fs.writeFileSync(tmp, buf); fs.renameSync(tmp, path.join(POSTER_DIR, file));
        q.setPoster.run(id, 'ok', file, f.img, f.page, f.d);
        postersNew = true;
        console.log('Poster:', m.t, m.y || '');
      } catch (e) {
        const n = (posterTries.get(id) || 0) + 1;
        posterTries.set(id, n);
        q.setPoster.run(id, 'error', '', '', '', '');
        console.warn(`Poster failed (${n}/3):`, m.t, e.message);
        if (n < 3) setTimeout(() => wantPoster(id), 30000); // Wikipedia may be busy: later, at the end of the queue
      }
      // during a long run the pages are told at most every 15 s, so a card does not jump under a finger
      if (postersNew && Date.now() - lastBump > 15000) tellClients();
      await sleep(300);
    }
  } finally {
    postersRunning = false;
    if (postersNew) tellClients();
  }
}
function dropPoster(id) {
  const r = q.getPoster.get(id);
  if (r?.file) fs.rmSync(path.join(POSTER_DIR, r.file), { force: true });
  q.delPoster.run(id);
}

function putMember(m) { q.putMember.run(m.id, str(m.name), JSON.stringify(m)); }

// One-time move from the old JSON file.
if (fs.existsSync(OLD_FILE) && !q.movies.all().length && !q.members.all().length) {
  try {
    const old = JSON.parse(fs.readFileSync(OLD_FILE, 'utf8'));
    db.exec('BEGIN');
    Object.values(old.movies || {}).forEach(putMovie);
    Object.values(old.members || {}).forEach(putMember);
    if (old.settings) q.setMeta.run('settings', JSON.stringify(old.settings));
    q.setMeta.run('rev', JSON.stringify(+old.rev || 0));
    db.exec('COMMIT');
    fs.renameSync(OLD_FILE, OLD_FILE + '.migrated');
    console.log('Moved state.json into the database');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    console.error('Could not move state.json:', e.message);
  }
}

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 256 * 1024) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = decodeURIComponent(url.pathname);
  try {
    if (p === '/api/state' && req.method === 'GET') {
      const found = new Map(q.posterInfo.all().map(r => [r.movie_id, r]));
      const withFound = m => { // what the server found on Wikipedia: poster file, and the article when the film has no link or text
        const f = found.get(m.id);
        if (f?.status === 'ok') m.p = f.file; else delete m.p;
        if (f?.page && !m.u) m.u = f.page;
        if (f?.extract && !m.d) m.d = f.extract;
        return m;
      };
      return send(res, 200, {
        rev: rev(),
        members: q.members.all().map(r => JSON.parse(r.data)),
        movies: q.movies.all().map(r => withFound(JSON.parse(r.data))),
        settings: meta('settings', null),
      });
    }
    let m = p.match(/^\/api\/(members|movies)\/([^/]+)$/);
    if (m && ID.test(m[2])) {
      const [, kind, id] = m;
      if (req.method === 'PUT') {
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || body.id !== id) return send(res, 400, { error: 'bad body' });
        (kind === 'movies' ? putMovie : putMember)(body);
        if (kind === 'movies') wantPoster(id);
        return send(res, 200, { ok: true, rev: bump() });
      }
      if (req.method === 'DELETE') {
        (kind === 'movies' ? q.delMovie : q.delMember).run(id);
        if (kind === 'movies') dropPoster(id);
        return send(res, 200, { ok: true, rev: bump() });
      }
    }
    if (p === '/api/settings' && req.method === 'PUT') {
      const body = await readBody(req);
      if (!body || typeof body !== 'object') return send(res, 400, { error: 'bad body' });
      q.setMeta.run('settings', JSON.stringify(body));
      return send(res, 200, { ok: true, rev: bump() });
    }
    if (p === '/api/lookup' && req.method === 'GET') { // ?url=https://… → {t, y, d} or 404
      const u = url.searchParams.get('url') || '';
      if (!/^https:\/\//i.test(u) || u.length > 500) return send(res, 400, { error: 'https link expected' });
      try {
        const r = await lookup(u);
        return r ? send(res, 200, r) : send(res, 404, { error: 'not found' });
      } catch (e) {
        return send(res, 502, { error: 'lookup failed' });
      }
    }
    if (p.startsWith('/api/')) return send(res, 404, { error: 'not found' });

    // static files
    const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
    const own = /^mposters\/[A-Za-z0-9_-]+\.(jpg|png|webp)$/.test(rel); // posters of own films, from the data folder
    if (!own && !/^(index\.html|posters\/[A-Za-z0-9_-]+\.jpg)$/.test(rel)) return send(res, 404, 'Not found', 'text/plain');
    fs.readFile(own ? path.join(POSTER_DIR, rel.slice(9)) : path.join(ROOT, rel), (err, buf) => {
      if (err) return send(res, 404, 'Not found', 'text/plain');
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(rel)] || 'application/octet-stream', 'Cache-Control': /^m?posters\//.test(rel) ? 'public, max-age=604800' : 'no-cache' });
      res.end(buf);
    });
  } catch (e) {
    send(res, 400, { error: String(e.message || e) });
  }
}).listen(PORT, () => {
  console.log(`Kinoswipe on :${PORT}, data in ${DB_FILE}`);
  const todo = q.needPoster.all();
  if (todo.length) { console.log(`Looking for ${todo.length} posters`); todo.forEach(r => posterQueue.add(r.id)); runPosters(); }
});

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { try { db.close(); } catch (_) {} process.exit(0); });
