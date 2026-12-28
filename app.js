"use strict";
/* Utube — static watch-together aggregator.
   Rooms: own backend (utube-room.vercel.app/api/room, primary) + PeerJS
   WebRTC + ntfy community instances as backups; all carry seq-numbered,
   session-bound state, host is authoritative. Server pieces: api/room.js
   (in-memory rooms, host-secret claim), api/search.js (VK/OK search),
   api/publish.js (ntfy relay fallback). No accounts; the only secret is
   the per-room host secret generated in the host browser. */

const MIRROR = "yt.chocolatemoo53.com"; // verified ad-free YouTube mirror (2026-12-21)
const MIRRORS = ["piped.private.coffee", "piped.video", "yewtu.be", "invidious.nerdvpn.de", "invidious.tiekoetter.com"]; // embed-allowed; chocolatemoo53 now blocks framing (Gandalf)
let mirrorIdx = 0; // probed reachable mirror; a reset/blocked one is skipped

const HOSTINGS = [
  ["youtube","YouTube"],["vimeo","Vimeo"],["dailymotion","Dailymotion","embed заблокирован"],
  ["twitch","Twitch"],["tiktok","TikTok"],["rutube","Rutube"],["vk","VK Video"],
  ["ok","OK.ru"],["peertube","PeerTube"],["odysee","Odysee"],["rumble","Rumble"],
  ["bitchute","BitChute"],["streamable","Streamable"],["archive","Internet Archive"],
  ["ted","TED"],["niconico","Niconico"],["bilibili","Bilibili"],["youku","Youku"],
  ["facebook","Facebook","нужен вход"],["instagram","Instagram"],["x","X"],["kick","Kick"],
  ["wikimedia","Wikimedia"],["file","Прямой файл / HLS"]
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
const isHost = (host, domain) => host === domain || host.endsWith("." + domain);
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
      !isHost(host, "wikimedia.org") && !isHost(host, "wikipedia.org"))
    return out("file", raw, {kind:"file"});
  if (/\.m3u8(\?|$)/i.test(raw)) return out("file", raw, {kind:"hls"});
  if (host === "youtu.be") { const id = p.slice(1).split("/")[0];
    return /^[\w-]{6,}$/.test(id) ? out("youtube", id, q.get("list") ? {playlist:q.get("list")} : null)
      : (q.get("list") ? out("youtube", "", {playlist:q.get("list")}) : null); }
  if (isHost(host, "youtube.com") || host === "youtube-nocookie.com") {
    const pl = q.get("list") ? {playlist:q.get("list")} : null;
    if (q.get("v")) return out("youtube", q.get("v"), pl);
    if ((m = p.match(/^\/(shorts|embed|live|v)\/([\w-]{6,})/))) return out("youtube", m[2], pl);
    if (q.get("list")) return out("youtube", "", pl);
    return null;
  }
  if (isHost(host, "vimeo.com")) {
    if ((m = p.match(/(\d{5,})/))) return out("vimeo", m[1], {hash: q.get("h") || ""});
    return null;
  }
  if (isHost(host, "dailymotion.com") || host === "dai.ly") {
    if ((m = p.match(/\/video\/([a-z0-9]+)/i)) || (m = p.match(/^\/([a-z0-9]+)/i))) return out("dailymotion", m[1]);
    return null;
  }
  if (isHost(host, "twitch.tv")) {
    if ((m = p.match(/^\/videos\/(\d+)/))) return out("twitch", m[1], {kind:"vod"});
    if ((m = p.match(/^\/[a-z0-9_]+\/clip\/([a-z0-9_-]+)/i))) return out("twitch", m[1], {kind:"clip"});
    if ((m = p.match(/^\/([a-z0-9_]+)/i)) &&
        !/^(directory|settings|subscriptions|inventory|wallet|drops|search|login|signup)$/i.test(m[1]))
      return out("twitch", m[1], {kind:"live"});
    return null;
  }
  if (isHost(host, "tiktok.com")) {
    if ((m = p.match(/\/video\/(\d+)/))) return out("tiktok", m[1]);
    return out("tiktok", "", {short: raw});
  }
  if (isHost(host, "rutube.ru")) {
    if ((m = p.match(/\/video\/([a-f0-9]{16,})/i))) return out("rutube", m[1], {priv: q.get("p") || ""});
    return null;
  }
  if (/(^|\.)(vk\.com|vk\.ru|vkvideo\.ru)$/.test(host)) {
    // VK moved video to vkvideo.ru (vk.com redirects); embeds live there now.
    // Forms: /video-123_456, /clip-123_456, ?z=video-123_456, m.vk.com, vk.ru,
    // and embed URLs /video_ext.php?oid=-123&id=456&hash=… /clip_ext.php?…
    const hash = /^[a-z0-9]+$/i.test(q.get("hash") || "") ? q.get("hash") : "";
    if ((m = p.match(/\/(video|clip)_ext\.php$/)) && /^-?\d+$/.test(q.get("oid") || "") && /^\d+$/.test(q.get("id") || ""))
      return out("vk", q.get("oid") + "_" + q.get("id"), {kind: m[1], hash});
    const v = q.get("z") || p;
    if ((m = String(v).match(/(video|clip)(-?\d+)_(\d+)/)))
      return out("vk", m[2] + "_" + m[3], {kind: m[1], hash});
    return null;
  }
  if (isHost(host, "ok.ru")) {
    if ((m = p.match(/\/(?:video|live)\/(\d+)/))) return out("ok", m[1]);
    return null;
  }
  if (isHost(host, "odysee.com")) return out("odysee", p.replace(/^\//, ""));
  if (isHost(host, "rumble.com")) {
    if ((m = p.match(/\/embed\/(v[a-z0-9]+)/i))) return out("rumble", m[1]);
    return out("rumble", "", {page: raw});
  }
  if (isHost(host, "bitchute.com")) {
    if ((m = p.match(/\/video\/([\w-]+)/))) return out("bitchute", m[1]);
    return null;
  }
  if (isHost(host, "streamable.com")) return out("streamable", p.replace(/^\//, "").split("/")[0]);
  if (isHost(host, "archive.org")) {
    if ((m = p.match(/\/(?:details|embed)\/([^/?#]+)/))) return out("archive", decodeURIComponent(m[1]));
    return null;
  }
  if (isHost(host, "ted.com")) {
    if ((m = p.match(/\/talks\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?([\w-]+)/i))) return out("ted", m[1]);
    return null;
  }
  if (isHost(host, "nicovideo.jp") || host === "nico.ms") {
    if ((m = p.match(/\/(?:watch\/)?((?:sm|nm|so)?\d+)/))) return out("niconico", m[1]);
    return null;
  }
  if (isHost(host, "bilibili.com") || host === "b23.tv") {
    if ((m = p.match(/\/(BV[\w]+)/))) return out("bilibili", m[1]);
    if ((m = p.match(/\/av(\d+)/))) return out("bilibili", "av" + m[1]);
    return out("bilibili", "", {short: raw});
  }
  if (isHost(host, "youku.com")) {
    if ((m = p.match(/id_([\w=]+)/))) return out("youku", m[1]);
    return null;
  }
  if (isHost(host, "facebook.com") || host === "fb.watch") return out("facebook", "", {page: raw});
  if (isHost(host, "instagram.com")) {
    if ((m = p.match(/\/(?:reel|p|tv)\/([\w-]+)/))) return out("instagram", m[1]);
    return null;
  }
  if (host === "x.com" || isHost(host, "twitter.com")) {
    if ((m = p.match(/\/status\/(\d+)/))) return out("x", m[1]);
    return null;
  }
  if (isHost(host, "kick.com")) {
    const ch = p.replace(/^\//, "").split("/")[0];
    return ch && !/^(categories|following|search|login|signup)$/i.test(ch)
      ? out("kick", ch, {kind:"live"}) : null;
  }
  if (isHost(host, "wikimedia.org") || isHost(host, "wikipedia.org")) {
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
  const ap = opts.autoplay === false ? 0 : 1; // paused embeds must not autoplay
  switch (v.hosting) {
    case "youtube":
      if (opts.mirror) return `https://${opts.mirrorHost || MIRROR}/embed/${encodeURIComponent(v.id)}?autoplay=${ap}&start=${t}`;
      return `https://www.youtube-nocookie.com/embed/${encodeURIComponent(v.id)}?autoplay=${ap}&playsinline=1&rel=0&hl=ru&cc_lang_pref=ru&start=${t}`;
    case "vimeo": return `https://player.vimeo.com/video/${encodeURIComponent(v.id)}?autoplay=${ap}&muted=1&playsinline=1&dnt=1&api=1&title=0&byline=0&portrait=0${v.hash ? "&h=" + encodeURIComponent(v.hash) : ""}#t=${t}s`;
    case "dailymotion": return `https://www.dailymotion.com/embed/video/${encodeURIComponent(v.id)}?autoplay=${ap}&start=${t}`;
    case "twitch": return v.kind === "vod"
      ? `https://player.twitch.tv/?video=v${encodeURIComponent(v.id)}&parent=${encodeURIComponent(parent)}&autoplay=${ap ? "true" : "false"}&muted=true&time=${t}s`
      : v.kind === "clip"
      ? `https://player.twitch.tv/?clip=${encodeURIComponent(v.id)}&parent=${encodeURIComponent(parent)}&autoplay=${ap ? "true" : "false"}&muted=true`
      : `https://player.twitch.tv/?channel=${encodeURIComponent(v.id)}&parent=${encodeURIComponent(parent)}&autoplay=${ap ? "true" : "false"}&muted=true`;
    case "tiktok": return v.id ? `https://www.tiktok.com/player/v1/${encodeURIComponent(v.id)}?autoplay=${ap}&muted=1&controls=1&description=1&music_info=1` : "";
    case "rutube": return `https://rutube.ru/play/embed/${encodeURIComponent(v.id)}?autoplay=${ap}&mute=1&start=${t}${v.priv ? "&p=" + encodeURIComponent(v.priv) : ""}`;
    case "vk": { const [oid, id] = String(v.id).split("_");
      const ext = v.kind === "clip" ? "clip_ext.php" : "video_ext.php";
      const hash = /^[a-z0-9]+$/i.test(v.hash || "") ? `&hash=${v.hash}` : "";
      return `https://vkvideo.ru/${ext}?oid=${encodeURIComponent(oid || "")}&id=${encodeURIComponent(id || "")}&hd=2&autoplay=${ap}&js_api=1&t=${t}${hash}`; }
    case "ok": return `https://ok.ru/videoembed/${encodeURIComponent(v.id)}?autoplay=${ap}`;
    case "peertube": { try { const u = new URL(v.page || v.id); if (u.protocol !== "https:") return "";
      const id = u.pathname.split("/").filter(Boolean).pop();
      return `${u.origin}/videos/embed/${encodeURIComponent(id || "")}?autoplay=${ap}&start=${t}s`; } catch { return ""; } }
    case "odysee": return `https://odysee.com/$/embed/${encodeURIComponent(v.id)}?autoplay=${ap}`;
    case "rumble": return v.id ? `https://rumble.com/embed/${encodeURIComponent(v.id)}/?autoplay=${ap ? 2 : 0}` : "";
    case "bitchute": return `https://www.bitchute.com/embed/${encodeURIComponent(v.id)}/`;
    case "streamable": return `https://streamable.com/e/${encodeURIComponent(v.id)}?autoplay=${ap}&muted=0`;
    case "archive": return `https://archive.org/embed/${encodeURIComponent(v.id)}?autoplay=${ap}`;
    case "ted": return `https://embed.ted.com/talks/${encodeURIComponent(v.id)}`;
    case "niconico": return `https://embed.nicovideo.jp/watch/${encodeURIComponent(v.id)}?autoplay=${ap}`;
    case "bilibili": return v.id.startsWith("BV")
      ? `https://player.bilibili.com/player.html?bvid=${encodeURIComponent(v.id)}&autoplay=${ap}&t=${t}`
      : `https://player.bilibili.com/player.html?aid=${encodeURIComponent(v.id.slice(2))}&autoplay=${ap}&t=${t}`;
    case "youku": return `https://player.youku.com/embed/${encodeURIComponent(v.id)}`;
    case "facebook": return `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(v.page || v.url)}&autoplay=${ap ? "true" : "false"}`;
    case "instagram": return `https://www.instagram.com/reel/${encodeURIComponent(v.id)}/embed`;
    case "x": return `https://platform.twitter.com/embed/Tweet.html?id=${encodeURIComponent(v.id)}`;
    case "kick": return `https://player.kick.com/${encodeURIComponent(v.id)}?autoplay=${ap ? "true" : "false"}&muted=true`;
    case "wikimedia": return `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(v.id)}`;
    default: return /^https:\/\//i.test(v.url || "") ? v.url : "";
  }
}
function fileWarning(v) {
  if (v.hosting !== "file") return "";
  if (/\.(mkv|avi|wmv|flv)(\?|$)/i.test(v.id))
    return "Этот формат не играет в Safari на iPhone. Конвертируй в mp4/HLS или найди другой источник.";
  if (/\.(webm|ogv)(\?|$)/i.test(v.id)) return "WebM/OGV на iPhone поддерживается ограниченно — может не заиграть.";
  if (v.kind === "page") return "Обычный embed страницы — играет, только если сайт разрешает встраивание.";
  return "";
}
const EMBED_HOSTINGS = new Set(["vimeo","twitch","tiktok","rutube","vk","ok","peertube",
  "odysee","rumble","bitchute","streamable","archive","ted","niconico","bilibili","youku",
  "instagram","x","kick","wikimedia"]);
const isLiveVideo = v => !!v && ((v.hosting === "twitch" && (v.kind === "live" || v.kind === "clip")) || (v.hosting === "kick" && v.kind === "live")); // seek cannot be honoured
function hostingNote(v, playing) {
  if (v.hosting === "dailymotion") return "Dailymotion сейчас отвечает 403 на embed — воспроизведение на странице заблокировано самим Dailymotion. Используй «Оригинал» или другой источник.";
  if (v.hosting === "facebook") return "Facebook обычно требует вход внутри плеера.";
  if (v.playlist) return "Ссылка на плейлист: видео идут по порядку на YouTube; для точной синхронизации вставь одно видео.";
  if ((v.hosting === "twitch" || v.hosting === "kick") && v.kind === "live")
    return "Прямой эфир: часы комнаты считают от старта; все смотрят живой край эфира.";
  const warn = fileWarning(v);
  if (playing && (v.hosting === "rutube" || v.hosting === "vimeo"))
    return "Если виден постер — нажми play внутри плеера, затем +10 выровняет с комнатой.";
  if (playing && EMBED_HOSTINGS.has(v.hosting))
    return (warn ? warn + " " : "") + "Embed может стартовать без звука — нажми на плеер для звука.";
  return warn;
}

/* ---------- title matching (pure, unit-tested) ---------- */
const TITLE_DROP = new Set(("the a an and or of to in on at for with by from " +
  "official unofficial hd sd uhd fhd 4k 8k 1080p 720p 480p 360p 2160p 1440p fps " +
  "short film movie video full watch online free download stream streaming " +
  "foundation channel studios studio presents records media entertainment " +
  "remastered restored edition version quality high definition").split(" "));
const TITLE_DISTINGUISHING = new Set(("trailer teaser reaction review remix cover parody " +
  "explained breakdown compilation clip clips highlights gameplay walkthrough lyrics " +
  "karaoke instrumental nightcore edit fanmade behind scenes making interview").split(" "));
const TITLE_NUMWORDS = {one:"1",two:"2",three:"3",four:"4",five:"5",six:"6",seven:"7",eight:"8",nine:"9",ten:"10"};
function coreTitleTokens(t) {
  // "Big Buck Bunny 60fps 4K - Official Blender Foundation Short Film" -> big/buck/bunny
  const segments = String(t || "").split(/\s+[-\u2013\u2014|]\s+/);
  const kept = segments.filter((seg, i) => {
    if (i === 0) return true;
    const words = seg.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    // drop trailing channel/marketing segments, unless they carry a distinguishing word (trailer…)
    return !words.some(w => ["official","foundation","channel","studios","studio","presents","records","entertainment"].includes(w))
      || words.some(w => TITLE_DISTINGUISHING.has(w));
  });
  const tokens = kept.join(" ").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .split(/[^\p{L}\p{N}]+/u).filter(Boolean)
    .map(w => TITLE_NUMWORDS[w] || w)
    .filter(w => (w.length >= 2 || /^\d$/.test(w)) && !TITLE_DROP.has(w)
      && !/^\d{3,4}p$/.test(w) && !/^\d+k$/.test(w) && !/^\d+fps$/.test(w)
      && !/^(19|20)\d{2}$/.test(w));
  return new Set(tokens);
}
function coreTitle(t) { return [...coreTitleTokens(t)].join(" "); }
function titleMatchScore(wantTitle, gotTitle) {
  const want = coreTitleTokens(wantTitle), got = coreTitleTokens(gotTitle);
  if (!want.size || !got.size) return 0;
  let hit = 0; want.forEach(w => { if (got.has(w)) hit++; });
  if (!hit) return 0;
  const dice = 2 * hit / (want.size + got.size);
  const containment = hit / Math.min(want.size, got.size);
  let score = 0.55 * dice + 0.45 * containment;
  const wantMark = new Set([...want].filter(w => TITLE_DISTINGUISHING.has(w) || /^\d+$/.test(w)));
  const gotMark = new Set([...got].filter(w => TITLE_DISTINGUISHING.has(w) || /^\d+$/.test(w)));
  if ([...wantMark].some(w => !gotMark.has(w)) || [...gotMark].some(w => !wantMark.has(w)))
    score = Math.min(score, 0.34); // trailer vs film, sequel number, reaction…: not the same video
  if (hit / want.size < 0.5) score = Math.min(score, 0.34); // most of the core title missing
  if (hit < 2 && !(want.size === 1 && got.size === 1)) score = Math.min(score, 0.34);
  return score;
}

/* ---------- search ranking (pure, unit-tested) ----------
   Regression 2026-12-28: exact-title «Про уродов и людей» (VK) ranked #10
   behind excerpts/stream/blog/NTV items and junk Odysee titles, because
   results were only round-robined by hosting. Rank by title match first;
   hosting diversity is a tiebreak/cap, not the ordering. */
const SEARCH_JUNK = ["отрыв", "стрим", "трейлер", "обзор", "реакци", "интервью",
  "сенсаци", "репортаж", "разбор", "блогер", "история", "trailer", "teaser",
  "reaction", "review", "interview", "excerpt", "clip"];
const normTitle = t => String(t || "").toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
function rankSearchResults(all, query) {
  const q = normTitle(query);
  const maxDur = Math.max(0, ...(all || []).map(r => Number(r.duration) || 0));
  const hostPen = {youtube:0, vk:0, ok:0, peertube:1, archive:2, odysee:3, wikimedia:3};
  const scored = (all || []).map(r => {
    const t = normTitle(r.title);
    let s = titleMatchScore(query, r.title) * 50;
    if (q && t === q) s += 100;
    else if (q && t.startsWith(q)) s += 20;
    let junkPen = 0;
    for (const w of SEARCH_JUNK)
      if (!q.includes(w) && t.split(" ").some(x => x.startsWith(w))) junkPen += 25;
    s -= Math.min(50, junkPen);
    const dur = Number(r.duration) || 0;
    if (dur >= 1200) s += 10;
    else if (dur >= 300) s += 5;
    else if (dur > 0 && maxDur >= 1200) s -= dur < 180 ? 20 : 8; // clip among films
    s -= hostPen[r.hosting] ?? 2;
    s -= (r._order || 0) * 0.1;
    return {...r, _score: s};
  }).sort((a, b) => b._score - a._score);
  // Dedupe identical titles (alsoOn), cap 4 per hosting in the first pass so
  // one source cannot flood the top-10 with near-duplicates.
  const seen = new Map(), out = [], perHost = new Map(), deferred = [];
  for (const r of scored) {
    const k = normTitle(r.title) || r.hosting + ":" + r.id;
    if (seen.has(k)) { const e = seen.get(k);
      e.alsoOn = [...(e.alsoOn || []), r]; continue; }
    seen.set(k, r);
    if ((perHost.get(r.hosting) || 0) >= 4) { deferred.push(r); continue; }
    perHost.set(r.hosting, (perHost.get(r.hosting) || 0) + 1);
    out.push(r);
  }
  const top = out.slice(0, 10);
  for (const r of deferred) { // strong over-cap result beats weak filler
    if (top.length < 10) { top.push(r); continue; }
    let weak = 0;
    top.forEach((x, i) => { if (x._score < top[weak]._score) weak = i; });
    if (r._score > top[weak]._score + 15) top[weak] = r;
  }
  return top.sort((a, b) => b._score - a._score);
}

/* ---------- library: playlists + site stream extraction (pure, unit-tested) ---------- */
function libTitleFromUrl(u) {
  try { const seg = decodeURIComponent(new URL(u).pathname.split("/").filter(Boolean).pop() || "");
    return seg.replace(/\.(m3u8?|mp4|webm|mov|m4v|ogv|mkv)$/i, "").replace(/[_-]+/g, " ").trim() || u;
  } catch { return u; }
}
function resolveLibUrl(u, base) {
  u = String(u || "").trim().replace(/^["']|["']$/g, "");
  if (!u) return "";
  try { return new URL(u, base || undefined).href; } catch { return ""; }
}
function parseExtinf(line) {
  // #EXTINF:-1 tvg-logo="…" group-title="Films",Title  (comma outside quotes)
  let inQ = false, cut = -1;
  for (let i = 8; i < line.length; i++) {
    if (line[i] === '"') inQ = !inQ;
    else if (line[i] === "," && !inQ) { cut = i; break; }
  }
  const head = cut >= 0 ? line.slice(0, cut) : line;
  const title = cut >= 0 ? line.slice(cut + 1).trim() : "";
  const attr = name => { const m = head.match(new RegExp(name + '="([^"]*)"', "i")); return m ? m[1] : ""; };
  const dur = parseFloat((head.match(/^#EXTINF:\s*(-?[\d.]+)/i) || [])[1]);
  return {title: title || attr("tvg-name"), logo: attr("tvg-logo"),
          group: attr("group-title"), duration: Number.isFinite(dur) ? dur : null};
}
function parsePlaylist(text, baseUrl) {
  // -> {type:"library"|"master"|"media"|"empty", entries:[{title,url,logo,group}], variants}
  const lines = String(text || "").replace(/^﻿/, "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const isMaster = lines.some(l => /^#EXT-X-STREAM-INF/i.test(l));
  const isMedia = lines.some(l => /^#EXT-X-(TARGETDURATION|MEDIA-SEQUENCE)/i.test(l));
  const entries = [], seen = new Set();
  let pending = null, variants = 0;
  for (const line of lines) {
    if (/^#EXT-X-STREAM-INF/i.test(line)) { variants++; pending = {variant:true}; continue; }
    if (/^#EXTINF/i.test(line)) { pending = parseExtinf(line); continue; }
    if (line.startsWith("#")) continue;
    const url = resolveLibUrl(line, baseUrl);
    if (!url || !/^https?:\/\//i.test(url)) { pending = null; continue; }
    if (pending && pending.variant) { pending = null; continue; } // master variant, not a library item
    if (!seen.has(url)) { seen.add(url);
      entries.push({title: (pending && pending.title) || libTitleFromUrl(url), url,
                    logo: (pending && pending.logo) || "", group: (pending && pending.group) || "",
                    duration: pending ? pending.duration : null}); }
    pending = null;
    if (entries.length >= 2000) break;
  }
  if (isMaster) return {type:"master", entries:[], variants};
  if (!entries.length) return {type:"empty", entries:[], variants:0};
  // A media playlist is ONE video: segments (.ts/.m4s/…) or HLS segment headers.
  const seg = entries.filter(e => /\.(ts|m4s|aac|mp3|vtt)(\?|$)/i.test(e.url)).length;
  const iptv = entries.some(e => e.group || e.logo || e.duration === -1);
  if (!iptv && (isMedia || seg >= Math.ceil(entries.length / 2)))
    return {type:"media", entries:[], variants:0};
  return {type:"library", entries, variants:0};
}
function extractStreamLinks(html, baseUrl) {
  // .m3u8/.m3u/.mp4/… links hiding in a site page (attrs, JSON, player config).
  // Tokenize first: a single regex over megabytes of hostile text backtracks
  // quadratically (measured 5.7s at 50k chars); per-token checks stay linear.
  const text = String(html || "").slice(0, 2000000)
    .replace(/\\\//g, "/").replace(/&amp;/gi, "&").replace(/\\u0026/gi, "&");
  const out = [], seen = new Set();
  for (const tok of text.split(/[\s"'<>()]+/)) {
    if (out.length >= 500) break;
    if (tok.length < 8 || tok.length > 2000) continue;
    if (!/\.(?:m3u8|m3u|mp4|webm|mov|m4v)(?:\?[^\s]*)?$/i.test(tok)) continue;
    const url = resolveLibUrl(tok.replace(/[.,;]+$/, ""), baseUrl);
    if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    out.push({title: libTitleFromUrl(url), url, logo:"", group:"", duration:null});
  }
  return out;
}


/* ---------- custom HLS sources (pure, unit-tested) ---------- */
function customSourceId(name, url) {
  const slug = String(name || "source").toLowerCase().normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 24) || "source";
  let h = 2166136261;
  for (const ch of String(url || "")) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); }
  return "custom-" + slug + "-" + (h >>> 0).toString(36);
}
function normalizeCustomSource(name, url) {
  name = String(name || "").trim().replace(/\s+/g, " ").slice(0, 40);
  const given = String(url || "").trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(given) && !/^https?:\/\//i.test(given)) return null;
  const raw = extractUrl(given);
  if (!name || !raw) return null;
  let u; try { u = new URL(raw); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  return {id: customSourceId(name, u.href), name, url: u.href};
}
function sanitizeCustomSources(list) {
  const out = [], seen = new Set();
  (Array.isArray(list) ? list : []).forEach(x => {
    const src = x && normalizeCustomSource(x.name, x.url);
    if (src && !seen.has(src.url)) { seen.add(src.url); out.push(src); }
  });
  return out.slice(0, 50);
}
function bestTitleMatch(title, entries) {
  let best = null, score = 0;
  (entries || []).forEach(entry => {
    const got = titleMatchScore(title, entry && entry.title);
    if (got > score) { score = got; best = entry; }
  });
  return {entry: best, score, confident: !!best && score >= 0.5};
}
function customEntryVideo(source, entry) {
  if (!source || !entry || !/^https?:\/\//i.test(entry.url || "")) return null;
  const v = parseLink(entry.url) ||
    {hosting:"file", kind:"page", id:entry.url, url:entry.url, start:0, title:""};
  if (/\.m3u8(\?|$)/i.test(entry.url)) Object.assign(v, {hosting:"file", kind:"hls", id:entry.url});
  v.url = entry.url;
  v.title = String(entry.title || v.title || libTitleFromUrl(entry.url)).slice(0, 300);
  v.sourceId = source.id;
  v.sourceName = source.name;
  return v;
}

/* Guest join retry plan (pure): the public broker/WebRTC handshake is flaky —
   a single peer-unavailable often just means the host registration was not
   visible yet. 5 fresh-Peer attempts spread over ~30s before giving up. */
const JOIN_ATTEMPTS = 5;
const JOIN_ATTEMPT_MS = 6000;                 // per-attempt deadline
const joinRetryDelay = attempt =>              // minimum pause before attempt n+1
  attempt >= JOIN_ATTEMPTS ? 0 : 800 * attempt;
/* Attempts start on a 6s grid (0/6/12/18/24s) even when peer-unavailable
   returns instantly, so a host registration that appears late still gets
   found inside the 30s window instead of burning all retries in 2 seconds. */
const joinNextDelay = (attempt, elapsedMs) => attempt >= JOIN_ATTEMPTS ? 0 :
  Math.max(joinRetryDelay(attempt), attempt * JOIN_ATTEMPT_MS - Math.max(0, elapsedMs));
const JOIN_DEADLINE_MS = JOIN_ATTEMPTS * JOIN_ATTEMPT_MS; // 30000

const makeActionId = (clientId, seq) => String(clientId) + ":" + seq;
/* Host-side dedupe: the same guest action can arrive twice (QoS 1 redelivery,
   or both transports racing). check(id) returns true exactly once per id. */
function createActionDeduper(limit) {
  const cap = limit || 500, seen = new Set(), order = [];
  return {check(id) {
    if (!id) return true; // id-less actions (old clients) always pass
    if (seen.has(id)) return false;
    seen.add(id); order.push(id);
    if (order.length > cap) seen.delete(order.shift());
    return true;
  }};
}
/* ntfy transport (pure parts): subscribe via EventSource (allowed cross-site),
   publish via our own /api/publish relay (ntfy blocks browser publishing).
   Messages carry a kind field. */
const ntfyTopics = code => {
  const base = "utube-room-" + String(code || "").trim().toUpperCase();
  return {state: base + "-state", action: base + "-action", hello: base + "-hello"};
};
/* ntfy SSE envelope: {event:"message", message:"<our JSON string>", ...}.
   open/keepalive events and anything unparsable -> null. */
function parseNtfyEnvelope(data) {
  try {
    const env = typeof data === "string" ? JSON.parse(data) : data;
    if (!env || env.event !== "message" || typeof env.message !== "string") return null;
    const msg = JSON.parse(env.message);
    return msg && typeof msg === "object" ? msg : null;
  } catch { return null; }
}

if (typeof module !== "undefined") module.exports = {parseLink, embedUrl, extractUrl, HOSTINGS, parsePlaylist, extractStreamLinks,
  coreTitle, titleMatchScore, rankSearchResults, customSourceId, normalizeCustomSource, sanitizeCustomSources,
  bestTitleMatch, customEntryVideo, JOIN_ATTEMPTS, JOIN_ATTEMPT_MS, JOIN_DEADLINE_MS,
  joinRetryDelay, joinNextDelay, makeActionId,
  createActionDeduper, ntfyTopics, parseNtfyEnvelope};

/* ---------- app (browser only) ---------- */
if (typeof document !== "undefined") {
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

/* Room state. Host owns it; guests receive snapshots. */
let S = null;            // {code, video, sources[], queue[], chat[], playing, anchorPos, anchorAt, hostOnly, seq, lastActionId}
const randHex = n => [...crypto.getRandomValues(new Uint8Array(n))]
  .map(b => b.toString(16).padStart(2, "0")).join("");
let me = {host:false, name: localStorage.getItem("utubs-guest-name") || "гость-" + randHex(2),
  id: localStorage.getItem("utubs-guest-id") || randHex(8)};
try { localStorage.setItem("utubs-guest-id", me.id); localStorage.setItem("utubs-guest-name", me.name); } catch {}
let hostSecret = "";       // host only: proves room ownership to the backend
let backendPeople = 0;     // last people count from own backend (single source when fresh)
let backendPeopleAt = 0;
let lastStateAt = 0;       // guest: last valid state message, any seq (liveness)
let guestSession = "";     // guest: session of the state currently applied
let hostEpoch = -1;        // host: backend epoch; change resets action cursor
let diagErrors = 0;        // swallowed errors counter, shown in diag
let peer = null, conns = [], hostConn = null, peopleCount = 1;
let transport = null;      // guest: which transport joined first; both stay live
let ntfyCtl = null;                // {es, code, open} active ntfy EventSource
let ntfyGuests = new Map();        // host: clientId -> {name, at} from hello heartbeats
let hostNet = {peer:"connecting", ntfy:"connecting"}; // host transports
let actionSeq = 0;
let lastSeq = -1;          // guest: highest host state seq applied; stale states are dropped
let clockOffset = 0;       // guest: host clock minus guest clock (ms), estimated from state ts
const pendingAcks = new Map(); // guest action id -> {action, tries, timer} until host echoes it
const seenActions = createActionDeduper(500);
let route = {adblock:false}; // one mirror route: Adblock and "VPN route" were the same branch
let diag = {route:"—", player:"—", frame:"—", error:"none"};
let ytPlayer = null, ytReady = false, appliedKey = "", ytLoadedId = "";
let hlsPlayer = null, hlsSrc = "", hlsWaiters = []; // hls.js (MSE) instance + its src; "" = none attached
let lastSeekAt = 0, lastHostSyncAt = 0, pillUntil = 0;
let sigChat = "", sigQueue = "", sigSources = "", lastGuestPlayAt = 0, lastTapAt = 0;
let pendingStart = null;   // staged+started before PeerJS open; reapplied if room is recreated
let roomReady = false;     // host: broker registration live, guests can join. guest: state received
let netGen = 0;            // bumped on every create/join/leave; stale Peer callbacks check it
let joinTimers = [];       // pending join retry/hello timers, cleared on success/leave
let lastJoinCode = "";     // for the Retry join button
let ytPendingPrime = null; // {id,pos} prime queued until YT API/player ready
let ytPrimed = false, ytForcePlayUntil = 0;
let lastPauseAt = 0, prevPlaying = null; // manual-pause grace: host tick must not resurrect playback
let lastStartAt = 0, hostPrevPlayerState = null; // start grace + real 1->2 transition detection
let playerLoadKey = "", playerLoadLabel = "Player", playerLoaded = false, playerRetried = false;
let playerCheckTimer = 0, playerStallTimer = 0, playerNonce = 0, frameLoadedSrc = "";
let vkPlayer = null, vkReady = false, vkBoundSrc = "";
let embedEst = null; // {identity, startPos, loadedAt, playing} drift estimate for embeds
let ytFallbackFor = "", ytMirrorOptOutFor = "", ytPlayedFor = "", nativeRecoveries = 0, stageSeq = 0, archiveUpgradingFor = "";
let playGestureNeeded = false, lastPlayerIdentity = "", resultsPressed = false;
let lastEmbedTransport = ""; // identity|playing|anchor already sent to postMessage embeds
let guestSample = null; // {cur,at,id} detects a guest seeking inside the player itself
const sameVideo = (a, b) => !!a && !!b && a.hosting === b.hosting && String(a.id) === String(b.id);
function cleanVideo(v) { // strip search-only fields before state broadcast
  const out = sanitizeVideo(v);
  return out || v;
}
const httpsUrl = u => { try { const x = new URL(String(u || ""));
  return x.protocol === "https:" ? x.href : ""; } catch { return ""; } };
function sanitizeVideo(v) { // untrusted input: strict whitelist, https only
  if (!v || typeof v !== "object" || !Object.hasOwn(HOST_NAME, v.hosting)) return null;
  const out = {hosting: v.hosting,
    id: String(v.id ?? "").slice(0, 2000),
    url: httpsUrl(v.url),
    title: String(v.title || "").slice(0, 300),
    start: Math.max(0, Math.min(86400, Number(v.start) || 0))};
  if (["file","hls","page","vod","live","video","clip"].includes(v.kind)) out.kind = v.kind;
  if (/^[a-z0-9_-]{1,80}$/i.test(v.hash || "")) out.hash = v.hash;
  if (/^[a-z0-9_-]{1,80}$/i.test(v.priv || "")) out.priv = v.priv;
  if (/^[\w-]{1,80}$/.test(v.playlist || "")) out.playlist = v.playlist;
  const page = httpsUrl(v.page);
  if (page && ["peertube","facebook","rumble"].includes(v.hosting)) out.page = page;
  const short = httpsUrl(v.short);
  if (short && ["tiktok","bilibili"].includes(v.hosting)) out.short = short;
  if (v.hosting === "file" && !httpsUrl(out.id)) return null; // no LAN/http native src
  if (/^custom-[a-z0-9-]{1,60}$/.test(v.sourceId || "")) out.sourceId = v.sourceId;
  if (v.sourceName) out.sourceName = String(v.sourceName).trim().slice(0, 40);
  return out;
}
function sanitizeState(raw, code) { // every transport, before anything renders
  if (!raw || typeof raw !== "object" || raw.code !== code) return null;
  const seq = Number(raw.seq);
  if (!Number.isFinite(seq) || seq < 0 || seq > 1e9) return null;
  const vids = (list, cap) => (Array.isArray(list) ? list : [])
    .slice(0, cap).map(sanitizeVideo).filter(Boolean);
  return {
    code, session: String(raw.session || "").slice(0, 64),
    video: raw.video ? sanitizeVideo(raw.video) : null,
    sources: vids(raw.sources, 12), queue: vids(raw.queue, 50),
    chat: (Array.isArray(raw.chat) ? raw.chat : []).slice(-100).map(m => ({
      name: String((m && m.name) || "guest").slice(0, 40),
      text: String((m && m.text) || "").slice(0, 500)})),
    playing: !!raw.playing,
    anchorPos: Math.max(0, Math.min(1e7, Number(raw.anchorPos) || 0)),
    anchorAt: Number.isFinite(Number(raw.anchorAt)) ? Number(raw.anchorAt) : Date.now(),
    hostOnly: !!raw.hostOnly, ended: !!raw.ended, seq,
    lastActionId: String(raw.lastActionId || "").slice(0, 80),
    ackIds: (Array.isArray(raw.ackIds) ? raw.ackIds : []).slice(-100)
      .map(x => String(x).slice(0, 80)),
    hostTs: Number(raw.hostTs) || 0
  };
}
const videoSourceName = v => (v && (v.sourceName || HOST_NAME[v.hosting])) || "";

function freshState(code) {
  return {code, session: randHex(8), video:null, sources:[], queue:[], chat:[],
          playing:false, anchorPos:0, anchorAt:Date.now(), hostOnly:true, ended:false,
          seq:0, lastActionId:"", ackIds:[], hostTs:Date.now()};
}
function roomPos(now) {
  if (!S) return 0;
  if (!me.host) now += clockOffset; // anchorAt is host-clock time
  return S.playing ? S.anchorPos + (now - S.anchorAt) / 1000 : S.anchorPos;
}
/* Guest state acceptance, one rule for every transport: only a state with a
   higher seq than the last applied one counts. Out-of-order or duplicated
   delivery (Peer + ntfy racing, publish retries) can no longer resurrect a
   pre-pause state. Also estimates host-guest clock offset from publish ts. */
function acceptState(d) {
  if (!d || !d.state || me.host || !S) return false;
  const clean = sanitizeState(d.state, S.code);
  if (!clean) return false;
  lastStateAt = Date.now(); // liveness: any valid state, even same seq heartbeat
  if (clean.session && clean.session !== guestSession) {
    guestSession = clean.session; lastSeq = -1; // new host session: seq restarts
  }
  if (clean.seq <= lastSeq) { // heartbeat: refresh liveness/people, keep state
    if (d.people) { peopleCount = d.people; renderPeople(); }
    return false;
  }
  if (!clean.video && S.video && clean.session === guestSession) return false; // stale empty state must not kill guest player
  lastSeq = clean.seq;
  const hostTs = clean.hostTs || 0; // host clock, not backend server time
  if (hostTs) { const sample = hostTs - Date.now();
    if (Math.abs(sample) < 8000)
      clockOffset = clockOffset === 0 ? sample
        : Math.round(clockOffset * 0.7 + sample * 0.3); }
  const localChat = (S.chat || []).filter(m => !(clean.chat || []).some(c => c.text === m.text && c.name === m.name));
  S = clean; S.chat = [...(clean.chat || []), ...localChat].sort((a,b)=>(a.ts||0)-(b.ts||0)).slice(-100);
  if (d.people) peopleCount = d.people;
  for (const id of [S.lastActionId, ...S.ackIds]) {
    if (id && pendingAcks.has(id)) {
      clearTimeout(pendingAcks.get(id).timer); pendingAcks.delete(id);
    }
  }
  renderAll();
  return true;
}
function setDiag(patch) {
  Object.assign(diag, patch);
  const t = `route: ${diag.route} · player: ${diag.player} · frame: ${diag.frame} · error: ${diag.error}` +
    (diagErrors ? ` · swallowed: ${diagErrors}` : "") +
    (diag.tap ? ` · tap: ${diag.tap}` : "");
  const el = $("diag"); if (el.textContent !== t) el.textContent = t;
}

/* ---------- PeerJS rooms ---------- */
const peerId = code => "utube-room-" + code.toLowerCase();
function makeCode() {
  const abc = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return [...bytes].map(b => abc[b % abc.length]).join("");
}
let broadcastRepeatTimer = null;
/* Own backend pipe: POST state/action, long-poll GET. Primary transport;
   PeerJS + ntfy stay as backup, seq/action-id dedupe absorbs duplicates. */
let roomApiStateInFlight = false, roomApiStateQueued = null;
function roomApiPost(obj) {
  if (obj.kind === "state" && roomApiStateInFlight) {
    roomApiStateQueued = obj; return Promise.resolve(null); // coalesce to latest
  }
  if (obj.kind === "state") roomApiStateInFlight = true;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6000);
  return fetch("https://utube-room.vercel.app/api/room", {method:"POST",
    headers:{"Content-Type":"application/json"}, body:JSON.stringify(obj),
    signal:ctl.signal})
    .then(r => r.ok ? r.json() : null).catch(() => null)
    .finally(() => clearTimeout(timer))
    .then(r => { if (r) { roomApiAliveAt = Date.now(); roomApiSnapshot(r);
        if (me.host) renderHostNet(); }
      else if (obj.kind === "state") diagErrors++;
      if (obj.kind === "state") { roomApiStateInFlight = false;
        if (roomApiStateQueued) { const q = roomApiStateQueued;
          roomApiStateQueued = null; roomApiPost(q); } }
      return r; });
}
const hostStatePost = () => roomApiPost({code:S.code, kind:"state", hostId:me.id,
  hostSecret, state:S, sinceAction:hostActionCursor});
function roomApiSnapshot(r) {
  if (r.epoch !== undefined && me.host && hostEpoch !== -1 && r.epoch !== hostEpoch)
    hostActionCursor = 0; // backend restarted/reclaimed: cursor must not wedge
  if (r.epoch !== undefined) hostEpoch = r.epoch;
  if (r.people) { backendPeople = r.people; backendPeopleAt = Date.now(); }
  if (me.host) {
    recountPeople();
    for (const a of r.actions || []) {
      hostActionCursor = Math.max(hostActionCursor, a.n);
      receiveGuestAction(a.action, a.from, a.id);
    }
    if ((r.actionSeq || 0) < hostActionCursor) hostActionCursor = r.actionSeq || 0;
    else hostActionCursor = Math.max(hostActionCursor, r.actionSeq || 0);
  } else if (r.stateMsg && r.stateMsg.state && S && r.stateMsg.state.code === S.code) {
    if (r.hostAlive) lastStateAt = Date.now();
    acceptState({state:r.stateMsg.state, people:r.people});
  }
}
let hostActionCursor = 0;
function startHostRoomApi(code, gen) {
  hostActionCursor = 0;
  const beat = setInterval(() => {
    if (gen !== netGen || !me.host || !S || S.code !== code) { clearInterval(beat); return; }
    hostStatePost();
  }, 8000);
  const loop = async () => {
    while (gen === netGen && me.host && S && S.code === code) {
      try {
        const r = await fetch("https://utube-room.vercel.app/api/room?code=" + code +
          "&host=1&session=" + encodeURIComponent(S.session || "") +
          "&sinceAction=" + hostActionCursor + "&sinceSeq=999999999",
          {signal: AbortSignal.timeout(25000)})
          .then(x => x.ok ? x.json() : null);
        if (gen !== netGen || !me.host) return;
        if (!r) { await new Promise(d => setTimeout(d, 2000)); continue; }
        roomApiAliveAt = Date.now(); renderHostNet();
        roomApiSnapshot(r);
      } catch { await new Promise(d => setTimeout(d, 2000)); }
    }
  };
  loop();
}
function broadcast() {
  if (!me.host || !S) return;
  S.seq = (S.seq || 0) + 1;
  S.hostTs = Date.now();
  if (JSON.stringify(S).length > 24000) { // trim chat before transports wedge
    S.chat = S.chat.slice(-100);
    if (JSON.stringify(S).length > 24000) S.queue = S.queue.slice(0, 20);
  }
  const msg = {type:"state", state:S, people:peopleCount, ts:Date.now()};
  conns.forEach(c => { try { c.send(msg); } catch {} });
  hostStatePost();
  const pub = ntfyPublishState(); // via /api/publish relay, throttled
  // Repeat only when the relay publish FAILED: unconditional repeats got
  // the shared relay IP rate-limited by ntfy (429) and guests could not join.
  if (pub && !broadcastRepeatTimer) pub.then(ok => {
    if (ok || broadcastRepeatTimer) return;
    broadcastRepeatTimer = setTimeout(() => {
      broadcastRepeatTimer = null;
      if (me.host && S) ntfyPublishState(true);
    }, 2500);
  });
}
let peoplePeak = 1, peoplePeakAt = 0;
function recountPeople() { // stable count: peak held 60s, no 1<->2 flap
  if (backendPeople && Date.now() - backendPeopleAt < 30000)
    peopleCount = Math.max(1, backendPeople,
      1 + Math.max(ntfyGuests.size, conns.filter(c => c && c.open).length));
  else {
    const peerGuests = conns.filter(c => c && c.open).length;
    peopleCount = 1 + Math.max(ntfyGuests.size, peerGuests);
  }
  if (peopleCount >= peoplePeak) { peoplePeak = peopleCount; peoplePeakAt = Date.now(); }
  else if (Date.now() - peoplePeakAt < 15000) peopleCount = peoplePeak;
  else peoplePeak = peopleCount;
  renderPeople();
}
function noteAck(id) {
  S.lastActionId = id;
  S.ackIds = [...(S.ackIds || []).filter(x => x !== id), id].slice(-100);
}
const guestActionTimes = new Map(); // host: per-guest action rate limit
function receiveGuestAction(action, from, id) { // host entry point, both transports
  if (!action) return;
  if (!seenActions.check(id)) { // duplicate = guest never saw the ack echo: resend state
    if (id && S) { noteAck(id); broadcast(); }
    return;
  }
  const now = Date.now(), key = String(from || "?");
  const times = (guestActionTimes.get(key) || []).filter(t => now - t < 10000);
  if (times.length >= 30) return; // flood: drop silently, no broadcast storm
  times.push(now); guestActionTimes.set(key, times);
  if (id && S) noteAck(id); // echoed in the state applyAction broadcasts
  applyAction(action, false, from);
}
function sendActionRaw(id, action) { // every transport independently
  let sent = false;
  if (hostConn && hostConn.open) {
    try { hostConn.send({type:"action", id, action, from:me.name}); sent = true; } catch {}
  }
  const code = (ntfyCtl && ntfyCtl.code) || (S && S.code);
  if (code) {
    if (ntfyCtl && ntfyCtl.code)
      ntfyPublish(ntfyTopics(code).action,
        {kind:"action", id, action, from:me.name, fromId:me.id}, 0);
    roomApiPost({code, kind:"action", id, action, session:guestSession,
                 from:me.name, fromId:me.id});
    sent = true;
  }
  return sent;
}
function sendAction(action) {
  if (me.host) { applyAction(action, true); return; }
  if (S && S.hostOnly && action.type !== "chat") {
    note("Режим только хоста — управлять воспроизведением может только хост."); return;
  }
  // Optimistic local apply: guest UI reacts at once; host state confirms
  // or corrects it. Seq gating stops a stale pre-action state undoing it
  // permanently, and the ack retry below guarantees the host receives it.
  if (["pause","start","seek"].includes(action.type)) applyAction(action, false, me.name);
  if (action.type === "chat" && S) { S.chat.push({name:me.name, text:String(action.text).slice(0,500), ts:Date.now()}); renderChat(); }
  const id = makeActionId(me.id, ++actionSeq);
  if (!sendActionRaw(id, action)) {
    note("Ещё нет соединения с хостом — действие не отправлено."); return;
  }
  const entry = {action, tries:0, timer:null};
  pendingAcks.set(id, entry);
  const retry = () => {
    if (!pendingAcks.has(id)) return;
    if (++entry.tries > (action.type === "chat" ? 30 : 4)) { pendingAcks.delete(id);
      syncLocalToRoom(); // optimistic apply did not land: resync to room truth
      note("Хост не подтвердил действие — проверь соединение и повтори."); return; }
    sendActionRaw(id, action);
    entry.timer = setTimeout(retry, action.type === "chat" ? 1000 : 2500);
  };
  entry.timer = setTimeout(retry, action.type === "chat" ? 1000 : 2500);
}
function setNetStatus(kind, text) { // kind: connecting | ready | error | "" (hidden text)
  roomReady = kind === "ready";
  const el = $("netStatus"); if (!el) return;
  el.className = "netstatus" + (kind ? " " + kind : "");
  if (el.textContent !== (text || "")) el.textContent = text || "";
}
function clearJoinTimers() { joinTimers.forEach(clearTimeout); joinTimers = []; }
function joinTimer(fn, ms) { const t = setTimeout(fn, ms); joinTimers.push(t); return t; }
const SRI = {
  "dash.all.min.js":"sha384-fl7i8WZxcPlF9b1503+Gm+izr/2hpilydj0i/DlQTIafROZ1NP4rAWjyl6p3s1ev",
  "hls.min.js":"sha384-OYXwUsBNRex9vwWB4Qxhv5BJQXmysScivKT6Q/AC3xiCOcczxtUcVMrTZ4DbM7M2",
  "peerjs.min.js":"sha384-nlUQ8ZqCbvStErob+biJNzSgltf6urV3VGqhfIfzhmg9RXmpeRm76ELw0pYnKlTR"
};
function loadScriptFallback(srcs, ready, cb) {
  if (ready()) return cb(true);
  const next = i => {
    if (ready()) return cb(true);
    if (i >= srcs.length) return cb(false);
    let done = false;
    const el = document.createElement("script");
    const finish = () => { if (!done) { done = true; clearTimeout(timer); next(i + 1); } };
    const timer = setTimeout(finish, 6000); // hanging CDN: move on to the fallback
    el.async = true; el.src = srcs[i]; el.referrerPolicy = "no-referrer";
    const sri = SRI[srcs[i].split("/").pop()];
    if (sri) { el.integrity = sri; el.crossOrigin = "anonymous"; }
    el.onload = finish; el.onerror = finish;
    document.head.appendChild(el);
  };
  next(0);
}
function loadPeer(cb) {
  loadScriptFallback(["https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js",
                      "https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js"],
                     () => typeof Peer !== "undefined", cb);
}
let roomApiAliveAt = 0;
function renderHostNet() { // ready when any pipe a guest can reach us on is alive
  if (!me.host) return;
  if (hostNet.ntfy === "ready" || hostNet.peer === "ready" ||
      Date.now() - roomApiAliveAt < 30000)
    setNetStatus("ready", "● онлайн — можно звать гостей");
  else if (hostNet.peer === "error" && hostNet.ntfy === "error")
    setNetStatus("error", "● офлайн · только локальное воспроизведение");
  else setNetStatus("connecting", "● подключение…");
}
/* ---------- ntfy transport ----------
   Plain HTTPS both ways — no NAT, no WebSocket ports, works where PeerJS
   does not. ntfy.sh blocks direct browser publishing (403) and its free
   quota is 250 msgs/day per IP, so publishing through the shared Vercel
   relay IP rate-limited every room at once (429). Community instances
   below allow direct browser publish (CORS *, verified 2026-12-25), so
   each user publishes from their own IP to both; seq gating dedupes.
   The relay remains a last fallback if both instances are unreachable. */
const NTFY_HOSTS = ["ntfy.adminforge.de", "ntfy.mzte.de"];
let ntfyPubAt = 0, ntfyPubTimer = null, ntfyHostHeartbeat = null, ntfyGuestHeartbeat = null;
function ntfyPublish(topic, obj, retries, cache) { // -> Promise<boolean>
  const message = JSON.stringify(obj);
  const timed = (url, opts, ms) => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    return fetch(url, {...opts, signal:ctl.signal})
      .then(r => r.ok).catch(() => false).finally(() => clearTimeout(t));
  };
  const direct = host => timed("https://" + host + "/" + topic,
    {method:"POST", keepalive:true,
     headers:{"Content-Type":"text/plain", ...(cache ? {} : {"Cache":"no"})}, body:message}, 6000);
  const relay = () => timed("/api/publish", {method:"POST", keepalive:true,
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({topic, message})}, 8000);
  // One instance first, second only on failure: publishing to both doubled
  // quota burn and gave two operators the room state.
  const once = async () => {
    for (const host of NTFY_HOSTS) if (await direct(host)) return true;
    return relay();
  };
  const attempt = left => once().then(ok => ok || left <= 0 ? ok :
    new Promise(done => setTimeout(() => attempt(left - 1).then(done),
      1500 + Math.random() * 1500)));
  return attempt(retries === undefined ? 1 : retries);
}
function ntfySubscribe(topics, gen, onMsg, onOpen, onErr) {
  const ess = [];
  for (const host of NTFY_HOSTS) {
    let es;
    try { es = new EventSource("https://" + host + "/" + topics.join(",") + "/sse"); }
    catch { continue; }
    es.onopen = () => { if (gen === netGen && onOpen) onOpen(); };
    es.onmessage = e => {
      if (gen !== netGen) return;
      const msg = parseNtfyEnvelope(e.data);
      if (msg) onMsg(msg);
    };
    es.onerror = () => { if (gen === netGen && onErr) onErr(); }; // EventSource auto-reconnects
    ess.push(es);
  }
  if (!ess.length && onErr) onErr();
  return ess.length ? ess : null;
}
/* Latest cached state across instances, by seq then ts. */
function ntfyPollState(topic, code) {
  const one = host => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 5000);
    return fetch("https://" + host + "/" + topic + "/json?poll=1&since=90s", {signal:ctl.signal})
      .then(r => r.ok ? r.text() : "").catch(() => "").finally(() => clearTimeout(t));
  };
  const parse = text => {
    let latest = null;
    text.split("\n").forEach(line => {
      const m = line.trim() && parseNtfyEnvelope(line);
      if (m && m.kind === "state" && m.state && m.state.code === code && m.hostId !== me.id &&
          (!latest || (m.state.seq || 0) > (latest.state.seq || 0) ||
           ((m.state.seq || 0) === (latest.state.seq || 0) && (m.ts || 0) > (latest.ts || 0))))
        latest = m;
    });
    return latest;
  };
  // Sequential: first instance with a state wins; halves request rate.
  return NTFY_HOSTS.reduce((chain, host) => chain.then(found =>
    found || one(host).then(parse)), Promise.resolve(null));
}
function stopNtfy() {
  clearInterval(ntfyHostHeartbeat); clearInterval(ntfyGuestHeartbeat);
  clearTimeout(ntfyPubTimer); ntfyPubTimer = null;
  if (ntfyCtl) { (ntfyCtl.es || []).forEach(es => { try { es.close(); } catch {} }); ntfyCtl = null; }
}
function guestNtfyBye() {
  if (ntfyCtl) ntfyPublish(ntfyTopics(ntfyCtl.code).hello,
    {kind:"hello", id:me.id, bye:true});
  stopNtfy();
}
let ntfyPubGen = 0, ntfyPubPromise = null, ntfyPubDirty = false;
function ntfyPublishState(force) { // single-flight, coalesced, honest promise
  if (!me.host || !S || !ntfyCtl || ntfyCtl.code !== S.code) return Promise.resolve(false);
  if (ntfyPubPromise) { ntfyPubDirty = true; return ntfyPubPromise; }
  const now = Date.now();
  if (!force && now - ntfyPubAt < 700) {
    if (!ntfyPubTimer) ntfyPubTimer = setTimeout(() => {
      ntfyPubTimer = null; ntfyPublishState(true);
    }, 700 - (now - ntfyPubAt));
    return new Promise(res => setTimeout(() => res(true), 700 - (now - ntfyPubAt)));
  }
  ntfyPubAt = now;
  const gen = ++ntfyPubGen;
  let state = S;
  if (JSON.stringify(S).length > 18000)
    state = {...S, chat:(S.chat || []).slice(-100), queue:(S.queue || []).slice(0, 20)};
  ntfyPubPromise = ntfyPublish(ntfyTopics(S.code).state,
    {kind:"state", state, people:peopleCount, hostId:me.id, ts:now}, 1, true)
    .then(ok => {
      if (gen === ntfyPubGen) {
        ntfyPubPromise = null;
        if (me.host && S) {
          const was = hostNet.ntfy;
          hostNet.ntfy = ok ? "ready" : "error";
          if (was !== hostNet.ntfy) renderHostNet();
        }
        if (ntfyPubDirty) { ntfyPubDirty = false; ntfyPublishState(true); }
      }
      return ok;
    });
  return ntfyPubPromise;
}
function startHostNtfy(code, gen) {
  const topics = ntfyTopics(code);
  const ctl = {es:null, code, open:false};
  ntfyCtl = ctl;
  ctl.es = ntfySubscribe([topics.action, topics.hello], gen, msg => {
    if (!me.host || msg.fromId === me.id || msg.id === me.id) return;
    if (msg.kind === "action") receiveGuestAction(msg.action, msg.from, msg.id);
    else if (msg.kind === "hello" && msg.id) {
      if (msg.bye) { if (ntfyGuests.delete(msg.id)) { recountPeople(); broadcast(); } }
      else {
        const prev = ntfyGuests.get(msg.id);
        const isNew = !prev;
        ntfyGuests.set(msg.id, {name:String(msg.name || "guest").slice(0, 40),
          at:Date.now(), answeredAt: prev ? prev.answeredAt : 0});
        if (isNew) { recountPeople(); broadcast(); }
        else if (Date.now() - (prev.answeredAt || 0) > 15000) {
          // guest may have missed state; answering every 15s hello from every
          // guest is what rate-limited the shared relay IP
          ntfyGuests.get(msg.id).answeredAt = Date.now();
          ntfyPublishState(true);
        }
      }
    }
  }, () => { ctl.open = true; ntfyPublishState(true); },
     () => { ctl.open = false; if (hostNet.ntfy === "ready") { hostNet.ntfy = "connecting"; renderHostNet(); } });
  if (!ctl.es) { hostNet.ntfy = "error"; renderHostNet(); return; }
  clearInterval(ntfyHostHeartbeat);
  ntfyHostHeartbeat = setInterval(() => { // fresh state ts + presence expiry
    if (gen !== netGen || !me.host) { clearInterval(ntfyHostHeartbeat); return; }
    const cutoff = Date.now() - 30000;
    let changed = false;
    ntfyGuests.forEach((g, id) => { if (g.at < cutoff) { ntfyGuests.delete(id); changed = true; } });
    if (changed) { recountPeople(); broadcast(); }
    else if (Date.now() - ntfyPubAt > 45000) ntfyPublishState(true);
  }, 20000);
}
function createRoom(code, then) {
  stageSeq++;
  const explicit = !!code;
  code = code || makeCode();
  const gen = ++netGen; clearJoinTimers();
  stopNtfy(); // old room
  try { peer && peer.destroy(); } catch {} peer = null;
  hostSecret = randHex(24); roomApiAliveAt = 0; backendPeople = 0;
  hostEpoch = -1; hostActionCursor = 0;
  me.host = true; transport = null; ntfyGuests.clear();
  lastSeq = -1; clockOffset = 0; pendingAcks.forEach(e => clearTimeout(e.timer)); pendingAcks.clear();
  S = freshState(code); conns = []; hostConn = null; peopleCount = 1;
  if (explicit) try { const snap = JSON.parse(localStorage.getItem("utube-host-snap") || "null");
    if (snap && snap.code === code && snap.state) {
      const st = sanitizeState(snap.state, code);
      if (st) { st.session = S.session; st.seq = 0; st.hostOnly = true;
        st.anchorPos = st.playing ? st.anchorPos + (Date.now() - st.anchorAt) / 1000 : st.anchorPos;
        st.anchorAt = Date.now(); S = st; if (!st.playing) lastPauseAt = Date.now(); }
    } } catch {}
  hostNet = {peer:"connecting", ntfy:"connecting"};
  enterRoomUI();
  renderHostNet();
  startHostNtfy(code, gen); // backup alongside PeerJS
  startHostRoomApi(code, gen); // primary: own backend long-poll
  broadcast(); // seed backend state so guests can join from it at once
  if (S.video && S.playing) { primeYouTube(S.video); applyPlayer(true); } // restored host resumes locally
  let thenDone = false;
  const finish = () => { if (!thenDone) { thenDone = true; then && then(); } };
  loadPeer(ok => {
    if (gen !== netGen) return;
    if (!ok) { hostNet.peer = "error"; renderHostNet();
      if (hostNet.ntfy !== "ready")
        note("PeerJS не загрузился — гости всё равно могут войти через ntfy.");
      finish(); return; }
    let regAttempt = 0, everOpen = false, reregisterPending = false;
    const register = () => {
      if (gen !== netGen || !me.host || !S || S.code !== code) return;
      regAttempt++;
      let p;
      try { p = new Peer(peerId(code)); } catch { scheduleReregister("create failed"); return; }
      peer = p;
      let settled = false; // this registration reached open or a terminal error
      p.on("open", () => {
        if (gen !== netGen || peer !== p) return;
        settled = true; everOpen = true; regAttempt = 0;
        pendingStart = null;
        hostNet.peer = "ready"; renderHostNet();
        note(""); finish();
      });
      p.on("connection", c => {
        if (gen !== netGen || peer !== p) return;
        if (!conns.includes(c)) conns.push(c);
        const recount = recountPeople;
        c.on("open", () => { recount();
          try { c.send({type:"state", state:S, people:peopleCount, ts:Date.now()}); } catch {} broadcast(); });
        c.on("data", d => {
          if (gen !== netGen) return;
          if (d.type === "action") receiveGuestAction(d.action, d.from, d.id);
          if (d.type === "hello") {
            try { c.send({type:"state", state:S, people:peopleCount, ts:Date.now()}); } catch {} }
        });
        c.on("close", () => { conns = conns.filter(x => x !== c); recount(); broadcast(); });
        c.on("error", () => { conns = conns.filter(x => x !== c); recount(); });
        recount();
      });
      p.on("disconnected", () => {
        if (gen !== netGen || peer !== p || p.destroyed) return;
        hostNet.peer = "connecting"; renderHostNet();
        try { p.reconnect(); } catch { scheduleReregister("disconnected"); }
        // reconnect() is silent if it fails; re-register fresh if still down
        setTimeout(() => { if (gen === netGen && peer === p && !p.destroyed && p.disconnected)
          scheduleReregister("disconnected"); }, 6000);
      });
      p.on("error", e => {
        if (gen !== netGen || peer !== p) return;
        const type = (e && e.type) || "error";
        if (type === "unavailable-id" && !everOpen && !explicit && regAttempt === 1) {
          // auto-generated code collided with a live room: take a fresh code
          settled = true; try { p.destroy(); } catch {}
          createRoom(makeCode(), then);
          if (pendingStart) { const ps = pendingStart; stageWithSources(ps.video, true, ps.sources); }
          return;
        }
        if (type === "peer-unavailable") return; // a guest vanished; host registration is fine
        if (everOpen && ["network","server-error","socket-error","socket-closed"].includes(type) &&
            !p.destroyed) {
          // signaling dropped but guest channels may live: reconnect same id first
          hostNet.peer = "connecting"; renderHostNet();
          try { p.reconnect(); } catch { scheduleReregister(type); return; }
          setTimeout(() => { if (gen === netGen && peer === p && (p.destroyed || p.disconnected))
            scheduleReregister(type); }, 6000);
          return;
        }
        if (!settled || everOpen) scheduleReregister(type);
      });
      p.on("close", () => { if (gen === netGen && peer === p && everOpen) scheduleReregister("closed"); });
    };
    const scheduleReregister = why => {
      if (gen !== netGen || !me.host || !S || S.code !== code || reregisterPending) return;
      reregisterPending = true;
      if (regAttempt >= 6) {
        hostNet.peer = "error"; renderHostNet();
        if (hostNet.ntfy !== "ready")
          note("Сеть комнаты: " + why + " — гости не смогут войти, локальное воспроизведение работает.");
        finish(); return;
      }
      hostNet.peer = "connecting"; renderHostNet();
      const old = peer;
      setTimeout(() => {
        reregisterPending = false;
        if (gen !== netGen) return;
        try { old && old.destroy(); } catch {}
        register();
      }, Math.max(800, Math.min(8000, 1200 * regAttempt)));
      finish(); // never lose the staged video to a slow broker
    };
    register();
    setTimeout(finish, 6000);
  });
}
function joinRoom(code, opts) {
  stageSeq++;
  code = String(code || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{4,8}$/.test(code)) { lobbyMsg("Код комнаты выглядит неверно."); return; }
  const rejoin = false;
  const gen = ++netGen; clearJoinTimers();
  if (me.host) stopNtfy(); else guestNtfyBye();
  me.host = false; transport = null; lastJoinCode = code;
  lastSeq = -1; clockOffset = 0; guestSession = ""; lastStateAt = Date.now();
  pendingAcks.forEach(e => clearTimeout(e.timer)); pendingAcks.clear();
  if (!rejoin) { S = {code, session:"", video:null, sources:[], queue:[], chat:[],
    playing:false, anchorPos:0, anchorAt:Date.now(), hostOnly:true, seq:0,
    lastActionId:"", ackIds:[]}; peopleCount = 1; stopAllPlayers(); appliedKey = ""; }
  try { peer && peer.destroy(); } catch {} peer = null; hostConn = null; conns = [];
  $("joinRetry").classList.add("hidden");
  const status = t => { if (rejoin) setNetStatus("connecting", "● " + t); else lobbyMsg(t); };
  status("Входим в комнату " + code + "…");
  const startedAt = Date.now();
  let joined = false, peerExhausted = false;
  let ntfyExhausted = false, sawStaleNtfy = false;
  let brokerWaitTimer = null, lastStateTs = 0;
  const succeed = (d, via) => {
    if (gen !== netGen || joined) return;
    joined = true; transport = via; lastStateAt = Date.now(); lastStateTs = d.ts || 0;
    clearTimeout(brokerWaitTimer); // join timers guard on joined; Peer retries need them
    // Keep BOTH transports alive: seq gating makes duplicate delivery harmless,
    // and killing the loser is what made actions vanish when the winner died.
    lobbyMsg(""); $("joinRetry").classList.add("hidden");
    const first = !S || !S.video && !joined;
    acceptState(d);
    if (first && S.playing) pillUntil = Date.now() + 10000;
    if ($("room").classList.contains("hidden")) enterRoomUI();
    setNetStatus("ready", "● подключено");
    note(""); renderAll();
  };
  const giveUp = why => {
    if (gen !== netGen || joined) return;
    netGen++; // kill the pollJoin chain too, or it hello-publishes forever
    clearJoinTimers(); clearTimeout(brokerWaitTimer);
    guestNtfyBye();
    try { peer && peer.destroy(); } catch {} peer = null; hostConn = null;
    const secs = Math.round((Date.now() - startedAt) / 1000);
    const msg = "Не удалось войти в комнату " + code + " за " + secs + "с (" + why + "). " +
      "Пробовали прямое соединение (" + JOIN_ATTEMPTS + " попыток) и запасной ntfy. " +
      "Хост может быть офлайн или код неверный. Попроси хоста держать комнату открытой " +
      "пока не покажет «онлайн», потом повтори.";
    if (rejoin) { setNetStatus("error", "● отключено от хоста — не удалось вернуться в комнату " + code);
      note(msg); }
    else lobbyMsg(msg);
    $("joinRetry").classList.remove("hidden");
  };
  const maybeGiveUp = why => { if (peerExhausted && ntfyExhausted) giveUp(why); };
  joinTimer(() => giveUp("время вышло"), 65000); // overall cap, all transports
  /* ntfy: starts immediately, in parallel with PeerJS — plain HTTPS both
     ways, so it usually wins where WebRTC cannot. */
  const startGuestNtfy = () => {
    if (gen !== netGen || joined) return;
    const topics = ntfyTopics(code);
    const ctl = {es:null, code, open:false};
    ntfyCtl = ctl;
    const hello = () => ntfyPublish(topics.hello,
      {kind:"hello", id:me.id, name:me.name, ts:Date.now()});
    ctl.es = ntfySubscribe([topics.state], gen, msg => {
      if (msg.kind !== "state" || !msg.state || msg.state.code !== code) return;
      if (msg.hostId === me.id) return;
      if (!joined) {
        if (Date.now() - (msg.ts || 0) >= 120000 && !sawStaleNtfy && !(msg.state && msg.state.video)) {
          sawStaleNtfy = true; hello(); // confirm host is live, not a cached state
          status("Входим в комнату " + code + "… комната найдена через ntfy, проверяем, что хост на месте…");
          return;
        }
        succeed(msg, "ntfy");
      } else if (acceptState(msg)) {
        lastStateAt = Date.now(); lastStateTs = msg.ts || lastStateTs;
      }
    }, () => {
      ctl.open = true; hello();
      clearInterval(ntfyGuestHeartbeat);
      ntfyGuestHeartbeat = setInterval(() => {
        if (gen !== netGen) { clearInterval(ntfyGuestHeartbeat); return; }
        hello(); // presence for the host's people count
        if (joined && Date.now() - lastStateAt > 12000) {
          // EventSource can stall (background tab): poll the cache directly
          // so a state change still lands instead of waiting for rejoin.
          ntfyPollState(topics.state, code).then(latest => {
            if (gen !== netGen || !joined) return;
            if (latest && acceptState(latest)) { lastStateAt = Date.now(); lastStateTs = latest.ts; }
          });
        }
        if (joined && Date.now() - lastStateAt > 120000) {
          clearInterval(ntfyGuestHeartbeat);
          setNetStatus("error", "● хост отключился — переподключаемся…");
          note("Хост отключился. Твой плеер сохраняет позицию; возвращаемся в комнату " + code + "…");
          joinRoom(code, {rejoin:true});
        }
      }, 60000);
      if (joined) setNetStatus("ready", "● подключено");
    }, () => { ctl.open = false; });
    if (!ctl.es) { ntfyExhausted = true; maybeGiveUp("ntfy unavailable"); return; }
    // While joining, poll ntfy's cache every 4s and re-hello: EventSource
    // alone missed host state when relay publishes were rate-limited, and
    // the 15s presence hello was too slow to trigger a fresh host answer.
    let pollCycles = 0;
    const pollJoin = () => {
      if (gen !== netGen) return;
      if (joined && ctl.open && Date.now() - lastStateAt < 90000) {
        setTimeout(pollJoin, 60000); return; // SSE alive: no cache polling
      }
      if (!joined || ++pollCycles % 3 === 0) hello(); // presence, rate-limit friendly
      ntfyPollState(topics.state, code).then(latest => {
          if (gen !== netGen) return;
          if (joined && latest && acceptState(latest)) {
            lastStateAt = Date.now(); lastStateTs = latest.ts || lastStateTs;
            return;
          }
          if (joined) return;
          // Accept cached state up to 2min old: roomPos extrapolates from
          // the anchor, so position is still right; host-gone logic covers
          // a truly dead host.
          if (latest && (Date.now() - (latest.ts || 0) < 120000 || (latest.state && latest.state.video))) succeed(latest, "ntfy");
        });
      setTimeout(pollJoin, joined ? 30000 : Math.min(15000, 4000 + pollCycles * 2000));
    };
    setTimeout(pollJoin, 2000);
    joinTimer(() => { // no host state via ntfy in 40s: this path is exhausted
      if (gen === netGen && !joined) { ntfyExhausted = true; maybeGiveUp("host not found via ntfy"); }
    }, 40000);
  };
  startGuestNtfy();
  const fastPoll = setInterval(async () => { // cross-instance backend misses: short poll catches state long-poll missed
    if (gen !== netGen || me.host || !joined) { if (gen !== netGen) clearInterval(fastPoll); return; }
    try {
      const t0 = Date.now();
      const r = await fetch("https://utube-room.vercel.app/api/room?code=" + code +
        "&guestId=" + encodeURIComponent(me.id) + "&wait=0&sinceAction=999999999",
        {signal: AbortSignal.timeout(6000)}).then(x => x.ok ? x.json() : null);
      if (r && r.serverTs) { const rtt = Date.now() - t0;
        const sample = r.serverTs + rtt / 2 - Date.now();
        if (!window.__rttBest || rtt < window.__rttBest.rtt)
          window.__rttBest = {rtt, sample};
        if (Math.abs(sample) < 8000)
          clockOffset = Math.round(clockOffset * 0.8 + sample * 0.2); }
      if (r && !r.hostAlive && Date.now() - lastStateAt > 20000)
        setNetStatus("error", "● хост офлайн — ждём возвращения");
      if (r && r.stateMsg && r.stateMsg.state && r.stateMsg.state.code === code &&
          acceptState({state:r.stateMsg.state, people:r.people})) lastStateAt = Date.now();
    } catch {}
  }, 3000);
  (async () => { // own backend: hello + long-poll state
    roomApiPost({code, kind:"hello", fromId:me.id});
    while (gen === netGen && !me.host) {
      try {
        const r = await fetch("https://utube-room.vercel.app/api/room?code=" + code + "&guestId=" +
          encodeURIComponent(me.id) + "&session=" + encodeURIComponent(guestSession) +
          "&sinceSeq=" + Math.max(0, lastSeq) + "&sinceAction=999999999",
          {signal: AbortSignal.timeout(25000)})
          .then(x => x.ok ? x.json() : null);
        if (gen !== netGen || me.host) return;
        if (!r) { await new Promise(d => setTimeout(d, 2000)); continue; }
        if (r.hostAlive) lastStateAt = Date.now();
        if (r.stateMsg && r.stateMsg.state && r.stateMsg.state.code === code &&
            (joined || r.hostAlive || r.stateMsg.state.video)) { // cached room: enter and wait for host, never kick guest to lobby
          const d = {state:r.stateMsg.state, people:r.people};
          if (!joined) succeed(d, "room-api");
          else if (acceptState(d)) lastStateAt = Date.now();
          else if (r.people && r.people !== peopleCount) {
            peopleCount = r.people; renderPeople();
          }
        } else if (!joined) {
          await new Promise(d => setTimeout(d, 1000));
        }
      } catch { await new Promise(d => setTimeout(d, 2000)); }
    }
  })();
  loadPeer(ok => {
    if (gen !== netGen) return;
    if (!ok) { peerExhausted = true; maybeGiveUp("PeerJS failed to load"); return; }
    const attempt = n => {
      if (gen !== netGen || (hostConn && hostConn.open)) return;
      if (!joined) status("Входим в комнату " + code + "…");
      let p = null, deadline = null, attemptDone = false;
      const fail = (attemptNo, why) => {
        if (gen !== netGen || attemptDone || (hostConn && hostConn.open)) return;
        attemptDone = true; clearTimeout(deadline);
        try { p && p.destroy(); } catch {}
        if (peer === p) peer = null;
        if (hostConn && hostConn.peer === peerId(code)) hostConn = null;
        if (attemptNo >= JOIN_ATTEMPTS) {
          peerExhausted = true;
          if (!joined) { status("Входим в комнату " + code + "…"); maybeGiveUp(why); }
          return;
        }
        const delay = joinNextDelay(attemptNo, Date.now() - startedAt);
        if (!joined) status("Входим в комнату " + code + "…");
        joinTimer(() => attempt(attemptNo + 1), delay);
      };
      try { p = new Peer(); } catch { fail(n, "create failed"); return; }
      peer = p;
      const remaining = JOIN_DEADLINE_MS - (Date.now() - startedAt);
      deadline = joinTimer(() => fail(n, "timed out"),
        Math.max(1000, Math.min(JOIN_ATTEMPT_MS, remaining)));
      p.on("open", () => {
        if (gen !== netGen || attemptDone || peer !== p) return;
        let conn;
        try { conn = p.connect(peerId(code), {reliable:true}); }
        catch { fail(n, "connect failed"); return; }
        hostConn = conn;
        let peerStateSeen = false;
        const hello = () => { if (conn.open) try { conn.send({type:"hello", from:me.name}); } catch {} };
        conn.on("open", () => { attemptDone = true; clearTimeout(deadline); hello();
          // hello can be lost on a half-open channel; repeat until state arrives
          const again = () => { if (!peerStateSeen && gen === netGen && conn.open) { hello(); joinTimer(again, 1500); } };
          joinTimer(again, 1500);
        });
        conn.on("data", d => {
          if (gen !== netGen || !d || d.type !== "state" || !d.state) return;
          peerStateSeen = true;
          if (!joined) succeed(d, "peer");
          else if (acceptState(d)) lastStateAt = Date.now();
        });
        conn.on("close", () => {
          if (gen !== netGen) return;
          if (!joined) { fail(n, "connection closed"); return; }
          if (hostConn === conn) hostConn = null;
          if (Date.now() - lastStateAt < 20000) return; // ntfy still delivering state
          setNetStatus("error", "● хост отключился — переподключаемся…");
          note("Хост отключился. Твой плеер сохраняет позицию; возвращаемся в комнату " + code + "…");
          joinTimer(() => { if (gen === netGen) joinRoom(code, {rejoin:true}); }, 1000);
        });
        conn.on("error", () => { if (!joined) fail(n, "connection error"); });
      });
      p.on("disconnected", () => { if (!(hostConn && hostConn.open)) fail(n, "network dropped"); });
      p.on("error", e => {
        if (gen !== netGen) return;
        const type = (e && e.type) || "error";
        // peer-unavailable = host id not visible on the broker (yet). Not final:
        // destroy this Peer and retry on the 6s grid with a fresh one.
        fail(n, type === "peer-unavailable" ? "host not found yet" : type);
      });
    };
    attempt(1);
  });
}
function leaveRoom() {
  document.querySelectorAll("button").forEach(b => b.disabled = false);
  stageSeq++;
  netGen++; clearJoinTimers(); // cancel join retries / host re-register callbacks
  if (!me.host && S) { const bye = {code:S.code, kind:"hello", fromId:me.id, bye:true};
    roomApiPost(bye); setTimeout(() => roomApiPost(bye), 300); setTimeout(() => roomApiPost(bye), 900); }
  if (me.host) stopNtfy(); else guestNtfyBye();
  transport = null; ntfyGuests.clear();
  try { peer && peer.destroy(); } catch {}
  peer = null; conns = []; hostConn = null;
  stopAllPlayers();
  if (S && me.host) try { const frozen = {...S, anchorPos: roomPos(Date.now()), anchorAt: Date.now()}; // keep playing: return must not rewind guests
    localStorage.setItem("utube-host-snap",
    JSON.stringify({code:S.code, state:frozen})); } catch {}
  if (S) { localStorage.setItem("utube-last-room", S.code);
           localStorage.setItem("utube-last-host", me.host ? "1" : ""); }
  S = null; appliedKey = ""; pendingStart = null; ytPrimed = false;
  setNetStatus("", ""); lobbyMsg(""); $("joinRetry").classList.add("hidden");
  updateHostChips();
  $("room").classList.add("hidden"); $("lobby").classList.remove("hidden");
  history.replaceState(null, "", location.pathname);
  showRejoin();
}
function enterRoomUI() {
  $("lobby").classList.add("hidden"); $("room").classList.remove("hidden");
  $("roomCode").textContent = S.code;
  history.replaceState(null, "", "#" + S.code);
  localStorage.setItem("utube-last-room", S.code);
  localStorage.setItem("utube-last-host", me.host ? "1" : "");
  renderAll();
}

/* ---------- actions (host applies) ---------- */
function applyAction(a, fromHost, fromName) {
  if (!S) return;
  if (!fromHost && S.hostOnly && a.type !== "chat") return; // host-only rooms
  const now = Date.now() + (me.host ? 0 : clockOffset); // anchors are host-clock time
  switch (a.type) {
    case "stage": {
      const v = sanitizeVideo(a.video); if (!v || isOwnUtubeVideo(v)) break;
      S.video = v;
      S.sources = (Array.isArray(a.sources) ? a.sources : [v]).slice(0,12).map(sanitizeVideo).filter(Boolean);
      if (!S.sources.some(x => sameVideo(x, v))) S.sources.unshift(v);
      a = {...a, video: v};
      S.playing = false; S.ended = false; S.anchorPos = v.start || 0; S.anchorAt = now;
      break; }
    case "addSource": {
      const v = sanitizeVideo(a.video);
      if (isOwnUtubeVideo(v)) break;
      if (v && S.sources.length < 12 && !S.sources.some(s => sameVideo(s, v))) S.sources.push(v);
      break; }
    case "switchSource": {
      const v = sanitizeVideo(a.video); if (!v || isOwnUtubeVideo(v)) break;
      const pos = roomPos(now);
      if (!S.sources.some(x => sameVideo(x, v))) S.sources.push(v);
      S.video = v; S.ended = false; S.anchorPos = pos;
      S.anchorAt = now;
      break; }
    case "start":
      if (!S.video) break;
      if (S.ended) { S.anchorPos = 0; S.anchorAt = now; S.ended = false; S.playing = true; break; }
      lastStartAt = Date.now();
      S.anchorPos = roomPos(now); S.anchorAt = now; S.playing = true;
      break;
    case "pause":
      S.anchorPos = roomPos(now); S.anchorAt = now; S.playing = false;
      if (S.video && S.video.hosting === "vk" && vkPlayer && vkReady)
        try { vkPlayer.seek(S.anchorPos); } catch {}
      if (S.video && ["rutube","vimeo"].includes(S.video.hosting))
        embedApi(S.video.hosting, "seek", S.anchorPos);
      if (S.video && S.video.hosting === "tiktok") embedApi("tiktok", "pause");
      lastPauseAt = Date.now(); ytForcePlayUntil = 0; ytPrimed = false; ytPendingPrime = null;
      break;
    case "ended":
      S.playing = false; S.anchorPos = Math.max(0, a.pos || roomPos(now)); S.anchorAt = now; S.ended = true;
      break;
    case "seek":
      if (!Number.isFinite(a.pos)) break;
      S.anchorPos = Math.max(0, a.pos);
      S.anchorAt = now; S.ended = false;
      if (S.video && S.video.hosting === "vk" && vkPlayer && vkReady)
        try { vkPlayer.seek(S.anchorPos); } catch {}
      if (S.video && ["rutube","vimeo","tiktok"].includes(S.video.hosting))
        embedApi(S.video.hosting, "seek", S.anchorPos);
      break;
    case "queueAdd": { const v = sanitizeVideo(a.video);
      if (v && !isOwnUtubeVideo(v) && S.queue.length < 100) S.queue.push(v); break; }
    case "queueAddMany": {
      for (const raw of (Array.isArray(a.videos) ? a.videos : []).slice(0, 50)) {
        const v = sanitizeVideo(raw);
        if (v && !isOwnUtubeVideo(v) && S.queue.length < 100) S.queue.push(v);
      } break; }
    case "queueRemove":
      if (Number.isInteger(a.index) && a.index >= 0 && a.index < S.queue.length) S.queue.splice(a.index, 1);
      break;
    case "queueNext": {
      const next = S.queue.shift(); if (!next) break;
      S.video = next; S.sources = [next]; S.ended = false; S.anchorPos = next.start || 0;
      S.anchorAt = now; S.playing = true;
      break; }
    case "chat":
      { const text = String(a.text ?? "").trim().slice(0,500); if (!text) break;
        S.chat.push({name: fromHost ? "хост" : String(fromName || "guest").slice(0,40), text}); }
      S.chat = S.chat.slice(-100);
      break;
    case "hostOnly": if (fromHost) S.hostOnly = !!a.value; break; // guests must not lock the room
    case "title":
      if (S.video && sameVideo(S.video, a.video)) {
        S.video.title = String(a.title || "").slice(0, 300);
        S.sources.forEach(s => { if (sameVideo(s, a.video)) s.title = S.video.title; });
      }
      break;
  }
  renderAll();
  if (me.host) broadcast(); // guest optimistic apply must not fake a broadcast
}

/* ---------- player ---------- */
let ytApiWaiters = [], ytApiLoading = false;
function loadYouTubeApi(cb) {
  if (window.YT && YT.Player) return cb(true);
  ytApiWaiters.push(cb);
  if (ytApiLoading) return;
  ytApiLoading = true;
  let done = false;
  const finish = ok => {
    if (done) return; done = true; ytApiLoading = false;
    const waiters = ytApiWaiters; ytApiWaiters = [];
    waiters.forEach(w => { try { w(ok); } catch {} });
  };
  const prev = window.onYouTubeIframeAPIReady;
  window.onYouTubeIframeAPIReady = () => { if (prev) try { prev(); } catch {} finish(true); };
  setTimeout(() => finish(!!(window.YT && YT.Player)), 7000);
  if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
    const el = document.createElement("script");
    el.async = true;
    el.src = "https://www.youtube.com/iframe_api";
    el.onerror = () => { el.remove(); finish(false); }; // allow a later retry to re-insert
    document.head.appendChild(el);
  }
}
const ytUsesMirror = v => !!v && v.hosting === "youtube" &&
  (route.adblock || ytFallbackFor === v.id);
const RU_TIMEZONES = new Set(("Europe/Kaliningrad Europe/Moscow Europe/Samara Europe/Volgograd " +
  "Europe/Saratov Europe/Ulyanovsk Europe/Kirov Europe/Astrakhan Asia/Yekaterinburg Asia/Omsk " +
  "Asia/Novosibirsk Asia/Barnaul Asia/Tomsk Asia/Novokuznetsk Asia/Krasnoyarsk Asia/Irkutsk " +
  "Asia/Chita Asia/Yakutsk Asia/Khandyga Asia/Vladivostok Asia/Ust-Nera Asia/Magadan " +
  "Asia/Sakhalin Asia/Srednekolymsk Asia/Kamchatka Asia/Anadyr").split(" "));
const youtubeLikelyBlocked = () => {
  try { return RU_TIMEZONES.has(Intl.DateTimeFormat().resolvedOptions().timeZone); }
  catch { return false; }
};
async function probeMirrors() {
  // Connection-reset hosts reject the fetch; reachable ones resolve (opaque).
  for (let i = 0; i < MIRRORS.length; i++) {
    const idx = (mirrorIdx + i) % MIRRORS.length;
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 3500);
      await fetch("https://" + MIRRORS[idx] + "/favicon.ico",
        {mode:"no-cors", cache:"no-store", signal:ctl.signal});
      clearTimeout(t);
      mirrorIdx = idx;
      return MIRRORS[idx];
    } catch { /* reset/blocked: next mirror */ }
  }
  return "";
}
const ytStreamCache = {}, ytStreamPending = {}, ytStreamFailAt = {};
const ytStreamFresh = id => { const c = ytStreamCache[id];
  if (c && Date.now() - c.at > 12 * 60 * 1000) { delete ytStreamCache[id]; return null; }
  return c || null; };
function resolveYtStream(id, force) {
  if (!id || ytStreamPending[id]) return;
  if (!force && ytStreamFresh(id)) return;
  if (!force && Date.now() - (ytStreamFailAt[id] || 0) < 60000) return; // negative cache
  ytStreamPending[id] = true;
  (async () => {
    for (const host of [MIRROR, "invidious.nerdvpn.de", "yewtu.be"]) {
      try {
        const d = await fetchJson(`https://${host}/api/v1/videos/${encodeURIComponent(id)}?fields=formatStreams,dashUrl`, 8000);
        const streams = (d.formatStreams || []).filter(x => x.url && /mp4/i.test(x.container || x.type || "mp4"));
        const pick = streams.find(x => /720/.test(x.qualityLabel || x.quality || "")) ||
                     streams.find(x => /360/.test(x.qualityLabel || x.quality || "")) || streams[0];
        // SABR: progressive formatStreams die ~1MB in (freeze/restore loop).
        // DASH adaptive tracks still serve — prefer the manifest.
        let dash = d.dashUrl ? (d.dashUrl.startsWith("http") ? d.dashUrl : `https://${host}${d.dashUrl}`) : "";
        // local=true proxies segments through the instance: raw googlevideo
        // segment URLs are IP-bound to the instance and stall at 0:00 here.
        if (dash && !/[?&]local=/.test(dash)) dash += (dash.includes("?") ? "&" : "?") + "local=true";
        if (dash || pick) {
          if (Object.keys(ytStreamCache).length > 50) delete ytStreamCache[Object.keys(ytStreamCache)[0]];
          ytStreamCache[id] = dash ? {url:dash, kind:"dash", at:Date.now()}
                                   : {url:pick.url, kind:"file", at:Date.now()};
          if (S && S.video && S.video.hosting === "youtube" && S.video.id === id && ytUsesMirror(S.video)) {
            note("Mirror-поток найден — играем напрямую, без embed.");
            appliedKey = ""; applyPlayer(true);
          }
          return;
        }
      } catch { /* next API host */ }
    }
    ytStreamFailAt[id] = Date.now();
  })().finally(() => { delete ytStreamPending[id]; });
}
function switchYouTubeToMirror(why) {
  if (!S || !S.video || S.video.hosting !== "youtube" || ytUsesMirror(S.video)) return false;
  if (ytMirrorOptOutFor === S.video.id) return false; // user explicitly chose direct
  const id = S.video.id;
  resolveYtStream(id);
  ytFallbackFor = id; // this video only; the next YouTube video tries the API again
  note(why + " Переключаем это видео на mirror…");
  probeMirrors().then(host => {
    if (!S || !S.video || S.video.id !== id) return;
    if (host) note(why + " Mirror: " + host + ".");
    else showPlayerAlert("YouTube и все mirror-ы недоступны на этой сети (соединение сброшено). Нужен VPN или другой источник.");
    appliedKey = ""; applyPlayer(true);
  });
  appliedKey = ""; applyPlayer(true); // start on current mirror while probing
  return true;
}
function loadHls(cb) { // CDN fallback: jsdelivr -> unpkg, like loadPeer; only fetched when native HLS is missing
  if (typeof Hls !== "undefined") return cb(true);
  hlsWaiters.push(cb);
  if (hlsWaiters.length > 1) return; // a load is already in flight; queue, never insert twice
  loadScriptFallback(["https://cdn.jsdelivr.net/npm/hls.js@1.7.5/dist/hls.min.js",
                      "https://unpkg.com/hls.js@1.7.5/dist/hls.min.js"],
                     () => typeof Hls !== "undefined", ok => {
    const waiters = hlsWaiters; hlsWaiters = [];
    waiters.forEach(w => w(ok));
  });
}
let dashPlayer = null, dashSrc = "";
function pickAudioTrack(tracks) { // tracks: [{lang,label,original}] -> index or -1
  if (!tracks || tracks.length < 2) return -1;
  let i = tracks.findIndex(t => t.original);
  if (i >= 0) return i;
  const want = [(navigator.language || "").slice(0,2).toLowerCase(), "ru"];
  for (const w of want) {
    i = tracks.findIndex(t => String(t.lang || "").toLowerCase().startsWith(w) &&
      !/descri|commentary/i.test(t.label || ""));
    if (i >= 0) return i;
  }
  return -1;
}
/* YouTube DASH manifests carry one audio AdaptationSet per language; the
   original is marked in the segment URL xtags (acont=original). dash.js
   otherwise picks the first set, which for Russian videos is often the
   English auto-dub — that is the "translates everything to English" bug. */
function dashOriginalAudioIndex(manifestText) {
  const sets = manifestText.match(/<AdaptationSet[\s\S]*?<\/AdaptationSet>/g) || [];
  const audio = sets.filter(x => /mimeType="audio|contentType="audio/.test(x));
  const tracks = audio.map(x => {
    let decoded = x;
    try { decoded = decodeURIComponent(x); } catch {}
    const lang = (x.match(/\blang="([^"]*)"/) || [])[1] || "";
    const label = ((x.match(/<Label[^>]*>([^<]*)<\/Label>/) || [])[1] || "") +
      ((x.match(/<Role[^>]*value="([^"]*)"/) || [])[1] || "");
    return {lang, label, original:/acont[^"<]*original|original/i.test(decoded) &&
      !/descri/i.test(decoded)};
  });
  return {index: pickAudioTrack(tracks), tracks};
}
function destroyDash() {
  if (dashPlayer) { try { dashPlayer.destroy(); } catch {} dashPlayer = null; }
  dashSrc = "";
}
function destroyHls() { // detach MSE so switching source/route never leaks or double-attaches
  if (hlsPlayer) { try { hlsPlayer.destroy(); } catch {} hlsPlayer = null; }
  if (hlsSrc) { const el = $("nativeVideo");
    if (el.dataset.src === hlsSrc) el.dataset.src = ""; // same src must re-attach if we come back
    hlsSrc = ""; }
}
// HLS claimed in dataset but hls.js not attached yet (CDN loading / failed):
// the element may still hold the previous stream, so sync must not read/play it.
const hlsPending = (v, el) => !!v && v.kind === "hls" && hlsSrc !== v.id &&
  el.dataset.src === v.id && !el.canPlayType("application/vnd.apple.mpegurl");
function stopAllPlayers(except) {
  if (except !== "ytBox" && ytPlayer && ytReady) { try { ytPlayer.pauseVideo(); } catch {} }
  if (except !== "nativeVideo") { const el = $("nativeVideo");
    el.onloadedmetadata = el.oncanplay = el.onended = el.onerror = null;
    el.onwaiting = el.onstalled = el.onplaying = el.onplay = el.onpause = null;
    if (!el.paused) el.pause(); destroyHls(); destroyDash();
    el.dataset.src = ""; try { el.removeAttribute("src"); el.load(); } catch {} }
  if (except !== "frame") { const fr = $("frame");
    if (fr.dataset.src) { fr.dataset.src = ""; fr.src = "about:blank"; } }
}
function showOnly(id) {
  stopAllPlayers(id); // hidden players must not keep playing audio
  ["ytBox","nativeVideo","frame","stageEmpty"].forEach(x =>
    $(x).classList.toggle("hidden", x !== id));
  $("tapLayer").classList.toggle("hidden", id !== "ytBox"); // embeds keep own controls clickable
}
function hidePlayerAlert() { const a = $("playerAlert"); if (a) a.classList.add("hidden"); }
function showPlayerAlert(text, retry) {
  const a = $("playerAlert"); if (!a) return;
  $("playerAlertText").textContent = text;
  $("retryBtn").classList.toggle("hidden", retry === false);
  $("alertNextBtn").classList.toggle("hidden", !S || S.sources.length < 2);
  a.classList.remove("hidden");
}
function schedulePlayerCheck(ms, autoRetry) {
  clearTimeout(playerCheckTimer);
  const key = playerLoadKey, label = playerLoadLabel;
  playerCheckTimer = setTimeout(() => {
    if (key !== playerLoadKey || playerLoaded || !S || !S.video) return;
    if (S.video.hosting === "youtube" && !ytUsesMirror(S.video)) {
      switchYouTubeToMirror("YouTube не загрузился (соединение сброшено / заблокирован?).");
      return;
    }
    if (S.video.hosting === "youtube" && ytUsesMirror(S.video) && !playerRetried) {
      playerRetried = true;
      mirrorIdx = (mirrorIdx + 1) % MIRRORS.length;
      note("Mirror медленный — пробуем " + MIRRORS[mirrorIdx] + "…");
      appliedKey = ""; applyPlayer(true);
      schedulePlayerCheck(8000, false);
      return;
    }
    if (autoRetry && S.playing && !playerRetried) {
      playerRetried = true;
      showPlayerAlert(label + " медленный — повторяем один раз…");
      retryPlayer(true);
    } else {
      showPlayerAlert(label + " слишком долго загружается. Повтори, переключи источник или открой оригинал в «Ещё».");
      setDiag({player:"slow / not loaded yet"});
    }
  }, ms);
}
function armPlayerWatchdog(key, label) {
  if (key === playerLoadKey) return;
  playerLoadKey = key; playerLoadLabel = label;
  playerLoaded = false; playerRetried = false; nativeRecoveries = 0;
  clearTimeout(playerStallTimer);
  hidePlayerAlert();
  schedulePlayerCheck(9000, true);
}
function markPlayerLoaded(key) {
  if (key && key !== playerLoadKey) return;
  playerLoaded = true;
  clearTimeout(playerCheckTimer); clearTimeout(playerStallTimer);
  hidePlayerAlert();
}
function disarmPlayerWatchdog() {
  playerLoadKey = ""; playerLoaded = false;
  clearTimeout(playerCheckTimer); clearTimeout(playerStallTimer);
}
function armStallWatch(label, stillStuck) {
  clearTimeout(playerStallTimer);
  playerStallTimer = setTimeout(() => {
    if (!S || !S.playing) return;
    if (stillStuck && !stillStuck()) return; // recovered meanwhile: no false alert
    showPlayerAlert(label + " долго буферизуется. Повтори, переключи источник или открой оригинал в «Ещё».");
  }, 9000);
}
function retryPlayer(auto) {
  if (!S || !S.video) return;
  playerNonce++;
  playerLoaded = false;
  const v = S.video, pos = roomPos(Date.now());
  if (v.hosting === "youtube" && !ytUsesMirror(v)) {
    if (ytPlayer && ytReady) {
      try {
        if (S.playing) ytPlayer.loadVideoById({videoId:v.id, startSeconds:pos});
        else ytPlayer.cueVideoById({videoId:v.id, startSeconds:pos});
      } catch {}
    }
  } else if (v.hosting === "file" || v.hosting === "wikimedia") {
    destroyHls();
    const el = $("nativeVideo");
    el.dataset.src = "";
    try { el.pause(); el.removeAttribute("src"); el.load(); } catch {}
  } else {
    const fr = $("frame");
    fr.dataset.src = ""; frameLoadedSrc = "";
    try { fr.src = "about:blank"; } catch {}
  }
  if (!auto) hidePlayerAlert();
  appliedKey = ""; applyPlayer(true);
  schedulePlayerCheck(9000, false);
}
function primeYouTube(v) {
  // Must run synchronously inside the Start/Go click gesture: muted play now,
  // unmute+seek when room state lands. Queued if the API/player is not ready yet.
  if (!v || v.hosting !== "youtube" || ytUsesMirror(v)) return;
  ytPrimed = true; ytForcePlayUntil = Date.now() + 15000;
  const pos = (S && sameVideo(S.video, v)) ? roomPos(Date.now()) : (v.start || 0);
  if (ytPlayer && ytReady) {
    try {
      ytPlayer.mute();
      if (ytLoadedId !== v.id) { ytLoadedId = v.id; ytPlayer.loadVideoById({videoId:v.id, startSeconds:pos}); }
      else ytPlayer.seekTo(pos, true);
      ytPlayer.playVideo();
      setDiag({player:"priming (muted)"});
      return;
    } catch {}
  }
  ytPendingPrime = {id:v.id, pos};
  loadYouTubeApi(() => {}); // applyPlayer creates the player; onReady runs the prime
}
/* Explicitly drive the local player to the room's playing state.
   Same-video applyPlayer() otherwise no-ops, so Pause never reached the
   player and the host tick then flipped the room back to playing. */
function enforcePlayState() {
  if (!S || !S.video) return;
  const now = Date.now(), pos = roomPos(now);
  const v = S.video;
  if (!S.playing) { // manual pause: cancel every autoplay aid immediately
    ytForcePlayUntil = 0; ytPrimed = false; ytPendingPrime = null;
  }
  if (v.hosting === "youtube" && !ytUsesMirror(v)) {
    if (!(ytPlayer && ytReady) || ytLoadedId !== v.id) return;
    try {
      if (!S.playing) { if (ytPlayer.getPlayerState() === 1) ytPlayer.pauseVideo();
        if (Math.abs(ytPlayer.getCurrentTime() - pos) > 2.5) ytPlayer.seekTo(pos, true); }
      else {
        // NEVER seek on every state render: guests get heartbeats often and
        // a seek each time = constant buffering/freezing. Drift only.
        if (Math.abs(ytPlayer.getCurrentTime() - pos) > 2.5) ytPlayer.seekTo(pos, true);
        const st = ytPlayer.getPlayerState();
        if (st !== 1 && st !== 3) ytPlayer.playVideo();
      }
    } catch {}
    return;
  }
  if (v.hosting === "file" || v.hosting === "wikimedia" ||
      (v.hosting === "youtube" && ytUsesMirror(v) && ytStreamFresh(v.id))) {
    const el = $("nativeVideo");
    if (hlsPending(v, el)) return; // hls.js still loading; element holds the previous stream
    if (!S.playing) { if (!el.paused) el.pause();
      if (el.readyState >= 1 && isFinite(el.duration) && Math.abs(el.currentTime - pos) > 2)
        el.currentTime = pos; }
    else if (el.paused && el.readyState >= 1) el.play().catch(()=>{});
    return;
  }
  if (v.hosting === "vk" && vkPlayer && vkReady) {
    try {
      if (!S.playing) { vkPlayer.pause();
        const cur = Number(vkPlayer.getCurrentTime());
        if (cur > 0 && Math.abs(cur - S.anchorPos) > 2.5) vkPlayer.seek(S.anchorPos); }
      else {
        const cur = Number(vkPlayer.getCurrentTime());
        if (cur > 0 && Math.abs(cur - roomPos(Date.now())) > 3)
          vkPlayer.seek(roomPos(Date.now()));
        setDiag({player:"playing (VK API)"});
        vkPlayer.play();
      }
    } catch {}
    return;
  }
  if (["rutube","vimeo","tiktok"].includes(v.hosting)) {
    // Guests never run applyAction: seek+play/pause must be enforced from
    // state here, once per anchor change (not on every heartbeat render).
    const sig = v.hosting + ":" + v.id + "|" + S.playing + "|" + S.anchorPos.toFixed(1) + "|" + S.anchorAt;
    if (sig !== lastEmbedTransport) {
      lastEmbedTransport = sig;
      if (v.hosting !== "tiktok")
        embedApi(v.hosting, "seek", S.playing ? roomPos(Date.now()) : S.anchorPos);
      embedApi(v.hosting, S.playing ? "play" : "pause");
    }
    return;
  }
  // other embed-only hostings: applyPlayer reloads the frame per state
}
function embedApi(hosting, action, pos) {
  const fr = $("frame"); if (!fr || !fr.contentWindow) return;
  try {
    if (hosting === "rutube") {
      const type = action === "seek" ? "player:setCurrentTime"
        : action === "play" ? "player:play" : "player:pause";
      fr.contentWindow.postMessage(JSON.stringify(
        action === "seek" ? {type, data:{time:pos}} : {type, data:{}}), "*");
    } else if (hosting === "tiktok") {
      const type = action === "seek" ? "seekTo" : action;
      fr.contentWindow.postMessage(
        {"x-tiktok-player":true, type, value: action === "seek" ? pos : undefined},
        "https://www.tiktok.com");
    } else if (hosting === "vimeo") {
      const method = action === "seek" ? "setCurrentTime" : action;
      fr.contentWindow.postMessage(JSON.stringify(
        action === "seek" ? {method, value:pos} : {method}), "https://player.vimeo.com");
    }
  } catch {}
}
function applyPlayer(force) {
  if (S && S.video && !["youtube","file","wikimedia"].includes(S.video.hosting))
    $("progressWrap").classList.add("hidden");
  if (!S || !S.video) { showOnly("stageEmpty"); setDiag({route:"—",player:"—",frame:"—",error:"none"});
    $("nowTitle").textContent = ""; $("frameNote").textContent = ""; $("sourcesRow").innerHTML = "";
    $("playerBox").className = "";
    sigSources = ""; $("nextSourceBtn").classList.add("hidden"); $("findSources").classList.add("hidden");
    disarmPlayerWatchdog(); hidePlayerAlert();
    $("stageEmpty").textContent = "Вставь ссылку или поищи ниже.";
    return; }
  const v = S.video, pos = roomPos(Date.now());
  // Title/note/buttons update on every render; the player key must NOT include
  // the title — a resolved title used to reload embeds from a new second.
  const titleText = (v.title || videoSourceName(v) || v.hosting) +
    (S.sources.length > 1 ? ` · источник ${S.sources.findIndex(x => sameVideo(x, v))+1}/${S.sources.length}` : "");
  if ($("nowTitle").textContent !== titleText) $("nowTitle").textContent = titleText;
  $("nowTitle").title = titleText;
  const hn = hostingNote(v, S.playing);
  if ($("frameNote").textContent !== hn) $("frameNote").textContent = hn;
  const orig = $("openOriginal");
  orig.href = httpsUrl(v.url) || "#"; orig.classList.toggle("hidden", !httpsUrl(v.url));
  $("nextSourceBtn").classList.toggle("hidden", S.sources.length < 2);
  $("findSources").classList.toggle("hidden", !searchableTitle(v));
  $("playerBox").className = ["tiktok","instagram"].includes(v.hosting) ? "vertical"
    : v.hosting === "x" ? "square" : "";
  renderSources();
  $("mirrorNextBtn").classList.toggle("hidden", !ytUsesMirror(v));
  if (ytUsesMirror(v)) resolveYtStream(v.id);
  const identity = v.hosting + ":" + v.id;
  if (identity !== lastPlayerIdentity) { lastPlayerIdentity = identity; playerNonce = 0; }
  const apiEmbed = ["vk","rutube","vimeo","tiktok"].includes(v.hosting); // API drives transport in place; twitch/kick reload per state
  const key = [v.hosting, v.id, route.adblock, ytFallbackFor === v.id,
               ytUsesMirror(v) && ytStreamFresh(v.id) ? "stream" : "embed", mirrorIdx,
               apiEmbed ? "" : S.playing, apiEmbed ? "" : Math.floor(S.anchorPos),
               playerNonce].join("|");
  if (!force && key === appliedKey) { enforcePlayState(); return; }
  appliedKey = key;
  enforcePlayState(); // Pause/Start transitions must reach the actual player

  if (v.hosting === "youtube" && !ytUsesMirror(v) && youtubeLikelyBlocked() &&
      ytMirrorOptOutFor !== v.id) {
    switchYouTubeToMirror("YouTube на этой сети обычно заблокирован/сбрасывается.");
    return;
  }
  if (v.hosting === "youtube" && !ytUsesMirror(v)) {
    showOnly("ytBox"); setDiag({route:"YouTube IFrame API",
      frame:(ytReady && ytLoadedId === v.id) ? "loaded" : "loading", error:"none"});
    armPlayerWatchdog("yt:" + v.id, "YouTube");
    if (ytReady && ytLoadedId === v.id) markPlayerLoaded("yt:" + v.id);
    else schedulePlayerCheck(6000, true); // reset/blocked networks fail fast to mirror
    loadYouTubeApi(ok => {
      if (!S || !S.video || S.video.hosting !== "youtube" || ytUsesMirror(S.video)) {
        if (ytPlayer && ytReady) try { ytPlayer.pauseVideo(); } catch {}
        return;
      }
      if (!ok || !(window.YT && YT.Player)) {
        if (!switchYouTubeToMirror("YouTube player did not load."))
          showPlayerAlert("Плеер YouTube не загрузился. Повтори или переключи источник.");
        return;
      }
      if (!ytPlayer) {
        ytLoadedId = v.id;
        ytPlayer = new YT.Player("ytInner", {
          host: "https://www.youtube-nocookie.com",
          videoId: v.id,
          playerVars: {playsinline:1, rel:0, controls:0, disablekb:1, fs:0, hl:"ru", cc_lang_pref:"ru", origin:location.origin, start:Math.floor(pos)},
          events: {
            onReady: e => { ytReady = true; ytLoadedId = ytLoadedId || v.id;
              if (!S || !S.video || S.video.hosting !== "youtube" || ytUsesMirror(S.video)) {
                try { e.target.pauseVideo(); } catch {} return;
              }
              setDiag({frame:"loaded"}); markPlayerLoaded("yt:" + S.video.id);
              try { const f = e.target.getIframe();
                f.setAttribute("allow", "autoplay; encrypted-media; picture-in-picture; fullscreen");
                f.setAttribute("playsinline", ""); f.title = "YouTube player"; } catch {}
              const cur = S && S.video && S.video.hosting === "youtube" ? S.video : v;
              if (ytLoadedId !== cur.id) {
                ytLoadedId = cur.id;
                try { e.target.loadVideoById({videoId:cur.id, startSeconds:roomPos(Date.now())}); } catch {}
              }
              if (ytPendingPrime && ytPendingPrime.id === cur.id) {
                const pp = ytPendingPrime; ytPendingPrime = null;
                try { if (S && S.playing) e.target.unMute(); else e.target.mute();
                  e.target.seekTo(pp.pos, true); e.target.playVideo();
                  setDiag({player:"priming (muted)"}); } catch {}
              } else if (S && S.playing) e.target.playVideo();
              else e.target.pauseVideo(); },
            onStateChange: e => {
              if (!S || !S.video || S.video.hosting !== "youtube" ||
                  ytUsesMirror(S.video) || ytLoadedId !== S.video.id) return;
              setDiag({player:{ "-1":"unstarted",0:"ended",1:"playing",2:"paused",3:"buffering",5:"cued"}[e.data] || e.data,
                ...(e.data === 1 || e.data === 3 || e.data === 5 ? {frame:"loaded"} : {})});
              if (e.data === 1 || e.data === 2 || e.data === 5) markPlayerLoaded("yt:" + S.video.id);
              if (e.data === 1) ytPlayedFor = S.video.id;
              if (e.data === 3) armStallWatch("YouTube", () => {
                try {
                  if (ytPlayer.getPlayerState() !== 3) return false;
                  if (ytPlayedFor !== S.video.id)
                    switchYouTubeToMirror("YouTube завис в буферизации (соединение сброшено / заблокирован?).");
                  return ytPlayedFor === S.video.id;
                } catch { return false; }
              });
              // real title straight from the player if ours is still generic
              try { const t = e.target.getVideoData && e.target.getVideoData().title;
                const cur = S && S.video;
                if (t && cur && cur.hosting === "youtube" && cur.id === ytLoadedId &&
                    (!cur.title || / video$/.test(cur.title)))
                  sendAction({type:"title", video:cur, title:t}); } catch {}
              if (e.data === 0 && me.host && S && S.queue.length) applyAction({type:"queueNext"}, true);
            },
            onError: e => {
              if (!S || !S.video || S.video.hosting !== "youtube" || ytUsesMirror(S.video)) return;
              setDiag({error:"YouTube error " + e.data, player:"error"});
              const why = (e.data === 101 || e.data === 150)
                ? "Владелец видео запретил встраивание."
                : "YouTube отказал этому видео здесь (ошибка " + e.data + ").";
              if (!switchYouTubeToMirror(why))
                showPlayerAlert(why + " Включи «Adblock / mirror» в «Ещё» или открой оригинал.");
            }
          }
        });
      } else if (ytReady && ytLoadedId !== v.id) {
        ytLoadedId = v.id;
        if (S.playing || ytPrimed) {
          if (ytPrimed) { try { ytPlayer.mute(); } catch {} }
          ytPlayer.loadVideoById({videoId:v.id, startSeconds:pos});
          ytPendingPrime = null;
        } else ytPlayer.cueVideoById({videoId:v.id, startSeconds:pos}); // staged/paused: no autoplay
      }
      // same video: play/pause/seek are handled by the sync tick, no reload
    });
    return;
  }
  if (v.hosting === "archive" && me.host && archiveUpgradingFor !== v.id) {
    archiveUpgradingFor = v.id;
    resolveArchiveVideo(v).then(r => {
      if (r && r.hosting === "file" && S && S.video && sameVideo(S.video, v))
        sendAction({type:"switchSource", video:r});
    }).catch(() => {}).finally(() => {
      if (archiveUpgradingFor === v.id) archiveUpgradingFor = "";
    });
  }
  const nativeSrc = v.hosting === "wikimedia" && /\.(webm|mp4|ogv|mov)$/i.test(v.id)
    ? embedUrl(v)
    : (ytUsesMirror(v) && ytStreamFresh(v.id) && ytStreamFresh(v.id).url) || null;
  if ((v.hosting === "file" && (v.kind === "file" || v.kind === "hls")) || nativeSrc) {
    showOnly("nativeVideo");
    const el = $("nativeVideo"), src = nativeSrc || v.id;
    // iPhone/Safari play HLS natively (canPlayType non-empty): direct src, no hls.js download.
    // Desktop Chrome/Firefox generally cannot: feed the same <video> via hls.js + MediaSource,
    // so seek/play/pause/host/guest sync below keep working on el unchanged.
    const useHlsJs = v.kind === "hls" && !nativeSrc && !el.canPlayType("application/vnd.apple.mpegurl");
    const useDash = !!(ytUsesMirror(v) && ytStreamFresh(v.id) && ytStreamFresh(v.id).kind === "dash");
    setDiag({route: (ytUsesMirror(v) ? "mirror stream · " : v.sourceName ? v.sourceName + " · " : "") +
      (useDash ? "DASH (dash.js)" : useHlsJs ? "HLS (hls.js)" : v.kind === "hls" ? "native HLS" : "native file"),
      frame: el.readyState >= 1 && el.dataset.src === src ? "loaded" : "loading", error:"none"});
    armPlayerWatchdog("native:" + src, v.sourceName || (v.kind === "hls" ? "HLS stream" : "Video file"));
    const seekPlay = () => { if (el.dataset.src !== src) return; // stale metadata
      setDiag({frame:"loaded"}); markPlayerLoaded("native:" + src);
      const target = S.playing ? roomPos(Date.now()) : S.anchorPos; // metadata may arrive late
      if (isFinite(el.duration) && Math.abs(el.currentTime - target) > 2) el.currentTime = target;
      if (S.playing)
        el.play().catch(() => { el.muted = true; playGestureNeeded = true;
          el.play().catch(()=>{});
          setDiag({player:"muted autoplay, tap for sound"});
          note("Видео играет без звука — тапни по нему, чтобы включить звук."); });
      else el.pause(); };
    el.onloadedmetadata = seekPlay;
    el.oncanplay = () => { if (el.dataset.src === src) { markPlayerLoaded("native:" + src); seekPlay(); } };
    if (useDash) {
      destroyHls();
      if (dashSrc !== src) {
        destroyDash(); dashSrc = src; el.dataset.src = src;
        loadScriptFallback(["https://cdn.jsdelivr.net/npm/dashjs@4.7.4/dist/dash.all.min.js",
                            "https://unpkg.com/dashjs@4.7.4/dist/dash.all.min.js"],
          () => typeof dashjs !== "undefined", ok => {
            if (dashSrc !== src || el.dataset.src !== src) return;
            if (!ok) { showPlayerAlert("Не удалось загрузить DASH-плеер. Нажми «След. mirror» в «Ещё»."); return; }
            dashPlayer = dashjs.MediaPlayer().create();
            dashPlayer.updateSettings({streaming:{buffer:{fastSwitchEnabled:true}}});
            const player = dashPlayer;
            let manifestPick = null, manifestDone = false, audioApplied = false;
            const applyAudio = () => {
              if (dashPlayer !== player) return;
              if (audioApplied && manifestPick) return;
              let tracks = [];
              try { tracks = player.getTracksFor("audio") || []; } catch {}
              if (tracks.length < 2) return;
              let idx = manifestPick ? manifestPick.index : -1;
              if (idx < 0 || idx >= tracks.length) {
                idx = pickAudioTrack(tracks.map(t => ({
                  lang: t.lang || "", original: /original/i.test(JSON.stringify(t.roles || t.labels || "")),
                  label: JSON.stringify(t.labels || "")})));
              }
              if (idx < 0) { if (manifestDone) audioApplied = true; return; }
              try {
                const cur = player.getCurrentTrackFor("audio");
                if (!cur || cur.index !== tracks[idx].index) player.setCurrentTrack(tracks[idx]);
                audioApplied = true;
                setDiag({player:"playing · audio " +
                  ((manifestPick && manifestPick.tracks[idx] && manifestPick.tracks[idx].lang) ||
                   tracks[idx].lang || idx)});
              } catch {}
            };
            fetch(src).then(r => r.ok ? r.text() : "").then(text => {
              manifestDone = true;
              if (text) { manifestPick = dashOriginalAudioIndex(text);
                audioApplied = false; applyAudio(); }
            }).catch(() => { manifestDone = true; });
            player.initialize(el, src, !!(S && S.playing));
            player.on(dashjs.MediaPlayer.events.STREAM_INITIALIZED, applyAudio);
            player.on(dashjs.MediaPlayer.events.PLAYBACK_METADATA_LOADED, () => { seekPlay(); applyAudio(); });
            player.on(dashjs.MediaPlayer.events.ERROR, () => {
              if (S && S.video) delete ytStreamCache[S.video.id];
              setDiag({error:"dash error"});
              showPlayerAlert("Mirror-поток упал (SABR/403). Нажми «След. mirror» в «Ещё» или переключи источник.");
            });
          });
      } else if (el.readyState >= 1) seekPlay();
    } else if (!useHlsJs) {
      destroyHls(); destroyDash(); // leaving an MSE stream for a file / native HLS
      if (el.dataset.src !== src) { el.dataset.src = src; el.src = src; }
      if (el.readyState >= 1) seekPlay();
    } else if (hlsSrc !== src) { // same MSE src already attached: re-render is a no-op
      destroyHls();
      if (!el.paused) el.pause(); // previous stream must not keep playing under the loading diag
      el.dataset.src = src; // claim before the async CDN load so re-renders cannot double-attach
      loadHls(ok => {
        if (!S || !S.video || S.video.id !== src || el.dataset.src !== src || hlsPlayer) return; // switched away meanwhile
        if (!ok || !Hls.isSupported()) { setDiag({error:"browser cannot play HLS here",
          player:"error — no native HLS and no MediaSource support in this browser"});
          showPlayerAlert("Этот браузер не может играть HLS здесь. Переключи источник."); return; }
        const hls = new Hls({
          enableWorker: true, lowLatencyMode: false, startFragPrefetch: true,
          maxBufferLength: 20, maxMaxBufferLength: 40, backBufferLength: 30,
          capLevelToPlayerSize: true,
          manifestLoadingTimeOut: 8000, manifestLoadingMaxRetry: 2,
          levelLoadingTimeOut: 8000, levelLoadingMaxRetry: 2,
          fragLoadingTimeOut: 12000, fragLoadingMaxRetry: 3
        }); hlsPlayer = hls; hlsSrc = src;
        let recoveries = 0;
        hls.on(Hls.Events.MANIFEST_PARSED, () => { recoveries = 0; markPlayerLoaded("native:" + src);
          const tracks = (hls.audioTracks || []).map(t => ({lang:t.lang || "", label:t.name || "",
            original:!!t.default && !/descri/i.test(t.name || "")}));
          const idx = pickAudioTrack(tracks);
          if (idx >= 0 && hls.audioTrack !== idx) hls.audioTrack = idx;
        });
        hls.on(Hls.Events.ERROR, (evt, data) => {
          if (hlsPlayer !== hls || !data.fatal) return; // non-fatal: hls.js recovers on its own
          const kind = data.type === Hls.ErrorTypes.NETWORK_ERROR ? "network"
                     : data.type === Hls.ErrorTypes.MEDIA_ERROR ? "media" : "";
          if (kind && recoveries < 3) { recoveries++;
            setDiag({error:"HLS " + kind + " error — recovering (" + recoveries + "/3)"});
            if (kind === "network") hls.startLoad(); else hls.recoverMediaError();
          } else { destroyHls(); setDiag({error:"HLS error " + (data.details || data.type),
            player:"error — stream unreachable or unsupported here"});
            showPlayerAlert("HLS-стрим упал (" + (data.details || data.type) +
              "). Может быть офлайн, geo-blocked или защищён токеном. Повтори или переключи источник."); }
        });
        hls.loadSource(src); hls.attachMedia(el); // loadedmetadata -> seekPlay above
      });
    } else if (el.readyState >= 1) seekPlay();
    el.onended = () => { if (!me.host || !S) return;
      if (S.queue.length) applyAction({type:"queueNext"}, true);
      else applyAction({type:"ended", pos: el.duration || roomPos(Date.now())}, true); };
    el.onerror = () => { if (!el.dataset.src) return; // stale error from a detached/switched stream
      const code = el.error ? el.error.code : 0;
      setDiag({error:"media error " + code,
        player:"error — " + (fileWarning(v) || "stream unreachable")});
      if (code === 2 && nativeRecoveries < 1 && S && S.playing) { // network hiccup: reload once
        nativeRecoveries++;
        setTimeout(() => { if (S && S.video && sameVideo(S.video, v)) retryPlayer(true); }, 800);
      } else {
        showPlayerAlert(code === 3 ? "Этот браузер не может декодировать файл. Найди другой источник."
          : code === 4 ? "Формат/источник стрима здесь не поддерживается. Может быть офлайн, geo-blocked или защищён токеном."
          : "Стрим не загрузился. Повтори или переключи источник.");
      } };
    const stuck = () => el.dataset.src === src && (el.paused || el.readyState < 3);
    el.onwaiting = () => armStallWatch(v.sourceName || "Stream", stuck);
    el.onstalled = () => armStallWatch(v.sourceName || "Stream", stuck);
    el.onplaying = () => { clearTimeout(playerStallTimer); hidePlayerAlert(); };
    el.onplay = () => { playGestureNeeded = false; setDiag({player:"playing"});
      if (el.dataset.src === src) markPlayerLoaded("native:" + src); };
    el.onpause = () => setDiag({player:"paused"});
    return;
  }
  if (v.hosting === "dailymotion") { // verified 403 embeds: fail fast and honestly, no black box
    disarmPlayerWatchdog();
    showOnly("stageEmpty");
    $("stageEmpty").textContent = "Dailymotion блокирует воспроизведение на странице.";
    setDiag({route:"Dailymotion embed", frame:"blocked", error:"embed 403", player:"blocked"});
    showPlayerAlert("Dailymotion блокирует embed здесь. Используй «След. источник», «Найти источники» в «Ещё» или «Оригинал».", false);
    return;
  }
  const embedStart = Math.max(0, Math.floor(pos + (S.playing ? (["vk","ok","rutube"].includes(v.hosting) ? 4 : 2) : 0))); // embed load lag
  let src = embedUrl(v, {start:embedStart, parent:location.hostname, mirror:ytUsesMirror(v),
    mirrorHost:MIRRORS[mirrorIdx],
    autoplay: S.playing});
  if (!src) { disarmPlayerWatchdog(); showOnly("stageEmpty");
    $("stageEmpty").textContent = "Эту ссылку нельзя встроить напрямую.";
    setDiag({route:videoSourceName(v) || v.hosting, frame:"no embed", error:"none"});
    showPlayerAlert("У этой ссылки нет embed. Найди другой источник или открой оригинал в «Ещё».", false);
    return; }
  if (playerNonce) { // retry must bypass a stuck/cached frame document
    const hashAt = src.indexOf("#");
    const joiner = src.includes("?") ? "&" : "?";
    src = hashAt >= 0 ? src.slice(0, hashAt) + joiner + "_utube=" + playerNonce + src.slice(hashAt)
                      : src + joiner + "_utube=" + playerNonce;
  }
  showOnly("frame");
  const fr = $("frame");
  const label = ytUsesMirror(v)
    ? "YouTube mirror" : (videoSourceName(v) || v.hosting);
  armPlayerWatchdog("embed:" + src.replace(/_utube=\d+/, ""), label);
  const alreadyLoaded = fr.dataset.src === src && frameLoadedSrc === src;
  setDiag({route:ytUsesMirror(v)
      ? "mirror " + MIRRORS[mirrorIdx]  : (videoSourceName(v) || v.hosting) + " embed",
    frame: alreadyLoaded ? "loaded" : "loading", error:"unknown (embed)", player:"embed (state unknown)"});
  const embedKey = "embed:" + src.replace(/_utube=\d+/, "");
  if (alreadyLoaded) markPlayerLoaded(embedKey);
  fr.onload = () => { if (fr.dataset.src !== src) return;
    frameLoadedSrc = src; setDiag({frame:"loaded", error:"unknown (embed)"}); markPlayerLoaded(embedKey);
    lastEmbedTransport = ""; enforcePlayState();
    setTimeout(() => { if (fr.dataset.src === src) { lastEmbedTransport = ""; enforcePlayState(); } }, 2000); }; // API listener may register after onload: resend once
  if (fr.dataset.src !== src) { fr.dataset.src = src; fr.src = src;
    embedEst = {identity, startPos:embedStart, loadedAt:Date.now(), playing:S.playing};
    if (v.hosting === "vk") bindVkPlayer(fr, src);
  }
}
function bindVkPlayer(fr, src) {
  vkReady = false; vkBoundSrc = src;
  loadScriptFallback(["https://vk.com/js/api/videoplayer.js"],
    () => typeof VK !== "undefined" && !!VK.VideoPlayer, ok => {
      if (!ok || vkBoundSrc !== src) return;
      try {
        vkPlayer = VK.VideoPlayer(fr);
        vkPlayer.on("inited", () => { vkReady = true;
          setDiag({player:"VK API ready"});
          if (S && S.playing) try { vkPlayer.seek(roomPos(Date.now())); } catch {}
          enforcePlayState(); });
        vkPlayer.on("started", () => setDiag({player:"playing (VK API)"}));
        vkPlayer.on("resumed", () => setDiag({player:"playing (VK API)"}));
        vkPlayer.on("paused", () => setDiag({player:"paused (VK API)"}));
      } catch { vkPlayer = null; }
    });
}
function embedEstimatePos() {
  if (!embedEst) return null;
  return embedEst.playing
    ? embedEst.startPos + (Date.now() - embedEst.loadedAt) / 1000
    : embedEst.startPos;
}
function syncLocalPlayer() {
  if (!S || !S.video) return;
  const now = Date.now(), pos = roomPos(now);
  const pill = $("joinPill");
  if (S.playing && now < pillUntil) {
    const pt = "Комната на " + fmtTime(pos) + " — нажми play, если на паузе";
    if (pill.textContent !== pt) pill.textContent = pt;
    pill.classList.remove("hidden");
  } else pill.classList.add("hidden");
  const v = S.video, shouldPlay = S.playing;
  const ytActive = v.hosting === "youtube" && ytPlayer && ytReady && !ytUsesMirror(v);
  const nativeActive = (v.hosting === "file" || v.hosting === "wikimedia" ||
    (v.hosting === "youtube" && ytUsesMirror(v) && ytStreamFresh(v.id))) &&
    !hlsPending(v, $("nativeVideo")); // MSE attached or native: el.currentTime/paused are the stream's

  // Host is authority: host seeking/pausing in the player itself propagates.
  if (me.host && now - lastHostSyncAt > 1000) {
    lastHostSyncAt = now;
    let cur = null, state = null;
    try {
      if (ytActive) { cur = ytPlayer.getCurrentTime(); state = ytPlayer.getPlayerState(); }
      else if (nativeActive) { const el = $("nativeVideo");
        if (el.readyState >= 1) { cur = el.currentTime; state = el.paused ? 2 : 1; } }
    } catch {}
    if (cur !== null && state !== null && state !== 3) {
      const prevHostState = hostPrevPlayerState;
      if (!(S.playing && state === 2)) hostPrevPlayerState = state;
      else hostPrevPlayerState = prevHostState === 1 && now - lastStartAt >= 4000 ? state : prevHostState;
      if (S.playing && ytActive && now < ytForcePlayUntil && (state === 2 || state === -1 || state === 5)) {
        try { ytPlayer.unMute(); ytPlayer.playVideo(); } catch {} return;
      }
      if (S.playing && state === 2 && cur > 0) {
        if (nativeActive && playGestureNeeded) return; // autoplay was blocked, not a host pause
        if (now - lastStartAt < 4000 || prevHostState !== 1) {
          // just started (or never got going): push the local player, do not
          // pause the whole room because this device could not autoplay
          if (ytActive) { try { ytPlayer.playVideo(); } catch {} }
          else if (nativeActive) { const el = $("nativeVideo");
            el.play().catch(() => { el.muted = true; playGestureNeeded = true;
              el.play().catch(()=>{}); }); }
          return;
        }
        applyAction({type:"pause"}, true); return;
      }
      if (!S.playing && state === 1 && now - lastPauseAt < 3000) {
        // just paused via the Pause button; player state lags — hold the pause,
        // do not adopt the still-playing player back into room state
        try { if (ytActive) ytPlayer.pauseVideo(); else $("nativeVideo").pause(); } catch {}
        return;
      }
      const liveNative = nativeActive && !isFinite($("nativeVideo").duration);
      let liveYt = false;
      if (ytActive) { try { const dur = ytPlayer.getDuration() || 0;
        liveYt = dur > 0 && dur - cur < 180 && cur - pos > 180; } catch {} }
      if (!S.playing && state === 1) {
        S.playing = true;
        S.anchorPos = (liveNative || liveYt) ? pos : cur;
        S.anchorAt = now;
        renderAll(); broadcast(); return;
      }
      if (S.playing && !liveNative && !liveYt &&
          Math.abs(cur - pos) > 2.5 && Math.abs(cur - pos) < 3600) {
        S.anchorPos = cur; S.anchorAt = now; broadcast();
      } // a huge gap / live edge is not a seek: never adopt it as the room anchor
    }
    return; // host player is never yanked by drift correction
  }
  if (me.host) return;

  // A guest seeking inside the player itself: a jump the clock cannot explain.
  // Host only OFF -> that seek becomes the room seek. ON -> drift correction
  // below yanks the guest back, which is what makes the checkbox mean something.
  const guestSeekedTo = cur => {
    if (me.host || !S.video) return null;
    const prev = guestSample;
    guestSample = {cur, at:now, id:S.video.hosting + ":" + S.video.id};
    if (!prev || prev.id !== guestSample.id || S.hostOnly) return null;
    const expected = prev.cur + (shouldPlay ? (now - prev.at) / 1000 : 0);
    return Math.abs(cur - expected) > 4 && Math.abs(cur - pos) > 4 ? cur : null;
  };
  if (ytActive) {
    try {
      const cur = ytPlayer.getCurrentTime();
      const seekTo = ytPlayer.getPlayerState() === 1 ? guestSeekedTo(cur) : null;
      if (seekTo !== null) { sendAction({type:"seek", pos:seekTo}); return; }
      const dur = ytPlayer.getDuration() || 0;
      const liveYt = dur > 0 && dur - cur < 180 && cur - pos > 180;
      if (shouldPlay) {
        const drift = pos - cur;
        if (!liveYt && Math.abs(drift) > 1.5 && now - lastSeekAt > 4000 &&
            ytPlayer.getPlayerState() === 1) {
          lastSeekAt = now; ytPlayer.seekTo(pos, true);
          try { ytPlayer.setPlaybackRate(1); } catch {}
        } else if (!liveYt && Math.abs(drift) > 0.35 && ytPlayer.getPlayerState() === 1) {
          try { ytPlayer.setPlaybackRate(drift > 0 ? 1.08 : 0.92); } catch {}
        } else { try { if (ytPlayer.getPlaybackRate() !== 1) ytPlayer.setPlaybackRate(1); } catch {} }
        if (ytPrimed) { try { ytPlayer.seekTo(pos, true); ytPlayer.unMute(); } catch {} ytPrimed = false; }
        if (ytPlayer.getPlayerState() !== 1 && ytPlayer.getPlayerState() !== 3 && now - lastGuestPlayAt > 1000) {
          lastGuestPlayAt = now;
          try { if (Math.abs(drift) > 1.5) ytPlayer.seekTo(pos, true); ytPlayer.playVideo(); } catch {}
        }
      } else if (!ytPrimed && ytPlayer.getPlayerState() === 1) ytPlayer.pauseVideo();
    } catch {}
  }
  if (nativeActive) {
    const el = $("nativeVideo");
    if (el.readyState >= 1) {
      const seekTo = !el.paused && isFinite(el.duration) ? guestSeekedTo(el.currentTime) : null;
      if (seekTo !== null) { sendAction({type:"seek", pos:seekTo}); return; }
      if (shouldPlay) {
        const drift = pos - el.currentTime; // >0 guest behind host
        if (isFinite(el.duration) && Math.abs(drift) > 1.5 && now - lastSeekAt > 4000 &&
            el.readyState >= 3 && !el.seeking) {
          // hard seek only with buffer in hand: seeking a buffering DASH
          // guest every few seconds discards its buffer and it never catches up
          lastSeekAt = now; el.currentTime = pos; el.playbackRate = 1;
          if (el.paused) el.play().catch(()=>{});
        } else if (isFinite(el.duration) && Math.abs(drift) > 0.35) {
          el.playbackRate = Math.min(1.12, Math.max(0.9, 1 + drift * 0.04)); // soft catch-up, no rebuffer
        } else if (el.playbackRate !== 1) el.playbackRate = 1;
        if (el.paused) el.play().catch(()=>{});
      } else { if (!el.paused) el.pause(); if (el.playbackRate !== 1) el.playbackRate = 1; }
    }
  }
  if (v.hosting === "vk" && vkPlayer && vkReady && shouldPlay) {
    // Guest VK drift: enforcePlayState only runs on state renders, so a guest
    // who joined late stayed ~30s behind (observed 2026-12-28). Throttled seek.
    try { const cur = Number(vkPlayer.getCurrentTime());
      if (cur > 0 && Math.abs(cur - pos) > 3 && now - lastSeekAt > 4000) {
        lastSeekAt = now; vkPlayer.seek(pos); vkPlayer.play(); }
    } catch {}
  }
}
function fmtTime(s) {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s/3600), m = Math.floor(s%3600/60), x = s%60;
  return (h ? h + ":" + String(m).padStart(2,"0") : m) + ":" + String(x).padStart(2,"0");
}

/* ---------- render ---------- */
function note(t) { $("frameNote").textContent = t || (S && S.video ? hostingNote(S.video, S.playing) : ""); }
function lobbyMsg(t) { $("lobbyMsg").textContent = t; }
function localPlayerPaused() {
  if (!S || !S.video) return false;
  const v = S.video;
  if (v.hosting === "youtube" && !ytUsesMirror(v)) {
    if (!(ytPlayer && ytReady) || ytLoadedId !== v.id) return false;
    try { return [2,-1,5].includes(ytPlayer.getPlayerState()); } catch { return false; }
  }
  if (v.hosting === "file" || v.hosting === "wikimedia" ||
      (v.hosting === "youtube" && ytUsesMirror(v) && ytStreamFresh(v.id))) {
    const el = $("nativeVideo");
    return !el.classList.contains("hidden") && el.paused && el.readyState >= 1;
  }
  return false;
}
function resumeLocalPlayer() { syncLocalToRoom(); }
function syncLocalToRoom() { // this device -> room anchor + room play state, now
  if (!S || !S.video) return;
  const v = S.video, pos = roomPos(Date.now());
  playGestureNeeded = false;
  if (v.hosting === "youtube" && !ytUsesMirror(v) && ytPlayer && ytReady) {
    try { ytPlayer.seekTo(pos, true);
      if (S.playing) { ytPlayer.unMute(); ytPlayer.playVideo(); }
      else ytPlayer.pauseVideo();
    } catch {}
    return;
  }
  const el = $("nativeVideo");
  if (!el.classList.contains("hidden")) {
    if (isFinite(el.duration)) el.currentTime = pos;
    if (S.playing) { el.muted = false; el.play().catch(()=>{}); }
    else el.pause();
    return;
  }
  if (v.hosting === "vk" && vkPlayer && vkReady) {
    try { vkPlayer.seek(pos); if (S.playing) vkPlayer.play(); else vkPlayer.pause(); } catch {}
    return;
  }
  if (["rutube","vimeo","tiktok"].includes(v.hosting)) {
    embedApi(v.hosting, "seek", pos);
    embedApi(v.hosting, S.playing ? "play" : "pause");
    return;
  }
  const est = embedEstimatePos();
  if (est !== null && S.playing && Math.abs(est - pos) < 4) {
    note("Уже синхронно (оценка ±" + Math.round(Math.abs(est - pos)) + "с) — плеер не перезагружаю.");
    return;
  }
  appliedKey = ""; applyPlayer(true); // embed: reload at room position
}
function renderPlayButtons() {
  if (!S) return;
  const locked = S.hostOnly && !me.host;
  const localPaused = S.playing && localPlayerPaused();
  const showStart = !S.playing || localPaused;
  $("startBtn").classList.toggle("hidden", !showStart);
  $("pauseBtn").classList.toggle("hidden", showStart);
  const label = S.ended ? "↻ Ещё раз" : localPaused ? "▶ Играть" : S.anchorPos > 1 ? "▶ Продолжить" : "▶ Старт";
  $("startBtn").classList.toggle("pulse", localPaused);
  if (localPaused) note("Нажми «▶ Играть» — смотреть вместе с места комнаты.");
  else if ($("frameNote").textContent.startsWith("Нажми «▶ Играть»")) note("");
  if ($("startBtn").textContent !== label) $("startBtn").textContent = label;
  // Local resume is always allowed, even for a locked guest: it changes
  // only this device, not the room.
  $("startBtn").disabled = !S.video || (!S.playing && locked);
  $("pauseBtn").disabled = !S.video || locked;
}
function renderPeople() { const t = peopleCount + " чел.";
  if ($("people").textContent !== t) $("people").textContent = t; }
function renderSources() {
  const sig = S ? S.sources.map(s => s.hosting + ":" + s.id).join(",") + "|" + (S.video ? S.video.hosting + ":" + S.video.id : "") : "";
  if (sig === sigSources) return; sigSources = sig;
  const row = $("sourcesRow"); row.innerHTML = "";
  if (!S || S.sources.length < 2) return;
  S.sources.forEach((s, i) => {
    const b = document.createElement("button");
    b.className = "chip" + (sameVideo(s, S.video) ? " active" : "");
    const dup = S.sources.filter(x => x.hosting === s.hosting).length > 1;
    b.textContent = (videoSourceName(s) || s.hosting) + (dup ? " " + (i+1) : "");
    b.setAttribute("aria-pressed", sameVideo(s, S.video));
    b.onclick = () => sendAction({type:"switchSource", video:s});
    row.appendChild(b);
  });
}
function renderQueue() {
  const sig = S ? S.queue.map(v => v.hosting + ":" + v.id + ":" + (v.title || "")).join(",") : "";
  $("playNext").classList.toggle("hidden", !S || !S.queue.length);
  $("playNext").disabled = !!(S && S.hostOnly && !me.host);
  if (sig === sigQueue) return; sigQueue = sig;
  if (lastSearchResults) renderSearchResults(lastSearchResults, lastSearchMeta);
  const q = $("queue"); q.innerHTML = "";
  $("queueWrap").classList.toggle("hidden", !S || !S.queue.length);
  if (!S || !S.queue.length) return;
  S.queue.forEach((v, i) => {
    const d = document.createElement("div"); d.className = "qitem";
    d.innerHTML = `<span>${esc(v.title || videoSourceName(v))} <small>(${esc(videoSourceName(v)||v.hosting)})</small></span>`;
    const play = document.createElement("button"); play.textContent = "▶";
    play.setAttribute("aria-label", "В очереди: " + (v.title || videoSourceName(v)));
    play.onclick = () => { sendAction({type:"queueRemove", index:i});
      sendAction({type:"stage", video:v}); sendAction({type:"start"}); };
    const del = document.createElement("button"); del.textContent = "✕";
    del.setAttribute("aria-label", "Убрать из очереди: " + (v.title || videoSourceName(v)));
    del.onclick = () => sendAction({type:"queueRemove", index:i});
    const lockedQ = S.hostOnly && !me.host;
    play.disabled = !!lockedQ; del.disabled = !!lockedQ;
    d.append(play, del); q.appendChild(d);
  });
}
function renderChat() {
  const chat = S ? S.chat : [];
  const sig = chat.length + "|" + (chat.length ? (chat[chat.length-1].name||"") + ":" + chat[chat.length-1].text : "");
  if (sig === sigChat) return; sigChat = sig;
  const log = $("chatLog");
  log.innerHTML = chat.map(m => `<div><b>${esc(m.name || m.from || "guest")}</b> ${esc(m.text)}</div>`).join("");
  log.scrollTop = log.scrollHeight;
}
function renderAll() {
  if (!S) return;
  if (prevPlaying === true && !S.playing) { // pause transition seen (host or guest)
    lastPauseAt = Date.now(); ytForcePlayUntil = 0;
  }
  prevPlaying = !!S.playing;
  if ($("roomCode").textContent !== S.code) $("roomCode").textContent = S.code;
  if (document.activeElement !== $("hostOnly")) $("hostOnly").checked = !!S.hostOnly;
  $("hostOnly").disabled = !me.host;
  const locked = S.hostOnly && !me.host;
  document.body.classList.toggle("locked", !!locked);
  const tiktokNoSeek = S && S.video && S.video.hosting === "tiktok";
  ["seekBackBtn","seekFwdBtn"].forEach(id => { $(id).disabled = !!tiktokNoSeek;
    $(id).title = tiktokNoSeek ? "TikTok не даёт точной перемотки" : ""; });
  ["seekBackBtn","seekFwdBtn"].forEach(id =>
    $(id).disabled = !S.video || locked || isLiveVideo(S.video) || tiktokNoSeek);
  $("nextSourceBtn").disabled = !S.video || locked;
  $("volume").disabled = !S.video ||
    !["youtube","file","wikimedia"].includes(S.video.hosting);
  $("syncBtn").disabled = !S.video || tiktokNoSeek;
  $("syncBtn").title = tiktokNoSeek ? "TikTok не даёт точной синхронизации" : "";
  $("mirrorNextBtn").classList.toggle("hidden", !(S.video && ytUsesMirror(S.video)));
  renderPlayButtons();
  const st = $("playStatus");
  if (st) { const approx = S.video && !["youtube","file","wikimedia","vk","rutube","vimeo"].includes(S.video.hosting);
    st.textContent = !S.video ? "" : (S.ended ? "■ закончилось" :
      (S.video && S.video.hosting === "tiktok"
        ? (S.playing ? "▶ комната играет · TikTok: нажми Play в плеере, если стоит" : "❚❚ пауза")
        : S.playing ? "▶ играет" : "❚❚ пауза") + (approx ? " · синхронизация приблизительная" : "") + (S.video && S.video.hosting === "tiktok" ? " · ±10 и Sync отключены: TikTok не даёт точной позиции" : "") +
      (pendingAcks.size ? " · синхронизация…" : "")); }
  renderPeople(); renderQueue(); renderChat(); applyPlayer(false); updateHostChips();
  if (!locked && !me.host) document.querySelectorAll("button").forEach(b => b.disabled = false);
  if (locked) document.querySelectorAll("button").forEach(b => {
    if (!["syncBtn","leaveBtn","chatSend","copyRoomBtn","adblockBtn","mirrorNextBtn","searchBtn","findSources","freeFilms","copyDiag","hostingsToggle","libraryToggle","mainGo","roomCode","customSourceAdd","libraryAddUrl","roomGo"].includes(b.id)) b.disabled = true; });
  $("progressBar").setAttribute("aria-disabled", locked ? "true" : "false");
  $("progressBar").tabIndex = locked ? -1 : 0;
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
    const d = await fetchJson(`https://${MIRROR}/api/v1/search?q=${encodeURIComponent(q)}&type=video`, 6000);
    return d.filter(x => x.type === "video").map(x => ({
      hosting:"youtube", id:x.videoId, url:"https://www.youtube.com/watch?v=" + x.videoId,
      start:0, title:x.title, thumb:(x.videoThumbnails || []).find(t => t.quality === "medium")?.url || "",
      duration:x.lengthSeconds || 0, meta:"YouTube · " + fmtTime(x.lengthSeconds || 0)}));
  },
  async peertube(q) {
    const d = await fetchJson(`https://peertube.tv/api/v1/search/videos?search=${encodeURIComponent(q)}&count=10`, 6000);
    return (d.data || []).map(x => ({hosting:"peertube", id:x.url, page:x.url, url:x.url, start:0,
      title:x.name, duration:x.duration || 0, thumb:x.thumbnailPath ? "https://peertube.tv" + x.thumbnailPath : "",
      meta:"PeerTube · " + fmtTime(x.duration || 0)}));
  },
  async archive(q, opts) {
    opts = opts || {};
    const url = "https://archive.org/advancedsearch.php?q=" +
      encodeURIComponent(q + " AND mediatype:movies") +
      "&fl[]=identifier,title&rows=10&output=json";
    let d;
    try { d = await fetchJson(url, opts.timeout || 7000); }
    catch (e) {
      if (!opts.retry) throw e;
      if (opts.onRetry) opts.onRetry();
      d = await fetchJson(url, opts.timeout || 7000);
    }
    const toks = q.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(t => t.length > 2);
    return (d.response?.docs || []).filter(x => !toks.length ||
      toks.some(t => String(x.title || "").toLowerCase().includes(t.slice(0, Math.max(3, t.length - 2)))))
      .map(x => ({hosting:"archive", id:x.identifier,
      url:"https://archive.org/details/" + x.identifier, start:0, title:x.title || x.identifier,
      thumb:"https://archive.org/services/img/" + x.identifier, meta:"Internet Archive"}));
  },
  async vk(q) { // via own backend: VK needs an anonymous web token, kept server-side
    const d = await fetchJson("https://utube-room.vercel.app/api/search?site=vk&q=" +
      encodeURIComponent(q), 12000);
    return (d.results || []).map(x => ({...x,
      meta:"VK Video" + (x.duration ? " · " + fmtTime(x.duration) : "")}));
  },
  async ok(q) { // via own backend: OK search page is not CORS-readable
    const d = await fetchJson("https://utube-room.vercel.app/api/search?site=ok&q=" +
      encodeURIComponent(q), 12000);
    return (d.results || []).map(x => ({...x,
      meta:"OK.ru" + (x.duration ? " · " + fmtTime(x.duration) : "")}));
  },
  async wikimedia(q) {
    const d = await fetchJson("https://commons.wikimedia.org/w/api.php?action=query&list=search&srsearch=" +
      encodeURIComponent(q + " filetype:video") + "&srnamespace=6&srlimit=10&format=json&origin=*", 6000);
    return (d.query?.search || []).map(x => {
      const name = x.title.replace(/^File:/, "");
      return {hosting:"wikimedia", id:name, url:"https://commons.wikimedia.org/wiki/File:" + encodeURIComponent(name),
        start:0, title:name.replace(/_/g, " "), thumb:"", meta:"Wikimedia Commons"}; });
  },
  async odysee(q) {
    const d = await fetchJson("https://lighthouse.odysee.com/search?s=" +
      encodeURIComponent(q) + "&size=10&from=0&nsfw=false", 6000);
    return (Array.isArray(d) ? d : []).filter(x => x.name && !x.name.startsWith("@"))
      .map(x => ({hosting:"odysee", id:x.name + ":" + (x.claimId || "").slice(0, 1),
        url:"https://odysee.com/" + x.name + ":" + (x.claimId || "").slice(0, 1),
        start:0, title:x.name.replace(/-/g, " "), thumb:"", meta:"Odysee"}));
  }
};
let searchSeq = 0;
const searchCache = new Map(); // query+sites -> {at, results, failed}
let lastSearchResults = null, lastSearchMeta = "";
function renderSearchResults(results, metaText) {
  lastSearchResults = results; lastSearchMeta = metaText;
  $("searchMeta").textContent = metaText;
  const box = $("results"); box.innerHTML = "";
  results.forEach(r => {
    const d = document.createElement("div"); d.className = "result";
    d.innerHTML = `${r.thumb ? `<img loading="lazy" referrerpolicy="no-referrer" src="${esc(r.thumb)}" alt="" onerror="this.remove()">` : ""}
      <div class="rt"><b>${esc(r.title)}</b><span>${esc(r.meta)}${r.alsoOn ? " · также на " +
        [...new Set(r.alsoOn.filter(a => a.hosting !== r.hosting).map(a => HOST_NAME[a.hosting]))].join(", ") : ""}</span></div>`;
    const acts = document.createElement("div"); acts.className = "acts";
    const play = document.createElement("button"); play.textContent = "▶"; play.className = "primary";
    play.setAttribute("aria-label", "Играть: " + r.title);
    play.onclick = () => { stageWithSources(r, true);
      $("playerBox").scrollIntoView({behavior:"smooth", block:"start"}); };
    const src = document.createElement("button"); src.textContent = "+Источник";
    src.setAttribute("aria-label", "Добавить альтернативным источником: " + r.title);
    src.onclick = () => { sendAction({type:"addSource", video:r});
      (r.alsoOn || []).forEach(a => sendAction({type:"addSource", video:a})); };
    const que = document.createElement("button");
    que.setAttribute("aria-label", "Добавить в очередь: " + r.title);
    const inQ = S && S.queue.some(v => sameVideo(v, r));
    const lockedQ = S && S.hostOnly && !me.host;
    que.textContent = inQ ? "✓ В очереди" : "+Очередь"; que.disabled = !!inQ || !!lockedQ;
    play.disabled = !!lockedQ; src.disabled = !!lockedQ;
    que.onclick = () => { sendAction({type:"queueAdd", video:r});
      que.textContent = "✓ В очереди"; que.disabled = true; };
    acts.append(play, src, que); d.appendChild(acts); box.appendChild(d);
  });
}
function groupSearchResults(all, query) {
  return rankSearchResults(all, query || "");
}
async function runSearch(query) {
  const seq = ++searchSeq, t0 = performance.now();
  const everywhere = $("everywhere").checked;
  const sites = everywhere ? Object.keys(SEARCHERS) : [$("oneSite").value];
  const cacheKey = sites.join(",") + "|" + query.trim().toLowerCase();
  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 300000) {
    renderSearchResults(cached.results,
      `${cached.results.length} результатов · из кэша` +
      (cached.failed.length ? ` · нет ответа от: ${cached.failed.join(", ")}` : ""));
    return;
  }
  $("results").innerHTML = "";
  $("searchMeta").textContent = "Ищем: " + sites.join(", ") + "…";
  let all = [], failed = [], pending = sites.length;
  const render = () => {
    if (seq !== searchSeq) return;
    if (pending > 0 && resultsPressed) { setTimeout(render, 350); return; }
    const results = groupSearchResults(all, query);
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    const waiting = sites.filter(x => !failed.includes(x) &&
      !all.some(r => r.hosting === x) && pending > 0);
    renderSearchResults(results, pending > 0
      ? `${results.length} найдено · ищем${waiting.length ? " " + waiting.join(", ") : ""}… ${secs}с`
      : results.length
        ? `${results.length} результатов · показаны 10 ближайших · ${secs}с` +
          (failed.length ? ` · нет ответа от: ${failed.join(", ")}` : "")
        : `Ничего не найдено (${secs}с)` + (failed.length ? ` · нет ответа от: ${failed.join(", ")}` : "") +
          " — попробуй другие слова или «Бесплатные фильмы».");
    if (pending === 0 && !failed.length && results.length) {
      if (searchCache.size > 100) searchCache.delete(searchCache.keys().next().value);
      searchCache.set(cacheKey, {at:Date.now(), results, failed:[]});
    }
  };
  // Progressive: fast sources render immediately; a slow Archive cannot
  // block YouTube/PeerTube results that already arrived.
  sites.forEach(site => {
    const opts = site === "archive"
      ? {timeout: everywhere ? 7000 : 10000, retry: !everywhere}
      : undefined;
    SEARCHERS[site](query, opts)
      .then(rows => { rows.forEach((r, i) => { r._order = i; }); all.push(...rows); })
      .catch(() => { failed.push(site); })
      .finally(() => { pending--; render(); });
  });
}
const archiveResolveCache = new Map();
async function resolveArchiveVideo(v) {
  if (!v || v.hosting !== "archive") return v;
  const cached = archiveResolveCache.get(v.id);
  if (cached && (cached.ok || Date.now() - cached.at < 60000)) return cached.out;
  let out = v, ok = false;
  try {
    const d = await fetchJson("https://archive.org/metadata/" + encodeURIComponent(v.id), 6000);
    let files = (d.files || []).filter(f =>
      /\.(mp4|m4v|webm|mov)$/i.test(f.name || "") &&
      !/_thumb|_spectrogram|trailer|teaser|sample|preview/i.test(f.name));
    const mp4s = files.filter(f => /\.(mp4|m4v)$/i.test(f.name));
    if (mp4s.length) files = mp4s; // WebM/MOV decode poorly on iPhone; only a last resort
    if (files.length) {
      const score = f => {
        const size = parseInt(f.size || "0", 10) || 0;
        const fmt = String(f.format || "").toLowerCase();
        let x = Math.abs(Math.log((size || 1) / 150000000)); // target ~150 MB: starts fast, still watchable
        if (/h\.?264|mpeg4/.test(fmt)) x -= 0.7;
        if (/\.mp4$/i.test(f.name)) x -= 0.4;
        if (size > 1500000000) x += 2;
        const part = String(f.name).match(/(?:part|episode|ep|disc|cd)[ _.-]?(\d+)/i);
        if (part && +part[1] > 1) x += 3; // do not start a multi-part item in the middle
        return x;
      };
      files.sort((a, b) => score(a) - score(b));
      const f = files[0];
      const url = "https://archive.org/download/" + encodeURIComponent(v.id) + "/" +
        f.name.split("/").map(encodeURIComponent).join("/");
      out = {...v, hosting:"file", kind:"file", id:url,
             url:"https://archive.org/details/" + v.id,
             title:(d.metadata && d.metadata.title) || v.title,
             sourceName:"Archive file"};
      ok = true;
    }
  } catch { /* embed fallback stays */ }
  if (archiveResolveCache.size > 100) archiveResolveCache.delete(archiveResolveCache.keys().next().value);
  archiveResolveCache.set(v.id, {at:Date.now(), out, ok});
  return out;
}
function stageWithSources(v, autoplay, sources) {
  if (S && S.hostOnly && !me.host) { note("Режим только хоста — видео выбирает только хост."); return; }
  stageSeq++; // any new staging invalidates older async work
  sources = sources || [v, ...(v.alsoOn || [])];
  const playable = v.hosting !== "dailymotion" &&
    (v.hosting === "youtube" || v.hosting === "file" || v.hosting === "wikimedia" ||
     !!embedUrl(v, {parent:location.hostname}));
  if (autoplay && playable) { primeYouTube(v); // synchronous, inside the click gesture
    if (!roomReady) pendingStart = {video:v, sources}; }
  sendAction({type:"stage", video:v, sources});
  if (autoplay && playable) sendAction({type:"start"});
  else if (autoplay) note("Поставлено на паузе — этот хостинг блокирует воспроизведение на странице. Используй «Найти источники» / «Хостинги» для другой копии.");
}

/* ---------- input handling ---------- */
function ownUtubeRoomCode(raw) {
  // Returns "" for not-Utube, null for Utube without a room, else the code.
  // Staging Utube inside Utube would recurse rooms infinitely.
  try {
    const u = new URL(raw);
    const own = u.hostname === location.hostname ||
      u.hostname === "utube-rho.vercel.app" ||
      /^utube-[a-z0-9-]+\.vercel\.app$/.test(u.hostname);
    if (!own || !/^\/(index\.html)?$/.test(u.pathname)) return "";
    const code = u.hash.replace("#", "").trim().toUpperCase();
    return /^[A-Z0-9]{4,8}$/.test(code) ? code : null;
  } catch { return ""; }
}
const isOwnUtubeVideo = v => !!v && [v.url, v.id, v.page].some(x =>
  typeof x === "string" && ownUtubeRoomCode(x) !== "");
function handleInput(text) {
  text = (text || "").trim();
  if (!text) return;
  if (/\.m3u(\?|$)/i.test(text) && extractUrl(text)) {
    if (window.__openLibrary) window.__openLibrary();
    $("libraryUrl").value = extractUrl(text); addLibraryFromUrl(text); return;
  }
  const ownCode = ownUtubeRoomCode(extractUrl(text) || text);
  if (ownCode !== "") {
    if (!ownCode) { note("Это сам Utube — вставь ссылку на видео или ссылку комнаты, чтобы войти в неё."); return; }
    if (S && S.code === ownCode) { note("Ты уже в комнате " + ownCode + "."); return; }
    note("Входим в комнату " + ownCode + "…");
    joinRoom(ownCode);
    return;
  }
  const v = parseLink(text);
  const looksLink = /https?:\/\/|\.[a-z]{2,}\//i.test(text);
  if (v && looksLink) {
    if (!v.title) v.title = HOST_NAME[v.hosting] + " video";
    stageWithSources(v, true);
    resolveTitle(v);
  } else runSearch(text);
}
async function resolveTitle(v, attempt) {
  attempt = attempt || 0;
  const generic = () => !S || !S.video || !sameVideo(S.video, v) ||
    !S.video.title || / video$/.test(S.video.title);
  try {
    if (v.hosting === "youtube" && v.id) {
      const watch = "https://www.youtube.com/watch?v=" + v.id;
      const sources = [
        "https://www.youtube.com/oembed?url=" + encodeURIComponent(watch) + "&format=json",
        `https://${MIRROR}/api/v1/videos/${v.id}?fields=title`,
        "https://noembed.com/embed?url=" + encodeURIComponent(watch)
      ];
      let d = null; // sequential failover: id goes to one source, not three
      for (const u of sources) {
        d = await fetchJson(u, 4000).catch(() => null);
        if (d && d.title) break;
      }
      if (d && d.title) { sendAction({type:"title", video:v, title:d.title}); return; }
    } else if (v.hosting === "vimeo") {
      const d = await fetchJson("https://vimeo.com/api/oembed.json?url=" + encodeURIComponent(v.url), 4000);
      if (d.title) { sendAction({type:"title", video:v, title:d.title}); return; }
    }
  } catch { /* title stays generic, playback unaffected */ }
  // guest staging reaches the host async; a title sent too early is dropped — retry
  if (attempt < 2) setTimeout(() => { if (generic()) resolveTitle(v, attempt + 1); }, 1500);
}
async function copyText(t, btn) {
  try { await navigator.clipboard.writeText(t); }
  catch {
    const ta = document.createElement("textarea");
    ta.value = t; document.body.appendChild(ta); ta.select();
    document.execCommand("copy"); ta.remove();
  }
  if (btn) { const old = btn.textContent; btn.textContent = "✓ Скопировано"; setTimeout(() => btn.textContent = old, 1200); }
}
function showRejoin() {
  let last = null;
  try { last = localStorage.getItem("utube-last-room"); } catch {}
  $("rejoinBtn").classList.toggle("hidden", !last);
  if (last) $("rejoinBtn").textContent = "Вернуться " + last;
}


/* ---------- hostings panel: collapsible, live check, switch source ---------- */
const HOST_WARN = Object.fromEntries(HOSTINGS.filter(h => h[2]).map(h => [h[0], h[2]]));
const hostCheck = {}; // id -> {state:"checking|ok|bad|limit|na", text}
const HOST_PROBE_DOMAIN = {
  vimeo:"player.vimeo.com", dailymotion:"www.dailymotion.com", twitch:"player.twitch.tv",
  tiktok:"www.tiktok.com", rutube:"rutube.ru", vk:"vkvideo.ru", ok:"ok.ru", odysee:"odysee.com",
  rumble:"rumble.com", bitchute:"www.bitchute.com", streamable:"streamable.com",
  ted:"embed.ted.com", niconico:"embed.nicovideo.jp", bilibili:"player.bilibili.com",
  youku:"player.youku.com", facebook:"www.facebook.com", instagram:"www.instagram.com",
  x:"platform.twitter.com", kick:"player.kick.com"
};
const HOST_SEARCH_URL = {
  youtube:q=>`https://www.youtube.com/results?search_query=${q}`,
  vimeo:q=>`https://vimeo.com/search?q=${q}`,
  dailymotion:q=>`https://www.dailymotion.com/search/${q}`,
  twitch:q=>`https://www.twitch.tv/search?term=${q}`,
  tiktok:q=>`https://www.tiktok.com/search?q=${q}`,
  rutube:q=>`https://rutube.ru/search/?query=${q}`,
  vk:q=>`https://vkvideo.ru/search?q=${q}`,
  ok:q=>`https://ok.ru/search?st.query=${q}`,
  peertube:q=>`https://peertube.tv/search?search=${q}`,
  odysee:q=>`https://odysee.com/$/search?q=${q}`,
  rumble:q=>`https://rumble.com/search/all?q=${q}`,
  bitchute:q=>`https://www.bitchute.com/search/?query=${q}`,
  archive:q=>`https://archive.org/search?query=${q}`,
  ted:q=>`https://www.ted.com/search?q=${q}`,
  niconico:q=>`https://www.nicovideo.jp/search/${q}`,
  bilibili:q=>`https://search.bilibili.com/all?keyword=${q}`,
  youku:q=>`https://so.youku.com/search_video/q_${q}`,
  facebook:q=>`https://www.facebook.com/search/videos?q=${q}`,
  instagram:q=>`https://www.instagram.com/explore/search/keyword/?q=${q}`,
  x:q=>`https://x.com/search?q=${q}`,
  kick:q=>`https://kick.com/search?query=${q}`,
  wikimedia:q=>`https://commons.wikimedia.org/w/index.php?search=${q}`
};
function hostingMsg(html) { $("hostingMsg").innerHTML = html || ""; }

/* Custom HLS sources: user-added hostings (name + playlist/catalog URL),
   saved on this device, shown as chips beside the built-in 24. */
let customSources = [];
function loadCustomSources() {
  try { customSources = sanitizeCustomSources(
    JSON.parse(localStorage.getItem("utube-custom-sources") || "[]")); } catch { customSources = []; }
}
function saveCustomSources() {
  try { localStorage.setItem("utube-custom-sources", JSON.stringify(customSources)); } catch {}
}
const customSourceById = id => customSources.find(s => s.id === id) || null;
function hostingDisplayName(id) {
  const c = customSourceById(id);
  return c ? c.name : (HOST_NAME[id] || id);
}
function updateHostingsCount() {
  $("hostingsToggle").firstChild.textContent =
    `ХОСТИНГИ (${document.querySelectorAll("#hostings .host").length}) `;
}
function updateHostChips() {
  document.querySelectorAll("#hostings .host").forEach(b => {
    const id = b.dataset.hosting;
    const cur = !!(S && S.video && (S.video.sourceId === id ||
      (!S.video.sourceId && S.video.hosting === id)));
    b.classList.toggle("current", cur);
    b.setAttribute("aria-pressed", cur);
    const st = hostCheck[id], dot = b.querySelector(".dot"), stat = b.querySelector(".hstat");
    dot.className = "dot" + (st && st.state === "bad" ? " bad"
      : st && st.state === "checking" ? " checking"
      : HOST_WARN[id] ? " amber" : "");
    stat.textContent = st ? st.text : (HOST_WARN[id] || "");
    b.setAttribute("aria-label", hostingDisplayName(id) + (cur ? ", текущий источник" : "") +
      ". Нажми, чтобы проверить" + (S && S.video ? " и переключить источник на него" : ""));
  });
}
const GEO = {youtube:"global",vimeo:"global",dailymotion:"global",twitch:"global",
  tiktok:"global",rutube:"RU",vk:"RU",ok:"RU",peertube:"global",odysee:"global",
  rumble:"global",bitchute:"global",streamable:"global",archive:"global",ted:"global",
  niconico:"JP",bilibili:"CN",youku:"CN",facebook:"global",instagram:"global",x:"global",
  kick:"global",wikimedia:"global",file:"global"};
let ipCountry = localStorage.getItem("utubs-country") || "";
fetch("https://utube-room.vercel.app/api/room?code=ZZGEO&wait=0")
  .then(r => r.json()).then(d => { if (d.country) { ipCountry = d.country; localStorage.setItem("utubs-country", d.country);
      if (d.ip) { localStorage.setItem("utubs-ip", d.ip);
        document.cookie = "utubs_ip=" + encodeURIComponent(d.ip) + ";max-age=31536000;path=/;SameSite=Lax"; } renderHostChips(); } })
  .catch(() => {});
const visitorGeo = () => {
  if (ipCountry) return ipCountry;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  if (/Moscow|Kaliningrad|Samara|Yekaterinburg|Novosibirsk|Vladivostok/.test(tz)) return "RU";
  if (/Helsinki/.test(tz)) return "FI";
  if (/Tokyo/.test(tz)) return "JP";
  if (/Shanghai|Hong_Kong/.test(tz)) return "CN";
  return "EU/global";
};
function renderHostChips() {
  const box = $("hostings"); box.innerHTML = "";
  const chip = (id, name, custom) => {
    const b = document.createElement("button");
    b.type = "button"; b.className = "host" + (custom ? " custom" : "");
    b.dataset.hosting = id; b.setAttribute("role", "listitem");
    b.innerHTML = `<i class="dot"></i>${esc(name)} <span class="hstat"></span>`;

    b.onclick = () => custom ? pressCustomSource(custom) : pressHosting(id);
    return b;
  };
  HOSTINGS.filter(([id]) => { const g = GEO[id];
      return !g || g === "global" || g === visitorGeo() || ["vk","ok","rutube"].includes(id); })
    .forEach(([id, name]) => box.appendChild(chip(id, name, null)));
  customSources.forEach(src => {
    const wrap = document.createElement("span"); wrap.className = "hostwrap";
    wrap.appendChild(chip(src.id, src.name, src));
    const rm = document.createElement("button");
    rm.type = "button"; rm.className = "hostremove"; rm.textContent = "✕";
    rm.title = "Remove source " + src.name;
    rm.setAttribute("aria-label", "Remove custom source " + src.name);
    rm.onclick = () => removeCustomSource(src);
    wrap.appendChild(rm); box.appendChild(wrap);
  });
  updateHostingsCount(); updateHostChips();
}
const PRESET_SOURCES = [
  ["Рус ТВ", "https://iptv-org.github.io/iptv/languages/rus.m3u"],
  ["Фильмы", "https://iptv-org.github.io/iptv/categories/movies.m3u"],
  ["Детское", "https://iptv-org.github.io/iptv/categories/kids.m3u"],
  ["Музыка", "https://iptv-org.github.io/iptv/categories/music.m3u"],
];
function addCustomSource(name, url) {
  const src = normalizeCustomSource(name, url);
  if (!src) return null;
  const existing = customSources.find(s => s.url === src.url);
  if (existing) return existing;
  customSources.push(src); saveCustomSources(); renderHostChips(); renderPresetSources();
  return src;
}
function renderPresetSources() {
  const box = $("presetSources"); if (!box) return;
  box.innerHTML = "";
  PRESET_SOURCES.forEach(([name, url]) => {
    const added = customSources.some(s => s.url === url);
    const b = document.createElement("button");
    b.type = "button"; b.className = "chip" + (added ? " active" : "");
    b.textContent = (added ? "✓ " : "+ ") + name;
    b.title = url;
    b.onclick = () => { const src = addCustomSource(name, url); if (src) pressCustomSource(src); };
    box.appendChild(b);
  });
  const all = document.createElement("button");
  all.type = "button"; all.className = "chip"; all.textContent = "+ Все";
  all.onclick = () => {
    PRESET_SOURCES.forEach(([name, url]) => addCustomSource(name, url));
    hostingMsg("Готовые источники добавлены — нажми чип выше, чтобы загрузить каталог.");
  };
  box.appendChild(all);
}
function addCustomSourceFromForm() {
  const src = normalizeCustomSource($("customSourceName").value, $("customSourceUrl").value);
  if (!src) {
    hostingMsg("Для источника нужны имя и корректный http(s) URL плейлиста/каталога.");
    ($("customSourceName").value.trim() ? $("customSourceUrl") : $("customSourceName")).focus();
    return;
  }
  const existed = customSources.some(s => s.url === src.url);
  const added = addCustomSource(src.name, src.url);
  if (existed) {
    hostingMsg(`${esc(added.name)} уже есть среди источников — нажми его чип, чтобы загрузить и проверить.`);
    return;
  }
  $("customSourceName").value = ""; $("customSourceUrl").value = "";
  hostingMsg(`Источник добавлен: ${esc(src.name)}. Нажми его чип — загрузит каталог и проверит вживую` +
    (S && S.video ? ", и переключит это видео на уверенное совпадение по названию." : " и откроет его библиотеку."));
}
function removeCustomSource(src) {
  customSources = customSources.filter(s => s.id !== src.id);
  delete hostCheck[src.id];
  saveCustomSources(); renderHostChips(); renderPresetSources();
  hostingMsg(`Источник удалён: ${esc(src.name)}. Уже играющее из него видео продолжит играть.`);
}
/* Load a custom catalog: reuse the Library playlist/site parsing.
   Returns entries; throws on fetch/parse failure (caller shows CORS honesty). */
async function youtubeEntriesFromUrl(url) {
  const v = parseLink(url);
  if (!v || v.hosting !== "youtube") return null;
  if (v.playlist) {
    for (const host of [MIRROR, "invidious.nerdvpn.de", "yewtu.be"]) {
      try {
        const d = await fetchJson(`https://${host}/api/v1/playlists/${encodeURIComponent(v.playlist)}`, 7000);
        const entries = (d.videos || []).filter(x => x.videoId).map(x => ({
          title: x.title || x.videoId, url: "https://www.youtube.com/watch?v=" + x.videoId,
          logo:"", group:"YouTube", duration:x.lengthSeconds || null}));
        if (entries.length) return {entries, name:d.title || "YouTube playlist", playlist:true};
      } catch { /* next mirror API */ }
    }
  }
  if (v.id) return {entries:[{title:"YouTube " + v.id,
    url:"https://www.youtube.com/watch?v=" + v.id, logo:"", group:"YouTube", duration:null}],
    name:"YouTube", playlist:!!v.playlist, single:v};
  throw new Error("youtube playlist unreachable");
}
async function loadCustomCatalog(src) {
  const yt = await youtubeEntriesFromUrl(src.url).catch(() => null);
  if (yt) return yt.entries;
  const text = await fetchText(src.url);
  if (/^\s*#EXTM3U/i.test(text) || /\.m3u8?(\?|$)/i.test(src.url)) {
    const parsed = parsePlaylist(text, src.url);
    if (parsed.type === "library" && parsed.entries.length) return parsed.entries;
    if (parsed.type === "master" || parsed.type === "media")
      return [{title: src.name, url: src.url, logo:"", group:"HLS", duration:null}];
    const links = extractStreamLinks(text, src.url);
    if (links.length) return links;
    throw new Error("empty playlist");
  }
  const links = extractStreamLinks(text, src.url);
  const pl = links.find(e => /\.m3u(\?|$)/i.test(e.url));
  if (pl) {
    try {
      const parsed = parsePlaylist(await fetchText(pl.url), pl.url);
      if (parsed.type === "library" && parsed.entries.length) return parsed.entries;
    } catch { /* fall through to extracted stream links */ }
  }
  const streams = links.filter(e => !/\.m3u(\?|$)/i.test(e.url));
  if (streams.length) return streams;
  throw new Error("no stream links");
}
function showCustomLibrary(src, entries, filter, msg) {
  setLibrary(entries, src.name, msg, {sourceId: src.id, sourceName: src.name});
  if (window.__openLibrary) window.__openLibrary();
  $("librarySearch").value = filter || "";
  renderLibrary();
  $("libraryToggle").scrollIntoView({block:"start", behavior:"smooth"});
}
async function pressCustomSource(src) {
  if (hostCheck[src.id] && hostCheck[src.id].state === "checking") return;
  const name = src.name;
  hostCheck[src.id] = {state:"checking", text:"проверка…"}; updateHostChips();
  hostingMsg(`Загружаем каталог ${esc(name)}…`);
  const t0 = performance.now();
  let entries;
  try {
    entries = await loadCustomCatalog(src);
  } catch {
    hostCheck[src.id] = {state:"bad", text:"недоступно · CORS?"}; updateHostChips();
    hostingMsg(`Не удалось прочитать ${esc(name)} (${esc(src.url)}). Браузеру не разрешили прочитать это ` +
      `(CORS, вход или страница собирает ссылки скриптами), либо там нет ссылок на плейлист/стримы. ` +
      `Источник остаётся сохранённым — исправь URL или вставь текст/файл плейлиста в // БИБЛИОТЕКА; это работает всегда.`);
    return;
  }
  const ms = Math.round(performance.now() - t0);
  hostCheck[src.id] = {state:"ok", text:`работает ${ms}мс · ${entries.length} видео`};
  updateHostChips();
  if (!S || !S.video) {
    showCustomLibrary(src, entries, "",
      `${name} загружено: ${entries.length} видео · работает ${ms}мс. Включи одно или всё в очередь.`);
    hostingMsg(`${esc(name)} работает ${ms}мс · ${entries.length} видео — его библиотека открыта выше.`);
    return;
  }
  if (S.video.sourceId === src.id) {
    hostingMsg(`${esc(name)} — текущий источник · работает ${ms}мс · ${entries.length} видео.`);
    return;
  }
  if (S.hostOnly && !me.host) {
    hostingMsg(`Режим только хоста: переключить источник на ${esc(name)} может только хост. Работает ${ms}мс · ${entries.length} видео.`);
    return;
  }
  const existing = S.sources.find(s => s.sourceId === src.id);
  if (existing) {
    const pos = fmtTime(roomPos(Date.now()));
    sendAction({type:"switchSource", video:existing});
    hostingMsg(`Источник переключён на ${esc(name)} на ${pos} · работает ${ms}мс.`);
    note(`Источник: ${name} на ${pos}.`);
    return;
  }
  const title = searchableTitle(S.video);
  if (!title) {
    showCustomLibrary(src, entries, "",
      `${name}: ${entries.length} videos. No usable title on the staged video to match by — pick one.`);
    hostingMsg(`Нет пригодного названия для поиска в ${esc(name)} — его библиотека открыта выше, выбери то же видео там.`);
    return;
  }
  const {entry, confident} = bestTitleMatch(title, entries);
  if (confident && entry) {
    const video = customEntryVideo(src, entry);
    if (video) {
      const pos = fmtTime(roomPos(Date.now()));
      sendAction({type:"switchSource", video});
      hostingMsg(`Переключено на ${esc(name)} на ${pos}: “${esc(entry.title)}” — совпадение по названию, проверь, что это то же видео. · работает ${ms}мс`);
      note(`Источник: ${name} (совпадение по названию) на ${pos}.`);
      return;
    }
  }
  const filter = coreTitle(title) || title;
  showCustomLibrary(src, entries, filter,
    `${name}: no confident match for “${title}”. Showing its entries filtered by “${filter}” — clear the search to see all ${entries.length}.`);
  hostingMsg(`Нет уверенного совпадения в ${esc(name)} для “${esc(title)}” · работает ${ms}мс · ${entries.length} видео. ` +
    `Its entries are open in // LIBRARY, filtered by “${esc(filter)}” — Play the right one there.`);
}
async function checkHosting(id) {
  if (id === "file") {
    hostCheck[id] = {state:"na", text:"вставь прямую ссылку"};
    updateHostChips(); return hostCheck[id];
  }
  hostCheck[id] = {state:"checking", text:"проверка…"}; updateHostChips();
  const t0 = performance.now();
  const api = {
    youtube: () => fetchJson(`https://${MIRROR}/api/v1/search?q=utube&type=video`, 6000),
    peertube: () => fetchJson("https://peertube.tv/api/v1/search/videos?search=utube&count=1", 6000),
    archive: ms => fetchJson("https://archive.org/advancedsearch.php?q=utube&fl[]=identifier&rows=1&output=json", ms || 8000),
    wikimedia: () => fetchJson("https://commons.wikimedia.org/w/api.php?action=query&list=search&srsearch=utube%20filetype%3Avideo&srnamespace=6&srlimit=1&format=json&origin=*", 6000)
  }[id];
  try {
    if (api) await api();
    else {
      const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 3500);
      try { await fetch(`https://${HOST_PROBE_DOMAIN[id]}/favicon.ico`,
        {mode:"no-cors", cache:"no-store", signal:ctl.signal}); }
      finally { clearTimeout(t); }
    }
    const ms = Math.round(performance.now() - t0);
    hostCheck[id] = HOST_WARN[id]
      ? {state:"limit", text:`доступен ${ms}мс · ${HOST_WARN[id]}`}
      : {state:"ok", text:(api ? "работает " : "доступен ") + ms + "мс"};
  } catch {
    hostCheck[id] = {state:"bad", text:"недоступен"};
  }
  updateHostChips(); return hostCheck[id];
}
function searchableTitle(v) {
  if (!v) return "";
  const t = String(v.title || "").trim();
  if (t && !/ video$/i.test(t) && !/^Test\b/i.test(t)) return t;
  // derive from filename / URL slug: big_buck_bunny_720p_surround.mp4 -> "Big Buck Bunny"
  const raw = String(v.url || v.id || "");
  let path = raw;
  try { path = decodeURIComponent(new URL(raw).pathname); } catch {}
  const junk = new Set(["mp4","webm","mkv","mov","m3u8","mpd","surround","stereo","mono","hd","sd","uhd","fhd","full","video","movie","film","download","content","watch","embed","player","index","master","playlist","stream","hls","dash","test","sample","demo"]);
  const segments = path.split("/").filter(Boolean).reverse();
  for (const seg of segments) {
    const words = seg.replace(/\.[a-z0-9]{2,5}$/i, "")
      .replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(/[^A-Za-z]+/).filter(Boolean)
      .filter(w => !junk.has(w.toLowerCase()) && !/^\d+p$/i.test(w) && !/^\d+k$/i.test(w));
    const meaningful = words.filter(w => w.length >= 3);
    if (meaningful.length >= 2 || (meaningful.length === 1 && meaningful[0].length >= 5))
      return meaningful.map(w => w[0].toUpperCase() + w.slice(1)).join(" ");
  }
  return "";
}
async function pressHosting(id) {
  const name = HOST_NAME[id];
  let checkP = null;
  const checkOnce = () => checkP || (checkP = checkHosting(id));
  const searchLink = title => HOST_SEARCH_URL[id]
    ? ` <a href="${esc(HOST_SEARCH_URL[id](encodeURIComponent(title)))}" target="_blank" rel="noopener">Искать в ${esc(name)} ↗</a>` : "";
  if (!S || !S.video) {
    // no staged video: aim the search/input at this hosting
    if (SEARCHERS[id]) {
      $("everywhere").checked = false;
      const sel = $("oneSite"); sel.value = id; sel.disabled = false;
      $("searchOptions").open = true;
      hostingMsg(`${esc(name)} выбран для поиска по одному сайту. Введи слова и нажми «Открыть».`);
    } else if (id === "file") {
      hostingMsg("Прямой файл / HLS: вставь ссылку .mp4 или .m3u8 выше.");
    } else {
      hostingMsg(`У ${esc(name)} здесь нет поиска на странице — вставь ссылку ${esc(name)} выше, и она заиграет в комнате.${HOST_WARN[id] ? ` Известное ограничение: ${esc(HOST_WARN[id])}.` : ""}${searchLink("")}`);
    }
    const input = S ? $("roomInput") : $("mainInput");
    input.focus(); input.scrollIntoView({block:"center", behavior:"smooth"});
    await checkOnce(); return;
  }
  if (S.video.hosting === id) {
    hostingMsg(`${esc(name)} уже текущий источник — проверяем вживую…`);
    const r = await checkOnce();
    hostingMsg(`${esc(name)} is the current source · ${esc(r.text)}.`);
    return;
  }
  if (S.hostOnly && !me.host) {
    hostingMsg(`Режим только хоста: переключить источник на ${esc(name)} может только хост. Всё равно проверяем…`);
    await checkOnce(); return;
  }
  const existing = S.sources.find(s => s.hosting === id);
  if (existing) {
    const pos = fmtTime(roomPos(Date.now()));
    sendAction({type:"switchSource", video:existing});
    hostingMsg(`Источник переключён на ${esc(name)} на ${pos}.`);
    note(`Источник: ${name} на ${pos}.`);
    await checkOnce(); return;
  }
  const title = searchableTitle(S.video);
  const generic = !title;
  if (SEARCHERS[id] && !generic) {
    const query = coreTitle(title) || title;
    hostingMsg(`Ищем в ${esc(name)}: “${esc(query)}”…`);
    hostCheck[id] = {state:"checking", text:"проверка…"}; updateHostChips();
    const searchT0 = performance.now();
    try {
      let best = null, bestScore = 0;
      for (const q of [...new Set([query, title])]) {
        const results = await SEARCHERS[id](q,
          id === "archive" ? {timeout:10000} : undefined);
        results.forEach(r => {
          const score = titleMatchScore(title, r.title);
          if (score > bestScore) { bestScore = score; best = r; }
        });
        if (bestScore >= 0.5) break; // core-title search usually lands it; full title is the fallback
      }
      hostCheck[id] = {state:"ok",
        text:"работает " + Math.round(performance.now() - searchT0) + "мс"};
      updateHostChips();
      if (best && bestScore >= 0.5) {
        const pos = fmtTime(roomPos(Date.now()));
        sendAction({type:"switchSource", video:best});
        hostingMsg(`Переключено на ${esc(name)} на ${pos}: “${esc(best.title)}” — совпадение по названию, проверь, что это то же видео.`);
        note(`Источник: ${name} (совпадение по названию) на ${pos}.`);
      } else {
        hostingMsg(`Нет уверенного совпадения в ${esc(name)} для “${esc(title)}”.${searchLink(title)} Или вставь ссылку ${esc(name)} выше.`);
      }
    } catch {
      hostCheck[id] = {state:"bad", text:"недоступен"}; updateHostChips();
      hostingMsg(`Поиск ${esc(name)} не ответил.${searchLink(title)} Или вставь ссылку ${esc(name)} выше.`);
    }
    return;
  }
  // no API search (or no usable title): honest route out + paste
  if (SEARCHERS[id]) { // aim one-site search at it for a manual pick
    $("everywhere").checked = false;
    const sel = $("oneSite"); sel.value = id; sel.disabled = false;
    $("searchOptions").open = true;
  }
  hostingMsg(generic
    ? `Нет пригодного названия для поиска в ${esc(name)}. Вставь ссылку ${esc(name)} выше или сначала поищи словами.${searchLink(title)}`
    : `У ${esc(name)} здесь нет поиска на странице, поэтому найти и переключиться автоматически нельзя.${HOST_WARN[id] ? ` Известное ограничение: ${esc(HOST_WARN[id])}.` : ""}${["vk","facebook","instagram","x","tiktok"].includes(id) ? ` Поиск ${esc(name)} может попросить вход.` : ""}${searchLink(title)}${HOST_SEARCH_URL[id] ? " Найди там, вставь" : " Вставь"} ссылку ${esc(name)} выше, и переключится на секунде комнаты.`);
  $("roomInput").focus();
  await checkOnce();
}
function initHostings() {
  loadCustomSources();
  renderHostChips();
  renderPresetSources();
  const toggle = $("hostingsToggle"), panel = $("hostingsPanel");
  const setOpen = open => {
    panel.classList.toggle("hidden", !open);
    toggle.setAttribute("aria-expanded", open);
    $("hostingsArrow").textContent = open ? "▾" : "▸";
    updateHostingsCount();
    try { localStorage.setItem("utube-hostings-open", open ? "1" : ""); } catch {}
  };
  toggle.onclick = () => setOpen(panel.classList.contains("hidden"));
  $("customSourceAdd").onclick = addCustomSourceFromForm;
  $("customSourceName").onkeydown = e => { if (e.key === "Enter") $("customSourceUrl").focus(); };
  $("customSourceUrl").onkeydown = e => { if (e.key === "Enter") addCustomSourceFromForm(); };
  let open = false;
  try { open = !!localStorage.getItem("utube-hostings-open"); } catch {}
  setOpen(open);
  updateHostChips();
}


/* ---------- library: whole playlist / site, saved on this device ---------- */
let library = {name:"", entries:[], sourceId:"", sourceName:""};
function libraryMsg(t) { $("libraryMsg").textContent = t || ""; }
function saveLibrary() {
  try { localStorage.setItem("utube-library", JSON.stringify(library)); }
  catch { // quota: keep the first 500 rather than losing everything
    try { library.entries = library.entries.slice(0, 500);
      localStorage.setItem("utube-library", JSON.stringify(library));
      libraryMsg("Библиотека слишком большая для хранилища устройства — оставлены первые 500 записей."); } catch {}
  }
}
function loadLibrary() {
  try { const d = JSON.parse(localStorage.getItem("utube-library") || "null");
    if (d && Array.isArray(d.entries)) library = {name: String(d.name || ""),
      sourceId: /^custom-[a-z0-9-]{1,60}$/.test(d.sourceId || "") ? d.sourceId : "",
      sourceName: String(d.sourceName || "").slice(0, 40),
      entries: d.entries.filter(e => e && /^https?:\/\//i.test(e.url || "")).slice(0, 2000)};
  } catch {}
}
function entryVideo(e) {
  if (library.sourceId && library.sourceName) {
    const v = customEntryVideo({id: library.sourceId, name: library.sourceName}, e);
    if (v) return v;
  }
  const v = parseLink(e.url) || {hosting:"file", kind:"page", id:e.url, url:e.url, start:0};
  v.title = e.title || v.title || libTitleFromUrl(e.url);
  return v;
}
function ensureRoom() { if (!S) createRoom(null); }
function filteredLibrary() {
  const q = $("librarySearch").value.trim().toLowerCase();
  if (!q) return library.entries;
  const hay = e => (e.title + " " + (e.group || "")).toLowerCase();
  const phrase = library.entries.filter(e => hay(e).includes(q));
  if (phrase.length) return phrase;
  // no phrase hit (e.g. filtered by a core title after a failed source match):
  // show partial candidates, most shared words first, instead of an empty list
  const tokens = [...coreTitleTokens(q)];
  if (tokens.length < 2) return phrase;
  return library.entries
    .map(e => ({e, hits: tokens.filter(t => hay(e).includes(t)).length}))
    .filter(x => x.hits > 0)
    .sort((a, b) => b.hits - a.hits)
    .map(x => x.e);
}
function renderLibrary() {
  $("libraryCount").textContent = library.entries.length ? `(${library.entries.length})` : "";
  const list = $("libraryList"); list.innerHTML = "";
  if (!library.entries.length) {
    list.innerHTML = '<p class="hint small">Пусто. Добавь URL плейлиста/сайта, текст плейлиста или файл выше.</p>';
    return;
  }
  const rows = filteredLibrary();
  if (library.name) {
    const h = document.createElement("p"); h.className = "hint small";
    h.textContent = library.name + " · показано " + rows.length; list.appendChild(h);
  }
  rows.slice(0, 100).forEach(e => {
    const d = document.createElement("div"); d.className = "libitem";
    const logo = /^https:\/\//i.test(e.logo || "") ? `<img loading="lazy" src="${esc(e.logo)}" alt="" onerror="this.remove()">` : "";
    d.innerHTML = `${logo}<div class="lt"><b>${esc(e.title)}</b><span>${esc(e.group || (/\.m3u8(\?|$)/i.test(e.url) ? "HLS" : "file"))}</span></div>`;
    const play = document.createElement("button"); play.textContent = "▶";
    play.setAttribute("aria-label", "Play from library: " + e.title);
    play.onclick = () => { ensureRoom(); stageWithSources(entryVideo(e), true); };
    const que = document.createElement("button"); que.textContent = "+Очередь";
    que.setAttribute("aria-label", "Queue from library: " + e.title);
    que.onclick = () => { ensureRoom(); sendAction({type:"queueAdd", video:entryVideo(e)});
      libraryMsg("В очереди: " + e.title); };
    d.append(play, que); list.appendChild(d);
  });
  if (rows.length > 100) {
    const more = document.createElement("p"); more.className = "hint small";
    more.textContent = `…и ещё ${rows.length - 100} — поищи, чтобы сузить.`; list.appendChild(more);
  }
}
function setLibrary(entries, name, msg, source) {
  library = {name: name || "", entries: entries.slice(0, 2000),
             sourceId: (source && source.sourceId) || "",
             sourceName: (source && source.sourceName) || ""};
  saveLibrary(); renderLibrary();
  libraryMsg(msg || `Библиотека загружена: ${library.entries.length} видео${name ? " · " + name : ""}. Включи одно или всё в очередь.`);
}
async function fetchText(url, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms || 10000);
  try { const r = await fetch(url, {signal:ctl.signal});
    if (!r.ok) throw new Error("HTTP " + r.status);
    if (!r.body || !r.body.getReader) return (await r.text()).slice(0, 5000000);
    const reader = r.body.getReader(), dec = new TextDecoder();
    let out = "";
    while (out.length < 5000000) { // stream with cap: never hold a huge page whole
      const {done, value} = await reader.read();
      if (done) break;
      out += dec.decode(value, {stream:true});
    }
    try { await reader.cancel(); } catch {}
    return out.slice(0, 5000000);
  } finally { clearTimeout(t); }
}
const CORS_HINT = "Браузеру не разрешили прочитать это (CORS, вход или страница собирает ссылки скриптами). " +
  "Вставь вместо этого текст плейлиста или файл плейлиста выше — это работает всегда — или прямую ссылку .m3u8.";
function ingestLibraryText(text, baseUrl, name) {
  const looksHtml = /<\s*(html|video|source|script)[\s>]/i.test(text);
  if (!looksHtml) {
    const parsed = parsePlaylist(text, baseUrl);
    if (parsed.type === "library") { setLibrary(parsed.entries, name); return true; }
    if (parsed.type === "master" || parsed.type === "media") {
      if (baseUrl) { // one video, not a library: play it as such
        ensureRoom();
        const v = {hosting:"file", kind:"hls", id:baseUrl, url:baseUrl, start:0,
                   title: libTitleFromUrl(baseUrl)};
        stageWithSources(v, true);
        libraryMsg(`Этот плейлист ${parsed.type} — одно видео${parsed.variants ? ` (${parsed.variants} вариантов качества)` : ""} — играем его, а не добавляем библиотеку.`);
      } else libraryMsg(`Это плейлист ${parsed.type} = одно видео. Вставь его URL выше, чтобы играть; у библиотечного плейлиста есть записи #EXTINF с названиями.`);
      return true;
    }
  }
  const links = extractStreamLinks(text, baseUrl);
  if (links.length) { setLibrary(links, name,
    `Извлечено ссылок на стримы: ${links.length}${name ? " из " + name : ""}. Включи одну или всё в очередь.`); return true; }
  libraryMsg("Там не нашлось записей плейлиста или ссылок на стримы. " + CORS_HINT);
  return false;
}
async function addLibraryFromUrl(raw) {
  const url = extractUrl(raw || "");
  if (!url) { libraryMsg("Сначала вставь URL плейлиста (.m3u/.m3u8) или сайта."); return; }
  const btn = $("libraryAddUrl"); btn.disabled = true;
  libraryMsg("Загружаем " + url + " …");
  try {
    const yt = await youtubeEntriesFromUrl(url).catch(() => null);
    if (yt && yt.entries.length > 1) {
      setLibrary(yt.entries, yt.name,
        `YouTube-плейлист «${yt.name}»: ${yt.entries.length} видео. Включи одно или всё в очередь.`);
      return;
    }
    if (yt && yt.single) {
      ensureRoom(); stageWithSources(yt.single, true);
      libraryMsg(yt.playlist
        ? "Плейлист не удалось развернуть через mirror API — включил видео из ссылки. Вставь ссылку в главное поле, чтобы играть как плейлист YouTube."
        : "Это одно YouTube-видео — включил его в комнате.");
      return;
    }
    const text = await fetchText(url);
    if (/^\s*#EXTM3U/i.test(text) || /\.m3u8?(\?|$)/i.test(url)) {
      if (ingestLibraryText(text, url, libTitleFromUrl(url))) return;
    } else {
      // site page: extract stream links; a linked .m3u is the real library
      const links = extractStreamLinks(text, url);
      const pl = links.find(e => /\.m3u(\?|$)/i.test(e.url));
      if (pl) {
        try { const ptext = await fetchText(pl.url);
          if (parsePlaylist(ptext, pl.url).type === "library" &&
              ingestLibraryText(ptext, pl.url, libTitleFromUrl(pl.url))) return;
        } catch { /* fall through to the extracted links */ }
      }
      if (links.length) { setLibrary(links, new URL(url).hostname,
        `Извлечено ссылок на стримы: ${links.length} с ${new URL(url).hostname}. Включи одну или всё в очередь.`); return; }
      libraryMsg("На этой странице не нашлось ссылок .m3u8/.mp4. " + CORS_HINT); return;
    }
  } catch {
    if (/\.m3u8(\?|$)/i.test(url))
      libraryMsg("Не удалось загрузить этот плейлист для проверки (CORS или офлайн). Он всё равно может заиграть как одно видео — вставь в главное поле. Для библиотеки вставь сюда текст/файл плейлиста.");
    else libraryMsg("Не удалось прочитать " + url + ". " + CORS_HINT);
  } finally { btn.disabled = false; }
}
function initLibrary() {
  loadLibrary(); renderLibrary();
  const toggle = $("libraryToggle"), panel = $("libraryPanel");
  const setOpen = open => {
    panel.classList.toggle("hidden", !open);
    toggle.setAttribute("aria-expanded", open);
    $("libraryArrow").textContent = open ? "▾" : "▸";
    try { localStorage.setItem("utube-library-open", open ? "1" : ""); } catch {}
  };
  toggle.onclick = () => setOpen(panel.classList.contains("hidden"));
  let open = false;
  open = false; // lobby stays compact; user opens library explicitly
  setOpen(open);
  window.__openLibrary = () => setOpen(true);
  $("libraryAddUrl").onclick = () => { const v = $("libraryUrl").value.trim();
    if (v.includes("#EXT") || v.includes("\n")) { if (ingestLibraryText(v, "", "pasted text")) $("libraryUrl").value = ""; }
    else addLibraryFromUrl(v); };
  $("libraryUrl").onkeydown = e => { if (e.key === "Enter") addLibraryFromUrl(e.target.value); };
  $("libraryFile").onchange = async e => {
    const f = e.target.files && e.target.files[0]; if (!f) return;
    if (f.size > 5000000) { libraryMsg("Файл больше 5 МБ — обрежь плейлист и попробуй снова.");
      e.target.value = ""; return; }
    try { ingestLibraryText(await f.text(), "", f.name); }
    catch { libraryMsg("Не удалось прочитать этот файл."); }
    e.target.value = "";
  };
  let librarySearchTimer = 0;
  $("librarySearch").oninput = () => {
    clearTimeout(librarySearchTimer);
    librarySearchTimer = setTimeout(renderLibrary, 120);
  };
  $("libraryQueueAll").onclick = () => {
    const rows = filteredLibrary().slice(0, 50);
    if (!rows.length) { libraryMsg("Нечего ставить в очередь — сначала добавь библиотеку."); return; }
    ensureRoom();
    sendAction({type:"queueAddMany", videos:rows.map(entryVideo)});
    libraryMsg(`Добавлено в очередь комнаты: ${rows.length} видео — сыграют после текущего${filteredLibrary().length > 50 ? " (первые 50 из отфильтрованного списка)" : ""}.`);
  };
}

function playerDuration() {
  if (!S || !S.video) return 0;
  try {
    if (S.video.hosting === "youtube" && !ytUsesMirror(S.video) && ytPlayer && ytReady &&
        ytLoadedId === S.video.id)
      return ytPlayer.getDuration() || 0;
    if (S.video.hosting === "file" || S.video.hosting === "wikimedia") {
      const el = $("nativeVideo");
      return el.readyState >= 1 && isFinite(el.duration) ? el.duration : 0;
    }
  } catch {}
  return 0; // embeds do not report duration: no fake progress bar
}
function updateProgress() {
  const wrap = $("progressWrap"); if (!wrap) return;
  const dur = playerDuration();
  if (!dur || dur < 5) { wrap.classList.add("hidden"); return; }
  const pos = Math.min(roomPos(Date.now()), dur);
  wrap.classList.remove("hidden");
  $("progressFill").style.width = (pos / dur * 100).toFixed(2) + "%";
  $("progressBar").setAttribute("aria-valuenow", Math.round(pos / dur * 100));
  $("progressBar").setAttribute("aria-valuetext", fmtTime(pos) + " из " + fmtTime(dur));
  const label = fmtTime(pos) + " / " + fmtTime(dur);
  if ($("progressTime").textContent !== label) $("progressTime").textContent = label;
}


function initGeoIcon() {
  const cv = $("geoIcon"); if (!cv) return;
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  cv.width = 56 * dpr; cv.height = 56 * dpr;
  const ctx = cv.getContext("2d"); ctx.scale(dpr, dpr);
  const R = 20, sq3 = Math.sqrt(3);
  const verts = [0,1,2].map(i => { const a = -Math.PI/2 + i * 2*Math.PI/3;
    return [28 + R*Math.cos(a), 28 + R*Math.sin(a)]; });
  const tris = [];
  for (let i = 0; i < 3; i++) {
    const a = verts[i], b = verts[(i+1)%3];
    const mid = [(a[0]+b[0])/2, (a[1]+b[1])/2];
    tris.push([[28,28], a, mid], [[28,28], mid, b]); // 30-60-90, zero gaps
  }
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  function draw(t) {
    ctx.clearRect(0,0,56,56);
    const cycle = reduced ? 0 : (Math.sin(t/2400) * .5 + .5);
    const unfold = cycle * cycle * (3 - 2*cycle); // smoothstep easing
    const rot = reduced ? 0 : t/9000;
    tris.forEach((tri, k) => {
      const ang = rot + unfold * (k % 2 ? 1 : -1) * Math.PI/6;
      const rad = unfold * 5;
      const dir = k * Math.PI/3 + rot;
      ctx.beginPath();
      tri.forEach(([x,y], j) => {
        const dx = x-28, dy = y-28;
        const px = 28 + dx*Math.cos(ang) - dy*Math.sin(ang) + rad*Math.cos(dir);
        const py = 28 + dx*Math.sin(ang) + dy*Math.cos(ang) + rad*Math.sin(dir);
        j ? ctx.lineTo(px,py) : ctx.moveTo(px,py);
      });
      ctx.closePath();
      ctx.fillStyle = "rgba(26,26,26,0.35)"; ctx.fill();
      ctx.strokeStyle = "#e5e5e5"; ctx.lineWidth = 1; ctx.lineJoin = "round"; ctx.stroke();
    });
    ctx.fillStyle = "#737373"; ctx.beginPath(); ctx.arc(28,28,1,0,Math.PI*2); ctx.fill();
    if (!reduced) requestAnimationFrame(draw);
  }
  requestAnimationFrame(draw);
}

/* ---------- wiring ---------- */
function init() {
  initGeoIcon();
  initHostings();
  initLibrary();
  const sel = $("oneSite");
  Object.keys(SEARCHERS).forEach(k => {
    const o = document.createElement("option"); o.value = k; o.textContent = HOST_NAME[k]; sel.appendChild(o);
  });
  $("everywhere").onchange = e => sel.disabled = e.target.checked;
  sel.disabled = true;

  const startWith = text => {
    if (!S || !$("lobby").classList.contains("hidden")) createRoom(null);
    $("roomInput").value = text;
    handleInput(text);
  };
  $("topLoad").onclick = async () => {
    const src = $("topSource").value;
    const queries = ["новости","музыка","кино","спорт","природа"];
    const q = queries[Math.floor(Math.random()*queries.length)];
    $("topList").textContent = "Загружаю…";
    try { const rows = await SEARCHERS[src](q);
      $("topList").innerHTML = rows.slice(0,10).map((r,i) =>
        `<div class="row"><span>${esc(r.title)}</span><button data-top="${i}">▶</button></div>`).join("");
      $("topList").querySelectorAll("[data-top]").forEach(b =>
        b.onclick = () => startWith(rows[+b.dataset.top].url));
    } catch { $("topList").textContent = "Источник не ответил."; } };
  $("mainGo").onclick = () => { const v = $("mainInput").value.trim();
    if (/^[A-Za-z0-9]{6}$/.test(v)) joinRoom(v.toUpperCase()); else startWith(v); };
  $("mainInput").oninput = e => { $("mainGo").textContent =
    /^[A-Za-z0-9]{6}$/.test(e.target.value.trim()) ? "Войти в комнату" : "Новая комната"; };
  $("mainInput").onkeydown = e => { if (e.key === "Enter") $("mainGo").click(); };
  $("roomGo").onclick = () => handleInput($("roomInput").value);
  $("roomInput").onkeydown = e => { if (e.key === "Enter") handleInput(e.target.value); };
  $("joinRetry").onclick = () => joinRoom(lastJoinCode);
  $("rejoinBtn").onclick = () => {
    const code = localStorage.getItem("utube-last-room") || "";
    if (!code) return;
    if (localStorage.getItem("utube-last-host")) createRoom(code);
    else joinRoom(code);
  };
  document.querySelectorAll("[data-test]").forEach(b =>
    b.addEventListener("click", () => {
      const v = TESTS[b.dataset.test];
      if (!S) createRoom(null);
      stageWithSources({...v});
    }));
  $("volume").oninput = e => { const v = e.target.value / 100;
    const el = $("nativeVideo"); el.volume = v; el.muted = v === 0;
    try { ytPlayer && ytPlayer.setVolume && ytPlayer.setVolume(e.target.value); } catch {} };
  $("leaveBtn").onclick = leaveRoom;
  $("logoLink").onclick = e => { e.preventDefault();
    if (S && !$("room").classList.contains("hidden")) leaveRoom();
    history.replaceState(null, "", location.pathname); };
  const warnNotReady = () => { if (me.host && !roomReady)
    note("Комната ещё не онлайн — дождись «● онлайн», прежде чем гости откроют ссылку."); };
  $("roomCode").onclick = e => { if (!S) return;
    const url = location.origin + location.pathname + "#" + S.code;
    copyText(url, e.target); note("Ссылка комнаты скопирована: " + url); };
  document.addEventListener("pointerdown", e => {
    const now = Date.now(); if (now - lastTapAt < 300) return; lastTapAt = now;
    const t = e.target.closest && e.target.closest("button,input,select,a,label");
    if (t) setDiag({tap: t.id || t.tagName.toLowerCase()});
  }, {capture:true, passive:true});
  $("startBtn").onclick = () => { if (!S || !S.video) return;
    if (S.playing) { resumeLocalPlayer(); return; } // local player was paused, room was not
    primeYouTube(S.video); sendAction({type:"start"}); };
  $("playerBox").addEventListener("click", e => {
    if (e.target.closest && e.target.closest("button,a,input,select,label")) return;
    if (!S || !S.video) return;
    const el = $("nativeVideo");
    if (playGestureNeeded && S.playing) { // unlock local autoplay, room unchanged
      playGestureNeeded = false;
      if (isFinite(el.duration)) el.currentTime = roomPos(Date.now());
      el.muted = false; el.play().catch(()=>{}); return;
    }
    if (S.playing && localPlayerPaused()) { resumeLocalPlayer(); return; }
    if (S.playing) sendAction({type:"pause"});
    else { primeYouTube(S.video); sendAction({type:"start"}); }
  });
  const seekBy = d => { if (!S || !S.video) return;
    if (isLiveVideo(S.video)) { note("Прямой эфир перемотать нельзя — все смотрят живой край."); return; }
    sendAction({type:"seek", pos:Math.max(0, roomPos(Date.now()) + d)}); };
  $("seekBackBtn").onclick = () => seekBy(-10);
  $("seekFwdBtn").onclick = () => seekBy(10);
  $("progressBar").addEventListener("pointerdown", e => {
    const dur = playerDuration(); if (!dur || !S) return;
    if (S.hostOnly && !me.host) { note("Режим только хоста — перематывать может только хост."); return; }
    const r = e.currentTarget.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    sendAction({type:"seek", pos:Math.floor(ratio * dur)});
  });
  // Autoplay-blocked guest: first tap anywhere on the page (not a control)
  // unmutes/plays the local player; room state is untouched.
  document.addEventListener("pointerdown", e => {
    if (!S || !S.playing || !S.video) return;
    if (e.target.closest && e.target.closest("button,input,select,a,summary,label,#progressBar,#playerBox")) return;
    try {
      if (S.video.hosting === "youtube" && !ytUsesMirror(S.video) && ytPlayer && ytReady &&
          ytPlayer.getPlayerState() !== 1) {
        ytPlayer.seekTo(roomPos(Date.now()), true); ytPlayer.unMute(); ytPlayer.playVideo();
      } else if (S.video.hosting === "file" || S.video.hosting === "wikimedia") {
        const el = $("nativeVideo");
        if (el.paused) { el.muted = false; el.play().catch(() => {}); }
      }
    } catch {}
  });
  $("pauseBtn").onclick = () => {
    // stop the local player in the same tap; room state follows via host
    lastPauseAt = Date.now(); ytForcePlayUntil = 0; ytPrimed = false; ytPendingPrime = null;
    try { if (ytPlayer && ytReady) ytPlayer.pauseVideo(); } catch {}
    const el = $("nativeVideo"); if (!el.paused) el.pause();
    sendAction({type:"pause"});
  };
  $("syncBtn").onclick = () => syncLocalToRoom();
  $("retryBtn").onclick = () => retryPlayer(false);
  $("alertNextBtn").onclick = () => $("nextSourceBtn").click();
  $("nextSourceBtn").onclick = () => {
    if (!S || S.sources.length < 2) return;
    const i = S.sources.findIndex(x => sameVideo(x, S.video));
    sendAction({type:"switchSource", video:S.sources[(i + 1) % S.sources.length]});
  };
  $("findSources").onclick = () => { const t = S && searchableTitle(S.video); if (t) runSearch(coreTitle(t) || t); };
  $("results").addEventListener("pointerdown", () => { resultsPressed = true; });
  document.addEventListener("pointerup", () => { resultsPressed = false; });
  document.addEventListener("pointercancel", () => { resultsPressed = false; });
  $("freeFilms").onclick = () => { $("everywhere").checked = false; sel.value = "archive";
    sel.disabled = false; runSearch("feature film"); };
  $("playNext").onclick = () => sendAction({type:"queueNext"});
  $("hostOnly").onchange = e => sendAction({type:"hostOnly", value:e.target.checked});
  $("adblockBtn").onclick = e => {
    route.adblock = !route.adblock;
    if (!route.adblock && S && S.video && S.video.hosting === "youtube") {
      ytMirrorOptOutFor = S.video.id; ytFallbackFor = "";
    }
    if (route.adblock) { ytMirrorOptOutFor = ""; probeMirrors().then(() => {
      appliedKey = ""; applyPlayer(true); }); }
    e.target.classList.toggle("on", route.adblock);
    e.target.setAttribute("aria-pressed", route.adblock);
    e.target.textContent = "Adblock / mirror" + (route.adblock ? " ВКЛ" : "");
    appliedKey = ""; applyPlayer(true);
  };
  $("mirrorNextBtn").onclick = () => {
    mirrorIdx = (mirrorIdx + 1) % MIRRORS.length;
    if (S && S.video) { delete ytStreamCache[S.video.id];
      delete ytStreamFailAt[S.video.id]; resolveYtStream(S.video.id, true); }
    note("Mirror: " + MIRRORS[mirrorIdx] + "…");
    appliedKey = ""; applyPlayer(true);
  };
  $("copyDiag").onclick = e => copyText(JSON.stringify({
    hosting: S?.video?.hosting, transport: me.host ? "host" : transport,
    route: diag.route, player: diag.player, frame: diag.frame,
    error: diag.error, roomSecond: S ? Math.floor(roomPos(Date.now())) : null,
    playing: S?.playing, viewport: innerWidth + "x" + innerHeight,
    ua: navigator.userAgent.slice(0, 120)
  }, null, 1), e.target);
  document.addEventListener("keydown", e => {
    if (!S || !S.video || e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" ||
              t.tagName === "SELECT" || t.isContentEditable)) return;
    const locked = S.hostOnly && !me.host;
    if (e.code === "Space" && t && t.closest && t.closest("button,summary,a")) return; // native activation
    if (e.code === "Space" || e.key.toLowerCase() === "k") {
      if (locked) return;
      e.preventDefault();
      if (S.playing) $("pauseBtn").click(); else $("startBtn").click();
    } else if (e.key === "ArrowLeft" && !locked) { e.preventDefault(); seekBy(-10); }
    else if (e.key === "ArrowRight" && !locked) { e.preventDefault(); seekBy(10); }
    
    else if (e.key.toLowerCase() === "m") {
      const el = $("nativeVideo");
      if (!el.classList.contains("hidden")) el.muted = !el.muted;
      else if (ytPlayer && ytReady) try { ytPlayer.isMuted() ? ytPlayer.unMute() : ytPlayer.mute(); } catch {}
    }
  });
  const sendChat = () => { const t = $("chatInput").value.trim();
    if (t) { sendAction({type:"chat", text:t}); $("chatInput").value = ""; } };
  $("chatSend").onclick = sendChat;
  $("chatInput").onkeydown = e => { if (e.key === "Enter") sendChat(); };

  showRejoin();
  const hashCode = () => location.hash.replace("#", "").trim().toUpperCase();
  const joinFromHash = () => {
    const hash = hashCode();
    if (/^[A-Z0-9]{4,8}$/.test(hash) && (!S || S.code !== hash)) joinRoom(hash);
  };
  joinFromHash();
  setTimeout(joinFromHash, 600); // fresh-tab invite link raced init once: retry visibly
  window.addEventListener("hashchange", joinFromHash);

  document.addEventListener("visibilitychange", () => {
    if (document.hidden || !S) return;
    // background tab timers throttle: on return, republish/refresh at once
    // instead of looking disconnected to the other side
    if (me.host) broadcast(); else { renderAll(); syncLocalPlayer(); }
  });
  $("clockText").textContent = new Date().toTimeString().slice(0,5);
  setInterval(() => { // clock + sync tick
    const now = new Date();
    const s = now.getSeconds() + now.getMilliseconds()/1000;
    const m = now.getMinutes() + s/60, h = now.getHours()%12 + m/60;
    $("handS").style.transform = `rotate(${s*6}deg)`;
    $("handM").style.transform = `rotate(${m*6}deg)`;
    $("handH").style.transform = `rotate(${h*30}deg)`;
const ct = now.toTimeString().slice(0,8);
    if ($("clockText").textContent !== ct) $("clockText").textContent = ct;
    const hc = location.hash.replace("#","").trim().toUpperCase();
    if (/^[A-Z0-9]{4,8}$/.test(hc) && S && S.code !== hc && !$("room").classList.contains("hidden")) joinRoom(hc);
    if (!S || document.hidden) return; // lobby/hidden: clock only, no sync churn
    try { updateProgress(); renderPlayButtons(); }
    catch { diagErrors++; }
  }, 250);
  setInterval(() => { if (!S || document.hidden) return;
    try { if (S.hostOnly && !me.host) renderAll(); syncLocalPlayer();
      if (S.video && S.video.hosting === "tiktok" && !S.playing) embedApi("tiktok", "pause");
    } catch { diagErrors++; } }, 500);
}
document.addEventListener("DOMContentLoaded", init);
}
