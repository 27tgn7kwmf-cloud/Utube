"use strict";
/* Utube — static watch-together aggregator.
   Frontend: GitHub Pages. Rooms: PeerJS public broker (WebRTC data channels),
   host is authoritative. No server, no account, no secrets in this file. */

const MIRROR = "yt.chocolatemoo53.com"; // verified ad-free YouTube mirror (2026-12-21)

const HOSTINGS = [
  ["youtube","YouTube"],["vimeo","Vimeo"],["dailymotion","Dailymotion","embed blocked"],
  ["twitch","Twitch"],["tiktok","TikTok"],["rutube","Rutube"],["vk","VK Video"],
  ["ok","OK.ru"],["peertube","PeerTube"],["odysee","Odysee"],["rumble","Rumble"],
  ["bitchute","BitChute"],["streamable","Streamable"],["archive","Internet Archive"],
  ["ted","TED"],["niconico","Niconico"],["bilibili","Bilibili"],["youku","Youku"],
  ["facebook","Facebook","login"],["instagram","Instagram"],["x","X"],["kick","Kick"],
  ["wikimedia","Wikimedia"],["file","Direct file / HLS"]
];
const HOST_NAME = Object.fromEntries(HOSTINGS.map(h => [h[0], h[1]]));

/* ---------- link parsing (pure, unit-tested) ---------- */
function extractUrl(text) {
  if (!text) return null;
  const m = String(text).match(/https?:\/\/[^\s<>"']+/i) ||
            String(text).match(/(?:www\.|m\.)?[a-z0-9-]+\.[a-z]{2,}(?:\/[^\s<>"']*)?/i);
  if (!m) return null;
  let u = m[0].replace(/[),.!?]+$/, "");
  if (!/^https?:\/\//i.test(u)) u = "https://" + u;
  return u;
}
function parseTime(v) {
  if (!v) return 0;
  if (/^\d+$/.test(v)) return +v;
  const m = String(v).match(/(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/);
  return m ? (+(m[1]||0))*3600 + (+(m[2]||0))*60 + (+(m[3]||0)) : 0;
}
function parseLink(text) {
  const raw = extractUrl(text);
  if (!raw) return null;
  let u; try { u = new URL(raw); } catch { return null; }
  const host = u.hostname.replace(/^(www\.|m\.|music\.|player\.|embed\.)/, "");
  const p = u.pathname, q = u.searchParams;
  const start = parseTime(q.get("t") || q.get("start") || q.get("time_continue"));
  const out = (hosting, id, extra) => Object.assign({hosting, id, url: raw, start, title: ""}, extra || {});
  let m;
  if (/\.(mp4|webm|mov|m4v|ogv|mkv|avi|wmv|flv)(\?|$)/i.test(raw) &&
      !host.endsWith("wikimedia.org") && !host.endsWith("wikipedia.org"))
    return out("file", raw, {kind:"file"});
  if (/\.m3u8(\?|$)/i.test(raw)) return out("file", raw, {kind:"hls"});
  if (host === "youtu.be") return out("youtube", p.slice(1).split("/")[0]);
  if (host.endsWith("youtube.com") || host === "youtube-nocookie.com") {
    if (q.get("v")) return out("youtube", q.get("v"));
    if ((m = p.match(/^\/(shorts|embed|live|v)\/([\w-]{6,})/))) return out("youtube", m[2]);
    if (q.get("list")) return out("youtube", "", {playlist: q.get("list")});
    return null;
  }
  if (host.endsWith("vimeo.com")) {
    if ((m = p.match(/(\d{5,})/))) return out("vimeo", m[1], {hash: q.get("h") || ""});
    return null;
  }
  if (host.endsWith("dailymotion.com") || host === "dai.ly") {
    if ((m = p.match(/\/video\/([a-z0-9]+)/i)) || (m = p.match(/^\/([a-z0-9]+)/i))) return out("dailymotion", m[1]);
    return null;
  }
  if (host.endsWith("twitch.tv")) {
    if ((m = p.match(/^\/videos\/(\d+)/))) return out("twitch", m[1], {kind:"vod"});
    if ((m = p.match(/^\/([a-z0-9_]+)/i))) return out("twitch", m[1], {kind:"live"});
    return null;
  }
  if (host.endsWith("tiktok.com")) {
    if ((m = p.match(/\/video\/(\d+)/))) return out("tiktok", m[1]);
    return out("tiktok", "", {short: raw});
  }
  if (host.endsWith("rutube.ru")) {
    if ((m = p.match(/\/video\/([a-f0-9]{16,})/i))) return out("rutube", m[1], {priv: q.get("p") || ""});
    return null;
  }
  if (host.endsWith("vk.com") || host.endsWith("vkvideo.ru")) {
    const v = q.get("z") || p;
    if ((m = String(v).match(/video(-?\d+)_(\d+)/))) return out("vk", m[1] + "_" + m[2]);
    return null;
  }
  if (host.endsWith("ok.ru")) {
    if ((m = p.match(/\/(?:video|live)\/(\d+)/))) return out("ok", m[1]);
    return null;
  }
  if (host.endsWith("odysee.com")) return out("odysee", p.replace(/^\//, ""));
  if (host.endsWith("rumble.com")) {
    if ((m = p.match(/\/embed\/(v[a-z0-9]+)/i))) return out("rumble", m[1]);
    return out("rumble", "", {page: raw});
  }
  if (host.endsWith("bitchute.com")) {
    if ((m = p.match(/\/video\/([\w-]+)/))) return out("bitchute", m[1]);
    return null;
  }
  if (host.endsWith("streamable.com")) return out("streamable", p.replace(/^\//, "").split("/")[0]);
  if (host.endsWith("archive.org")) {
    if ((m = p.match(/\/(?:details|embed)\/([^/?#]+)/))) return out("archive", decodeURIComponent(m[1]));
    return null;
  }
  if (host.endsWith("ted.com")) {
    if ((m = p.match(/\/talks\/([\w-]+)/))) return out("ted", m[1]);
    return null;
  }
  if (host.endsWith("nicovideo.jp") || host === "nico.ms") {
    if ((m = p.match(/\/(?:watch\/)?((?:sm|nm|so)?\d+)/))) return out("niconico", m[1]);
    return null;
  }
  if (host.endsWith("bilibili.com") || host === "b23.tv") {
    if ((m = p.match(/\/(BV[\w]+)/))) return out("bilibili", m[1]);
    if ((m = p.match(/\/av(\d+)/))) return out("bilibili", "av" + m[1]);
    return out("bilibili", "", {short: raw});
  }
  if (host.endsWith("youku.com")) {
    if ((m = p.match(/id_([\w=]+)/))) return out("youku", m[1]);
    return null;
  }
  if (host.endsWith("facebook.com") || host === "fb.watch") return out("facebook", "", {page: raw});
  if (host.endsWith("instagram.com")) {
    if ((m = p.match(/\/(?:reel|p|tv)\/([\w-]+)/))) return out("instagram", m[1]);
    return null;
  }
  if (host === "x.com" || host.endsWith("twitter.com")) {
    if ((m = p.match(/\/status\/(\d+)/))) return out("x", m[1]);
    return null;
  }
  if (host.endsWith("kick.com")) return out("kick", p.replace(/^\//, "").split("/")[0], {kind:"live"});
  if (host.endsWith("wikimedia.org") || host.endsWith("wikipedia.org")) {
    if ((m = p.match(/File:([^/?#]+)/))) return out("wikimedia", decodeURIComponent(m[1]));
    return null;
  }
  if (/\/w\/[a-z0-9-]{8,}/i.test(p) || host.includes("peertube") || host === "framatube.org")
    return out("peertube", raw, {page: raw});
  return out("file", raw, {kind:"page"}); // generic embeddable page fallback
}

/* ---------- embed URLs (pure) ---------- */
function embedUrl(v, opts) {
  opts = opts || {};
  const t = Math.max(0, Math.floor(opts.start || 0));
  const parent = opts.parent || "";
  switch (v.hosting) {
    case "youtube":
      if (opts.mirror) return `https://${MIRROR}/embed/${v.id}?autoplay=1&start=${t}`;
      return `https://www.youtube-nocookie.com/embed/${v.id}?autoplay=1&playsinline=1&rel=0&start=${t}`;
    case "vimeo": return `https://player.vimeo.com/video/${v.id}?autoplay=1${v.hash ? "&h=" + v.hash : ""}#t=${t}s`;
    case "dailymotion": return `https://www.dailymotion.com/embed/video/${v.id}?autoplay=1&start=${t}`;
    case "twitch": return v.kind === "vod"
      ? `https://player.twitch.tv/?video=${v.id}&parent=${parent}&autoplay=true&time=${t}s`
      : `https://player.twitch.tv/?channel=${v.id}&parent=${parent}&autoplay=true`;
    case "tiktok": return v.id ? `https://www.tiktok.com/embed/v2/${v.id}` : "";
    case "rutube": return `https://rutube.ru/play/embed/${v.id}${v.priv ? "?p=" + v.priv : ""}`;
    case "vk": { const [oid, id] = v.id.split("_");
      return `https://vk.com/video_ext.php?oid=${oid}&id=${id}&autoplay=1&t=${t}`; }
    case "ok": return `https://ok.ru/videoembed/${v.id}?autoplay=1`;
    case "peertube": { try { const u = new URL(v.page || v.id);
      const id = u.pathname.split("/").filter(Boolean).pop();
      return `${u.origin}/videos/embed/${id}?autoplay=1&start=${t}s`; } catch { return ""; } }
    case "odysee": return `https://odysee.com/$/embed/${v.id}`;
    case "rumble": return v.id ? `https://rumble.com/embed/${v.id}/?autoplay=2` : "";
    case "bitchute": return `https://www.bitchute.com/embed/${v.id}/`;
    case "streamable": return `https://streamable.com/e/${v.id}?autoplay=1`;
    case "archive": return `https://archive.org/embed/${encodeURIComponent(v.id)}?autoplay=1`;
    case "ted": return `https://embed.ted.com/talks/${v.id}`;
    case "niconico": return `https://embed.nicovideo.jp/watch/${v.id}?autoplay=1`;
    case "bilibili": return v.id.startsWith("BV")
      ? `https://player.bilibili.com/player.html?bvid=${v.id}&autoplay=1&t=${t}`
      : `https://player.bilibili.com/player.html?aid=${v.id.slice(2)}&autoplay=1&t=${t}`;
    case "youku": return `https://player.youku.com/embed/${v.id}`;
    case "facebook": return `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(v.page || v.url)}&autoplay=true`;
    case "instagram": return `https://www.instagram.com/reel/${v.id}/embed`;
    case "x": return `https://platform.twitter.com/embed/Tweet.html?id=${v.id}`;
    case "kick": return `https://player.kick.com/${v.id}?autoplay=true`;
    case "wikimedia": return `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(v.id)}?embedplayer=yes`;
    default: return v.url || "";
  }
}
function fileWarning(v) {
  if (v.hosting !== "file") return "";
  if (/\.(mkv|avi|wmv|flv)(\?|$)/i.test(v.id))
    return "This format does not play in iPhone Safari. Convert to mp4/HLS or find another source.";
  if (/\.(webm|ogv)(\?|$)/i.test(v.id)) return "WebM/OGV support on iPhone is limited — may not play.";
  if (v.kind === "page") return "Generic page embed — plays only if that site allows framing.";
  return "";
}
function hostingNote(v) {
  if (v.hosting === "dailymotion") return "Dailymotion embeds currently answer 403 — in-page playback is blocked by Dailymotion. Use Original or another source.";
  if (v.hosting === "facebook") return "Facebook usually requires login inside the frame.";
  if (v.playlist) return "Playlist link: videos play in order on YouTube; paste a single video to sync precisely.";
  if ((v.hosting === "twitch" || v.hosting === "kick") && v.kind === "live")
    return "Live stream: the room clock counts from Start; everyone watches the live edge.";
  return fileWarning(v);
}
if (typeof module !== "undefined") module.exports = {parseLink, embedUrl, extractUrl, HOSTINGS};

/* ---------- app (browser only) ---------- */
if (typeof document !== "undefined") {
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const TESTS = {
  yt:    {hosting:"youtube", id:"aqz-KE-bpKQ", url:"https://www.youtube.com/watch?v=aqz-KE-bpKQ", start:0, title:"Test video — Big Buck Bunny (YouTube)"},
  file:  {hosting:"file", kind:"file", id:"https://archive.org/download/BigBuckBunny_124/Content/big_buck_bunny_720p_surround.mp4",
          url:"https://archive.org/download/BigBuckBunny_124/Content/big_buck_bunny_720p_surround.mp4", start:0, title:"Test file — native mp4"},
  hls:   {hosting:"file", kind:"hls", id:"https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8",
          url:"https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8", start:0, title:"Test HLS — Mux stream"},
  vimeo: {hosting:"vimeo", id:"76979871", url:"https://vimeo.com/76979871", start:0, title:"Test embed — Vimeo"}
};

/* Room state. Host owns it; guests receive snapshots. */
let S = null;            // {code, video, sources[], queue[], chat[], playing, anchorPos, anchorAt, countdownEnd, hostOnly}
let me = {host:false, name:"guest-" + Math.random().toString(36).slice(2,6)};
let peer = null, conns = [], hostConn = null, peopleCount = 1;
let route = {adblock:false, vpn:false};
let diag = {route:"—", player:"—", frame:"—", error:"none"};
let ytPlayer = null, ytReady = false, appliedKey = "";

function freshState(code) {
  return {code, video:null, sources:[], queue:[], chat:[], playing:false,
          anchorPos:0, anchorAt:Date.now(), countdownEnd:0, hostOnly:false};
}
function roomPos(now) {
  if (!S) return 0;
  if (S.countdownEnd && now < S.countdownEnd) return S.anchorPos;
  return S.playing ? S.anchorPos + (now - Math.max(S.anchorAt, S.countdownEnd || 0)) / 1000 : S.anchorPos;
}
function setDiag(patch) {
  Object.assign(diag, patch);
  $("diag").textContent = `route: ${diag.route} · player: ${diag.player} · frame: ${diag.frame} · error: ${diag.error}`;
}

/* ---------- PeerJS rooms ---------- */
const peerId = code => "utube-room-" + code.toLowerCase();
function makeCode() {
  const abc = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  return Array.from({length:6}, () => abc[Math.floor(Math.random()*abc.length)]).join("");
}
function broadcast() {
  if (!me.host) return;
  const msg = {type:"state", state:S, people:peopleCount};
  conns.forEach(c => { try { c.send(msg); } catch {} });
}
function sendAction(action) {
  if (me.host) applyAction(action, true);
  else if (hostConn) hostConn.send({type:"action", action, from:me.name});
}
function createRoom(code, then) {
  code = code || makeCode();
  me.host = true; S = freshState(code);
  enterRoomUI();
  if (typeof Peer === "undefined") { note("PeerJS failed to load — room works locally only."); then && then(); return; }
  peer = new Peer(peerId(code));
  peer.on("open", () => { note(""); then && then(); });
  peer.on("connection", c => {
    conns.push(c); peopleCount = conns.length + 1;
    c.on("data", d => {
      if (d.type === "action") applyAction(d.action, false, d.from);
      if (d.type === "hello") { c.send({type:"state", state:S, people:peopleCount}); broadcast(); }
    });
    c.on("close", () => { conns = conns.filter(x => x !== c); peopleCount = conns.length + 1; renderPeople(); broadcast(); });
    renderPeople();
  });
  peer.on("error", e => {
    if (e.type === "unavailable-id") { peer.destroy(); createRoom(makeCode(), then); }
    else note("Room network: " + e.type + " — local playback still works.");
  });
}
function joinRoom(code) {
  code = code.trim().toUpperCase();
  if (!/^[A-Z0-9]{4,8}$/.test(code)) { lobbyMsg("Room code looks wrong."); return; }
  me.host = false;
  if (typeof Peer === "undefined") { lobbyMsg("PeerJS failed to load — cannot join."); return; }
  peer = new Peer();
  peer.on("open", () => {
    hostConn = peer.connect(peerId(code), {reliable:true});
    const timer = setTimeout(() => lobbyMsg("Room " + code + " not found — host may be offline."), 8000);
    hostConn.on("open", () => { clearTimeout(timer); hostConn.send({type:"hello", from:me.name}); });
    hostConn.on("data", d => {
      if (d.type === "state") {
        const first = !S;
        S = d.state; peopleCount = d.people || 1;
        if (first) enterRoomUI();
        renderAll();
      }
    });
    hostConn.on("close", () => note("Host disconnected. Your player keeps its position; rejoin when the host is back."));
  });
  peer.on("error", e => lobbyMsg("Join failed: " + e.type));
}
function leaveRoom() {
  try { peer && peer.destroy(); } catch {}
  peer = null; conns = []; hostConn = null;
  if (S) localStorage.setItem("utube-last-room", S.code);
  S = null; appliedKey = "";
  $("room").classList.add("hidden"); $("lobby").classList.remove("hidden");
  history.replaceState(null, "", location.pathname);
  showRejoin();
}
function enterRoomUI() {
  $("lobby").classList.add("hidden"); $("room").classList.remove("hidden");
  $("roomCode").textContent = S.code;
  history.replaceState(null, "", "#" + S.code);
  localStorage.setItem("utube-last-room", S.code);
  renderAll();
}

/* ---------- actions (host applies) ---------- */
function applyAction(a, fromHost, fromName) {
  if (!S) return;
  if (!fromHost && S.hostOnly && a.type !== "chat") return; // host-only rooms
  const now = Date.now();
  switch (a.type) {
    case "stage":
      S.video = a.video; S.sources = a.sources || [a.video];
      S.playing = false; S.anchorPos = a.video.start || 0; S.anchorAt = now; S.countdownEnd = 0;
      break;
    case "addSource":
      if (!S.sources.some(s => s.hosting === a.video.hosting && s.id === a.video.id)) S.sources.push(a.video);
      break;
    case "switchSource": {
      const pos = roomPos(now);
      S.video = a.video; S.anchorPos = pos; S.anchorAt = now;
      if (S.playing) S.countdownEnd = now + 1500;
      break; }
    case "start":
      S.anchorPos = roomPos(now); S.countdownEnd = now + 3000; S.anchorAt = S.countdownEnd; S.playing = true;
      break;
    case "pause":
      S.anchorPos = roomPos(now); S.anchorAt = now; S.playing = false; S.countdownEnd = 0;
      break;
    case "seek":
      S.anchorPos = Math.max(0, a.pos); S.anchorAt = now; if (S.playing) S.countdownEnd = now + 1200;
      break;
    case "queueAdd": S.queue.push(a.video); break;
    case "queueRemove": S.queue.splice(a.index, 1); break;
    case "queueNext": {
      const next = S.queue.shift(); if (!next) break;
      S.video = next; S.sources = [next]; S.anchorPos = next.start || 0;
      S.countdownEnd = now + 3000; S.anchorAt = S.countdownEnd; S.playing = true;
      break; }
    case "chat":
      S.chat.push({from: fromHost ? "host" : (fromName || "guest"), text: String(a.text).slice(0,500)});
      S.chat = S.chat.slice(-100);
      break;
    case "hostOnly": S.hostOnly = !!a.value; break;
  }
  renderAll(); broadcast();
}

/* ---------- player ---------- */
function loadYouTubeApi(cb) {
  if (window.YT && YT.Player) return cb();
  const prev = window.onYouTubeIframeAPIReady;
  window.onYouTubeIframeAPIReady = () => { prev && prev(); cb(); };
  if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api"; document.head.appendChild(s);
  }
}
function showOnly(id) {
  ["ytBox","nativeVideo","frame","stageEmpty"].forEach(x =>
    $(x).classList.toggle("hidden", x !== id));
}
function applyPlayer(force) {
  if (!S || !S.video) { showOnly("stageEmpty"); setDiag({route:"—",player:"—",frame:"—"}); return; }
  const v = S.video, pos = roomPos(Date.now());
  const key = [v.hosting, v.id, route.adblock, route.vpn, S.playing, Math.floor(S.anchorPos),
               S.countdownEnd].join("|");
  if (!force && key === appliedKey) return;
  appliedKey = key;
  $("nowTitle").textContent = (v.title || HOST_NAME[v.hosting] || v.hosting) +
    (S.sources.length > 1 ? ` · source ${S.sources.indexOf(v)+1}/${S.sources.length}` : "");
  $("frameNote").textContent = hostingNote(v);
  const orig = $("openOriginal");
  orig.href = v.url || "#"; orig.classList.toggle("hidden", !v.url);
  $("nextSourceBtn").classList.toggle("hidden", S.sources.length < 2);
  $("findSources").classList.toggle("hidden", !v.title);
  renderSources();

  if (v.hosting === "youtube" && !route.adblock && !route.vpn) {
    showOnly("ytBox"); setDiag({route:"YouTube IFrame API", frame:"loading", error:"none"});
    loadYouTubeApi(() => {
      if (!S || !S.video || S.video.hosting !== "youtube") return;
      if (!ytPlayer) {
        ytPlayer = new YT.Player("ytBox", {
          videoId: v.id,
          playerVars: {playsinline:1, rel:0, origin:location.origin, start:Math.floor(pos)},
          events: {
            onReady: e => { ytReady = true; setDiag({frame:"loaded"});
              if (S.playing && Date.now() >= S.countdownEnd) e.target.playVideo(); },
            onStateChange: e => setDiag({player:["ended","playing","paused","buffering","cued"][e.data] || e.data}),
            onError: e => setDiag({error:"YouTube error " + e.data,
              player:"error — try Adblock mirror route or another source"})
          }
        });
      } else if (ytReady) {
        ytPlayer.loadVideoById({videoId:v.id, startSeconds:pos});
        if (!S.playing) setTimeout(() => ytPlayer.pauseVideo(), 600);
      }
    });
    return;
  }
  if (v.hosting === "file" && (v.kind === "file" || v.kind === "hls")) {
    showOnly("nativeVideo");
    const el = $("nativeVideo");
    setDiag({route: v.kind === "hls" ? "native HLS" : "native file", frame:"loading", error:"none"});
    if (el.dataset.src !== v.id) { el.dataset.src = v.id; el.src = v.id; }
    el.onloadedmetadata = () => { setDiag({frame:"loaded"});
      if (Math.abs(el.currentTime - pos) > 2) el.currentTime = pos;
      if (S.playing && Date.now() >= S.countdownEnd) el.play().catch(()=>setDiag({player:"press play"})); };
    el.onerror = () => setDiag({error:"media error " + (el.error ? el.error.code : "?"),
      player:"error — " + (fileWarning(v) || "stream unreachable")});
    el.onplay = () => setDiag({player:"playing"});
    el.onpause = () => setDiag({player:"paused"});
    return;
  }
  const src = embedUrl(v, {start:pos, parent:location.hostname, mirror:route.adblock || route.vpn});
  if (!src) { showOnly("stageEmpty"); $("stageEmpty").innerHTML =
      "This link cannot be embedded directly.<br><span>Open the original or find another source.</span>";
    setDiag({route:HOST_NAME[v.hosting] || v.hosting, frame:"no embed", error:"none"}); return; }
  showOnly("frame");
  const fr = $("frame");
  setDiag({route:(route.adblock||route.vpn) && v.hosting === "youtube"
      ? "mirror " + MIRROR : (HOST_NAME[v.hosting] || v.hosting) + " embed",
    frame:"loading", error:"none", player:S.playing ? "playing (embed)" : "paused (embed)"});
  fr.onload = () => setDiag({frame:"loaded"});
  if (fr.dataset.src !== src) { fr.dataset.src = src; fr.src = src; }
}
function syncLocalPlayer() {
  if (!S || !S.video) return;
  const now = Date.now(), pos = roomPos(now);
  const cd = $("countdown");
  if (S.countdownEnd && now < S.countdownEnd) {
    cd.classList.remove("hidden");
    $("countNum").textContent = Math.ceil((S.countdownEnd - now) / 1000);
  } else cd.classList.add("hidden");
  const pill = $("joinPill");
  if (S.playing && now >= S.countdownEnd) {
    pill.textContent = "Room is at " + fmtTime(pos) + " — press play if your player is paused";
    pill.classList.remove("hidden");
  } else pill.classList.add("hidden");
  const v = S.video;
  if (v.hosting === "youtube" && ytPlayer && ytReady && !route.adblock && !route.vpn) {
    try {
      const cur = ytPlayer.getCurrentTime();
      if (S.playing && now >= S.countdownEnd) {
        if (Math.abs(cur - pos) > 2.5) ytPlayer.seekTo(pos, true);
        if (ytPlayer.getPlayerState() !== 1) ytPlayer.playVideo();
      } else if (!S.playing && ytPlayer.getPlayerState() === 1) ytPlayer.pauseVideo();
    } catch {}
  }
  if (v.hosting === "file") {
    const el = $("nativeVideo");
    if (el.readyState >= 1) {
      if (S.playing && now >= S.countdownEnd) {
        if (Math.abs(el.currentTime - pos) > 2.5) el.currentTime = pos;
        if (el.paused) el.play().catch(()=>{});
      } else if (!S.playing && !el.paused) el.pause();
    }
  }
}
function fmtTime(s) {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s/3600), m = Math.floor(s%3600/60), x = s%60;
  return (h ? h + ":" + String(m).padStart(2,"0") : m) + ":" + String(x).padStart(2,"0");
}

/* ---------- render ---------- */
function note(t) { $("frameNote").textContent = t || (S && S.video ? hostingNote(S.video) : ""); }
function lobbyMsg(t) { $("lobbyMsg").textContent = t; }
function renderPeople() { $("people").textContent = peopleCount + (peopleCount === 1 ? " person" : " people") + (me.host ? " · you host" : ""); }
function renderSources() {
  const row = $("sourcesRow"); row.innerHTML = "";
  if (!S || S.sources.length < 2) return;
  S.sources.forEach((s, i) => {
    const b = document.createElement("button");
    b.className = "chip" + (s === S.video ? " active" : "");
    b.textContent = "Switch to " + (HOST_NAME[s.hosting] || s.hosting);
    b.onclick = () => sendAction({type:"switchSource", video:s});
    row.appendChild(b);
  });
}
function renderQueue() {
  const q = $("queue"); q.innerHTML = "";
  $("playNext").classList.toggle("hidden", !S || !S.queue.length);
  if (!S || !S.queue.length) { q.innerHTML = '<p class="hint small">Empty. Add from search results with +Queue.</p>'; return; }
  S.queue.forEach((v, i) => {
    const d = document.createElement("div"); d.className = "qitem";
    d.innerHTML = `<span>${esc(v.title || HOST_NAME[v.hosting])} <small>(${esc(HOST_NAME[v.hosting]||v.hosting)})</small></span>`;
    const play = document.createElement("button"); play.textContent = "Play";
    play.onclick = () => { sendAction({type:"queueRemove", index:i});
      sendAction({type:"stage", video:v}); sendAction({type:"start"}); };
    const del = document.createElement("button"); del.textContent = "✕";
    del.onclick = () => sendAction({type:"queueRemove", index:i});
    d.append(play, del); q.appendChild(d);
  });
}
function renderChat() {
  const log = $("chatLog");
  log.innerHTML = (S ? S.chat : []).map(m => `<div><b>${esc(m.from)}</b> ${esc(m.text)}</div>`).join("");
  log.scrollTop = log.scrollHeight;
}
function renderAll() {
  if (!S) return;
  $("roomCode").textContent = S.code;
  $("hostOnly").checked = !!S.hostOnly;
  $("hostOnly").disabled = !me.host;
  renderPeople(); renderQueue(); renderChat(); applyPlayer(false);
}

/* ---------- search (CORS-friendly public APIs, honest degradation) ---------- */
async function fetchJson(url, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms || 7000);
  try { const r = await fetch(url, {signal:ctl.signal});
    if (!r.ok) throw new Error(r.status); return await r.json();
  } finally { clearTimeout(t); }
}
const SEARCHERS = {
  async youtube(q) {
    const d = await fetchJson(`https://${MIRROR}/api/v1/search?q=${encodeURIComponent(q)}&type=video`);
    return d.filter(x => x.type === "video").map(x => ({
      hosting:"youtube", id:x.videoId, url:"https://www.youtube.com/watch?v=" + x.videoId,
      start:0, title:x.title, thumb:(x.videoThumbnails || []).find(t => t.quality === "medium")?.url || "",
      meta:"YouTube · " + fmtTime(x.lengthSeconds || 0)}));
  },
  async peertube(q) {
    const d = await fetchJson(`https://peertube.tv/api/v1/search/videos?search=${encodeURIComponent(q)}&count=10`);
    return (d.data || []).map(x => ({hosting:"peertube", id:x.url, page:x.url, url:x.url, start:0,
      title:x.name, thumb:x.thumbnailPath ? "https://peertube.tv" + x.thumbnailPath : "",
      meta:"PeerTube · " + fmtTime(x.duration || 0)}));
  },
  async archive(q) {
    const d = await fetchJson("https://archive.org/advancedsearch.php?q=" +
      encodeURIComponent(q + " AND mediatype:movies") +
      "&fl[]=identifier,title&rows=10&output=json");
    return (d.response?.docs || []).map(x => ({hosting:"archive", id:x.identifier,
      url:"https://archive.org/details/" + x.identifier, start:0, title:x.title || x.identifier,
      thumb:"https://archive.org/services/img/" + x.identifier, meta:"Internet Archive"}));
  },
  async wikimedia(q) {
    const d = await fetchJson("https://commons.wikimedia.org/w/api.php?action=query&list=search&srsearch=" +
      encodeURIComponent(q + " filetype:video") + "&srnamespace=6&srlimit=10&format=json&origin=*");
    return (d.query?.search || []).map(x => {
      const name = x.title.replace(/^File:/, "");
      return {hosting:"wikimedia", id:name, url:"https://commons.wikimedia.org/wiki/File:" + encodeURIComponent(name),
        start:0, title:name, thumb:"", meta:"Wikimedia Commons"}; });
  }
};
let searchSeq = 0;
async function runSearch(query) {
  const seq = ++searchSeq, t0 = performance.now();
  const everywhere = $("everywhere").checked;
  const sites = everywhere ? Object.keys(SEARCHERS) : [$("oneSite").value];
  $("searchMeta").textContent = "Searching " + sites.join(", ") + "…";
  $("results").innerHTML = "";
  const settled = await Promise.allSettled(sites.map(s => SEARCHERS[s](query)));
  if (seq !== searchSeq) return;
  let results = [], failed = [];
  settled.forEach((r, i) => r.status === "fulfilled" ? results.push(...r.value) : failed.push(sites[i]));
  // group same title across hostings, keep closest 10
  const seen = new Map();
  results.forEach(r => {
    const k = r.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (seen.has(k)) seen.get(k).alsoOn = [...(seen.get(k).alsoOn || []), r];
    else seen.set(k, r);
  });
  results = [...seen.values()].slice(0, 10);
  const secs = ((performance.now() - t0) / 1000).toFixed(1);
  $("searchMeta").textContent = results.length
    ? `${results.length} results · closest 10 shown · ${secs}s` +
      (failed.length ? ` · no answer from: ${failed.join(", ")}` : "")
    : `Nothing found (${secs}s)` + (failed.length ? ` · no answer from: ${failed.join(", ")}` : "") +
      " — try other words, Search everywhere, or Free films.";
  const box = $("results");
  results.forEach(r => {
    const d = document.createElement("div"); d.className = "result";
    d.innerHTML = `${r.thumb ? `<img loading="lazy" src="${esc(r.thumb)}" alt="" onerror="this.remove()">` : ""}
      <div class="rt"><b>${esc(r.title)}</b><span>${esc(r.meta)}${r.alsoOn ? " · also on " +
        r.alsoOn.map(a => HOST_NAME[a.hosting]).join(", ") : ""}</span></div>`;
    const acts = document.createElement("div"); acts.className = "acts";
    const play = document.createElement("button"); play.textContent = "Play";
    play.onclick = () => stageWithSources(r);
    const src = document.createElement("button"); src.textContent = "+Source";
    src.onclick = () => { sendAction({type:"addSource", video:r});
      (r.alsoOn || []).forEach(a => sendAction({type:"addSource", video:a})); };
    const que = document.createElement("button"); que.textContent = "+Queue";
    que.onclick = () => sendAction({type:"queueAdd", video:r});
    acts.append(play, src, que); d.appendChild(acts); box.appendChild(d);
  });
}
function stageWithSources(v) {
  sendAction({type:"stage", video:v, sources:[v, ...(v.alsoOn || [])]});
}

/* ---------- input handling ---------- */
function handleInput(text) {
  text = (text || "").trim();
  if (!text) return;
  const v = parseLink(text);
  const looksLink = /https?:\/\/|\.[a-z]{2,}\//i.test(text);
  if (v && looksLink) {
    if (!v.title) v.title = HOST_NAME[v.hosting] + " video";
    stageWithSources(v);
    resolveTitle(v);
  } else runSearch(text);
}
async function resolveTitle(v) {
  try {
    if (v.hosting === "youtube") {
      const d = await fetchJson(`https://${MIRROR}/api/v1/videos/${v.id}?fields=title`, 5000);
      if (d.title && S && S.video && S.video.id === v.id) { S.video.title = d.title; renderAll(); broadcast(); }
    } else if (v.hosting === "vimeo") {
      const d = await fetchJson("https://vimeo.com/api/oembed.json?url=" + encodeURIComponent(v.url), 5000);
      if (d.title && S && S.video && S.video.id === v.id) { S.video.title = d.title; renderAll(); broadcast(); }
    }
  } catch { /* title stays generic, playback unaffected */ }
}
async function copyText(t, btn) {
  try { await navigator.clipboard.writeText(t); }
  catch {
    const ta = document.createElement("textarea");
    ta.value = t; document.body.appendChild(ta); ta.select();
    document.execCommand("copy"); ta.remove();
  }
  if (btn) { const old = btn.textContent; btn.textContent = "✓"; setTimeout(() => btn.textContent = old, 1200); }
}
function showRejoin() {
  const last = localStorage.getItem("utube-last-room");
  $("rejoinBtn").classList.toggle("hidden", !last);
  if (last) $("rejoinBtn").textContent = "Rejoin " + last;
}

/* ---------- wiring ---------- */
function init() {
  const hostBox = $("hostings");
  HOSTINGS.forEach(([id, name, warn]) => {
    const s = document.createElement("span"); s.className = "host";
    s.innerHTML = `<i class="dot${warn ? " amber" : ""}"></i>${esc(name)}${warn ? " (" + esc(warn) + ")" : ""}`;
    hostBox.appendChild(s);
  });
  const sel = $("oneSite");
  Object.keys(SEARCHERS).forEach(k => {
    const o = document.createElement("option"); o.value = k; o.textContent = HOST_NAME[k]; sel.appendChild(o);
  });
  $("everywhere").onchange = e => sel.disabled = e.target.checked;
  sel.disabled = true;

  const startWith = text => {
    if (S) { handleInput(text); return; }
    createRoom(null, () => handleInput(text));
  };
  $("mainGo").onclick = () => startWith($("mainInput").value);
  $("mainInput").onkeydown = e => e.key === "Enter" && startWith(e.target.value);
  $("roomGo").onclick = () => handleInput($("roomInput").value);
  $("roomInput").onkeydown = e => e.key === "Enter" && handleInput(e.target.value);
  $("joinBtn").onclick = () => joinRoom($("joinCode").value);
  $("joinCode").onkeydown = e => e.key === "Enter" && joinRoom(e.target.value);
  $("rejoinBtn").onclick = () => joinRoom(localStorage.getItem("utube-last-room") || "");
  document.querySelectorAll("[data-test]").forEach(b =>
    b.addEventListener("click", () => {
      const v = TESTS[b.dataset.test];
      const go = () => stageWithSources({...v});
      if (S) go(); else createRoom(null, go);
    }));
  $("leaveBtn").onclick = leaveRoom;
  $("copyCode").onclick = e => S && copyText(S.code, e.target);
  $("copyLink").onclick = e => S && copyText(location.origin + location.pathname + "#" + S.code, e.target);
  $("startBtn").onclick = () => sendAction({type:"start"});
  $("pauseBtn").onclick = () => sendAction({type:"pause"});
  $("syncBtn").onclick = () => { appliedKey = ""; applyPlayer(true); syncLocalPlayer(); };
  $("nextSourceBtn").onclick = () => {
    if (!S || S.sources.length < 2) return;
    const i = S.sources.indexOf(S.video);
    sendAction({type:"switchSource", video:S.sources[(i + 1) % S.sources.length]});
  };
  $("findSources").onclick = () => S && S.video && S.video.title && runSearch(S.video.title);
  $("freeFilms").onclick = () => { $("everywhere").checked = false; sel.value = "archive";
    sel.disabled = false; runSearch("feature film"); };
  $("playNext").onclick = () => sendAction({type:"queueNext"});
  $("hostOnly").onchange = e => sendAction({type:"hostOnly", value:e.target.checked});
  const routeBtn = (id, key) => $(id).onclick = e => {
    route[key] = !route[key];
    e.target.classList.toggle("on", route[key]);
    e.target.setAttribute("aria-pressed", route[key]);
    e.target.textContent = (key === "adblock" ? "Adblock" : "VPN route") + (route[key] ? " ON" : "");
    appliedKey = ""; applyPlayer(true);
  };
  routeBtn("adblockBtn", "adblock"); routeBtn("vpnBtn", "vpn");
  $("copyDiag").onclick = e => copyText(JSON.stringify({
    hosting: S?.video?.hosting, route: diag.route, player: diag.player, frame: diag.frame,
    error: diag.error, roomSecond: S ? Math.floor(roomPos(Date.now())) : null,
    playing: S?.playing, viewport: innerWidth + "x" + innerHeight,
    ua: navigator.userAgent.slice(0, 120)
  }, null, 1), e.target);
  const sendChat = () => { const t = $("chatInput").value.trim();
    if (t) { sendAction({type:"chat", text:t}); $("chatInput").value = ""; } };
  $("chatSend").onclick = sendChat;
  $("chatInput").onkeydown = e => e.key === "Enter" && sendChat();

  showRejoin();
  const hash = location.hash.replace("#", "").trim().toUpperCase();
  if (/^[A-Z0-9]{4,8}$/.test(hash)) joinRoom(hash);

  setInterval(() => { // clock + sync tick
    const now = new Date();
    const s = now.getSeconds() + now.getMilliseconds()/1000;
    const m = now.getMinutes() + s/60, h = now.getHours()%12 + m/60;
    $("handS").style.transform = `rotate(${s*6}deg)`;
    $("handM").style.transform = `rotate(${m*6}deg)`;
    $("handH").style.transform = `rotate(${h*30}deg)`;
    $("clockText").textContent = S && S.video
      ? fmtTime(roomPos(Date.now())) + (S.playing ? " ▶" : " ❚❚")
      : now.toTimeString().slice(0,5);
    syncLocalPlayer();
  }, 250);
}
document.addEventListener("DOMContentLoaded", init);
}
