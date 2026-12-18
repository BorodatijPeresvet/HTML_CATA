// Kinoswipe home server: serves the page and keeps shared votes in a JSON file.
// No dependencies. Env: PORT (default 8080), DATA_DIR (default ./data).
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = +process.env.PORT || 8080;
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const FILE = path.join(DATA_DIR, 'state.json');
const TYPES = { '.html': 'text/html; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.js': 'text/javascript', '.json': 'application/json', '.ico': 'image/x-icon' };

fs.mkdirSync(DATA_DIR, { recursive: true });
let state = { members: {}, movies: {}, settings: null, rev: 0 };
try { state = { ...state, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; } catch (e) {}

let saveTimer = null;
function save() {
  state.rev++;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, FILE);
  }, 200);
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
      return send(res, 200, { rev: state.rev, members: Object.values(state.members), movies: Object.values(state.movies), settings: state.settings });
    }
    let m = p.match(/^\/api\/(members|movies)\/([^/]+)$/);
    if (m && ID.test(m[2])) {
      const [, kind, id] = m;
      if (req.method === 'PUT') {
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || body.id !== id) return send(res, 400, { error: 'bad body' });
        state[kind][id] = body; save(); return send(res, 200, { ok: true, rev: state.rev });
      }
      if (req.method === 'DELETE') { delete state[kind][id]; save(); return send(res, 200, { ok: true, rev: state.rev }); }
    }
    if (p === '/api/settings' && req.method === 'PUT') {
      const body = await readBody(req);
      if (!body || typeof body !== 'object') return send(res, 400, { error: 'bad body' });
      state.settings = body; save(); return send(res, 200, { ok: true, rev: state.rev });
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
}).listen(PORT, () => console.log(`Kinoswipe on :${PORT}, data in ${FILE}`));
