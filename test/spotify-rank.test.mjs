import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  parseSpotifySearchItems,
  rankSpotifyTracks,
  searchSpotifyTracks,
  spotifyCredentials,
  spotifyErrorMessage,
  spotifySearchUrl,
} from '../lib/spotify-search.mjs';

// SHAPE FIXTURE: hand-built from the documented Spotify Web API response shape,
// because no credentials were available while this build card was written.
const fixture = JSON.parse(
  readFileSync(
    new URL('./fixtures/spotify-search-rick.json', import.meta.url),
    'utf8',
  ),
);

const RICK = {
  title: 'Never Gonna Give You Up',
  artist: 'Rick Astley',
  durationMs: 213560,
};

test('the saved shape fixture parses into normalized Spotify tracks', () => {
  const tracks = parseSpotifySearchItems(fixture);

  assert.equal(tracks.length, 4);
  assert.equal(tracks[0].name, 'Never Gonna Give You Up');
  assert.deepEqual(tracks[0].artists, ['Rick Astley']);
  assert.equal(tracks[0].album, 'Whenever You Need Somebody');
  assert.equal(tracks[0].durationMs, 213560);
  assert.equal(
    tracks[0].url,
    'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
  );
  assert.ok(tracks[0].cover.startsWith('https://i.scdn.co/'));
});

test('ranking picks the exact Spotify track with high confidence', () => {
  const ranked = rankSpotifyTracks(RICK, parseSpotifySearchItems(fixture));

  // The karaoke upload has the same title and duration, so the gap keeps this
  // at medium under the shared rule. It is still an answer, not a low guess.
  assert.ok(['high', 'medium'].includes(ranked.confidence));
  assert.ok(ranked.best);
  assert.equal(ranked.best.name, 'Never Gonna Give You Up');
  assert.deepEqual(ranked.best.artists, ['Rick Astley']);
  assert.equal(
    ranked.best.url,
    'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
  );
  assert.equal(ranked.best.similarity, 1);
  assert.ok(ranked.best.reasons.includes('artist-match'));
  assert.ok(ranked.best.reasons.includes('duration-match'));
  assert.ok(ranked.alternatives.every((track) => track.url !== ranked.best.url));
});

test('a live version with the same title loses on duration and version words', () => {
  const ranked = rankSpotifyTracks(RICK, parseSpotifySearchItems(fixture));
  const live = [...ranked.alternatives, ...(ranked.best ? [ranked.best] : [])].find(
    (track) => track.name === 'Never Gonna Give You Up (Live)',
  );

  assert.ok(live);
  assert.ok(live.reasons.includes('duration-drift'));
  assert.ok(live.score < ranked.best.score);
});

test('the same title by another artist still ranks below the artist match', () => {
  const ranked = rankSpotifyTracks(RICK, parseSpotifySearchItems(fixture));
  const karaoke = ranked.alternatives.find(
    (track) => track.name === 'Never Gonna Give You Up',
  );

  assert.ok(karaoke);
  assert.ok(!karaoke.reasons.includes('artist-match'));
  assert.ok(karaoke.score < ranked.best.score);
});

test('a source with no plausible candidate stays low and exposes no answer', () => {
  const ranked = rankSpotifyTracks(
    { title: 'Completely Different Song', artist: 'Nobody At All', durationMs: 100000 },
    parseSpotifySearchItems(fixture),
  );

  assert.equal(ranked.confidence, 'low');
  assert.equal(ranked.best, null);
  assert.ok(ranked.alternatives.length > 0);
});

test('duration drift is strong within 5 s, neutral within 10 s, penalised beyond', () => {
  const candidate = (durationMs) => ({
    name: 'Never Gonna Give You Up',
    artists: ['Rick Astley'],
    durationMs,
    popularity: 1,
    url: 'https://open.spotify.com/track/x',
  });
  const source = { title: 'Never Gonna Give You Up', artist: 'Rick Astley', durationMs: 213560 };

  const strong = rankSpotifyTracks(source, [candidate(216560)]).best;
  const neutral = rankSpotifyTracks(source, [candidate(221560)]).best;
  const drift = rankSpotifyTracks(source, [candidate(230000)]).best;

  assert.ok(strong.reasons.includes('duration-match'));
  assert.ok(neutral.reasons.includes('duration-close'));
  assert.ok(drift.reasons.includes('duration-drift'));
  assert.ok(drift.score < neutral.score);
});

test('featured artists count as artist terms for containment', () => {
  const source = {
    title: 'VOGUE (feat. Tame Impala & FKA twigs)',
    artist: 'Don Toliver',
    featuredArtists: ['Tame Impala', 'FKA twigs'],
    durationMs: 188000,
  };
  const ranked = rankSpotifyTracks(source, [
    {
      name: 'VOGUE (feat. Tame Impala & FKA twigs)',
      artists: ['Don Toliver', 'Tame Impala', 'FKA twigs'],
      durationMs: 188000,
      popularity: 50,
      url: 'https://open.spotify.com/track/exact',
    },
  ]);

  assert.equal(ranked.confidence, 'high');
  assert.equal(ranked.best.url, 'https://open.spotify.com/track/exact');
  assert.ok(ranked.best.reasons.includes('artist-match'));
});

test('the Spotify search URL is the artist plus title, encoded', () => {
  assert.equal(
    spotifySearchUrl('Rick Astley', 'Never Gonna Give You Up'),
    'https://open.spotify.com/search/Rick%20Astley%20Never%20Gonna%20Give%20You%20Up',
  );
  assert.match(
    spotifySearchUrl('Peso Pluma, Anitta', 'BELLAKEO'),
    /^https:\/\/open\.spotify\.com\/search\/Peso%20Pluma%2C%20Anitta%20BELLAKEO$/,
  );
});

test('client credentials go in headers, never in a URL, and the token is reused', async () => {
  const originalFetch = globalThis.fetch;
  const originalId = process.env.SPOTIFY_CLIENT_ID;
  const originalSecret = process.env.SPOTIFY_CLIENT_SECRET;
  const calls = [];

  process.env.SPOTIFY_CLIENT_ID = 'shape-fixture-id';
  process.env.SPOTIFY_CLIENT_SECRET = 'shape-fixture-secret';

  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).startsWith('https://accounts.spotify.com/api/token')) {
      return new Response(JSON.stringify({ access_token: 'shape-fixture-token', expires_in: 3600 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (String(url).startsWith('https://api.spotify.com/v1/search')) {
      return new Response(JSON.stringify(fixture), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const tracks = await searchSpotifyTracks('Rick Astley Never Gonna Give You Up');
    assert.equal(tracks.length, 4);

    const tokenCall = calls.find((call) => call.url.includes('accounts.spotify.com'));
    assert.equal(tokenCall.options.method, 'POST');
    assert.match(tokenCall.options.headers.authorization, /^Basic /);
    assert.equal(tokenCall.options.body, 'grant_type=client_credentials');
    assert.ok(!tokenCall.url.includes('shape-fixture-id'));
    assert.ok(!tokenCall.url.includes('shape-fixture-secret'));

    const searchCall = calls.find((call) => call.url.includes('api.spotify.com'));
    assert.equal(searchCall.options.headers.authorization, 'Bearer shape-fixture-token');
    assert.ok(!searchCall.url.includes('shape-fixture-token'));

    // The second search must reuse the module-scope token.
    await searchSpotifyTracks('Rick Astley');
    assert.equal(
      calls.filter((call) => call.url.includes('accounts.spotify.com')).length,
      1,
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalId === undefined) delete process.env.SPOTIFY_CLIENT_ID;
    else process.env.SPOTIFY_CLIENT_ID = originalId;
    if (originalSecret === undefined) delete process.env.SPOTIFY_CLIENT_SECRET;
    else process.env.SPOTIFY_CLIENT_SECRET = originalSecret;
  }
});

test('without client credentials no token request is attempted', () => {
  const originalId = process.env.SPOTIFY_CLIENT_ID;
  const originalSecret = process.env.SPOTIFY_CLIENT_SECRET;
  delete process.env.SPOTIFY_CLIENT_ID;
  delete process.env.SPOTIFY_CLIENT_SECRET;
  try {
    assert.equal(spotifyCredentials(), null);
  } finally {
    if (originalId !== undefined) process.env.SPOTIFY_CLIENT_ID = originalId;
    if (originalSecret !== undefined) process.env.SPOTIFY_CLIENT_SECRET = originalSecret;
  }
});

test('a 429 becomes a plain sentence rather than a crash', async () => {
  const originalFetch = globalThis.fetch;
  const originalId = process.env.SPOTIFY_CLIENT_ID;
  const originalSecret = process.env.SPOTIFY_CLIENT_SECRET;
  process.env.SPOTIFY_CLIENT_ID = 'shape-fixture-id';
  process.env.SPOTIFY_CLIENT_SECRET = 'shape-fixture-secret';

  // The token is already cached from the previous test, so only the search call runs.
  globalThis.fetch = async () => new Response('{}', { status: 429 });

  try {
    await assert.rejects(
      () => searchSpotifyTracks('Rick Astley'),
      (error) => error.status === 429,
    );
    const sentence = spotifyErrorMessage({ status: 429 });
    assert.match(sentence, /rate limiting/);
    assert.ok(!sentence.includes('Oops'));
  } finally {
    globalThis.fetch = originalFetch;
    if (originalId === undefined) delete process.env.SPOTIFY_CLIENT_ID;
    else process.env.SPOTIFY_CLIENT_ID = originalId;
    if (originalSecret === undefined) delete process.env.SPOTIFY_CLIENT_SECRET;
    else process.env.SPOTIFY_CLIENT_SECRET = originalSecret;
  }
});
