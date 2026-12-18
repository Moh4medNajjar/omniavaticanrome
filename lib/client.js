// Cookie-jar HTTP client with optional proxy support.

const BASE = 'https://www.omniavaticanrome.org';
const LOC = 'it';

// Each card is a product on the site. `res` is the letter of its timed reservation area
// (the one hunted); `CM` (Carcere Mamertino) is the fixed first area both cards share.
// `code` is the commercial code used at the cart's delete_item/pay step.
const CARDS = {
  carcer: {
    key: 'carcer', label: 'Carcer Tullianum + Colosseo',
    id: 10, slug: 'carcer-tullianum-colosseo-foro-romano-e-palatino', code: '40.04.23', res: 'CL',
    areas: { CM: { name: 'Carcere Mamertino', code: '30.97.01' }, CL: { name: 'Colosseo', code: '30.97.05' } },
  },
  arena: {
    key: 'arena', label: 'Mamertino + 24h Arena',
    id: 108, slug: 'carcere-mamertino-24h-only-arena-del-colosseo', code: '40.04.46', res: 'OAC',
    areas: { CM: { name: 'Carcere Mamertino', code: '30.97.01' }, OAC: { name: '24h Only Arena', code: '30.96.12' } },
  },
};
const DEFAULT_CARD = 'carcer';

// Back-compat single-card exports (book.js, seats.js, slot_watch.js use the default card).
const CARD_SLUG = CARDS[DEFAULT_CARD].slug;
const CARD_ID = CARDS[DEFAULT_CARD].id;
const AREAS = CARDS[DEFAULT_CARD].areas;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';

let ProxyAgent;
try { ProxyAgent = require('undici').ProxyAgent; } catch {}

// Every finished request is reported here ({ ms, status } or { ms, err }, plus whether it
// went through the proxy), so the site's health can be measured from real traffic.
const observers = [];
const onRequest = (fn) => observers.push(fn);
const notify = (x) => { for (const fn of observers) { try { fn(x); } catch {} } };

// onBytes(n, proxied, owner) is called after each request with an app-layer byte estimate
// (headers + body both ways). `self.owner` tags the session so usage can be attributed.
function makeClient(proxyUrl, onBytes) {
  const jar = {};
  const self = { jar, proxyUrl, owner: null, bytes: 0 };
  let dispatcher;
  if (proxyUrl) {
    if (!ProxyAgent) throw new Error('undici required for proxy support: npm install undici');
    dispatcher = new ProxyAgent(proxyUrl);
  }

  // `timeout` shortens the wait for one request; only safe for reads, or for steps whose
  // outcome is checked afterwards (an aborted request may still reach the site).
  // `direct: true` bypasses the proxy for this one request. The site's cart session is tied
  // to its cookies, not its IP (measured 2026-10-16: a proxy-booked cart was read, kept
  // alive and released from the server's own IP), so a keepalive READ can always go direct —
  // free, and immune to the proxy/Evomi draining. Only reads use this; a booking keeps its IP.
  self.http = async (method, url, { form, headers = {}, timeout = 30000, direct = false } = {}) => {
    const fullUrl = url.startsWith('http') ? url : BASE + url;
    const cookieStr = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const body = form ? new URLSearchParams(form).toString() : undefined;
    const opts = {
      // Without a limit a stalled connection would hang for undici's default 5 minutes.
      method, redirect: 'manual', signal: AbortSignal.timeout(timeout),
      body,
      headers: {
        'User-Agent': UA, 'Accept-Language': 'it-IT,it;q=0.9',
        Cookie: cookieStr,
        ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' } : {}),
        ...headers,
      },
    };
    if (dispatcher && !direct) opts.dispatcher = dispatcher;
    const t0 = Date.now();
    let res;
    let text;
    try {
      res = await fetch(fullUrl, opts);
      for (const c of res.headers.getSetCookie()) {
        const [kv] = c.split(';');
        const i = kv.indexOf('=');
        jar[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
      }
      text = await res.text();
    } catch (err) {
      notify({ ms: Date.now() - t0, err, proxied: !!proxyUrl });
      throw err;
    }
    notify({ ms: Date.now() - t0, status: res.status, proxied: !!proxyUrl });
    // Rough on-wire estimate: request line + headers (cookies dominate) + body, plus the
    // response body and its headers. Not exact (TLS/framing unseen) but good for trends.
    const reqBytes = fullUrl.length + Buffer.byteLength(cookieStr) + (body ? Buffer.byteLength(body) : 0) + 250;
    const resBytes = Buffer.byteLength(text) + 350;
    const n = reqBytes + resBytes;
    self.bytes += n;
    if (onBytes) { try { onBytes(n, !!proxyUrl, self.owner); } catch {} }
    return { status: res.status, text, location: res.headers.get('location') || '' };
  };

  self.close = () => { if (dispatcher) dispatcher.close().catch(() => {}); };

  return self;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dmy = (iso) => { const [Y, M, D] = iso.split('-'); return `${D}-${M}-${Y}`; };
const mins = (t) => +t.slice(0, 2) * 60 + +t.slice(3);
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const stamp = () => new Date().toTimeString().slice(0, 8);

module.exports = { makeClient, onRequest, sleep, dmy, mins, arg, stamp, BASE, LOC, CARD_SLUG, CARD_ID, AREAS, UA, CARDS, DEFAULT_CARD };
