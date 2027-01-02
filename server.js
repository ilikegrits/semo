import http from 'node:http';
import geoip from 'geoip-lite';
import { app } from './app.js';
import { webhook } from './billing.js';
import { readFile } from 'node:fs/promises';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';

const { SUPABASE_URL, SUPABASE_SECRET_KEY: KEY, PORT = 3000, DEFAULT_REGION = 'us', ALLOWED_ORIGINS = '' } = process.env;
// Rules live in the policies table. A site stays on its version until it accepts a newer one.
const BASELINE = '2026-12';
const EU = 'AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE IS LI NO GB CH'.split(' ');

// Location: Cloudflare headers if a site happens to have them, else an IP lookup on this server.
// The IP is used for this lookup only and is never stored.
function regionOf(h) {
  let c = h['cf-ipcountry'], r = h['cf-region-code'];
  if (!c || c === 'XX') {
    const found = geoip.lookup(h['x-real-ip'] || '');
    c = found?.country; r = found?.region;
  }
  if (!c) return DEFAULT_REGION;
  if (EU.includes(c) || (c === 'CA' && r === 'QC')) return 'eu';
  if (c === 'CA') return 'ca';
  if (c === 'US') return r === 'CA' ? 'us_ca' : 'us';
  return 'us';
}

async function db(path, method = 'GET', body, prefer = 'return=representation') {
  const headers = { apikey: KEY, 'content-type': 'application/json', prefer };
  if (KEY.startsWith('eyJ')) headers.authorization = `Bearer ${KEY}`;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { method, headers, body: body && JSON.stringify(body) });
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return r.status === 204 ? [] : r.json();
}

let sites = new Map(), policies = new Map(), policyLoaded = 0;
async function policyFor(host) {
  if (Date.now() - policyLoaded > 60000) {
    sites = new Map((await db('sites')).map(x => [x.host, x]));
    policies = new Map((await db('policies')).map(x => [x.version, x.rules]));
    policyLoaded = Date.now();
  }
  const site = sites.get(host);
  if (!site || site.enforced === 'suspended' || site.consent_level === 'paused') return null; // not set up, or suspended
  if (process.env.BILLING_REQUIRED === 'true' && !site.billing_exempt && !['active', 'trialing', 'past_due'].includes(site.billing_status)) return null;
  const version = site.policy_version || BASELINE;
  return { excluded: site.excluded || [], level: site.enforced || site.consent_level, version, rules: policies.get(version) };
}

let registry = new Map(), loaded = 0;
async function parameters() {
  if (Date.now() - loaded > 60000) {
    registry = new Map((await db('parameters?active=is.true')).map(p => [p.name.toLowerCase(), p]));
    loaded = Date.now();
  }
  return registry;
}

function classify(params, reg, ref) {
  const medium = params.utm_medium, campaign = params.utm_campaign || params.gad_campaignid || params.campaignid;
  const paid = /cpc|ppc|paid|display/i.test(medium || '');
  const click = Object.keys(params).map(k => reg.get(k)).find(p => p?.is_click_id && (p.name !== 'fbclid' || paid));
  if (click) return { source: click.platform, medium: 'paid', campaign };
  if (params.utm_source) return { source: params.utm_source, medium: medium || null, campaign };
  if (!ref) return { source: 'direct', medium: 'none' };
  const rules = [['ai', /chatgpt|openai|claude\.ai|perplexity|gemini\.google|copilot/], ['maps', /maps\./],
    ['organic', /(^|\.)(google|bing|duckduckgo|yahoo|yandex|ecosia)\./], ['social', /facebook|instagram|linkedin|tiktok|pinterest|reddit|twitter|(^|\.)t\.co$|(^|\.)x\.com$/]];
  return { source: ref, medium: rules.find(([, re]) => re.test(ref))?.[0] || 'referral' };
}

const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return null; } };

const cookie = (h, n) => h.cookie?.match(new RegExp('(?:^|; )' + n + '=([^;]*)'))?.[1];
const setCookie = (n, v, age) => `${n}=${v}; Path=/_semo; Max-Age=${age}; HttpOnly; Secure; SameSite=Lax`;

async function collect(body, headers, geo) {
  const policy = await policyFor(host(body.url));
  if (!policy) return { stored: false };
  const region = regionOf(geo), { level, version, rules } = policy;
  const rule = level === 'medium' ? rules.medium[region] || rules.medium.us
    : rules.medium[level] || rules[level] || { analytics: true, ads: false, gpc: ['analytics', 'ads'], days: 180 }; // last: minimal
  const gpc = headers['sec-gpc'] === '1' || body.gpc === true;
  const allow = k => !(gpc && rule.gpc.includes(k)) && (typeof body.consent?.[k] === 'boolean' ? body.consent[k] : rule[k]);
  const consent = { analytics: allow('analytics'), ads: allow('ads'), gpc };
  if (!consent.analytics) return { stored: false };

  if (body.proxy) { body.semo_bid = cookie(headers, 'semo_srv_bid') || body.semo_bid; body.semo_sid = cookie(headers, 'semo_srv_sid') || body.semo_sid; }
  const url = new URL(body.url), site = host(body.url), reg = await parameters();
  const params = {}, dropped = [], unknown = [];
  for (const [rawKey, raw] of url.searchParams) {
    const k = rawKey.toLowerCase().slice(0, 64), v = raw.slice(0, 500), p = reg.get(k);
    if (p) { if (p.category === 'ads' && !consent.ads) dropped.push(k); else params[k] = v.includes('@') ? '[removed]' : v; }
    else {
      const likely = /(clid|cid)$/.test(k) || /^(?=.*\d)(?=.*[a-z])[\w-]{20,}$/i.test(v);
      unknown.push({ name: k, value: likely && consent.ads ? v : null, site });
    }
  }
  // the site's custom profile: these are never stored
  for (const k of policy.excluded) if (k in params) { delete params[k]; dropped.push(k); }
  let ref = host(body.ref); if (ref === site || policy.excluded.includes('referrer')) ref = null;
  const found = classify(params, reg, ref);

  let bid = /^b_[\w-]{36}$/.test(body.semo_bid) ? body.semo_bid : null, key;
  if (bid) key = (await db(`id_aliases?semo_bid=eq.${bid}`))[0]?.semo_vid;
  if (!key) {
    bid = `b_${randomUUID()}`;
    key = (await db('visitors', 'POST', {}))[0].semo_vid;
    await db('id_aliases', 'POST', { semo_bid: bid, semo_vid: key });
  }
  let session;
  if (/^s_[\w-]{36}$/.test(body.semo_sid)) session = (await db(`sessions?semo_sid=eq.${body.semo_sid}&semo_vid=eq.${key}`))[0];
  const campaignHit = Object.keys(params).some(k => k === 'utm_source' || reg.get(k)?.is_click_id);
  const changed = !body.update && campaignHit && JSON.stringify(Object.entries(params).sort()) !== JSON.stringify(Object.entries(session?.params || {}).sort());
  const fresh = !session || changed || Date.now() - Date.parse(session.last_seen) > 30 * 60000;
  const now = new Date().toISOString();
  if (fresh) {
    session = { semo_sid: `s_${randomUUID()}`, semo_vid: key, site, ...found, referrer_domain: ref, landing_path: url.pathname, params };
    await db('sessions', 'POST', session);
  } else {
    const patch = { last_seen: now };
    if (body.update && campaignHit) Object.assign(patch, found, { params });
    await db(`sessions?semo_sid=eq.${session.semo_sid}`, 'PATCH', patch);
  }
  if (!body.update) {
    await db('events', 'POST', { semo_sid: session.semo_sid, name: 'pageview', path: url.pathname, region, preset_version: `${version}-${level}`, consent, dropped });
    if (unknown.length) await db('unknown_params', 'POST', unknown.slice(0, 20).map(u => ({ ...u, semo_sid: session.semo_sid })));
  }
  return { stored: true, semo_bid: bid, semo_sid: session.semo_sid, maxAge: rule.days * 86400 };
}

// Admin pages: HTTP Basic auth, any user name, password from ADMIN_PASSWORD.
let failures = 0;
setInterval(() => failures = 0, 60000);
const sha = v => createHash('sha256').update(v).digest();
function authorized(req, res) {
  const { ADMIN_PASSWORD } = process.env;
  if (!ADMIN_PASSWORD) return void res.writeHead(404).end();
  if (failures >= 20) return void res.writeHead(429).end('Too many attempts. Wait a minute.');
  const given = Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString();
  const password = given.slice(given.indexOf(':') + 1);
  if (req.headers.authorization && timingSafeEqual(sha(password), sha(ADMIN_PASSWORD))) return true;
  if (req.headers.authorization) failures++;
  res.writeHead(401, { 'www-authenticate': 'Basic realm="SEMOptimizer", charset="UTF-8"' }).end();
}

async function readBody(req) {
  let text = '';
  for await (const chunk of req) { text += chunk; if (text.length > 8000) throw Object.assign(new Error('too large'), { status: 413 }); }
  try { return JSON.parse(text); } catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); }
}
const fail = message => { throw Object.assign(new Error(message), { status: 400 }); };

async function saveKpi(host, b, verified = true) {
  if (!/^[\w .-]{1,64}$/.test(b?.name || '')) fail('name is required (letters, numbers, spaces, _ . -)');
  const id = String(b.id ?? '').slice(0, 128);
  if (!id || id.includes('@')) fail('id is required and must not be an email address');
  const value = b.value == null ? null : Number(b.value);
  if (value !== null && !Number.isFinite(value)) fail('value must be a number');
  const when = b.occurred_at ? new Date(b.occurred_at) : new Date();
  if (isNaN(when)) fail('occurred_at is not a date');
  let vid = null;
  if (/^b_[\w-]{36}$/.test(b.semo_bid)) {
    const found = (await db(`id_aliases?semo_bid=eq.${b.semo_bid}`))[0]?.semo_vid;
    // only match visitors this site has actually seen
    if (found && (await db(`sessions?semo_vid=eq.${found}&site=eq.${encodeURIComponent(host)}&limit=1`)).length) vid = found;
  }
  const row = { host, name: b.name, external_id: id, value, currency: String(b.currency || 'USD').toUpperCase().slice(0, 3), occurred_at: when.toISOString(), verified };
  if (vid) row.semo_vid = vid;
  await db('conversions?on_conflict=host,name,external_id', 'POST', row, `resolution=${verified ? 'merge' : 'ignore'}-duplicates,return=representation`); // browser events never overwrite
  return { ok: true, matched: !!vid };
}

// Every HTML page gets the banner and navigation, and is hidden from search engines for now.
const BANNER = `<div style="background:#ffb300;color:#000;text-align:center;padding:.3rem;font:600 14px system-ui">UNDER CONSTRUCTION</div>`;
// Browser events are unverified: no money values, consent applied, limited per address.
let tracked = new Map();
setInterval(() => tracked = new Map(), 60000);
async function track(b, headers) {
  const policy = await policyFor(host(b.url));
  if (!policy) return { stored: false };
  const { level, rules } = policy, region = regionOf(headers);
  const rule = level === 'medium' ? rules.medium[region] || rules.medium.us : rules.medium[level] || rules[level] || { analytics: true, gpc: ['analytics'] };
  const gpc = headers['sec-gpc'] === '1' || b.gpc === true;
  if ((gpc && rule.gpc.includes('analytics')) || !(b.consent?.analytics ?? rule.analytics)) return { stored: false };
  return saveKpi(host(b.url), { name: b.name, id: b.id, semo_bid: b.semo_bid }, false);
}

const file = async (res, name, type) => {
  let body = await readFile(new URL(name, import.meta.url));
  if (type.startsWith('text/html')) {
    const logo = name.endsWith('portal.html') ? '' : '<a href="/"><img class="semo-logo" src="/logo.png" alt="SEMOptimizer"></a>';
    body = body.toString()
      .replace('</head>', '<link rel="icon" href="/favicon.png"><link rel="stylesheet" href="/theme.css"></head>')
      .replace(/<body[^>]*>/i, tag => tag + BANNER + logo);
    res.setHeader('x-robots-tag', 'noindex');
  }
  res.writeHead(200, { 'content-type': type }).end(body);
};

http.createServer(async (req, res) => {
  try {
    const path = req.url.split('?')[0];
    if (req.method === 'GET' && ['/', '/index.html', '/app'].includes(path)) return await file(res, 'public/portal.html', 'text/html; charset=utf-8');
    if (req.method === 'GET' && (path === '/sem.js' || path === '/_semo/sem.js')) return await file(res, 'public/sem.js', 'text/javascript');
    if (req.method === 'GET' && (path === '/admin' || path === '/admin/data')) {
      if (!authorized(req, res)) return;
      res.setHeader('cache-control', 'no-store');
      if (path === '/admin') return await file(res, 'public/admin.html', 'text/html; charset=utf-8');
      const days = [1, 7, 30, 90].includes(+new URL(req.url, 'http://x').searchParams.get('days')) ? +new URL(req.url, 'http://x').searchParams.get('days') : 30;
      const [sessions, stats, unknown] = await Promise.all([
        db('sessions?select=semo_sid,last_seen,site,source,medium,campaign,params,events(at,path,consent,dropped,region,preset_version)&order=last_seen.desc&limit=50&events.order=at.desc'),
        db('rpc/session_stats', 'POST', { p_days: days }),
        db('unknown_params?select=name,value,site,seen_at&order=seen_at.desc&limit=50'),
      ]);
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ sessions, stats, unknown }));
    }
    const assets = { '/theme.css': 'text/css', '/logo.png': 'image/png', '/hero.png': 'image/png', '/favicon.png': 'image/png' };
    if (req.method === 'GET' && Object.hasOwn(assets, path)) return await file(res, 'public' + path, assets[path]);
    if (req.method === 'POST' && path === '/stripe/webhook') return await webhook(req, res, { db, reload: () => policyLoaded = 0 });
    if (req.method === 'GET' && path === '/docs') return await file(res, 'public/docs.html', 'text/html; charset=utf-8');
    if (path.startsWith('/api/')) return await app(req, res, { db, readBody, reload: () => policyLoaded = 0 });
    if (req.method === 'GET' && path === '/account') return await file(res, 'public/app.html', 'text/html; charset=utf-8');
    if (req.method === 'GET' && path === '/app/analytics') return await file(res, 'public/analytics.html', 'text/html; charset=utf-8');
    if (req.method === 'POST' && path === '/v1/events') { // server-to-server KPI events
      const key = (req.headers.authorization || '').replace(/^Bearer /, '');
      const site = key && (await db(`sites?kpi_key_hash=eq.${sha(key).toString('hex')}`))[0];
      if (!site) return res.writeHead(401).end('unknown key');
      const out = await saveKpi(site.host, await readBody(req));
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
    }
    if (path === '/analytics' || path === '/analytics/data' || path === '/analytics/test-kpi') {
      if (!authorized(req, res)) return;
      res.setHeader('cache-control', 'no-store');
      if (path === '/analytics') return await file(res, 'public/analytics.html', 'text/html; charset=utf-8');
      const json = data => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      if (path === '/analytics/test-kpi') {
        // the custom header blocks cross-site form posts
        if (req.method !== 'POST' || req.headers['x-semo'] !== '1') return res.writeHead(403).end();
        return json(await saveKpi('semoptimizer.com', await readBody(req)));
      }
      const q = new URL(req.url, 'http://x').searchParams;
      const days = [1, 7, 30, 90].includes(+q.get('days')) ? +q.get('days') : 30;
      const sites = (await db('sites?select=host&order=host')).map(x => x.host);
      const site = sites.includes(q.get('site')) ? q.get('site') : sites[0];
      return json({ sites, site, report: await db('rpc/site_report', 'POST', { p_site: site, p_days: days }) });
    }
    if (req.method === 'POST' && path === '/_semo/track') {
      const origin = req.headers.origin, from = host(origin), ip = req.headers['x-real-ip'] || req.socket.remoteAddress;
      await policyFor(from);
      if (!sites.has(from) && !ALLOWED_ORIGINS.split(',').includes(origin)) return res.writeHead(403).end();
      tracked.set(ip, (tracked.get(ip) || 0) + 1);
      if (tracked.get(ip) > 10) return res.writeHead(429).end();
      const body = await readBody(req);
      if (host(body.url) !== from) return res.writeHead(400).end();
      return res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': origin }).end(JSON.stringify(await track(body, req.headers)));
    }
    if (req.method === 'POST' && path === '/_semo/collect') {
      const origin = req.headers.origin;
      const from = host(origin);
      await policyFor(from); // loads the site list
      if (!sites.has(from) && !ALLOWED_ORIGINS.split(',').includes(origin)) return res.writeHead(403).end();
      let text = '';
      for await (const chunk of req) { text += chunk; if (text.length > 8000) return res.writeHead(413).end(); }
      const body = JSON.parse(text);
      if (host(body.url) !== from) return res.writeHead(400).end();
      // A client's proxy hides the visitor's location, so there only the headers it forwards count.
      const ownSite = host(origin) === host(`https://${req.headers.host}`);
      const geo = body.proxy && !ownSite ? { 'cf-ipcountry': req.headers['x-semo-country'], 'cf-region-code': req.headers['x-semo-region'], 'x-real-ip': req.headers['x-semo-ip'] } : req.headers;
      const out = await collect(body, req.headers, geo);
      const head = { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': origin };
      if (body.proxy) head['set-cookie'] = out.stored
        ? [setCookie('semo_srv_bid', out.semo_bid, out.maxAge), setCookie('semo_srv_sid', out.semo_sid, 1800)]
        : [setCookie('semo_srv_bid', '', 0), setCookie('semo_srv_sid', '', 0)];
      return res.writeHead(200, head).end(JSON.stringify({ semo: 1, ...out }));
    }
    res.writeHead(404).end();
  } catch (e) { console.error(e.message); res.writeHead(e.status || 500).end(e.status ? e.message : ''); }
}).listen(PORT, '0.0.0.0');

// delete held unknown values after 30 days
setInterval(() => db(`unknown_params?seen_at=lt.${new Date(Date.now() - 30 * 864e5).toISOString()}`, 'DELETE').catch(e => console.error(e.message)), 864e5);
