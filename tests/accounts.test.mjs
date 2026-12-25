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
await call("GET", "/api/admin/visitors", OK); await call("GET", "/api/admin/accounts", OK);
const today = new Date(Date.now() + 390 * 60000).toISOString().slice(0, 10);
const now = Math.floor(Date.now() / 1000);
sql.prepare("INSERT INTO users (id,phone,name,email,address) VALUES (1,'959111222333','Aye','a@x.com','Yangon'),(2,'g123','Bo','b@x.com','')").run();
sql.prepare("UPDATE users SET google_sub='sub' WHERE id=2").run();
sql.prepare("INSERT INTO user_shops (user_id,shop_id,first_day,last_day,logins,last_login_at,last_logout_at) VALUES (1,1,?,?,3,?,0),(2,1,'2020-01-01',?,1,?,?)").run(today, today, now - 60, today, now - 500, now - 100);
const enc = new TextEncoder();
const hx = async (s, m) => { const k = await crypto.subtle.importKey("raw", enc.encode(s), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]); return [...new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(m)))].map((b) => b.toString(16).padStart(2, "0")).join(""); };
const body = btoa(JSON.stringify({ u: 1, e: Date.now() + 1e7 })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const tok = body + "." + await hx(OK, "user-token|" + body);
let r = await call("GET", "/api/admin/accounts", OK); console.log(r.s, JSON.stringify(r.j).slice(0,300));
ok(r.j.counts.total === 2 && r.j.counts.signedIn === 1, "counts " + JSON.stringify(r.j.counts));
const A = Object.fromEntries(r.j.accounts.map((a) => [a.id, a]));
ok(A[1].phone === "09111222333" && A[1].state === "in" && A[2].phone === "" && A[2].state === "out" && A[2].google, "phone/state/google");
r = await call("GET", "/api/admin/accounts?filter=new", OK); ok(r.j.accounts.length === 1 && r.j.accounts[0].id === 1, "new filter");
r = await call("GET", "/api/admin/accounts?q=Bo", OK); ok(r.j.accounts.length === 1 && r.j.accounts[0].id === 2, "search");
r = await call("GET", "/api/admin/accounts"); ok(r.s === 401 || r.s === 403, "needs admin " + r.s);
r = await call("POST", "/api/auth/logout", null, {}, { Authorization: "Bearer " + tok }); console.log("logout", r.s);
r = await call("GET", "/api/admin/accounts?filter=online", OK);
ok(r.j.accounts.length === 0, "after logout none online (" + r.j.accounts.length + ")");
r = await call("GET", "/api/admin/accounts", OK); ok(r.j.accounts.find((a) => a.id === 1).state === "out", "user1 out");
console.log(fails ? "FAILS " + fails : "ALL PASS"); fs.unlinkSync(tmp); process.exit(fails ? 1 : 0);
