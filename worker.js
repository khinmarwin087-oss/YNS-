import { handleTrack, handleTrackAdmin, trackCleanup } from "./track.js";
import { dingerCreate, dingerCallback } from "./dinger.js";
import { idpsGuard, logThreat, handleThreats, securityDigest } from "./idps.js";
import { handleAi, handlePublicAi } from "./ai.js";
import { handleAuth, handleAuthAdmin, setupTgWebhook, verifyUserToken, normMm } from "./auth.js";
// ==========================================================================
// မြင်သာကြက်ကင် — Worker API
// Customer POS  ->  /api/send-order        (public)
// Admin Panel   ->  /api/admin/*           (protected by X-Admin-Key header)
// Database      ->  Cloudflare D1 (binding: DB)
// Customer      ->  /api/order-status      (public — voucher + phone နှစ်ခုလုံး ကိုက်မှ ပြန်ပေး)
// Cron Trigger  ->  scheduled()            (မလက်ခံသေးသော အော်ဒါကို Telegram ဖြင့် ထပ်ခါထပ်ခါ သတိပေး)
// Env (optional)->  ADMIN_URL  (ဥပမာ https://yourshop.com/admin  — Telegram မက်ဆေ့ချ်ထဲက link အတွက်)
// ==========================================================================

// CORS / Security headers ကို fetch() ၏ နောက်ဆုံးအဆင့်မှာ တစ်နေရာတည်း ထည့်သည် (အောက်က withSecurity ကိုကြည့်ပါ)
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// လုံခြုံရေး: CORS ကန့်သတ်ချက်၊ Security headers၊ Rate limit (D1 ဖြင့်)၊ Turnstile
//   Env (optional): ALLOWED_ORIGINS = "https://myintharchickenbbq.shop,https://admin.example.com"
//                   TURNSTILE_SITEKEY + TURNSTILE_SECRET = Cloudflare Turnstile (လူစစ်/ဘော့ စစ်)
// ---------------------------------------------------------------------------
function corsOrigin(request, env) {
  const origin = request.headers.get("Origin") || "";
  if (!origin) return null;
  try {
    const u = new URL(origin);
    if (origin === new URL(request.url).origin) return origin;
    const list = String(env.ALLOWED_ORIGINS || "").split(",").map((x) => x.trim().replace(/\/+$/, "")).filter(Boolean);
    if (list.length) return list.includes(origin) ? origin : null;
    const h = u.hostname;
    if (h === "localhost" || h === "127.0.0.1") return origin;
    if (u.protocol === "https:" && (h === "myintharchickenbbq.shop" || h.endsWith(".myintharchickenbbq.shop") ||
        h.endsWith(".github.io") || h.endsWith(".pages.dev") || h.endsWith(".workers.dev"))) return origin;
    if (env.ADMIN_URL) { try { if (new URL(env.ADMIN_URL).origin === origin) return origin; } catch (_) {} }
  } catch (_) {}
  return null;
}

// ပုံ link များ workers.dev ဖြင့် သိမ်းထားပါက (ISP ပိတ်နိုင်) ဝယ်သူ ဝင်လာသော domain ဖြင့် ပြန်ပေးသည်
const IMG_HOST_RE = /https:\/\/[a-z0-9.-]+\.workers\.dev\/api\/img\//g;
async function withSecurity(res, request, env) {
  const _u = new URL(request.url);
  if (request.method === "GET" && /^\/api\/(products|shop-status|shops)$/.test(_u.pathname) && !_u.hostname.endsWith(".workers.dev") &&
      /json/i.test(res.headers.get("content-type") || "")) {
    const txt = (await res.text()).replace(IMG_HOST_RE, _u.origin + "/api/img/");
    res = new Response(txt, { status: res.status, statusText: res.statusText, headers: res.headers });
  }
  const h = new Headers(res.headers);
  const o = corsOrigin(request, env);
  h.append("Vary", "Origin");
  if (o) {
    h.set("Access-Control-Allow-Origin", o);
    h.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    h.set("Access-Control-Allow-Headers", "Content-Type, X-Admin-Key, X-Shop");
    h.set("Access-Control-Max-Age", "86400");
  }
  h.set("X-Content-Type-Options", "nosniff");
  h.set("X-Frame-Options", "SAMEORIGIN");
  h.set("Referrer-Policy", "strict-origin-when-cross-origin");
  h.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  h.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  const pth = new URL(request.url).pathname;
  if (pth.startsWith("/api/") && !pth.startsWith("/api/img/")) h.set("Cache-Control", "no-store");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

const clientIp = (request) => request.headers.get("CF-Connecting-IP") || "local";
const nowSec = () => Math.floor(Date.now() / 1000);

async function rateHit(env, key, windowSec) {
  if (!env.DB || env.RATE_OFF === "1") return;
  const t = nowSec();
  await env.DB
    .prepare(`INSERT INTO rate_limits (k, n, t) VALUES (?, 1, ?)
              ON CONFLICT(k) DO UPDATE SET n = CASE WHEN ? - t >= ? THEN 1 ELSE n + 1 END,
                                           t = CASE WHEN ? - t >= ? THEN ? ELSE t END`)
    .bind(key, t, t, windowSec, t, windowSec, t)
    .run();
}
async function rateCount(env, key, windowSec) {
  if (!env.DB || env.RATE_OFF === "1") return 0;
  const r = await env.DB.prepare(`SELECT n, t FROM rate_limits WHERE k = ?`).bind(key).first();
  if (!r || nowSec() - r.t >= windowSec) return 0;
  return r.n || 0;
}
// တစ်ကြိမ်ခေါ်တိုင်း ရေတွက်ပြီး limit ကျော်ရင် true
async function rateTake(env, key, limit, windowSec) {
  try {
    await rateHit(env, key, windowSec);
    return (await rateCount(env, key, windowSec)) > limit;
  } catch (_) { return false; }   // DB ပြဿနာကြောင့် ဝယ်သူကို မပိတ်မိစေရန်
}

async function verifyTurnstile(env, token, ip) {
  if (!env.TURNSTILE_SECRET) return true;
  if (!token) return false;
  try {
    const fd = new FormData();
    fd.append("secret", env.TURNSTILE_SECRET);
    fd.append("response", String(token).slice(0, 2048));
    if (ip && ip !== "local") fd.append("remoteip", ip);
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: fd });
    const d = await r.json();
    return !!d.success;
  } catch (_) { return true; }   // Cloudflare ဘက်ပြဿနာဆိုရင် ဝယ်သူကို မပိတ်ဘဲ rate limit ကပဲ ကာကွယ်
}

function requireAdmin(request, env) {
  const key = request.headers.get("X-Admin-Key") || "";
  const expected = env.ADMIN_KEY || "";
  if (!expected) return false;
  if (key.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < key.length; i++) diff |= key.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

// ===========================================================================
// MARKETPLACE (ဆိုင်များစွာ) — ဆိုင်တစ်ဆိုင်စီအတွက် table သီးသန့်
//   ဆိုင် ၁ (မူလဆိုင်) : orders, products, promos, push_subs, settings  (မူလအတိုင်း — ဒေတာ မပြောင်း)
//   ဆိုင် N        : s{N}_orders, s{N}_products, ...  (SQL ထဲက table အမည်ကို scopeDB က အလိုအလျောက် ပြောင်းပေးသည်)
//   ဒါကြောင့် ဆိုင်တစ်ဆိုင်က အခြားဆိုင်ဒေတာကို SQL မှားလည်း မမြင်နိုင်ပါ။
// ===========================================================================
const TENANT_RE = /\b(FROM|JOIN|UPDATE|INTO|TABLE(?:\s+IF\s+NOT\s+EXISTS)?)(\s+)(orders|products|promos|push_subs|settings|images|reward_rules|reward_claims|customer_notes|stock_log|audit_log|staff)\b/gi;
function scopeDB(DB, sid) {
  if (sid === 1) return DB;
  const px = (sql) => String(sql).replace(TENANT_RE, (m, a, b, t) => `${a}${b}s${sid}_${t.toLowerCase()}`);
  return { prepare: (sql) => DB.prepare(px(sql)), batch: (st) => DB.batch(st), exec: (sql) => DB.exec(px(sql)) };
}
const SHOP1 = { id: 1, slug: "main", name: "", status: "active", is_open: 1, tg_chat: "" };
// ---------- Workers KV cache (POS_CACHE binding — မချိတ်ရသေးလျှင် cache မသုံးဘဲ ပုံမှန်အတိုင်း အလုပ်လုပ်) ----------
// products/settings ကို ရေးသမျှ (အော်ဒါကြောင့် stock လျော့တာ အပါအဝင်) ဤဆိုင်၏ cache ကို အလိုအလျောက် ဖျက်သည်
const CACHE_WRITE_RE = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b[^;]*?\b(?:products|settings)\b/i;
const kvOn = (env) => !!(env && env.POS_CACHE && typeof env.POS_CACHE.get === "function");
async function cacheGet(env, name) {
  if (!kvOn(env)) return null;
  try { return await env.POS_CACHE.get(`${name}:${env.SID || 1}`, "json"); } catch (_) { return null; }
}
async function cachePut(env, name, val, ttl) {
  if (!kvOn(env)) return;
  try { await env.POS_CACHE.put(`${name}:${env.SID || 1}`, JSON.stringify(val), { expirationTtl: Math.max(60, ttl) }); } catch (_) {}
}
function invalWrap(DB, kv, sid) {
  const clear = () => Promise.all([kv.delete("menu:" + sid), kv.delete("status:" + sid)]).catch(() => {});
  const wrap = (st) => ({
    _s: st, _w: 1,
    bind: (...a) => wrap(st.bind(...a)),
    run: async (...a) => { const r = await st.run(...a); await clear(); return r; },
    first: async (...a) => { const r = await st.first(...a); await clear(); return r; },
    all: async (...a) => { const r = await st.all(...a); await clear(); return r; },
    raw: async (...a) => { const r = await st.raw(...a); await clear(); return r; },
  });
  return {
    prepare: (sql) => (CACHE_WRITE_RE.test(sql) ? wrap(DB.prepare(sql)) : DB.prepare(sql)),
    batch: async (sts) => { const r = await DB.batch(sts.map((x) => x._s || x)); if (sts.some((x) => x && x._w)) await clear(); return r; },
    exec: async (q) => { const r = await DB.exec(q); if (CACHE_WRITE_RE.test(q)) await clear(); return r; },
  };
}
function scopedEnv(env, shop) {
  const sid = Number(shop.id) || 1;
  const baseDB = scopeDB(env.RAW || env.DB, sid);
  return { ...env, SID: sid, SHOP: shop, RAW: env.RAW || env.DB, DB: kvOn(env) ? invalWrap(baseDB, env.POS_CACHE, sid) : baseDB,
           CHAT_ID: sid === 1 ? env.CHAT_ID : (shop.tg_chat || ""), OWNER_CHAT: env.OWNER_CHAT ?? env.CHAT_ID };
}
const vPrefix = (env) => ((env.SID || 1) === 1 ? "MS" : "S" + env.SID);

async function sha256hex(str) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function safeEq(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const randHex = (bytes) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

let globalReady = false;
async function ensureGlobal(env) {
  if (!env.DB || globalReady) return;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS rate_limits (k TEXT PRIMARY KEY, n INTEGER DEFAULT 0, t INTEGER DEFAULT 0)`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS shops (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    category TEXT DEFAULT '',
    description TEXT DEFAULT '',
    logo TEXT DEFAULT '',
    cover TEXT DEFAULT '',
    phone TEXT DEFAULT '',
    address TEXT DEFAULT '',
    owner_name TEXT DEFAULT '',
    key_hash TEXT DEFAULT '',
    status TEXT DEFAULT 'active',
    is_open INTEGER DEFAULT 1,
    tg_chat TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now'))
  )`).run();
  await env.DB.prepare(`INSERT OR IGNORE INTO shops (id, slug, name, category, status, is_open) VALUES (1, 'main', 'မြင်သာကြက်ကင်', 'ကြက်ကင်', 'active', 1)`).run();
  for (const [col, def] of [["plan", "TEXT DEFAULT 'standard'"], ["paid_until", "INTEGER"], ["approved", "INTEGER DEFAULT 1"], ["trial", "INTEGER DEFAULT 0"], ["sub_note", "TEXT DEFAULT ''"], ["biz", "TEXT DEFAULT 'food'"]]) {
    try { await env.DB.prepare(`ALTER TABLE shops ADD COLUMN ${col} ${def}`).run(); } catch (_) {}   // ရှိပြီးသားဆိုလျှင် ကျော်
  }
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS payments (id INTEGER PRIMARY KEY AUTOINCREMENT, shop_id INTEGER NOT NULL, plan TEXT, months INTEGER, amount INTEGER DEFAULT 0, method TEXT DEFAULT '', ref TEXT DEFAULT '', note TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now')))`).run();
  globalReady = true;
}

// ---------------------------------------------------------------------------
// ဆိုင်ငှားရမ်းခ (Subscription) — အစီအစဉ်၊ စမ်းသုံးကာလ၊ သက်တမ်းကုန်ခြင်း၊ ကန့်သတ်ချက်
//   paid_until = NULL → သက်တမ်းမကုန် (မူလဆိုင် / အရင်လက်ရှိဆိုင်များ)
// ---------------------------------------------------------------------------
const PLANS = {
  starter:  { name: "Starter",  price: 15000, products: 200,  staff: 2,  ai: false, promos: false },
  standard: { name: "Standard", price: 30000, products: 1000, staff: 5,  ai: true,  promos: true },
  pro:      { name: "Pro",      price: 60000, products: 5000, staff: 10, ai: true,  promos: true },
};
const OWNER_PLAN = { name: "Owner", price: 0, products: 1e9, staff: 10, ai: true, promos: true };
const TRIAL_DAYS = 14, GRACE_DAYS = 3, TRIAL_PLAN = "standard";
function planOf(shop) { return Number(shop && shop.id) === 1 ? OWNER_PLAN : (PLANS[shop && shop.plan] || PLANS.standard); }
function subState(shop) {
  if (!shop || Number(shop.id) === 1 || !shop.paid_until) return { state: "free", days_left: null, plan: Number(shop && shop.id) === 1 ? "owner" : ((shop && shop.plan) || "standard"), trial: false, paid_until: null };
  const dl = Math.ceil((Number(shop.paid_until) - nowSec()) / 86400);
  const state = dl > 5 ? "active" : dl > 0 ? "due_soon" : dl > -GRACE_DAYS ? "grace" : "expired";
  return { state, days_left: dl, plan: shop.plan || "standard", trial: !!shop.trial, paid_until: Number(shop.paid_until) };
}
const isExpired = (shop) => subState(shop).state === "expired";
function plansPublic() { return Object.entries(PLANS).map(([id, p]) => ({ id, ...p })); }
async function ownerTelegram(env, text) { try { return await sendTelegram({ ...env, CHAT_ID: env.OWNER_CHAT ?? env.CHAT_ID }, text); } catch (_) { return { ok: false }; } }

async function handlePlans(env) {
  return json({ ok: true, plans: plansPublic(), trial_days: TRIAL_DAYS, trial_plan: TRIAL_PLAN });
}
async function handleSignup(request, env) {
  const ip = clientIp(request);
  if (parseInt(request.headers.get("content-length") || "0", 10) > 6000) return json({ ok: false, error: "ကြီးလွန်းသည်" }, 413);
  if (await rateTake(env, "sg:" + ip, 3, 86400)) return json({ ok: false, error: "ဒီနေ့ စာရင်းသွင်းမှု များလွန်းသည် — နောက်မှ ပြန်ကြိုးစားပါ" }, 429);
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  if (!(await verifyTurnstile(env, b.cf_token, ip))) return json({ ok: false, error: "လူစစ်ဆေးမှု မအောင်မြင်ပါ — စာမျက်နှာကို refresh လုပ်ပါ" }, 400);
  const name = cleanText(b.name, 60), owner = cleanText(b.owner_name, 60), phone = cleanText(b.phone, 30), cat = cleanText(b.category, 40), biz = b.biz === "retail" ? "retail" : "food";
  if (!name) return json({ ok: false, error: "ဆိုင်အမည် ဖြည့်ပါ" }, 400);
  if (!owner) return json({ ok: false, error: "ပိုင်ရှင်အမည် ဖြည့်ပါ" }, 400);
  if (phone.replace(/\D/g, "").length < 7) return json({ ok: false, error: "ဖုန်းနံပါတ် မှန်အောင်ဖြည့်ပါ" }, 400);
  if (await rateTake(env, "sgph:" + phone.replace(/\D/g, ""), 2, 86400)) return json({ ok: false, error: "ဤဖုန်းနံပါတ်ဖြင့် စာရင်းသွင်းပြီး ဖြစ်နေသည်" }, 429);
  const pend = await env.DB.prepare(`SELECT COUNT(*) c FROM shops WHERE approved = 0`).first();
  if ((pend && pend.c) >= 40) return json({ ok: false, error: "ယခု စာရင်းသွင်းမှု များနေသည် — ခဏနောက်မှ ပြန်ကြိုးစားပါ" }, 503);
  let slug = String(b.slug || "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "").replace(/^-+|-+$/g, "").slice(0, 30);
  if (!slug || slug.length < 3 || RESERVED_SLUGS.has(slug)) slug = "shop" + randHex(3);
  if (await env.DB.prepare(`SELECT 1 x FROM shops WHERE slug = ?`).bind(slug).first()) slug = slug.slice(0, 24) + randHex(2);
  const secret = randHex(16);
  const until = nowSec() + TRIAL_DAYS * 86400;
  const r = await env.DB.prepare(`INSERT INTO shops (slug, name, category, biz, phone, owner_name, key_hash, status, is_open, plan, paid_until, approved, trial) VALUES (?,?,?,?,?,?,?, 'active', 1, ?, ?, 0, 1)`)
    .bind(slug, name, cat, biz, phone, owner, await sha256hex(secret), TRIAL_PLAN, until).run();
  const nid = r.meta.last_row_id;
  const row = await env.DB.prepare(`SELECT * FROM shops WHERE id = ?`).bind(nid).first();
  await ensureSchema(scopedEnv(env, row));
  await ownerTelegram(env, `🆕 ဆိုင်အသစ် စာရင်းသွင်းသည်\nဆိုင်: ${name}\nပိုင်ရှင်: ${owner}\nဖုန်း: ${phone}\nLink: ${slug}\nAdmin → ဆိုင်များ မှာ အတည်ပြုပါ`);
  return json({ ok: true, key: `v${nid}.${secret}`, slug, trial_days: TRIAL_DAYS, shop: { id: nid, name } });
}
async function handleSubscription(request, env, url, path, ident, rootEnv) {
  const shop = ident.shop;
  const raw = rootEnv.RAW || rootEnv.DB;
  const full = Number(shop.id) === 1 ? shop : (await raw.prepare(`SELECT * FROM shops WHERE id = ?`).bind(shop.id).first()) || shop;
  if (path === "/api/admin/subscription" && request.method === "GET") {
    const st = subState(full), pl = planOf(full);
    const pc = await env.DB.prepare(`SELECT COUNT(*) c FROM products`).first();
    const sc = await env.DB.prepare(`SELECT COUNT(*) c FROM staff`).first().catch(() => ({ c: 0 }));
    const info = await getSetting({ DB: raw }, "pay_info", "");
    return json({ ok: true, ...st, plan_name: pl.name, limits: { products: pl.products >= 1e9 ? null : pl.products, staff: pl.staff, ai: pl.ai, promos: pl.promos },
      usage: { products: (pc && pc.c) || 0, staff: (sc && sc.c) || 0 }, plans: plansPublic(), pay_info: info, shop_id: Number(shop.id) });
  }
  if (path === "/api/admin/subscription/notify" && request.method === "POST") {
    if (Number(shop.id) === 1) return json({ ok: false, error: "မူလဆိုင်အတွက် မလိုပါ" }, 400);
    if (await rateTake(rootEnv, "subn:" + shop.id, 6, 86400)) return json({ ok: false, error: "ဒီနေ့ အကြိမ်များလွန်းသည်" }, 429);
    let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    const plan = PLANS[b.plan] ? b.plan : (full.plan || "standard"); const months = clampInt(b.months, 1, 12, 1);
    const amount = PLANS[plan].price * months;
    await ownerTelegram(rootEnv, `💰 ကြေးပေးပြီးကြောင်း အကြောင်းကြားသည်\nဆိုင်: ${shop.name} (#${shop.id})\nအစီအစဉ်: ${PLANS[plan].name} x ${months} လ = ${amount.toLocaleString("en-US")} Ks\nရည်ညွှန်း/Ref: ${cleanText(b.ref, 60) || "-"}\nမှတ်ချက်: ${cleanText(b.note, 120) || "-"}\nစစ်ပြီး Admin → ဆိုင်များ မှာ ကြေးလက်ခံမှတ်ပါ`);
    return json({ ok: true });
  }
  return json({ ok: false, error: "Not found" }, 404);
}
async function handleShopBilling(request, env, id, sub) {
  const row = await getShop(env, id);
  if (!row) return json({ ok: false, error: "ဆိုင် မတွေ့ပါ" }, 404);
  if (id === 1) return json({ ok: false, error: "မူလဆိုင်သည် ကြေးမလိုပါ" }, 400);
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  if (sub === "payment") {
    const plan = PLANS[b.plan] ? b.plan : (row.plan || "standard");
    const months = clampInt(b.months, 1, 24, 1);
    const amount = Number.isFinite(Number(b.amount)) && Number(b.amount) > 0 ? Math.round(Number(b.amount)) : PLANS[plan].price * months;
    const base = Math.max(nowSec(), Number(row.paid_until) || 0);
    const until = base + months * 30 * 86400;
    await env.DB.prepare(`UPDATE shops SET plan = ?, paid_until = ?, trial = 0, status = 'active', approved = 1 WHERE id = ?`).bind(plan, until, id).run();
    await env.DB.prepare(`INSERT INTO payments (shop_id, plan, months, amount, method, ref, note) VALUES (?,?,?,?,?,?,?)`)
      .bind(id, plan, months, amount, cleanText(b.method, 30), cleanText(b.ref, 60), cleanText(b.note, 120)).run();
    if (row.tg_chat) await sendTelegram({ ...env, CHAT_ID: row.tg_chat }, `✅ ကြေးလက်ခံပြီးပါပြီ — ${PLANS[plan].name} (${months} လ)\nသက်တမ်း: ${new Date(until * 1000).toISOString().slice(0, 10)} အထိ`).catch(() => {});
    return json({ ok: true, paid_until: until, plan });
  }
  if (sub === "sub") {   // လက်ဖြင့် ပြင်ရန် (အစီအစဉ်၊ သက်တမ်းရက်စွဲ၊ ဈေးကွက်ပြသမှု)
    const sets = [], vals = [];
    if (b.plan !== undefined && PLANS[b.plan]) { sets.push("plan = ?"); vals.push(b.plan); }
    if (b.approved !== undefined) { sets.push("approved = ?"); vals.push(b.approved ? 1 : 0); }
    if (b.paid_until !== undefined) {
      if (b.paid_until === null || b.paid_until === "") { sets.push("paid_until = NULL"); }
      else { const t = Date.parse(String(b.paid_until) + "T23:59:59Z"); if (!Number.isFinite(t)) return json({ ok: false, error: "ရက်စွဲ မမှန်ပါ" }, 400); sets.push("paid_until = ?"); vals.push(Math.floor(t / 1000)); }
    }
    if (!sets.length) return json({ ok: false, error: "ပြင်စရာ မရှိ" }, 400);
    await env.DB.prepare(`UPDATE shops SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, id).run();
    return json({ ok: true });
  }
  return json({ ok: false, error: "Not found" }, 404);
}

async function getShop(env, ref) {
  const raw = env.RAW || env.DB;
  const r = String(ref ?? "").trim().toLowerCase();
  if (!r || r.length > 40) return null;
  try {
    return (/^\d+$/.test(r)
      ? await raw.prepare(`SELECT * FROM shops WHERE id = ?`).bind(Number(r)).first()
      : await raw.prepare(`SELECT * FROM shops WHERE slug = ?`).bind(r).first()) || null;
  } catch (_) { return null; }
}

// ဝယ်သူဘက် (public) — ?shop=slug မပါလျှင် မူလဆိုင် (ဆိုင် ၁) ဖြစ်ပြီး အရင်အတိုင်း အလုပ်လုပ်သည်
async function publicShopEnv(request, env, url) {
  const ref = url.searchParams.get("shop") || "";
  if (!ref) return scopedEnv(env, SHOP1);
  const row = await getShop(env, ref);
  if (!row || row.status !== "active" || isExpired(row)) return null;
  return scopedEnv(env, row);
}

// Admin ဘက် — Owner key (ADMIN_KEY) သို့မဟုတ် ဆိုင်ပိုင်ရှင် key (v<id>.<secret>)
async function adminIdentity(request, env) {
  const key = request.headers.get("X-Admin-Key") || "";
  if (!key) return null;
  if (key.startsWith("ss.") && key.length > 20 && key.length < 80) { try { return await sessIdentity(request, env, key); } catch (_) { return null; } }
  if (key.startsWith("sf") && key.length < 80 && /^sf\d/.test(key)) { try { return await staffIdentity(request, env, key); } catch (_) { return null; } }
  if (key.startsWith("pk.") && key.length > 20 && key.length < 80) { try { return await pkIdentity(request, env, key); } catch (_) { return null; } }
  if (requireAdmin(request, env)) {
    const want = String(request.headers.get("X-Shop") || "").trim();
    if (want && want !== "1" && want !== "main") {
      const sh = await getShop(env, want);
      return sh ? { role: "owner", shop: sh } : { role: "owner", missing: true };
    }
    return { role: "owner", shop: (await getShop(env, 1)) || SHOP1 };
  }
  const m = key.match(/^v(\d{1,6})\.([0-9a-f]{24,64})$/);
  if (!m || Number(m[1]) === 1) return null;
  let shop = null;
  try { shop = await env.DB.prepare(`SELECT * FROM shops WHERE id = ?`).bind(Number(m[1])).first(); } catch (_) {}
  if (!shop || !shop.key_hash) return null;
  if (!safeEq(await sha256hex(m[2]), shop.key_hash)) return null;
  return { role: "vendor", shop };
}

const SHOP_PUBLIC_COLS = "id, slug, name, category, description, logo, cover, phone, address, is_open";
// PWA manifest — ဆိုင်တစ်ခုချင်းစီအတွက် (အမည်၊ start_url၊ logo icon)
function shortName(n) {   // မြန်မာစာ combining mark များ မပြတ်စေရန် grapheme ဖြင့် ဖြတ်
  try { return [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(n)].slice(0, 12).map((s) => s.segment).join(""); } catch (_) { return n.slice(0, 12); }
}
async function handleManifest(request, env, url) {
  const ref = String(url.searchParams.get("shop") || "").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 30);
  const main = !ref || ref === "main";
  const row = main ? ((await getShop(env, 1)) || SHOP1) : await getShop(env, ref);
  if (!row || row.status === "suspended") return json({ ok: false, error: "ဆိုင် မတွေ့ပါ" }, 404);
  const name = String(row.name || "").trim() || "မြင်သာ";
  const qs = main ? "" : `shop=${ref}&`;
  const logo = /^(https?:\/\/|\/)/i.test(String(row.logo || "")) ? String(row.logo) : "";
  const icons = logo
    ? [{ src: logo, sizes: "192x192", purpose: "any" }, { src: logo, sizes: "512x512", purpose: "any" }]
    : [{ src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
       { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
       { src: "/icons/icon-512-maskable.png", sizes: "512x512", type: "image/png", purpose: "maskable" }];
  const m = {
    id: main ? "/" : `/?shop=${ref}`, name, short_name: shortName(name),
    description: `${name} — အွန်လိုင်းမှ မှာယူရန်`,
    start_url: `/?${qs}source=pwa`, scope: "/", display: "standalone", display_override: ["standalone", "minimal-ui"],
    orientation: "portrait", background_color: "#052E26", theme_color: "#083D31", lang: "my", dir: "ltr", categories: ["shopping", "food"],
    icons,
    shortcuts: [{ name: "ဆိုင်များ", url: "/shops.html" }, { name: "ဆုများ", url: `/promos.html${main ? "" : "?shop=" + ref}` }],
  };
  return new Response(JSON.stringify(m), { headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "public, max-age=600" } });
}
async function handleShopList(env, request) {
  if (!env.DB) return json({ ok: true, shops: [] });
  if (await rateTake(env, "shl:" + clientIp(request), 120, 600)) return json({ ok: false, error: "ခဏစောင့်ပါ" }, 429);
  const rows = (await env.DB.prepare(`SELECT ${SHOP_PUBLIC_COLS} FROM shops WHERE status = 'active' AND COALESCE(approved, 1) = 1 AND (paid_until IS NULL OR paid_until > ?) ORDER BY id`).bind(nowSec() - GRACE_DAYS * 86400).all()).results || [];
  for (const r of rows) {
    if (r.id === 1) {   // မူလဆိုင် — ဖွင့်/ပိတ်ကို settings ကနေ တိုက်ရိုက်ယူ
      try { const o = await env.DB.prepare(`SELECT v FROM settings WHERE k = 'shop_open'`).first(); r.is_open = o && String(o.v) === "0" ? 0 : 1; } catch (_) {}
    }
  }
  return json({ ok: true, shops: rows });
}

const URL_OK = (v) => { v = String(v ?? "").trim(); return /^https?:\/\/[^\s<>"']{4,480}$/i.test(v) ? v : ""; };
function shopFields(b, allowAdmin) {
  const f = {};
  if (b.name !== undefined) { const n = cleanText(b.name, 60); if (n) f.name = n; }
  if (b.category !== undefined) f.category = cleanText(b.category, 40);
  if (b.description !== undefined) f.description = cleanText(b.description, 240);
  if (b.logo !== undefined) f.logo = URL_OK(b.logo);
  if (b.cover !== undefined) f.cover = URL_OK(b.cover);
  if (b.phone !== undefined) f.phone = cleanText(b.phone, 30);
  if (b.address !== undefined) f.address = cleanText(b.address, 120);
  if (b.biz !== undefined) f.biz = b.biz === "retail" ? "retail" : "food";
  if (b.tg_chat !== undefined) f.tg_chat = /^-?\d{3,20}$/.test(String(b.tg_chat).trim()) ? String(b.tg_chat).trim() : "";
  if (allowAdmin) {
    if (b.owner_name !== undefined) f.owner_name = cleanText(b.owner_name, 60);
    if (b.status !== undefined && ["active", "suspended"].includes(b.status)) f.status = b.status;
  }
  return f;
}
async function saveShopFields(env, id, f) {
  const keys = Object.keys(f);
  if (!keys.length) return;
  await env.DB.prepare(`UPDATE shops SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).bind(...keys.map((k) => f[k]), id).run();
}

// ဆိုင်ပိုင်ရှင် (သို့) Owner — မိမိဆိုင်၏ ပရိုဖိုင်
async function handleShopProfile(request, env) {
  const raw = env.RAW;
  if (request.method === "GET") {
    const r = await raw.prepare(`SELECT ${SHOP_PUBLIC_COLS}, status, tg_chat FROM shops WHERE id = ?`).bind(env.SID).first();
    return json({ ok: true, shop: r });
  }
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON body" }, 400); }
  const f = shopFields(b || {}, false);
  if (env.SID === 1) delete f.tg_chat;   // မူလဆိုင်က Worker ၏ CHAT_ID ကို သုံးသည်
  await saveShopFields({ DB: raw }, env.SID, f);
  const r = await raw.prepare(`SELECT ${SHOP_PUBLIC_COLS}, status, tg_chat FROM shops WHERE id = ?`).bind(env.SID).first();
  return json({ ok: true, shop: r });
}

// Owner သာ — ဆိုင်များ စီမံခြင်း
const RESERVED_SLUGS = new Set(["main", "admin", "api", "shops", "shop", "index", "www"]);
async function handleShopsAdmin(request, env, path) {
  const m = path.match(/^\/api\/admin\/shops(?:\/(\d+))?(?:\/(key|payment|sub))?$/);
  if (!m) return json({ ok: false, error: "Not found" }, 404);
  const id = m[1] ? Number(m[1]) : null, sub = m[2];
  const raw = env;

  if (!id && request.method === "GET") {
    const rows = (await raw.DB.prepare(`SELECT id, slug, name, category, description, logo, cover, phone, address, owner_name, status, is_open, tg_chat, created_at, plan, paid_until, approved, trial FROM shops ORDER BY id`).all()).results || [];
    for (const r of rows) { r.sub = subState(r); }
    for (const r of rows) {
      r.orders = 0; r.revenue = 0; r.today = 0;
      try {
        const se = scopedEnv(raw, r);
        const a = await se.DB.prepare(`SELECT COUNT(*) c, COALESCE(SUM(total),0) t FROM orders WHERE status != 'Cancelled'`).first();
        const d = await se.DB.prepare(`SELECT COALESCE(SUM(total),0) t FROM orders WHERE status != 'Cancelled' AND date(created_at,'+390 minutes') = date('now','+390 minutes')`).first();
        r.orders = a?.c || 0; r.revenue = a?.t || 0; r.today = d?.t || 0;
      } catch (_) {}
    }
    return json({ ok: true, shops: rows });
  }

  if (!id && request.method === "POST") {
    let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON body" }, 400); }
    const f = shopFields(b || {}, true);
    if (!f.name) return json({ ok: false, error: "ဆိုင်အမည် လိုအပ်ပါသည်" }, 400);
    let slug = String(b.slug || "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "").replace(/^-+|-+$/g, "").slice(0, 30);
    if (!slug) slug = "shop" + randHex(3);
    if (slug.length < 3 || RESERVED_SLUGS.has(slug)) return json({ ok: false, error: "Link အမည် (slug) မရနိုင်ပါ — အင်္ဂလိပ်စာလုံး/ဂဏန်း ၃ လုံးအထက် ထည့်ပါ" }, 400);
    if (await raw.DB.prepare(`SELECT 1 x FROM shops WHERE slug = ?`).bind(slug).first()) return json({ ok: false, error: "ဤ Link အမည် ရှိပြီးသားပါ" }, 400);
    const secret = randHex(16);
    const hash = await sha256hex(secret);
    const r = await raw.DB.prepare(`INSERT INTO shops (slug, name, category, biz, description, logo, cover, phone, address, owner_name, key_hash, status, is_open, tg_chat)
        VALUES (?,?,?,?,?,?,?,?,?,?,?, 'active', 1, ?)`)
      .bind(slug, f.name, f.category || "", f.biz || "food", f.description || "", f.logo || "", f.cover || "", f.phone || "", f.address || "", f.owner_name || "", hash, f.tg_chat || "").run();
    const nid = r.meta.last_row_id;
    const row = await raw.DB.prepare(`SELECT * FROM shops WHERE id = ?`).bind(nid).first();
    await ensureSchema(scopedEnv(raw, row));
    delete row.key_hash;
    return json({ ok: true, shop: row, key: `v${nid}.${secret}` });
  }

  // ဆိုင်ဖျက်ခြင်း — Owner Key ကို ထပ်ရိုက်ထည့်မှသာ (session token မလုံလောက်)
  if (id && !sub && request.method === "DELETE") {
    if (id === 1) return json({ ok: false, error: "မူလဆိုင်ကို မဖျက်ရပါ" }, 400);
    if (await rateTake(env, "shopdel:" + clientIp(request), 5, 900)) return json({ ok: false, error: "မှားနေပါသည် — ၁၅ မိနစ်စောင့်ပါ" }, 429);
    let b; try { b = await request.json(); } catch { b = {}; }
    const expected = String(env.ADMIN_KEY || "");
    if (!expected || !safeEq(String(b?.key || ""), expected)) return json({ ok: false, error: "Admin Key မမှန်ပါ" }, 403);
    const row = await getShop(raw, id);
    if (!row) return json({ ok: false, error: "ဆိုင် မတွေ့ပါ" }, 404);
    for (const t of ["orders", "products", "promos", "push_subs", "settings", "images", "reward_rules", "reward_claims", "customer_notes", "stock_log", "audit_log", "staff"]) {
      await raw.DB.prepare(`DROP TABLE IF EXISTS s${id}_${t}`).run().catch(() => {});
    }
    await raw.DB.prepare(`DELETE FROM admin_sessions WHERE shop_id = ?`).bind(id).run().catch(() => {});
    await raw.DB.prepare(`DELETE FROM pk_sessions WHERE cred_id IN (SELECT cred_id FROM passkeys WHERE shop_id = ?)`).bind(id).run().catch(() => {});
    await raw.DB.prepare(`DELETE FROM passkeys WHERE shop_id = ?`).bind(id).run().catch(() => {});
    await raw.DB.prepare(`DELETE FROM shops WHERE id = ?`).bind(id).run();
    return json({ ok: true });
  }
  if (id && (sub === "payment" || sub === "sub") && request.method === "POST") return handleShopBilling(request, env, id, sub);
  if (id && sub === "key" && request.method === "POST") {
    if (id === 1) return json({ ok: false, error: "မူလဆိုင်သည် Owner Key ကို သုံးသည်" }, 400);
    const row = await getShop(raw, id);
    if (!row) return json({ ok: false, error: "ဆိုင် မတွေ့ပါ" }, 404);
    const secret = randHex(16);
    await raw.DB.prepare(`UPDATE shops SET key_hash = ? WHERE id = ?`).bind(await sha256hex(secret), id).run();
    return json({ ok: true, key: `v${id}.${secret}` });
  }

  if (id && (request.method === "PATCH" || request.method === "PUT")) {
    let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON body" }, 400); }
    const row = await getShop(raw, id);
    if (!row) return json({ ok: false, error: "ဆိုင် မတွေ့ပါ" }, 404);
    const f = shopFields(b || {}, true);
    if (id === 1) { delete f.status; delete f.tg_chat; }
    await saveShopFields(raw, id, f);
    const r = await getShop(raw, id); delete r.key_hash;
    return json({ ok: true, shop: r });
  }
  return json({ ok: false, error: "Not found" }, 404);
}

// ===========================================================================
// ပုံ upload (D1 ထဲသိမ်း၊ Cloudflare cache ဖြင့် ပြန်ပေး) + ဆိုင်မျက်နှာစာ စာသားများ
// ===========================================================================
const IMG_MAX_BYTES = 450000;   // browser က ကျုံ့ပြီးသား (≈ 100–250KB) ပို့ရမည်
function imgMagicOk(mime, b64head) {
  try {
    const bin = atob(b64head.slice(0, 24));
    const h = [...bin].map((c) => c.charCodeAt(0));
    if (mime === "image/jpeg") return h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff;
    if (mime === "image/png") return h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4e && h[3] === 0x47;
    if (mime === "image/webp") return bin.slice(0, 4) === "RIFF" && bin.slice(8, 12) === "WEBP";
  } catch (_) {}
  return false;
}
async function handleUpload(request, env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  if (parseInt(request.headers.get("content-length") || "0", 10) > 700000) return json({ ok: false, error: "ပုံ ကြီးလွန်းပါသည်" }, 413);
  if (await rateTake(env, "up:" + (env.SID || 1), 150, 3600)) return json({ ok: false, error: "ပုံတင်သည့် အကြိမ်ရေ များလွန်းပါသည်၊ ခဏစောင့်ပါ" }, 429);
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON body" }, 400); }
  const data = String(b?.data || "");
  const comma = data.indexOf(",");
  const head = data.slice(0, comma), b64 = data.slice(comma + 1);
  const mm = /^data:(image\/(?:jpeg|png|webp));base64$/.exec(head);
  if (comma < 0 || !mm || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return json({ ok: false, error: "JPG / PNG / WEBP ပုံသာ တင်နိုင်ပါသည်" }, 400);
  const bytes = Math.floor((b64.length * 3) / 4);
  if (bytes > IMG_MAX_BYTES) return json({ ok: false, error: "ပုံ ကြီးလွန်းပါသည် (ကျုံ့၍မရပါ)" }, 413);
  if (!imgMagicOk(mm[1], b64)) return json({ ok: false, error: "ပုံဖိုင် မမှန်ပါ" }, 400);
  if (env.MY_BUCKET && typeof env.MY_BUCKET.put === "function") {   // R2 — D1 ထဲ base64 မသိမ်းတော့
    const sid = env.SID || 1, ext = mm[1] === "image/jpeg" ? "jpg" : mm[1] === "image/png" ? "png" : "webp", name = `${crypto.randomUUID()}.${ext}`;
    try {
      await env.MY_BUCKET.put(`s${sid}/${name}`, Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), { httpMetadata: { contentType: mm[1] } });
      return json({ ok: true, id: name, url: `${new URL(request.url).origin}/api/img/r/${sid}/${name}`, bytes, store: "r2" });
    } catch (e) { console.log("R2 put failed, falling back to D1:", e.message); }
  }
  const r = await env.DB.prepare(`INSERT INTO images (mime, data, bytes) VALUES (?, ?, ?)`).bind(mm[1], b64, bytes).run();
  const id = r.meta.last_row_id;
  const url = `${new URL(request.url).origin}/api/img/${id}` + ((env.SID || 1) === 1 ? "" : `?shop=${encodeURIComponent((env.SHOP && env.SHOP.slug) || "")}`);
  return json({ ok: true, id, url, bytes });
}
async function handleImage(request, env, id, ctx) {
  const cache = typeof caches !== "undefined" && caches.default ? caches.default : null;
  const key = new Request(request.url, { method: "GET" });
  if (cache) { const hit = await cache.match(key).catch(() => null); if (hit) return hit; }
  const bucket = env.MY_BUCKET && typeof env.MY_BUCKET.get === "function" ? env.MY_BUCKET : null, lk = `s${env.SID || 1}/legacy-${id}`;
  if (bucket) {   // ဟောင်းပုံများ — ပထမဆုံးကြည့်ချိန် R2 ဆီ ကူး၊ နောက်တစ်ကြိမ်မှစ D1 ကို မထိ
    try {
      const o = await bucket.get(lk);
      if (o) { const h = new Headers(); o.writeHttpMetadata(h); h.set("Cache-Control", "public, max-age=31536000, immutable"); return new Response(o.body, { headers: h }); }
    } catch (_) {}
  }
  const r = await env.DB.prepare(`SELECT mime, data FROM images WHERE id = ?`).bind(id).first();
  if (!r) return json({ ok: false, error: "Not found" }, 404);
  const bin = Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0));
  if (bucket && ctx && ctx.waitUntil) ctx.waitUntil(bucket.put(lk, bin, { httpMetadata: { contentType: r.mime } }).catch(() => {}));
  const res = new Response(bin, { headers: { "Content-Type": r.mime, "Cache-Control": "public, max-age=31536000, immutable" } });
  if (cache) { const p = cache.put(key, res.clone()).catch(() => {}); if (ctx && ctx.waitUntil) ctx.waitUntil(p); }
  return res;
}

async function handleR2Image(request, env, sid, name, ctx) {
  if (!env.MY_BUCKET || typeof env.MY_BUCKET.get !== "function") return json({ ok: false, error: "Not found" }, 404);
  const cache = typeof caches !== "undefined" && caches.default ? caches.default : null;
  const ck = new Request(request.url, { method: "GET" });
  if (cache) { const hit = await cache.match(ck).catch(() => null); if (hit) return hit; }
  const o = await env.MY_BUCKET.get(`s${sid}/${name}`);
  if (!o) return json({ ok: false, error: "Not found" }, 404);
  const h = new Headers(); o.writeHttpMetadata(h);
  if (o.httpEtag) h.set("etag", o.httpEtag);
  h.set("Cache-Control", "public, max-age=31536000, immutable");
  if (request.headers.get("If-None-Match") && o.httpEtag && request.headers.get("If-None-Match") === o.httpEtag) return new Response(null, { status: 304, headers: h });
  const res = new Response(o.body, { headers: h });
  if (cache) { const pr = cache.put(ck, res.clone()).catch(() => {}); if (ctx && ctx.waitUntil) ctx.waitUntil(pr); }
  return res;
}

const IMG_URL = (v) => { v = String(v ?? "").trim(); return /^https?:\/\/[^\s<>"']{4,500}$/i.test(v) ? v : ""; };
// ---------- Banner စနစ် (v18) ----------
const BN_POS = ["top", "cats", "mid"], BN_THEME = ["green", "gold", "dark", "light"], BN_ANIM = ["slide", "fade", "zoom"], PU_FREQ = ["always", "session", "day", "once"];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function cleanLink(v) {
  v = String(v ?? "").trim().slice(0, 300);
  if (!v || v === "menu" || v === "promos") return v;
  if (/^cat:.{1,60}$/.test(v)) return v.replace(/[<>"]/g, "");
  if (/^item:\d{1,9}$/.test(v)) return v;
  return /^https?:\/\/[^\s<>"']{4,290}$/i.test(v) ? v : "";
}
function cleanBanners(arr) {
  const out = [], used = new Set();
  for (const x of (Array.isArray(arr) ? arr : []).slice(0, 20)) {
    const imgs = [...new Set([IMG_URL(x?.img), ...(Array.isArray(x?.imgs) ? x.imgs : []).map(IMG_URL)].filter(Boolean))].slice(0, 8);
    const img = imgs[0] || "", title = cleanText(x?.title, 60);
    if (!img && !title) continue;
    let id = String(x?.id ?? "").replace(/[^a-z0-9]/gi, "").slice(0, 10);
    if (!id || used.has(id)) id = "b" + Math.random().toString(36).slice(2, 8);
    used.add(id);
    out.push({
      id, img, imgs, title, sub: cleanText(x?.sub, 100), kick: cleanText(x?.kick, 40), btn: cleanText(x?.btn, 30), link: cleanLink(x?.link),
      pos: BN_POS.includes(x?.pos) ? x.pos : "top", theme: BN_THEME.includes(x?.theme) ? x.theme : "green",
      on: x?.on === 0 || x?.on === false ? 0 : 1, start: DATE_RE.test(x?.start || "") ? x.start : "", end: DATE_RE.test(x?.end || "") ? x.end : "",
    });
  }
  return out;
}
function cleanBopts(o) {
  o = o && typeof o === "object" ? o : {};
  return { speed: Math.max(2, Math.min(20, parseInt(o.speed, 10) || 5)), anim: BN_ANIM.includes(o.anim) ? o.anim : "slide" };
}
function cleanPopup(o) {
  o = o && typeof o === "object" ? o : {};
  return {
    on: o.on ? 1 : 0, ...(() => { const imgs = [...new Set([IMG_URL(o.img), ...(Array.isArray(o.imgs) ? o.imgs : []).map(IMG_URL)].filter(Boolean))].slice(0, 8); return { img: imgs[0] || "", imgs }; })(), title: cleanText(o.title, 60), text: cleanText(o.text, 240), btn: cleanText(o.btn, 30), link: cleanLink(o.link),
    freq: PU_FREQ.includes(o.freq) ? o.freq : "day", delay: Math.max(0, Math.min(30, parseInt(o.delay, 10) || 0)),
    start: DATE_RE.test(o.start || "") ? o.start : "", end: DATE_RE.test(o.end || "") ? o.end : "",
  };
}
const bnInWindow = (x, today) => (!x.start || x.start <= today) && (!x.end || x.end >= today);
async function contentCfg(env, admin) {
  let slides = [];
  try { const a = JSON.parse(await getSetting(env, "banner_slides", "[]")); if (Array.isArray(a)) slides = a; } catch (_) {}
  slides = slides.slice(0, 6).map((x) => ({ img: IMG_URL(x?.img), title: cleanText(x?.title, 60), sub: cleanText(x?.sub, 100) }));
  let banners = null;
  try { const raw = await getSetting(env, "banners_json", ""); if (raw) banners = cleanBanners(JSON.parse(raw)); } catch (_) {}
  if (!banners) banners = cleanBanners(slides.map((x, i) => ({ ...x, id: "l" + i })));   // မူလ slide များကို အလိုအလျောက် ပြောင်း
  let bopts = cleanBopts(null), popup = cleanPopup(null);
  try { bopts = cleanBopts(JSON.parse(await getSetting(env, "bopts_json", "{}"))); } catch (_) {}
  try { popup = cleanPopup(JSON.parse(await getSetting(env, "popup_json", "{}"))); } catch (_) {}
  const today = mmtDate();
  if (!admin) {
    banners = banners.filter((x) => x.on && bnInWindow(x, today));
    if (!popup.on || !bnInWindow(popup, today) || (!popup.img && !popup.title)) popup = null;
  }
  return {
    kicker: await getSetting(env, "banner_kicker", ""),
    title: await getSetting(env, "banner_title", ""),
    btn: await getSetting(env, "banner_btn", ""),
    slides,
    banners, bopts, popup,
    notice_on: (await getSetting(env, "notice_on", "0")) === "1",
    notice_text: await getSetting(env, "notice_text", ""),
    notice_closed: await getSetting(env, "notice_closed", ""),
  };
}
async function saveContent(env, b) {
  if (b.banner_kicker !== undefined) await setSetting(env, "banner_kicker", cleanText(b.banner_kicker, 40));
  if (b.banner_title !== undefined) await setSetting(env, "banner_title", cleanText(b.banner_title, 60));
  if (b.banner_btn !== undefined) await setSetting(env, "banner_btn", cleanText(b.banner_btn, 30));
  if (Array.isArray(b.banner_slides)) {
    const clean = b.banner_slides.slice(0, 6).map((x) => ({ img: IMG_URL(x?.img), title: cleanText(x?.title, 60), sub: cleanText(x?.sub, 100) })).filter((x) => x.img || x.title);
    await setSetting(env, "banner_slides", JSON.stringify(clean));
  }
  if (Array.isArray(b.banners)) await setSetting(env, "banners_json", JSON.stringify(cleanBanners(b.banners)));
  if (b.bopts !== undefined) await setSetting(env, "bopts_json", JSON.stringify(cleanBopts(b.bopts)));
  if (b.popup !== undefined) await setSetting(env, "popup_json", JSON.stringify(cleanPopup(b.popup)));
  if (b.notice_on !== undefined) await setSetting(env, "notice_on", b.notice_on ? "1" : "0");
  if (b.notice_text !== undefined) await setSetting(env, "notice_text", cleanText(b.notice_text, 160));
  if (b.notice_closed !== undefined) await setSetting(env, "notice_closed", cleanText(b.notice_closed, 160));
}
async function handleCategoryRename(request, env) {
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON body" }, 400); }
  const from = cleanText(b?.from, 40), to = cleanText(b?.to, 40);
  if (!to) return json({ ok: false, error: "အမျိုးအစား အမည်အသစ် ထည့်ပါ" }, 400);
  const r = await env.DB.prepare(`UPDATE products SET category = ? WHERE category = ?`).bind(to, from).run();
  return json({ ok: true, changed: r.meta?.changes ?? 0 });
}

const readySids = new Set();
async function ensureSchema(env) {
  const sid = env.SID || 1;
  if (!env.DB || readySids.has(sid)) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT DEFAULT (datetime('now')),
      actor TEXT, role TEXT, method TEXT, path TEXT, summary TEXT, ip TEXT
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS staff (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'cashier',
      key_hash TEXT NOT NULL, active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')), last_used TEXT
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      voucher_code TEXT,
      customer_name TEXT,
      phone TEXT,
      items_json TEXT,
      total INTEGER,
      status TEXT DEFAULT 'New',
      payment_status TEXT DEFAULT 'Pending',
      created_at TEXT DEFAULT (datetime('now'))
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      price INTEGER DEFAULT 0,
      category TEXT DEFAULT '',
      image TEXT DEFAULT '',
      available INTEGER DEFAULT 1,
      stock INTEGER DEFAULT 0,
      low_stock_threshold INTEGER DEFAULT 10,
      created_at TEXT DEFAULT (datetime('now'))
    )`),
  ]);
  const extraCols = [
    ["delivery_type", "TEXT DEFAULT 'pickup'"],   // pickup | delivery
    ["address", "TEXT DEFAULT ''"],               // delivery လိပ်စာ
    ["pickup_date", "TEXT DEFAULT ''"],
    ["pickup_time", "TEXT DEFAULT ''"],
    ["pickup_day", "TEXT DEFAULT ''"],      // လာယူမည့်ရက် YYYY-MM-DD (မြန်မာစံတော်ချိန်) — ကြိုမှာ ခွဲရန်
    ["tg_ok", "INTEGER"],                    // Telegram သို့ ပို့မြောက်/မမြောက် (1/0)
    ["remind_count", "INTEGER DEFAULT 0"],   // သတိပေးချက် ပို့ပြီးအကြိမ်ရေ
    ["reminded_at", "TEXT"],                 // နောက်ဆုံး သတိပေးချိန်
    ["packs_json", "TEXT DEFAULT ''"],       // ထုပ်ခွဲပေးရန် (ထုပ် ၁၊ ထုပ် ၂ ...)
    ["discount", "INTEGER DEFAULT 0"],       // Promo / ဖောက်သည်ဟောင်း လျှော့ဈေး
    ["promo_code", "TEXT DEFAULT ''"],
    ["customer_note", "TEXT DEFAULT ''"],   // ဝယ်သူ၏ မှတ်ချက် (ထုပ်ပိုးပုံ၊ အချဉ်ရည်၊ စပ်/မစပ် ...)
  ];
  for (const [col, def] of extraCols) {
    try {
      await env.DB.prepare(`ALTER TABLE orders ADD COLUMN ${col} ${def}`).run();
    } catch (_) { /* ကော်လံ ရှိပြီးသား */ }
  }
  for (const [col, def] of [["tiers_json", "TEXT DEFAULT ''"], ["moq", "INTEGER DEFAULT 0"], ["ptype", "TEXT DEFAULT 'food'"], ["images_json", "TEXT DEFAULT ''"], ["specs_json", "TEXT DEFAULT ''"],
    ["daily_stock", "INTEGER DEFAULT 0"], ["auto_restock", "INTEGER DEFAULT 1"], ["description", "TEXT DEFAULT ''"], ["options_json", "TEXT DEFAULT ''"],
    ["sort_order", "INTEGER DEFAULT 0"], ["hidden", "INTEGER DEFAULT 0"], ["sale_price", "INTEGER DEFAULT 0"], ["sale_until", "TEXT DEFAULT ''"],
    ["badge", "TEXT DEFAULT ''"], ["cost", "INTEGER DEFAULT 0"], ["max_per_order", "INTEGER DEFAULT 0"], ["avail_from", "TEXT DEFAULT ''"], ["avail_to", "TEXT DEFAULT ''"]]) {
    try {
      await env.DB.prepare(`ALTER TABLE products ADD COLUMN ${col} ${def}`).run();
    } catch (_) { /* ကော်လံ ရှိပြီးသား */ }
  }
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS rate_limits (k TEXT PRIMARY KEY, n INTEGER DEFAULT 0, t INTEGER DEFAULT 0)`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS promos (
    code TEXT PRIMARY KEY,
    kind TEXT DEFAULT 'percent',
    value INTEGER DEFAULT 0,
    max_discount INTEGER DEFAULT 0,
    min_total INTEGER DEFAULT 0,
    phone TEXT DEFAULT '',
    max_uses INTEGER DEFAULT 0,
    per_phone INTEGER DEFAULT 1,
    expires TEXT DEFAULT '',
    active INTEGER DEFAULT 1,
    note TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now'))
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS reward_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT DEFAULT '', type TEXT DEFAULT 'orders', target INTEGER DEFAULT 10,
    kind TEXT DEFAULT 'amount', value INTEGER DEFAULT 0, max_discount INTEGER DEFAULT 0,
    min_total INTEGER DEFAULT 0, valid_days INTEGER DEFAULT 30, active INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now'))
  )`).run();
  try { await env.DB.prepare(`ALTER TABLE reward_rules ADD COLUMN since TEXT`).run(); } catch (_) { /* ရှိပြီးသား */ }
  try { await env.DB.prepare(`UPDATE reward_rules SET since = created_at WHERE since IS NULL`).run(); } catch (_) {}
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS reward_claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rule_id INTEGER, phone TEXT, cycle INTEGER, code TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE (rule_id, phone, cycle)
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS push_subs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    endpoint TEXT UNIQUE NOT NULL,
    p256dh TEXT, auth TEXT,
    label TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    last_ok TEXT,
    fail_count INTEGER DEFAULT 0
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS images (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mime TEXT, data TEXT, bytes INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now'))
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS stock_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, product_id INTEGER, name TEXT DEFAULT '', delta INTEGER DEFAULT 0, stock_after INTEGER DEFAULT 0,
    reason TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now'))
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS customer_notes (
    k TEXT PRIMARY KEY, note TEXT DEFAULT '', updated_at TEXT DEFAULT (datetime('now'))
  )`).run();
  readySids.add(sid);
}

function escMd(s) {
  // Telegram legacy Markdown ကို မပျက်စေရန် အထူးအက္ခရာများ escape လုပ်ခြင်း
  return String(s ?? "").replace(/([_*`\[])/g, "\\$1");
}

async function sendTelegram(env, text) {
  if (!env.BOT_TOKEN || !env.CHAT_ID) return { ok: false, error: "BOT_TOKEN / CHAT_ID မသတ်မှတ်ရသေးပါ" };
  const url = `https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`;
  const post = async (extra) => {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.CHAT_ID, text, disable_web_page_preview: true, ...extra }),
    });
    return r.json();
  };
  try {
    let res = await post({ parse_mode: "Markdown" });
    if (!res.ok) res = await post({}); // Markdown error ဖြစ်ရင် plain text နဲ့ ထပ်ပို့
    return res.ok ? { ok: true } : { ok: false, error: res.description || "Telegram error" };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

function adminLink(env, id) {
  const base = String(env.ADMIN_URL || "").trim().replace(/\/+$/, "");
  return base ? `${base}/orders.html#o${id}` : "";
}

// ---------------------------------------------------------------------------
// ဖုန်းနံပါတ် ချိန်ညှိ၊ မှတ်ချက် သန့်ရှင်း၊ Promo / ဖောက်သည်ဟောင်း လျှော့ဈေး
// ---------------------------------------------------------------------------
const normPhone = (s) => String(s ?? "").toLowerCase().replace(/[\s\-()+]/g, "");
const PHONE_NORM_SQL = "replace(replace(replace(replace(replace(lower(phone),' ',''),'-',''),'(',''),')',''),'+','')";
const cleanText = (s, n) => String(s ?? "").replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const mmtDate = () => mmtNow().toISOString().slice(0, 10);   // YYYY-MM-DD (မြန်မာစံတော်ချိန်)

async function loyaltyCfg(env) {
  return {
    on: (await getSetting(env, "loyal_on", "0")) === "1",
    every: clampInt(await getSetting(env, "loyal_every", "5"), 2, 100, 5),
    percent: clampInt(await getSetting(env, "loyal_percent", "10"), 0, 100, 10),   // 0 = ရာခိုင်နှုန်း မသုံး
    fixed: clampInt(await getSetting(env, "loyal_fixed", "0"), 0, 99999999, 0),     // 0 = ငွေပမာဏ မသုံး
    max: clampInt(await getSetting(env, "loyal_max", "0"), 0, 99999999, 0),
    min: clampInt(await getSetting(env, "loyal_min", "0"), 0, 99999999, 0),       // တစ်ကြိမ်လျှင် အနည်းဆုံး ဝယ်ငွေ — ဒီထက်နည်းသော အော်ဒါကို အကြိမ်မရေတွက်၊ လျှော့မပေး (0 = ကန့်မထား)
    since: await getSetting(env, "loyal_since", ""),   // ဤအချိန်နောက်ပိုင်း အော်ဒါများကိုသာ ရေတွက် (UTC "YYYY-MM-DD HH:MM:SS")
  };
}

function loyalText(L) {
  const a = [];
  if (L.percent > 0) a.push(`${L.percent}%`);
  if (L.fixed > 0) a.push(`${Number(L.fixed).toLocaleString("en-US")} Ks`);
  return a.join(" + ");
}

async function priorOrders(env, pn, since, min = 0) {
  if (!pn) return 0;
  const r = await env.DB
    .prepare(`SELECT COUNT(*) c FROM orders WHERE COALESCE(status,'') != 'Cancelled' AND ${PHONE_NORM_SQL} = ?` + (since ? ` AND created_at >= ?` : "") + (min > 0 ? ` AND (COALESCE(total,0) + COALESCE(discount,0)) >= ?` : ""))
    .bind(...(since ? [pn, since] : [pn]), ...(min > 0 ? [min] : []))
    .first();
  return (r && r.c) || 0;
}

async function evalPromo(env, code, pn, subtotal) {
  const p = await env.DB.prepare(`SELECT * FROM promos WHERE code = ?`).bind(code).first();
  if (!p || !p.active) return { error: "ကုဒ် မမှန်ပါ" };
  {
    const note = String(p.note || "");
    const feat = note.startsWith("RW:") ? (note.split(":")[1] === "spend" ? "pf_spend" : "pf_orders") : (p.phone ? "pf_vip" : "pf_codes");
    if ((await getSetting(env, feat, "1")) === "0") return { error: "ဤ promo အမျိုးအစားကို ယခု ခေတ္တပိတ်ထားပါသည်" };
    if (note.startsWith("RW:")) {
      const rid = Number(note.split(":")[2]);
      const ru = await env.DB.prepare(`SELECT active FROM reward_rules WHERE id = ?`).bind(rid).first();
      if (!ru || !ru.active) return { error: "ဤဆုကို ဆိုင်က ဖျက်/ပိတ်ထားပါသည်" };
    }
  }
  if (!pn) return { error: "ကုဒ်သုံးရန် ဖုန်းနံပါတ်ကို အရင်ဖြည့်ပါ" };
  if (p.expires && p.expires < mmtDate()) return { error: "ဤကုဒ်၏ သက်တမ်း ကုန်သွားပါပြီ" };
  if (p.phone && p.phone !== pn) return { error: "ဤကုဒ်သည် သတ်မှတ်ထားသော ဖုန်းနံပါတ်အတွက်သာ ဖြစ်ပါသည်" };
  if (p.min_total > 0 && subtotal < p.min_total) {
    return { error: `ဤကုဒ်ကို အနည်းဆုံး ${Number(p.min_total).toLocaleString("en-US")} Ks မှာမှ သုံးနိုင်ပါသည်` };
  }
  if (p.max_uses > 0) {
    const u = await env.DB.prepare(`SELECT COUNT(*) c FROM orders WHERE promo_code = ? AND COALESCE(status,'') != 'Cancelled'`).bind(code).first();
    if (u && u.c >= p.max_uses) return { error: "ဤကုဒ်၏ အသုံးပြုခွင့် ပြည့်သွားပါပြီ" };
  }
  if (p.per_phone > 0) {
    const u = await env.DB
      .prepare(`SELECT COUNT(*) c FROM orders WHERE promo_code = ? AND COALESCE(status,'') != 'Cancelled' AND ${PHONE_NORM_SQL} = ?`)
      .bind(code, pn)
      .first();
    if (u && u.c >= p.per_phone) return { error: "ဤကုဒ်ကို အသုံးပြုပြီး ဖြစ်ပါသည်" };
  }
  let d = p.kind === "amount" ? p.value : Math.floor((subtotal * p.value) / 100);
  if (p.kind !== "amount" && p.max_discount > 0) d = Math.min(d, p.max_discount);
  d = Math.max(0, Math.min(d, subtotal));
  if (d <= 0) return { error: "ဤကုဒ်ဖြင့် လျှော့ဈေး မရနိုင်ပါ" };
  const label = p.kind === "amount" ? `${Number(p.value).toLocaleString("en-US")} Ks လျှော့` : `${p.value}% လျှော့`;
  return { discount: d, code: p.code, label };
}

// Promo ကုဒ် နှင့် ဖောက်သည်ဟောင်း အလိုအလျောက်လျှော့ — ပိုများသည့်တစ်ခုကိုသာ သုံး
async function computeDiscount(env, { code, phone, subtotal }) {
  const pn = normPhone(phone);
  const res = { discount: 0, code: "", label: "", auto: false, error: "" };
  let best = null;

  const L = await loyaltyCfg(env);
  if (L.on && pn && subtotal >= L.min) {   // အနည်းဆုံးဝယ်ငွေ မပြည့်လျှင် ဤအော်ဒါ မရေတွက် / မလျှော့
    const nth = (await priorOrders(env, pn, L.since, L.min)) + 1;
    if (nth % L.every === 0) {
      let d = Math.floor((subtotal * L.percent) / 100);
      if (L.max > 0) d = Math.min(d, L.max);
      d = Math.min(d + L.fixed, subtotal);
      if (d > 0) best = { discount: d, code: "LOYAL", label: `အော်ဒါ ${nth} ကြိမ်မြောက် ${loyalText(L)} လျှော့`, auto: true };
    }
  }

  const c = String(code ?? "").trim().toUpperCase().slice(0, 30);
  if (c) {
    const r = await evalPromo(env, c, pn, subtotal);
    if (r.error) { res.error = r.error; return res; }
    if (!best || r.discount >= best.discount) best = { ...r, auto: false };
  }
  return best ? { ...res, ...best } : res;
}

const WORKER_VERSION = 43;   // Settings စာမျက်နှာက Worker အသစ် တင်ပြီးမပြီး စစ်ရန်

// ဆိုင်အမျိုးအစား (food|retail) နှင့် delivery ဖွင့်/ပိတ် — setting 'delivery_on' မရှိလျှင် retail ဆိုင်က ဖွင့်၊ food ဆိုင်က ပိတ်
async function shopMode(env) {
  let sh = env.SHOP;
  if (!sh || sh.biz === undefined) sh = (await getShop(env, env.SID || 1)) || sh || SHOP1;
  const biz = sh && sh.biz === "retail" ? "retail" : "food";
  const set = await getSetting(env, "delivery_on", "");
  return { biz, delivery: set === "" ? biz === "retail" : set === "1" };
}

const MMT_MIN = 390;
const mmtDayStr = (offsetDays = 0) => new Date(Date.now() + MMT_MIN * 60000 + offsetDays * 86400000).toISOString().slice(0, 10);
// SQL: order တစ်ခု၏ လာယူမည့်ရက် (မသိလျှင် မှာသည့်ရက်)
const PDAY_SQL = `COALESCE(NULLIF(pickup_day,''), date(created_at,'+390 minutes'))`;
function normPickupDay(raw) {
  const t = String(raw || "").trim(), today = mmtDayStr(0);
  if (/^\d{4}-\d{2}-\d{2}$/.test(t) && !isNaN(Date.parse(t))) {
    if (t < today) return today;
    if (t > mmtDayStr(90)) return "";
    return t;
  }
  return today;
}

async function handleSendOrder(request, env, ctx) {
  const ip = clientIp(request);
  if (parseInt(request.headers.get("content-length") || "0", 10) > 60000) {
    return json({ ok: false, error: "ပို့သောအချက်အလက် ကြီးလွန်းပါသည်" }, 413);
  }
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  if (await rateTake(env, "ord:" + ip, 20, 600)) {
    return json({ ok: false, error: "အော်ဒါတင်သည့် အကြိမ်ရေ များလွန်းနေပါသည်၊ ခဏစောင့်ပြီးမှ ပြန်ကြိုးစားပါ 🙏" }, 429);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid JSON body" }, 400);
  }
  if (!(await verifyTurnstile(env, body?.cf_token, ip))) {
    return json({ ok: false, error: "လူစစ်ဖြစ်ကြောင်း စစ်ဆေးမှု မအောင်မြင်ပါ၊ စာမျက်နှာကို Refresh လုပ်ပြီး ထပ်ကြိုးစားပါ", captcha: true }, 403);
  }
  if ((await getSetting(env, "shop_open", "1")) === "0") {
    const msg = await getSetting(env, "shop_message", "");
    return json({ ok: false, closed: true, error: msg || "ယခု ဆိုင်ပိတ်ထားပါသည်၊ ခေတ္တစောင့်ပေးပါ 🙏" }, 403);
  }

  const name = cleanText(body?.name, 60);
  const phone = cleanText(body?.phone, 40);
  const date = cleanText(body?.date, 30);
  const time = cleanText(body?.time, 10);
  const pickupDay = normPickupDay(date);
  if (!pickupDay) return json({ ok: false, error: "လာယူမည့်ရက်ကို ရက် ၉၀ အတွင်းသာ ရွေးနိုင်ပါသည်" }, 400);
  const preCap = clampInt(await getSetting(env, "pre_cap", "0"), 0, 99999, 0);
  if (preCap > 0) {
    const c = await env.DB.prepare(`SELECT COUNT(*) c FROM orders WHERE ${PDAY_SQL} = ? AND COALESCE(status,'') != 'Cancelled'`).bind(pickupDay).first();
    if (((c && c.c) || 0) >= preCap) {
      return json({ ok: false, full: true, error: `${pickupDay === mmtDayStr(0) ? "ယနေ့" : pickupDay} အတွက် အော်ဒါ ပြည့်သွားပါပြီ 🙏 တခြားရက် ရွေးပေးပါ` }, 409);
    }
  }
  const orderNote = String(body?.note ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f<>]/g, " ").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, 300);
  const mode = await shopMode(env);
  const isDelivery = body?.delivery === true && mode.delivery;
  const dAddress = isDelivery ? cleanText(body?.address, 200) : "";
  if (isDelivery && dAddress.length < 8) return json({ ok: false, error: "Delivery လိပ်စာ အပြည့်အစုံ ဖြည့်ပါ (လမ်း၊ ရပ်ကွက်၊ မြို့နယ်)" }, 400);
  if (!name || !phone) return json({ ok: false, error: "အမည်နှင့် ဖုန်းနံပါတ် လိုအပ်ပါသည်" }, 400);
  if (phone.length < 3) return json({ ok: false, error: "ဖုန်းနံပါတ် မှားနေပါသည်" }, 400);
  if (await rateTake(env, "ordph:" + (env.SID || 1) + ":" + normPhone(phone), 5, 600)) {
    return json({ ok: false, error: "ဤဖုန်းနံပါတ်ဖြင့် အော်ဒါ အကြိမ်ရေ များလွန်းနေပါသည်၊ ၁၀ မိနစ်ခန့်စောင့်ပါ 🙏" }, 429);
  }

  // client က id + qty သာ ပို့ရမယ် — စျေးနှုန်းကို DB ကနေ server မှာပဲ တွက်မယ်
  const rawItems = Array.isArray(body.items) ? body.items : [];
  const qtyById = new Map();     // product id → စုစုပေါင်း qty (stock/limit စစ်ရန်)
  const lineMap = new Map();     // line key ("12" သို့ "12~0:1") → {id, norm, qty, note}
  for (const it of rawItems) {
    const id = parseInt(it?.id, 10);
    const qty = parseInt(it?.qty, 10);
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(qty) || qty <= 0 || qty > 9999) {
      return json({ ok: false, error: "ပစ္စည်းအချက်အလက် မှားနေပါသည်" }, 400);
    }
    qtyById.set(id, Math.min(9999, (qtyById.get(id) || 0) + qty));
    const norm = normSel(it?.sel), key = norm ? id + "~" + norm : String(id);
    const ln = lineMap.get(key) || { id, norm, qty: 0, note: "" };
    ln.qty = Math.min(9999, ln.qty + qty);
    const nt = cleanText(it?.note, 60); if (nt) ln.note = nt;
    lineMap.set(key, ln);
  }
  if (!qtyById.size || qtyById.size > 50 || lineMap.size > 60) {
    return json({ ok: false, error: "ခြင်းတောင်းထဲတွင် ပစ္စည်း မရှိပါ" }, 400);
  }

  const ids = [...qtyById.keys()];
  const found = await env.DB
    .prepare(`SELECT id, name, price, available, stock, daily_stock, hidden, sale_price, sale_until, max_per_order, avail_from, avail_to, options_json, tiers_json, moq FROM products WHERE id IN (${ids.map(() => "?").join(",")})`)
    .bind(...ids)
    .all();
  const byId = new Map((found.results || []).map((r) => [r.id, r]));

  const items = [];
  const lineInfo = new Map();    // key → {name, qty}  (ထုပ်ခွဲရာတွင် သုံး)
  let total = 0;
  for (const [id, qty] of qtyById) {
    const p = byId.get(id);
    if (!p) return json({ ok: false, error: "ပစ္စည်းတစ်ခု မရှိတော့ပါ၊ စာမျက်နှာကို Refresh လုပ်ပါ" }, 400);
    if (!p.available || p.hidden) return json({ ok: false, error: `${p.name} ကုန်သွားပါပြီ` }, 400);
    if (!inWindow(p, mmtHM())) return json({ ok: false, error: `${p.name} ကို ${p.avail_from} – ${p.avail_to} အတွင်းသာ မှာယူနိုင်ပါသည်` }, 400);
    if (p.max_per_order > 0 && qty > p.max_per_order) return json({ ok: false, error: `${p.name} ကို တစ်ကြိမ်လျှင် ${p.max_per_order} ခုအထိသာ မှာနိုင်ပါသည်` }, 400);
    if (p.moq > 1 && qty < p.moq) return json({ ok: false, error: `${p.name} ကို အနည်းဆုံး ${p.moq} ခု မှာယူရပါမည်` }, 400);
    if (p.daily_stock > 0 && p.stock < qty) {
      return json({ ok: false, error: `${p.name} ကျန်သည်မှာ ${Math.max(0, p.stock)} ခုသာ ရှိပါတော့သည်` }, 400);
    }
  }
  for (const [key, ln] of lineMap) {
    const p = byId.get(ln.id);
    const rs = resolveSel(p, ln.norm);
    if (rs.error) return json({ ok: false, error: rs.error }, 400);
    const price = Math.max(0, tierUnit(p, qtyById.get(ln.id), mmtDate()) + rs.extra), nm = p.name + (rs.label ? ` (${rs.label})` : "");
    const row = { id: ln.id, name: nm, price, qty: ln.qty, total: price * ln.qty };
    if (rs.label) { row.opt = rs.label; row.sel = ln.norm; }
    if (ln.note) row.note = ln.note;
    items.push(row);
    lineInfo.set(key, { name: nm, qty: ln.qty });
    total += price * ln.qty;
  }
  const subtotal = total;

  // ထုပ်ခွဲပေးရန် — ထုပ်တစ်ခုချင်းစီထဲက ပစ္စည်းရေ စုစုပေါင်းသည် မှာယူသည့်ရေနှင့် အတိအကျ ကိုက်ရမည်
  let packs = [];
  if (Array.isArray(body.packs) && body.packs.length) {
    if (body.packs.length > 30) return json({ ok: false, error: "ထုပ် အရေအတွက် များလွန်းပါသည်" }, 400);
    const usedQty = new Map();
    for (const pk of body.packs) {
      const merged = new Map();
      for (const it of Array.isArray(pk?.items) ? pk.items : []) {
        const pid = parseInt(it?.id, 10), nm0 = normSel(it?.sel), id = nm0 ? pid + "~" + nm0 : String(pid);
        const q = parseInt(it?.qty, 10);
        if (!lineInfo.has(id) || !Number.isInteger(q) || q <= 0 || q > 99) {
          return json({ ok: false, error: "ထုပ်ခွဲမှု အချက်အလက် မှားနေပါသည်" }, 400);
        }
        merged.set(id, (merged.get(id) || 0) + q);
        usedQty.set(id, (usedQty.get(id) || 0) + q);
      }
      if (!merged.size) continue;   // အလွတ်ထုပ်ကို ကျော်
      packs.push({
        items: [...merged].map(([id, qty]) => ({ id: parseInt(id, 10), name: lineInfo.get(id).name, qty })),
        sauce: ["with", "separate"].includes(pk?.sauce) ? pk.sauce : "none",
        note: cleanText(pk?.note, 80),
      });
    }
    for (const [id, li] of lineInfo) {
      if ((usedQty.get(id) || 0) !== li.qty) {
        return json({ ok: false, error: `ထုပ်ခွဲထားသော ${li.name} အရေအတွက် မကိုက်ပါ` }, 400);
      }
    }
    packs = packs.map((p, i) => ({ no: i + 1, ...p }));
  }

  // Promo ကုဒ် / ဖောက်သည်ဟောင်း လျှော့ဈေး
  const disc = await computeDiscount(env, { code: body.promo, phone, subtotal });
  if (disc.error) return json({ ok: false, error: disc.error, promo_error: true }, 400);
  total = subtotal - disc.discount;

  // stock စစ်ထားသော ပစ္စည်းများကို ဦးအောင် ယူထား (တစ်ပြိုင်တည်း မှာသူများကြောင့် အလွန်မကျစေရန် WHERE stock >= qty)
  const reserved = [];
  for (const [id, qty] of qtyById) {
    const p = byId.get(id);
    if (!(p.daily_stock > 0)) continue;
    const r = await env.DB
      .prepare(
        `UPDATE products SET stock = stock - ?, available = CASE WHEN stock - ? <= 0 THEN 0 ELSE available END
         WHERE id = ? AND stock >= ?`
      )
      .bind(qty, qty, id, qty)
      .run();
    if (!(r.meta && r.meta.changes > 0)) {
      await releaseStock(env, reserved);
      return json({ ok: false, error: `${p.name} ကုန်သွားပါပြီ၊ စာမျက်နှာကို Refresh လုပ်ပါ` }, 400);
    }
    reserved.push({ id, qty });
  }

  let orderId;
  try {
    const result = await env.DB
      .prepare(
        `INSERT INTO orders (voucher_code, customer_name, phone, items_json, total, status, payment_status, pickup_date, pickup_time, packs_json, discount, promo_code, customer_note, delivery_type, address, pickup_day)
         VALUES (NULL, ?, ?, ?, ?, 'New', 'Pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(name, phone, JSON.stringify(items), total, date, time, packs.length ? JSON.stringify(packs) : "", disc.discount, disc.code, orderNote, isDelivery ? "delivery" : "pickup", dAddress, pickupDay)
      .run();
    orderId = result.meta.last_row_id;
  } catch (e) {
    console.log("DB insert failed:", e.message);
    await releaseStock(env, reserved);
    return json({ ok: false, error: "အော်ဒါ သိမ်းမရပါ၊ ပြန်ကြိုးစားပါ" }, 500);
  }

  // ဘောက်ချာနံပါတ်ကို order id နဲ့ တည်ဆောက် (ထပ်နေနိုင်ခြေ မရှိ)
  const vCode = `#${vPrefix(env)}-${String(orderId).padStart(4, "0")}`;
  try {
    await env.DB.prepare(`UPDATE orders SET voucher_code = ? WHERE id = ?`).bind(vCode, orderId).run();
  } catch (e) {
    console.log("Voucher update failed:", e.message);
  }

  const lines = items.map((i) => `▪️ ${escMd(i.name)} (${i.qty} ခု)` + (i.note ? ` — 📝 ${escMd(i.note)}` : ""));
  const SAUCE = { with: "🥣 အချဉ်ရည်ပါ (တစ်ခါတည်းစမ်း)", separate: "🥣 အချဉ်ရည် သက်သက်ထုပ်", none: "" };
  const packLines = packs.map(
    (p) =>
      `📦 *ထုပ် ${p.no}:* ` +
      p.items.map((x) => `${escMd(x.name)} ×${x.qty}`).join(", ") +
      (SAUCE[p.sauce] ? ` · ${SAUCE[p.sauce]}` : "") +
      (p.note ? ` · 📝 ${escMd(p.note)}` : "")
  );
  const text =
    `🍗 *မြင်သာကြက်ကင် - အော်ဒါအသစ်*\n` +
    `🧾 *ဘောက်ချာနံပါတ်:* \`${vCode}\`\n` +
    `👤 *အမည်:* ${escMd(name)}\n` +
    (isDelivery ? `🛵 *Delivery:* ${escMd(dAddress)}\n` : "") +
    `📞 *ဖုန်း/ID:* ${escMd(phone)}\n` +
    `📅 *နေ့ရက်:* ${escMd(date)}\n` +
    `🕒 *အချိန်:* ${escMd(time)}\n` +
    `━━━━━━━━━━━━━━\n${lines.join("\n")}\n━━━━━━━━━━━━━━\n` +
    (orderNote ? `📝 *မှတ်ချက်:* ${escMd(orderNote)}\n━━━━━━━━━━━━━━\n` : "") +
    (packLines.length ? `*ထုပ်ခွဲပေးရန်*\n${packLines.join("\n")}\n━━━━━━━━━━━━━━\n` : "") +
    (disc.discount > 0 ? `🎟 *${escMd(disc.code)}* ${escMd(disc.label)}: -${disc.discount.toLocaleString("en-US")} MMK\n⚠️ *လျှော့ဈေးပါသည် — ပစ္စည်းစုစုပေါင်း ${subtotal.toLocaleString("en-US")} MMK*\n` : "") +
    `💰 *${disc.discount > 0 ? "ဝယ်သူဆီက ရယူရန် (လျှော့ပြီး)" : "စုစုပေါင်း"}:* *${total.toLocaleString("en-US")} MMK*` +
    (adminLink(env, orderId) ? `\n🔗 ${adminLink(env, orderId)}` : "");

  try {   // တစ်ရက် ၅ ကြိမ်ကျော် တင်သူကို ဆိုင်ပိုင်ရှင်ထံ သတိပေး (အော်ဒါကို မတားပါ)
    const oc = await env.DB.prepare(`SELECT COUNT(*) c FROM orders WHERE ${PHONE_NORM_SQL} = ? AND date(created_at,'+390 minutes') = date('now','+390 minutes')`).bind(String(phone).toLowerCase().replace(/[\s\-()+]/g, "")).first();
    if (oc && oc.c > 5) sendTelegram(env, `🚨 သံသယဖြစ်ဖွယ် အော်ဒါ — ${phone} ဒီနေ့ ${oc.c} ကြိမ် တင်ထားသည်`).catch(() => {});
  } catch (_) {}
  const pushP = pushAll(env).catch((e) => console.log("push error:", e.message));  // Telegram နှင့် တစ်ပြိုင်တည်း
  const tgResult = await sendTelegram(env, text);
  try {
    await env.DB.prepare(`UPDATE orders SET tg_ok = ? WHERE id = ?`).bind(tgResult.ok ? 1 : 0, orderId).run();
  } catch (_) {}
  if (ctx && ctx.waitUntil) ctx.waitUntil(pushP); else await pushP;

  return json({
    ok: true, v: WORKER_VERSION, order_id: orderId, vCode, total, subtotal, items, packs, note: orderNote,
    discount: disc.discount, promo_code: disc.code, promo_label: disc.label,
    telegram: { ok: !!tgResult.ok },
  });
}

// ---------------------------------------------------------------------------
// Customer: ကိုယ့်အော်ဒါ ဘယ်အဆင့်ရောက်ပြီလဲ ကြည့်ရန်
// voucher နံပါတ် + ဖုန်း/ID နှစ်ခုလုံး ကိုက်မှသာ ပြန်ပေးသည် (တခြားသူ၏ အော်ဒါ မမြင်ရအောင်)
// ---------------------------------------------------------------------------
// ဝယ်သူကိုယ်တိုင် အော်ဒါ ပယ်ဖျက် — ဆိုင်မလက်ခံသေး (New) + ၃ မိနစ်အတွင်း + တစ်ရက် ၂ ကြိမ်အထိ
const CANCEL_WINDOW_MIN = 3, CANCEL_PER_DAY = 2;
async function handleCancelOrder(request, env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  if (await rateTake(env, "cx:" + clientIp(request), 15, 600)) return json({ ok: false, error: "ခဏစောင့်ပြီးမှ ထပ်ကြိုးစားပါ" }, 429);
  let body; try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  const norm = (v) => String(v ?? "").toLowerCase().replace(/[\s\-()+]/g, "");
  const code = String(body?.vCode ?? "").trim(), ph = norm(body?.phone);
  if (!code || !ph) return json({ ok: false, error: "အော်ဒါ မတွေ့ပါ" }, 404);
  const rows = (await env.DB.prepare(
    `SELECT id, phone, status, items_json, CAST((julianday('now') - julianday(created_at)) * 1440 AS INTEGER) AS age_min
     FROM orders WHERE voucher_code = ? ORDER BY id DESC LIMIT 5`).bind(code).all()).results || [];
  const o = rows.find((r) => norm(r.phone) === ph);
  if (!o) return json({ ok: false, error: "အော်ဒါ မတွေ့ပါ" }, 404);
  if (o.status === "Cancelled") return json({ ok: false, error: "ပယ်ဖျက်ပြီးသားပါ" }, 400);
  if (o.status !== "New") return json({ ok: false, error: "ဆိုင်က လက်ခံပြီးဖြစ်သဖြင့် ပယ်ဖျက်၍ မရတော့ပါ — ဆိုင်ကို ဖုန်းဆက်ပါ" }, 400);
  if (o.age_min > CANCEL_WINDOW_MIN) return json({ ok: false, error: `အော်ဒါတင်ပြီး ${CANCEL_WINDOW_MIN} မိနစ်ကျော်သွားသဖြင့် ပယ်ဖျက်၍ မရတော့ပါ — ဆိုင်ကို ဖုန်းဆက်ပါ` }, 400);
  const today = (await env.DB.prepare(
    `SELECT COUNT(*) c FROM orders WHERE status = 'Cancelled' AND ${PHONE_NORM_SQL} = ? AND date(created_at,'+390 minutes') = date('now','+390 minutes')`).bind(ph).first()) || { c: 0 };
  if (today.c >= CANCEL_PER_DAY) return json({ ok: false, error: "ယနေ့ ပယ်ဖျက်ခွင့် ကြိမ်ရေ ပြည့်သွားပါပြီ — ဆိုင်ကို ဖုန်းဆက်ပါ" }, 403);
  // atomic — status 'New' ဖြစ်နေမှ ပြောင်း (နှစ်ခါနှိပ်လည်း stock နှစ်ခါ မပြန်ပေါင်း)
  const r = await env.DB.prepare(`UPDATE orders SET status = 'Cancelled' WHERE id = ? AND status = 'New'`).bind(o.id).run();
  if (!(r.meta && r.meta.changes > 0)) return json({ ok: false, error: "ပယ်ဖျက်၍ မရတော့ပါ" }, 409);
  try { const items = JSON.parse(o.items_json || "[]"); if (Array.isArray(items)) await releaseStock(env, items); } catch (_) {}
  return json({ ok: true });
}

async function handleOrderStatus(request, env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  if (await rateTake(env, "st:" + clientIp(request), 60, 600)) return json({ ok: false, error: "ခဏစောင့်ပြီးမှ ထပ်ကြိုးစားပါ" }, 429);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid JSON" }, 400);
  }
  const list = Array.isArray(body?.orders) ? body.orders.slice(0, 10) : [];
  const norm = (s) => String(s ?? "").toLowerCase().replace(/[\s\-()+]/g, "");
  const out = {};

  for (const o of list) {
    const code = String(o?.vCode ?? "").trim();
    const ph = norm(o?.phone);
    if (!code || !ph) continue;
    const rows = await env.DB
      .prepare(
        `SELECT phone, status, payment_status, total, pickup_date, pickup_time, created_at, delivery_type
         FROM orders WHERE voucher_code = ? ORDER BY id DESC LIMIT 5`
      )
      .bind(code)
      .all();
    const hit = (rows.results || []).find((r) => norm(r.phone) === ph);
    if (hit) {
      out[code] = {
        status: hit.status,
        payment_status: hit.payment_status,
        total: hit.total,
        pickup_date: hit.pickup_date || "",
        pickup_time: hit.pickup_time || "",
        created_at: hit.created_at,
        delivery: hit.delivery_type === "delivery",
      };
    }
  }
  return json({ ok: true, orders: out });
}

// ---------------------------------------------------------------------------
// Cron: မလက်ခံသေးသော (New) အော်ဒါကို ၃ မိနစ်ကျော်ပြီးလျှင် Telegram ဖြင့် ၅ မိနစ်တစ်ခါ သတိပေး
// (အများဆုံး ၁၂ ကြိမ် = ၁ နာရီ)  — အော်ဒါကို လက်ခံ/ပယ်ဖျက်လိုက်တာနဲ့ ရပ်သွားသည်
// ---------------------------------------------------------------------------
async function runReminders(env) {
  if (!env.DB) return { sent: 0 };
  await ensureSchema(env);
  const cfg = await remindCfg(env);
  if (!cfg.on) return { sent: 0, skipped: "reminders off" };
  const tgOn = !!(env.BOT_TOKEN && env.CHAT_ID);

  const rows = await env.DB
    .prepare(
      `SELECT id, voucher_code, customer_name, phone, items_json, total, created_at
       FROM orders
       WHERE status = 'New'
         AND created_at <= datetime('now', ?)
         AND created_at >= datetime('now','-1 day')
         AND COALESCE(remind_count, 0) < ?
         AND (reminded_at IS NULL OR reminded_at <= datetime('now', ?))
       ORDER BY id ASC LIMIT 10`
    )
    .bind(`-${cfg.after} minutes`, cfg.max, `-${cfg.every} minutes`)
    .all();

  if ((rows.results || []).length) await pushAll(env).catch((e) => console.log("push error:", e.message)); // ဖုန်းကိုလည်း တစ်ခါ တုန်ခါ

  let sent = 0;
  for (const o of rows.results || []) {
    const t = Date.parse(String(o.created_at).replace(" ", "T") + "Z");
    const mins = Number.isFinite(t) ? Math.max(1, Math.round((Date.now() - t) / 60000)) : 0;
    let names = "";
    try {
      const items = JSON.parse(o.items_json || "[]");
      names = items.slice(0, 4).map((i) => `${escMd(i.name)} ×${i.qty}`).join(", ") + (items.length > 4 ? ` +${items.length - 4}` : "");
    } catch (_) {}
    const link = adminLink(env, o.id);
    const text =
      `⏰ *မလက်ခံရသေးသော အော်ဒါ* — ${mins} မိနစ်ကြာပြီ\n` +
      `🧾 \`${o.voucher_code || "#" + o.id}\`\n` +
      `👤 ${escMd(o.customer_name)} · ${escMd(o.phone)}\n` +
      (names ? `🍗 ${names}\n` : "") +
      `💰 *${Number(o.total || 0).toLocaleString("en-US")} MMK*` +
      (link ? `\n🔗 ${link}` : "");

    const r = tgOn ? await sendTelegram(env, text) : { ok: false, error: "no telegram" };
    if (r.ok) sent++;
    await env.DB
      .prepare(
        `UPDATE orders
         SET reminded_at = datetime('now'),
             remind_count = COALESCE(remind_count, 0) + 1,
             tg_ok = CASE WHEN ? = 1 THEN 1 ELSE tg_ok END
         WHERE id = ?`
      )
      .bind(r.ok ? 1 : 0, o.id)
      .run();
  }
  return { sent, checked: (rows.results || []).length };
}

async function handleStats(request, env) {
  const db = env.DB;
  if (!db) return json({ ok: false, error: "Database not configured" }, 500);

  const totalsToday = await db
    .prepare(
      `SELECT COALESCE(SUM(total),0) as revenue, COUNT(*) as orders
       FROM orders WHERE date(created_at,'+390 minutes') = date('now','+390 minutes') AND status != 'Cancelled'`
    )
    .first() || { revenue: 0, orders: 0 };

  const totalsYesterday = await db
    .prepare(
      `SELECT COALESCE(SUM(total),0) as revenue, COUNT(*) as orders
       FROM orders WHERE date(created_at,'+390 minutes') = date('now','+390 minutes','-1 day') AND status != 'Cancelled'`
    )
    .first() || { revenue: 0, orders: 0 };

  const totalsAllTime = await db
    .prepare(
      `SELECT COALESCE(SUM(total),0) as revenue, COUNT(*) as orders
       FROM orders WHERE status != 'Cancelled'`
    )
    .first() || { revenue: 0, orders: 0 };

  const newOrdersToday = await db
    .prepare(`SELECT COUNT(*) as c FROM orders WHERE date(created_at,'+390 minutes') = date('now','+390 minutes') AND status = 'New'`)
    .first() || { c: 0 };
  const newOrdersYesterday = await db
    .prepare(`SELECT COUNT(*) as c FROM orders WHERE date(created_at,'+390 minutes') = date('now','+390 minutes','-1 day') AND status = 'New'`)
    .first() || { c: 0 };

  const customersTotal = await db
    .prepare(`SELECT COUNT(DISTINCT phone) as c FROM orders WHERE phone IS NOT NULL AND phone != '' AND phone != 'ဆိုင်တွင်' AND status != 'Cancelled'`)
    .first() || { c: 0 };
  const customersLastWeek = await db
    .prepare(
      `SELECT COUNT(DISTINCT phone) as c FROM orders
       WHERE phone IS NOT NULL AND phone != '' AND date(created_at,'+390 minutes') < date('now','+390 minutes','-7 day')`
    )
    .first() || { c: 0 };

  const statusCounts = await db
    .prepare(`SELECT status, COUNT(*) as c FROM orders GROUP BY status`)
    .all();
  const statusMap = { New: 0, Processing: 0, Ready: 0, Completed: 0, Cancelled: 0 };
  for (const row of statusCounts.results || []) {
    if (statusMap[row.status] !== undefined) statusMap[row.status] = row.c;
  }

  const paymentCounts = await db
    .prepare(`SELECT payment_status, COUNT(*) as c FROM orders WHERE status != 'Cancelled' GROUP BY payment_status`)
    .all();
  const paymentMap = { Paid: 0, Pending: 0, Failed: 0 };
  let paymentTotal = 0;
  for (const row of paymentCounts.results || []) {
    if (paymentMap[row.payment_status] !== undefined) paymentMap[row.payment_status] = row.c;
    paymentTotal += row.c;
  }
  const paymentPct = {};
  for (const k of Object.keys(paymentMap)) {
    paymentPct[k] = paymentTotal ? Math.round((paymentMap[k] / paymentTotal) * 100) : 0;
  }

  const lowStock = await db
    .prepare(`SELECT id, name, stock, low_stock_threshold FROM products WHERE daily_stock > 0 AND stock <= low_stock_threshold AND available = 1 ORDER BY stock ASC LIMIT 10`)
    .all();

  const revenueSeries = await db
    .prepare(
      `SELECT date(created_at,'+390 minutes') as day, COALESCE(SUM(total),0) as revenue
       FROM orders WHERE status != 'Cancelled' AND date(created_at,'+390 minutes') >= date('now','+390 minutes','-6 day')
       GROUP BY day ORDER BY day ASC`
    )
    .all();

  const recentOrders = await db
    .prepare(
      `SELECT id, voucher_code, customer_name, phone, total, status, payment_status, created_at, discount, promo_code, pickup_date, pickup_time
       FROM orders ORDER BY id DESC LIMIT 8`
    )
    .all();

  let topProducts = [];
  try {
    const tp = await db
      .prepare(
        `SELECT je.value ->> '$.name' as name,
                SUM(CAST(je.value ->> '$.qty' AS INTEGER)) as qty,
                SUM(CAST(je.value ->> '$.qty' AS INTEGER) * CAST(REPLACE(je.value ->> '$.price', ',', '') AS INTEGER)) as revenue
         FROM orders o, json_each(o.items_json) je
         WHERE o.status != 'Cancelled'
         GROUP BY name ORDER BY qty DESC LIMIT 5`
      )
      .all();
    topProducts = tp.results || [];
  } catch (e) {
    topProducts = [];
  }

  const overdue = await db
    .prepare(`SELECT COUNT(*) as c FROM orders WHERE status = 'New' AND created_at <= datetime('now','-10 minutes')`)
    .first() || { c: 0 };
  const tgFailed = await db
    .prepare(`SELECT COUNT(*) as c FROM orders WHERE status = 'New' AND tg_ok = 0`)
    .first() || { c: 0 };

  // ယနေ့ အသေးစိတ် (ပယ်ဖျက်ထားသော အော်ဒါများကို ဝင်ငွေထဲ မထည့်)
  let todayX = { disc: 0, cancelled: 0, cancelledAmt: 0 }, pendingX = { c: 0, s: 0 }, promosActive = 0, weekX = { revenue: 0, orders: 0 };
  try {
    todayX = (await db.prepare(
      `SELECT COALESCE(SUM(CASE WHEN status != 'Cancelled' THEN discount END),0) as disc,
              COUNT(CASE WHEN status = 'Cancelled' THEN 1 END) as cancelled,
              COALESCE(SUM(CASE WHEN status = 'Cancelled' THEN total END),0) as cancelledAmt
       FROM orders WHERE date(created_at,'+390 minutes') = date('now','+390 minutes')`).first()) || todayX;
    pendingX = (await db.prepare(
      `SELECT COUNT(*) as c, COALESCE(SUM(total),0) as s FROM orders WHERE status != 'Cancelled' AND payment_status = 'Pending' AND total > 0`).first()) || pendingX;
    weekX = (await db.prepare(
      `SELECT COALESCE(SUM(total),0) as revenue, COUNT(*) as orders FROM orders WHERE status != 'Cancelled' AND date(created_at,'+390 minutes') >= date('now','+390 minutes','-6 day')`).first()) || weekX;
    promosActive = ((await db.prepare(`SELECT COUNT(*) as c FROM promos WHERE active = 1 AND COALESCE(note,'') NOT LIKE 'RW:%'`).first()) || {}).c || 0;
  } catch (_) {}

  function pctChange(now, prev) {
    if (!prev) return now > 0 ? 100 : 0;
    return Math.round(((now - prev) / prev) * 1000) / 10;
  }

  return json({
    ok: true,
    revenue: { today: totalsToday.revenue, allTime: totalsAllTime.revenue, changePct: pctChange(totalsToday.revenue, totalsYesterday.revenue) },
    orders: { today: totalsToday.orders, allTime: totalsAllTime.orders, changePct: pctChange(totalsToday.orders, totalsYesterday.orders) },
    newOrders: { today: newOrdersToday.c, changePct: pctChange(newOrdersToday.c, newOrdersYesterday.c) },
    customers: { total: customersTotal.c, changePct: pctChange(customersTotal.c, customersLastWeek.c) },
    statusCounts: statusMap,
    paymentPct,
    lowStock: lowStock.results || [],
    revenueSeries: revenueSeries.results || [],
    recentOrders: recentOrders.results || [],
    topProducts,
    overdue: overdue.c,
    extra: { discountToday: todayX.disc || 0, cancelledToday: todayX.cancelled || 0, cancelledAmtToday: todayX.cancelledAmt || 0, pendingCount: pendingX.c || 0, pendingAmount: pendingX.s || 0, promosActive, week: weekX },
    telegram: { configured: !!(env.BOT_TOKEN && env.CHAT_ID), failed: tgFailed.c },
  });
}

async function handleAnalytics(request, env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  const url = new URL(request.url);
  const days = [7, 30, 90, 365].includes(parseInt(url.searchParams.get("days"), 10)) ? parseInt(url.searchParams.get("days"), 10) : 30;
  const db = env.DB;
  const L = "date(created_at,'+390 minutes')";                       // မြန်မာစံတော်ချိန် ရက်စွဲ
  const NOW = "date('now','+390 minutes')";
  const cur = `${L} >= date('now','+390 minutes','-${days - 1} day')`;
  const prev = `${L} >= date('now','+390 minutes','-${days * 2 - 1} day') AND ${L} < date('now','+390 minutes','-${days - 1} day')`;
  const sumQ = async (cond) => (await db.prepare(
    `SELECT COALESCE(SUM(CASE WHEN status!='Cancelled' THEN total END),0) revenue,
            COUNT(CASE WHEN status!='Cancelled' THEN 1 END) orders,
            COUNT(CASE WHEN status='Cancelled' THEN 1 END) cancelled,
            COUNT(DISTINCT CASE WHEN status!='Cancelled' AND phone!='' THEN phone END) customers
     FROM orders WHERE ${cond}`).first()) || { revenue: 0, orders: 0, cancelled: 0, customers: 0 };

  const current = await sumQ(cur);
  const previous = await sumQ(prev);

  const daily = (await db.prepare(
    `SELECT ${L} day, COALESCE(SUM(total),0) revenue, COUNT(*) orders
     FROM orders WHERE status!='Cancelled' AND ${cur} GROUP BY day ORDER BY day`).all()).results || [];

  const hourly = (await db.prepare(
    `SELECT CAST(strftime('%H', created_at,'+390 minutes') AS INTEGER) hour, COUNT(*) orders, COALESCE(SUM(total),0) revenue
     FROM orders WHERE status!='Cancelled' AND ${cur} GROUP BY hour ORDER BY hour`).all()).results || [];

  const weekday = (await db.prepare(
    `SELECT CAST(strftime('%w', created_at,'+390 minutes') AS INTEGER) dow, COUNT(*) orders, COALESCE(SUM(total),0) revenue
     FROM orders WHERE status!='Cancelled' AND ${cur} GROUP BY dow ORDER BY dow`).all()).results || [];

  const payment = (await db.prepare(
    `SELECT payment_status, COUNT(*) orders, COALESCE(SUM(total),0) revenue
     FROM orders WHERE status!='Cancelled' AND ${cur} GROUP BY payment_status`).all()).results || [];

  // ဝယ်သူအသစ် (ဤကာလအတွင်း ပထမဆုံးမှာသူ) နှင့် ပြန်ဝယ်သူ
  const cust = (await db.prepare(
    `SELECT SUM(CASE WHEN first_day >= date('now','+390 minutes','-${days - 1} day') THEN 1 ELSE 0 END) new_c,
            SUM(CASE WHEN first_day <  date('now','+390 minutes','-${days - 1} day') THEN 1 ELSE 0 END) returning_c
     FROM (SELECT phone, MIN(${L}) first_day FROM orders WHERE phone!='' AND status!='Cancelled' GROUP BY phone)
     WHERE phone IN (SELECT phone FROM orders WHERE phone!='' AND status!='Cancelled' AND ${cur})`).first()) || {};

  let topProducts = [];
  try {
    topProducts = (await db.prepare(
      `SELECT je.value ->> '$.name' name,
              SUM(CAST(je.value ->> '$.qty' AS INTEGER)) qty,
              SUM(CAST(je.value ->> '$.qty' AS INTEGER) * CAST(REPLACE(je.value ->> '$.price', ',', '') AS INTEGER)) revenue
       FROM orders o, json_each(o.items_json) je
       WHERE o.status!='Cancelled' AND date(o.created_at,'+390 minutes') >= date('now','+390 minutes','-${days - 1} day')
       GROUP BY name HAVING name IS NOT NULL ORDER BY qty DESC LIMIT 8`).all()).results || [];
  } catch (_) { topProducts = []; }

  return json({
    ok: true, days, today: (await db.prepare(`SELECT ${NOW} d`).first()).d,
    current, previous, daily, hourly, weekday, payment,
    customers: { new: cust.new_c || 0, returning: cust.returning_c || 0 },
    topProducts,
  });
}

async function handleOrdersList(request, env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  const url = new URL(request.url);
  const search = (url.searchParams.get("search") || "").trim().slice(0, 60);
  const status = url.searchParams.get("status") || "";
  const tab = url.searchParams.get("tab") || "";            // new | cooking | ready | done | all  (Orders page အသစ်)
  const dayRaw = url.searchParams.get("day") || "";         // YYYY-MM-DD (မြန်မာစံတော်ချိန် ရက်) သို့မဟုတ် ဗလာ = ရက်အားလုံး
  const day = /^\d{4}-\d{2}-\d{2}$/.test(dayRaw) ? dayRaw : "";
  const unpaid = url.searchParams.get("pay") === "unpaid";
  const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10));
  const pageSize = Math.min(200, Math.max(5, parseInt(url.searchParams.get("pageSize") || "10", 10)));
  const offset = (page - 1) * pageSize;
  const DAYSQL = `date(created_at, '+390 minutes')`;
  const TABS = { new: ["New"], cooking: ["Processing"], ready: ["Ready"], done: ["Completed", "Cancelled"] };
  const todayM = mmtDayStr(0), pickRaw = url.searchParams.get("pickday") || "", pickDay = /^\d{4}-\d{2}-\d{2}$/.test(pickRaw) ? pickRaw : "";
  const FUT = `${PDAY_SQL} > '${todayM}'`;                 // ကြိုမှာ — လာယူမည့်ရက် မရောက်သေး

  let where = "WHERE 1=1";
  const binds = [];
  if (search) {
    where += ` AND (voucher_code LIKE ? OR customer_name LIKE ? OR phone LIKE ?)`;
    binds.push(`%${search}%`, `%${search}%`, `%${search}%`);
  } else if (tab) {
    // အသစ်/ချက်နေ/အဆင်သင့် = ရက်မရွေး (မပြီးသေးသမျှ အကုန်)၊ ပြီးစီး/အားလုံး = ရွေးထားသော ရက်အတွင်း
    if (unpaid) where += ` AND COALESCE(payment_status,'Pending') != 'Paid' AND COALESCE(status,'') != 'Cancelled'`;
    else if (tab === "pre") {
      where += ` AND ${FUT} AND status NOT IN ('Completed','Cancelled')`;
      if (pickDay) { where += ` AND ${PDAY_SQL} = ?`; binds.push(pickDay); }
    }
    else if (TABS[tab]) {
      where += ` AND status IN (${TABS[tab].map(() => "?").join(",")})`; binds.push(...TABS[tab]);
      if (tab !== "done") where += ` AND NOT (${FUT})`;     // ကြိုမှာကို "ကြိုမှာ" tab ထဲမှာသာ ပြ၊ ရက်ရောက်မှ ဤစာရင်းထဲ ဝင်
    }
    if ((tab === "done" || tab === "all" || unpaid) && day) { where += ` AND ${DAYSQL} = ?`; binds.push(day); }
  } else if (status) {
    where += ` AND status = ?`;
    binds.push(status);
  }

  const countRow = await env.DB.prepare(`SELECT COUNT(*) as c, COALESCE(SUM(CASE WHEN COALESCE(status,'') != 'Cancelled' THEN total ELSE 0 END),0) as sum FROM orders ${where}`).bind(...binds).first() || { c: 0, sum: 0 };
  const orderBy = tab === "pre" && !search ? `${PDAY_SQL} ASC, pickup_time ASC, id ASC` : "id DESC";
  const rows = await env.DB
    .prepare(`SELECT *, ${PDAY_SQL} AS pday FROM orders ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
    .bind(...binds, pageSize, offset)
    .all();

  let counts = null;
  if (tab) {
    const dq = day ? ` AND ${DAYSQL} = ?` : "";
    const db = day ? [day] : [];
    const one = async (cond, b = []) => ((await env.DB.prepare(`SELECT COUNT(*) c FROM orders WHERE ${cond}`).bind(...b).first()) || {}).c || 0;
    const nm = await env.DB.prepare(`SELECT COALESCE(MAX(id),0) m FROM orders WHERE status = 'New'`).first();
    counts = {
      new: await one(`status = 'New' AND NOT (${FUT})`), cooking: await one(`status = 'Processing' AND NOT (${FUT})`), ready: await one(`status = 'Ready' AND NOT (${FUT})`),
      pre: await one(`${FUT} AND status NOT IN ('Completed','Cancelled')`),
      done: await one(`status IN ('Completed','Cancelled')${dq}`, db), all: await one(`1=1${dq}`, db),
      unpaid: await one(`COALESCE(payment_status,'Pending') != 'Paid' AND COALESCE(status,'') != 'Cancelled'`),
      newMaxId: (nm && nm.m) || 0,
    };
  }
  return json({ ok: true, total: countRow.c, sum: countRow.sum || 0, page, pageSize, hasMore: offset + (rows.results || []).length < countRow.c, counts, orders: rows.results || [] });
}

// ကြိုမှာ အကျဉ်း — ရက်အလိုက် order အရေအတွက်၊ ငွေ၊ ပစ္စည်းစုစုပေါင်း (ယနေ့မှ စ၍)
async function handlePreorders(env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  const today = mmtDayStr(0);
  const rows = (await env.DB.prepare(`SELECT id, total, payment_status, items_json, ${PDAY_SQL} AS pday FROM orders WHERE ${PDAY_SQL} >= ? AND status NOT IN ('Completed','Cancelled') ORDER BY pday ASC LIMIT 3000`).bind(today).all()).results || [];
  const map = new Map();
  for (const r of rows) {
    let d = map.get(r.pday);
    if (!d) map.set(r.pday, d = { day: r.pday, orders: 0, total: 0, paid: 0, items: new Map() });
    d.orders++; d.total += Number(r.total) || 0; if (r.payment_status === "Paid") d.paid++;
    try { for (const it of JSON.parse(r.items_json || "[]")) { const k = String(it.name || "?") + (it.opt ? " (" + it.opt + ")" : ""); d.items.set(k, (d.items.get(k) || 0) + (Number(it.qty) || 0)); } } catch (_) {}
  }
  const days = [...map.values()].map((d) => ({ day: d.day, orders: d.orders, total: d.total, paid: d.paid, items: [...d.items].map(([name, qty]) => ({ name, qty })).sort((a, b) => b.qty - a.qty) }));
  return json({ ok: true, today, cap: clampInt(await getSetting(env, "pre_cap", "0"), 0, 99999, 0), days });
}

async function handleOrderUpdate(request, env, id) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid JSON" }, 400);
  }
  const STATUSES = ["New", "Processing", "Ready", "Completed", "Cancelled"];
  const PAYMENTS = ["Paid", "Pending", "Failed"];
  if (body.status && !STATUSES.includes(body.status)) return json({ ok: false, error: "Invalid status" }, 400);
  if (body.payment_status && !PAYMENTS.includes(body.payment_status)) return json({ ok: false, error: "Invalid payment_status" }, 400);
  const fields = [];
  const binds = [];
  if (body.status) {
    fields.push("status = ?");
    binds.push(body.status);
  }
  if (body.payment_status) {
    fields.push("payment_status = ?");
    binds.push(body.payment_status);
  }
  if (!fields.length) return json({ ok: false, error: "Nothing to update" }, 400);
  let prior = null;
  if (body.status === "Cancelled") {
    prior = await env.DB.prepare(`SELECT status, items_json FROM orders WHERE id = ?`).bind(id).first();
  }
  binds.push(id);
  await env.DB.prepare(`UPDATE orders SET ${fields.join(", ")} WHERE id = ?`).bind(...binds).run();
  if (prior && prior.status !== "Cancelled") {
    try {
      const items = JSON.parse(prior.items_json || "[]");
      if (Array.isArray(items)) await releaseStock(env, items);
    } catch (_) {}
  }
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// Inventory — ပစ္စည်းကုန်/ပြန်စ စနစ်
//  daily_stock > 0  : နေ့စဉ် ဤအရေအတွက်ဖြင့် စသည် (အော်ဒါတင်တိုင်း stock လျော့၊ 0 ဖြစ်လျှင် အလိုအလျောက် "ကုန်")
//  daily_stock = 0  : အရေအတွက် မစစ် — "ရှိ/ကုန်" ခလုတ်ဖြင့်သာ ထိန်း
//  auto_restock = 1 : သတ်မှတ်ချိန် (မူလ ညနေ ၃ နာရီ MMT) တွင် ကုန်နေဆဲ ဖြစ်လျှင် ပြန်စ
// ---------------------------------------------------------------------------
async function getSetting(env, k, def) {
  try {
    const r = await env.DB.prepare(`SELECT v FROM settings WHERE k = ?`).bind(k).first();
    return r && r.v !== null && r.v !== undefined ? String(r.v) : def;
  } catch (_) { return def; }
}
async function setSetting(env, k, v) {
  await env.DB.prepare(`INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`).bind(k, String(v)).run();
}
function mmtNow() { return new Date(Date.now() + 390 * 60000); }  // getUTC* ဖြင့်ဖတ်လျှင် မြန်မာစံတော်ချိန်

// mode "soldout" = ကုန်နေဆဲ ပစ္စည်းများသာ၊ "all" = auto_restock ဖွင့်ထားသမျှ အားလုံးကို နေ့စဉ်အရေအတွက်သို့ ပြန်စ
async function restockProducts(env, mode) {
  // "all" = ကုန်သည်ဖြစ်စေ၊ လျော့နေသည်ဖြစ်စေ နေ့စဉ်အရေအတွက်သို့ ပြန်ဖြည့် (stock log မှတ်)
  const cond = mode === "all" ? "" : "AND (available = 0 OR (daily_stock > 0 AND stock <= 0))";
  let before = [];
  try { before = (await env.DB.prepare(`SELECT id, name, stock, daily_stock FROM products WHERE auto_restock = 1 AND daily_stock > 0 ${cond}`).all()).results || []; } catch (_) {}
  const r = await env.DB
    .prepare(
      `UPDATE products SET available = 1, stock = CASE WHEN daily_stock > 0 THEN daily_stock ELSE stock END
       WHERE auto_restock = 1 ${cond}`
    )
    .run();
  for (const p of before) await logStock(env, p.id, p.name, (p.daily_stock | 0) - (p.stock | 0), p.daily_stock | 0, "နေ့စဉ် ပြန်စ");
  return (r.meta && r.meta.changes) || 0;
}

// ---------- နေ့စဉ် အစီရင်ခံစာ ----------
const mmk = (n) => Number(n || 0).toLocaleString("en-US");
async function buildReport(env, day) {
  const where = `date(created_at,'+390 minutes') = ?`;
  const rows = ((await env.DB.prepare(`SELECT id, voucher_code, customer_name, phone, items_json, total, status, payment_status, delivery_type, strftime('%H:%M', datetime(created_at,'+390 minutes')) t FROM orders WHERE ${where} ORDER BY id`).bind(day).all()).results || []);
  const live = rows.filter((o) => o.status !== "Cancelled");
  const by = {}, pay = {}, items = {};
  for (const o of rows) by[o.status] = (by[o.status] || 0) + 1;
  for (const o of live) {
    pay[o.payment_status] = (pay[o.payment_status] || 0) + Number(o.total || 0);
    try { for (const it of JSON.parse(o.items_json || "[]")) { const k = String(it.name || "?").slice(0, 40); const q = Number(it.qty) || 0; (items[k] = items[k] || { qty: 0, rev: 0 }); items[k].qty += q; items[k].rev += q * (Number(String(it.price || 0).replace(/,/g, "")) || 0); } } catch (_) {}
  }
  const top = Object.entries(items).map(([name, v]) => ({ name, ...v })).sort((a, b) => b.qty - a.qty).slice(0, 15);
  return { day, count: live.length, cancelled: by.Cancelled || 0, revenue: live.reduce((a, o) => a + Number(o.total || 0), 0), byStatus: by, byPay: pay, top, orders: rows.slice(0, 300).map((o) => ({ id: o.id, code: o.voucher_code, name: o.customer_name, phone: o.phone, total: o.total, status: o.status, pay: o.payment_status, type: o.delivery_type, t: o.t })) };
}
const reportText = (r, shop) => `📊 ${shop || "ဆိုင်"} — ${r.day} အစီရင်ခံစာ\nအော်ဒါ: ${r.count} ခု${r.cancelled ? ` (ပယ်ဖျက် ${r.cancelled})` : ""}\nရောင်းရငွေ: ${mmk(r.revenue)} ကျပ်\n` + Object.entries(r.byPay).map(([k, v]) => `• ${k}: ${mmk(v)}`).join("\n") + (r.top.length ? "\n\n🍗 အရောင်းရဆုံး\n" + r.top.slice(0, 5).map((x, i) => `${i + 1}. ${x.name} × ${x.qty}`).join("\n") : "");
async function sendTgDocument(env, bytes, filename, caption) {
  if (!env.BOT_TOKEN || !env.CHAT_ID) return { ok: false, error: "BOT_TOKEN / CHAT_ID မသတ်မှတ်ရသေးပါ" };
  const fd = new FormData();
  fd.append("chat_id", String(env.CHAT_ID)); fd.append("caption", String(caption || "").slice(0, 900));
  fd.append("document", new Blob([bytes], { type: "application/pdf" }), filename);
  try { const r = await (await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: "POST", body: fd })).json(); return r.ok ? { ok: true } : { ok: false, error: r.description || "Telegram error" }; } catch (e) { return { ok: false, error: "Telegram ချိတ်ဆက်၍ မရပါ" }; }
}
async function handleReport(request, env, path, url) {
  const okDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
  if (path === "/api/admin/report/data" && request.method === "GET") {
    const d = url.searchParams.get("date") || new Date(Date.now() + 390 * 60000).toISOString().slice(0, 10);
    if (!okDay(d)) return json({ ok: false, error: "ရက်စွဲ မမှန်ပါ" }, 400);
    return json({ ok: true, report: await buildReport(env, d), shop: (await getSetting(env, "shop_name", "")) || "" });
  }
  if (request.method !== "POST") return json({ ok: false }, 405);
  let b = {}; try { b = await request.json(); } catch (_) {}
  if (!okDay(b.date)) return json({ ok: false, error: "ရက်စွဲ မမှန်ပါ" }, 400);
  if (await rateTake(env, "rep:" + clientIp(request), 20, 3600)) return json({ ok: false, error: "ခဏစောင့်ပါ" }, 429);
  if (path === "/api/admin/report/text") {
    const r = await sendTelegram(env, reportText(await buildReport(env, b.date), await getSetting(env, "shop_name", "")));
    return json(r, r.ok ? 200 : 502);
  }
  if (path === "/api/admin/report/send") {
    const raw = String(b.pdf || "");
    if (!/^[A-Za-z0-9+/=]+$/.test(raw) || raw.length > 8_000_000) return json({ ok: false, error: "PDF မမှန်ပါ" }, 400);
    let bytes; try { bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0)); } catch (_) { return json({ ok: false, error: "PDF မမှန်ပါ" }, 400); }
    if (String.fromCharCode(...bytes.slice(0, 5)) !== "%PDF-") return json({ ok: false, error: "PDF မမှန်ပါ" }, 400);
    const rep = await buildReport(env, b.date);
    const r = await sendTgDocument(env, bytes, `report-${b.date}.pdf`, reportText(rep, await getSetting(env, "shop_name", "")));
    return json(r, r.ok ? 200 : 502);
  }
  return json({ ok: false }, 404);
}
// နေ့တိုင်း ည ၉ နာရီကျော် တစ်ကြိမ် — အကျဉ်းချုပ် စာတို
async function runDailyDigest(env, isMain, rawEnv) {
  const mm = new Date(Date.now() + 390 * 60000), day = mm.toISOString().slice(0, 10);
  if (mm.getUTCHours() < 21 || (await getSetting(env, "digest_day", "")) === day) return;
  await setSetting(env, "digest_day", day);
  const rep = await buildReport(env, day);
  if (rep.count) await sendTelegram(env, reportText(rep, await getSetting(env, "shop_name", "")) + "\n\n(PDF လိုရင် Admin → အစီရင်ခံစာ)");
  await trackCleanup(env).catch(() => {});
  if (isMain) { const t = await securityDigest(rawEnv).catch(() => ""); if (t) await ownerTelegram(rawEnv, t); }
}

// ---------- Dinger ငွေပေးချေမှု ----------
async function dingerLog(env, entry) {
  let a = []; try { a = JSON.parse(await getSetting(env, "dinger_log", "[]")); } catch (_) {}
  a.unshift({ t: new Date().toISOString(), ...entry }); await setSetting(env, "dinger_log", JSON.stringify(a.slice(0, 30)));
}
async function handleDingerCallback(request, env) {
  if (request.method !== "POST") return json({ ok: false }, 405);
  if (await rateTake(env, "dgcb:" + clientIp(request), 120, 60)) return json({ ok: false }, 429);
  if (!env.DINGER_SECRET) return json({ ok: false, error: "not configured" }, 503);
  let b = {}; try { const ct = request.headers.get("Content-Type") || ""; b = /json/i.test(ct) ? await request.json() : Object.fromEntries(await request.formData()); } catch (_) {}
  let r; try { r = await dingerCallback(env, b); } catch (e) { await dingerLog(env, { kind: "callback", ok: false, error: "decrypt: " + e.message }).catch(() => {}); return json({ ok: false, error: "invalid" }, 400); }
  const x = r.result || {}, ok = String(x.transactionStatus || "").trim().toUpperCase() === "SUCCESS";
  let marked = false;
  if (ok && r.sumOk && x.merchantOrderId) {
    const u = await env.DB.prepare(`UPDATE orders SET payment_status = 'Paid' WHERE voucher_code = ? AND total = ? AND status != 'Cancelled'`).bind(String(x.merchantOrderId), Number(x.totalAmount)).run().catch(() => null);
    marked = !!(u && u.meta && u.meta.changes > 0);
  }
  await dingerLog(env, { kind: "callback", ok, sumOk: r.sumOk, order: x.merchantOrderId, amount: x.totalAmount, status: x.transactionStatus, method: x.methodName, provider: x.providerName, marked });
  return json({ ok: true });
}
async function handleDingerAdmin(request, env, path) {
  if (path === "/api/admin/dinger/log") return json({ ok: true, log: JSON.parse(await getSetting(env, "dinger_log", "[]") || "[]"), configured: !!(env.DINGER_API_KEY && env.DINGER_SECRET && env.DINGER_PUBLIC_KEY && env.DINGER_BASE) });
  if (path === "/api/admin/dinger/pay" && request.method === "POST") {
    let b = {}; try { b = await request.json(); } catch (_) {}
    const amt = Math.round(Number(b.totalAmount));
    if (!(amt >= 100 && amt <= 5000000) || !b.providerName || !b.methodName || !/^[\w-]{1,40}$/.test(String(b.orderId || ""))) return json({ ok: false, error: "အချက်အလက် မပြည့်စုံပါ" }, 400);
    const items = [{ name: String(b.itemName || "Test payment").slice(0, 60), amount: String(amt), quantity: "1" }];
    try {
      const j = await dingerCreate(env, { providerName: String(b.providerName), methodName: String(b.methodName), totalAmount: amt, orderId: b.orderId, customerPhone: String(b.customerPhone || "09000000000"), customerName: String(b.customerName || "Test"), items });
      await dingerLog(env, { kind: "pay", ok: String(j.code) === "000", order: b.orderId, amount: amt, code: j.code, message: j.message });
      return json({ ok: true, dinger: j });
    } catch (e) { await dingerLog(env, { kind: "pay", ok: false, order: b.orderId, error: e.message }).catch(() => {}); return json({ ok: false, error: e.message }, 502); }
  }
  return null;
}

// ---------- Live Sale ----------
async function readLive(env) {
  let l = {}; try { l = JSON.parse(await getSetting(env, "live_json", "{}") || "{}"); } catch (_) {}
  const ids = (Array.isArray(l.items) ? l.items : []).map((x) => ({ id: parseInt(x.id, 10), sold: !!x.sold })).filter((x) => x.id > 0).slice(0, 60);
  const rs = l.rtc && /^[\w-]{10,80}$/.test(String(l.rtc.session || "")) ? String(l.rtc.session) : "";
  return { rtc: rs, on: !!l.on, title: String(l.title || "").slice(0, 80), url: String(l.url || ""), items: ids, pinned: ids.some((x) => x.id === Number(l.pinned)) ? Number(l.pinned) : 0, v: Number(l.v) || 0, at: Number(l.at) || 0 };
}
const rtcOn = async (env, l) => !!(l.on && l.rtc && (!kvOn(env) || Date.now() - (Number(await cacheGet(env, "livehb")) || 0) < 35000));
const rtcCfg = (env) => !!(env.CF_RTC_APP_ID && env.CF_RTC_APP_SECRET && /^[\w-]{8,64}$/.test(String(env.CF_RTC_APP_ID)));
async function rtcCall(env, method, path, body) {
  const r = await fetch(`https://rtc.live.cloudflare.com/v1/apps/${env.CF_RTC_APP_ID}${path}`, { method, headers: { Authorization: "Bearer " + env.CF_RTC_APP_SECRET, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  let j = {}; try { j = await r.json(); } catch (_) {}
  if (!r.ok || j.errorCode) throw new Error("Cloudflare Realtime: " + (j.errorDescription || j.errorCode || "HTTP " + r.status));
  return j;
}
const sdpOk = (d) => d && typeof d.sdp === "string" && d.sdp.length > 50 && d.sdp.length < 60000 && /^v=0/.test(d.sdp);
async function handleLivePublic(env, request) {
  const l = await readLive(env);
  const cam = await rtcOn(env, l);
  return json({ ok: true, on: l.on, cam, title: l.title, url: l.on ? l.url : "", items: l.on ? l.items : [], pinned: l.on ? l.pinned : 0, v: l.v + (cam ? 1000000 : 0), at: l.at }, 200);
}
async function handleLiveAdmin(request, env) {
  if (request.method === "GET") return json({ ok: true, live: await readLive(env), rtcConfigured: rtcCfg(env) });
  if (request.method !== "POST") return json({ ok: false }, 405);
  let b = {}; try { b = await request.json(); } catch (_) {}
  const cur = await readLive(env);
  const url = b.url === undefined ? cur.url : String(b.url || "").trim().slice(0, 300);
  if (url && !/^https:\/\/[^\s<>"']+$/i.test(url)) return json({ ok: false, error: "Live လင့်ခ် https:// နဲ့ စရပါမည်" }, 400);
  let items = cur.items;
  if (Array.isArray(b.items)) {
    const seen = new Set(); items = [];
    for (const x of b.items) { const id = parseInt(x && x.id, 10); if (id > 0 && !seen.has(id)) { seen.add(id); items.push({ id, sold: !!x.sold }); } }
    items = items.slice(0, 60);
  }
  const pinned = b.pinned === undefined ? cur.pinned : Number(b.pinned) || 0;
  const next = { rtc: cur.rtc ? { session: cur.rtc } : undefined, on: b.on === undefined ? cur.on : !!b.on, title: b.title === undefined ? cur.title : String(b.title || "").slice(0, 80), url, items, pinned: items.some((x) => x.id === pinned) ? pinned : 0, v: cur.v + 1, at: pinned && pinned !== cur.pinned ? Date.now() : cur.at };
  await setSetting(env, "live_json", JSON.stringify(next));
  return json({ ok: true, live: await readLive(env) });
}

// Website ထဲမှ ကင်မရာ Live — Cloudflare Realtime (WebRTC SFU)
async function saveLiveRaw(env, patch) {
  const cur = await readLive(env);
  const next = { ...cur, rtc: cur.rtc ? { session: cur.rtc } : undefined, ...patch, v: cur.v + 1 };
  await setSetting(env, "live_json", JSON.stringify(next));
}
async function handleRtcAdmin(request, env, path) {
  if (!rtcCfg(env)) return json({ ok: false, error: "CF_RTC_APP_ID / CF_RTC_APP_SECRET မသတ်မှတ်ရသေးပါ" }, 503);
  let b = {}; try { b = await request.json(); } catch (_) {}
  try {
    if (path === "/api/admin/live/rtc/publish") {
      if (!sdpOk({ sdp: b.sdp })) return json({ ok: false, error: "SDP မမှန်ပါ" }, 400);
      const tracks = (Array.isArray(b.tracks) ? b.tracks : []).slice(0, 2).map((t) => ({ location: "local", mid: String(t.mid), trackName: t.trackName === "audio" ? "audio" : "video" }));
      if (!tracks.length || tracks.some((t) => !/^\d{1,3}$/.test(t.mid))) return json({ ok: false, error: "tracks မမှန်ပါ" }, 400);
      const ses = await rtcCall(env, "POST", "/sessions/new");
      const r = await rtcCall(env, "POST", `/sessions/${ses.sessionId}/tracks/new`, { sessionDescription: { type: "offer", sdp: b.sdp }, tracks });
      if ((r.tracks || []).some((t) => t.errorCode)) throw new Error("Cloudflare Realtime: track error " + (r.tracks.find((t) => t.errorCode).errorDescription || ""));
      await saveLiveRaw(env, { on: true, rtc: { session: ses.sessionId } });
      await cachePut(env, "livehb", Date.now(), 60);
      return json({ ok: true, answer: r.sessionDescription });
    }
    if (path === "/api/admin/live/rtc/hb") { await cachePut(env, "livehb", Date.now(), 60); return json({ ok: true }); }
    if (path === "/api/admin/live/rtc/stop") { await saveLiveRaw(env, { rtc: undefined }); await cachePut(env, "livehb", 0, 60); return json({ ok: true }); }
  } catch (e) { return json({ ok: false, error: e.message }, 502); }
  return json({ ok: false }, 404);
}
async function handleRtcPublic(request, env, path) {
  if (request.method !== "POST" || !rtcCfg(env)) return json({ ok: false }, 503);
  if (await rateTake(env, "rtc:" + clientIp(request), 40, 600)) return json({ ok: false, error: "ခဏစောင့်ပါ" }, 429);
  let b = {}; try { b = await request.json(); } catch (_) {}
  try {
    if (path === "/api/live/rtc/pull") {
      const l = await readLive(env);
      if (!(await rtcOn(env, l))) return json({ ok: false, error: "Live ကင်မရာ မရှိပါ" }, 404);
      const ses = await rtcCall(env, "POST", "/sessions/new");
      const r = await rtcCall(env, "POST", `/sessions/${ses.sessionId}/tracks/new`, { tracks: ["video", "audio"].map((n) => ({ location: "remote", sessionId: l.rtc, trackName: n })) });
      if (!r.sessionDescription) throw new Error("offer မရပါ");
      return json({ ok: true, sessionId: ses.sessionId, offer: r.sessionDescription });
    }
    if (path === "/api/live/rtc/answer") {
      if (!/^[\w-]{10,80}$/.test(String(b.sessionId || "")) || !sdpOk({ sdp: b.sdp })) return json({ ok: false }, 400);
      await rtcCall(env, "PUT", `/sessions/${b.sessionId}/renegotiate`, { sessionDescription: { type: "answer", sdp: b.sdp } });
      return json({ ok: true });
    }
  } catch (e) { return json({ ok: false, error: e.message }, 502); }
  return json({ ok: false }, 404);
}

async function runDailyReset(env) {
  if (!env.DB) return;
  if ((await getSetting(env, "auto_reset", "1")) !== "1") return;
  const hour = Math.min(23, Math.max(0, parseInt(await getSetting(env, "reset_hour", "15"), 10) || 0));
  const now = mmtNow();
  const today = now.toISOString().slice(0, 10);
  if (now.getUTCHours() < hour) return;
  if ((await getSetting(env, "last_reset", "")) === today) return;
  await setSetting(env, "last_reset", today);       // ထပ်မပြေးစေရန် အရင်မှတ်
  const n = await restockProducts(env, (await getSetting(env, "reset_mode", "all")) === "soldout" ? "soldout" : "all");
  await setSetting(env, "last_reset_count", n);
  if (n > 0) await sendTelegram(env, `🔄 ပစ္စည်း ${n} မျိုးကို ပြန်စ (stock အသစ်) လုပ်ပြီးပါပြီ`);
}

async function handleInventorySettingsGet(env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  return json({
    ok: true,
    auto_reset: (await getSetting(env, "auto_reset", "1")) === "1",
    reset_hour: parseInt(await getSetting(env, "reset_hour", "15"), 10) || 15,
    reset_mode: (await getSetting(env, "reset_mode", "all")) === "soldout" ? "soldout" : "all",
    last_reset: await getSetting(env, "last_reset", ""),
    last_reset_count: parseInt(await getSetting(env, "last_reset_count", "0"), 10) || 0,
  });
}
async function handleInventorySettingsSet(request, env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  let b;
  try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  if (b.auto_reset !== undefined) await setSetting(env, "auto_reset", b.auto_reset ? "1" : "0");
  if (b.reset_mode !== undefined) await setSetting(env, "reset_mode", b.reset_mode === "soldout" ? "soldout" : "all");
  if (b.reset_hour !== undefined) {
    const h = parseInt(b.reset_hour, 10);
    if (!(h >= 0 && h <= 23)) return json({ ok: false, error: "နာရီ ၀ မှ ၂၃ ကြား ထည့်ပါ" }, 400);
    await setSetting(env, "reset_hour", h);
  }
  return handleInventorySettingsGet(env);
}
async function handleInventoryReset(request, env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  let b = {};
  try { b = await request.json(); } catch (_) {}
  const changed = await restockProducts(env, b.mode === "all" ? "all" : "soldout");
  return json({ ok: true, changed });
}

// အော်ဒါကို ပယ်ဖျက်လျှင် ယူထားသော stock ပြန်ထည့်
async function releaseStock(env, items) {
  for (const it of items) {
    const id = parseInt(it.id, 10), qty = parseInt(it.qty, 10);
    if (!(id > 0) || !(qty > 0)) continue;
    await env.DB
      .prepare(
        `UPDATE products SET stock = MIN(stock + ?, daily_stock),
           available = CASE WHEN MIN(stock + ?, daily_stock) > 0 THEN 1 ELSE available END
         WHERE id = ? AND daily_stock > 0`
      )
      .bind(qty, qty, id)
      .run();
  }
}

// ---------------------------------------------------------------------------
// Web Push (VAPID) — Admin page ပိတ်ထားသော်လည်း၊ ဖုန်း screen ပိတ်ထားသော်လည်း အော်ဒါအသစ် notification ရရန်
// payload မပါသော push ကို ပို့ပြီး Service Worker က /api/admin/push/peek မှ အခြေအနေကို ယူပြသည်
// VAPID key ကို ပထမဆုံးအကြိမ် အလိုအလျောက် ထုတ်ပြီး D1 (settings) ထဲ သိမ်းသည် — ကိုယ်တိုင် ဘာမှ ထည့်စရာမလို
// ---------------------------------------------------------------------------
const B64U = {
  enc(buf) {
    const b = new Uint8Array(buf); let s = "";
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
  dec(s) {
    s = String(s).replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "=";
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  },
};
const utf8 = (s) => new TextEncoder().encode(s);
let _vapid = null;

async function getVapid(env) {
  if (_vapid) return _vapid;
  let raw = await getSetting(env, "vapid_jwk", "");
  if (!raw) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
    await env.DB.prepare(`INSERT OR IGNORE INTO settings (k, v) VALUES ('vapid_jwk', ?)`).bind(JSON.stringify(jwk)).run();
    raw = await getSetting(env, "vapid_jwk", JSON.stringify(jwk)); // တစ်ပြိုင်တည်း ထုတ်မိလျှင် DB ထဲက တစ်ခုကိုသာ သုံး
  }
  const jwk = JSON.parse(raw);
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const pub = new Uint8Array(65); pub[0] = 4; pub.set(B64U.dec(jwk.x), 1); pub.set(B64U.dec(jwk.y), 33);
  _vapid = { key, pub: B64U.enc(pub) };
  return _vapid;
}

function pushSubject(env) {
  if (env.PUSH_SUBJECT) return env.PUSH_SUBJECT;
  try { if (env.ADMIN_URL) return new URL(env.ADMIN_URL).origin; } catch (_) {}
  return "mailto:admin@myintharchickenbbq.shop";
}

async function vapidAuth(env, endpoint) {
  const { key, pub } = await getVapid(env);
  const head = B64U.enc(utf8(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = B64U.enc(utf8(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: pushSubject(env) })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8(head + "." + claims));
  return `vapid t=${head}.${claims}.${B64U.enc(sig)}, k=${pub}`;
}

async function pushOne(env, sub) {
  try {
    const r = await fetch(sub.endpoint, {
      method: "POST",
      headers: { Authorization: await vapidAuth(env, sub.endpoint), TTL: "86400", Urgency: "high" },
      signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
    });
    if (r.status >= 200 && r.status < 300) {
      await env.DB.prepare(`UPDATE push_subs SET last_ok = datetime('now'), fail_count = 0 WHERE id = ?`).bind(sub.id).run();
      return { ok: true };
    }
    if (r.status === 404 || r.status === 410) {   // စက်က subscription ကို ပယ်ဖျက်ပြီး
      await env.DB.prepare(`DELETE FROM push_subs WHERE id = ?`).bind(sub.id).run();
      return { ok: false, gone: true, status: r.status };
    }
    await env.DB.prepare(`UPDATE push_subs SET fail_count = fail_count + 1 WHERE id = ?`).bind(sub.id).run();
    return { ok: false, status: r.status };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

async function pushAll(env) {
  if (!env.DB) return { total: 0, sent: 0 };
  const subs = (await env.DB.prepare(`SELECT id, endpoint FROM push_subs ORDER BY id DESC LIMIT 20`).all()).results || [];
  const res = await Promise.all(subs.map((s) => pushOne(env, s)));
  return { total: subs.length, sent: res.filter((x) => x.ok).length };
}

async function handlePushKey(env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  const { pub } = await getVapid(env);
  const c = await env.DB.prepare(`SELECT COUNT(*) c FROM push_subs`).first();
  return json({ ok: true, publicKey: pub, count: (c && c.c) || 0 });
}
async function handlePushSubscribe(request, env) {
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  const s = b.subscription || {};
  if (!s.endpoint || !/^https:\/\//.test(s.endpoint)) return json({ ok: false, error: "subscription မမှန်ပါ" }, 400);
  await env.DB
    .prepare(
      `INSERT INTO push_subs (endpoint, p256dh, auth, label) VALUES (?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label, fail_count = 0`
    )
    .bind(String(s.endpoint).slice(0, 1000), String(s.keys?.p256dh || "").slice(0, 200), String(s.keys?.auth || "").slice(0, 100), String(b.label || "").slice(0, 80))
    .run();
  const c = await env.DB.prepare(`SELECT COUNT(*) c FROM push_subs`).first();
  return json({ ok: true, count: c.c });
}
async function handlePushUnsubscribe(request, env) {
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  if (b.endpoint) await env.DB.prepare(`DELETE FROM push_subs WHERE endpoint = ?`).bind(String(b.endpoint)).run();
  const c = await env.DB.prepare(`SELECT COUNT(*) c FROM push_subs`).first();
  return json({ ok: true, count: c.c });
}
async function handlePushTest(env) {
  await setSetting(env, "push_test_at", Date.now());
  const r = await pushAll(env);
  return json({ ok: r.total > 0 && r.sent > 0, total: r.total, sent: r.sent, error: r.total === 0 ? "ဤ Server မှာ စက်တစ်လုံးမျှ မချိတ်ရသေးပါ" : r.sent === 0 ? "Push ပို့၍ မရပါ (စက်က ပိတ်ထားနိုင်သည်)" : undefined });
}
// Service Worker က push ရောက်တဲ့အခါ ဘာပြရမလဲ သိရန် (admin key လိုသည်)
async function handlePushPeek(env) {
  const n = await env.DB.prepare(`SELECT COUNT(*) c FROM orders WHERE status = 'New'`).first();
  const od = await env.DB.prepare(`SELECT COUNT(*) c FROM orders WHERE status = 'New' AND created_at <= datetime('now','-10 minutes')`).first();
  const t = parseInt(await getSetting(env, "push_test_at", "0"), 10) || 0;
  return json({ ok: true, new: n.c, overdue: od.c, test: Date.now() - t < 90000 });
}

// ---------------------------------------------------------------------------
// App settings (ဆိုင်ဖွင့်/ပိတ်၊ ပြန်သတိပေးချိန်၊ Cron အခြေအနေ)
// ---------------------------------------------------------------------------
const clampInt = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
async function remindCfg(env) {
  return {
    on: (await getSetting(env, "remind_on", "1")) === "1",
    after: clampInt(await getSetting(env, "remind_after", "3"), 1, 60, 3),
    every: clampInt(await getSetting(env, "remind_every", "5"), 1, 60, 5),
    max: clampInt(await getSetting(env, "remind_max", "12"), 1, 50, 12),
  };
}
// ---------------------------------------------------------------------------
// ဆိုင်ဆက်သွယ်ရန် (ဖုန်း / Viber / Messenger / ဖွင့်ချိန်)
// ---------------------------------------------------------------------------
function intlPhone(s) {
  let d = String(s || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("0")) d = "95" + d.slice(1);
  return d ? "+" + d : "";
}
function messengerUrl(s) {
  const v = String(s || "").trim();
  if (!v) return "";
  if (/^https:\/\/(m\.me|www\.facebook\.com|facebook\.com|fb\.com|www\.messenger\.com|messenger\.com)\//i.test(v)) return v;
  const u = v.replace(/^@/, "").replace(/[^A-Za-z0-9.\-_]/g, "");
  return u ? "https://m.me/" + u : "";
}
async function contactCfg(env) {
  const phone = await getSetting(env, "shop_phone", "");
  const viber = await getSetting(env, "shop_viber", "");
  const messenger = await getSetting(env, "shop_messenger", "");
  const vNum = intlPhone(viber || phone);
  return {
    phone, viber, messenger,
    hours: await getSetting(env, "shop_hours", ""),
    open_time: await getSetting(env, "shop_open_time", ""),
    close_time: await getSetting(env, "shop_close_time", ""),
    tel: phone ? "tel:" + phone.replace(/[^\d+]/g, "") : "",
    viber_url: vNum ? "viber://chat?number=" + encodeURIComponent(vNum) : "",
    messenger_url: messengerUrl(messenger),
  };
}

async function handleAppSettingsGet(env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  const c = await env.DB.prepare(`SELECT COUNT(*) c FROM push_subs`).first();
  return json({
    ok: true,
    version: WORKER_VERSION,
    remind: await remindCfg(env),
    shop: { open: (await getSetting(env, "shop_open", "1")) === "1", message: await getSetting(env, "shop_message", "") },
    mode: await shopMode(env),
    contact: await contactCfg(env),
    loyal: await loyaltyCfg(env),
    pre_cap: clampInt(await getSetting(env, "pre_cap", "0"), 0, 99999, 0),
    content: await contentCfg(env, true),
    cron: { last: await getSetting({ DB: env.RAW || env.DB }, "last_cron", "") },
    push: { count: (c && c.c) || 0 },
    telegram: { configured: !!(env.BOT_TOKEN && env.CHAT_ID) },
  });
}
async function handleAppSettingsSet(request, env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  if (b.remind_on !== undefined) await setSetting(env, "remind_on", b.remind_on ? "1" : "0");
  if (b.remind_after !== undefined) await setSetting(env, "remind_after", clampInt(b.remind_after, 1, 60, 3));
  if (b.remind_every !== undefined) await setSetting(env, "remind_every", clampInt(b.remind_every, 1, 60, 5));
  if (b.remind_max !== undefined) await setSetting(env, "remind_max", clampInt(b.remind_max, 1, 50, 12));
  if (b.shop_open !== undefined) {
    await setSetting(env, "shop_open", b.shop_open ? "1" : "0");
    try { await (env.RAW || env.DB).prepare(`UPDATE shops SET is_open = ? WHERE id = ?`).bind(b.shop_open ? 1 : 0, env.SID || 1).run(); } catch (_) {}
  }
  if (b.delivery_on !== undefined) await setSetting(env, "delivery_on", b.delivery_on ? "1" : "0");
  if (b.shop_message !== undefined) await setSetting(env, "shop_message", String(b.shop_message).trim().slice(0, 200));
  if (b.shop_phone !== undefined) await setSetting(env, "shop_phone", cleanText(b.shop_phone, 30));
  if (b.shop_viber !== undefined) await setSetting(env, "shop_viber", cleanText(b.shop_viber, 30));
  if (b.shop_messenger !== undefined) await setSetting(env, "shop_messenger", cleanText(b.shop_messenger, 200));
  if (b.shop_hours !== undefined) await setSetting(env, "shop_hours", cleanText(b.shop_hours, 80));
  for (const k of ["shop_open_time", "shop_close_time"]) {
    if (b[k] !== undefined) await setSetting(env, k, /^\d{2}:\d{2}$/.test(String(b[k])) ? String(b[k]) : "");
  }
  if (b.loyal_on !== undefined) await setSetting(env, "loyal_on", b.loyal_on ? "1" : "0");
  if (b.loyal_every !== undefined) await setSetting(env, "loyal_every", clampInt(b.loyal_every, 2, 100, 5));
  if (b.loyal_percent !== undefined) await setSetting(env, "loyal_percent", clampInt(b.loyal_percent, 0, 100, 10));
  if (b.loyal_fixed !== undefined) await setSetting(env, "loyal_fixed", clampInt(b.loyal_fixed, 0, 99999999, 0));
  if (b.loyal_max !== undefined) await setSetting(env, "loyal_max", clampInt(b.loyal_max, 0, 99999999, 0));
  if (b.pre_cap !== undefined) await setSetting(env, "pre_cap", clampInt(b.pre_cap, 0, 99999, 0));
  if (b.loyal_min !== undefined) await setSetting(env, "loyal_min", clampInt(b.loyal_min, 0, 99999999, 0));
  if (b.loyal_reset) await setSetting(env, "loyal_since", new Date().toISOString().replace("T", " ").slice(0, 19));   // ယခုမှစ၍ ပြန်ရေတွက်
  if (b.loyal_reset === "clear") await setSetting(env, "loyal_since", "");
  await saveContent(env, b);
  return handleAppSettingsGet(env);
}
// ဝယ်သူ app က ဆိုင်ဖွင့်/ပိတ်၊ ဆက်သွယ်ရန်၊ ဖောက်သည်လျှော့ဈေး သိရန် (public)
async function handleShopStatus(env) {
  if (!env.DB) return json({ ok: true, open: true, message: "" });
  const hit = await cacheGet(env, "status");
  if (hit && typeof hit === "object") return json({ ...hit, fromCache: true });
  const out = await buildShopStatus(env);
  await cachePut(env, "status", out, 60);
  return json(kvOn(env) ? { ...out, fromCache: false } : out);
}
async function buildShopStatus(env) {
  const L = await loyaltyCfg(env);
  let sh = env.SHOP;
  if (!sh || !sh.name) sh = (await getShop(env, env.SID || 1)) || sh || SHOP1;
  return {
    ok: true,
    v: WORKER_VERSION,
    shop: { id: sh.id, slug: sh.slug, name: sh.name || "", category: sh.category || "", description: sh.description || "", logo: sh.logo || "", cover: sh.cover || "", address: sh.address || "", phone: sh.phone || "" },
    open: (await getSetting(env, "shop_open", "1")) === "1",
    ai: !!planOf(sh).ai,
    mode: await shopMode(env),
    message: await getSetting(env, "shop_message", ""),
    contact: await contactCfg(env),
    loyal: { on: L.on, every: L.every, percent: L.percent, fixed: L.fixed, min: L.min, text: loyalText(L) },
    turnstile: env.TURNSTILE_SECRET && env.TURNSTILE_SITEKEY ? env.TURNSTILE_SITEKEY : "",
    content: await contentCfg(env),
  };
}

// ---------------------------------------------------------------------------
// Promo ကုဒ်စစ်ရန် (ဝယ်သူ — public) : ခြင်းတောင်းထဲက ပစ္စည်းများဖြင့် server မှ ပြန်တွက်ပေးသည်
// ---------------------------------------------------------------------------
async function handlePromoCheck(request, env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  if (await rateTake(env, "pc:" + clientIp(request), 40, 600)) return json({ ok: false, error: "ကုဒ်စစ်ခြင်း အကြိမ်ရေ များလွန်းပါသည်၊ ခဏစောင့်ပါ" }, 429);
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  const lines = [];
  for (const it of Array.isArray(b.items) ? b.items.slice(0, 50) : []) {
    const id = parseInt(it?.id, 10), q = parseInt(it?.qty, 10);
    if (Number.isInteger(id) && id > 0 && Number.isInteger(q) && q > 0 && q <= 9999) lines.push({ id, q, norm: normSel(it?.sel) });
  }
  let subtotal = 0;
  if (lines.length) {
    const ids = [...new Set(lines.map((l) => l.id))];
    const rows = await env.DB.prepare(`SELECT id, name, price, sale_price, sale_until, options_json, tiers_json FROM products WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all();
    const pr = new Map((rows.results || []).map((r) => [r.id, r]));
    const tot = new Map(); for (const l of lines) tot.set(l.id, (tot.get(l.id) || 0) + l.q);
    for (const l of lines) { const r = pr.get(l.id); if (!r) continue; const rs = l.norm ? resolveSel(r, l.norm) : { extra: 0 }; subtotal += Math.max(0, tierUnit(r, tot.get(l.id), mmtDate()) + (rs.extra || 0)) * l.q; }
  }
  const phone = String(b.phone ?? "").trim().slice(0, 100);
  const pn = normPhone(phone);
  const L = await loyaltyCfg(env);
  let loyal = null;
  if (L.on && pn) {
    const done = await priorOrders(env, pn, L.since, L.min);
    loyal = { every: L.every, percent: L.percent, fixed: L.fixed, min: L.min, belowMin: subtotal < L.min, text: loyalText(L), toGo: (L.every - ((done + 1) % L.every)) % L.every };
  }
  const d = await computeDiscount(env, { code: b.code, phone, subtotal });
  if (d.error) return json({ ok: false, error: d.error, loyal });
  return json({ ok: true, subtotal, discount: d.discount, total: subtotal - d.discount, code: d.code, label: d.label, auto: d.auto, loyal });
}


// ---------------------------------------------------------------------------
// Rewards / My Promos (v16) — login/SMS မလို: ဖုန်းနံပါတ် + မိမိ၏ အော်ဒါ voucher နံပါတ်ဖြင့် အတည်ပြု
// ---------------------------------------------------------------------------
async function pfFeatures(env) {
  const g = async (k) => (await getSetting(env, k, "1")) !== "0";
  return { codes: await g("pf_codes"), orders: await g("pf_orders"), spend: await g("pf_spend"), vip: await g("pf_vip") };
}
function genRewardCode() {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const buf = new Uint8Array(7); crypto.getRandomValues(buf);
  return "RW-" + [...buf].map((x) => A[x % A.length]).join("");
}
function ymdPlus(days) { const d = new Date(Date.now() + 390 * 60000 + days * 86400000); return d.toISOString().slice(0, 10); }
function rewardLabel(r) { return r.kind === "amount" ? `${Number(r.value).toLocaleString("en-US")} Ks လျှော့` : `${r.value}% လျှော့`; }
function publicRule(r) { return { id: r.id, name: r.name, type: r.type, target: r.target, kind: r.kind, value: r.value, label: rewardLabel(r), min_total: r.min_total, valid_days: r.valid_days }; }

async function handleMyPromos(request, env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  const features = await pfFeatures(env);
  const rows = await env.DB.prepare(`SELECT * FROM reward_rules WHERE active = 1 ORDER BY type, target`).all();
  const rules = (rows.results || []).filter((r) => (r.type === "spend" ? features.spend : features.orders));
  const L = await loyaltyCfg(env);
  const pub = { features, rules: rules.map(publicRule), loyal: L.on ? { every: L.every, min: L.min, text: loyalText(L) } : null };
  if (request.method === "GET") return json({ ok: true, ...pub });
  if (request.method !== "POST") return json({ ok: false, error: "Method not allowed" }, 405);

  const ip = clientIp(request);
  if (await rateTake(env, "mp:" + ip, 40, 3600)) return json({ ok: false, error: "ခဏစောင့်ပြီးမှ ထပ်ကြိုးစားပါ" }, 429);
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  // Login ဝင်ထားသူ (ဖုန်း OTP အတည်ပြုပြီး) — voucher မလိုဘဲ ကိုယ့်ဖုန်းနံပါတ်ဖြင့် တန်းကြည့်ခွင့်
  const lu = await verifyUserToken(env, (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, ""));
  let pn;
  if (lu && /^g/.test(String(lu.phone))) return json({ ok: true, needPhone: true, ...pub, loyal: null, progress: [], vouchers: [], orders: 0, spent: 0 });
  if (lu) pn = normPhone("0" + String(lu.phone).slice(2));
  else {
    pn = normPhone(b.phone);
    const v = String(b.voucher || "").trim().toUpperCase().replace(/\s+/g, "").replace(/^#/, "");
    if (!pn || !v) return json({ ok: false, error: "ဖုန်းနံပါတ်နှင့် အော်ဒါ voucher နံပါတ် နှစ်ခုလုံး ဖြည့်ပါ" }, 400);
    if (await rateTake(env, "mpp:" + pn, 10, 3600)) return json({ ok: false, error: "ကြိုးစားမှု များလွန်းပါသည်၊ ခဏနေမှ ထပ်ကြိုးစားပါ" }, 429);
    const own = await env.DB.prepare(`SELECT phone FROM orders WHERE UPPER(voucher_code) IN (?, ?) ORDER BY id DESC LIMIT 5`).bind(v, "#" + v).all();
    const ok = (own.results || []).some((r) => normPhone(r.phone) === pn);
    if (!ok) return json({ ok: false, error: "ဖုန်းနံပါတ်နှင့် voucher နံပါတ် မကိုက်ပါ — သင့်အော်ဒါ ဘောက်ချာပေါ်က နံပါတ်ကို ထည့်ပါ" }, 403);
  }

  const st = await env.DB.prepare(`SELECT COUNT(*) c, COALESCE(SUM(total),0) s FROM orders WHERE COALESCE(status,'') != 'Cancelled' AND ${PHONE_NORM_SQL} = ?`).bind(pn).first();
  const cnt = (st && st.c) || 0, spent = (st && st.s) || 0;
  const sinceStats = {};
  const statsSince = async (since) => {
    if (!since) return { c: cnt, s: spent };
    if (sinceStats[since]) return sinceStats[since];
    const x = await env.DB.prepare(`SELECT COUNT(*) c, COALESCE(SUM(total),0) s FROM orders WHERE COALESCE(status,'') != 'Cancelled' AND created_at > ? AND ${PHONE_NORM_SQL} = ?`).bind(since, pn).first();
    return (sinceStats[since] = { c: (x && x.c) || 0, s: (x && x.s) || 0 });
  };
  const progress = [];
  for (const r of rules) {
    const ss = await statsSince(r.since);
    const cur = r.type === "spend" ? ss.s : ss.c;
    const earned = Math.min(10, Math.floor(cur / Math.max(1, r.target)));
    for (let cyc = 1; cyc <= earned; cyc++) {
      const ex = await env.DB.prepare(`SELECT id FROM reward_claims WHERE rule_id = ? AND phone = ? AND cycle = ?`).bind(r.id, pn, cyc).first();
      if (ex) continue;
      const code = genRewardCode();
      try {
        await env.DB.prepare(`INSERT INTO reward_claims (rule_id, phone, cycle, code) VALUES (?,?,?,?)`).bind(r.id, pn, cyc, code).run();
      } catch (_) { continue; }
      await env.DB.prepare(`INSERT INTO promos (code, kind, value, max_discount, min_total, phone, max_uses, per_phone, expires, active, note) VALUES (?,?,?,?,?,?,1,1,?,1,?)`)
        .bind(code, r.kind, r.value, r.max_discount, r.min_total, pn, r.valid_days > 0 ? ymdPlus(r.valid_days) : "", `RW:${r.type}:${r.id}:${cyc}`).run();
    }
    progress.push({ ...publicRule(r), current: cur, in_cycle: cur % r.target, left: r.target - (cur % r.target), earned });
  }
  const pv = await env.DB.prepare(`SELECT code, kind, value, max_discount, min_total, expires, note, active,
      (SELECT COUNT(*) FROM orders o WHERE o.promo_code = promos.code AND COALESCE(o.status,'') != 'Cancelled') AS used
      FROM promos WHERE phone = ? AND active = 1 ORDER BY created_at DESC LIMIT 40`).bind(pn).all();
  const today = mmtDate();
  const allRules = (await env.DB.prepare(`SELECT id, active FROM reward_rules`).all()).results || [];
  const ruleOf = (note) => allRules.find((x) => x.id === Number(String(note).split(":")[2]));
  const vouchers = (pv.results || []).filter((p) => !String(p.note || "").startsWith("RW:") || ruleOf(p.note)).map((p) => {
    const note = String(p.note || "");
    const ru = note.startsWith("RW:") ? ruleOf(note) : null;
    const feat = note.startsWith("RW:") ? (note.split(":")[1] === "spend" ? features.spend : features.orders) && ru && ru.active : features.vip;
    const state = p.used >= 1 ? "used" : (p.expires && p.expires < today) ? "expired" : !feat ? "paused" : "ready";
    return { code: p.code, label: p.kind === "amount" ? `${Number(p.value).toLocaleString("en-US")} Ks လျှော့` : `${p.value}% လျှော့`, min_total: p.min_total, max_discount: p.max_discount, expires: p.expires, state, from: note.startsWith("RW:") ? "reward" : "gift", name: note.startsWith("RW:") ? "" : note };
  });
  let loyal = null;
  if (L.on) { const n = await priorOrders(env, pn, L.since, L.min); loyal = { every: L.every, min: L.min, text: loyalText(L), count: n, left: L.every - (n % L.every) }; }
  return json({ ok: true, ...pub, loyal, orders: cnt, spent, progress, vouchers });
}

async function handleRewardsList(env) {
  const rows = await env.DB.prepare(`SELECT r.*, (SELECT COUNT(*) FROM reward_claims c WHERE c.rule_id = r.id) AS claims,
      (SELECT COUNT(*) FROM reward_claims c JOIN orders o ON o.promo_code = c.code AND COALESCE(o.status,'') != 'Cancelled' WHERE c.rule_id = r.id) AS used
      FROM reward_rules r ORDER BY r.id DESC`).all();
  return json({ ok: true, rules: rows.results || [], features: await pfFeatures(env) });
}
async function handleRewardSave(request, env, id) {
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  const int = (x, lo, hi, d) => { const n = Math.round(Number(x)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  if (id) {
    const cur = await env.DB.prepare(`SELECT * FROM reward_rules WHERE id = ?`).bind(id).first();
    if (!cur) return json({ ok: false, error: "မတွေ့ပါ" }, 404);
    const f = [], v = [];
    const set = (k, val) => { f.push(k + " = ?"); v.push(val); };
    if (b.active !== undefined) set("active", b.active ? 1 : 0);
    if (b.name !== undefined) set("name", cleanText(b.name, 60) || cur.name);
    if (b.target !== undefined) { const t = int(b.target, 1, 100000000, 0); if (!t) return json({ ok: false, error: "ပန်းတိုင် မှန်အောင်ဖြည့်ပါ" }, 400); set("target", t); }
    if (b.kind !== undefined) set("kind", b.kind === "percent" ? "percent" : "amount");
    if (b.value !== undefined) { const val = int(b.value, 1, 99999999, 0); const kd = b.kind !== undefined ? (b.kind === "percent" ? "percent" : "amount") : cur.kind; if (!val || (kd === "percent" && val > 100)) return json({ ok: false, error: "ဆုတန်ဖိုး မှန်အောင်ဖြည့်ပါ" }, 400); set("value", val); }
    if (b.max_discount !== undefined) set("max_discount", int(b.max_discount, 0, 99999999, 0));
    if (b.min_total !== undefined) set("min_total", int(b.min_total, 0, 99999999, 0));
    if (b.valid_days !== undefined) set("valid_days", int(b.valid_days, 0, 365, 30));
    if (b.reset_since) { f.push("since = datetime('now')"); }
    if (b.count_past) { set("since", ""); }
    if (!f.length) return json({ ok: false, error: "Nothing to update" }, 400);
    v.push(id);
    await env.DB.prepare(`UPDATE reward_rules SET ${f.join(", ")} WHERE id = ?`).bind(...v).run();
    // မသုံးရသေးသော voucher များကိုပါ ဆုတန်ဖိုးအသစ်နှင့် ညှိ
    if (["kind", "value", "max_discount", "min_total"].some((k) => b[k] !== undefined)) {
      const n = await env.DB.prepare(`SELECT * FROM reward_rules WHERE id = ?`).bind(id).first();
      await env.DB.prepare(`UPDATE promos SET kind = ?, value = ?, max_discount = ?, min_total = ? WHERE note LIKE ? AND code NOT IN (SELECT promo_code FROM orders WHERE promo_code != '')`)
        .bind(n.kind, n.value, n.max_discount, n.min_total, `RW:%:${id}:%`).run();
    }
    return json({ ok: true });
  }
  const type = b.type === "spend" ? "spend" : "orders";
  const kind = b.kind === "percent" ? "percent" : "amount";
  const target = int(b.target, 1, 100000000, 0), value = int(b.value, 1, 99999999, 0);
  if (!target || !value || (kind === "percent" && value > 100)) return json({ ok: false, error: "ပန်းတိုင်နှင့် ဆုတန်ဖိုး မှန်အောင် ဖြည့်ပါ" }, 400);
  const name = cleanText(b.name, 60) || (type === "spend" ? `${target.toLocaleString("en-US")} Ks ပြည့်ဆု` : `Order ${target} ကြိမ်ပြည့်ဆု`);
  // မူလ: ယခုမှစ၍ ရေတွက် (အရင်အော်ဒါများ မပါ) — count_past ဖြစ်မှ အရင်အော်ဒါပါ ရေတွက်
  const sinceSql = b.count_past ? "''" : "datetime('now')";
  const r = await env.DB.prepare(`INSERT INTO reward_rules (name, type, target, kind, value, max_discount, min_total, valid_days, active, since) VALUES (?,?,?,?,?,?,?,?,1,${sinceSql})`)
    .bind(name, type, target, kind, value, int(b.max_discount, 0, 99999999, 0), int(b.min_total, 0, 99999999, 0), int(b.valid_days, 0, 365, 30)).run();
  return json({ ok: true, id: r.meta && r.meta.last_row_id });
}
async function handleRewardDelete(env, id) {
  // မသုံးရသေးသော voucher များ + claim များကို အကုန်ဖျက် (သုံးပြီးသား အော်ဒါများ မပျက်)
  await env.DB.prepare(`DELETE FROM promos WHERE note LIKE ? AND code NOT IN (SELECT promo_code FROM orders WHERE promo_code != '')`).bind(`RW:%:${id}:%`).run();
  await env.DB.prepare(`DELETE FROM reward_claims WHERE rule_id = ?`).bind(id).run();
  await env.DB.prepare(`DELETE FROM reward_rules WHERE id = ?`).bind(id).run();
  return json({ ok: true });
}
async function handlePromoFeatures(request, env) {
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  for (const k of ["codes", "orders", "spend", "vip"]) if (b[k] !== undefined) await setSetting(env, "pf_" + k, b[k] ? "1" : "0");
  return json({ ok: true, features: await pfFeatures(env) });
}

// ---------------------------------------------------------------------------
// Admin: Promo ကုဒ်များ စီမံခြင်း
// ---------------------------------------------------------------------------
function genPromoCode() {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const buf = new Uint8Array(6);
  crypto.getRandomValues(buf);
  return "YNS-" + [...buf].map((x) => A[x % A.length]).join("");
}
async function handlePromoList(env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  const rows = await env.DB
    .prepare(
      `SELECT p.*, (SELECT COUNT(*) FROM orders o WHERE o.promo_code = p.code AND COALESCE(o.status,'') != 'Cancelled') AS used,
       (SELECT COALESCE(SUM(o.discount),0) FROM orders o WHERE o.promo_code = p.code AND COALESCE(o.status,'') != 'Cancelled') AS disc_sum,
       (SELECT COALESCE(SUM(o.total),0) FROM orders o WHERE o.promo_code = p.code AND COALESCE(o.status,'') != 'Cancelled') AS rev_sum
       FROM promos p ORDER BY p.created_at DESC, p.code`
    )
    .all();
  return json({ ok: true, today: mmtDate(), promos: rows.results || [] });
}
async function handlePromoCreate(request, env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  const kind = b.kind === "amount" ? "amount" : "percent";
  const value = Math.round(Number(b.value));
  if (!Number.isFinite(value) || value < 1 || (kind === "percent" && value > 100) || value > 99999999) {
    return json({ ok: false, error: kind === "percent" ? "လျှော့ရာခိုင်နှုန်း ၁ မှ ၁၀၀ ကြား ထည့်ပါ" : "လျှော့ငွေပမာဏ ထည့်ပါ" }, 400);
  }
  const int = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const expires = /^\d{4}-\d{2}-\d{2}$/.test(String(b.expires || "")) ? String(b.expires) : "";
  const row = {
    kind, value,
    max_discount: int(b.max_discount, 0, 99999999, 0),
    min_total: int(b.min_total, 0, 99999999, 0),
    phone: normPhone(b.phone).slice(0, 40),
    max_uses: int(b.max_uses, 0, 1000000, 0),
    per_phone: int(b.per_phone, 0, 1000, 1),
    expires,
    note: cleanText(b.note, 80),
  };
  let code = String(b.code || "").trim().toUpperCase();
  const custom = !!code;
  if (custom && !/^[A-Z0-9_-]{3,20}$/.test(code)) return json({ ok: false, error: "ကုဒ်သည် English စာလုံး/ဂဏန်း ၃ မှ ၂၀ လုံးသာ ဖြစ်ရမည်" }, 400);
  for (let tries = 0; tries < 6; tries++) {
    if (!custom) code = genPromoCode();
    try {
      await env.DB
        .prepare(`INSERT INTO promos (code, kind, value, max_discount, min_total, phone, max_uses, per_phone, expires, active, note) VALUES (?,?,?,?,?,?,?,?,?,1,?)`)
        .bind(code, row.kind, row.value, row.max_discount, row.min_total, row.phone, row.max_uses, row.per_phone, row.expires, row.note)
        .run();
      return json({ ok: true, code });
    } catch (e) {
      if (custom) return json({ ok: false, error: "ဤကုဒ်နာမည် ရှိပြီးသားပါ" }, 400);
    }
  }
  return json({ ok: false, error: "ကုဒ်ထုတ်၍ မရပါ၊ ပြန်ကြိုးစားပါ" }, 500);
}
async function handlePromoUpdate(request, env, code) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  const f = [], v = [];
  const int = (x, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(x)) || 0));
  if (b.active !== undefined) { f.push("active = ?"); v.push(b.active ? 1 : 0); }
  if (b.note !== undefined) { f.push("note = ?"); v.push(cleanText(b.note, 80)); }
  if (b.expires !== undefined) { f.push("expires = ?"); v.push(/^\d{4}-\d{2}-\d{2}$/.test(String(b.expires)) ? String(b.expires) : ""); }
  if (b.max_uses !== undefined) { f.push("max_uses = ?"); v.push(int(b.max_uses, 0, 1000000)); }
  if (b.per_phone !== undefined) { f.push("per_phone = ?"); v.push(int(b.per_phone, 0, 1000)); }
  if (b.min_total !== undefined) { f.push("min_total = ?"); v.push(int(b.min_total, 0, 99999999)); }
  if (b.max_discount !== undefined) { f.push("max_discount = ?"); v.push(int(b.max_discount, 0, 99999999)); }
  if (b.kind !== undefined) { f.push("kind = ?"); v.push(b.kind === "amount" ? "amount" : "percent"); }
  if (b.value !== undefined) { const nv = int(b.value, 1, 99999999); const kd = b.kind === "amount" ? "amount" : (b.kind === "percent" ? "percent" : null); if (kd === "percent" && nv > 100) return json({ ok: false, error: "ရာခိုင်နှုန်း ၁ မှ ၁၀၀ ကြား" }, 400); f.push("value = ?"); v.push(nv); }
  if (!f.length) return json({ ok: false, error: "Nothing to update" }, 400);
  v.push(String(code).toUpperCase());
  await env.DB.prepare(`UPDATE promos SET ${f.join(", ")} WHERE code = ?`).bind(...v).run();
  return json({ ok: true });
}
async function handlePromoDelete(env, code) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  await env.DB.prepare(`DELETE FROM promos WHERE code = ?`).bind(String(code).toUpperCase()).run();
  return json({ ok: true });
}


// ---------------------------------------------------------------------------
// ဆိုင်ရှေ့ ရောင်းချမှု (POS) — admin က ချက်ချင်း အော်ဒါဖန်တီး + ဘောက်ချာထုတ်ရန်
// body: { items:[{id,qty}], custom:[{name,amount,qty}], name, phone, note, paid, pickup_time, status }
// ---------------------------------------------------------------------------
async function handlePosOrder(request, env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  let b;
  try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }

  const qtyById = new Map();
  for (const it of Array.isArray(b.items) ? b.items : []) {
    const id = parseInt(it?.id, 10), qty = parseInt(it?.qty, 10);
    if (!(id > 0) || !(qty > 0) || qty > 9999) return json({ ok: false, error: "ပစ္စည်းအချက်အလက် မှားနေပါသည်" }, 400);
    qtyById.set(id, Math.min(9999, (qtyById.get(id) || 0) + qty));
  }
  const custom = [];
  for (const c of Array.isArray(b.custom) ? b.custom.slice(0, 30) : []) {
    const amount = parseInt(c?.amount, 10), qty = parseInt(c?.qty, 10) || 1;
    if (!(amount > 0) || amount > 99999999 || qty < 1 || qty > 99) return json({ ok: false, error: "ငွေပမာဏ မှားနေပါသည်" }, 400);
    custom.push({ id: 0, name: cleanText(c?.name, 60) || "အခြား", price: amount, qty, total: amount * qty, custom: true });
  }
  if (!qtyById.size && !custom.length) return json({ ok: false, error: "ပစ္စည်း မရှိပါ" }, 400);

  const items = [];
  let total = 0;
  const byId = new Map();
  if (qtyById.size) {
    const ids = [...qtyById.keys()];
    const found = await env.DB.prepare(`SELECT id, name, price, available, stock, daily_stock, hidden, sale_price, sale_until, max_per_order, avail_from, avail_to, tiers_json FROM products WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all();
    for (const r of found.results || []) byId.set(r.id, r);
    for (const [id, qty] of qtyById) {
      const p = byId.get(id);
      if (!p) return json({ ok: false, error: "ပစ္စည်းတစ်ခု မရှိတော့ပါ၊ Refresh လုပ်ပါ" }, 400);
      if (p.daily_stock > 0 && p.stock < qty) return json({ ok: false, error: `${p.name} ကျန်သည်မှာ ${Math.max(0, p.stock)} ခုသာ ရှိပါတော့သည်` }, 400);
      const price = tierUnit(p, qty, mmtDate());
      items.push({ id, name: p.name, price, qty, total: price * qty });
      total += price * qty;
    }
  }
  for (const c of custom) { items.push(c); total += c.total; }

  const reserved = [];
  for (const [id, qty] of qtyById) {
    const p = byId.get(id);
    if (!(p.daily_stock > 0)) continue;
    const r = await env.DB.prepare(`UPDATE products SET stock = stock - ?, available = CASE WHEN stock - ? <= 0 THEN 0 ELSE available END WHERE id = ? AND stock >= ?`).bind(qty, qty, id, qty).run();
    if (!(r.meta && r.meta.changes > 0)) { await releaseStock(env, reserved); return json({ ok: false, error: `${p.name} ကုန်သွားပါပြီ` }, 400); }
    reserved.push({ id, qty });
  }

  const name = cleanText(b.name, 100) || "ဆိုင်တွင်ဝယ်သူ";
  const phone = cleanText(b.phone, 100) || "ဆိုင်တွင်";
  const note = String(b.note ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ").trim().slice(0, 300);
  const time = /^\d{2}:\d{2}$/.test(String(b.pickup_time || "")) ? String(b.pickup_time) : "";
  const status = ["New", "Processing", "Ready", "Completed"].includes(b.status) ? b.status : "Processing";
  const pay = b.paid ? "Paid" : "Pending";
  let orderId;
  try {
    const r = await env.DB.prepare(
      `INSERT INTO orders (voucher_code, customer_name, phone, items_json, total, status, payment_status, pickup_date, pickup_time, packs_json, discount, promo_code, customer_note)
       VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, '', ?)`
    ).bind(name, phone, JSON.stringify(items), total, status, pay, "ဆိုင်တွင်", time, note).run();
    orderId = r.meta.last_row_id;
  } catch (e) {
    await releaseStock(env, reserved);
    return json({ ok: false, error: "အော်ဒါ သိမ်းမရပါ" }, 500);
  }
  const vCode = `#${vPrefix(env)}-${String(orderId).padStart(4, "0")}`;
  try { await env.DB.prepare(`UPDATE orders SET voucher_code = ? WHERE id = ?`).bind(vCode, orderId).run(); } catch (_) {}
  const row = await env.DB.prepare(`SELECT * FROM orders WHERE id = ?`).bind(orderId).first();
  return json({ ok: true, order: row });
}

// ဆိုင်မှာ တိုက်ရိုက်ရောင်းခြင်း (Admin POS) — website မသုံးဘဲ ဘောက်ချာ/နံပါတ်ချက်ချင်းထုတ်
async function handleWalkin(request, env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  const qtyById = new Map();
  for (const it of Array.isArray(b.items) ? b.items : []) {
    const id = parseInt(it?.id, 10), q = parseInt(it?.qty, 10);
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(q) || q <= 0 || q > 9999) return json({ ok: false, error: "ပစ္စည်းအချက်အလက် မှားနေပါသည်" }, 400);
    qtyById.set(id, Math.min(9999, (qtyById.get(id) || 0) + q));
  }
  if (!qtyById.size || qtyById.size > 50) return json({ ok: false, error: "ပစ္စည်း မရွေးရသေးပါ" }, 400);
  const ids = [...qtyById.keys()];
  const found = await env.DB.prepare(`SELECT id, name, price, available, stock, daily_stock, hidden, sale_price, sale_until, max_per_order, avail_from, avail_to, tiers_json FROM products WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all();
  const byId = new Map((found.results || []).map((r) => [r.id, r]));
  const items = []; let total = 0;
  for (const [id, qty] of qtyById) {
    const p = byId.get(id);
    if (!p) return json({ ok: false, error: "ပစ္စည်းတစ်ခု မရှိတော့ပါ" }, 400);
    if (p.daily_stock > 0 && p.stock < qty) return json({ ok: false, error: `${p.name} ကျန်သည်မှာ ${Math.max(0, p.stock)} ခုသာ ရှိပါသည်` }, 400);
    const price = tierUnit(p, qty, mmtDate());
    items.push({ id, name: p.name, price, qty, total: price * qty }); total += price * qty;
  }
  const reserved = [];
  for (const [id, qty] of qtyById) {
    const p = byId.get(id); if (!(p.daily_stock > 0)) continue;
    const r = await env.DB.prepare(`UPDATE products SET stock = stock - ?, available = CASE WHEN stock - ? <= 0 THEN 0 ELSE available END WHERE id = ? AND stock >= ?`).bind(qty, qty, id, qty).run();
    if (!(r.meta && r.meta.changes > 0)) { await releaseStock(env, reserved); return json({ ok: false, error: `${p.name} ကုန်သွားပါပြီ` }, 400); }
    reserved.push({ id, qty });
  }
  const subtotal = total;
  let disc = Math.round(Number(b.discount)); if (!Number.isFinite(disc) || disc < 0) disc = 0; disc = Math.min(disc, subtotal); total = subtotal - disc;
  const otype = b.order_type === "takeaway" ? "takeaway" : "dinein";
  const noteTxt = cleanText(b.note, 200);
  const noteDb = (otype === "takeaway" ? "[ပါဆယ်] " : "[ဆိုင်မှာစား] ") + noteTxt;
  const name = cleanText(b.name, 60) || "ဆိုင်မှာဝယ်";
  const day = "ဆိုင်မှာ " + mmtDate();
  const mm = mmtNow(), hhmm = mm.toISOString().slice(11, 16);
  const paid = b.paid === false ? "Pending" : "Paid";
  let orderId, queue;
  try {
    const c = await env.DB.prepare(`SELECT COUNT(*) c FROM orders WHERE pickup_date = ?`).bind(day).first();
    queue = ((c && c.c) || 0) + 1;
    const r = await env.DB.prepare(
      `INSERT INTO orders (voucher_code, customer_name, phone, items_json, total, status, payment_status, pickup_date, pickup_time, packs_json, discount, promo_code, customer_note)
       VALUES (NULL, ?, '', ?, ?, 'Processing', ?, ?, ?, '', ?, '', ?)`
    ).bind(name, JSON.stringify(items), total, paid, day, hhmm, disc, noteDb).run();
    orderId = r.meta.last_row_id;
  } catch (e) {
    await releaseStock(env, reserved);
    return json({ ok: false, error: "သိမ်းမရပါ၊ ပြန်ကြိုးစားပါ" }, 500);
  }
  const vCode = `#${vPrefix(env)}-${String(orderId).padStart(4, "0")}`;
  try { await env.DB.prepare(`UPDATE orders SET voucher_code = ? WHERE id = ?`).bind(vCode, orderId).run(); } catch (_) {}
  return json({ ok: true, order_id: orderId, vCode, queue, total, subtotal, discount: disc, order_type: otype, items, payment_status: paid, name, time: hhmm, date: mmtDate(), note: noteTxt });
}

// Menu option အုပ်စုများ ရှင်းလင်း/စစ်ဆေး — [{name, required, multi, choices:[{name, price}]}]
function cleanOptions(raw) {
  let a = raw;
  if (typeof a === "string") { try { a = JSON.parse(a || "[]"); } catch (_) { a = []; } }
  if (!Array.isArray(a)) return [];
  const out = [];
  for (const g of a.slice(0, 8)) {
    const name = String(g?.name ?? "").trim().slice(0, 40);
    if (!name) continue;
    const choices = [];
    for (const c of (Array.isArray(g?.choices) ? g.choices : []).slice(0, 20)) {
      const cn = String(c?.name ?? "").trim().slice(0, 40);
      if (!cn) continue;
      const pr = Math.round(Number(c?.price));
      const ch = { name: cn, price: Number.isFinite(pr) && pr >= 0 ? Math.min(pr, 9999999) : 0 };
      if (/^#[0-9a-f]{6}$/i.test(String(c?.hex || ""))) ch.hex = String(c.hex).toLowerCase();   // အရောင် swatch
      const im = cleanImgUrl(c?.img); if (im) ch.img = im;                                       // ဤရွေးချယ်စရာ ရွေးလျှင် ပြမည့်ပုံ
      choices.push(ch);
    }
    if (!choices.length) continue;
    const kind = ["color", "image"].includes(g?.kind) ? g.kind : "text";
    out.push({ name, required: !!g.required, multi: !!g.multi, ...(g.abs ? { abs: true } : {}), ...(kind !== "text" ? { kind } : {}), choices });
  }
  return out;
}
function cleanImgUrl(u) { u = String(u ?? "").trim().slice(0, 500); return /^(https?:\/\/|\/)/i.test(u) ? u : ""; }
// ပစ္စည်းပုံများ (အများဆုံး ၈ ပုံ၊ ပထမပုံ = ပင်မပုံ)
function cleanImages(raw) {
  let a = raw; if (typeof a === "string") { try { a = JSON.parse(a || "[]"); } catch (_) { a = []; } }
  if (!Array.isArray(a)) return [];
  const out = []; for (const u of a) { const c = cleanImgUrl(u); if (c && !out.includes(c)) out.push(c); if (out.length >= 8) break; }
  return out;
}
// Specification စာရင်း — [{k:"Brand", v:"Samsung"}] (အများဆုံး ၂၀ ကြောင်း)
function cleanSpecs(raw) {
  let a = raw; if (typeof a === "string") { try { a = JSON.parse(a || "[]"); } catch (_) { a = []; } }
  if (!Array.isArray(a)) return [];
  const out = []; for (const r of a) { const k = String(r?.k ?? "").trim().slice(0, 40), v = String(r?.v ?? "").trim().slice(0, 120); if (k && v) out.push({ k, v }); if (out.length >= 20) break; }
  return out;
}
const cleanPtype = (t) => (["food", "general", "electronics"].includes(t) ? t : "food");

// Option ရွေးချယ်မှု — "0:1;1:0,2" (group index : choice index) ပုံစံ ပြုပြင်/စစ်ဆေး + ဈေးတွက်
function normSel(sel) {
  if (!sel || typeof sel !== "object") return "";
  const parts = [];
  for (const g of Object.keys(sel).map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x < 8).sort((a, b) => a - b)) {
    const arr = [...new Set((Array.isArray(sel[g]) ? sel[g] : []).map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x < 20))].sort((a, b) => a - b);
    if (arr.length) parts.push(g + ":" + arr.join(","));
  }
  return parts.join(";");
}
function resolveSel(p, norm) {
  const groups = cleanOptions(p.options_json || "[]");
  const chosen = {};
  if (norm) for (const part of norm.split(";")) { const [g, c] = part.split(":"); chosen[+g] = c.split(",").map(Number); }
  for (const g of Object.keys(chosen)) if (!groups[g]) return { error: `${p.name} — option မှားနေပါသည်၊ Refresh လုပ်ပါ` };
  let extra = 0; const labels = [];
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi], sel = chosen[gi] || [];
    if (g.required && !sel.length) return { error: `${p.name} — “${g.name}” ရွေးပေးပါ` };
    if (!g.multi && sel.length > 1) return { error: `${p.name} — “${g.name}” တစ်ခုသာ ရွေးနိုင်ပါသည်` };
    for (const ci of sel) { const c = g.choices[ci]; if (!c) return { error: `${p.name} — option မှားနေပါသည်၊ Refresh လုပ်ပါ` }; extra += g.abs ? (c.price > 0 ? c.price - (Number(p.price) || 0) : 0) : c.price; labels.push(c.name); }
  }
  return { extra, label: labels.join(", ") };
}

// ---- Inventory v2 helpers ----
function mmtHM() { return new Date(Date.now() + 390 * 60000).toISOString().slice(11, 16); }
function effPrice(p, today) {
  const base = Number(p.price) || 0, sp = Number(p.sale_price) || 0;
  return sp > 0 && sp < base && (!p.sale_until || p.sale_until >= today) ? sp : base;   // Sale ဈေး (သက်တမ်းမကုန်သေး)
}
// လက်ကားဈေး (Wholesale tiers) — [{min:10, price:3500}] · ပစ္စည်းတစ်ခုချင်း စုစုပေါင်းအရေအတွက်ကို ကြည့်၍ ဈေးချိန်
function cleanTiers(raw) {
  let a = raw; if (typeof a === "string") { try { a = JSON.parse(a || "[]"); } catch (_) { a = []; } }
  if (!Array.isArray(a)) return [];
  const m = new Map();
  for (const r of a) { const min = Math.round(Number(r?.min)), price = Math.round(Number(r?.price)); if (Number.isFinite(min) && min >= 2 && min <= 9999 && Number.isFinite(price) && price > 0 && price <= 99999999) m.set(min, price); }
  return [...m].sort((x, y) => x[0] - y[0]).slice(0, 6).map(([min, price]) => ({ min, price }));
}
function tierUnit(p, qty, today) {
  let u = effPrice(p, today);
  for (const t of cleanTiers(p.tiers_json)) if (qty >= t.min && t.price < u) u = t.price;   // Sale ဈေးက ပိုနည်းလျှင် Sale ဈေးကိုသုံး
  return u;
}
function inWindow(p, hm) {
  const a = p.avail_from, b = p.avail_to;
  if (!/^\d\d:\d\d$/.test(a || "") || !/^\d\d:\d\d$/.test(b || "")) return true;
  return a <= b ? hm >= a && hm <= b : hm >= a || hm <= b;
}
const hmOk = (v) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || "")) ? String(v) : "");
async function logStock(env, id, name, delta, after, reason) {
  if (!delta) return;
  try { await env.DB.prepare(`INSERT INTO stock_log (product_id, name, delta, stock_after, reason) VALUES (?,?,?,?,?)`).bind(id, name, delta, after, reason || "admin").run(); } catch (_) {}
}

async function handleProductsList(env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  const rows = await env.DB.prepare(`SELECT * FROM products ORDER BY COALESCE(sort_order,0), id DESC`).all();
  return json({ ok: true, products: rows.results || [] });
}

async function handlePublicProducts(env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  // KV တွင် D1 အတန်းများကိုသာ သိမ်း (ဈေးလျှော့ရက်/ရောင်းချိန်ပြတင်းပေါက်ကို တောင်းတိုင်း အချိန်နဲ့ ပြန်တွက်)
  let list = await cacheGet(env, "menu"), fromCache = true;
  if (!Array.isArray(list)) {
    fromCache = false;
    const rows = await env.DB
      .prepare(`SELECT id, name, price, category, image, description, options_json, available, stock, daily_stock, sale_price, sale_until, badge, max_per_order, avail_from, avail_to, ptype, images_json, specs_json, tiers_json, moq
              FROM products WHERE COALESCE(hidden,0) = 0 ORDER BY COALESCE(sort_order,0), id DESC`)
      .all();
    list = rows.results || [];
    await cachePut(env, "menu", list, 300);
  }
  const today = mmtDate(), hm = mmtHM();
  const products = list.map((p) => {
    const price = effPrice(p, today), base = Number(p.price) || 0, on = price < base;
    return { id: p.id, name: p.name, price, category: p.category, image: p.image, description: p.description, options_json: p.options_json,
      ptype: p.ptype || "food", images: cleanImages(p.images_json), specs: cleanSpecs(p.specs_json), tiers: cleanTiers(p.tiers_json), moq: Number(p.moq) || 0,
      available: p.available && inWindow(p, hm) ? 1 : 0, stock: p.stock, daily_stock: p.daily_stock,
      orig_price: on ? base : 0, sale_until: on ? p.sale_until || "" : "", badge: p.badge || "", max_per_order: p.max_per_order || 0,
      window: p.avail_from && p.avail_to ? p.avail_from + "-" + p.avail_to : "" };
  });
  return json(kvOn(env) ? { ok: true, products, fromCache } : { ok: true, products });
}

async function handleProductCreate(request, env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  let b;
  try {
    b = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid JSON" }, 400);
  }
  const nm = String(b.name ?? "").trim().slice(0, 100);
  if (!nm) return json({ ok: false, error: "ပစ္စည်းအမည် ထည့်ပါ" }, 400);
  const int = (v, d = 0) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= 0 ? Math.min(n, 99999999) : d; };
  const daily = int(b.daily_stock);
  const imgs = cleanImages(b.images), specs = cleanSpecs(b.specs);
  const result = await env.DB
    .prepare(
      `INSERT INTO products (name, price, category, image, available, stock, low_stock_threshold, daily_stock, auto_restock, description, options_json,
         hidden, sale_price, sale_until, badge, cost, max_per_order, avail_from, avail_to, ptype, images_json, specs_json, tiers_json, moq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      nm,
      int(b.price),
      String(b.category ?? "").trim().slice(0, 50),
      imgs[0] || String(b.image ?? "").trim().slice(0, 500),
      b.available === false ? 0 : 1,
      b.stock !== undefined ? int(b.stock) : daily,
      int(b.low_stock_threshold, 10),
      daily,
      b.auto_restock === false ? 0 : 1,
      String(b.description ?? "").trim().slice(0, 500),
      (() => { const o = cleanOptions(b.options); return o.length ? JSON.stringify(o) : ""; })(),
      b.hidden ? 1 : 0, int(b.sale_price), /^\d{4}-\d{2}-\d{2}$/.test(String(b.sale_until || "")) ? String(b.sale_until) : "",
      cleanText(b.badge, 20), int(b.cost), int(b.max_per_order, 0), hmOk(b.avail_from), hmOk(b.avail_to),
      cleanPtype(b.ptype), imgs.length ? JSON.stringify(imgs) : "", specs.length ? JSON.stringify(specs) : "",
      (() => { const t = cleanTiers(b.tiers); return t.length ? JSON.stringify(t) : ""; })(), int(b.moq, 0)
    )
    .run();
  const newId = result.meta ? result.meta.last_row_id : null;
  if (daily > 0) await logStock(env, newId, nm, b.stock !== undefined ? int(b.stock) : daily, b.stock !== undefined ? int(b.stock) : daily, "ပစ္စည်းအသစ်");
  return json({ ok: true, id: newId });
}

async function handleProductUpdate(request, env, id) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  let b;
  try {
    b = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid JSON" }, 400);
  }
  const map = {
    name: b.name,
    price: b.price,
    category: b.category,
    image: b.image,
    available: b.available === undefined ? undefined : b.available ? 1 : 0,
    stock: b.stock,
    low_stock_threshold: b.low_stock_threshold,
    daily_stock: b.daily_stock,
    auto_restock: b.auto_restock === undefined ? undefined : b.auto_restock ? 1 : 0,
    description: b.description === undefined ? undefined : String(b.description ?? "").trim().slice(0, 500),
    options_json: b.options === undefined ? undefined : (() => { const o = cleanOptions(b.options); return o.length ? JSON.stringify(o) : ""; })(),
    hidden: b.hidden === undefined ? undefined : b.hidden ? 1 : 0,
    sale_price: b.sale_price, cost: b.cost, max_per_order: b.max_per_order, sort_order: b.sort_order,
    sale_until: b.sale_until === undefined ? undefined : (/^\d{4}-\d{2}-\d{2}$/.test(String(b.sale_until || "")) ? String(b.sale_until) : ""),
    badge: b.badge === undefined ? undefined : cleanText(b.badge, 20),
    avail_from: b.avail_from === undefined ? undefined : hmOk(b.avail_from),
    avail_to: b.avail_to === undefined ? undefined : hmOk(b.avail_to),
    ptype: b.ptype === undefined ? undefined : cleanPtype(b.ptype),
    images_json: b.images === undefined ? undefined : (() => { const o = cleanImages(b.images); return o.length ? JSON.stringify(o) : ""; })(),
    specs_json: b.specs === undefined ? undefined : (() => { const o = cleanSpecs(b.specs); return o.length ? JSON.stringify(o) : ""; })(),
    tiers_json: b.tiers === undefined ? undefined : (() => { const o = cleanTiers(b.tiers); return o.length ? JSON.stringify(o) : ""; })(),
    moq: b.moq,
  };
  if (b.images !== undefined) { const o = cleanImages(b.images); map.image = o[0] || (b.image === undefined ? "" : map.image); }   // ပင်မပုံ = ပထမပုံ
  for (const k of ["price", "stock", "low_stock_threshold", "daily_stock", "sale_price", "cost", "max_per_order", "moq", "sort_order"]) {
    if (map[k] !== undefined) {
      const n = Math.round(Number(map[k]));
      if (!Number.isFinite(n) || n < 0) return json({ ok: false, error: "ဂဏန်းမှန်ကန်စွာ ထည့်ပါ" }, 400);
      map[k] = Math.min(n, 99999999);
    }
  }
  if (map.name !== undefined) {
    map.name = String(map.name).trim().slice(0, 100);
    if (!map.name) return json({ ok: false, error: "ပစ္စည်းအမည် ထည့်ပါ" }, 400);
  }
  const fields = [];
  const binds = [];
  for (const [k, v] of Object.entries(map)) {
    if (v !== undefined) {
      fields.push(`${k} = ?`);
      binds.push(v);
    }
  }
  if (!fields.length) return json({ ok: false, error: "Nothing to update" }, 400);
  binds.push(id);
  let before = null;
  if (map.stock !== undefined) before = await env.DB.prepare(`SELECT name, stock FROM products WHERE id = ?`).bind(id).first();
  await env.DB.prepare(`UPDATE products SET ${fields.join(", ")} WHERE id = ?`).bind(...binds).run();
  if (before && Number(before.stock) !== map.stock) await logStock(env, Number(id), before.name, map.stock - Number(before.stock), map.stock, cleanText(b.reason, 30) || "ကိုယ်တိုင်ပြင်");
  return json({ ok: true });
}

async function handleProductStats(env) {
  const out = { today: {}, d7: {}, d30: {} };
  const ago = (n) => new Date(Date.now() + 390 * 60000 - n * 864e5).toISOString().slice(0, 10);
  try {
    for (const [k, n] of [["today", 0], ["d7", 6], ["d30", 29]]) {
      const rows = await env.DB.prepare(
        `SELECT json_extract(j.value,'$.id') AS pid, SUM(COALESCE(json_extract(j.value,'$.qty'),0)) AS q, SUM(COALESCE(json_extract(j.value,'$.total'),0)) AS r
         FROM orders o, json_each(CASE WHEN json_valid(o.items_json) THEN o.items_json ELSE '[]' END) j
         WHERE COALESCE(o.status,'') != 'Cancelled' AND date(o.created_at,'+390 minutes') >= ? GROUP BY pid`
      ).bind(ago(n)).all();
      for (const r of rows.results || []) if (r.pid != null) out[k][r.pid] = { q: Number(r.q) || 0, r: Number(r.r) || 0 };
    }
  } catch (_) {}
  return json({ ok: true, ...out });
}
async function handleStockLog(request, env) {
  const id = parseInt(new URL(request.url).searchParams.get("id"), 10);
  if (!(id > 0)) return json({ ok: true, log: [] });
  const r = await env.DB.prepare(`SELECT delta, stock_after, reason, created_at FROM stock_log WHERE product_id = ? ORDER BY id DESC LIMIT 30`).bind(id).all();
  return json({ ok: true, log: r.results || [] });
}
async function handleProductReorder(request, env) {
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  const ids = (Array.isArray(b.ids) ? b.ids : []).map((x) => parseInt(x, 10)).filter((x) => x > 0).slice(0, 500);
  if (!ids.length) return json({ ok: false, error: "ပစ္စည်း မရှိပါ" }, 400);
  await env.DB.batch(ids.map((id, i) => env.DB.prepare(`UPDATE products SET sort_order = ? WHERE id = ?`).bind(i + 1, id)));
  return json({ ok: true });
}
async function handleProductBulk(request, env) {
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map((x) => parseInt(x, 10)).filter((x) => x > 0))].slice(0, 200);
  if (!ids.length) return json({ ok: false, error: "ပစ္စည်း မရွေးရသေးပါ" }, 400);
  const v = b.value, act = String(b.action || "");
  let sql, bind;
  if (act === "available") sql = v ? `UPDATE products SET available = 1, stock = CASE WHEN daily_stock > 0 AND stock <= 0 THEN daily_stock ELSE stock END WHERE id = ?` : `UPDATE products SET available = 0 WHERE id = ?`;
  else if (act === "hidden") sql = `UPDATE products SET hidden = ${v ? 1 : 0} WHERE id = ?`;
  else if (act === "category") { const c = cleanText(v, 40); sql = `UPDATE products SET category = ? WHERE id = ?`; bind = [c]; }
  else if (act === "price_pct") { const n = Math.round(Number(v)); if (!Number.isFinite(n) || n < -90 || n > 500) return json({ ok: false, error: "ရာခိုင်နှုန်း မမှန်ပါ" }, 400); sql = `UPDATE products SET price = MAX(0, ROUND(price * (100 + ?) / 100.0)) WHERE id = ?`; bind = [n]; }
  else if (act === "price_add") { const n = Math.round(Number(v)); if (!Number.isFinite(n) || Math.abs(n) > 1000000) return json({ ok: false, error: "ငွေပမာဏ မမှန်ပါ" }, 400); sql = `UPDATE products SET price = MAX(0, price + ?) WHERE id = ?`; bind = [n]; }
  else if (act === "delete") sql = `DELETE FROM products WHERE id = ?`;
  else return json({ ok: false, error: "Unknown action" }, 400);
  await env.DB.batch(ids.map((id) => env.DB.prepare(sql).bind(...(bind || []), id)));
  return json({ ok: true, changed: ids.length });
}

async function handleProductDelete(env, id) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  await env.DB.prepare(`DELETE FROM products WHERE id = ?`).bind(id).run();
  return json({ ok: true });
}

async function handleCustomers(request, env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  const u = new URL(request.url);
  const ymd = (x) => (/^\d{4}-\d{2}-\d{2}$/.test(x || "") ? x : "");
  const from = ymd(u.searchParams.get("from")), to = ymd(u.searchParams.get("to"));
  const L = await loyaltyCfg(env);
  const ok = `COALESCE(status,'') != 'Cancelled'`;   // ပယ်ဖျက်ထားသော အော်ဒါ မပေါင်း
  const binds = [L.since || ""];
  let where = `phone IS NOT NULL AND TRIM(phone) != ''`;
  if (from) { where += ` AND date(created_at,'+390 minutes') >= ?`; binds.push(from); }
  if (to) { where += ` AND date(created_at,'+390 minutes') <= ?`; binds.push(to); }
  const rows = await env.DB.prepare(
    `SELECT MAX(TRIM(phone)) as phone, MAX(customer_name) as name,
       SUM(CASE WHEN ${ok} THEN 1 ELSE 0 END) as orders,
       COALESCE(SUM(CASE WHEN ${ok} THEN total ELSE 0 END),0) as spent,
       SUM(CASE WHEN ${ok} THEN 0 ELSE 1 END) as cancelled,
       MAX(CASE WHEN ${ok} THEN created_at END) as last_order,
       MIN(CASE WHEN ${ok} THEN created_at END) as first_order,
       SUM(CASE WHEN ${ok} AND created_at > ? THEN 1 ELSE 0 END) as loyal_orders
     FROM orders WHERE ${where}
     GROUP BY ${PHONE_NORM_SQL} HAVING orders > 0 OR cancelled > 0
     ORDER BY spent DESC, cancelled DESC LIMIT 1000`
  ).bind(...binds).all();
  const notes = {};
  try { ((await env.DB.prepare(`SELECT k, note FROM customer_notes WHERE note != ''`).all()).results || []).forEach((r) => { notes[r.k] = r.note; }); } catch (_) {}
  return json({ ok: true, customers: rows.results || [], notes, loyal: { on: L.on, every: L.every, text: L.on ? loyalText(L) : "" } });
}

async function handleCustomerNote(request, env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  const ks = [...new Set((Array.isArray(b.phones) ? b.phones : [b.phone]).map(normPhone).filter(Boolean))].slice(0, 20);
  if (!ks.length) return json({ ok: false, error: "ဖုန်းနံပါတ် မရှိပါ" }, 400);
  const note = String(b.note ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f<>]/g, " ").trim().slice(0, 500);
  await env.DB.prepare(`DELETE FROM customer_notes WHERE k IN (${ks.map(() => "?").join(",")})`).bind(...ks).run();
  if (note) await env.DB.prepare(`INSERT INTO customer_notes (k, note, updated_at) VALUES (?,?,datetime('now'))`).bind(ks[0], note).run();
  return json({ ok: true });
}

async function handleCustomerVouchers(request, env) {
  if (!env.DB) return json({ ok: false, error: "Database not configured" }, 500);
  const ks = String(new URL(request.url).searchParams.get("phones") || "").split(",").map(normPhone).filter(Boolean).slice(0, 20);
  if (!ks.length) return json({ ok: true, vouchers: [] });
  const rows = await env.DB.prepare(
    `SELECT code, kind, value, min_total, expires, active, note,
       (SELECT COUNT(*) FROM orders o WHERE o.promo_code = promos.code AND COALESCE(o.status,'') != 'Cancelled') AS used
     FROM promos WHERE phone IN (${ks.map(() => "?").join(",")}) ORDER BY created_at DESC LIMIT 20`
  ).bind(...ks).all();
  const today = mmtDate();
  const vouchers = (rows.results || []).map((p) => ({
    code: p.code, label: p.kind === "amount" ? `${Number(p.value).toLocaleString("en-US")} Ks` : `${p.value}%`,
    from: String(p.note || "").startsWith("RW:") ? "reward" : "gift", expires: p.expires || "",
    state: p.used > 0 ? "used" : p.expires && p.expires < today ? "expired" : p.active ? "live" : "off",
  }));
  return json({ ok: true, vouchers });
}


// ---------------------------------------------------------------------------
// Menu share link preview (Open Graph)
// ---------------------------------------------------------------------------
async function itemShareResponse(request, env, url) {
  const senv = await publicShopEnv(request, env, url);
  if (!senv) return null;
  await ensureSchema(senv);
  const id = Number(url.searchParams.get("item"));
  const p = await senv.DB.prepare(`SELECT id, name, price, description, image, images_json, sale_price, sale_until, hidden FROM products WHERE id = ?`).bind(id).first();
  if (!p || p.hidden) return null;
  const shopName = (senv.SHOP && senv.SHOP.name) || "";
  const price = effPrice(p, mmtDate());
  const abs = (u) => { u = String(u || "").trim(); if (!u) return ""; if (/^https?:\/\//i.test(u)) return u; return u.startsWith("/") ? url.origin + u : ""; };
  const attr = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const title = `${p.name} — ${price.toLocaleString("en-US")} Ks`;
  const desc = (String(p.description || "").trim() || `${shopName} တွင် အွန်လိုင်းမှ မှာယူနိုင်ပါသည်`).slice(0, 200);
  const shopRow = (await getShop(env, url.searchParams.get("shop") || 1)) || SHOP1;
  const img = abs(p.image) || abs(cleanImages(p.images_json)[0]) || abs(String(shopRow.logo || "").replace(IMG_HOST_RE, url.origin + "/api/img/"));
  const page = url.origin + "/?" + (url.searchParams.get("shop") ? "shop=" + encodeURIComponent(url.searchParams.get("shop")) + "&" : "") + "item=" + id;
  const meta = `<meta property="og:type" content="product"><meta property="og:site_name" content="${attr(shopName)}"><meta property="og:title" content="${attr(title)}"><meta property="og:description" content="${attr(desc)}"><meta property="og:url" content="${attr(page)}">` +
    (img ? `<meta property="og:image" content="${attr(img)}"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${attr(img)}">` : `<meta name="twitter:card" content="summary">`) +
    `<meta name="twitter:title" content="${attr(title)}"><meta name="twitter:description" content="${attr(desc)}">`;
  const base = await env.ASSETS.fetch(new Request(url.origin + "/", { method: "GET", headers: request.headers }));
  if (!base.ok || !/text\/html/i.test(base.headers.get("content-type") || "")) return null;
  const out = new HTMLRewriter()
    .on("title", { element(e) { e.setInnerContent(`${p.name} — ${shopName}`); } })
    .on('meta[property^="og:"], meta[name^="twitter:"]', { element(e) { e.remove(); } })
    .on("head", { element(e) { e.append(meta, { html: true }); } })
    .transform(base);
  const res = new Response(out.body, out);
  res.headers.set("Cache-Control", "public, max-age=120");
  return res;
}

// Home / shop page preview — ဆိုင်၏ ကိုယ်တိုင် upload လုပ်ထားသော logo ကို og:image + favicon + app icon အဖြစ် ထည့်ပေးသည်
async function homeShareResponse(request, env, url) {
  const ref = String(url.searchParams.get("shop") || "").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 30);
  const row = (!ref || ref === "main") ? ((await getShop(env, 1)) || SHOP1) : await getShop(env, ref);
  if (!row || row.status === "suspended") return null;
  const raw = String(row.logo || "").trim().replace(IMG_HOST_RE, url.origin + "/api/img/");
  const logo = /^https?:\/\//i.test(raw) ? raw : (raw.startsWith("/") ? url.origin + raw : "");
  if (!logo) return null;
  const attr = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const name = String(row.name || "").trim() || "မြင်သာ";
  const desc = (String(row.description || "").trim() || `${name} — အွန်လိုင်းမှ မှာယူရန်`).slice(0, 200);
  const page = url.origin + "/" + (ref && ref !== "main" ? "?shop=" + encodeURIComponent(ref) : "");
  const meta = `<meta property="og:type" content="website"><meta property="og:site_name" content="${attr(name)}"><meta property="og:title" content="${attr(name)}"><meta property="og:description" content="${attr(desc)}"><meta property="og:url" content="${attr(page)}"><meta property="og:image" content="${attr(logo)}"><meta name="twitter:card" content="summary"><meta name="twitter:title" content="${attr(name)}"><meta name="twitter:image" content="${attr(logo)}">`;
  const base = await env.ASSETS.fetch(new Request(url.origin + "/", { method: "GET", headers: request.headers }));
  if (!base.ok || !/text\/html/i.test(base.headers.get("content-type") || "")) return null;
  const out = new HTMLRewriter()
    .on("title", { element(e) { e.setInnerContent(name); } })
    .on('meta[property^="og:"], meta[name^="twitter:"]', { element(e) { e.remove(); } })
    .on("head", { element(e) { e.append(meta, { html: true }); } })
    .transform(base);
  const res = new Response(out.body, out);
  res.headers.set("Cache-Control", "public, max-age=120");
  return res;
}

// AI feature အားလုံးကို ai.js တွင် ရေးထားသည် (import ကို ဖိုင်ထိပ်တွင်ကြည့်ပါ)

// ---------------------------------------------------------------------------
// Passkey (လက်ဗွေ / Face ID) ဖြင့် Admin ဝင်ခြင်း — WebAuthn (ES256)
// Admin key ဖြင့် တစ်ကြိမ်ဝင်ပြီး ဖုန်းကို မှတ်ပုံတင် → နောက်ပိုင်း လက်ဗွေနဲ့ ဝင်၊ ရက် ၃၀ session ရ
// ---------------------------------------------------------------------------
let _pkReady = false;
async function pkSchema(env) {
  if (_pkReady) return;
  const raw = env.RAW || env.DB;
  await raw.prepare(`CREATE TABLE IF NOT EXISTS passkeys (cred_id TEXT PRIMARY KEY, pub TEXT NOT NULL, role TEXT NOT NULL, shop_id INTEGER NOT NULL DEFAULT 1, label TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now')), last_used TEXT)`).run();
  await raw.prepare(`CREATE TABLE IF NOT EXISTS pk_sessions (th TEXT PRIMARY KEY, cred_id TEXT NOT NULL, exp INTEGER NOT NULL)`).run();
  _pkReady = true;
}
async function pkHmac(env, msg) {
  const key = await crypto.subtle.importKey("raw", utf8("pk:" + (env.ADMIN_KEY || "x")), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
}
async function pkChallenge(env) {
  const body = new Uint8Array(24); crypto.getRandomValues(body.subarray(0, 16));
  new DataView(body.buffer).setUint32(16, Math.floor(Date.now() / 1000)); // 4 bytes ts (offset 16..19), rest zero
  const mac = (await pkHmac(env, body)).slice(0, 16);
  const out = new Uint8Array(40); out.set(body, 0); out.set(mac, 24);
  return B64U.enc(out);
}
async function pkChallengeOk(env, ch) {
  try {
    const b = B64U.dec(ch); if (b.length !== 40) return false;
    const body = b.slice(0, 24), mac = b.slice(24);
    const want = (await pkHmac(env, body)).slice(0, 16);
    let d = 0; for (let i = 0; i < 16; i++) d |= mac[i] ^ want[i];
    const ts = new DataView(body.buffer, body.byteOffset).getUint32(16);
    return d === 0 && Math.abs(Math.floor(Date.now() / 1000) - ts) < 300;
  } catch (_) { return false; }
}
async function pkCheckClient(env, url, clientB64, type) {
  let cd; try { cd = JSON.parse(new TextDecoder().decode(B64U.dec(clientB64))); } catch (_) { return null; }
  if (cd.type !== type || cd.origin !== url.origin || cd.crossOrigin === true) return null;
  if (!(await pkChallengeOk(env, cd.challenge))) return null;
  return cd;
}
async function pkAuthDataOk(url, authB64, needUV) {
  const a = B64U.dec(authB64); if (a.length < 37) return null;
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(url.hostname)));
  for (let i = 0; i < 32; i++) if (a[i] !== h[i]) return null;
  if (!(a[32] & 1)) return null;
  if (needUV && !(a[32] & 4)) return null;
  return a;
}
function derToRaw(der) {
  let i = 2; if (der[1] & 0x80) i += der[1] & 0x7f;
  const rd = () => { if (der[i++] !== 2) throw new Error("der"); let l = der[i++]; let v = der.slice(i, i + l); i += l; while (v.length > 32 && v[0] === 0) v = v.slice(1); const o = new Uint8Array(32); o.set(v, 32 - v.length); return o; };
  const r = rd(), s = rd(); const out = new Uint8Array(64); out.set(r, 0); out.set(s, 32); return out;
}
async function pkIdentity(request, env, key) {
  await pkSchema(env);
  const raw = env.RAW || env.DB;
  const th = await sha256hex(key.slice(3));
  const r = await raw.prepare(`SELECT p.role, p.shop_id FROM pk_sessions s JOIN passkeys p ON p.cred_id = s.cred_id WHERE s.th = ? AND s.exp > ?`).bind(th, Math.floor(Date.now() / 1000)).first();
  if (!r) return null;
  if (r.role === "owner") {
    const want = String(request.headers.get("X-Shop") || "").trim();
    if (want && want !== "1" && want !== "main") { const sh = await getShop(env, want); return sh ? { role: "owner", shop: sh } : { role: "owner", missing: true }; }
    return { role: "owner", shop: (await getShop(env, 1)) || SHOP1 };
  }
  const shop = await raw.prepare(`SELECT * FROM shops WHERE id = ?`).bind(r.shop_id).first();
  return shop ? { role: "vendor", shop } : null;
}
async function handlePasskeyAdmin(request, env, url, path, ident) {
  await pkSchema(env);
  const raw = env.RAW || env.DB;
  const shopId = ident.role === "owner" ? 1 : Number(ident.shop.id);
  if (path === "/api/admin/passkey/options") {
    const ch = await pkChallenge(env);
    return json({ ok: true, challenge: ch, rpId: url.hostname, userId: B64U.enc(utf8((ident.role === "owner" ? "owner" : "shop" + shopId))), label: ident.role === "owner" ? "ပိုင်ရှင်" : (ident.shop.name || "ဆိုင်") });
  }
  if (path === "/api/admin/passkey/list") {
    const rows = (await raw.prepare(`SELECT cred_id, label, created_at, last_used FROM passkeys WHERE role = ? AND shop_id = ? ORDER BY created_at`).bind(ident.role, shopId).all()).results || [];
    return json({ ok: true, items: rows.map((r) => ({ id: r.cred_id, label: r.label, created_at: r.created_at, last_used: r.last_used })) });
  }
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  if (path === "/api/admin/passkey/register") {
    const id = String(b.id || ""); if (!id || id.length > 400) return json({ ok: false, error: "id မမှန်ပါ" }, 400);
    if (!(await pkCheckClient(env, url, String(b.clientDataJSON || ""), "webauthn.create"))) return json({ ok: false, error: "စစ်ဆေးမှု မအောင်မြင်ပါ (challenge/origin)" }, 400);
    if (!(await pkAuthDataOk(url, String(b.authenticatorData || ""), true))) return json({ ok: false, error: "ဤဖုန်းက လက်ဗွေ/Face ID မတောင်းပါ" }, 400);
    try { await crypto.subtle.importKey("spki", B64U.dec(String(b.publicKey || "")), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]); }
    catch (_) { return json({ ok: false, error: "public key မမှန်ပါ" }, 400); }
    const n = await raw.prepare(`SELECT COUNT(*) c FROM passkeys WHERE role = ? AND shop_id = ?`).bind(ident.role, shopId).first();
    if ((n && n.c) >= 8) return json({ ok: false, error: "စက် ၈ လုံးထက် မရပါ — အရင်စက်ဖျက်ပါ" }, 400);
    await raw.prepare(`INSERT INTO passkeys (cred_id, pub, role, shop_id, label) VALUES (?, ?, ?, ?, ?) ON CONFLICT(cred_id) DO UPDATE SET pub = excluded.pub, label = excluded.label`)
      .bind(id, String(b.publicKey), ident.role, shopId, cleanText(b.label, 60) || "စက်").run();
    return json({ ok: true });
  }
  if (path === "/api/admin/passkey/delete") {
    const id = String(b.id || "");
    await raw.prepare(`DELETE FROM pk_sessions WHERE cred_id = ? AND cred_id IN (SELECT cred_id FROM passkeys WHERE role = ? AND shop_id = ?)`).bind(id, ident.role, shopId).run();
    await raw.prepare(`DELETE FROM passkeys WHERE cred_id = ? AND role = ? AND shop_id = ?`).bind(id, ident.role, shopId).run();
    return json({ ok: true });
  }
  return json({ ok: false, error: "Not found" }, 404);
}
async function handlePasskeyPublic(request, env, url, path) {
  await pkSchema(env);
  const raw = env.RAW || env.DB;
  if (await rateTake(env, "pk:" + clientIp(request), 20, 600)) return json({ ok: false, error: "ခဏစောင့်ပါ" }, 429);
  if (path === "/api/passkey/login-options") return json({ ok: true, challenge: await pkChallenge(env), rpId: url.hostname });
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  const fail = () => json({ ok: false, error: "လက်ဗွေ စစ်ဆေးမှု မအောင်မြင်ပါ" }, 401);
  const row = await raw.prepare(`SELECT * FROM passkeys WHERE cred_id = ?`).bind(String(b.id || "").slice(0, 400)).first();
  if (!row) return fail();
  if (!(await pkCheckClient(env, url, String(b.clientDataJSON || ""), "webauthn.get"))) return fail();
  const ad = await pkAuthDataOk(url, String(b.authenticatorData || ""), true); if (!ad) return fail();
  try {
    const pub = await crypto.subtle.importKey("spki", B64U.dec(row.pub), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const ch = new Uint8Array(await crypto.subtle.digest("SHA-256", B64U.dec(String(b.clientDataJSON))));
    const msg = new Uint8Array(ad.length + 32); msg.set(ad, 0); msg.set(ch, ad.length);
    const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, derToRaw(B64U.dec(String(b.signature || ""))), msg);
    if (!ok) return fail();
  } catch (_) { return fail(); }
  const tok = B64U.enc(crypto.getRandomValues(new Uint8Array(32)));
  const exp = Math.floor(Date.now() / 1000) + 30 * 86400;
  await raw.prepare(`INSERT INTO pk_sessions (th, cred_id, exp) VALUES (?, ?, ?)`).bind(await sha256hex(tok), row.cred_id, exp).run();
  await raw.prepare(`DELETE FROM pk_sessions WHERE exp < ?`).bind(Math.floor(Date.now() / 1000)).run().catch(() => {});
  await raw.prepare(`UPDATE passkeys SET last_used = datetime('now') WHERE cred_id = ?`).bind(row.cred_id).run().catch(() => {});
  let shop = null;
  if (row.role === "vendor") { const sh = await raw.prepare(`SELECT id, slug, name FROM shops WHERE id = ?`).bind(row.shop_id).first(); shop = sh ? { id: sh.id, slug: sh.slug, name: sh.name || "" } : null; }
  return json({ ok: true, key: "pk." + tok, role: row.role, shop });
}

// ---------------------------------------------------------------------------
// လုံခြုံရေး အစုလိုက် — session token (master key ကို စက်ထဲ မသိမ်းရန်) · ဝန်ထမ်းအဆင့် · audit log · export
// ---------------------------------------------------------------------------
let _sessReady = false;
async function sessSchema(env) {
  if (_sessReady) return;
  const raw = env.RAW || env.DB;
  await raw.prepare(`CREATE TABLE IF NOT EXISTS admin_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, th TEXT UNIQUE NOT NULL, role TEXT NOT NULL, shop_id INTEGER NOT NULL DEFAULT 1, staff_id INTEGER NOT NULL DEFAULT 0, label TEXT DEFAULT '', ip TEXT DEFAULT '', created_at INTEGER, last_used INTEGER, exp INTEGER NOT NULL)`).run();
  _sessReady = true;
}
const SESS_DAYS = 30;
async function identForRow(request, env, role, shopId, staffId) {
  const raw = env.RAW || env.DB;
  if (role === "owner") {
    const want = String(request.headers.get("X-Shop") || "").trim();
    if (want && want !== "1" && want !== "main") { const sh = await getShop(env, want); return sh ? { role: "owner", shop: sh } : { role: "owner", missing: true }; }
    return { role: "owner", shop: (await getShop(env, 1)) || SHOP1 };
  }
  const shop = Number(shopId) === 1 ? ((await getShop(env, 1)) || SHOP1) : await raw.prepare(`SELECT * FROM shops WHERE id = ?`).bind(Number(shopId)).first();
  if (!shop) return null;
  if (role === "staff") {
    const se = scopedEnv(env, shop); await ensureSchema(se);
    const st = await se.DB.prepare(`SELECT id, name, role, active FROM staff WHERE id = ?`).bind(Number(staffId)).first();
    if (!st || !st.active) return null;
    return { role: "vendor", shop, staff: { id: st.id, name: st.name, role: st.role } };
  }
  return { role: "vendor", shop };
}
async function sessIdentity(request, env, key) {
  await sessSchema(env);
  const raw = env.RAW || env.DB;
  const th = await sha256hex(key.slice(3));
  const r = await raw.prepare(`SELECT id, role, shop_id, staff_id, last_used FROM admin_sessions WHERE th = ? AND exp > ?`).bind(th, nowSec()).first();
  if (!r) return null;
  const id = await identForRow(request, env, r.role, r.shop_id, r.staff_id);
  if (!id) return null;
  if (nowSec() - (r.last_used || 0) > 3600) await raw.prepare(`UPDATE admin_sessions SET last_used = ?, exp = ? WHERE id = ?`).bind(nowSec(), nowSec() + SESS_DAYS * 86400, r.id).run().catch(() => {});
  id.sid = r.id;
  return id;
}
async function staffIdentity(request, env, key) {
  const m = key.match(/^sf(\d{1,6})\.(\d{1,9})\.([0-9a-f]{24,64})$/);
  if (!m) return null;
  const shop = Number(m[1]) === 1 ? ((await getShop(env, 1)) || SHOP1) : await getShop(env, m[1]);
  if (!shop) return null;
  const se = scopedEnv(env, shop); await ensureSchema(se);
  const st = await se.DB.prepare(`SELECT id, name, role, key_hash, active FROM staff WHERE id = ?`).bind(Number(m[2])).first();
  if (!st || !st.active || !safeEq(await sha256hex(m[3]), st.key_hash)) return null;
  await se.DB.prepare(`UPDATE staff SET last_used = datetime('now') WHERE id = ?`).bind(st.id).run().catch(() => {});
  return { role: "vendor", shop, staff: { id: st.id, name: st.name, role: st.role } };
}
const hex24 = () => [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");

// Staff ကို ခွင့်ပြုသော လမ်းကြောင်း — cashier = POS/အော်ဒါ သာ ၊ manager = ပိုင်ရှင်အဆင့် အချက်များ (ဝန်ထမ်း/export/passkey) မှလွဲ၍ အားလုံး
const CASHIER_OK = /^\/api\/admin\/(ping|session|sessions|sessions\/revoke|orders(\/.*)?|pos-order|walkin|push\/[a-z]+)$/;
const MANAGER_DENY = /^\/api\/admin\/(staff(\/.*)?|export|passkey\/.*|sessions\/revoke-all-staff)$/;
function staffBlocked(ident, request, path) {
  if (!ident.staff) return false;
  if (ident.staff.role === "cashier") return !(CASHIER_OK.test(path) || (path === "/api/admin/products" && request.method === "GET"));
  return MANAGER_DENY.test(path);
}

const AUDIT_SKIP = /^\/api\/admin\/(ping|session|sessions|sessions\/revoke|push\/.*|ai\/.*|passkey\/options|passkey\/list|test-telegram|upload)$/;
const AUDIT_KEYS = ["id", "name", "status", "price", "sale_price", "stock", "code", "action", "kind", "value", "shop_open", "order_id", "total", "phone", "role", "active", "available", "hidden", "category"];
async function auditLog(env, ident, request, path) {
  try {
    let sum = "";
    const len = Number(request.headers.get("content-length") || 0);
    if (len > 0 && len < 30000 && /json/i.test(request.headers.get("content-type") || "")) {
      try {
        const b = await request.clone().json(); const o = {};
        for (const k of AUDIT_KEYS) if (b && b[k] !== undefined && typeof b[k] !== "object") o[k] = String(b[k]).slice(0, 60);
        sum = JSON.stringify(o).slice(0, 300);
      } catch (_) {}
    }
    const actor = ident.staff ? `${ident.staff.name} (${ident.staff.role})` : (ident.role === "owner" ? "ပိုင်ရှင်" : "ဆိုင်ပိုင်ရှင်");
    await env.DB.prepare(`INSERT INTO audit_log (actor, role, method, path, summary, ip) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(actor.slice(0, 60), ident.staff ? "staff" : ident.role, request.method, path.slice(0, 120), sum, clientIp(request)).run();
    if (Math.random() < 0.02) await env.DB.prepare(`DELETE FROM audit_log WHERE ts < datetime('now','-90 days')`).run();
  } catch (e) { console.log("audit error:", e.message); }
}

async function handleSecurityAdmin(request, env, url, path, ident) {
  await sessSchema(env);
  const raw = env.RAW || env.DB;
  const shopId = ident.role === "owner" && !ident.shop ? 1 : Number(ident.shop.id);
  const now = nowSec();
  // ----- session -----
  if (path === "/api/admin/session" && request.method === "POST") {
    let b = {}; try { b = await request.json(); } catch (_) {}
    const tok = B64U.enc(crypto.getRandomValues(new Uint8Array(32)));
    const role = ident.staff ? "staff" : ident.role;
    const sid = role === "owner" ? 1 : shopId;
    await raw.prepare(`INSERT INTO admin_sessions (th, role, shop_id, staff_id, label, ip, created_at, last_used, exp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(await sha256hex(tok), role, sid, ident.staff ? ident.staff.id : 0, cleanText(b.label, 60) || "စက်", clientIp(request), now, now, now + SESS_DAYS * 86400).run();
    await raw.prepare(`DELETE FROM admin_sessions WHERE exp < ?`).bind(now).run().catch(() => {});
    await raw.prepare(`DELETE FROM admin_sessions WHERE id IN (SELECT id FROM admin_sessions WHERE role = ? AND shop_id = ? AND staff_id = ? ORDER BY last_used DESC LIMIT -1 OFFSET 10)`).bind(role, sid, ident.staff ? ident.staff.id : 0).run().catch(() => {});
    return json({ ok: true, token: "ss." + tok, days: SESS_DAYS });
  }
  const scopeWhere = ident.staff ? { sql: `role = 'staff' AND shop_id = ? AND staff_id = ?`, b: [shopId, ident.staff.id] }
    : ident.role === "owner" ? { sql: `role = 'owner'`, b: [] } : { sql: `shop_id = ? AND role IN ('vendor','staff')`, b: [shopId] };
  if (path === "/api/admin/sessions" && request.method === "GET") {
    const rows = (await raw.prepare(`SELECT id, role, staff_id, label, ip, created_at, last_used FROM admin_sessions WHERE ${scopeWhere.sql} AND exp > ? ORDER BY last_used DESC`).bind(...scopeWhere.b, now).all()).results || [];
    return json({ ok: true, items: rows.map((r) => ({ id: r.id, role: r.role, label: r.label, ip: r.ip, created_at: r.created_at, last_used: r.last_used, current: r.id === ident.sid })) });
  }
  if (path === "/api/admin/sessions/revoke" && request.method === "POST") {
    let b = {}; try { b = await request.json(); } catch (_) {}
    if (b.all) await raw.prepare(`DELETE FROM admin_sessions WHERE ${scopeWhere.sql} AND id != ?`).bind(...scopeWhere.b, ident.sid || 0).run();
    else if (b.current) { if (ident.sid) await raw.prepare(`DELETE FROM admin_sessions WHERE id = ?`).bind(ident.sid).run(); }
    else await raw.prepare(`DELETE FROM admin_sessions WHERE id = ? AND ${scopeWhere.sql}`).bind(Number(b.id) || 0, ...scopeWhere.b).run();
    return json({ ok: true });
  }
  // ----- staff -----
  if (path === "/api/admin/staff" && request.method === "GET") {
    const rows = (await env.DB.prepare(`SELECT id, name, role, active, created_at, last_used FROM staff ORDER BY id`).all()).results || [];
    return json({ ok: true, items: rows, shop_id: shopId });
  }
  if (path === "/api/admin/staff" && request.method === "POST") {
    let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    const name = cleanText(b.name, 40); const role = b.role === "manager" ? "manager" : "cashier";
    if (!name) return json({ ok: false, error: "အမည် ဖြည့်ပါ" }, 400);
    const n = await env.DB.prepare(`SELECT COUNT(*) c FROM staff`).first();
    const slim = planOf(ident.shop).staff;
    if ((n && n.c) >= slim) return json({ ok: false, error: `ဤအစီအစဉ်မှာ ဝန်ထမ်း ${slim} ယောက်အထိသာ ရသည် — Settings → အစီအစဉ် မှာ တိုးမြှင့်ပါ` }, 400);
    const secret = hex24();
    const r = await env.DB.prepare(`INSERT INTO staff (name, role, key_hash) VALUES (?, ?, ?)`).bind(name, role, await sha256hex(secret)).run();
    const id = r.meta && r.meta.last_row_id;
    return json({ ok: true, id, key: `sf${shopId}.${id}.${secret}` });
  }
  if ((path === "/api/admin/staff/reset" || path === "/api/admin/staff/delete") && request.method === "POST") {
    let b; try { b = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    const id = Number(b.id) || 0;
    const st = await env.DB.prepare(`SELECT id FROM staff WHERE id = ?`).bind(id).first();
    if (!st) return json({ ok: false, error: "မတွေ့ပါ" }, 404);
    await raw.prepare(`DELETE FROM admin_sessions WHERE role = 'staff' AND shop_id = ? AND staff_id = ?`).bind(shopId, id).run();
    if (path.endsWith("/delete")) { await env.DB.prepare(`DELETE FROM staff WHERE id = ?`).bind(id).run(); return json({ ok: true }); }
    const secret = hex24();
    await env.DB.prepare(`UPDATE staff SET key_hash = ?, active = 1 WHERE id = ?`).bind(await sha256hex(secret), id).run();
    return json({ ok: true, key: `sf${shopId}.${id}.${secret}` });
  }
  // ----- audit -----
  if (path === "/api/admin/audit" && request.method === "GET") {
    const lim = clampInt(url.searchParams.get("limit") || 80, 1, 200, 80);
    const rows = (await env.DB.prepare(`SELECT id, ts, actor, role, method, path, summary FROM audit_log ORDER BY id DESC LIMIT ?`).bind(lim).all()).results || [];
    return json({ ok: true, items: rows });
  }
  // ----- export -----
  if (path === "/api/admin/export" && request.method === "GET") {
    const q = async (sql) => ((await env.DB.prepare(sql).all()).results || []);
    const data = {
      exported_at: new Date().toISOString(), shop: { id: shopId, name: (ident.shop && ident.shop.name) || "" },
      products: await q(`SELECT * FROM products`), orders: await q(`SELECT * FROM orders ORDER BY id DESC LIMIT 50000`),
      promos: await q(`SELECT * FROM promos`), customer_notes: await q(`SELECT * FROM customer_notes`),
      reward_rules: await q(`SELECT * FROM reward_rules`), stock_log: await q(`SELECT * FROM stock_log ORDER BY id DESC LIMIT 20000`),
      settings: await q(`SELECT k, v FROM settings WHERE k NOT IN ('vapid_jwk') AND k NOT LIKE '%key%' AND k NOT LIKE '%secret%'`),
    };
    return new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="backup-${(ident.shop && ident.shop.slug) || "shop"}-${new Date().toISOString().slice(0, 10)}.json"`, "Cache-Control": "no-store" } });
  }
  return json({ ok: false, error: "Not found" }, 404);
}

// သက်တမ်းကုန်ခါနီး / ကုန်ပြီ သတိပေးချက် (တစ်ရက်တစ်ကြိမ်သာ)
async function runSubNotices(env, shops) {
  const main = scopedEnv(env, SHOP1);
  for (const sh of shops) {
    if (Number(sh.id) === 1 || !sh.paid_until) continue;
    const st = subState(sh); const dl = st.days_left;
    if (![3, 1, 0, -GRACE_DAYS].includes(dl)) continue;
    const key = `subn:${sh.id}:${sh.paid_until}:${dl}`;
    if (await getSetting(main, key, "")) continue;
    await setSetting(main, key, "1");
    const msg = dl > 0 ? `⏰ ${sh.name} — သက်တမ်း ${dl} ရက်သာ ကျန်ပါတော့သည်` : dl === 0 ? `⚠️ ${sh.name} — ယနေ့ သက်တမ်းကုန်ပါသည် (ရက် ${GRACE_DAYS} အထိ ဆက်သုံးခွင့်ရှိ)` : `⛔ ${sh.name} — သက်တမ်းကုန်ပြီး ဆိုင်ကို ခေတ္တပိတ်လိုက်ပါပြီ`;
    await ownerTelegram(env, msg);
    if (sh.tg_chat) await sendTelegram({ ...env, CHAT_ID: sh.tg_chat }, msg + "\nSettings → အစီအစဉ် မှာ ကြေးပေးပါ").catch(() => {});
  }
}

const HANDLER = {
  // Cloudflare Cron Trigger (Triggers → Cron → * * * * *)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        await ensureGlobal(env);
        const main = scopedEnv(env, SHOP1);
        await ensureSchema(main);
        await setSetting(main, "last_cron", new Date().toISOString()).catch(() => {});   // Cron အလုပ်လုပ်နေခြင်း အမှတ်အသား
        let shops = [];
        try { shops = (await env.DB.prepare(`SELECT * FROM shops WHERE status = 'active' ORDER BY id`).all()).results || []; } catch (_) {}
        if (!shops.some((x) => x.id === 1)) shops.unshift(SHOP1);
        await runSubNotices(env, shops).catch((e) => console.log("sub notice error:", e.message));
        shops = shops.filter((x) => !isExpired(x));
        for (const sh of shops) {   // ဆိုင်တစ်ဆိုင်စီ သတိပေးချက် / နေ့စဉ် stock ပြန်စ
          const se = scopedEnv(env, sh);
          try {
            await ensureSchema(se);
            await runReminders(se).catch((e) => console.log("reminder error:", sh.id, e.message));
            await runDailyReset(se).catch((e) => console.log("daily reset error:", sh.id, e.message));
            await runDailyDigest(se, sh.id === 1, env).catch((e) => console.log("digest error:", sh.id, e.message));
          } catch (e) { console.log("shop cron error:", sh.id, e.message); }
        }
        await env.DB.prepare(`DELETE FROM rate_limits WHERE t < ?`).bind(nowSec() - 86400).run().catch(() => {});
      })()
    );
  },

  async fetch(request, env, ctx) {
    let res;
    if (request.method === "OPTIONS") {
      res = new Response(null, { status: 204 });
    } else {
      const blockedRes = await idpsGuard(request, env, (t) => ownerTelegram(env, t));
      if (blockedRes) return withSecurity(blockedRes, request, env);
      try {
        res = await HANDLER.route(request, env, ctx);
      } catch (e) {
        console.log("unhandled error:", e && e.message);
        res = json({ ok: false, error: "Server error" }, 500);
      }
    }
    return withSecurity(res, request, env);
  },

  async route(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (env.DB) await ensureGlobal(env);
    } catch (e) {
      console.log("Schema init error:", e.message);
    }

    const r2m = path.match(/^\/api\/img\/r\/(\d{1,6})\/([0-9a-f-]{36}\.(?:jpg|png|webp))$/);
    if (r2m && request.method === "GET") return handleR2Image(request, env, Number(r2m[1]), r2m[2], ctx);
    // Android App (TWA / PWABuilder) — Digital Asset Links: URL bar မပါဘဲ full-screen app ဖြစ်စေရန်
    if (path === "/.well-known/assetlinks.json" && request.method === "GET") {
      const fp = (v) => String(v || "").split(",").map((x) => x.trim().toUpperCase()).filter(Boolean);
      const links = [["com.myinthar.shop", env.TWA_FPR_SHOP], ["com.myinthar.admin", env.TWA_FPR_ADMIN]].filter(([, f]) => fp(f).length)
        .map(([pkg, f]) => ({ relation: ["delegate_permission/common.handle_all_urls"], target: { namespace: "android_app", package_name: pkg, sha256_cert_fingerprints: fp(f) } }));
      return new Response(JSON.stringify(links), { headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=300" } });
    }
    if (path === "/manifest.webmanifest" && request.method === "GET") return handleManifest(request, env, url);
    if (path === "/api/shops" && request.method === "GET") return handleShopList(env, request);
    if (path === "/api/plans" && request.method === "GET" && env.DB) return handlePlans(env);
    if ((path.startsWith("/api/auth/") || path === "/api/tg/webhook") && env.DB) {
      try {
        let sid = 1, srow = null; const ref = url.searchParams.get("shop") || "";
        if (ref) { srow = await getShop(env, ref); if (!srow || srow.status !== "active") return json({ ok: false, error: "ဆိုင် မတွေ့ပါ" }, 404); sid = Number(srow.id) || 1; }
        const notify = async (text) => { try { await sendTelegram(srow ? scopedEnv(env, srow) : scopedEnv(env, SHOP1), text); } catch (_) {} };
        const r = await handleAuth(request, env, path, { json, rateTake, clientIp, safeEq, shopId: sid, notify, imgOk: imgMagicOk, savePhoto: async (mime, b64) => {
          if (!env.MY_BUCKET || typeof env.MY_BUCKET.put !== "function") return "";
          const ext = mime === "image/jpeg" ? "jpg" : mime === "image/png" ? "png" : "webp", name = `${crypto.randomUUID()}.${ext}`;
          try { await env.MY_BUCKET.put(`s0/${name}`, Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), { httpMetadata: { contentType: mime } }); return `/api/img/r/0/${name}`; } catch (_) { return ""; }
        } }); if (r) return r; } catch (e) { console.log("auth error:", e.message); return json({ ok: false, error: "ခဏနေမှ ထပ်ကြိုးစားပါ" }, 500); }
    }
    if (path === "/api/signup" && request.method === "POST" && env.DB) {
      try { return await handleSignup(request, env); } catch (e) { console.log("signup error:", e.message); return json({ ok: false, error: "စာရင်းသွင်း၍ မရပါ — နောက်မှ ပြန်ကြိုးစားပါ" }, 500); }
    }

    if ((["/api/send-order", "/api/shop-status", "/api/promo/check", "/api/order-status", "/api/products", "/api/my-promos", "/api/cancel-order", "/api/public/ai/chat", "/api/auth/my-orders", "/api/public/my-rewards", "/api/live", "/api/live/rtc/pull", "/api/live/rtc/answer", "/api/track"].includes(path) || /^\/api\/img\/\d+$/.test(path)) && env.DB) {
      const senv = await publicShopEnv(request, env, url);
      if (!senv) return json({ ok: false, error: "ဆိုင် မတွေ့ပါ သို့မဟုတ် ခေတ္တပိတ်ထားပါသည်" }, 404);
      try { await ensureSchema(senv); } catch (e) { console.log("Schema init error:", e.message); }
      env = senv;
    }

    const imgM = path.match(/^\/api\/img\/(\d+)$/);
    if (imgM && request.method === "GET") return handleImage(request, env, Number(imgM[1]), ctx);

    if (path === "/api/track") return handleTrack(request, env, env.SID || 1, { json, rateTake, clientIp });
    if (path === "/api/live") return handleLivePublic(env, request);
    if (path.startsWith("/api/live/rtc/")) return handleRtcPublic(request, env, path);
    if (path === "/api/send-order") {
      if (request.method !== "POST") return json({ ok: false, error: "Method not allowed" }, 405);
      return handleSendOrder(request, env, ctx);
    }

    if (path === "/api/shop-status" && request.method === "GET") return handleShopStatus(env);
    if (path === "/api/my-promos") return handleMyPromos(request, env);
    if (path === "/api/payment/dinger-callback") return handleDingerCallback(request, env);
    if (path === "/api/promo/check" && request.method === "POST") return handlePromoCheck(request, env);

    if (path === "/api/auth/my-orders") {   // Login ဝင်ထားသူ၏ ကိုယ်ပိုင်အော်ဒါများ (ဤဆိုင်အတွက်)
      if (request.method !== "GET") return json({ ok: false, error: "Method not allowed" }, 405);
      const user = await verifyUserToken(env, (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, ""));
      if (!user) return json({ ok: false }, 401);
      const tail = String(user.phone).slice(-8);
      const rows = (await env.DB.prepare(`SELECT voucher_code, customer_name, phone, items_json, total, discount, status, payment_status, pickup_date, pickup_time, created_at, delivery_type FROM orders WHERE ${PHONE_NORM_SQL} LIKE ? ORDER BY id DESC LIMIT 100`).bind("%" + tail).all()).results || [];
      const orders = rows.filter((o) => normMm(o.phone) === user.phone && o.voucher_code).slice(0, 50).map((o) => {
        let its = []; try { its = JSON.parse(o.items_json || "[]"); } catch (_) {}
        if (!Array.isArray(its)) its = [];
        const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
        return {
          vCode: o.voucher_code, name: o.customer_name, phone: o.phone, date: o.pickup_date || "", time: o.pickup_time || "",
          total: Number(o.total || 0).toLocaleString("en-US"), status: o.status, payment_status: o.payment_status, dl: o.delivery_type === "delivery",
          ts: Date.parse(String(o.created_at).replace(" ", "T") + "Z") || 0,
          canvasItems: its.map((i) => ({ name: i.name, price: Number(i.price || 0).toLocaleString("en-US"), qty: i.qty, total: Number(i.total || 0).toLocaleString("en-US") })),
          tableRowsHtml: its.map((i) => `<tr><td>${esc(i.name)}</td><td>${Number(i.price || 0).toLocaleString("en-US")} Ks</td><td class="text-center">${Number(i.qty) || 0}</td><td class="text-right">${Number(i.total || 0).toLocaleString("en-US")} Ks</td></tr>`).join(""),
          cartItems: its.filter((i) => i.id).map((i) => ({ id: i.id, n: i.sel || "", qty: i.qty })),
          extra: { discount: Number(o.discount || 0), promo: "", packLines: [], packs: [], note: "" },
        };
      });
      return json({ ok: true, orders });
    }
    if (path === "/api/public/my-rewards") {   // ဖောက်သည်လျှော့ဈေး တိုးတက်မှု
      if (request.method !== "POST") return json({ ok: false, error: "Method not allowed" }, 405);
      if (await rateTake(env, "rw:" + clientIp(request), 40, 3600)) return json({ ok: false, error: "ခဏစောင့်ပါ" }, 429);
      let b; try { b = await request.json(); } catch { return json({ ok: false }, 400); }
      const pn = normPhone(b?.phone);
      if (!pn) return json({ ok: false, error: "ဖုန်းနံပါတ် မပါပါ" }, 400);
      const L = await loyaltyCfg(env);
      if (!L.on) return json({ ok: true, reward: { on: false } });
      const count = await priorOrders(env, pn, L.since, L.min);
      const cur = count % L.every;
      return json({ ok: true, reward: { on: true, every: L.every, count, current: cur, earned: count > 0 && cur === 0, left: cur === 0 ? L.every : L.every - cur, text: loyalText(L) } });
    }
    if (path === "/api/cancel-order") {
      if (request.method !== "POST") return json({ ok: false, error: "Method not allowed" }, 405);
      return handleCancelOrder(request, env);
    }
    if (path === "/api/public/ai/chat") {
      if (request.method !== "POST") return json({ ok: false, error: "Method not allowed" }, 405);
      let psh = env.SHOP;
      if (!psh || !psh.name) psh = (await getShop(env, env.SID || 1)) || psh || SHOP1;
      if (!planOf(psh).ai) return json({ ok: false, error: "ဤဆိုင်တွင် AI မဖွင့်ထားပါ" }, 403);
      if (await rateTake(env, "pai:" + clientIp(request), 20, 3600)) return json({ ok: false, error: "မေးခွန်း များနေပါသည် — ခဏနေမှ ပြန်မေးပါ" }, 429);
      if (await rateTake(env, "paiS:" + (env.SID || 1), 400, 86400)) return json({ ok: false, error: "ယနေ့ AI မေးခွန်း ပြည့်သွားပါပြီ — ဆိုင်ကို တိုက်ရိုက်မေးပါ" }, 429);
      return handlePublicAi(request, env, { json, shop: psh, mode: await shopMode(env) });
    }
    if (path === "/api/order-status") {
      if (request.method !== "POST") return json({ ok: false, error: "Method not allowed" }, 405);
      return handleOrderStatus(request, env);
    }

    // Customer App မှ Products များ ကြည့်နိုင်ရန် Public API ဖွင့်ပေးခြင်း
    if (path === "/api/products" && request.method === "GET") {
      return handlePublicProducts(env);
    }

    if ((path === "/api/passkey/login-options" || path === "/api/passkey/login") && env.DB) {
      try { return await handlePasskeyPublic(request, env, url, path); } catch (e) { console.log("passkey error:", e.message); return json({ ok: false, error: "Passkey error" }, 500); }
    }

    if (path.startsWith("/api/admin/")) {
      // Admin key ခန့်မှန်းတိုက်ခိုက်ခြင်း တားဆီးရန် — မှားတာ ၈ ကြိမ်ရင် ၁၅ မိနစ် ပိတ်
      const ipKey = "adm:" + clientIp(request);
      if ((await rateCount(env, ipKey, 900).catch(() => 0)) >= 8) {
        return json({ ok: false, error: "မှားယွင်းမှု များလွန်းသဖြင့် ၁၅ မိနစ် ခေတ္တပိတ်ထားပါသည်" }, 429);
      }
      const ident = await adminIdentity(request, env);
      if (!ident) {
        await rateHit(env, ipKey, 900).catch(() => {});
        const fails = await rateCount(env, ipKey, 900).catch(() => 0);
        if (fails >= 3) { try { await logThreat(env, clientIp(request), path, "AdminKey", "မှားယွင်း key ကြိုးစားမှု ×" + fails, request.headers.get("User-Agent"), (t) => ownerTelegram(env, t)); } catch (_) {} }
        return json({ ok: false, error: "Unauthorized" }, 401);
      }
      if (ident.missing) return json({ ok: false, error: "ဆိုင် မတွေ့ပါ" }, 404);

      if (path.startsWith("/api/admin/passkey/") && (request.method === "POST" || path.endsWith("/list"))) {
        if (ident.staff) return json({ ok: false, error: "ဝန်ထမ်းအတွက် ခွင့်မပြုထားပါ" }, 403);
        if (ident.shop && ident.role === "vendor" && ident.shop.status !== "active") return json({ ok: false, error: "ဆိုင်ပိတ်ထားသည်" }, 403);
        try { return await handlePasskeyAdmin(request, env, url, path, ident); } catch (e) { return json({ ok: false, error: "Passkey error: " + String(e.message || e).slice(0, 80) }, 500); }
      }

      // Owner သာ — ဆိုင်များ စီမံခြင်း
      if (path === "/api/admin/shops" || path.startsWith("/api/admin/shops/")) {
        if (ident.role !== "owner") return json({ ok: false, error: "ပိုင်ရှင်သာ လုပ်ခွင့်ရှိပါသည်" }, 403);
        return handleShopsAdmin(request, env, path);
      }
      if (ident.role === "vendor" && !/^\/api\/admin\/(ping|subscription(\/notify)?|export|session|sessions|sessions\/revoke)$/.test(path)) {
        const full = Number(ident.shop.id) === 1 ? ident.shop : (await (env.RAW || env.DB).prepare(`SELECT * FROM shops WHERE id = ?`).bind(ident.shop.id).first()) || ident.shop;
        ident.shop = { ...ident.shop, plan: full.plan, paid_until: full.paid_until, trial: full.trial };
        if (isExpired(full)) return json({ ok: false, expired: true, error: "ဆိုင်သက်တမ်း ကုန်သွားပါပြီ — Settings → အစီအစဉ် မှာ ကြေးပေးပြီး ပြန်ဖွင့်ပါ" }, 402);
      }
      if (ident.role === "vendor" && ident.shop.status !== "active") {
        return json({ ok: false, error: "ဤဆိုင်ကို ခေတ္တပိတ်ထားပါသည်၊ မြင်သာ Marketplace ပိုင်ရှင်ထံ ဆက်သွယ်ပါ" }, 403);
      }
      // ဤနေရာမှစ၍ လုပ်ဆောင်ချက်အားလုံးသည် ရွေးထားသော ဆိုင်၏ ဒေတာကိုသာ ထိမည်
      const rootEnv = env;
      env = scopedEnv(rootEnv, ident.shop);
      try { await ensureSchema(env); } catch (e) { console.log("Schema init error:", e.message); }
      if (staffBlocked(ident, request, path)) return json({ ok: false, error: "ဤအဆင့် ဝန်ထမ်းအတွက် ခွင့်မပြုထားပါ" }, 403);
      if (request.method !== "GET" && !AUDIT_SKIP.test(path)) { const ap = auditLog(env, ident, request, path); if (ctx && ctx.waitUntil) ctx.waitUntil(ap); else await ap; }
      if (/^\/api\/admin\/subscription(\/notify)?$/.test(path)) {
        try { return await handleSubscription(request, env, url, path, ident, rootEnv); } catch (e) { return json({ ok: false, error: "Subscription error: " + String(e.message || e).slice(0, 80) }, 500); }
      }
      if (ident.role === "owner" && !ident.staff && path === "/api/admin/pay-info" && request.method === "POST") {
        let b = {}; try { b = await request.json(); } catch (_) {}
        await setSetting({ DB: rootEnv.RAW || rootEnv.DB }, "pay_info", cleanText(b.text, 400));
        return json({ ok: true });
      }
      if (ident.role === "owner" && !ident.staff && path === "/api/admin/payments" && request.method === "GET") {
        const rows = (await (rootEnv.RAW || rootEnv.DB).prepare(`SELECT p.*, s.name shop_name FROM payments p LEFT JOIN shops s ON s.id = p.shop_id ORDER BY p.id DESC LIMIT 100`).all()).results || [];
        return json({ ok: true, items: rows });
      }
      if (/^\/api\/admin\/(session|sessions|sessions\/revoke|staff|staff\/reset|staff\/delete|audit|export)$/.test(path)) {
        try { return await handleSecurityAdmin(request, env, url, path, ident); } catch (e) { return json({ ok: false, error: "Security error: " + String(e.message || e).slice(0, 80) }, 500); }
      }
      if (path === "/api/admin/shop-profile" && (request.method === "GET" || request.method === "POST")) {
        return handleShopProfile(request, env);
      }

      if (path === "/api/admin/stats" && request.method === "GET") {
        return handleStats(request, env);
      }
      if (path === "/api/admin/preorders" && request.method === "GET") return handlePreorders(env);
      if (path === "/api/admin/orders" && request.method === "GET") {
        return handleOrdersList(request, env);
      }
      const orderMatch = path.match(/^\/api\/admin\/orders\/(\d+)$/);
      if (orderMatch && (request.method === "PATCH" || request.method === "PUT")) {
        return handleOrderUpdate(request, env, orderMatch[1]);
      }
      if (path === "/api/admin/pos-order" && request.method === "POST") {
        return handlePosOrder(request, env);
      }
      if (path === "/api/admin/walkin" && request.method === "POST") {
        return handleWalkin(request, env);
      }
      if (path === "/api/admin/products/stats" && request.method === "GET") return handleProductStats(env);
      if (path === "/api/admin/products/stock-log" && request.method === "GET") return handleStockLog(request, env);
      if (path === "/api/admin/products/reorder" && request.method === "POST") return handleProductReorder(request, env);
      if (path === "/api/admin/products/bulk" && request.method === "POST") return handleProductBulk(request, env);
      if (path === "/api/admin/upload" && request.method === "POST") return handleUpload(request, env);
      if (path === "/api/admin/categories/rename" && request.method === "POST") return handleCategoryRename(request, env);
      if (path === "/api/admin/products" && request.method === "GET") {
        return handleProductsList(env);
      }
      if (path === "/api/admin/products" && request.method === "POST") {
        const lim = planOf(ident.shop).products, cnt = await env.DB.prepare(`SELECT COUNT(*) c FROM products`).first();
        if (((cnt && cnt.c) || 0) >= lim) return json({ ok: false, error: `ဤအစီအစဉ်မှာ ပစ္စည်း ${lim} မျိုးအထိသာ ထည့်ခွင့်ရှိသည် — Settings → အစီအစဉ် မှာ တိုးမြှင့်ပါ` }, 403);
        return handleProductCreate(request, env);
      }
      if (path === "/api/admin/inventory/settings" && request.method === "GET") return handleInventorySettingsGet(env);
      if (path === "/api/admin/inventory/settings" && request.method === "POST") return handleInventorySettingsSet(request, env);
      if (path === "/api/admin/inventory/reset" && request.method === "POST") return handleInventoryReset(request, env);
      const productMatch = path.match(/^\/api\/admin\/products\/(\d+)$/);
      if (productMatch && (request.method === "PUT" || request.method === "PATCH")) {
        return handleProductUpdate(request, env, productMatch[1]);
      }
      if (productMatch && request.method === "DELETE") {
        return handleProductDelete(env, productMatch[1]);
      }
      if (path === "/api/admin/customers" && request.method === "GET") {
        return handleCustomers(request, env);
      }
      if (path === "/api/admin/customer-note" && request.method === "POST") return handleCustomerNote(request, env);
      if (path === "/api/admin/customer-vouchers" && request.method === "GET") return handleCustomerVouchers(request, env);
      if (path === "/api/admin/test-telegram" && request.method === "POST") {
        const r = await sendTelegram(env, "✅ YNS Kitchen — Telegram သတိပေးချက် စမ်းသပ်မှု အောင်မြင်ပါသည်။");
        return json({ ok: !!r.ok, error: r.ok ? undefined : r.error || "Telegram ပို့၍ မရပါ", configured: !!(env.BOT_TOKEN && env.CHAT_ID) });
      }
      if (path === "/api/admin/analytics" && request.method === "GET") {
        return handleAnalytics(request, env);
      }
      if (path === "/api/admin/web-stats" || path === "/api/admin/visitors" || path === "/api/admin/accounts" || path.startsWith("/api/admin/login-requests")) {
        const r = await handleAuthAdmin(request, env, path, ident.shop ? ident.shop.id : 1, { json, who: ident.role }); if (r) return r;
      }
      if (path === "/api/admin/tg/setup" && request.method === "POST") {   // ပိုင်ရှင်သာ — Telegram login bot webhook ချိတ်
        if (ident.role !== "owner") return json({ ok: false, error: "ပိုင်ရှင် Key လိုအပ်ပါသည်" }, 403);
        return json(await setupTgWebhook(env, url.origin, url.searchParams.get("status") === "1"));
      }
      if (path === "/api/admin/push/key" && request.method === "GET") return handlePushKey(env);
      if (path === "/api/admin/push/subscribe" && request.method === "POST") return handlePushSubscribe(request, env);
      if (path === "/api/admin/push/unsubscribe" && request.method === "POST") return handlePushUnsubscribe(request, env);
      if (path === "/api/admin/push/test" && request.method === "POST") return handlePushTest(env);
      if (path === "/api/admin/push/peek" && request.method === "GET") return handlePushPeek(env);
      if (path.startsWith("/api/admin/ai/")) {
        if (!planOf(ident.shop).ai) return json({ ok: false, error: "AI ကို Standard အစီအစဉ်မှစ၍ သုံးနိုင်သည်" }, 403);
        return handleAi(request, env, path, { json, rateTake, clientIp });
      }
      if (path === "/api/admin/app-settings" && request.method === "GET") return handleAppSettingsGet(env);
      if (path === "/api/admin/app-settings" && request.method === "POST") return handleAppSettingsSet(request, env);
      if (path === "/api/admin/rewards" && request.method === "GET") return handleRewardsList(env);
      if (path === "/api/admin/rewards" && request.method === "POST") return handleRewardSave(request, env, 0);
      const rwM = path.match(/^\/api\/admin\/rewards\/(\d{1,9})$/);
      if (rwM && request.method === "PATCH") return handleRewardSave(request, env, Number(rwM[1]));
      if (rwM && request.method === "DELETE") return handleRewardDelete(env, Number(rwM[1]));
      if (path === "/api/admin/promo-features" && request.method === "POST") return handlePromoFeatures(request, env);
      if (path === "/api/admin/promos" && request.method === "GET") return handlePromoList(env);
      if (path === "/api/admin/promos" && request.method === "POST") {
        if (!planOf(ident.shop).promos) return json({ ok: false, error: "Promo ကို Standard အစီအစဉ်မှစ၍ သုံးနိုင်သည်" }, 403);
        return handlePromoCreate(request, env);
      }
      const promoMatch = path.match(/^\/api\/admin\/promos\/([A-Za-z0-9_-]{3,20})$/);
      if (promoMatch && (request.method === "PUT" || request.method === "PATCH")) return handlePromoUpdate(request, env, promoMatch[1]);
      if (promoMatch && request.method === "DELETE") return handlePromoDelete(env, promoMatch[1]);
      if (path.startsWith("/api/admin/analytics/")) { const tr = await handleTrackAdmin(request, env, path, ident.shop ? ident.shop.id : 1, { json }); if (tr) return tr; }
      if (path.startsWith("/api/admin/live/rtc/")) return handleRtcAdmin(request, env, path);
      if (path === "/api/admin/live") return handleLiveAdmin(request, env);
      if (path.startsWith("/api/admin/dinger/")) { const dr = await handleDingerAdmin(request, env, path); if (dr) return dr; }
      if (path.startsWith("/api/admin/report/")) return handleReport(request, env, path, url);
      if (path.startsWith("/api/admin/threats")) {
        if (ident.role !== "owner" || (ident.shop && ident.shop.id !== 1)) return json({ ok: false, error: "ပိုင်ရှင် Key လိုအပ်ပါသည်" }, 403);
        const tr = await handleThreats(request, env, path, json); if (tr) return tr;
      }
      if (path === "/api/admin/ping" && request.method === "GET") {
        return json({
          ok: true,
          key_strong: ident.role === "owner" ? String(env.ADMIN_KEY || "").length >= 16 : true,
          role: ident.role,
          staff: ident.staff || null,
          sub: subState(ident.shop),
          shop: { id: ident.shop.id, slug: ident.shop.slug, name: ident.shop.name || "" },
        });
      }

      return json({ ok: false, error: "Not found" }, 404);
    }

    // Share link — /?item=ID : Viber/Facebook/Telegram တွင် ပုံ + အမည် + ဈေး preview ပေါ်စေရန် og tag ထည့်ပေးသည်
    if (env.ASSETS && env.DB && request.method === "GET" && (path === "/" || path === "/index.html") && /^\d{1,9}$/.test(url.searchParams.get("item") || "")) {
      try { const og = await itemShareResponse(request, env, url); if (og) return og; } catch (e) { console.log("share og error:", e.message); }
    }
    if (env.ASSETS && env.DB && request.method === "GET" && (path === "/" || path === "/index.html")) {
      try { const og = await homeShareResponse(request, env, url); if (og) return og; } catch (e) { console.log("home og error:", e.message); }
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return json({ ok: false, error: "Assets binding not found" }, 404);
  },
};

export default HANDLER;
