// YouTube Music input: canonical link parsing, title/artist extraction, and the
// public metadata needed for the reverse (YouTube Music -> Spotify) direction.
// Nothing here needs a login: the InnerTube WEB endpoints are public, and oEmbed
// is the fallback when the player response has no video details.

import {
  ApiError,
  RequestTimeoutError,
  UpstreamStatusError,
  fetchTextHttp1,
  fetchWithTimeout,
} from './http.mjs';
import { extractInitialData, parseDuration } from './youtube.mjs';

const INNERTUBE_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
const INNERTUBE_CLIENT = {
  clientName: 'WEB',
  clientVersion: '2.20241201.01.00',
  hl: 'en',
  gl: 'US',
};

const YOUTUBE_HOSTS = new Set([
  'music.youtube.com',
  'www.youtube.com',
  'youtube.com',
  'm.youtube.com',
  'youtu.be',
]);

const HOST_RE =
  /^(?:music\.youtube\.com|www\.youtube\.com|youtube\.com|m\.youtube\.com|youtu\.be)(?:\/|$)/i;

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const LIST_ID_RE = /^[A-Za-z0-9_-]{10,}$/;
const DURATION_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;

// Query keys that are part of the canonical link for each kind. Everything else
// (si, feature, pp, t, start, utm_*) is tracking or share chrome and is dropped.
const TRACK_PARAMS = new Set(['v']);
const PLAYLIST_PARAMS = new Set(['list']);

export function youtubeMusicWatchUrl(videoId) {
  return `https://music.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}

export function youtubeMusicPlaylistUrl(listId) {
  return `https://music.youtube.com/playlist?list=${encodeURIComponent(listId)}`;
}

function invalidResult(raw) {
  return {
    raw,
    valid: false,
    invalid: true,
    youtubeLike: true,
    type: 'text',
    kind: null,
    id: null,
    listId: null,
    clean: '',
    hadTracking: false,
  };
}

/**
 * Parse any supported YouTube / YouTube Music input into a canonical kind and id.
 * Pure and synchronous. Returns null when the input is not a YouTube host at all,
 * and an `invalid` result when it is a YouTube link with no usable video or list.
 */
export function parseYouTubeInput(rawInput) {
  const raw = String(rawInput ?? '').trim();
  if (!raw) return null;

  let candidate = raw;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    if (!HOST_RE.test(candidate)) return null;
    candidate = `https://${candidate}`;
  }

  let url;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase();
  if (!YOUTUBE_HOSTS.has(host)) return null;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;

  const segments = url.pathname.split('/').filter(Boolean);
  let videoId = null;
  let listId = null;

  if (host === 'youtu.be') {
    if (VIDEO_ID_RE.test(segments[0] || '')) videoId = segments[0];
  } else {
    const shortsAt = segments.indexOf('shorts');
    if (shortsAt !== -1 && VIDEO_ID_RE.test(segments[shortsAt + 1] || '')) {
      videoId = segments[shortsAt + 1];
    } else if (segments[0] === 'watch') {
      const v = url.searchParams.get('v');
      if (v && VIDEO_ID_RE.test(v)) {
        // A watch link that also carries a list is still a single track.
        videoId = v;
      } else {
        const list = url.searchParams.get('list');
        if (list && LIST_ID_RE.test(list)) listId = list;
      }
    } else if (segments[0] === 'playlist') {
      const list = url.searchParams.get('list');
      if (list && LIST_ID_RE.test(list)) listId = list;
    } else if (segments[0] === 'embed' || segments[0] === 'v') {
      if (VIDEO_ID_RE.test(segments[1] || '')) videoId = segments[1];
    }
  }

  if (!videoId && !listId) return invalidResult(raw);

  const kind = videoId ? 'youtube-track' : 'youtube-playlist';
  const id = videoId || listId;
  const allowed = videoId ? TRACK_PARAMS : PLAYLIST_PARAMS;
  const hadTracking = [...url.searchParams.keys()].some((key) => !allowed.has(key));

  return {
    raw,
    valid: true,
    invalid: false,
    youtubeLike: true,
    type: kind,
    kind,
    id,
    listId,
    clean: videoId ? youtubeMusicWatchUrl(videoId) : youtubeMusicPlaylistUrl(listId),
    hadTracking,
  };
}

// ---------------------------------------------------------------------------
// Title and artist parsing
// ---------------------------------------------------------------------------

// Bracketed release chrome. `(feat. ...)` and `(with ...)` are deliberately kept:
// Spotify's search matches on them.
const CHROME_WORD =
  /(?:official|oficial|music video|lyric|letra|visuali[sz]er|audio|video|videoclip|remaster|hd|hq|4k|8k|explicit|performance|mv|m\/v)/i;

const FEATURE_RE = /\b(?:feat|ft|featuring|with)\.?\s+([^)\]]+)/i;
const SEPARATOR_RE = /\s+[-–—]\s+/;

function hasChrome(text) {
  return /[([][^)\]]*[)\]]/.test(text)
    ? [...text.matchAll(/[([][^)\]]*[)\]]/g)].some(
        (match) => CHROME_WORD.test(match[0]) && !/^[([\s]*(?:feat|ft|featuring|with)\b/i.test(match[0]),
      )
    : false;
}

function stripChrome(text) {
  let result = String(text || '').split('|')[0];
  const remove = (block) =>
    CHROME_WORD.test(block) && !/^[([\s]*(?:feat|ft|featuring|with)\b/i.test(block) ? ' ' : block;
  result = result.replace(/[([][^)\]]*[)\]]/g, remove);
  result = result.replace(/\s*[-–—]\s*$/, ' ');
  return result.replace(/\s+/g, ' ').replace(/^[\s\-–—:|]+|[\s\-–—:|]+$/g, '').trim();
}

/** Index of the first ` - `, ` – ` or ` — ` outside brackets, or -1. */
function separatorIndex(text) {
  const source = String(text || '');
  let depth = 0;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '(' || char === '[') depth += 1;
    else if (char === ')' || char === ']') depth = Math.max(0, depth - 1);
    else if (depth === 0 && (char === '-' || char === '–' || char === '—')) {
      const before = source.slice(0, index);
      const after = source.slice(index + char.length);
      if (/\s$/.test(before) && /^\s/.test(after)) return index;
    }
  }
  return SEPARATOR_RE.test(source) ? source.search(SEPARATOR_RE) : -1;
}

function featuredArtists(text) {
  const match = String(text || '').match(FEATURE_RE);
  if (!match) return [];
  return match[1]
    .split(/\s*(?:,|&|\+|\band\b)\s*/i)
    .map((name) => name.replace(/[)\]]+$/, '').trim())
    .filter((name) => name.length > 0);
}

/**
 * Split a raw video title into the track title and artist.
 *
 * Rules, in order:
 * 1. A `- Topic` channel is label audio: the channel is the artist.
 * 2. Otherwise split on the first spaced dash; the side carrying release chrome
 *    is the title, which handles both "Artist - Title (Official Video)" and the
 *    Latin upload convention "Title (Video Oficial) - Artist".
 * 3. No separator: the whole title is the track title and the channel is the
 *    artist, flagged as such.
 */
export function parseVideoTitle(rawTitle, rawChannel) {
  const channel = String(rawChannel || '').trim();
  const topicMatch = channel.match(/^(.*?)\s*[-–—]\s*Topic\s*$/i);
  const topicArtist = topicMatch ? topicMatch[1].trim() : '';

  const source = String(rawTitle || '').trim();
  const featured = featuredArtists(source);

  let title = '';
  let artist = '';
  let artistFromChannel = false;

  if (topicArtist) {
    artist = topicArtist;
    artistFromChannel = true;
    title = stripChrome(source);
    const prefix = new RegExp(`^\\s*${escapeRegExp(topicArtist)}\\s*[-–—:]\\s*`, 'i');
    title = title.replace(prefix, '').trim();
  } else {
    const at = separatorIndex(source);
    if (at !== -1) {
      const left = source.slice(0, at).trim();
      const right = source.slice(at + 1).trim();
      const leftIsTitle = hasChrome(left) && !hasChrome(right);
      const titleSide = leftIsTitle ? left : right;
      const artistSide = leftIsTitle ? right : left;
      title = stripChrome(titleSide);
      artist = stripChrome(artistSide);
      if (!title) title = String(rawTitle || '').trim();
      if (!artist) {
        artist = channel;
        artistFromChannel = true;
      }
    } else {
      title = stripChrome(source) || source;
      artist = channel;
      artistFromChannel = true;
    }
  }

  return {
    title: title || source,
    artist: artist || channel,
    artistFromChannel,
    featuredArtists: featured,
  };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// Reverse metadata
// ---------------------------------------------------------------------------

async function postInnerTube(endpoint, payload, timeoutMs, host = 'www.youtube.com') {
  const url = `https://${host}/youtubei/v1/${endpoint}?key=${INNERTUBE_KEY}`;
  let response;
  try {
    response = await fetchWithTimeout(url, {
      method: 'POST',
      timeoutMs,
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        context: { client: { ...INNERTUBE_CLIENT } },
        ...payload,
      }),
    });
  } catch (error) {
    if (error instanceof RequestTimeoutError) {
      throw new ApiError('TIMEOUT', 'YouTube took too long to answer.');
    }
    throw new ApiError('UPSTREAM', 'Could not reach YouTube.');
  }

  if (!response.ok) {
    throw new UpstreamStatusError(url, response.status);
  }
  return response.json();
}

function bestThumbnail(thumbnails) {
  if (!Array.isArray(thumbnails) || !thumbnails.length) return null;
  const sorted = [...thumbnails].sort(
    (a, b) => (b?.width || 0) * (b?.height || 0) - (a?.width || 0) * (a?.height || 0),
  );
  return sorted[0]?.url || null;
}

function mapFetchError(error, host) {
  if (error instanceof ApiError) return error;
  if (error instanceof RequestTimeoutError) {
    return new ApiError('TIMEOUT', `${host} took too long to answer.`);
  }
  if (error instanceof UpstreamStatusError) {
    if (error.status === 404 || error.status === 410) {
      return new ApiError('NOT_FOUND', 'That YouTube link is private or gone.');
    }
    return new ApiError('UPSTREAM', `${host} did not return the data.`);
  }
  return new ApiError('UPSTREAM', `Could not reach ${host}.`);
}

async function fetchOEmbedTrack(videoId, timeoutMs) {
  const target = youtubeMusicWatchUrl(videoId);
  const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(target)}&format=json`;
  let response;
  try {
    response = await fetchWithTimeout(url, {
      timeoutMs,
      headers: { accept: 'application/json' },
    });
  } catch (error) {
    throw mapFetchError(error, 'YouTube');
  }

  if (response.status === 401 || response.status === 404 || response.status === 410) {
    throw new ApiError('NOT_FOUND', 'That YouTube link is private or gone.');
  }
  if (!response.ok) {
    throw new ApiError('UPSTREAM', 'YouTube did not return the video data.');
  }

  const data = await response.json().catch(() => null);
  if (!data || typeof data.title !== 'string' || !data.title.trim()) return null;

  return {
    title: data.title.trim(),
    channel: typeof data.author_name === 'string' ? data.author_name.trim() : '',
    durationMs: null,
    isLive: false,
    cover: typeof data.thumbnail_url === 'string' ? data.thumbnail_url : null,
  };
}

/**
 * Read one video's title, channel, duration and cover. Player first (it carries
 * lengthSeconds), oEmbed as the fallback.
 */
export async function fetchYouTubeTrack(videoId, options = {}) {
  const timeoutMs = options.timeoutMs || 10_000;
  let details = null;
  let playerError = null;

  // The WEB player answers with videoDetails even when it reports UNPLAYABLE.
  // The bot check is intermittent, so ask the second host once before giving up.
  for (const host of ['www.youtube.com', 'music.youtube.com']) {
    try {
      const data = await postInnerTube('player', { videoId }, timeoutMs, host);
      const video = data?.videoDetails;
      if (video?.videoId && video.title) {
        const seconds = Number(video.lengthSeconds);
        details = {
          title: String(video.title || '').trim(),
          channel: String(video.author || '').trim(),
          durationMs: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null,
          isLive: Boolean(video.isLiveContent),
          cover: bestThumbnail(video.thumbnail?.thumbnails),
        };
        break;
      }
    } catch (error) {
      playerError = error;
    }
  }

  if (!details || !details.title) {
    try {
      details = await fetchOEmbedTrack(videoId, timeoutMs);
    } catch (error) {
      throw error instanceof ApiError ? error : playerError || mapFetchError(error, 'YouTube');
    }
  }

  if (!details || !details.title) {
    if (playerError instanceof UpstreamStatusError && playerError.status === 429) {
      throw new ApiError('UPSTREAM', 'YouTube is rate limiting requests right now.');
    }
    throw new ApiError('NOT_FOUND', 'That YouTube link is private or gone.');
  }

  return {
    id: videoId,
    ...details,
    url: youtubeMusicWatchUrl(videoId),
  };
}

function textOf(part) {
  if (!part) return '';
  if (typeof part === 'string') return part.trim();
  if (typeof part !== 'object') return '';
  for (const key of ['content', 'simpleText', 'text']) {
    const value = part[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (value && typeof value === 'object') {
      const nested = textOf(value);
      if (nested) return nested;
    }
  }
  return '';
}

function findDuration(node) {
  let found = '';
  const visit = (value) => {
    if (found || !value || typeof value !== 'object') return;
    if (typeof value.text === 'string' && DURATION_RE.test(value.text.trim())) {
      found = value.text.trim();
      return;
    }
    if (typeof value.simpleText === 'string' && DURATION_RE.test(value.simpleText.trim())) {
      found = value.simpleText.trim();
      return;
    }
    for (const child of Object.values(value)) visit(child);
  };
  visit(node);
  return found;
}

function lockupToTrack(lockup) {
  const meta = lockup?.metadata?.lockupMetadataViewModel;
  const title = textOf(meta?.title);
  if (!title) return null;

  const rows =
    meta?.metadata?.contentMetadataViewModel?.metadataRows?.map((row) =>
      Array.isArray(row?.metadataParts) ? row.metadataParts.map(textOf).filter(Boolean) : [],
    ) || [];
  const parts = rows.flat();
  const durationText = findDuration(lockup?.contentImage) || parts.find((part) => DURATION_RE.test(part)) || '';

  return {
    videoId: String(lockup.contentId || '').trim(),
    title,
    channel: parts.find((part) => !DURATION_RE.test(part)) || '',
    duration: durationText,
    durationMs: parseDuration(durationText) ? parseDuration(durationText) * 1000 : null,
    thumb: bestThumbnail(
      lockup?.contentImage?.thumbnailViewModel?.image?.sources || [],
    ),
  };
}

/**
 * Walk an already-parsed ytInitialData or browse response for every playlist item.
 * The WEB client now emits `lockupViewModel` nodes, not `playlistVideoRenderer`.
 */
export function parseLockupTracks(data) {
  const tracks = [];
  const seen = new Set();

  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }

    const lockup = node.lockupViewModel;
    if (lockup && lockup.contentId && !seen.has(lockup.contentId)) {
      const contentType = String(lockup.contentType || '');
      if (!contentType || contentType === 'LOCKUP_CONTENT_TYPE_VIDEO') {
        const track = lockupToTrack(lockup);
        if (track?.videoId) {
          seen.add(track.videoId);
          tracks.push(track);
        }
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'lockupViewModel') continue;
      visit(node[key]);
    }
  }

  visit(data);
  return tracks;
}

function playlistName(data) {
  const candidates = [
    data?.metadata?.playlistMetadataRenderer?.title,
    data?.header?.pageHeaderRenderer?.pageTitle,
    data?.header?.pageHeaderRenderer?.content?.pageHeaderViewModel?.title?.dynamicTextViewModel
      ?.text?.content,
    data?.microformat?.microformatDataRenderer?.title,
  ];
  return candidates.find((value) => typeof value === 'string' && value.trim())?.trim() || '';
}

function playlistCover(data, tracks) {
  const microformat = data?.microformat?.microformatDataRenderer?.thumbnail?.thumbnails;
  const cover = bestThumbnail(microformat);
  if (cover) return cover;
  return tracks.find((track) => track.thumb)?.thumb || null;
}

async function fetchPlaylistHtml(listId, timeoutMs) {
  const url = `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}`;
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
    throw mapFetchError(error, 'YouTube');
  }

  try {
    return extractInitialData(html);
  } catch {
    throw new ApiError('UPSTREAM', 'YouTube returned a playlist page we could not read.');
  }
}

/**
 * Read a playlist's name, cover and items. The browse endpoint is asked first;
 * the public playlist page carries the same items and is the fallback.
 */
export async function fetchYouTubePlaylist(listId, options = {}) {
  const timeoutMs = options.timeoutMs || 15_000;
  const url = youtubeMusicPlaylistUrl(listId);

  try {
    const data = await postInnerTube('browse', { browseId: `VL${listId}` }, timeoutMs);
    const tracks = parseLockupTracks(data);
    if (tracks.length) {
      return {
        id: listId,
        name: playlistName(data) || 'YouTube Music playlist',
        cover: playlistCover(data, tracks),
        tracks,
        url,
      };
    }
  } catch {
    // Fall through to the HTML page once.
  }

  const data = await fetchPlaylistHtml(listId, timeoutMs);
  const tracks = parseLockupTracks(data);
  if (!tracks.length) {
    throw new ApiError('NOT_FOUND', 'That playlist is empty, private or gone.');
  }

  return {
    id: listId,
    name: playlistName(data) || 'YouTube Music playlist',
    cover: playlistCover(data, tracks),
    tracks,
    url,
  };
}

/** Body for youtubei/v1/player or browse. Exported so a test can replay the shape. */
export function innerTubeBody(payload) {
  return { context: { client: { ...INNERTUBE_CLIENT } }, ...payload };
}
