// Resolution pipeline: Spotify input -> metadata -> YouTube search -> ranked links.

import { ApiError } from './http.mjs';
import {
  expandShortLink,
  fetchSpotifyEntity,
  parseSpotifyInput,
} from './spotify.mjs';
import {
  pickBest,
  scoreCandidate,
  searchVideos,
  youtubeMusicSearchUrl,
  youtubeMusicUrl,
  youtubeSearchUrl,
  youtubeUrl,
} from './youtube.mjs';

const COLLECTION_LIMIT = 50;
const COLLECTION_CONCURRENCY = 5;
const COLLECTION_BUDGET_MS = 90_000;
const PER_TRACK_BUDGET_MS = 12_000;
const NOT_SPOTIFY_MESSAGE =
  'That is not a Spotify link. Paste an open.spotify.com track, album or playlist link.';

function compactQuery(parts) {
  return parts
    .filter((part) => typeof part === 'string' && part.trim())
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function publicCandidate(candidate) {
  return {
    videoId: candidate.videoId,
    title: candidate.title,
    channel: candidate.channel,
    duration: candidate.duration,
    seconds: candidate.seconds,
    score: candidate.score,
    similarity: candidate.similarity,
    confidence: candidate.confidence,
    ytMusicUrl: youtubeMusicUrl(candidate.videoId),
    ytUrl: youtubeUrl(candidate.videoId),
    thumb: candidate.thumb,
    views: candidate.views,
  };
}

function publicInput(input) {
  return {
    raw: input.raw,
    clean: input.clean,
    type: input.type,
    id: input.id,
    hadTracking: Boolean(input.hadTracking),
    hadIntl: Boolean(input.hadIntl),
    expanded: Boolean(input.expanded),
  };
}

async function searchVideosWithRetry(query, options = {}, deadline = null) {
  const attempts = 4;
  const backoff = [400, 1_000, 2_200];
  let lastError = null;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const remaining = deadline ? deadline - Date.now() : null;
    if (remaining !== null && remaining < 1_200) break;

    try {
      const videos = await searchVideos(query, {
        ...options,
        timeoutMs:
          remaining !== null
            ? Math.min(options.timeoutMs || PER_TRACK_BUDGET_MS, remaining)
            : options.timeoutMs,
      });
      if (videos.length || attempt === attempts - 1) return videos;
    } catch (error) {
      lastError = error;
      const retryable =
        error instanceof ApiError &&
        (error.code === 'UPSTREAM' || error.code === 'TIMEOUT');
      if (!retryable || attempt === attempts - 1) throw error;
    }

    const wait = backoff[Math.min(attempt, backoff.length - 1)];
    await new Promise((resolve) => setTimeout(resolve, wait + Math.random() * 200));
  }

  if (lastError) throw lastError;
  return [];
}

async function rankTrackSearch(query, context, fallbackQuery = '') {
  let videos = await searchVideosWithRetry(query);
  if (!videos.length && fallbackQuery && fallbackQuery !== query) {
    videos = await searchVideosWithRetry(fallbackQuery);
  }
  const scored = videos.map((video) => scoreCandidate(video, context));
  const ranked = pickBest(scored, { limit: 4 });
  return {
    ...ranked,
    best: ranked.best ? publicCandidate(ranked.best) : null,
    alternatives: ranked.alternatives.map(publicCandidate),
  };
}

/** Resolve a single track (or podcast episode) against YouTube. */
export async function resolveTrack(input, entity) {
  const name = entity.title || entity.name || 'Unknown track';
  const artists = entity.artists?.map((artist) => artist.name).filter(Boolean) || [];
  const artistLine = artists.length
    ? artists.join(', ')
    : entity.subtitle || '';
  const query = compactQuery([artistLine, name]);
  const context = {
    title: name,
    artists: artists.length ? artists : artistLine,
    durationMs: entity.durationMs,
  };

  const ranked = await rankTrackSearch(query, context, compactQuery([name]));

  return {
    kind: 'track',
    input: publicInput(input),
    spotify: {
      name,
      artists,
      album: null,
      cover: entity.cover,
      durationMs: entity.durationMs,
      url: input.clean,
      isExplicit: Boolean(entity.isExplicit),
    },
    best: ranked.best,
    alternatives: ranked.alternatives,
    confidence: ranked.confidence,
    searchedQuery: query,
    searchUrl: youtubeMusicSearchUrl(query),
    ytSearchUrl: youtubeSearchUrl(query),
  };
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  async function run() {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }

  const runners = Array.from(
    { length: Math.min(limit, items.length) },
    () => run(),
  );
  await Promise.all(runners);
  return results;
}

function unmatchedTrack(track, query) {
  return {
    title: track.title,
    artist: track.subtitle,
    durationMs: track.durationMs,
    ytMusicUrl: null,
    ytUrl: null,
    videoId: null,
    confidence: 'low',
    score: null,
    searchQuery: query,
    searchUrl: youtubeMusicSearchUrl(query),
  };
}

/**
 * Resolve an album, playlist or artist top-tracks list. At most 50 tracks,
 * four searches in flight, and a hard overall budget so the function returns.
 */
export async function resolveCollection(input, entity) {
  const allTracks = Array.isArray(entity.trackList) ? entity.trackList : [];
  const tracks = allTracks.slice(0, COLLECTION_LIMIT);
  const deadline = Date.now() + COLLECTION_BUDGET_MS;

  let attempted = 0;
  let failures = 0;

  const resolved = await mapLimit(tracks, COLLECTION_CONCURRENCY, async (track) => {
    const query = compactQuery([track.title, track.subtitle]);
    if (!query) return { status: 'none', track: unmatchedTrack(track, query) };

    const remaining = deadline - Date.now();
    if (remaining < 1_200) {
      return { status: 'skipped', track: unmatchedTrack(track, query) };
    }

    attempted += 1;
    try {
      let candidates = await searchVideosWithRetry(query, { limit: 10 }, deadline);
      if (!candidates.length && track.title && track.title !== query) {
        candidates = await searchVideosWithRetry(track.title, { limit: 10 }, deadline);
      }
      const scored = candidates.map((candidate) =>
        scoreCandidate(candidate, {
          title: track.title,
          artists: track.subtitle,
          durationMs: track.durationMs,
        }),
      );
      const ranked = pickBest(scored, { limit: 4 });

      if (!ranked.best) {
        return { status: 'none', track: unmatchedTrack(track, query) };
      }

      return {
        status: 'ok',
        track: {
          title: track.title,
          artist: track.subtitle,
          durationMs: track.durationMs,
          ytMusicUrl: youtubeMusicUrl(ranked.best.videoId),
          ytUrl: youtubeUrl(ranked.best.videoId),
          videoId: ranked.best.videoId,
          confidence: ranked.best.confidence,
          score: ranked.best.score,
          searchQuery: query,
          searchUrl: youtubeMusicSearchUrl(query),
        },
      };
    } catch {
      failures += 1;
      return { status: 'error', track: unmatchedTrack(track, query) };
    }
  });

  if (attempted > 0 && failures === attempted) {
    throw new ApiError('UPSTREAM', 'YouTube did not answer for any track in that collection.');
  }

  const out = resolved.map((entry) => entry.track);
  const matched = out.filter((track) => track.ytMusicUrl).length;

  return {
    kind: String(entity.type || input.type || 'playlist').toLowerCase(),
    input: publicInput(input),
    spotify: {
      name: entity.name || entity.title || 'Unknown collection',
      subtitle: entity.subtitle || '',
      cover: entity.cover,
      trackCount: tracks.length,
      totalCount: allTracks.length,
      url: input.clean,
      isExplicit: Boolean(entity.isExplicit),
    },
    tracks: out,
    matched,
    total: out.length,
    limited: allTracks.length > COLLECTION_LIMIT,
  };
}

/** Free text: search YouTube directly, with no Spotify metadata. */
export async function searchOnly(query) {
  const cleaned = String(query || '').trim();
  if (!cleaned) {
    throw new ApiError('BAD_INPUT', 'Type a song, artist or link first.');
  }

  const videos = await searchVideosWithRetry(cleaned, { limit: 12 });
  return {
    kind: 'search',
    query: cleaned,
    searchedQuery: cleaned,
    results: videos.map((video) => ({
      videoId: video.videoId,
      title: video.title,
      channel: video.channel,
      duration: video.duration,
      seconds: video.seconds,
      thumb: video.thumb,
      views: video.views,
      ytMusicUrl: youtubeMusicUrl(video.videoId),
      ytUrl: youtubeUrl(video.videoId),
    })),
  };
}

/** Main entry point used by the serverless handler and the probe script. */
export async function resolveInput(raw) {
  const parsed = parseSpotifyInput(raw);

  if (!parsed.raw) {
    throw new ApiError('BAD_INPUT', 'Paste a Spotify link, a spotify: URI, or a song name.');
  }

  if (parsed.type === 'text') {
    if ((parsed.spotifyLike && parsed.invalid) || parsed.externalUrl) {
      throw new ApiError('BAD_INPUT', NOT_SPOTIFY_MESSAGE);
    }
    return searchOnly(parsed.raw);
  }

  let input = parsed;
  if (input.type === 'short') {
    input = await expandShortLink(input);
  }

  const entity = await fetchSpotifyEntity(input.type, input.id);
  const kind = String(entity.type || input.type).toLowerCase();
  const normalizedInput = { ...input, type: kind };

  if (kind === 'track' || kind === 'episode') {
    return resolveTrack(normalizedInput, entity);
  }
  return resolveCollection(normalizedInput, entity);
}
