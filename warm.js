'use strict';

/*
 * Romeo Gifts — external cache warmer.
 * Reads the site's XML sitemap(s) and requests each URL so Cloudflare + Varnish
 * cache them. Because it runs externally (through Cloudflare), it warms the EDGE,
 * which a server-side WordPress preloader cannot do.
 *
 * v2 (Aug 2026) — also warms VARIATION URLs.
 *   The sitemap contains only parent product pages. Every paid click from Google
 *   Shopping and Meta lands on a variation URL like:
 *     /product/<slug>/?attribute_pa_brachon-design=birkon-2
 *   Those are never in the sitemap, so before this change they were always cold.
 *   Measured on 21/08/2026: cold variation = 6533ms (cf DYNAMIC),
 *   same URL right after = 1332ms (cf HIT). ~4.9x.
 *
 *   The list is built from the WooCommerce Store API, which is PUBLIC — no
 *   consumer key/secret needed, so nothing has to be stored in GitHub secrets:
 *     /wp-json/wc/store/v1/products?type=variable&per_page=100&page=N
 *   Each product gives us `permalink`, its `attributes[].taxonomy`, and
 *   `variations[].attributes[]`. That is exactly what WooCommerce itself uses to
 *   build a variation permalink, so the URLs match the ones in the ad catalogs.
 *
 * v3 (Nov 2026) — also warms the MOBILE cache.
 *   WP Rocket keeps a separate cache for mobile visitors (~80% of sessions).
 *   v1/v2 sent a desktop User-Agent only, so the mobile cache was never warmed.
 *   v3 runs a second pass over the same URLs with a mobile User-Agent.
 *
 * v4 (Dec 29 2026) - busiest pages first, mobile before desktop.
 *   priority.txt lists the 60 pages that get about 69% of the visits. Order of a run:
 *   priority mobile, priority desktop, everything else mobile, everything else desktop.
 *   Each line in the log now says NEW (the server had to build the page) or READY (a copy
 *   existed), read from Last-Modified. cf-cache-status alone does not show it: a copy
 *   served by WP Rocket is reported as DYNAMIC too.
 *
 * No dependencies. Requires Node 18+ (built-in fetch).
 * Configurable via env vars (see below), all optional.
 */

const fs = require('fs');
const path = require('path');

const SITE = (process.env.SITE_URL || 'https://romeo-gifts.co.il').replace(/\/+$/, '');
const CONCURRENCY = Math.max(1, parseInt(process.env.CONCURRENCY || '3', 10)); // keep low to be gentle on the origin
const DELAY_MS = parseInt(process.env.DELAY_MS || '250', 10); // pause between requests per worker
const REQ_TIMEOUT_MS = parseInt(process.env.REQ_TIMEOUT_MS || '30000', 10); // abort a stuck request
const VERIFY = (process.env.VERIFY || 'true') !== 'false'; // do a 2nd pass to confirm HIT rate
const WARM_VARIATIONS = (process.env.WARM_VARIATIONS || 'true') !== 'false'; // v2: warm variation URLs too
const UA = process.env.USER_AGENT || 'Mozilla/5.0 (compatible; RomeoCacheWarmer/3.0; +sitemap warmer)';
const WARM_DESKTOP = (process.env.WARM_DESKTOP || 'true') !== 'false'; // false = mobile pass only
const WARM_MOBILE = (process.env.WARM_MOBILE || 'true') !== 'false'; // v3: second pass with a mobile User-Agent
const MOBILE_UA = process.env.MOBILE_USER_AGENT || 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 RomeoCacheWarmer/3.0';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Dec 16 2026: HARD rate limit from Elementor Tier 3 (Aleksandar Vasic, Dec 14):
// at most 1 request per 10 seconds to the site. Faster traffic may be treated as a
// bot attack. Every request this script makes (sitemaps, Store API, pages) waits for
// its slot, start to start, whatever CONCURRENCY or DELAY_MS say.
// MIN_INTERVAL_MS can be raised but never set below 10000 (except against a local test server).
const MIN_INTERVAL_MS = Math.max(/^http:\/\/localhost/.test(SITE) ? 1 : 10000, parseInt(process.env.MIN_INTERVAL_MS || '11000', 10));
let nextSlot = 0;
async function throttle() {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + MIN_INTERVAL_MS;
  if (at > now) await sleep(at - now);
}
// Dec 2026: the host rate-limits GitHub runner IPs (HTTP 429 after ~90 pages).
// RETRY_429 > 0 -> on a 429, all workers pause RETRY_429_WAIT_MS and the URL is retried.
const RETRY_429 = parseInt(process.env.RETRY_429 || '0', 10);
const RETRY_429_WAIT_MS = parseInt(process.env.RETRY_429_WAIT_MS || '45000', 10);
const RETRY_429_MAX_WAIT_MS = parseInt(process.env.RETRY_429_MAX_WAIT_MS || '180000', 10);
let pauseUntil = 0;
let nextWait = RETRY_429_WAIT_MS; // grows x2 on back-to-back 429s, resets after a success
let lastPauseEnd = 0;
let loggedBlocker = false;
let total429 = 0;
let pauses = 0;

// true = built for this request, false = an existing copy, null = unknown
function isFresh(headers) {
  const lm = Date.parse(headers.get('last-modified') || '');
  const now = Date.parse(headers.get('date') || '') || Date.now();
  if (!Number.isFinite(lm)) return null;
  return now - lm < 20000 && headers.get('cf-cache-status') !== 'HIT';
}

// Cloudflare keeps ONE copy per address for all devices. Right after the mobile pass it would
// answer the desktop request itself, and WP Rocket would never build the desktop copy.
// A utm_source value that was not used before skips the Cloudflare copy, and WP Rocket ignores
// utm_source, so it builds and keeps the normal copy (checked on the live site Dec 29 2026).
const RUN_TAG = `cw${Date.now().toString(36)}`;
const bypassEdge = (url, device, tag = RUN_TAG) => `${url}${url.includes('?') ? '&' : '?'}utm_source=${tag}${device}`;

// Never throws: an address that can't be decoded is compared as it is.
const norm = (u) => { try { return decodeURI(u); } catch { return u; } };

function loadPriority() {
  try {
    return fs.readFileSync(path.join(__dirname, 'priority.txt'), 'utf8').split('\n')
      .map((l) => l.trim()).filter((l) => l.startsWith('/')).map((l) => SITE + l);
  } catch (e) {
    console.warn(`[priority] priority.txt not read (${e.code || e}) - using the plain order.`);
    return [];
  }
}

async function timedFetch(url, ua = UA) {
  await throttle();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQ_TIMEOUT_MS);
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': ua, Accept: 'text/html,application/xhtml+xml,application/xml' },
      redirect: 'follow',
      signal: ctrl.signal,
    });
    const body = await res.text();
    return { ok: res.ok, status: res.status, ms: Date.now() - t0, cf: res.headers.get('cf-cache-status') || '-', body,
      fresh: isFresh(res.headers), built: Date.parse(res.headers.get('last-modified') || ''),
      server: res.headers.get('server') || '-', ray: res.headers.get('cf-ray') || '-', retryAfter: res.headers.get('retry-after') || '-' };
  } catch (e) {
    return { ok: false, status: 0, ms: Date.now() - t0, cf: 'ERR', error: String((e && e.name) || e), body: '' };
  } finally {
    clearTimeout(timer);
  }
}

const extractLocs = (xml) => [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1].trim());

async function collectUrls() {
  const urls = new Set();
  let subSitemaps = [];
  for (const p of ['/sitemap_index.xml', '/sitemap.xml', '/product-sitemap.xml']) {
    const r = await timedFetch(SITE + p);
    if (r.ok && r.body.includes('<loc>')) {
      const locs = extractLocs(r.body);
      if (r.body.includes('<sitemapindex')) subSitemaps = locs; // it's an index of sub-sitemaps
      else locs.forEach((u) => urls.add(u)); // it's a flat list of pages
      break;
    }
  }
  for (const sm of subSitemaps) {
    const r = await timedFetch(sm);
    if (r.ok) extractLocs(r.body).forEach((u) => { if (!/\.xml(\.gz)?$/i.test(u)) urls.add(u); });
  }
  urls.add(SITE + '/'); // always include the homepage
  return [...urls];
}

/*
 * v2 — variation URLs.
 * Never throws: if the Store API is unreachable or changes shape we log and
 * return [], so a warm run degrades to v1 behaviour instead of failing.
 */
async function collectVariationUrls() {
  const urls = new Set();
  let page = 1;
  let pages = 1;
  let products = 0;

  while (page <= pages && page <= 20) { // hard stop, the catalog is ~50 variable products
    const api = `${SITE}/wp-json/wc/store/v1/products?type=variable&per_page=100&page=${page}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQ_TIMEOUT_MS);
    let batch;
    await throttle();
    try {
      const res = await fetch(api, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: ctrl.signal });
      if (!res.ok) { console.warn(`[variations] Store API returned ${res.status} on page ${page} — skipping variation warming.`); return [...urls]; }
      const tp = parseInt(res.headers.get('x-wp-totalpages') || '1', 10);
      if (Number.isFinite(tp) && tp > 0) pages = tp;
      batch = await res.json();
    } catch (e) {
      console.warn(`[variations] Store API request failed (${String((e && e.name) || e)}) — skipping variation warming.`);
      return [...urls];
    } finally {
      clearTimeout(timer);
    }

    if (!Array.isArray(batch) || !batch.length) break;

    for (const p of batch) {
      if (!p || !p.permalink || !Array.isArray(p.variations)) continue;
      products++;

      // attribute display name -> taxonomy slug (e.g. "צבע" -> "pa_color")
      const taxByName = {};
      for (const a of p.attributes || []) if (a && a.name) taxByName[a.name] = a.taxonomy || '';

      for (const v of p.variations) {
        const parts = [];
        for (const a of (v && v.attributes) || []) {
          if (!a || !a.value) continue; // "any <attribute>" variations have no fixed value — WooCommerce omits them too
          const key = taxByName[a.name] || String(a.name).toLowerCase().replace(/\s+/g, '-');
          parts.push(`attribute_${key}=${encodeURIComponent(a.value)}`);
        }
        if (!parts.length) continue; // nothing to distinguish it from the parent page
        // p.permalink is already correctly encoded by WooCommerce — do not re-encode it,
        // that is what caused the double-encoding bug back in July.
        urls.add(`${p.permalink}${p.permalink.includes('?') ? '&' : '?'}${parts.join('&')}`);
      }
    }
    page++;
  }

  console.log(`[variations] ${products} variable products -> ${urls.size} variation URLs`);
  return [...urls];
}

async function pass(name, items, ua = UA) {
  const results = [];
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const my = idx++;
      const it = items[my];
      let r;
      for (let attempt = 0; ; attempt++) {
        const wait = pauseUntil - Date.now();
        if (wait > 0) await sleep(wait);
        r = await timedFetch(bypassEdge(it.url, name), ua);
        if (r.status !== 429) {
          if (r.ok && Date.now() - lastPauseEnd > 5000) nextWait = RETRY_429_WAIT_MS;
          break;
        }
        total429++;
        if (!loggedBlocker) {
          loggedBlocker = true;
          console.log(`[${name}] first 429 headers: server=${r.server} cf-ray=${r.ray} retry-after=${r.retryAfter}`);
        }
        if (attempt >= RETRY_429) break;
        if (pauseUntil < Date.now()) {
          const ra = parseInt(r.retryAfter, 10);
          const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, RETRY_429_MAX_WAIT_MS) : nextWait;
          pauseUntil = Date.now() + wait;
          lastPauseEnd = pauseUntil;
          pauses++;
          console.log(`[${name}] 429 at ${my + 1}/${items.length} -> pausing ${Math.round(wait / 1000)}s`);
          nextWait = Math.min(nextWait * 2, RETRY_429_MAX_WAIT_MS);
        }
      }
      results.push({ url: it.url, group: it.group, status: r.status, ms: r.ms, cf: r.cf, fresh: r.fresh, error: r.error });
      const tag = r.cf === 'ERR' ? 'ERR  ' : r.fresh === true ? 'NEW  ' : r.fresh === false ? 'READY' : '?    ';
      console.log(`[${name}] [${String(my + 1).padStart(3)}/${items.length}] ${it.group === 'variation' ? 'VAR ' : 'PAGE'} ${tag} ${r.status} cf=${r.cf} ${String(r.ms).padStart(5)}ms ${it.url}`);
      if (DELAY_MS) await sleep(DELAY_MS);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return results;
}

function summarize(label, results) {
  const hit = results.filter((r) => r.cf === 'HIT').length;
  const fresh = results.filter((r) => r.fresh === true).length;
  const ready = results.filter((r) => r.fresh === false).length;
  const rl = results.filter((r) => r.status === 429).length;
  if (rl) console.log(`---- ${label}: ${rl} URLs still rate-limited (429), NOT warmed`);
  const miss = results.filter((r) => r.cf !== 'HIT' && r.cf !== 'ERR').length;
  const err = results.filter((r) => r.cf === 'ERR').length;
  const slow = results.filter((r) => r.ms > 2000).length;
  const avg = Math.round(results.reduce((a, r) => a + r.ms, 0) / (results.length || 1));
  console.log(`---- ${label}: total=${results.length} NEW=${fresh} READY=${ready} edge HIT=${hit} ERR=${err} slow(>2s)=${slow} avg=${avg}ms`);
  if (err) results.filter((r) => r.cf === 'ERR').slice(0, 15).forEach((r) => console.log(`     ERR ${r.url} -> ${r.error}`));
  return { hit, miss, fresh, ready, err, slow, avg, total: results.length };
}

function summarizeByGroup(results) {
  for (const g of ['sitemap', 'variation']) {
    const sub = results.filter((r) => r.group === g);
    if (sub.length) summarize(g === 'variation' ? '  variation URLs' : '  sitemap URLs', sub);
  }
}

async function main() {
  console.log(`Cache warm start ${new Date().toISOString()} -> ${SITE} (concurrency=${CONCURRENCY}, min interval=${MIN_INTERVAL_MS}ms between requests, variations=${WARM_VARIATIONS}, desktop=${WARM_DESKTOP}, mobile=${WARM_MOBILE})`);

  const sitemapUrls = await collectUrls();
  console.log(`Discovered ${sitemapUrls.length} sitemap URLs`);
  if (!sitemapUrls.length) { console.error('No URLs found in sitemap. Check SITE_URL.'); process.exit(1); }

  const variationUrls = WARM_VARIATIONS ? await collectVariationUrls() : [];

  const seen = new Set(sitemapUrls);
  const items = [
    ...sitemapUrls.map((url) => ({ url, group: 'sitemap' })),
    ...variationUrls.filter((u) => !seen.has(u)).map((url) => ({ url, group: 'variation' })),
  ];
  console.log(`Warming ${items.length} URLs total (${sitemapUrls.length} sitemap + ${items.length - sitemapUrls.length} variation)\n`);

  // v4: busiest pages first, mobile before desktop. Priority pages that no longer exist are skipped.
  const byUrl = new Map(items.map((it) => [norm(it.url), it]));
  const first = [...new Set(loadPriority().map((u) => byUrl.get(norm(u))).filter(Boolean))];
  const inFirst = new Set(first);
  const rest = items.filter((it) => !inFirst.has(it));
  console.log(`Priority pages: ${first.length}, the rest: ${rest.length}`);

  const all = [];
  for (const [part, list] of [['priority', first], ['rest', rest]]) {
    if (!list.length) continue;
    for (const [device, on, ua] of [['mobile', WARM_MOBILE, MOBILE_UA], ['desktop', WARM_DESKTOP, UA]]) {
      if (!on) continue;
      console.log(`\n=== ${part}, ${device} ===`);
      const res = await pass(device, list, ua);
      summarize(`${part}, ${device}`, res);
      summarizeByGroup(res);
      all.push(...res);
    }
  }

  let stats = summarize('result', all);
  console.log(`---- rate limit: ${total429} x 429 received, ${pauses} pauses (RETRY_429=${RETRY_429})`);
  if (VERIFY) {
    await sleep(1500);
    const verify = await pass('verify', items); // desktop copies only
    stats = summarize('verify pass (the real result)', verify);
    summarizeByGroup(verify);
    console.log(`\n✅ After warming: ${stats.ready}/${stats.total} pages now have a ready copy. Slow(>2s): ${stats.slow}.`);
  }

  if (stats.err / (stats.total || 1) > 0.2) { console.error(`Too many errors (${stats.err}/${stats.total}).`); process.exit(1); }
}

// keeper.js uses the same pace limit, lists and requests.
module.exports = { UA, MOBILE_UA, sleep, norm, bypassEdge, timedFetch, loadPriority, collectUrls, collectVariationUrls };
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
