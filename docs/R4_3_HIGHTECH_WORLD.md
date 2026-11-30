# R4.3 High-Tech World Renewal

Branch `feature/r4.3-hightech-world`, based on `main` at
`3891d8ed76f9b6717020eb67bcd4bbf7cd99a2ba` (R4.2, the current production
release). Not merged and not deployed: both wait for Overlord approval.

## What changed compared with R4.2

| Area | R4.2 | R4.3 |
|---|---|---|
| Background | Procedural grid and rounded-rect facilities (`room.js`) | Overlord-selected artwork no. 4, `assets/worlds/hightech/background.webp` (1448×1086, 258 KB) |
| Layout | Two fitted rooms (460×560 portrait, 840×510 wide) | One 840×630 world fitted with letterbox; blurred copy of the art fills the margins, no stretching |
| Coordinates | Hard-coded in `layoutWorld()` | `map.json`: normalized 0–1 walkable area, collision, waypoints, spawns, hitboxes, repair, anchors, labels, z-order |
| Effects | Fans and rack LEDs drawn on procedural boxes | `effects.json` overlays on the painted equipment, driven by observations (below) |
| Hitboxes | Derived from facility rects | Read from the manifest, shared transform with the canvas |
| Fallback | — | If the theme, its manifest or the image fails (6 s timeout), the R4.2 room renders unchanged |
| Debug | `?fps=1` | `?debug=map` overlay (off by default) |
| Sharing | No OG tags | OG + Twitter card tags in static HTML, 1200×630 card (257 KB) |

Unchanged: Canvas2D engine, the hero's V3.1 atlases, frame counts, timings and
mirroring, the combat state machine and real incidents, the modal / bottom
sheet, R4.1 scroll-less layout, R4.2 admin Services, server APIs, DB schema,
XP/Reboot policy, collector, SSO/CSRF and control permissions. The only server
edit is the `.webp` entry in the local static MIME table (`server/api.py`);
production serves assets through nginx, which already knows `image/webp`.

### Files

- `static/public/assets/worlds/hightech/{background.webp,map.json,effects.json}`
- `static/public/assets/engine/theme.js` loads a theme and converts the manifest into the room object used by movement, combat and hitboxes
- `static/public/assets/engine/environment.js` draws the facility overlays, data transfers, the growing core and labels
- `static/public/assets/engine/debug.js` draws the mapping overlay
- `scene.js`, `room.js`, `combat.js`, `world.js`: small hooks so a themed room is used when available
- `static/public/assets/og/idle-ops-og-7f97bb8348.jpg`, built by `tools/build_og_card.py`
- `tools/qa_r43_browser.mjs` runs the regression below

Masters stay out of Git under `art/worlds/hightech/source/` and
`art/branding/source/`, following the repository's `art/.gitignore` rule.

## Map manifest

All coordinates are fractions of the 1448×1086 reference image. The engine
multiplies them by the 840×630 world size, so a new theme needs only a new
folder under `assets/worlds/` with the same three files.

- **Walkable**: floor inside the walls `[0.045, 0.13, 0.955, 0.85]`.
- **Collision**: the core platform plus each facility's painted equipment.
  Facility blocks reach the wall, so the hero never walks behind tall
  equipment. That keeps 2.5D depth correct without a cut-out foreground
  layer. Actors sort among themselves by foot position.
- **Waypoints**: nine corridor points added to the obstacle-corner graph.
- **Spawn**: hero home below the core; one monster spawn per facility on open
  floor.
- **Repair / approach**: in front of the top facilities and beside the bottom
  facilities.
- **Anchors**: the hero's feet `[0.5, 1.0]`, matching the sprite manifest.
- **Foreground**: supported but `null`. The art is a single flat layer, and
  collision keeps actors in front of the equipment.

## Mobile summary panel

On portrait screens (width ÷ height < 1.15) the world is pinned to the top of
the canvas. The space left below it holds a summary panel, sized to fit
without scrolling.

| Space below the world | Panel | Example |
|---|---|---|
| 240 px or more | Four facility cards, the real-incident line and as many recent world-log rows as fit whole | 390×844 (387 px) |
| 120 to 240 px | Four facility chips in one row and the incident line | 320×568 (138 px) |
| Under 120 px, landscape, desktop or fallback room | No panel; the world stays centered | 844×390, 1440×900 |

The cards reuse the public state already loaded for the detail sheets:

- **Development**: today's commits and development XP.
- **Web gate**: today's or recent requests, and 5xx responses.
- **Power & cooling**: CPU, temperature and host uptime.
- **Data storage**: disk usage.

An unobserved source shows "미관측" with a grey dot instead of a zero. A stale
source shows an amber dot. Tapping a card, the incident line or the log opens
the existing modal or bottom sheet. Log rows that would be cut off are hidden,
so the panel never scrolls or clips mid-row.

## Dynamic environment and observations

| Overlay | Source | Active | Observed, quiet | Unobserved |
|---|---|---|---|---|
| Core glow, rotating rings, beam | health | Bright, rings = 2 + tier, beam from tier 1 | — | Dim; red when unhealthy |
| Development monitors, status LEDs | today's eligible commits | Scanning monitors, blinking green | Steady dim, amber LED | None |
| Web gate portal, inbound particles | live traffic | Swirl and particles scale with requests | Steady glow | None |
| Fans, coil | live resources (CPU sets fan speed) | Turning | — | None |
| Storage rack LEDs | live disk reading | Blinking | — | None |
| Facility → core packets | the facility's own source | Moving | — | None |

Labels of unobserved facilities turn grey with a dashed outline. With reduced
motion, the scene stops its loop: overlays render as a still frame, with no
packets or particles. Core level growth keeps the R4 stages (Outpost →
Eternal Core) for ring count, color and stage label. Overlays only add light
to equipment that is already painted, so they draw nothing that duplicates the
art.

## OG and branding

- The card comes from the approved composition (1672×941), scaled to 1200 wide
  with 22 px cropped from the top. That frame keeps the logo, title, subtitle
  and slogan. No character, no release version.
- The generated logo in the composition did not match the official HD²LAB
  mark, so the official logo (`hd2lab-logo-official.png`, RGBA) is laid on
  top with a soft backing that hides the generated lettering.
- The JPEG is 1200×630 and 257,421 bytes. Its file name carries a content hash
  so link-preview caches refresh when the card changes.
- Tags in `static/public/index.html`: `og:title`, `og:description`, `og:image`
  (+ `secure_url`, `type`, `width`, `height`, `alt`), `og:url`, `og:type`,
  `og:site_name`, `og:locale`, `twitter:card` (`summary_large_image`),
  `twitter:title`, `twitter:description`, `twitter:image`, `twitter:image:alt`,
  and `canonical`.
- Public path verified on the Pi (read-only): `https://hd2lab.duckdns.org/idle-ops/`
  is served from `/opt/hd2lab-idle-ops/current/static/public/`. `/idle-ops/assets/`
  is a separate `alias` location, so `map.json` stays reachable even though the
  page location blocks `*.json`. Assets use `Cache-Control: public, max-age=300`
  and need no SSO.

## Lean QA (changed scope only)

Command: `PLAYWRIGHT_MODULE=… node tools/qa_r43_browser.mjs`. It uses its own
disposable demo DB. Evidence is in `docs/screenshots/r4.3/` and `qa-r43.json`.

| Check | Result |
|---|---|
| 1440×900, 390×844, 320×568, 844×390 landscape, watch/full screen | World fits and keeps its aspect (error 0), no page scroll |
| Hitbox vs art | Max drift 0.02 px at every size |
| Hero collision | 0 samples inside collision or off the floor (78 samples × 4 sizes, 550–600 units walked each) |
| Six animations in the themed world | idle, run, attack, repair, levelup, install all observed |
| Auto combat | Routine monsters spawn at manifest spawns and are fought (attack observed) |
| Modal open | World kept running (1.48 s advanced in 1.5 s) |
| Mobile bottom sheet | Unchanged (`mobile-390-sheet.jpg`) |
| Mobile summary panel | 390: full tier, 6 log rows, below the world, not clipped. 320: compact tier. Landscape and desktop: hidden. Card tap opens the matching sheet. No page scroll |
| Background blocked | Falls back to the R4.2 room with 4 facilities (`fallback-1440.jpg`) |
| Reduced motion | Loop stopped, still frame (`mobile-390-reduced.jpg`) |
| Debug overlay | Visible only with `?debug=map`, off by default |
| Render cost | 0.27 ms average render, 25.8 ms worst single frame (theme bitmap first paint), 955 frames |
| OG | 13 required tags present in raw HTML, `image/jpeg`, 1200×630, 257 KB |
| Unit tests | `node --test tests/js/*.mjs` (30 pass), `python3 -m unittest discover -s tests` OK |

Not repeated: backend, collector, SSO, admin Services, DB. These are unchanged
and covered by R4.1/R4.2 evidence. The real-incident combat path is unchanged
code, also covered by R4/R4.2 QA. R4.3 only moves where incidents appear.

`tools/qa_r4_browser.mjs` still asserts `room.compact === true` on mobile.
Themed worlds use one world size, with `compact` false and a `portrait` flag
instead, so that one R4-era assertion no longer applies while the theme is
active.

## Release readiness and open items

Ready for Overlord review. Deployment would copy `static/public` into a new
release folder, as in R4.2. No nginx, systemd or DB step is needed.

Open items:

1. **Mobile portrait scale.** The space left below the world is now the
   summary panel. The world itself is still 372×279 on a 390 px phone, so the
   hero and labels stay small. A portrait variant of the art remains optional.
2. **Cut-out foreground.** Letting the hero walk behind equipment would need
   alpha-separated facility layers from the artist. The schema already
   supports `foreground`.
3. **OG logo overlay.** Please confirm the official-logo replacement looks
   right on the card (`static/public/assets/og/`). After deploying, refresh
   the link-preview caches (Kakao, Slack, X) once.
