// Core tests: node test.js
const assert = require("assert");
const fs = require("fs");
const vm = require("vm");

// Pure frontend functions (file guards DOM code behind typeof document).
const ctx = {console, URL, Set, Map, Date, Math, JSON, Number, String, Array, Object};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(__dirname + "/app.js", "utf8"), ctx);

assert.strictEqual(ctx.parseLink("https://youtu.be/aqz-KE-bpKQ").id, "aqz-KE-bpKQ");
assert.strictEqual(ctx.parseLink("https://vkvideo.ru/video-123_456").id, "-123_456");
assert.notStrictEqual(ctx.parseLink("https://notyoutube.com/watch?v=aqz-KE-bpKQ").hosting, "youtube");
assert.strictEqual(ctx.parseLink("https://music.youtube.com/watch?v=aqz-KE-bpKQ").id, "aqz-KE-bpKQ");
assert.ok(ctx.titleMatchScore("Big Buck Bunny", "Big Buck Bunny 4K Official") >= 0.5);
// Streams: Twitch clip is not a live channel; VOD embed needs v-prefix + muted.
assert.strictEqual(ctx.parseLink("https://www.twitch.tv/somechan/clip/FancySlug-123").kind, "clip");
assert.ok(ctx.embedUrl({hosting:"twitch", id:"12345", kind:"vod"}, {parent:"utubs.github.io", autoplay:true}).includes("video=v12345"));
assert.ok(ctx.embedUrl({hosting:"twitch", id:"chan", kind:"live"}, {parent:"utubs.github.io", autoplay:true}).includes("muted=true"));
assert.ok(ctx.embedUrl({hosting:"kick", id:"chan", kind:"live"}, {autoplay:true}).includes("muted=true"));
// Transport regression (counter-agent BLOCK 2026-12-27): guest enforce must
// seek to current roomPos while playing, and sig must include anchorAt.
const appSrc = fs.readFileSync(__dirname + "/app.js", "utf8");
assert.ok(appSrc.includes('embedApi(v.hosting, "seek", S.playing ? roomPos(Date.now()) : S.anchorPos)'));
assert.ok(appSrc.includes('S.anchorPos.toFixed(1) + "|" + S.anchorAt'));
assert.ok(ctx.titleMatchScore("Big Buck Bunny", "Big Buck Bunny Trailer") < 0.5);
// ReDoS regression: hostile long text must stay fast.
const t0 = Date.now();
ctx.extractStreamLinks("x".repeat(200000), "https://example.com/");
assert.ok(Date.now() - t0 < 1000, "extractStreamLinks too slow");
assert.strictEqual(
  ctx.extractStreamLinks('<a href="https://a.b/c.mp4">x</a>', "https://a.b/")[0].url,
  "https://a.b/c.mp4");

// Backend handler: host secret, session replay, action size, seq poisoning.
const handler = require(__dirname + "/api/room.js");
function mockRes() {
  return {headers:{}, code:0, body:null,
    setHeader(k,v){this.headers[k]=v;},
    status(c){this.code=c; return this;},
    json(b){this.body=b; return this;},
    end(){return this;}};
}
async function call(method, body, query) {
  const res = mockRes();
  await handler({method, body, query:query||{}, headers:{"x-forwarded-for":"1.2.3.4"}}, res);
  return res;
}
(async () => {
  const code = "TEST42", secret = "s".repeat(32);
  let r = await call("POST", {code, kind:"state", hostSecret:secret,
    state:{code, session:"sess1", seq:5, video:{title:"real"}}});
  assert.strictEqual(r.code, 200);
  // Attacker without secret cannot overwrite.
  r = await call("POST", {code, kind:"state", hostSecret:"x".repeat(32),
    state:{code, session:"evil", seq:1000000, video:{title:"POISON"}}});
  assert.strictEqual(r.code, 403);
  // No secret at all.
  r = await call("POST", {code, kind:"state", state:{code, seq:9}});
  assert.strictEqual(r.code, 403);
  // Guest action in session, then new session must not replay it.
  r = await call("POST", {code, kind:"action", id:"a1", session:"sess1",
    action:{type:"chat", text:"hi"}, fromId:"g1"});
  assert.strictEqual(r.code, 200);
  r = await call("POST", {code, kind:"state", hostSecret:secret, sinceAction:0,
    state:{code, session:"sess2", seq:1}});
  assert.strictEqual(r.body.actions.length, 0, "old session action replayed");
  // Oversize action rejected.
  r = await call("POST", {code, kind:"action", id:"a2", session:"sess2",
    action:{type:"chat", text:"x".repeat(5000)}, fromId:"g1"});
  assert.strictEqual(r.code, 413);
  // Heartbeat same seq does not wake / stale seq ignored.
  r = await call("POST", {code, kind:"state", hostSecret:secret,
    state:{code, session:"sess2", seq:1}});
  assert.strictEqual(r.code, 200);
  // Empty session must not bypass session binding; host actions need session.
  r = await call("POST", {code, kind:"action", id:"a3", session:"",
    action:{type:"chat", text:"bypass"}, fromId:"g2"});
  r = await call("GET", null, {code, wait:"0", host:"1"});
  assert.strictEqual(r.body.actions.length, 0, "host=1 without session leaked actions");
  r = await call("GET", null, {code, wait:"0", host:"1", session:"sess2"});
  assert.strictEqual(r.body.actions.length, 0, "empty-session action was accepted");
  r = await call("GET", null, {code, wait:"0"});
  assert.strictEqual(r.body.stateMsg.state.seq, 1);
  assert.strictEqual(r.headers["Cache-Control"], "no-store");
  console.log("all tests passed");
})().catch(e => { console.error(e); process.exit(1); });
