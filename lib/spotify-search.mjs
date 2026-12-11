// Spotify Web API search for the reverse direction (YouTube Music -> Spotify).
// The public web endpoints are edge-blocked, so a free app's client credentials
// are the only supported route. Both values come from the environment, are sent
// in the Authorization header (never a URL), and are never logged.

import { fetchWithTimeout } from './http.mjs';
import { fold, titleSimilarity } from './similarity.mjs';

const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const SEARCH_URL = 'https://api.spotify.com/v1/search';
const TOKEN_MARGIN_MS = 60_000;
const DURATION_STRONG_S = 5;
const DURATION_NEUTRAL_S = 10;

export class SpotifySearchError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'SpotifySearchError';
    this.status = options.status || 0;
  }
}

let tokenCache = null;

/** Credentials from the environment, or null when the app runs without them. */
export function spotifyCredentials() {
  const clientId = String(process.env.SPOTIFY_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.SPOTIFY_CLIENT_SECRET || '').trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

export function spotifySearchUrl(artist, title) {
  const query = [artist, title]
    .filter((part) => typeof part === 'string' && part.trim())
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return `https://open.spotify.com/search/${encodeURIComponent(query)}`;
}

export function spotifyTrackUrl(id) {
  return id ? `https://open.spotify.com/track/${encodeURIComponent(id)}` : null;
}

function plainError(error) {
  if (error?.status === 429) {
    return 'Spotify is rate limiting requests right now, so no exact match was checked.';
  }
  if (error?.status >= 500) {
    return 'Spotify did not answer just now, so no exact match was checked.';
  }
  return 'Spotify search is not available right now, so no exact match was checked.';
}

export { plainError as spotifyErrorMessage };

async function accessToken(timeoutMs) {
  const credentials = spotifyCredentials();
  if (!credentials) {
    throw new SpotifySearchError('Spotify credentials are not configured.');
  }
  if (tokenCache && Date.now() < tokenCache.expiresAt) return tokenCache.value;

  const basic = Buffer.from(
    `${credentials.clientId}:${credentials.clientSecret}`,
    'utf8',
  ).toString('base64');

  let response;
  try {
    response = await fetchWithTimeout(TOKEN_URL, {
      method: 'POST',
      timeoutMs,
      headers: {
        authorization: `Basic ${basic}`,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: 'grant_type=client_credentials',
    });
  } catch {
    throw new SpotifySearchError('Could not reach Spotify to start a search.');
  }

  if (!response.ok) {
    throw new SpotifySearchError('Spotify did not issue a search token.', {
      status: response.status,
    });
  }

  const data = await response.json().catch(() => null);
  if (!data?.access_token) {
    throw new SpotifySearchError('Spotify did not issue a search token.');
  }

  const expiresIn = Number(data.expires_in) || 3600;
  tokenCache = {
    value: data.access_token,
    expiresAt: Date.now() + Math.max(0, expiresIn * 1000 - TOKEN_MARGIN_MS),
  };
  return tokenCache.value;
}

function normalizeSearchTrack(item) {
  if (!item || typeof item !== 'object' || !item.name) return null;
  const id = String(item.id || '');
  const durationMs = Number(item.duration_ms);
  return {
    id,
    name: String(item.name).trim(),
    artists: Array.isArray(item.artists)
      ? item.artists.map((artist) => String(artist?.name || '').trim()).filter(Boolean)
      : [],
    album: String(item.album?.name || '').trim() || null,
    cover: item.album?.images?.[0]?.url || null,
    durationMs: Number.isFinite(durationMs) && durationMs > 0 ? durationMs : null,
    explicit: Boolean(item.explicit),
    url:
      item.external_urls?.spotify ||
      (id ? `https://open.spotify.com/track/${id}` : null),
    popularity: Number(item.popularity) || 0,
  };
}

/** Normalize a /v1/search response body into the track shape the ranker uses. */
export function parseSpotifySearchItems(data) {
  const items = Array.isArray(data?.tracks?.items) ? data.tracks.items : [];
  return items.map(normalizeSearchTrack).filter(Boolean);
}

/** Search Spotify for a track. Throws SpotifySearchError; callers degrade to search links. */
export async function searchSpotifyTracks(query, options = {}) {
  const { timeoutMs = 8_000, limit = 10 } = options;
  const cleaned = String(query || '').trim();
  if (!cleaned) return [];

  const token = await accessToken(timeoutMs);
  const params = new URLSearchParams({
    q: cleaned,
    type: 'track',
    limit: String(limit),
  });

  let response;
  try {
    response = await fetchWithTimeout(`${SEARCH_URL}?${params}`, {
      timeoutMs,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    });
  } catch {
    throw new SpotifySearchError('Could not reach Spotify to search.');
  }

  if (!response.ok) {
    if (response.status === 401) tokenCache = null;
    throw new SpotifySearchError('Spotify search failed.', { status: response.status });
  }

  const data = await response.json().catch(() => null);
  return parseSpotifySearchItems(data);
}

function round(value, places = 4) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function collapse(value) {
  return fold(value).replace(/[^\p{L}\p{N}]/gu, '');
}

function artistTerms(source) {
  const raw = Array.isArray(source.artists) ? source.artists : [source.artist || ''];
  const extra = Array.isArray(source.featuredArtists) ? source.featuredArtists : [];
  return [...raw, ...extra]
    .flatMap((value) => String(value || '').split(/\s*(?:,|&|;|\+|\/|\bfeat\.?\b|\bft\.?\b|\bwith\b)\s*/i))
    .map((name) => name.trim())
    .filter((name) => name.length > 1);
}

function artistMatches(track, terms) {
  const haystack = collapse(track.artists.join(' '));
  if (!haystack) return false;
  return terms.some((term) => {
    const needle = collapse(term);
    return needle.length > 1 && haystack.includes(needle);
  });
}

/**
 * Rank Spotify search results against the parsed YouTube source.
 * Same confidence rule as the forward direction: high only when the winner is
 * clearly ahead, medium when the title similarity is at least 0.4, otherwise low
 * and the caller must not present a track as the answer.
 */
export function rankSpotifyTracks(source, candidates) {
  const terms = artistTerms(source);
  const scored = (Array.isArray(candidates) ? candidates : []).map((track) => {
    const similarity = titleSimilarity(source.title || '', track.name || '');
    const reasons = [];
    let score = similarity;

    if (artistMatches(track, terms)) {
      score += 0.12;
      reasons.push('artist-match');
    }

    if (Number(source.durationMs) > 0 && Number(track.durationMs) > 0) {
      const drift = Math.abs(source.durationMs - track.durationMs) / 1000;
      if (drift <= DURATION_STRONG_S) {
        score += 0.1;
        reasons.push('duration-match');
      } else if (drift <= DURATION_NEUTRAL_S) {
        reasons.push('duration-close');
      } else {
        score -= 0.18;
        reasons.push('duration-drift');
      }
    }

    return {
      ...track,
      similarity: round(similarity),
      score: round(Math.max(0, score)),
      reasons,
    };
  });

  if (!scored.length) {
    return { best: null, alternatives: [], confidence: 'low', gap: 0 };
  }

  const sorted = [...scored].sort((a, b) => {
    if (Math.abs(b.score - a.score) > 1e-9) return b.score - a.score;
    if (Math.abs(b.similarity - a.similarity) > 1e-9) {
      return b.similarity - a.similarity;
    }
    return (b.popularity || 0) - (a.popularity || 0);
  });

  const top = sorted[0];
  const runnerUp = sorted[1];
  const gap = runnerUp ? top.score - runnerUp.score : 1;

  let confidence = 'low';
  if (gap >= 0.15 && top.similarity >= 0.6) confidence = 'high';
  else if (top.similarity >= 0.4) confidence = 'medium';

  const withConfidence = sorted.map((track) => ({
    ...track,
    confidence:
      track.similarity >= 0.7 ? 'high' : track.similarity >= 0.4 ? 'medium' : 'low',
  }));

  return {
    best: confidence === 'low' ? null : { ...withConfidence[0], confidence },
    alternatives: withConfidence.slice(confidence === 'low' ? 0 : 1, 5),
    confidence,
    gap: round(gap),
  };
}
