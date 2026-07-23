// Scores how well a candidate subtitle's filename matches the filename Stremio
// tells us is actually playing. Since greeksubs.net already guarantees the
// right *episode* (we matched season/episode via the site's own listing),
// this is purely about picking the best-matching *release* — same idea as
// OpenSubtitles-style addons ranking by moviehash/release similarity, except
// here we only have filenames to compare, so we do token overlap instead.

const STOPWORDS = new Set(['mkv', 'mp4', 'avi', 'srt', 'the', 'and']);

function tokenize(str) {
  if (!str) return new Set();
  return new Set(
    str
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 2 && !STOPWORDS.has(t))
  );
}

// Tokens that matter most for picking the right release (quality/source/codec)
// get extra weight so e.g. a "1080p WEB-DL" candidate correctly outranks a
// "720p HDTV" one when the requested file is "1080p WEB-DL", even if the
// lower-quality one happens to have slightly more overlapping filler tokens.
const HIGH_VALUE = new Set([
  '2160p', '1080p', '720p', '480p',
  'web', 'webdl', 'webrip', 'bluray', 'brrip', 'hdtv', 'dvdrip', 'hdrip', 'hmax', 'nf', 'amzn', 'dsnp',
  'x264', 'x265', 'h264', 'h265', 'hevc', 'avc',
  'ddp5', 'dd5', 'aac', 'atmos', 'dts',
  'hdr', 'dovi', 'dv', 'sdr',
]);

function scoreMatch(candidateFilename, requestedFilename) {
  if (!requestedFilename) return 0;
  const a = tokenize(candidateFilename);
  const b = tokenize(requestedFilename);
  let score = 0;
  for (const t of a) {
    if (b.has(t)) score += HIGH_VALUE.has(t) ? 3 : 1;
  }
  return score;
}

module.exports = { scoreMatch };
