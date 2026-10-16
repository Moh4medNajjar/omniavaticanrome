// Site health, measured from the bot's own requests to the site (every request the
// cookie-jar client makes is recorded). It answers two questions: is the site itself
// failing right now, and what has it looked like over the last hour.

const BUCKET_MS = 10e3;
const KEEP_MS = 60 * 60e3;
const LAT_SAMPLES = 40; // per bucket, enough for a median and p90
const MAX_INCIDENTS = 30;

const msgOf = (e) => {
  const parts = [];
  for (let x = e; x && parts.length < 4; x = x.cause) parts.push(x.message || String(x));
  return parts.join(' ← ');
};

// The proxy refusing the tunnel (out of credit, bad login) is not the site's fault.
const isProxyError = (m) => /Proxy response/.test(m);
const isTimeout = (m) => /aborted due to timeout|timed out|TimeoutError|ETIMEDOUT|UND_ERR_\w*TIMEOUT/i.test(m);
const isNetwork = (m) => /fetch failed|ECONNRESET|ECONNREFUSED|EPIPE|EAI_AGAIN|ENOTFOUND|socket|other side closed|UND_ERR/i.test(m);
// The site answered with a server error. Covers every message the bot builds from a
// reply status: "cart page answered HTTP 502", "card page 502", "unexpected reply
// (HTTP 503)", "get_availability CL 504", "reserve CM 500".
const isServerError = (m) => /(?:HTTP|page|get_availability \w+|reserve \w+)\s+5\d\d\b/.test(m);

// The site is failing (server errors, timeouts, connections dropped), as opposed to a
// normal "no" from it or a proxy problem.
function isOutageError(e) {
  const m = typeof e === 'string' ? e : msgOf(e);
  if (isProxyError(m)) return false;
  return isServerError(m) || isTimeout(m) || isNetwork(m);
}

// The site itself answered (any status). Its answer proves the connection worked.
const isSiteAnswer = (m) => !isProxyError(m) && /(?:HTTP|page|get_availability \w+|reserve \w+)\s+\d\d\d\b/.test(m);

const H = { buckets: [], incidents: [], open: null, okSince: 0, lastFailAt: 0, startedAt: Date.now() };

function bucketAt(t) {
  const start = t - (t % BUCKET_MS);
  let b = H.buckets[H.buckets.length - 1];
  if (!b || b.t !== start) {
    b = { t: start, n: 0, ok: 0, c4xx: 0, s5xx: 0, timeout: 0, net: 0, proxy: 0, dn: 0, dfail: 0, lat: [] };
    H.buckets.push(b);
    const cut = t - KEEP_MS;
    while (H.buckets.length && H.buckets[0].t < cut) H.buckets.shift();
  }
  return b;
}

// One finished request: { ms, status } or { ms, err }, and whether it went through the proxy.
function record({ ms, status, err, proxied }) {
  const b = bucketAt(Date.now());
  b.n++;
  let fail = false;
  if (err) {
    const m = msgOf(err);
    if (proxied && isProxyError(m)) { b.proxy++; return; }
    if (isTimeout(m)) b.timeout++; else b.net++;
    fail = true;
  } else if (status >= 500) {
    b.s5xx++;
    fail = true;
  } else {
    if (status >= 400) b.c4xx++; else b.ok++;
    if (b.lat.length < LAT_SAMPLES) b.lat.push(ms);
    else b.lat[Math.floor(Math.random() * LAT_SAMPLES)] = ms;
  }
  if (fail) { b.fail = (b.fail || 0) + 1; H.lastFailAt = Date.now(); }
  if (!proxied) { b.dn++; if (fail) b.dfail++; }
}

// The first failure of the current run of failures (searching back at most `windowMs`),
// so an incident starts when the trouble did, not when the 2-minute average noticed it.
function firstFailSince(windowMs, now) {
  let first = 0;
  for (let i = H.buckets.length - 1; i >= 0; i--) {
    const b = H.buckets[i];
    if (b.t < now - windowMs) break;
    if (b.fail) first = b.t;
    else if (first && b.ok + b.c4xx > 0) break;
  }
  return first || now;
}

const pct = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, c) => a - c);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};

function summary(windowMs, now = Date.now()) {
  const from = now - windowMs;
  const s = { n: 0, ok: 0, c4xx: 0, s5xx: 0, timeout: 0, net: 0, proxy: 0, dn: 0, dfail: 0, lat: [] };
  for (const b of H.buckets) {
    if (b.t + BUCKET_MS <= from) continue;
    for (const k of ['n', 'ok', 'c4xx', 's5xx', 'timeout', 'net', 'proxy', 'dn', 'dfail']) s[k] += b[k];
    s.lat.push(...b.lat);
  }
  const site = s.n - s.proxy; // requests the site itself had a chance to answer
  const failed = s.s5xx + s.timeout + s.net;
  return {
    ...s, site, failed,
    failRate: site ? failed / site : 0,
    p50: pct(s.lat, 0.5), p90: pct(s.lat, 0.9),
  };
}

// up / slow / down / unknown, from the last 2 minutes.
function siteState(now = Date.now()) {
  const s = summary(2 * 60e3, now);
  if (s.site < 3) return 'unknown';
  if (s.failRate >= 0.5) return 'down';
  if (s.failRate >= 0.15 || (s.p50 != null && s.p50 > 5000)) return 'slow';
  return 'up';
}

// Requests from the server's own IP failing too means the site is the problem, not the proxy.
function directFailing(now = Date.now()) {
  const s = summary(60e3, now);
  return s.dn >= 3 && s.dfail / s.dn >= 0.5;
}

// Called every few seconds: opens an incident when the site turns slow or down and
// closes it once the site has been fine for a full minute (so one blip is one incident).
function tick(now = Date.now()) {
  const st = siteState(now);
  if (st === 'down' || st === 'slow') {
    if (!H.open) {
      H.open = { start: firstFailSince(3 * 60e3, now), end: 0, worst: st, s5xx: 0, timeout: 0, net: 0 };
      H.incidents.push(H.open);
      while (H.incidents.length > MAX_INCIDENTS) H.incidents.shift();
    }
    if (st === 'down') H.open.worst = 'down';
    H.okSince = 0;
  } else if (st === 'up' && H.open) {
    if (!H.okSince) H.okSince = now;
    if (now - H.okSince >= 60e3) {
      const s = summary(now - H.open.start + BUCKET_MS, now);
      // It ended with its last failure (the average only notices a while later).
      // A slow spell without failures ends when the site was back to normal.
      const end = H.lastFailAt > H.open.start ? Math.min(H.okSince, H.lastFailAt) : H.okSince;
      Object.assign(H.open, { end, s5xx: s.s5xx, timeout: s.timeout, net: s.net });
      H.open = null;
      H.okSince = 0;
      return 'closed';
    }
  }
  if (H.open) {
    const s = summary(now - H.open.start + BUCKET_MS, now);
    Object.assign(H.open, { s5xx: s.s5xx, timeout: s.timeout, net: s.net });
  }
  return st;
}

const lastAnswerAt = () => {
  for (let i = H.buckets.length - 1; i >= 0; i--) {
    const b = H.buckets[i];
    if (b.ok + b.c4xx > 0) return b.t + BUCKET_MS;
  }
  return 0;
};

module.exports = {
  H, record, summary, siteState, directFailing, tick, lastAnswerAt,
  isOutageError, isSiteAnswer, isProxyError, isTimeout, msgOf,
};
