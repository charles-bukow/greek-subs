// Self-hosted branding assets + the landing page HTML. Kept as plain strings
// (no template engine needed for one page) so the whole addon stays a
// single dependency-light Node app.

const sharp = require('sharp');

const BLUE = '#0D5EAF';
const BLUE_DARK = '#0A4A8C';

// Square logo Stremio shows in the addon card / catalog. Greek-flag-striped
// background with a simple "CC" subtitle glyph — legible even shrunk small.
const LOGO_SVG = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <defs>
    <clipPath id="r"><rect width="256" height="256" rx="40"/></clipPath>
  </defs>
  <g clip-path="url(#r)">
    ${Array.from({ length: 9 })
      .map(
        (_, i) =>
          `<rect x="0" y="${i * (256 / 9)}" width="256" height="${256 / 9}" fill="${
            i % 2 === 0 ? BLUE : '#ffffff'
          }"/>`
      )
      .join('')}
    <rect x="18" y="18" width="220" height="220" rx="28" fill="${BLUE_DARK}"/>
    <!-- subtitle-bars glyph: reads clearly even shrunk to favicon size -->
    <rect x="52" y="96" width="152" height="18" rx="9" fill="#ffffff"/>
    <rect x="52" y="128" width="100" height="18" rx="9" fill="#ffffff"/>
    <rect x="52" y="160" width="130" height="18" rx="9" fill="#ffffff" opacity="0.85"/>
  </g>
</svg>`.trim();

// Wide background banner shown behind the addon's detail view in Stremio.
const BACKGROUND_SVG = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 256">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${BLUE_DARK}"/>
      <stop offset="100%" stop-color="${BLUE}"/>
    </linearGradient>
  </defs>
  <rect width="1024" height="256" fill="url(#g)"/>
  <g opacity="0.15">
    ${Array.from({ length: 6 })
      .map((_, i) => `<circle cx="${120 + i * 160}" cy="${60 + (i % 2) * 140}" r="70" fill="#fff"/>`)
      .join('')}
  </g>
  <text x="50%" y="52%" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif"
        font-size="64" font-weight="700" fill="#ffffff">greeksubs.net</text>
  <text x="50%" y="72%" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif"
        font-size="26" fill="#e8f0fb">Greek subtitles for Stremio</text>
</svg>`.trim();

// Stremio's manifest spec requires PNG for logo/background (SVG isn't
// reliably rendered by all Stremio clients — it can silently fall back to a
// generic placeholder icon instead). We keep the SVG as the source of truth
// for crisp scaling, and rasterize it to PNG once, in memory, for the
// manifest to point at.
let logoPngPromise = null;
let backgroundPngPromise = null;

function getLogoPng() {
  if (!logoPngPromise) {
    logoPngPromise = sharp(Buffer.from(LOGO_SVG)).resize(256, 256).png().toBuffer();
  }
  return logoPngPromise;
}

function getBackgroundPng() {
  if (!backgroundPngPromise) {
    backgroundPngPromise = sharp(Buffer.from(BACKGROUND_SVG)).resize(1024, 256).png().toBuffer();
  }
  return backgroundPngPromise;
}

function landingPageHtml({ publicUrl, manifestUrl, stremioDeepLink }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>greeksubs.net — Stremio Addon</title>
<link rel="icon" href="/assets/logo.svg" type="image/svg+xml" />
<style>
  :root {
    --blue: ${BLUE};
    --blue-dark: ${BLUE_DARK};
    --bg: #0f1420;
    --card: #161d2e;
    --text: #e8ecf5;
    --muted: #92a0bb;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, "Segoe UI", Roboto, Arial, sans-serif;
    background: radial-gradient(1200px 600px at 50% -10%, #16223f 0%, var(--bg) 60%);
    color: var(--text);
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }
  .card {
    width: 100%;
    max-width: 560px;
    background: var(--card);
    border: 1px solid rgba(255,255,255,0.06);
    border-radius: 20px;
    padding: 36px 32px;
    box-shadow: 0 20px 60px rgba(0,0,0,0.4);
  }
  .logo-row { display: flex; align-items: center; gap: 16px; margin-bottom: 20px; }
  .logo-row img { width: 56px; height: 56px; border-radius: 14px; }
  h1 { margin: 0; font-size: 22px; }
  .stripe { height: 4px; border-radius: 4px; background: linear-gradient(90deg, var(--blue), #fff 50%, var(--blue) 100%); opacity: 0.5; margin: 0 0 24px; }
  p.tagline { color: var(--muted); margin: 0 0 28px; line-height: 1.5; }
  .btn {
    display: block;
    text-align: center;
    text-decoration: none;
    padding: 14px 20px;
    border-radius: 12px;
    font-weight: 600;
    font-size: 15px;
    margin-bottom: 12px;
    transition: transform 0.15s ease, opacity 0.15s ease;
  }
  .btn:active { transform: scale(0.98); }
  .btn-primary { background: var(--blue); color: #fff; }
  .btn-primary:hover { opacity: 0.9; }
  .btn-secondary { background: rgba(255,255,255,0.06); color: var(--text); border: 1px solid rgba(255,255,255,0.1); cursor: pointer; }
  .btn-secondary:hover { background: rgba(255,255,255,0.1); }
  .url-box {
    font-family: ui-monospace, Consolas, monospace;
    font-size: 12.5px;
    color: var(--muted);
    background: rgba(255,255,255,0.04);
    border-radius: 10px;
    padding: 10px 12px;
    word-break: break-all;
    margin-bottom: 14px;
  }
  .deeplink-note {
    font-size: 12px;
    color: var(--muted);
    background: rgba(255,190,60,0.08);
    border: 1px solid rgba(255,190,60,0.2);
    border-radius: 10px;
    padding: 10px 12px;
    line-height: 1.5;
    margin-bottom: 20px;
  }
  .deeplink-note code {
    background: rgba(255,255,255,0.08);
    padding: 1px 5px;
    border-radius: 4px;
  }
  .stats {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 10px;
    margin-top: 24px;
  }
  .stat {
    background: rgba(255,255,255,0.04);
    border-radius: 12px;
    padding: 12px;
    text-align: center;
  }
  .stat .value { font-size: 18px; font-weight: 700; }
  .stat .label { font-size: 11px; color: var(--muted); margin-top: 2px; }
  .footnote { color: var(--muted); font-size: 12px; margin-top: 24px; line-height: 1.5; text-align: center; }
</style>
</head>
<body>
  <div class="card">
    <div class="logo-row">
      <img src="/assets/logo.svg" alt="logo" />
      <div>
        <h1>greeksubs.net</h1>
        <div style="color: var(--muted); font-size: 13px;">Unofficial Greek subtitles addon</div>
      </div>
    </div>
    <div class="stripe"></div>
    <p class="tagline">Fetches Greek subtitles from greeksubs.net directly inside Stremio — ranked by release match, cached for speed.</p>

    <a class="btn btn-primary" href="${stremioDeepLink}">➕ Add to Stremio</a>
    <button class="btn btn-secondary" onclick="copyUrl()">📋 Copy manifest URL</button>
    <div class="url-box" id="manifestUrl">${manifestUrl}</div>
    <div class="deeplink-note">
      ⚠️ The "Add to Stremio" button can fail for local/LAN addons (some
      Stremio versions force <code>https</code> and drop custom ports). If it
      fails: copy the URL above, open Stremio → <b>Addons</b> → paste it into
      the search bar → <b>Install</b>. That method always works.
    </div>

    <div class="stats" id="stats">
      <div class="stat"><div class="value" id="s-uptime">–</div><div class="label">Uptime</div></div>
      <div class="stat"><div class="value" id="s-cache">–</div><div class="label">Cache hits</div></div>
      <div class="stat"><div class="value" id="s-status">–</div><div class="label">Status</div></div>
    </div>

    <div class="footnote">
      Not affiliated with greeksubs.net. Self-hosted at ${publicUrl}.
    </div>
  </div>

  <script>
    function copyUrl() {
      navigator.clipboard.writeText(document.getElementById('manifestUrl').textContent.trim())
        .then(() => alert('Manifest URL copied!'));
    }
    fetch('/health').then(r => r.json()).then(d => {
      const mins = Math.floor(d.uptimeSeconds / 60);
      const hrs = Math.floor(mins / 60);
      document.getElementById('s-uptime').textContent = hrs > 0 ? hrs + 'h ' + (mins % 60) + 'm' : mins + 'm';
      const hits = (d.pageCache?.hits || 0) + (d.subtitleCache?.hits || 0);
      document.getElementById('s-cache').textContent = hits;
      document.getElementById('s-status').textContent = '🟢 Online';
    }).catch(() => {
      document.getElementById('s-status').textContent = '⚠️ Unknown';
    });
  </script>
</body>
</html>`;
}

module.exports = { LOGO_SVG, BACKGROUND_SVG, landingPageHtml, getLogoPng, getBackgroundPng };
