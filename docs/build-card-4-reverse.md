# Build card 4: reverse direction (YouTube Music -> Spotify), spotify2ytm

Repo `/home/hermes/workspace/spotify2ytm`. Only this directory, no git, no deploy. Read `docs/brief.md`
for the existing architecture and keep the forward direction (Spotify -> YouTube Music) working
exactly as it does now. All 33 existing tests must stay green.

## Behaviour

The input box becomes two-way. Direction is detected from the host; there is no mode switch.

- Spotify hosts -> current behaviour, untouched.
- `music.youtube.com/watch?v=<id>`, `www.youtube.com/watch?v=<id>`, `youtube.com/watch?v=<id>`,
  `youtu.be/<id>`, `youtube.com/shorts/<id>`, `m.youtube.com/watch?v=<id>` -> reverse track.
- `music.youtube.com/playlist?list=<id>`, `youtube.com/playlist?list=<id>`, and `watch?v=..&list=..`
  (a watch link that carries a list is still a single track) -> reverse playlist.
- Strip `si`, `feature`, `pp`, `t`, `start`, `utm_*` to a canonical clean link:
  `https://music.youtube.com/watch?v=<id>` for a track, `https://music.youtube.com/playlist?list=<id>`
  for a playlist. The existing clean-link strip shows this, with the same "tracking removed" note.

## Verified upstream facts (probed by the orchestrator 2026-12-11, use these shapes)

1. **YouTube oEmbed, no auth:** `GET https://www.youtube.com/oembed?url=https://music.youtube.com/watch?v=<id>&format=json`
   -> `{title, author_name, author_url, thumbnail_url, ...}`. `title` is the raw video title,
   `author_name` is the channel name. Works for any public video.
2. **InnerTube player, no auth, same key/client as the existing search:**
   `POST https://www.youtube.com/youtubei/v1/player?key=<key>` with
   `{"context":{"client":{"clientName":"WEB","clientVersion":"2.20241201.01.00","hl":"en","gl":"US"}},"videoId":"<id>"}`
   -> `videoDetails {title, author, channelId, lengthSeconds, isLiveContent, shortDescription}`.
   Verified on 4 videos. Use player first, oEmbed as fallback; `lengthSeconds` gives the duration for
   matching, which oEmbed does not.
3. **Playlist contents (reverse playlist).** Two shapes return the same items; parse the one that
   appears, and do not guess at `playlistVideoRenderer`, which this YouTube client no longer emits:
   - `POST https://www.youtube.com/youtubei/v1/browse?key=<key>` with
     `{"context":{...same...},"browseId":"VL<listId>"}` -> ~100 `lockupViewModel` nodes, verified on
     `PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI`.
   - The same data is in `https://www.youtube.com/playlist?list=<id>` HTML inside `ytInitialData`.
   Each `lockupViewModel` has: `contentId` (the videoId), `contentType` = `LOCKUP_CONTENT_TYPE_VIDEO`,
   `metadata.lockupMetadataViewModel.title.content` (title),
   `metadata.lockupMetadataViewModel.metadata.contentMetadataViewModel.metadataRows[].metadataParts[].text.content`
   (first part is the artist/channel, a later part is the duration like `3:33`).
4. **Spotify search requires credentials. Do not try to fake it.** The orchestrator confirmed:
   `open.spotify.com/get_access_token` is edge-blocked (403), `api.song.link` returns
   `401 PUBLIC_API_ACCESS_DEPRECATED`, MusicBrainz has zero Spotify URL relationships, and DuckDuckGo
   returns a bot challenge. The only supported route is the Spotify Web API with a free app's
   client credentials:
   `POST https://accounts.spotify.com/api/token` with `grant_type=client_credentials`,
   `Authorization: Basic base64(client_id:client_secret)` -> `{access_token, expires_in}`; then
   `GET https://api.spotify.com/v1/search?q=<q>&type=track&limit=10` with `Authorization: Bearer <token>`.
   Read `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` from `process.env`. Cache the token in module
   scope until ~60 s before `expires_in` elapses. Never log either value and never put them in a URL.

## Title/artist parsing (this decides quality; test it directly)

Video titles are messy. Derive `{title, artist}` like this:
- Channel `Rick Astley - Topic` -> the channel is the artist, and the video title is the track title
  with remaster/version chrome removed (`Never Gonna Give You Up (2022 Remaster)` -> `Never Gonna
  Give You Up`). This is the highest-trust case: it is label audio.
- Otherwise split on the first ` - `, ` – ` or ` — ` when both sides are non-empty:
  `Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)` -> artist `Rick Astley`,
  title `Never Gonna Give You Up`.
- No separator: treat the whole thing as the title and leave `artist` as the channel name, flagged
  `artistFromChannel: true`.
- Strip from both sides: `(Official Video)`, `(Official Music Video)`, `(Official Visualizer)`,
  `(Audio)`, `(Lyric Video)`, `(Lyrics)`, `[Official ...]`, `[4K Remaster]`, `(HD)`, `(HQ)`, and any
  trailing `| ...` segment. Keep `(feat. ...)` and `(with ...)` in the title, because Spotify's
  search matches on them, and also extract the featured artists as extra artist terms.

## API contract additions (keep every existing field)

Reverse track:
`{"kind":"youtube-track","input":{"raw","clean","type":"youtube-track","id"},"source":{"title","artist","artistFromChannel","channel","durationMs","cover","url","isLive"},"spotify":{...}|null,"spotifySearchUrl":"https://open.spotify.com/search/<encoded artist + title>","confidence":"high|medium|low","alternatives":[...],"credentialsConfigured":false}`

Reverse playlist:
`{"kind":"youtube-playlist","input":{...},"source":{"name","cover","trackCount","url"},"tracks":[{"title","artist","durationMs","spotifyUrl|null","spotifySearchUrl","confidence"}],"matched":n,"total":m,"credentialsConfigured":false}`

When `SPOTIFY_CLIENT_*` are absent: `spotify: null`, `credentialsConfigured: false`, and
`spotifySearchUrl` set on every track. When present: rank Spotify candidates with the same machinery as
the forward direction (move `normalizeTitle`, `damerauLevenshtein` and `titleSimilarity` out of
`lib/youtube.mjs` into `lib/similarity.mjs` and import them in both, behaviour unchanged), score on
title similarity, artist containment and duration drift (±5 s strong, ±10 s neutral), apply the same
`high`/`medium`/`low` rule, and return `spotify: {name, artists[], album, cover, durationMs, url}` for
`high`/`medium` only. `low` means `spotify: null` and the search link is the answer — same honesty rule
as forward.

A Spotify 429 or 5xx is not a crash: return the result with `spotify: null`,
`credentialsConfigured: true`, and a `spotifyError` string the UI can show in plain words.

## Files

Touch: `lib/spotify.mjs` (or a new `lib/youtube-link.mjs` for parsing YouTube input), a new
`lib/spotify-search.mjs`, `lib/similarity.mjs`, `lib/resolve.mjs`, `lib/resolve`'s error mapping,
`api/resolve.js` only if the response envelope needs it, `public/app.js`, `public/index.html`,
`public/styles.css`, `README.md`, and tests. Keep the file count honest: no new abstractions beyond
these.

## UI

- Heading becomes `Spotify and YouTube Music links`; lede: "Paste either kind of link and get the
  other one. Tracks, albums and playlists." Placeholder mentions both hosts. No second mode control.
- Reverse track result: a card with the channel/cover, the parsed artist and title, the duration, then
  **Open on Spotify** (primary) when an exact track exists, otherwise **Search Spotify** (primary,
  opens the search URL) plus **Copy search link**, with one plain sentence under it when the exact
  track is unavailable: "Exact match needs free Spotify credentials, so this opens a search instead."
  Always also offer **Copy Spotify link** (exact) or **Copy search link**, and the canonical YouTube
  Music link with its own copy control.
- Reverse playlist result: name, cover, "n of m on Spotify" (or "n tracks" when there are no
  credentials), `Copy all links`, and rows with the same structure as the forward playlist.
- History entries record direction: a `SPOTIFY` or `YOUTUBE` tag, and clicking one re-resolves through
  the same input path.
- Every new control follows the existing rules: 44 px minimum on coarse pointers, an accessible name
  on every icon-only button, no emoji, sentence case, no exclamation marks, no em dashes.

## Acceptance — run and paste real output

1. `node --test test/` green, including new offline tests for: every YouTube URL form listed above
   parsing to the right id and clean link; the title/artist parser on the six real titles below;
   ranking of a saved Spotify search fixture (create one by hand from the documented shape, since
   credentials are absent — mark it clearly as a shape fixture).
   Titles to cover: `Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)`,
   `Never Gonna Give You Up (2022 Remaster)` on channel `Rick Astley - Topic`,
   `Don Toliver - VOGUE (feat. Tame Impala & FKA twigs) [Official Visualizer]`,
   `BELLAKEO (Video Oficial) - Peso Pluma, Anitta`, `The Beatles - Hey Jude (Remastered 2015)`,
   `lofi hip hop radio 📚 beats to relax/study to` (emoji in a title must not break anything).
2. `node scripts/probe.mjs 'https://music.youtube.com/watch?v=dQw4w9WgXcQ&si=abc123'` -> kind
   `youtube-track`, artist `Rick Astley`, title `Never Gonna Give You Up`, `spotify: null`,
   `credentialsConfigured: false`, clean link with no `si`.
3. Same for `https://youtu.be/dQw4w9WgXcQ?si=x` and `https://www.youtube.com/watch?v=GgyS2xBpSXg`
   (expect artist `Don Toliver`, featured artists present in the title).
4. `node scripts/probe.mjs 'https://music.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI'`
   -> kind `youtube-playlist`, `total >= 50`, every track has a title, artist and
   `spotifySearchUrl`.
5. Forward regression: track `4cOdK2wGLETKBW3PvgPWqT?si=abc` still resolves to `dQw4w9WgXcQ`
   `medium`; album `6XhjNHCyCDyyGJRM5mg40G` 10/10; playlist `37i9dQZF1DXcBWIGoYBM5M` `matched >= 43`.
6. Render both reverse results in headless Chrome at 1280 and 390: paste the reverse track and the
   reverse playlist, confirm no horizontal overflow, all visible controls `>= 44` px at 390, zero
   unnamed buttons, and paste the measured contrast for the new text blocks. Screenshot paths.
7. `node --check` on every changed JS/MJS file, and report the final file list.
