const fetch = require('node-fetch');
const cheerio = require('cheerio');
const NodeCache = require('node-cache');
const pLimit = require('p-limit');
const iconv = require('iconv-lite');
const { toStremioLang } = require('./langs');

const BASE = 'https://greeksubs.net';

const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 15000);
const MAX_CONCURRENT_REQUESTS = Number(process.env.MAX_CONCURRENT_REQUESTS || 3);
const MAX_RETRIES = 2;

// This addon is Greek-subs-focused. Default to Greek only, but leave a way
// to widen it via env var without touching code, e.g. LANGS=el,en
const WANTED_LANGS = (process.env.LANGS || 'el')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

// Cache HTML pages briefly to avoid hammering greeksubs.net when several
// people (or Stremio's own retries) re-query the same title in a short window.
const pageCache = new NodeCache({ stdTTL: 60 * 10 }); // 10 minutes

// Cache the actual downloaded subtitle bytes. This is the big win for family
// sharing: if two people watch the same episode, the second person gets an
// instant cached response instead of us re-running the whole scrape+POST
// dance against greeksubs.net again.
const subtitleCache = new NodeCache({ stdTTL: 60 * 60 * 6 }); // 6 hours

// Every outbound request to greeksubs.net goes through this limiter so a
// burst of family members clicking play at once can't hammer the site into
// rate-limiting or blocking our server's IP.
const limit = pLimit(MAX_CONCURRENT_REQUESTS);

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml',
  'Accept-Language': 'el,en;q=0.8',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Some older subtitle uploads on Greek sites are saved in the legacy
// windows-1253 codepage instead of UTF-8 (a very common source of garbled/
// "mojibake" Greek text in players). We detect this by round-tripping the
// buffer through UTF-8: if it doesn't survive intact, it's not valid UTF-8,
// so we re-decode it as windows-1253 and re-encode as proper UTF-8.
function normalizeToUtf8(buffer) {
  const roundTrip = Buffer.from(buffer.toString('utf8'), 'utf8');
  if (Buffer.compare(roundTrip, buffer) === 0) {
    return buffer; // already valid UTF-8, leave untouched
  }
  try {
    const text = iconv.decode(buffer, 'windows-1253');
    return Buffer.from(text, 'utf8');
  } catch {
    return buffer; // fall back to original bytes if conversion itself fails
  }
}

// Wraps node-fetch with a hard timeout so a slow/unresponsive greeksubs.net
// can never hang a request (and by extension a Stremio player) forever.
async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Retries transient failures (timeouts, network errors, 5xx) with backoff.
// Does NOT retry 4xx, since that's usually us being wrong, not the site being flaky.
async function withRetry(fn, label) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const status = err.status;
      const isClientError = status && status >= 400 && status < 500;
      if (isClientError || attempt === MAX_RETRIES) break;
      await sleep(500 * (attempt + 1));
    }
  }
  console.error(`[scraper] ${label} failed after retries:`, lastErr.message);
  throw lastErr;
}

// Every outbound network call funnels through here: concurrency-limited,
// timed out, and retried.
function guardedFetch(url, options) {
  return limit(() =>
    withRetry(async () => {
      const res = await fetchWithTimeout(url, options);
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} for ${url}`);
        err.status = res.status;
        throw err;
      }
      return res;
    }, url)
  );
}

// --- tiny manual cookie jar (node-fetch doesn't do this for us) ---
function parseSetCookie(res) {
  const raw = res.headers.raw ? res.headers.raw()['set-cookie'] : null;
  if (!raw) return {};
  const jar = {};
  raw.forEach((line) => {
    const [pair] = line.split(';');
    const idx = pair.indexOf('=');
    if (idx === -1) return;
    jar[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  });
  return jar;
}

function cookieHeader(jar) {
  return Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

async function fetchHtml(url) {
  const cached = pageCache.get(url);
  if (cached) return cached;

  const res = await guardedFetch(url, { headers: HEADERS, redirect: 'follow' });
  const html = await res.text();
  pageCache.set(url, html);
  return html;
}

// Like fetchHtml, but also returns the session cookie jar so callers can
// carry it into the follow-up /dll/... POST. Not cached, since we want a
// fresh session for each download.
async function fetchHtmlWithCookies(url, jar = {}) {
  const res = await guardedFetch(url, {
    headers: { ...HEADERS, ...(Object.keys(jar).length ? { Cookie: cookieHeader(jar) } : {}) },
    redirect: 'follow',
  });
  const newJar = { ...jar, ...parseSetCookie(res) };
  const html = await res.text();
  return { html, jar: newJar, status: res.status };
}

// The site doesn't care about the slug in /view/{id}/{slug}, only the {id}.
function viewUrl(id) {
  return `${BASE}/view/${id}/x`;
}

/**
 * The site does NOT serve the subtitle from a plain GET. The real flow is:
 *   1. GET  /view/{itemId}/...          -> session cookie + secCode
 *   2. GET  /dll/{subId}/{delay}/{secCode}  -> the "gate" page, sets/refreshes cookie
 *   3. POST /dll/{subId}/{delay}/{secCode}  -> body: langcode, uid, output, dll=1
 *      -> this response body IS the .srt file
 * We re-run steps 1-3 fresh every time (no HTML caching here) since the
 * session cookie and secCode appear to be short-lived / page-bound. The
 * *result* (final subtitle bytes) IS cached separately, see subtitleCache above.
 */
async function downloadSubtitleLive({ itemId, subId, rawLang, filename, delay = 0 }) {
  // Step 1: ONE cookie-tracked fetch of the view page, so the secCode we parse
  // out of it is guaranteed to belong to the same session as the cookie jar.
  const { html: landingHtml, jar: jar1 } = await fetchHtmlWithCookies(viewUrl(itemId));
  const { secCode } = parseSubtitlePage(landingHtml);
  if (!secCode) throw new Error('No secCode found on view page');

  const gateUrl = `${BASE}/dll/${subId}/${delay}/${secCode}`;

  // Step 2: GET the gate page (may refresh the cookie)
  const { jar: jar2 } = await fetchHtmlWithCookies(gateUrl, jar1);

  // Step 3: POST the actual download request
  const outputName = filename.toLowerCase().endsWith('.srt') ? filename : `${filename}.srt`;
  const body = new URLSearchParams({
    langcode: rawLang || 'el',
    uid: itemId,
    output: outputName,
    dll: '1',
  }).toString();

  const res = await guardedFetch(gateUrl, {
    method: 'POST',
    headers: {
      ...HEADERS,
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: BASE,
      Referer: gateUrl,
      Cookie: cookieHeader(jar2),
    },
    body,
    redirect: 'follow',
  });

  let buffer = await res.buffer();
  const contentType = res.headers.get('content-type') || 'text/plain; charset=utf-8';

  // If greeksubs.net rejects the POST for any reason it tends to just render
  // the normal HTML page again rather than returning an HTTP error. Catch
  // that case explicitly so we don't hand Stremio a fake ".srt" full of HTML.
  const preview = buffer.slice(0, 200).toString('utf8').trimStart();
  if (preview.startsWith('<!DOCTYPE') || preview.startsWith('<html')) {
    throw new Error(
      `Got an HTML page back instead of a subtitle file for ${subId} (session/secCode mismatch or login required)`
    );
  }

  // Some individual uploads on greeksubs.net are themselves corrupted —
  // confirmed by reproducing this against the live site: the server returns
  // a correctly-sized but entirely zero-byte file, and manually downloading
  // that same subtitle through a browser fails identically. Nothing wrong
  // on our end in that case; we just fail cleanly instead of handing Stremio
  // a "successful" but silent/broken subtitle.
  if (buffer.length === 0 || buffer.every((b) => b === 0)) {
    throw new Error(
      `Subtitle ${subId} appears to be corrupted/empty on greeksubs.net itself (not an addon bug) — try a different upload for this title`
    );
  }

  buffer = normalizeToUtf8(buffer);

  return { buffer, contentType, filename: outputName };
}

// Public entrypoint: checks the subtitle-content cache first (big win when
// multiple family members hit the same episode), otherwise does the live
// 3-step flow and caches the result.
async function downloadSubtitle(params) {
  const cacheKey = `${params.itemId}:${params.subId}:${params.rawLang}`;
  const cached = subtitleCache.get(cacheKey);
  if (cached) return cached;

  const result = await withRetry(() => downloadSubtitleLive(params), `download ${params.subId}`);
  subtitleCache.set(cacheKey, result);
  return result;
}

// Parses secCode + all subtitle rows present on a /view/{id}/... page.
function parseSubtitlePage(html) {
  const $ = cheerio.load(html);
  const secCode = $('#secCode').attr('value');

  const items = [];
  $('table[id$="Sub"]').each((_, table) => {
    const tableId = $(table).attr('id') || ''; // e.g. "elSub", "enSub"
    const langCodeGuess = tableId.replace(/Sub$/, '');
    if (langCodeGuess && !WANTED_LANGS.includes(langCodeGuess.toLowerCase())) return;

    $(table)
      .find('tbody tr')
      .each((__, tr) => {
        const tds = $(tr).find('td');
        if (tds.length < 7) return;

        const langImgAlt = $(tds[1]).find('img').attr('alt') || langCodeGuess;
        if (langImgAlt && !WANTED_LANGS.includes(langImgAlt.toLowerCase())) return;
        const btnOnclick = $(tds[4]).find('button').attr('onclick') || '';
        const match = btnOnclick.match(/downloadMe\('([^']+)'\)/);
        const subId = match ? match[1] : null;
        if (!subId) return;

        const downloadsText = $(tds[5]).text().trim().replace(/[.,]/g, '');
        const filename = $(tds[6]).text().trim();
        const uploader = $(tds[7]).find('.userNameBox').text().trim();
        const date = $(tds[7]).find('.dateBox').text().trim();

        items.push({
          id: subId,
          lang: toStremioLang(langImgAlt),
          rawLang: langImgAlt, // needed verbatim for the download POST's langcode field
          filename,
          downloads: parseInt(downloadsText, 10) || 0,
          uploader,
          date,
        });
      });
  });

  return { secCode, items };
}

// True if this /view/ page is a "show" landing page with Season tabs
// (id="sessaonN") rather than a single movie/episode page with a subtitle table.
function isShowLandingPage($) {
  return $('[id^="sessaon"]').length > 0;
}

// Given a show's landing page HTML, find the /view/... URL for a specific
// season+episode by matching the anchor text pattern used on the site.
function findEpisodeViewUrl(html, season, episode) {
  const $ = cheerio.load(html);
  const seasonTab = $(`#sessaon${season}`);
  if (!seasonTab.length) return null;

  let found = null;
  const episodeRe = new RegExp(`Season ${season} Episode ${episode}\\b`, 'i');
  seasonTab.find('a').each((_, a) => {
    const text = $(a).text().trim();
    if (episodeRe.test(text)) {
      found = $(a).attr('href');
    }
  });
  return found;
}

/**
 * Resolve subtitles for a Stremio request.
 * @param {'movie'|'series'} type
 * @param {string} imdbId  e.g. "tt11198330"
 * @param {number|null} season
 * @param {number|null} episode
 */
async function getSubtitles(type, imdbId, season, episode) {
  const landingHtml = await fetchHtml(viewUrl(imdbId));
  const $ = cheerio.load(landingHtml);

  let targetHtml = landingHtml;
  let itemId = imdbId;

  if (type === 'series') {
    if (isShowLandingPage($)) {
      if (season == null || episode == null) return { secCode: null, items: [], itemId };
      const epUrl = findEpisodeViewUrl(landingHtml, season, episode);
      if (!epUrl) return { secCode: null, items: [], itemId };
      const fullUrl = epUrl.startsWith('http') ? epUrl : `${BASE}${epUrl}`;
      targetHtml = await fetchHtml(fullUrl);
      // extract the id segment from .../view/{id}/{slug}
      const idMatch = fullUrl.match(/\/view\/([^/]+)\//);
      if (idMatch) itemId = decodeURIComponent(idMatch[1]);
    }
    // else: the imdbId Stremio gave us already points straight at the episode page
  }

  const parsed = parseSubtitlePage(targetHtml);
  return { ...parsed, itemId };
}

function cacheStats() {
  return {
    pageCache: pageCache.getStats(),
    subtitleCache: subtitleCache.getStats(),
    concurrency: { active: limit.activeCount, pending: limit.pendingCount, max: MAX_CONCURRENT_REQUESTS },
  };
}

module.exports = {
  getSubtitles,
  downloadSubtitle,
  fetchHtml,
  viewUrl,
  parseSubtitlePage,
  findEpisodeViewUrl,
  isShowLandingPage,
  cacheStats,
};
