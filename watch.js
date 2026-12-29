'use strict';

/*
 * Night watch: finds out when the site's ready copies (WP Rocket files) are deleted.
 * Asks for one quiet page every 20 seconds and reads Last-Modified. When a page that already
 * had a copy comes back built again, its copy was deleted since the last look.
 * Read only: it opens pages like a visitor. One page = an edit, all pages = a full clear.
 * No dependencies. Requires Node 18+.
 */
const SITE = (process.env.SITE_URL || 'https://romeo-gifts.co.il').replace(/\/+$/, '');
const EVERY_MS = Math.max(process.env.TEST ? 1 : 15000, parseInt(process.env.EVERY_MS || '20000', 10));
const UNTIL = Date.parse(process.env.UNTIL_ISO || '');
const UA = 'Mozilla/5.0 (compatible; RomeoCacheWarmer/4.0; night watch)';
const PAGES = [
  '/product/classic-fringe-challah-cover/',
  '/product/clear-plastic-fillable-tube/',
  '/product/long-matches-silver-gift-box/',
  '/product/macrame-rainbow-keychain/',
  '/product/pocket-siddur-soft-cover/',
  '/product/satin-bag-seudat-amenim/',
  '/product/bat-mitzvah-table-decorations-12-pack-pink-silver/',
  '/wholesale/tof-miriam/',
  '/wholesale/candlesticks/',
  '/category/brachot/',
];
if (!Number.isFinite(UNTIL)) { console.error('UNTIL_ISO is missing'); process.exit(1); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const il = (ms) => new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'Asia/Jerusalem' });
const last = new Map(); // page -> { built, seen }
const deleted = [];
let n = 0, errors = 0;

(async () => {
  const tag = `nw${Date.now().toString(36)}`;
  console.log(`Watching ${PAGES.length} pages, one every ${EVERY_MS / 1000}s, until ${il(UNTIL)} Israel time`);
  while (Date.now() < UNTIL) {
    const t0 = Date.now();
    const page = PAGES[n % PAGES.length];
    try {
      // a new utm_source value each time skips Cloudflare's copy; WP Rocket ignores it
      const res = await fetch(`${SITE}${page}?utm_source=${tag}${n}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
      await res.text();
      const built = Date.parse(res.headers.get('last-modified') || '');
      const prev = last.get(page);
      if (!res.ok || !Number.isFinite(built)) {
        errors++; console.log(`${il(t0)} ERR  ${res.status} ${page}`);
        if (res.status === 429) await sleep(120000);
      } else {
        if (!prev) console.log(`${il(t0)} FIRST copy from ${il(built)} ${page}`);
        else if (built !== prev.built) {
          deleted.push({ page, from: prev.seen, to: t0 });
          console.log(`${il(t0)} DELETED between ${il(prev.seen)} and ${il(t0)}, old copy was from ${il(prev.built)} ${page}`);
        }
        last.set(page, { built, seen: t0 });
      }
    } catch (e) { errors++; console.log(`${il(t0)} ERR  ${(e && e.name) || e} ${page}`); }
    n++;
    if (n % 30 === 0) console.log(`${il(Date.now())} still watching, ${n} checks, ${deleted.length} deleted copies so far`);
    await sleep(Math.max(0, EVERY_MS - (Date.now() - t0)));
  }
  console.log(`\nDone: ${n} checks, ${errors} errors, ${deleted.length} deleted copies`);
  for (const d of deleted) console.log(`  ${il(d.from)} - ${il(d.to)} ${d.page}`);
})();
