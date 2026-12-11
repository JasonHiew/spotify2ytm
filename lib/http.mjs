// Shared HTTP helpers: desktop user agent, timeout-bounded fetch, small in-process cache.
// No dependencies. Uses global fetch for Spotify; YouTube search uses an HTTP/1.1 text
// fetch because youtube.com closes multiplexed HTTP/2 sessions under concurrent searches.

import https from 'node:https';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

export const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const ERROR_STATUS = {
  BAD_INPUT: 400,
  NOT_FOUND: 404,
  UPSTREAM: 502,
  TIMEOUT: 504,
};

export class ApiError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = ERROR_STATUS[code] || 502;
  }
}

export class RequestTimeoutError extends Error {
  constructor(url) {
    super(`Request timed out: ${url}`);
    this.name = 'RequestTimeoutError';
  }
}

export class UpstreamStatusError extends Error {
  constructor(url, status) {
    super(`Upstream returned ${status}: ${url}`);
    this.name = 'UpstreamStatusError';
    this.status = status;
  }
}

/**
 * Fetch a URL and abort it after `timeoutMs`. Returns the raw Response so callers
 * can inspect status, headers and the final URL. Non-2xx responses are not thrown.
 */
export async function fetchWithTimeout(url, options = {}) {
  const {
    timeoutMs = 15_000,
    headers = {},
    redirect = 'follow',
    ...rest
  } = options;

  const controller = new AbortController();
  const timer = timeoutMs > 0
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null;

  try {
    return await fetch(url, {
      ...rest,
      redirect,
      signal: controller.signal,
      headers: {
        'user-agent': DESKTOP_UA,
        'accept-language': 'en-US,en;q=0.9',
        accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        ...headers,
      },
    });
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new RequestTimeoutError(url);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// URL -> { text, at }. HTML pages are large, so this cache stays deliberately small.
const HTTP_CACHE = new Map();
const HTTP_TTL_MS = 30 * 60 * 1000;
const HTTP_MAX_ENTRIES = 40;

function decompress(buffer, encoding) {
  const kind = String(encoding || '').toLowerCase();
  if (kind === 'gzip') return gunzipSync(buffer);
  if (kind === 'deflate') return inflateSync(buffer);
  if (kind === 'br') return brotliDecompressSync(buffer);
  return buffer;
}

/**
 * HTTP/1.1 text fetch for hosts that behave badly over multiplexed HTTP/2.
 * Returns a small Response-like object so callers can use the same status/text handling.
 */
export async function fetchTextHttp1(url, options = {}) {
  const { timeoutMs = 15_000, headers = {} } = options;

  return new Promise((resolve, reject) => {
    const request = https.request(
      url,
      {
        method: 'GET',
        headers: {
          'user-agent': DESKTOP_UA,
          'accept-language': 'en-US,en;q=0.9',
          accept: 'text/html,application/xhtml+xml',
          'accept-encoding': 'identity',
          ...headers,
        },
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => {
          let text;
          try {
            const buffer = decompress(Buffer.concat(chunks), response.headers['content-encoding']);
            text = buffer.toString('utf8');
          } catch (error) {
            reject(error);
            return;
          }
          const status = response.statusCode || 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            url,
            text: async () => text,
          });
        });
      },
    );

    request.setTimeout(timeoutMs, () => {
      request.destroy(new RequestTimeoutError(url));
    });
    request.on('error', reject);
    request.end();
  });
}

/** Cached text fetch. Throws RequestTimeoutError / UpstreamStatusError. */
export async function cachedFetch(url, options = {}) {
  const now = Date.now();
  const hit = HTTP_CACHE.get(url);
  if (hit && now - hit.at < HTTP_TTL_MS) {
    return hit.text;
  }
  if (hit) HTTP_CACHE.delete(url);

  const response = await fetchWithTimeout(url, options);
  if (!response.ok) {
    throw new UpstreamStatusError(url, response.status);
  }
  const text = await response.text();

  HTTP_CACHE.set(url, { text, at: now });
  if (HTTP_CACHE.size > HTTP_MAX_ENTRIES) {
    const oldest = HTTP_CACHE.keys().next().value;
    if (oldest !== undefined) HTTP_CACHE.delete(oldest);
  }
  return text;
}

export function clearHttpCache() {
  HTTP_CACHE.clear();
}
