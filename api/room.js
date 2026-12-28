// Utube room backend: in-memory state + long-poll on Vercel.
// Primary pipe; PeerJS/ntfy stay as backups. Host claims a room with a
// random secret (only its SHA-256 hash is kept here); state writes need it.
// Actions are bound to the host session so a recreated room never replays
// the previous session's guest actions. Heartbeat state with unchanged seq
// does not wake long-poll waiters.
const crypto = require("crypto");
const rooms = globalThis.__utubeRooms || (globalThis.__utubeRooms = new Map());
const buckets = globalThis.__utubeBuckets || (globalThis.__utubeBuckets = new Map());
const CODE_RE = /^[A-Z0-9]{4,8}$/;
const MAX_ROOMS = 500, MAX_GUESTS = 100, MAX_WAITERS = 100;
const MAX_ACTION_BYTES = 4096, MAX_STATE_BYTES = 25000;

function rateOk(req, key, limit, windowMs) {
  const ip = String((req.headers && (req.headers["x-forwarded-for"] || req.headers["x-real-ip"])) || "unknown")
    .split(",")[0].trim().slice(0, 64);
  const id = key + ":" + ip, now = Date.now();
  let b = buckets.get(id);
  if (!b || now - b.at > windowMs) { b = {at: now, n: 0}; buckets.set(id, b); }
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) if (now - v.at > windowMs) buckets.delete(k);
  }
  return ++b.n <= limit;
}
function getRoom(code, create) {
  let r = rooms.get(code);
  if (!r) {
    if (!create || rooms.size >= MAX_ROOMS) return null;
    r = {stateMsg:null, actions:[], actionSeq:0, guests:new Map(),
         hostAt:0, touched:Date.now(), waiters:new Set(),
         hostHash:"", session:"", epoch:0};
    rooms.set(code, r);
  }
  r.touched = Date.now();
  return r;
}
function peopleOf(r) {
  const cutoff = Date.now() - 30000;
  let n = 0;
  for (const [id, at] of r.guests) {
    if (at < cutoff) r.guests.delete(id); else n++;
  }
  return (r.hostAt && Date.now() - r.hostAt < 120000 ? 1 : 0) + n;
}
function wake(r) {
  for (const w of [...r.waiters]) { r.waiters.delete(w); w(); }
}
function snapshot(r, sinceAction, includeActions, country, countryIp) {
  return {
    ok:true,
    stateMsg: r.stateMsg ? {...r.stateMsg, people:peopleOf(r)} : null,
    people: peopleOf(r),
    actions: includeActions ? r.actions.filter(a => a.n > sinceAction) : [],
    actionSeq: r.actionSeq,
    epoch: r.epoch,
    session: r.session,
    hostAlive: Date.now() - r.hostAt < 120000,
    serverTs: Date.now(), country: country || "", ip: countryIp || ""
  };
}
// Optional authoritative chat/action store (feature flag, env only).
// Dormant until UPSTASH_REDIS_REST_URL/TOKEN are set; in-memory fallback.
async function redisCmd(args) {
  const url = process.env.UPSTASH_REDIS_REST_URL, token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  try {
    const r = await fetch(url, {method:"POST",
      headers:{Authorization:"Bearer " + token, "Content-Type":"application/json"},
      body:JSON.stringify(args)});
    const j = await r.json(); return j.result;
  } catch { return null; }
}
const hashSecret = s => crypto.createHash("sha256").update(String(s)).digest("hex");

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (!rateOk(req, "room", 600, 60000))
    return res.status(429).json({ok:false, error:"rate limited"});
  if (rooms.size > 200) {
    const cutoff = Date.now() - 1800000;
    for (const [code, r] of rooms) if (r.touched < cutoff && !r.waiters.size) rooms.delete(code);
  }
  if (req.method === "POST") {
    let body = req.body;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = null; } }
    if (!body || typeof body.code !== "string" || !CODE_RE.test(body.code))
      return res.status(400).json({ok:false, error:"bad code"});
    const r = getRoom(body.code, true);
    if (!r) return res.status(503).json({ok:false, error:"too many rooms"});
    if (body.kind === "state") {
      if (!body.state || body.state.code !== body.code ||
          typeof body.state.seq !== "number" || !Number.isFinite(body.state.seq) ||
          body.state.seq < 0 || body.state.seq > 1e9)
        return res.status(400).json({ok:false, error:"bad state"});
      if (JSON.stringify(body.state).length > MAX_STATE_BYTES)
        return res.status(413).json({ok:false, error:"state too large"});
      const secret = String(body.hostSecret || "");
      if (secret.length < 16 || secret.length > 128)
        return res.status(403).json({ok:false, error:"host secret required"});
      const hash = hashSecret(secret);
      const session = String(body.state.session || "").slice(0, 64);
      const hostStale = Date.now() - r.hostAt > 120000;
      if (r.hostHash && r.hostHash !== hash && !hostStale)
        return res.status(403).json({ok:false, error:"room owned by another host"});
      let changed = false;
      if (r.hostHash !== hash || (session && session !== r.session)) {
        r.actions = []; r.actionSeq = 0; r.epoch++;
        r.session = session; changed = true;
      }
      r.hostHash = hash;
      const prevSeq = r.stateMsg && r.stateMsg.state ? (r.stateMsg.state.seq || 0) : -1;
      const prevSession = r.stateMsg && r.stateMsg.state ? (r.stateMsg.state.session || "") : "";
      if (body.state.seq < prevSeq && session === prevSession)
        return res.status(200).json(snapshot(r, Number(body.sinceAction) || 0, true, req.headers["x-vercel-ip-country"], String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()));
      if (body.state.seq !== prevSeq) changed = true;
      r.hostAt = Date.now();
      r.stateMsg = {kind:"state", hostId:String(body.hostId || "").slice(0, 80),
                    ts:Date.now(), state:body.state};
      if (changed) wake(r);
      return res.status(200).json(snapshot(r, Number(body.sinceAction) || 0, true, req.headers["x-vercel-ip-country"], String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()));
    }
    if (body.kind === "hello" || body.kind === "action") {
      if (!rateOk(req, "action", 300, 60000))
        return res.status(429).json({ok:false, error:"rate limited"});
      const fromId = String(body.fromId || body.id || "").slice(0, 80);
      if (fromId) {
        if (body.bye) r.guests.delete(fromId);
        else if (r.guests.has(fromId) || r.guests.size < MAX_GUESTS)
          r.guests.set(fromId, Date.now());
      }
      let added = false;
      if (body.kind === "action" && body.action && body.id) {
        if (JSON.stringify(body.action).length > MAX_ACTION_BYTES)
          return res.status(413).json({ok:false, error:"action too large"});
        const session = String(body.session || "").slice(0, 64);
        if ((!r.session || session === r.session) &&
            !r.actions.some(a => a.id === body.id)) {
          r.actions.push({n:++r.actionSeq, id:String(body.id).slice(0, 80),
                          action:body.action, from:String(body.from || "").slice(0, 40),
                          fromId});
          if (r.actions.length > 60) r.actions = r.actions.slice(-60);
          added = true;
        }
      }
      if (added || body.bye) wake(r);
      return res.status(200).json(snapshot(r, Number(body.sinceAction) || 0, false, req.headers["x-vercel-ip-country"], String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()));
    }
    return res.status(400).json({ok:false, error:"bad kind"});
  }
  if (req.method === "GET") {
    const q = req.query || {};
    const code = String(q.code || "").toUpperCase();
    if (!CODE_RE.test(code)) return res.status(400).json({ok:false, error:"bad code"});
    const r = getRoom(code, false);
    if (!r) return res.status(200).json({ok:true, stateMsg:null, people:0,
      actions:[], actionSeq:0, epoch:0, session:"", hostAlive:false, serverTs:Date.now(), country:req.headers["x-vercel-ip-country"] || "", ip:String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()});
    const sinceSeq = Number(q.sinceSeq) || 0;
    const sinceAction = Number(q.sinceAction) || 0;
    const guestId = String(q.guestId || "").slice(0, 80);
    const touchGuest = () => {
      if (guestId && (r.guests.has(guestId) || r.guests.size < MAX_GUESTS))
        r.guests.set(guestId, Date.now());
    };
    touchGuest();
    const hasNew = () =>
      (r.stateMsg && ((r.stateMsg.state.seq || 0) > sinceSeq ||
        String(q.session || "") !== r.session)) ||
      r.actionSeq > sinceAction;
    if (!hasNew() && q.wait !== "0" && r.waiters.size < MAX_WAITERS) {
      await new Promise(resolve => {
        const done = () => { clearTimeout(t); r.waiters.delete(done); resolve(); };
        const t = setTimeout(done, 18000);
        r.waiters.add(done);
      });
    }
    touchGuest();
    const isHost = q.host === "1" && !!r.session && String(q.session || "") === r.session;
    return res.status(200).json(snapshot(r, sinceAction, isHost, req.headers["x-vercel-ip-country"], String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()));
  }
  return res.status(405).json({ok:false, error:"GET or POST"});
};
