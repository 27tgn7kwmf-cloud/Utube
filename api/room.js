// Utube room backend: in-memory state + long-poll on Vercel.
// Public ntfy instances rate-limit (60 req/5min/IP) and die; PeerJS broker
// is not guaranteed either. This is the primary pipe; both stay as backup.
// In-memory means a warm instance holds the room; clients also keep the
// other transports, and seq/action-id dedupe makes duplicates harmless.
const rooms = globalThis.__utubeRooms || (globalThis.__utubeRooms = new Map());
const CODE_RE = /^[A-Z0-9]{4,8}$/;

function getRoom(code) {
  let r = rooms.get(code);
  if (!r) {
    r = {stateMsg:null, actions:[], actionSeq:0, guests:new Map(),
         hostAt:0, touched:Date.now(), waiters:new Set()};
    rooms.set(code, r);
  }
  r.touched = Date.now();
  return r;
}
function peopleOf(r) {
  const cutoff = Date.now() - 180000;
  let n = 0;
  for (const [id, at] of r.guests) {
    if (at < cutoff) r.guests.delete(id); else n++;
  }
  return 1 + n;
}
function wake(r) {
  for (const w of [...r.waiters]) { r.waiters.delete(w); w(); }
}
function snapshot(r, sinceAction) {
  return {
    ok:true,
    stateMsg: r.stateMsg ? {...r.stateMsg, people:peopleOf(r)} : null,
    people: peopleOf(r),
    actions: r.actions.filter(a => a.n > sinceAction),
    actionSeq: r.actionSeq,
    hostAlive: Date.now() - r.hostAt < 120000
  };
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(204).end();
  // opportunistic cleanup
  if (rooms.size > 200) {
    const cutoff = Date.now() - 1800000;
    for (const [code, r] of rooms) if (r.touched < cutoff) rooms.delete(code);
  }
  if (req.method === "POST") {
    let body = req.body;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = null; } }
    if (!body || typeof body.code !== "string" || !CODE_RE.test(body.code))
      return res.status(400).json({ok:false, error:"bad code"});
    const r = getRoom(body.code);
    if (body.kind === "state") {
      if (!body.state || body.state.code !== body.code)
        return res.status(400).json({ok:false, error:"bad state"});
      if (JSON.stringify(body.state).length > 25000)
        return res.status(413).json({ok:false, error:"state too large"});
      r.hostAt = Date.now();
      r.stateMsg = {kind:"state", hostId:String(body.hostId || ""),
                    ts:Date.now(), state:body.state};
      wake(r);
      return res.status(200).json(snapshot(r, Number(body.sinceAction) || 0));
    }
    if (body.kind === "hello" || body.kind === "action") {
      const fromId = String(body.fromId || body.id || "").slice(0, 80);
      if (fromId) { if (body.bye) r.guests.delete(fromId); else r.guests.set(fromId, Date.now()); }
      if (body.kind === "action" && body.action && body.id &&
          !r.actions.some(a => a.id === body.id)) {
        r.actions.push({n:++r.actionSeq, id:String(body.id).slice(0, 80),
                        action:body.action, from:String(body.from || "").slice(0, 40),
                        fromId});
        if (r.actions.length > 60) r.actions = r.actions.slice(-60);
      }
      wake(r);
      return res.status(200).json(snapshot(r, Number(body.sinceAction) || 0));
    }
    return res.status(400).json({ok:false, error:"bad kind"});
  }
  if (req.method === "GET") {
    const q = req.query || {};
    const code = String(q.code || "").toUpperCase();
    if (!CODE_RE.test(code)) return res.status(400).json({ok:false, error:"bad code"});
    const r = getRoom(code);
    const sinceSeq = Number(q.sinceSeq) || 0;
    const sinceAction = Number(q.sinceAction) || 0;
    const guestId = String(q.guestId || "").slice(0, 80);
    if (guestId) r.guests.set(guestId, Date.now());
    const hasNew = () =>
      (r.stateMsg && (r.stateMsg.state.seq || 0) > sinceSeq) ||
      r.actionSeq > sinceAction;
    if (!hasNew() && q.wait !== "0") {
      await new Promise(resolve => {
        const done = () => { clearTimeout(t); r.waiters.delete(done); resolve(); };
        const t = setTimeout(done, 18000);
        r.waiters.add(done);
      });
    }
    if (guestId) r.guests.set(guestId, Date.now());
    return res.status(200).json(snapshot(r, sinceAction));
  }
  return res.status(405).json({ok:false, error:"GET or POST"});
};
