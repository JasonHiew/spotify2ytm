# Fix card: spotify2ytm, second pass

Repo: `/home/hermes/workspace/spotify2ytm`. Same rules as before: only this directory, no `git`
commands, no deploy. Read `docs/brief.md` for the build context. Two defects to fix and one
regression test each.

## Defect 1 — YouTube HTML scrape fails half the time under concurrency

Measured by the orchestrator just now, 16 scrape requests at concurrency 4:
`200,200,200,200,200,fail,fail,fail,fail,200,200,200,200,200,fail,fail` — the failures come back in
under 500 ms as `fetch failed` (connection reset), and 30 of 50 playlist tracks were lost to it. The
album only passed because 10 requests fit under YouTube's tolerance.

Replace the transport in `lib/youtube.mjs` with YouTube's own JSON search endpoint (InnerTube),
keeping the HTML scrape as a fallback. Verified facts, 2026-12-11:

- `POST https://www.youtube.com/youtubei/v1/search?key=AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8`
- headers: `content-type: application/json`, the same desktop Chrome UA already in `lib/http.mjs`
- body: `{"context":{"client":{"clientName":"WEB","clientVersion":"2.20241201.01.00","hl":"en","gl":"US"}},"query":"<q>"}`
- **16 of 16 requests answered `200` at concurrency 4** with this path while the HTML scrape was
  failing. Response is ~1.3 MB of JSON and contains the identical `videoRenderer` nodes (19 for
  `Rick Astley Never Gonna Give You Up`, first hit `dQw4w9WgXcQ`), so `parseVideoRenderers`,
  scoring and normalisation stay exactly as they are.
- Filter note: the InnerTube WEB client is not restricted to videos the way `sp=EgIQAQ%3D%3D` was.
  Skip candidates whose `lengthText` is missing/`LIVE`, and keep everything else going through the
  existing scorer, which already penalises live and non-music results.
- On a non-200, a JSON parse failure, or a body with zero `videoRenderer` nodes, fall back to the
  current HTML scrape once. Do not retry in a loop.

Then raise the collection ceiling so a 50-track playlist finishes comfortably inside the function's
limit: `COLLECTION_BUDGET_MS` to 90_000, `COLLECTION_CONCURRENCY` to 5, and `vercel.json`
`api/resolve.js` `maxDuration` to 120. Keep the per-track timeout and the "low confidence means no
answer" rule untouched.

## Defect 2 — a non-Spotify URL is silently treated as a search query

`node scripts/probe.mjs 'https://example.com/foo'` currently returns `kind: "search"` and searches
YouTube for the literal URL. Wrong: a pasted URL that is not Spotify should be rejected with
`400 BAD_INPUT` and a message that names the fix, e.g. "That is not a Spotify link. Paste an
open.spotify.com track, album or playlist link." — plain sentence case, no exclamation mark.

Rules:
- Input that parses as an `http`/`https` URL (or a bare `host.tld/path`) whose host is not a Spotify
  host → `BAD_INPUT` as above.
- Free text with no host and no scheme (`kendrick lamar not like us`) still searches YouTube.
- A Spotify-host URL with no recognisable `/<type>/<id>` → `BAD_INPUT` (already the shape, keep the
  message the same as the new one).
- A `spotify:` URI with a bad id, or a bare id that is not 22 base62 chars, behaves as today.

## Acceptance checks — run them and paste real output

1. `node --test test/` green, including two new cases: a non-Spotify URL returns 400 with code
   `BAD_INPUT` through `api/resolve.js`, and InnerTube-response parsing yields the expected top
   `videoId` from a saved fixture (`test/fixtures/yt-innertube-rick.json`, fetch and commit one
   real response).
2. `node scripts/probe.mjs 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'` →
   `matched` **≥ 45 of 50**, and paste the elapsed wall time. If it lands below 45, say so with the
   per-track failure codes instead of claiming success.
3. `node scripts/probe.mjs 'https://open.spotify.com/album/6XhjNHCyCDyyGJRM5mg40G'` → 10/10.
4. `node scripts/probe.mjs 'https://example.com/foo'` → `BAD_INPUT`, no search results.
5. `node scripts/probe.mjs 'kendrick lamar not like us'` → `kind: "search"`, 12 results.
6. `node --check` on every changed file.
