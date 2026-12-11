# Spotify and YouTube Music links

Paste either kind of link and get the other one. Tracks, albums and playlists. No login,
no database. Spotify -> YouTube Music needs no keys. YouTube Music -> Spotify works
without keys too, but an exact Spotify track needs a free Spotify app's client credentials;
without them every answer is a Spotify search link.

The page is static. One serverless function does the work: it cleans the input link, reads
public metadata from the source service, searches the other service, and ranks the results.

## What it handles

Spotify, forwards:

- `https://open.spotify.com/track/<id>`, `/album/<id>`, `/playlist/<id>`, `/artist/<id>`,
  `/episode/<id>`
- `intl-xx/` prefixes, `?si=` and `utm_*` tracking parameters
- `spotify:track:<id>` URIs
- Bare 22-character base62 track IDs
- `https://open.spotify.link/<short>` links, expanded through their redirect

YouTube and YouTube Music, backwards:

- `music.youtube.com/watch?v=<id>`, `www.youtube.com/watch?v=<id>`, `youtube.com/watch?v=<id>`,
  `m.youtube.com/watch?v=<id>`, `youtu.be/<id>`, `youtube.com/shorts/<id>`
- `music.youtube.com/playlist?list=<id>`, `youtube.com/playlist?list=<id>`
- `si`, `feature`, `pp`, `t`, `start` and `utm_*` parameters, dropped from the clean link
- A watch link that also carries `list=` is still treated as a single track

Free text, in either direction, becomes a direct YouTube search.

Every Spotify link is reduced to `https://open.spotify.com/<type>/<id>`. Every YouTube
link is reduced to `https://music.youtube.com/watch?v=<id>` or
`https://music.youtube.com/playlist?list=<id>`.

## How the match is chosen

### Spotify -> YouTube Music

For a track, the function searches YouTube for `artist + title`, then scores each result:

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
confidently wrong track.

### YouTube Music -> Spotify

The video title is split into a track title and an artist before searching:

- A `- Topic` channel is label audio: the channel is the artist and the title is the
  video title with remaster/version chrome removed.
- Otherwise the title splits on the first spaced `-`, `–` or `—`. The side carrying
  release chrome is the title, which handles both `Artist - Title (Official Video)` and
  the Latin upload convention `Title (Video Oficial) - Artist`.
- No separator: the whole title is the track title and the channel is the artist,
  flagged `artistFromChannel: true`.
- `(Official Video)`, `(Official Music Video)`, `(Official Visualizer)`, `(Audio)`,
  `(Lyric Video)`, `(Lyrics)`, `[Official ...]`, `[4K Remaster]`, `(HD)`, `(HQ)`,
  remaster text and a trailing `| ...` segment are stripped. `(feat. ...)` and
  `(with ...)` stay in the title and their names become extra artist terms.

The parsed artist and title become a Spotify Web API track search. Candidates are scored
with the same similarity functions: title similarity, a boost when the candidate's
artists contain the source artist or a featured artist, and duration drift (within 5
seconds is strong, within 10 seconds neutral, beyond that a penalty). The same
`high`/`medium`/`low` rule applies. Only `high` and `medium` return a Spotify track;
`low` returns `spotify: null` and the search link.

For a YouTube playlist, the first 100 items are read from the playlist itself. Without
credentials every row gets a Spotify search link. With credentials each row is searched
(four in flight, 60 second budget); unmatched or rate-limited rows keep their search link.

## API

`GET /api/resolve?q=<url|uri|id|free text>`

Spotify track response (unchanged):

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

Spotify album, playlist and artist responses use `kind`, `input`, `spotify`, `tracks`,
`matched` and `total`. Each track has `title`, `artist`, `durationMs`, `ytMusicUrl`,
`confidence` and `videoId`; unmatched tracks have `ytMusicUrl: null` and a `searchUrl`.

YouTube track response:

```json
{
  "kind": "youtube-track",
  "input": {
    "raw": "https://music.youtube.com/watch?v=dQw4w9WgXcQ&si=abc123",
    "clean": "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
    "type": "youtube-track",
    "id": "dQw4w9WgXcQ",
    "hadTracking": true
  },
  "source": {
    "title": "Never Gonna Give You Up",
    "artist": "Rick Astley",
    "artistFromChannel": false,
    "featuredArtists": [],
    "channel": "Rick Astley",
    "durationMs": 213000,
    "cover": "https://i.ytimg.com/...",
    "url": "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
    "isLive": false
  },
  "spotify": null,
  "spotifySearchUrl": "https://open.spotify.com/search/Rick%20Astley%20Never%20Gonna%20Give%20You%20Up",
  "confidence": "low",
  "alternatives": [],
  "credentialsConfigured": false
}
```

With credentials, `spotify` becomes `{ name, artists[], album, cover, durationMs, url }` for
`high` or `medium` confidence, and `alternatives` lists the other Spotify candidates. A
Spotify 429 or 5xx does not fail the request: the result keeps `spotify: null`,
`credentialsConfigured: true`, and adds a plain `spotifyError` sentence.

YouTube playlist response:

```json
{
  "kind": "youtube-playlist",
  "input": { "...": "..." },
  "source": {
    "name": "Popular Music Videos",
    "cover": "https://i.ytimg.com/...",
    "trackCount": 100,
    "url": "https://music.youtube.com/playlist?list=..."
  },
  "tracks": [
    {
      "title": "BELLAKEO",
      "artist": "Peso Pluma, Anitta",
      "durationMs": 235000,
      "spotifyUrl": null,
      "spotifySearchUrl": "https://open.spotify.com/search/...",
      "confidence": "low"
    }
  ],
  "matched": 0,
  "total": 100,
  "credentialsConfigured": false
}
```

Free text returns `{ "kind": "search", "query": "...", "results": [...] }`.

Errors are always JSON with a machine code and a human message:

| Status | Code        | Meaning                                      |
| ------ | ----------- | -------------------------------------------- |
| 400    | `BAD_INPUT` | Empty input, a malformed Spotify link, or a URL that is neither Spotify nor a YouTube track/playlist |
| 404    | `NOT_FOUND` | Private, deleted or expired entity on either service |
| 502    | `UPSTREAM`  | Spotify or YouTube fetch failed             |
| 504    | `TIMEOUT`   | An upstream request ran out of time          |

Successful responses carry
`Cache-Control: public, s-maxage=1800, stale-while-revalidate=3600`. The function also
keeps a module-level 30 minute cache of the last 200 resolved inputs, keyed by the clean
link in either direction.

## Spotify credentials

Exact Spotify matches for the reverse direction need a Spotify app with the Client
Credentials flow. Create a free app in the Spotify developer dashboard and set:

```bash
SPOTIFY_CLIENT_ID=...
SPOTIFY_CLIENT_SECRET=...
```

The function exchanges them at `https://accounts.spotify.com/api/token` with
`grant_type=client_credentials`, caches the token in module scope until 60 seconds before
`expires_in`, and sends it as a bearer token to
`https://api.spotify.com/v1/search?type=track`. Neither value is ever logged, put in a URL
or returned to the browser. Without these variables the reverse direction still works:
every result carries a Spotify search link and `credentialsConfigured: false`.

## Upstream endpoints

No private APIs. Forward:

- `https://open.spotify.com/embed/<type>/<id>` for the `__NEXT_DATA__` entity
- `https://open.spotify.com/oembed?url=<clean url>` as a track title/thumbnail fallback
- `POST https://www.youtube.com/youtubei/v1/search` (InnerTube WEB client) for the
  search JSON
- `https://www.youtube.com/results?search_query=<q>&sp=EgIQAQ%3D%3D` for `ytInitialData`,
  used only as a one-shot fallback when the JSON endpoint does not answer cleanly

Reverse:

- `POST https://www.youtube.com/youtubei/v1/player` for `videoDetails` (title, author,
  `lengthSeconds`, thumbnails); retried on `music.youtube.com` once when the WEB client
  answers with its intermittent bot check
- `https://www.youtube.com/oembed?url=<watch url>&format=json` as the video fallback
- `POST https://www.youtube.com/youtubei/v1/browse` with `browseId=VL<listId>` for playlist
  items (`lockupViewModel` nodes)
- `https://www.youtube.com/playlist?list=<id>` for the same items in `ytInitialData`, used
  only when the browse call does not answer cleanly
- `https://accounts.spotify.com/api/token` and `https://api.spotify.com/v1/search` only
  when credentials are configured

All requests use a desktop Chrome user agent. Spotify metadata goes through global `fetch`.
YouTube search posts JSON through global `fetch`; the HTML fallbacks use Node's HTTP/1.1
client because youtube.com closes multiplexed HTTP/2 sessions under concurrent scrapes.

## Run and test

```bash
node --test test/                                      # offline parsers + ranking, one live handler test
node scripts/probe.mjs '<spotify or youtube url|uri|id|text>'
```

`test/fixtures/yt-search-rick.json` is a saved `ytInitialData` result page and
`test/fixtures/yt-innertube-rick.json` is a saved InnerTube search response, so the forward
ranking tests run offline. `test/fixtures/spotify-search-rick.json` is a hand-built
shape fixture (marked in the file), not a recorded response, because no credentials were
available when the reverse direction was built.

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
`api/resolve.js` a 120 second maximum duration. Reverse-direction exact matches are the
only feature that reads environment variables.

## Limits

- The Spotify embed shape and the YouTube page/InnerTube shapes are not contracts. If
  either changes, parsing needs an update.
- YouTube may rate-limit, show a consent page or answer the player with a bot check,
  especially for large playlists. The player is retried on a second host, then oEmbed is
  used. Unmatched rows fall back to search links; a total upstream failure is a 502.
- Deep album cuts and non-English titles have fewer good results. Low confidence is
  deliberately returned as no answer.
- Forward collections are capped at 50 tracks and a 90 second budget. Reverse playlists
  are capped at 100 tracks and a 60 second budget.
- Without Spotify credentials the reverse direction never claims a Spotify track; it
  always gives a search link.
- The app is not affiliated with Spotify or YouTube.
