# Build card: spotify2ytm

You are building a small static dashboard + one serverless function. Work ONLY inside
`/home/hermes/workspace/spotify2ytm`. Do not run any `git` command (the orchestrator commits).
Do not deploy. Do not touch any file outside this directory.

## What it does

User pastes a Spotify link. The app strips tracking params (`?si=`, `utm_*`) to a clean canonical
link, resolves the track against YouTube and returns a **YouTube Music** link, with copy buttons for
every link. No API keys, no login, no database.

## Verified backend facts (probed by the orchestrator, 2026-12-11 — use exactly these)

1. **Canonical clean link.** Any of these inputs are valid: `https://open.spotify.com/track/<id>`,
   `/album/<id>`, `/playlist/<id>`, `/artist/<id>`, `/episode/<id>`, `intl-xx/` prefix, `spotify:track:<id>`
   URI, `https://open.spotify.link/<short>`. Strip all query params and the `intl-xx/` segment; output
   `https://open.spotify.com/<type>/<id>`. A bare 22-char base62 ID is a track.
2. **Metadata, no auth, no CORS problem server-side:**
   `GET https://open.spotify.com/embed/<type>/<id>` with a desktop Chrome UA returns HTML whose
   `<script id="__NEXT_DATA__" type="application/json">` holds
   `props.pageProps.state.data.entity` with:
   - `type` (`track`|`album`|`playlist`|`artist`), `name`, `title`, `subtitle` (artist line for
     album/playlist), `uri`, `id`, `duration` (ms), `isPlayable`, `isExplicit`
   - `coverArt.sources[0].url` (album/playlist) or `visualIdentity.image[].url` (track — inspect at
     runtime and fall back to the oEmbed thumbnail below)
   - `trackList[]` of `{uri, title, subtitle, duration, isExplicit}` for album and playlist
     (probed: album "Whenever You Need Somebody" = 10 tracks; playlist "Today's Top Hits" = 50)
   - `artists[]` `{name, uri}` on a track
   Fallback for a track's title/artist/thumbnail if embed parsing fails:
   `GET https://open.spotify.com/oembed?url=<clean url>` → `{title, thumbnail_url}` (title only; no
   artist).
3. **YouTube search without a key.** `GET https://www.youtube.com/results?search_query=<q>&sp=EgIQAQ%3D%3D`
   with a desktop Chrome UA returns ~1.2 MB HTML containing
   `var ytInitialData = {...};</script>`. Extract with a regex up to `;var ` / `;</script>`, JSON.parse,
   then walk recursively collecting every `videoRenderer`. Each has `videoId`,
   `title.runs[].text`, `ownerText.runs[0].text`, `lengthText.simpleText` (`m:ss`), `thumbnail.thumbnails[]`,
   `viewCountText`. Probed query `Rick Astley Never Gonna Give You Up` returned 20 videos, top hit
   `dQw4w9WgXcQ` (3:34).
4. **YouTube Music link form:** `https://music.youtube.com/watch?v=<videoId>` — always valid for any
   video ID. Also return `https://www.youtube.com/watch?v=<videoId>`.

## Ranking (this is the product; get it right)

Score each candidate, pick the highest, and expose the top 4 as alternatives with their scores.

- Title similarity: normalise both sides (lowercase, strip `(feat …)`, `[official …]`, punctuation,
  unicode NFKD), then token Jaccard *and* a Damerau/Levenshtein ratio; combine.
- `+` boost when the channel name contains the artist name (case-insensitive).
- `+` boost when the channel ends in `- Topic` (label-supplied audio == the YouTube Music track).
- `−` penalties for `live`, `cover`, `remix`, `sped up`, `nightcore`, `reaction`, `8d`, `lyrics`,
  `karaoke`, and for duration drift: parse `m:ss`/`h:mm:ss`, compare to Spotify `duration` (`213560`
  ms = `3:34`); exact within ±3 s is a strong boost, ±8 s neutral, beyond that a penalty.
- Confidence: `high` when best score is clearly ahead of the runner-up (score gap ≥ 0.15) and its
  title similarity ≥ 0.6; `medium` when similarity ≥ 0.4; otherwise `low`. When `low`, return
  `best: null` and let the UI show the search links instead of a confidently wrong track. Never
  present a low-confidence match as the answer.

## API contract — `api/resolve.js` (Vercel Node function, ESM)

- `GET /api/resolve?q=<url|uri|id|free text>`
- `200` for a track:
  `{"kind":"track","input":{"raw","clean","type":"track","id"},"spotify":{name,artists[],album,cover,durationMs,url},"best":{videoId,title,channel,duration,score,confidence,ytMusicUrl,ytUrl,thumb}|null,"alternatives":[…],"searchedQuery":"…"}`
- `200` for album/playlist:
  `{"kind":"playlist"|"album","input":{…},"spotify":{name,subtitle,cover,trackCount,url},"tracks":[{title,artist,durationMs,ytMusicUrl|null,confidence,videoId|null}],"matched":n,"total":m}`
  Resolve at most 50 tracks with concurrency 4 and a per-track time budget; a track that cannot be
  matched gets `ytMusicUrl: null` and the UI shows a search link for it.
- Free text (not a Spotify thing) → `{"kind":"search","results":[…]}`.
- Errors, always JSON with a machine `code` + human `message`: `400 BAD_INPUT`,
  `404 NOT_FOUND` (private/deleted entity), `502 UPSTREAM` (YouTube or Spotify fetch failed),
  `504 TIMEOUT`. Never return an HTML error page.
- Cache: module-level `Map`, key = clean input, TTL 30 min, max ~200 entries. Send
  `s-maxage=1800, stale-while-revalidate=3600` on 200s.
- No npm dependencies. Node 20+ global `fetch`, `AbortController`, `node:test` only.

## Files

```
spotify2ytm/
  package.json          {"type":"module","private":true,"scripts":{"test":"node --test test/"}}
  vercel.json           {"outputDirectory":"public","cleanUrls":true,"functions":{"api/resolve.js":{"maxDuration":60}}}
  api/resolve.js        thin handler: parse query, call lib, map errors to JSON + status
  lib/spotify.mjs       parseSpotifyInput(), fetchSpotifyEntity()
  lib/youtube.mjs        searchVideos(), scoreCandidate(), parseDuration(), parseVideoRenderers()
  lib/resolve.mjs       resolveTrack(), resolveCollection(), searchOnly()
  lib/http.mjs          fetchWithTimeout, desktop UA constant, cachedFetch
  public/index.html     the dashboard
  public/styles.css     hand-written CSS, no framework, no CDN
  public/app.js         view logic, copy buttons, history, states
  test/parse.test.mjs   URL/URI/id parsing + param stripping (offline)
  test/score.test.mjs   ranking against fixture ytInitialData JSON saved under test/fixtures/
  scripts/probe.mjs     `node scripts/probe.mjs "<url>"` → prints the resolver's JSON for real input
  README.md             one page: what it does, endpoints it calls, deploy note, limits
```

Save at least one real `ytInitialData` result page as `test/fixtures/yt-search-rick.json` (fetch it
once) so the ranking tests run offline.

## UI brief (Operate mode — a tool, not a landing page)

Layout top to bottom, one column, max-width ~880px, works at 360px wide:

1. Heading "Spotify to YouTube Music" and one line of plain sub-copy: paste a link, get the
   YouTube Music link. No eyebrow/kicker label above the heading (banned).
2. The input row: a large text field + "Find it" button. Paste auto-resolves after ~350 ms; Enter
   resolves immediately. A "Paste" button reads the clipboard where permission allows.
3. The stripped link strip: when the input had `?si=`, show the clean URL with a `Copy` button and a
   small "tracking removed" note. Copy confirms inline by turning the label to "Copied" for 1.2 s
   (no toast stack).
4. Result block: cover art (56–72 px, rounded, with a subtle ring), track title, artist, album,
   duration. Two link actions — **YouTube Music** (primary, opens in a new tab) and **Copy link** —
   plus a secondary line: "on YouTube" link and a `Copy YouTube link`. Below, an "Other matches"
   disclosure listing up to 3 alternatives, each with title, channel, duration and its own copy
   button.
5. Playlist/album block: name, cover, "n of m matched", a `Copy all links` button (newline-separated,
   ordered like the tracklist), and a table-ish list of tracks: title, artist, duration, and either
   `Copy` + open-link when matched or "search on YouTube Music" when not. Rows are not cards.
6. History: last 8 resolved links, stored in `localStorage` (`s2y.history`), one line each
   (title + type), click to re-resolve, with a `Clear` control. Hidden when empty.
7. States, all of them real: idle hint, resolving (a slim indeterminate progress bar under the
   input, input disabled, button label "Finding…"), `low` confidence (show search links + "not sure
   this is the same track" in plain words), `NOT_FOUND` (say the link is private or gone and suggest
   re-copying from Spotify), `UPSTREAM` (offer a plain YouTube Music search link as escape hatch),
   and free text (searched YouTube directly).

Visual direction — pick this and hold it:

- Deep charcoal canvas `#0b0d0f`, raised surface `#14181b`, hairline borders `rgba(255,255,255,.08)`,
  text `#e9edef`, muted `#98a3a9`. One accent: signal lime `#c6f24e`, used only for the primary
  action, the focus ring, and the resolved-link rail. No second accent, no Spotify green, no
  YouTube red.
- Body text ≥ 4.5:1 against its own background; control borders ≥ 3:1. Compute it, do not eyeball.
- System UI sans stack (`ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, …`), display
  sizes with `letter-spacing: -0.02em`, durations and IDs in `font-variant-numeric: tabular-nums`.
  Monospace is allowed for IDs and URLs only.
- Spacing: 8 px scale, tight inside groups, generous between blocks, more space above a heading
  than below it.
- One authored motion moment: the result block entering with a short fade + 6 px rise on
  `cubic-bezier(.16,1,.3,1)` 220 ms. Everything else (hover, focus, copy confirm) is instant or
  ≤120 ms. Honour `prefers-reduced-motion`.
- Theme the browser surfaces: `::selection`, focus-visible ring (2 px lime at 3 px offset),
  `caret-color`, thin custom scrollbar on the history list.
- Banned: gradient text, glass/blur decoration, coloured left borders > 1 px, hard offset shadows,
  emoji as icons, same-size icon+heading+text card grids, nested cards, a kicker above the heading.
  Icons: inline SVG, 1.5 px stroke, one family, 16 or 20 px.
- Copy tone: plain sentences, sentence case, no exclamation marks, no em dashes, no "Oops".

## Acceptance checks (run these, paste the real output in your final message)

1. `node --test test/` — all green (parser + ranking fixtures).
2. `node scripts/probe.mjs 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=abc123'` →
   `kind: track`, `input.clean === 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT'`,
   `best.confidence` not `low`, best `videoId` non-empty.
3. `node scripts/probe.mjs 'https://open.spotify.com/album/6XhjNHCyCDyyGJRM5mg40G'` → `kind: album`,
   `tracks.length === 10`, `matched >= 8`.
4. `node scripts/probe.mjs 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT'` run through
   `api/resolve.js` with a stubbed `req`/`res` (test/handler.test.mjs) → status 200 and JSON body.
5. `node -e "..."`-free: exercise the UI by opening `public/index.html` with a jsdom-free check —
   instead run `node --check public/app.js` and `node --check lib/*.mjs` for syntax, and confirm the
   page references only relative assets (`grep -n 'http' public/index.html` shows no CDN).
6. Report the final tree with `find . -type f -not -path '*/node_modules/*' | sort`.

Do not stop at a skeleton: every state above must be implemented and the three probe commands must
show real upstream data.
