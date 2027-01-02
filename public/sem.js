(() => {
  const direct = new URL('/_semo/collect', document.currentScript.src).href;
  const proxied = location.origin + '/_semo/collect';
  let useProxy = true;
  const post = async (url, proxy, data) => {
    const r = await fetch(url, { method: 'POST', body: JSON.stringify({ ...data, proxy }), signal: AbortSignal.timeout(4000) });
    const d = await r.json();
    if (!r.ok || d.semo !== 1) throw new Error('not SEMOptimizer');
    return d;
  };
  const get = n => document.cookie.match(new RegExp('(?:^|; )' + n + '=([^;]*)'))?.[1];
  const set = (n, v, age) => document.cookie = `${n}=${v}; Path=/; Max-Age=${age}; SameSite=Lax; Secure`;
  const landing = location.href, referrer = document.referrer;
  let consent = window.semConsent || {}, sent = false, queue = Promise.resolve();
  const send = () => queue = queue.then(async () => {
    const data = { url: landing, ref: referrer, consent, gpc: navigator.globalPrivacyControl === true,
      semo_bid: get('semo_bid'), semo_sid: get('semo_sid'), update: sent };
    let d;
    if (useProxy) d = await post(proxied, true, data).catch(() => { useProxy = false; });
    if (!d) d = await post(direct, false, data);
    if (d.stored) { sent = true; set('semo_bid', d.semo_bid, d.maxAge); set('semo_sid', d.semo_sid, 1800); }
    else { sent = false; set('semo_bid', '', 0); set('semo_sid', '', 0); }
  }).catch(() => {});
  window.sem = {
    // Unverified browser KPI, e.g. sem.track('lead_form'). Send revenue from a server instead.
    track: (name, { id } = {}) => queue.then(() => fetch(direct.replace(/collect$/, 'track'), { method: 'POST', keepalive: true,
      body: JSON.stringify({ name, id: id || `web-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, url: location.origin,
        semo_bid: get('semo_bid'), consent, gpc: navigator.globalPrivacyControl === true }) })).catch(() => {}),
    consent: c => { consent = { ...consent, ...c }; return send(); },
    getRef: () => queue.then(() => ({ semo_bid: get('semo_bid') || null, semo_sid: get('semo_sid') || null })),
  };
  send();
})();
