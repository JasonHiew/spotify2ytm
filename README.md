# Spotify to YouTube Music

Paste a Spotify track, album, playlist or artist link and get the matching YouTube Music
link. No login, no API keys, no database.

The page is static. One serverless function does the work: it cleans the Spotify link,
reads the public Spotify embed metadata, searches YouTube through its InnerTube JSON endpoint,
and ranks the candidates.

## What it handles

- `https://open.spotify.com/track/<id>`, `/album/<id>`, `/playlist/<id>`, `/artist/<id>`,
  `/episode/<id>`
- `intl-xx/` prefixes, `?si=` and `utm_*` tracking parameters
- `spotify:track:<id>` URIs
- Bare 22-character base62 track IDs
- `https://open.spotify.link/<short>` links, expanded through their redirect
- Free text, which becomes a direct YouTube search

Every Spotify link is reduced to `https://open.spotify.com/<type>/<id>` before it is used.

## How the match is chosen

For a track, the function searches YouTube for `artist + title` (the `sp=EgIQAQ` video
filter), then scores each result:

- Title similarity: Unicode NFKD folding, credit and release-chrome removal, then a
  combined token Jaccard and Damerau-Levenshtein ratio.
- A boost when the channel contains the artist, and a larger boost for a `- Topic`
  channel, which is the label-supplied audio track on YouTube Music.
- Duration drift against the Spotify duration: within 3 seconds is a boost, within
  8 seconds is neutral, beyond that is a penalty.
- Penalties for live, cover, remix, sped up, nightcore, reaction, 8D, lyrics and karaoke
  versions.

Confidence is `high` when the best score is at least 0.15 ahead of the runner-up and its
title similarity is at least 0.6. It is `medium` when similarity is at least 0.4. If it is
`low`, the API returns `best: null` and the UI offers search links instead of a
confidently wrong track. The four highest-scoring candidates are returned as alternatives.

For albums, playlists and artists, up to 50 tracks are resolved with five searches in
flight and a 90 second overall budget. A track that cannot be matched gets
`ytMusicUrl: null` and a search link in the UI.

## API

`GET /api/resolve?q=<url|uri|id|free text>`

Track response:

```json
{
  "kind": "track",
  "input": { "raw": "...", "clean": "...", "type": "track", "id": "..." },
  "spotify": {
    "name": "Never Gonna Give You Up",
    "artists": ["Rick Astley"],
    "album": null,
    "cover": "https://...",
    "durationMs": 213560,
    "url": "https://open.spotify.com/track/..."
  },
  "best": {
    "videoId": "dQw4w9WgXcQ",
    "title": "...",
    "channel": "Rick Astley",
    "duration": "3:34",
    "score": 1.24,
    "confidence": "medium",
    "ytMusicUrl": "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
    "ytUrl": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "thumb": "https://..."
  },
  "alternatives": [],
  "searchedQuery": "Rick Astley Never Gonna Give You Up"
}
```

Album, playlist and artist responses use `kind`, `input`, `spotify`, `tracks`, `matched`
and `total`. Each track has `title`, `artist`, `durationMs`, `ytMusicUrl`, `confidence`
and `videoId`; unmatched tracks have `ytMusicUrl: null` and a `searchUrl`.

Free text returns `{ "kind": "search", "query": "...", "results": [...] }`.

Errors are always JSON with a machine code and a human message:

| Status | Code        | Meaning                                      |
| ------ | ----------- | -------------------------------------------- |
| 400    | `BAD_INPUT` | Empty input, a malformed Spotify link, or a URL that is not Spotify |
| 404    | `NOT_FOUND` | Private, deleted or expired Spotify entity  |
| 502    | `UPSTREAM`  | Spotify or YouTube fetch failed             |
| 504    | `TIMEOUT`   | An upstream request ran out of time          |

Successful responses carry
`Cache-Control: public, s-maxage=1800, stale-while-revalidate=3600`. The function also
keeps a module-level 30 minute cache of the last 200 resolved inputs.

## Upstream endpoints

No private APIs and no keys:

- `https://open.spotify.com/embed/<type>/<id>` for the `__NEXT_DATA__` entity
- `https://open.spotify.com/oembed?url=<clean url>` as a track title/thumbnail fallback
- `POST https://www.youtube.com/youtubei/v1/search` (InnerTube WEB client) for the
  search JSON
- `https://www.youtube.com/results?search_query=<q>&sp=EgIQAQ%3D%3D` for `ytInitialData`,
  used only as a one-shot fallback when the JSON endpoint does not answer cleanly

All requests use a desktop Chrome user agent. Spotify metadata goes through global `fetch`.
YouTube search posts JSON through global `fetch`; the HTML fallback uses Node's HTTP/1.1
client because youtube.com closes multiplexed HTTP/2 sessions under concurrent scrapes.

## Run and test

```bash
node --test test/                                      # parser + ranking fixtures + live handler
node scripts/probe.mjs '<spotify url|uri|id|text>'     # real resolver JSON
```

`test/fixtures/yt-search-rick.json` is a saved `ytInitialData` result page and
`test/fixtures/yt-innertube-rick.json` is a saved InnerTube search response, so the ranking
tests run offline. The handler test makes one real request.

To run the page and the function together, use Vercel's local runtime:

```bash
npx vercel dev
```

Then open the URL it prints. The page calls `/api/resolve`, so opening `public/index.html`
directly from disk is not enough.

## Deploy

```bash
npx vercel deploy
```

`vercel.json` sets `outputDirectory` to `public`, enables clean URLs, and gives
`api/resolve.js` a 120 second maximum duration. No environment variables are required.

## Limits

- The Spotify embed shape and the YouTube results page are not contracts. If either
  changes, parsing needs an update.
- YouTube may rate-limit or return a consent page, especially when resolving a large
  playlist. Unmatched tracks fall back to search links; a total upstream failure is a 502.
- Deep album cuts and non-English titles have fewer good YouTube results. Low confidence
  is deliberately returned as no answer.
- Collections are capped at 50 tracks and a 90 second collection budget.
- The app is not affiliated with Spotify or YouTube.
