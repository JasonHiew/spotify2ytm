// Shared title similarity: accent folding, release-chrome removal, token Jaccard
// and Damerau/Levenshtein. Used by both resolution directions so a match is judged
// the same way whether the source is Spotify or YouTube Music.

const NOISE_WORDS = new Set([
  'official',
  'lyric',
  'lyrics',
  'visualizer',
  'visualiser',
  'remaster',
  'remastered',
  'hd',
  '4k',
  '8k',
]);

const BRACKET_NOISE =
  /(?:feat|ft|featuring|official|lyric|audio|video|visuali[sz]er|remaster|hd|4k|performance)/i;

/** Lowercase and strip accents. Unicode safe, so emoji pass through unchanged. */
export function fold(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function jaccard(a, b) {
  const left = new Set(a.split(' ').filter(Boolean));
  const right = new Set(b.split(' ').filter(Boolean));
  if (!left.size || !right.size) return 0;
  let intersection = 0;
  for (const token of left) {
    if (right.has(token)) intersection += 1;
  }
  return intersection / (left.size + right.size - intersection);
}

/** Normalize a title for similarity: strip noise, credits, punctuation, accents. */
export function normalizeTitle(value) {
  let text = fold(value);
  text = text.replace(/['’`]/g, '');
  text = text.replace(/&/g, ' and ');

  // Drop a trailing feature credit, with or without brackets.
  text = text.replace(/\b(?:feat|ft|featuring)\.?\s+.*$/i, ' ');

  // Drop bracketed suffixes that are release chrome, not part of the title.
  text = text.replace(/\[[^\]]*\]/g, (block) => (BRACKET_NOISE.test(block) ? ' ' : block));
  text = text.replace(/\([^)]*\)/g, (block) => (BRACKET_NOISE.test(block) ? ' ' : block));

  text = text.replace(/[^\p{L}\p{N}\s]/gu, ' ');
  const tokens = text
    .split(/\s+/)
    .filter(Boolean)
    .filter((token) => !NOISE_WORDS.has(token));

  return tokens.join(' ').trim();
}

/** Optimal string alignment distance (Damerau/Levenshtein with transpositions). */
export function damerauLevenshtein(a, b) {
  const left = String(a);
  const right = String(b);
  const rows = left.length + 1;
  const cols = right.length + 1;
  const matrix = Array.from({ length: rows }, () => new Array(cols).fill(0));

  for (let i = 0; i < rows; i += 1) matrix[i][0] = i;
  for (let j = 0; j < cols; j += 1) matrix[0][j] = j;

  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost,
      );
      if (
        i > 1 &&
        j > 1 &&
        left[i - 1] === right[j - 2] &&
        left[i - 2] === right[j - 1]
      ) {
        matrix[i][j] = Math.min(matrix[i][j], matrix[i - 2][j - 2] + 1);
      }
    }
  }

  return matrix[left.length][right.length];
}

/** Combined Jaccard + edit-distance similarity in 0..1. */
export function titleSimilarity(expected, candidate) {
  const left = normalizeTitle(expected);
  const right = normalizeTitle(candidate);
  if (!left || !right) return 0;
  const tokenScore = jaccard(left, right);
  const editScore =
    1 - damerauLevenshtein(left, right) / Math.max(left.length, right.length);
  return Math.max(0, Math.min(1, tokenScore * 0.5 + editScore * 0.5));
}
