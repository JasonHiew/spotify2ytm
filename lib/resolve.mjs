// Resolution pipeline: Spotify input -> metadata -> YouTube search -> ranked links,
// and the reverse: YouTube / YouTube Music input -> metadata -> Spotify search.

import { ApiError } from './http.mjs';
import {
  expandShortLink,
  fetchSpotifyEntity,
  parseSpotifyInput,
} from './spotify.mjs';
import {
  fetchYouTubePlaylist,
  fetchYouTubeTrack,
  parseVideoTitle,
  parseYouTubeInput,
} from './youtube-link.mjs';
import {
  rankSpotifyTracks,
  searchSpotifyTracks,
  spotifyCredentials,
  spotifyErrorMessage,
  spotifySearchUrl,
} from './spotify-search.mjs';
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
const REVERSE_LIMIT = 100;
const REVERSE_CONCURRENCY = 4;
const REVERSE_BUDGET_MS = 60_000;
const REVERSE_PER_TRACK_TIMEOUT_MS = 8_000;
const NOT_SPOTIFY_MESSAGE =
  'That is not a Spotify link, a YouTube Music link, or a song name. Paste an open.spotify.com track, album or playlist link, or a music.youtube.com link.';
const NOT_YOUTUBE_MESSAGE =
  'That YouTube link has no video or playlist ID. Copy the link from the watch, shorts or playlist page.';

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

function publicYouTubeInput(input) {
  return {
    raw: input.raw,
    clean: input.clean,
    type: input.kind,
    id: input.id,
    hadTracking: Boolean(input.hadTracking),
  };
}

function publicSpotifyCandidate(track, { withScore = false } = {}) {
  const answer = {
    name: track.name,
    artists: track.artists,
    album: track.album || null,
    cover: track.cover || null,
    durationMs: track.durationMs,
    url: track.url,
    confidence: track.confidence || null,
  };
  if (withScore) {
    answer.score = track.score ?? null;
    answer.similarity = track.similarity ?? null;
  }
  return answer;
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

/** Resolve a single YouTube / YouTube Music video back to a Spotify track. */
export async function resolveYouTubeTrack(input) {
  const video = await fetchYouTubeTrack(input.id);
  const parsed = parseVideoTitle(video.title, video.channel);
  const searchUrl = spotifySearchUrl(parsed.artist, parsed.title);

  const result = {
    kind: 'youtube-track',
    input: publicYouTubeInput(input),
    source: {
      title: parsed.title,
      artist: parsed.artist,
      artistFromChannel: parsed.artistFromChannel,
      featuredArtists: parsed.featuredArtists,
      channel: video.channel,
      durationMs: video.durationMs,
      cover: video.cover,
      url: input.clean,
      isLive: video.isLive,
    },
    spotify: null,
    spotifySearchUrl: searchUrl,
    confidence: 'low',
    alternatives: [],
    credentialsConfigured: false,
  };

  if (!spotifyCredentials()) return result;
  result.credentialsConfigured = true;

  try {
    const candidates = await searchSpotifyTracks(
      compactQuery([parsed.artist, parsed.title]),
      { limit: 10 },
    );
    const ranked = rankSpotifyTracks(
      {
        title: parsed.title,
        artist: parsed.artist,
        featuredArtists: parsed.featuredArtists,
        durationMs: video.durationMs,
      },
      candidates,
    );

    result.confidence = ranked.confidence;
    result.alternatives = ranked.alternatives.map((track) =>
      publicSpotifyCandidate(track, { withScore: true }),
    );
    if (ranked.best) result.spotify = publicSpotifyCandidate(ranked.best);
  } catch (error) {
    // A Spotify 429 or 5xx must not lose the resolved YouTube side.
    result.spotifyError = spotifyErrorMessage(error);
  }

  return result;
}

/** Resolve a YouTube playlist back to Spotify tracks, one search per row. */
export async function resolveYouTubePlaylist(input) {
  const playlist = await fetchYouTubePlaylist(input.listId);
  const credentials = Boolean(spotifyCredentials());
  const tracks = playlist.tracks.slice(0, REVERSE_LIMIT);
  const deadline = Date.now() + REVERSE_BUDGET_MS;

  let spotifyError = '';

  const rows = await mapLimit(tracks, REVERSE_CONCURRENCY, async (track) => {
    const parsed = parseVideoTitle(track.title, track.channel);
    const row = {
      title: parsed.title,
      artist: parsed.artist,
      durationMs: track.durationMs,
      spotifyUrl: null,
      spotifySearchUrl: spotifySearchUrl(parsed.artist, parsed.title),
      confidence: 'low',
    };

    if (!credentials) return row;
    if (deadline - Date.now() < 1_500) return row;

    try {
      const candidates = await searchSpotifyTracks(
        compactQuery([parsed.artist, parsed.title]),
        { limit: 8, timeoutMs: REVERSE_PER_TRACK_TIMEOUT_MS },
      );
      const ranked = rankSpotifyTracks(
        {
          title: parsed.title,
          artist: parsed.artist,
          featuredArtists: parsed.featuredArtists,
          durationMs: track.durationMs,
        },
        candidates,
      );
      row.confidence = ranked.confidence;
      if (ranked.best?.url) row.spotifyUrl = ranked.best.url;
    } catch (error) {
      if (!spotifyError) spotifyError = spotifyErrorMessage(error);
    }

    return row;
  });

  const matched = rows.filter((row) => row.spotifyUrl).length;

  return {
    kind: 'youtube-playlist',
    input: publicYouTubeInput(input),
    source: {
      name: playlist.name || 'YouTube Music playlist',
      cover: playlist.cover,
      trackCount: tracks.length,
      url: input.clean,
    },
    tracks: rows,
    matched,
    total: rows.length,
    credentialsConfigured: credentials,
    ...(spotifyError ? { spotifyError } : {}),
  };
}

/** Main entry point used by the serverless handler and the probe script. */
export async function resolveInput(raw) {
  const youtube = parseYouTubeInput(raw);
  if (youtube?.valid) {
    return youtube.kind === 'youtube-track'
      ? resolveYouTubeTrack(youtube)
      : resolveYouTubePlaylist(youtube);
  }
  if (youtube?.invalid) {
    throw new ApiError('BAD_INPUT', NOT_YOUTUBE_MESSAGE);
  }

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
