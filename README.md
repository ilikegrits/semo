# semo

# SEMOptimizer, phase 1

1. Supabase: open the SQL Editor and run `supabase/schema.sql` once.
2. GitHub: add `package.json`, `server.js` and `public/sem.js` next to `index.html`.
3. Railway variables:
   - `SUPABASE_URL` (project URL)
   - `SUPABASE_SECRET_KEY` (secret or service_role key; never put it in GitHub)
   - `ALLOWED_ORIGINS` e.g. `https://semoptimizer.com,https://www.semoptimizer.com`
4. In `index.html`, before `</body>`: `<script src="/sem.js"></script>`
5. Run `supabase/consent-level.sql`.
6. Test: visit `/?utm_source=test&utm_medium=cpc&gclid=abc123`, then check the `sessions` table.

## Consent protection level (per site, column `sites.consent_level`; changes apply within a minute)

| Level | Before the visitor chooses | Browser opt-out signal (GPC) |
|---|---|---|
| low (default) | Collects analytics and ad IDs | Drops ad IDs |
| medium | Depends on region (Cloudflare location headers, else DEFAULT_REGION) | Depends on region |
| high | Collects nothing | Stops everything |

An explicit refusal through `sem.consent()` is honored at every level. Low and medium settings are drafts for legal review.

Not built yet: consent platform adapters, admin screen for unknown IDs (see `unknown_params`), bot filtering,
rate limits, retention for sessions and events, KPI API, reports.

## Longer-lasting cookies: the /_semo/ path

The snippet first tries `/_semo/collect` on the site it is on. If that works, the server sets the cookies.
If not, it posts to the server the script came from and keeps the cookies in the browser.
semoptimizer.com needs no setup. A client site adds a proxy, for example in nginx:

    location /_semo/ {
      proxy_pass https://semoptimizer.com/_semo/;
      proxy_ssl_server_name on;
      proxy_set_header Host semoptimizer.com;
      proxy_set_header Cookie "semo_srv_bid=$cookie_semo_srv_bid; semo_srv_sid=$cookie_semo_srv_sid";
      proxy_set_header X-Semo-IP $remote_addr;    # visitor IP, used only to find the region
    }

The Cookie line stops the client's own cookies from reaching us. Without the location headers, visitors get
DEFAULT_REGION. Keep loading the script from `https://semoptimizer.com/sem.js` so the fallback works,
and add each client origin to ALLOWED_ORIGINS.

## Policy updates

Run `supabase/policies.sql` once. Each month: review the laws, and if rules change insert a new row in `policies`
(never edit a published one), then notify clients. A site changes only when `accept_policy()` is run for it.

## Client setup and enforcement

Run `supabase/terms.sql` once. From then on only sites in the `sites` table are collected. Add one with:

    select setup_site('example.com','medium','draft-1','Jane Doe','jane@example.com',true);

If a required change is not accepted by its deadline, after notice set `sites.enforced` to `medium`, `high` or
`suspended` and write why in `enforced_reason`. The terms text is a draft until a lawyer approves it.

## Visitor location

Found on the server from the visitor's IP (geoip-lite, which includes GeoLite2 data created by MaxMind,
https://www.maxmind.com). Cloudflare is not needed. Unknown locations are treated as `us`.
The bundled data ages, so update the geoip-lite version regularly, for example at the monthly review.

## Analytics page and KPI events

`/analytics` (same password as `/admin`) shows one site's report. Run `supabase/stats.sql` and `supabase/analytics.sql` once.

Create a site's secret key in the Supabase SQL Editor (shown once): `select create_kpi_key('example.com');`

Send KPIs from your server, never from browser code. In the page, `await sem.getRef()` gives `semo_bid`; save it on the order.

    curl -X POST https://semoptimizer.com/v1/events -H "Authorization: Bearer YOUR_KEY" \
      -d '{"name":"invoice_paid","id":"INV-1001","value":250,"currency":"USD","semo_bid":"b_..."}'

Sending the same name and id again updates that record.

## Billing (Stripe)

Variables: `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID` (a $99 monthly price), `STRIPE_WEBHOOK_SECRET`.
Webhook endpoint: `https://semoptimizer.com/stripe/webhook`, events `customer.subscription.created`, `updated`, `deleted`.
Turn on the Stripe customer portal. Set `BILLING_REQUIRED=true` to stop collecting for unpaid websites.

Payments stay off until `PAYMENTS_ENABLED=true`.
