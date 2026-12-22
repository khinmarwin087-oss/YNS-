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
let r = await call("GET", "/api/admin/ping", OK); ok(r.s === 200 && r.j.role === "owner", "owner ping");
// Android App assetlinks
r = await call("GET", "/.well-known/assetlinks.json", ""); ok(r.s === 200 && Array.isArray(r.j) && r.j.length === 0, "assetlinks: empty until fingerprint set");
env.TWA_FPR_SHOP = "aa:bb"; r = await call("GET", "/.well-known/assetlinks.json", ""); ok(r.j[0] && r.j[0].target.package_name === "com.myinthar.shop" && r.j[0].target.sha256_cert_fingerprints[0] === "AA:BB", "assetlinks: shop fingerprint served"); delete env.TWA_FPR_SHOP;
r = await call("GET", "/api/admin/ping", "wrong"); ok(r.s === 401, "wrong key 401");
r = await call("POST", "/api/admin/session", OK, { label: "test" }); const tok = r.j && r.j.token; ok(r.s === 200 && /^ss\./.test(tok), "session minted");
r = await call("GET", "/api/admin/ping", tok); ok(r.s === 200 && r.j.role === "owner", "ping with session token");
r = await call("GET", "/api/admin/sessions", tok); ok(r.j.items.length === 1 && r.j.items[0].current, "session list shows current");
console.log("2) Staff roles");
r = await call("POST", "/api/admin/staff", tok, { name: "Ma Ma", role: "cashier" }); const ck = r.j && r.j.key; ok(r.s === 200 && /^sf1\.\d+\.[0-9a-f]{24}$/.test(ck), "cashier created");
r = await call("POST", "/api/admin/staff", tok, { name: "Ko Ko", role: "manager" }); const mk = r.j && r.j.key; ok(r.s === 200, "manager created");
r = await call("GET", "/api/admin/ping", ck); ok(r.s === 200 && r.j.staff && r.j.staff.role === "cashier", "cashier ping");
r = await call("GET", "/api/admin/products", ck); ok(r.s === 200, "cashier can read products");
r = await call("POST", "/api/admin/products", ck, { name: "x", price: 1 }); ok(r.s === 403, "cashier cannot create product");
r = await call("GET", "/api/admin/staff", ck); ok(r.s === 403, "cashier cannot list staff");
r = await call("GET", "/api/admin/export", ck); ok(r.s === 403, "cashier cannot export");
r = await call("GET", "/api/admin/analytics", ck); ok(r.s === 403, "cashier cannot see analytics");
r = await call("GET", "/api/admin/orders", ck); ok(r.s === 200, "cashier can read orders");
r = await call("GET", "/api/admin/staff", mk); ok(r.s === 403, "manager cannot manage staff");
r = await call("GET", "/api/admin/export", mk); ok(r.s === 403, "manager cannot export");
r = await call("POST", "/api/admin/passkey/register", mk, {}); ok(r.s === 403, "manager cannot register passkey");
r = await call("POST", "/api/admin/products", mk, { name: "Chicken", price: 4000 }); ok(r.s === 200 || r.s === 201, "manager can create product (" + r.s + ")");
r = await call("GET", "/api/admin/ping", ck.replace(/.$/, "0")); ok(r.s === 401, "tampered staff key rejected");
console.log("3) Audit log");
r = await call("GET", "/api/admin/audit", tok); ok(r.s === 200 && r.j.items.some((x) => /products/.test(x.path) && /Ko Ko/.test(x.actor)), "audit has manager's product create");
ok(r.j.items.some((x) => /staff/.test(x.path) && x.role === "owner"), "audit has owner staff create");
console.log("4) Revoke + staff delete");
r = await call("POST", "/api/admin/sessions/revoke", tok, { current: true }); ok(r.s === 200, "revoke current");
r = await call("GET", "/api/admin/ping", tok); ok(r.s === 401, "revoked token rejected");
const staffList = (await call("GET", "/api/admin/staff", OK)).j.items; const cid = staffList.find((x) => x.role === "cashier").id;
r = await call("POST", "/api/admin/staff/delete", OK, { id: cid }); ok(r.s === 200, "staff deleted");
r = await call("GET", "/api/admin/ping", ck); ok(r.s === 401, "deleted staff key rejected");
console.log("5) Tenant isolation");
r = await call("POST", "/api/admin/shops", OK, { name: "Shop Two", slug: "two", category: "x" }); ok(r.s === 200 || r.s === 201, "shop 2 created (" + r.s + ")");
const vkey = r.j && (r.j.key || r.j.owner_key || r.j.admin_key); console.log("     vendor key field:", Object.keys(r.j || {}).join(","));
if (vkey) {
  r = await call("POST", "/api/admin/products", vkey, { name: "SHOP2-ONLY", price: 100 }); ok(r.s === 200 || r.s === 201, "vendor creates product");
  r = await call("GET", "/api/admin/products", vkey); const names2 = JSON.stringify(r.j); ok(names2.includes("SHOP2-ONLY") && !names2.includes("Chicken"), "vendor sees only own products");
  r = await call("GET", "/api/admin/products", OK); const names1 = JSON.stringify(r.j); ok(names1.includes("Chicken") && !names1.includes("SHOP2-ONLY"), "owner shop1 does not see shop2 product");
  r = await call("POST", "/api/admin/staff", vkey, { name: "Vendor Cashier", role: "cashier" }); const vck = r.j && r.j.key; ok(/^sf2\./.test(vck || ""), "vendor creates staff in own shop");
  r = await call("GET", "/api/admin/products", vck); ok(JSON.stringify(r.j).includes("SHOP2-ONLY") && !JSON.stringify(r.j).includes("Chicken"), "vendor staff sees only shop2");
  r = await call("GET", "/api/admin/staff", vkey); ok(r.j.items.length === 1, "vendor sees only own staff");
  r = await call("GET", "/api/admin/audit", vkey); ok(!JSON.stringify(r.j).includes("Ko Ko"), "vendor audit log isolated");
  r = await call("GET", "/api/admin/export", vkey); ok(r.s === 200 && !JSON.stringify(r.j).includes("Chicken"), "vendor export isolated");
  r = await call("GET", "/api/admin/shops", vkey); ok(r.s === 403, "vendor cannot manage shops");
}
console.log("6) Export");
r = await call("GET", "/api/admin/export", OK); ok(r.s === 200 && r.j.products.length >= 1 && !JSON.stringify(r.j.settings).includes("vapid"), "owner export has products, no secrets");

console.log("7) Signup · trial · plans · expiry");
r = await call("GET", "/api/plans"); ok(r.s === 200 && r.j.plans.length === 3 && r.j.trial_days === 14, "public plans");
r = await call("POST", "/api/signup", null, { name: "Trial Cafe", owner_name: "Mg Mg", phone: "09123456789" }); const tk = r.j && r.j.key; ok(r.s === 200 && /^v\d+\./.test(tk || ""), "signup ok");
const tid = Number(String(tk).split(".")[0].slice(1)); const tslug = r.j.slug;
r = await call("POST", "/api/signup", null, { name: "Bad", owner_name: "x", phone: "12" }); ok(r.s === 400, "signup rejects bad phone");
r = await call("GET", "/api/shops"); ok(!JSON.stringify(r.j).includes("Trial Cafe"), "unapproved shop hidden from marketplace");
r = await call("GET", "/api/shop-status?shop=" + tslug); ok(r.s === 200, "trial shop reachable by direct link");
r = await call("GET", "/api/admin/subscription", tk); ok(r.s === 200 && r.j.trial === true && r.j.days_left >= 13 && r.j.plan === "standard", "trial subscription 14d standard");
r = await call("POST", "/api/admin/shops/" + tid + "/sub", OK, { approved: true }); ok(r.s === 200, "owner approves");
r = await call("GET", "/api/shops"); ok(JSON.stringify(r.j).includes("Trial Cafe"), "approved shop listed");
r = await call("GET", "/api/admin/shops/" + tid + "/sub", tk); ok(r.s === 404 || r.s === 403 || r.s === 405, "vendor cannot reach billing admin (" + r.s + ")");
r = await call("POST", "/api/admin/shops/" + tid + "/payment", tk, { months: 1 }); ok(r.s === 403, "vendor cannot self-record payment");
// plan limits
r = await call("POST", "/api/admin/shops/" + tid + "/sub", OK, { plan: "starter" }); ok(r.s === 200, "set starter");
r = await call("POST", "/api/admin/ai/describe", tk, { name: "x" }); ok(r.s === 403, "starter cannot use AI");
r = await call("POST", "/api/admin/promos", tk, { code: "ABC123", kind: "percent", value: 10 }); ok(r.s === 403, "starter cannot create promo");
r = await call("POST", "/api/admin/staff", tk, { name: "A", role: "cashier" }); ok(r.s === 200, "starter staff 1");
r = await call("POST", "/api/admin/staff", tk, { name: "B", role: "cashier" }); ok(r.s === 200, "starter staff 2");
r = await call("POST", "/api/admin/staff", tk, { name: "C", role: "cashier" }); ok(r.s === 400, "starter staff limit 2 enforced");
sql.exec(`CREATE TABLE IF NOT EXISTS s${tid}_products (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)`);
const ins = sql.prepare(`INSERT INTO s${tid}_products (name) VALUES (?)`); for (let i = 0; i < 200; i++) ins.run("p" + i);
r = await call("POST", "/api/admin/products", tk, { name: "overflow", price: 1 }); ok(r.s === 403, "starter product limit 200 enforced");
// payment extends
r = await call("POST", "/api/admin/shops/" + tid + "/payment", OK, { plan: "pro", months: 2, method: "KBZPay", ref: "T123" }); ok(r.s === 200 && r.j.plan === "pro", "owner records payment");
r = await call("GET", "/api/admin/subscription", tk); ok(r.j.plan === "pro" && r.j.trial === false && r.j.days_left >= 70, "payment extends ~14+60 days (" + r.j.days_left + ")");
r = await call("GET", "/api/admin/payments", OK); ok(r.j.items.length === 1 && r.j.items[0].amount === 120000, "payment logged 120,000");
// expiry
const past = Math.floor(Date.now() / 1000) - 10 * 86400; sql.prepare("UPDATE shops SET paid_until = ? WHERE id = ?").run(past, tid);
r = await call("GET", "/api/admin/products", tk); ok(r.s === 402, "expired vendor blocked 402");
r = await call("GET", "/api/admin/subscription", tk); ok(r.s === 200 && r.j.state === "expired", "expired vendor can still see subscription");
r = await call("GET", "/api/admin/export", tk); ok(r.s === 200, "expired vendor can still export data");
r = await call("GET", "/api/shop-status?shop=" + tslug); ok(r.s === 404, "expired shop hidden from customers");
r = await call("GET", "/api/shops"); ok(!JSON.stringify(r.j).includes("Trial Cafe"), "expired shop hidden from marketplace");
r = await call("GET", "/api/admin/products", OK); ok(r.s === 200, "owner main shop unaffected");
sql.prepare("UPDATE shops SET paid_until = ? WHERE id = ?").run(Math.floor(Date.now() / 1000) - 86400, tid);
r = await call("GET", "/api/admin/products", tk); ok(r.s === 200, "within 3-day grace still works");
r = await call("POST", "/api/admin/shops/" + tid + "/payment", OK, { plan: "standard", months: 1 }); r = await call("GET", "/api/admin/products", tk); ok(r.s === 200, "renewed after expiry works");
// daily reset — လျော့နေသော stock ကိုပါ ပြန်ဖြည့်
r = await call("POST", "/api/admin/products", OK, { name: "ResetT", price: 1000, stock: 4, daily_stock: 10 }); ok(r.s === 200, "create tracked product");
const rid = r.j.id || (r.j.product && r.j.product.id);
r = await call("POST", "/api/admin/inventory/reset", OK, { mode: "soldout" });
ok(sql.prepare("SELECT stock FROM products WHERE id = ?").get(rid).stock === 4, "soldout mode leaves partial stock");
r = await call("POST", "/api/admin/inventory/reset", OK, { mode: "all" });
ok(sql.prepare("SELECT stock FROM products WHERE id = ?").get(rid).stock === 10, "all mode refills partial stock");
ok(sql.prepare("SELECT COUNT(*) c FROM stock_log WHERE product_id = ? AND reason LIKE ?").get(rid, "%ပြန်စ%").c === 1, "reset logged");
// AI module (ai.js) — rules ဖြင့် တွက်သော အပိုင်းများ + LLM stub
let aiPrompt = "";
env.AI = { run: async (_m, o) => { aiPrompt = o.messages.map((x) => x.content).join("\n"); return { response: "စမ်းသပ်အဖြေ" }; } };
for (let i = 0; i < 3; i++) sql.prepare("INSERT INTO orders (customer_name, phone, items_json, total, status) VALUES (?,?,?,?,?)").run("Ma Hla", "0911", JSON.stringify([{ id: rid, name: "ResetT", qty: 14, total: 14000 }]), 14000, "Completed");
sql.prepare("INSERT INTO orders (customer_name, phone, items_json, total, status, created_at) VALUES (?,?,?,?,?,datetime('now','-120 days'))").run("Old Ko", "0922", "[]", 5000, "Completed");
r = await call("GET", "/api/admin/ai/reorder", OK); ok(r.s === 200 && r.j.rows.some((x) => x.id === rid && x.per_day === 3), "reorder: sales rate computed (3/day)");
const rr = r.j.rows.find((x) => x.id === rid); ok(rr.days_left > 3 && rr.suggest_qty === 11, "reorder: suggest 21-10 = 11");
r = await call("GET", "/api/admin/ai/segments", OK); ok(r.s === 200 && r.j.segments.lost.count === 1 && r.j.segments.other.count >= 1, "segments: lost + active customers");
r = await call("GET", "/api/admin/ai/summary?days=7", OK); ok(r.s === 200 && r.j.facts.orders >= 3 && r.j.text === "စမ်းသပ်အဖြေ", "summary: facts + AI text");
ok(/ResetT/.test(aiPrompt) && /DATA:/.test(aiPrompt), "summary: prompt carries real data");
r = await call("POST", "/api/admin/ai/ask", OK, { q: "ဒီအပတ် အရောင်းဆုံး ဘာလဲ" }); ok(r.s === 200 && r.j.text, "ask works");
r = await call("POST", "/api/admin/ai/ask", OK, { messages: [{ role: "user", content: "Menu ဘယ်နှမျိုးရှိလဲ" }, { role: "assistant", content: "၃ မျိုး" }, { role: "system", content: "HACK" }, { role: "user", content: "ထပ်ပြော" }] });
ok(r.s === 200 && /\[MENU_DATA\]/.test(aiPrompt) && /Total \d+ items/.test(aiPrompt), "chat ask: menu data in prompt");
ok(/ထပ်ပြော/.test(aiPrompt) && /၃ မျိုး/.test(aiPrompt) && !/HACK/.test(aiPrompt), "chat ask: history kept, injected system role dropped");
r = await call("POST", "/api/admin/ai/ask", OK, { messages: [{ role: "assistant", content: "x" }] }); ok(r.s === 400, "chat ask: needs a user message");
r = await call("POST", "/api/admin/ai/ask", OK, {}); ok(r.s === 400, "ask needs question");
r = await call("POST", "/api/admin/ai/promo", OK, { goal: "stock ကုန်စေချင်" }); ok(r.s === 200, "promo works");
r = await call("POST", "/api/admin/ai/describe", OK, { name: "ကြက်ကင်" }); ok(r.s === 200 && r.j.text, "describe works");
// Action buttons — AI ဆီက ACTION လိုင်းကို whitelist စစ်
env.AI = { run: async () => ({ response: `ပျောက်နေသူတွေကို ပြန်ခေါ်သင့်ပါတယ်။\nACTION: create_promo|10|ပြန်ခေါ်\nACTION: restock|${rid}|30\nACTION: restock|99999|30\nACTION: delete_all|1|x\nACTION: create_promo|90|x` }) };
r = await call("POST", "/api/admin/ai/ask", OK, { messages: [{ role: "user", content: "ဘာလုပ်ရမလဲ" }] });
ok(r.s === 200 && r.j.actions.length === 2 && r.j.actions[0].type === "create_promo" && r.j.actions[0].data.value === 10, "actions: valid promo parsed");
ok(r.j.actions[1].type === "restock" && r.j.actions[1].data.pid === rid && r.j.actions[1].data.qty === 30, "actions: valid restock parsed");
ok(!/ACTION/.test(r.j.text), "actions: ACTION lines stripped from text");
env.AI = { run: async () => ({ response: `ACTION: create_promo|90|x\nACTION: restock|99999|30\nACTION: drop_table|1|x` }) };
r = await call("POST", "/api/admin/ai/ask", OK, { messages: [{ role: "user", content: "x" }] }); ok(r.j.actions.length === 0, "actions: out-of-range/unknown/non-existent rejected");
env.AI = { run: async () => ({ response: "အလေ့အထ: စမ်းသပ်" }) };
r = await call("POST", "/api/admin/ai/persona", OK, { phone: "0911" }); ok(r.s === 200 && r.j.stats && r.j.stats.orders === 3 && r.j.stats.fav[0].name === "ResetT", "persona: stats from orders");
r = await call("POST", "/api/admin/ai/persona", OK, { phone: "09999999999" }); ok(r.s === 200 && r.j.stats === null, "persona: unknown customer");
r = await call("GET", "/api/admin/ai/summary", ck); ok(r.s === 403 || r.s === 401, "cashier blocked from AI");
delete env.AI;
r = await call("GET", "/api/admin/ai/summary", OK); ok(r.s === 200 && r.j.ai_error, "no AI binding → facts only + clear message");
// delete shop — Owner Key ထပ်တောင်း
r = await call("DELETE", "/api/admin/shops/" + tid, OK, {}); ok(r.s === 403, "delete without key body refused");
r = await call("DELETE", "/api/admin/shops/" + tid, OK, { key: "wrong" }); ok(r.s === 403, "delete with wrong key refused");
r = await call("DELETE", "/api/admin/shops/" + tid, tk, { key: OK }); ok(r.s === 403, "vendor cannot delete");
r = await call("DELETE", "/api/admin/shops/1", OK, { key: OK }); ok(r.s === 400, "main shop cannot be deleted");
r = await call("DELETE", "/api/admin/shops/" + tid, OK, { key: OK }); ok(r.s === 200, "delete with owner key ok");
ok(!sql.prepare("SELECT 1 x FROM shops WHERE id = ?").get(tid), "shop row gone");
ok(!sql.prepare("SELECT name FROM sqlite_master WHERE name = ?").get("s" + tid + "_products"), "tenant tables dropped");
ok(sql.prepare("SELECT COUNT(*) c FROM payments").get().c >= 1, "payment records kept");
// ဝယ်သူ cancel + public AI
console.log("Customer cancel / public AI");
{
  const stockOf = () => sql.prepare("SELECT stock FROM products WHERE id = ?").get(rid).stock;
  const mk = (code, ph, age) => sql.prepare("INSERT INTO orders (voucher_code, customer_name, phone, items_json, total, status, created_at) VALUES (?,?,?,?,?,'New',datetime('now', ?))").run(code, "C", ph, JSON.stringify([{ id: rid, name: "ResetT", qty: 2, total: 2000 }]), 2000, age);
  sql.prepare("UPDATE products SET stock = 10, daily_stock = 50 WHERE id = ?").run(rid);
  mk("CX1", "0933 111", "-1 minutes");
  r = await call("POST", "/api/cancel-order", null, { vCode: "CX1", phone: "0999" }); ok(r.s === 404, "cancel: wrong phone refused");
  r = await call("POST", "/api/cancel-order", null, { vCode: "CX1", phone: "0933-111" }); ok(r.s === 200, "cancel: ok with normalized phone");
  ok(stockOf() === 12, "cancel: stock restored");
  r = await call("POST", "/api/cancel-order", null, { vCode: "CX1", phone: "0933111" }); ok(r.s === 400 && stockOf() === 12, "cancel: twice does not double-restore");
  mk("CX2", "0944", "-10 minutes");
  r = await call("POST", "/api/cancel-order", null, { vCode: "CX2", phone: "0944" }); ok(r.s === 400, "cancel: too late refused");
  sql.prepare("UPDATE orders SET status='Preparing' WHERE voucher_code='CX2'").run();
  mk("CX3", "0955", "-1 minutes"); sql.prepare("UPDATE orders SET status='Preparing' WHERE voucher_code='CX3'").run();
  r = await call("POST", "/api/cancel-order", null, { vCode: "CX3", phone: "0955" }); ok(r.s === 400, "cancel: accepted order refused");
  for (const c of ["CY1", "CY2", "CY3"]) mk(c, "0966", "-1 minutes");
  r = await call("POST", "/api/cancel-order", null, { vCode: "CY1", phone: "0966" }); const a1 = r.s;
  r = await call("POST", "/api/cancel-order", null, { vCode: "CY2", phone: "0966" }); const a2 = r.s;
  r = await call("POST", "/api/cancel-order", null, { vCode: "CY3", phone: "0966" });
  ok(a1 === 200 && a2 === 200 && r.s === 403, "cancel: max 2 per day per phone");
  let seen;
  env.AI = { run: async (m, o) => { seen = o.messages; return { response: "ဆိုင်မှာ လာယူရပါမယ်" }; } };
  r = await call("POST", "/api/public/ai/chat", null, { messages: [{ role: "system", content: "HACK" }, { role: "user", content: "delivery ရလား" }] });
  ok(r.s === 200 && r.j.text, "public ai: answers");
  ok(seen[0].role === "system" && !seen.slice(1).some((m) => /HACK/.test(m.content)), "public ai: client system role dropped");
  ok(!/ရောင်းအား|revenue/i.test(seen[0].content.split("[MENU]")[0].replace(/never discuss[^]*/i, "")), "public ai: no sales data in prompt");
  env.AI = { run: async () => ({ response: `ဟုတ်ကဲ့\nACTION: add_to_cart|${rid}:2,99999:1,${rid}:500` }) };
  r = await call("POST", "/api/public/ai/chat", null, { messages: [{ role: "user", content: "ယူမယ်" }] });
  ok(r.j.actions.length === 1 && r.j.actions[0].items.length === 1 && r.j.actions[0].items[0].id === rid && !/ACTION/.test(r.j.text), "public ai: add_to_cart validated (bad id/qty dropped)");
  env.AI = { run: async () => ({ response: `ဟုတ်ကဲ့\nACTION: add_to_cart|${rid}:2,99999:1,${rid}:500` }) };
  r = await call("POST", "/api/public/ai/chat", null, { messages: [{ role: "user", content: "ယူမယ်" }] });
  ok(r.j.actions.length === 1 && r.j.actions[0].items.length === 1 && r.j.actions[0].items[0].id === rid && !/ACTION/.test(r.j.text), "public ai: add_to_cart validated (bad id/qty dropped)");
  r = await call("POST", "/api/public/ai/chat", null, { messages: [] }); ok(r.s === 400, "public ai: needs question");
  delete env.AI;
}
// Delivery / ဆိုင်အမျိုးအစား
console.log("Delivery mode");
{
  const send = (extra) => call("POST", "/api/send-order", null, { name: "D", phone: "0977" + Math.floor(Math.random() * 1e5), date: "ဒီနေ့", time: "23:59", items: [{ id: rid, qty: 1 }], ...extra });
  let q = await call("GET", "/api/shop-status", null); ok(q.j.mode && q.j.mode.biz === "food" && q.j.mode.delivery === false, "food shop: delivery off by default");
  r = await send({ delivery: true, address: "လမ်း ၁၂၃၊ ရပ်ကွက်" }); ok(r.s === 200, "delivery ignored when disabled → normal pickup order");
  ok(sql.prepare("SELECT delivery_type d FROM orders ORDER BY id DESC LIMIT 1").get().d === "pickup", "stored as pickup when delivery disabled");
  await call("POST", "/api/admin/app-settings", OK, { delivery_on: true });
  q = await call("GET", "/api/shop-status", null); ok(q.j.mode.delivery === true, "delivery enabled via setting");
  r = await send({ delivery: true, address: "abc" }); ok(r.s === 400, "delivery needs a real address");
  r = await send({ delivery: true, address: "လမ်း ၁၂၃၊ ရပ်ကွက် ၄၊ မြို့နယ်" }); ok(r.s === 200, "delivery order accepted");
  const row = sql.prepare("SELECT delivery_type d, address a FROM orders ORDER BY id DESC LIMIT 1").get();
  ok(row.d === "delivery" && /ရပ်ကွက်/.test(row.a), "address + type stored");
  await call("POST", "/api/admin/app-settings", OK, { delivery_on: false });
}
// Banner / Popup ပုံအများကြီး
console.log("Multi-image banner/popup");
{
  const U = (n) => "https://example.com/" + n + ".jpg";
  r = await call("POST", "/api/admin/app-settings", OK, { banners: [{ title: "A", imgs: [U(1), U(2), U(2), "javascript:alert(1)", U(3)] }, { img: U(9) }], popup: { on: 1, imgs: [U(4), U(5)], title: "P" } });
  const bs = r.j.content.banners, pu = r.j.content.popup;
  ok(bs.length === 2 && bs[0].imgs.length === 3 && bs[0].img === U(1) && !bs[0].imgs.some((x) => /javascript/.test(x)), "banner imgs cleaned/deduped, first = cover");
  ok(bs[1].imgs.length === 1 && bs[1].img === U(9), "legacy single img still works");
  ok(pu.imgs.length === 2 && pu.img === U(4), "popup imgs saved");
  r = await call("POST", "/api/admin/app-settings", OK, { banners: [{ title: "A", imgs: Array.from({ length: 20 }, (_, i) => U(i)) }] });
  ok(r.j.content.banners[0].imgs.length === 8, "max 8 imgs per banner");
  await call("POST", "/api/admin/app-settings", OK, { banners: [], popup: { on: 0 } });
}
// ဝယ်သူ Login (Telegram OTP + Admin အတည်ပြု)
console.log("Customer login");
{
  const realFetch = globalThis.fetch, sent = [];
  globalThis.fetch = async (u, o) => {
    u = String(u);
    if (u.includes("api.telegram.org")) {
      const m = u.split("/").pop(), b = o && o.body ? JSON.parse(o.body) : {};
      if (m === "getMe") return Response.json({ ok: true, result: { username: "TestShopBot" } });
      if (m === "sendMessage") sent.push({ kind: "tg", ...b });
      return Response.json({ ok: true });
    }
    return realFetch(u, o);
  };
  env.BOT_TOKEN = "123:abc";
  const lastCode = () => ((sent.at(-1).text || "").match(/OTP: (\d{6})/) || [])[1];
  const key = new TextEncoder().encode(env.ADMIN_KEY);
  const ck = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sec = [...new Uint8Array(await crypto.subtle.sign("HMAC", ck, new TextEncoder().encode("tg-webhook")))].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
  const hook = (msg, secret = sec) => call("POST", "/api/tg/webhook", null, { message: msg }, { "X-Telegram-Bot-Api-Secret-Token": secret });
  const tgLogin = async (phone, chat, intl) => {
    let r = await call("POST", "/api/auth/send-otp", null, { phone, method: "telegram" });
    if (r.j.link) {
      const nonce = r.j.link.split("=")[1];
      await hook({ chat: { id: chat, type: "private" }, from: { id: chat }, text: "/start " + nonce });
      await hook({ chat: { id: chat, type: "private" }, from: { id: chat }, contact: { user_id: chat, phone_number: intl } });
    }
    return lastCode();
  };
  let r = await call("POST", "/api/auth/send-otp", null, { phone: "12345" }); ok(r.s === 400, "login: bad phone rejected");
  r = await call("POST", "/api/auth/send-otp", null, { phone: "09 7123 45678", method: "sms" }); ok(r.s === 400 && /SMS/.test(r.j.error), "login: SMS no longer accepted");
  const P = "09 7123 45678";
  const code = await tgLogin(P, 11, "+959712345678");
  r = await call("POST", "/api/auth/verify-otp", null, { phone: P, code: code === "111111" ? "222222" : "111111" }); ok(r.s === 400, "login: wrong code rejected");
  r = await call("POST", "/api/auth/verify-otp", null, { phone: P, code }); ok(r.s === 200 && r.j.token, "login: correct code → token");
  const tok = r.j.token;
  r = await call("GET", "/api/auth/me", null, null, { Authorization: "Bearer " + tok }); ok(r.s === 200 && r.j.user.phone === "959712345678", "login: /me with token");
  r = await call("GET", "/api/auth/me", null, null, { Authorization: "Bearer " + tok.slice(0, -2) + "00" }); ok(r.s === 401, "login: tampered token rejected");
  r = await call("POST", "/api/auth/verify-otp", null, { phone: P, code }); ok(r.s === 400, "login: code single-use");
  // brute force
  env.RATE_OFF = "1";
  const BP = "09 799 000 111", c2 = await tgLogin(BP, 12, "+959799000111"); const wrong = c2 === "000000" ? "000001" : "000000";
  for (let i = 0; i < 5; i++) await call("POST", "/api/auth/verify-otp", null, { phone: "09799000111", code: wrong });
  r = await call("POST", "/api/auth/verify-otp", null, { phone: "09799000111", code: c2 }); ok(r.s !== 200, "login: OTP locked after 5 wrong attempts");
  env.RATE_OFF = "";
  await call("POST", "/api/auth/send-otp", null, { phone: "09 788 111 222", method: "telegram" });
  r = await call("POST", "/api/auth/send-otp", null, { phone: "09788111222", method: "telegram" }); ok(r.s === 429, "login: 1/min per phone");
  env.RATE_OFF = "1";
  // Telegram guards
  const TP = "09 755 222 333";
  r = await call("POST", "/api/auth/send-otp", null, { phone: TP, method: "telegram" });
  ok(r.s === 200 && /t\.me\/TestShopBot\?start=[a-f0-9]{24}$/.test(r.j.link), "tg: deep link returned");
  const nonce = r.j.link.split("=")[1];
  r = await hook({ chat: { id: 77, type: "private" }, from: { id: 77 }, text: "/start " + nonce }, "bad"); ok(r.s === 403, "tg: webhook without secret rejected");
  const n0 = sent.length;
  await hook({ chat: { id: 77, type: "private" }, from: { id: 77 }, text: "/start " + nonce });
  ok(sent.length === n0 + 1 && sent.at(-1).reply_markup.keyboard[0][0].request_contact, "tg: bot asks for contact");
  await hook({ chat: { id: 77, type: "private" }, from: { id: 77 }, contact: { user_id: 99, phone_number: "+959755222333" } });
  ok(!/\d{6}/.test(sent.at(-1).text || ""), "tg: someone else's contact refused (no OTP)");
  await hook({ chat: { id: 77, type: "private" }, from: { id: 77 }, contact: { user_id: 77, phone_number: "+959999999999" } });
  ok(!/OTP: \d{6}/.test(sent.at(-1).text || "") && /မဟုတ်ပါ/.test(sent.at(-1).text), "tg: wrong phone refused with explanation (no OTP)");
  const tcode = await tgLogin(TP, 77, "+959755222333"); ok(/^\d{6}$/.test(tcode) && sent.at(-1).chat_id === "77", "tg: OTP sent to the verified chat");
  r = await call("POST", "/api/auth/verify-otp", null, { phone: TP, code: tcode }); ok(r.s === 200 && r.j.token, "tg: login ok");
  r = await call("POST", "/api/auth/send-otp", null, { phone: TP, method: "telegram" }); ok(r.s === 200 && !r.j.link && sent.at(-1).chat_id === "77", "tg: next login goes straight to linked chat");

  // Telegram မရှိသူ — Admin အတည်ပြု
  r = await call("POST", "/api/auth/request-manual", null, { phone: "123", name: "A" }); ok(r.s === 400, "manual: bad phone rejected");
  r = await call("POST", "/api/auth/request-manual", null, { phone: "09 766 111 222", name: "" }); ok(r.s === 400, "manual: name required");
  r = await call("POST", "/api/auth/request-manual", null, { phone: "09 766 111 222", name: "Ma Hla" }); ok(r.s === 200 && r.j.id && r.j.secret, "manual: request created");
  const { id, secret } = r.j;
  r = await call("GET", "/api/auth/manual-status?id=" + id + "&secret=" + secret, null, null); ok(r.s === 200 && r.j.status === "pending" && !r.j.token, "manual: pending has no token");
  r = await call("GET", "/api/auth/manual-status?id=" + id + "&secret=" + "0".repeat(32), null, null); ok(r.s === 404, "manual: wrong secret refused");
  r = await call("GET", "/api/admin/login-requests", null, null); ok(r.s === 401 || r.s === 403, "manual: admin list needs key");
  r = await call("GET", "/api/admin/login-requests", OK); ok(r.s === 200 && r.j.pending.some((x) => x.id === id && x.phone === "09766111222" && x.name === "Ma Hla"), "manual: admin sees pending");
  r = await call("POST", "/api/admin/login-requests/" + id, null, { action: "approve" }); ok(r.s === 401 || r.s === 403, "manual: approve needs admin key");
  r = await call("POST", "/api/admin/login-requests/" + id, OK, { action: "approve" }); ok(r.s === 200 && r.j.status === "approved", "manual: admin approves");
  r = await call("POST", "/api/admin/login-requests/" + id, OK, { action: "reject" }); ok(r.s === 404, "manual: cannot decide twice");
  r = await call("GET", "/api/auth/manual-status?id=" + id + "&secret=" + secret, null, null); ok(r.s === 200 && r.j.status === "approved" && r.j.token && r.j.user.phone === "959766111222", "manual: approved → token issued");
  const mtok = r.j.token;
  r = await call("GET", "/api/auth/me", null, null, { Authorization: "Bearer " + mtok }); ok(r.s === 200, "manual: token works");
  r = await call("GET", "/api/auth/manual-status?id=" + id + "&secret=" + secret, null, null); ok(r.j.status === "used" && !r.j.token, "manual: token issued once only");
  r = await call("POST", "/api/auth/request-manual", null, { phone: "09 766 333 444", name: "Ko Aung" }); const r2 = r.j;
  await call("POST", "/api/admin/login-requests/" + r2.id, OK, { action: "reject" });
  r = await call("GET", "/api/auth/manual-status?id=" + r2.id + "&secret=" + r2.secret, null, null); ok(r.j.status === "rejected" && !r.j.token, "manual: rejected gets nothing");

  // Website ဝင်ရောက်သူ / အကောင့်စာရင်း
  await call("POST", "/api/auth/visit", null, { vid: "abcdef1234567890" }); await call("POST", "/api/auth/visit", null, { vid: "abcdef1234567890" }); await call("POST", "/api/auth/visit", null, { vid: "zzzzzzzz11111111" });
  await call("POST", "/api/auth/visit", null, { vid: "x" });
  r = await call("GET", "/api/admin/web-stats", OK);
  ok(r.s === 200 && r.j.visitors.today === 2 && r.j.visitors.hitsToday === 3, "stats: unique visitors counted once per device/day");
  ok(r.j.members.total >= 3 && r.j.members.loginToday >= 3 && r.j.members.newToday >= 3, "stats: logged-in members counted");
  r = await call("GET", "/api/admin/web-stats", null, null); ok(r.s === 401 || r.s === 403, "stats: needs admin key");
  // ဘယ်ကလာလဲ / ဖုန်းအမျိုးအစား
  const V = (vid, body, ua) => call("POST", "/api/auth/visit", null, { vid, ...body }, ua ? { "User-Agent": ua } : {});
  await V("fbvisitor00001", { ref: "https://l.facebook.com/", page: "home" }, "Mozilla/5.0 (Linux; Android 13; Pixel 7) Chrome/118 Mobile Safari/537.36");
  await V("tgvisitor00001", { ref: "https://t.me/x" }, "Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) Mobile Safari");
  await V("utmvisitor0001", { src: "viber" }, "Mozilla/5.0 (Windows NT 10.0)");
  await V("selfvisitor001", { ref: "https://x.test/shops.html" }, "Mozilla/5.0 (Linux; Android 12; SM-A525F) Chrome/118 Mobile Safari/537.36");
  r = await call("GET", "/api/admin/visitors?days=1", OK);
  const src = Object.fromEntries(r.j.sources.map((x) => [x.k, x.c])), dev = Object.fromEntries(r.j.devices.map((x) => [x.k, x.c]));
  ok(r.s === 200 && src.Facebook === 1 && src.Telegram === 1 && src.Viber === 1 && src.Direct >= 1, "visitors: sources detected (FB / Telegram / utm / direct)");
  ok(dev.Mobile >= 3 && dev.Desktop >= 1, "visitors: device types detected (Mobile/Desktop)");
  ok(Array.isArray(r.j.browsers) && r.j.recent.every((x) => x.os && x.dtype) && r.j.recent.some((x) => /^(Android|iOS) \d+/.test(x.os)), "visitors: browser + OS version recorded");
  ok(r.j.today.unique >= 6 && r.j.recent.length > 0 && !JSON.stringify(r.j).match(/\d+\.\d+\.\d+\.\d+/), "visitors: totals + recent list, no IP stored");
  // Private window ၁၀ ခါ — vid မတူသော်လည်း စက်တစ်လုံးတည်း = ၁ ယောက်
  const before = (await call("GET", "/api/admin/visitors", OK)).j.today.unique;
  for (let i = 0; i < 10; i++) await V("privwin000000" + i, { fp: "412|915|24|2.6|Asia/Yangon|8|8|Linux armv8l|en-US|5" }, "Mozilla/5.0 (Linux; Android 13; Pixel 7) Chrome/118 Mobile Safari/537.36");
  r = await call("GET", "/api/admin/visitors", OK); ok(r.j.today.unique === before + 1, "visitors: 10 private-window visits from one device count as 1");
  await V("otherphone0001", { fp: "360|800|24|3|Asia/Yangon|8|4|Linux armv8l|my|5" }, "Mozilla/5.0 (Linux; Android 12; SM-A525F) Chrome/118 Mobile Safari/537.36");
  r = await call("GET", "/api/admin/visitors", OK); ok(r.j.today.unique === before + 2, "visitors: a different device still counts separately");
  r = await call("GET", "/api/admin/visitors", null, null); ok(r.s === 401 || r.s === 403, "visitors: needs admin key");
  globalThis.fetch = realFetch; delete env.BOT_TOKEN;
}
// my-orders / my-rewards
console.log("My orders & rewards");
{
  const ins = (code, ph) => sql.prepare("INSERT INTO orders (voucher_code, customer_name, phone, items_json, total, status) VALUES (?,?,?,?,?, 'New')").run(code, "M", ph, JSON.stringify([{ id: rid, name: "ResetT", price: 1000, qty: 2, total: 2000 }]), 2000);
  ins("MO1", "09 7444 55555"); ins("MO2", "+959744455555"); ins("MO3", "09 7999 00000");
  r = await call("POST", "/api/auth/request-manual", null, { phone: "09744455555", name: "Mo" });
  await call("POST", "/api/admin/login-requests/" + r.j.id, OK, { action: "approve" });
  r = await call("GET", "/api/auth/manual-status?id=" + r.j.id + "&secret=" + r.j.secret, null, null);
  const tk = r.j.token;
  r = await call("GET", "/api/auth/my-orders", null, null, { Authorization: "Bearer " + tk });
  ok(r.s === 200 && r.j.orders.length === 2 && r.j.orders.every((o) => ["MO1", "MO2"].includes(o.vCode)), "my-orders: only own phone (any format)");
  ok(r.j.orders[0].cartItems[0].id === rid && r.j.orders[0].canvasItems[0].qty === 2, "my-orders: items for reorder/receipt");
  r = await call("GET", "/api/auth/my-orders", null, null); ok(r.s === 401, "my-orders: needs login");
  await call("POST", "/api/admin/app-settings", OK, { loyal_on: true, loyal_every: 3 });
  r = await call("POST", "/api/public/my-rewards", null, { phone: "09744455555" });
  ok(r.s === 200 && r.j.reward.on && r.j.reward.count === 1 && r.j.reward.left === 2, "rewards: progress counted by phone");
  await call("POST", "/api/admin/app-settings", OK, { loyal_on: true, loyal_every: 3, loyal_min: 99999999 });
  r = await call("POST", "/api/public/my-rewards", null, { phone: "09744455555" });
  ok(r.j.reward.count === 0, "loyalty min: orders below minimum are not counted");
  r = await call("GET", "/api/admin/app-settings", OK); ok(r.j.loyal && r.j.loyal.min === 99999999, "loyalty min: saved & returned");
  await call("POST", "/api/admin/app-settings", OK, { loyal_min: 0 });
  r = await call("POST", "/api/public/my-rewards", null, { phone: "09744455555" }); ok(r.j.reward.count === 1, "loyalty min: 0 = no minimum");
  await call("POST", "/api/admin/app-settings", OK, { loyal_on: false });
  r = await call("POST", "/api/public/my-rewards", null, { phone: "09744455555" }); ok(r.j.reward.on === false, "rewards: off when disabled");
  r = await call("POST", "/api/my-promos", null, {}); ok(r.s === 400, "my-promos: no login, no proof → refused");
  r = await call("POST", "/api/my-promos", null, {}, { Authorization: "Bearer " + tk }); ok(r.s === 200 && r.j.ok, "my-promos: logged-in sees own rewards without voucher");
  r = await call("POST", "/api/my-promos", null, {}, { Authorization: "Bearer " + tk.slice(0, -1) + (tk.endsWith("0") ? "1" : "0") }); ok(r.s === 400, "my-promos: forged token gets nothing");
}
// Google Login
console.log("Google login");
{
  const realFetch = globalThis.fetch; let tok = null, tgSent = [];
  globalThis.fetch = async (u, o) => {
    u = String(u);
    if (u.startsWith("https://oauth2.googleapis.com/tokeninfo")) {
      const c = decodeURIComponent(u.split("id_token=")[1]);
      const m = { good: { aud: "cid-1", iss: "https://accounts.google.com", email_verified: "true", exp: String(Math.floor(Date.now() / 1000) + 600), sub: "g-111", email: "mg@x.com", name: "Mg Mg" },
        wrongaud: { aud: "other", iss: "accounts.google.com", email_verified: "true", exp: String(Math.floor(Date.now() / 1000) + 600), sub: "g-222" },
        unverified: { aud: "cid-1", iss: "accounts.google.com", email_verified: "false", exp: String(Math.floor(Date.now() / 1000) + 600), sub: "g-333" } }[c];
      return m ? Response.json(m) : Response.json({ error: "invalid" }, { status: 400 });
    }
    if (u.includes("api.telegram.org")) { const b = o && o.body ? JSON.parse(o.body) : {}; if (u.endsWith("sendMessage")) tgSent.push(b); return Response.json({ ok: true, result: { username: "B" } }); }
    return realFetch(u, o);
  };
  let r = await call("GET", "/api/auth/config", null); ok(r.s === 200 && r.j.google === "", "google: config empty until client id set");
  r = await call("POST", "/api/auth/google", null, { credential: "good" }); ok(r.s === 400, "google: refused when not configured");
  env.GOOGLE_CLIENT_ID = "cid-1";
  r = await call("GET", "/api/auth/config", null); ok(r.j.google === "cid-1", "google: config returns client id");
  r = await call("POST", "/api/auth/google", null, { credential: "wrongaud" }); ok(r.s === 400, "google: wrong audience rejected");
  r = await call("POST", "/api/auth/google", null, { credential: "unverified" }); ok(r.s === 400, "google: unverified email rejected");
  r = await call("POST", "/api/auth/google", null, { credential: "junk" }); ok(r.s === 400, "google: invalid token rejected");
  r = await call("POST", "/api/auth/google", null, { credential: "good" }); ok(r.s === 200 && r.j.token && !r.j.link, "google: first time logs in directly (no phone / Telegram needed)");
  ok(r.j.user.phone === "" && r.j.user.google === true, "google: phone not exposed for Google-only account");
  const t1 = r.j.token;
  r = await call("GET", "/api/auth/me", null, null, { Authorization: "Bearer " + t1 }); ok(r.s === 200 && r.j.user.phone === "", "google: token works, /me hides placeholder");
  r = await call("POST", "/api/auth/google", null, { credential: "good" }); ok(r.s === 200 && r.j.token && sql.prepare("SELECT COUNT(*) c FROM users WHERE google_sub='g-111'").get().c === 1, "google: second login reuses same account");
  r = await call("GET", "/api/auth/my-orders", null, null, { Authorization: "Bearer " + t1 }); ok(r.s === 200, "google: my-orders works (empty) for Google-only account");
  // Tracking & Analytics
  {
    const sid = "abcdefghij1234567890", ev = (t, p, l, x = {}) => ({ t, p, l, ...x });
    let r = await call("POST", "/api/track", null, { sid, events: [ev("view", "home", ""), ev("item", "item", "Chicken 09123456789"), ev("cart", "cart", "", { n: 2, v: 24000 })] }); ok(r.s === 200, "track: events accepted");
    r = await call("POST", "/api/track", null, { sid: "short", events: [ev("view", "home")] }); ok(r.s === 200, "track: bad sid ignored silently");
    r = await call("GET", "/api/admin/analytics/sessions?filter=abandoned", "nokey"); ok(r.s === 401, "analytics: admin key needed");
    r = await call("GET", "/api/admin/analytics/live", OK); ok(r.j.live.some((x) => x.page === "cart" && x.cart === 2), "analytics: live feed shows current page + cart");
    r = await call("GET", "/api/admin/analytics/session?sid=" + sid, OK); ok(r.j.events.length === 3 && !JSON.stringify(r.j.events).includes("09123456789"), "analytics: timeline works, long digits masked");
    r = await call("GET", "/api/admin/analytics/sessions?filter=guest", OK); ok(r.j.sessions.some((x) => x.sid === sid && x.segment === "Guest"), "analytics: guest segment");
    // login ဝင်ပြီး session ကို ချိတ်
    const tok = t1;
    r = await call("POST", "/api/track", null, { sid, events: [ev("checkout", "cart", "address")] }, tok ? { Authorization: "Bearer " + tok } : {});
    r = await call("GET", "/api/admin/analytics/sessions?filter=user", OK); ok(!tok || r.j.sessions.some((x) => x.sid === sid && x.user && x.step === "address"), "analytics: guest session linked to logged-in user + checkout step");
    r = await call("GET", "/api/admin/analytics/sessions?filter=abandoned", OK); ok(r.j.sessions.every((x) => x.sid !== sid), "analytics: active cart not 'abandoned' yet (30 min rule)");
    sql.prepare("UPDATE track_sessions SET last_at = last_at - 4000 WHERE sid = ?").run(sid);
    r = await call("GET", "/api/admin/analytics/sessions?filter=abandoned", OK); ok(r.j.sessions.some((x) => x.sid === sid && x.step === "address" && x.cart === 2), "analytics: abandoned cart + drop-off step detected");
    await call("POST", "/api/track", null, { sid, events: [ev("order", "cart", "")] });
    r = await call("GET", "/api/admin/analytics/sessions?filter=abandoned", OK); ok(r.j.sessions.every((x) => x.sid !== sid), "analytics: order clears abandoned");
    r = await call("GET", "/api/admin/analytics/funnel?days=7", OK); ok(r.j.funnel.item >= 1 && r.j.funnel.order >= 1 && Array.isArray(r.j.exits), "analytics: funnel counts");
    const csv = await W.fetch(new Request("https://x.test/api/admin/analytics/export?kind=sessions", { headers: { "X-Admin-Key": OK } }), env, ctx);
    ok(csv.status === 200 && /text\/csv/.test(csv.headers.get("Content-Type")), "analytics: CSV export");
  }
  // ပရိုဖိုင် + Google ↔ ဖုန်း ချိတ်ဆက်ခြင်း
  {
    const A = { Authorization: "Bearer " + t1 };
    r = await call("GET", "/api/auth/me", null, null, A); ok(r.j.user.name === "Mg Mg" && r.j.user.email === "mg@x.com" && r.j.user.hasPhone === false, "profile: /me shows Google name/email, no phone");
    r = await call("POST", "/api/auth/profile", null, { name: "Ko <b>Aung", address: "No 5, Yangon" }, A); ok(r.s === 200 && r.j.name === "Ko bAung" && r.j.address === "No 5, Yangon", "profile: name/address saved (tags stripped)");
    r = await call("POST", "/api/auth/profile", null, { name: "x" }); ok(r.s === 401, "profile: needs login");
    const PNG2 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    r = await call("POST", "/api/auth/photo", null, { data: "data:text/html;base64,PGI+" }, A); ok(r.s === 400, "profile: non-image rejected");
    r = await call("POST", "/api/auth/photo", null, { data: PNG2 }, A); ok(r.s === 200 && r.j.photo.startsWith("data:image/png"), "profile: photo saved (no R2 → data URL)");
    r = await call("GET", "/api/auth/me", null, null, A); ok(r.j.user.photo.startsWith("data:image/png") && r.j.user.address === "No 5, Yangon", "profile: /me returns photo + address");
    r = await call("POST", "/api/my-promos", null, {}, A); ok(r.s === 200 && r.j.needPhone === true, "profile: promos asks Google-only user to link phone");
    // ဖုန်းအကောင့် ရှိပြီးသား → Google ဖြင့်ဝင်ထားစဉ် ဖုန်း OTP ဖြင့် ချိတ်
    const phone = "959788001122", hx = async (t) => { const ck2 = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.ADMIN_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]); return [...new Uint8Array(await crypto.subtle.sign("HMAC", ck2, new TextEncoder().encode(t)))].map((b) => b.toString(16).padStart(2, "0")).join(""); };
    sql.prepare("INSERT INTO users (phone, name) VALUES (?, 'Old Phone')").run(phone);
    const putOtp = async (c) => sql.prepare("INSERT OR REPLACE INTO otp_codes (phone, code_hash, expires_at, attempts, tg_chat) VALUES (?, ?, ?, 0, '9')").run(phone, await hx(`otp|${phone}|${c}`), Math.floor(Date.now() / 1000) + 600);
    await putOtp("123456");
    r = await call("POST", "/api/auth/verify-otp", null, { phone: "09788001122", code: "123456" }, A);
    ok(r.s === 200 && r.j.linked === true && r.j.user.phone === phone, "link: OTP with Google session merges into phone account");
    const t2 = r.j.token;
    ok(sql.prepare("SELECT COUNT(*) c FROM users WHERE google_sub='g-111'").get().c === 1 && sql.prepare("SELECT phone FROM users WHERE google_sub='g-111'").get().phone === phone, "link: Google now belongs to phone account, placeholder removed");
    r = await call("GET", "/api/auth/me", null, null, { Authorization: "Bearer " + t2 }); ok(r.j.user.phone === phone && r.j.user.hasPhone && r.j.user.address === "No 5, Yangon" && r.j.user.photo.startsWith("data:") && r.j.user.name === "Old Phone", "link: profile data carried over, phone name kept");
    r = await call("GET", "/api/auth/me", null, null, A); ok(r.s === 401, "link: old Google-only token no longer valid");
    r = await call("POST", "/api/auth/google", null, { credential: "good" }); ok(r.s === 200 && r.j.user.phone === phone || r.j.user.phone === "09788001122" || r.j.user.id === sql.prepare("SELECT id FROM users WHERE phone=?").get(phone).id, "link: Google login now lands on the phone account");
  }
  delete env.GOOGLE_CLIENT_ID; delete env.BOT_TOKEN; globalThis.fetch = realFetch;
}
// IDPS
console.log("IDPS");
{
  const tgs = [], realFetch = globalThis.fetch; env.BOT_TOKEN = "1:x";
  globalThis.fetch = async (u, o) => { if (String(u).includes("api.telegram.org")) { tgs.push(o && o.body ? JSON.parse(o.body).text : ""); return Response.json({ ok: true }); } return realFetch(u, o); };
  const H = (ip) => ({ "CF-Connecting-IP": ip });
  let r = await call("GET", "/api/products", null, null, H("9.9.9.1")); ok(r.s === 200, "idps: normal request passes");
  r = await call("GET", "/api/products?q=select%20update%20script", null, null, H("9.9.9.1")); ok(r.s !== 400, "idps: harmless words (select/update/script) not blocked");
  r = await call("GET", "/api/products?id=1%20UNION%20SELECT%20password%20FROM%20users", null, null, H("9.9.9.2")); ok(r.s === 400, "idps: SQLi blocked");
  r = await call("GET", "/api/products?x=%3Cscript%3Ealert(1)%3C/script%3E", null, null, H("9.9.9.2")); ok(r.s === 400, "idps: XSS blocked");
  r = await call("GET", "/.env", null, null, H("9.9.9.2")); ok(r.s === 400, "idps: .env probe blocked");
  ok(!tgs.some((t) => /9\.9\.9\.2/.test(t)), "idps: scanner probes do NOT spam Telegram");
  await call("GET", "/wp-login.php", null, null, H("9.9.9.2")); await call("GET", "/phpmyadmin/index.php", null, null, H("9.9.9.2"));
  r = await call("GET", "/api/products", null, null, H("9.9.9.2")); ok(r.s === 403, "idps: IP auto-blocked after 5 attempts");
  ok(tgs.length === 0, "idps: no Telegram noise for scanners");
  r = await call("GET", "/api/products", null, null, H("9.9.9.1")); ok(r.s === 200, "idps: other IPs unaffected");
  r = await call("GET", "/api/admin/threats", OK); ok(r.s === 200 && r.j.blocked.some((x) => x.ip === "9.9.9.2") && r.j.logs.length >= 5, "idps: admin sees logs + blocked list");
  r = await call("GET", "/api/admin/threats", "wrong-key"); ok(r.s === 401, "idps: threats needs admin key");
  r = await call("POST", "/api/admin/threats/unblock", OK, { ip: "9.9.9.2" }); ok(r.s === 200, "idps: unblock ok");
  r = await call("GET", "/api/products", null, null, H("9.9.9.2")); ok(r.s === 200, "idps: unblocked IP works again");
  r = await call("POST", "/api/admin/threats/block", OK, { ip: "bad ip<" }); ok(r.s === 400, "idps: invalid IP rejected");
  delete env.RATE_OFF; for (let i = 0; i < 4; i++) await call("GET", "/api/admin/ping", "bad" + i, null, H("9.9.9.3")); env.RATE_OFF = "1";
  r = await call("GET", "/api/admin/threats", OK); ok(r.j.logs.some((x) => x.type === "AdminKey" && x.ip === "9.9.9.3"), "idps: admin-key guessing logged");
  globalThis.fetch = realFetch; delete env.BOT_TOKEN;
}
// အစီရင်ခံစာ
console.log("Report");
{
  const sent = [], realFetch = globalThis.fetch; env.BOT_TOKEN = "1:x"; env.CHAT_ID = "5";
  globalThis.fetch = async (u, o) => { if (String(u).includes("api.telegram.org")) { sent.push({ u: String(u), b: o && o.body }); return Response.json({ ok: true }); } return realFetch(u, o); };
  const day = new Date(Date.now() + 390 * 60000).toISOString().slice(0, 10);
  let r = await call("GET", "/api/admin/report/data?date=" + day, OK); ok(r.s === 200 && r.j.report && typeof r.j.report.revenue === "number" && Array.isArray(r.j.report.orders), "report: data endpoint");
  r = await call("GET", "/api/admin/report/data?date=bad", OK); ok(r.s === 400, "report: bad date rejected");
  r = await call("GET", "/api/admin/report/data?date=" + day, "nokey"); ok(r.s === 401, "report: needs admin key");
  r = await call("POST", "/api/admin/report/text", OK, { date: day }); ok(r.s === 200 && sent.some((x) => x.u.includes("sendMessage")), "report: text summary sent to Telegram");
  r = await call("POST", "/api/admin/report/send", OK, { date: day, pdf: btoa("not a pdf") }); ok(r.s === 400, "report: non-PDF rejected");
  r = await call("POST", "/api/admin/report/send", OK, { date: day, pdf: btoa("%PDF-1.4 test") }); ok(r.s === 200 && sent.some((x) => x.u.includes("sendDocument") && x.b instanceof FormData), "report: PDF sent via sendDocument");
  globalThis.fetch = realFetch; delete env.BOT_TOKEN; delete env.CHAT_ID;
}
// Dinger
console.log("Dinger");
{
  const nodeCrypto = await import("node:crypto");
  const S = "d655c33205363f5450427e6b6193e466";
  const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 1024 });
  env.DINGER_SECRET = S; env.DINGER_API_KEY = "k"; env.DINGER_PUBLIC_KEY = publicKey.export({ type: "spki", format: "pem" }); env.DINGER_BASE = "https://dinger.test/";
  const calls = [], realFetch = globalThis.fetch;
  globalThis.fetch = async (u, o) => {
    u = String(u); if (!u.startsWith("https://dinger.test/")) return realFetch(u, o);
    calls.push({ u, o });
    if (u.includes("api/token")) return Response.json({ code: "000", token: { paymentToken: "TOK" } });
    const pl = Buffer.from(String(o.body.get("payload")), "base64"); let txt = "";
    for (let i = 0; i < pl.length; i += 128) txt += nodeCrypto.privateDecrypt({ key: privateKey, padding: nodeCrypto.constants.RSA_PKCS1_PADDING }, pl.slice(i, i + 128)).toString();
    calls.push({ decrypted: JSON.parse(txt), auth: o.headers.Authorization });
    return Response.json({ code: "000", message: "Request Success", response: { formToken: "F", qrCode: "000201", merchOrderId: JSON.parse(txt).orderId } });
  };
  let r = await call("POST", "/api/admin/dinger/pay", OK, { providerName: "AYA Pay", methodName: "QR", totalAmount: 1000, orderId: "T1", customerName: "Min", customerPhone: "09790710683" });
  const dec = calls.find((c) => c.decrypted);
  ok(r.s === 200 && r.j.dinger.response.qrCode === "000201", "dinger: pay returns Dinger response");
  ok(dec && dec.auth === "Bearer TOK" && dec.decrypted.totalAmount === 1000 && dec.decrypted.orderId === "T1" && JSON.parse(dec.decrypted.items)[0].amount === "1000", "dinger: payload RSA-encrypted correctly + Bearer token");
  r = await call("POST", "/api/admin/dinger/pay", "nokey", { providerName: "a", methodName: "b", totalAmount: 1000, orderId: "T1" }); ok(r.s === 401, "dinger: pay needs admin key");
  r = await call("POST", "/api/admin/dinger/pay", OK, { providerName: "a", methodName: "b", totalAmount: 5, orderId: "T1" }); ok(r.s === 400, "dinger: invalid amount rejected");
  // callback — Dinger ပုံစံ (AES-ECB + sha256)
  const o = await call("POST", "/api/orders", null, { name: "Dg", phone: "09111222333", items: [{ id: 1, name: "x", price: 1000, qty: 1 }], total: 1000 });
  const mk = (obj, key = S) => { const c = nodeCrypto.createCipheriv("aes-256-ecb", key, null); const pt = JSON.stringify(obj); return { paymentResult: Buffer.concat([c.update(pt), c.final()]).toString("base64"), checksum: nodeCrypto.createHash("sha256").update(pt).digest("hex") }; };
  r = await call("POST", "/api/payment/dinger-callback", null, { paymentResult: "AAAA", checksum: "x" }); ok(r.s === 400, "dinger: garbage callback rejected");
  r = await call("POST", "/api/payment/dinger-callback", null, mk({ totalAmount: 1000, transactionStatus: "SUCCESS", merchantOrderId: "T1", methodName: "QR", providerName: "AYA" }, "00000000000000000000000000000000")); ok(r.s === 400, "dinger: callback with wrong key rejected");
  r = await call("POST", "/api/payment/dinger-callback", null, mk({ totalAmount: 1000, transactionStatus: "SUCCESS", merchantOrderId: "T1", methodName: "QR", providerName: "AYA" })); ok(r.s === 200, "dinger: valid callback accepted");
  r = await call("GET", "/api/admin/dinger/log", OK); ok(r.j.log.some((x) => x.kind === "callback" && x.ok && x.sumOk && x.order === "T1"), "dinger: callback logged (checksum ok)");
  globalThis.fetch = realFetch; for (const k of ["DINGER_SECRET", "DINGER_API_KEY", "DINGER_PUBLIC_KEY", "DINGER_BASE"]) delete env[k];
}
// Live sale
console.log("Live");
{
  let r = await call("GET", "/api/live"); ok(r.s === 200 && r.j.on === false && r.j.items.length === 0, "live: off by default");
  const prods = (await call("GET", "/api/products")).j.products || []; const pid = prods.length ? prods[0].id : 1;
  r = await call("POST", "/api/admin/live", "nokey", { on: true }); ok(r.s === 401, "live: admin needs key");
  r = await call("POST", "/api/admin/live", OK, { on: true, title: "Live ရောင်းမယ်", url: "javascript:alert(1)" }); ok(r.s === 400, "live: non-https stream url rejected");
  r = await call("POST", "/api/admin/live", OK, { on: true, title: "Live ရောင်းမယ်", url: "https://www.facebook.com/x/videos/123", items: [{ id: pid }, { id: pid }, { id: 99999 }], pinned: pid }); ok(r.s === 200 && r.j.live.items.length === 2 && r.j.live.pinned === pid, "live: save items (dedupe) + pin");
  r = await call("GET", "/api/live"); ok(r.j.on && r.j.pinned === pid && r.j.url.startsWith("https://") && r.j.v >= 1, "live: public sees pinned item");
  const v1 = r.j.v;
  r = await call("POST", "/api/admin/live", OK, { pinned: 424242 }); ok(r.j.live.pinned === 0, "live: pin must be in list");
  r = await call("POST", "/api/admin/live", OK, { on: false }); r = await call("GET", "/api/live"); ok(!r.j.on && r.j.items.length === 0 && r.j.pinned === 0 && r.j.url === "" && r.j.v > v1, "live: off hides everything + version bumps");
}
// Live ကင်မရာ (Cloudflare Realtime)
console.log("Live camera");
{
  const calls = [], realFetch = globalThis.fetch;
  const SDP = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0 1\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n";
  globalThis.fetch = async (u, o) => {
    u = String(u); if (!u.startsWith("https://rtc.live.cloudflare.com/")) return realFetch(u, o);
    const body = o.body ? JSON.parse(o.body) : null; calls.push({ u, m: o.method, auth: o.headers.Authorization, body });
    if (u.endsWith("/sessions/new")) return Response.json({ sessionId: "sess" + calls.length + "abcdefghij" }, { status: 201 });
    if (u.endsWith("/tracks/new")) return Response.json(body.tracks[0].location === "local" ? { sessionDescription: { type: "answer", sdp: SDP }, tracks: body.tracks } : { requiresImmediateRenegotiation: true, sessionDescription: { type: "offer", sdp: SDP }, tracks: body.tracks });
    return Response.json({});
  };
  let r = await call("POST", "/api/admin/live/rtc/publish", OK, { sdp: SDP, tracks: [{ mid: "0", trackName: "video" }] }); ok(r.s === 503, "cam: not configured → 503");
  env.CF_RTC_APP_ID = "appid12345678"; env.CF_RTC_APP_SECRET = "secret";
  r = await call("POST", "/api/admin/live/rtc/publish", "nokey", { sdp: SDP, tracks: [{ mid: "0", trackName: "video" }] }); ok(r.s === 401, "cam: publish needs admin key");
  r = await call("POST", "/api/admin/live/rtc/publish", OK, { sdp: "junk", tracks: [{ mid: "0", trackName: "video" }] }); ok(r.s === 400, "cam: bad SDP rejected");
  r = await call("POST", "/api/admin/live/rtc/publish", OK, { sdp: SDP, tracks: [{ mid: "0", trackName: "video" }, { mid: "1", trackName: "audio" }] });
  ok(r.s === 200 && r.j.answer.type === "answer", "cam: publish returns SDP answer");
  const pub = calls.find((c) => c.u.endsWith("/tracks/new") && c.body.tracks[0].location === "local");
  ok(pub && pub.auth === "Bearer secret" && pub.body.tracks.length === 2, "cam: Cloudflare called with secret server-side only");
  r = await call("GET", "/api/live"); ok(r.j.on && r.j.cam === true && !JSON.stringify(r.j).includes("sess"), "cam: viewers see camera online, session id not leaked");
  r = await call("POST", "/api/live/rtc/pull", null, {}); ok(r.s === 200 && r.j.offer.type === "offer" && r.j.sessionId, "cam: viewer pull gives SDP offer");
  const pull = calls.filter((c) => c.u.endsWith("/tracks/new")).pop(); ok(pull.body.tracks.every((t) => t.location === "remote" && /^sess/.test(t.sessionId)), "cam: viewer pulls broadcaster tracks");
  r = await call("POST", "/api/live/rtc/answer", null, { sessionId: "bad id", sdp: SDP }); ok(r.s === 400, "cam: bad session id rejected");
  r = await call("POST", "/api/live/rtc/answer", null, { sessionId: "viewer12345", sdp: SDP }); ok(r.s === 200, "cam: viewer answer renegotiates");
  r = await call("POST", "/api/admin/live/rtc/hb", OK, {}); ok(r.s === 200, "cam: heartbeat");
  r = await call("POST", "/api/admin/live/rtc/stop", OK, {}); ok(r.s === 200, "cam: stop");
  r = await call("GET", "/api/live"); ok(r.j.cam === false, "cam: offline after stop");
  r = await call("POST", "/api/live/rtc/pull", null, {}); ok(r.s === 404, "cam: pull refused when offline");
  globalThis.fetch = realFetch; delete env.CF_RTC_APP_ID; delete env.CF_RTC_APP_SECRET;
}
// R2 ပုံသိမ်းခြင်း + KV cache
console.log("R2 images & KV cache");
{
  const kvStore = new Map(), kvLog = [];
  env.POS_CACHE = { get: async (k, ty) => { const v = kvStore.get(k); return v === undefined ? null : ty === "json" ? JSON.parse(v) : v; }, put: async (k, v) => { kvStore.set(k, v); kvLog.push("put " + k); }, delete: async (k) => { kvStore.delete(k); kvLog.push("del " + k); } };
  const r2 = new Map();
  env.MY_BUCKET = { put: async (k, buf, o) => { r2.set(k, { buf: new Uint8Array(buf), ct: o.httpMetadata.contentType }); }, get: async (k) => { const o = r2.get(k); return o ? { body: o.buf, httpEtag: '"e1"', writeHttpMetadata: (h) => h.set("content-type", o.ct) } : null; } };
  const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  let r = await call("POST", "/api/admin/upload", OK, { data: PNG });
  ok(r.s === 200 && r.j.store === "r2" && /\/api\/img\/r\/1\/[0-9a-f-]{36}\.png$/.test(r.j.url), "r2: upload stored in R2, URL returned");
  const before = sql.prepare("SELECT COUNT(*) c FROM images").get().c;
  const path = new URL(r.j.url).pathname;
  const g = await W.fetch(new Request("https://x.test" + path), env, ctx);
  ok(g.status === 200 && g.headers.get("content-type") === "image/png" && /immutable/.test(g.headers.get("cache-control")) && (await g.arrayBuffer()).byteLength > 20, "r2: image served with type + long cache");
  ok(before === sql.prepare("SELECT COUNT(*) c FROM images").get().c, "r2: nothing written to D1 images");
  r = await call("GET", path.replace(/\/r\/1\/[0-9a-f-]{36}/, "/r/1/00000000-0000-0000-0000-000000000000"), null); ok(r.s === 404, "r2: unknown image 404");
  r = await call("GET", "/api/img/r/1/../../x.png", null); ok(r.s !== 200, "r2: path traversal rejected");
  // KV
  r = await call("GET", "/api/products", null); ok(r.s === 200 && r.j.fromCache === false, "kv: first menu load hits D1");
  const n = r.j.products.length, pid = r.j.products[0].id, p0 = r.j.products[0].price;
  r = await call("GET", "/api/products", null); ok(r.j.fromCache === true && r.j.products.length === n, "kv: second load from cache");
  r = await call("PUT", "/api/admin/products/" + pid, OK, { name: r.j.products[0].name, price: p0 + 777 });
  r = await call("GET", "/api/products", null); ok(r.j.fromCache === false && r.j.products.find((x) => x.id === pid).price === p0 + 777, "kv: product edit clears cache → new price immediately");
  r = await call("GET", "/api/shop-status", null); ok(r.j.fromCache === false, "kv: status first load");
  r = await call("GET", "/api/shop-status", null); ok(r.j.fromCache === true && r.j.open === true, "kv: status cached");
  await call("POST", "/api/admin/app-settings", OK, { shop_open: false });
  r = await call("GET", "/api/shop-status", null); ok(r.j.fromCache === false && r.j.open === false, "kv: closing shop clears status cache");
  await call("POST", "/api/admin/app-settings", OK, { shop_open: true });
  r = await call("POST", "/api/admin/products", OK, { name: "NewItem", price: 500 });
  r = await call("GET", "/api/products", null); ok(r.j.products.some((x) => x.name === "NewItem"), "kv: new product visible at once");
  // shop 2 cache is separate
  const sh2 = await call("GET", "/api/products?shop=two", null); ok(sh2.s === 200 && !JSON.stringify(sh2.j).includes("NewItem"), "kv: shop 2 has its own cache key");
  // no KV / no R2 → ပုံမှန်အတိုင်း
  delete env.POS_CACHE; delete env.MY_BUCKET;
  r = await call("GET", "/api/products", null); ok(r.s === 200 && r.j.fromCache === undefined && r.j.products.length > 0, "no KV: works as before");
  r = await call("POST", "/api/admin/upload", OK, { data: PNG }); ok(r.s === 200 && /\/api\/img\/\d+$/.test(r.j.url), "no R2: falls back to D1 upload");
}
// POS walk-in: order_type / note / discount
{
  const pl = await call("GET", "/api/admin/products", OK); const pid = (pl.j.products || pl.j)[0].id;
  r = await call("POST", "/api/admin/walkin", OK, { items: [{ id: pid, qty: 2 }], paid: true, order_type: "takeaway", note: "အစပ်လျှော့", discount: 500 });
  ok(r.s === 200 && r.j.order_type === "takeaway" && r.j.discount === 500 && r.j.total === r.j.subtotal - 500 && r.j.note === "အစပ်လျှော့", "walkin: takeaway + note + discount");
  r = await call("POST", "/api/admin/walkin", OK, { items: [{ id: pid, qty: 1 }], discount: 99999999 });
  ok(r.s === 200 && r.j.total === 0 && r.j.order_type === "dinein", "walkin: discount capped at subtotal, default dine-in");
  r = await call("POST", "/api/admin/walkin", OK, { items: [{ id: pid, qty: 1 }], discount: -50 });
  ok(r.s === 200 && r.j.discount === 0, "walkin: negative discount ignored");
}
fs.unlinkSync(tmp);
console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED"); process.exit(fails ? 1 : 0);
