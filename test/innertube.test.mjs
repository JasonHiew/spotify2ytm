import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  innerTubeRequestBody,
  parseInnerTubeVideos,
  pickBest,
  scoreCandidate,
  youtubeMusicUrl,
} from '../lib/youtube.mjs';

// Real response from POST https://www.youtube.com/youtubei/v1/search, saved once.
const fixture = JSON.parse(
  readFileSync(
    new URL('./fixtures/yt-innertube-rick.json', import.meta.url),
    'utf8',
  ),
);

const RICK = {
  title: 'Never Gonna Give You Up',
  artists: 'Rick Astley',
  durationMs: 213_560,
};

test('InnerTube response parses to the expected top videoId', () => {
  const videos = parseInnerTubeVideos(fixture);

  assert.equal(videos.length, 19);
  assert.equal(videos[0].videoId, 'dQw4w9WgXcQ');
  assert.equal(videos[0].channel, 'Rick Astley');
  assert.equal(videos[0].duration, '3:34');
});

test('InnerTube candidates rank the official Rick Astley video first', () => {
  const ranked = pickBest(
    parseInnerTubeVideos(fixture).map((video) => scoreCandidate(video, RICK)),
  );

  assert.ok(ranked.best, 'expected a best candidate');
  assert.equal(ranked.best.videoId, 'dQw4w9WgXcQ');
  assert.notEqual(ranked.confidence, 'low');
  assert.equal(
    youtubeMusicUrl(ranked.best.videoId),
    'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
  );
});

test('InnerTube request body carries the verified WEB client context', () => {
  const body = innerTubeRequestBody('Rick Astley Never Gonna Give You Up');

  assert.equal(body.context.client.clientName, 'WEB');
  assert.equal(body.context.client.clientVersion, '2.20241201.01.00');
  assert.equal(body.context.client.hl, 'en');
  assert.equal(body.context.client.gl, 'US');
  assert.equal(body.query, 'Rick Astley Never Gonna Give You Up');
});

test('live and lengthless InnerTube renderers are dropped', () => {
  const data = {
    contents: [
      {
        videoRenderer: {
          videoId: 'onDemand',
          title: { simpleText: 'A song' },
          lengthText: { simpleText: '3:00' },
        },
      },
      {
        videoRenderer: {
          videoId: 'liveStream',
          title: { simpleText: 'A live stream' },
          lengthText: { simpleText: 'LIVE' },
        },
      },
      {
        videoRenderer: {
          videoId: 'noLength',
          title: { simpleText: 'A stream without a length' },
        },
      },
    ],
  };

  const videos = parseInnerTubeVideos(data);
  assert.deepEqual(
    videos.map((video) => video.videoId),
    ['onDemand'],
  );
});
