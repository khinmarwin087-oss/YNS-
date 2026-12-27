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
await call("GET", "/api/admin/orders", OK);
const day = (n) => new Date(Date.now() + 390 * 60000 + n * 86400000).toISOString().slice(0, 10);
sql.prepare("INSERT INTO products (name, price, available, stock, daily_stock) VALUES ('ကြက်ကင်', 5000, 1, 0, 0)").run();
const send = (date, nm = "A", extra = {}) => call("POST", "/api/send-order", null, { name: nm, phone: "0977000" + Math.floor(Math.random() * 9000 + 1000), date, time: "12:00", items: [{ id: 1, qty: 2 }], ...extra });
let r = await send("ဒီနေ့"); ok(r.s === 200 && r.j.ok, "today order " + r.s + JSON.stringify(r.j).slice(0, 120));
r = await send(day(3)); ok(r.j.ok, "future order ok");
r = await send(day(3), "B"); ok(r.j.ok, "2nd future order");
r = await send(day(5)); ok(r.j.ok, "day+5 order");
r = await send(day(-4)); ok(r.j.ok, "past date → treated as today");
r = await send(day(200)); ok(r.s === 400, "too far ahead rejected " + r.s);
const rows = sql.prepare("SELECT pickup_day d, COUNT(*) c FROM orders GROUP BY d").all();
ok(rows.find((x) => x.d === day(3)).c === 2 && rows.find((x) => x.d === day(0)).c === 2, "pickup_day stored: " + JSON.stringify(rows));
r = await call("GET", "/api/admin/orders?tab=new&pageSize=50", OK);
ok(r.j.total === 2 && r.j.counts.pre === 3 && r.j.counts.new === 2, "NEW tab hides future (2) ; pre count 3 → " + r.j.total + "/" + r.j.counts.pre);
r = await call("GET", "/api/admin/orders?tab=pre&pageSize=50", OK);
ok(r.j.total === 3 && r.j.orders[0].pday === day(3), "pre tab 3 orders sorted by day");
r = await call("GET", `/api/admin/orders?tab=pre&pickday=${day(5)}`, OK); ok(r.j.total === 1, "pickday filter");
r = await call("GET", "/api/admin/preorders", OK);
const d3 = r.j.days.find((x) => x.day === day(3));
ok(r.j.ok && d3.orders === 2 && d3.total === 20000 && d3.items[0].qty === 4, "summary: 2 orders, 20000, 4 items " + JSON.stringify(d3));
r = await call("POST", "/api/admin/app-settings", OK, { pre_cap: 2 }); ok(r.j && r.j.ok !== false, "set cap");
r = await send(day(3), "C"); ok(r.s === 409 && r.j.full, "cap full → 409 " + r.s);
r = await send(day(4), "D"); ok(r.j.ok, "other day still ok");
r = await call("POST", "/api/admin/app-settings", OK, { pre_cap: 0 }); r = await send(day(3), "E"); ok(r.j.ok, "cap off");
r = await call("GET", "/api/admin/orders?search=" + "097", OK); ok(r.j.ok, "search works");
console.log(fails ? "FAILED" : "ALL PASSED"); fs.unlinkSync(tmp);
