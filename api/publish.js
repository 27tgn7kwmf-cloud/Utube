// Vercel serverless relay: browsers may subscribe to ntfy.sh (EventSource)
// but ntfy blocks cross-site browser publishing, so room messages are
// published from here instead. No secrets; topic shape is strictly limited
// to Utube room topics so this cannot be used as a general ntfy proxy.
const TOPIC_RE = /^utube-room-[A-Z0-9]{4,8}-(state|action|hello)$/;
const buckets = globalThis.__utubePublishBuckets || (globalThis.__utubePublishBuckets = new Map());
function rateOk(req, limit, windowMs) {
  const ip = String((req.headers && (req.headers["x-forwarded-for"] || req.headers["x-real-ip"])) || "unknown").split(",")[0].trim().slice(0,64);
  const now = Date.now(); let b = buckets.get(ip);
  if (!b || now - b.at > windowMs) { b = {at:now, n:0}; buckets.set(ip,b); }
  if (buckets.size > 5000) for (const [k,v] of buckets) if (now-v.at>windowMs) buckets.delete(k);
  return ++b.n <= limit;
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (!rateOk(req, 120, 60000)) { res.status(429).json({ok:false, error:"rate limited"}); return; }
  if (req.method !== "POST") {
    res.status(405).json({ok: false, error: "POST only"});
    return;
  }
  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  const topic = body && body.topic;
  const message = body && body.message;
  if (typeof topic !== "string" || !TOPIC_RE.test(topic)) {
    res.status(400).json({ok: false, error: "bad topic"});
    return;
  }
  if (typeof message !== "string" || !message || message.length > 20000) {
    res.status(400).json({ok: false, error: "bad message"});
    return;
  }
  try {
    const post = () => fetch("https://ntfy.sh/" + topic, {
      method: "POST",
      headers: {"Content-Type": "text/plain; charset=utf-8", "Cache": "no"},
      signal: AbortSignal.timeout(8000),
      body: message
    });
    const r = await post(); // no relay retry: client owns the single retry layer
    res.status(r.ok ? 200 : 502).json({ok: r.ok, ntfyStatus: r.status});
  } catch (e) {
    res.status(502).json({ok: false, error: "ntfy unreachable"});
  }
};
