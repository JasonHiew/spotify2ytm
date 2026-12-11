// Spotify input parsing and public embed metadata. No auth, no API keys.
// The embed page carries a __NEXT_DATA__ JSON blob with everything we need.

import {
  ApiError,
  RequestTimeoutError,
  UpstreamStatusError,
  cachedFetch,
  fetchWithTimeout,
} from './http.mjs';

const SPOTIFY_TYPES = new Set([
  'track',
  'album',
  'playlist',
  'artist',
  'episode',
  'show',
]);

const SPOTIFY_HOSTS = new Set([
  'open.spotify.com',
  'www.open.spotify.com',
  'play.spotify.com',
  'spotify.com',
  'www.spotify.com',
]);

const SHORT_HOSTS = new Set(['open.spotify.link', 'spotify.link']);
const ID_RE = /^[0-9A-Za-z]{22}$/;
const HOST_RE =
  /^(?:open\.spotify\.com|www\.open\.spotify\.com|play\.spotify\.com|spotify\.com|www\.spotify\.com|open\.spotify\.link|spotify\.link)(?:\/|$)/i;
// A bare host with an optional path, port, query or fragment: example.com/foo
const BARE_HOST_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d+)?(?:[/?#]|$)/i;

function textResult(raw) {
  return {
    raw,
    clean: '',
    type: 'text',
    id: null,
    hadTracking: false,
    hadIntl: false,
    valid: false,
    spotifyLike: false,
    externalUrl: false,
    shortUrl: null,
  };
}

function parsedResult(raw, type, id, hadTracking = false, extra = {}) {
  return {
    raw,
    clean: `https://open.spotify.com/${type}/${id}`,
    type,
    id,
    hadTracking,
    hadIntl: false,
    valid: true,
    spotifyLike: true,
    shortUrl: null,
    ...extra,
  };
}

/**
 * Parse any supported Spotify input into a canonical type + 22-char id.
 * Pure and synchronous, so it can be unit tested without a network.
 */
export function parseSpotifyInput(rawInput) {
  const raw = String(rawInput ?? '').trim();
  if (!raw) return textResult(raw);

  // spotify:track:<id> URIs, optionally with a stray query string.
  const uri = raw.match(
    /^spotify:(track|album|playlist|artist|episode|show):([0-9A-Za-z]{22})(?:[?#].*)?$/i,
  );
  if (uri) {
    return parsedResult(raw, uri[1].toLowerCase(), uri[2]);
  }

  // A bare 22-char base62 id is a track.
  if (ID_RE.test(raw)) {
    return parsedResult(raw, 'track', raw);
  }

  // Accept host-less links such as open.spotify.com/track/<id>.
  let candidate = raw;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    if (HOST_RE.test(candidate)) {
      candidate = `https://${candidate}`;
    } else if (BARE_HOST_RE.test(candidate)) {
      return { ...textResult(raw), externalUrl: true };
    }
  }

  let url;
  try {
    url = new URL(candidate);
  } catch {
    return textResult(raw);
  }

  const host = url.hostname.toLowerCase();
  const isHttp = url.protocol === 'http:' || url.protocol === 'https:';

  if (SHORT_HOSTS.has(host)) {
    const segments = url.pathname.split('/').filter(Boolean);
    const shortId = segments[0] || '';
    if (!shortId) {
      return {
        ...textResult(raw),
        spotifyLike: true,
        invalid: true,
      };
    }
    const shortUrl = `https://${host}/${shortId}`;
    return {
      raw,
      clean: shortUrl,
      type: 'short',
      id: shortId,
      hadTracking: url.search.length > 0,
      hadIntl: false,
      valid: true,
      spotifyLike: true,
      shortUrl,
    };
  }

  if (!SPOTIFY_HOSTS.has(host)) {
    // A real http(s) URL somewhere else is a mistake, not a search query.
    // Non-http schemes (spotify:track:bad, mailto:, ...) stay free text.
    return isHttp ? { ...textResult(raw), externalUrl: true } : textResult(raw);
  }

  const segments = url.pathname.split('/').filter(Boolean);
  const found = segments.findIndex(
    (segment, index) =>
      SPOTIFY_TYPES.has(segment.toLowerCase()) &&
      ID_RE.test(segments[index + 1] || ''),
  );

  if (found === -1) {
    return {
      ...textResult(raw),
      spotifyLike: true,
      invalid: true,
      hadTracking: url.search.length > 0,
    };
  }

  const type = segments[found].toLowerCase();
  const id = segments[found + 1];
  const hadIntl = segments.some((segment) => /^intl-[a-z]{2,}$/i.test(segment));
  const hadTracking = url.search.length > 0 || hadIntl || raw.includes('?');

  return parsedResult(raw, type, id, hadTracking, { hadIntl });
}

/**
 * Expand an open.spotify.link short URL by following its redirect chain.
 * Returns the same shape as parseSpotifyInput with expanded: true.
 */
export async function expandShortLink(input) {
  let current = input.shortUrl || `https://open.spotify.link/${input.id}`;

  for (let hop = 0; hop < 5; hop += 1) {
    let response;
    try {
      response = await fetchWithTimeout(current, {
        timeoutMs: 10_000,
        redirect: 'manual',
        headers: { accept: 'text/html,application/xhtml+xml' },
      });
    } catch (error) {
      if (error instanceof RequestTimeoutError) {
        throw new ApiError('TIMEOUT', 'Spotify took too long to expand that short link.');
      }
      throw new ApiError('UPSTREAM', 'Could not reach Spotify to expand that short link.');
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) break;
      const next = new URL(location, current).toString();
      const parsed = parseSpotifyInput(next);
      if (parsed.valid && parsed.type !== 'short') {
        return {
          ...parsed,
          raw: input.raw,
          hadTracking: input.hadTracking,
          expanded: true,
          shortUrl: input.shortUrl,
        };
      }
      current = next;
      continue;
    }

    if (response.status === 404 || response.status === 410) {
      throw new ApiError('NOT_FOUND', 'That Spotify short link is private or expired.');
    }
    if (response.status >= 500) {
      throw new ApiError('UPSTREAM', 'Spotify could not expand that short link right now.');
    }

    // Some runtimes do not expose a manual redirect; fall back to the final URL.
    if (response.url && response.url !== current) {
      const parsed = parseSpotifyInput(response.url);
      if (parsed.valid && parsed.type !== 'short') {
        return {
          ...parsed,
          raw: input.raw,
          hadTracking: input.hadTracking,
          expanded: true,
          shortUrl: input.shortUrl,
        };
      }
    }
    break;
  }

  throw new ApiError('NOT_FOUND', 'That Spotify short link is private or expired.');
}

function extractNextData(html) {
  const match = html.match(
    /<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i,
  );
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

function extractEntity(html) {
  const data = extractNextData(html);
  const entity = data?.props?.pageProps?.state?.data?.entity;
  return entity && typeof entity === 'object' ? entity : null;
}

function pickCover(entity) {
  const sources = [
    ...(Array.isArray(entity?.coverArt?.sources) ? entity.coverArt.sources : []),
    ...(Array.isArray(entity?.visualIdentity?.image) ? entity.visualIdentity.image : []),
  ].filter((source) => source && typeof source.url === 'string' && source.url);

  sources.sort((a, b) => (b.maxWidth || 0) - (a.maxWidth || 0));
  return sources[0]?.url || null;
}

function toNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function normalizeTrack(track) {
  return {
    uri: typeof track?.uri === 'string' ? track.uri : null,
    title: String(track?.title || track?.name || '').trim(),
    subtitle: String(track?.subtitle || '').trim(),
    durationMs: toNumber(track?.duration),
    isExplicit: Boolean(track?.isExplicit),
    isPlayable: track?.isPlayable !== false,
  };
}

function normalizeEntity(entity, fallbackType, fallbackId) {
  const type = String(entity.type || fallbackType).toLowerCase();
  const name = String(entity.name || entity.title || '').trim();
  const artists = Array.isArray(entity.artists)
    ? entity.artists
        .filter((artist) => artist && typeof artist.name === 'string' && artist.name.trim())
        .map((artist) => ({ name: artist.name.trim(), uri: artist.uri || null }))
    : [];

  return {
    type,
    id: String(entity.id || fallbackId || ''),
    uri: typeof entity.uri === 'string' ? entity.uri : null,
    name,
    title: String(entity.title || entity.name || '').trim(),
    subtitle: String(entity.subtitle || '').trim(),
    artists,
    cover: pickCover(entity),
    durationMs: toNumber(entity.duration),
    isPlayable: entity.isPlayable !== false,
    isExplicit: Boolean(entity.isExplicit),
    trackList: Array.isArray(entity.trackList)
      ? entity.trackList.map(normalizeTrack)
      : [],
  };
}

async function fetchOEmbed(cleanUrl) {
  const url = `https://open.spotify.com/oembed?url=${encodeURIComponent(cleanUrl)}`;
  try {
    const text = await cachedFetch(url, {
      timeoutMs: 10_000,
      headers: { accept: 'application/json' },
    });
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Fetch and normalize an entity from Spotify's public embed page.
 * Falls back to oEmbed for a track title/thumbnail when the embed is unreadable.
 */
export async function fetchSpotifyEntity(type, id) {
  const cleanUrl = `https://open.spotify.com/${type}/${id}`;
  const embedUrl = `https://open.spotify.com/embed/${type}/${id}`;

  let html;
  try {
    html = await cachedFetch(embedUrl, {
      timeoutMs: 15_000,
      headers: { accept: 'text/html,application/xhtml+xml' },
    });
  } catch (error) {
    if (error instanceof RequestTimeoutError) {
      throw new ApiError('TIMEOUT', 'Spotify took too long to answer.');
    }
    if (error instanceof UpstreamStatusError) {
      if (error.status === 404 || error.status === 410) {
        throw new ApiError('NOT_FOUND', 'That Spotify link is private or gone.');
      }
      throw new ApiError('UPSTREAM', 'Spotify did not return the track data.');
    }
    throw new ApiError('UPSTREAM', 'Could not reach Spotify.');
  }

  const entity = extractEntity(html);
  if (entity) {
    return { ...normalizeEntity(entity, type, id), url: cleanUrl };
  }

  if (type === 'track' || type === 'episode') {
    const oembed = await fetchOEmbed(cleanUrl);
    if (oembed && typeof oembed.title === 'string' && oembed.title.trim()) {
      return {
        type,
        id,
        uri: `spotify:${type}:${id}`,
        name: oembed.title.trim(),
        title: oembed.title.trim(),
        subtitle: '',
        artists: [],
        cover: typeof oembed.thumbnail_url === 'string' ? oembed.thumbnail_url : null,
        durationMs: null,
        isPlayable: true,
        isExplicit: false,
        trackList: [],
        url: cleanUrl,
        fromOEmbed: true,
      };
    }
  }

  throw new ApiError('NOT_FOUND', 'That Spotify link is private or gone.');
}
