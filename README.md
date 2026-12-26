# Utubs — watch together

Minimal monochrome watch-together video aggregator: paste a link or search,
share a room code, everyone watches in sync. iPhone-friendly, Russian UI.

- Public site: https://utubs.github.io (minified build only, repo
  `utubs/utubs.github.io`)
- Mirror: https://utube-rho.vercel.app (manual Vercel deploy, not linked to git)
- Room/search backend: https://utube-room.vercel.app (`api/room.js`,
  `api/search.js`, separate Vercel project `utube-room`)
- This repo is private source. Never push unminified source to the public repo.

## Files

- `index.html`, `style.css`, `app.js` — static frontend, no build step
- `api/room.js` — room state/actions long-poll backend (in-memory per
  serverless instance; host secret + session + seq, rate limits, caps)
- `api/search.js` — VK Video (anonymous web token, server-side only) and
  OK.ru search proxy with cache/rate limit/timeouts
- `api/publish.js` — ntfy relay fallback (strict topic shape, rate limited)
- `test.js` — Node core tests: `node test.js`
- `vercel.json` — headers/CSP for the Vercel mirror (Pages gets meta CSP)

## Rooms

Host-authoritative state over three transports: own backend (primary),
PeerJS WebRTC, community ntfy (adminforge/mzte). Seq gating dedupes; guest
actions are acked via ackIds with retry. Anyone who knows the 6-char code
can read state/chat and join; state is not encrypted. Backend state lives
in serverless instance memory — cross-instance misses are mitigated by
fallbacks and guest fast-poll, not eliminated. Persistent storage is the
known next step.

## Players and search

24 hostings, official embeds first; YouTube IFrame API plus mirror DASH
(original audio track selection) for blocked networks/embedding-prohibited
videos. VK/Rutube/Vimeo transport via player APIs; other embeds sync
approximately. Search: YouTube, VK, OK.ru, PeerTube, Internet Archive,
Wikimedia, round-robin top 10. Custom `.m3u` catalogs and library import.
CDN scripts (dash.js/hls.js/PeerJS) pinned with SRI hashes verified against
both jsDelivr and unpkg.
