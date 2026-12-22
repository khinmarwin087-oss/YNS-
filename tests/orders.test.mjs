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
await call("GET", "/api/admin/orders", OK);
const ins = (code, st, pay, t, created) => sql.prepare("INSERT INTO orders (voucher_code, customer_name, phone, items_json, total, status, payment_status, created_at) VALUES (?,?,?,?,?,?,?,?)").run(code, "M" + code, "0970000" + code.slice(1), "[]", t, st, pay, created);
const today = new Date(Date.now() + 390 * 60000).toISOString().slice(0, 10), yest = new Date(Date.now() + 390 * 60000 - 86400000).toISOString().slice(0, 10);
const at = (d) => d + " 06:00:00";   // UTC 06:00 = MMT 12:30 same day
for (let i = 0; i < 60; i++) ins("Y" + i, "Completed", "Paid", 1000, at(yest));
ins("T1", "Completed", "Paid", 5000, at(today)); ins("T2", "Completed", "Pending", 3000, at(today)); ins("T3", "Cancelled", "Pending", 9000, at(today));
ins("N1", "New", "Pending", 2000, at(today)); ins("P1", "Processing", "Paid", 2000, at(yest)); ins("R1", "Ready", "Paid", 2000, at(yest));
let r = await call("GET", `/api/admin/orders?tab=done&day=${today}&pageSize=50`, OK);
ok(r.j.total === 3 && r.j.orders.length === 3 && r.j.sum === 8000, "done+today: only today (3 orders, sum excl. cancelled = 8000) got " + r.j.total + "/" + r.j.sum);
r = await call("GET", `/api/admin/orders?tab=done&day=${yest}&pageSize=50`, OK);
ok(r.j.total === 60 && r.j.orders.length === 50 && r.j.hasMore === true, "done+yesterday: 60 total, 50 per page, hasMore");
r = await call("GET", `/api/admin/orders?tab=done&day=${yest}&pageSize=50&page=2`, OK);
ok(r.j.orders.length === 10 && r.j.hasMore === false, "page 2 has the remaining 10");
r = await call("GET", `/api/admin/orders?tab=new&day=${today}`, OK);
ok(r.j.total === 1 && r.j.counts.new === 1 && r.j.counts.cooking === 1 && r.j.counts.ready === 1 && r.j.counts.newMaxId > 0, "active tabs ignore day; counts ok");
ok(r.j.counts.done === 3 && r.j.counts.unpaid === 2, "counts: done for selected day=3, unpaid(all days, excl cancelled)=2 got " + r.j.counts.done + "/" + r.j.counts.unpaid);
r = await call("GET", `/api/admin/orders?tab=all&pay=unpaid&pageSize=50`, OK);
ok(r.j.total === 2 && r.j.orders.every((o) => o.payment_status !== "Paid" && o.status !== "Cancelled"), "unpaid across all days, no cancelled");
r = await call("GET", `/api/admin/orders?search=Y5&tab=done&day=${today}&pageSize=50`, OK);
ok(r.j.total >= 1 && r.j.orders.some((o) => o.voucher_code === "Y5"), "search ignores day/tab");
r = await call("GET", "/api/admin/orders?pageSize=5", OK); ok(r.j.ok && r.j.orders.length === 5 && r.j.counts === null, "legacy call still works");
console.log(fails ? "FAILED" : "ALL PASSED"); fs.unlinkSync(tmp);
