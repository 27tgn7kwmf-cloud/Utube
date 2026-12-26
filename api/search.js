// Utube search backend (utube-room project): VK Video search.
// VK's official video.search needs a user token; the signed-out web client
// instead uses a short-lived anonymous token + catalog.getVideoSearch.
// We mirror that public flow server-side so the browser needs no VK login
// and no token ever reaches the client. Results are public videos only.
let vkToken = null, vkTokenAt = 0;

async function getVkToken() {
  if (vkToken && Date.now() - vkTokenAt < 10 * 60 * 1000) return vkToken;
  const form = new URLSearchParams({
    client_secret: "QbYic1K3lEV5kTGiqlq2", client_id: "6287487",
    scopes: "audio_anonymous,video_anonymous,photos_anonymous,profile_anonymous",
    isApiOauthAnonymEnabled: "false", version: "1", app_id: "6287487"
  });
  const r = await fetch("https://login.vk.ru/?act=get_anonym_token", {
    method: "POST", body: form,
    headers: {"User-Agent": "Mozilla/5.0", Origin: "https://vkvideo.ru",
              Referer: "https://vkvideo.ru/"}
  });
  const d = await r.json().catch(() => null);
  const tok = d && d.data && d.data.access_token;
  if (!tok) throw new Error("vk token");
  vkToken = tok; vkTokenAt = Date.now();
  return tok;
}

async function vkSearch(q) {
  const call = async tok => {
    const form = new URLSearchParams({q, access_token: tok, v: "5.199", lang: "ru"});
    const r = await fetch("https://web.api.vk.com/method/catalog.getVideoSearch", {
      method: "POST", body: form,
      headers: {"User-Agent": "Mozilla/5.0", Origin: "https://vkvideo.ru",
                Referer: "https://vkvideo.ru/"}
    });
    return r.json().catch(() => null);
  };
  let d = await call(await getVkToken());
  if (!d || d.error) { vkToken = null; d = await call(await getVkToken()); }
  const videos = (d && d.response && d.response.catalog_videos) || [];
  const out = [], seen = new Set();
  for (const item of videos) {
    const v = item && item.video;
    if (!v || v.owner_id === undefined || !v.id || !v.title) continue;
    const id = v.owner_id + "_" + v.id;
    if (seen.has(id)) continue;
    seen.add(id);
    const kind = v.type === "clip" ? "clip" : "video";
    const imgs = Array.isArray(v.image) ? v.image : [];
    const thumb = (imgs.find(i => i.width >= 320) || imgs[imgs.length - 1] || {}).url || "";
    out.push({
      hosting: "vk", id, kind, start: 0,
      url: "https://vkvideo.ru/" + kind + id,
      title: String(v.title).slice(0, 200),
      thumb,
      duration: v.duration || 0,
      views: v.views || 0
    });
    if (out.length >= 10) break;
  }
  return out;
}

async function okSearch(q) {
  // OK's anonymous video search page is server-rendered when the query
  // travels as st.v.sq (st.query is ignored and returns recommendations).
  const r = await fetch("https://ok.ru/video/search?st.v.sq=" + encodeURIComponent(q), {
    headers: {"User-Agent": "Mozilla/5.0", "Accept-Language": "ru"}
  });
  if (!r.ok) throw new Error("ok " + r.status);
  const html = await r.text();
  const decode = t => t.replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  const re = /href="\/video\/(\d+)[^"]*" class="video-card_lk"[\s\S]*?<img[^>]+src="([^"]+)" alt="([^"]*)"[\s\S]*?video-card_duration">([^<]+)</g;
  const out = [], seen = new Set();
  let m;
  while ((m = re.exec(html)) && out.length < 10) {
    const [, id, thumb, title, dur] = m;
    if (seen.has(id) || !title) continue;
    seen.add(id);
    const parts = dur.trim().split(":").map(Number);
    const duration = parts.reduce((a, n) => a * 60 + (n || 0), 0);
    out.push({hosting: "ok", id, start: 0, url: "https://ok.ru/video/" + id,
              title: decode(title).slice(0, 200), thumb: decode(thumb), duration});
  }
  return out;
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(204).end();
  const q = String((req.query && req.query.q) || "").trim().slice(0, 120);
  const site = String((req.query && req.query.site) || "");
  if (!q) return res.status(400).json({ok: false, error: "empty q"});
  try {
    if (site === "vk") return res.status(200).json({ok: true, results: await vkSearch(q)});
    if (site === "ok") return res.status(200).json({ok: true, results: await okSearch(q)});
    return res.status(400).json({ok: false, error: "bad site"});
  } catch (e) {
    return res.status(502).json({ok: false, error: "search upstream failed"});
  }
};
