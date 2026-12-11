// Vercel Node function. Thin: parse ?q=, call the resolver, map errors to JSON.

import { ApiError } from '../lib/http.mjs';
import { parseSpotifyInput } from '../lib/spotify.mjs';
import { parseYouTubeInput } from '../lib/youtube-link.mjs';
import { resolveInput } from '../lib/resolve.mjs';

const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_MAX_ENTRIES = 200;
const CACHE_CONTROL = 'public, s-maxage=1800, stale-while-revalidate=3600';

const cache = new Map();

function cacheKey(query) {
  const youtube = parseYouTubeInput(query);
  if (youtube?.valid) return youtube.clean;
  const parsed = parseSpotifyInput(query);
  if (parsed.valid) return parsed.clean;
  return String(query || '').trim().toLowerCase();
}

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  // Refresh insertion order so the map behaves like an LRU.
  cache.delete(key);
  cache.set(key, hit);
  return hit.body;
}

function cacheSet(key, body) {
  cache.set(key, { at: Date.now(), body });
  if (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function readQuery(req) {
  const fromQuery = req?.query?.q;
  if (Array.isArray(fromQuery)) return String(fromQuery[0] ?? '');
  if (fromQuery !== undefined && fromQuery !== null) return String(fromQuery);

  try {
    const url = new URL(String(req?.url || '/'), 'http://localhost');
    return url.searchParams.get('q') || '';
  } catch {
    return '';
  }
}

function sendJson(res, status, body, cacheable = false) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', cacheable ? CACHE_CONTROL : 'no-store');
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function errorBody(code, message) {
  return { code, message, error: { code, message } };
}

export default async function handler(req, res) {
  const query = readQuery(req).trim();

  if (!query) {
    sendJson(
      res,
      400,
      errorBody(
        'BAD_INPUT',
        'Add ?q= with a Spotify or YouTube Music link, a URI, an ID or a song name.',
      ),
    );
    return;
  }

  const key = cacheKey(query);
  const cached = cacheGet(key);
  if (cached) {
    sendJson(res, 200, cached, true);
    return;
  }

  try {
    const result = await resolveInput(query);
    const body = JSON.stringify(result);

    cacheSet(key, body);
    if (result?.input?.clean && result.input.clean !== key) {
      cacheSet(result.input.clean, body);
    }

    sendJson(res, 200, body, true);
  } catch (error) {
    if (error instanceof ApiError) {
      sendJson(res, error.status, errorBody(error.code, error.message));
      return;
    }

    // Never leak an HTML error page or a stack trace to the client.
    console.error('resolve failed', error);
    sendJson(
      res,
      502,
      errorBody('UPSTREAM', 'The resolver could not reach Spotify or YouTube.'),
    );
  }
}
