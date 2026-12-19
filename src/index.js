// ReleaseFeeds — release RSS/Atom feeds on Cloudflare Workers
// Data: KV.  Cron: syncs one app per tick (round-robin) and rebuilds affected feeds.

import { ICON_ICO_B64, ICON_TOUCH_B64, ICON_SVG } from './icons.js';

const PROVIDER_LABELS = {
  github: 'GitHub',
  gitlab: 'GitLab',
  codeberg: 'Codeberg',
  npm: 'npm',
  packagist: 'Packagist',
};

const ID_RES = {
  github: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
  gitlab: /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/,
  codeberg: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
  npm: /^(@[A-Za-z0-9_.~-]+\/)?[A-Za-z0-9_.~-]+$/,
  packagist: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
};

// GitHub atom entry ids look like "tag:github.com,2008:Repository/123/<tag>".
// The tag is machine-generated, unlike the free-form release title, so it is
// the reliable place to look for prerelease markers such as "canary".
const REPO_ID_RE = /Repository\/\d+\/(.+)$/;
function entryTag(e) {
  const m = REPO_ID_RE.exec(String((e && e.id) || ''));
  return m ? m[1] : '';
}
function isPrereleaseEntry(e) {
  if (e.prerelease) return true;
  return PRERELEASE_RE.test(entryTag(e)) || PRERELEASE_RE.test(e.title || '');
}

const PRERELEASE_RE = /(?:^|[.\-_])(alpha|beta|rc|pre|preview|dev|snapshot|nightly|canary|next|insiders)(?:[.\-_0-9]|$)/i;

// ALLOW_REGISTRATION: unset or truthy = open; "false"/"0"/"off"/"no" = closed.
function registrationEnabled(env) {
  const v = env.ALLOW_REGISTRATION;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|off|no)$/i.test(String(v).trim());
}

const MAX_ENTRIES_PER_APP = 20;
const MAX_CONTENT_LEN = 6000;
const MAX_FEED_ITEMS = 300;

/* ------------------------------------------------------------------ */
/* small utils                                                         */
/* ------------------------------------------------------------------ */

const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function decodeXml(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randToken(bytes = 16) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return hex(buf);
}

function getCookie(req, name) {
  const c = req.headers.get('cookie') || '';
  for (const part of c.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

async function readBody(req) {
  const ct = (req.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('application/json')) {
    try { return await req.json(); } catch { return {}; }
  }
  try {
    const fd = await req.formData();
    const o = {};
    for (const [k, v] of fd.entries()) o[k] = typeof v === 'string' ? v : '';
    return o;
  } catch {
    return {};
  }
}

async function fetchText(url, timeoutMs = 20000, headers = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'releasefeeds-worker', ...headers },
      signal: ctrl.signal,
      redirect: 'follow',
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.text();
  } finally {
    clearTimeout(t);
  }
}

async function fetchJson(url, env, headers = {}) {
  return JSON.parse(await fetchText(url, 20000, headers));
}

/* ------------------------------------------------------------------ */
/* atom parsing (regex-free of heavy nested regex work)                */
/* ------------------------------------------------------------------ */

function atomField(block, name, maxLen = 0) {
  const open = block.indexOf('<' + name);
  if (open < 0) return '';
  const gt = block.indexOf('>', open);
  if (gt < 0) return '';
  if (block[gt - 1] === '/') return '';
  const end = block.indexOf('</' + name + '>', gt);
  if (end < 0) return '';
  let v = block.slice(gt + 1, end).trim();
  if (maxLen && v.length > maxLen) v = v.slice(0, maxLen);
  if (v.startsWith('<![CDATA[')) {
    v = v.slice(9);
    if (v.endsWith(']]>')) v = v.slice(0, -3);
  } else {
    v = decodeXml(v);
  }
  return v.trim();
}

function atomLink(block) {
  let pos = 0;
  let first = '';
  while (true) {
    const s = block.indexOf('<link', pos);
    if (s < 0) break;
    const gt = block.indexOf('>', s);
    if (gt < 0) break;
    const tag = block.slice(s, gt);
    pos = gt + 1;
    const m = /href="([^"]+)"/.exec(tag);
    if (!m) continue;
    if (/rel="alternate"/.test(tag)) return decodeXml(m[1]);
    if (!first) first = m[1];
  }
  return first ? decodeXml(first) : '';
}

function parseAtom(xml, limit = MAX_ENTRIES_PER_APP + 5) {
  const out = [];
  let pos = 0;
  while (out.length < limit) {
    const s = xml.indexOf('<entry', pos);
    if (s < 0) break;
    const e = xml.indexOf('</entry>', s);
    if (e < 0) break;
    const b = xml.slice(s, e);
    pos = e + 8;
    out.push({
      id: atomField(b, 'id'),
      title: atomField(b, 'title'),
      updated: atomField(b, 'updated') || atomField(b, 'published'),
      published: atomField(b, 'published') || atomField(b, 'updated'),
      link: atomLink(b),
      content: atomField(b, 'content', MAX_CONTENT_LEN * 2) || atomField(b, 'summary', MAX_CONTENT_LEN * 2) || '',
    });
  }
  return out;
}

function trimContent(html) {
  const s = String(html || '').trim();
  return s.length > MAX_CONTENT_LEN ? s.slice(0, MAX_CONTENT_LEN) + '…' : s;
}

function toIso(d) {
  const t = Date.parse(d);
  return isNaN(t) ? new Date().toISOString() : new Date(t).toISOString();
}

function atomEntriesToRelease(appId, entries, withTitlePrefix = true) {
  return entries.slice(0, MAX_ENTRIES_PER_APP).map((e) => {
    const tag = (e.title || '').trim() || 'release';
    return {
      id: e.id || appId + '@' + tag,
      title: withTitlePrefix ? appId + ': ' + tag : tag,
      link: e.link || '',
      published: toIso(e.published),
      content: trimContent(e.content),
      prerelease: PRERELEASE_RE.test(entryTag(e)) || PRERELEASE_RE.test(tag),
    };
  });
}

/* ------------------------------------------------------------------ */
/* providers                                                           */
/* ------------------------------------------------------------------ */

const PROVIDERS = {
  github: {
    label: 'GitHub',
    async releases(id) {
      let entries = parseAtom(await fetchText(`https://github.com/${id}/releases.atom`));
      if (!entries.length) {
        entries = parseAtom(await fetchText(`https://github.com/${id}/tags.atom`));
      }
      return atomEntriesToRelease(id, entries);
    },
    async search(q, env) {
      const headers = { Accept: 'application/vnd.github+json' };
      if (env.GITHUB_TOKEN) headers.Authorization = 'Bearer ' + env.GITHUB_TOKEN;
      const d = await fetchJson(`https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&per_page=8`, env, headers);
      return (d.items || []).map((it) => ({
        id: 'github:' + it.full_name,
        title: it.full_name,
        desc: it.description || '',
        meta: '★ ' + it.stargazers_count,
      }));
    },
  },

  gitlab: {
    label: 'GitLab',
    async releases(id) {
      const entries = parseAtom(await fetchText(`https://gitlab.com/${id}/-/releases.atom`));
      return atomEntriesToRelease(id, entries);
    },
    async search(q, env) {
      const toItem = (it) => ({
        id: 'gitlab:' + it.path_with_namespace,
        title: it.path_with_namespace,
        desc: it.description || '',
        meta: '★ ' + (it.star_count || 0),
      });
      // GitLab 的 ?search= 不认带斜杠的完整路径（psmisc/psmisc → []），带斜杠先做项目精确查询
      if (q.includes('/')) {
        try {
          const it = await fetchJson(`https://gitlab.com/api/v4/projects/${encodeURIComponent(q)}`, env);
          if (it && it.path_with_namespace) return [toItem(it)];
        } catch (e) {}
      }
      const term = q.includes('/') ? q.split('/').filter(Boolean).pop() : q;
      const d = await fetchJson(`https://gitlab.com/api/v4/projects?search=${encodeURIComponent(term)}&per_page=8&order_by=star_count`, env);
      return (Array.isArray(d) ? d : []).map(toItem);
    },
  },

  codeberg: {
    label: 'Codeberg',
    async releases(id) {
      const entries = parseAtom(await fetchText(`https://codeberg.org/${id}/releases.atom`));
      return atomEntriesToRelease(id, entries);
    },
    async search(q, env) {
      const d = await fetchJson(`https://codeberg.org/api/v1/repos/search?q=${encodeURIComponent(q)}&limit=8`, env);
      const items = (d && d.data) || [];
      return items.map((it) => ({
        id: 'codeberg:' + it.full_name,
        title: it.full_name,
        desc: it.description || '',
        meta: '★ ' + (it.stars_count || 0),
      }));
    },
  },

  npm: {
    label: 'npm',
    async releases(id) {
      const u = 'https://registry.npmjs.org/' + id.replace('/', '%2f');
      const d = await fetchJson(u, {});
      const time = d.time || {};
      const versions = Object.keys(d.versions || {}).filter((v) => time[v]);
      versions.sort((a, b) => Date.parse(time[b]) - Date.parse(time[a]));
      return versions.slice(0, MAX_ENTRIES_PER_APP).map((v) => {
        const meta = d.versions[v] || {};
        const desc = meta.description ? '<p>' + esc(meta.description) + '</p>' : '';
        return {
          id: 'npm:' + id + '@' + v,
          title: id + ': ' + v,
          link: `https://www.npmjs.com/package/${id}/v/${v}`,
          published: toIso(time[v]),
          content: desc,
          prerelease: PRERELEASE_RE.test(v),
        };
      });
    },
    async search(q, env) {
      const d = await fetchJson(`https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(q)}&size=8`, env);
      return ((d && d.objects) || []).map((o) => ({
        id: 'npm:' + o.package.name,
        title: o.package.name,
        desc: o.package.description || '',
        meta: 'v' + o.package.version,
      }));
    },
  },

  packagist: {
    label: 'Packagist',
    async releases(id) {
      const d = await fetchJson(`https://repo.packagist.org/p2/${id}.json`, {});
      const list = (d.packages && d.packages[id]) || [];
      const items = list.filter((v) => v.version && v.time && !/^dev-|dev-master/i.test(v.version));
      items.sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
      return items.slice(0, MAX_ENTRIES_PER_APP).map((v) => ({
        id: 'packagist:' + id + '@' + v.version,
        title: id + ': ' + v.version,
        link: `https://packagist.org/packages/${id}#${v.version}`,
        published: toIso(v.time),
        content: v.description ? '<p>' + esc(v.description) + '</p>' : '',
        prerelease: PRERELEASE_RE.test(v.version),
      }));
    },
    async search(q, env) {
      const d = await fetchJson(`https://packagist.org/search.json?q=${encodeURIComponent(q)}`, env);
      return ((d && d.results) || []).slice(0, 8).map((r) => ({
        id: 'packagist:' + r.name,
        title: r.name,
        desc: r.description || '',
        meta: '↓ ' + (r.downloads || 0),
      }));
    },
  },
};

function parseAppKey(key) {
  const raw = String(key || '').trim();
  const i = raw.indexOf(':');
  if (i < 0) return null;
  const provider = raw.slice(0, i).toLowerCase();
  const id = raw.slice(i + 1).trim();
  if (!PROVIDERS[provider] || !ID_RES[provider] || !ID_RES[provider].test(id)) return null;
  return provider + ':' + id;
}

function splitAppKey(key) {
  const i = key.indexOf(':');
  return { provider: key.slice(0, i), id: key.slice(i + 1) };
}

/* ------------------------------------------------------------------ */
/* storage + sync                                                      */
/* ------------------------------------------------------------------ */

async function getFeed(env, id) {
  if (!id || !/^[a-z0-9-]+$/.test(id)) return null;
  return await env.KV.get('feed:' + id, 'json');
}

async function saveFeed(env, feed) {
  feed.updatedAt = Date.now();
  await env.KV.put('feed:' + feed.id, JSON.stringify(feed));
}

async function syncApp(env, appKey) {
  const { provider, id } = splitAppKey(appKey);
  const p = PROVIDERS[provider];
  if (!p) return { ok: false, error: 'unknown provider' };
  try {
    const entries = await p.releases(id, env);
    if (!entries.length) return { ok: true, changed: false, count: 0 };
    const prev = await env.KV.get('rel:' + appKey, 'json');
    const sig = entries.map((e) => e.id).join('|');
    if (prev && prev.sig === sig) {
      if (prev.error) {
        const { error, errorAt, ...clean } = prev;
        await env.KV.put('rel:' + appKey, JSON.stringify(clean));
      }
      return { ok: true, changed: false, count: entries.length };
    }
    await env.KV.put('rel:' + appKey, JSON.stringify({ sig, fetchedAt: Date.now(), entries }));
    await env.KV.delete('err:' + appKey);
    return { ok: true, changed: true, count: entries.length };
  } catch (e) {
    const msg = String((e && e.message) || e);
    const prev = await env.KV.get('rel:' + appKey, 'json');
    await env.KV.put('rel:' + appKey, JSON.stringify({ ...(prev || { sig: null, fetchedAt: null, entries: [] }), error: msg, errorAt: Date.now() }));
    return { ok: false, error: msg };
  }
}

async function allFeeds(env) {
  const list = await env.KV.list({ prefix: 'feed:' });
  const feeds = await Promise.all(list.keys.map((k) => env.KV.get(k.name, 'json')));
  return feeds.filter(Boolean);
}

function rssDate(iso) {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? new Date().toUTCString() : d.toUTCString();
}

function cdata(s) {
  return '<![CDATA[' + String(s ?? '').replace(/]]>/g, ']]]]><![CDATA[>') + ']]>';
}

async function buildFeed(env, feed, origin) {
  const items = [];
  const appInfo = {};
  const rels = await Promise.all(feed.apps.map((appKey) => env.KV.get('rel:' + appKey, 'json')));
  for (let i = 0; i < feed.apps.length; i++) {
    const appKey = feed.apps[i];
    const rel = rels[i];
    appInfo[appKey] = { fetchedAt: rel ? rel.fetchedAt : null, count: rel && rel.entries ? rel.entries.length : 0, error: rel && rel.error ? rel.error : null, errorAt: rel && rel.errorAt ? rel.errorAt : null };
    if (!rel || !rel.entries) continue;
    for (const e of rel.entries) {
      if (!feed.includePrereleases && isPrereleaseEntry(e)) continue;
      items.push(e);
    }
  }
  items.sort((a, b) => Date.parse(b.published || 0) - Date.parse(a.published || 0));
  const top = items.slice(0, MAX_FEED_ITEMS);

  const selfUrl = `${origin}/feed/${feed.token}/${feed.id}`;
  const now = new Date().toUTCString();
  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">\n<channel>\n`;
  xml += `<title>${cdata(feed.title)}</title>\n<description>${cdata(feed.description || '')}</description>\n`;
  xml += `<link>${esc(origin)}</link>\n<atom:link href="${esc(selfUrl)}" rel="self" type="application/rss+xml" />\n`;
  xml += `<language>en</language>\n<pubDate>${now}</pubDate>\n<lastBuildDate>${now}</lastBuildDate>\n`;
  for (const e of top) {
    xml += '<item>\n';
    xml += `  <guid isPermaLink="false">${esc(e.id)}</guid>\n`;
    if (e.link) xml += `  <link>${esc(e.link)}</link>\n`;
    xml += `  <pubDate>${rssDate(e.published)}</pubDate>\n`;
    xml += `  <title>${cdata(e.title)}</title>\n`;
    xml += `  <description>${cdata(e.content || '')}</description>\n`;
    xml += '</item>\n';
  }
  xml += '</channel>\n</rss>\n';

  const prev = await env.KV.get('out:' + feed.id);
  if (prev !== xml) await env.KV.put('out:' + feed.id, xml);
  return { xml, appInfo };
}

// Round-robin sync driven by wall clock, so we never need a cursor write.
function pickApp(apps) {
  const slot = Math.floor(Date.now() / (5 * 60 * 1000));
  return apps[slot % apps.length];
}

async function runSync(env, origin, opts = {}) {
  const feeds = await allFeeds(env);
  const apps = [...new Set(feeds.flatMap((f) => f.apps))];
  if (!apps.length) return { synced: [], apps: 0 };
  const count = Math.min(Math.max(1, opts.count || 1), 5);
  const done = [];
  let idx = opts.start != null ? opts.start : Math.floor(Date.now() / (5 * 60 * 1000)) % apps.length;
  for (let n = 0; n < count; n++) {
    const appKey = opts.appKey || apps[idx % apps.length];
    const res = await syncApp(env, appKey);
    done.push({ app: appKey, ...res });
    if (opts.appKey) break;
    idx++;
  }
  const touched = new Set(done.map((d) => d.app));
  for (const f of feeds) {
    if (f.apps.some((a) => touched.has(a))) await buildFeed(env, f, origin);
  }
  return { synced: done, apps: apps.length };
}

/* ------------------------------------------------------------------ */
/* auth                                                                */
/* ------------------------------------------------------------------ */

async function getUser(env, email) {
  return await env.KV.get('user:' + email.toLowerCase(), 'json');
}

async function createSession(env, email) {
  const sid = randToken(24);
  await env.KV.put('sess:' + sid, JSON.stringify({ email, exp: Date.now() + 30 * 86400 * 1000 }), { expirationTtl: 30 * 86400 });
  return sid;
}

async function currentUser(req, env) {
  const sid = getCookie(req, 'rf_sid');
  if (!sid) return null;
  const s = await env.KV.get('sess:' + sid, 'json');
  if (!s || s.exp < Date.now()) return null;
  const u = await getUser(env, s.email);
  if (!u) return null;
  return { email: u.email, sid };
}

function sessionCookie(sid) {
  return `rf_sid=${sid}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 86400}`;
}

/* ------------------------------------------------------------------ */
/* views                                                               */
/* ------------------------------------------------------------------ */

const CSS = `
:root{color-scheme:light dark;--bg:#f7f8fa;--fg:#15181e;--muted:#5d6674;--card:#fff;--line:#e2e6ec;--accent:#12a56b;--accent-fg:#fff;--danger:#d64545}
@media (prefers-color-scheme:dark){:root{--bg:#14171c;--fg:#e8eaee;--muted:#9aa3af;--card:#1c2027;--line:#2b323c;--accent:#2fd08f;--accent-fg:#0b1a13}}
*{box-sizing:border-box}
body{margin:0;font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans SC",sans-serif;background:var(--bg);color:var(--fg)}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
.wrap{max-width:880px;margin:0 auto;padding:0 18px}
header{border-bottom:1px solid var(--line);background:var(--card)}
header .wrap{display:flex;align-items:center;gap:14px;height:54px}
.brand{font-weight:700;color:var(--fg);font-size:16px}
nav{margin-left:auto;display:flex;align-items:center;gap:14px;font-size:14px}
.muted{color:var(--muted)}
main{padding:28px 0 60px}
h1{font-size:22px;margin:0 0 6px}h2{font-size:17px;margin:26px 0 10px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin:12px 0}
.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
label{display:block;font-size:13px;color:var(--muted);margin:10px 0 4px}
input[type=text],input[type=email],input[type=password],textarea,select{width:100%;padding:9px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit}
textarea{resize:vertical}
button,.btn{padding:8px 14px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--fg);font:inherit;cursor:pointer;display:inline-block}
button.primary,.btn.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-fg)}
button.danger{color:var(--danger);border-color:var(--danger)}
form.inline{display:inline}
.badge{font-size:12px;padding:2px 7px;border-radius:999px;border:1px solid var(--line);color:var(--muted);white-space:nowrap}
.app{display:flex;gap:10px;align-items:center;padding:9px 0;border-top:1px solid var(--line)}
.app:first-child{border-top:0}
.app .name{flex:1;min-width:0;overflow-wrap:anywhere}
.feedurl{font-size:13px;font-family:ui-monospace,Menlo,Consolas,monospace}
.err{color:var(--danger);font-size:13px}
.ok{color:var(--accent)}
.result{display:flex;gap:10px;align-items:flex-start;padding:8px 0;border-top:1px solid var(--line)}
.result .info{flex:1;min-width:0}
.small{font-size:13px}
pre{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px;overflow-x:auto}
`;

function layout(title, user, body, regOpen = true) {
  const nav = user
    ? `<span class="muted">${esc(user.email)}</span><a href="/dashboard">Feeds</a><form class="inline" method="post" action="/logout"><button>退出</button></form>`
    : regOpen
      ? `<a href="/login">登录</a><a class="btn primary" href="/register">注册</a>`
      : `<a href="/login">登录</a>`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/favicon.ico" sizes="any"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><title>${esc(title)} · ReleaseFeeds</title><style>${CSS}</style></head>
<body><header><div class="wrap"><a class="brand" href="/">ReleaseFeeds</a><nav>${nav}</nav></div></header><main><div class="wrap">${body}</div></main></body></html>`;
}

function landingPage(regOpen = true) {
  return layout('首页', null, `
<h1>为你关心的软件项目生成一个版本更新 RSS</h1>
<p class="muted">当项目有更新的时候可以第一时间得知。</p>
<div class="card">
<div class="row">${regOpen ? `<a class="btn primary" href="/register">注册</a><a class="btn" href="/login">已有账号？登录</a>` : `<a class="btn primary" href="/login">登录</a>`}</div>
<p class="small muted" style="margin-bottom:0">${regOpen ? '单个实例可注册多个账号，各自的 feed 互相隔离。' : '本站已关闭注册，请用已有账号登录。'}</p>
</div>
<h2>支持的数据源</h2>
<div class="card small">GitHub · GitLab · Codeberg · npm · Packagist</div>
`, regOpen);
}

function registrationClosedPage(regOpen = false) {
  return layout('注册已关闭', null, `
<h1>注册已关闭</h1>
<p class="muted">这个实例不接受新账号，请用已有账号 <a href="/login">登录</a>。</p>
`, regOpen);
}

function authPage(mode, error, regOpen = true) {
  const isLogin = mode === 'login';
  return layout(isLogin ? '登录' : '注册', null, `
<h1>${isLogin ? '登录' : '注册'}</h1>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<div class="card">
<form method="post" action="/${isLogin ? 'login' : 'register'}">
<label>邮箱</label><input type="email" name="email" required autocomplete="email">
<label>密码${isLogin ? '' : '（至少 8 位）'}</label><input type="password" name="password" required autocomplete="${isLogin ? 'current-password' : 'new-password'}" minlength="${isLogin ? 1 : 8}">
<div style="margin-top:14px"><button class="primary" type="submit">${isLogin ? '登录' : '注册'}</button></div>
</form>
${isLogin && !regOpen ? '' : `<p class="small muted" style="margin-bottom:0">${isLogin ? '还没有账号？<a href="/register">注册</a>' : '已有账号？<a href="/login">登录</a>'}</p>`}
</div>
`, regOpen);
}

function dashboardPage(user, feeds, origin, regOpen = true) {
  const cards = feeds.map((f) => `
<div class="card">
<div class="row">
<a href="/feeds/${f.id}" style="font-weight:600">${esc(f.title)}</a>
<span class="badge">${f.apps.length} 个项目</span>
<span class="muted small">${f.includePrereleases ? '含预发布' : '仅正式版'}</span>
<a style="margin-left:auto" href="/feeds/${f.id}">管理 →</a>
</div>
${f.description ? `<p class="small muted">${esc(f.description)}</p>` : ''}
<p class="feedurl muted" style="margin-bottom:0">${esc(origin)}/feed/${esc(f.token)}/${esc(f.id)}</p>
</div>`).join('');

  return layout('我的 Feeds', user, `
<h1>我的 Feeds</h1>
${feeds.length ? cards : '<p class="muted">还没有 feed。</p>'}
<div class="card">
<h2 style="margin-top:0">新建 Feed</h2>
<form method="post" action="/feeds">
<label>标题</label><input type="text" name="title" required maxlength="120">
<label>描述（可选）</label><input type="text" name="description" maxlength="1000">
<label class="row" style="margin-top:12px"><input type="checkbox" name="includePrereleases" value="1" style="width:auto"> 包含预发布版本（alpha/beta/rc）</label>
<div style="margin-top:12px"><button class="primary" type="submit">创建</button></div>
</form>
</div>
`, regOpen);
}

function feedPage(user, feed, appMeta, origin, msg, regOpen = true) {
  const url = `${origin}/feed/${feed.token}/${feed.id}`;
  const rows = feed.apps.map((key) => {
    const { provider, id } = splitAppKey(key);
    const meta = appMeta[key] || {};
    const status = meta.error
      ? `<span class="err" title="${esc(meta.error)}">同步失败</span>`
      : meta.fetchedAt
        ? `<span class="muted small">${meta.count} 条 · ${new Date(meta.fetchedAt).toLocaleString('zh-CN')}</span>`
        : `<span class="muted small">尚未同步</span>`;
    return `<div class="app">
<span class="badge">${esc(PROVIDER_LABELS[provider] || provider)}</span>
<span class="name">${esc(id)}</span>
${status}
<form class="inline" method="post" action="/feeds/${feed.id}/apps/remove"><input type="hidden" name="key" value="${esc(key)}"><button class="danger">移除</button></form>
</div>`;
  }).join('');

  return layout(feed.title, user, `
<p class="small"><a href="/dashboard">← 返回 Feeds</a></p>
<h1>${esc(feed.title)}</h1>
<div class="card">
<label style="margin-top:0">Feed URL（订阅这个地址）</label>
<div class="row"><input id="feedurl" class="feedurl" type="text" readonly value="${esc(url)}"><button type="button" onclick="navigator.clipboard.writeText(document.getElementById('feedurl').value);this.textContent='已复制'">复制</button></div>
</div>
${msg ? `<p class="ok">${esc(msg)}</p>` : ''}
<h2>设置</h2>
<div class="card">
<form method="post" action="/feeds/${feed.id}/settings" id="settingsForm">
<label>标题</label><input type="text" name="title" value="${esc(feed.title)}" required maxlength="120">
<label>描述</label><input type="text" name="description" value="${esc(feed.description || '')}" maxlength="1000">
<label class="row" style="margin-top:12px"><input type="checkbox" name="includePrereleases" value="1" ${feed.includePrereleases ? 'checked' : ''} style="width:auto"> 包含预发布版本</label>
</form>
<form method="post" action="/feeds/${feed.id}/sync">
<div class="row" style="margin-top:12px"><button class="primary" type="submit" form="settingsForm">保存</button><button type="submit">立即同步</button></div>
</form>
</div>

<h2>项目列表（${feed.apps.length}）</h2>
<div class="card">
${rows || '<p class="muted" style="margin:0">还没有项目，从下面搜索添加。</p>'}
</div>

<h2>添加项目</h2>
<div class="card">
<div class="row">
<select id="provider" style="width:auto">
<option value="github">GitHub</option><option value="gitlab">GitLab</option><option value="codeberg">Codeberg</option><option value="npm">npm</option><option value="packagist">Packagist</option>
</select>
<input id="q" type="text" placeholder="项目名，如 nginx/nginx、react" style="flex:1;width:auto" onkeydown="if(event.key==='Enter'){event.preventDefault();searchApps()}">
<button type="button" onclick="searchApps()">搜索</button>
</div>
<div id="results" style="margin-top:10px"></div>
</div>

<h2>从 package.json / composer.json 导入</h2>
<div class="card">
<form method="post" action="/feeds/${feed.id}/import">
<textarea name="text" rows="6" placeholder="把 package.json 或 composer.json 的内容贴到这里"></textarea>
<div style="margin-top:10px"><button class="primary" type="submit">导入依赖</button></div>
</form>
<p class="small muted" style="margin-bottom:0">package.json 读 dependencies/devDependencies → npm；composer.json 读 require/require-dev → Packagist。</p>
</div>

<h2>删除 Feed</h2>
<div class="card">
<form method="post" action="/feeds/${feed.id}/delete" onsubmit="return confirm('确定删除这个 Feed？')"><button class="danger" type="submit">删除</button></form>
</div>

<script>
async function searchApps() {
  const q = document.getElementById('q').value.trim();
  const provider = document.getElementById('provider').value;
  const box = document.getElementById('results');
  if (!q) return;
  box.textContent = '搜索中…';
  try {
    const r = await fetch('/api/search?provider=' + encodeURIComponent(provider) + '&q=' + encodeURIComponent(q));
    const data = await r.json();
    box.textContent = '';
    if (!data.results || !data.results.length) { box.textContent = '没有结果'; return; }
    for (const it of data.results) {
      const row = document.createElement('div'); row.className = 'result';
      const info = document.createElement('div'); info.className = 'info';
      const t = document.createElement('div'); t.textContent = it.title;
      const d = document.createElement('div'); d.className = 'small muted'; d.textContent = (it.desc || '') + (it.meta ? ' · ' + it.meta : '');
      info.appendChild(t); info.appendChild(d);
      const f = document.createElement('form'); f.method = 'post'; f.action = '/feeds/${feed.id}/apps/add';
      const inp = document.createElement('input'); inp.type = 'hidden'; inp.name = 'key'; inp.value = it.id;
      const b = document.createElement('button'); b.type = 'submit'; b.className = 'primary'; b.textContent = '添加';
      f.appendChild(inp); f.appendChild(b);
      row.appendChild(info); row.appendChild(f);
      box.appendChild(row);
    }
  } catch (e) {
    box.textContent = '搜索失败：' + e.message;
  }
}
</script>
`, regOpen);
}

/* ------------------------------------------------------------------ */
/* handlers                                                            */
/* ------------------------------------------------------------------ */

function html(body, status = 200, extra = {}) {
  return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...extra } });
}

function redirect(location, cookies = []) {
  const h = { location };
  if (cookies.length) h['set-cookie'] = cookies.join(', ');
  return new Response(null, { status: 302, headers: h });
}

async function handle(request, env) {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method;
  const origin = url.origin;
  const regOpen = registrationEnabled(env);
  const user = await currentUser(request, env);

  // --- icons ---
  if (method === 'GET' && (pathname === '/favicon.ico' || pathname === '/favicon.svg' || pathname === '/apple-touch-icon.png')) {
    if (pathname === '/favicon.svg') {
      return new Response(ICON_SVG, { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' } });
    }
    const b64 = pathname === '/apple-touch-icon.png' ? ICON_TOUCH_B64 : ICON_ICO_B64;
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    return new Response(bytes, {
      headers: {
        'content-type': pathname === '/apple-touch-icon.png' ? 'image/png' : 'image/x-icon',
        'cache-control': 'public, max-age=86400',
      },
    });
  }

  // --- public feed output ---
  const feedMatch = /^\/feed\/([a-f0-9]+)\/([a-z0-9-]+)$/.exec(pathname);
  if (feedMatch && method === 'GET') {
    const [, token, id] = feedMatch;
    const feed = await getFeed(env, id);
    if (!feed || feed.token !== token) return new Response('Not found', { status: 404 });
    let xml = await env.KV.get('out:' + id);
    if (!xml) {
      const built = await buildFeed(env, feed, origin);
      xml = built.xml;
    }
    return new Response(xml, { status: 200, headers: { 'content-type': 'application/rss+xml; charset=utf-8', 'cache-control': 'public, max-age=300' } });
  }

  // --- auth ---
  if (pathname === '/' && method === 'GET') {
    return user ? redirect('/dashboard') : html(landingPage(regOpen));
  }
  if (pathname === '/login' && method === 'GET') return user ? redirect('/dashboard') : html(authPage('login', undefined, regOpen));
  if (pathname === '/register' && method === 'GET') {
    if (user) return redirect('/dashboard');
    if (!regOpen) return html(registrationClosedPage(false), 403);
    return html(authPage('register'));
  }

  if (pathname === '/login' && method === 'POST') {
    const b = await readBody(request);
    const email = String(b.email || '').trim().toLowerCase();
    const pw = String(b.password || '');
    const u = await getUser(env, email);
    if (!u || (await sha256(u.salt + ':' + pw)) !== u.hash) return html(authPage('login', '邮箱或密码不正确', regOpen), 401);
    const sid = await createSession(env, email);
    return redirect('/dashboard', [sessionCookie(sid)]);
  }

  if (pathname === '/register' && method === 'POST') {
    if (!regOpen) return html(registrationClosedPage(false), 403);
    const b = await readBody(request);
    const email = String(b.email || '').trim().toLowerCase();
    const pw = String(b.password || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return html(authPage('register', '邮箱格式不对'), 400);
    if (pw.length < 8) return html(authPage('register', '密码至少 8 位'), 400);
    if (await getUser(env, email)) return html(authPage('register', '这个邮箱已经注册过了'), 400);
    const salt = randToken(8);
    const hash = await sha256(salt + ':' + pw);
    await env.KV.put('user:' + email, JSON.stringify({ email, salt, hash, createdAt: Date.now() }));
    const sid = await createSession(env, email);
    return redirect('/dashboard', [sessionCookie(sid)]);
  }

  if (pathname === '/logout' && method === 'POST') {
    const sid = getCookie(request, 'rf_sid');
    if (sid) await env.KV.delete('sess:' + sid);
    return redirect('/', ['rf_sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0']);
  }

  if (!user) {
    if (pathname.startsWith('/api/')) return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } });
    return redirect('/login');
  }

  // --- dashboard ---
  if (pathname === '/dashboard' && method === 'GET') {
    const feeds = (await allFeeds(env)).filter((f) => f.owner === user.email);
    feeds.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return html(dashboardPage(user, feeds, origin, regOpen));
  }

  if (pathname === '/feeds' && method === 'POST') {
    const b = await readBody(request);
    const title = String(b.title || '').trim();
    if (!title) return redirect('/dashboard');
    const feed = {
      id: crypto.randomUUID(),
      token: randToken(6),
      owner: user.email,
      title: title.slice(0, 120),
      description: String(b.description || '').trim().slice(0, 1000),
      apps: [],
      includePrereleases: !!b.includePrereleases,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await saveFeed(env, feed);
    return redirect('/feeds/' + feed.id);
  }

  const feedRoute = /^\/feeds\/([a-z0-9-]+)(\/[a-z/]+)?$/.exec(pathname);
  if (feedRoute) {
    const feed = await getFeed(env, feedRoute[1]);
    if (!feed || feed.owner !== user.email) return html('<p>Feed 不存在</p>', 404);
    const sub = feedRoute[2] || '';

    if (sub === '' && method === 'GET') {
      const appMeta = {};
      const rels = await Promise.all(feed.apps.map((appKey) => env.KV.get('rel:' + appKey, 'json')));
      feed.apps.forEach((appKey, i) => {
        const rel = rels[i];
        appMeta[appKey] = {
          fetchedAt: rel ? rel.fetchedAt : null,
          count: rel && rel.entries ? rel.entries.length : 0,
          error: rel && rel.error ? rel.error : null,
        };
      });
      const msg = url.searchParams.get('msg') || '';
      return html(feedPage(user, feed, appMeta, origin, msg, regOpen));
    }

    if (sub === '/settings' && method === 'POST') {
      const b = await readBody(request);
      const title = String(b.title || '').trim();
      if (title) feed.title = title.slice(0, 120);
      feed.description = String(b.description || '').trim().slice(0, 1000);
      feed.includePrereleases = !!b.includePrereleases;
      await saveFeed(env, feed);
      await buildFeed(env, feed, origin);
      return redirect('/feeds/' + feed.id + '?msg=' + encodeURIComponent('已保存'));
    }

    if (sub === '/sync' && method === 'POST') {
      const slot = Math.floor(Date.now() / (5 * 60 * 1000));
      const appKey = feed.apps.length ? feed.apps[slot % feed.apps.length] : null;
      const res = await runSync(env, origin, { count: 1, appKey: appKey || undefined });
      const one = res.synced[0];
      const msg = one ? (one.ok ? (one.changed ? '已同步 ' + one.app + '（有更新）' : '已同步 ' + one.app + '（无变化）') : '同步失败：' + one.error) : '没有项目可同步';
      return redirect('/feeds/' + feed.id + '?msg=' + encodeURIComponent(msg));
    }

    if (sub === '/apps/add' && method === 'POST') {
      const b = await readBody(request);
      const key = parseAppKey(b.key);
      if (key && !feed.apps.includes(key)) {
        feed.apps.push(key);
        await saveFeed(env, feed);
        await syncApp(env, key);
        await buildFeed(env, feed, origin);
      }
      return redirect('/feeds/' + feed.id);
    }

    if (sub === '/apps/remove' && method === 'POST') {
      const b = await readBody(request);
      feed.apps = feed.apps.filter((a) => a !== String(b.key || ''));
      await saveFeed(env, feed);
      await buildFeed(env, feed, origin);
      return redirect('/feeds/' + feed.id);
    }

    if (sub === '/import' && method === 'POST') {
      const b = await readBody(request);
      const text = String(b.text || '');
      let added = 0;
      try {
        const j = JSON.parse(text);
        const keys = [];
        if (j && (j.dependencies || j.devDependencies)) {
          for (const n of Object.keys({ ...(j.dependencies || {}), ...(j.devDependencies || {}) })) keys.push('npm:' + n);
        } else if (j && (j.require || j['require-dev'])) {
          for (const n of Object.keys({ ...(j.require || {}), ...(j['require-dev'] || {}) })) {
            if (n === 'php' || n.startsWith('ext-') || n.startsWith('lib-')) continue;
            keys.push('packagist:' + n);
          }
        }
        for (const raw of keys) {
          const key = parseAppKey(raw);
          if (key && !feed.apps.includes(key)) { feed.apps.push(key); added++; }
        }
        await saveFeed(env, feed);
        await buildFeed(env, feed, origin);
      } catch (e) {
        return redirect('/feeds/' + feed.id + '?msg=' + encodeURIComponent('JSON 解析失败：' + e.message));
      }
      return redirect('/feeds/' + feed.id + '?msg=' + encodeURIComponent(`导入了 ${added} 个依赖（首次同步会在接下来的几分钟内逐个完成）`));
    }

    if (sub === '/delete' && method === 'POST') {
      await env.KV.delete('feed:' + feed.id);
      await env.KV.delete('out:' + feed.id);
      return redirect('/dashboard');
    }
  }

  // --- api ---
  if (pathname === '/api/search' && method === 'GET') {
    const provider = (url.searchParams.get('provider') || '').toLowerCase();
    const q = (url.searchParams.get('q') || '').trim();
    const p = PROVIDERS[provider];
    if (!p || !q) return new Response(JSON.stringify({ results: [] }), { headers: { 'content-type': 'application/json' } });
    try {
      const results = await p.search(q, env);
      return new Response(JSON.stringify({ results }), { headers: { 'content-type': 'application/json' } });
    } catch (e) {
      return new Response(JSON.stringify({ error: String((e && e.message) || e) }), { status: 502, headers: { 'content-type': 'application/json' } });
    }
  }

  if (pathname === '/api/sync' && method === 'POST') {
    const b = await readBody(request);
    const res = await runSync(env, origin, {
      count: parseInt(b.count || '1', 10) || 1,
      appKey: b.appKey ? parseAppKey(b.appKey) : null,
      start: b.start != null ? parseInt(b.start, 10) : null,
    });
    return new Response(JSON.stringify(res), { headers: { 'content-type': 'application/json' } });
  }

  return html('<p>404</p>', 404);
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (e) {
      return new Response('Internal error: ' + String((e && e.stack) || e), { status: 500 });
    }
  },
  async scheduled(event, env, ctx) {
    const origin = env.BASE_URL;
    if (!origin) {
      console.error('cron skipped: set the BASE_URL variable to this deployment\'s public origin');
      return;
    }
    ctx.waitUntil((async () => {
      const res = await runSync(env, origin, { count: 1 });
      console.log('cron', JSON.stringify(res));
    })());
  },
};
