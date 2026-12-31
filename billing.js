// Stripe: one subscription per website. Card details never touch this server.
import { createHmac, timingSafeEqual } from 'node:crypto';
const BASE = process.env.BASE_URL || 'https://semoptimizer.com';

async function stripe(path, params) {
  if (!process.env.STRIPE_SECRET_KEY) throw Object.assign(new Error('Billing is not set up yet.'), { status: 400 });
  const r = await fetch(`https://api.stripe.com/v1/${path}`, { method: 'POST',
    headers: { authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` }, body: new URLSearchParams(params) });
  const d = await r.json();
  if (!r.ok) throw Object.assign(new Error(d.error?.message || 'Payment provider error'), { status: 400 });
  return d;
}

export async function billingLink(site, email) {
  const back = `${BASE}/app`;
  if (site.stripe_customer && !['canceled', 'incomplete_expired', null].includes(site.billing_status))
    return (await stripe('billing_portal/sessions', { customer: site.stripe_customer, return_url: back })).url;
  return (await stripe('checkout/sessions', { mode: 'subscription', success_url: back, cancel_url: back, customer_email: email,
    'line_items[0][price]': process.env.STRIPE_PRICE_ID, 'line_items[0][quantity]': '1',
    'subscription_data[metadata][host]': site.host })).url;
}

export async function webhook(req, res, { db, reload }) {
  let raw = '';
  req.setEncoding('utf8');
  for await (const chunk of req) { raw += chunk; if (raw.length > 200000) return res.writeHead(413).end(); }
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const parts = (req.headers['stripe-signature'] || '').split(',').map(p => p.split('='));
  const t = parts.find(p => p[0] === 't')?.[1];
  const expected = secret && createHmac('sha256', secret).update(`${t}.${raw}`).digest();
  const ok = expected && Math.abs(Date.now() / 1000 - t) < 300 && parts.some(([k, v]) => {
    const given = Buffer.from(v || '', 'hex');
    return k === 'v1' && given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!ok) return res.writeHead(400).end('bad signature');
  const event = JSON.parse(raw), sub = event.data.object, host = sub.metadata?.host;
  if (event.type.startsWith('customer.subscription.') && host) {
    // the end of an old subscription must not switch off a newer one
    const only = event.type.endsWith('deleted') ? `&stripe_subscription=eq.${encodeURIComponent(sub.id)}` : '';
    await db(`sites?host=eq.${encodeURIComponent(host)}${only}`, 'PATCH',
      { billing_status: sub.status, stripe_subscription: sub.id, stripe_customer: sub.customer });
    reload();
  }
  res.writeHead(200).end();
}
