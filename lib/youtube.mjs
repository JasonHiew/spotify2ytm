// YouTube search without an API key: ask YouTube's own InnerTube JSON search
// endpoint first, fall back to scraping ytInitialData from the results page,
// then rank candidates against the Spotify track's title, artist and duration.

import {
  ApiError,
  RequestTimeoutError,
  UpstreamStatusError,
  fetchTextHttp1,
  fetchWithTimeout,
} from './http.mjs';

const SEARCH_BASE = 'https://www.youtube.com/results';
const VIDEO_FILTER = 'EgIQAQ%3D%3D';
const INNERTUBE_URL =
  'https://www.youtube.com/youtubei/v1/search?key=AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
const INNERTUBE_CLIENT = {
  clientName: 'WEB',
  clientVersion: '2.20241201.01.00',
  hl: 'en',
  gl: 'US',
};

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

const PENALTIES = [
  { label: 'live', re: /\blive\b/i, amount: -0.22 },
  { label: 'cover', re: /\bcover\b/i, amount: -0.34 },
  { label: 'remix', re: /\bremix\b/i, amount: -0.3 },
  { label: 'sped-up', re: /\bsped[\s-]*up\b/i, amount: -0.42 },
  { label: 'nightcore', re: /\bnightcore\b/i, amount: -0.42 },
  { label: 'reaction', re: /\breaction\b/i, amount: -0.5 },
  { label: '8d', re: /\b8d\b/i, amount: -0.35 },
  { label: 'lyrics', re: /\blyrics?\b/i, amount: -0.14 },
  { label: 'karaoke', re: /\bkaraoke\b/i, amount: -0.5 },
];

export function youtubeMusicUrl(videoId) {
  return `https://music.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}

export function youtubeUrl(videoId) {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}

export function youtubeMusicSearchUrl(query) {
  return `https://music.youtube.com/search?q=${encodeURIComponent(query || '')}`;
}

export function youtubeSearchUrl(query) {
  return `${SEARCH_BASE}?search_query=${encodeURIComponent(query || '')}`;
}

function searchUrl(query) {
  return `${SEARCH_BASE}?search_query=${encodeURIComponent(query)}&sp=${VIDEO_FILTER}`;
}

/** Body for youtubei/v1/search. Exported so a test can replay a recorded call. */
export function innerTubeRequestBody(query) {
  return {
    context: { client: { ...INNERTUBE_CLIENT } },
    query: String(query || ''),
  };
}

/**
 * Pull the ytInitialData object out of a results page. The page is a single
 * assignment followed by a script close, so a bounded slice is enough.
 */
export function extractInitialData(html) {
  const source = String(html || '');
  const marker = source.match(
    /(?:var\s+ytInitialData|window\[["']ytInitialData["']\])\s*=\s*/,
  );
  if (!marker) {
    throw new Error('ytInitialData not found');
  }

  const rest = source.slice(marker.index + marker[0].length);
  const ends = [
    rest.indexOf(';var '),
    rest.indexOf(';</script>'),
    rest.indexOf('</script>'),
  ].filter((index) => index > 0);

  if (!ends.length) {
    throw new Error('ytInitialData has no end marker');
  }

  const jsonText = rest.slice(0, Math.min(...ends)).trim().replace(/;+$/, '');
  return JSON.parse(jsonText);
}

function bestThumbnail(thumbnails) {
  if (!Array.isArray(thumbnails) || !thumbnails.length) return '';
  const sorted = [...thumbnails].sort(
    (a, b) => (b?.width || 0) * (b?.height || 0) - (a?.width || 0) * (a?.height || 0),
  );
  return sorted[0]?.url || '';
}

function rendererTitle(renderer) {
  const runs = renderer?.title?.runs;
  if (Array.isArray(runs)) {
    return runs.map((run) => run?.text || '').join('').trim();
  }
  return String(renderer?.title?.simpleText || renderer?.headline?.simpleText || '').trim();
}

function rendererChannel(renderer) {
  return String(
    renderer?.ownerText?.runs?.[0]?.text ||
      renderer?.longBylineText?.runs?.[0]?.text ||
      renderer?.shortBylineText?.runs?.[0]?.text ||
      '',
  ).trim();
}

function normalizeRenderer(renderer) {
  const title = rendererTitle(renderer);
  const channel = rendererChannel(renderer);
  const duration = String(renderer?.lengthText?.simpleText || '').trim();
  return {
    videoId: String(renderer?.videoId || ''),
    title,
    channel,
    duration,
    seconds: parseDuration(duration),
    thumb: bestThumbnail(renderer?.thumbnail?.thumbnails),
    views: String(renderer?.viewCountText?.simpleText || '').trim(),
    viewCount: parseViewCount(renderer?.viewCountText?.simpleText),
    published: String(renderer?.publishedTimeText?.simpleText || '').trim(),
  };
}

/**
 * Walk an already-parsed ytInitialData tree for every video renderer, in page order.
 * Accepts videoRenderer and compactVideoRenderer nodes.
 */
export function parseVideoRenderers(data) {
  const videos = [];
  const seen = new Set();

  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }

    const renderer = node.videoRenderer || node.compactVideoRenderer;
    if (renderer && renderer.videoId && !seen.has(renderer.videoId)) {
      seen.add(renderer.videoId);
      videos.push(normalizeRenderer(renderer));
    }

    for (const key of Object.keys(node)) {
      if (key === 'videoRenderer' || key === 'compactVideoRenderer') continue;
      visit(node[key]);
    }
  }

  visit(data);
  return videos;
}

/**
 * Candidates from an InnerTube response. The WEB client is not restricted to
 * on-demand videos the way the HTML `sp=EglQAQ` filter was, so drop entries
 * with no length or a live badge before they reach the scorer.
 */
export function parseInnerTubeVideos(data) {
  return parseVideoRenderers(data).filter((video) => {
    const length = String(video.duration || '').trim();
    return Boolean(length) && !/live/i.test(length);
  });
}

/**
 * POST the JSON search endpoint. Throws on a non-200, unreadable JSON body or
 * a body with no usable video renderers, so the caller can fall back once.
 */
async function searchInnerTube(query, options = {}) {
  const { timeoutMs = 15_000, limit = 20 } = options;
  const response = await fetchWithTimeout(INNERTUBE_URL, {
    method: 'POST',
    timeoutMs,
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(innerTubeRequestBody(query)),
  });

  if (!response.ok) {
    throw new UpstreamStatusError(INNERTUBE_URL, response.status);
  }

  const data = await response.json();
  const videos = parseInnerTubeVideos(data);
  if (!videos.length) {
    throw new Error('InnerTube response had no video renderers');
  }
  return videos.slice(0, limit);
}

/** Scrape youtube.com/results for ytInitialData. Throws ApiError with a code. */
async function searchHtmlScrape(query, options = {}) {
  const { timeoutMs = 15_000, limit = 20 } = options;
  const url = searchUrl(query);
  let html;
  try {
    const response = await fetchTextHttp1(url, {
      timeoutMs,
      headers: { accept: 'text/html,application/xhtml+xml' },
    });
    if (!response.ok) {
      throw new UpstreamStatusError(url, response.status);
    }
    html = await response.text();
  } catch (error) {
    if (error instanceof RequestTimeoutError) {
      throw new ApiError('TIMEOUT', 'YouTube took too long to answer.');
    }
    if (error instanceof UpstreamStatusError) {
      throw new ApiError('UPSTREAM', 'YouTube did not return search results.');
    }
    throw new ApiError('UPSTREAM', 'Could not reach YouTube.');
  }

  let data;
  try {
    data = extractInitialData(html);
  } catch {
    throw new ApiError('UPSTREAM', 'YouTube returned a page we could not read.');
  }

  return parseVideoRenderers(data).slice(0, limit);
}

/**
 * Search YouTube for a query. InnerTube first; if it does not answer cleanly,
 * scrape the results page exactly once. Throws ApiError with a machine code.
 */
export async function searchVideos(query, options = {}) {
  const { timeoutMs = 15_000, limit = 20 } = options;
  const cleaned = String(query || '').trim();
  if (!cleaned) return [];

  const startedAt = Date.now();
  try {
    return await searchInnerTube(cleaned, { timeoutMs, limit });
  } catch {
    // Fall through to the HTML page once: it still works when the JSON
    // endpoint is blocked or answers with something unexpected.
  }

  const remaining = timeoutMs - (Date.now() - startedAt);
  if (remaining < 1_000) {
    throw new ApiError('TIMEOUT', 'YouTube took too long to answer.');
  }

  return searchHtmlScrape(cleaned, { timeoutMs: remaining, limit });
}

/** `3:34` or `1:02:03` to seconds. Returns null for live/unknown lengths. */
export function parseDuration(text) {
  if (text === null || text === undefined) return null;
  const cleaned = String(text).trim();
  if (!cleaned || /live/i.test(cleaned)) return null;

  const parts = cleaned.split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  const numbers = parts.map((part) => Number(part));
  if (numbers.some((number) => !Number.isFinite(number) || number < 0)) {
    return null;
  }

  if (numbers.length === 2) {
    return numbers[0] * 60 + numbers[1];
  }
  return numbers[0] * 3600 + numbers[1] * 60 + numbers[2];
}

export function parseViewCount(text) {
  const match = String(text || '')
    .replace(/,/g, '')
    .match(/([\d.]+)\s*([kmb])?\s*views?/i);
  if (!match) return 0;
  const multiplier = { k: 1e3, m: 1e6, b: 1e9 }[match[2]?.toLowerCase()] || 1;
  return Math.round(Number(match[1]) * multiplier);
}

function fold(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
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

function artistNames(value) {
  if (Array.isArray(value)) {
    return value
      .flatMap((item) => artistNames(item))
      .filter(Boolean);
  }
  if (value && typeof value === 'object' && value.name) {
    return artistNames(value.name);
  }
  return String(value || '')
    .split(/\s*(?:,|&|;|\+|\/|\bfeat\.?\b|\bft\.?\b|\bwith\b)\s*/i)
    .map((name) => name.trim())
    .filter((name) => name.length > 1);
}

function collapse(value) {
  return fold(value).replace(/[^\p{L}\p{N}]/gu, '');
}

/** Remove a leading "Artist - " or "Artist: " credit from a YouTube title. */
function stripArtistPrefix(title, artists) {
  let result = String(title || '').trim();
  const folded = fold(result);

  for (const artist of artists) {
    const needle = fold(artist);
    if (!needle || needle.length < 2 || !folded.startsWith(needle)) continue;
    const rest = result
      .slice(artist.length)
      .replace(/^\s*[-–—:|]\s*/, '')
      .trim();
    if (rest.length > 1) {
      result = rest;
      break;
    }
  }
  return result;
}

function channelHasArtist(channel, artists) {
  const foldedChannel = collapse(channel);
  if (!foldedChannel) return false;
  return artists.some((artist) => {
    const foldedArtist = collapse(artist);
    return foldedArtist.length > 1 && foldedChannel.includes(foldedArtist);
  });
}

function channelEqualsArtist(channel, artists) {
  const foldedChannel = collapse(channel);
  return artists.some((artist) => {
    const foldedArtist = collapse(artist);
    return foldedArtist.length > 1 && foldedChannel === foldedArtist;
  });
}

function round(value, places = 4) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

/**
 * Score one candidate. `context` carries the expected title, artists and duration.
 * Returns the candidate plus `similarity`, `score` and `reasons`.
 */
export function scoreCandidate(candidate, context = {}) {
  const artists = artistNames(context.artists ?? context.artist ?? '');
  const expectedTitle = context.title || context.name || '';
  const candidateTitle = String(candidate.title || '');
  const comparisonTitle = stripArtistPrefix(candidateTitle, artists);
  const similarity = titleSimilarity(expectedTitle, comparisonTitle);
  const reasons = [];

  let score = similarity;

  if (channelHasArtist(candidate.channel, artists)) {
    score += 0.12;
    reasons.push('artist-channel');
  }
  if (channelEqualsArtist(candidate.channel, artists)) {
    score += 0.02;
    reasons.push('artist-channel-exact');
  }
  if (/\s-\s*topic\s*$/i.test(String(candidate.channel || '').trim())) {
    score += 0.15;
    reasons.push('topic-channel');
  }

  const expectedSeconds = Number(context.durationMs) > 0
    ? Number(context.durationMs) / 1000
    : null;
  const candidateSeconds = candidate.seconds ?? parseDuration(candidate.duration);
  if (expectedSeconds && candidateSeconds) {
    const drift = Math.abs(expectedSeconds - candidateSeconds);
    if (drift <= 3) {
      score += 0.1;
      reasons.push('duration-match');
    } else if (drift <= 8) {
      reasons.push('duration-close');
    } else {
      score -= 0.18;
      reasons.push('duration-drift');
    }
  }

  const haystack = `${candidateTitle} ${candidate.channel || ''}`;
  let penalty = 0;
  for (const rule of PENALTIES) {
    if (rule.re.test(haystack)) {
      penalty += rule.amount;
      reasons.push(`penalty:${rule.label}`);
    }
  }
  score += Math.max(-0.65, penalty);

  return {
    ...candidate,
    seconds: candidateSeconds ?? candidate.seconds ?? null,
    similarity: round(similarity),
    score: round(Math.max(0, score)),
    reasons,
  };
}

function candidateConfidence(candidate) {
  if (candidate.similarity >= 0.7) return 'high';
  if (candidate.similarity >= 0.4) return 'medium';
  return 'low';
}

/**
 * Rank candidates, expose the best and up to `limit` alternatives.
 * Returns best: null when confidence is low, so the UI never shows a bad answer.
 */
export function pickBest(candidates, options = {}) {
  const { limit = 4 } = options;
  if (!Array.isArray(candidates) || !candidates.length) {
    return { best: null, alternatives: [], confidence: 'low', gap: 0 };
  }

  const sorted = [...candidates].sort((a, b) => {
    if (Math.abs(b.score - a.score) > 1e-9) return b.score - a.score;
    if (Math.abs(b.similarity - a.similarity) > 1e-9) {
      return b.similarity - a.similarity;
    }
    return (b.viewCount || 0) - (a.viewCount || 0);
  });

  const top = sorted[0];
  const runnerUp = sorted[1];
  const gap = runnerUp ? top.score - runnerUp.score : 1;

  let confidence = 'low';
  if (gap >= 0.15 && top.similarity >= 0.6) {
    confidence = 'high';
  } else if (top.similarity >= 0.4) {
    confidence = 'medium';
  }

  const withConfidence = sorted.map((candidate) => ({
    ...candidate,
    confidence: candidateConfidence(candidate),
  }));

  if (confidence === 'low') {
    return {
      best: null,
      alternatives: withConfidence.slice(0, limit),
      confidence,
      gap: round(gap),
    };
  }

  const best = { ...withConfidence[0], confidence };
  const alternatives = withConfidence.slice(1, 1 + limit);

  return { best, alternatives, confidence, gap: round(gap) };
}
