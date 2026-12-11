# Fix card 3: accessibility and touch targets (spotify2ytm)

Repo `/home/hermes/workspace/spotify2ytm`. Only this directory, no git, no deploy. The orchestrator
rendered the app in headless Chrome at 1280x900 and 390x844 and measured these two defects.

## Defect 1 — three buttons have no accessible name

In the track result, each of the three "Other matches" rows renders a copy button with an icon-only
label: 32px tall, 78px wide, `innerText` empty, no `aria-label`. Measured with
`[...document.querySelectorAll('button')].filter(n => n.offsetParent !== null)` →
`{ t: "", h: 32, w: 78, name: "" }` three times. The buttons work, but a screen reader announces
nothing.

Give every icon-only copy button a name that says what it copies — the track it belongs to, not just
"Copy" — e.g. `aria-label="Copy YouTube Music link for <track title>"`. Check every other icon-only
control in `public/app.js` the same way; the result panel's visible-label buttons are fine as they
are.

## Defect 2 — touch targets under 44px on a phone

Measured at 390px wide, on visible controls:

- `Copy` in the clean-link strip: 32px tall
- `on YouTube` link: 21px tall
- `Copy YouTube link`: 21px tall
- the `Clear` history control: 21px tall
- the three icon-only alternative buttons above: 32px

Fix with a coarse-pointer rule rather than by fattening everything on desktop: under
`@media (pointer: coarse)`, every interactive control must have a 44px minimum height (use padding
plus `min-height`, and keep the visual weight of the text links by letting the padding do the work,
not font size). Keep the desktop sizes as they are — 1280px measured clean and the hierarchy is
right. Do not restructure the layout.

## Acceptance — verify numerically and paste the output

1. At 390px, in headless Chrome or jsdom against the real page, after resolving
   `https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT`:
   every visible `button, a` has `getBoundingClientRect().height >= 44` on coarse-pointer emulation,
   and every visible button has non-empty text or `aria-label`. Paste both lists (one line each).
2. At 1280px those same controls keep their current heights (no regression to the desktop row).
3. `node --test test/` still green, `node --check public/app.js`.
4. `document.documentElement.scrollWidth === window.innerWidth` at 390px.
