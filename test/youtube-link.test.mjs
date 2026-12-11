import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseLockupTracks,
  parseVideoTitle,
  parseYouTubeInput,
} from '../lib/youtube-link.mjs';

const VIDEO = 'dQw4w9WgXcQ';
const LIST = 'PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI';

test('every supported single-track URL form parses to the same id and clean link', () => {
  const inputs = [
    `https://music.youtube.com/watch?v=${VIDEO}&si=abc123`,
    `https://www.youtube.com/watch?v=${VIDEO}`,
    `https://youtube.com/watch?v=${VIDEO}`,
    `https://youtu.be/${VIDEO}?si=x`,
    `https://youtube.com/shorts/${VIDEO}?feature=share`,
    `https://m.youtube.com/watch?v=${VIDEO}`,
    `music.youtube.com/watch?v=${VIDEO}`,
  ];

  for (const input of inputs) {
    const parsed = parseYouTubeInput(input);
    assert.ok(parsed, input);
    assert.equal(parsed.valid, true, input);
    assert.equal(parsed.kind, 'youtube-track', input);
    assert.equal(parsed.type, 'youtube-track', input);
    assert.equal(parsed.id, VIDEO, input);
    assert.equal(parsed.clean, `https://music.youtube.com/watch?v=${VIDEO}`, input);
  }
});

test('si, feature, pp, t, start and utm params are dropped from the clean link', () => {
  const parsed = parseYouTubeInput(
    `https://www.youtube.com/watch?v=${VIDEO}&feature=share&pp=ygUM&t=30&start=30&utm_source=x&utm_medium=y`,
  );

  assert.equal(parsed.clean, `https://music.youtube.com/watch?v=${VIDEO}`);
  assert.equal(parsed.hadTracking, true);
});

test('a clean canonical link reports no tracking', () => {
  const parsed = parseYouTubeInput(`https://music.youtube.com/watch?v=${VIDEO}`);
  assert.equal(parsed.hadTracking, false);
});

test('playlist URL forms parse to a reverse playlist, and a watch link with a list stays a track', () => {
  const playlists = [
    `https://music.youtube.com/playlist?list=${LIST}`,
    `https://youtube.com/playlist?list=${LIST}`,
    `https://www.youtube.com/playlist?list=${LIST}&si=share`,
  ];

  for (const input of playlists) {
    const parsed = parseYouTubeInput(input);
    assert.equal(parsed.kind, 'youtube-playlist', input);
    assert.equal(parsed.id, LIST, input);
    assert.equal(parsed.listId, LIST, input);
    assert.equal(
      parsed.clean,
      `https://music.youtube.com/playlist?list=${LIST}`,
      input,
    );
  }

  const watchWithList = parseYouTubeInput(
    `https://music.youtube.com/watch?v=${VIDEO}&list=${LIST}`,
  );
  assert.equal(watchWithList.kind, 'youtube-track');
  assert.equal(watchWithList.id, VIDEO);
  assert.equal(watchWithList.listId, null);
  assert.equal(watchWithList.clean, `https://music.youtube.com/watch?v=${VIDEO}`);
});

test('non-YouTube URLs return null and YouTube links with no id are flagged invalid', () => {
  assert.equal(parseYouTubeInput('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT'), null);
  assert.equal(parseYouTubeInput('https://example.com/watch?v=dQw4w9WgXcQ'), null);
  assert.equal(parseYouTubeInput('Rick Astley Never Gonna Give You Up'), null);

  const invalid = parseYouTubeInput('https://www.youtube.com/@RickAstleyYT');
  assert.equal(invalid.valid, false);
  assert.equal(invalid.invalid, true);
  assert.equal(invalid.clean, '');
});

test('title and artist parsing on six real messy titles', () => {
  const cases = [
    {
      raw: 'Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)',
      channel: 'Rick Astley',
      title: 'Never Gonna Give You Up',
      artist: 'Rick Astley',
      artistFromChannel: false,
      featured: [],
    },
    {
      raw: 'Never Gonna Give You Up (2022 Remaster)',
      channel: 'Rick Astley - Topic',
      title: 'Never Gonna Give You Up',
      artist: 'Rick Astley',
      artistFromChannel: true,
      featured: [],
    },
    {
      raw: 'Don Toliver - VOGUE (feat. Tame Impala & FKA twigs) [Official Visualizer]',
      channel: 'Don Toliver',
      title: 'VOGUE (feat. Tame Impala & FKA twigs)',
      artist: 'Don Toliver',
      artistFromChannel: false,
      featured: ['Tame Impala', 'FKA twigs'],
    },
    {
      raw: 'BELLAKEO (Video Oficial) - Peso Pluma, Anitta',
      channel: 'Peso Pluma',
      title: 'BELLAKEO',
      artist: 'Peso Pluma, Anitta',
      artistFromChannel: false,
      featured: [],
    },
    {
      raw: 'The Beatles - Hey Jude (Remastered 2015)',
      channel: 'The Beatles',
      title: 'Hey Jude',
      artist: 'The Beatles',
      artistFromChannel: false,
      featured: [],
    },
    {
      raw: 'lofi hip hop radio 📚 beats to relax/study to',
      channel: 'Lofi Girl',
      title: 'lofi hip hop radio 📚 beats to relax/study to',
      artist: 'Lofi Girl',
      artistFromChannel: true,
      featured: [],
    },
  ];

  for (const item of cases) {
    const parsed = parseVideoTitle(item.raw, item.channel);
    assert.equal(parsed.title, item.title, item.raw);
    assert.equal(parsed.artist, item.artist, item.raw);
    assert.equal(parsed.artistFromChannel, item.artistFromChannel, item.raw);
    assert.deepEqual(parsed.featuredArtists, item.featured, item.raw);
  }
});

test('a trailing pipe segment and vertical video chrome are stripped', () => {
  const parsed = parseVideoTitle(
    'Some Song (Official Music Video) | Artist Name',
    'Artist Name',
  );
  assert.equal(parsed.title, 'Some Song');
  assert.equal(parsed.artist, 'Artist Name');
});

// Hand-built from the documented lockupViewModel shape in the build card:
// contentId + title + metadataRows, with the duration in the thumbnail badge.
const LOCKUP_DATA = {
  contents: {
    items: [
      {
        lockupViewModel: {
          contentId: 'fOT0BUpITw8',
          contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
          metadata: {
            lockupMetadataViewModel: {
              title: { content: 'BELLAKEO (Video Oficial) - Peso Pluma, Anitta' },
              metadata: {
                contentMetadataViewModel: {
                  metadataRows: [
                    { metadataParts: [{ text: { content: 'Peso Pluma' } }] },
                    { metadataParts: [{ text: { content: '787M views' } }] },
                  ],
                },
              },
            },
          },
          contentImage: {
            thumbnailViewModel: {
              image: {
                sources: [{ url: 'https://i.ytimg.com/vi/fOT0BUpITw8/hqdefault.jpg', width: 480, height: 360 }],
              },
              overlays: [
                {
                  thumbnailBottomOverlayViewModel: {
                    badges: [
                      { thumbnailBadgeViewModel: { text: '3:55' } },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    ],
  },
};

test('playlist lockup nodes parse to videoId, title, channel and duration', () => {
  const tracks = parseLockupTracks(LOCKUP_DATA);

  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].videoId, 'fOT0BUpITw8');
  assert.equal(tracks[0].title, 'BELLAKEO (Video Oficial) - Peso Pluma, Anitta');
  assert.equal(tracks[0].channel, 'Peso Pluma');
  assert.equal(tracks[0].duration, '3:55');
  assert.equal(tracks[0].durationMs, 235000);
});
