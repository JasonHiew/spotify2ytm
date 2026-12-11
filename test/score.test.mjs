import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  damerauLevenshtein,
  normalizeTitle,
  parseDuration,
  parseVideoRenderers,
  pickBest,
  scoreCandidate,
  titleSimilarity,
  youtubeMusicUrl,
} from '../lib/youtube.mjs';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/yt-search-rick.json', import.meta.url), 'utf8'),
);

const RICK = {
  title: 'Never Gonna Give You Up',
  artists: 'Rick Astley',
  durationMs: 213_560,
};

function scoredFixture(context = RICK) {
  return parseVideoRenderers(fixture).map((video) =>
    scoreCandidate(video, context),
  );
}

test('fixture contains the probed result page and its top hit', () => {
  const videos = parseVideoRenderers(fixture);

  assert.equal(videos.length, 20);
  assert.equal(videos[0].videoId, 'dQw4w9WgXcQ');
  assert.equal(videos[0].channel, 'Rick Astley');
  assert.equal(videos[0].duration, '3:34');
  assert.equal(parseDuration(videos[0].duration), 214);
});

test('ranking picks the official Rick Astley result with good confidence', () => {
  const ranked = pickBest(scoredFixture());

  assert.ok(ranked.best, 'expected a best candidate');
  assert.equal(ranked.best.videoId, 'dQw4w9WgXcQ');
  assert.notEqual(ranked.best.confidence, 'low');
  assert.ok(['high', 'medium'].includes(ranked.confidence));
  assert.ok(ranked.best.score > 0.5);
  assert.equal(
    youtubeMusicUrl(ranked.best.videoId),
    'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
  );
});

test('alternatives are exposed with scores and no duplicate of the best', () => {
  const ranked = pickBest(scoredFixture());

  assert.equal(ranked.alternatives.length, 4);
  assert.ok(ranked.alternatives.every((item) => typeof item.score === 'number'));
  assert.ok(
    ranked.alternatives.every(
      (item) => item.videoId !== ranked.best.videoId,
    ),
  );
});

test('a nonsense title is low confidence and returns no best answer', () => {
  const ranked = pickBest(
    scoredFixture({
      title: 'Completely Different Song',
      artists: 'Nobody At All',
      durationMs: 100_000,
    }),
  );

  assert.equal(ranked.confidence, 'low');
  assert.equal(ranked.best, null);
});

test('confidence rules follow the gap and similarity thresholds', () => {
  const high = pickBest([
    { score: 0.9, similarity: 0.8, viewCount: 10 },
    { score: 0.5, similarity: 0.5, viewCount: 1 },
  ]);
  assert.equal(high.confidence, 'high');
  assert.equal(high.best.score, 0.9);

  const medium = pickBest([
    { score: 0.8, similarity: 0.5, viewCount: 10 },
    { score: 0.5, similarity: 0.3, viewCount: 1 },
  ]);
  assert.equal(medium.confidence, 'medium');
  assert.equal(medium.best.confidence, 'medium');
});

test('penalty words and duration drift lower a candidate', () => {
  const base = scoreCandidate(
    { title: 'Never Gonna Give You Up', channel: 'Rick Astley', duration: '3:34', viewCount: 1 },
    RICK,
  );

  const variants = [
    'Never Gonna Give You Up (Live)',
    'Never Gonna Give You Up (Cover)',
    'Never Gonna Give You Up (Remix)',
    'Never Gonna Give You Up (Sped Up)',
    'Never Gonna Give You Up (Nightcore)',
    'Never Gonna Give You Up (Reaction)',
    'Never Gonna Give You Up (8D Audio)',
    'Never Gonna Give You Up (Lyrics)',
    'Never Gonna Give You Up (Karaoke)',
  ];

  for (const title of variants) {
    const candidate = scoreCandidate(
      { title, channel: 'Rick Astley', duration: '3:34', viewCount: 1 },
      RICK,
    );
    assert.ok(candidate.score < base.score, title);
    assert.ok(
      candidate.reasons.some((reason) => reason.startsWith('penalty:')),
      title,
    );
  }

  const drifted = scoreCandidate(
    { title: 'Never Gonna Give You Up', channel: 'Rick Astley', duration: '5:00', viewCount: 1 },
    RICK,
  );
  assert.ok(drifted.score < base.score);
  assert.ok(drifted.reasons.includes('duration-drift'));
});

test('artist and Topic channel boosts raise the score', () => {
  const unsigned = scoreCandidate(
    { title: 'Never Gonna Give You Up', channel: 'Some Uploader', duration: '3:34', viewCount: 1 },
    RICK,
  );
  const artist = scoreCandidate(
    { title: 'Never Gonna Give You Up', channel: 'Rick Astley', duration: '3:34', viewCount: 1 },
    RICK,
  );
  const topic = scoreCandidate(
    { title: 'Never Gonna Give You Up', channel: 'Rick Astley - Topic', duration: '3:34', viewCount: 1 },
    RICK,
  );

  assert.ok(artist.score > unsigned.score);
  assert.ok(topic.score > artist.score);
  assert.ok(artist.reasons.includes('artist-channel'));
  assert.ok(topic.reasons.includes('topic-channel'));
});

test('parseDuration handles m:ss, h:mm:ss, live and junk', () => {
  assert.equal(parseDuration('3:34'), 214);
  assert.equal(parseDuration('0:59'), 59);
  assert.equal(parseDuration('1:02:03'), 3723);
  assert.equal(parseDuration('LIVE'), null);
  assert.equal(parseDuration(''), null);
  assert.equal(parseDuration('not a duration'), null);
  assert.equal(parseDuration(null), null);
});

test('normalizeTitle drops credits, release chrome, accents and punctuation', () => {
  assert.equal(
    normalizeTitle('Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)'),
    'rick astley never gonna give you up',
  );
  assert.equal(normalizeTitle('Song (feat. Someone)'), 'song');
  assert.equal(normalizeTitle('Café & Bar'), 'cafe and bar');
  assert.equal(normalizeTitle("Today’s Top Hits"), 'todays top hits');
  assert.equal(normalizeTitle('Video Games'), 'video games');
  assert.equal(normalizeTitle('Song [Official Lyric Video]'), 'song');
});

test('titleSimilarity is high for the same title and low for another song', () => {
  assert.equal(titleSimilarity('Never Gonna Give You Up', 'Never Gonna Give You Up'), 1);
  assert.ok(
    titleSimilarity(
      'Never Gonna Give You Up',
      'Never Gonna Give You Up (Official Video)',
    ) > 0.9,
  );
  // Without artist context the leading credit still lowers the raw score,
  // which is why scoreCandidate strips it before comparing.
  assert.ok(
    titleSimilarity(
      'Never Gonna Give You Up',
      'Rick Astley - Never Gonna Give You Up (Official Video)',
    ) > 0.6,
  );
  assert.ok(
    titleSimilarity('Never Gonna Give You Up', 'Bohemian Rhapsody') < 0.3,
  );
});

test('damerauLevenshtein counts transpositions as one edit', () => {
  assert.equal(damerauLevenshtein('ab', 'ba'), 1);
  assert.equal(damerauLevenshtein('kitten', 'sitting'), 3);
  assert.equal(damerauLevenshtein('same', 'same'), 0);
});
