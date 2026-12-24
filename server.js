const express = require('express');
const multer = require('multer');
const musicStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = '/music';
    require('fs').mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_'))
});
const uploadMusic = multer({ storage: musicStorage, limits: { fileSize: 50 * 1024 * 1024 } });
const session = require('express-session');
const bcrypt = require('bcryptjs');
const compression = require('compression');
const fetch = require('node-fetch');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const exifr = require('exifr');
const Anthropic = require('@anthropic-ai/sdk');
const tagFormat = require('./lib/tag-format');

// Immich Postgres access — used ONLY to restore asset.createdAt after a v3
// copy-based replace (see /api/lr-uuid-remap below and lr-immich v0.12.3+).
// Immich's own API has no field to set createdAt, so this is the only way.
// Credentials are for a dedicated, least-privilege role (darkroom_svc) —
// NOT Immich's own jaapjan superuser — scoped via Postgres GRANT to exactly
// SELECT(id)/UPDATE(createdAt) on the asset table, nothing else. Lives in a
// local file (not container env, not git) so this container's compose/env
// config never needed touching. Best-effort: if the file's missing or the
// pool can't connect, the createdAt-restore feature just silently no-ops —
// it's cosmetic (Upload Date sort), never blocks the actual publish.
let _immichDbPool = null;
function getImmichDbPool() {
  if (_immichDbPool !== null) return _immichDbPool;
  try {
    const creds = JSON.parse(fs.readFileSync(path.join(__dirname, '.immich-db-creds.json'), 'utf8'));
    const { Pool } = require('pg');
    _immichDbPool = new Pool({
      host: creds.host, port: creds.port, database: creds.database,
      user: creds.user, password: creds.password,
      max: 2, idleTimeoutMillis: 30000,
    });
  } catch (e) {
    console.error('immich-db-creds.json missing/invalid — createdAt restore disabled:', e.message);
    _immichDbPool = false;
  }
  return _immichDbPool;
}

// In-memory cache for asset titles extracted from JPEG IPTC/XMP.
// Immich's API doesn't surface a title field — LR exports title to IPTC
// ObjectName / XMP dc:title, which we have to read from the JPEG header
// directly. Key = `${assetId}|${updatedAt}` so a re-upload (Immich's
// updatedAt bumps) invalidates automatically. Worst case: cache is lost
// on container restart and we re-fetch first 64KB per detail view.
const _titleCache = new Map();

async function fetchAssetTitle(assetId, updatedAt) {
  const key = `${assetId}|${updatedAt || ''}`;
  if (_titleCache.has(key)) return _titleCache.get(key);
  let title = '';
  try {
    // Range-request the first 256KB. Initial guess was 64KB but for some
    // JPEGs (verified 2026-05-12 on a_001_mamiya6.jpg) LR pushes IPTC
    // past the 64KB mark — Photoshop IRB / XMP / thumbnail segments take
    // up the early header. 64KB returned undefined for ObjectName; 128KB
    // returned "Belay". 256KB gives us margin without fetching the full
    // 20MB original. Sub-100ms on LAN.
    const r = await fetch(`${IMMICH_URL}/assets/${assetId}/original`, {
      headers: { 'x-api-key': IMMICH_KEY, 'Range': 'bytes=0-262143' },
    });
    if (r.ok || r.status === 206) {
      const buf = await r.buffer();
      // mergeOutput:false keeps IPTC/XMP/IFD0 in separate namespaces.
      // exifr's default merge silently drops IPTC ObjectName when there's
      // no top-level conflict — verified 2026-05-12 against a JPEG that
      // had ObjectName="Lines" in IPTC: merged result had no `ObjectName`
      // key at all, but `result.iptc.ObjectName === "Lines"`.
      const meta = await exifr.parse(buf, {
        iptc: true, xmp: true, ifd0: true, mergeOutput: false
      });
      // Priority: IPTC ObjectName (where LR writes title on JPEG export)
      // → XMP dc:title → Windows XPTitle.
      let raw = (meta?.iptc?.ObjectName)
             || (meta?.xmp?.title)
             || (meta?.ifd0?.XPTitle)
             || '';
      if (typeof raw === 'object' && raw !== null) {
        // dc:title sometimes parses as a language-map { en: "..." }
        raw = raw.en || raw.value || Object.values(raw)[0] || '';
      }
      title = String(raw).trim();
    }
  } catch (e) {
    // Silent on EXIF parse failure — title is best-effort
  }
  _titleCache.set(key, title);
  return title;
}

const app = express();
// gzip/brotli compression for all responses — added v1.5.62 (app.js + index.html
// + sw.js + grid thumb JSON were shipping uncompressed).
app.use(compression());
const PORT = process.env.PORT || 3000;
// No default password: refuse to boot without one rather than fall back to a
// well-known value (fixed v1.5.115, GitHub PR #2 / finding V-001).
if (!process.env.PASSWORD_HASH && !process.env.APP_PASSWORD) {
  throw new Error('PASSWORD_HASH or APP_PASSWORD environment variable must be set — no default password is provided.');
}
const PASSWORD_HASH = process.env.PASSWORD_HASH || bcrypt.hashSync(process.env.APP_PASSWORD, 10);
const IMMICH_URL = process.env.IMMICH_URL || 'http://192.168.0.199:2283/api';
const IMMICH_KEY = process.env.IMMICH_KEY || '';
// Tag generator (Lomography/Flickr/Instagram) — client is undefined (not
// missing-key-errored) when ANTHROPIC_API_KEY isn't set, so the endpoint can
// fail with a clear message instead of crashing the whole server at boot.
const anthropic = process.env.ANTHROPIC_API_KEY ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }) : null;
const DATA_FILE = '/data/prints.json';
const ALBUMS_FILE = '/data/albums.json';
const SETTINGS_FILE = '/data/settings.json';
const TITLE_INDEX_FILE = '/data/titles.json';

// Ensure data files exist
if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, JSON.stringify([]));
if (!fs.existsSync(ALBUMS_FILE)) fs.writeFileSync(ALBUMS_FILE, JSON.stringify([]));

// ── LR title sync auth ─────────────────────────────────────────────────────
// Validates incoming LR title pushes by forwarding the caller's Immich API
// key to Immich's /users/me. Caches valid keys in-memory for 5 minutes so a
// publish batch only pays one round-trip.
const _apiKeyCache = new Map();
const API_KEY_CACHE_TTL = 5 * 60 * 1000;
async function validateImmichApiKey(apiKey) {
  if (!apiKey) return false;
  const c = _apiKeyCache.get(apiKey);
  if (c && c.exp > Date.now()) return c.ok;
  let ok = false;
  try {
    const r = await fetch(`${IMMICH_URL}/users/me`, { headers: { 'x-api-key': apiKey } });
    ok = r.ok;
  } catch (e) { ok = false; }
  _apiKeyCache.set(apiKey, { ok, exp: Date.now() + API_KEY_CACHE_TTL });
  return ok;
}

// ── Title index ────────────────────────────────────────────────────────────
// Persistent map of assetId → { title, updatedAt, indexedAt }. Lets library
// search match against IPTC ObjectName (LR's "title" field), which Immich's
// own search-metadata endpoint doesn't expose. Built by a background backfill
// that walks Immich and reads each JPEG's IPTC header via fetchAssetTitle.
let _titleIndex = new Map();
let _titleIndexSaveTimer = null;
function loadTitleIndex() {
  try {
    const obj = JSON.parse(fs.readFileSync(TITLE_INDEX_FILE, 'utf8'));
    _titleIndex = new Map(Object.entries(obj));
    console.log(`title index: loaded ${_titleIndex.size} entries`);
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('title index load:', e.message);
    _titleIndex = new Map();
  }
}
function saveTitleIndexSoon() {
  if (_titleIndexSaveTimer) return;
  _titleIndexSaveTimer = setTimeout(() => {
    _titleIndexSaveTimer = null;
    try { fs.writeFileSync(TITLE_INDEX_FILE, JSON.stringify(Object.fromEntries(_titleIndex))); }
    catch (e) { console.error('title index save:', e.message); }
  }, 5000);
}
function searchTitleIndex(q) {
  if (!q) return [];
  const needle = q.toLowerCase();
  const hits = [];
  for (const [id, e] of _titleIndex) {
    if (e.title && e.title.toLowerCase().includes(needle)) hits.push({ id, title: e.title });
  }
  return hits.slice(0, 50);
}
async function backfillTitleIndex() {
  console.log('title index: backfill started');
  let page = 1, scanned = 0, updated = 0;
  while (true) {
    let data;
    try {
      const r = await fetch(`${IMMICH_URL}/search/metadata`, {
        method: 'POST',
        headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ page, size: 250, type: 'IMAGE' })
      });
      data = await r.json();
    } catch (e) { console.error('title index: page fetch failed:', e.message); break; }
    const items = data.assets?.items || [];
    if (!items.length) break;
    scanned += items.length;
    // Process in batches of 8 for some concurrency without hammering Immich
    for (let i = 0; i < items.length; i += 8) {
      const batch = items.slice(i, i + 8);
      await Promise.all(batch.map(async (a) => {
        const updatedAt = a.updatedAt || a.fileModifiedAt;
        const cached = _titleIndex.get(a.id);
        // LR plugin pushes and manual Library edits are both authoritative
        // for their assets — don't let the byte scanner clobber them with
        // whatever it finds in the JPEG.
        if (cached && (cached.source === 'lr' || cached.source === 'manual')) return;
        if (cached && cached.updatedAt === updatedAt) return;
        try {
          const title = await fetchAssetTitle(a.id, updatedAt);
          _titleIndex.set(a.id, { title: title || '', updatedAt, indexedAt: Date.now(), source: 'scan' });
          updated++;
        } catch (e) { /* skip */ }
      }));
      if (updated > 0 && updated % 50 === 0) saveTitleIndexSoon();
    }
    if (data.assets?.nextPage == null) break;
    page = parseInt(data.assets.nextPage, 10);
  }
  saveTitleIndexSoon();
  console.log(`title index: backfill done. scanned=${scanned} updated=${updated} total=${_titleIndex.size}`);
}
loadTitleIndex();
// Kick off backfill 10s after start so we don't block the boot path, then
// every 6h for incremental refresh as new photos land.
setTimeout(() => backfillTitleIndex().catch(e => console.error('backfill:', e)), 10000);
setInterval(() => backfillTitleIndex().catch(()=>{}), 6 * 60 * 60 * 1000);

const loadData = () => {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch(e) { return []; }
};

const saveData = (data) => {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
};

const loadAlbums = () => {
  try { return JSON.parse(fs.readFileSync(ALBUMS_FILE, 'utf8')); }
  catch(e) { return []; }
};

const saveAlbums = (data) => {
  fs.writeFileSync(ALBUMS_FILE, JSON.stringify(data, null, 2));
};

const loadSettings = () => {
  try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); }
  catch(e) { return {}; }
};

const saveSettings = (data) => {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(data, null, 2));
};

const slugify = (str) => str.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Security headers
app.use((req, res, next) => {
  res.setHeader('Strict-Transport-Security', 'max-age=15768000; includeSubDomains');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), fullscreen=*');
  // Chromium Private Network Access: allow public pages (e.g. lakatua.me embed) to load this pi-hole-resolved-private host
  if (req.headers['access-control-request-private-network']) {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; " +
    "script-src 'self' blob:; " +
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
    "font-src 'self' https://fonts.gstatic.com; " +
    "img-src 'self' data: blob:; " +
    "media-src 'self' blob:; " +
    "connect-src 'self'; " +
    "object-src 'none'; " +
    "frame-ancestors 'self' https://*.squarespace.com https://lakatua.me https://*.lakatua.me https://lakatua.com https://*.lakatua.com https://substack.com https://*.substack.com https://lakatua-me.pages.dev https://*.lakatua-me.pages.dev;"
  );
  next();
});
// No built-in session secret: this file is public, so a fixed fallback would be
// known to everyone. Without SESSION_SECRET (or with the old published value),
// use a random one per start. Logins already reset on restart (in-memory
// sessions), so nothing is lost.
let SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET || SESSION_SECRET === 'darkroom-secret-key') {
  SESSION_SECRET = require('crypto').randomBytes(32).toString('hex');
  console.warn('SESSION_SECRET is not set (or is the old public default) — using a random one for this run.');
}
app.use(session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 7 * 24 * 60 * 60 * 1000 }
}));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    const base = path.basename(filePath);
    if (base === 'sw.js') {
      res.set('Cache-Control', 'no-cache');
    } else if (filePath.endsWith('.html') || filePath.endsWith('.js') || filePath.endsWith('.json')) {
      res.set('Cache-Control', 'no-cache, must-revalidate');
    } else {
      res.set('Cache-Control', 'public, max-age=86400');
    }
  }
}));

const requireAuth = (req, res, next) => {
  if (req.session.authenticated) return next();
  res.status(401).json({ error: 'Unauthorized' });
};

// Auth endpoints
// Login rate limiting - max 10 attempts per IP per 15 minutes
const loginAttempts = new Map();
function checkLoginRateLimit(ip) {
  const now = Date.now();
  const window = 15 * 60 * 1000; // 15 minutes
  const max = 10;
  const attempts = (loginAttempts.get(ip) || []).filter(t => now - t < window);
  if (attempts.length >= max) return false;
  attempts.push(now);
  loginAttempts.set(ip, attempts);
  return true;
}
// Clean up old entries every hour
setInterval(() => {
  const now = Date.now();
  for (const [ip, times] of loginAttempts.entries()) {
    if (times.every(t => now - t > 15 * 60 * 1000)) loginAttempts.delete(ip);
  }
}, 60 * 60 * 1000);

// Who to count a login attempt against. Forwarding headers are only
// believed when the TCP peer is a proxy we trust: by default the
// `cloudflared` tunnel container, which is the only route in from the
// internet and always carries Cloudflare's own cf-connecting-ip. Anything
// else (LAN via nginx-proxy-manager, or straight to the published port) is
// keyed by its socket address and its headers are ignored — previously a
// client could send a different made-up cf-connecting-ip / x-forwarded-for
// on every attempt and never hit the limit. TRUSTED_PROXY_HOSTS (comma-
// separated hostnames or IPs) overrides the default. Names are re-resolved
// at most once a minute so a recreated container's new IP is picked up. If
// a name doesn't resolve, that proxy simply isn't trusted and everyone
// behind it shares one bucket (stricter, never looser).
const dns = require('dns');
const TRUSTED_PROXY_HOSTS = (process.env.TRUSTED_PROXY_HOSTS || 'cloudflared')
  .split(',').map(s => s.trim()).filter(Boolean);
const stripV4Mapped = a => String(a || '').replace(/^::ffff:/i, '');
let _trustedProxyIps = new Set();
let _trustedProxyIpsAt = 0;
async function trustedProxyIps() {
  if (Date.now() - _trustedProxyIpsAt < 60 * 1000) return _trustedProxyIps;
  const ips = new Set();
  for (const host of TRUSTED_PROXY_HOSTS) {
    try {
      const addrs = await dns.promises.lookup(host, { all: true });
      for (const a of addrs) ips.add(stripV4Mapped(a.address));
    } catch (e) { /* not resolvable → not trusted */ }
  }
  _trustedProxyIps = ips;
  _trustedProxyIpsAt = Date.now();
  return ips;
}
async function loginClientKey(req) {
  const peer = stripV4Mapped(req.socket.remoteAddress);
  if ((await trustedProxyIps()).has(peer)) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
    // Rightmost x-forwarded-for entry is the one the trusted proxy itself
    // appended; anything left of it came from the client.
    const fwd = req.headers['cf-connecting-ip'] || xff[xff.length - 1];
    if (fwd) return String(fwd);
  }
  return peer;
}

app.post('/api/login', async (req, res) => {
  const ip = await loginClientKey(req);
  if (!checkLoginRateLimit(ip)) {
    return res.status(429).json({ error: 'Too many login attempts. Try again in 15 minutes.' });
  }
  const { password } = req.body;
  if (!password) return res.status(401).json({ error: 'Invalid password' });
  const valid = await bcrypt.compare(password, PASSWORD_HASH);
  if (valid) {
    req.session.authenticated = true;
    res.json({ success: true });
  } else {
    res.status(401).json({ error: 'Invalid password' });
  }
});

app.post('/api/logout', (req, res) => {
  req.session.destroy();
  res.json({ success: true });
});

app.get('/api/auth/check', (req, res) => {
  res.json({ authenticated: !!req.session.authenticated });
});

// LR plugin pushes title here on every publish so title-only edits don't
// require re-rendering the JPEG. Auth: caller's Immich API key, validated
// against this Darkroom's Immich. Once accepted, entries flagged source='lr'
// are treated as authoritative — the byte-scan backfill won't overwrite them.
app.post('/api/lr-title', async (req, res) => {
  const apiKey = req.headers['x-api-key'];
  if (!apiKey) return res.status(401).json({ error: 'missing api key' });
  const ok = await validateImmichApiKey(apiKey);
  if (!ok) return res.status(401).json({ error: 'invalid api key' });
  const { assetId, title } = req.body || {};
  if (!assetId || typeof assetId !== 'string') return res.status(400).json({ error: 'assetId required' });
  if (typeof title !== 'string') return res.status(400).json({ error: 'title required (empty string clears)' });
  _titleIndex.set(assetId, {
    title: title.trim(),
    updatedAt: new Date().toISOString(),
    indexedAt: Date.now(),
    source: 'lr',
  });
  saveTitleIndexSoon();
  console.log(`lr-title: asset=${assetId} title=${JSON.stringify(title.trim())}`);
  res.json({ ok: true });
});

// Library-tab title edit (browser UI, session auth — distinct from
// /api/lr-title's x-api-key auth, which is LR-plugin-only). Entries flagged
// source='manual' get the same backfill-scan protection as source='lr' (see
// the cached.source check in backfillTitleIndex above), so a Library edit
// survives the 6h IPTC byte-scan. Note this only ever updates titles.json —
// it does not round-trip into the JPEG's embedded IPTC, same asymmetry the
// LR push already has.
app.put('/api/library-title/:id', requireAuth, (req, res) => {
  const assetId = req.params.id;
  const { title } = req.body || {};
  if (typeof title !== 'string') return res.status(400).json({ error: 'title required (empty string clears)' });
  _titleIndex.set(assetId, {
    title: title.trim(),
    updatedAt: new Date().toISOString(),
    indexedAt: Date.now(),
    source: 'manual',
  });
  saveTitleIndexSoon();
  bustUploadSweepCache();
  console.log(`library-title: asset=${assetId} title=${JSON.stringify(title.trim())}`);
  res.json({ ok: true, title: title.trim() });
});

// LR plugin's "Pull Titles & Tags from Darkroom" menu action reads this to
// find titles it should pull INTO the catalog. Only returns source==='manual'
// entries (Library-tab edits) — source==='lr' is skipped because it already
// matches LR (pulling it back is a wasted round-trip: LR pushed it, LR
// already has it), and source==='scan' is skipped because that's an
// IPTC-byte-scanned title LR never wrote and has no authority claim over —
// don't let an unrelated read-side fallback masquerade as an authoritative
// value. Auth: same x-api-key pattern as /api/lr-title.
app.get('/api/lr-title-export', async (req, res) => {
  const apiKey = req.headers['x-api-key'];
  if (!apiKey) return res.status(401).json({ error: 'missing api key' });
  const ok = await validateImmichApiKey(apiKey);
  if (!ok) return res.status(401).json({ error: 'invalid api key' });
  const out = {};
  for (const [id, entry] of _titleIndex) {
    if (entry && entry.source === 'manual') {
      out[id] = { title: entry.title || '', updatedAt: entry.updatedAt };
    }
  }
  res.json(out);
});

// LR plugin pushes old->new Immich UUID remaps here immediately after a v3
// copy-based replace (Immich v3 removed the UUID-preserving PUT
// /assets/{id}/original; the plugin's replacement uploads a new asset +
// copyAsset + deletes the old one, so the UUID changes on every republish).
// Immich's own copyAsset has no idea prints.json/albums.json exist — this
// closes that gap in real time (same publish operation) instead of leaving
// public album/print pages broken until a periodic reconciliation script
// happens to run. Auth: same as /api/lr-title — caller's Immich API key,
// validated against this Darkroom's Immich. Best-effort on the plugin side:
// a failure here is logged but never fails the publish.
app.post('/api/lr-uuid-remap', async (req, res) => {
  const apiKey = req.headers['x-api-key'];
  if (!apiKey) return res.status(401).json({ error: 'missing api key' });
  const ok = await validateImmichApiKey(apiKey);
  if (!ok) return res.status(401).json({ error: 'invalid api key' });
  const { oldId, newId, originalCreatedAt } = req.body || {};
  if (!oldId || typeof oldId !== 'string') return res.status(400).json({ error: 'oldId required' });
  if (!newId || typeof newId !== 'string') return res.status(400).json({ error: 'newId required' });

  let createdAtRestored = false;
  if (originalCreatedAt && typeof originalCreatedAt === 'string' &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z?$/.test(originalCreatedAt)) {
    const pool = getImmichDbPool();
    if (pool) {
      try {
        await pool.query('UPDATE asset SET "createdAt" = $1 WHERE id = $2', [originalCreatedAt, newId]);
        createdAtRestored = true;
      } catch (e) {
        console.error(`lr-uuid-remap: createdAt restore failed for ${newId}:`, e.message);
      }
    }
  }

  let printsChanged = 0;
  const prints = loadData();
  for (const p of prints) {
    if (p.immichId === oldId) { p.immichId = newId; printsChanged++; }
  }
  if (printsChanged > 0) saveData(prints);

  let albumAssetsChanged = 0, albumCoversChanged = 0;
  const albums = loadAlbums();
  for (const a of albums) {
    if (Array.isArray(a.assets)) {
      for (let i = 0; i < a.assets.length; i++) {
        if (a.assets[i] === oldId) { a.assets[i] = newId; albumAssetsChanged++; }
      }
    }
    if (a.cover === oldId) { a.cover = newId; albumCoversChanged++; }
  }
  if (albumAssetsChanged > 0 || albumCoversChanged > 0) saveAlbums(albums);

  console.log(`lr-uuid-remap: old=${oldId} new=${newId} prints=${printsChanged} albumAssets=${albumAssetsChanged} albumCovers=${albumCoversChanged} createdAtRestored=${createdAtRestored}`);
  res.json({ ok: true, printsChanged, albumAssetsChanged, albumCoversChanged, createdAtRestored });
});

// Drop the in-memory full-sweep timeline cache (see UPLOAD_SWEEP_TTL_MS,
// used by /api/immich/recent's sort=upload/edited full-mode branch) right
// after a publish, so a just-uploaded or just-replaced photo shows up
// immediately in Upload Date / Last Edited instead of waiting up to 5min
// for the TTL to lapse. Same best-effort auth pattern as lr-uuid-remap.
app.post('/api/lr-cache-bust', async (req, res) => {
  const apiKey = req.headers['x-api-key'];
  if (!apiKey) return res.status(401).json({ error: 'missing api key' });
  const ok = await validateImmichApiKey(apiKey);
  if (!ok) return res.status(401).json({ error: 'invalid api key' });
  bustUploadSweepCache();
  console.log('lr-cache-bust: full-sweep cache dropped');
  res.json({ ok: true });
});

// Immich proxy - search photos. Queries Immich's filename index AND the
// local title index in parallel; merges results so a search for "curtains"
// finds the photo whose IPTC title is Curtains even if the filename is
// 2024-05-13_M7_036.jpg. Title index is built by background backfill.
app.get('/api/immich/search', requireAuth, async (req, res) => {
  const { q } = req.query;
  if (!q || !q.trim()) return res.json([]);
  try {
    const [immichData, titleHits] = await Promise.all([
      fetch(`${IMMICH_URL}/search/metadata`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': IMMICH_KEY },
        body: JSON.stringify({ originalFileName: q, size: 20, visibility: 'timeline' })
      }).then(r => r.json()).catch(() => ({ assets: { items: [] } })),
      Promise.resolve(searchTitleIndex(q))
    ]);
    const immichItems = (immichData.assets?.items || []).map(a => ({
      id: a.id,
      filename: a.originalFileName,
      title: _titleIndex.get(a.id)?.title || '',
      takenAt: a.fileCreatedAt,
      width: a.width,
      height: a.height
    }));
    const seenIds = new Set(immichItems.map(i => i.id));
    const titleOnly = titleHits.filter(t => !seenIds.has(t.id)).slice(0, 30);
    // Fetch full asset data for title-only matches so the UI gets thumbs etc.
    const titleAssets = await Promise.all(
      titleOnly.map(t =>
        fetch(`${IMMICH_URL}/assets/${t.id}`, { headers: { 'x-api-key': IMMICH_KEY } })
          .then(r => r.ok ? r.json() : null).catch(() => null)
      )
    );
    const titleItems = titleAssets.filter(Boolean).map(a => ({
      id: a.id,
      filename: a.originalFileName,
      title: _titleIndex.get(a.id)?.title || '',
      takenAt: a.fileCreatedAt,
      width: a.width,
      height: a.height
    }));
    res.json([...immichItems, ...titleItems]);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Immich proxy - get photo info
app.get('/api/immich/photo/:id', requireAuth, async (req, res) => {
  try {
    const response = await fetch(`${IMMICH_URL}/assets/${req.params.id}`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    const data = await response.json();
    // Title isn't in Immich's API. Prefer the title index (which is
    // authoritative when populated by the lr-immich plugin's POST
    // /api/lr-title — source: 'lr' — or a manual Library-tab edit —
    // source: 'manual'). Fall back to scanning JPEG bytes for assets
    // neither has touched (older uploads, non-LR sources).
    let title = '';
    const indexed = _titleIndex.get(req.params.id);
    if (indexed && (indexed.source === 'lr' || indexed.source === 'manual')) {
      title = indexed.title || '';
    } else {
      title = await fetchAssetTitle(req.params.id, data.updatedAt || data.fileModifiedAt);
    }
    res.json({
      id: data.id,
      filename: data.originalFileName,
      title: title || '',
      description: data.exifInfo?.description || '',
      make: data.exifInfo?.make || '',
      model: data.exifInfo?.model || '',
      lens: data.exifInfo?.lensModel || '',
      fNumber: data.exifInfo?.fNumber || '',
      shutterSpeed: data.exifInfo?.exposureTime || '',
      iso: data.exifInfo?.iso || '',
      takenAt: data.localDateTime || data.fileCreatedAt,
      latitude: data.exifInfo?.latitude || null,
      longitude: data.exifInfo?.longitude || null,
      city: data.exifInfo?.city || data.city || '',
      state: data.exifInfo?.state || data.state || '',
      country: data.exifInfo?.country || data.country || '',
      width: data.exifInfo?.exifImageWidth || '',
      height: data.exifInfo?.exifImageHeight || '',
      // Tag names from Immich (synced from LR keywords by the lr-immich plugin)
      tags: Array.isArray(data.tags) ? data.tags.map(t => t.name).filter(Boolean) : [],
      // People Immich recognised in the photo (face recognition), minus anyone
      // hidden in Immich. Unnamed people are kept so the row can count them.
      people: Array.isArray(data.people)
        ? data.people.filter(p => p && p.id && !p.isHidden).map(p => ({ id: p.id, name: p.name || '' }))
        : [],
      // Immich v3 replaced isArchived with visibility ('timeline' | 'archive' | …).
      isArchived: data.visibility === 'archive' || data.isArchived === true
    });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Map Immich asset → client payload with folded exif metadata
function mapAssetWithMeta(a) {
  const exif = a.exifInfo || {};
  return {
    id: a.id,
    originalFileName: a.originalFileName,
    fileCreatedAt: a.fileCreatedAt,
    createdAt: a.createdAt,
    localDateTime: a.localDateTime,
    description: exif.description || '',
    make: exif.make || '',
    model: exif.model || '',
    lens: exif.lensModel || '',
    fNumber: exif.fNumber || '',
    shutterSpeed: exif.exposureTime || '',
    iso: exif.iso || '',
    takenAt: a.localDateTime || a.fileCreatedAt || '',
    city: exif.city || a.city || '',
    state: exif.state || a.state || '',
    country: exif.country || a.country || '',
    width: exif.exifImageWidth || '',
    height: exif.exifImageHeight || '',
    // Tags come from Immich directly — `tags` is an array of {id,name,value,...}.
    // We forward just the names since that's all the UI needs.
    // No title here — that requires a JPEG-header EXIF read per asset which
    // would be way too expensive for a 500-item grid. Title is fetched
    // lazily in /api/immich/photo/:id (detail view) where the cost is fine.
    tags: Array.isArray(a.tags) ? a.tags.map(t => t.name).filter(Boolean) : [],
    isArchived: a.visibility === 'archive' || a.isArchived === true, // v3: visibility, not isArchived
    // Forwarded so the client can version thumbnail URLs (?v=updatedAt) — a
    // republish/replace bumps updatedAt, which auto-busts stale browser/SW
    // thumbnail caches. See thumbSrc() in app.js.
    updatedAt: a.updatedAt || ''
  };
}

// Immich proxy - recent uploads
// Upload sort uses windowed createdAfter by default (fast). Mode=full pages
// through everything and caches the sorted list (5 min) so users can find old
// photos uploaded recently — Immich's metadata search only sorts by
// fileCreatedAt, so a window-by-upload-time was the only way to surface fresh
// uploads of historical scans.
let _uploadSweepCache = null;
let _uploadSweepCachedAt = 0;
const UPLOAD_SWEEP_TTL_MS = 5 * 60 * 1000;
// Shared reset used by /api/lr-cache-bust (LR plugin, post-publish) and any
// Library-tab edit endpoint that changes title/tags — both make the cached
// full-sweep list stale until the 5min TTL lapses otherwise.
function bustUploadSweepCache() {
  _uploadSweepCache = null;
  _uploadSweepCachedAt = 0;
}
async function _fetchAllTimelineAssets() {
  const all = [];
  const pageSize = 1000;
  for (let p = 1; p <= 50; p++) {
    const r = await fetch(`${IMMICH_URL}/search/metadata`, {
      method: 'POST',
      headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ size: pageSize, page: p, visibility: 'timeline' })
    });
    const data = await r.json();
    const items = (data.assets && data.assets.items) || [];
    all.push(...items);
    if (items.length < pageSize) break;
  }
  return all;
}
async function _fetchTimelineSince(sinceIso, afterParam = 'createdAfter') {
  const all = [];
  const pageSize = 1000;
  for (let p = 1; p <= 10; p++) {
    const r = await fetch(`${IMMICH_URL}/search/metadata`, {
      method: 'POST',
      headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ size: pageSize, page: p, visibility: 'timeline', [afterParam]: sinceIso })
    });
    const data = await r.json();
    const items = (data.assets && data.assets.items) || [];
    all.push(...items);
    if (items.length < pageSize) break;
  }
  return all;
}
app.get('/api/immich/recent', requireAuth, async (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const size = parseInt(req.query.size) || 500;
  const sort = req.query.sort || 'upload';
  const dir = req.query.dir || 'desc';
  try {
    if (sort === 'taken') {
      const order = dir === 'asc' ? 'asc' : 'desc';
      const r = await fetch(`${IMMICH_URL}/search/metadata`, {
        method: 'POST',
        headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ size, page, order, visibility: 'timeline', type: 'IMAGE' })
      });
      const data = await r.json();
      const items = (data.assets && data.assets.items) || [];
      res.json({ assets: items.map(mapAssetWithMeta), total: data.assets?.total || 0 });
      return;
    }
    // sort === 'upload' or 'edited' — window (default) or full sweep.
    // 'edited' mirrors 'upload' exactly but keys off Immich's updatedAt
    // instead of createdAt — surfaces recently-republished photos (v3
    // copy-based replace bumps updatedAt on every edit) separately from
    // genuinely new uploads. _fetchAllTimelineAssets() isn't date-filtered,
    // so the SAME full-sweep cache serves both sorts; only the window-mode
    // fetch and the final sort key differ.
    const dateField = sort === 'edited' ? 'updatedAt' : 'createdAt';
    const afterParam = sort === 'edited' ? 'updatedAfter' : 'createdAfter';
    const mode = req.query.mode === 'full' ? 'full' : 'window';
    const windowDays = Math.max(1, Math.min(365, parseInt(req.query.windowDays) || 7));
    let pool;
    if (mode === 'full') {
      const now = Date.now();
      if (!_uploadSweepCache || (now - _uploadSweepCachedAt) > UPLOAD_SWEEP_TTL_MS) {
        _uploadSweepCache = await _fetchAllTimelineAssets();
        _uploadSweepCachedAt = now;
      }
      pool = _uploadSweepCache;
    } else {
      const since = new Date(Date.now() - windowDays * 86400e3).toISOString();
      pool = await _fetchTimelineSince(since, afterParam);
    }
    pool = pool.slice().sort((a, b) => dir === 'asc'
      ? new Date(a[dateField]) - new Date(b[dateField])
      : new Date(b[dateField]) - new Date(a[dateField]));
    const startIdx = (page - 1) * size;
    const slice = pool.slice(startIdx, startIdx + size);
    res.json({
      assets: slice.map(mapAssetWithMeta),
      total: pool.length,
      mode,
      windowDays: mode === 'window' ? windowDays : null
    });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Immich proxy - thumbnail
app.get('/api/immich/thumb/:id', requireAuth, async (req, res) => {
  // Mid-size: server-resized 1200px / q80 (~150-300 KB), disk-cached.
  // Used as the second tier of the detail-view progressive chain.
  if (req.query.size === 'small') {
    const tag = await _shareCacheTagFor(req.params.id);
    const cachePath = tag
      ? path.join(THUMB_CACHE_DIR, `${req.params.id}-small-${tag}.jpg`)
      : null;
    if (cachePath && fs.existsSync(cachePath)) {
      res.set('Content-Type', 'image/jpeg');
      res.set('Cache-Control', 'private, max-age=86400');
      res.set('X-Cache', 'HIT');
      return res.sendFile(cachePath);
    }
    try {
      const upstream = await fetch(`${IMMICH_URL}/assets/${req.params.id}/thumbnail?size=preview`, {
        headers: { 'x-api-key': IMMICH_KEY }
      });
      if (!upstream.ok) {
        return res.status(upstream.status).send('upstream ' + upstream.status);
      }
      const buf = Buffer.from(await upstream.arrayBuffer());
      const out = await sharp(buf, { failOn: 'none' })
        .resize({ width: 1800, height: 1800, fit: 'inside', withoutEnlargement: true })
        .withMetadata()
        .jpeg({ quality: 80, mozjpeg: true })
        .toBuffer();
      // Atomic write: tmp + rename — survives concurrent generations.
      if (cachePath) {
        try {
          const tmp = cachePath + '.tmp';
          fs.writeFileSync(tmp, out);
          fs.renameSync(tmp, cachePath);
        } catch (e) {
          console.warn('thumb-small cache write failed:', e.message);
        }
      }
      res.set('Content-Type', 'image/jpeg');
      res.set('Content-Length', out.length);
      res.set('Cache-Control', 'private, max-age=86400');
      res.set('X-Cache', 'MISS');
      res.send(out);
    } catch (e) {
      console.error('thumb-small resize error:', e);
      res.status(500).json({ error: e.message });
    }
    return;
  }

  // Default: pass through Immich's native thumbnail / preview.
  try {
    const size = req.query.size === 'preview' ? 'preview' : 'thumbnail';
    const response = await fetch(`${IMMICH_URL}/assets/${req.params.id}/thumbnail?size=${size}`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    res.set('Content-Type', response.headers.get('content-type'));
    res.set('Cache-Control', 'private, max-age=86400');
    response.body.pipe(res);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Immich proxy - person face thumbnail (for the People filter avatar grid)
app.get('/api/immich/person-thumb/:id', requireAuth, async (req, res) => {
  try {
    const response = await fetch(`${IMMICH_URL}/people/${req.params.id}/thumbnail`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    if (!response.ok) {
      console.warn('person-thumb upstream error:', req.params.id, response.status);
      return res.status(response.status).send('upstream ' + response.status);
    }
    res.set('Content-Type', response.headers.get('content-type'));
    res.set('Cache-Control', 'private, max-age=86400');
    response.body.pipe(res);
  } catch(e) {
    console.error('person-thumb proxy error:', req.params.id, e.message);
    res.status(500).json({ error: e.message });
  }
});

// ---- Naming faces from Darkroom (v1.5.135) ------------------------------
// Immich finds faces and groups them into people, but only its own UI can
// name them. These endpoints let the photo detail view do it in place, all
// through the Immich API (people data only; never deletes faces or photos).

async function immichJson(method, urlPath, body) {
  const r = await fetch(`${IMMICH_URL}${urlPath}`, {
    method,
    headers: { 'x-api-key': IMMICH_KEY, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
  if (!r.ok) {
    const msg = (data && data.message) || `Immich ${method} ${urlPath} → ${r.status}`;
    throw Object.assign(new Error(Array.isArray(msg) ? msg.join('; ') : msg), { status: r.status });
  }
  return data;
}

// Photos where Immich found faces but nobody is named yet: every face is
// either not grouped into a person at all (these never show on Immich's
// People page) or in an unnamed group, and strangers already hidden in Immich
// are left out. Immich's API can't answer this, so it's one read-only query
// on Immich's database through the least-privilege darkroom_svc role (needs
// SELECT on the columns below; see CHANGELOG 1.5.135).
let _ownerId = null;
async function immichOwnerId() {
  if (!_ownerId) _ownerId = (await immichJson('GET', '/users/me')).id;
  return _ownerId;
}
const UNNAMED_FACES_SQL = `
  SELECT a.id
  FROM asset a
  JOIN asset_face af ON af."assetId" = a.id AND af."deletedAt" IS NULL AND af."isVisible"
  LEFT JOIN person p ON p."personGroupId" = af."personGroupId" AND p."ownerId" = a."ownerId"
  WHERE a."ownerId" = $1 AND a."deletedAt" IS NULL AND a.visibility IN ('timeline', 'archive')
  GROUP BY a.id, a."localDateTime"
  HAVING NOT coalesce(bool_or(p.name <> '' AND NOT p."isHidden"), false)
     AND bool_or(af."personGroupId" IS NULL OR (coalesce(p.name, '') = '' AND NOT p."isHidden"))
  ORDER BY a."localDateTime" DESC`;

app.get('/api/immich/unnamed-faces', requireAuth, async (req, res) => {
  const pool = getImmichDbPool();
  if (!pool) return res.status(503).json({ error: 'Immich database access is not set up (.immich-db-creds.json).' });
  try {
    const ownerId = await immichOwnerId();
    const { rows } = await pool.query(UNNAMED_FACES_SQL, [ownerId]);
    const ids = rows.map(r => r.id);
    // Full asset records for the grid (exif folded in), 8 at a time.
    const assets = new Array(ids.length);
    let next = 0;
    async function worker() {
      while (next < ids.length) {
        const i = next++;
        try { assets[i] = await immichJson('GET', `/assets/${ids[i]}`); } catch (e) { assets[i] = null; }
      }
    }
    await Promise.all(Array.from({ length: Math.min(8, ids.length) }, worker));
    const list = assets.filter(Boolean).map(mapAssetWithMeta);
    res.json({ assets: list, total: list.length });
  } catch (e) {
    const denied = /permission denied/i.test(e.message);
    res.status(denied ? 503 : 500).json({ error: denied ? 'Darkroom\'s database role can\'t read faces yet (see CHANGELOG 1.5.135).' : e.message });
  }
});

// Which of these photos already have a named person ("Hide named photos" in
// the People panel filters any search with it). Same read-only darkroom_svc
// access as the list above; hidden people don't count as named.
const NAMED_CHECK_SQL = `
  SELECT DISTINCT af."assetId" AS id
  FROM asset_face af
  JOIN person p ON p."personGroupId" = af."personGroupId" AND p."ownerId" = $1
  WHERE af."assetId" = ANY($2::uuid[]) AND af."deletedAt" IS NULL AND af."isVisible"
    AND p.name <> '' AND NOT p."isHidden"`;

app.post('/api/immich/named-check', requireAuth, async (req, res) => {
  const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.filter(id => /^[0-9a-f-]{36}$/i.test(id)) : [];
  if (!ids.length) return res.json({ named: [] });
  if (ids.length > 2000) return res.status(400).json({ error: 'Too many ids (max 2000)' });
  const pool = getImmichDbPool();
  if (!pool) return res.status(503).json({ error: 'Immich database access is not set up (.immich-db-creds.json).' });
  try {
    const { rows } = await pool.query(NAMED_CHECK_SQL, [await immichOwnerId(), ids]);
    res.json({ named: rows.map(r => r.id) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Every face in one photo, with its box (for the crop) and person.
app.get('/api/immich/faces/:assetId', requireAuth, async (req, res) => {
  try {
    const faces = await immichJson('GET', `/faces?id=${encodeURIComponent(req.params.assetId)}`);
    const out = (faces || []).map(f => ({
      id: f.id,
      box: { x1: f.boundingBoxX1, y1: f.boundingBoxY1, x2: f.boundingBoxX2, y2: f.boundingBoxY2, w: f.imageWidth, h: f.imageHeight },
      person: f.person ? { id: f.person.id, name: f.person.name || '', isHidden: !!f.person.isHidden } : null,
    }));
    // An unnamed group can be named in one go, so say how many photos it covers.
    await Promise.all(out.filter(f => f.person && !f.person.name).map(async f => {
      try { f.person.photoCount = (await immichJson('GET', `/people/${f.person.id}/statistics`)).assets; } catch (e) {}
    }));
    res.json({ faces: out });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// A person Darkroom created a moment ago but couldn't give a face to would sit
// empty in Immich, so remove it — only if it really has no faces.
async function deleteEmptyNewPerson(personId) {
  try {
    const stats = await immichJson('GET', `/people/${personId}/statistics`);
    if (stats && stats.assets === 0) await immichJson('DELETE', `/people/${personId}`, {});
  } catch (e) {
    console.error('cleanup of empty new person failed:', personId, e.message);
  }
}

// Name a face. Note Immich's PUT /faces/{id} takes the PERSON id in the path
// and the face id in the body (1.5.135 had them swapped; Immich refused it).
// Picks the least surprising Immich action:
//   • personId given            → assign this face to that person
//   • name matches a person     → assign to them (or, with wholeGroup, merge
//                                 the face's unnamed group into them)
//   • new name + wholeGroup     → name the face's unnamed group
//   • new name otherwise        → create the person, assign this face
app.post('/api/immich/faces/:faceId/name', requireAuth, async (req, res) => {
  const faceId = req.params.faceId;
  const { personId = null, wholeGroup = false, currentPersonId = null } = req.body || {};
  const name = String((req.body || {}).name || '').trim();
  try {
    let result;
    if (personId) {
      await immichJson('PUT', `/faces/${personId}`, { id: faceId });
      result = { action: 'assigned', personId };
    } else {
      if (!name) return res.status(400).json({ error: 'name required' });
      const found = await immichJson('GET', `/people?withHidden=true&size=50&name=${encodeURIComponent(name)}`);
      const match = (found.people || []).find(p => (p.name || '').toLowerCase() === name.toLowerCase());
      if (match) {
        if (wholeGroup && currentPersonId && currentPersonId !== match.id) {
          // Ordered list, target first (POST /people/{id}/merge is deprecated since v3.2.1).
          await immichJson('POST', '/people/merge', { ids: [match.id, currentPersonId] });
          result = { action: 'merged', personId: match.id };
        } else {
          await immichJson('PUT', `/faces/${match.id}`, { id: faceId });
          result = { action: 'assigned', personId: match.id };
        }
        if (match.isHidden) await immichJson('PATCH', `/people/${match.id}`, { isHidden: false });
      } else if (wholeGroup && currentPersonId) {
        await immichJson('PATCH', `/people/${currentPersonId}`, { name, isHidden: false });
        result = { action: 'named-group', personId: currentPersonId };
      } else {
        const created = await immichJson('POST', '/people', { name });
        try {
          await immichJson('PUT', `/faces/${created.id}`, { id: faceId });
        } catch (e) {
          await deleteEmptyNewPerson(created.id);
          throw e;
        }
        result = { action: 'created', personId: created.id };
      }
    }
    refreshPeopleCache().catch(e => console.log('refresh-people after naming failed:', e.message));
    res.json({ ok: true, ...result });
  } catch (e) {
    console.error('name face failed:', faceId, e.message);
    res.status(e.status || 500).json({ error: e.message });
  }
});

// Add a face Immich didn't detect: the user drags a box on the photo and
// names it (Immich's own "+" face tool does the same call). Immich wants the
// box in the pixel space of the image the user drew on (imageWidth ×
// imageHeight), as integers, and an existing person — so the name resolves
// to an existing person first (any case), else a new person is created.
app.post('/api/immich/assets/:assetId/faces', requireAuth, async (req, res) => {
  const assetId = req.params.assetId;
  const { personId = null, box = {} } = req.body || {};
  const name = String((req.body || {}).name || '').trim();
  const nums = ['x', 'y', 'width', 'height', 'imageWidth', 'imageHeight'].map(k => Math.round(Number(box[k])));
  const [x, y, width, height, imageWidth, imageHeight] = nums;
  if (nums.some(n => !Number.isFinite(n)) || width < 2 || height < 2 || imageWidth < 1 || imageHeight < 1 ||
      x < 0 || y < 0 || x + width > imageWidth || y + height > imageHeight) {
    return res.status(400).json({ error: 'Invalid face box' });
  }
  if (!personId && !name) return res.status(400).json({ error: 'name required' });
  try {
    let pid = personId, action = 'assigned';
    if (!pid) {
      const found = await immichJson('GET', `/people?withHidden=true&size=50&name=${encodeURIComponent(name)}`);
      const match = (found.people || []).find(p => (p.name || '').toLowerCase() === name.toLowerCase());
      if (match) {
        pid = match.id;
        if (match.isHidden) await immichJson('PATCH', `/people/${match.id}`, { isHidden: false });
      } else {
        pid = (await immichJson('POST', '/people', { name })).id;
        action = 'created';
      }
    }
    try {
      await immichJson('POST', '/faces', { assetId, personId: pid, imageWidth, imageHeight, x, y, width, height });
    } catch (e) {
      if (action === 'created') await deleteEmptyNewPerson(pid);
      throw e;
    }
    refreshPeopleCache().catch(e => console.log('refresh-people after add face failed:', e.message));
    res.json({ ok: true, action, personId: pid });
  } catch (e) {
    console.error('add face failed:', assetId, e.message);
    res.status(e.status || 500).json({ error: e.message });
  }
});

// Hide one unnamed face (a stranger). Immich can only hide a person, not a
// face, so a face Immich never grouped gets a nameless, already-hidden person
// of its own. The face is looked up fresh, so a stale page can't hide someone
// who has been named since.
app.post('/api/immich/assets/:assetId/faces/:faceId/hide', requireAuth, async (req, res) => {
  const { assetId, faceId } = req.params;
  try {
    const faces = await immichJson('GET', `/faces?id=${encodeURIComponent(assetId)}`);
    const face = (faces || []).find(f => f.id === faceId);
    if (!face) return res.status(404).json({ error: 'That face is no longer on this photo' });
    let personId = face.person ? face.person.id : null;
    if (face.person && face.person.name) return res.status(409).json({ error: `This face is already named ${face.person.name}` });
    if (!face.person) {
      personId = (await immichJson('POST', '/people', { isHidden: true })).id;
      try {
        await immichJson('PUT', `/faces/${personId}`, { id: faceId });
      } catch (e) {
        await deleteEmptyNewPerson(personId);
        throw e;
      }
    } else if (!face.person.isHidden) {
      await immichJson('PATCH', `/people/${personId}`, { isHidden: true });
    }
    refreshPeopleCache().catch(e => console.log('refresh-people after hide failed:', e.message));
    res.json({ ok: true, personId });
  } catch (e) {
    console.error('hide face failed:', faceId, e.message);
    res.status(e.status || 500).json({ error: e.message });
  }
});

// Undo a hide from Darkroom.
app.post('/api/immich/people/:id/unhide', requireAuth, async (req, res) => {
  try {
    await immichJson('PATCH', `/people/${encodeURIComponent(req.params.id)}`, { isHidden: false });
    refreshPeopleCache().catch(e => console.log('refresh-people after unhide failed:', e.message));
    res.json({ ok: true });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// Hide an unnamed group of faces (strangers), as Immich's own Hide does.
// Pages loaded before 1.5.153 still call this one.
app.post('/api/immich/people/:id/hide', requireAuth, async (req, res) => {
  try {
    await immichJson('PATCH', `/people/${req.params.id}`, { isHidden: true });
    refreshPeopleCache().catch(e => console.log('refresh-people after hide failed:', e.message));
    res.json({ ok: true });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// Immich proxy - full image
app.get('/api/immich/original/:id', requireAuth, async (req, res) => {
  try {
    const response = await fetch(`${IMMICH_URL}/assets/${req.params.id}/original`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    res.set('Content-Type', response.headers.get('content-type'));
    response.body.pipe(res);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Immich proxy - preview-size JPEG (~1440px long edge, <1 MB).
// Used for the Web Share button so we don't try to share a multi-MB hi-res original
// (which iOS Safari rejects under navigator.canShare).
app.get('/api/immich/preview/:id', requireAuth, async (req, res) => {
  try {
    const size = req.query.size === 'thumbnail' ? 'thumbnail' : 'preview';
    const response = await fetch(`${IMMICH_URL}/assets/${req.params.id}/thumbnail?size=${size}`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    res.set('Content-Type', response.headers.get('content-type') || 'image/jpeg');
    response.body.pipe(res);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Immich proxy — sized download / share. Fetches the original from Immich on
// the local network (fast), then sharp-resizes + iterates JPEG quality to land
// in a target byte range per size preset. The Leica forum has a 2.7 MB upload
// limit, so 'large' is treated as a hard ceiling: the encoder retries with
// lower quality until output <= ceiling.
const SHARE_CACHE_DIR = '/data/share-cache';
const THUMB_CACHE_DIR = '/data/thumb-cache';
try { fs.mkdirSync(SHARE_CACHE_DIR, { recursive: true }); } catch(e) {}
try { fs.mkdirSync(THUMB_CACHE_DIR, { recursive: true }); } catch(e) {}

// The share cache only ever grew. Once at start and once a day, drop resized
// copies nobody has asked for in 90 days; they are remade on the next request.
// Only files with the exact cache name are touched.
const SHARE_CACHE_MAX_AGE_DAYS = 90;
const SHARE_CACHE_NAME = /^[0-9a-f-]{36}-(small|medium|large|forum)-\d+\.jpg$/;
async function pruneShareCache() {
  const cutoff = Date.now() - SHARE_CACHE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  let removed = 0, bytes = 0;
  try {
    for (const name of await fs.promises.readdir(SHARE_CACHE_DIR)) {
      if (!SHARE_CACHE_NAME.test(name)) continue;
      const file = path.join(SHARE_CACHE_DIR, name);
      try {
        const st = await fs.promises.stat(file);
        if (!st.isFile() || st.mtimeMs >= cutoff) continue;
        await fs.promises.unlink(file);
        removed++; bytes += st.size;
      } catch (e) { console.error('share cache: could not remove', name, e.message); }
    }
    if (removed) console.log(`share cache: removed ${removed} files unused for ${SHARE_CACHE_MAX_AGE_DAYS} days (${(bytes / 1048576).toFixed(0)} MB)`);
  } catch (e) { console.error('share cache cleanup failed:', e.message); }
}
setTimeout(pruneShareCache, 60 * 1000).unref();
setInterval(pruneShareCache, 24 * 60 * 60 * 1000).unref();

// Returns the asset's updatedAt as a compact filename-safe string (or null on error).
async function _shareCacheTagFor(assetId) {
  try {
    const r = await fetch(`${IMMICH_URL}/assets/${assetId}`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    if (!r.ok) return null;
    const a = await r.json();
    if (!a || !a.updatedAt) return null;
    return String(a.updatedAt).replace(/[-:.TZ]/g, '');
  } catch (e) {
    return null;
  }
}

const SHARE_TARGETS = {
  small:  { maxBytes:   500000, maxDim: 1200 },
  medium: { maxBytes:  1500000, maxDim: 2400 },
  large:  { maxBytes:  2700000, maxDim: 4200 },
  // Leica Forum: the forum fits uploads to 2480px then rejects anything still
  // over ~5 MP — so a full-size SQUARE (2480²=6.15 MP) fails while landscapes
  // (~4 MP) pass. Capping the long edge at 2048px keeps a square at 2048²=4.2 MP,
  // safely under that ceiling AND under the 2,500 kB size limit, for ANY aspect.
  forum:  { maxBytes:  2400000, maxDim: 2048 },
};

app.get('/api/immich/download/:id', requireAuth, async (req, res) => {
  const target = SHARE_TARGETS[req.query.size];
  if (!target) {
    // unknown size or 'xlarge' — stream the full original. (not cached)
    try {
      const r = await fetch(`${IMMICH_URL}/assets/${req.params.id}/original`, {
        headers: { 'x-api-key': IMMICH_KEY }
      });
      res.set('Content-Type', r.headers.get('content-type') || 'image/jpeg');
      r.body.pipe(res);
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
    return;
  }

  // Cache lookup. Cache key includes the asset's updatedAt so byte-changes in
  // Immich (LR republishes etc.) auto-invalidate. Old entries become orphans.
  const tag = await _shareCacheTagFor(req.params.id);
  const cachePath = tag
    ? path.join(SHARE_CACHE_DIR, `${req.params.id}-${req.query.size}-${tag}.jpg`)
    : null;

  if (cachePath && fs.existsSync(cachePath)) {
    const now = new Date();
    fs.promises.utimes(cachePath, now, now).catch(() => {}); // still in use: keep it another 90 days
    res.set('Content-Type', 'image/jpeg');
    res.set('X-Cache', 'HIT');
    return res.sendFile(cachePath);
  }

  try {
    const upstream = await fetch(`${IMMICH_URL}/assets/${req.params.id}/original`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    if (!upstream.ok) {
      return res.status(upstream.status).send('upstream ' + upstream.status);
    }
    const buf = Buffer.from(await upstream.arrayBuffer());

    const base = sharp(buf, { failOn: 'none' }).resize({
      width: target.maxDim,
      height: target.maxDim,
      fit: 'inside',
      withoutEnlargement: true,
    });

    // Quality-first encode: start at q=95 (highest sane quality with mozjpeg) and
    // only drop if the result exceeds the ceiling. No artificial lower bound — if a
    // smooth image lands well under target, that's the correct answer for that image.
    let q = 95, attempts = 0, out;
    while (attempts++ < 6) {
      out = await base.clone().withMetadata().jpeg({ quality: q, mozjpeg: true }).toBuffer();
      if (out.length <= target.maxBytes) break;
      if (q <= 50) break;
      q = Math.max(50, q - 5);
    }

    // Atomic write to cache (write tmp, rename) — survives concurrent generations.
    if (cachePath) {
      try {
        const tmp = cachePath + '.tmp';
        fs.writeFileSync(tmp, out);
        fs.renameSync(tmp, cachePath);
      } catch (e) {
        console.warn('share cache write failed:', e.message);
      }
    }

    res.set('Content-Type', 'image/jpeg');
    res.set('Content-Length', out.length);
    res.set('X-Encode-Quality', String(q));
    res.set('X-Encode-Attempts', String(attempts));
    res.set('X-Cache', 'MISS');
    res.send(out);
  } catch (e) {
    console.error('share resize error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Filter options cache
const FILTER_CACHE_FILE = '/data/filter-cache.json';

let filterCacheBuilding = false;

function loadFilterCache() {
  try { return JSON.parse(fs.readFileSync(FILTER_CACHE_FILE, 'utf8')); }
  catch(e) { return null; }
}

async function buildFilterCache() {
  if (filterCacheBuilding) return;
  filterCacheBuilding = true;
  console.log('Building filter cache...');
  const cameras = new Set();
  const lenses = new Set();
  const cities = new Set();
  const states = new Set();
  const films = new Set();
  let page = 1;
  while (true) {
    try {
      const r = await fetch(`${IMMICH_URL}/search/metadata`, {
        method: 'POST',
        headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ size: 250, page, visibility: 'timeline' })
      });
      const data = await r.json();
      const items = data.assets?.items || [];
      if (!items.length) break;
      for (const item of items) {
        try {
          const ar = await fetch(`${IMMICH_URL}/assets/${item.id}`, {
            headers: { 'x-api-key': IMMICH_KEY }
          });
          const asset = await ar.json();
          if (asset.exifInfo?.model) cameras.add(asset.exifInfo.model);
          if (asset.exifInfo?.lensModel) lenses.add(asset.exifInfo.lensModel);
          if (asset.exifInfo?.city) cities.add(asset.exifInfo.city);
          if (asset.exifInfo?.state) states.add(asset.exifInfo.state);
          // Film Type — descriptions follow "Camera | Film | Developer | Lens"
          // (segment 1 is reliably the film across all format variants, per the
          // 2026-07-14 full-library audit — see darkroom-film-type-filter-project memory).
          const filmSeg = asset.exifInfo?.description?.split('|')[1]?.trim();
          if (filmSeg) films.add(filmSeg);
        } catch(e) {}
        await new Promise(res => setTimeout(res, 20));
      }
      if (items.length < 250) break;
      page++;
    } catch(e) { break; }
  }
  // Fetch people from Immich
  let people = [];
  try {
    const pr = await fetch(`${IMMICH_URL}/people?withHidden=false&size=500`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    const pd = await pr.json();
    // Include unnamed (not-yet-tagged) faces too, sorted after named people —
    // lets Jacob browse/identify a detected-but-unlabeled face in Darkroom
    // before going to name them in Immich.
    people = (pd.people || [])
      .map(p => ({ name: p.name || '', id: p.id }))
      .sort((a, b) => (a.name ? 0 : 1) - (b.name ? 0 : 1));
  } catch(e) { console.log('People fetch failed:', e.message); }

  const cache = {
    cameras: [...cameras].filter(Boolean).sort(),
    lenses: [...lenses].filter(Boolean).sort(),
    cities: [...cities].filter(Boolean).sort(),
    states: [...states].filter(Boolean).sort(),
    films: [...films].filter(Boolean).sort(),
    people,
    builtAt: new Date().toISOString()
  };
  fs.writeFileSync(FILTER_CACHE_FILE, JSON.stringify(cache));
  filterCacheBuilding = false;
  console.log('Filter cache built:', cache.cameras.length, 'cameras,', cache.lenses.length, 'lenses,', cache.cities.length, 'cities,', cache.states.length, 'states,', cache.films.length, 'films,', people.length, 'people');
}

// Refresh just the people list from Immich (fast — single API call).
// Used by the Library "Full sweep" button to surface newly-tagged faces
// without a full filter-cache rebuild. Camera/lens/city stays cached.
async function refreshPeopleCache() {
  const cache = loadFilterCache() || { cameras: [], lenses: [], cities: [], states: [], films: [], people: [], builtAt: new Date().toISOString() };
  const pr = await fetch(`${IMMICH_URL}/people?withHidden=false&size=500`, {
    headers: { 'x-api-key': IMMICH_KEY }
  });
  const pd = await pr.json();
  cache.people = (pd.people || [])
    .map(p => ({ name: p.name || '', id: p.id }))
    .sort((a, b) => (a.name ? 0 : 1) - (b.name ? 0 : 1));
  fs.writeFileSync(FILTER_CACHE_FILE, JSON.stringify(cache));
  return cache.people.length;
}
app.post('/api/filters/refresh-people', requireAuth, async (req, res) => {
  try {
    const count = await refreshPeopleCache();
    console.log('People refreshed:', count);
    res.json({ ok: true, count });
  } catch (e) {
    console.log('refresh-people failed:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/immich/filter-options', requireAuth, async (req, res) => {
  const cache = loadFilterCache();
  if (!cache) {
    buildFilterCache();
    res.json({ cameras: [], lenses: [], cities: [], states: [], films: [], people: [], building: true });
  } else {
    const age = Date.now() - new Date(cache.builtAt).getTime();
    if (age > 24 * 60 * 60 * 1000 && !filterCacheBuilding) buildFilterCache();
    // Existing on-disk cache predates the `states`/`films` fields — default
    // them so those dropdowns don't error out until the next full rebuild.
    if (!cache.states) cache.states = [];
    if (!cache.films) cache.films = [];
    // If cache has no people, fetch them now and return with cache
    if (!cache.people) {
      try {
        const pr = await fetch(`${IMMICH_URL}/people?withHidden=false&size=500`, {
          headers: { 'x-api-key': IMMICH_KEY }
        });
        const pd = await pr.json();
        cache.people = (pd.people || [])
      .map(p => ({ name: p.name || '', id: p.id }))
      .sort((a, b) => (a.name ? 0 : 1) - (b.name ? 0 : 1));
      } catch(e) { cache.people = []; }
    }
    res.json(cache);
  }
});

// Scope for the two search endpoints below: the Analog library (timeline)
// by default, or one album when the Darkroom album view passes albumId. With
// albumIds and no visibility, Immich searches the album's timeline AND
// archived photos — the M11/Z8 albums are archived.
function searchScope(albumId) {
  return albumId ? { albumIds: [albumId] } : { visibility: 'timeline' };
}

// Server-side text search across metadata
app.post('/api/immich/text-search', requireAuth, async (req, res) => {
  const { query, size = 60, page = 1, model, lensModel, city, state, film, personId = null, albumId = null } = req.body;
  const scope = searchScope(albumId);
  try {
    const chips = {};
    if (model) chips.model = model;
    if (lensModel) chips.lensModel = lensModel;
    if (city) chips.city = city;
    if (state) chips.state = state;
    // Film Type is stored in the description field (segment 1 of the pipe-
    // delimited "Camera | Film | Developer | Lens" format), so it shares
    // Immich's `description` param with the free-text description search below.
    if (film) chips.description = film;
    if (personId) chips.personIds = [personId];
    const meta = (fields) => fetch(`${IMMICH_URL}/search/metadata`, {
      method: 'POST',
      headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ size, page, ...scope, ...chips, ...fields })
    });
    // Search across fields — skip fields already occupied by a chip filter
    const searches = [
      !chips.lensModel && meta({ lensModel: query }),
      meta({ make: query }),
      !chips.model && meta({ model: query }),
      !chips.city && meta({ city: query }),
      !chips.state && meta({ state: query }),
      !chips.description && meta({ description: query }),
      meta({ originalFileName: query }),
    ].filter(Boolean);

    const results = await Promise.all(searches.map(p => p.then(r => r.json()).catch(() => ({assets:{items:[]}}))));

    // Merge and deduplicate by id
    const seen = new Set();
    const items = [];
    for (const r of results) {
      for (const a of (r.assets?.items || [])) {
        if (!seen.has(a.id)) {
          seen.add(a.id);
          items.push(mapAssetWithMeta(a));
        }
      }
    }

    // Also match the local title index — IPTC ObjectName lives only in JPEG
    // headers and Immich's API doesn't expose it. The title index is built
    // by a background backfill in fetchAssetTitle.
    const titleHits = searchTitleIndex(query).filter(t => !seen.has(t.id));
    if (titleHits.length) {
      const titleAssets = await Promise.all(
        titleHits.slice(0, 30).map(t =>
          fetch(`${IMMICH_URL}/assets/${t.id}`, { headers: { 'x-api-key': IMMICH_KEY } })
            .then(r => r.ok ? r.json() : null).catch(() => null)
        )
      );
      const inAlbum = a => !albumId || (Array.isArray(a.albums) ? a.albums.some(al => al.id === albumId) : true);
      for (const a of titleAssets) {
        if (a && !seen.has(a.id) && inAlbum(a)) {
          seen.add(a.id);
          items.push(mapAssetWithMeta(a));
        }
      }
    }

    // Match tag names — find any tag whose name contains the query
    // (case-insensitive substring), then search by those tagIds. Lets
    // "trestle" find photos tagged "Trestle" or "trestle-railroad".
    try {
      const tagsR = await fetch(`${IMMICH_URL}/tags`, { headers: { 'x-api-key': IMMICH_KEY } });
      const allTags = await tagsR.json();
      const needle = query.toLowerCase();
      const matched = (Array.isArray(allTags) ? allTags : [])
        .filter(t => t.name && t.name.toLowerCase().includes(needle));
      if (matched.length) {
        const tagR = await fetch(`${IMMICH_URL}/search/metadata`, {
          method: 'POST',
          headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ tagIds: matched.map(t => t.id), size, page, ...scope })
        });
        const tagData = await tagR.json();
        for (const a of (tagData.assets?.items || [])) {
          if (!seen.has(a.id)) {
            seen.add(a.id);
            items.push(mapAssetWithMeta(a));
          }
        }
      }
    } catch(e) { /* tag search is additive — failure is non-fatal */ }

    res.json({ assets: items, total: items.length });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Smart search (CLIP)
app.post('/api/immich/smart-search', requireAuth, async (req, res) => {
  const { query, size = 60, page = 1, model, lensModel, city, state, film, personId = null, albumId = null } = req.body;
  try {
    const body = { query, size, page, ...searchScope(albumId) };
    if (model) body.model = model;
    if (lensModel) body.lensModel = lensModel;
    if (city) body.city = city;
    if (state) body.state = state;
    if (film) body.description = film;
    if (personId) body.personIds = [personId];
    const r = await fetch(`${IMMICH_URL}/search/smart`, {
      method: 'POST',
      headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await r.json();
    const items = (data.assets && data.assets.items) || [];
    res.json({ assets: items.map(mapAssetWithMeta)});
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Multi-field combined search (for filter chips AND logic)
app.post('/api/immich/combined-search', requireAuth, async (req, res) => {
  const { cameras = [], lenses = [], cities = [], states = [], films = [], unknowns = [], personId = null, size = 60, page = 1 } = req.body;
  try {
    // For unknown chips, detect category by trying each field and seeing which returns results
    let resolvedCameras = [...cameras];
    let resolvedLenses = [...lenses];
    let resolvedCities = [...cities];
    let resolvedStates = [...states];
    let resolvedFilms = [...films];

    if (unknowns.length) {
      await Promise.all(unknowns.map(async chip => {
        const searches = [
          { field: 'model', body: { size: 1, page: 1, model: chip, visibility: 'timeline' } },
          { field: 'lensModel', body: { size: 1, page: 1, lensModel: chip, visibility: 'timeline' } },
          { field: 'city', body: { size: 1, page: 1, city: chip, visibility: 'timeline' } },
          { field: 'state', body: { size: 1, page: 1, state: chip, visibility: 'timeline' } },
          { field: 'description', body: { size: 1, page: 1, description: chip, visibility: 'timeline' } },
        ];
        for (const s of searches) {
          const r = await fetch(`${IMMICH_URL}/search/metadata`, {
            method: 'POST',
            headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify(s.body)
          });
          const d = await r.json();
          if ((d.assets?.items || []).length > 0) {
            if (s.field === 'model') resolvedCameras.push(chip);
            else if (s.field === 'lensModel') resolvedLenses.push(chip);
            else if (s.field === 'city') resolvedCities.push(chip);
            else if (s.field === 'state') resolvedStates.push(chip);
            else if (s.field === 'description') resolvedFilms.push(chip);
            break;
          }
        }
      }));
    }

    const cameraList = resolvedCameras.length ? resolvedCameras : [null];
    const lensList = resolvedLenses.length ? resolvedLenses : [null];
    const cityList = resolvedCities.length ? resolvedCities : [null];
    const stateList = resolvedStates.length ? resolvedStates : [null];
    const filmList = resolvedFilms.length ? resolvedFilms : [null];

    const searches = [];
    for (const cam of cameraList) {
      for (const lens of lensList) {
        for (const city of cityList) {
          for (const st of stateList) {
            for (const film of filmList) {
              const body = { size, page, type: 'IMAGE', visibility: 'timeline' };
              if (cam) body.model = cam;
              if (lens) body.lensModel = lens;
              if (city) body.city = city;
              if (st) body.state = st;
              if (film) body.description = film;
              if (personId) body.personIds = [personId];
              searches.push(body);
            }
          }
        }
      }
    }

    const results = await Promise.all(searches.map(body =>
      fetch(`${IMMICH_URL}/search/metadata`, {
        method: 'POST',
        headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }).then(r => r.json()).then(d => (d.assets && d.assets.items) || []).catch(() => [])
    ));

    const seen = new Set();
    const items = [];
    for (const result of results) {
      for (const a of result) {
        if (!seen.has(a.id)) {
          seen.add(a.id);
          items.push(mapAssetWithMeta(a));
        }
      }
    }
    res.json({ assets: items, total: items.length });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Tag search — find all Immich assets carrying a given tag (by name).
// LR keywords sync to Immich tags via the lr-immich plugin; clicking a
// tag chip in the library detail view hits this endpoint to filter the
// library grid to other photos sharing that tag.
//
// Two-step on the Immich side:
//   1. GET /api/tags to resolve name → tagId
//   2. POST /search/metadata with tagIds:[tagId]
app.post('/api/immich/tag-search', requireAuth, async (req, res) => {
  const { tag, size = 60, page = 1 } = req.body;
  if (!tag) return res.json({ assets: [], total: 0 });
  try {
    const tagsR = await fetch(`${IMMICH_URL}/tags`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    const allTags = await tagsR.json();
    const match = (Array.isArray(allTags) ? allTags : []).find(t => t.name === tag);
    if (!match) return res.json({ assets: [], total: 0 });

    const r = await fetch(`${IMMICH_URL}/search/metadata`, {
      method: 'POST',
      headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tagIds: [match.id], size, page, visibility: 'timeline' })
    });
    const data = await r.json();
    const items = (data.assets && data.assets.items) || [];
    res.json({
      assets: items.map(mapAssetWithMeta),
      total: data.assets?.total || items.length
    });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Library-tab tag editing — writes REAL Immich tags (unlike Prints'
// print.tags[], which is a Darkroom-local field with no relationship to
// Immich at all). Immich is the tag source of truth here, matching how the
// lr-immich plugin already treats it on the LR→Immich direction (mirror
// semantics: add links a tag, remove unlinks it — never deletes the tag
// entity itself, so it survives for other photos still using it).
//
// Normalization: match case-insensitively against existing tag NAMES
// (Immich tag-name uniqueness is itself case-insensitive) before creating,
// so "Trestle" reuses an existing "trestle" tag instead of forking a
// duplicate. Matched/created by "name" (the leaf), not "value" (the full
// "/"-hierarchical path the lr-immich plugin keys by) — deliberately
// simpler, since Jacob's tagging convention never puts "/" in a keyword
// (see feedback-film-metadata-exiftool-direct-write.md), so name and value
// are equivalent in practice for every tag this app will ever write.
async function fetchImmichTags() {
  const r = await fetch(`${IMMICH_URL}/tags`, { headers: { 'x-api-key': IMMICH_KEY } });
  const data = await r.json();
  return Array.isArray(data) ? data : [];
}

async function resolveOrCreateTagId(desiredName) {
  const normalized = desiredName.trim().toLowerCase();
  const all = await fetchImmichTags();
  const existing = all.find(t => (t.name || '').toLowerCase() === normalized);
  if (existing) return existing.id;
  const r = await fetch(`${IMMICH_URL}/tags`, {
    method: 'POST',
    headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: normalized })
  });
  const created = await r.json().catch(() => null);
  if (!r.ok || !created || !created.id) {
    throw new Error(`tag create failed (status=${r.status}): ${JSON.stringify(created)}`);
  }
  return created.id;
}

// Immich's bulk PUT /tags/{id}/assets can return HTTP 200 with a per-item
// [{id, success, error}] array even when the individual link failed (e.g.
// already-linked, not-found) — status alone isn't a reliable success check,
// so both the HTTP status AND the per-item result (when present) are
// verified before this is reported as a success. Previously neither was
// checked at all, so a failed link silently logged/responded as "added"
// (see CHANGELOG v1.5.105 — this is what dropped "rodinal" from a batch
// paste while individual adds of the same tag worked).
app.post('/api/library-tags/:id/add', requireAuth, async (req, res) => {
  const assetId = req.params.id;
  const { tag } = req.body || {};
  if (!tag || typeof tag !== 'string' || !tag.trim()) return res.status(400).json({ error: 'tag required' });
  const normalized = tag.trim().toLowerCase();
  try {
    const tagId = await resolveOrCreateTagId(tag);
    const linkRes = await fetch(`${IMMICH_URL}/tags/${tagId}/assets`, {
      method: 'PUT',
      headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [assetId] })
    });
    const linkBody = await linkRes.json().catch(() => null);
    const item = Array.isArray(linkBody) ? linkBody.find(x => x && x.id === assetId) : null;
    // Immich reports an already-linked tag as {success:false, error:'duplicate'}
    // with HTTP 200 — that's a no-op (goal already achieved), not a real
    // failure, so it's treated as success. Any other per-item error still
    // surfaces as a genuine failure.
    const linked = linkRes.ok && (!Array.isArray(linkBody) || (item && (item.success !== false || item.error === 'duplicate')));
    if (!linked) {
      throw new Error(`tag link failed (status=${linkRes.status}): ${JSON.stringify(linkBody)}`);
    }
    bustUploadSweepCache();
    console.log(`library-tags: asset=${assetId} add="${normalized}"`);
    res.json({ ok: true, tag: normalized });
  } catch (e) {
    console.error(`library-tags: asset=${assetId} add="${normalized}" FAILED: ${e.message}`);
    res.status(500).json({ error: e.message });
  }
});

// Batch add — links every tag in a pasted list with ONE Immich call (PUT
// /tags/assets {tagIds, assetIds}) instead of one /add call per tag. Each
// per-tag link makes Immich rewrite the asset's tag list and queue its own
// SidecarWrite job; several in quick succession race (immich#32306: an
// earlier job unlocks 'tags' while a newer change is still waiting, and
// the follow-up metadata extraction then deletes the newer tag even though
// its link call returned success). The bulk endpoint updates the asset's
// tags once and queues a single SidecarWrite, so there is nothing to race.
// Tag creation (POST /tags) doesn't touch any asset, so creating the
// missing ones one by one first is safe. Immich answers {count} = newly
// linked rows (already-linked tags are skipped, not errors), so there is
// no per-tag result to check — a non-2xx fails the whole link step.
app.post('/api/library-tags/:id/add-batch', requireAuth, async (req, res) => {
  const assetId = req.params.id;
  const raw = (req.body || {}).tags;
  if (!Array.isArray(raw)) return res.status(400).json({ error: 'tags array required' });
  const names = [...new Set(raw.filter(t => typeof t === 'string').map(t => t.trim().toLowerCase()).filter(Boolean))];
  if (!names.length) return res.status(400).json({ error: 'tags array required' });
  const failed = [];
  const resolved = []; // [{ tag, id }]
  try {
    const all = await fetchImmichTags();
    const byName = new Map(all.map(t => [(t.name || '').toLowerCase(), t.id]));
    for (const name of names) {
      let id = byName.get(name);
      if (!id) {
        const r = await fetch(`${IMMICH_URL}/tags`, {
          method: 'POST',
          headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name })
        });
        const created = await r.json().catch(() => null);
        if (!r.ok || !created || !created.id) {
          console.error(`library-tags: asset=${assetId} batch create "${name}" FAILED (status=${r.status}): ${JSON.stringify(created)}`);
          failed.push(name);
          continue;
        }
        id = created.id;
      }
      resolved.push({ tag: name, id });
    }
    let added = [];
    if (resolved.length) {
      const linkRes = await fetch(`${IMMICH_URL}/tags/assets`, {
        method: 'PUT',
        headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ tagIds: resolved.map(x => x.id), assetIds: [assetId] })
      });
      const linkBody = await linkRes.json().catch(() => null);
      if (!linkRes.ok) {
        throw new Error(`bulk tag link failed (status=${linkRes.status}): ${JSON.stringify(linkBody)}`);
      }
      added = resolved.map(x => x.tag);
      bustUploadSweepCache();
      console.log(`library-tags: asset=${assetId} add-batch [${added.join(', ')}] newlyLinked=${linkBody && linkBody.count}`);
    }
    res.json({ ok: failed.length === 0, added, failed });
  } catch (e) {
    console.error(`library-tags: asset=${assetId} add-batch [${names.join(', ')}] FAILED: ${e.message}`);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/library-tags/:id/remove', requireAuth, async (req, res) => {
  const assetId = req.params.id;
  const { tag } = req.body || {};
  if (!tag || typeof tag !== 'string') return res.status(400).json({ error: 'tag required' });
  try {
    const normalized = tag.trim().toLowerCase();
    const all = await fetchImmichTags();
    const existing = all.find(t => (t.name || '').toLowerCase() === normalized);
    if (!existing) return res.json({ ok: true, tag: normalized }); // nothing to unlink
    await fetch(`${IMMICH_URL}/tags/${existing.id}/assets`, {
      method: 'DELETE',
      headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [assetId] })
    });
    bustUploadSweepCache();
    console.log(`library-tags: asset=${assetId} remove="${normalized}"`);
    res.json({ ok: true, tag: normalized });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Person/face search
app.post('/api/immich/person-search', requireAuth, async (req, res) => {
  const { personId, size = 60, page = 1 } = req.body;
  try {
    const r = await fetch(`${IMMICH_URL}/search/metadata`, {
      method: 'POST',
      headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ personIds: [personId], size, page, visibility: 'timeline' })
    });
    const data = await r.json();
    const items = (data.assets && data.assets.items) || [];
    res.json({ assets: items.map(mapAssetWithMeta), total: data.assets?.total || 0 });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Reverse geocode
app.get('/api/geocode', requireAuth, async (req, res) => {
  const { lat, lon } = req.query;
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}&format=json`, {
      headers: { 'User-Agent': 'darkroom-log/1.0' }
    });
    const data = await r.json();
    const addr = data.address || {};
    const location = [addr.suburb || addr.neighbourhood || addr.city_district, addr.city || addr.town || addr.village, addr.state].filter(Boolean).join(', ');
    res.json({ location });
  } catch(e) {
    res.json({ location: '' });
  }
});

// Prints CRUD
app.get('/api/prints', requireAuth, (req, res) => {
  const data = loadData();
  data.forEach(p => {
    if (p.sessions && p.sessions.length > 1) {
      p.sessions.sort((a, b) => Number(b.id) - Number(a.id));
    }
  });
  res.json(data);
});

app.get('/api/prints/:immichId', requireAuth, (req, res) => {
  const data = loadData();
  const prints = data.filter(p => p.immichId === req.params.immichId);
  res.json(prints);
});

app.post('/api/prints', requireAuth, (req, res) => {
  const data = loadData();
  const print = {
    id: Date.now().toString(),
    immichId: req.body.immichId,
    filename: req.body.filename,
    title: req.body.title,
    date: req.body.date || new Date().toISOString().split('T')[0],
    sessions: req.body.sessions || [],
    createdAt: new Date().toISOString()
  };
  data.push(print);
  saveData(data);
  res.json(print);
});

app.put('/api/prints/:id', requireAuth, (req, res) => {
  const data = loadData();
  const idx = data.findIndex(p => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  data[idx] = { ...data[idx], ...req.body, id: req.params.id };
  saveData(data);
  res.json(data[idx]);
});

app.post('/api/prints/:id/sessions', requireAuth, (req, res) => {
  const data = loadData();
  const idx = data.findIndex(p => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const session = {
    id: Date.now().toString(),
    date: req.body.date || new Date().toISOString().split('T')[0],
    enlarger: req.body.enlarger,
    lens: req.body.lens,
    paper: req.body.paper,
    printSize: req.body.printSize,
    paperSize: req.body.paperSize,
    developer: req.body.developer,
    technique: req.body.technique,
    grade: req.body.grade,
    gradeOO: req.body.gradeOO,
    grade5: req.body.grade5,
    gradeLow: req.body.gradeLow,
    gradeHigh: req.body.gradeHigh,
    filterY: req.body.filterY,
    filterM: req.body.filterM,
    diaphragm: req.body.diaphragm,
    fStop: req.body.fStop,
    time: req.body.time,
    dodgeBurn: req.body.dodgeBurn,
    notes: req.body.notes
  };
  data[idx].sessions = data[idx].sessions || [];
  data[idx].sessions.push(session);
  saveData(data);
  res.json(session);
});

app.delete('/api/prints/:id/sessions/:sessionId', requireAuth, (req, res) => {
  const data = loadData();
  const idx = data.findIndex(p => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  data[idx].sessions = data[idx].sessions.filter(s => s.id !== req.params.sessionId);
  saveData(data);
  res.json({ success: true });
});

app.delete('/api/prints/:id', requireAuth, (req, res) => {
  let data = loadData();
  data = data.filter(p => p.id !== req.params.id);
  saveData(data);
  res.json({ success: true });
});

// ── ALBUMS ──────────────────────────────────────────────────────────────────

// GET all albums
app.get('/api/albums', requireAuth, (req, res) => res.json(loadAlbums()));

// POST create album
app.post('/api/albums', requireAuth, (req, res) => {
  const albums = loadAlbums();
  const { title } = req.body;
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
  let slug = slugify(title);
  // ensure unique slug
  if (albums.find(a => a.slug === slug)) slug = slug + '-' + id.slice(-4);
  const now = new Date().toISOString();
  const album = { id, title, slug, assets: [], createdAt: now, updatedAt: now };
  albums.push(album);
  saveAlbums(albums);
  res.json(album);
});

// PUT update album (title, assets order)
app.put('/api/albums/:id', requireAuth, (req, res) => {
  const albums = loadAlbums();
  const idx = albums.findIndex(a => a.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const { title, assets, slideshowSettings, updateSlug } = req.body;
  if (title !== undefined) {
    albums[idx].title = title;
    // The slug is the public /album/<slug> URL (also used by the lakatua.me
    // embed), so a rename must NOT change it unless the caller explicitly opts
    // in — otherwise existing share links/embeds silently 404.
    if (updateSlug) {
      let slug = slugify(title);
      if (albums.find((a, i) => i !== idx && a.slug === slug)) slug = slug + '-' + req.params.id.slice(-4);
      albums[idx].slug = slug;
    }
  }
  if (assets !== undefined) albums[idx].assets = assets;
  if (slideshowSettings !== undefined) albums[idx].slideshowSettings = slideshowSettings;
  // Bump updatedAt on any edit (rename, reorder, add/remove photos, slideshow
  // settings) so the Albums tab can sort by "recently updated".
  albums[idx].updatedAt = new Date().toISOString();
  saveAlbums(albums);
  res.json(albums[idx]);
});

// DELETE album
app.delete('/api/albums/:id', requireAuth, (req, res) => {
  let albums = loadAlbums();
  albums = albums.filter(a => a.id !== req.params.id);
  saveAlbums(albums);
  res.json({ success: true });
});

// Permanently delete assets (bypass trash) — must be before /:id to avoid Express param shadowing
app.delete('/api/immich/assets/permanent', requireAuth, async (req, res) => {
  try {
    const { ids = [] } = req.body;
    const r = await fetch(`${IMMICH_URL}/assets`, {
      method: 'DELETE',
      headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, force: true })
    });
    if (!r.ok) return res.status(r.status).json({ error: 'Immich permanent delete failed' });
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Move Immich asset to trash (force: false = 30-day soft delete)
app.delete('/api/immich/assets/:id', requireAuth, async (req, res) => {
  try {
    const r = await fetch(`${IMMICH_URL}/assets`, {
      method: 'DELETE',
      headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [req.params.id], force: false })
    });
    if (!r.ok) return res.status(r.status).json({ error: 'Immich delete failed' });
    // Also remove from any local albums
    const albums = loadAlbums();
    albums.forEach(a => { a.assets = a.assets.filter(id => id !== req.params.id); });
    saveAlbums(albums);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PUBLIC album view (no auth)
app.get('/api/public/album/:slug', (req, res) => {
  const albums = loadAlbums();
  const album = albums.find(a => a.slug === req.params.slug);
  if (!album) return res.status(404).json({ error: 'Not found' });
  res.json({ id: album.id, title: album.title, slug: album.slug, assets: album.assets, cover: album.cover || album.assets[0] || null, slideshowSettings: album.slideshowSettings || {} });
});

// PUBLIC thumbnail proxy (no auth) - needed for public album view
app.get('/api/public/thumb/:id', async (req, res) => {
  try {
    // Grid cells request ?size=thumbnail (small WebP, ~10-40 KB) so the shared
    // album view doesn't pull ~600 KB previews per cell on cellular. Default
    // stays preview — the slideshow bg, lightbox preview stage and embed-hero
    // all rely on the larger ~1440px image.
    const size = req.query.size === 'thumbnail' ? 'thumbnail' : 'preview';
    const r = await fetch(`${IMMICH_URL}/assets/${req.params.id}/thumbnail?size=${size}`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    res.set('Content-Type', r.headers.get('content-type') || 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=2592000');
    r.body.pipe(res);
  } catch(e) { res.status(500).end(); }
});

// PUBLIC forum-embed proxy — clean .jpg URL for BBCode [img] tags (Fred
// Miranda, etc.). Filename pattern is <assetId>.jpg so any forum's image
// detector recognizes it. Stable across Immich share-key rotations because
// the proxy holds the admin API key server-side; only Immich asset_id needs
// to stay constant for the URL to survive. Built to replace Flickr embeds
// that were being broken by platform-side secret rotations.
app.get('/embed/:filename', async (req, res) => {
  // Accept both <id>.jpg and <id>-<width>.jpg. Filename-based sizing avoids
  // forum BBCode parsers that truncate URLs at "?" (Fred Miranda does this:
  // ?w=800 leaks outside the [img] tag). Query string still works as backup.
  const m = req.params.filename.match(/^([0-9a-f-]{32,36})(?:-(\d{3,4}))?\.jpe?g$/i);
  if (!m) return res.status(400).send('bad filename');
  const id = m[1];
  // Default 1600px. The old Flickr "_b" 1024 came from a 2048px LR export
  // (2× downscale → minimal blur). Our pipeline pulls 6800+px originals, so
  // 1024 = 6.7× downscale, soft. 1600 = 4.3× downscale, retains detail
  // naturally with only invisible sharpening. Override via filename suffix
  // (<id>-1024.jpg, <id>-2048.jpg) or ?w= query. Capped at 2400.
  let width = parseInt(m[2] || req.query.w, 10);
  if (!Number.isFinite(width) || width < 100 || width > 2400) width = 1600;
  try {
    // Fetch the ORIGINAL from Immich, not /thumbnail?size=preview. Immich's
    // preview is itself a downscaled lossy JPEG (~1440px); resizing that to
    // 1024 compounds two rounds of resampling + recompression and the embed
    // ends up soft. Pulling the original means sharp does a single high-
    // quality downscale. Cache-Control headers below mean the cost is paid
    // once per asset; subsequent forum hits are CDN-served.
    const r = await fetch(`${IMMICH_URL}/assets/${id}/original`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    if (!r.ok) return res.status(r.status).end();
    const buf = Buffer.from(await r.arrayBuffer());
    // Size-conditional output sharpening (three tiers). Source ~6800px:
    //   - width ≤ 1200 → 5.7×+ downscale. Apply max USM (sigma=0.9, m1=0,
    //     m2=3). Closest LR analog: "Sharpen for Screen — Standard." Picked
    //     0.9 over 1.0 after side-by-side: 1.0 just edged into "processed"
    //     territory on high-contrast edges; 0.9 holds the line.
    //   - 1200 < width ≤ 1280 → 5.3× downscale. Flickr-style mild USM
    //     (sigma=0.5, m1=0, m2=2). Same recipe Flickr uses on its "_b" 1024
    //     size — visible edges, no halos. Keeps existing 1280 renders stable.
    //   - width > 1280 (1400, 1600, 2048, 2400) → ≤4.9× downscale; lanczos3
    //     produces clean edges naturally and any USM reads as "processed."
    // m1=0 across both sharpening tiers means flat areas (skies, OOF foliage)
    // are not sharpened, so no grain crunch. Quality 95 + mozjpeg + 4:4:4
    // chroma preserve post-resize detail. sRGB ICC for color-accurate view.
    let pipeline = sharp(buf, { failOn: 'none' })
      .resize({ width, withoutEnlargement: true, kernel: 'lanczos3' });
    if (width <= 1200) {
      pipeline = pipeline.sharpen({ sigma: 0.9, m1: 0, m2: 3 });
    } else if (width <= 1280) {
      pipeline = pipeline.sharpen({ sigma: 0.5, m1: 0, m2: 2 });
    }
    const out = await pipeline
      .withMetadata({ icc: 'srgb' })
      .jpeg({ quality: 95, mozjpeg: true, chromaSubsampling: '4:4:4' })
      .toBuffer();
    res.set('Content-Type', 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
    res.end(out);
  } catch(e) { res.status(502).end(); }
});

// PUBLIC original proxy (no auth)
app.get('/api/public/original/:id', async (req, res) => {
  try {
    const r = await fetch(`${IMMICH_URL}/assets/${req.params.id}/original`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    res.set('Content-Type', r.headers.get('content-type') || 'image/jpeg');
    r.body.pipe(res);
  } catch(e) { res.status(500).end(); }
});

// PUBLIC display-sized variant (no auth) — for slideshow body. Pulls the
// Immich original and downscales via sharp. Default 1920px; width can be
// encoded in the filename as <uuid>-<width>.jpg (preferred — keeps the URL
// extension `.jpg` so Cloudflare edge-caches it) or as ?w= query (fallback).
// Slideshow JS adapts width to network conditions, so good wifi → 1920
// (~600KB), poor wifi → 1280 or 960 (~150-300KB). Originals stay on
// /api/public/original/:id for the lightbox + zoom view where pixel-peeping
// matters.
//
// Cache-key matters here: Cloudflare's default cacheable-asset rules key off
// file extension. A path like /api/public/display/<uuid>-1920.jpg gets a CF
// edge HIT after the first viewer warms it; /api/public/display/<uuid>?w=
// would bypass CF cache and re-run sharp on every request.
//
// Quality/chroma tuned slightly looser than /embed (q88, 4:2:0) since slide
// duration is too short for pixel-peeping and bytes-on-wire is the constraint.
//
// v1.5.70: in-memory LRU variant cache + in-flight dedupe. Without it, every
// cache-missing client (new browser, CF edge miss, incognito) paid the full
// original-fetch + sharp resize (~1.1s solo, ~3.5s when the slideshow's
// look-ahead preloads run concurrently) PER IMAGE — first-pass slideshows
// looked lumpy because each swap arrived late by a different amount. Now the
// pipeline runs once per id+width per 24h; everyone else gets buffer replay.
const _dispCache = new Map();      // key "id-width" -> { buf, ts } (Map = insertion-ordered, oldest first)
const _dispInFlight = new Map();   // key -> Promise<Buffer> (dedupes concurrent generation)
let _dispCacheBytes = 0;
const DISP_CACHE_MAX_BYTES = 128 * 1024 * 1024;  // ~200 variants at 1920px
const DISP_CACHE_TTL_MS = 24 * 60 * 60 * 1000;   // matches Cache-Control max-age

function _dispCacheGet(key) {
  const e = _dispCache.get(key);
  if (!e) return null;
  if (Date.now() - e.ts > DISP_CACHE_TTL_MS) {
    _dispCache.delete(key);
    _dispCacheBytes -= e.buf.length;
    return null;
  }
  // LRU bump: re-insert so eviction walks true least-recently-used order
  _dispCache.delete(key);
  _dispCache.set(key, e);
  return e.buf;
}
function _dispCachePut(key, buf) {
  const old = _dispCache.get(key);
  if (old) { _dispCacheBytes -= old.buf.length; _dispCache.delete(key); }
  _dispCache.set(key, { buf, ts: Date.now() });
  _dispCacheBytes += buf.length;
  while (_dispCacheBytes > DISP_CACHE_MAX_BYTES && _dispCache.size > 1) {
    const k = _dispCache.keys().next().value;
    _dispCacheBytes -= _dispCache.get(k).buf.length;
    _dispCache.delete(k);
  }
}

app.get('/api/public/display/:filename', async (req, res) => {
  const m = req.params.filename.match(/^([0-9a-f-]{32,36})(?:-(\d{3,4}))?\.jpe?g$/i);
  if (!m) return res.status(400).send('bad filename');
  const id = m[1];
  let width = parseInt(m[2] || req.query.w, 10);
  if (!Number.isFinite(width) || width < 480 || width > 2400) width = 1920;
  const key = `${id}-${width}`;
  try {
    let out = _dispCacheGet(key);
    const hit = !!out;
    if (!out) {
      let p = _dispInFlight.get(key);
      if (!p) {
        p = (async () => {
          const r = await fetch(`${IMMICH_URL}/assets/${id}/original`, {
            headers: { 'x-api-key': IMMICH_KEY }
          });
          if (!r.ok) { const err = new Error('immich ' + r.status); err.status = r.status; throw err; }
          const buf = Buffer.from(await r.arrayBuffer());
          let pipeline = sharp(buf, { failOn: 'none' })
            .resize({ width, withoutEnlargement: true, kernel: 'lanczos3' });
          if (width <= 1200) {
            pipeline = pipeline.sharpen({ sigma: 0.8, m1: 0, m2: 3 });
          } else if (width <= 1600) {
            pipeline = pipeline.sharpen({ sigma: 0.5, m1: 0, m2: 2 });
          }
          return pipeline
            .withMetadata({ icc: 'srgb' })
            .jpeg({ quality: 88, mozjpeg: true, chromaSubsampling: '4:2:0' })
            .toBuffer();
        })();
        _dispInFlight.set(key, p);
        p.finally(() => _dispInFlight.delete(key)).catch(() => {});
      }
      out = await p;
      if (!_dispCache.has(key)) _dispCachePut(key, out);
    }
    res.set('Content-Type', 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
    res.set('X-Disp-Cache', hit ? 'hit' : 'miss');
    res.end(out);
  } catch(e) { res.status(e.status || 502).end(); }
});

// PUBLIC photo metadata (no auth) - for public album description display
app.get('/api/public/photo/:id', async (req, res) => {
  try {
    const r = await fetch(`${IMMICH_URL}/assets/${req.params.id}`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    const data = await r.json();
    const exif = data.exifInfo || {};
    // Title comes from JPEG IPTC ObjectName (Immich's API doesn't expose it).
    // fetchAssetTitle is cached by id+updatedAt so subsequent slideshow
    // ticks across the same asset hit cache.
    const title = await fetchAssetTitle(req.params.id, data.updatedAt || data.fileModifiedAt);
    res.json({
      title: title || '',
      description: exif.description || '',
      make: exif.make || '',
      model: exif.model || '',
      lens: exif.lensModel || '',
      fNumber: exif.fNumber || '',
      shutterSpeed: exif.exposureTime || '',
      iso: exif.iso || '',
      focalLength: exif.focalLength || '',
      takenAt: data.localDateTime || data.fileCreatedAt || '',
      city: exif.city || '',
      state: exif.state || '',
      country: exif.country || ''
    });
  } catch(e) { res.json({ description: '', title: '' }); }
});

// Serve public album page
app.get('/album/:slug', async (req, res) => {
  // Tell Cloudflare + browsers not to edge-cache the HTML so meta-tag /
  // script-tag updates land immediately. The JS/CSS files referenced
  // FROM this HTML are still cache-busted via ?v=N suffixes.
  res.set('Cache-Control', 'no-cache, must-revalidate');
  const albums = loadAlbums();
  const album = albums.find(a => a.slug === req.params.slug);
  const html = fs.readFileSync(path.join(__dirname, 'public', 'album.html'), 'utf8');
  if (!album) return res.send(html);
  const base = `https://${req.get('host')}`;
  const coverId = album.cover || album.assets[0];

  const imgTags = [];
  if (coverId) {
    const url = `${base}/api/public/thumb/${coverId}`;
    imgTags.push(`<meta property="og:image" content="${url}">`);
    imgTags.push(`<meta property="og:image:secure_url" content="${url}">`);
    imgTags.push(`<meta property="og:image:type" content="image/jpeg">`);
    try {
      const r = await fetch(`${IMMICH_URL}/assets/${coverId}`, {
        headers: { 'x-api-key': IMMICH_KEY },
        signal: AbortSignal.timeout(2000)
      });
      const data = await r.json();
      const w = data.exifInfo?.exifImageWidth;
      const h = data.exifInfo?.exifImageHeight;
      if (w && h) {
        imgTags.push(`<meta property="og:image:width" content="${w}">`);
        imgTags.push(`<meta property="og:image:height" content="${h}">`);
        imgTags.push(`<meta property="og:image:alt" content="${album.title}">`);
      }
    } catch(e) {}
  }

  const tags = [
    `<meta property="og:type" content="website">`,
    `<meta property="og:url" content="${base}/album/${album.slug}">`,
    `<meta property="og:title" content="${album.title}">`,
    `<meta property="og:description" content="View the full album on Darkroom Log">`,
    ...imgTags,
    `<meta name="twitter:card" content="summary_large_image">`,
  ].filter(Boolean).join('\n');
  res.send(html.replace('</head>', `${tags}\n</head>`));
});

// Sitemap for search engines
app.get('/sitemap.xml', (req, res) => {
  const base = `https://${req.get('host')}`;
  const albums = loadAlbums();
  let lastmod;
  try { lastmod = fs.statSync(ALBUMS_FILE).mtime.toISOString().slice(0, 10); } catch(e) {}
  const urls = [
    { loc: `${base}/`, priority: '1.0' },
    ...albums.map(a => ({ loc: `${base}/album/${a.slug}`, priority: '0.8' }))
  ];
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map(u => `  <url>
    <loc>${u.loc}</loc>${lastmod ? `\n    <lastmod>${lastmod}</lastmod>` : ''}
    <priority>${u.priority}</priority>
  </url>`).join('\n')}
</urlset>`;
  res.set('Content-Type', 'application/xml');
  res.send(xml);
});



// List music files
app.get('/api/albums/music-list', requireAuth, (req, res) => {
  const dir = '/music';
  try {
    fs.mkdirSync(dir, { recursive: true });
    const files = [];
    const scan = (d, prefix) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, entry.name);
        const rel = prefix ? prefix + '/' + entry.name : entry.name;
        if (entry.isDirectory()) scan(full, rel);
        else if (entry.name.match(/\.(mp3|m4a|ogg|wav|flac)$/i)) files.push(rel);
      }
    };
    scan(dir, '');
    res.json({ files: files.sort() });
  } catch(e) { res.json({ files: [] }); }
});

// Upload music for slideshow
app.post('/api/albums/music', requireAuth, uploadMusic.single('music'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' });
  res.json({ filename: req.file.filename });
});

// Serve music file (public - needed for shared slideshows)
app.get('/api/albums/music/*', (req, res) => {
  const filename = req.params[0];
  const file = path.join('/music', filename);
  if (!fs.existsSync(file)) return res.status(404).end();
  res.sendFile(file);
});

// ── IMMICH ALBUMS (browse Immich albums including archived assets) ──────────

app.get('/api/immich/immich-albums', requireAuth, async (req, res) => {
  try {
    const r = await fetch(`${IMMICH_URL}/albums`, { headers: { 'x-api-key': IMMICH_KEY } });
    const data = await r.json();
    res.json(data);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/immich/immich-albums/:id', requireAuth, async (req, res) => {
  try {
    const r = await fetch(`${IMMICH_URL}/albums/${req.params.id}`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    const data = await r.json();
    // Immich (as of v3.1.0) no longer inlines `assets` on GET /albums/:id —
    // only assetCount comes back. Assets now have to be pulled separately via
    // /search/metadata's albumIds filter, paginated with its own page/nextPage
    // cursor (unrelated to assetCount). withExif:true feeds the album view's
    // Camera/Lens/State/City dropdowns, withPeople:true its People filter.
    const assets = [];
    let page = 1;
    let guard = 0;
    while (page && guard++ < 50) {
      const sr = await fetch(`${IMMICH_URL}/search/metadata`, {
        method: 'POST',
        headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ albumIds: [req.params.id], size: 1000, page, withExif: true, withPeople: true })
      });
      const sdata = await sr.json();
      if (!sr.ok) {
        console.error(`[immich-albums/${req.params.id}] search/metadata page ${page} -> ${sr.status}:`, JSON.stringify(sdata).slice(0, 500));
        break;
      }
      assets.push(...(sdata.assets?.items || []));
      page = sdata.assets?.nextPage ? Number(sdata.assets.nextPage) : null;
    }
    data.assets = assets;
    res.json(data);
  } catch(e) {
    console.error(`[immich-albums/${req.params.id}] error:`, e);
    res.status(500).json({ error: e.message });
  }
});

// Create a new Immich album and optionally add assets to it
app.post('/api/immich/immich-albums', requireAuth, async (req, res) => {
  try {
    const { albumName, assetIds = [] } = req.body;
    const r = await fetch(`${IMMICH_URL}/albums`, {
      method: 'POST',
      headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ albumName, assetIds })
    });
    if (!r.ok) return res.status(r.status).json({ error: 'Immich create album failed' });
    const data = await r.json();
    res.json(data);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Fetch all archived assets
app.get('/api/immich/archived', requireAuth, async (req, res) => {
  try {
    const r = await fetch(`${IMMICH_URL}/search/metadata`, {
      method: 'POST',
      headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ visibility: 'archive', size: 1000, page: 1 })
    });
    const data = await r.json();
    res.json({ assets: data.assets?.items || [] });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Fetch trashed assets via timeline API (search/metadata doesn't support trash visibility)
app.get('/api/immich/trash', requireAuth, async (req, res) => {
  try {
    const bucketsR = await fetch(`${IMMICH_URL}/timeline/buckets?isTrashed=true&size=1000`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    const buckets = await bucketsR.json();
    const assetArrays = await Promise.all(buckets.map(async bucket => {
      const r = await fetch(`${IMMICH_URL}/timeline/bucket?isTrashed=true&timeBucket=${bucket.timeBucket}&size=1000`, {
        headers: { 'x-api-key': IMMICH_KEY }
      });
      const data = await r.json();
      const ids = data.id || [];
      const createdAts = data.fileCreatedAt || [];
      return ids.map((id, i) => ({ id, fileCreatedAt: createdAts[i], createdAt: createdAts[i] }));
    }));
    res.json({ assets: assetArrays.flat() });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Restore assets from trash
app.post('/api/immich/assets/restore-trash', requireAuth, async (req, res) => {
  try {
    const { ids = [] } = req.body;
    const r = await fetch(`${IMMICH_URL}/trash/restore/assets`, {
      method: 'POST',
      headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids })
    });
    if (!r.ok) return res.status(r.status).json({ error: 'Immich restore from trash failed' });
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});


// Delete an Immich album (does not delete assets from library)
app.delete('/api/immich/immich-albums/:id', requireAuth, async (req, res) => {
  try {
    const r = await fetch(`${IMMICH_URL}/albums/${req.params.id}`, {
      method: 'DELETE',
      headers: { 'x-api-key': IMMICH_KEY }
    });
    if (!r.ok) return res.status(r.status).json({ error: 'Immich delete album failed' });
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Add assets to an existing Immich album
app.put('/api/immich/immich-albums/:id/assets', requireAuth, async (req, res) => {
  try {
    const { ids = [] } = req.body;
    const r = await fetch(`${IMMICH_URL}/albums/${req.params.id}/assets`, {
      method: 'PUT',
      headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids })
    });
    if (!r.ok) return res.status(r.status).json({ error: 'Immich add assets failed' });
    const data = await r.json();
    res.json(data);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Remove assets from an Immich album (does not delete assets from library)
app.delete('/api/immich/immich-albums/:id/assets', requireAuth, async (req, res) => {
  try {
    const { ids = [] } = req.body;
    const r = await fetch(`${IMMICH_URL}/albums/${req.params.id}/assets`, {
      method: 'DELETE',
      headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids })
    });
    if (!r.ok) return res.status(r.status).json({ error: 'Immich remove assets failed' });
    const data = await r.json();
    res.json(data);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Archive assets — hides them from the main library (visibility: 'archive').
// Immich v3 dropped `isArchived` from PUT /assets and silently ignores it
// (still 204), so from the v3 upgrade until v1.5.125 Archive did nothing:
// the photo vanished from the screen and came back on refresh.
// Immich's bulk-update endpoint returns 204 No Content with an empty body, so
// calling r.json() on it throws "Unexpected end of JSON input" — that was
// landing us in the catch → 500, which the client surfaced as "Archive failed"
// even though the archive on the Immich side actually succeeded. End the
// response with 204 instead of trying to parse a body that isn't there.
app.put('/api/immich/assets/archive', requireAuth, async (req, res) => {
  try {
    const { ids = [] } = req.body;
    const r = await fetch(`${IMMICH_URL}/assets`, {
      method: 'PATCH',
      headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, visibility: 'archive' })
    });
    if (!r.ok) return res.status(r.status).json({ error: 'Immich archive failed' });
    // The Analog "All" view reads a 5-min full-sweep cache; without this a
    // refresh inside that window brought archived photos straight back.
    bustUploadSweepCache();
    res.status(204).end();
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Restore assets from archive (visibility: 'timeline'). Same 204-no-body shape as
// archive above — don't try to parse the response.
app.put('/api/immich/assets/restore', requireAuth, async (req, res) => {
  try {
    const { ids = [] } = req.body;
    const r = await fetch(`${IMMICH_URL}/assets`, {
      method: 'PATCH',
      headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, visibility: 'timeline' })
    });
    if (!r.ok) return res.status(r.status).json({ error: 'Immich restore failed' });
    bustUploadSweepCache();
    res.status(204).end();
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Settings: get configured Immich album IDs (UI overrides env var IMMICH_ALBUMS)
app.get('/api/settings/immich-albums', requireAuth, (req, res) => {
  const settings = loadSettings();
  const envAlbums = process.env.IMMICH_ALBUMS
    ? process.env.IMMICH_ALBUMS.split(',').map(s => s.trim()).filter(Boolean)
    : [];
  res.json({ albums: settings.immichAlbums !== undefined ? settings.immichAlbums : envAlbums });
});

app.post('/api/settings/immich-albums', requireAuth, (req, res) => {
  const settings = loadSettings();
  settings.immichAlbums = req.body.albums || [];
  saveSettings(settings);
  res.json({ success: true });
});

// Tag & Caption generator — see ~/Desktop/tag-generation-spec.md for the
// output spec this implements. Camera/film/location fields are resolved
// deterministically (lib/tag-format.js + lib/gear-catalog.js); the only
// model call is ranking the photo's existing tags by search value and
// (optionally) suggesting tags the photo shows but weren't manually tagged.
//
// Keyed by Immich asset ID (not print ID) so it works from both the Prints
// tab (print.tags, editable in Darkroom) and the Library tab (Immich's own
// tags, LR-synced, read-only here) — same underlying photo either way.
// Result is cached in generated-tags.json so reopening either view is free.
const GENERATED_TAGS_FILE = '/data/generated-tags.json';
function loadGeneratedTagsStore() {
  try { return JSON.parse(fs.readFileSync(GENERATED_TAGS_FILE, 'utf8')); }
  catch (e) { return {}; }
}
function saveGeneratedTagsStore(store) {
  fs.writeFileSync(GENERATED_TAGS_FILE, JSON.stringify(store, null, 2));
}

// Shared title brief for rankTagsWithAI and suggestTitleOnly. Asks for a
// batch rather than one idea, deliberately mixed between the photo's tags
// and what's visible in the frame — tags carry things the image alone can't
// (place names, landmarks, the subject's name), the frame carries the look.
const TITLE_COUNT = 5;
function titleBrief(hasTitle) {
  return `Suggest ${TITLE_COUNT} different short, evocative titles for the photo in the style of a Flickr post ` +
    `title — 2-4 words each, concrete and specific (e.g. "Steel Quills", "Empty Schoolyard", "Deck Ironwork"). ` +
    `Draw on both sources: at least two should build on the tags (a place, landmark, subject or theme they ` +
    `name), and at least two should come from what's actually visible in the frame (shapes, light, texture, ` +
    `gesture). Make them genuinely different from each other, not variations of one phrase. Never generic ` +
    `("Untitled", "Street Scene", "Nice Photo").` +
    (hasTitle ? ` The photo already has a title (given above); these are alternatives, so don't repeat it.` : '');
}
function cleanTitles(arr, exclude = []) {
  const seen = new Set(exclude.map(t => t.trim().toLowerCase()).filter(Boolean));
  const out = [];
  for (const t of Array.isArray(arr) ? arr : []) {
    if (typeof t !== 'string') continue;
    const v = t.trim();
    if (!v || seen.has(v.toLowerCase())) continue;
    seen.add(v.toLowerCase());
    out.push(v);
  }
  return out.slice(0, TITLE_COUNT);
}

// Black-and-white check for digital frames (an M11 file can be either), so
// their Flickr/Instagram tags can say so. Measured on the preview: a grey
// image has R≈G≈B everywhere, so the average channel spread stays near 0.
async function isMonochrome(jpegBuffer) {
  try {
    const { data, info } = await sharp(jpegBuffer).resize(64, 64, { fit: 'inside' }).raw()
      .toBuffer({ resolveWithObject: true });
    let spread = 0;
    for (let i = 0; i < data.length; i += info.channels) {
      spread += Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]);
    }
    return spread / (data.length / info.channels) < 4;
  } catch (e) {
    return false;
  }
}

// Opening line of both prompts: the model is told what it's looking at.
function photoKindIntro(digital) {
  return digital
    ? `This is a digital photograph (${digital.camera}) being tagged for posting to Flickr, Instagram and Lomography.`
    : `This is a scanned black-and-white or color film photograph being tagged for posting to ` +
      `Lomography, Flickr, and Instagram — communities of film photographers.`;
}

const TAG_RANK_SCHEMA = {
  type: 'object',
  properties: {
    rankedTags: { type: 'array', items: { type: 'string' } },
    suggestedTags: { type: 'array', items: { type: 'string' } },
    suggestedTitles: { type: 'array', items: { type: 'string' } },
  },
  required: ['rankedTags', 'suggestedTags', 'suggestedTitles'],
  additionalProperties: false,
};

async function rankTagsWithAI({ imageBase64, title, camera, film, city, state, tags, digital }) {
  if (!anthropic) throw new Error('ANTHROPIC_API_KEY not configured');
  const context = [
    title ? `Title: ${title}` : null,
    digital ? `Camera: ${digital.camera}` : (camera ? `Camera: ${camera}` : null),
    digital && digital.lens ? `Lens: ${digital.lens}` : null,
    film ? `Film: ${film}` : null,
    (city || state) ? `Location: ${[city, state].filter(Boolean).join(', ')}` : null,
    tags.length ? `Existing tags: ${tags.join(', ')}` : 'Existing tags: (none)',
  ].filter(Boolean).join('\n');

  // Most of Jacob's library has no manual tags at all — when that's true,
  // suggestions become the primary tag source (see the endpoint below), so
  // ask for a fuller set instead of just gap-filling a handful.
  const suggestionCount = tags.length ? '3-5' : '6-10';
  const suggestionPurpose = tags.length
    ? `for things clearly visible in the photo that aren't already covered by an existing tag`
    : `covering the photo's subject, activity, mood, and any identifiable landmark — there are no existing tags, so this list is what the photo will be tagged with`;

  const response = await anthropic.messages.create({
    model: 'claude-sonnet-5',
    max_tokens: 1024,
    output_config: {
      effort: 'low',
      format: { type: 'json_schema', schema: TAG_RANK_SCHEMA },
    },
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: imageBase64 } },
        {
          type: 'text',
          text: `${photoKindIntro(digital)} ` +
            `${context}\n\n` +
            `1. Reorder "Existing tags" by how likely a real person would search for this photo using that ` +
            `term on those platforms — most valuable/most-searched first. Return every existing tag, just ` +
            `reordered (don't drop any). Return an empty list if there are no existing tags.\n` +
            `2. Separately, suggest ${suggestionCount} short tags (1-3 words each) ${suggestionPurpose}. ` +
            `Do not suggest camera, lens, film, or generic tags like "photo", "film photography" or ` +
            `"digital photography" — those ` +
            `are added automatically elsewhere. If nothing meaningful applies, return an empty list.\n` +
            `3. ${titleBrief(!!title)} If there are no existing tags, use the tags you suggested in step 2 ` +
            `as the tag source.`,
        },
      ],
    }],
  });

  if (response.stop_reason === 'refusal') throw new Error('Model declined the request');
  const textBlock = response.content.find(b => b.type === 'text');
  const parsed = JSON.parse(textBlock.text);
  return {
    rankedTags: Array.isArray(parsed.rankedTags) ? parsed.rankedTags : tags,
    suggestedTags: Array.isArray(parsed.suggestedTags) ? parsed.suggestedTags : [],
    suggestedTitles: cleanTitles(parsed.suggestedTitles, [title]),
  };
}

const TITLE_ONLY_SCHEMA = {
  type: 'object',
  properties: { suggestedTitles: { type: 'array', items: { type: 'string' } } },
  required: ['suggestedTitles'],
  additionalProperties: false,
};

// Lighter sibling of rankTagsWithAI for the title-only "regenerate" button —
// same image + context, but skips the tag-ranking/suggestion work entirely
// (smaller schema, smaller max_tokens) since the caller only wants a new
// batch of title ideas, not a full re-generation of captions/tags.
// previousSuggestions is passed so back-to-back regenerates don't just
// return the same ideas.
async function suggestTitleOnly({ imageBase64, title, camera, film, city, state, tags, digital, previousSuggestions = [] }) {
  if (!anthropic) throw new Error('ANTHROPIC_API_KEY not configured');
  const context = [
    title ? `Current title: ${title}` : null,
    digital ? `Camera: ${digital.camera}` : (camera ? `Camera: ${camera}` : null),
    film ? `Film: ${film}` : null,
    (city || state) ? `Location: ${[city, state].filter(Boolean).join(', ')}` : null,
    tags.length ? `Tags: ${tags.join(', ')}` : null,
    previousSuggestions.length ? `Previous suggestions (give different ideas, don't repeat these): ${previousSuggestions.join('; ')}` : null,
  ].filter(Boolean).join('\n');

  const response = await anthropic.messages.create({
    model: 'claude-sonnet-5',
    max_tokens: 512,
    output_config: {
      effort: 'low',
      format: { type: 'json_schema', schema: TITLE_ONLY_SCHEMA },
    },
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: imageBase64 } },
        {
          type: 'text',
          text: `${photoKindIntro(digital)}\n${context}\n\n` + titleBrief(!!title),
        },
      ],
    }],
  });

  if (response.stop_reason === 'refusal') throw new Error('Model declined the request');
  const textBlock = response.content.find(b => b.type === 'text');
  const parsed = JSON.parse(textBlock.text);
  return cleanTitles(parsed.suggestedTitles, [title, ...previousSuggestions]);
}

// Cached result only — used to populate the panel on open without regenerating.
app.get('/api/generate-tags/:assetId', requireAuth, (req, res) => {
  const store = loadGeneratedTagsStore();
  const cached = store[req.params.assetId];
  if (!cached) return res.status(404).json({ error: 'Not generated yet' });
  res.json(cached);
});

// title/tags come from the caller — the Prints tab passes print.title/print.tags
// (Darkroom's own editable tags), the Library tab passes the Immich asset's
// title/tags (LR-synced, read-only here). Everything else (description, city,
// state, the image itself) is fetched from Immich here since both callers
// share the same underlying asset.
app.post('/api/generate-tags/:assetId', requireAuth, async (req, res) => {
  try {
    const assetId = req.params.assetId;
    const title = req.body.title || '';
    // Workflow keywords (m11-immich, flickr-pool …) aren't about the photo;
    // dropping them first also lets a photo tagged only with them count as
    // untagged, so the model's suggestions become its tags.
    const tags = (Array.isArray(req.body.tags) ? req.body.tags : []).filter(t => !tagFormat.isWorkflowTag(t));

    const assetRes = await fetch(`${IMMICH_URL}/assets/${assetId}`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    const asset = await assetRes.json();
    const description = asset.exifInfo?.description || '';
    const city = asset.exifInfo?.city || '';
    const state = asset.exifInfo?.state || '';
    const { camera, film } = tagFormat.parseDescription(description);

    const imgRes = await fetch(`${IMMICH_URL}/assets/${assetId}/thumbnail?size=preview`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    const imageBuffer = Buffer.from(await imgRes.arrayBuffer());
    const imageBase64 = imageBuffer.toString('base64');
    // null for film scans (description carries the gear); for digital frames
    // the camera/lens come from EXIF and the B&W check from the pixels.
    const digital = tagFormat.digitalInfo({
      description,
      model: asset.exifInfo?.model,
      lens: asset.exifInfo?.lensModel,
      monochrome: description.includes('|') ? false : await isMonochrome(imageBuffer),
    });

    let rankedTags = tags;
    let suggestedTags = [];
    let suggestedTitles = [];
    try {
      const ai = await rankTagsWithAI({ imageBase64, title, camera, film, city, state, tags, digital });
      rankedTags = ai.rankedTags;
      suggestedTags = ai.suggestedTags;
      suggestedTitles = ai.suggestedTitles;
    } catch (e) {
      console.error('generate-tags AI ranking failed, falling back to entry order:', e.message);
    }

    // Most photos have no manual tags at all — without this, Lomography (and
    // effectively Flickr/Instagram's subject/location slot) would render
    // empty for the majority of the library. suggestedTags still comes back
    // separately so they can be committed as real tags via the "+" chips.
    if (!tags.length && suggestedTags.length) {
      rankedTags = suggestedTags;
    }

    const filterCache = loadFilterCache() || { cities: [] };
    const outputs = tagFormat.generateAll({
      title,
      description,
      tags,
      rankedTags,
      city,
      state,
      knownCities: filterCache.cities || [],
      digital,
    });

    // rankedTags (and digital, for the camera/lens/B&W) are cached so a later
    // title edit can rebuild the captions without another model call (see
    // the /retitle endpoint below).
    const generatedTags = { ...outputs, rankedTags, suggestedTags, suggestedTitles, digital, generatedAt: new Date().toISOString() };
    const store = loadGeneratedTagsStore();
    store[assetId] = generatedTags;
    saveGeneratedTagsStore(store);

    res.json(generatedTags);
  } catch (e) {
    console.error('generate-tags failed:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Regenerates only suggestedTitles, leaving the cached captions/tags
// untouched — the dedicated "↻" button next to Suggested Title, so a fresh
// title idea doesn't cost a full re-generation. Pulls tags LIVE at call
// time (Immich for Library, prints.json for Prints) instead of trusting
// whatever tag list the client had in memory, since addLibraryTag/addTag's
// manual "+ tag" paste path never updates the client's in-memory ctx.tags
// (only the individual suggested-tag chips do) — see CHANGELOG v1.5.107.
app.post('/api/generate-tags/:assetId/title', requireAuth, async (req, res) => {
  try {
    const assetId = req.params.assetId;
    const title = req.body.title || '';
    const kind = req.body.kind === 'prints' ? 'prints' : 'library';

    const store = loadGeneratedTagsStore();
    const existing = store[assetId];
    if (!existing) return res.status(400).json({ error: 'Generate the full set first' });

    const assetRes = await fetch(`${IMMICH_URL}/assets/${assetId}`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    const asset = await assetRes.json();
    const description = asset.exifInfo?.description || '';
    const city = asset.exifInfo?.city || '';
    const state = asset.exifInfo?.state || '';
    const { camera, film } = tagFormat.parseDescription(description);

    let tags = [];
    if (kind === 'prints') {
      const print = loadData().find(p => p.immichId === assetId);
      tags = print && Array.isArray(print.tags) ? print.tags : [];
    } else {
      tags = Array.isArray(asset.tags) ? asset.tags.map(t => t.name).filter(Boolean) : [];
    }
    tags = tags.filter(t => !tagFormat.isWorkflowTag(t));
    const digital = existing.digital !== undefined ? existing.digital
      : tagFormat.digitalInfo({ description, model: asset.exifInfo?.model, lens: asset.exifInfo?.lensModel });

    const imgRes = await fetch(`${IMMICH_URL}/assets/${assetId}/thumbnail?size=preview`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    const imageBase64 = Buffer.from(await imgRes.arrayBuffer()).toString('base64');

    // Untagged photo: fall back to the tags the full generation suggested,
    // same as the full call's "no existing tags" path.
    if (!tags.length && Array.isArray(existing.suggestedTags)) tags = existing.suggestedTags;

    const previous = Array.isArray(existing.suggestedTitles) ? existing.suggestedTitles
      : (existing.suggestedTitle ? [existing.suggestedTitle] : []);
    const suggestedTitles = await suggestTitleOnly({
      imageBase64, title, camera, film, city, state, tags, digital,
      previousSuggestions: previous,
    });

    const { suggestedTitle: _legacy, ...rest } = existing;
    const generatedTags = { ...rest, suggestedTitles, generatedAt: new Date().toISOString() };
    store[assetId] = generatedTags;
    saveGeneratedTagsStore(store);

    res.json(generatedTags);
  } catch (e) {
    console.error('generate-tags title-only failed:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Rebuilds only the title-dependent captions (Standard Caption, Instagram)
// after a Library title edit — pure templating via lib/tag-format.js, no
// model call. Lomography/Flickr don't use the title, so they're left as
// cached. Uses the cached rankedTags; entries generated before v1.5.122
// don't have them, so fall back to the asset's live Immich tags, then the
// suggested tags (the same order the full generation uses).
app.post('/api/generate-tags/:assetId/retitle', requireAuth, async (req, res) => {
  try {
    const assetId = req.params.assetId;
    const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';

    const store = loadGeneratedTagsStore();
    const existing = store[assetId];
    if (!existing) return res.status(404).json({ error: 'Not generated yet' });

    const assetRes = await fetch(`${IMMICH_URL}/assets/${assetId}`, {
      headers: { 'x-api-key': IMMICH_KEY }
    });
    const asset = await assetRes.json();
    const description = asset.exifInfo?.description || '';

    const usable = list => (Array.isArray(list) ? list : []).filter(t => t && !tagFormat.isWorkflowTag(t));
    let ranked = usable(existing.rankedTags);
    if (!ranked.length) ranked = usable(Array.isArray(asset.tags) ? asset.tags.map(t => t.name) : []);
    if (!ranked.length) ranked = usable(existing.suggestedTags);
    // Entries cached before v1.5.123 have no `digital`; rebuild it from EXIF
    // (B&W unknown until the next full Regenerate).
    const digital = existing.digital !== undefined ? existing.digital
      : tagFormat.digitalInfo({ description, model: asset.exifInfo?.model, lens: asset.exifInfo?.lensModel });

    const filterCache = loadFilterCache() || { cities: [] };
    const generatedTags = {
      ...existing,
      standardCaption: tagFormat.standardCaption({ title, description, digital }),
      instagram: tagFormat.instagramPost({ title, description, rankedTags: ranked, knownCities: filterCache.cities || [], digital }),
      // A suggestion that's now the actual title isn't a suggestion any more.
      suggestedTitles: cleanTitles(existing.suggestedTitles || (existing.suggestedTitle ? [existing.suggestedTitle] : []), [title]),
    };
    delete generatedTags.suggestedTitle;
    store[assetId] = generatedTags;
    saveGeneratedTagsStore(store);
    res.json(generatedTags);
  } catch (e) {
    console.error('generate-tags retitle failed:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Serve SPA
app.get('*', (req, res) => {
  res.set('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Darkroom Log running on port ${PORT}`);
});
