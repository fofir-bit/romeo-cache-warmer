'use strict';

/*
 * Keeper: keeps the site's ready copies alive outside the nightly warm (Dec 30 2026).
 * Every 30 minutes it opens a few quiet pages, mobile and desktop, and reads Last-Modified.
 *  - Most of them had to be built again = the copies were deleted -> warm everything, busiest first.
 *  - Otherwise -> every 2 hours refresh the busiest pages (priority.txt), mobile and desktop.
 * It never works together with a warm run, it is silent 03:45-06:05 Israel time (the nightly
 * warm's start), and it rests for 30 minutes when the site is slow or refuses requests.
 * The pace limit (1 request per 11 s) is the one in warm.js. No dependencies. Node 18+.
 */
const W = require('./warm.js');

const SITE = (process.env.SITE_URL || 'https://romeo-gifts.co.il').replace(/\/+$/, '');
const MIN = process.env.TEST ? 50 : 60000; // one "minute"; tests run it faster
const CHECK_EVERY = 30 * MIN;
const PRIORITY_EVERY = 120 * MIN;
const REST = 30 * MIN;
const SLOW_MS = 10000; // three answers in a row slower than this, or failed = rest
const GONE = 0.6; // share of quiet copies that had to be built again = deleted
const MAX_FULL = 4; // full warms started in one run; more means something is wrong
const UNTIL = Date.now() + parseInt(process.env.RUN_MINUTES || '335', 10) * MIN;
const { GH_TOKEN, REPO } = process.env;

// Quiet pages of different kinds, so one edited product does not look like a full clear.
const QUIET = [
  '/product/classic-fringe-challah-cover/',
  '/product/long-matches-silver-gift-box/',
  '/product/pocket-siddur-soft-cover/',
  '/wholesale/tof-miriam/',
  '/wholesale/candlesticks/',
  '/category/brachot/',
];
const DEVICES = [['mobile', W.MOBILE_UA], ['desktop', W.UA]];

const il = (ms) => new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'Asia/Jerusalem' });
const log = (...a) => console.log(il(Date.now()), ...a);

function quietHours() {
  if (process.env.TEST) return false;
  const [h, m] = il(Date.now()).split(':').map(Number);
  const t = h * 60 + m;
  return t >= 3 * 60 + 45 && t < 6 * 60 + 5;
}

// Is a warm run opening pages right now? Unknown counts as yes. Asked at most once a minute.
let warmAsked = 0;
let warmRunning = false;
async function isWarmRunning() {
  if (!GH_TOKEN || Date.now() - warmAsked < MIN) return warmRunning;
  warmAsked = Date.now();
  const api = async (p) => {
    const r = await fetch(`https://api.github.com/repos/${REPO}/actions/${p}`, { headers: { Authorization: `Bearer ${GH_TOKEN}` }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`GitHub API ${r.status}`);
    return r.json();
  };
  try {
    let running = false;
    for (const wf of ['warm-cache.yml', 'warm-mobile-fast.yml', 'night-watch.yml']) {
      for (const run of (await api(`workflows/${wf}/runs?status=in_progress&per_page=10`)).workflow_runs) {
        // While only the "guard" or "wait" job runs, no pages are opened.
        const { jobs } = await api(`runs/${run.id}/jobs`);
        if (jobs.some((j) => (j.name === 'warm' || j.name === 'watch') && j.status === 'in_progress')) running = true;
      }
    }
    warmRunning = running;
  } catch (e) {
    if (!warmRunning) log(`Can't tell if a warm is running (${e.message}) - waiting.`);
    warmRunning = true;
  }
  return warmRunning;
}

// Returns when pages may be opened again, or false when this run's time is over.
let restUntil = 0;
async function clearToGo() {
  let said = '';
  for (;;) {
    if (Date.now() >= UNTIL) return false;
    const why = Date.now() < restUntil ? `resting until ${il(restUntil)}`
      : quietHours() ? 'quiet hours, until 06:05' : (await isWarmRunning()) ? 'a warm run is working' : '';
    if (!why) return true;
    if (why !== said) { log(`Waiting: ${why}`); said = why; }
    await W.sleep(MIN);
  }
}

let n = 0; // a new tag for every request, or Cloudflare would answer with the copy of the last round
let bad = 0;
const RUN = `kp${Date.now().toString(36)}`;
const known = new Map(); // address + device -> when its copy was last seen, and its date

// -> result, or null when this run's time is over
async function open(url, device, ua) {
  if (!(await clearToGo())) return null;
  const r = await W.timedFetch(W.bypassEdge(url, device, `${RUN}${n++}`), ua);
  const gone = r.status === 404 || r.status === 410;
  bad = (r.ok || gone) && r.ms < SLOW_MS ? 0 : bad + 1;
  if (r.status === 429 || bad >= 3) {
    restUntil = Date.now() + REST;
    bad = 0;
    log(`The site is slow or refusing (status ${r.status}, ${r.ms}ms) - resting 30 minutes.`);
  }
  const key = device + W.norm(url);
  const prev = known.get(key);
  if (r.ok && Number.isFinite(r.built)) {
    if (prev && prev.built !== r.built) log(`DELETED ${device} between ${il(prev.seen)} and ${il(r.built)}, old copy was from ${il(prev.built)} ${url}`);
    known.set(key, { built: r.built, seen: Date.now() });
  }
  return r;
}

// -> names of the devices whose copies were deleted (each device has its own copies)
async function check() {
  const seen = { mobile: [0, 0], desktop: [0, 0] }; // [answered, had to be built]
  for (const p of QUIET) {
    for (const [device, ua] of DEVICES) {
      const r = await open(SITE + p, device, ua);
      if (!r) return [];
      if (!r.ok || r.fresh === null) continue;
      seen[device][0]++; if (r.fresh) seen[device][1]++;
    }
  }
  log(`Check: missing copies, mobile ${seen.mobile[1]} of ${seen.mobile[0]}, desktop ${seen.desktop[1]} of ${seen.desktop[0]}`);
  return Object.keys(seen).filter((d) => seen[d][0] >= 4 && seen[d][1] / seen[d][0] >= GONE);
}

let addresses = null; // sitemap + variation addresses, read once per run
async function allItems() {
  if (!addresses) {
    const pages = await W.collectUrls();
    const list = [...new Set([...pages, ...W.loadPriority(), ...(await W.collectVariationUrls())])];
    if (pages.length < 50) { log('The sitemap was not read - using a short list this time.'); return order(list); }
    addresses = list;
  }
  return order(addresses);
}

// Busiest pages first, mobile before desktop.
function order(list) {
  const inList = new Map(list.map((u) => [W.norm(u), u]));
  const first = W.loadPriority().map((u) => inList.get(W.norm(u))).filter(Boolean);
  const isFirst = new Set(first);
  const rest = list.filter((u) => !isFirst.has(u));
  return [first, rest].flatMap((part) => DEVICES.flatMap(([device, ua]) => part.map((url) => ({ url, device, ua }))));
}

(async () => {
  log(`Keeper start, until ${il(UNTIL)} Israel time`);
  let queue = [];
  let total = 0, made = 0;
  let what = '';
  let fullWarms = 0;
  let nextCheck = 0;
  let nextPriority = 0;
  // The run before this one ended in the middle of a full warm: go on from there.
  let scope = [];
  const [, devices, place] = /^([a-z+]+):(\d+)$/.exec(process.env.RESUME_FROM || '') || [];
  if (place && await clearToGo()) {
    scope = devices.split('+');
    const from = Number(place);
    const all = (await allItems()).filter((it) => scope.includes(it.device));
    queue = all.slice(from);
    what = 'full warm'; total = all.length;
    nextPriority = Date.now() + PRIORITY_EVERY;
    log(`Going on with the full warm of the last run, from ${from} of ${total}`);
  }
  while (await clearToGo()) {
    if (Date.now() >= nextCheck) {
      const deleted = await check();
      nextCheck = Date.now() + CHECK_EVERY;
      if (deleted.length && ++fullWarms > MAX_FULL) log('Deleted again, but this run already warmed everything enough times.');
      else if (deleted.length) {
        log(`The ${deleted.join(' + ')} copies were deleted - warming them all, busiest pages first.`);
        // still in the middle of a warm: the other device may have been waiting its turn
        const both = what === 'full warm' && queue.length;
        scope = both ? ['mobile', 'desktop'] : deleted;
        queue = (await allItems()).filter((it) => scope.includes(it.device));
        what = 'full warm'; total = queue.length; made = 0;
        nextPriority = Date.now() + PRIORITY_EVERY;
      }
    }
    if (!queue.length && Date.now() >= nextPriority) {
      queue = DEVICES.flatMap(([device, ua]) => W.loadPriority().map((url) => ({ url, device, ua })));
      what = 'busiest pages'; total = queue.length; made = 0;
      nextPriority = Date.now() + PRIORITY_EVERY;
    }
    if (!queue.length) { await W.sleep(MIN); continue; }
    const it = queue.shift();
    const r = await open(it.url, it.device, it.ua);
    if (!r) break;
    if (r.fresh) made++;
    const done = total - queue.length;
    if (!queue.length || done % 60 === 0) log(`${what}: ${done}/${total} opened, ${made} were missing and built`);
  }
  const resume = what === 'full warm' && queue.length ? `${scope.join('+')}:${total - queue.length}` : 0;
  if (process.env.GITHUB_OUTPUT) require('fs').appendFileSync(process.env.GITHUB_OUTPUT, `resume=${resume}\n`);
  log(`Time is over. ${n} pages opened.${queue.length ? ` ${queue.length} left for the next run.` : ''}`);
})().catch((e) => { console.error(e); process.exit(1); });
