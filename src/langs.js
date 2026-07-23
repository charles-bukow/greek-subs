// Maps greeksubs.net's <img alt="..."> language codes to Stremio/ISO 639-2 codes.
// Extend this as you discover more languages on the site (e.g. alt="en", alt="el").
const LANG_MAP = {
  el: 'ell', // Greek
  en: 'eng', // English
};

function toStremioLang(siteCode) {
  if (!siteCode) return null;
  const code = siteCode.trim().toLowerCase();
  return LANG_MAP[code] || code;
}

module.exports = { toStremioLang, LANG_MAP };
