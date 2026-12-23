# Utube — watch together

Minimal watch-together video aggregator: paste a link (or search), share a room
code, everyone watches in sync. Black/white/hairlines/one red, iPhone-friendly.

**This repository is private and code-only. There is no GitHub Pages deploy**
(Pages needs a public repo on the free plan, and this project stays private).
The site is a plain static build with no build step. It is deployed at
**https://utube-rho.vercel.app** (Vercel project `utube`). Vercel is not
linked to this private repo (no GitHub login connection), so deploys are
manual file deploys of the same files (including `api/publish.js`);
pushes alone do not redeploy.

## Files

- `index.html` — page structure
- `style.css` — all styling
- `app.js` — link parser, players, PeerJS + ntfy/MQTT-fallback rooms, search (no secrets, no keys)
- `api/publish.js` — Vercel serverless relay that publishes room messages to ntfy.sh
  (browsers may subscribe to ntfy cross-site but may not publish; topic shape is
  strictly limited to `utube-room-CODE-(state|action|hello)`, no secrets)
- `vercel.json` — static deploy config for Vercel (headers, clean URLs, no-cache for app files)

## How rooms work (PeerJS + ntfy relay + MQTT fallback)

Rooms run peer-to-peer over WebRTC data channels via the public PeerJS broker.
When WebRTC cannot connect (NAT/firewall — the guest retries and never joins),
two fallback transports carry the same state/action messages. The primary one
is ntfy: browsers subscribe via EventSource to `ntfy.sh/utube-room-CODE-state`
(guest) / `-action` + `-hello` (host), and publish through this site's own
`/api/publish` relay, because ntfy blocks cross-site browser publishing.
Plain HTTPS both ways, so no NAT or WebSocket ports are involved; the guest
starts it immediately, in parallel with the direct connection. Behind that, an
MQTT-over-WSS fallback on public brokers
(`broker.emqx.io`, `test.mosquitto.org`, `broker.hivemq.com`, tried in order)
carries the same state/action messages over plain outbound WebSocket: the host
publishes retained state on `utube-room-CODE/state`, guests publish actions and
hello heartbeats on `.../action` and `.../hello` (some public brokers do not
honour retained messages, so the host also answers every hello with state and
republishes it as a 5s heartbeat — joining does not depend on retained). The
host serves all
transports at once; a guest tries direct and ntfy in parallel and starts MQTT
after ~7s. Room status says which transports are live. Anyone who knows the room code
can read/write its topics — the same trust model as the PeerJS room id, and
there are no credentials. The room host is authoritative either way:
play/pause/seek/queue/chat state is broadcast from the host's browser.
Consequences, honestly:

- The host tab must stay open; if the host leaves, the room ends.
- Room codes live in the URL hash (`#ABC123`) — share the link or the code.
- The room bar shows the network state: guests can only join once the host
  shows "● room online" (Share/Link warn before that). A dropped host
  connection reconnects/re-registers the same room id automatically.
- Joining retries the direct connection up to 5 times over ~30s with a fresh
  connection each time (broker/WebRTC flakiness, host registration appearing
  late), shows "Joining room CODE… attempt n/5", starts the ntfy transport
  immediately in parallel with the direct connection, and from ~7s also
  cycles the MQTT fallback brokers until the host's state appears. It gives
  up with a Retry button only when all transports are exhausted. A guest
  whose host drops re-joins automatically the same way.
- No accounts, no database; the only server-side piece is the stateless
  `/api/publish` ntfy relay (validates topic/message, stores nothing).

## Playback

Official embeds first: YouTube via the IFrame API (sync, `playsinline`),
Vimeo/Dailymotion/Twitch/Rutube/VK/OK.ru/PeerTube/Odysee/Rumble/BitChute/
Streamable/Archive/TED/Niconico/Bilibili/Youku/Facebook/Instagram/X/Kick/
Wikimedia via their embed players, direct files and HLS in a native player.
HLS plays natively on iPhone/Safari; browsers without native HLS (desktop
Chrome/Firefox) get the same player fed by hls.js (pinned 1.7.5, jsDelivr
with unpkg fallback, loaded only when needed) via MediaSource.

Known limits are labelled in the UI: Dailymotion embeds currently answer 403,
Facebook usually wants login, `.mkv/.avi/.wmv/.flv` do not play in iPhone
Safari, live streams sync to the live edge.

Search uses CORS-friendly public APIs (an Invidious mirror for YouTube,
PeerTube, Internet Archive, Wikimedia Commons) and says plainly when a
source does not answer. Internet Archive search is slow, so it gets one
retry with a longer timeout before being reported unreachable. The Adblock
button routes YouTube via an ad-free mirror; the VPN-route button changes
the mirror/host route only — a web page cannot change your device IP.

The 24 hostings hide behind a collapsible `// HOSTINGS (24)` list. Pressing
a server checks it live (real API search for YouTube/PeerTube/Archive/
Wikimedia, honestly labelled reachability probe for the rest) and switches
the staged source to that server at the room second when it can: from the
sources list, or by title match on API hostings. Non-API hostings (VK,
Vimeo, Rutube, …) have no in-page search here — the press gives a search
link (some may ask to log in) and a pasted link then plays in the room.
VK embeds go through `vkvideo.ru` (video and clip links, hash preserved).
Embed autoplay may start muted; the UI says to tap the player for sound.

**Add source** (in the hostings panel) adds your own HLS hosting beside the
built-in 24: a name plus a playlist (.m3u) or catalog/site URL, saved in
localStorage (`utube-custom-sources`) on that device only, removable with
its ✕ button; the `// HOSTINGS (n)` count includes custom sources.
Pressing a custom chip loads its catalog with the same playlist/site
parsing as the Library, live-checks it (`works Nms · M videos`, or an
honest CORS/login/script-built-links message), and: with no video staged
it opens that source's library list; with a video staged it searches the
catalog by the video's core title and switches to a confident match at
the room second as native HLS, or opens the entries in `// LIBRARY`
filtered by that title when there is no confident match. Multiple custom
sources can coexist; a matched video carries the source name in the
sources row, queue and diagnostics.

The collapsible `// LIBRARY` adds a whole library, not one video: paste a
playlist URL (.m3u/.m3u8), a site page URL (stream links are extracted from
the page when the browser is allowed to read it; CORS/login/script-built
pages get an honest message), playlist text, or a playlist file. A
master/media .m3u8 is one video and plays as such; an EXTINF playlist
(titles, logos, groups) becomes a searchable list with Play / +Queue per
entry and Queue all (first 50). The library persists in localStorage on
that device only; HLS entries play in the native player.

## Run locally

```sh
python3 -m http.server 8000
# open http://localhost:8000
```

Note: YouTube embeds and PeerJS need an http(s) origin; opening `index.html`
as a `file://` URL will not work properly.

## Deploy

- **Vercel** (current, utube-rho.vercel.app) — manual file deploy of all
  6 files: `index.html`, `style.css`, `app.js`, `README.md`, `vercel.json`,
  and `api/publish.js` (the ntfy relay function — rooms' fallback transport
  needs it, do not omit it), to the `utube` project, production target,
  framework preset "Other".
  `vercel.json` sets clean URLs and headers. If a GitHub login connection
  is added to Vercel later, importing this private repo would make pushes
  to `main` redeploy automatically; until then they do not.
  Rooms use PeerJS direct, the ntfy relay, and MQTT fallback; HTTPS from
  Vercel satisfies WebRTC.
- **Own server / Oracle** — serve the static files with any static server
  (nginx/Caddy) over HTTPS and provide an equivalent `/api/publish` relay
  endpoint. HTTPS is required for WebRTC in most browsers.
- If rooms ever need to survive the host leaving, add a small realtime
  backend (e.g. Supabase Realtime or a WebSocket service) — the frontend
  state model already centralises room state in one object.

No pirate sources are included. Only official embeds, public APIs and
direct links the user pastes.
