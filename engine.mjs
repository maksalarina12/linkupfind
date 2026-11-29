// LINKUPFIND resolver engine (shared: local server + Vercel function)
// pure fetch logic, zero dependencies

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
// Datacenter IP (Vercel) sering diarahkan Google ke /sorry. Googlebot UA lolos
// lebih sering untuk halaman Blogger publik, jadi dipakai hanya sebagai retry.
const GOOGLEBOT_UA = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const REFERRER = 'https://www.google.com/';

const MEDIA_RE =
  /\.(mp4|mkv|webm|avi|mov|flv|wmv|ts|m3u8|mp3|m4a|aac|ogg|wav|flac|zip|rar|7z|pdf|epub|apk|exe|iso)(\?|#|$)/i;

const IFRAME_RE = /<iframe[^>]+src=["']([^"']+)["']/gi;
const EMBED_RE = /(?:href|src|data-url|data-src|data-href|data-page|action|formaction|poster|cite)=["']([^"']+)["']/gi;
const META_REFRESH_RE = /<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["']?(\d+)\s*;\s*url=([^"'>]+)/gi;
const JS_LOCATION_RE =
  /(?:window\.|document\.)?location(?:\.href)?\s*=\s*["']([^"']+)["']|(?:window\.|document\.)?location\.(?:replace|assign)\(\s*["']([^"']+)["']|window\.open\(\s*["']([^"']+)["']/gi;

const MAX_FETCH_BUDGET = 14;
const MAX_MINUTES = 90000;

// ---- decoder generik link yang nyembunyiin target di param/base64 ----

function b64tryDecode(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().replace(/\s+/g, '');
  if (s.length < 12 || s.length > 4096) return null;
  const clean = s.replace(/[^A-Za-z0-9+/=]/g, '');
  if (!clean) return null;
  try {
    const padded = clean.endsWith('=') ? clean : clean + '='.repeat((4 - (clean.length % 4)) % 4);
    const bin = atob(padded);
    if (!bin || !/[\x20-\x7e]/.test(bin.slice(0, 12))) return null;
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    let text = new TextDecoder().decode(bytes).trim();
    // string hasil hex-escape (\x..) yang nempel di script: buang prefix \x00 dst
    text = text.replace(/[\x00-\x1f]+/g, ' ');
    return text;
  } catch {
    return null;
  }
}

// safelink blogger (template ecd/dcd): atob(param) -> buang 3 junk di ujung ->
// sisip junk 3 char di tengah -> b64 lagi -> prefix "http"
function dcdDecode(s) {
  if (!s || s.length < 12) return null;
  const inner = s.slice(3, -3);
  if (inner.length < 5) return null;
  const dec = b64tryDecode(inner.slice(0, 3) + inner.slice(6));
  if (!dec) return null;
  // template safelink hasilnya di-prefix "http": "s://x" | "://x" | "//x"
  if (/^(?:s?:?|)\/\//.test(dec)) return 'http' + dec;
  if (/^(?:https?)\/\//i.test(dec)) return dec;
  return null;
}

function extractDecodedUrl(text) {
  if (!text || text.length > 2048 || /\x00/.test(text.slice(0, 4))) return null;
  let m = text.match(/https?:\/\/[^\s"'<>\\)]+/i);
  let url;
  if (m) url = m[0];
  else {
    // pola "http//domain..." hasil decode template safelink
    m = text.match(/(https?)\s*[:|]?\s*(\/\/[^\s"'<>\\)]+)/i);
    if (m) url = `${m[1]}:${m[2]}`;
    // pola "//domain/path" polos (gak punya scheme)
    else if (m = text.match(/^\/\/[a-z0-9][a-z0-9.-]*\.[a-z]{2,}[^\s"'<>\\)]*$/i)) url = `https:${m[0]}`;
    else return null;
  }
  if (['www.google.com', 'favicon.ico'].includes(url)) return null;
  try { if (new URL(url).hostname.endsWith('blogspot.com') && !/[?&]i=/.test(url)) return null; } catch { return null; }
  return normUrl(url);
}

function decodeParamCandidates(url, html) {
  const seen = new Set();
  const out = [];
  const add = (text, kind) => {
    const u = extractDecodedUrl(text);
    if (u && !seen.has(u)) {
      seen.add(u);
      out.push({ u, kind });
    }
  };
  const unwrap = (seed, kind) => {
    const pending = [seed];
    const tried = new Set();
    for (let depth = 0; pending.length && depth < 4; depth++) {
      const value = pending.shift();
      if (!value || tried.has(value)) continue;
      tried.add(value);
      add(value, kind);
      const dc = dcdDecode(value);
      if (dc) add(dc, `${kind}-safelink`);
      const b64 = b64tryDecode(value);
      if (b64 && !tried.has(b64)) {
        add(b64, `${kind}-b64`);
        pending.push(b64);
      }
      const decoded = decodeMaybe(value);
      if (decoded && decoded !== value && !tried.has(decoded)) pending.push(decoded);
    }
  };
  // 1) param query di-encode (base64 / base64+safelink)
  try {
    for (const v of new URL(url).searchParams.values()) {
      unwrap(v, 'param');
    }
  } catch { /* ignore */ }
  // 2) atob("...") literal di dalam script halaman
  if (html) {
    let m;
    const atobRe = /atob\(\s*["']([A-Za-z0-9+/=\\x]{12,}?)["']/g;
    while ((m = atobRe.exec(html))) {
      unwrap(m[1], 'atob');
      if (out.length >= 8) break;
    }

    // Beberapa template Blogger (mis. Neosatsu) menyimpan semua tautan
    // download di JSON JavaScript: {"name":"Gofile","id":"<dcd>"}.
    // Nilai id ini bukan base64 biasa; browser memasukkannya ke Linkuzu
    // dengan btoa(id), lalu Linkuzu menjalankan dcd(id).
    const opaqueIdRe = /\\?["']id\\?["']\s*:\s*\\?["']([A-Za-z0-9+/=]{12,4096})\\?["']/g;
    while ((m = opaqueIdRe.exec(html))) {
      unwrap(m[1], 'script');
      if (out.length >= 40) break;
    }
  }
  return out.slice(0, 40);
}

function rawUrl(raw) {
  raw = raw.trim();
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
  return normUrl(raw);
}

function normUrl(raw, base) {
  try {
    const u = new URL(raw.trim(), base);
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    if (u.protocol === 'http:' && u.hostname === 'localhost') return u.toString();
    u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

function isSameHost(a, b) {
  try {
    return new URL(a).hostname === new URL(b).hostname;
  } catch {
    return false;
  }
}

function isAdNoise(u) {
  try {
    const h = new URL(u).hostname;
    if (/doubleclick|adservice|googleads|googlesyndication|facebook\.com|analytics|scorecardresearch|criteo|taboola|outbrain|effectivecpmnetwork|profitableratecpmnetwork|kindnessmarshalping|omg10\.com|araplhn\.org|abscloud\.org|bauval\.org/i.test(h)) return true;
    return /\/(favicon|logo|sprite|assets|static|images|img)(\/|\.)/i.test(new URL(u).pathname) && !MEDIA_RE.test(new URL(u).pathname.split('/').pop() || '');
  } catch {
    return true;
  }
}

// domain portal/iklan yang jelas bukan target konten: skip crawl sub-step
const NOISE_HOST_RE = /(^|\.)(google|gstatic|googleapis|blogger|facebook|instagr|pinterest|pinimg|bing|microsoft|live|yahoo|doubleclick|adsystem|twitter|x|tiktok)\.(com|net|org|co|io)$/i;

async function fetchPage(url, { head = false, timeout = MAX_MINUTES, ua = UA } = {}) {
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: head ? 'HEAD' : 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': ua,
        Referer: REFERRER,
        Accept: head ? '*/*' : 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
      },
      signal: AbortSignal.timeout(timeout),
    });
    let body = null;
    if (!head) {
      body = await res.text();
      if (body.length > 3_000_000) body = body.slice(0, 3_000_000);
    }
    return { res, body, started, ms: Date.now() - started, error: null };
  } catch (e) {
    return { res: null, body: null, started, ms: Date.now() - started, error: e.message || String(e) };
  }
}

function isGoogleChallenge(r) {
  if (!r || !r.res) return false;
  const loc = r.res.headers.get('location') || '';
  if (/google\.[^/]+\/sorry/i.test(loc)) return true;
  if (r.res.status === 429) return true;
  return !!r.body && /unusual traffic|not a robot|our systems have detected/i.test(r.body.slice(0, 6000));
}

function withMobile(url) {
  try {
    const u = new URL(url);
    if (!u.searchParams.has('m')) u.searchParams.set('m', '1');
    return u.toString();
  } catch {
    return url;
  }
}

// Retry hanya saat Google memblokir IP (umum di Vercel). Tidak dipakai untuk
// halaman biasa agar tidak menambah request tanpa alasan.
async function fetchResilient(url, opts = {}) {
  const first = await fetchPage(url, opts);
  if (!isGoogleChallenge(first)) return first;
  for (const attempt of [
    { u: url, ua: GOOGLEBOT_UA },
    { u: withMobile(url), ua: GOOGLEBOT_UA },
    { u: withMobile(url), ua: UA },
  ]) {
    const r = await fetchPage(attempt.u, { ...opts, ua: attempt.ua });
    if (r.res && !isGoogleChallenge(r)) return r;
  }
  return first;
}

function decodeMaybe(v) {
  if (!v) return null;
  let out = v.trim();
  for (let i = 0; i < 3; i++) {
    try {
      const dec = decodeURIComponent(out);
      if (dec === out) break;
      out = dec;
    } catch {
      break;
    }
  }
  return out;
}

function decodeEntities(v) {
  return v
    .replace(/&amp;/gi, '&').replace(/&#38;/g, '&')
    .replace(/&quot;/gi, '"').replace(/&#34;/g, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>');
}

function unescapeScriptValue(v) {
  return decodeEntities(v)
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\u003[aA]/g, ':')
    .replace(/\\u0026/g, '&')
    .replace(/\\\//g, '/')
    .replace(/\\x2[fF]/g, '/')
    .replace(/\\x3[aA]/g, ':')
    .replace(/\\(["'])/g, '$1');
}

function extractLinks(html, baseUrl) {
  const found = { media: [], candidates: [], iframes: [], metaRefresh: [], jsRedirects: [] };
  const push = (arr, raw, kind) => {
    const dec = decodeMaybe(raw);
    if (!dec || /^\d+\s*;/.test(dec)) return;
    const urls = [dec];
    // param-like redirects: portal.php?url=...&go=http%3A%2F%2F...
    const qs = dec ? [...dec.matchAll(/[?&](?:url|u|go|link|target|r|dest|destination|redirect|to|site)=(https?%3A[^&"']+)/gi)] : [];
    for (const q of qs) {
      const inner = decodeMaybe(decodeURIComponent(q[1]));
      if (inner) urls.push(inner);
    }
    for (const u of urls) {
      const abs = normUrl(u, baseUrl);
      if (!abs || isAdNoise(abs)) continue;
      if (abs.startsWith('data:')) continue;
      // resource bukan halaman: css/js/font & gambar tidak layak jadi step / media
      if (/\.(css|js|mjs|json|woff2?|ttf|otf|svg|jpe?g|png|gif|webp|ico)(\?|#|$)/i.test(abs)) continue;
      arr.push({ u: abs, kind });
    }
  };

  let m;
  EMBED_RE.lastIndex = 0;
  while ((m = EMBED_RE.exec(html))) push(found.media, m[1], 'attribute');
  const PLAIN_MEDIA_RE = /["'(](https?:\/\/[^"'()\s]+?\.(?:mp4|mkv|webm|avi|mov|flv|wmv|ts|m3u8|mp3|m4a|aac|ogg|wav|flac|zip|rar|7z|pdf|epub|apk|exe|iso)[^"'()\s]*)["')]/gi;
  while ((m = PLAIN_MEDIA_RE.exec(html))) push(found.media, m[1], 'plain-src');
  IFRAME_RE.lastIndex = 0;
  while ((m = IFRAME_RE.exec(html))) {
    const abs = normUrl(m[1], baseUrl);
    if (abs) found.iframes.push(abs);
  }
  META_REFRESH_RE.lastIndex = 0;
  while ((m = META_REFRESH_RE.exec(html))) {
    const abs = normUrl(m[2], baseUrl);
    if (abs) found.metaRefresh.push({ u: abs, delay: +m[1] });
  }
  JS_LOCATION_RE.lastIndex = 0;
  while ((m = JS_LOCATION_RE.exec(html))) {
    const abs = normUrl(unescapeScriptValue(m[1] || m[2] || m[3]), baseUrl);
    if (abs) found.jsRedirects.push(abs);
  }

  // URL yang disimpan dalam object/JSON JavaScript dan baru dirender setelah
  // klik/scroll. Batasi pada nama properti bernuansa navigasi agar stylesheet,
  // analytics, dan URL iklan acak tidak memenuhi fetch budget.
  const SCRIPT_URL_RE = /\\?["'](?:url|href|link|target|destination|redirect|download|file|source|src)\\?["']\s*:\s*\\?["']((?:https?:)?(?:\\?\/){2}[^"'<>]+?)\\?["']/gi;
  while ((m = SCRIPT_URL_RE.exec(html))) {
    const raw = unescapeScriptValue(m[1]);
    push(found.candidates, raw.startsWith('//') ? `https:${raw}` : raw, 'script-data');
  }

  const seen = new Set();
  const uniq = (list) => list.filter((x) => (seen.has(x.u) ? false : (seen.add(x.u), true)));
  found.media = uniq(found.media.concat(found.iframes.map((u) => ({ u, kind: 'iframe' }))));
  found.candidates = uniq([
    ...found.candidates,
    ...found.metaRefresh.map((x) => ({ u: x.u, kind: 'meta-refresh' })),
    ...found.jsRedirects.map((u) => ({ u, kind: 'js-redirect' })),
  ]);
  return found;
}

function hopEntry(type, url, { status, ms, note, error } = {}) {
  return { type, url, status, ms, note, error };
}

async function probe(url) {
  let r = await fetchPage(url, { head: true });
  if (r.error || !r.res) r = await fetchPage(url, { head: false, timeout: 30000 });
  if (r.error || !r.res) return { ok: false, error: r.error };
  const ct = r.res.headers.get('content-type') || '';
  const cl = +(r.res.headers.get('content-length') || 0);
  const cr = r.res.headers.get('content-range');
  let size = cl;
  if (cr) {
    const m = cr.match(/\/(\d+)$/);
    if (m) size = +m[1];
  }
  return { ok: true, contentType: ct, size };
}

function fmtSize(bytes) {
  if (!bytes) return null;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, v = bytes;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function isDownloadResponse(res, url = '') {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  const cd = (res.headers.get('content-disposition') || '').toLowerCase();
  return MEDIA_RE.test(url)
    || /^(video|audio)\//.test(ct)
    || /application\/(?:octet-stream|zip|x-rar|x-7z-compressed|pdf|epub|vnd\.android)/.test(ct)
    || /\battachment\b/.test(cd);
}

function detectAccessBlock(res, body = '') {
  const sample = body.slice(0, 750_000);
  const server = res.headers.get('server') || '';
  if (/cf-chl-|challenge-platform|cf-turnstile|just a moment\.\.\.|attention required.*cloudflare/is.test(sample)) {
    return { code: 'browser-challenge', message: 'Cloudflare/browser verification required' };
  }
  if (/g-recaptcha|grecaptcha\.|h-captcha|hcaptcha\.|recaptcha\/api|data-sitekey=["'][^"']+["']/is.test(sample)) {
    return { code: 'captcha', message: 'CAPTCHA requires manual verification' };
  }
  if (/google\.[^/]+\/sorry|unusual traffic|our systems have detected/i.test(sample)) {
    return { code: 'google-challenge', message: 'Google memblokir IP server ini. Jalankan lokal atau ganti jaringan/VPN.' };
  }
  if (/not available in your (?:country|region)|content is not available in your location|geo(?:graphically)?[- ]blocked/is.test(sample)) {
    return { code: 'geo-block', message: 'Destination is restricted by country or region' };
  }
  if (/disable (?:your )?(?:vpn|proxy)|vpn\/proxy detected|anonymous proxy detected/is.test(sample)) {
    return { code: 'vpn-block', message: 'Destination rejected the current VPN or proxy address' };
  }
  if ((res.status === 401 || res.status === 403) && /log[ -]?in|sign[ -]?in|authentication required/is.test(sample)) {
    return { code: 'authentication', message: 'Destination requires an authenticated session' };
  }
  if (res.status === 429 || /rate limit|too many requests/i.test(sample) || /cloudflare/i.test(server) && res.status === 403) {
    return { code: 'rate-limit', message: 'Destination rate-limited or blocked the crawler' };
  }
  return null;
}

async function resolve(inputUrl) {
  const trace = [];
  const errors = [];
  const blockers = [];
  let current = rawUrl(inputUrl);
  if (!current) return { ok: false, error: 'Invalid URL' };

  trace.push(hopEntry('input', current));
  const origin = current;

  let hops = 0;
  let html = null;
  let budget = MAX_FETCH_BUDGET;

  while (budget-- > 0 && hops < 10) {
    const r = await fetchResilient(current);
    if (r.error) {
      trace.push(hopEntry('fetch', current, { error: r.error }));
      errors.push(`Failed fetching ${current}: ${r.error}`);
      break;
    }
    const loc = r.res.headers.get('location');
    if (r.res.status >= 300 && r.res.status < 400 && loc) {
      const next = normUrl(loc, current);
      trace.push(hopEntry('redirect', current, { status: r.res.status, ms: r.ms, note: next ? `→ ${new URL(next).hostname}${new URL(next).pathname}` : 'redirect without location' }));
      if (!next) break;
      current = next;
      hops++;
      continue;
    }
    const ct = r.res.headers.get('content-type') || '';
    trace.push(hopEntry('page', current, { status: r.res.status, ms: r.ms, note: ct }));
    if (!ct.startsWith('text/html') && !ct.startsWith('application/xhtml')) {
      if (isDownloadResponse(r.res, current)) {
        return { ok: true, input: inputUrl, trace, media: [{ url: current, contentType: ct, size: fmtSize(+r.res.headers.get('content-length') || 0) }], errors };
      }
      errors.push(`Page is not HTML (${ct}) and not a direct media file.`);
      break;
    }
    html = r.body;
    const blocker = detectAccessBlock(r.res, html);
    if (blocker) {
      blockers.push({ ...blocker, url: current });
      trace.push(hopEntry('blocked', current, { status: r.res.status, note: blocker.message }));
    }
    break;
  }

  if (!html) return { ok: true, input: inputUrl, trace, primary: current !== origin ? current : null, media: [], links: [], errors };

  const chainEnd = current;
  let primary = null;
  const page = extractLinks(html, current);
  const paramLinks = decodeParamCandidates(current, html);
  const queue = [
    ...paramLinks.filter((c) => !isAdNoise(c.u)).map((c) => ({ u: c.u, kind: c.kind })),
    ...page.media.filter((md) => !isAdNoise(md.u)).map((md) => ({ u: md.u })),
    ...page.candidates.filter((c) => !isAdNoise(c.u)),
  ];
  const visited = new Set([current]);
  const t0 = Date.now();
  const BUDGET_MS = 120_000;
  let depth = 0;

  const allMedia = new Map();
  const resolvedLinks = new Set(paramLinks.map((c) => c.u));

  while (budget-- > 0 && depth < 6 && Date.now() - t0 < BUDGET_MS) {
    const candidate = queue.shift();
    if (!candidate) break;
    if (allMedia.has(candidate.u) || visited.has(candidate.u)) continue;
    visited.add(candidate.u);
    let hn = null;
    try { hn = new URL(candidate.u).hostname; } catch { continue; }
    if (NOISE_HOST_RE.test(hn)) continue;

    // if candidate itself looks like a media file, verify
    if (MEDIA_RE.test(new URL(candidate.u).pathname)) {
      const p = await probe(candidate.u);
      if (p.ok) {
        allMedia.set(candidate.u, { url: candidate.u, contentType: p.contentType.split(';')[0], size: fmtSize(p.size) });
        trace.push(hopEntry('media', candidate.u, { note: p.contentType }));
        continue;
      }
      trace.push(hopEntry('media-fail', candidate.u, { error: p.error }));
      continue;
    }

    const r = await fetchResilient(candidate.u);
    if (r.error) {
      trace.push(hopEntry('step', candidate.u, { error: r.error }));
      continue;
    }
    const loc = r.res.headers.get('location');
    if (r.res.status >= 300 && r.res.status < 400 && loc) {
      const next = normUrl(loc, candidate.u);
      trace.push(hopEntry('redirect', candidate.u, { status: r.res.status, ms: r.ms, note: next ? `→ ${new URL(next).hostname}` : '' }));
      if (next) {
        resolvedLinks.add(next);
        queue.unshift({ u: next, kind: 'redirect' });
      }
      continue;
    }
    const ct = r.res.headers.get('content-type') || '';
    trace.push(hopEntry('step', candidate.u, { status: r.res.status, ms: r.ms, note: ct.split(';')[0] }));
    const blocker = detectAccessBlock(r.res, r.body || '');
    if (blocker) {
      blockers.push({ ...blocker, url: candidate.u });
      trace.push(hopEntry('blocked', candidate.u, { status: r.res.status, note: blocker.message }));
      continue;
    }
    if (isDownloadResponse(r.res, candidate.u)) {
      allMedia.set(candidate.u, {
        url: candidate.u,
        contentType: ct.split(';')[0],
        size: fmtSize(+r.res.headers.get('content-length') || 0),
      });
      continue;
    }
    if (/^param-/.test(candidate.kind) && !primary && ct.startsWith('text/html')) primary = candidate.u;
    if (/^(?:text\/html|application\/xhtml|application\/json|text\/plain|application\/xml|text\/xml)/i.test(ct)) {
      const sub = extractLinks(r.body, candidate.u);
      const subParams = decodeParamCandidates(candidate.u, r.body);
      queue.unshift(...subParams.filter((c) => !isAdNoise(c.u)).map((c) => ({ u: c.u, kind: c.kind })));
      const mediaFirst = sub.media
        .filter((md) => !allMedia.has(md.u) && !isAdNoise(md.u))
        .map((md) => ({ u: md.u }));
      queue.unshift(...mediaFirst);
      for (const c of sub.candidates) {
        if (!isAdNoise(c.u) && (isSameHost(c.u, candidate.u) || queue.length < 8)) queue.push(c);
      }
      depth++;
    }
  }

  // media yang tak sempat diverifikasi (budget habis)
  const unverified = [];
  for (const md of page.media) {
    if (allMedia.has(md.u)) continue;
    if (MEDIA_RE.test(new URL(md.u).pathname) && !isAdNoise(md.u)) unverified.push({ url: md.u, contentType: null, size: null });
    if (allMedia.size + unverified.length >= 25) break;
  }

  // urutkan: video/audio/arsip dulu, gambar & lainnya belakangan
  const rank = (ct) => {
    const t = ct || '';
    if (/^(video|audio)\//.test(t) || /mp4|mkv|webm|mp3|zip|rar|7z|apk/i.test(t)) return 0;
    if (/image\//.test(t)) return 2;
    return 1;
  };
  const merged = [...allMedia.values(), ...unverified].slice(0, 25);
  merged.sort((a, b) => rank(a.contentType) - rank(b.contentType) || (b.contentType ? 1 : 0) - (a.contentType ? 1 : 0));

  return {
    ok: true,
    input: inputUrl,
    trace,
    primary: primary || (merged.length || chainEnd === origin ? null : chainEnd),
    media: merged,
    links: [...resolvedLinks, ...page.candidates.map((c) => c.u)]
      .filter((u) => !isSameHost(u, inputUrl) && !isAdNoise(u))
      .slice(0, 25),
    blockers,
    errors,
  };
}


export { resolve };
