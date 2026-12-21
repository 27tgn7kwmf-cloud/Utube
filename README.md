# Utube — watch together

Minimal watch-together video aggregator: paste a link (or search), share a room
code, everyone watches in sync. Black/white/hairlines/one red, iPhone-friendly.

**This repository is private and code-only. There is no GitHub Pages deploy**
(Pages needs a public repo on the free plan, and this project stays private).
The site is a plain static build with no build step, so it can later deploy
from this private repo to Vercel or an own server unchanged.

## Files

- `index.html` — page structure
- `style.css` — all styling
- `app.js` — link parser, players, PeerJS rooms, search (no secrets, no keys)
- `vercel.json` — static deploy config for Vercel (headers, clean URLs, no-cache for app files)

## How rooms work without a server

Rooms run peer-to-peer over WebRTC data channels via the public PeerJS broker.
The room host is authoritative: play/pause/seek/queue/chat state is broadcast
from the host's browser. Consequences, honestly:

- The host tab must stay open; if the host leaves, the room ends.
- Room codes live in the URL hash (`#ABC123`) — share the link or the code.
- No accounts, no database, nothing stored server-side by this app.

## Playback

Official embeds first: YouTube via the IFrame API (sync, `playsinline`),
Vimeo/Dailymotion/Twitch/Rutube/VK/OK.ru/PeerTube/Odysee/Rumble/BitChute/
Streamable/Archive/TED/Niconico/Bilibili/Youku/Facebook/Instagram/X/Kick/
Wikimedia via their embed players, direct files and HLS in a native player.

Known limits are labelled in the UI: Dailymotion embeds currently answer 403,
Facebook usually wants login, `.mkv/.avi/.wmv/.flv` do not play in iPhone
Safari, live streams sync to the live edge.

Search uses CORS-friendly public APIs (an Invidious mirror for YouTube,
PeerTube, Internet Archive, Wikimedia Commons) and says plainly when a
source does not answer. The Adblock button routes YouTube via an ad-free
mirror; the VPN-route button changes the mirror/host route only — a web page
cannot change your device IP.

## Run locally

```sh
python3 -m http.server 8000
# open http://localhost:8000
```

Note: YouTube embeds and PeerJS need an http(s) origin; opening `index.html`
as a `file://` URL will not work properly.

## Deploy options (later, from this private repo)

- **Vercel** (recommended) — vercel.com → Add New → Project → import this
  private repo (authorize the Vercel GitHub app for it), framework preset
  "Other", build command empty, output directory = repo root. `vercel.json`
  already sets clean URLs and headers. Every push to `main` redeploys.
  Rooms keep working via PeerJS; HTTPS from Vercel satisfies WebRTC.
- **Own server / Oracle** — serve the three files with any static server
  (nginx/Caddy) over HTTPS. HTTPS is required for WebRTC in most browsers.
- If rooms ever need to survive the host leaving, add a small realtime
  backend (e.g. Supabase Realtime or a WebSocket service) — the frontend
  state model already centralises room state in one object.

No pirate sources are included. Only official embeds, public APIs and
direct links the user pastes.
