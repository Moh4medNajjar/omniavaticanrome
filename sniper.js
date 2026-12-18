const readline = require('readline');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { makeClient, onRequest, sleep, dmy, mins, stamp, BASE, LOC, AREAS, UA, CARD_ID, CARDS, DEFAULT_CARD } = require('./lib/client');
const { openSession, getExcludedDays, getSlots, xhrHeaders, reservationCodes } = require('./lib/site');
const { tg, resolveChat, drainUpdates } = require('./lib/telegram');
const { withStickySession } = require('./lib/proxy');
const health = require('./lib/health');

onRequest(health.record);

const STATE_FILE = path.join(__dirname, 'state.json');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const PROXY = process.env.PROXY || '';
const PROXY_PORT = Number(process.env.PROXY_PORT || 4100);
const SCAN_DAYS = Number(process.env.SCAN_DAYS || 60);
// The site answers only about 2 add-to-cart requests per second for all its visitors
// together (measured 2026-10-05: 1 in parallel → 1.3/s, 3 → 2.0/s, 6 → 2.3/s, while a
// client on another IP slowed from 0.7s to 5s per request). More parallel requests add
// almost no tries; they slow the site for everyone, our own checkout included. So all
// hunts share one small budget of requests in flight, and the cap is deliberate.
const WORKERS = Math.min(4, Math.max(1, Number(process.env.SNIPE_WORKERS || 3)));
const RUSH_SHOTS = WORKERS + 2;
const RUSH_MS = 6000;
// Re-hold team: sessions opened a few minutes ahead and kept idle until the re-hold.
const TEAM_SIZE = 5;
// Shooters that did not win are kept for the next re-hold, up to this age.
const TEAM_MAX_AGE_MS = 25 * 60e3;
// Re-hold shooters connect from the server itself: the proxy adds latency to every shot
// (direct: the rival won 4 of 9 re-holds; through the proxy: 5 of 8).
const REHOLD_DIRECT = process.env.REHOLD_DIRECT !== 'false';
const TEAM_LEAD_MS = 4 * 60e3;
// When someone takes our seats, their own hold ends 15 min later unless they pay.
const CATCHUP_AT_MS = 14.5 * 60e3;
const CATCHUP_RUSH_MS = 75e3;
const GAP_MS = Math.max(0, Number(process.env.SNIPE_GAP_MS || 0));
// Every read of a cart page restarts the site's 15-min timer for that cart (measured on
// 2026-10-16: two holds kept 77 and 71 min on reads alone, each freed exactly 15 min after
// its last read), and the minute check (checkHeldJobs) reads every held cart. So the
// re-hold, which frees the seats for about a second, is only a safety net now: once an
// hour, under the 77 min proven. It used to run every 13 min, ~90 release moments an
// hour for 20 carts.
const KEEPALIVE_MS = Number(process.env.REHOLD_SEC || 3600) * 1000;
const MAX_QTY = 7;
const HOLD_TTL_MS = 15 * 60e3;
const CHECKOUT_ACTIVE_MS = 2 * 60e3;
const SESSION_MAX_MS = 10 * 60e3;
const CM_GAP_MIN = 60;
// New rule: the Carcere time is at least this many hours after the Colosseo time. The site
// hides Carcere times about 3 days before they start (on 22-23 Nov a time 63h ahead was
// hidden, one 80h ahead shown), and a cart lives until its Colosseo time, so with this gap
// its Carcere time stays shown for the cart's whole life. Looked for over this many days.
const NR_CM_MIN_H = Number(process.env.NR_CM_MIN_H || 84);
const NR_CM_DAYS = 6;
// ── Daily rolling hold (Omnia Ops) ─────────────────────
// Once a Rome day, each card's hold chain is extended one open day past its latest held
// date, holding a fixed set of times at ROLL_QTY each. Only extends an existing chain;
// never releases anything; idempotent per (card, date, time). See rollOnce().
const ROLL_ENABLED = process.env.ROLL_ENABLED !== 'false';
const ROLL_HOUR = Number(process.env.ROLL_HOUR || 9); // Rome hour it runs at
const ROLL_QTY = Number(process.env.ROLL_QTY || 6);
const ROLL_MAX_SKIP = Number(process.env.ROLL_MAX_SKIP || 14); // days to look past closed days
const ROLL_TICK_MS = Number(process.env.ROLL_TICK_MS || 5 * 60e3); // how often the day-gate is checked
// Pause the daily roll until this Rome date (YYYY-MM-DD, exclusive-of-earlier): it does
// nothing on any day before it, then resumes on its own. Empty = never paused.
const ROLL_SKIP_UNTIL = /^\d{4}-\d\d-\d\d$/.test(process.env.ROLL_SKIP_UNTIL || '') ? process.env.ROLL_SKIP_UNTIL : '';
// Res-area times to hold per card; a nested array means "first listed of these" (so the
// 15:15-or-15:00 slot books whichever the site shows that day, preferring 15:15).
const ROLL_TIMES = {
  carcer: ['12:30', '13:30', '14:30', ['15:15', '15:00']],
  arena: ['12:00', '14:00', '15:00'],
};
const CM_SECURE_MS = 10 * 60e3;
const SLOT_CACHE_MS = Number(process.env.SLOT_CACHE_MS || 10 * 60e3);
const CALENDAR_MAX_MS = 30 * 60e3;
const PROBE_MS = 15e3;
const MAX_QUICK_RENEWALS = 5;
// Re-holds running at the same time slow each other down (measured over 1,160 re-holds:
// median 10s alone, 40s with three or more at once), and a slow in-place re-hold leaves
// the seats free longer. So only this many run at once, and their start times are spread.
const MAX_REHOLDS = 2;
const REHOLD_SPACING_MS = 25e3;
const QUICK_RETRIES = 2;
// The re-hold's first steps only read (cart page, spare seats), so they can give up much
// sooner than the usual 30s: the cart check took 1.4s median, 5.9s p99, 20s at worst
// (136 in-place re-holds, 2026-10-16). Two 30s timeouts ate most of the 2-minute margin
// before the hold ran out on 2026-10-16 10:14.
const CHECK_TIMEOUT_MS = 12e3;
// How many held carts the minute keepalive reads at once. Sequential reads can't sweep a
// large hold set inside the 15-min cart TTL once there are a few hundred carts, so reads
// run in a small bounded pool (each cart still uses its own session; load stays bounded).
const KEEPALIVE_CONC = Math.max(1, Number(process.env.KEEPALIVE_CONC || 8));
// Global booking-rate cap. Every add-to-cart attempt (fresh hunt, re-hold, stacking,
// split) passes a shared token bucket, so the total booking traffic to the site can never
// exceed this rate no matter how many carts hunt or lose their holds at once — this is what
// stops a wave of lost holds from re-hunting the site into a 502 storm. Keepalive reads are
// NOT gated (a cart read, not a booking, is what keeps a hold alive), so holds survive even
// if booking is fully throttled. Hold-protecting bookings take priority over fresh hunts.
const SITE_BOOK_RATE = Math.max(0.5, Number(process.env.SITE_BOOK_RATE || 4)); // tokens/sec
const SITE_BOOK_BURST = Math.max(1, Number(process.env.SITE_BOOK_BURST || 8));
// Ceiling on simultaneous live carts, so keepalive reads alone can't out-grow the site's
// capacity. New hunts are refused past this; existing holds are never touched.
const MAX_HELD = Math.max(1, Number(process.env.MAX_HELD || 140));
// While the site itself is failing, freeing the seats for a hand-over is the riskiest
// move: the release can go through while the new bookings fail. So the quick way (which
// frees nothing until the site has answered) is retried until the hold is this close to
// expiring. With a ready team the hand-over takes 1-2 s; without one, sessions have to
// be opened first, which is cut off 45 s before expiry.
const OUTAGE_FLOOR_TEAM_MS = 30e3;
const OUTAGE_FLOOR_MS = 75e3;
// A booking that failed while the site was failing may still have booked the seats.
// When that session's cart cannot be read either, the session is not closed blind (its
// seats would stay locked for everyone, us included, until they expire): its cart is
// read again every 10 s until the site answers, and whatever it holds is freed for the
// hunt. A hold lives 15 min, so that is how long it is worth trying.
const SUSPECT_KEEP_MS = HOLD_TTL_MS;
const SETTLE_EVERY_MS = 10e3;
const MAX_UNSETTLED = 40;

// The card a job targets, resolved to its config. Anything without a card (old saved jobs,
// ad-hoc sessions) falls back to the default card, so existing holds behave unchanged.
const cardOf = (x) => CARDS[(x && x.card) || DEFAULT_CARD];

// What the site's timer has left on a held cart: 15 min from its last booking or from
// the last successful read of its cart page, whichever is later.
const holdLeft = (job) => HOLD_TTL_MS - (Date.now() - Math.max(job.heldAt || 0, job.client?.cartReadAt || 0));

// ── State ──────────────────────────────────────────────
// A job is one target (date + Colosseo time + ticket count). It hammers the slot until it
// catches the tickets, keeps them, and goes back to hammering if they are ever lost.
// It ends only when someone stops it, marks it paid, or the slot time passes.
const S = {
  // Calendar and slot state are per card (a date sold out on one card can be open on the other).
  excludedByCard: {},
  calendarAtByCard: {},
  slots: new Map(), // key `${cardKey}:${date}`
  jobs: [],
  nextId: 1,
  chats: new Set(),
  // Checkout-only groups (/checkout_group): they see the held carts of the next two days and
  // their checkout links, nothing else, and get no notifications.
  coChats: new Set(),
  // A checkout group sees only the carts registered to it (job.coGroup); titles name them.
  coTitles: {},
  // "New rule" control groups (/new_rule_group): they hunt with the Carcere a few days after
  // the Colosseo (see nrCmSlots) and see only those carts; the other control chats (Omnia
  // Ops) no longer see them. The owner's private chat sees both.
  nrChats: new Set(),
  owner: null,
  offset: 0,
  // The Rome day the daily rolling hold last ran, so a restart can't re-run it that day.
  rollLastRun: '',
  menuMsgs: {},
  menuSeq: {}, // chatId -> count of menu taps, so late edits can tell the user moved on
  pickCard: {}, // chatId -> card key being set up in the menu
  scouts: {}, // cardKey -> { client, csrf }
  proxyDownUntil: 0,
  proxyFails: 0,
  proxyWarned: false,
  workers: new Set(),
  stopping: false,
  lastStart: null,
  tgFloodUntil: 0, // while in the future, all Telegram sends are paused (flood-wait)
  // Proxy bandwidth meter. total/byOwner are cumulative app-layer bytes since start;
  // window holds [t, n, owner] for the last 10 min so we can show a live MB/hr rate.
  proxyBytes: { total: 0, byOwner: {}, window: [], startedAt: Date.now() },
  // Real Evomi balance (Core Residential), fetched from their public API and cached.
  // history holds {t, mb} samples so the real burn rate = how fast the balance actually
  // drops (the ground truth Evomi bills), not our app-layer byte estimate. startMb is the
  // balance when this run began, for "used this session".
  evomi: { mb: null, name: '', at: 0, err: null, startMb: null, history: [] },
};

const EVOMI_API_KEY = process.env.EVOMI_API_KEY || '';
// The host in PROXY picks which Evomi product's balance to read (core-residential → rpc).
const EVOMI_HOST = (process.env.PROXY || '').match(/@([^:/]+)/)?.[1] || '';

async function refreshEvomiBalance(force = false) {
  if (!EVOMI_API_KEY) return;
  if (!force && Date.now() - S.evomi.at < 60e3) return;
  try {
    const r = await fetch('https://api.evomi.com/public', {
      headers: { 'x-apikey': EVOMI_API_KEY }, signal: AbortSignal.timeout(10000),
    });
    const d = await r.json();
    if (!d || d.success !== true) throw new Error(`HTTP ${r.status}`);
    const prods = d.products || {};
    let mb = null; let name = '';
    for (const [k, v] of Object.entries(prods)) {
      if (v && v.endpoint && EVOMI_HOST && v.endpoint === EVOMI_HOST && typeof v.balance_mb === 'number') { mb = v.balance_mb; name = k; break; }
    }
    if (mb == null && typeof prods.rpc?.balance_mb === 'number') { mb = prods.rpc.balance_mb; name = 'rpc'; }
    const now = Date.now();
    const prev = S.evomi;
    const history = prev.history || [];
    if (mb != null) {
      history.push([now, mb]);
      const cut = now - 3 * 3600e3; // keep 3 h of samples
      while (history.length > 2 && history[0][0] < cut) history.shift();
    }
    S.evomi = {
      mb, name, at: now, err: mb == null ? 'product not found' : null,
      startMb: prev.startMb == null && mb != null ? mb : prev.startMb,
      history,
    };
  } catch (e) {
    S.evomi = { ...S.evomi, at: Date.now(), err: errText(e) };
  }
}

// Real burn rate (MB/hr) from the Evomi balance drop over the sampled window. Uses the
// oldest sample at least MIN_SPAN old so the figure is stable; returns null until enough
// history exists. A balance that went up (top-up) in the window yields 0, not a negative.
function evomiRateMBh() {
  const h = S.evomi.history || [];
  if (h.length < 2) return null;
  const now = Date.now();
  const MIN_SPAN = 6 * 60e3;
  let old = h[0];
  for (const s of h) { if (now - s[0] >= MIN_SPAN) old = s; else break; }
  const spanMs = now - old[0];
  if (spanMs < MIN_SPAN) return null;
  const drop = old[1] - S.evomi.mb;
  return Math.max(0, drop) / (spanMs / 3.6e6);
}

// Evomi (like most residential proxies) bills on-wire bytes, which include TLS/framing we
// can't see at the app layer, so the raw estimate runs low. This scales it closer to real.
const PROXY_OVERHEAD = 1.3;
const RATE_WINDOW_MS = 10 * 60e3;

function accountBytes(n, proxied, owner) {
  if (!proxied || !n) return;
  const b = S.proxyBytes;
  b.total += n;
  const key = owner == null ? 'scout/other' : owner;
  b.byOwner[key] = (b.byOwner[key] || 0) + n;
  const now = Date.now();
  b.window.push([now, n, key]);
  const cut = now - RATE_WINDOW_MS;
  while (b.window.length && b.window[0][0] < cut) b.window.shift();
}

// MB/hr over the rolling window, optionally for one owner. Uses the real window span so a
// freshly started bot doesn't report a misleadingly low rate.
function proxyRateMBh(owner) {
  const b = S.proxyBytes;
  if (!b.window.length) return 0;
  const spanMs = Math.max(30e3, Date.now() - b.window[0][0]);
  let sum = 0;
  for (const [, n, key] of b.window) if (owner === undefined || key === owner) sum += n;
  return (sum * PROXY_OVERHEAD) / 1e6 / (spanMs / 3.6e6);
}

const mb = (bytes) => (bytes * PROXY_OVERHEAD) / 1e6;

const calAt = (cardKey = DEFAULT_CARD) => S.calendarAtByCard[cardKey] || 0;
const excludedFor = (cardKey = DEFAULT_CARD) => S.excludedByCard[cardKey] || new Set();

const log = (m) => console.log(`${stamp()} ${m}`);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const tickets = (n) => `${n} ticket${n === 1 ? '' : 's'}`;
const newToken = () => crypto.randomBytes(9).toString('base64url');
const CHECKOUT_URL = `${BASE}/${LOC}/vouchers/checkout`;
const THANKYOU_URL = `${BASE}/${LOC}/vouchers/thankyoupage`;
const PAY_POLL_MS = 5000;
// After the site closes a cart whose payment started, the thank-you page is still watched
// this long before the bot gives up on seeing it. Closing the cart and showing the
// confirmation are separate steps on the site: on 2026-10-24 one check, made the minute
// the cart closed, missed a payment that went through.
const PAY_CONFIRM_MS = Number(process.env.PAY_CONFIRM_SEC || 600) * 1000;
// PILLAR 4 (Read-Lock) — a payment pause can never silently outlive the hold. While a cart
// is paying the site redirects its cart page (302 → home) and reads cannot refresh the
// 15-min lease, so the hold ticks down with nothing watching it: cart 748 sat "held" for two
// days after a payment that never confirmed, its seats long gone. The watchdog is purely
// time-based (it does not depend on a read landing, which is exactly what fails in the ghost
// case): when a paying cart's hold gets within PAY_SAFETY_MS of lapsing, or the payment has
// been pending longer than PAY_MAX_MS, the bot re-secures the seats (abandons the pause and
// re-holds) rather than lose them. Re-securing at the edge of lapse never makes a real
// payment worse — the seats would lapse anyway — and a last paidBySite check catches a
// payment that did land. PAY_MAX_MS < HOLD_TTL_MS so a stall is always caught before lapse.
const PAY_SAFETY_MS = Number(process.env.PAY_SAFETY_SEC || 240) * 1000; // re-secure this close to lapse
const PAY_WARN_MS = Number(process.env.PAY_WARN_SEC || 420) * 1000;     // warn the checkout group first
const PAY_MAX_MS = Number(process.env.PAY_MAX_SEC || 720) * 1000;       // hard ceiling on a payment pause

function errText(e) {
  const parts = [];
  for (let x = e; x && parts.length < 4; x = x.cause) parts.push(x.message || String(x));
  return parts.join(' ← ');
}

// The site runs on Rome time, whatever the server's clock zone is.
const romeNow = () => new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Rome' }).slice(0, 16);
const isPast = (date, time) => `${date} ${time}` <= romeNow();

function upcomingDays(n = SCAN_DAYS) {
  const [y, m, d] = romeNow().slice(0, 10).split('-').map(Number);
  return Array.from({ length: n }, (_, i) => new Date(Date.UTC(y, m - 1, d + i)).toISOString().slice(0, 10));
}

// ── Telegram basics ────────────────────────────────────
// All Telegram API calls funnel through here. They are serialized with a minimum gap so
// the bot never bursts past Telegram's limits, and globally paused on a 429 flood-wait so
// repeated sends can never re-escalate a ban (what earlier earned a multi-hour FLOOD_WAIT).
// getUpdates (the read poll) bypasses the queue — it is not a send and not rate-limited.
// ── Telegram send queue ────────────────────────────────
// Telegram's limits: about 1 message per second in a chat, 20 per minute in a group,
// 30 per second overall. A single line of sends 1.3 s apart (2026-10-15, after a flood
// ban) kept us far under them, but made every menu tap wait behind job-message updates.
// Now menu sends (`ui`) go first, each chat keeps its own pace, background updates may
// use only part of a group's minute (so the menu always has room), and a queued edit of
// a message is replaced by a newer one instead of both being sent.
const TG_GAP_MS = 60; // between any two sends: under 17/s
const TG_PRIVATE_GAP_MS = 1050;
const TG_GROUP_GAP_MS = 1500;
const TG_GROUP_PER_MIN = 18;
const TG_GROUP_BG_PER_MIN = 12;
const tgq = { items: [], pumping: false, nextAt: 0, chats: new Map() };
const tgStats = { ui: 0, bg: 0, merged: 0, failed: 0, waitMax: 0, waits: [], since: Date.now() };

// Messages in a chat count towards its limits; button answers and setup calls do not.
const chatOf = (method, body) => (method === 'answerCallbackQuery' || body?.chat_id == null ? null : body.chat_id);

function chatPace(chat) {
  let p = tgq.chats.get(chat);
  if (!p) { p = { nextAt: 0, sent: [] }; tgq.chats.set(chat, p); }
  const cut = Date.now() - 60e3;
  while (p.sent.length && p.sent[0] < cut) p.sent.shift();
  return p;
}

// When this item may go: now, or the moment its chat allows it.
function readyAt(it) {
  if (it.chat == null) return 0;
  const p = chatPace(it.chat);
  let at = p.nextAt;
  if (it.chat < 0) { // groups have negative ids
    const cap = it.ui ? TG_GROUP_PER_MIN : TG_GROUP_BG_PER_MIN;
    if (p.sent.length >= cap) at = Math.max(at, p.sent[p.sent.length - cap] + 60e3);
  }
  return at;
}

function tgSend(method, body, { ui = false } = {}) {
  if (!TOKEN) return Promise.resolve({ ok: true });
  if (method === 'getUpdates') return tg(TOKEN, method, body).catch(() => ({ ok: false }));
  return new Promise((resolve) => {
    const chat = chatOf(method, body);
    // A newer edit of a message that is still waiting replaces the waiting one.
    if (method === 'editMessageText' && chat != null) {
      const old = tgq.items.find((x) => x.method === method && x.chat === chat && x.body.message_id === body.message_id);
      if (old) {
        old.done({ ok: true, merged: true });
        old.body = body; old.done = resolve; old.ui = old.ui || ui;
        tgStats.merged++;
        return;
      }
    }
    tgq.items.push({ method, body, chat, ui, done: resolve, queuedAt: Date.now() });
    tgPump();
  });
}

async function tgPump() {
  if (tgq.pumping) return;
  tgq.pumping = true;
  try {
    while (tgq.items.length) {
      if (Date.now() < S.tgFloodUntil) {
        // Flood-wait: everything waiting fails at once, as before.
        const retryAfter = Math.ceil((S.tgFloodUntil - Date.now()) / 1000);
        for (const it of tgq.items.splice(0)) it.done({ ok: false, error_code: 429, parameters: { retry_after: retryAfter }, skipped: true });
        break;
      }
      // Menu sends first, oldest first; anything whose chat must still wait is skipped over.
      const now = Date.now();
      let pick = -1;
      let soonest = Infinity;
      for (const ui of [true, false]) {
        for (let i = 0; i < tgq.items.length && pick < 0; i++) {
          if (tgq.items[i].ui !== ui) continue;
          const at = readyAt(tgq.items[i]);
          if (at <= now) pick = i; else soonest = Math.min(soonest, at);
        }
        if (pick >= 0) break;
      }
      if (pick < 0) { await sleep(Math.max(20, Math.min(soonest - now, 200))); continue; }
      const it = tgq.items.splice(pick, 1)[0];
      const gap = tgq.nextAt - Date.now();
      if (gap > 0) await sleep(gap);
      tgq.nextAt = Date.now() + TG_GAP_MS;
      if (it.chat != null) {
        const p = chatPace(it.chat);
        p.nextAt = Date.now() + (it.chat < 0 ? TG_GROUP_GAP_MS : TG_PRIVATE_GAP_MS);
        p.sent.push(Date.now());
      }
      const waited = Date.now() - it.queuedAt;
      tgStats[it.ui ? 'ui' : 'bg']++;
      tgStats.waitMax = Math.max(tgStats.waitMax, waited);
      if (tgStats.waits.length < 2000) tgStats.waits.push(waited);
      // Whatever goes wrong with one send, the queue keeps going for the others.
      let r;
      try {
        r = await tg(TOKEN, it.method, it.body).catch((e) => ({ ok: false, error_code: 0, description: errText(e) }));
        if (r && !r.ok) tgStats.failed++;
        if (r && r.error_code === 429) {
          const ra = r.parameters?.retry_after || 5;
          const until = Date.now() + (ra + 1) * 1000;
          if (until > S.tgFloodUntil) {
            S.tgFloodUntil = until;
            log(`⛔ Telegram flood-wait ${ra}s — pausing ALL sends until ${new Date(until).toLocaleTimeString()}`);
          }
        }
        if (r && it.chat != null && isDeadChat(r)) dropChat(it.chat, r.description);
      } catch (e) {
        r = { ok: false, error_code: 0, description: errText(e) };
      }
      it.done(r);
    }
  } finally {
    tgq.pumping = false;
  }
}

// Telegram says the chat is gone for good (deleted group, bot removed or blocked).
const isDeadChat = (r) => (r.error_code === 400 && /chat not found/i.test(r.description || ''))
  || (r.error_code === 403 && /kicked|not a member|blocked by the user|deactivated/i.test(r.description || ''));
function dropChat(chat, why) {
  if (!S.chats.has(chat)) return;
  S.chats.delete(chat);
  S.nrChats.delete(chat);
  for (const j of S.jobs) j.msgs = (j.msgs || []).filter((m) => m.chatId !== chat);
  // Whatever else was waiting for that chat would fail the same way.
  for (const it of tgq.items.filter((x) => x.chat === chat)) it.done({ ok: false, error_code: 400, description: why });
  tgq.items = tgq.items.filter((x) => x.chat !== chat);
  log(`📪 Telegram chat ${chat} dropped: ${why}`);
  saveState();
}

// One line every 15 min: how much went out and how long it waited.
function tgReport() {
  const w = [...tgStats.waits].sort((a, b) => a - b);
  const p = (q) => (w.length ? `${(w[Math.min(w.length - 1, Math.floor(q * w.length))] / 1000).toFixed(1)}s` : '—');
  const mins = Math.max(1, (Date.now() - tgStats.since) / 60e3);
  if (tgStats.ui + tgStats.bg) {
    log(`📨 Telegram, last ${Math.round(mins)} min: ${tgStats.ui} menu + ${tgStats.bg} background sends (${((tgStats.ui + tgStats.bg) / mins).toFixed(1)}/min), ` +
      `${tgStats.merged} merged, ${tgStats.failed} failed · queue wait median ${p(0.5)}, p90 ${p(0.9)}, max ${(tgStats.waitMax / 1000).toFixed(1)}s`);
  }
  Object.assign(tgStats, { ui: 0, bg: 0, merged: 0, failed: 0, waitMax: 0, waits: [], since: Date.now() });
}

// For messages that must arrive: retries network failures. On a short rate-limit it waits
// it out; on a long flood-wait it gives up rather than sitting for minutes/hours.
async function tgSure(method, body) {
  for (let i = 0; i < 3; i++) {
    const r = await tgSend(method, body).catch(() => null);
    if (r && r.error_code !== 429) return r;
    const ra = r?.parameters?.retry_after || 2;
    if (ra > 120) return r;
    await sleep((ra + 1) * 1000);
  }
  return null;
}

function tgNotify(text, kb) {
  for (const c of S.chats) {
    tgSure('sendMessage', { chat_id: c, text, parse_mode: 'HTML', ...(kb ? { reply_markup: kb } : {}) });
  }
}

// New-rule carts live in the new-rule groups, the others in Omnia Ops; the owner's private
// chat sees both. Every message about one cart goes only to the chats that can see it.
function isNr(job) { return job?.space === 'nr'; }
function canSee(chatId, job) { return chatId === S.owner || S.nrChats.has(chatId) === isNr(job); }
function audience(job) { return [...S.chats].filter((c) => canSee(c, job)); }
function tgNotifyJob(job, text, kb) {
  if (job?.quiet) return; // a quiet job (bulk backfill) never messages the groups
  tgNotifyJobForce(job, text, kb);
}

// Money events (payment started, payment confirmed) are never backfill chatter, so they
// reach the groups even for a quiet cart — otherwise a sold backfill cart would confirm
// silently. The quiet flag only muffles hunting/holding noise, never a live sale.
function tgNotifyJobForce(job, text, kb) {
  for (const c of audience(job)) {
    tgSure('sendMessage', { chat_id: c, text, parse_mode: 'HTML', ...(kb ? { reply_markup: kb } : {}) });
  }
}

// ── Proxy ──────────────────────────────────────────────
function nextProxy() {
  if (!PROXY || Date.now() < S.proxyDownUntil) return null;
  return withStickySession(PROXY);
}

// The proxy is failing: use the server's own IP for 5 minutes, then try it again.
function proxyDown(why) {
  if (!PROXY || Date.now() < S.proxyDownUntil) return;
  S.proxyDownUntil = Date.now() + 5 * 60e3;
  S.proxyFails = 0;
  log(`⚠️ Proxy problem (${why}). Using the server IP for 5 min.`);
  if (!S.proxyWarned) {
    S.proxyWarned = true;
    tgNotify(`⚠️ <b>Proxy problem</b>: ${esc(why)}\nWorking from the server IP until the proxy answers again.`);
  }
}

// Returns a short reason for logs and status lines.
function noteError(e) {
  const msg = errText(e);
  if (/Proxy response \(402\)/.test(msg)) proxyDown('402, out of credit?');
  return msg.length > 80 ? `${msg.slice(0, 80)}…` : msg;
}

// ── Persistence ────────────────────────────────────────
// The cart page redirects to the site's own home page when the cart is empty. A redirect
// anywhere else (a bot-check page, for example) says nothing about the cart.
const cartIsEmpty = (r) => r.status === 302 && (r.location.startsWith('/') || r.location.startsWith(BASE));

function saveState() {
  // While jobs are being restored the file still holds ones not loaded yet.
  if (S.restoring) return true;
  const data = {
    nextId: S.nextId,
    chats: [...S.chats],
    coChats: [...S.coChats],
    coTitles: S.coTitles,
    nrChats: [...S.nrChats],
    cmSeen: Object.fromEntries([...cmSeen].map(([d, m]) => [d, [...m.values()]])),
    coGroupsSet: true,
    salesOut,
    rollLastRun: S.rollLastRun,
    jobs: S.jobs.filter((j) => j.state !== 'done').map((j) => ({
      id: j.id, token: j.token, date: j.date, clSlot: j.clSlot, cmSlots: j.cmSlots, qty: j.qty, card: j.card,
      startedAt: j.startedAt, attempts: j.attempts, msgs: j.msgs, coGroup: j.coGroup || null,
      space: j.space || null, cmPref: j.cmPref || null, quiet: j.quiet || false,
      held: j.state === 'held' ? {
        cmSlot: j.cmSlot, codes: j.codes, cookies: j.client.jar, csrf: j.csrf,
        proxyUrl: j.proxyUrl, heldAt: j.heldAt, paying: j.paying, cart: j.cart, have: j.have, batches: j.batches,
        cartReadAt: j.client.cartReadAt || 0,
      } : null,
    })),
  };
  const tmp = `${STATE_FILE}.tmp`;
  // A failed write (full disk on 2026-11-12) must never stop the bot: the carts live in
  // memory, the file only matters at the next start. It used to throw into whatever was
  // saving, which cut catches and re-holds short and crashed the bot 11 times in a row.
  // The old state.json stays whole (the new one is written beside it, then renamed).
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, STATE_FILE);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    if (!saveFail.since) {
      saveFail.since = Date.now();
      log(`⚠️ Could not save state.json (${errText(e)}) — the bot keeps running and holding, will retry`);
      tgNotify(`⚠️ <b>Can't save the bot's state</b> (${esc(e.code || errText(e))}${e.code === 'ENOSPC' ? ': the server disk is full' : ''}).\n` +
        'Every cart is still held. Nothing is lost unless the bot restarts before this is fixed — free some disk space.');
    }
    saveFail.count++;
    return false;
  }
  if (saveFail.since) {
    log(`✅ state.json saved again (${saveFail.count} failed saves since ${new Date(saveFail.since).toTimeString().slice(0, 8)})`);
    tgNotify('✅ <b>The bot\'s state is saved again.</b>');
    saveFail.since = 0; saveFail.count = 0;
  }
  return true;
}
const saveFail = { since: 0, count: 0 };

// The disk is shared with other projects on the server. Warn well before it is full,
// and keep retrying a failed save here, since saves otherwise happen only on changes.
const DISK_WARN = 90; const DISK_CRIT = 97; const DISK_OK = 85;
let diskLevel = 0; // 0 fine, 1 warned at 90%, 2 warned at 97%
function checkDisk() {
  if (saveFail.since) saveState();
  let st;
  try { st = fs.statfsSync(__dirname); } catch (e) { log(`⚠️ Disk check: ${errText(e)}`); return; }
  const used = st.blocks - st.bfree;
  const pct = Math.round((used / (used + st.bavail)) * 100);
  const freeGb = ((st.bavail * st.bsize) / 1e9).toFixed(1);
  const level = pct >= DISK_CRIT ? 2 : pct >= DISK_WARN ? 1 : (pct <= DISK_OK ? 0 : Math.min(diskLevel, 1));
  if (level > diskLevel) {
    log(`⚠️ Disk ${pct}% full (${freeGb} GB free)`);
    tgNotify(`${level === 2 ? '🚨' : '⚠️'} <b>Server disk ${pct}% full</b> — ${freeGb} GB free.\n` +
      'At 100% the bot can no longer save its state. Free some space (other projects on the server share this disk).');
  } else if (level === 0 && diskLevel > 0) {
    log(`✅ Disk back to ${pct}% (${freeGb} GB free)`);
    tgNotify(`✅ Server disk back to ${pct}% — ${freeGb} GB free.`);
  }
  diskLevel = level;
}

async function loadState() {
  if (!fs.existsSync(STATE_FILE)) return;
  let data;
  try { data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) {
    log(`⚠️ state.json unreadable (${e.message}) — starting empty`);
    return;
  }
  S.nextId = data.nextId || 1;
  S.rollLastRun = data.rollLastRun || '';
  for (const c of data.coChats || []) S.coChats.add(c);
  for (const c of data.chats || []) if (!S.coChats.has(c)) S.chats.add(c);
  Object.assign(S.coTitles, data.coTitles || {});
  for (const c of data.nrChats || []) if (S.chats.has(c)) S.nrChats.add(c);
  // Each saved job's own Carcere list, then the saved lists (fetched last, so newest) on top.
  // Each time goes under its own day: a new-rule job's Carcere is on a later day.
  for (const d of data.jobs || []) for (const s of d.cmSlots || []) noteCm(slotDate(s) || d.date, [s]);
  for (const [d, list] of Object.entries(data.cmSeen || {})) noteCm(d, list);
  for (const row of data.salesOut || []) if (!salesOut.some((r) => r.key === row.key)) salesOut.push(row);
  if (salesOut.length) log(`📊 ${salesOut.length} sale(s) still to send to the sales sheet`);
  // Before checkout groups saw only their registered carts, the one group saw them all:
  // the first start of this version registers every saved job to that group.
  const firstGroup = !data.coGroupsSet && S.coChats.size === 1 ? [...S.coChats][0] : null;
  if (firstGroup) log(`🛒 Registering the saved jobs to checkout group ${firstGroup} (first start with per-group carts)`);
  if (!data.jobs?.length) return;

  log(`Restoring ${data.jobs.length} job(s)...`);
  S.restoring = true;
  for (const d of data.jobs) {
    if (isPast(d.date, d.clSlot.time)) {
      log(`  ⌛ ${d.qty}× ${d.date} ${d.clSlot.time} — time passed, dropped`);
      continue;
    }
    const job = makeJob(d);
    Object.assign(job, {
      id: d.id, token: d.token || newToken(), startedAt: d.startedAt || Date.now(),
      attempts: d.attempts || 0, prevAttempts: d.attempts || 0, msgs: d.msgs || [],
      coGroup: d.coGroup || firstGroup, space: d.space || null, cmPref: d.cmPref || null,
    });
    S.nextId = Math.max(S.nextId, job.id + 1);
    S.jobs.push(job);
    const h = d.held;
    if (h) {
      const client = makeClient(h.proxyUrl || null, accountBytes);
      client.owner = job.id;
      client.cartReadAt = h.cartReadAt || 0;
      Object.assign(client.jar, h.cookies);
      // Only an empty cart proves the hold is gone; on errors it is kept and the
      // regular check decides later. The bot's own 15-min count is no proof either:
      // every cart read restarts the site's timer (measured 2026-10-16: a hold read at
      // +5 and +10 min ended 15 min after the last read, at +25), so a cart the bot
      // counts as expired can still be held. On 2026-10-15, 3 such carts were given up.
      let gone = false;
      for (let i = 0; i < 3; i++) {
        try {
          const r = await client.http('GET', CHECKOUT_URL);
          gone = cartIsEmpty(r);
          noteCartRead(client, r);
          break;
        } catch { await sleep(1000); }
      }
      // A payment finished while the bot was down also empties the cart.
      const paid = gone && h.paying && await paidBySite(client);
      if (!gone || paid) {
        job.paying = h.paying || 0;
        setHeld(job, { client, csrf: h.csrf, proxyUrl: h.proxyUrl }, h.cmSlot, h.codes, h.heldAt, h.cart, h.have || d.qty);
        // Unknown for carts saved by an older version: assume several, the cautious case.
        job.batches = h.batches || 2;
        if (paid) { await announcePurchase(job); continue; }
        // Over 15 min since the last booking and the last saved read, yet the cart still
        // holds it; the read just made restarted its timer.
        const late = Date.now() - Math.max(h.heldAt, h.cartReadAt || 0) >= HOLD_TTL_MS;
        log(`  ✅ ${jobName(job)} still held, ${job.have}/${job.qty} ` +
          `(${late ? 'over 15 min since its last read, but the cart still holds it — timer restarted by this read' : `${ttlStr(job)} left`})` +
          `${job.paying ? ' — payment started, re-holding paused' : ''}`);
        if (job.paying) watchPayment(job);
        continue;
      }
      client.close();
    }
    if (h) {
      log(`  ⚠️ ${jobName(job)} hold was lost while offline`);
      job.huntReason = 'lost';
      tgNotifyJob(job, `⚠️ <b>Lost ${jobName(job)}</b> while the bot was offline\n🎯 Hammering the slot again...`);
    }
    log(`  🎯 ${jobName(job)} — hunting`);
    hunt(job);
  }
  S.restoring = false;
  saveState();
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((r) => rl.question(q, r));

// ── Scout session (one per card, shared, read-only) ────
async function ensureScout(cardKey = DEFAULT_CARD) {
  if (S.scouts[cardKey]) return;
  // The scout only reads the calendar and slot lists, so it runs direct from the server IP
  // (like re-holds): faster than the proxy and immune to proxy outages — which otherwise
  // leave the menu stuck on "Loading…". Its light, well-spaced traffic won't get the IP
  // blocked the way high-volume hunting would.
  const client = makeClient(null, accountBytes);
  client.owner = `scout:${cardKey}`;
  try {
    const { csrf } = await openSession(client, { adults: 1, card: CARDS[cardKey] });
    S.scouts[cardKey] = { client, csrf };
  } catch (e) {
    client.close();
    throw e;
  }
}

async function resetScout(cardKey = DEFAULT_CARD) {
  if (S.scouts[cardKey]) S.scouts[cardKey].client.close();
  delete S.scouts[cardKey];
  await ensureScout(cardKey);
}

async function withScout(cardKey, fn) {
  try {
    await ensureScout(cardKey);
    const s = S.scouts[cardKey];
    return await fn(s.client, s.csrf);
  } catch (e) {
    noteError(e);
    await resetScout(cardKey);
    const s = S.scouts[cardKey];
    return fn(s.client, s.csrf);
  }
}

// ── Calendar & slots ───────────────────────────────────
// Every day is listed; the site's blocked days (sold out or closed) are only marked.
async function refreshCalendar(cardKey = DEFAULT_CARD) {
  const card = CARDS[cardKey];
  log(`Fetching calendar [${cardKey}]...`);
  const [exCM, exRes] = await withScout(cardKey, async (c, csrf) => {
    const a = await getExcludedDays(c, csrf, 'CM', card);
    await sleep(200);
    return [a, await getExcludedDays(c, csrf, card.res, card)];
  });
  S.excludedByCard[cardKey] = new Set([...exCM, ...exRes]);
  S.calendarAtByCard[cardKey] = Date.now();
  for (const k of [...S.slots.keys()]) if (k.startsWith(`${cardKey}:`)) S.slots.delete(k);
  log(`Calendar [${cardKey}]: ${upcomingDays().filter((d) => excludedFor(cardKey).has(d)).length} of the next ${SCAN_DAYS} days are blocked by the site`);
}

// The site never says how many seats a slot has, only which slots have at least n free.
// So the count is found by asking for several n, each answer covering the whole day:
// first n = MAX_QTY, then together only the n that still tell some slot apart.
// At most 6 small requests in two rounds, none for a sold-out day. "MAX_QTY or more" is enough, as no
// cart holds more. The requests wait (3 s at most) while a hand-over re-hold has its
// seats free, so the menu never competes with it.
const SEATS_FRESH_MS = 60e3;
async function seatCounts(c, csrf, card, date, open) {
  const lo = new Map([...open].map((t) => [t, 1])); // each count is in [lo, hi)
  const hi = new Map([...open].map((t) => [t, MAX_QTY + 1]));
  const waitUntil = Date.now() + 3000;
  const ask = async (n) => {
    while (Date.now() < waitUntil && S.jobs.some((j) => j.huntReason === 'swap' && rushing(j))) await sleep(100);
    const has = new Set((await getSlots(c, csrf, card.res, date, n)).map((x) => x.time));
    for (const t of lo.keys()) {
      if (has.has(t)) lo.set(t, Math.max(lo.get(t), n)); else hi.set(t, Math.min(hi.get(t), n));
    }
  };
  if (!open.size) return lo;
  await ask(MAX_QTY);
  const rest = [];
  for (let n = 2; n < MAX_QTY; n++) if ([...lo.keys()].some((t) => lo.get(t) < n && n < hi.get(t))) rest.push(n);
  await Promise.all(rest.map(ask));
  return lo; // exact below MAX_QTY; MAX_QTY means "MAX_QTY or more"
}

// The menu shows a day at once with its 🟢 marks, then fills the counts in: the site
// answers one session's requests one at a time, so counting adds 1.5-4.6 s (measured).
const seatsFresh = (day) => day.free && Date.now() - day.freeAt < SEATS_FRESH_MS;
async function refreshSeats(day, date, cardKey) {
  const card = CARDS[cardKey];
  await withScout(cardKey, async (c, csrf) => {
    const open = new Set((await getSlots(c, csrf, card.res, date, 1)).map((x) => x.time));
    const free = await seatCounts(c, csrf, card, date, open);
    Object.assign(day, { open, free, freeAt: Date.now() });
  });
}

// number_of_pax=0 makes get_availability list every slot, including full ones.
// With showOpen, one extra request (sent alongside the others, so the menu is no slower)
// asks which Colosseo times have a free seat right now. That is only for the menu's 🟢
// marks: it is read once when a day is opened and never checked again by a hunt.
async function fetchSlots(date, showOpen = false, cardKey = DEFAULT_CARD) {
  const card = CARDS[cardKey];
  const mapKey = `${cardKey}:${date}`;
  const cached = S.slots.get(mapKey);
  if (cached && Date.now() - cached.at < SLOT_CACHE_MS && (!showOpen || cached.open)) return cached;
  const data = await withScout(cardKey, async (c, csrf) => {
    const [cl, cm, free] = await Promise.all([
      getSlots(c, csrf, card.res, date, 0),
      getSlots(c, csrf, 'CM', date, 0),
      showOpen ? getSlots(c, csrf, card.res, date, 1).catch(() => null) : null,
    ]);
    return {
      cl, cm, at: Date.now(), open: free ? new Set(free.map((x) => x.time)) : cached?.open || null,
      // Seat counts survive a slot-list refresh; they carry their own time.
      free: cached?.free || null, freeAt: cached?.freeAt || 0,
    };
  });
  S.slots.set(mapKey, data);
  noteCm(date, data.cm);
  return data;
}

const seatLabel = (n) => (n >= MAX_QTY ? `${MAX_QTY}+` : `${n}`);
const openMark = (day, slot) => {
  const n = seatsFresh(day) ? day.free.get(slot.time) : 0;
  if (n) return `🟢${seatLabel(n)} `;
  return day.open?.has(slot.time) ? '🟢 ' : '';
};

// CM times at least 60 min before the CL time, closest first.
function cmCandidates(cmSlots, clSlot) {
  const date = (clSlot.id || '').match(/_(\d{4}-\d\d-\d\d)_/)?.[1];
  // Newest last: the job's list, then what the site listed most recently.
  return mergeCm(mergeCm(KNOWN_CM[date], cmSlots || []), date ? seenCm(date) : [])
    .filter((s) => mins(clSlot.time) - mins(s.time) >= CM_GAP_MIN)
    .sort((a, b) => mins(b.time) - mins(a.time));
}

// ── New rule: Carcere on a later day ───────────────────
// Slot ids carry their own day (GRP_<n>_IND_2026-11-27_10:00).
function slotDate(s) { return (s?.id || '').match(/_(\d{4}-\d\d-\d\d)_\d\d:\d\d$/)?.[1] || null; }
// The day a Carcere slot is booked on: its own day for a new-rule job, the job's day otherwise.
const cmDateOf = (job, s) => (isNr(job) && slotDate(s)) || job.date;
// Wall-clock hours between two Rome times (the 1h DST shift does not matter at this scale).
const wallMs = (date, time) => Date.parse(`${date}T00:00:00Z`) + mins(time) * 60e3;
const addDays = (date, n) => { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// Carcere times NR_CM_MIN_H+ hours after the Colosseo time, earliest first, one per day+time.
function nrCandidates(cmSlots, date, clTime) {
  const base = wallMs(date, clTime);
  const seen = new Set();
  return (cmSlots || []).filter((s) => {
    const d = slotDate(s);
    if (!d || !s.time) return false;
    const key = `${d} ${s.time}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return wallMs(d, s.time) - base >= NR_CM_MIN_H * 3600e3;
  }).sort((a, b) => wallMs(slotDate(a), a.time) - wallMs(slotDate(b), b.time));
}

// The Carcere times the site shows right now for a new-rule job: the first two days with a
// time far enough after the Colosseo time. Only what the site lists; nothing remembered.
async function nrCmSlots(date, clTime, cardKey = DEFAULT_CARD) {
  const first = addDays(date, Math.floor(NR_CM_MIN_H / 24));
  return withScout(cardKey, async (c, csrf) => {
    const out = [];
    let days = 0;
    for (let i = 0; i < NR_CM_DAYS && days < 2; i++) {
      const day = addDays(first, i);
      const ok = nrCandidates(await getSlots(c, csrf, 'CM', day, 0), date, clTime);
      if (ok.length) { out.push(...ok); days++; }
    }
    return out;
  });
}

// A job's Carcere choices, in the order they are tried.
const jobCms = (job) => (isNr(job) ? nrCandidates(job.cmSlots, job.date, job.clSlot.time) : cmCandidates(job.cmSlots, job.clSlot));
// The cart's own Carcere time first, then the others. (Old-rule jobs compare by time, as before.)
const otherCms = (job) => [job.cmSlot, ...jobCms(job).filter((s) => (isNr(job) ? s.id !== job.cmSlot.id : s.time !== job.cmSlot.time))];
const nrCmLabel = (job) => {
  const s = job.cmSlot || job.cmPref || nrCandidates(job.cmSlots, job.date, job.clSlot.time)[0];
  return s ? `${slotDate(s)} ${s.time}` : '?';
};

// ── Site operations ────────────────────────────────────
// The session's party size must equal the ticket count, or the cart comes out broken.
async function newSession(qty, { direct = false, card = CARDS[DEFAULT_CARD], owner = null } = {}) {
  const proxyUrl = direct ? null : nextProxy();
  const client = makeClient(proxyUrl, accountBytes);
  client.owner = owner;
  try {
    const { csrf } = await openSession(client, { adults: qty, card });
    if (proxyUrl) { S.proxyFails = 0; S.proxyWarned = false; }
    return {
      client, csrf, proxyUrl, qty, card,
      bornAt: Date.now(), maxAge: SESSION_MAX_MS * (0.8 + 0.4 * Math.random()),
    };
  } catch (e) {
    client.close();
    if (proxyUrl && blameProxy(e) && ++S.proxyFails >= 5) proxyDown('5 sessions in a row failed through it');
    throw e;
  }
}

// Whether a session that failed through the proxy says anything about the proxy. An
// answer from the site (a 502 included) proves the proxy carried the request; a timeout
// or dropped connection only counts while requests from the server's own IP are fine,
// since otherwise the site is down for everyone (2026-10-16 10:14: the site's 502s
// switched every hunt to the server IP for 5 minutes).
function blameProxy(e) {
  const m = errText(e);
  if (health.isProxyError(m)) return true;
  if (health.isSiteAnswer(m)) return false;
  return !health.directFailing();
}

const stripTags = (h) => h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

// The reply re-renders the session's cart for that area, so `codes` lists whatever the
// session holds after the call, including holds made by earlier (even failed) requests.
// `ok` means the site answered normally; ok with no codes is a real "full".
async function addToCart(sess, date, area, slot, qty, { hi = true, bypass = false } = {}) {
  const areas = (sess.card || CARDS[DEFAULT_CARD]).areas;
  // Wait for a global booking token. hi=true (default) covers every hold-protecting
  // caller; only a fresh hunt passes hi=false so it yields to hold-protecting traffic.
  // bypass=true skips the cap entirely: used only for re-booking seats the bot has
  // JUST released during an in-place re-hold, where the seats are exposed until the
  // re-book lands, so any wait would directly lose them. These are bounded (re-holds
  // run at most MAX_REHOLDS at once) so they cannot flood the site.
  if (!bypass) await bookToken(hi);
  const r = await sess.client.http('POST', `${BASE}/${LOC}/vouchers/create_or_update`, {
    headers: xhrHeaders(sess.csrf),
    form: {
      buy_area: area, buy_reservation_date: dmy(date), buy_group_name: slot.id,
      buy_products: `${areas[area].code}_${qty}`, multibook: 'multitickets',
    },
  });
  let j = null;
  try { j = JSON.parse(r.text); } catch {}
  const ok = r.status === 200 && typeof j?.html === 'string';
  return {
    ok,
    codes: ok ? reservationCodes(j.html) : [],
    text: ok ? stripTags(j.html) : '',
    dead: r.status === 404 || r.status === 422,
    why: ok ? '' : j?.hold === 'ko' ? 'refused by the site (hold: ko)' : `unexpected reply (HTTP ${r.status})`,
  };
}

// Frees reservations. Each area is retried, because a release that silently fails
// leaves the seats locked in a session nobody uses until the 15 minutes run out.
async function deleteCodes(sess, codes) {
  if (!sess?.client || !codes?.length) return;
  const res = (sess.card || CARDS[DEFAULT_CARD]).res;
  await Promise.all([res, 'CM'].map(async (area) => {
    for (let i = 0; i < 3; i++) {
      try {
        const r = await sess.client.http('POST', `${BASE}/${LOC}/vouchers/delete_reservations`, {
          headers: xhrHeaders(sess.csrf), form: { reservations: codes.join('**'), buy_area: area },
        });
        const still = reservationCodes(JSON.parse(r.text).html);
        if (r.status === 200 && !codes.some((c) => still.includes(c))) return;
      } catch {}
      await sleep(500);
    }
  }));
}

// The fastest possible release for a re-hold: ONE request (it frees every code in the
// cart, measured), resolving the moment its reply arrives, which is when the shooters
// fire. If that reply does not confirm the codes are gone, the full release runs.
async function releaseFast(sess, codes) {
  try {
    const r = await sess.client.http('POST', `${BASE}/${LOC}/vouchers/delete_reservations`, {
      headers: xhrHeaders(sess.csrf), form: { reservations: codes.join('**'), buy_area: (sess.card || CARDS[DEFAULT_CARD]).res },
    });
    const still = reservationCodes(JSON.parse(r.text).html);
    if (r.status === 200 && !codes.some((c) => still.includes(c))) return;
  } catch {}
  await deleteCodes(sess, codes);
}

// A code in a reply is not proof; the checkout page is. The cart counts only if that
// page lists every reservation we think we hold. If the page cannot be read at all the
// catch is kept, marked as not checked.
async function verifyCart(sess, codes) {
  for (let i = 0; i < 3; i++) {
    let r;
    try { r = await sess.client.http('GET', CHECKOUT_URL); } catch { await sleep(1000); continue; }
    noteCartRead(sess.client, r);
    if (cartIsEmpty(r)) return { ok: false, why: 'the site gave codes but the cart is empty' };
    // Anything that is not the real checkout page (it carries the pay form) proves nothing.
    if (r.status !== 200 || !r.text.includes('/vouchers/pay')) { await sleep(1000); continue; }
    const missing = codes.filter((c) => !r.text.includes(c));
    if (missing.length) return { ok: false, why: `the cart does not list ${missing.join(', ')}` };
    const text = r.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    return {
      ok: true, checked: true,
      people: Number((text.match(/(\d+)\s+persona\/e/) || [])[1] || 0),
      total: (text.match(/Totale:\s*([\d.,]+)/) || [])[1] || '',
    };
  }
  return { ok: true, checked: false };
}

// ── Shared request budget ──────────────────────────────
const gate = { free: WORKERS, waiting: [] };
function acquire() {
  if (gate.free > 0) { gate.free--; return Promise.resolve(); }
  return new Promise((r) => gate.waiting.push(r));
}
function release() {
  const next = gate.waiting.shift();
  if (next) next(); else gate.free++;
}

// Global booking-rate limiter (token bucket). Every addToCart awaits a token here, so the
// site never sees more than SITE_BOOK_RATE booking requests/sec in aggregate, however many
// carts are hunting or re-hunting. Two lanes: `hi` (protecting an existing hold — re-hold,
// securing a catch, stacking, split) drains before `lo` (a fresh hunt chasing seats we do
// not hold), so a burst of fresh re-hunts can never starve the carts we already hold.
const bookBucket = { tokens: SITE_BOOK_BURST, last: Date.now(), hi: [], lo: [], timer: null };
function bookPump() {
  const now = Date.now();
  bookBucket.tokens = Math.min(SITE_BOOK_BURST, bookBucket.tokens + ((now - bookBucket.last) / 1000) * SITE_BOOK_RATE);
  bookBucket.last = now;
  while (bookBucket.tokens >= 1 && (bookBucket.hi.length || bookBucket.lo.length)) {
    bookBucket.tokens -= 1;
    (bookBucket.hi.length ? bookBucket.hi : bookBucket.lo).shift()();
  }
  if ((bookBucket.hi.length || bookBucket.lo.length) && !bookBucket.timer) {
    const ms = Math.max(10, Math.ceil(((1 - bookBucket.tokens) / SITE_BOOK_RATE) * 1000));
    bookBucket.timer = setTimeout(() => { bookBucket.timer = null; bookPump(); }, ms);
  }
}
function bookToken(hi) {
  return new Promise((resolve) => { (hi ? bookBucket.hi : bookBucket.lo).push(resolve); bookPump(); });
}

// A job re-catching its own seats goes first: its shots skip the budget and every
// other hunt holds its fire until the rush is over.
const rushing = (job) => job.rushUntil > Date.now();
const othersRushing = (job) => S.jobs.some((j) => j !== job && rushing(j));
// Someone is on a checkout page: hunts back off so the site answers them faster.
const checkoutBusy = () => S.jobs.some((j) => j.state === 'held' && Date.now() - j.lastProxyAt < 60e3);

// ── Jobs ───────────────────────────────────────────────
function makeJob({ date, clSlot, cmSlots, qty, card = DEFAULT_CARD, space = null, quiet = false }) {
  return {
    id: 0, token: newToken(), date, clSlot, cmSlots, qty, card: CARDS[card] ? card : DEFAULT_CARD,
    space: space === 'nr' ? 'nr' : null, cmPref: null, quiet: !!quiet,
    state: 'hunting', gen: 0, huntReason: 'new',
    attempts: 0, prevAttempts: 0, startedAt: Date.now(), lastResult: '—', lastMs: 0, bad: 0, msgs: [],
    client: null, csrf: null, proxyUrl: null, cmSlot: null, codes: [], heldAt: 0, cart: null,
    timer: null, busy: false, paying: 0, lastProxyAt: 0, swapAt: 0, rushUntil: 0, coGroup: null,
    // Stacking: tickets in the cart so far, people announced to the site but not booked
    // yet, and a queue that keeps work on the cart session one step at a time.
    have: 0, pending: 0, batches: 1, renewals: 0, team: [], teamTimer: null, catchupTimer: null, swapHave: 0,
    chain: Promise.resolve(), topping: null, topTries: 0, topLast: '—', swapFulls: 0,
  };
}

const jobName = (job) => `${job.qty}× ${job.date} ${job.clSlot.time}${(job.card && job.card !== DEFAULT_CARD) ? ` [${CARDS[job.card].label}]` : ''}${isNr(job) ? ' [new rule]' : ''}`;
const liveJobs = () => S.jobs.filter((j) => j.state !== 'done');
const heldJobs = () => S.jobs.filter((j) => j.state === 'held');
const huntingJobs = () => S.jobs.filter((j) => j.state === 'hunting' || j.state === 'securing');

async function startJob(date, clSlot, qty, cardKey = DEFAULT_CARD, { space = null, quiet = false } = {}) {
  if (isPast(date, clSlot.time)) throw new Error(`${date} ${clSlot.time} is already in the past`);
  if (liveJobs().length >= MAX_HELD) {
    throw new Error(`cart ceiling reached (${liveJobs().length}/${MAX_HELD}) — not starting new hunts so keepalive stays within the site's budget`);
  }
  let cmSlots;
  if (space === 'nr') {
    cmSlots = await nrCmSlots(date, clSlot.time, cardKey);
    if (!cmSlots.length) {
      throw new Error(`The site shows no Carcere time ${NR_CM_MIN_H}h+ after ${date} ${clSlot.time} (looked ${NR_CM_DAYS} days from ${addDays(date, Math.floor(NR_CM_MIN_H / 24))})`);
    }
  } else {
    const day = await fetchSlots(date, false, cardKey);
    if (!cmCandidates(day.cm, clSlot).length) {
      throw new Error(`No Carcere time is ${CM_GAP_MIN}+ min before ${clSlot.time}`);
    }
    cmSlots = day.cm;
  }
  const job = makeJob({ date, clSlot, cmSlots, qty, card: cardKey, space, quiet });
  job.cmAt = Date.now();
  job.id = S.nextId++;
  S.jobs.push(job);
  log(`🎯 Hunting ${jobName(job)}${isNr(job) ? ` — Carcere from ${nrCmLabel(job)}` : ''}`);
  hunt(job);
  // The hunt does not wait for Telegram. If it is already over when a status message
  // goes out, that message is closed instead of being tracked. A quiet job (bulk backfill)
  // posts nothing to the groups.
  if (!job.quiet) for (const c of audience(job)) {
    if (job.huntReason !== 'new') break;
    const r = await tgSure('sendMessage', {
      chat_id: c, parse_mode: 'HTML', text: huntText(job), reply_markup: stopKb(job),
    });
    const msgId = r?.result?.message_id;
    if (!msgId) continue;
    if (job.huntReason === 'new' && job.state !== 'done') job.msgs.push({ chatId: c, msgId });
    else tgSure('editMessageText', { chat_id: c, message_id: msgId, text: `🎯 ${jobName(job)} — see the newer message` });
  }
  return job;
}

// Closes a session. After failed requests it may hold seats nobody knows about, so the
// cart page is checked first and anything found there is freed. If the site cannot
// answer that check, the check is repeated in the background until it can.
// (Re-sending a booking on a session that already holds seats books more of them, which
// the reply does not show: measured 2026-10-16, three sends of 2 locked 6 seats while
// every reply listed only the first code. So a dropped session is never booked on
// again, only checked until the site can answer.)
async function dropSession(sess, suspect) {
  if (suspect && !(await freeLeftovers(sess)) && unsettled.size < MAX_UNSETTLED) {
    settleLater(sess);
    return;
  }
  sess.client.close();
}

// Frees whatever the session's cart still holds. False if the site could not say yet
// (a proxy refusing the tunnel is not the site, and waiting will not fix it).
async function freeLeftovers(sess) {
  let r;
  try { r = await sess.client.http('GET', CHECKOUT_URL); } catch (e) { return !health.isOutageError(e); }
  if (r.status >= 500) return false;
  const codes = r.status === 200 ? [...new Set(r.text.match(/\bRS[A-Z]{2}\d{6,}[A-Z]\b/g) || [])] : [];
  if (codes.length) {
    log(`🧹 Freed seats left behind by a failed request (${codes.join(', ')})`);
    await deleteCodes(sess, codes);
  }
  return true;
}

const unsettled = new Set();
function settleLater(sess) {
  unsettled.add(sess);
  const until = Date.now() + SUSPECT_KEEP_MS;
  (async () => {
    while (Date.now() < until && !S.stopping) {
      await sleep(SETTLE_EVERY_MS);
      // (Reading a cart that holds only an unfinished booking also frees that booking.)
      if (await freeLeftovers(sess)) {
        log('🧹 The site answers again: cleared a session whose booking had failed');
        return;
      }
    }
  })().catch(() => {}).finally(() => {
    unsettled.delete(sess);
    sess.client.close();
  });
}

// Starts the workers that hammer the Colosseo slot; bumping job.gen stops them.
// A plain hunt spreads the first shots over one request cycle. A re-hold (`freed` is
// the pending release request) sends half of its shots with the release and the other
// half the moment the site confirms it, 150 ms apart; the sessions beyond WORKERS are
// only for that rush and drop out after RUSH_MS.
function hunt(job, warm = [], freed = null) {
  if (job.state === 'done') { warm.forEach((s) => s.client.close()); return; }
  clearTimeout(job.timer);
  job.state = 'hunting';
  job.paying = 0;
  const gen = ++job.gen;
  const n = Math.max(WORKERS, warm.length);
  const step = Math.round(Math.min(1500, Math.max(300, job.lastMs || 800)) / n);
  // Shots fired before the release reply only slowed the site at the decisive moment
  // (measured: the rival won 4 of 9 with them, 2 of 8 without), so there are none.
  const preShots = 0;
  for (let i = 0; i < n; i++) {
    const start = {
      // A stuck release must not hold the second half back for long.
      // Re-hold: shooter 0 fires with the release and keeps firing; the rest fire the
      // instant its reply arrives (40 ms apart), when the seat has just come free.
      after: freed && i > preShots ? Promise.race([freed, sleep(3000)]) : null,
      delay: !freed ? i * step : i === 0 ? 0 : i <= preShots ? 250 + (i - 1) * 200 : (i - preShots - 1) * 40,
      extra: i >= WORKERS,
      rehold: !!freed,
    };
    const p = huntWorker(job, gen, warm[i] || null, start)
      .catch((e) => log(`⚠️ worker crashed: ${errText(e)}`))
      .finally(() => S.workers.delete(p));
    S.workers.add(p);
  }
  // A plain hunt with nothing yet takes smaller openings. A re-hold that does not land
  // checks whether someone took part of the seats, and keeps what is left.
  const scout = !freed && !job.have && job.qty > 1 ? { max: job.qty - 1 }
    : freed && job.have > 1 ? { max: job.have, firstDelay: 2500, partialOnly: true } : null;
  if (scout) {
    const p = partialScout(job, gen, scout)
      .catch((e) => log(`⚠️ scout crashed: ${errText(e)}`))
      .finally(() => S.workers.delete(p));
    S.workers.add(p);
  }
  saveState();
}

async function huntWorker(job, gen, sess, { after, delay, extra, rehold }) {
  const mine = () => job.gen === gen && job.state === 'hunting';
  // A re-hold that has just freed its seats keeps firing even during shutdown.
  const quitting = () => S.stopping && !rushing(job);
  // A re-hold asks for exactly what the cart had; a fresh hunt asks for everything.
  const want = job.have || job.qty;
  if (after) await after;
  if (delay) await sleep(delay);
  // After an errored request the hold may exist anyway, so the session is only dropped
  // once a later reply (which would show the hold) or three failures have settled it.
  // suspectAt is when the first unresolved failure was sent: a hold found later dates from then.
  let strikes = 0;
  let suspectAt = 0;
  while (mine()) {
    if (!strikes && (quitting() || (extra && !rushing(job)))) break;
    try {
      // (Re-hold shooters are exempt: replacing one now would make it miss its moment.)
      if (sess && !strikes && !rehold && Date.now() - sess.bornAt > sess.maxAge) { sess.client.close(); sess = null; }
      if (!sess) sess = await newSession(want, { card: cardOf(job), owner: job.id });
      const rush = rushing(job);
      if (!rush) {
        while (mine() && othersRushing(job)) await sleep(50);
        if (checkoutBusy()) await sleep(1500);
        await acquire();
      }
      let r;
      let t0;
      try {
        if (!mine() || (!strikes && quitting())) break;
        t0 = Date.now();
        if (!suspectAt) suspectAt = t0;
        // A fresh hunt (no re-hold, holding nothing yet) is the only low-priority booking:
        // it yields the shared rate to re-holds/stacking that protect carts we already hold.
        r = await addToCart(sess, job.date, cardOf(job).res, job.clSlot, want, { hi: rehold || job.have > 0 });
      } finally {
        if (!rush) release();
      }
      job.attempts++;
      job.lastMs = Date.now() - t0;
      if (r.codes.length) {
        t0 = suspectAt;
        strikes = 0;
        if (!mine()) { await deleteCodes(sess, r.codes); break; }
        // Caught: this worker owns the job now; the others stop on their next check.
        job.state = 'securing';
        job.gen++;
        job.bad = 0;
        job.rushUntil = 0;
        log(`🎉 Caught ${want}× Colosseo ${job.clSlot.time} on ${job.date} after ${job.attempts.toLocaleString('en')} tries — adding Carcere...`);
        job.caughtReplyAt = Date.now();
        const won = sess;
        sess = null;
        await secure(job, won, r.codes, t0, want);
        return;
      }
      if (r.ok) {
        strikes = 0;
        suspectAt = 0;
        job.bad = 0;
        job.lastResult = 'full';
        job.swapFulls++;
        if (GAP_MS) await sleep(GAP_MS);
        continue;
      }
      job.lastResult = r.why;
      job.bad++;
      if (r.dead || ++strikes >= 3) { await dropSession(sess, true); sess = null; strikes = 0; suspectAt = 0; }
      await sleep(1000);
    } catch (e) {
      job.lastResult = `error: ${noteError(e)}`;
      job.bad++;
      if (sess && ++strikes >= 3) { await dropSession(sess, true); sess = null; strikes = 0; suspectAt = 0; }
      await sleep(1000);
    }
  }
  if (!sess) return;
  // A re-hold shooter that lost is still a clean, ready session: keep it for next time.
  if (rehold && !strikes && sess.qty && Date.now() - sess.bornAt < TEAM_MAX_AGE_MS
      && (job.state === 'securing' || job.state === 'held') && job.team.length < TEAM_SIZE) {
    job.team.push(sess);
    return;
  }
  await dropSession(sess, strikes > 0);
}

// Adds the Carcere half to the cart that already holds the Colosseo tickets, then
// checks the real cart before calling it secured.
async function secure(job, sess, clCodes, caughtAt, qty) {
  let cands = jobCms(job);
  // New rule: the Carcere time the cart already had (re-hold, split) stays first, so the
  // customer's Carcere does not move.
  const pref = isNr(job) ? (job.cmSlot || job.cmPref) : null;
  if (pref && slotDate(pref)) cands = [pref, ...cands.filter((s) => s.id !== pref.id)];
  const deadline = caughtAt + CM_SECURE_MS;
  let codes = clCodes;
  let why = `no Carcere time had ${qty} seats`;
  try {
    scan:
    while (job.state === 'securing' && Date.now() < deadline) {
      for (const cm of cands) {
        // Two tries per time: an errored request may still have made the hold, and the
        // second reply shows it, so the hold is credited to the right time.
        for (let k = 0; k < 2 && job.state === 'securing'; k++) {
          let r;
          try { r = await addToCart(sess, cmDateOf(job, cm), 'CM', cm, qty); } catch (e) { noteError(e); continue; }
          codes = [...new Set([...codes, ...r.codes])];
          if (r.ok) break;
        }
        if (job.state !== 'securing') break scan;
        if (codes.length < 2) continue;
        const cart = await verifyCart(sess, codes);
        if (!cart.ok) { why = cart.why; break scan; }
        if (job.state !== 'securing') break scan;
        setHeld(job, sess, cm, codes, caughtAt, cart, qty);
        onCaught(job);
        return;
      }
      await sleep(1000);
    }
  } finally {
    if (job.client !== sess.client) {
      await deleteCodes(sess, codes);
      sess.client.close();
      if (job.state === 'securing') {
        log(`⚠️ ${jobName(job)}: ${why} — hunting again`);
        if (!job.secureWarned) {
          job.secureWarned = true;
          tgNotifyJob(job, `⚠️ <b>${jobName(job)}</b>: caught the Colosseo seats but could not finish the cart (${esc(why)}).\n🎯 Hammering again...`);
        }
        hunt(job);
      }
    }
  }
}

function setHeld(job, sess, cmSlot, codes, heldAt, cart, have) {
  Object.assign(job, {
    state: 'held', client: sess.client, csrf: sess.csrf, proxyUrl: sess.proxyUrl,
    cmSlot, codes, heldAt, cart: cart || null, have, pending: 0, batches: 1, renewals: 0, keptAt: 0,
  });
  job.quickRetries = 0;
  if (!job.paying) scheduleKeepAlive(job, planRehold(job));
  // PILLAR 1 note — teams are NOT pre-built here any more. An intact cart is now kept by
  // reads and never swaps, so a team scheduled at catch would be built ~1h later and expire
  // unused (wasted Evomi). The only team consumer left is the broken-cart recovery swap, and
  // swapToFreshSessions opens its sessions on demand BEFORE releasing anything (seats stay
  // held while it opens); with no warm team it also uses the higher 75s swap floor, so it
  // starts earlier and has time to open. Stacking still feeds job.team opportunistically.
  saveState();
  startTopUp(job);
}

// ── Re-hold team ───────────────────────────────────────
// A few sessions are opened shortly before each re-hold and left idle, so at the re-hold
// itself no time goes into opening them and they have not been slowed by earlier use.
// They are sorted by how fast they opened: the fastest fires the first shot.
function scheduleTeam(job) {
  clearTimeout(job.teamTimer);
  const wait = job.heldAt + KEEPALIVE_MS - TEAM_LEAD_MS - Date.now();
  job.teamTimer = setTimeout(() => prepareTeam(job).catch((e) => log(`⚠️ team: ${errText(e)}`)), Math.max(1000, wait));
}

async function prepareTeam(job) {
  if (job.state !== 'held' || job.paying || S.stopping) return;
  // Sessions announce a party size; ones made for another size, or too old, go.
  const keep = (x) => x.qty === job.have && Date.now() - x.bornAt < TEAM_MAX_AGE_MS;
  for (const t of job.team.filter((x) => !keep(x))) t.client.close();
  job.team = job.team.filter(keep);
  while (job.team.length < TEAM_SIZE && job.state === 'held' && !S.stopping) {
    const t0 = Date.now();
    try {
      const sess = await newSession(job.have, { direct: REHOLD_DIRECT, card: cardOf(job), owner: job.id });
      sess.openMs = Date.now() - t0;
      if (job.state !== 'held') { sess.client.close(); break; }
      job.team.push(sess);
    } catch (e) {
      noteError(e);
      await sleep(2000);
    }
  }
  job.team.sort((a, b) => (a.openMs || 9e9) - (b.openMs || 9e9));
  if (job.team.length) {
    log(`🧰 ${jobName(job)}: ${job.team.length} shooters ready for the re-hold (open times ${job.team.map((t) => t.openMs).join('/')}ms)`);
  }
}

function dropTeam(job) {
  clearTimeout(job.teamTimer);
  for (const t of job.team || []) t.client.close();
  job.team = [];
}

const teamReady = (job) => job.team.filter((x) => x.qty === job.have).length >= 2;

// Someone took our seats at `at`. Unless they pay, their hold ends 15 minutes later:
// a burst of extra shooters then, on top of the normal hunt, takes the seats back.
function scheduleCatchup(job, at) {
  clearTimeout(job.catchupTimer);
  job.catchupTimer = setTimeout(() => catchupBurst(job).catch((e) => log(`⚠️ catchup: ${errText(e)}`)),
    Math.max(1000, at + CATCHUP_AT_MS - Date.now()));
  log(`⏰ ${jobName(job)}: catchup burst planned for ${new Date(at + CATCHUP_AT_MS).toTimeString().slice(0, 8)}`);
}

async function catchupBurst(job) {
  if (job.state !== 'hunting' || S.stopping) return;
  const want = job.have || job.qty;
  const warm = [];
  for (let i = 0; i < TEAM_SIZE; i++) {
    try { warm.push(await newSession(want, { card: cardOf(job), owner: job.id })); } catch (e) { noteError(e); }
  }
  if (job.state !== 'hunting') { warm.forEach((x) => x.client.close()); return; }
  log(`⏰ ${jobName(job)}: catchup burst — ${warm.length} extra shooters for ${CATCHUP_RUSH_MS / 1000}s`);
  job.rushUntil = Date.now() + CATCHUP_RUSH_MS;
  hunt(job, warm);
}

async function onCaught(job) {
  const reason = job.huntReason;
  job.huntReason = null;
  const c = job.cart;
  log(`✅ SECURED ${job.have}/${job.qty} of ${jobName(job)} + Carcere ${job.cmSlot.time} — ${job.codes.join(', ')}` +
    ` — cart ${c?.checked ? `checked: ${c.people} people, ${c.total} €` : 'not checked'} — ${checkoutLink(job)}`);
  if (reason === 'swap') {
    const lost = job.swapHave - job.have;
    log(`♻️ Re-held ${job.have} of ${jobName(job)} by hand-over: seats back ${job.caughtReplyAt - job.swapAt}ms after the release was sent`);
    const note = lost > 0 ? `⚠️ ${lost} seat(s) taken during the re-hold — stacking to get them back` : job.splitNote || '♻️ Re-held, timer reset';
    job.splitNote = null;
    // A part split off a cart has no message yet.
    if (job.msgs.length) editJobMsgs(job, heldText(job, note), heldKb(job));
    else await postHeldMsgs(job, job.splitChat && lost <= 0 ? '✂️ Split off for checkout' : note);
    if (lost > 0) {
      log(`⚠️ ${jobName(job)}: ${lost} seat(s) taken during the re-hold, kept ${job.have}`);
      tgNotifyJob(job, `⚠️ <b>${jobName(job)}</b>: someone took ${lost} seat(s) during the re-hold.\nKept ${job.have}, stacking to get the rest back.`);
      scheduleCatchup(job, job.swapAt);
    }
    sendSplitCheckout(job);
    return;
  }
  if (!job.quiet) editJobMsgs(job, `✅ Caught ${job.have} of ${jobName(job)} after ${job.attempts.toLocaleString('en')} tries — details below 👇`);
  job.msgs = [];
  if (!job.quiet) for (const chat of audience(job)) {
    const r = await tgSure('sendMessage', {
      chat_id: chat, parse_mode: 'HTML', text: heldText(job), reply_markup: heldKb(job),
    });
    if (r?.result?.message_id) job.msgs.push({ chatId: chat, msgId: r.result.message_id });
  }
  saveState();
  sendSplitCheckout(job);
}

// ── Stacking ───────────────────────────────────────────
// One cart can take several batches: announce a party size (set_pax), then book it.
// Each announced person is added to the cart total at once, booked or not, so a batch
// that is announced but not booked ("pending") must be removed before anyone sees the
// checkout page. After the first batch the add-to-cart reply no longer lists new codes;
// a catch shows as a changed reply text and is confirmed on the cart page.

// Runs fn alone on the job's cart session, after whatever is already queued.
function withCart(job, fn) {
  const run = job.chain.then(fn, fn);
  job.chain = run.catch(() => {});
  return run;
}

async function setPax(sess, n) {
  const r = await sess.client.http('POST', `${BASE}/${LOC}/cards/set_pax`, {
    form: {
      utf8: '✓', authenticity_token: sess.csrf, card: (sess.card || CARDS[DEFAULT_CARD]).id, locale: LOC, max_limit: 7, min_limit: 0,
      adult: n, child: 0, student: 0, newborn: 0, commit: 'Acquista',
    },
  });
  if (r.status !== 302) throw new Error(`set_pax answered HTTP ${r.status}`);
}

// Every read of a real cart page restarts the site's 15-min timer for that cart (measured
// 2026-10-16), so the time of the last one is kept on the session that holds the cart.
function noteCartRead(client, r) {
  if (r.status === 200 && r.text.includes('/vouchers/pay')) client.cartReadAt = Date.now();
}

async function cartInfo(sess, { timeout } = {}) {
  const r = await sess.client.http('GET', CHECKOUT_URL, { timeout });
  noteCartRead(sess.client, r);
  if (cartIsEmpty(r)) throw new Error('the cart is empty');
  if (r.status !== 200 || !r.text.includes('/vouchers/pay')) throw new Error(`cart page answered HTTP ${r.status}`);
  const text = stripTags(r.text);
  return {
    codes: [...new Set(r.text.match(/\bRS[A-Z]{2}\d{6,}[A-Z]\b/g) || [])],
    people: Number((text.match(/(\d+)\s+persona\/e/) || [])[1] || 0),
    total: (text.match(/Totale:\s*([\d.,]+)/) || [])[1] || '',
  };
}

// Removes people that are announced but not booked, judged from the cart page itself.
// Call it inside withCart.
// `timeout` applies to the cart page reads only (they change nothing).
async function cleanCart(job, { timeout } = {}) {
  if (!job.client) return null;
  const sess = { client: job.client, csrf: job.csrf, card: cardOf(job) };
  let info = await cartInfo(sess, { timeout });
  const extra = info.people - job.have;
  if (extra > 0) {
    const r = await sess.client.http('POST', `${BASE}/${LOC}/vouchers/delete_item`, {
      form: { utf8: '✓', authenticity_token: sess.csrf, code: cardOf(job).code, qta: extra },
    });
    if (r.status !== 302) throw new Error(`delete_item answered HTTP ${r.status}`);
    info = await cartInfo(sess, { timeout });
  }
  job.pending = 0;
  return info;
}

// After a re-hold has booked the new seats, reads the cart until it gives a clear answer.
// A slow or odd read is never a reason to give the seats up: only a cart proven not to
// hold them (empty, or a real cart page without them) is. Call it inside withCart.
async function settleCart(job, keep) {
  let why = '';
  for (let i = 0; i < 4; i++) {
    try {
      const done = await cleanCart(job);
      if (!keep.every((c) => done.codes.includes(c))) {
        return { gone: true, why: `the cart lists ${done.codes.join(', ') || 'no codes'}` };
      }
      if (done.people === job.have) {
        return { cart: { ok: true, checked: true, people: done.people, total: done.total } };
      }
      why = `${done.people} people in the cart`;
    } catch (e) {
      if (/the cart is empty/.test(errText(e))) return { gone: true, why: 'the cart is empty' };
      why = errText(e);
    }
    await sleep(1500 * (i + 1));
  }
  return { cart: { ok: true, checked: false }, why };
}

// A re-hold that kept its seats without a clean cart read looks again shortly after.
function recheckCart(job) {
  const client = job.client;
  setTimeout(async () => {
    if (job.state !== 'held' || job.client !== client || job.busy || job.paying) return;
    const s = await withCart(job, () => settleCart(job, job.codes)).catch(() => null);
    if (!s || job.state !== 'held' || job.client !== client) return;
    if (s.gone) {
      await deleteCodes({ client: job.client, csrf: job.csrf, card: cardOf(job) }, job.codes);
      lostHold(job, `the cart lost the re-held seats (${s.why})`);
      return;
    }
    job.cart = s.cart;
    log(`${s.cart.checked ? '✅' : '⚠️'} ${jobName(job)}: cart ${s.cart.checked ? `checked after the re-hold: ${s.cart.people} people, ${s.cart.total} €` : `still not readable (${s.why})`}`);
    saveState();
  }, 20e3);
}

// How many seats (up to max) the slot has free right now. The site lists a slot for a
// party of p only if p seats are free. Each question costs about a second.
async function seatsFree(job, max) {
  const listed = async (p) => {
    await acquire();
    try {
      const slots = await withScout(cardOf(job).key, (c, csrf) => getSlots(c, csrf, cardOf(job).res, job.date, p));
      return slots.some((s) => s.time === job.clSlot.time);
    } finally {
      release();
    }
  };
  if (max < 1 || !(await listed(1))) return 0;
  let lo = 1;
  let hi = max;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (await listed(mid)) lo = mid; else hi = mid - 1;
  }
  return lo;
}

// While a hunt has nothing yet, the workers ask for everything at once. This looks every
// 15s for a smaller number of free seats and takes them as the first batch.
async function partialScout(job, gen, { max, firstDelay = PROBE_MS, partialOnly = false }) {
  const mine = () => job.gen === gen && job.state === 'hunting' && !S.stopping;
  let wait = firstDelay;
  while (mine()) {
    await sleep(wait);
    wait = PROBE_MS;
    if (!mine()) break;
    const k = await seatsFree(job, max).catch(() => 0);
    // partialOnly: if all the seats are still free the re-hold rush will get them.
    if (!k || (partialOnly && k >= max) || !mine()) continue;
    log(`🔎 ${jobName(job)}: ${k} seat(s) free right now — taking them`);
    let sess = null;
    // A failed booking may have booked anyway: such a session is checked before it goes.
    let suspect = false;
    try {
      sess = await newSession(k, { card: cardOf(job), owner: job.id });
      await acquire();
      let r;
      const t0 = Date.now();
      suspect = true;
      try { r = await addToCart(sess, job.date, cardOf(job).res, job.clSlot, k); } finally { release(); }
      suspect = !r.ok;
      if (!r.codes.length) continue;
      if (!mine()) { await deleteCodes(sess, r.codes); continue; }
      job.state = 'securing';
      job.gen++;
      const won = sess;
      sess = null;
      await secure(job, won, r.codes, t0, k);
      return;
    } catch (e) {
      noteError(e);
    } finally {
      if (sess) {
        if (suspect) dropSession(sess, true).catch(() => {});
        else sess.client.close();
      }
    }
  }
}

function startTopUp(job) {
  if (job.topping || job.have >= job.qty || job.state !== 'held') return;
  job.topping = topUp(job)
    .catch((e) => log(`⚠️ stacking stopped: ${errText(e)}`))
    .finally(() => { job.topping = null; });
}

// Keeps adding batches to a cart that is not full yet. Mostly it asks for everything
// still missing; every 15s it checks whether a smaller number is free and takes that.
async function topUp(job) {
  const client = job.client;
  const sess = { client, csrf: job.csrf, card: cardOf(job) };
  const on = () => job.state === 'held' && job.client === client && !job.busy && !job.paying
    && !S.stopping && job.have < job.qty;
  let armed = 0;
  let baseline = null;
  // Right after a catch (and at the start) more seats may be free: count them once.
  let recount = true;
  log(`🧲 Stacking ${jobName(job)}: ${job.have}/${job.qty} held, hunting ${job.qty - job.have} more`);

  while (on()) {
    // Someone is at the checkout: keep the cart exactly as booked and wait.
    if (Date.now() - job.lastProxyAt < CHECKOUT_ACTIVE_MS) {
      if (armed || job.pending) {
        await withCart(job, () => cleanCart(job)).catch(() => {});
        armed = 0;
      }
      job.topLast = 'paused while the checkout is open';
      await sleep(2000);
      continue;
    }
    while (on() && othersRushing(job)) await sleep(50);
    const need = job.qty - job.have;
    // Seats come back one at a time far more often than six together, so the standing
    // shot asks for one: it lands the instant any seat is free.
    let want = 1;
    if (recount && need > 1) {
      const k = await seatsFree(job, need).catch(() => 0);
      if (k > 1) want = k;
    }
    recount = false;
    try {
      const got = await withCart(job, async () => {
        if (!on() || Date.now() - job.lastProxyAt < CHECKOUT_ACTIVE_MS) return 0;
        if (armed !== want) {
          await cleanCart(job);
          await setPax(sess, want);
          job.pending = want;
          armed = want;
          baseline = null;
        }
        await acquire();
        let r;
        try { r = await addToCart(sess, job.date, cardOf(job).res, job.clSlot, want); } finally { release(); }
        job.topTries++;
        if (!r.ok) throw new Error(r.why);
        job.topLast = 'full';
        if (r.text === baseline) return 0;
        const seen = await cartInfo(sess);
        const clNew = seen.codes.filter((c) => !job.codes.includes(c));
        if (!clNew.length) { baseline = r.text; return 0; }

        log(`🎉 Stacked ${want}× Colosseo ${job.clSlot.time} (${clNew.join(', ')}) — adding Carcere...`);
        const cms = otherCms(job);
        for (const cm of cms) {
          await addToCart(sess, cmDateOf(job, cm), 'CM', cm, want).catch(() => null);
          const after = await cartInfo(sess);
          const cmNew = after.codes.filter((c) => !job.codes.includes(c) && !clNew.includes(c));
          if (!cmNew.length) continue;
          job.codes = after.codes;
          job.have += want;
          job.batches++;
          job.pending = 0;
          job.cart = { ok: true, checked: true, people: after.people, total: after.total };
          armed = 0;
          return want;
        }
        // No Carcere time fits this batch: give the Colosseo seats back and go on.
        await deleteCodes(sess, clNew);
        armed = 0;
        return 0;
      });
      if (got) {
        recount = true;
        saveState();
        const done = job.have >= job.qty;
        log(`${done ? '✅' : '🟡'} ${jobName(job)}: now ${job.have}/${job.qty} in the cart (+${got})`);
        editJobMsgs(job, heldText(job), heldKb(job));
        tgNotifyJob(job, done
          ? `✅ <b>All ${tickets(job.qty)} secured</b> — ${job.date} ${job.clSlot.time}\nPay now with 🛒 on the cart message.`
          : `🟡 <b>+${got} → ${job.have}/${job.qty} held</b> — ${job.date} ${job.clSlot.time}\nStill stacking the other ${job.qty - job.have}.`);
        if (done) sendSplitCheckout(job);
      } else if (GAP_MS) {
        await sleep(GAP_MS);
      }
    } catch (e) {
      job.topLast = `error: ${noteError(e)}`;
      armed = 0;
      await sleep(1500);
    }
  }
  // Leave the cart clean for the checkout, unless the session is already being replaced.
  if (job.client === client && job.state === 'held' && (armed || job.pending)) {
    await withCart(job, () => cleanCart(job)).catch(() => {});
  }
}

// ── Keeping a hold ─────────────────────────────────────
// The site drops a hold 15 minutes after it was made and nothing extends it (re-sending
// the request does not). The only way to keep the seats is to free them and catch them
// again with a new session, so every re-hold is a short window where someone else can win.
function scheduleKeepAlive(job, ms) {
  clearTimeout(job.timer);
  job.dueAt = Date.now() + ms;
  job.timer = setTimeout(() => keepAlive(job), ms);
}

async function keepAlive(job) {
  if (job.state !== 'held' || job.busy || job.paying || S.stopping) return;
  if (job.lastProxyAt && Date.now() - job.lastProxyAt < CHECKOUT_ACTIVE_MS && holdLeft(job) > 90e3) {
    log(`⏸️ ${jobName(job)} is in checkout — re-hold postponed 30s`);
    scheduleKeepAlive(job, 30e3);
    return;
  }
  job.busy = true;
  let gated = false;
  try {
    // Let the stacking loop finish its step before the cart is touched.
    await job.topping;
    await job.chain;
    await reholdTurn(job);
    gated = true;
    if (job.state !== 'held' || job.paying || S.stopping) return;
    // Every re-hold may free the seats, so the slot id is checked first (see
    // refreshSlotIds). Not in the last 2 minutes: then the re-hold must not wait. A failed
    // check changes nothing: the re-hold goes on as before.
    if (holdLeft(job) > 120e3) {
      const ids = await refreshSlotIds(job);
      if (job.state !== 'held' || job.paying || S.stopping) return;
      if (ids === 'gone') {
        // Freeing the seats into a time the site no longer offers would lose them. The
        // minute cart reads keep this cart alive meanwhile.
        log(`⚠️ ${jobName(job)}: the site no longer lists this time — re-hold skipped (nothing released), checking again in 2 min`);
        if (!job.goneWarned) {
          job.goneWarned = true;
          tgNotifyJob(job, `⚠️ <b>${esc(jobName(job))}</b>: the site no longer lists this time. The cart is still held; re-holds and splits are paused while the time is missing.`);
        }
        scheduleKeepAlive(job, 120e3);
        return;
      }
    }
    // Re-holds in one session get slower each round (15s grows to 90s within about ten
    // rounds, measured), so the cart moves to a fresh session before that matters.
    // (Not while the site is failing: the move frees the seats for a hand-over. The quick
    // re-hold below frees nothing until the site has answered.)
    const siteFailing = ['down', 'slow'].includes(health.siteState());
    if (job.renewals >= MAX_QUICK_RENEWALS && !siteFailing) {
      log(`🔁 ${jobName(job)}: ${job.renewals} quick re-holds on this session — moving to a fresh one`);
      await swapToFreshSessions(job);
      return;
    }
    job.rushUntil = Date.now() + 20e3;
    const res = await renewInPlace(job, { inPlace: !teamReady(job) });
    job.rushUntil = 0;
    if (res.kept) {
      // LAYER 1 / PILLAR 1: the hold is intact and the read inside renewInPlace refreshed the
      // site's 15-min lease — nothing was released or booked. No slowing session to swap, no
      // team to build; just reschedule the next check. This is the steady state now: held
      // carts ride on the minute reads, with zero release exposure.
      job.quickRetries = 0;
      // The read just re-secured the hold, so record when, for planRehold. A dedicated field
      // (not heldAt, whose "last BOOKED" meaning the split-proof check depends on) keeps the
      // next safety keepalive ~KEEPALIVE_MS out instead of letting an aged heldAt drive it to
      // the 5s floor — a busy-loop now that Pillar 1 stops the heldAt-advancing leapfrog.
      job.keptAt = Date.now();
      if (!job.cart?.checked) recheckCart(job);
      saveState();
      scheduleKeepAlive(job, planRehold(job));
      editJobMsgs(job, heldText(job), heldKb(job));
      log(`♻️ ${jobName(job)} kept alive by read (intact, nothing released) in ${res.ms}ms (${res.steps})`);
      return;
    }
    if (res.noSpare) {
      await swapToFreshSessions(job);
      return;
    }
    if (res.how) {
      scheduleTeam(job);
      job.renewals++;
      job.quickRetries = 0;
      if (!job.cart?.checked) recheckCart(job);
      log(`♻️ Re-held ${job.have} of ${jobName(job)} ${res.how} in ${res.ms}ms (${res.steps}) — ${job.codes.join(', ')}`);
      saveState();
      scheduleKeepAlive(job, planRehold(job));
      editJobMsgs(job, heldText(job, `♻️ Re-held ${res.how}, timer reset`), heldKb(job));
      return;
    }
    if (!res.freed) {
      // Nothing was released: the old hold is intact. Trying the quick way again is far
      // safer than the fresh-session swap, which frees every seat and must win them back.
      const left = holdLeft(job);
      const why = errText(res.error);
      // The site itself failing: keep the seats where they are and keep asking, up to the
      // last safe moment, instead of freeing them while the site cannot book them again.
      const outage = health.isOutageError(why);
      const tries = outage ? Infinity : QUICK_RETRIES;
      const floor = outage ? (teamReady(job) ? OUTAGE_FLOOR_TEAM_MS : OUTAGE_FLOOR_MS) : 75e3;
      if ((job.quickRetries || 0) < tries && left > floor && !/more than one batch/.test(why)) {
        job.quickRetries = (job.quickRetries || 0) + 1;
        log(`⚠️ ${jobName(job)}: quick re-hold not possible (${why}) — nothing was released, trying again in 5s` +
          `${outage ? ` (site failing, ${Math.round(left / 1000)}s left on the hold)` : ''}`);
        scheduleKeepAlive(job, 5000);
        return;
      }
      log(`⚠️ ${jobName(job)}: quick re-hold not possible (${why}) — using fresh sessions`);
      await swapToFreshSessions(job);
      return;
    }
    // The old seats were released and could not be booked again in this session.
    log(`⚠️ ${jobName(job)}: quick re-hold failed after the release (${errText(res.error)})`);
    lostHold(job, 'the seats could not be re-booked during the re-hold');
  } catch (e) {
    // Whatever went wrong, a held cart must never be left without its next re-hold.
    log(`⚠️ ${jobName(job)}: re-hold crashed (${errText(e)}) — trying again in 20s`);
    if (job.state === 'held') scheduleKeepAlive(job, 20e3);
  } finally {
    if (gated) reholdDone();
    job.rushUntil = 0;
    job.busy = false;
    if (job.state === 'held') startTopUp(job);
  }
}

// When the next re-hold should start: on time, or moved up to 3 minutes earlier so it
// starts at least REHOLD_SPACING_MS away from every other planned re-hold.
function planRehold(job) {
  // Baseline is the last time the hold was confirmed — booked (heldAt) OR re-secured by a
  // keepalive read (keptAt) — so an intact cart carried by reads schedules its next safety
  // keepalive ~KEEPALIVE_MS out, never the past-due 5s floor. cartReadAt is deliberately NOT
  // used here: the minute reads would otherwise push the keepalive out forever.
  const due = Math.max(job.heldAt || 0, job.keptAt || 0) + KEEPALIVE_MS;
  const taken = heldJobs().filter((j) => j !== job && !j.paying && j.dueAt).map((j) => j.dueAt);
  const clash = (t) => taken.some((x) => Math.abs(x - t) < REHOLD_SPACING_MS);
  let t = due;
  while (clash(t) && t > due - 180e3) t -= 5e3;
  if (clash(t)) t = due;
  return Math.max(5000, t - Date.now());
}

const reholdGate = { running: 0, waiting: [] };
function reholdTurn(job) {
  if (reholdGate.running < MAX_REHOLDS) { reholdGate.running++; return Promise.resolve(); }
  return new Promise((r) => reholdGate.waiting.push({ job, r }));
}
// The hold closest to expiring goes next.
function reholdDone() {
  reholdGate.waiting.sort((a, b) => holdLeft(a.job) - holdLeft(b.job));
  const next = reholdGate.waiting.shift();
  if (next) next.r(); else reholdGate.running--;
}

// Renews the hold inside the cart's own session, with no new sessions.
// 1. Leapfrog: announce the same number of people again and book that second batch
//    while the old one is still held, then release the old one. The seats are never
//    free. Needs as many spare seats on the slot as the cart holds.
// 2. In place: if there are no spare seats, release the old reservations and book the
//    waiting batch at once (the seats are free for well under a second).
// Returns { how, ms } on success, or { error, freed } where freed tells whether the old
// reservations were already released when it failed.
async function renewInPlace(job, { inPlace = true } = {}) {
  return withCart(job, async () => {
    const sess = { client: job.client, csrf: job.csrf, card: cardOf(job) };
    const n = job.have;
    const old = [...job.codes];
    const fresh = (info) => info.codes.filter((c) => !old.includes(c));
    const started = Date.now();
    let freed = false;
    let made = []; // codes the in-place path was handed by replies
    // Step timings for the log: where a slow re-hold spends its time.
    const marks = [];
    let last = started;
    const mark = (name) => { marks.push(`${name} ${Date.now() - last}ms`); last = Date.now(); };
    const steps = () => marks.join(', ');
    try {
      // Nothing is released before the spare-seat check, so these reads may give up early.
      let before = await cleanCart(job, { timeout: CHECK_TIMEOUT_MS });
      // Codes the bot did not book (a late reply, a half-finished earlier attempt) would
      // be mistaken for the new batch and wreck the re-hold, so they go first.
      const unknown = before ? before.codes.filter((c) => !old.includes(c)) : [];
      if (unknown.length) {
        log(`   ${jobName(job)}: the cart holds codes the bot did not book (${unknown.join(', ')}) — releasing them first`);
        await deleteCodes(sess, unknown);
        before = await cleanCart(job, { timeout: CHECK_TIMEOUT_MS });
      }
      mark('check');
      if (!before || before.people !== n || !old.every((c) => before.codes.includes(c))
        || before.codes.some((c) => !old.includes(c))) {
        throw new Error(`the cart is not as expected (${before?.people} people, ${before?.codes.length} codes)`);
      }
      // PILLAR 1 (Read-Lock) — never release an intact cart. We reach here only with a cart
      // that passed the all-codes-present check above, and the cleanCart read that confirmed
      // it just refreshed the site's 15-min lease (measured: reads alone hold a seat with no
      // upper limit). The old behaviour booked a second batch on spare seats and released the
      // first (leapfrog), or handed the cart to fresh sessions (swap) after N rounds — both
      // FREE seats for nothing, since the read already renewed the hold, and a release is the
      // only way a seat we hold can be taken. So an intact cart is ALWAYS kept exactly where
      // it is and carried by the reads. Booking is reserved for ADDING missing seats
      // (stacking), never for keeping ones we already hold. If reads later stop landing, the
      // cart reads back short/empty and the decay path (lostHold / fresh-session swap, with a
      // team already in flight) rebuilds it then. The leapfrog/spare code below is now
      // unreachable from the keepalive path and kept only for reference.
      return { kept: true, ms: Date.now() - started, steps: steps() };
      // One question to the site says whether the slot has n spare seats. Without them
      // the leapfrog cannot work, and trying it anyway costs five requests.
      // The site failing is a reason to stop here, with nothing released yet, rather than
      // to assume there are no spare seats and go on to free the cart.
      const spare = await Promise.race([
        withScout(cardOf(job).key, (c, csrf) => getSlots(c, csrf, cardOf(job).res, job.date, n))
          .then((slots) => slots.some((x) => x.time === job.clSlot.time)),
        sleep(CHECK_TIMEOUT_MS).then(() => { throw new Error('the spare-seat check timed out'); }),
      ]).catch((e) => {
        if (health.isOutageError(e)) throw e;
        return false;
      });
      mark('spare?');
      // LAYER 1 — the fix for self-inflicted loss. We only reach here with an INTACT cart
      // (it passed the all-codes-present check above), and the read that confirmed it just
      // refreshed the site's 15-min hold lease — proven: a cart held 20 min on minute reads
      // alone, zero re-holds (and it is why the minute reads keep every hold alive between
      // re-holds). With NO spare seats, the only way to "re-hold" is to free the seats first:
      // release-and-rebook in place (a bare gap) or hand them to a team (also a release, and
      // its rebook shots are rate-capped, so under a burst the gap stretches too). Both free
      // the seats for nothing — the read already renewed the hold. So with no spare, keep the
      // seats exactly where they are and let the minute reads carry them. `kept` (not `how`)
      // so the caller does not count this as a booking re-hold (no session swap, no team).
      // If reads later stop landing, the cart reads back empty/short and the normal decay
      // path (lostHold / fresh-session swap) rebuilds it then — with a team in flight.
      if (!spare) return { kept: true, ms: Date.now() - started, steps: steps() };
      let bookedAt = Date.now();
      let info = before;
      if (spare) {
        await setPax(sess, n);
        job.pending = n;
        bookedAt = Date.now();
        await addToCart(sess, job.date, cardOf(job).res, job.clSlot, n).catch(() => null);
        info = await cartInfo(sess);
        mark('leapfrog shot');
      }
      let how = 'with no gap';
      if (!fresh(info).length) {
        // No spare seats. A pending line must go first: with two unbooked lines the
        // site hands out a code but empties the cart, and the seat is locked for nobody.
        if (job.pending) {
          const clean = await cleanCart(job);
          if (clean.people !== n || fresh(clean).length || !old.every((c) => clean.codes.includes(c))) {
            throw new Error('the pending line could not be removed cleanly');
          }
          mark('undo');
        }
        // Releasing a cart built from several batches leaves several unbooked lines,
        // the same trap, so that case is left to the fresh-session method.
        if (job.batches !== 1) throw new Error('no spare seats, and the cart has more than one batch');
        how = 'in place';
        freed = true;
        const releasedFrom = Date.now();
        await deleteCodes(sess, old);
        mark('release');
        // From here until both halves are booked again the cart page must NOT be read:
        // reading it while the cart has no finished ticket wipes the cart, and whatever
        // is booked afterwards gets a code but belongs to no cart. Only replies are used.
        const cms = otherCms(job);
        for (let i = 0; i < 12 && !made.length; i++) {
          bookedAt = Date.now();
          const r = await addToCart(sess, job.date, cardOf(job).res, job.clSlot, n, { bypass: true }).catch(() => null);
          made = (r?.codes || []).filter((c) => !old.includes(c));
          if (!made.length) await sleep(300);
        }
        if (!made.length) throw new Error('the seats were taken by someone else');
        // Upper bound on how long the seats were free: from sending the release to the
        // reply that confirmed the new booking.
        marks.push(`seats free at most ${Date.now() - releasedFrom}ms`);
        last = Date.now();
        let cmSlot = null;
        for (const cm of cms) {
          const r = await addToCart(sess, cmDateOf(job, cm), 'CM', cm, n, { bypass: true }).catch(() => null);
          const more = (r?.codes || []).filter((c) => !old.includes(c) && !made.includes(c));
          if (more.length) { made = [...made, ...more]; cmSlot = cm; break; }
        }
        if (!cmSlot) throw new Error('Carcere could not be re-booked');
        mark('carcere');
        const s = await settleCart(job, made);
        mark('verify');
        if (s.gone) throw new Error(`the new seats are not in the cart (${s.why})`);
        Object.assign(job, { codes: made, cmSlot, heldAt: bookedAt, pending: 0, batches: 1, cart: s.cart });
        return { how: s.cart.checked ? how : `${how}, cart check pending (${s.why})`, ms: Date.now() - started, steps: steps() };
      }
      const clNew = fresh(info);
      let cmSlot = null;
      const cms = otherCms(job);
      for (const cm of cms) {
        await addToCart(sess, cmDateOf(job, cm), 'CM', cm, n).catch(() => null);
        info = await cartInfo(sess);
        if (fresh(info).length > clNew.length) { cmSlot = cm; break; }
      }
      if (!cmSlot) throw new Error('no Carcere time could be booked for the new batch');
      const keep = fresh(info);
      mark('carcere');
      await deleteCodes(sess, old);
      freed = true;
      mark('release old');
      const s = await settleCart(job, keep);
      mark('verify');
      if (s.gone) {
        made = keep;
        throw new Error(`the new seats are not in the cart (${s.why})`);
      }
      Object.assign(job, { codes: keep, cmSlot, heldAt: bookedAt, pending: 0, batches: 1, cart: s.cart });
      return { how: s.cart.checked ? how : `${how}, cart check pending (${s.why})`, ms: Date.now() - started, steps: steps() };
    } catch (error) {
      log(`   re-hold steps before the failure: ${steps() || 'none'}`);
      // Leave nothing behind in this session that the bot does not know about: first
      // what the replies reported, then anything else the cart page still lists. After a
      // release this runs only once settleCart has proven the new seats are not in the
      // cart, so freeing them lets the hunt catch them again.
      if (made.length) await deleteCodes(sess, made).catch(() => {});
      try {
        const now = await cartInfo(sess);
        const stray = freed ? now.codes : now.codes.filter((c) => !old.includes(c));
        if (stray.length) await deleteCodes(sess, stray);
        if (!freed) await cleanCart(job);
      } catch {}
      return { error, freed };
    }
  });
}

// Opens the new sessions first (one at a time: parallel opens slow the site), then
// frees the seats and fires the rush at them. While the rush lasts, every other hunt
// holds its fire, so our own requests are not in the way.
async function swapToFreshSessions(job) {
  // Let the stacking loop finish its step, so nothing lands in the old cart afterwards.
  await job.topping;
  await job.chain;
  const usable = () => job.state === 'held' && !job.paying && !S.stopping;
  const left = () => holdLeft(job);
  // The prepared team, fastest first. Only if it is missing or too small are sessions
  // opened now, and that is cut off 45s before the hold expires.
  const warm = job.team.filter((x) => x.qty === job.have);
  job.team.filter((x) => x.qty !== job.have).forEach((x) => x.client.close());
  job.team = [];
  clearTimeout(job.teamTimer);
  log(`🔄 Re-holding ${job.have} of ${jobName(job)}: ${warm.length ? `handing over to ${warm.length} prepared shooters` : `preparing ${RUSH_SHOTS} sessions`}...`);
  for (let i = warm.length; i < (warm.length >= 2 ? 0 : RUSH_SHOTS) && usable() && left() > 45e3; i++) {
    const opening = newSession(job.have, { card: cardOf(job), owner: job.id }).catch((e) => { noteError(e); return null; });
    const sess = await Promise.race([opening, sleep(left() - 45e3).then(() => undefined)]);
    if (sess === undefined) opening.then((late) => late?.client.close());
    else if (sess) warm.push(sess);
    else await sleep(1000);
  }
  if (!usable()) { warm.forEach((s) => s.client.close()); return; }
  const old = { client: job.client, csrf: job.csrf, card: cardOf(job) };
  const oldCodes = job.codes;
  job.client = null;
  job.codes = [];
  job.huntReason = 'swap';
  job.swapAt = Date.now();
  job.swapFulls = 0;
  job.swapHave = job.have;
  // The rush window proper starts when the site confirms the release.
  job.rushUntil = Date.now() + 30e3;
  const freeing = releaseFast(old, oldCodes);
  hunt(job, warm, freeing);
  await freeing;
  if (rushing(job)) job.rushUntil = Date.now() + RUSH_MS;
  old.client.close();
}

// ── Splitting a cart ───────────────────────────────────
// A cart is one booking of all its people per area, and the site cannot shrink it. To pay
// for part of it, the cart is freed and booked again at once by two sets of prepared
// sessions, one with the part to pay and one with the rest: the same hand-over as a
// re-hold, so the seats are free for about a second. The part to pay becomes its own job
// with its own checkout link (sent to the chat that asked); the rest stays in this job.
// Everything that can fail is done before the release; until then the cart is untouched.
const SPLIT_SHOOTERS = 3;
// A split on a day the site no longer lists needs this cart to have been booked fresh
// within this time (see splitJob).
const SPLIT_PROOF_MS = 70 * 60e3;

function splitBlocker(job, n) {
  if (job.state !== 'held') return 'the cart is not held right now';
  if (job.paying) return 'a payment has started on this cart';
  if (job.busy) return 'a re-hold is running on this cart';
  if (job.have < job.qty) return 'the cart is still being filled';
  if (job.lastProxyAt && Date.now() - job.lastProxyAt < CHECKOUT_ACTIVE_MS) return 'the cart is open at checkout';
  if (!(n >= 1 && n < job.have)) return `pick between 1 and ${job.have - 1}`;
  return '';
}

async function splitJob(job, n, chatId) {
  const no = splitBlocker(job, n);
  if (no) return { error: no };
  job.busy = true;
  job.splitting = true;
  let gated = false;
  let released = false;
  const opened = [];
  try {
    await job.topping;
    await job.chain;
    await reholdTurn(job);
    gated = true;
    const late = S.stopping ? 'the bot is shutting down' : splitBlocker({ ...job, busy: false }, n);
    if (late) return { error: late };
    // A split frees every seat, so it goes ahead only on the site's current slot id.
    const ids = await refreshSlotIds(job);
    if (ids === 'gone') return { error: 'the site no longer lists this time' };
    if (ids === 'unknown') return { error: 'could not check the time slot on the site, try again in a minute' };
    if (ids === 'unlisted') {
      // Nothing to check the id against. What proves this time still books is that this
      // cart's own seats were booked fresh on it (catch or re-hold) a short while ago: the
      // hourly re-hold frees and books them the same way a split does.
      const age = Date.now() - (job.heldAt || 0);
      if (!(age < SPLIT_PROOF_MS)) {
        return { error: 'the site hides this day\'s times now (about 3 days before), and this cart has not been booked again recently — try again right after its next re-hold' };
      }
      log(`   ${jobName(job)}: the site lists no time this day — split allowed, this cart was booked fresh on it ${Math.round(age / 60e3)} min ago`);
    }
    const rest = job.have - n;
    const open = (qty) => newSession(qty, { direct: REHOLD_DIRECT, card: cardOf(job), owner: job.id })
      .then((s) => { opened.push(s); return s; })
      .catch((e) => { noteError(e); return null; });
    const team = (qty) => Promise.all(Array.from({ length: SPLIT_SHOOTERS }, () => open(qty))).then((xs) => xs.filter(Boolean));
    const [forPay, forRest] = await Promise.all([team(n), team(rest)]);
    const again = S.stopping ? 'the bot is shutting down' : splitBlocker({ ...job, busy: false }, n);
    if (again || forPay.length < 2 || forRest.length < 2) {
      return { error: again || 'could not open enough sessions on the site' };
    }

    const part = makeJob({ date: job.date, clSlot: job.clSlot, cmSlots: job.cmSlots, qty: n, card: job.card, space: job.space });
    // New rule: the part keeps the cart's Carcere time (secure tries it first).
    if (isNr(job)) part.cmPref = job.cmSlot;
    part.id = S.nextId++;
    part.splitChat = chatId;
    // Split in a checkout group: both parts stay in it. From Omnia Ops the part starts unregistered.
    part.coGroup = S.coChats.has(chatId) ? chatId : null;
    S.jobs.push(part);
    dropTeam(job);
    clearTimeout(job.timer);
    const old = { client: job.client, csrf: job.csrf, card: cardOf(job) };
    const oldCodes = job.codes;
    const now = Date.now();
    for (const [j, q] of [[job, rest], [part, n]]) {
      Object.assign(j, {
        client: null, codes: [], have: q, qty: q, huntReason: 'swap',
        swapAt: now, swapFulls: 0, swapHave: q, rushUntil: now + 30e3,
      });
    }
    job.splitNote = `✂️ ${tickets(n)} moved to their own cart for checkout`;
    opened.length = 0; // from here the sessions belong to the hunts
    log(`✂️ Splitting ${job.date} ${job.clSlot.time}: ${n + rest} → ${n} to pay (job ${part.id}) + ${rest} kept (job ${job.id})`);
    released = true;
    const freeing = releaseFast(old, oldCodes);
    hunt(job, forRest, freeing);
    hunt(part, forPay, freeing);
    await freeing;
    for (const j of [job, part]) if (rushing(j)) j.rushUntil = Date.now() + RUSH_MS;
    old.client.close();
    return { part };
  } catch (e) {
    log(`⚠️ split of ${jobName(job)}: ${errText(e)}${released ? ' (after the release: the hunts carry on)' : ' — nothing was released'}`);
    return { error: errText(e), released };
  } finally {
    for (const s of opened) s.client.close();
    if (gated) reholdDone();
    job.busy = false;
    job.splitting = false;
  }
}

// The split-off part gets its own cart message, and its checkout link goes to the chat
// that asked for it as soon as all its tickets are held.
async function postHeldMsgs(job, note) {
  job.msgs = [];
  if (!job.quiet) for (const chat of audience(job)) {
    const r = await tgSure('sendMessage', { chat_id: chat, parse_mode: 'HTML', text: heldText(job, note), reply_markup: heldKb(job) });
    if (r?.result?.message_id) job.msgs.push({ chatId: chat, msgId: r.result.message_id });
  }
  saveState();
}

function sendSplitCheckout(job) {
  if (!job.splitChat || job.state !== 'held' || job.have < job.qty) return;
  const chat = job.splitChat;
  job.splitChat = null;
  jobAction('co', job, chat, 0, true).catch((e) => log(`⚠️ split checkout message: ${errText(e)}`));
}

function lostHold(job, why) {
  if (job.state !== 'held') return;
  log(`⚠️ Lost ${jobName(job)} (${why}) — hammering again`);
  if (job.client) job.client.close();
  job.client = null;
  job.codes = [];
  job.have = 0;
  job.pending = 0;
  job.huntReason = 'lost';
  tgNotifyJob(job, `⚠️ <b>Lost ${jobName(job)}</b>\n${esc(why)}\n🎯 Hammering the slot again...`);
  hunt(job);
}

// Only a 302 (empty cart) proves a hold is gone; network errors are not evidence.
// Reads one held cart and reacts exactly as the old sequential loop did (the body is
// unchanged; `continue` became `return`). Safe to run several at once: each cart has its
// own session and only ever touches its own job; JS stays single-threaded, so the shared
// bits (salesOut push, job fields) never race, they only interleave at await points.
async function checkOneHeldJob(job) {
  // A cart closed during its payment is left to watchPayment.
  if (job.busy || job.payClosedAt) return;
  const client = job.client;
  if (!client) return;
  let r;
  // A short limit keeps the read quick even when the site is slow.
  // PILLAR 3 (Read-Lock) — read through the cart's own (proxied) session FIRST, so read
  // traffic stays spread across the per-session proxy IPs and never concentrates on the
  // server's one IP (which the site's anti-bot could throttle). If that route fails — the
  // proxy/Evomi balance draining is the case that used to strand carts — fall back to a
  // DIRECT read from the server's own IP: the cart session is tied to its cookies, not its
  // IP (measured 2026-10-16), so the hold stays alive even with the proxy completely down.
  try {
    r = await client.http('GET', CHECKOUT_URL, { timeout: CHECK_TIMEOUT_MS });
  } catch (e1) {
    try {
      r = await client.http('GET', CHECKOUT_URL, { timeout: CHECK_TIMEOUT_MS, direct: true });
    } catch (e2) {
      cartTrouble(job, client, `the cart page could not be read (${errText(e2)})`);
      return;
    }
  }
  noteCartRead(client, r);
  if (job.state !== 'held' || job.client !== client || job.busy) return;
  if (!cartIsEmpty(r)) {
    const real = r.status === 200 && r.text.includes('/vouchers/pay');
    const missing = real ? job.codes.filter((c) => !r.text.includes(c)) : [];
    if (!real) cartTrouble(job, client, `the cart page answered HTTP ${r.status}`);
    else if (missing.length) cartTrouble(job, client, `the cart page no longer lists ${missing.join(', ')}`);
    else job.cartTrouble = 0;
    return;
  }
  if (job.paying) {
    if (await paidBySite(client)) { await announcePurchase(job); return; }
    // The confirmation can show up after the cart closes: watchPayment keeps looking.
    job.payClosedAt = Date.now();
    log(`🧾 Cart closed during the payment of ${jobName(job)} — waiting up to ${fmtDur(PAY_CONFIRM_MS)} for the site's confirmation`);
  } else {
    lostHold(job, 'the site emptied the cart');
  }
}

// One keepalive sweep over every held cart, reading up to KEEPALIVE_CONC of them at once
// so even a few hundred carts are all refreshed well inside their 15-min TTL. The snapshot
// is taken once; a cart that finishes or is lost mid-sweep is re-checked by its own body.
async function checkHeldJobs() {
  const jobs = heldJobs();
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      await checkOneHeldJob(job).catch((e) => log(`⚠️ Cart check ${jobName(job)}: ${errText(e)}`));
    }
  };
  await Promise.all(Array.from({ length: Math.min(KEEPALIVE_CONC, jobs.length) || 1 }, worker));
}

// The minute check could not confirm a held cart. While the site itself is failing that
// is expected: the hold lasts 15 min from the last good read. Otherwise three checks in a
// row (about 3 min, so one passing hiccup is not enough) bring in the re-hold at once,
// which books the seats again.
function cartTrouble(job, client, why) {
  if (job.state !== 'held' || job.client !== client || job.busy || job.paying) return;
  if (['down', 'slow'].includes(health.siteState())) return;
  job.cartTrouble = (job.cartTrouble || 0) + 1;
  if (job.cartTrouble < 3) return;
  job.cartTrouble = 0;
  log(`🛟 ${jobName(job)}: ${why}, 3 checks in a row — re-holding now (${ttlStr(job)} left on the site's timer)`);
  scheduleKeepAlive(job, 1000);
}

// `keep` leaves the reservations alone (they belong to an order now).
async function stopJob(job, { keep = false, head } = {}) {
  if (job.state === 'done') return;
  // A cart closed during its payment has become an order: never send a release for it.
  if (job.payClosedAt && !keep) {
    keep = true;
    head = head || '🧾 <b>Cart closed after payment</b> — job finished, check the voucher email';
  }
  const wasHeld = job.state === 'held';
  job.state = 'done';
  job.gen++;
  clearTimeout(job.timer);
  clearTimeout(job.catchupTimer);
  dropTeam(job);
  S.jobs = S.jobs.filter((j) => j !== job);
  saveState();
  await job.topping;
  await job.chain;
  if (wasHeld && !keep) await deleteCodes({ client: job.client, csrf: job.csrf, card: cardOf(job) }, job.codes);
  if (job.client) job.client.close();
  const title = head || (wasHeld ? '❌ <b>Released</b>' : '⏹ <b>Hunt stopped</b>');
  log(`${title.replace(/<[^>]+>/g, '').split('\n')[0]} — ${jobName(job)}`);
  editJobMsgs(job, `${title}\n📅 ${job.date}\n🏛️ ${job.clSlot.time} · ${tickets(wasHeld ? job.have : job.qty)}`);
}

// Once the pay form has been accepted the cart must not be touched, so re-holding stays
// off until the user says how it went. (job.paying is set when the form is submitted.)
function resumeReholds(job) {
  if (job.state !== 'held' || !job.paying || job.payClosedAt) return;
  job.paying = 0;
  job.payWarned = false;
  scheduleKeepAlive(job, planRehold(job));
  saveState();
  startTopUp(job);
}

// PILLAR 4 — the pure, time-only decision for a paying cart. No reads, no side effects, so
// it is exhaustively unit-testable and it fires even when reads are throwing (the ghost
// case). `left` is the hold's own holdLeft; `payAge` is how long the payment has been
// pending. Returns one of: 'ok' (leave it), 'warn' (tell the group time is short),
// 'resecure' (abandon the pause and re-hold before the seats lapse).
function payVerdict({ left, payAge }) {
  if (left <= PAY_SAFETY_MS || payAge >= PAY_MAX_MS) return 'resecure';
  if (left <= PAY_WARN_MS) return 'warn';
  return 'ok';
}

// Tell the checkout group the pay window is closing, once.
function warnPaySoon(job) {
  if (job.payWarned) return;
  job.payWarned = true;
  const left = Math.max(0, holdLeft(job));
  tgNotifyJobForce(job, `⏳ <b>Finish the payment soon</b> — ${job.date} ${job.clSlot.time} · ${tickets(job.have)}\n` +
    `About ${fmtDur(left)} left before the bot re-secures these seats to keep them. If you are mid-payment, complete it now.`);
}

// The seats are about to lapse with the payment unconfirmed. Keeping them beats a stalled
// checkout: abandon the pause and re-hold at once. A last confirmation check first, in case
// the payment just landed; then clear `paying`, which lets the normal re-hold/read path (and,
// if the seats are already gone, the decay path) take over. Never leaves a silent ghost.
async function resecurePayingCart(job) {
  if (job.resecuring || job.state !== 'held' || !job.paying || job.busy || job.payClosedAt) return;
  job.resecuring = true;
  try {
    if (await paidBySite(job.client).catch(() => false)) { await announcePurchase(job); return; }
    const waited = fmtDur(Date.now() - job.paying);
    log(`🛟 ${jobName(job)}: payment unconfirmed after ${waited} and the hold is about to lapse — re-securing the seats (pause abandoned)`);
    job.paying = 0;
    job.payWarned = false;
    tgNotifyJobForce(job, `🛟 <b>Seats re-secured</b> — ${job.date} ${job.clSlot.time} · ${tickets(job.have)}\n` +
      `The payment did not confirm in time, so the bot re-secured the seats rather than let them lapse. ` +
      `The checkout link is live again — please start the payment again. If you had already paid, the voucher still arrives by email; do not pay twice.`);
    scheduleKeepAlive(job, 1000);
    startTopUp(job);
    saveState();
    editJobMsgs(job, heldText(job), heldKb(job));
  } finally {
    job.resecuring = false;
  }
}

function announcePayStarted(job) {
  if (job.state !== 'held') return;
  saveState();
  const left = fmtDur(Math.max(0, holdLeft(job)));
  log(`💳 Payment started for ${jobName(job)} — re-holding paused`);
  tgNotifyJobForce(job,
    `💳 <b>Payment started</b> — ${jobName(job)}\nRe-holding is paused so the cart is not touched.\n` +
    `⏱ The hold has about ${left} left: finish the payment before then.`,
    payKb(job),
  );
  watchPayment(job);
}

// Nexi sends the browser back to the real site, never through the checkout link, but the
// thank-you page belongs to the session and the bot holds its cookies. Measured on an
// unpaid order: the page redirects to the checkout and leaves the cart alone.
async function paidBySite(client) {
  return (await thankYouPage(client)).paid;
}

// The thank-you page as the cart's session sees it, with a short note on the reply for
// the log.
async function thankYouPage(client) {
  try {
    const r = await client.http('GET', THANKYOU_URL);
    const paid = r.status === 200 && /data-action=["']thankyoupage["']/.test(r.text);
    if (paid) return { paid, note: 'confirmation shown' };
    if (r.status !== 200) return { paid, note: `HTTP ${r.status}${r.location ? ` → ${r.location.replace(BASE, '')}` : ''}` };
    return { paid, note: /Unauthorized Request Blocked/.test(r.text) ? 'blocked by the site firewall' : 'HTTP 200 without the confirmation' };
  } catch (e) {
    return { paid: false, note: `request failed (${errText(e)})` };
  }
}

async function announcePurchase(job) {
  if (job.state !== 'held') return;
  log(`🎉 Payment confirmed by the site for ${jobName(job)}`);
  try { recordSale(job); } catch (e) { log(`⚠️ Sales sheet: could not queue the sale (${errText(e)})`); }
  tgNotifyJobForce(job, `🎉 <b>Payment successful</b> — ${job.date} ${job.clSlot.time} · ${tickets(job.have)}\nThe site shows its order confirmation. The voucher goes to the email given at checkout.`);
  await stopJob(job, { keep: true, head: '🎉 <b>Purchased</b> — the site confirmed the payment' });
}

// ── Sales sheet ────────────────────────────────────────
// Each sale the site confirmed becomes a row in a Google Sheet, through an Apps Script web
// app (sheets/sales.gs). The row waits in state.json until the sheet has it, so a slow or
// broken Google never holds up a cart and a restart skips no sale; the sheet drops repeats
// by key. Off while SALES_SHEET_URL is unset.
const SALES_URL = process.env.SALES_SHEET_URL || '';
const SALES_KEY = process.env.SALES_SHEET_KEY || '';
const SALES_WARN_MS = 30 * 60e3;
const salesOut = []; // rows the sheet has not confirmed yet
const salesFail = { since: 0, warned: false };
let salesBusy = false;

const localStamp = (d = new Date()) => d.toLocaleString('sv-SE', { timeZone: 'Europe/Rome' });

function recordSale(job) {
  if (!SALES_URL) return;
  const key = `${job.id}:${[...job.codes].sort().join(',')}`;
  if (salesOut.some((r) => r.key === key)) return;
  salesOut.push({
    key, loggedAt: localStamp(), date: job.date, time: job.clSlot.time, tickets: job.have,
    type: `${cardOf(job).label}${isNr(job) ? ` · new rule, Carcere ${nrCmLabel(job)}` : ''}`, total: job.cart?.total ?? '', group: job.coGroup ? coTitle(job.coGroup) : '',
    codes: job.codes.join(', '), job: job.id,
  });
  saveState();
  flushSales().catch(() => {});
}

async function flushSales() {
  if (salesBusy || !SALES_URL || !salesOut.length) return;
  salesBusy = true;
  try {
    while (salesOut.length) {
      const row = salesOut[0];
      // Apps Script answers a POST with a redirect to its result; fetch follows it.
      const r = await fetch(SALES_URL, {
        method: 'POST', headers: { 'Content-Type': 'text/plain' }, redirect: 'follow',
        body: JSON.stringify({ secret: SALES_KEY, ...row }), signal: AbortSignal.timeout(30e3),
      });
      const text = await r.text();
      let res = null; try { res = JSON.parse(text); } catch {}
      if (!r.ok || !res?.ok) throw new Error(res?.error || `HTTP ${r.status}${res ? '' : ', not the sheet script\'s answer'}`);
      salesOut.shift();
      saveState();
      log(`📊 Sale in the sheet: ${row.tickets}× ${row.date} ${row.time} [${row.type}]${res.dup ? ' (was already there)' : ''}`);
    }
    if (salesFail.since) {
      log('📊 Sales sheet reachable again');
      if (salesFail.warned) tgNotify('✅ <b>Sales sheet reachable again</b> — every waiting sale is in it now.');
      salesFail.since = 0; salesFail.warned = false;
    }
  } catch (e) {
    if (!salesFail.since) {
      salesFail.since = Date.now();
      log(`⚠️ Sales sheet: ${errText(e)} — ${salesOut.length} sale(s) kept, retrying every 3 min`);
    }
    if (!salesFail.warned && Date.now() - salesFail.since >= SALES_WARN_MS) {
      salesFail.warned = true;
      tgNotify(`⚠️ <b>Sales sheet unreachable</b> for 30 min (${esc(errText(e))}).\n${salesOut.length} sale(s) waiting — they are kept and sent once it works again.`);
    }
  } finally {
    salesBusy = false;
  }
}

async function watchPayment(job) {
  const since = job.paying;
  let lastNote = '';
  while (job.state === 'held' && job.paying === since && !S.stopping) {
    await sleep(PAY_POLL_MS);
    if (job.state !== 'held' || job.paying !== since || job.busy) continue;
    const ty = await thankYouPage(job.client);
    if (ty.paid) return announcePurchase(job);
    if (ty.note !== lastNote) log(`   ${jobName(job)}: thank-you page — ${ty.note}`);
    lastNote = ty.note;
    if (job.payClosedAt && Date.now() - job.payClosedAt >= PAY_CONFIRM_MS && job.state === 'held') {
      tgNotifyJobForce(job, `🧾 <b>Cart closed after payment</b> — ${job.date} ${job.clSlot.time} · ${tickets(job.have)}\n` +
        'The site turned the cart into an order, but never showed the bot its confirmation page. ' +
        'Check the voucher email to be sure the payment went through.');
      return stopJob(job, { keep: true, head: '🧾 <b>Cart closed after payment</b> — job finished, check the voucher email' });
    }
  }
}

const payKb = (job) => ({ inline_keyboard: [
  [{ text: '✅ I paid', callback_data: `paid_${job.id}` }],
  [{ text: '▶️ Not paid — resume re-holding', callback_data: `resume_${job.id}` }],
] });

// ── Job messages ───────────────────────────────────────
function fmtDur(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function ttlStr(job) {
  return fmtDur(Math.max(0, holdLeft(job)));
}

function huntText(job) {
  const title = job.huntReason === 'swap' ? '♻️ <b>Re-holding' : '🎯 <b>Hunting';
  const last = job.lastResult === 'full' ? '❌ full' : esc(job.lastResult);
  const captured = job.state === 'securing'
    ? `🎟️ Colosseo ${job.qty}/${job.qty} ✅ · Carcere ⏳ adding...`
    : `🎟️ Captured: 0/${job.qty}`;
  return `${title} ${tickets(job.huntReason === 'swap' ? job.have : job.qty)}</b>\n📅 ${job.date}\n🏛️ ${job.clSlot.time}\n` +
    `${isNr(job) ? `⛓️ Carcere ${job.cmSlot || job.cmPref ? '' : 'from '}${nrCmLabel(job)} (new rule)\n` : ''}\n` +
    `${captured}\n` +
    `🔁 ${job.attempts.toLocaleString('en')} tries · ⏱️ ${fmtDur(Date.now() - job.startedAt)}\n` +
    `Last: ${last}${job.lastMs ? ` (${job.lastMs}ms)` : ''}`;
}

function heldText(job, note) {
  const c = job.cart;
  const full = job.have >= job.qty;
  const cart = !c?.checked ? '⚠️ Cart page could not be read to double-check — open it to confirm\n'
    : c.people === job.have ? `🧾 Cart checked on the site: ${tickets(c.people)}${c.total ? ` · ${c.total} €` : ''}\n`
      : `⚠️ Cart shows ${c.people} people, expected ${job.have}\n`;
  const last = job.topLast === 'full' ? '❌ full' : esc(job.topLast);
  const stacking = full ? ''
    : `🧲 Stacking the other ${job.qty - job.have}: ${job.topTries.toLocaleString('en')} tries · last ${last}\n`;
  return `${full ? `✅ <b>${tickets(job.qty)} secured!</b>` : `🟡 <b>${job.have} of ${job.qty} tickets held</b> — collecting the rest`}\n\n` +
    `📅 ${job.date}\n🏛️ ${job.clSlot.time}\n` +
    `${isNr(job) ? `⛓️ Carcere ${nrCmLabel(job)} (new rule: Carcere on a later day)\n` : ''}` +
    `🎟️ Captured: ${job.have}/${job.qty} in one cart\n${stacking}${cart}` +
    `🔑 ${job.codes.join(', ')}\n` +
    `⏱ Kept alive by the bot reading the cart every minute · safety re-hold every ${Math.round(KEEPALIVE_MS / 60e3)} min\n` +
    `${coGroupLine(job)}` +
    `${note ? `\n${note}` : ''}`;
}

// ── Checkout group of a cart ───────────────────────────
const coGroupOf = (job) => (job.coGroup && S.coChats.has(job.coGroup) ? job.coGroup : null);
const coTitle = (chatId) => S.coTitles[chatId] || `Group ${chatId}`;
const homeName = (job) => (isNr(job) ? 'Omnia New Rule' : 'Omnia Ops');
const coGroupLine = (job) => (coGroupOf(job)
  ? `📌 Registered to <b>${esc(coTitle(job.coGroup))}</b>`
  : `📌 Not registered to a checkout group (${homeName(job)} only)`);

const stopKb = (job) => ({ inline_keyboard: [[{ text: '⏹ Stop hunting', callback_data: `stop_${job.id}` }]] });
const heldKb = (job) => ({ inline_keyboard: [
  [{ text: job.have < job.qty ? `🛒 Checkout (${job.have} now)` : '🛒 Checkout', callback_data: `co_${job.id}` }, { text: '❌ Release', callback_data: `rel_${job.id}` }],
  [{ text: '💳 I paid — stop re-holding', callback_data: `paid_${job.id}` }, { text: '📤 Send to', callback_data: `snd_${job.id}` }],
  ...(job.have < job.qty ? [[{ text: `🏁 Keep ${job.have}, stop hunting & check out`, callback_data: `fin_${job.id}` }]] : []),
] });

// Edits the job's messages in place; without kb the buttons are removed.
// Progress edits pass sure=false so they are simply skipped when Telegram is rate-limiting.
function editJobMsgs(job, text, kb, sure = true) {
  for (const { chatId, msgId } of job.msgs) {
    const body = { chat_id: chatId, message_id: msgId, parse_mode: 'HTML', text, ...(kb ? { reply_markup: kb } : {}) };
    if (sure) tgSure('editMessageText', body);
    else tgSend('editMessageText', body).catch(() => {});
  }
}

// tmux gets a line per hunt every 2s. Telegram edits are slower, and slower still with
// several hunts, to stay under Telegram's per-chat limit.
let tick = 0;
function statusTicker() {
  tick++;
  const hunting = huntingJobs();
  // Telegram edits are throttled hard (the rate-limiter caps bursts anyway): a job's
  // status message refreshes at most every ~this many 2s ticks.
  const every = Math.max(15, 5 * hunting.length);
  for (const job of hunting) {
    const rate = (job.attempts - job.prevAttempts) / 2;
    job.prevAttempts = job.attempts;
    const last = job.lastResult === 'full' ? '❌ full' : job.lastResult;
    log(`🎯 ${jobName(job)} | ${job.attempts.toLocaleString('en')} tries | ${rate.toFixed(1)}/s | last ${last}${job.lastMs ? ` ${job.lastMs}ms` : ''}`);

    if (job.bad >= 30 && !job.badWarned) {
      job.badWarned = true;
      tgNotifyJob(job, `⚠️ <b>${jobName(job)}</b>: the site is not answering normally (${esc(job.lastResult)}).\nStill retrying with new sessions.`);
    }
    if (!job.bad) job.badWarned = false;

    if (job.huntReason === 'swap') {
      // A re-hold normally takes a second or two. The seats only count as taken by
      // someone else once the site has answered "full" several times well after the
      // release; a slow site alone proves nothing.
      if (job.state !== 'hunting' || Date.now() - job.swapAt < 20e3 || job.swapFulls < 8) continue;
      job.huntReason = 'lost';
      // "Full" proves only that the seats are held: by another buyer, or by a booking of
      // ours whose reply was lost while the site was failing. Either hold ends within 15 min.
      log(`⚠️ ${jobName(job)}: the re-hold did not get the seats back (the site says full) — hammering to get them back`);
      tgNotifyJob(job, `⚠️ <b>${jobName(job)}</b>: the re-hold did not get the seats back — the site says the slot is full.\n` +
        `Someone else may hold them, or a booking made while the site was failing. Such a hold ends within 15 min.\n🎯 Hammering to get them back...`);
      // Back to a full hunt: take any number of seats again, up to the whole order.
      if (job.state === 'hunting') { job.have = 0; hunt(job); scheduleCatchup(job, job.swapAt); }
      continue;
    }
    if ((tick + job.id) % every === 0) {
      const text = huntText(job);
      if (text !== job.lastTgText) {
        job.lastTgText = text;
        editJobMsgs(job, text, stopKb(job), false);
      }
    }
  }
  // Carts that are still being filled: same rhythm, on the cart message.
  for (const job of heldJobs().filter((j) => j.topping)) {
    const last = job.topLast === 'full' ? '❌ full' : job.topLast;
    log(`🧲 ${jobName(job)} | ${job.have}/${job.qty} held | ${job.topTries.toLocaleString('en')} tries for the rest | last ${last}`);
    if ((tick + job.id) % every === 0) {
      const text = heldText(job);
      if (text !== job.lastTgText) {
        job.lastTgText = text;
        editJobMsgs(job, text, heldKb(job), false);
      }
    }
  }
}

// Every minute: ends jobs whose time has passed, re-reads slot ids so a hunt never
// hammers a dead id, and checks that held carts still exist.
let maintaining = false;
// The site lists only the Carcere times still ahead for today, but it still books one
// that has started (a 14:00 Carcere was booked at 14:37 for a 15:15 visit, 13 Nov). A
// fresh list therefore only updates ids and adds times: dropping the past ones left the
// afternoon carts of 14 Nov with no Carcere time 60 min before the visit to re-book.
function mergeCm(old, fresh) {
  const byTime = new Map((old || []).map((s) => [s.time, s]));
  for (const s of fresh || []) byTime.set(s.time, s);
  return [...byTime.values()].sort((a, b) => a.time.localeCompare(b.time));
}
// The same for a new-rule job, whose Carcere times span several days: keyed by day + time.
function mergeCmDated(old, fresh) {
  const key = (s) => `${slotDate(s) || ''} ${s.time}`;
  const byKey = new Map((old || []).map((s) => [key(s), s]));
  for (const s of fresh || []) byKey.set(key(s), s);
  return [...byKey.values()].sort((a, b) => key(a).localeCompare(key(b)));
}
// Carcere ids of 14 Nov read from the site on 13 Nov, to give back the times that the
// lists of 14 Nov had already dropped from the carts in memory and in state.json.
const KNOWN_CM = {
  '2026-11-14': [['08:30', 774919], ['09:00', 774922], ['09:30', 774925], ['10:00', 774930], ['10:30', 774931],
    ['11:00', 774937], ['11:30', 774940], ['12:00', 774943], ['12:30', 774946], ['13:00', 774949], ['13:30', 774952],
    ['14:00', 774955], ['14:30', 774958], ['15:00', 774961]].map(([time, n]) => ({ id: `GRP_${n}_IND_2026-11-14_${time}`, time })),
};

// Every Carcere slot the bot has seen, per date (both cards list the same Carcere ids).
// A hunt started on the day itself gets a list without the times already begun, yet
// those are the ones a visit 60+ min later needs, so every Carcere choice also looks
// here. Kept in state.json; fed by every slot list fetched and by scanCm below.
const cmSeen = new Map(); // date -> Map(time -> slot)
function noteCm(date, list) {
  if (!date || !list?.length) return;
  let m = cmSeen.get(date);
  if (!m) cmSeen.set(date, (m = new Map()));
  for (const s of list) if (s && s.id && s.time) m.set(s.time, { id: s.id, time: s.time });
}
const seenCm = (date) => [...(cmSeen.get(date)?.values() || [])];
for (const [date, list] of Object.entries(KNOWN_CM)) noteCm(date, list);

// Today's and tomorrow's Carcere lists, every 30 min: tomorrow's is complete (no time
// has begun), so each day's full list is known before its first visit.
async function scanCm() {
  const [today, tomorrow] = upcomingDays(2);
  for (const d of [...cmSeen.keys()]) if (d < today) cmSeen.delete(d);
  for (const date of [today, tomorrow]) {
    try {
      const cm = await withScout(DEFAULT_CARD, (c, csrf) => getSlots(c, csrf, 'CM', date, 0));
      noteCm(date, cm);
    } catch (e) { log(`⚠️ Carcere list ${date}: ${errText(e)}`); }
  }
}

// The site sometimes replaces a time slot with a new id. A booking on the old id is
// answered like "full" (checked on 2026-11-13), so a split or re-hold that releases the
// seats and books them again on it loses them: 6 tickets of 13 Nov 12:30 that way. Every
// release-first step checks the ids first, with a fresh list (full slots are listed too).
// 'same' | 'changed' (the job now has the new ids) | 'gone' (the site lists the day but
// not this time) | 'unlisted' (no Colosseo time listed that day at all) | 'unknown' (no
// answer, or an answer too odd to act on).
async function refreshSlotIds(job) {
  const card = cardOf(job);
  // A new-rule cart's Carcere is on its own, later day: that day's list is the one to check.
  const cmDay = isNr(job) ? (slotDate(job.cmSlot) || slotDate(job.cmPref) || job.date) : job.date;
  let lists;
  try {
    lists = await Promise.race([
      withScout(card.key, async (c, csrf) => [
        await getSlots(c, csrf, card.res, job.date, 0), await getSlots(c, csrf, 'CM', cmDay, 0)]),
      sleep(CHECK_TIMEOUT_MS).then(() => { throw new Error('timed out'); }),
    ]);
  } catch (e) {
    log(`   ${jobName(job)}: could not check the slot id (${errText(e)})`);
    return 'unknown';
  }
  noteCm(cmDay, lists[1]);
  // The new rule is meant to keep the cart's Carcere time shown on the site for its whole
  // life. If the site hides it anyway, say so once (nothing is changed: re-holds go on).
  if (isNr(job) && job.cmSlot && lists[0]?.length && !lists[1]?.some((s) => s.time === job.cmSlot.time)) {
    if (!job.cmHiddenWarned) {
      job.cmHiddenWarned = true;
      log(`⚠️ ${jobName(job)}: the site no longer shows its Carcere ${nrCmLabel(job)}`);
      tgNotifyJob(job, `⚠️ <b>${esc(jobName(job))}</b>: the site no longer shows this cart's Carcere time (${esc(nrCmLabel(job))}). The cart is still held.`);
    }
  }
  // Since 17 Nov the site lists no Colosseo time at all for days less than about 3 days
  // ahead, though they still book. 'unlisted' only when the Carcere list of the same
  // session is there, so an odd or broken reply is not mistaken for it.
  if (!lists[0]?.length && lists[1]?.length) return 'unlisted';
  return applySlotIds(job, lists[0], lists[1]);
}

// Moves a job to the site's current ids. Only when the job's own id is no longer listed and
// exactly one slot has its time; anything else leaves the job as it is.
function applySlotIds(job, cl, cm) {
  if (!cl?.length) return 'unknown';
  let changed = false;
  if (!cl.some((s) => s.id === job.clSlot.id)) {
    const same = cl.filter((s) => s.time === job.clSlot.time);
    if (!same.length) return 'gone';
    if (same.length > 1) return 'unknown';
    log(`ℹ️ ${jobName(job)}: the site changed the slot id (${job.clSlot.id} → ${same[0].id}) — following it`);
    job.clSlot = same[0];
    changed = true;
  }
  if (cm?.length) {
    if (job.cmSlot && !cm.some((s) => s.id === job.cmSlot.id)) {
      const same = cm.filter((s) => s.time === job.cmSlot.time);
      if (same.length === 1) {
        log(`ℹ️ ${jobName(job)}: the site changed the Carcere ${job.cmSlot.time} id (${job.cmSlot.id} → ${same[0].id}) — following it`);
        job.cmSlot = same[0];
        changed = true;
      }
    }
    job.cmSlots = isNr(job) ? mergeCmDated(job.cmSlots, cm) : mergeCm(job.cmSlots, cm);
  }
  if (changed && job.state === 'held') {
    tgNotifyJob(job, `ℹ️ <b>${esc(jobName(job))}</b>: the site changed this time slot's id. The cart is still held; the bot now uses the new id.`);
    saveState();
  }
  return changed ? 'changed' : 'same';
}

// ── Daily rolling hold ─────────────────────────────────
// Live Omnia-Ops (old-rule) jobs for a card, and the latest date among them.
const opsJobsOf = (cardKey) => liveJobs().filter((j) => j.card === cardKey && !isNr(j));
const latestOpsDate = (cardKey) => opsJobsOf(cardKey).reduce((m, j) => (j.date > m ? j.date : m), '');

// The res-area slot objects to hold on a given day, in order, resolving each spec against
// what the site actually lists (a nested spec picks the first listed of its alternatives).
function rollSlots(cardKey, clSlots) {
  const byTime = new Map((clSlots || []).map((s) => [s.time, s]));
  const out = [];
  const missing = [];
  for (const spec of ROLL_TIMES[cardKey]) {
    const alts = Array.isArray(spec) ? spec : [spec];
    const hit = alts.find((t) => byTime.has(t));
    if (hit) out.push(byTime.get(hit));
    else missing.push(alts.join('/'));
  }
  return { slots: out, missing };
}

// Extend one card's chain by one open day. Appends a human line to `summary`.
async function rollCard(cardKey, summary) {
  const label = CARDS[cardKey].label;
  const latest = latestOpsDate(cardKey);
  if (!latest) { summary.push(`• ${label}: no current holds — nothing to extend`); return; }

  // First open day strictly after the latest held date (skip closed/empty days).
  let target = null; let day = null; const skipped = [];
  for (let i = 1; i <= ROLL_MAX_SKIP; i++) {
    const d = addDays(latest, i);
    if (isPast(d, '23:59')) continue;
    let fetched;
    try { fetched = await fetchSlots(d, false, cardKey); } catch (e) { skipped.push(`${d} (${noteError(e)})`); continue; }
    if (rollSlots(cardKey, fetched.cl).slots.length) { target = d; day = fetched; break; }
    skipped.push(d);
  }
  if (!target) {
    summary.push(`• ${label}: no open day with the wanted times in ${ROLL_MAX_SKIP} days after ${latest}`);
    return;
  }

  const { slots, missing } = rollSlots(cardKey, day.cl);
  const started = []; const existed = []; const failed = [];
  for (const slot of slots) {
    if (opsJobsOf(cardKey).some((j) => j.date === target && j.clSlot.time === slot.time)) { existed.push(slot.time); continue; }
    try {
      await startJob(target, slot, ROLL_QTY, cardKey, { space: null });
      started.push(slot.time);
    } catch (e) {
      failed.push(`${slot.time} (${noteError(e)})`);
    }
  }

  const parts = [];
  if (started.length) parts.push(`held ${ROLL_QTY}× each at ${started.join(', ')}`);
  if (existed.length) parts.push(`already held ${existed.join(', ')}`);
  if (missing.length) parts.push(`not listed: ${missing.join(', ')}`);
  if (failed.length) parts.push(`couldn't start ${failed.join('; ')}`);
  const skipNote = skipped.length ? ` (skipped closed ${skipped.join(', ')})` : '';
  summary.push(`• ${label} → <b>${target}</b>${skipNote}: ${parts.join('; ') || 'nothing to do'}`);
}

// Run the daily roll for every card and post one summary to Omnia Ops.
async function rollOnce(trigger = 'daily') {
  const summary = [];
  for (const cardKey of Object.keys(ROLL_TIMES)) {
    try { await rollCard(cardKey, summary); }
    catch (e) { summary.push(`• ${CARDS[cardKey].label}: ⚠️ ${noteError(e)}`); }
  }
  const text = `📅 <b>Daily roll</b>${trigger === 'manual' ? ' (manual)' : ''}\n${summary.join('\n')}`;
  log(`📅 Daily roll (${trigger}): ${summary.join(' | ').replace(/<[^>]+>/g, '')}`);
  tgNotifyJob({ space: null }, text); // old-rule audience = Omnia Ops + owner
  return summary;
}

// Fires once per Rome day at/after ROLL_HOUR. S.rollLastRun (saved) stops a restart from
// re-running it the same day; if the bot was down at the hour it runs when it comes back.
function rollTick() {
  if (!ROLL_ENABLED || !S.restored || S.stopping) return;
  const now = romeNow();
  const dayStr = now.slice(0, 10);
  if (ROLL_SKIP_UNTIL && dayStr < ROLL_SKIP_UNTIL) return; // paused for a stretch, resumes on its own
  if (Number(now.slice(11, 13)) < ROLL_HOUR) return;
  if (S.rollLastRun === dayStr) return;
  S.rollLastRun = dayStr;
  saveState();
  rollOnce('daily').catch((e) => log(`⚠️ Daily roll: ${errText(e)}`));
}

async function maintain() {
  if (maintaining || S.stopping) return;
  maintaining = true;
  try {
    for (const job of liveJobs()) {
      if (isPast(job.date, job.clSlot.time)) {
        await stopJob(job, { keep: !!job.paying, head: '⌛ <b>Slot time has passed</b> — job ended' });
      }
    }
    for (const key of new Set(huntingJobs().map((j) => `${j.card || DEFAULT_CARD}|${j.date}`))) {
      const [cardKey, date] = [key.slice(0, key.indexOf('|')), key.slice(key.indexOf('|') + 1)];
      let day;
      try { day = await fetchSlots(date, false, cardKey); } catch { continue; }
      for (const job of huntingJobs().filter((j) => j.date === date && (j.card || DEFAULT_CARD) === cardKey)) {
        const cl = day.cl.find((s) => s.time === job.clSlot.time);
        if (cl && cl.id !== job.clSlot.id) {
          log(`ℹ️ ${jobName(job)}: the site changed the slot id — following it`);
          job.clSlot = cl;
        }
        if (!cl && day.cl.length && !job.goneWarned) {
          job.goneWarned = true;
          tgNotifyJob(job, `⚠️ <b>${jobName(job)}</b>: the site no longer lists this time. Still hammering it; stop the hunt if it was removed.`);
        }
        // A new-rule hunt's Carcere is on another day: this day's list is not its own.
        if (day.cm.length && !isNr(job)) job.cmSlots = mergeCm(job.cmSlots, day.cm);
      }
    }
    // New-rule hunts: their Carcere choices again from what the site shows now, every 30 min.
    for (const job of huntingJobs().filter((j) => isNr(j) && Date.now() - (j.cmAt || 0) > 30 * 60e3)) {
      let fresh;
      try { fresh = await nrCmSlots(job.date, job.clSlot.time, job.card || DEFAULT_CARD); } catch { continue; }
      job.cmAt = Date.now();
      if (job.state !== 'hunting' && job.state !== 'securing') continue;
      if (fresh.length) {
        job.cmSlots = fresh;
        job.cmGoneWarned = false;
      } else if (!job.cmGoneWarned) {
        // Kept as they were: with none, every catch would be given back again.
        job.cmGoneWarned = true;
        log(`⚠️ ${jobName(job)}: the site shows no Carcere time ${NR_CM_MIN_H}h+ after it right now — keeping the earlier choices`);
      }
    }
    // Held carts too, so a re-hold, a top-up or a split never books on a dead id. Their
    // slot lists come from the same 10-minute cache; release-first steps check fresh.
    for (const key of new Set(heldJobs().map((j) => `${j.card || DEFAULT_CARD}|${j.date}`))) {
      const [cardKey, date] = [key.slice(0, key.indexOf('|')), key.slice(key.indexOf('|') + 1)];
      let day;
      try { day = await fetchSlots(date, false, cardKey); } catch { continue; }
      for (const job of heldJobs().filter((j) => j.date === date && (j.card || DEFAULT_CARD) === cardKey)) {
        if (applySlotIds(job, day.cl, isNr(job) ? null : day.cm) === 'gone' && !job.goneWarned) {
          job.goneWarned = true;
          log(`⚠️ ${jobName(job)}: the site no longer lists this time`);
          tgNotifyJob(job, `⚠️ <b>${esc(jobName(job))}</b>: the site no longer lists this time. The cart is still held; re-holds and splits are paused while the time is missing.`);
        }
      }
    }
  } finally {
    maintaining = false;
  }
}

// Held carts are kept alive by reading them, so the reads run in their own loop: nothing
// else (slot checks, a slow calendar) can hold them up.
let readingCarts = false;
let readingSince = 0;
// PILLAR 7 (Read-Lock) — the reads ARE the hold, so the sweep must never silently stall. The
// re-entrancy flag skips a new sweep while one is running; if a sweep ever wedged (a promise
// that never settles), the flag would stay true and every cart would stop being read until a
// restart. So a stuck sweep is force-released after a hard ceiling (well under the 15-min
// lease) and the next tick starts a fresh one. checkHeldJobs is itself bounded by per-read
// timeouts, so this only ever trips on a genuine fault.
const SWEEP_MAX_MS = 5 * 60e3;
function keepCartsAlive() {
  if (S.stopping) return;
  if (readingCarts) {
    if (Date.now() - readingSince < SWEEP_MAX_MS) return;
    log(`⚠️ Cart-read sweep has been running ${fmtDur(Date.now() - readingSince)} — forcing a fresh sweep (the reads are the hold)`);
  }
  readingCarts = true;
  readingSince = Date.now();
  const mine = readingSince;
  checkHeldJobs().catch((e) => log(`⚠️ Cart check: ${errText(e)}`)).finally(() => {
    // Only clear the flag if no newer sweep has taken over (avoids a late finish re-opening it).
    if (readingSince === mine) readingCarts = false;
  });
}

// Independent of the reads: a held cart that has gone too long without a successful read
// (or booking) gets a re-hold at once. With the site up that is a rescue; while it is
// failing, the re-hold itself frees nothing until the last moment (see keepAlive).
function watchHolds() {
  const failing = ['down', 'slow'].includes(health.siteState());
  for (const job of heldJobs()) {
    if (!job.client) continue;
    // PILLAR 4 — a paying cart is NOT skipped here (that was the ghost: nothing watched it).
    // Its lease cannot be refreshed while paying, so decide purely on time and re-secure
    // before it lapses. busy/payClosedAt carts are already being handled elsewhere.
    if (job.paying) {
      if (job.busy || job.payClosedAt) continue;
      const v = payVerdict({ left: holdLeft(job), payAge: Date.now() - job.paying });
      if (v === 'resecure') resecurePayingCart(job).catch((e) => log(`⚠️ re-secure ${jobName(job)}: ${errText(e)}`));
      else if (v === 'warn') warnPaySoon(job);
      continue;
    }
    if (job.busy) continue;
    const left = holdLeft(job);
    // PILLAR 2 (Read-Lock) — escalate with real margin. Reads are the hold now, so the
    // emergency re-hold must start well before the cliff, not at the last 5 min: 8 min of
    // buffer with the site up, 4 while it is failing (a failing-site re-hold frees nothing
    // until the last moment anyway — see keepAlive).
    if (left > (failing ? 4 : 8) * 60e3) continue;
    if (job.dueAt && job.dueAt - Date.now() < 10e3) continue; // a re-hold is already coming
    log(`🛟 ${jobName(job)}: no successful cart read for ${fmtDur(HOLD_TTL_MS - left)} — re-holding now`);
    scheduleKeepAlive(job, 1000);
  }
}

// ── Checkout proxy server ──────────────────────────────
let proxyHost = '';

function checkoutLink(job) {
  const scheme = proxyHost.includes('trycloudflare.com') ? 'https' : 'http';
  return `${scheme}://${proxyHost}/${job.token}`;
}

function startCheckoutProxy() {
  const server = http.createServer((req, res) => {
    const m = req.url.match(/^\/([A-Za-z0-9_-]{12})(\/.*)?$/);
    if (!m) { res.writeHead(404); res.end('Not found'); return; }

    const job = S.jobs.find((j) => j.token === m[1] && j.state !== 'done');
    if (!job) {
      res.writeHead(410, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h2>This cart was released or paid</h2><p>Check Telegram for the current jobs.</p>');
      return;
    }
    if (job.state !== 'held') {
      res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Retry-After': '3' });
      res.end('<meta http-equiv="refresh" content="3"><h2>The bot is re-catching these tickets…</h2><p>This page reloads by itself. Check Telegram for the status.</p>');
      return;
    }
    job.lastProxyAt = Date.now();

    const client = job.client;
    const sitePath = m[2] || `/${LOC}/vouchers/checkout`;
    const cookieStr = Object.entries(client.jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const base = checkoutLink(job);

    // Poll endpoint: the browser checks whether the payment landed.
    if (req.method === 'GET' && sitePath === '/pay-status') {
      (job.paying ? paidBySite(client) : Promise.resolve(false)).then((paid) => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ paid, paying: !!job.paying }));
      }).catch(() => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ paid: false, paying: !!job.paying }));
      });
      return;
    }

    // Re-holding stops the instant the pay form is submitted, before the site answers.
    const payPost = req.method === 'POST' && /\/vouchers\/pay(\?|\/|$)/.test(sitePath) && !job.paying;
    if (payPost) { job.paying = Date.now(); clearTimeout(job.timer); }

    const body = [];
    req.on('data', (c) => body.push(c));
    req.on('end', async () => {
      // While the bot is stacking, the cart may carry people it announced but has not
      // booked. They are removed before the page is fetched, so the total is always real.
      // A re-hold in progress is waited for the same way.
      await job.chain;
      if (job.pending || (job.have < job.qty && job.topping)) {
        await withCart(job, () => cleanCart(job)).catch(() => {});
        if (job.client !== client) {
          res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<meta http-equiv="refresh" content="3"><h2>The bot is re-catching these tickets…</h2>');
          return;
        }
      }
      const bodyBuf = Buffer.concat(body);
      const opts = {
        hostname: 'www.omniavaticanrome.org',
        port: 443,
        path: sitePath,
        method: req.method,
        headers: {
          'Host': 'www.omniavaticanrome.org',
          'Cookie': cookieStr,
          'User-Agent': UA,
          'Accept': req.headers.accept || '*/*',
          'Accept-Language': 'it-IT,it;q=0.9',
          'Accept-Encoding': 'identity',
          'Referer': `https://www.omniavaticanrome.org${sitePath}`,
        },
      };
      if (req.headers['content-type']) opts.headers['Content-Type'] = req.headers['content-type'];
      if (bodyBuf.length) opts.headers['Content-Length'] = bodyBuf.length;
      if (req.headers['x-csrf-token']) opts.headers['X-CSRF-Token'] = req.headers['x-csrf-token'];
      if (req.headers['x-requested-with']) opts.headers['X-Requested-With'] = req.headers['x-requested-with'];

      const proxyReq = https.request(opts, (proxyRes) => {
        const chunks = [];
        proxyRes.on('data', (d) => chunks.push(d));
        // The reply was cut off mid-way: nothing is known, so treat the pay as not started.
        proxyRes.on('aborted', () => {
          if (payPost) resumeReholds(job);
          res.destroy();
        });
        proxyRes.on('end', () => {
          let result = Buffer.concat(chunks);
          const ct = proxyRes.headers['content-type'] || '';

          if (payPost) {
            // Sent straight back to the checkout page, or an error page (a page opened
            // before a re-hold fails this way) = the form was rejected, nothing started.
            const back = /\/vouchers\/checkout\/?$/.test(proxyRes.headers.location || '');
            if (back || proxyRes.statusCode >= 400) {
              log(`ℹ️ ${jobName(job)}: pay form was not accepted (${back ? 'sent back to the form' : `HTTP ${proxyRes.statusCode}`})`);
              resumeReholds(job);
              if (!back) tgNotifyJob(job, `⚠️ <b>${jobName(job)}</b>: the site rejected the pay form (HTTP ${proxyRes.statusCode}).\nOpen the cart again with 🛒 and retry; the tickets are still held.`);
            } else {
              announcePayStarted(job);
              // Nexi redirect: serve an interstitial that opens Nexi and polls for success.
              const nexiUrl = proxyRes.headers.location || '';
              if (nexiUrl.startsWith('http')) {
                if (job.client === client) {
                  for (const c of [].concat(proxyRes.headers['set-cookie'] || [])) {
                    const [kv] = c.split(';');
                    const i = kv.indexOf('=');
                    if (i > 0) client.jar[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
                  }
                }
                const statusUrl = `/${job.token}/pay-status`;
                const interstitial = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pagamento in corso</title>
<style>*{margin:0;padding:0;box-sizing:border-box}body{font-family:system-ui,sans-serif;background:#1a1a2e;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center;padding:16px}
.card{background:#16213e;border-radius:12px;padding:32px;max-width:420px;width:100%}.spinner{width:40px;height:40px;border:4px solid rgba(255,255,255,.2);border-top-color:#e2b714;border-radius:50%;animation:spin 1s linear infinite;margin:0 auto 20px}
@keyframes spin{to{transform:rotate(360deg)}}.done{display:none}.done.show{display:block}.waiting.hide{display:none}h2{margin-bottom:12px}p{color:#ccc;margin-bottom:16px;line-height:1.5}
.btn{display:inline-block;background:#e2b714;color:#000;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:600;margin-top:12px}
.code{font-size:1.3em;font-weight:700;letter-spacing:2px;color:#e2b714;margin:8px 0}</style></head><body>
<div class="card">
<div class="waiting"><div class="spinner"></div><h2>Pagamento in corso…</h2>
<p>Completa il pagamento nella finestra di Nexi.<br>Questa pagina si aggiorna da sola.</p>
<a class="btn" href="${nexiUrl.replace(/"/g, '&quot;')}" target="_blank" rel="noopener">Apri Nexi ↗</a></div>
<div class="done"><h2>✅ Il tuo acquisto è andato a buon fine</h2>
<p>Il pagamento è stato confermato.</p><div id="codes"></div></div></div>
<script>
setTimeout(function(){location.href=${JSON.stringify(nexiUrl)}},1500);
(function poll(){fetch(${JSON.stringify(statusUrl)}).then(function(r){return r.json()}).then(function(d){
if(d.paid){document.querySelector('.waiting').classList.add('hide');document.querySelector('.done').classList.add('show')}
else if(d.paying){setTimeout(poll,5000)}
}).catch(function(){setTimeout(poll,5000)})})();
</script></body></html>`;
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(interstitial) });
                res.end(interstitial);
                return;
              }
            }
          }

          // The bot owns the session, so cookie updates go into its jar, unless a
          // re-hold replaced the session while this request was in flight.
          if (job.client === client) {
            for (const c of [].concat(proxyRes.headers['set-cookie'] || [])) {
              const [kv] = c.split(';');
              const i = kv.indexOf('=');
              if (i > 0) client.jar[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
            }
          }

          if (ct.includes('text/html')) {
            let html = result.toString();
            html = html.replace(/https:\/\/www\.omniavaticanrome\.org/g, base);
            // The pay page quotes its card-payment link with ' and some links not at all.
            html = html.replace(/(href|src|action)=(["']?)\/(?!\/)/g, `$1=$2/${job.token}/`);
            result = Buffer.from(html);
          }

          const fwd = {};
          for (const [k, v] of Object.entries(proxyRes.headers)) {
            if (['content-security-policy', 'strict-transport-security', 'x-frame-options', 'content-length',
              'content-encoding', 'transfer-encoding', 'set-cookie'].includes(k)) continue;
            fwd[k] = v;
          }
          if (fwd.location) {
            fwd.location = fwd.location.replace('https://www.omniavaticanrome.org', base);
            if (fwd.location.startsWith('/')) fwd.location = `/${job.token}${fwd.location}`;
          }
          fwd['content-length'] = result.length;

          res.writeHead(proxyRes.statusCode, fwd);
          res.end(result);
        });
      });

      proxyReq.setTimeout(60000, () => proxyReq.destroy(new Error('the site did not answer in 60s')));
      proxyReq.on('error', (e) => {
        if (payPost) resumeReholds(job);
        if (res.headersSent) { res.end(); return; }
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`The ticket site did not answer (${e.message}). Reload the page.`);
      });
      if (bodyBuf.length) proxyReq.write(bodyBuf);
      proxyReq.end();
    });
  });

  server.listen(PROXY_PORT, '127.0.0.1', () => {
    log(`Checkout proxy on 127.0.0.1:${PROXY_PORT}`);
  });
}

// Checkout links go through a cloudflared quick tunnel. Its address is taken whenever
// cloudflared prints one, and the tunnel is started again if it dies.
let tunnelChild = null;
process.on('exit', () => tunnelChild?.kill());

// Local control port, so jobs can be started by a script on this server exactly as if
// they were tapped in Telegram. It listens on 127.0.0.1 only and is not behind the tunnel.
function startAdmin() {
  const port = Number(process.env.ADMIN_PORT || 4101);
  http.createServer(async (req, res) => {
    const send = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    try {
      const u = new URL(req.url, 'http://local');
      const q = (k) => u.searchParams.get(k) || '';
      if (u.pathname === '/jobs') {
        return send(200, liveJobs().map((j) => ({
          id: j.id, date: j.date, time: j.clSlot.time, card: j.card, qty: j.qty, have: j.have, state: j.state, tries: j.attempts,
          heldAt: j.heldAt || null, cartReadAt: j.client?.cartReadAt || null, codes: j.codes, token: j.token,
          // A re-hold or split in flight; the deploy waits until no job is busy or securing.
          busy: !!(j.busy || j.splitting), paying: !!j.paying,
          ...(isNr(j) ? { rule: 'nr', cm: j.cmSlot ? `${slotDate(j.cmSlot)} ${j.cmSlot.time}` : null, cmId: j.cmSlot?.id || null } : {}),
        })));
      }
      if (u.pathname === '/site') {
        return send(200, {
          state: health.siteState(), last2min: health.summary(2 * 60e3), incidents: health.H.incidents,
          text: siteStatusText().replace(/<[^>]+>/g, ''),
        });
      }
      if (req.method !== 'POST') return send(404, { error: 'not found' });
      // The admin port listens before the saved jobs are restored: a job started in that
      // gap would be saved, then restored a second time under the same id.
      if (!S.restored) return send(503, { error: 'still restoring saved jobs, try again in a few seconds' });
      if (u.pathname === '/hunt') {
        const date = q('date');
        const time = q('time');
        const qty = Number(q('qty') || MAX_QTY);
        const cardKey = CARDS[q('card')] ? q('card') : DEFAULT_CARD;
        const quiet = q('quiet') === '1';
        if (!/^\d{4}-\d\d-\d\d$/.test(date) || !/^\d\d:\d\d$/.test(time) || !(qty >= 1 && qty <= MAX_QTY)) {
          return send(400, { error: 'expected date=YYYY-MM-DD, time=HH:MM, qty=1-7' });
        }
        if (liveJobs().some((j) => j.date === date && j.clSlot.time === time && (j.card || DEFAULT_CARD) === cardKey)) {
          return send(409, { error: 'a job for this slot already exists' });
        }
        const { slot } = await findSlot(date, time, cardKey);
        if (!slot) return send(404, { error: 'the site does not list this time' });
        const job = await startJob(date, slot, qty, cardKey, { space: q('rule') === 'nr' ? 'nr' : null, quiet });
        return send(200, { id: job.id });
      }
      if (u.pathname === '/stop') {
        const job = S.jobs.find((j) => j.id === Number(q('id')) && j.state !== 'done');
        if (!job) return send(404, { error: 'no such job' });
        await stopJob(job);
        return send(200, { stopped: job.id });
      }
      if (u.pathname === '/keep') {
        // Stop stacking (hunting the rest) but KEEP the seats already held — the admin
        // equivalent of the Telegram "🏁 Keep N" button, so a futile stack that is only
        // burning proxy traffic on seats that are gone can be stopped without releasing
        // anything. Never touches held codes.
        const job = S.jobs.find((j) => j.id === Number(q('id')) && j.state !== 'done');
        if (!job) return send(404, { error: 'no such job' });
        if (job.state !== 'held' || job.have >= job.qty) {
          return send(409, { error: `not stacking (state ${job.state}, ${job.have}/${job.qty})` });
        }
        const was = job.qty;
        job.qty = job.have;
        await job.topping;
        await withCart(job, () => cleanCart(job)).catch(() => {});
        saveState();
        log(`🏁 ${jobName(job)}: stacking stopped via admin at ${tickets(job.have)} (was targeting ${was})`);
        editJobMsgs(job, heldText(job), heldKb(job));
        return send(200, { kept: job.have, id: job.id });
      }
      if (u.pathname === '/split') {
        const job = S.jobs.find((j) => j.id === Number(q('id')) && j.state !== 'done');
        if (!job) return send(404, { error: 'no such job' });
        const r = await splitJob(job, Number(q('n')), null);
        return send(r.error ? 409 : 200, r.error ? r : { part: r.part.id, kept: job.id });
      }
      if (u.pathname === '/roll') {
        const summary = await rollOnce('manual');
        return send(200, { ran: true, summary: summary.map((s) => s.replace(/<[^>]+>/g, '')) });
      }
      send(404, { error: 'not found' });
    } catch (e) {
      send(500, { error: errText(e) });
    }
  }).listen(port, '127.0.0.1', () => log(`Admin port on 127.0.0.1:${port}`));
}

function startTunnel() {
  const { spawn } = require('child_process');
  return new Promise((resolve) => {
    proxyHost = proxyHost || `localhost:${PROXY_PORT}`;
    const child = spawn('cloudflared', ['tunnel', '--url', `http://127.0.0.1:${PROXY_PORT}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    });
    tunnelChild = child;

    const parse = (data) => {
      const m = data.toString().match(/https:\/\/([a-z0-9-]+\.trycloudflare\.com)/);
      if (!m || proxyHost === m[1]) return;
      proxyHost = m[1];
      log(`Tunnel: https://${m[1]}`);
      resolve();
    };
    child.stdout.on('data', parse);
    child.stderr.on('data', parse);

    let ended = false;
    const down = (why) => {
      if (ended || S.stopping) return;
      ended = true;
      proxyHost = `localhost:${PROXY_PORT}`;
      log(`⚠️ Tunnel down (${why}) — restarting it in 5s`);
      if (heldJobs().length) tgNotify('⚠️ The checkout link address is changing. Tap 🛒 again in a few seconds for a new link.');
      setTimeout(() => startTunnel(), 5000);
      resolve();
    };
    child.on('error', (e) => down(e.message));
    child.on('exit', (code) => down(`cloudflared exited ${code}`));

    setTimeout(() => {
      if (proxyHost.startsWith('localhost')) log('Tunnel not ready after 15s — checkout links wait for it');
      resolve();
    }, 15000);
  });
}

// ── Markers shared by CLI and Telegram ─────────────────
function dayMarks(date, cardKey = DEFAULT_CARD, chatId = null) {
  const jobs = seenBy(chatId, liveJobs()).filter((j) => j.date === date && (j.card || DEFAULT_CARD) === cardKey);
  const held = jobs.filter((j) => j.state === 'held').length;
  const hunting = jobs.length - held;
  return `${calAt(cardKey) && !excludedFor(cardKey).has(date) ? ' 🟢' : ''}${hunting ? ` 🎯${hunting}` : ''}${held ? ` ✅${held}` : ''}`;
}

function slotMarks(date, clSlot, cmSlots, cardKey = DEFAULT_CARD, chatId = null) {
  if (isPast(date, clSlot.time)) return ' ⌛';
  if (!S.nrChats.has(chatId) && !cmCandidates(cmSlots, clSlot).length) return ' ⛔';
  const jobs = seenBy(chatId, liveJobs()).filter((j) => j.date === date && j.clSlot.time === clSlot.time && (j.card || DEFAULT_CARD) === cardKey);
  const held = jobs.filter((j) => j.state === 'held').length;
  const hunting = jobs.length - held;
  return `${hunting ? ' 🎯' : ''}${held ? ' ✅' : ''}`;
}

// What the 🛒 button says about timing: the checkout page only stays valid until the next re-hold.
function checkoutTiming(job) {
  if (job.paying) return '⏸ Payment started — re-holding is paused';
  const toRehold = Math.max(0, job.heldAt + KEEPALIVE_MS - Date.now());
  return toRehold < 4 * 60e3
    ? `⚠️ The hourly safety re-hold is in ${fmtDur(toRehold)}. Better wait for it, then pay.`
    : `⏱ ${fmtDur(toRehold)} before the next safety re-hold — plenty of time to pay now.`;
}

// ── CLI Menu ───────────────────────────────────────────
async function cliMain() {
  for (;;) {
    console.log('\n=== OMNIA SNIPER ===');
    console.log(`Proxy: ${PROXY ? 'evomi' : 'direct'} | ${WORKERS} requests at a time | Hunting: ${huntingJobs().length} | Held: ${heldJobs().length}\n`);
    console.log('[1] Dates (all days)');
    console.log(`[2] Jobs (${liveJobs().length})`);
    console.log('[3] Refresh calendar');
    console.log('[0] Exit (jobs resume on next start)\n');

    const c = (await ask('> ')).trim();
    try {
      if (c === '1') await cliDates();
      else if (c === '2') await cliJobs();
      else if (c === '3') await refreshCalendar();
      else if (c === '0') await cleanup();
    } catch (e) {
      log(`⚠️ ${errText(e)}`);
    }
  }
}

async function cliDates() {
  if (!calAt()) await refreshCalendar().catch((e) => log(`⚠️ Calendar: ${errText(e)}`));
  for (;;) {
    const days = upcomingDays();
    console.log('\nDays (🟢 = the site shows availability; the others are sold out or closed, still huntable):');
    days.forEach((d, i) => console.log(`  [${i + 1}] ${d}${dayMarks(d)}`));
    console.log('  [0] Back\n');
    const c = (await ask('> ')).trim();
    if (c === '0') return;
    const d = days[parseInt(c) - 1];
    if (d) await cliSlots(d);
  }
}

async function cliSlots(date) {
  log(`Loading slots for ${date}...`);
  const day = await fetchSlots(date, true);
  if (!day.cl.length) { log('No time slots on this day (closed)'); return; }
  for (;;) {
    console.log(`\n${date} — Colosseo times (⛔ = no Carcere time ${CM_GAP_MIN}+ min before, ⌛ = passed):`);
    day.cl.forEach((s, i) => console.log(`  [${i + 1}] ${openMark(day, s)}${s.time}${slotMarks(date, s, day.cm)}`));
    console.log('  [0] Back\n');
    const c = (await ask('> ')).trim();
    if (c === '0') return;
    const slot = day.cl[parseInt(c) - 1];
    if (!slot) continue;
    const q = (await ask(`Tickets (1-${MAX_QTY}) [${MAX_QTY}]: `)).trim();
    const qty = q ? parseInt(q) : MAX_QTY;
    if (!(qty >= 1 && qty <= MAX_QTY)) { log('Invalid number'); continue; }
    await startJob(date, slot, qty);
  }
}

async function cliJobs() {
  for (;;) {
    const jobs = liveJobs();
    if (!jobs.length) { log('No jobs'); return; }
    console.log(`\nJobs (${jobs.length}):`);
    jobs.forEach((j, i) => {
      const st = j.state === 'held'
        ? `${j.have < j.qty ? '🟡' : '✅'} ${j.have}/${j.qty} held, ${ttlStr(j)} left${j.paying ? ', payment started' : ''} — ${checkoutLink(j)}`
        : `🎯 hunting, ${j.attempts.toLocaleString('en')} tries`;
      console.log(`  [${i + 1}] ${jobName(j)} | ${st}`);
    });
    console.log('\n  Type # to stop/release, p<#> = paid, [0] Back\n');
    const c = (await ask('> ')).trim();
    if (c === '0') return;
    const paid = c.startsWith('p');
    const j = jobs[parseInt(paid ? c.slice(1) : c) - 1];
    if (!j) continue;
    if (paid && j.state === 'held' && await paidBySite(j.client)) await announcePurchase(j);
    else if (paid) await stopJob(j, { keep: true, head: '💳 <b>Paid</b> — re-holding stopped' });
    else await stopJob(j);
  }
}

// ── Telegram Menu ──────────────────────────────────────
const PER_PAGE = 15;

// What a chat sees: its own space's jobs (the owner's private chat sees all).
const seenBy = (chatId, jobs) => (chatId == null ? jobs : jobs.filter((j) => canSee(chatId, j)));

function mainMenuText(chatId = null) {
  const nr = S.nrChats.has(chatId);
  return `🎯 <b>Omnia Sniper${nr ? ' · New Rule' : ''}</b>\n🎯 ${seenBy(chatId, huntingJobs()).length} hunting · ✅ ${seenBy(chatId, heldJobs()).length} held` +
    `${nr ? `\n⛓️ New rule: the Carcere is booked ${NR_CM_MIN_H}h+ after the Colosseo, on a later day the site shows` : ''}`;
}

function mainMenuKb(chatId = null) {
  return { inline_keyboard: [
    [{ text: '🎫 New hunt', callback_data: 'cards' }, { text: `🎯 Jobs (${seenBy(chatId, liveJobs()).length})`, callback_data: 'jobs' }],
    [{ text: '📊 Consumption', callback_data: 'cons' }, { text: '🌐 Site status', callback_data: 'site' }],
  ] };
}

const fmtData = (bytes) => { const m = mb(bytes); return m >= 1000 ? `${(m / 1000).toFixed(2)} GB` : `${m.toFixed(1)} MB`; };

const fmtMB = (m) => (m >= 1000 ? `${(m / 1000).toFixed(2)} GB` : `${m.toFixed(0)} MB`);
const fmtRunway = (hrs) => (hrs < 48 ? `${hrs.toFixed(0)} hr` : `${(hrs / 24).toFixed(1)} days`);

function consumptionText() {
  const b = S.proxyBytes;
  const ev = S.evomi;
  const hunting = huntingJobs().length;
  const realRate = evomiRateMBh(); // MB/hr from actual balance drop, or null until enough samples
  const used = ev.startMb != null && ev.mb != null ? ev.startMb - ev.mb : null;

  let t = '📊 <b>Proxy consumption</b> (Evomi — real)\n';
  t += '\n<b>Overall</b>\n';
  if (!EVOMI_API_KEY) {
    t += '• Evomi API not configured — only the rough internal meter is available.\n';
  } else if (ev.mb == null) {
    t += `• ${ev.err ? `Evomi API error: ${esc(ev.err)}` : 'loading balance…'}\n`;
  } else {
    t += `• Remaining: <b>${(ev.mb / 1024).toFixed(2)} GB</b> (${Math.round(ev.mb).toLocaleString('en')} MB)\n`;
    t += `• Used this session: <b>${used != null && used > 0 ? fmtMB(used) : '—'}</b>\n`;
    if (realRate == null) {
      t += '• Rate: measuring… (needs ~6 min of balance history)\n';
    } else if (realRate < 0.5) {
      t += `• Rate now: <b>~0 MB/hr</b>${hunting ? '' : ' (nothing hunting)'}\n`;
    } else {
      t += `• Rate now: <b>${fmtMB(realRate)}/hr</b> · ~${(realRate * 24 / 1000).toFixed(1)} GB/day\n`;
      t += `• Runway: <b>${fmtRunway(ev.mb / realRate)}</b> left at this rate\n`;
    }
    const age = Math.round((Date.now() - ev.at) / 1000);
    t += `<i>(balance ${age < 90 ? `${age}s` : `${Math.round(age / 60)}m`} old)</i>\n`;
  }
  t += `• ${hunting} hunting · ${heldJobs().length} held\n`;

  // Per-job split: the real session total shared out by each job's app-layer proportion
  // (held jobs cost ~0 ongoing — the figure is their acquisition cost while hunting).
  const appTotal = Object.values(b.byOwner).reduce((s, v) => s + v, 0) || 1;
  const rows = liveJobs()
    .map((j) => ({ j, share: (b.byOwner[j.id] || 0) / appTotal }))
    .filter((x) => x.share > 0.005)
    .sort((a, c) => c.share - a.share);
  if (rows.length) {
    t += '\n<b>Per job</b> (share of this session, approx)\n';
    for (const { j, share } of rows) {
      const st = j.state === 'held' ? '✅' : '🎯';
      const card = CARDS[j.card || DEFAULT_CARD].label.split(' ')[0];
      const jmb = used != null && used > 0 ? ` · ~${fmtMB(used * share)}` : '';
      t += `${st} ${j.date.slice(5)} ${j.clSlot.time} ${card}: ${(share * 100).toFixed(0)}%${jmb}\n`;
    }
  }

  t += '\n<i>Rate/runway are the real Evomi balance drop. Per-job split is proportional (approx). Only hunting burns data; held/re-holds are direct (free).</i>';
  return t;
}

// ── Site status ────────────────────────────────────────
const hhmm = (t) => new Date(t).toTimeString().slice(0, 5);
const fmtSpan = (ms) => {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
};
const fmtSec = (ms) => (ms == null ? '—' : `${(ms / 1000).toFixed(1)}s`);

function siteStatusText() {
  const now = Date.now();
  const st = health.siteState(now);
  const badge = {
    up: '🟢 <b>UP</b> — answering normally',
    slow: '🟡 <b>SLOW</b> — answering, but slowly or with errors',
    down: '🔴 <b>DOWN</b> — most requests fail',
    unknown: '⚪ <b>No data</b> — too little traffic in the last 2 min',
  }[st];
  let t = `🌐 <b>Site status</b> · omniavaticanrome.org\n${badge}\n`;
  t += '<i>Measured from every request the bot itself sends to the site.</i>\n\n';
  for (const [label, w] of [['Last 2 min', 2 * 60e3], ['Last 15 min', 15 * 60e3], ['Last 60 min', 60 * 60e3]]) {
    const s = health.summary(w, now);
    if (!s.site) { t += `<b>${label}</b>: no requests\n`; continue; }
    t += `<b>${label}</b>: ${s.site.toLocaleString('en')} requests · ${(s.failRate * 100).toFixed(s.failRate && s.failRate < 0.01 ? 1 : 0)}% failed` +
      ` · median ${fmtSec(s.p50)} · p90 ${fmtSec(s.p90)}\n`;
  }
  const h = health.summary(60 * 60e3, now);
  if (h.failed || h.proxy) {
    t += `Failures (60 min): server errors ${h.s5xx} · timeouts ${h.timeout} · dropped connections ${h.net}` +
      `${h.proxy ? ` · proxy refusals ${h.proxy} (not the site)` : ''}\n`;
  }
  const last = health.lastAnswerAt();
  if (last) t += `Last normal answer: ${fmtSpan(now - last)} ago\n`;

  const inc = health.H.incidents;
  t += `\n<b>Incidents</b> since the bot started (${hhmm(health.H.startedAt)})\n`;
  if (!inc.length) t += 'None — no slowdowns or outages seen.\n';
  for (const i of [...inc].reverse().slice(0, 10)) {
    const icon = i.worst === 'down' ? '🔴' : '🟡';
    const when = i.end ? `${hhmm(i.start)}–${hhmm(i.end)} · ${fmtSpan(i.end - i.start)}` : `ongoing since ${hhmm(i.start)} · ${fmtSpan(now - i.start)}`;
    const what = [i.s5xx && `${i.s5xx} server errors`, i.timeout && `${i.timeout} timeouts`, i.net && `${i.net} dropped`].filter(Boolean).join(', ');
    t += `${icon} ${when} · ${i.worst}${what ? ` (${what})` : ''}\n`;
  }
  t += `\n<i>Checked ${hhmm(now)}. Slow = 15%+ failed or median over 5s; down = half or more failed.</i>`;
  return t;
}

const siteKb = () => ({ inline_keyboard: [[
  { text: '🔄 Refresh', callback_data: 'site' }, { text: '🔙 Menu', callback_data: 'menu' },
]] });

const consumptionKb = () => ({ inline_keyboard: [[
  { text: '🔄 Refresh', callback_data: 'cons' }, { text: '🔙 Menu', callback_data: 'menu' },
]] });

function cardsKb() {
  return { inline_keyboard: [
    ...Object.values(CARDS).map((c) => [{ text: `🎫 ${c.label}`, callback_data: `card_${c.key}` }]),
    [{ text: '🔙 Menu', callback_data: 'menu' }],
  ] };
}

function datesKb(page, cardKey = DEFAULT_CARD, chatId = null) {
  const days = upcomingDays();
  const start = page * PER_PAGE;
  const slice = days.slice(start, start + PER_PAGE);
  const rows = [];
  for (let i = 0; i < slice.length; i += 3) {
    rows.push(slice.slice(i, i + 3).map((d) => ({ text: d.slice(5) + dayMarks(d, cardKey, chatId), callback_data: `d_${d}` })));
  }
  const nav = [];
  if (page > 0) nav.push({ text: '◀', callback_data: `dates_${page - 1}` });
  if (start + PER_PAGE < days.length) nav.push({ text: '▶', callback_data: `dates_${page + 1}` });
  if (nav.length) rows.push(nav);
  rows.push([{ text: '🔙 Menu', callback_data: 'menu' }]);
  return { inline_keyboard: rows };
}

const datesPage = (date) => Math.max(0, Math.floor(upcomingDays().indexOf(date) / PER_PAGE));
const backKb = (data, text = '🔙 Back') => ({ inline_keyboard: [[{ text, callback_data: data }]] });
const retryKb = (retryData, backData, backText = '🔙 Dates') => ({ inline_keyboard: [[
  { text: '🔄 Retry', callback_data: retryData }, { text: backText, callback_data: backData },
]] });

// Caps how long a menu load can block before we hand the user a Retry button, so a slow
// or stalled fetch never leaves the message stuck on "Loading…".
const withTimeout = (p, ms) => Promise.race([
  p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timed out after ${Math.round(ms / 1000)}s`)), ms)),
]);

function slotsKb(date, day, cardKey = DEFAULT_CARD, chatId = null) {
  const rows = [];
  for (let i = 0; i < day.cl.length; i += 3) {
    rows.push(day.cl.slice(i, i + 3).map((s) => ({
      text: `${openMark(day, s)}${s.time}${slotMarks(date, s, day.cm, cardKey, chatId)}`, callback_data: `s_${date}_${s.time}`,
    })));
  }
  rows.push([{ text: '🔙 Dates', callback_data: `dates_${datesPage(date)}` }]);
  return { inline_keyboard: rows };
}

function qtyKb(date, time) {
  const btn = (n) => ({ text: n === MAX_QTY ? `${n} ⭐` : `${n}`, callback_data: `q_${date}_${time}_${n}` });
  return { inline_keyboard: [
    [1, 2, 3, 4].map(btn),
    [5, 6, 7].map(btn),
    [{ text: '🔙 Back', callback_data: `d_${date}` }],
  ] };
}

const jobsOf = (cardKey, chatId = null) => seenBy(chatId, liveJobs()).filter((j) => (j.card || DEFAULT_CARD) === cardKey);
// Telegram shows at most 100 buttons in one message and silently drops the rest, and a
// held job takes up to 5, so the list is split into pages. The page shown last for each
// card (per chat) is remembered, so a button pressed on page 2 brings the list back on page 2.
const JOBS_PAGE = 15;
const jobsPage = {};
const jobsPages = (cardKey, chatId) => Math.max(1, Math.ceil(jobsOf(cardKey, chatId).length / JOBS_PAGE));
const pageOf = (cardKey, chatId) => Math.min(jobsPage[`${chatId}|${cardKey}`] || 0, jobsPages(cardKey, chatId) - 1);
const jobsText = (cardKey = DEFAULT_CARD, chatId = null) => {
  const n = jobsOf(cardKey, chatId).length; const pages = jobsPages(cardKey, chatId); const p = pageOf(cardKey, chatId);
  const range = pages > 1 ? ` · ${p * JOBS_PAGE + 1}–${Math.min(n, (p + 1) * JOBS_PAGE)} of ${n} (page ${p + 1}/${pages})` : '';
  return `🎯 <b>Jobs · ${CARDS[cardKey].label}</b>${range}\n🎯 hunting · 🟡 stacking · ✅ held\n🏁 N = keep the N caught, stop hunting the rest`;
};

// The jobs menu asks which card first, then lists only that card's jobs.
function jobsCardsText() {
  return '🎯 <b>Jobs</b>\nPick a card to see its hunts and holds.';
}

function jobsCardsKb(chatId = null) {
  return { inline_keyboard: [
    ...Object.values(CARDS).map((c) => {
      const n = jobsOf(c.key, chatId).length;
      return [{ text: `🎫 ${c.label} (${n})`, callback_data: `jobsk_${c.key}` }];
    }),
    [{ text: '🔙 Menu', callback_data: 'menu' }],
  ] };
}

// Telegram gives every button in a row the same width, so each job gets a full-width
// row for its details and a second row for its buttons. Soonest slot first.
function jobsKb(cardKey = DEFAULT_CARD, chatId = null) {
  const when = (j) => `${j.date} ${j.clSlot.time}`;
  const p = pageOf(cardKey, chatId); const pages = jobsPages(cardKey, chatId);
  const rows = [...jobsOf(cardKey, chatId)].sort((a, b) => when(a).localeCompare(when(b)) || a.id - b.id)
    .slice(p * JOBS_PAGE, (p + 1) * JOBS_PAGE).flatMap((j) => (j.state === 'held'
    ? [
      [{ text: `${j.have < j.qty ? '🟡' : '✅'} ${j.date.slice(5)} ${j.clSlot.time} · 🎟 ${j.have < j.qty ? `${j.have}/${j.qty}` : j.have} tickets${isNr(j) ? ` · ⛓️ ${nrCmLabel(j).slice(5)}` : ''} · 📌 ${coGroupOf(j) ? coTitle(j.coGroup) : 'none'}`, callback_data: 'noop' }],
      [
        // Settle for what is caught: stop stacking, keep holding, the row turns green.
        ...(j.have < j.qty ? [{ text: `🏁 Keep ${j.have}`, callback_data: `fin_${j.id}` }] : []),
        { text: '🛒 Checkout', callback_data: `co_${j.id}` },
        { text: '❌ Release', callback_data: `rel_${j.id}` },
        { text: '📤 Send to', callback_data: `snd_${j.id}` },
      ],
    ]
    : [
      [{ text: `🎯 ${j.date.slice(5)} ${j.clSlot.time} · ×${j.qty} · ${j.attempts.toLocaleString('en')} tries`, callback_data: 'noop' }],
      [{ text: '⏹ Stop', callback_data: `stop_${j.id}` }],
    ]));
  if (!rows.length) rows.push([{ text: 'No jobs for this card', callback_data: 'noop' }]);
  if (pages > 1) {
    rows.push([
      { text: p > 0 ? '◀️ Prev' : '·', callback_data: p > 0 ? `jobsk_${cardKey}_${p - 1}` : 'noop' },
      { text: `${p + 1}/${pages}`, callback_data: 'noop' },
      { text: p < pages - 1 ? 'Next ▶️' : '·', callback_data: p < pages - 1 ? `jobsk_${cardKey}_${p + 1}` : 'noop' },
    ]);
  }
  rows.push([{ text: '🔄 Refresh', callback_data: `jobsk_${cardKey}_${p}` }, { text: '🔙 Cards', callback_data: 'jobs' }]);
  rows.push([{ text: '🔙 Menu', callback_data: 'menu' }]);
  return { inline_keyboard: rows };
}

async function tgEdit(chatId, text, kb) {
  const prev = S.menuMsgs[chatId];
  if (prev) {
    const r = await tgSend('editMessageText', {
      chat_id: chatId, message_id: prev, text, reply_markup: kb, parse_mode: 'HTML',
    }, { ui: true }).catch(() => null);
    if (!r || !r.ok) {
      const notModified = r?.description?.includes('not modified');
      if (!notModified) {
        const r2 = await tgSend('sendMessage', { chat_id: chatId, text, reply_markup: kb, parse_mode: 'HTML' }, { ui: true });
        S.menuMsgs[chatId] = r2.result?.message_id;
      }
    }
  } else {
    const r = await tgSend('sendMessage', { chat_id: chatId, text, reply_markup: kb, parse_mode: 'HTML' }, { ui: true });
    S.menuMsgs[chatId] = r.result?.message_id;
  }
}

// A chat is trusted once the owner (TELEGRAM_CHAT_ID) has used the bot in it.
function authorized(chatId, fromId) {
  // A checkout-only group never gets the full menu, not even when the owner writes in it.
  if (S.coChats.has(chatId)) return false;
  if (S.chats.has(chatId)) return true;
  if (S.owner && fromId === S.owner) {
    S.chats.add(chatId);
    saveState();
    log(`Authorized chat ${chatId}`);
    return true;
  }
  return false;
}

// The slot list comes from the site each time, so buttons in old messages keep working.
async function findSlot(date, time, cardKey = DEFAULT_CARD) {
  const day = await fetchSlots(date, false, cardKey);
  return { day, slot: day.cl.find((s) => s.time === time) };
}

async function showDates(chatId, page) {
  const cardKey = S.pickCard[chatId] || DEFAULT_CARD;
  if (Date.now() - calAt(cardKey) > CALENDAR_MAX_MS) {
    await tgEdit(chatId, '⏳ Loading calendar...', { inline_keyboard: [] });
    try { await withTimeout(refreshCalendar(cardKey), 25000); } catch (e) {
      await tgEdit(chatId, `⚠️ Calendar slow to load (${esc(noteError(e))}).`, retryKb('dates_0', 'menu', '🔙 Menu'));
      return;
    }
  }
  await tgEdit(chatId,
    `📅 <b>${CARDS[cardKey].label}</b> — all days (next ${SCAN_DAYS})\n🟢 the site shows availability · no mark = sold out or closed, still huntable`,
    datesKb(page, cardKey, chatId));
}

async function showDay(chatId, date) {
  const cardKey = S.pickCard[chatId] || DEFAULT_CARD;
  await tgEdit(chatId, `⏳ Loading ${date}...`, { inline_keyboard: [] });
  let day;
  try { day = await withTimeout(fetchSlots(date, true, cardKey), 20000); } catch (e) {
    await tgEdit(chatId, `⚠️ Could not load ${date}: ${esc(noteError(e))}`, retryKb(`d_${date}`, `dates_${datesPage(date)}`));
    return;
  }
  if (!day.cl.length) {
    await tgEdit(chatId, `📅 ${date} — closed, the site has no time slots for it`, backKb(`dates_${datesPage(date)}`, '🔙 Dates'));
    return;
  }
  const render = () => tgEdit(chatId,
    `📅 <b>${date}</b> · ${CARDS[cardKey].label}${excludedFor(cardKey).has(date) ? ' — sold out or closed on the site' : ''}\n` +
    `All ${day.cl.length} Colosseo times. Tap one to hunt it.\n` +
    (seatsFresh(day)
      ? `🟢3 = 3 seats free right now (${MAX_QTY}+ = ${MAX_QTY} or more), as of ${new Date(day.freeAt).toTimeString().slice(0, 8)}\n`
      : '🟢 has a free seat right now · counting seats…\n') +
    (S.nrChats.has(chatId)
      ? `⛓️ New rule: the Carcere goes on a later day (${NR_CM_MIN_H}h+ after), checked when the hunt starts · ⌛ passed`
      : `⛔ no Carcere time ${CM_GAP_MIN}+ min before · ⌛ passed`),
    slotsKb(date, day, cardKey, chatId));
  await render();
  if (seatsFresh(day)) return;
  // Count the seats, then show them — unless the user has moved on to another screen.
  const view = S.menuSeq[chatId];
  try { await withTimeout(refreshSeats(day, date, cardKey), 15000); } catch { return; }
  if (S.menuSeq[chatId] === view) await render();
}

// How many of a cart's tickets to pay now. All of them is the plain checkout; fewer
// splits the cart first (see splitJob), after a confirmation.
function coPickerView(job) {
  const n = job.have;
  const part = Array.from({ length: n - 1 }, (_, i) => i + 1)
    .map((k) => ({ text: `${k}`, callback_data: `cosp_${job.id}_${k}` }));
  const rows = [[{ text: `🛒 All ${n}`, callback_data: `coall_${job.id}` }]];
  for (let i = 0; i < part.length; i += 3) rows.push(part.slice(i, i + 3));
  return {
    text: `🛒 <b>Checkout</b> — ${job.date} ${job.clSlot.time} · ${tickets(n)}\n` +
      `${isNr(job) ? `⛓️ Carcere on ${nrCmLabel(job)}\n` : ''}How many tickets do you want to pay now?`,
    kb: { inline_keyboard: rows },
  };
}

async function showCoPicker(chatId, job) {
  const v = coPickerView(job);
  await tgSend('sendMessage', { chat_id: chatId, parse_mode: 'HTML', reply_markup: v.kb, text: v.text }, { ui: true });
}

async function coPickAction(act, id, n, chatId, msgId) {
  const edit = (text, kb) => tgSend('editMessageText', {
    chat_id: chatId, message_id: msgId, parse_mode: 'HTML', text, reply_markup: kb || { inline_keyboard: [] },
  }, { ui: true }).catch(() => {});
  const job = S.jobs.find((j) => j.id === id && j.state !== 'done');
  if (job?.splitting) return; // a second tap while the split runs
  if (!job || job.state !== 'held') { await edit('⚪ This cart is not held right now.'); return; }
  if (act === 'all') {
    await edit(`🛒 Paying all ${tickets(job.have)} — ${job.date} ${job.clSlot.time}`);
    await jobAction('co', job, chatId, msgId, true);
    return;
  }
  if (act === 'sp' && n === 0) { // 🔙 Back from the confirmation
    const v = coPickerView(job);
    await edit(v.text, v.kb);
    return;
  }
  const no = splitBlocker(job, n);
  if (no) { await edit(`⚠️ Can't split ${job.date} ${job.clSlot.time} now: ${esc(no)}.\nNothing was changed.`); return; }
  const rest = job.have - n;
  if (act === 'sp') {
    await edit(
      `✂️ <b>Split ${job.have} → ${n} to pay + ${rest} kept?</b>\n📅 ${job.date} · 🏛️ ${job.clSlot.time}\n` +
      `${isNr(job) ? `⛓️ Both carts keep the Carcere on ${nrCmLabel(job)}\n` : ''}\n` +
      'The site cannot shrink a cart, so the bot frees it and books it again at once as two carts, ' +
      'exactly like an hourly re-hold (the seats are free for about a second).\n' +
      `• ${tickets(n)} → a new cart; its checkout link comes here\n• ${tickets(rest)} → stay held in this job`,
      { inline_keyboard: [[{ text: '✅ Yes, split', callback_data: `cospok_${job.id}_${n}` }, { text: '🔙 Back', callback_data: `cosp_${job.id}_0` }]] },
    );
    return;
  }
  // act === 'spok'
  await edit(`✂️ Splitting ${job.date} ${job.clSlot.time}: ${n} to pay + ${rest} kept…`);
  const r = await splitJob(job, n, chatId);
  if (r.error) {
    await edit(r.released
      ? `⚠️ The split hit a problem after the cart was freed (${esc(r.error)}). The bot is re-catching the seats; watch the job messages.`
      : `⚠️ Could not split ${job.date} ${job.clSlot.time}: ${esc(r.error)}.\nNothing was released — the ${tickets(job.have)} are still held.`);
    return;
  }
  await edit(`✂️ <b>Split started</b> — ${job.date} ${job.clSlot.time}\n${tickets(n)} to pay + ${tickets(rest)} kept.\nThe checkout link for the ${n} comes here as soon as they are held.`);
}

// Buttons on job messages and in the jobs list.
async function jobAction(act, job, chatId, msgId, fromMenu) {
  const ownMsg = job.msgs.some((x) => x.chatId === chatId && x.msgId === msgId);
  const dropButtons = () => {
    if (fromMenu || ownMsg) return;
    tgSend('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } }, { ui: true }).catch(() => {});
  };
  if (act === 'co') {
    const text = job.state !== 'held' ? '♻️ The bot is re-catching these tickets right now. Try again in a few seconds.'
      : proxyHost.startsWith('localhost') ? '⏳ The checkout link is not ready yet. Try again in a few seconds.'
        : `🛒 <b>Checkout</b>\n📅 ${job.date} | ${job.clSlot.time} · ${tickets(job.have)}${job.have < job.qty ? ` of ${job.qty} so far` : ''}\n` +
          `${isNr(job) ? `⛓️ Carcere on ${nrCmLabel(job)} (a later day)\n` : ''}${checkoutTiming(job)}\n\n👉 <a href="${checkoutLink(job)}">Open Cart</a>`;
    // No preview: Telegram would fetch the private cart link to build one.
    await tgSend('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text, link_preview_options: { is_disabled: true } }, { ui: true });
    return;
  }
  const setButtons = (kb) => tgSend('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: kb }, { ui: true }).catch(() => {});
  if ((act === 'rel' || act === 'paid') && job.state === 'held') {
    // One stray tap must not cost a caught cart, so both of these ask first.
    const yes = act === 'rel'
      ? { text: `✅ Yes, release the ${tickets(job.have)}`, callback_data: `relok_${job.id}` }
      : { text: '✅ Yes, I paid — stop re-holding', callback_data: `paidok_${job.id}` };
    await setButtons({ inline_keyboard: [[yes], [{ text: '↩️ No, keep holding', callback_data: `keep_${job.id}` }]] });
    return;
  }
  if (act === 'fin') {
    // Settle for what is in the cart: stop stacking, clean the cart, hand over the link.
    if (job.state !== 'held' || job.have >= job.qty) return;
    job.qty = job.have;
    await job.topping;
    await withCart(job, () => cleanCart(job)).catch(() => {});
    saveState();
    log(`🏁 ${jobName(job)}: stacking stopped by the user at ${tickets(job.have)}`);
    editJobMsgs(job, heldText(job), heldKb(job));
    // From the jobs list just show the row turned green; the job message also hands over the link.
    if (fromMenu) return tgEdit(chatId, jobsText(job.card || DEFAULT_CARD, chatId), jobsKb(job.card || DEFAULT_CARD, chatId));
    return jobAction('co', job, chatId, msgId, fromMenu);
  }
  if (act === 'keep') {
    if (fromMenu) await tgEdit(chatId, jobsText(job.card || DEFAULT_CARD, chatId), jobsKb(job.card || DEFAULT_CARD, chatId));
    else await setButtons(ownMsg ? (job.state === 'held' ? heldKb(job) : stopKb(job)) : payKb(job));
    return;
  }
  if (act === 'paid' || act === 'paidok') {
    if (job.state !== 'held') return;
    if (await paidBySite(job.client)) await announcePurchase(job);
    else await stopJob(job, { keep: true, head: '💳 <b>Paid</b> — re-holding stopped' });
    dropButtons();
  } else if (act === 'resume') {
    if (job.state === 'held' && job.payClosedAt) {
      tgSend('editMessageText', { chat_id: chatId, message_id: msgId, text: `🧾 The cart already closed — the site turned it into an order. Nothing to resume — ${jobName(job)}` }, { ui: true }).catch(() => {});
    } else if (job.state === 'held' && job.paying) {
      resumeReholds(job);
      log(`▶️ Re-holding resumed for ${jobName(job)}`);
      tgSend('editMessageText', { chat_id: chatId, message_id: msgId, text: `▶️ Re-holding resumed — ${jobName(job)}` }, { ui: true }).catch(() => {});
    } else {
      dropButtons();
    }
  } else {
    await stopJob(job);
  }
  if (fromMenu) await tgEdit(chatId, jobsText(job.card || DEFAULT_CARD, chatId), jobsKb(job.card || DEFAULT_CARD, chatId));
}

// ── Checkout-only groups ───────────────────────────────
// The owner types /checkout_group in a group to make it one. There, /today, /tomorrow and
// /after_tomorrow list the held carts of that day (Rome time), and a tap gives the
// checkout link. Nothing else works: no hunting, no release, no job messages or alerts.
const CO_DAYS = [
  { off: 0, label: 'Today', cmd: 'today' },
  { off: 1, label: 'Tomorrow', cmd: 'tomorrow' },
  { off: 2, label: 'After tomorrow', cmd: 'after_tomorrow' },
];
const CO_COMMANDS = CO_DAYS.map((x) => ({ command: x.cmd, description: `Held tickets ${x.label.toLowerCase()}` }));

// The date `off` days after today in Rome, as YYYY-MM-DD.
function romeDay(off) {
  const d = new Date(`${romeNow().slice(0, 10)}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + off);
  return d.toISOString().slice(0, 10);
}

const cardShort = (j) => ((j.card || DEFAULT_CARD) === 'arena' ? 'Arena' : 'Colosseo');
const coJobs = (date, chatId) => heldJobs().filter((j) => coGroupOf(j) === chatId && j.date === date && !isPast(j.date, j.clSlot.time))
  .sort((a, b) => a.clSlot.time.localeCompare(b.clSlot.time));

function coDayText(off, chatId) {
  const { label } = CO_DAYS.find((x) => x.off === off);
  const date = romeDay(off);
  const jobs = coJobs(date, chatId);
  const n = jobs.reduce((s, j) => s + j.have, 0);
  const head = `🛒 <b>${label} · ${date}</b>`;
  return jobs.length
    ? `${head}\n${jobs.length} slot${jobs.length === 1 ? '' : 's'} · ${tickets(n)} held\nTap a slot to get its checkout link.`
    : `${head}\nNo held tickets for this day.`;
}

function coDayKb(off, chatId) {
  const rows = coJobs(romeDay(off), chatId).map((j) => [{
    text: `🛒 ${j.clSlot.time} · ${cardShort(j)} · 🎟 ${tickets(j.have)}${isNr(j) ? ` · Carcere ${nrCmLabel(j).slice(5)}` : ''}`, callback_data: `cco_${j.id}`,
  }]);
  rows.push([
    ...CO_DAYS.filter((x) => x.off !== off).map((x) => ({ text: `📅 ${x.label}`, callback_data: `cod_${x.off}` })),
    { text: '🔄 Refresh', callback_data: `cod_${off}` },
  ]);
  return { inline_keyboard: rows };
}

const coMenuKb = () => ({ inline_keyboard: [CO_DAYS.map((x) => ({ text: `📅 ${x.label}`, callback_data: `cod_${x.off}` }))] });

async function setCoCommands(chatId) {
  await tgSend('setMyCommands', { commands: CO_COMMANDS, scope: { type: 'chat', chat_id: chatId } })
    .catch((e) => log(`⚠️ Commands for checkout group ${chatId}: ${errText(e)}`));
}

async function makeCoChat(chatId, title) {
  S.chats.delete(chatId);
  S.nrChats.delete(chatId);
  S.coChats.add(chatId);
  if (title) S.coTitles[chatId] = title;
  delete S.menuMsgs[chatId];
  saveState();
  log(`🛒 Chat ${chatId} is now checkout-only`);
  await setCoCommands(chatId);
  await tgSend('sendMessage', {
    chat_id: chatId, parse_mode: 'HTML', reply_markup: coMenuKb(),
    text: '🛒 <b>Checkout group</b>\nThis group shows the held tickets sent to it from Omnia Ops, for today, tomorrow and the day after (Rome time), with their checkout links.\n/today · /tomorrow · /after_tomorrow',
  }, { ui: true });
}

async function handleCoCommand(chatId, cmd) {
  const day = CO_DAYS.find((x) => `/${x.cmd}` === cmd);
  if (day) {
    S.menuMsgs[chatId] = null;
    await tgEdit(chatId, coDayText(day.off, chatId), coDayKb(day.off, chatId));
  } else if (cmd === '/start' || cmd === '/menu') {
    S.menuMsgs[chatId] = null;
    await tgEdit(chatId, '🛒 <b>Checkout group</b>\nPick a day.', coMenuKb());
  }
}

async function handleCoCallback(q, chatId) {
  await tgSend('answerCallbackQuery', { callback_query_id: q.id }, { ui: true }).catch(() => {});
  const d = q.data || '';
  const msgId = q.message.message_id;
  // Only a cart registered to this group, of the listed days: its checkout link, or a split
  // to pay part of it.
  const coJob = (id) => {
    const job = S.jobs.find((j) => j.id === id);
    const days = CO_DAYS.map((x) => romeDay(x.off));
    if (job && job.state !== 'done' && coGroupOf(job) === chatId && days.includes(job.date) && !isPast(job.date, job.clSlot.time)) return job;
    tgSend('sendMessage', { chat_id: chatId, text: '⚪ This cart is no longer available.' }, { ui: true }).catch(() => {});
    return null;
  };
  let m;
  if ((m = d.match(/^cod_(\d)$/)) && CO_DAYS.some((x) => x.off === Number(m[1]))) {
    // Edit the message that was tapped, so each list keeps working on its own.
    S.menuMsgs[chatId] = msgId;
    await tgEdit(chatId, coDayText(Number(m[1]), chatId), coDayKb(Number(m[1]), chatId));
  } else if ((m = d.match(/^cco_(\d+)$/))) {
    const job = coJob(Number(m[1]));
    if (!job) return;
    // A full cart of 2+ tickets first asks how many to pay, as in the owner's chats.
    if (job.state === 'held' && job.have >= 2 && job.have >= job.qty && !job.paying) return showCoPicker(chatId, job);
    await jobAction('co', job, chatId, msgId, true);
  } else if ((m = d.match(/^co(all|sp|spok)_(\d+)(?:_(\d))?$/))) {
    if (!coJob(Number(m[2]))) return;
    await coPickAction(m[1], Number(m[2]), Number(m[3] || 0), chatId, msgId);
  }
}

// 📤 Send to (Omnia Ops only): registers a cart to one checkout group, moves it to another,
// or takes it back. Only the registration changes; the cart itself is not touched.
function sendToView(job) {
  const now = coGroupOf(job);
  const rows = [...S.coChats].map((c) => [{
    text: `${c === now ? '✅ ' : ''}📤 Send to ${coTitle(c)}`, callback_data: `sndto_${job.id}_${c}`,
  }]);
  rows.push([{ text: `${now ? '' : '✅ '}🚫 Remove from group (${homeName(job)} only)`, callback_data: `sndto_${job.id}_0` }]);
  return {
    text: `📤 <b>Send to a checkout group</b> — ${job.date} ${job.clSlot.time} · ${tickets(job.have || job.qty)}\n` +
      `Now: ${now ? `<b>${esc(coTitle(now))}</b>` : `not registered (${homeName(job)} only)`}`,
    kb: { inline_keyboard: rows },
  };
}

async function sendToAction(id, target, chatId, msgId) {
  const job = S.jobs.find((j) => j.id === id && j.state !== 'done');
  const edit = (text, kb) => tgSend('editMessageText', {
    chat_id: chatId, message_id: msgId, parse_mode: 'HTML', text, reply_markup: kb || { inline_keyboard: [] },
  }, { ui: true }).catch(() => {});
  if (target === null) { // the 📤 button: show the choices
    if (!job) return;
    const v = sendToView(job);
    await tgSend('sendMessage', { chat_id: chatId, parse_mode: 'HTML', reply_markup: v.kb, text: v.text }, { ui: true });
    return;
  }
  if (!job) { await edit('⚪ This job is no longer active.'); return; }
  if (target && !S.coChats.has(target)) { await edit('⚠️ That checkout group no longer exists. Nothing was changed.'); return; }
  const before = coGroupOf(job);
  const name = `${job.date} ${job.clSlot.time} · ${tickets(job.have || job.qty)}`;
  if ((target || null) === before) {
    await edit(`📤 ${name}\nAlready ${before ? `registered to <b>${esc(coTitle(before))}</b>` : 'not registered to any group'}. Nothing changed.`);
    return;
  }
  job.coGroup = target || null;
  saveState();
  log(`📤 ${jobName(job)}: ${before ? coTitle(before) : 'no group'} → ${target ? coTitle(target) : 'no group'}`);
  await edit(target ? `📤 ${name}\n✅ Registered to <b>${esc(coTitle(target))}</b>${before ? ` (moved from ${esc(coTitle(before))})` : ''}`
    : `📤 ${name}\n🚫 Removed from ${esc(coTitle(before))} — ${homeName(job)} only now`);
  if (job.state === 'held' && job.msgs.length) editJobMsgs(job, heldText(job), heldKb(job));
  // The group is not told: the cart just shows up in its /today, /tomorrow and
  // /after_tomorrow lists.
}

async function handleCallback(q) {
  const d = q.data || '';
  const chatId = q.message?.chat?.id;
  if (!chatId) return;
  if (S.coChats.has(chatId)) return handleCoCallback(q, chatId);
  // Every tap opens a new screen; work that finishes later (seat counts) checks this
  // before it edits the menu, so it never paints over the screen the user is on.
  S.menuSeq[chatId] = (S.menuSeq[chatId] || 0) + 1;
  if (!authorized(chatId, q.from?.id)) {
    await tgSend('answerCallbackQuery', { callback_query_id: q.id, text: 'Not authorized' }, { ui: true }).catch(() => {});
    return;
  }
  await tgSend('answerCallbackQuery', { callback_query_id: q.id }, { ui: true }).catch(() => {});
  const msgId = q.message.message_id;
  const fromMenu = msgId === S.menuMsgs[chatId];

  // A cart of the other space (Omnia Ops vs Omnia New Rule) is never touched from here.
  const idm = d.match(/^(?:co|coall|cosp|cospok|snd|sndto|paid|paidok|rel|relok|keep|stop|resume|fin)_(\d+)/);
  const other = idm && S.jobs.find((j) => j.id === Number(idm[1]) && !canSee(chatId, j));
  if (other) {
    await tgSend('sendMessage', { chat_id: chatId, text: `⚪ That cart belongs to ${homeName(other)}. Nothing was changed.` }, { ui: true }).catch(() => {});
    return;
  }

  // 🛒 on a full cart of 2+ tickets first asks how many of them to pay now.
  let cp;
  if ((cp = d.match(/^co_(\d+)$/))) {
    const job = S.jobs.find((j) => j.id === Number(cp[1]) && j.state === 'held');
    if (job && job.have >= 2 && job.have >= job.qty && !job.paying) return showCoPicker(chatId, job);
  }
  if ((cp = d.match(/^co(all|sp|spok)_(\d+)(?:_(\d))?$/))) return coPickAction(cp[1], Number(cp[2]), Number(cp[3] || 0), chatId, msgId);
  if ((cp = d.match(/^snd_(\d+)$/))) return sendToAction(Number(cp[1]), null, chatId, msgId);
  if ((cp = d.match(/^sndto_(\d+)_(-?\d+)$/))) return sendToAction(Number(cp[1]), Number(cp[2]), chatId, msgId);

  const jb = d.match(/^(co|paid|paidok|rel|relok|keep|stop|resume|fin)_(\d+)$/);
  if (jb) {
    const job = S.jobs.find((j) => j.id === Number(jb[2]) && j.state !== 'done');
    if (job) return jobAction(jb[1], job, chatId, msgId, fromMenu);
    if (fromMenu) return tgEdit(chatId, jobsCardsText(), jobsCardsKb(chatId));
    await tgSend('editMessageText', { chat_id: chatId, message_id: msgId, text: '⚪ This job is no longer active.' }, { ui: true }).catch(() => {});
    return;
  }

  let m;
  if (d === 'menu') {
    await tgEdit(chatId, mainMenuText(chatId), mainMenuKb(chatId));
  } else if (d === 'cards') {
    await tgEdit(chatId, '🎫 <b>Pick a card</b>', cardsKb());
  } else if ((m = d.match(/^card_(\w+)$/)) && CARDS[m[1]]) {
    S.pickCard[chatId] = m[1];
    await showDates(chatId, 0);
  } else if (d.startsWith('dates_')) {
    await showDates(chatId, parseInt(d.split('_')[1]) || 0);
  } else if ((m = d.match(/^d_(\d{4}-\d\d-\d\d)$/))) {
    await showDay(chatId, m[1]);
  } else if ((m = d.match(/^s_(\d{4}-\d\d-\d\d)_(\d\d:\d\d)$/))) {
    const [, date, time] = m;
    const cardKey = S.pickCard[chatId] || DEFAULT_CARD;
    let found;
    try { found = await findSlot(date, time, cardKey); } catch (e) {
      await tgEdit(chatId, `⚠️ Could not load ${date}: ${esc(noteError(e))}`, backKb(`d_${date}`));
      return;
    }
    const { day, slot } = found;
    const no = !slot ? 'The site no longer lists this time'
      : isPast(date, time) ? `${time} has already passed`
        // New rule: the Carcere is on a later day, checked when the hunt starts.
        : !S.nrChats.has(chatId) && !cmCandidates(day.cm, slot).length ? `${time} can't be paired: no Carcere time ${CM_GAP_MIN}+ min before it` : '';
    if (no) { await tgEdit(chatId, `⛔ ${no}`, backKb(`d_${date}`)); return; }
    const n = seatsFresh(day) ? day.free.get(time) || 0 : null;
    const seats = n == null ? ''
      : n ? `🟢 ${seatLabel(n)} seat${n === 1 ? '' : 's'} free right now\n`
        : '❌ No free seat right now — a hunt hammers until one frees up\n';
    await tgEdit(chatId, `🎯 <b>${date} · 🏛️ ${time}</b>\n${seats}How many tickets in one cart?`, qtyKb(date, time));
  } else if ((m = d.match(/^q_(\d{4}-\d\d-\d\d)_(\d\d:\d\d)_(\d)$/))) {
    const [, date, time] = m;
    const qty = Number(m[3]);
    if (!(qty >= 1 && qty <= MAX_QTY)) return;
    const cardKey = S.pickCard[chatId] || DEFAULT_CARD;
    // A double tap must not start the same hunt twice.
    const key = `${chatId}|${cardKey}|${date}|${time}|${qty}`;
    if (S.lastStart?.key === key && Date.now() - S.lastStart.at < 5000) return;
    S.lastStart = { key, at: Date.now() };
    try {
      const { slot } = await findSlot(date, time, cardKey);
      if (!slot) throw new Error('The site no longer lists this time');
      await startJob(date, slot, qty, cardKey, { space: S.nrChats.has(chatId) ? 'nr' : null });
    } catch (e) {
      await tgEdit(chatId, `⚠️ Could not start: ${esc(noteError(e))}`, backKb(`d_${date}`));
      return;
    }
    await showDay(chatId, date);
  } else if (d === 'jobs') {
    await tgEdit(chatId, jobsCardsText(), jobsCardsKb(chatId));
  } else if ((m = d.match(/^jobsk_([a-z]+)(?:_(\d+))?$/)) && CARDS[m[1]]) {
    jobsPage[`${chatId}|${m[1]}`] = Number(m[2] || 0);
    await tgEdit(chatId, jobsText(m[1], chatId), jobsKb(m[1], chatId));
  } else if (d === 'cons') {
    await refreshEvomiBalance();
    await tgEdit(chatId, consumptionText(), consumptionKb());
  } else if (d === 'site') {
    await tgEdit(chatId, siteStatusText(), siteKb());
  } else if (d === 'ref') {
    // The Refresh calendar button is gone (the calendar refreshes itself every 20 min);
    // a tap on an old menu message just shows the menu.
    await tgEdit(chatId, mainMenuText(chatId), mainMenuKb(chatId));
  }
}

async function handleCommand(msg) {
  const chatId = msg.chat?.id;
  if (!chatId) return;
  const cmd = (msg.text || '').split('@')[0].split(' ')[0].toLowerCase();
  // Only the owner can turn a group into a checkout-only one, and never their own chat.
  if (cmd === '/checkout_group' && S.owner && msg.from?.id === S.owner && chatId !== S.owner) {
    if (!S.coChats.has(chatId)) await makeCoChat(chatId, msg.chat.title);
    return;
  }
  // Only the owner makes a group a "new rule" group, never a checkout group or their own chat.
  if (cmd === '/new_rule_group' && S.owner && msg.from?.id === S.owner && chatId !== S.owner) {
    if (S.coChats.has(chatId)) {
      await tgSend('sendMessage', { chat_id: chatId, text: '⚠️ This is a checkout group; it cannot become a New Rule group.' }, { ui: true }).catch(() => {});
      return;
    }
    if (!S.nrChats.has(chatId)) {
      // Its own carts start fresh: a group that was Omnia Ops-like stops seeing those carts.
      S.chats.add(chatId);
      S.nrChats.add(chatId);
      saveState();
      log(`⛓️ Chat ${chatId}${msg.chat.title ? ` "${msg.chat.title}"` : ''} is now a New Rule group`);
    }
    S.menuMsgs[chatId] = null;
    await tgSend('sendMessage', {
      chat_id: chatId, parse_mode: 'HTML',
      text: `⛓️ <b>New Rule group</b>\nHunts started here book the Colosseo on the chosen day and the Carcere ${NR_CM_MIN_H}h+ later, on a day the site shows. Only these carts are shown here; Omnia Ops keeps its own.`,
    }, { ui: true }).catch(() => {});
    await tgEdit(chatId, mainMenuText(chatId), mainMenuKb(chatId));
    return;
  }
  if (S.coChats.has(chatId)) {
    // Keep the name shown on the 📤 Send to buttons up to date if the group is renamed.
    if (msg.chat.title && S.coTitles[chatId] !== msg.chat.title) { S.coTitles[chatId] = msg.chat.title; saveState(); }
    return handleCoCommand(chatId, cmd);
  }
  if (!authorized(chatId, msg.from?.id)) {
    // Once a minute per chat, so a busy group can't flood the log.
    S.ignoredAt = S.ignoredAt || {};
    if (Date.now() - (S.ignoredAt[chatId] || 0) > 60e3) {
      S.ignoredAt[chatId] = Date.now();
      const who = msg.sender_chat ? `posting as "${msg.sender_chat.title || msg.sender_chat.id}" (anonymous)`
        : msg.from?.id === S.owner ? 'the owner' : `user ${msg.from?.id}`;
      log(`ℹ️ Ignored "${cmd.slice(0, 30)}" in chat ${chatId} (${msg.chat.type}${msg.chat.title ? ` "${msg.chat.title}"` : ''}) from ${who}`);
    }
    return;
  }
  S.menuSeq[chatId] = (S.menuSeq[chatId] || 0) + 1;
  if (cmd === '/start' || cmd === '/menu') {
    S.menuMsgs[chatId] = null;
    await tgEdit(chatId, mainMenuText(chatId), mainMenuKb(chatId));
  } else if (cmd === '/jobs' || cmd === '/holds') {
    S.menuMsgs[chatId] = null;
    await tgEdit(chatId, jobsCardsText(), jobsCardsKb(chatId));
  } else if (cmd === '/usage' || cmd === '/consumption') {
    S.menuMsgs[chatId] = null;
    await refreshEvomiBalance();
    await tgEdit(chatId, consumptionText(), consumptionKb());
  } else if (cmd === '/refresh') {
    S.menuMsgs[chatId] = null;
    await tgEdit(chatId, '⏳ Refreshing...', { inline_keyboard: [] });
    await refreshCalendar().catch((e) => log(`⚠️ Calendar: ${errText(e)}`));
    await tgEdit(chatId, mainMenuText(chatId), mainMenuKb(chatId));
  }
}

// ── Telegram polling ───────────────────────────────────
async function tgPollLoop() {
  for (;;) {
    try {
      const j = await tgSend('getUpdates', { timeout: 25, offset: S.offset, allowed_updates: ['callback_query', 'message', 'my_chat_member'] });
      if (!j.ok) {
        log(`TG poll error: ${j.description || 'no response'}`);
        await sleep(5000);
        continue;
      }
      // Not awaited, so a slow handler never blocks Stop/Release.
      for (const u of j.result) {
        S.offset = u.update_id + 1;
        if (u.callback_query) handleCallback(u.callback_query).catch((e) => log(`TG error: ${errText(e)}`));
        if (u.message?.text) handleCommand(u.message).catch((e) => log(`TG error: ${errText(e)}`));
        const mc = u.my_chat_member;
        if (mc) log(`🤖 Bot is now "${mc.new_chat_member?.status}" in chat ${mc.chat?.id} (${mc.chat?.type}${mc.chat?.title ? ` "${mc.chat.title}"` : ''})`);
      }
    } catch {
      await sleep(5000);
    }
  }
}

// ── Cleanup ────────────────────────────────────────────
// Holds stay on the site and hunts resume on the next start. In-flight requests are
// allowed to finish first, so a catch made during shutdown is kept instead of orphaned.
async function cleanup() {
  if (S.stopping) { saveState(); process.exit(0); }
  S.stopping = true;
  console.log(`\n${stamp()} Shutting down — finishing in-flight requests (Ctrl+C again to skip)...`);
  // Long enough for a re-hold that has just freed its seats to catch them and finish the cart.
  await Promise.race([Promise.allSettled([...S.workers]), sleep(25000)]);
  if (saveState()) log(`Saved ${liveJobs().length} job(s) for restore`);
  else log(`⚠️ Could NOT save the ${liveJobs().length} job(s): the next start restores the last state.json that was saved`);
  for (const k in S.scouts) if (S.scouts[k]) S.scouts[k].client.close();
  process.exit(0);
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, cleanup);
rl.on('SIGINT', cleanup);
process.on('unhandledRejection', (e) => log(`⚠️ Unhandled: ${errText(e)}`));

// ── Main ───────────────────────────────────────────────
(async () => {
  log('Starting Omnia Sniper...');
  if (PROXY) log(`Proxy: ${PROXY.split('@')[1] || PROXY} (new IP per session)`);
  else log('No proxy — direct mode');
  log(`Up to ${WORKERS} requests in flight, shared by all hunts${GAP_MS ? `, ${GAP_MS}ms gap` : ''}; ` +
    `bookings capped at ${SITE_BOOK_RATE}/s (burst ${SITE_BOOK_BURST}), re-holds/stacking before fresh hunts; cart ceiling ${MAX_HELD}; ` +
    `held carts kept alive by reading them every minute, safety re-hold every ${Math.round(KEEPALIVE_MS / 60e3)} min`);

  startCheckoutProxy();
  startAdmin();
  await startTunnel();

  if (TOKEN) {
    await tgSend('getMe', {});
    S.owner = Number(await resolveChat(TOKEN, process.env.TELEGRAM_CHAT_ID));
    S.chats.add(S.owner);
    log(`Telegram: chat ${S.owner}`);
  } else {
    log('No TELEGRAM_BOT_TOKEN — Telegram disabled');
  }

  // Restore before the bot listens, so an early tap can't save an empty state.
  await loadState();
  S.restored = true;
  setInterval(statusTicker, 2000);
  setInterval(tgReport, 15 * 60e3);
  setInterval(keepCartsAlive, 60e3);
  setInterval(watchHolds, 10e3);
  setInterval(() => {
    const wasOpen = health.H.open;
    if (health.tick() === 'closed') log(`🌐 Site back to normal after ${fmtSpan(wasOpen.end - wasOpen.start)} (${wasOpen.worst})`);
    else if (!wasOpen && health.H.open) log(`🌐 Site ${health.H.open.worst === 'down' ? 'DOWN' : 'slow'} — incident started`);
  }, 5000);
  setInterval(() => maintain().catch((e) => log(`⚠️ Maintenance: ${errText(e)}`)), 60e3);
  if (ROLL_ENABLED) {
    // First-ever start (no saved rollLastRun): skip any catch-up roll today and begin at the
    // next ROLL_HOUR, so a deploy never triggers a surprise booking burst. A normal restart
    // keeps its saved value (yesterday's, if a day was missed → it still rolls on catch-up).
    if (!S.rollLastRun) { S.rollLastRun = romeNow().slice(0, 10); saveState(); }
    log(`📅 Daily rolling hold on: extends each Omnia-Ops chain one open day at ${String(ROLL_HOUR).padStart(2, '0')}:00 Rome, ${ROLL_QTY}× per time (first roll at the next ${String(ROLL_HOUR).padStart(2, '0')}:00)` +
      (ROLL_SKIP_UNTIL ? ` — PAUSED until ${ROLL_SKIP_UNTIL}` : ''));
    setInterval(rollTick, ROLL_TICK_MS);
  }
  scanCm().catch((e) => log(`⚠️ Carcere scan: ${errText(e)}`));
  setInterval(() => scanCm().catch((e) => log(`⚠️ Carcere scan: ${errText(e)}`)), 30 * 60e3);
  const diskTick = () => { try { checkDisk(); } catch (e) { log(`⚠️ Disk check: ${errText(e)}`); } };
  diskTick();
  setInterval(diskTick, 60e3);
  if (SALES_URL) log('📊 Sales sheet on');
  flushSales().catch(() => {});
  setInterval(() => flushSales().catch(() => {}), 3 * 60e3);
  // Keep each card's scout session alive and its calendar fresh (opening a session takes
  // ~7s), so the menu never has to do it while the user waits. Runs under CALENDAR_MAX_MS.
  setInterval(() => {
    for (const key of Object.keys(CARDS)) refreshCalendar(key).catch((e) => log(`⚠️ Calendar [${key}] warm: ${errText(e)}`));
  }, 20 * 60e3);
  // Keep the real Evomi balance reasonably fresh in the background.
  if (EVOMI_API_KEY) {
    refreshEvomiBalance(true).catch(() => {});
    setInterval(() => refreshEvomiBalance(true).catch(() => {}), 2 * 60e3);
  }

  if (TOKEN) {
    S.offset = await drainUpdates(TOKEN);
    await tgSend('setMyCommands', { commands: [
      { command: 'menu', description: 'Open sniper menu' },
      { command: 'jobs', description: 'Hunting and held jobs' },
      { command: 'usage', description: 'Proxy consumption' },
      { command: 'refresh', description: 'Refresh calendar' },
    ] });
    for (const c of S.coChats) {
      await setCoCommands(c);
      const r = await tgSend('getChat', { chat_id: c }).catch(() => null);
      if (r?.result?.title) S.coTitles[c] = r.result.title;
    }
    saveState();
    tgPollLoop();
    await tgEdit(S.owner, `${mainMenuText()}\nBot started`, mainMenuKb());
  }

  // Warm the default card's calendar first (the CLI below uses it), then the others in
  // the background, so opening either card in the menu is instant from the start.
  await refreshCalendar(DEFAULT_CARD).catch((e) => log(`⚠️ Calendar fetch failed: ${errText(e)} — use Refresh`));
  for (const key of Object.keys(CARDS)) {
    if (key !== DEFAULT_CARD) refreshCalendar(key).catch((e) => log(`⚠️ Calendar [${key}]: ${errText(e)} — use Refresh`));
  }
  await cliMain();
})().catch((e) => { console.error(`Fatal: ${errText(e)}`); process.exit(1); });
