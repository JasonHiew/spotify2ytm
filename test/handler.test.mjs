import test from 'node:test';
import assert from 'node:assert/strict';

import handler from '../api/resolve.js';

function createRes() {
  const state = {
    statusCode: 200,
    headers: {},
    body: '',
  };

  return {
    state,
    get statusCode() {
      return state.statusCode;
    },
    set statusCode(value) {
      state.statusCode = value;
    },
    setHeader(name, value) {
      state.headers[String(name).toLowerCase()] = value;
    },
    getHeader(name) {
      return state.headers[String(name).toLowerCase()];
    },
    end(body = '') {
      state.body = body;
    },
  };
}

function jsonBody(res) {
  return JSON.parse(res.state.body);
}

test('empty query returns JSON 400 BAD_INPUT', async () => {
  const res = createRes();
  await handler({ query: {}, url: '/api/resolve' }, res);

  assert.equal(res.state.statusCode, 400);
  assert.match(res.state.headers['content-type'], /application\/json/);
  assert.equal(res.state.headers['cache-control'], 'no-store');
  const body = jsonBody(res);
  assert.equal(body.code, 'BAD_INPUT');
  assert.equal(body.error.code, 'BAD_INPUT');
  assert.ok(body.message.length > 0);
});

test('an invalid Spotify URL returns JSON 400 BAD_INPUT', async () => {
  const res = createRes();
  await handler(
    {
      query: { q: 'https://open.spotify.com/track/not-an-id' },
      url: '/api/resolve',
    },
    res,
  );

  assert.equal(res.state.statusCode, 400);
  const body = jsonBody(res);
  assert.equal(body.code, 'BAD_INPUT');
});

test(
  'live track request returns 200 with a resolved YouTube Music link',
  { timeout: 60_000 },
  async () => {
    const res = createRes();
    await handler(
      {
        query: { q: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT' },
        url: '/api/resolve',
      },
      res,
    );

    assert.equal(res.state.statusCode, 200);
    assert.match(res.state.headers['content-type'], /application\/json/);
    assert.match(
      res.state.headers['cache-control'],
      /s-maxage=1800.*stale-while-revalidate=3600/,
    );

    const body = jsonBody(res);
    assert.equal(body.kind, 'track');
    assert.equal(
      body.input.clean,
      'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
    );
    assert.ok(body.best, 'expected a best match');
    assert.ok(body.best.videoId);
    assert.notEqual(body.best.confidence, 'low');
    assert.match(body.best.ytMusicUrl, /^https:\/\/music\.youtube\.com\/watch\?v=/);
  },
);

test('a non-Spotify URL returns JSON 400 BAD_INPUT, not a YouTube search', async () => {
  const res = createRes();
  await handler(
    { query: { q: 'https://example.com/foo' }, url: '/api/resolve' },
    res,
  );

  assert.equal(res.state.statusCode, 400);
  assert.match(res.state.headers['content-type'], /application\/json/);
  const body = jsonBody(res);
  assert.equal(body.code, 'BAD_INPUT');
  assert.equal(body.error.code, 'BAD_INPUT');
  assert.match(body.message, /not a Spotify link/);
  assert.equal(body.kind, undefined);
  assert.equal(body.results, undefined);
});
