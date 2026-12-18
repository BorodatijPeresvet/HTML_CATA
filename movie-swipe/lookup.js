// Film details from a link: title, year and a short description.
// IMDb, Kinopoisk, Letterboxd and TMDb do not serve their pages to a server (captcha, 202, 403),
// so their film id from the link is looked up in Wikidata (search by statement), the description comes from Wikipedia.
// Any other public https page: its og:title / og:description.
const dns = require('dns').promises;
const net = require('net');

const UA = 'Kinoswipe/1.0 (family home server)';
const TIMEOUT = 8000;
const cache = new Map(); // url -> result | null, for this run
let store = null;         // {get(url), set(url, result)}: found films kept in the database

// Wikidata properties for film ids found in links
const SITES = [
  { re: /(?:^|\.)imdb\.com\/title\/(tt\d+)/i, prop: 'P345' },
  { re: /(?:^|\.)kinopoisk\.ru\/(?:film|series)\/(\d+)/i, prop: 'P2603' },
  { re: /(?:^|\.)letterboxd\.com\/film\/([a-z0-9-]+)/i, prop: 'P6127' },
  { re: /(?:^|\.)themoviedb\.org\/movie\/(\d+)/i, prop: 'P4947' },
  { re: /(?:^|\.)themoviedb\.org\/tv\/(\d+)/i, prop: 'P4983' },
];

const clip = (s, n) => {
  s = String(s || '').replace(/\u0301/g, '').replace(/\s+/g, ' ').trim(); // no stress marks from Wikipedia
  if (s.length <= n) return s;
  const cut = s.slice(0, n), dot = cut.lastIndexOf('. ');
  return dot > n * 0.4 ? cut.slice(0, dot + 1) : cut.replace(/\s+\S*$/, '') + '…';
};
const yearOf = s => (String(s || '').match(/\b(18[89]\d|19\d\d|20\d\d)\b/) || [])[1] || '';

const sleep = ms => new Promise(r => setTimeout(r, ms));
// Wikimedia limits how fast one address may ask: one request at a time, a second between them,
// and on 429 wait as told (20 s if not told, at most 60 s) and try again, three times.
const GAP = 1000;
const wait429 = r => sleep(Math.min(60, +r.headers.get('retry-after') || 20) * 1000);
let chain = Promise.resolve();
function getJSON(url, ms = TIMEOUT) {
  const p = chain.then(async () => {
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
      if (r.status === 429 && attempt < 3) { await wait429(r); continue; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }
  });
  chain = p.catch(() => {}).then(() => sleep(GAP));
  return p;
}

async function wikiSummary(lang, title) {
  const s = await getJSON(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`);
  if (s.type === 'disambiguation') return null;
  return { t: s.title.replace(/\s*\((?:фильм|мультфильм|film)[^)]*\)$/i, ''), y: yearOf(s.description) || yearOf(s.extract), d: clip(s.extract, 300),
    img: s.thumbnail?.source || '', page: s.content_urls?.desktop?.page || '', about: `${s.description || ''} ${String(s.extract || '').slice(0, 250)}` };
}

async function byWikidata(prop, id) {
  // the search index finds the item by its id in a fraction of a second (the SPARQL service often takes > 8 s)
  const WD = 'https://www.wikidata.org/w/api.php?format=json&';
  const s = await getJSON(WD + 'action=query&list=search&srlimit=1&srsearch=' + encodeURIComponent(`haswbstatement:${prop}=${id.replace(/[\s"]/g, '')}`));
  const q = s.query?.search?.[0]?.title;
  if (!/^Q\d+$/.test(q || '')) return null;
  const e = (await getJSON(WD + `action=wbgetentities&ids=${q}&props=labels|descriptions|claims|sitelinks&languages=ru|en&sitefilter=ruwiki|enwiki`)).entities?.[q];
  if (!e) return null;
  const years = (e.claims?.P577 || []).map(c => yearOf(c.mainsnak?.datavalue?.value?.time)).filter(Boolean).sort();
  const out = { t: e.labels?.ru?.value || e.labels?.en?.value || '', y: years[0] || '', d: e.descriptions?.ru?.value || '' };
  const art = e.sitelinks?.ruwiki?.title;
  if (art) {
    try {
      const w = await wikiSummary('ru', art);
      if (w?.d) out.d = w.d;
      if (w?.img) out.img = w.img;
    } catch (err) {}
  }
  if (!out.img && e.sitelinks?.enwiki?.title) {
    try { out.img = (await wikiSummary('en', e.sitelinks.enwiki.title))?.img || ''; } catch (err) {}
  }
  return out.t ? out : null;
}

// --- any other page: only public addresses, a few redirects, at most 1 MB ---
function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const x = ip.toLowerCase();
  if (x.startsWith('::ffff:')) return privateIp(x.slice(7));
  return x === '::1' || x === '::' || /^f[cd]/.test(x) || /^fe[89ab]/.test(x);
}
async function publicUrl(u) {
  const url = new URL(u);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('only https');
  const addrs = await dns.lookup(url.hostname, { all: true });
  if (!addrs.length || addrs.some(a => privateIp(a.address))) throw new Error('not a public address');
  return url;
}
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', lrm: '', rlm: '', laquo: '«', raquo: '»', mdash: '—', ndash: '–' };
const unent = s => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) =>
  e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e.toLowerCase()] ?? m);

async function byPage(u) {
  let url = await publicUrl(u), r;
  for (let hops = 0; ; hops++) {
    r = await fetch(url, { redirect: 'manual', headers: { 'User-Agent': UA, Accept: 'text/html', 'Accept-Language': 'ru,en;q=0.8' }, signal: AbortSignal.timeout(TIMEOUT) });
    if (r.status < 300 || r.status >= 400) break;
    if (hops >= 3 || !r.headers.get('location')) return null;
    url = await publicUrl(new URL(r.headers.get('location'), url).href);
  }
  if (!r.ok || !/text\/html/i.test(r.headers.get('content-type') || '')) return null;
  const reader = r.body.getReader(); let html = '', size = 0; const dec = new TextDecoder();
  while (size < 1024 * 1024) { const { done, value } = await reader.read(); if (done) break; size += value.length; html += dec.decode(value, { stream: true }); }
  reader.cancel().catch(() => {});
  const meta = p => (html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${p}["'][^>]*content=["']([^"']*)`, 'i')) ||
    html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${p}["']`, 'i')) || [])[1];
  let t = unent(meta('og:title') || (html.match(/<title[^>]*>([^<]*)/i) || [])[1] || '').trim();
  const y = yearOf((t.match(/\((\d{4})\)/) || [])[1]);
  t = t.replace(/\s*\(\d{4}\)/, '').replace(/\s+[|—–•-]\s+.*$/, '').trim();
  if (!t) return null;
  const img = unent(meta('og:image') || '');
  return { t: clip(t, 90), y, d: clip(unent(meta('og:description') || meta('description') || ''), 300), img: /^https:\/\//i.test(img) ? img : '' };
}

async function lookup(u) {
  if (cache.has(u)) return cache.get(u);
  const kept = store?.get(u);
  if (kept) { cache.set(u, kept); return kept; }
  let res = null;
  const url = new URL(u);
  const site = SITES.find(s => s.re.test(url.hostname + url.pathname));
  const wiki = url.hostname.match(/^(ru|en)\.(?:m\.)?wikipedia\.org$/);
  if (site) {
    try { res = await byWikidata(site.prop, (url.hostname + url.pathname).match(site.re)[1]); }
    catch (e) { if (site.prop !== 'P6127') throw e; } // Letterboxd serves its own page, the others do not
    if (!res && site.prop === 'P6127') res = await byPage(u);
  }
  else if (wiki && url.pathname.startsWith('/wiki/')) res = await wikiSummary(wiki[1], decodeURIComponent(url.pathname.slice(6)));
  if (!res && !site) res = await byPage(u);
  if (res) { res = { t: clip(res.t, 90), y: res.y || '', d: res.d || '', img: res.img || '' }; store?.set(u, res); }
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  cache.set(u, res);
  return res;
}

// --- posters ---
const norm = t => String(t || '').toLowerCase().replace(/ё/g, 'е').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const FILMISH = /фильм|мультфильм|сериал|аниме|film|series/i;

// A film without a link: search Wikipedia for «title year фильм» (ru first, then en with the English title)
// and take the first article about a film or series of that year (±1) with the same title.
// Without a year the title must match exactly, so a different film of the same name is less likely.
async function searchWiki(lang, title, year, series) {
  const word = lang === 'ru' ? (series ? 'сериал' : 'фильм') : (series ? 'TV series' : 'film');
  const s = await getJSON(`https://${lang}.wikipedia.org/w/api.php?format=json&action=query&list=search&srlimit=4&srsearch=` +
    encodeURIComponent(`${title} ${year || ''} ${word}`.replace(/\s+/g, ' ').trim()));
  const want = norm(title);
  for (const hit of s.query?.search || []) {
    const name = norm(hit.title);
    if (!name || !(name === want || (year && (name.includes(want) || want.includes(name))))) continue;
    const w = await wikiSummary(lang, hit.title); // a refusal (429) is an error, not "not found"
    if (!w || !FILMISH.test(w.about)) continue;
    if (year && ![+year - 1, +year, +year + 1].some(v => w.about.includes(String(v)))) continue;
    return w;
  }
  return null;
}

// Poster and article for a film {t, o (other titles, « / »), y, u, g}: by its link first, then by titles and year.
// → {img, page, d}; img may be empty when the article has no picture.
async function findPoster(m) {
  if (m.u && /^https:\/\//i.test(m.u)) {
    const r = await lookup(m.u); // errors go up: the film is tried again later
    if (r?.img) return { img: r.img, page: '', d: '' };
  }
  const titles = [m.t, ...String(m.o || '').split(' / ')].map(x => String(x || '').trim()).filter(Boolean);
  const series = /сериал/i.test(m.g || '');
  let found = null;
  for (const t of titles) if (!found) found = await searchWiki('ru', t, m.y, series);
  for (const t of titles.filter(x => !/[а-яё]/i.test(x))) if (!found || !found.img) {
    const w = await searchWiki('en', t, m.y, series);
    if (w && (!found || w.img)) found = found ? { ...found, img: w.img } : w;
  }
  return found ? { img: found.img || '', page: found.page || '', d: found.d || '' } : null;
}

const IMG = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
// The picture itself: a public https address, an image, at most 2 MB.
async function downloadImage(u) {
  const url = await publicUrl(u);
  const wm = /(^|\.)wikimedia\.org$/.test(url.hostname);
  const get = async () => {
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'error', signal: AbortSignal.timeout(15000) });
      if (r.status === 429 && attempt < 3) { await wait429(r); continue; }
      return r;
    }
  };
  let r;
  if (wm) { const p = chain.then(get); chain = p.catch(() => {}).then(() => sleep(GAP)); r = await p; } else r = await get();
  const ext = IMG[(r.headers.get('content-type') || '').split(';')[0].trim()];
  if (!r.ok || !ext) throw new Error('not an image: ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 2 * 1024 * 1024) throw new Error('image too large');
  return { buf, ext };
}

module.exports = { lookup, findPoster, downloadImage, setStore: s => { store = s; } };
