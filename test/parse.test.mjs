import test from 'node:test';
import assert from 'node:assert/strict';

import { parseSpotifyInput } from '../lib/spotify.mjs';

const TRACK = '4cOdK2wGLETKBW3PvgPWqT';
const ALBUM = '6XhjNHCyCDyyGJRM5mg40G';
const PLAYLIST = '37i9dQZF1DXcBWIGoYBM5M';
const ARTIST = '0gxyHStUsqpMadRV0Di1Qt';

test('canonical track link strips si and utm params', () => {
  const parsed = parseSpotifyInput(
    `https://open.spotify.com/track/${TRACK}?si=abc123&utm_source=copy-link&utm_medium=share`,
  );

  assert.equal(parsed.valid, true);
  assert.equal(parsed.type, 'track');
  assert.equal(parsed.id, TRACK);
  assert.equal(parsed.clean, `https://open.spotify.com/track/${TRACK}`);
  assert.equal(parsed.hadTracking, true);
  assert.equal(parsed.hadIntl, false);
  assert.equal(parsed.spotifyLike, true);
});

test('intl-xx segment is removed from the clean link', () => {
  const parsed = parseSpotifyInput(
    `https://open.spotify.com/intl-de/track/${TRACK}?si=xyz`,
  );

  assert.equal(parsed.type, 'track');
  assert.equal(parsed.clean, `https://open.spotify.com/track/${TRACK}`);
  assert.equal(parsed.hadTracking, true);
  assert.equal(parsed.hadIntl, true);
});

test('spotify URI parses to a track', () => {
  const parsed = parseSpotifyInput(`spotify:track:${TRACK}`);

  assert.equal(parsed.valid, true);
  assert.equal(parsed.type, 'track');
  assert.equal(parsed.id, TRACK);
  assert.equal(parsed.clean, `https://open.spotify.com/track/${TRACK}`);
  assert.equal(parsed.hadTracking, false);
});

test('bare 22 character base62 id is a track', () => {
  const parsed = parseSpotifyInput(TRACK);

  assert.equal(parsed.type, 'track');
  assert.equal(parsed.id, TRACK);
  assert.equal(parsed.clean, `https://open.spotify.com/track/${TRACK}`);
});

test('album, playlist, artist and episode links keep their type', () => {
  const cases = [
    [`https://open.spotify.com/album/${ALBUM}?si=1`, 'album', ALBUM],
    [`https://open.spotify.com/playlist/${PLAYLIST}`, 'playlist', PLAYLIST],
    [`https://open.spotify.com/artist/${ARTIST}?si=2`, 'artist', ARTIST],
    ['https://open.spotify.com/episode/5CtIYKx5D7t0VvVcRj8m3b', 'episode', '5CtIYKx5D7t0VvVcRj8m3b'],
  ];

  for (const [input, type, id] of cases) {
    const parsed = parseSpotifyInput(input);
    assert.equal(parsed.valid, true, input);
    assert.equal(parsed.type, type, input);
    assert.equal(parsed.id, id, input);
    assert.equal(parsed.clean, `https://open.spotify.com/${type}/${id}`, input);
  }
});

test('open.spotify.link short links are preserved for expansion', () => {
  const parsed = parseSpotifyInput('https://open.spotify.link/abcDEF123?si=share');

  assert.equal(parsed.valid, true);
  assert.equal(parsed.type, 'short');
  assert.equal(parsed.id, 'abcDEF123');
  assert.equal(parsed.clean, 'https://open.spotify.link/abcDEF123');
  assert.equal(parsed.shortUrl, 'https://open.spotify.link/abcDEF123');
  assert.equal(parsed.hadTracking, true);
});

test('hostless, http, www and play.spotify.com links parse', () => {
  const inputs = [
    `open.spotify.com/track/${TRACK}`,
    `http://open.spotify.com/track/${TRACK}`,
    `https://www.open.spotify.com/track/${TRACK}`,
    `https://play.spotify.com/track/${TRACK}`,
    `https://open.spotify.com/embed/track/${TRACK}`,
  ];

  for (const input of inputs) {
    const parsed = parseSpotifyInput(input);
    assert.equal(parsed.type, 'track', input);
    assert.equal(parsed.clean, `https://open.spotify.com/track/${TRACK}`, input);
  }
});

test('legacy user playlist links and trailing slashes parse', () => {
  const legacy = parseSpotifyInput(
    `https://open.spotify.com/user/someone/playlist/${PLAYLIST}/`,
  );

  assert.equal(legacy.type, 'playlist');
  assert.equal(legacy.id, PLAYLIST);
  assert.equal(legacy.clean, `https://open.spotify.com/playlist/${PLAYLIST}`);
});

test('free text is not treated as Spotify or as a URL', () => {
  const parsed = parseSpotifyInput('Rick Astley Never Gonna Give You Up');

  assert.equal(parsed.valid, false);
  assert.equal(parsed.type, 'text');
  assert.equal(parsed.spotifyLike, false);
  assert.equal(parsed.externalUrl, false);
  assert.equal(parsed.clean, '');
});

test('a non-Spotify URL is flagged as an external URL, not a search query', () => {
  const parsed = parseSpotifyInput('https://www.youtube.com/watch?v=dQw4w9WgXcQ');

  assert.equal(parsed.type, 'text');
  assert.equal(parsed.spotifyLike, false);
  assert.equal(parsed.externalUrl, true);
  assert.equal(parsed.valid, false);
});

test('a hostless non-Spotify link is also an external URL', () => {
  const parsed = parseSpotifyInput('example.com/foo');

  assert.equal(parsed.type, 'text');
  assert.equal(parsed.externalUrl, true);
});

test('a spotify URI with a bad id still behaves as free text', () => {
  const parsed = parseSpotifyInput('spotify:track:not-an-id');

  assert.equal(parsed.type, 'text');
  assert.equal(parsed.externalUrl, false);
  assert.equal(parsed.valid, false);
});

test('a Spotify URL with a bad id is flagged invalid, not searched', () => {
  const parsed = parseSpotifyInput('https://open.spotify.com/track/not-an-id');

  assert.equal(parsed.type, 'text');
  assert.equal(parsed.spotifyLike, true);
  assert.equal(parsed.invalid, true);
});

test('empty input is text with no raw content', () => {
  for (const value of ['', '   ', null, undefined]) {
    const parsed = parseSpotifyInput(value);
    assert.equal(parsed.type, 'text');
    assert.equal(parsed.valid, false);
    assert.equal(parsed.raw, '');
  }
});
