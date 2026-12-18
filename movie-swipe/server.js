// Kinoswipe home server: serves the page and keeps shared votes and the family's own films in SQLite.
// No dependencies (node:sqlite, Node 22.5+). Env: PORT (default 8080), DATA_DIR (default ./data).
const http = require('http');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { lookup, setStore } = require('./lookup');

const PORT = +process.env.PORT || 8080;
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'kinoswipe.db');
const OLD_FILE = path.join(DATA_DIR, 'state.json');
const TYPES = { '.html': 'text/html; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.js': 'text/javascript', '.json': 'application/json', '.ico': 'image/x-icon' };

fs.mkdirSync(DATA_DIR, { recursive: true });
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
    data     TEXT NOT NULL,                  -- {t, y, d}
    found_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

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
      return send(res, 200, {
        rev: rev(),
        members: q.members.all().map(r => JSON.parse(r.data)),
        movies: q.movies.all().map(r => JSON.parse(r.data)),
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
        return send(res, 200, { ok: true, rev: bump() });
      }
      if (req.method === 'DELETE') {
        (kind === 'movies' ? q.delMovie : q.delMember).run(id);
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
    if (!/^(index\.html|posters\/[A-Za-z0-9_-]+\.jpg)$/.test(rel)) return send(res, 404, 'Not found', 'text/plain');
    fs.readFile(path.join(ROOT, rel), (err, buf) => {
      if (err) return send(res, 404, 'Not found', 'text/plain');
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(rel)] || 'application/octet-stream', 'Cache-Control': rel.startsWith('posters/') ? 'public, max-age=604800' : 'no-cache' });
      res.end(buf);
    });
  } catch (e) {
    send(res, 400, { error: String(e.message || e) });
  }
}).listen(PORT, () => console.log(`Kinoswipe on :${PORT}, data in ${DB_FILE}`));

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { try { db.close(); } catch (_) {} process.exit(0); });
