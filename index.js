require('dotenv').config();

const express = require('express');
const compression = require('compression');
const { getSubtitles, downloadSubtitle, cacheStats } = require('./src/scraper');
const { scoreMatch } = require('./src/matching');
const { LOGO_SVG, BACKGROUND_SVG, landingPageHtml, getLogoPng, getBackgroundPng } = require('./src/landing');

const app = express();
// Compress JSON/HTML responses, but NOT subtitle downloads: Stremio's actual
// video/subtitle-fetching engine (particularly on mobile) doesn't reliably
// handle Content-Encoding: gzip on subtitle files — it can fail to parse the
// file silently (selectable in the CC menu, but nothing displays) rather
// than erroring loudly. Safer to serve those uncompressed.
app.use(
  compression({
    filter: (req, res) => {
      if (req.path.startsWith('/download/')) return false;
      return compression.filter(req, res);
    },
  })
);
const PORT = process.env.PORT || 7000;
const PUBLIC_URL = process.env.PUBLIC_URL || `http://127.0.0.1:${PORT}`;

// --- crash resilience ---------------------------------------------------
// A single bad response from greeksubs.net, or a bug in a request handler,
// should never take the whole server down while your family is watching
// something. Every route below already wraps its logic in try/catch, but
// these are a last-resort safety net for anything that slips through
// (e.g. an error thrown outside a request, or an unhandled promise).
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
  // Deliberately NOT exiting the process here — for a shared family server,
  // staying up (even after logging an unexpected error) beats going down.
});

const manifest = {
  id: 'community.greeksubs.net',
  version: '1.3.0',
  name: 'greeksubs.net',
  description:
    'Greek subtitles for movies and series, scraped live from greeksubs.net. Results are ranked by how well the release matches what you\'re actually playing (resolution/source/codec), not just download count.',
  logo: `${PUBLIC_URL}/assets/logo.png`,
  background: `${PUBLIC_URL}/assets/background.png`,
  resources: ['subtitles'],
  types: ['movie', 'series'],
  idPrefixes: ['tt'],
  catalogs: [],
  behaviorHints: {
    configurable: false,
    p2p: false,
  },
};

app.disable('x-powered-by');
app.set('trust proxy', true); // correct client IPs when hosted behind nginx/Cloudflare/etc.

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  next();
});

app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.originalUrl}`);
  next();
});

app.get('/manifest.json', (req, res) => {
  res.json(manifest);
});

// Lightweight health check for uptime monitors (UptimeRobot, systemd, a
// docker HEALTHCHECK, etc.) and for quickly eyeballing cache/concurrency
// state while family members are using it.
app.get('/health', (req, res) => {
  res.json({ status: 'ok', uptimeSeconds: Math.round(process.uptime()), ...cacheStats() });
});

// Stremio calls: /subtitles/movie/tt1234567.json
//                /subtitles/series/tt1234567:1:2.json
//                /subtitles/series/tt1234567:1:2/filename=....&videoHash=....json
//                                                 ^^ extra path segment with player metadata
app.get(/^\/subtitles\/([a-z]+)\/([^/]+)(?:\/(.*))?$/, async (req, res) => {
  try {
    const type = req.params[0];
    const idParam = req.params[1].replace(/\.json$/, '');
    const [imdbId, seasonStr, episodeStr] = decodeURIComponent(idParam).split(':');
    const season = seasonStr ? parseInt(seasonStr, 10) : null;
    const episode = episodeStr ? parseInt(episodeStr, 10) : null;

    // Stremio appends player metadata as an extra path segment, e.g.
    // "filename=Show.S03E01...mkv&videoSize=...&videoHash=....json" — pull the
    // filename out (if present) so we can rank subtitle releases by how well
    // they match what's actually playing (resolution/source/codec), the same
    // way premium subtitle addons rank by moviehash/release similarity.
    let requestedFilename = '';
    const extraRaw = (req.params[2] || '').replace(/\.json$/, '');
    for (const pair of extraRaw.split('&')) {
      const [k, v] = pair.split('=');
      if (k === 'filename' && v) {
        requestedFilename = decodeURIComponent(v);
        break;
      }
    }

    const { secCode, items, itemId } = await getSubtitles(type, imdbId, season, episode);

    if (!secCode || !items.length) {
      return res.json({ subtitles: [] });
    }

    const subtitles = items
      .map((item) => ({ ...item, matchScore: scoreMatch(item.filename, requestedFilename) }))
      // Best release match first; ties broken by community download count.
      .sort((a, b) => b.matchScore - a.matchScore || b.downloads - a.downloads)
      .map((item) => {
        const q = new URLSearchParams({
          itemId,
          rawLang: item.rawLang,
          filename: item.filename,
        }).toString();
        return {
          id: item.id,
          lang: item.lang,
          url: `${PUBLIC_URL}/download/${encodeURIComponent(item.id)}.srt?${q}`,
        };
      });

    res.json({
      subtitles,
      // Tells Stremio's own client to cache this result client-side, so
      // reopening the same episode doesn't even hit our server again within
      // this window — the single biggest lever for perceived "speed."
      // https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/api/requests/defineSubtitlesHandler.md
      cacheMaxAge: 3600, // 1h: Stremio treats this as fully fresh
      staleRevalidate: 6 * 3600, // 6h: serve stale while refetching in background
      staleError: 24 * 3600, // 24h: if we're down, keep serving the last good result
    });
  } catch (err) {
    // Never let a scraping failure surface as a 500 to Stremio — an empty
    // list just means "no subtitles found this time," which Stremio handles
    // gracefully, whereas an error response can make the whole subtitle
    // menu look broken to whoever's watching.
    console.error('subtitles error:', err.message);
    res.json({ subtitles: [] });
  }
});

// Proxy route: performs the real GET(gate)+POST dance against greeksubs.net
// live (or serves from cache), then streams the resulting .srt bytes back
// to whoever asked (Stremio).
app.get('/download/:subId.srt', async (req, res) => {
  try {
    const { subId } = req.params;
    const { itemId, rawLang, filename } = req.query;
    if (!itemId || !filename) {
      return res.status(400).send('Missing itemId/filename');
    }

    const { buffer, contentType, filename: outName } = await downloadSubtitle({
      itemId,
      subId,
      rawLang,
      filename,
    });

    res.setHeader(
      'Content-Type',
      contentType.includes('text') ? 'text/plain; charset=utf-8' : contentType
    );
    res.setHeader('Content-Disposition', `attachment; filename="${outName}"`);
    res.send(buffer);
  } catch (err) {
    console.error('download error:', err.message);
    res.status(502).send('Failed to fetch subtitle from greeksubs.net');
  }
});

// Self-hosted branding assets (referenced from the manifest above) so we're
// not dependent on greeksubs.net's tiny 32x32 favicon for how the addon
// looks in Stremio's addon card/catalog.
app.get('/assets/logo.svg', (req, res) => {
  res.setHeader('Content-Type', 'image/svg+xml');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(LOGO_SVG);
});
app.get('/assets/background.svg', (req, res) => {
  res.setHeader('Content-Type', 'image/svg+xml');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(BACKGROUND_SVG);
});
// Stremio's manifest logo/background fields require PNG, not SVG — some
// clients silently fall back to a generic icon if given SVG. These are
// rasterized from the SVG source above and cached in memory after first use.
app.get('/assets/logo.png', async (req, res) => {
  try {
    const buf = await getLogoPng();
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(buf);
  } catch (err) {
    console.error('logo.png error:', err.message);
    res.status(500).end();
  }
});
app.get('/assets/background.png', async (req, res) => {
  try {
    const buf = await getBackgroundPng();
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(buf);
  } catch (err) {
    console.error('background.png error:', err.message);
    res.status(500).end();
  }
});
app.get('/favicon.ico', (req, res) => {
  res.setHeader('Content-Type', 'image/svg+xml');
  res.send(LOGO_SVG);
});

app.get('/', (req, res) => {
  const hostForDeepLink = PUBLIC_URL.replace(/^https?:\/\//, '');
  res.send(
    landingPageHtml({
      publicUrl: PUBLIC_URL,
      manifestUrl: `${PUBLIC_URL}/manifest.json`,
      stremioDeepLink: `stremio://${hostForDeepLink}/manifest.json`,
    })
  );
});

app.use((req, res) => {
  res.status(404).json({ error: 'not found' });
});

const server = app.listen(PORT, () => {
  console.log('─────────────────────────────────────────────────────');
  console.log(`greeksubs.net addon running`);
  console.log(`  Local:   http://127.0.0.1:${PORT}/manifest.json`);
  console.log(`  Install: ${PUBLIC_URL}/manifest.json`);
  console.log('  ^ Use the "Install" URL above in every Stremio device.');
  console.log('    If a device already has a different port saved, remove');
  console.log('    that old install and re-add it with this exact URL.');
  console.log('─────────────────────────────────────────────────────');
});

// Prevent a slow/hanging client (or a stalled greeksubs.net response) from
// pinning a connection open indefinitely and slowly starving the server
// under concurrent family usage.
server.requestTimeout = 30_000;
server.headersTimeout = 35_000;
server.keepAliveTimeout = 20_000;

// Graceful shutdown so a `systemctl restart` / `docker stop` doesn't just
// hard-kill in-flight requests.
function shutdown(signal) {
  console.log(`Received ${signal}, shutting down gracefully...`);
  server.close(() => {
    console.log('Server closed.');
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
