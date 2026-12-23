// Integration test — Node 22 (node:sqlite) ဖြင့် D1 အတု ပြုလုပ်ပြီး Worker ကို တိုက်ရိုက် စမ်းသည်
// run: node --no-warnings tests/security.test.mjs
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
const tmp = new URL("./.worker.tmp.mjs", import.meta.url);
fs.writeFileSync(tmp, fs.readFileSync(new URL("../worker.js", import.meta.url), "utf8").replace(`"./ai.js"`, `"../ai.js"`).replace(`"./auth.js"`, `"../auth.js"`).replace(`"./idps.js"`, `"../idps.js"`).replace(`"./dinger.js"`, `"../dinger.js"`).replace(`"./track.js"`, `"../track.js"`));
const { default: W } = await import(tmp.href);
const sql = new DatabaseSync(":memory:");
const fix = (v) => (typeof v === "boolean" ? (v ? 1 : 0) : v === undefined ? null : v);
const DB = {
  prepare(q) {
    let args = [];
    const st = { bind: (...a) => { args = a.map(fix); return st; },
      run: async () => { const r = sql.prepare(q).run(...args); return { success: true, meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } }; },
      first: async () => sql.prepare(q).get(...args) || null,
      all: async () => ({ results: sql.prepare(q).all(...args) }),
      _x: () => sql.prepare(q).run(...args) };
    return st;
  },
  async batch(sts) { for (const s of sts) await s.run(); return []; },
  async exec(q) { sql.exec(q); },
};
const env = { DB, ADMIN_KEY: "owner-key-0123456789abcdef", CHAT_ID: "1", RATE_OFF: "1" };
const ctx = { waitUntil: (p) => p };
let fails = 0;
const ok = (c, m) => { console.log((c ? "  ✅ " : "  ❌ ") + m); if (!c) fails++; };
async function call(method, path, key, body, extra = {}) {
  const r = await W.fetch(new Request("https://x.test" + path, { method, headers: { "Content-Type": "application/json", ...(key ? { "X-Admin-Key": key } : {}), ...extra }, body: body ? JSON.stringify(body) : undefined }), env, ctx);
  let j = null; try { j = await r.clone().json(); } catch (_) {}
  return { s: r.status, j, r };
}
const OK = env.ADMIN_KEY;
console.log("1) Owner + session token");
await call("GET", "/api/admin/ping", OK);
await call("GET", "/api/admin/visitors", OK);
const today = new Date(Date.now() + 390 * 60000).toISOString().slice(0, 10), yest = new Date(Date.now() + 390 * 60000 - 86400000).toISOString().slice(0, 10);
const nowS = Math.floor(Date.now() / 1000);
const iv = (day, vid, dtype, src, la) => sql.prepare("INSERT INTO site_visits (shop_id, day, vid, hits, source, device, page, last_at, dtype, browser, os, city) VALUES (1,?,?,2,?,?,?,?,?,?,?,?)").run(day, vid, src, dtype === "Desktop" ? "PC/Other" : "Android", "home", la, dtype, "Chrome", dtype === "Desktop" ? "Windows 10" : "Android 10", "Yangon");
iv(today, "a", "Mobile", "Facebook", nowS - 100); iv(today, "b", "Mobile", "Direct", nowS - 200); iv(today, "c", "Desktop", "Direct", nowS - 300);
iv(yest, "a", "Mobile", "Facebook", nowS - 90000); iv(yest, "d", "Mobile", "Google", nowS - 90100);
let r = await call("GET", `/api/admin/visitors?day=${today}`, OK);
ok(r.j.unique === 3 && r.j.views === 6 && r.j.prevUnique === 2 && r.j.visits.length === 3, "day=today: 3 visitors, prev day 2, list only that day");
ok(r.j.devices.find((x) => x.k === "Mobile").c === 2 && r.j.devices.find((x) => x.k === "Desktop").c === 1, "day devices scoped");
ok(r.j.sources.find((x) => x.k === "Direct").c === 2 && r.j.visits[0].at > r.j.visits[2].at, "day sources scoped; list newest first");
r = await call("GET", `/api/admin/visitors?day=${yest}`, OK);
ok(r.j.unique === 2 && r.j.visits.length === 2 && r.j.sources.every((x) => x.k !== "Direct"), "day=yesterday only yesterday");
ok(r.j.series.length >= 2, "14-day series present");
r = await call("GET", "/api/admin/visitors?days=7", OK); ok(r.j.today && r.j.recent, "legacy call intact");
// funnel scoped to a day
const t0 = Math.floor(Date.parse(today + "T00:00:00Z") / 1000) - 390 * 60;
await call("GET", "/api/admin/analytics/funnel?days=1", OK);
sql.exec(`INSERT INTO track_sessions (shop_id, sid, device, first_at, last_at) VALUES (1,'s1','Mobile',${t0 + 100},${t0 + 200}),(1,'s2','Mobile',${t0 - 5000},${t0 - 4900})`);
r = await call("GET", `/api/admin/analytics/funnel?day=${today}`, OK);
ok(r.j.funnel.visits === 1 && r.j.prev.visits === 1, "funnel day=today: only today's session (1), prev day 1 (got " + r.j.funnel.visits + "/" + r.j.prev.visits + ")");
console.log(fails ? "FAILED" : "ALL PASSED"); fs.unlinkSync(tmp);
