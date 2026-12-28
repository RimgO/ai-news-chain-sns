'use strict';
// ニュースチェーン: 記事をシェアして知人の反応を確かめるための小さなSNS。
// 依存パッケージなし (Node.js 22.13 以降の組み込み SQLite を使用)。

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dns = require('node:dns/promises');
const net = require('node:net');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3210);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const EMOJI = ['👍', '💡', '😮', '🤔', '😂', '😢'];

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'sns.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, invite_code TEXT UNIQUE NOT NULL,
    invited_by INTEGER, activity_seen_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS login_codes (code_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS connections (a INTEGER NOT NULL, b INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (a, b));
  CREATE TABLE IF NOT EXISTS posts (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, url TEXT NOT NULL, title TEXT, description TEXT,
    image TEXT, site TEXT, note TEXT, parent_id INTEGER, root_id INTEGER,
    deleted INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS posts_user ON posts (user_id, id);
  CREATE INDEX IF NOT EXISTS posts_root ON posts (root_id);
  CREATE TABLE IF NOT EXISTS reactions (post_id INTEGER NOT NULL, user_id INTEGER NOT NULL, emoji TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (post_id, user_id, emoji));
  CREATE TABLE IF NOT EXISTS comments (id INTEGER PRIMARY KEY, post_id INTEGER NOT NULL, user_id INTEGER NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS comments_post ON comments (post_id);
  CREATE TABLE IF NOT EXISTS views (post_id INTEGER NOT NULL, user_id INTEGER NOT NULL, seen_at INTEGER, clicked_at INTEGER, PRIMARY KEY (post_id, user_id));
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`);

const stmts = new Map();
const stmt = (s) => stmts.get(s) || (stmts.set(s, db.prepare(s)), stmts.get(s));
const get = (s, ...a) => stmt(s).get(...a);
const all = (s, ...a) => stmt(s).all(...a);
const run = (s, ...a) => stmt(s).run(...a);

const now = () => Date.now();
const rid = (n = 18) => crypto.randomBytes(n).toString('base64url');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

// ---------- 招待・ユーザー ----------

function bootstrapCode() {
  if (get('SELECT 1 x FROM users LIMIT 1')) return null;
  let code = get("SELECT value FROM meta WHERE key = 'bootstrap'")?.value;
  if (!code) {
    code = rid(12);
    run("INSERT INTO meta (key, value) VALUES ('bootstrap', ?)", code);
  }
  return code;
}

function resolveInvite(code) {
  if (!code) return null;
  if (code === bootstrapCode()) return { bootstrap: true };
  const inviter = get('SELECT id, name FROM users WHERE invite_code = ?', code);
  return inviter ? { inviter } : null;
}

function connect(a, b) {
  if (a === b) return;
  run('INSERT OR IGNORE INTO connections (a, b, created_at) VALUES (?, ?, ?)', a, b, now());
  run('INSERT OR IGNORE INTO connections (a, b, created_at) VALUES (?, ?, ?)', b, a, now());
}
const isConnected = (a, b) => !!get('SELECT 1 x FROM connections WHERE a = ? AND b = ?', a, b);
const userName = (id) => get('SELECT name FROM users WHERE id = ?', id)?.name || '(不明)';

function auth(req) {
  const m = /(?:^|;\s*)sid=([\w-]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  return get('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?', sha(m[1])) || null;
}

function startSession(req, res, userId) {
  const token = rid(24);
  run('INSERT INTO sessions (token_hash, user_id, created_at) VALUES (?, ?, ?)', sha(token), userId, now());
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000${secure}`);
}

// ---------- 投稿 ----------

function canAccess(me, post) {
  return post.user_id === me.id || isConnected(me.id, post.user_id) ||
    !!get('SELECT 1 x FROM posts WHERE root_id = ? AND user_id = ? AND deleted = 0', post.root_id, me.id);
}

function loadPost(id, me) {
  const post = get('SELECT * FROM posts WHERE id = ? AND deleted = 0', Number(id));
  if (!post || !canAccess(me, post)) fail(404, '投稿が見つかりません');
  return post;
}

function chainOf(post) {
  const chain = [];
  let cur = post;
  for (let i = 0; cur && i < 50; i++) {
    chain.unshift({ id: cur.user_id, name: userName(cur.user_id) });
    cur = cur.parent_id ? get('SELECT id, user_id, parent_id FROM posts WHERE id = ?', cur.parent_id) : null;
  }
  return chain;
}

function decorate(p, me) {
  const mine = p.user_id === me.id;
  const out = {
    id: p.id, url: p.url, title: p.title, description: p.description, image: p.image, site: p.site,
    note: p.note, created_at: p.created_at, is_mine: mine,
    author: { id: p.user_id, name: userName(p.user_id) },
    chain: chainOf(p),
    reactions: Object.fromEntries(all('SELECT emoji, COUNT(*) n FROM reactions WHERE post_id = ? GROUP BY emoji', p.id).map((r) => [r.emoji, r.n])),
    my_reactions: all('SELECT emoji FROM reactions WHERE post_id = ? AND user_id = ?', p.id, me.id).map((r) => r.emoji),
    comment_count: get('SELECT COUNT(*) n FROM comments WHERE post_id = ?', p.id).n,
    reshare_count: get('SELECT COUNT(*) n FROM posts WHERE parent_id = ? AND deleted = 0', p.id).n,
    can_reshare: !get('SELECT 1 x FROM posts WHERE root_id = ? AND user_id = ? AND deleted = 0', p.root_id, me.id),
  };
  if (mine) {
    const v = get('SELECT COUNT(seen_at) seen, COUNT(clicked_at) clicked FROM views WHERE post_id = ?', p.id);
    out.seen_count = v.seen;
    out.click_count = v.clicked;
  }
  return out;
}

function chainTree(rootId, me) {
  const rows = all('SELECT * FROM posts WHERE root_id = ? ORDER BY id', rootId);
  if (rows.length < 2) return null;
  const nodes = new Map(rows.map((r) => [r.id, {
    id: r.id, parent_id: r.parent_id, mine: r.user_id === me.id, deleted: !!r.deleted,
    author: userName(r.user_id), note: r.deleted ? '' : r.note, created_at: r.created_at,
    reactions: get('SELECT COUNT(*) n FROM reactions WHERE post_id = ?', r.id).n,
    comments: get('SELECT COUNT(*) n FROM comments WHERE post_id = ?', r.id).n,
    children: [],
  }]));
  for (const n of nodes.values()) if (n.parent_id) nodes.get(n.parent_id)?.children.push(n);
  // 既読・クリック数は、自分の投稿とそこから先に広がった分だけ見える
  const addStats = (n, visible) => {
    visible = visible || n.mine;
    if (visible) {
      const v = get('SELECT COUNT(seen_at) seen, COUNT(clicked_at) clicked FROM views WHERE post_id = ?', n.id);
      n.seen = v.seen;
      n.clicked = v.clicked;
    }
    n.children.forEach((c) => addStats(c, visible));
  };
  const root = nodes.get(rootId);
  if (root) addStats(root, false);
  return root || null;
}

function activityFor(me) {
  return all(`
    SELECT 'react' type, r.created_at at, u.name name, r.emoji detail, p.id post_id, p.title title
      FROM reactions r JOIN posts p ON p.id = r.post_id JOIN users u ON u.id = r.user_id
      WHERE p.user_id = ? AND r.user_id <> p.user_id AND p.deleted = 0
    UNION ALL
    SELECT 'comment', c.created_at, u.name, c.body, p.id, p.title
      FROM comments c JOIN posts p ON p.id = c.post_id JOIN users u ON u.id = c.user_id
      WHERE p.user_id = ? AND c.user_id <> p.user_id AND p.deleted = 0
    UNION ALL
    SELECT 'click', v.clicked_at, u.name, '', p.id, p.title
      FROM views v JOIN posts p ON p.id = v.post_id JOIN users u ON u.id = v.user_id
      WHERE p.user_id = ? AND v.clicked_at IS NOT NULL AND p.deleted = 0
    UNION ALL
    SELECT 'reshare', c.created_at, u.name, c.note, c.id, c.title
      FROM posts c JOIN posts p ON p.id = c.parent_id JOIN users u ON u.id = c.user_id
      WHERE p.user_id = ? AND c.user_id <> p.user_id AND c.deleted = 0
    ORDER BY at DESC LIMIT 80`, me.id, me.id, me.id, me.id);
}

// ---------- リンクプレビュー (OGP) ----------

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const s = ip.toLowerCase();
  if (s.startsWith('::ffff:')) return net.isIPv4(s.slice(7)) ? isPrivateIp(s.slice(7)) : true;
  return s === '::' || s === '::1' || /^f[cd]/.test(s) || /^fe[89ab]/.test(s);
}

// サーバーが内部ネットワークのアドレスを取りに行かないようにする
async function assertPublic(u) {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') fail(400, 'http(s) のURLを入力してください');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => []);
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) fail(400, 'このURLは取得できません');
}

const decodeEntities = (s) => s
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16) || 32))
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n) || 32))
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

function metaContent(html, key) {
  const tag = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]*>`, 'i'))?.[0];
  const m = tag && tag.match(/content=(?:"([^"]*)"|'([^']*)')/i);
  return m ? decodeEntities(m[1] ?? m[2]).replace(/\s+/g, ' ').trim() : '';
}

const metaCache = new Map();

async function fetchMeta(rawUrl) {
  const cached = metaCache.get(rawUrl);
  if (cached && now() - cached.at < 600_000) return cached.meta;
  let u = new URL(rawUrl);
  let res;
  for (let hop = 0; ; hop++) {
    await assertPublic(u);
    res = await fetch(u, {
      redirect: 'manual', signal: AbortSignal.timeout(5000),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; link-preview)', Accept: 'text/html,*/*;q=0.5', 'Accept-Language': 'ja,en;q=0.8' },
    });
    const loc = res.status >= 300 && res.status < 400 && res.headers.get('location');
    if (!loc) break;
    if (hop >= 4) fail(400, 'リダイレクトが多すぎます');
    await res.body?.cancel();
    u = new URL(loc, u);
  }
  const meta = { title: '', description: '', image: '', site: u.hostname.replace(/^www\./, '') };
  const type = res.headers.get('content-type') || '';
  if (res.ok && /html/i.test(type) && res.body) {
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > 600_000) break;
    }
    const buf = Buffer.concat(chunks);
    const charset = /charset=["']?([\w-]+)/i.exec(type)?.[1] || /charset=["']?([\w-]+)/i.exec(buf.subarray(0, 4096).toString('latin1'))?.[1] || 'utf-8';
    let html;
    try { html = new TextDecoder(charset).decode(buf); } catch { html = buf.toString('utf8'); }
    meta.title = metaContent(html, 'og:title') || decodeEntities(html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || '').replace(/\s+/g, ' ').trim();
    meta.description = metaContent(html, 'og:description') || metaContent(html, 'description');
    meta.site = metaContent(html, 'og:site_name') || meta.site;
    const img = metaContent(html, 'og:image');
    if (img) {
      try {
        const iu = new URL(img, u);
        if (iu.protocol === 'http:' || iu.protocol === 'https:') meta.image = iu.href;
      } catch { /* 画像URLが壊れていたら無視 */ }
    }
  } else {
    await res.body?.cancel();
  }
  meta.title = (meta.title || u.hostname).slice(0, 300);
  meta.description = meta.description.slice(0, 400);
  meta.site = meta.site.slice(0, 100);
  if (metaCache.size > 300) metaCache.clear();
  metaCache.set(rawUrl, { at: now(), meta });
  return meta;
}

function cleanUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { fail(400, 'URLの形式が正しくありません'); }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.href.length > 2000) fail(400, 'http(s) のURLを入力してください');
  return u.href;
}

const cleanText = (v, max) => String(v ?? '').replace(/\r/g, '').trim().slice(0, max);

// ---------- HTTP ----------

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

function send(res, status, body, type) {
  res.writeHead(status, {
    'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; img-src https: http: data:; frame-ancestors 'none'",
  });
  res.end(body);
}
const json = (res, status, obj) => send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8');
const redirect = (res, to) => { res.writeHead(302, { Location: to, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }); res.end(); };

async function readJson(req) {
  if (!/^application\/json/i.test(req.headers['content-type'] || '')) fail(415, 'JSONで送信してください');
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 64_000) fail(413, 'データが大きすぎます');
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') || {}; } catch { fail(400, 'JSONの形式が正しくありません'); }
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const m = req.method;

  if (m !== 'GET' && m !== 'HEAD') {
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) fail(403, '許可されていないリクエストです');
  }

  const file = STATIC[p] || (p.startsWith('/i/') ? STATIC['/'] : null);
  if (file && m === 'GET') return send(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, file[0])), file[1]);

  const me = auth(req);
  let r;

  // 別の端末用のログインリンク (1回限り・10分有効)
  if (m === 'GET' && (r = /^\/l\/([\w-]+)$/.exec(p))) {
    const row = get('SELECT * FROM login_codes WHERE code_hash = ?', sha(r[1]));
    if (row) run('DELETE FROM login_codes WHERE code_hash = ?', row.code_hash);
    if (row && row.expires_at > now()) startSession(req, res, row.user_id);
    return redirect(res, '/');
  }

  // 記事を開く (クリックを記録して転送)
  if (m === 'GET' && (r = /^\/go\/(\d+)$/.exec(p))) {
    if (!me) return redirect(res, '/');
    const post = get('SELECT * FROM posts WHERE id = ? AND deleted = 0', Number(r[1]));
    if (!post || !canAccess(me, post)) return redirect(res, '/');
    if (post.user_id !== me.id) {
      run(`INSERT INTO views (post_id, user_id, seen_at, clicked_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (post_id, user_id) DO UPDATE SET clicked_at = COALESCE(clicked_at, excluded.clicked_at)`, post.id, me.id, now(), now());
    }
    return redirect(res, post.url);
  }

  if (!p.startsWith('/api/')) return send(res, 404, 'Not found', 'text/plain; charset=utf-8');

  // --- ログイン不要 ---
  if (m === 'GET' && p === '/api/me') {
    if (!me) return json(res, 200, { user: null });
    const unread = activityFor(me).filter((a) => a.at > me.activity_seen_at).length;
    return json(res, 200, { user: { id: me.id, name: me.name }, unread });
  }
  if (m === 'GET' && (r = /^\/api\/invite\/([\w-]+)$/.exec(p))) {
    const inv = resolveInvite(r[1]);
    return json(res, 200, { valid: !!inv, inviter: inv?.inviter?.name || null });
  }
  if (m === 'POST' && p === '/api/join') {
    if (me) fail(400, 'すでに参加しています');
    const body = await readJson(req);
    const inv = resolveInvite(String(body.code || ''));
    if (!inv) fail(403, '招待リンクが無効です');
    const name = cleanText(body.name, 30).replace(/\s+/g, ' ');
    if (!name) fail(400, '名前を入力してください');
    const id = Number(run('INSERT INTO users (name, invite_code, invited_by, created_at) VALUES (?, ?, ?, ?)',
      name, rid(9), inv.inviter?.id ?? null, now()).lastInsertRowid);
    if (inv.inviter) connect(id, inv.inviter.id);
    if (inv.bootstrap) run("DELETE FROM meta WHERE key = 'bootstrap'");
    startSession(req, res, id);
    return json(res, 200, { user: { id, name } });
  }

  if (!me) fail(401, 'ログインが必要です');

  // --- 知人・招待 ---
  if (m === 'POST' && p === '/api/connect') {
    const inv = resolveInvite(String((await readJson(req)).code || ''));
    if (!inv?.inviter) fail(403, '招待リンクが無効です');
    connect(me.id, inv.inviter.id);
    return json(res, 200, { name: inv.inviter.name });
  }
  if (m === 'GET' && p === '/api/people') {
    return json(res, 200, {
      invite_code: me.invite_code,
      connections: all('SELECT u.id, u.name FROM connections c JOIN users u ON u.id = c.b WHERE c.a = ? ORDER BY c.created_at DESC', me.id),
    });
  }
  if (m === 'POST' && p === '/api/invite/regenerate') {
    const code = rid(9);
    run('UPDATE users SET invite_code = ? WHERE id = ?', code, me.id);
    return json(res, 200, { invite_code: code });
  }
  if (m === 'POST' && p === '/api/login-code') {
    const code = rid(18);
    run('DELETE FROM login_codes WHERE user_id = ? OR expires_at < ?', me.id, now());
    run('INSERT INTO login_codes (code_hash, user_id, expires_at) VALUES (?, ?, ?)', sha(code), me.id, now() + 600_000);
    return json(res, 200, { code });
  }

  // --- 投稿 ---
  if (m === 'GET' && p === '/api/preview') {
    return json(res, 200, await fetchMeta(cleanUrl(url.searchParams.get('url'))));
  }
  if (m === 'GET' && p === '/api/feed') {
    const before = Number(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
    const rows = all(`SELECT * FROM posts WHERE deleted = 0 AND id < ?
        AND (user_id = ? OR user_id IN (SELECT b FROM connections WHERE a = ?))
      ORDER BY id DESC LIMIT 30`, before, me.id, me.id);
    return json(res, 200, { posts: rows.map((row) => decorate(row, me)), more: rows.length === 30 });
  }
  if (m === 'POST' && p === '/api/posts') {
    const body = await readJson(req);
    const link = cleanUrl(body.url);
    // プレビューを取れないサイトでも投稿はできる (タイトルは手入力を使う)
    const host = new URL(link).hostname.replace(/^www\./, '');
    const meta = await fetchMeta(link).catch(() => ({ title: cleanText(body.title, 300) || host, description: '', image: '', site: host }));
    const id = Number(run('INSERT INTO posts (user_id, url, title, description, image, site, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      me.id, link, meta.title, meta.description, meta.image, meta.site, cleanText(body.note, 500), now()).lastInsertRowid);
    run('UPDATE posts SET root_id = id WHERE id = ?', id);
    return json(res, 200, { post: decorate(get('SELECT * FROM posts WHERE id = ?', id), me) });
  }
  if (m === 'POST' && p === '/api/seen') {
    const ids = [...new Set((await readJson(req)).ids)].slice(0, 100).map(Number).filter(Number.isInteger);
    for (const id of ids) {
      const post = get('SELECT * FROM posts WHERE id = ? AND deleted = 0', id);
      if (post && post.user_id !== me.id && canAccess(me, post)) {
        run('INSERT OR IGNORE INTO views (post_id, user_id, seen_at) VALUES (?, ?, ?)', id, me.id, now());
      }
    }
    return json(res, 200, { ok: true });
  }
  if (m === 'GET' && p === '/api/activity') {
    const items = activityFor(me).map((a) => ({ ...a, unread: a.at > me.activity_seen_at }));
    run('UPDATE users SET activity_seen_at = ? WHERE id = ?', now(), me.id);
    return json(res, 200, { items });
  }

  if ((r = /^\/api\/posts\/(\d+)(?:\/(\w+))?$/.exec(p))) {
    const post = loadPost(r[1], me);
    const action = r[2] || '';
    if (m === 'GET' && !action) {
      const out = decorate(post, me);
      const mayRead = out.chain.some((c) => c.id === me.id); // 自分か、自分から広がった先の投稿
      return json(res, 200, {
        post: out,
        comments: all('SELECT c.id, c.body, c.created_at, u.name, c.user_id = ? mine FROM comments c JOIN users u ON u.id = c.user_id WHERE c.post_id = ? ORDER BY c.id', me.id, post.id),
        reactors: all('SELECT r.emoji, u.name FROM reactions r JOIN users u ON u.id = r.user_id WHERE r.post_id = ? ORDER BY r.created_at', post.id),
        readers: mayRead ? all('SELECT u.name, v.seen_at, v.clicked_at FROM views v JOIN users u ON u.id = v.user_id WHERE v.post_id = ? ORDER BY COALESCE(v.clicked_at, v.seen_at) DESC', post.id) : null,
        tree: chainTree(post.root_id, me),
      });
    }
    if (m === 'DELETE' && !action) {
      if (post.user_id !== me.id) fail(403, '自分の投稿だけ削除できます');
      run('UPDATE posts SET deleted = 1 WHERE id = ?', post.id);
      return json(res, 200, { ok: true });
    }
    if (m === 'POST' && action === 'react') {
      const emoji = (await readJson(req)).emoji;
      if (!EMOJI.includes(emoji)) fail(400, 'この絵文字は使えません');
      const removed = run('DELETE FROM reactions WHERE post_id = ? AND user_id = ? AND emoji = ?', post.id, me.id, emoji).changes;
      if (!removed) run('INSERT INTO reactions (post_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)', post.id, me.id, emoji, now());
      return json(res, 200, { post: decorate(post, me) });
    }
    if (m === 'POST' && action === 'comments') {
      const text = cleanText((await readJson(req)).body, 1000);
      if (!text) fail(400, 'コメントを入力してください');
      run('INSERT INTO comments (post_id, user_id, body, created_at) VALUES (?, ?, ?, ?)', post.id, me.id, text, now());
      return json(res, 200, { ok: true });
    }
    if (m === 'POST' && action === 'reshare') {
      if (get('SELECT 1 x FROM posts WHERE root_id = ? AND user_id = ? AND deleted = 0', post.root_id, me.id)) fail(400, 'この記事はすでにシェアしています');
      const note = cleanText((await readJson(req)).note, 500);
      const id = Number(run(`INSERT INTO posts (user_id, url, title, description, image, site, note, parent_id, root_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, me.id, post.url, post.title, post.description, post.image, post.site, note, post.id, post.root_id, now()).lastInsertRowid);
      return json(res, 200, { post: decorate(get('SELECT * FROM posts WHERE id = ?', id), me) });
    }
  }

  fail(404, '見つかりません');
}

http.createServer(async (req, res) => {
  try {
    await handle(req, res);
  } catch (e) {
    if (res.headersSent) return res.end();
    if (e.status) return json(res, e.status, { error: e.message });
    if (e.name === 'TimeoutError' || e.cause) return json(res, 502, { error: 'ページを取得できませんでした' });
    console.error(e);
    json(res, 500, { error: 'サーバーエラーが発生しました' });
  }
}).listen(PORT, () => {
  console.log(`ニュースチェーン起動: http://localhost:${PORT}`);
  const code = bootstrapCode();
  if (code) console.log(`最初のユーザー登録はこちらから: http://localhost:${PORT}/i/${code}`);
});
