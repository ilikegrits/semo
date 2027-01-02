// Customer accounts: Supabase Auth on the server, tokens in HttpOnly cookies.
import { createHmac } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import { billingLink } from './billing.js';

const { SUPABASE_URL, SUPABASE_SECRET_KEY: KEY } = process.env;
const LEVELS = ['low', 'minimal', 'medium', 'eu', 'ca', 'us_ca', 'us', 'high', 'paused'];
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

async function auth(path, body, token, method = body ? 'POST' : 'GET') {
  const headers = { apikey: KEY, 'content-type': 'application/json' };
  if (token || KEY.startsWith('eyJ')) headers.authorization = `Bearer ${token || KEY}`;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/${path}`, { method, headers, body: body && JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) fail(d.msg || d.error_description || d.message || 'Request failed', r.status);
  return d;
}

const cookie = (req, n) => req.headers.cookie?.match(new RegExp('(?:^|; )' + n + '=([^;]*)'))?.[1];
const session = (res, s) => res.setHeader('set-cookie', [['semo_auth', s?.access_token, 3600], ['semo_refresh', s?.refresh_token, 2592000]]
  .map(([n, v, age]) => `${n}=${v || ''}; Path=/; Max-Age=${v ? age : 0}; HttpOnly; Secure; SameSite=Lax`));

async function currentUser(req, res) {
  const token = cookie(req, 'semo_auth'), refresh = cookie(req, 'semo_refresh');
  if (token) { try { return await auth('user', null, token); } catch {} }
  if (refresh) {
    try { const s = await auth('token?grant_type=refresh_token', { refresh_token: refresh }); session(res, s); return s.user; } catch {}
  }
  fail('Please log in.', 401);
}

// Only someone who controls the domain's DNS can add it.
const txtValue = (user, host) => 'semo-verify=' + createHmac('sha256', KEY).update(`${user.id}:${host}`).digest('hex').slice(0, 32);
const cleanHost = v => {
  const h = String(v || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '');
  if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(h)) fail('Enter a domain such as example.com');
  return h;
};

// Public demo: our own site only, summarized. No IDs, no parameter values, no money amounts.
const DEMO = 'semoptimizer.com';
let demo, demoAt = 0;
const label = v => String(v || 'direct').replace(/[^\w.\- ]/g, '').slice(0, 40) || 'other';
function channel(x) {
  const m = (x.medium || '').toLowerCase(), s = (x.source || 'direct').toLowerCase();
  return /cpc|ppc|paid|display/.test(m) ? 'Paid' : m === 'ai' || /chatgpt|openai|claude|perplexity|gemini|copilot/.test(s) ? 'AI' : /maps/.test(m + s) ? 'Maps'
    : /social/.test(m) ? 'Social' : /email/.test(m) ? 'Email' : m === 'organic' ? 'Organic' : m === 'referral' ? 'Referral' : s === 'direct' ? 'Direct' : 'Other';
}
async function liveData(db) {
  if (demo && Date.now() - demoAt < 10000) return demo;
  const since = new Date(Date.now() - 30 * 864e5).toISOString();
  const [visits, kpis] = await Promise.all([
    db(`sessions?site=eq.${DEMO}&started_at=gte.${since}&select=semo_vid,started_at,source,medium,landing_path,params,events(dropped)&order=started_at.desc&limit=1000`),
    db(`conversions?host=eq.${DEMO}&occurred_at=gte.${since}&select=name,semo_vid,occurred_at&limit=1000`),
  ]);
  const visitors = new Map();
  const list = visits.map(v => {
    if (!visitors.has(v.semo_vid)) visitors.set(v.semo_vid, visitors.size);
    return { u: visitors.get(v.semo_vid), at: v.started_at, channel: channel(v), source: label(v.source), page: String(v.landing_path || '/').slice(0, 60),
      collected: Object.keys(v.params || {}), dropped: v.events?.[0]?.dropped || [] };
  });
  demoAt = Date.now();
  return demo = { visits: list, kpis: kpis.map(k => {
    const last = visits.find(v => k.semo_vid && v.semo_vid === k.semo_vid && Date.parse(v.started_at) <= Date.parse(k.occurred_at));
    return { name: label(k.name), channel: last ? channel(last) : 'Not matched', source: last ? label(last.source) : '-' };
  }) };
}

// Public consent demo: how often each field appears on our own site. Values are masked.
let seenDemo, seenAt = 0;
async function consentDemo(db) {
  if (seenDemo && Date.now() - seenAt < 30000) return seenDemo;
  const row = (await db(`sites?host=eq.${DEMO}&select=consent_level,enforced,policy_version`))[0];
  const [policy, fields, visits] = await Promise.all([
    db(`policies?version=eq.${encodeURIComponent(row.policy_version)}`), db('parameters?active=is.true&select=name,category&order=category,name'),
    db(`sessions?site=eq.${DEMO}&select=params,landing_path,referrer_domain&order=last_seen.desc&limit=200`)]);
  const seen = {};
  for (const v of visits) for (const [k, value] of Object.entries({ ...v.params, page: v.landing_path, referrer: v.referrer_domain })) {
    if (!value) continue;
    const item = seen[k] ||= [0, String(value).replace(/[^\w./-]/g, '').slice(0, 3) + '…'];
    item[0]++;
  }
  seenAt = Date.now();
  return seenDemo = { consent_level: row.consent_level, enforced: row.enforced, rules: policy[0].rules, fields, seen, total: visits.length, role: 'public' };
}

export async function app(req, res, { db, readBody, reload }) {
  const url = new URL(req.url, 'http://x'), route = url.pathname.slice(5);
  const send = data => res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(data));
  let b = {};
  if (req.method === 'POST') {
    if (req.headers['x-semo'] !== '1') fail('Forbidden', 403); // blocks cross-site form posts
    b = await readBody(req);
  }
  const password = () => String(b.password || '').length >= 10 ? b.password : fail('Use a password of at least 10 characters.');

  if (req.method === 'POST') {
    if (route === 'signup') { await auth('signup', { email: b.email, password: password(), data: { company: String(b.company || '').slice(0, 100), monthly_visits: parseInt(b.visits) || null } }); return send({ message: 'Check your email to confirm your account, then log in.' }); }
    if (route === 'login') { session(res, await auth('token?grant_type=password', { email: b.email, password: b.password })); return send({}); }
    if (route === 'logout') { session(res, null); return send({}); }
    if (route === 'forgot') { await auth('recover', { email: b.email }); return send({ message: 'If that account exists, a reset link is on its way.' }); }
    if (route === 'password') { await auth('user', { password: password() }, String(b.token), 'PUT'); return send({ message: 'Password changed. You can log in now.' }); }
  }

  if (req.method === 'GET' && route === 'live') return send(await liveData(db));
  if (req.method === 'GET' && route === 'live-consent') return send(await consentDemo(db));
  const user = await currentUser(req, res);
  // Sites the user owns, plus those of accounts that added their confirmed email.
  const mine = async () => {
    const teams = user.email_confirmed_at ? await db(`members?email=eq.${encodeURIComponent(user.email)}`) : [];
    const ids = [user.id, ...teams.map(t => t.owner_id)];
    const sites = await db(`sites?owner_id=in.(${ids})&select=host,consent_level,enforced,owner_id,billing_status,billing_exempt,stripe_customer&order=host`);
    return sites.map(s => ({ ...s, role: s.owner_id === user.id ? 'owner' : teams.find(t => t.owner_id === s.owner_id).role }));
  };

  if (req.method === 'GET' && route === 'me') {
    const sites = await mine();
    for (const s of sites) s.last_seen = (await db(`sessions?site=eq.${s.host}&select=last_seen&order=last_seen.desc&limit=1`))[0]?.last_seen;
    const terms = (await db('terms?order=published_at.desc&limit=1'))[0];
    const team = await db(`members?owner_id=eq.${user.id}&select=email,role&order=email`);
    return send({ email: user.email, sites: sites.map(({ stripe_customer, owner_id, ...s }) => s), terms, team, payments: process.env.PAYMENTS_ENABLED === 'true' });
  }
  if (req.method === 'GET' && route === 'report') {
    const sites = (await mine()).map(s => s.host);
    if (!sites.length) fail('Add a website first.');
    const site = sites.includes(url.searchParams.get('site')) ? url.searchParams.get('site') : sites[0];
    const days = [1, 7, 30, 90].includes(+url.searchParams.get('days')) ? +url.searchParams.get('days') : 30;
    return send({ sites, site, report: await db('rpc/site_report', 'POST', { p_site: site, p_days: days }) });
  }
  if (req.method === 'GET' && (route === 'examples' || route === 'journeys')) {
    const site = url.searchParams.get('site');
    if (!(await mine()).some(s => s.host === site)) fail('Not your website.', 403);
    const where = `site=eq.${encodeURIComponent(site)}`;
    if (route === 'examples') return send({ sessions: await db(`sessions?${where}&select=semo_sid,last_seen,source,medium,params,landing_path,referrer_domain,events(dropped,region)&order=last_seen.desc&limit=50`) });
    const since = new Date(Date.now() - 90 * 864e5).toISOString();
    const media = await db(`media_weeks?host=eq.${encodeURIComponent(site)}&week=gte.${since.slice(0, 10)}&select=spend`);
    const [rows, visits] = await Promise.all([
      db(`conversions?host=eq.${encodeURIComponent(site)}&occurred_at=gte.${since}&order=occurred_at.desc&limit=1000`),
      db(`sessions?${where}&select=semo_vid,source,medium,campaign,started_at&order=started_at.desc&limit=1000`),
    ]);
    visits.reverse();
    return send({ spend: media.reduce((a, m) => a + Number(m.spend || 0), 0), conversions: rows.map(c => ({ life: c.customer_life, id: c.external_id, name: c.name, value: c.value, currency: c.currency, at: c.occurred_at,
      touches: visits.filter(v => c.semo_vid && v.semo_vid === c.semo_vid && Date.parse(v.started_at) <= Date.parse(c.occurred_at))
        .map(v => ({ source: v.source, medium: v.medium, campaign: v.campaign, at: v.started_at })) })) });
  }
  if (req.method === 'GET' && route === 'consent') {
    const site = (await mine()).find(s => s.host === url.searchParams.get('site')) || fail('Not your website.', 403);
    const where = encodeURIComponent(site.host);
    const row = (await db(`sites?host=eq.${where}&select=consent_level,enforced,excluded,profile_name,policy_version`))[0];
    const [policy, fields, visits] = await Promise.all([
      db(`policies?version=eq.${encodeURIComponent(row.policy_version)}`), db('parameters?active=is.true&select=name,category&order=category,name'),
      db(`sessions?site=eq.${where}&select=params,landing_path,referrer_domain&order=last_seen.desc&limit=50`)]);
    return send({ ...row, role: site.role, rules: policy[0].rules, fields, visits });
  }
  if (req.method === 'GET' && route === 'media') {
    const site = url.searchParams.get('site');
    if (!(await mine()).some(s => s.host === site)) fail('Not your website.', 403);
    return send({ rows: await db(`media_weeks?host=eq.${encodeURIComponent(site)}&order=week.desc&limit=5000`) });
  }
  if (req.method !== 'POST') fail('Not found', 404);
  if (route === 'invite' || route === 'remove') {
    const email = String(b.member || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('Enter a valid email address.');
    if (route === 'remove') await db(`members?owner_id=eq.${user.id}&email=eq.${encodeURIComponent(email)}`, 'DELETE');
    else {
      if (!['admin', 'analyst', 'legal'].includes(b.role)) fail('Choose a role.');
      await db('members?on_conflict=owner_id,email', 'POST', { owner_id: user.id, email, role: b.role }, 'resolution=merge-duplicates,return=representation');
    }
    return send({ message: route === 'remove' ? 'Removed.' : 'Added. Ask them to sign up at this address with that email.' });
  }
  const host = cleanHost(b.host);
  if (route === 'verify') return send({ txt: txtValue(user, host) });
  if (route === 'site') {
    if (!LEVELS.includes(b.level)) fail('Choose a consent setting.');
    if (!b.authority || !String(b.name || '').trim()) fail('Enter your name and confirm you can accept the terms.');
    const records = await resolveTxt(host).catch(() => []);
    if (!records.some(r => r.join('') === txtValue(user, host))) fail('The DNS TXT record was not found yet. DNS changes can take a while.');
    await db('rpc/claim_site', 'POST', { p_owner: user.id, p_host: host, p_level: b.level, p_terms: b.terms, p_name: String(b.name).slice(0, 100), p_email: user.email });
    reload();
    return send({ message: `${host} added. Now install the tag.` });
  }
  const site = (await mine()).find(s => s.host === host) || fail('Not your website.', 403);
  if (route === 'billing') {
    if (process.env.PAYMENTS_ENABLED !== 'true') fail('Payments are not open yet.');
    if (site.role !== 'owner') fail('Only the account owner can manage billing.', 403);
    return send({ url: await billingLink(site, user.email) });
  }
  if (!['owner', 'admin'].includes(site.role)) fail('Your role can view only.', 403);
  if (route === 'level') {
    if (!LEVELS.includes(b.level)) fail('Unknown setting.');
    await db(`sites?host=eq.${host}`, 'PATCH', { consent_level: b.level });
    await db('site_changes', 'POST', { host, consent_level: b.level, changed_by: user.email });
    reload();
    return send({ message: 'Saved. It applies within a minute.' });
  }
  if (route === 'profile') {
    const excluded = Array.isArray(b.excluded) ? b.excluded.filter(k => /^[\w-]{1,64}$/.test(k)).slice(0, 100) : fail('Nothing to save.');
    const name = String(b.name || '').trim().slice(0, 60) || fail('Name the profile.');
    await db(`sites?host=eq.${host}`, 'PATCH', { excluded, profile_name: name });
    await db('site_changes', 'POST', { host, consent_level: `profile ${name}: excludes ${excluded.join(' ') || 'nothing'}`, changed_by: user.email });
    reload();
    return send({ message: `Saved “${name}”. It applies within a minute.` });
  }
  if (route === 'import' || route === 'media') {
    const rows = Array.isArray(b.rows) && b.rows.length <= 50 ? b.rows : fail('No rows to import.');
    const num = v => { if (v === undefined || v === '') return null; const n = Number(String(v).replace(/[$,]/g, '')); return Number.isFinite(n) ? n : fail(`Not a number: ${v}`); };
    const date = v => { const d = new Date(v); return isNaN(d) ? fail(`Not a date: ${v}`) : d; };
    if (route === 'media') {
      const clean = rows.map(r => {
        const d = date(r.week); d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7); // Monday
        const channel = String(r.channel || '').trim().slice(0, 40) || fail('Every row needs a channel.');
        return { host, week: d.toISOString().slice(0, 10), channel, spend: num(r.spend), impressions: num(r.impressions), revenue: num(r.total_revenue) };
      });
      await db('media_weeks?on_conflict=host,week,channel', 'POST', clean, 'resolution=merge-duplicates,return=representation');
    } else for (const r of rows) {
      if (!r.id || !r.name || String(r.id).includes('@')) fail('Each row needs a name and an id that is not an email address.');
      const set = {};
      if (r.value) set.value = num(r.value);
      if (r.currency) set.currency = r.currency.toUpperCase().slice(0, 3);
      if (r.customer_life) set.customer_life = /^new$/i.test(r.customer_life) ? 'new' : 'returning';
      if (r.time) set.occurred_at = date(r.time).toISOString();
      const row = { host, name: String(r.name).slice(0, 64), external_id: String(r.id).slice(0, 128) };
      const found = await db(`conversions?host=eq.${encodeURIComponent(host)}&name=eq.${encodeURIComponent(row.name)}&external_id=eq.${encodeURIComponent(row.external_id)}&select=id`);
      if (!found.length) await db('conversions', 'POST', { ...row, ...set });
      else if (Object.keys(set).length) await db(`conversions?id=eq.${found[0].id}`, 'PATCH', set);
    }
    return send({ message: 'Imported.' });
  }
  if (route === 'key') return send({ key: await db('rpc/create_kpi_key', 'POST', { p_host: host }) });
  fail('Not found', 404);
}
