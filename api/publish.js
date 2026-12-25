// Vercel serverless relay: browsers may subscribe to ntfy.sh (EventSource)
// but ntfy blocks cross-site browser publishing, so room messages are
// published from here instead. No secrets; topic shape is strictly limited
// to Utube room topics so this cannot be used as a general ntfy proxy.
const TOPIC_RE = /^utube-room-[A-Z0-9]{4,8}-(state|action|hello)$/;

module.exports = async (req, res) => {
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
      headers: {"Content-Type": "text/plain; charset=utf-8"},
      body: message
    });
    let r = await post();
    if (r.status === 429) { // shared relay IP rate-limited: one backed-off retry
      await new Promise(done => setTimeout(done, 1500));
      r = await post();
    }
    res.status(r.ok ? 200 : 502).json({ok: r.ok, ntfyStatus: r.status});
  } catch (e) {
    res.status(502).json({ok: false, error: "ntfy unreachable"});
  }
};
