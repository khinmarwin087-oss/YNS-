// admin/js/main.js

const API_BASE = /(^|\.)myintharchickenbbq\.shop$/.test(location.hostname) ? location.origin : 'https://yns.khinmarwin087.workers.dev';
/* VPN မလိုဘဲ သုံးနိုင်ရန် — API ကို ကိုယ့် domain မှာတင် ခေါ်သည် (workers.dev ကို ISP များ ပိတ်တတ်သဖြင့်)။ မရလျှင်သာ workers.dev သို့ ပြန်လှည့်သည် */
if (API_BASE === location.origin) (function () { const W = 'https://yns.khinmarwin087.workers.dev', of = window.fetch.bind(window);
  window.fetch = function (u, o) { const s = typeof u === 'string' ? u : ''; if (s.indexOf(location.origin + '/api/') !== 0) return of(u, o);
    const retry = () => of(W + s.slice(location.origin.length), o);
    return of(u, o).then(r => /json/i.test(r.headers.get('content-type') || '') ? r : retry(), retry); }; })();
const ADMIN_KEY_STORAGE = "yns_admin_key";
const ME_STORAGE = "yns_me";            // { role: 'owner'|'vendor', shop: {id,slug,name} }
const VIEW_SHOP_STORAGE = "yns_view_shop"; // Owner က တခြားဆိုင်ကို ဝင်ကြည့်နေလျှင် ထိုဆိုင် id

function getMe() { try { return JSON.parse(localStorage.getItem(ME_STORAGE) || "null") || {}; } catch (_) { return {}; } }
function curShopName() {   // ယခု စီမံနေသော ဆိုင်အမည် (ဘောက်ချာ ပရင့်တွင်သုံး)
  try {
    if (getViewShop()) return localStorage.getItem(VIEW_SHOP_STORAGE + "_name") || "";
    const me = getMe(); return (me.shop && me.shop.name) || "";
  } catch (_) { return ""; }
}
function getViewShop() { try { return localStorage.getItem(VIEW_SHOP_STORAGE) || ""; } catch (_) { return ""; } }
function setViewShop(id, name) {
  try {
    if (id && String(id) !== "1") { localStorage.setItem(VIEW_SHOP_STORAGE, String(id)); localStorage.setItem(VIEW_SHOP_STORAGE + "_name", name || ""); }
    else { localStorage.removeItem(VIEW_SHOP_STORAGE); localStorage.removeItem(VIEW_SHOP_STORAGE + "_name"); }
  } catch (_) {}
}

// 1. Get Stored Admin Key
function getAdminKey() {
  return localStorage.getItem(ADMIN_KEY_STORAGE) || "";
}

// 2. Admin Key ထည့်သွင်းရန် Login box (Key မရှိ/မှားလျှင် အလိုအလျောက် ပေါ်လာမည်)
let _keyPromise = null;

function askAdminKey(message) {
  if (_keyPromise) return _keyPromise;

  _keyPromise = new Promise((resolve) => {
    const wrap = document.createElement("div");
    wrap.style.cssText = "position:fixed;inset:0;background:rgba(15,23,42,.72);backdrop-filter:blur(4px);z-index:3000;display:flex;align-items:center;justify-content:center;padding:20px;";
    wrap.innerHTML = `
      <form id="keyForm" style="background:#fff;border-radius:20px;padding:24px 20px;width:100%;max-width:360px;box-shadow:0 20px 50px rgba(0,0,0,.3);">
        <div style="font-size:34px;text-align:center;">🔐</div>
        <h3 style="margin:8px 0 4px;text-align:center;font-size:18px;color:#0f172a;">Key ထည့်ပါ</h3>
        <p id="keyMsg" style="margin:0 0 14px;text-align:center;font-size:12px;color:#64748b;line-height:1.5;">${message || "ဤ browser တွင် တစ်ကြိမ်သာ ထည့်ရပါမည်။"}</p>
        <input id="keyInput" type="password" autocomplete="current-password" placeholder="Admin Key / ဆိုင်ပိုင်ရှင် Key"
          style="width:100%;padding:13px 14px;border:1px solid #cbd5e1;border-radius:12px;font-size:15px;outline:none;margin-bottom:12px;">
        <button id="keyBtn" type="submit"
          style="width:100%;padding:13px;border-radius:12px;background:#0f172a;color:#fff;font-weight:800;font-size:15px;">ဝင်မည်</button>
        <button id="pkBtn" type="button" hidden
          style="width:100%;padding:13px;border-radius:12px;background:#ecfdf5;color:#047857;font-weight:800;font-size:15px;margin-top:10px;border:1px solid #a7f3d0;">👆 လက်ဗွေ / Face ID ဖြင့် ဝင်မည်</button>
      </form>`;
    document.body.appendChild(wrap);

    const input = wrap.querySelector("#keyInput");
    const msg = wrap.querySelector("#keyMsg");
    const btn = wrap.querySelector("#keyBtn");
    setTimeout(() => input.focus(), 50);
    const pkBtn = wrap.querySelector("#pkBtn");
    const finishPk = (key) => { wrap.remove(); _keyPromise = null; resolve(key); };
    const runPk = async () => {
      pkBtn.disabled = true; const t = pkBtn.textContent; pkBtn.textContent = "စစ်ဆေးနေသည်...";
      try { finishPk(await pkLogin()); return; }
      catch (e) { msg.style.color = "#dc2626"; msg.textContent = (e && e.name === "NotAllowedError") ? "လက်ဗွေ မအောင်မြင်ပါ၊ ပယ်ဖျက်လိုက်သည်၊ သို့မဟုတ် ဤဖုန်းမှာ passkey မတွေ့ပါ — Key ဖြင့် ဝင်ပြီး Settings → လုံခြုံရေးမှာ ပြန်ဖွင့်ပါ [" + (e && e.name || "") + "]" : ("လက်ဗွေဖြင့် မဝင်နိုင်ပါ: " + (e && e.name ? e.name + " — " : "") + (e && e.message || e)); }
      pkBtn.disabled = false; pkBtn.textContent = t;
    };
    if (pkAvailable() && pkEnabled()) { pkBtn.hidden = false; pkBtn.onclick = runPk; setTimeout(runPk, 350); }

    wrap.querySelector("#keyForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const key = input.value.trim();
      if (!key) return;
      btn.disabled = true;
      btn.textContent = "စစ်ဆေးနေသည်...";
      try {
        const r = await fetch(API_BASE + "/api/admin/ping", { headers: { "X-Admin-Key": key } });
        if (r.ok) {
          // Master key ကို ဖုန်း/browser ထဲ မသိမ်းဘဲ ရက် ၃၀ သက်တမ်းရှိ၊ ဖျက်လို့ရသော session token နဲ့ အစားထိုးသည်
          let store = key;
          try {
            const m = await fetch(API_BASE + "/api/admin/session", { method: "POST", headers: { "Content-Type": "application/json", "X-Admin-Key": key }, body: JSON.stringify({ label: deviceName() }) });
            const md = await m.json(); if (m.ok && md.token) store = md.token;
          } catch (_) {}
          localStorage.setItem(ADMIN_KEY_STORAGE, store);
          try { const d = await r.json(); localStorage.setItem(ME_STORAGE, JSON.stringify({ role: d.role || "owner", shop: d.shop || null, staff: d.staff || null, sub: d.sub || null })); } catch (_) {}
          setViewShop("");
          wrap.remove();
          _keyPromise = null;
          resolve(store);
          return;
        }
        msg.style.color = "#dc2626";
        msg.textContent = r.status === 401
          ? "Key မှားနေပါသည်။ ပိုင်ရှင်ပေးထားသော Key နှင့် အတိအကျ တူရပါမည်။"
          : "Server error (" + r.status + ")";
      } catch (err) {
        msg.style.color = "#dc2626";
        msg.textContent = "Server သို့ ချိတ်ဆက်၍ မရပါ။ အင်တာနက် စစ်ပါ။";
      }
      btn.disabled = false;
      btn.textContent = "ဝင်မည်";
      input.select();
    });
  });

  return _keyPromise;
}

// Key ပြောင်းလိုလျှင်
async function changeAdminKey() {
  localStorage.removeItem(ADMIN_KEY_STORAGE);
  await askAdminKey("Key အသစ် ထည့်ပါ။");
  location.reload();
}

// 2.1 Fetch API with Key Verification
async function apiFetch(path, opts = {}, _retried = false) {
  let key = getAdminKey();
  if (!key) key = await askAdminKey();

  let res;
  try {
    res = await fetch(API_BASE + path, {
      ...opts,
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Key": key,
        ...(getViewShop() ? { "X-Shop": getViewShop() } : {}),
        ...(opts.headers || {})
      }
    });
  } catch (err) {
    console.error("API Fetch Error:", err);
    showToast("Server သို့ ချိတ်ဆက်၍ မရပါ");
    throw err;
  }

  if (res.status === 402) {
    let m402 = null; try { m402 = await res.json(); } catch (_) {}
    showToast((m402 && m402.error) || "ဆိုင်သက်တမ်း ကုန်သွားပါပြီ");
    if (!/settings\.html/.test(location.pathname)) setTimeout(() => { location.href = "settings.html#plan"; }, 1400);
    throw new Error("expired");
  }
  if (res.status === 401) {
    localStorage.removeItem(ADMIN_KEY_STORAGE);
    if (_retried) throw new Error("Unauthorized");
    await askAdminKey("Key မှားနေပါသည်၊ ပြန်ထည့်ပါ။");
    return apiFetch(path, opts, true);
  }

  let data = null;
  try { data = await res.json(); } catch (_) { data = null; }
  if (!res.ok || (data && data.ok === false)) {
    const msg = (data && data.error) || ("Server error " + res.status);
    showToast(msg);
    throw new Error(msg);
  }
  return data;
}

// 3. Authentication & Logout
function lockOut(message) {
  localStorage.removeItem(ADMIN_KEY_STORAGE);
  localStorage.removeItem(ME_STORAGE);
  setViewShop("");
  showToast(message || "Session သက်တမ်းကုန်သွားပါပြီ");
  setTimeout(() => location.reload(), 600);
}

function logout() {
  const k = getAdminKey();
  const done = () => lockOut("Logout ပြုလုပ်ပြီးပါပြီ");
  if (!k) return done();
  fetch(API_BASE + "/api/admin/sessions/revoke", { method: "POST", headers: { "Content-Type": "application/json", "X-Admin-Key": k }, body: JSON.stringify({ current: true }) }).catch(() => {}).finally(done);
}
function deviceName() {
  const ua = navigator.userAgent, m = /Android[^;)]*;\s*([^;)]+)/.exec(ua);
  return (m ? m[1].trim() : /iPhone|iPad/.test(ua) ? "iPhone/iPad" : /Windows/.test(ua) ? "Windows" : /Mac/.test(ua) ? "Mac" : "Device") + (/Chrome/.test(ua) ? " · Chrome" : /Safari/.test(ua) ? " · Safari" : "");
}

// 4. Utility Helper Functions
function money(n) {
  return (Number(n) || 0).toLocaleString() + " Ks";
}

function statusClass(s) {
  return s === "Completed" ? "done" : s === "Processing" ? "confirmed" : s === "Cancelled" ? "cancelled" : "pending";
}

function fmtDate(iso) {
  if (!iso) return "-";
  const d = new Date(iso.replace(" ", "T") + "Z");
  if (isNaN(d)) return iso;
  return d.toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

// 5. Toast Notification System
function showToast(msg, ms) {
  let t = document.getElementById("toast");
  if (!t) {
    t = document.createElement("div");
    t.id = "toast";
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.remove("show"), ms || (String(msg).length > 40 ? 4800 : 2600));
}

// 6. Mobile Sidebar Toggle Function
function toggleSidebar() {
  const sidebar = document.getElementById("sidebar");
  let overlay = document.getElementById("sidebarOverlay");
  
  if (!overlay) {
    overlay = document.createElement("div");
    overlay.id = "sidebarOverlay";
    overlay.className = "overlay";
    overlay.onclick = toggleSidebar;
    document.body.appendChild(overlay);
  }

  if (sidebar) sidebar.classList.toggle("open");
  overlay.classList.toggle("show");
}

// 7. Render Admin Dynamic Navigation Links
function installAppShell(activePage) {
  if (document.getElementById("appShellCss")) return;
  const st = document.createElement("style"); st.id = "appShellCss";
  st.textContent = `
  body{background:#EAF3F0 !important}
  /* ဘေးမီနူး — လိုမှသာ ဖွင့် (မျက်နှာပြင်အားလုံး) */
  .sidebar{transform:translateX(-105%) !important;transition:transform .28s cubic-bezier(.4,0,.2,1);z-index:100 !important;box-shadow:none}
  .sidebar.open{transform:none !important;box-shadow:0 0 60px rgba(0,0,0,.35)}
  .sidebar{overflow-y:auto !important;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;padding-bottom:calc(40px + env(safe-area-inset-bottom)) !important;height:100dvh}
  .main{margin-left:0 !important;width:100% !important;max-width:1080px !important;margin-right:auto !important;margin-inline:auto !important;padding-bottom:120px !important}
  .overlay{z-index:95 !important}
  .menu-btn,.menu-btn-o,.mbtn,.ibtn.menu-btn-o{display:grid !important}
  /* အောက် nav */
  .appdock{position:fixed;left:12px;right:12px;bottom:calc(10px + env(safe-area-inset-bottom));z-index:60;max-width:520px;margin:0 auto;height:66px;border-radius:26px;background:#0B3D2B;display:grid;align-items:center;box-shadow:0 14px 30px -10px rgba(5,40,28,.6)}
  .appdock a{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;color:#8FA79E;text-decoration:none;font-size:10.5px;font-weight:700;height:100%}
  .appdock a i{font-size:18px} .appdock a.on{color:#fff} .appdock a.on i{color:#F7D58F}
  .appdock a.fab{justify-self:center;width:60px;height:60px;margin-top:-30px;border-radius:50%;display:grid;place-items:center;color:#fff;font-size:22px;background:linear-gradient(145deg,#FFB649,#F57C00);box-shadow:0 0 0 6px rgba(255,182,73,.25);height:60px}
  .appdock .bd{position:absolute;top:9px;left:calc(50% + 6px);min-width:17px;height:17px;padding:0 5px;border-radius:99px;background:#E53935;color:#fff;font:800 10px/17px sans-serif;text-align:center}
  .dock{display:none !important}
  body.pos-page .appdock{display:none}
  `;
  document.head.appendChild(st);
  document.addEventListener("keydown", e => { if (e.key === "Escape") { const sb = document.getElementById("sidebar"); if (sb && sb.classList.contains("open")) toggleSidebar(); } });
  // ဟောင်းသော dock ရှိနေလျှင် (dashboard) ဖယ်ပြီး တစ်ခုတည်း သုံး
  document.querySelectorAll("nav.dock").forEach(n => n.remove());
  if (document.querySelector(".appdock")) return;
  const me = getMe(), cashier = me.staff && me.staff.role === "cashier";
  const items = cashier
    ? [["orders", "orders.html", "fa-receipt", "အော်ဒါ"], ["pos", "pos.html", "fab", ""], ["settings", "settings.html", "fa-gear", "ဆက်တင်"]]
    : [["dashboard", "index.html", "fa-house", "ပင်မ"], ["orders", "orders.html", "fa-receipt", "အော်ဒါ"], ["pos", "pos.html", "fab", ""], ["inventory", "inventory.html", "fa-store", "ပစ္စည်း"], ["settings", "settings.html", "fa-gear", "ဆက်တင်"]];
  const nav = document.createElement("nav"); nav.className = "appdock"; nav.setAttribute("aria-label", "အဓိက မီနူး");
  nav.style.gridTemplateColumns = "repeat(" + items.length + ",1fr)";
  nav.innerHTML = items.map(([id, href, ic, lb]) => ic === "fab"
    ? `<a class="fab" href="${href}" aria-label="POS"><i class="fa-solid fa-cash-register"></i></a>`
    : `<a class="${activePage === id ? "on" : ""}" href="${href}"><i class="fa-solid ${ic}"></i>${lb}${id === "orders" ? '<span class="bd" id="dkOrd" style="display:none"></span>' : ""}</a>`).join("");
  document.body.appendChild(nav);
}

function renderAdminLayout(activePage) {
  const navContainer = document.getElementById("sidebarNav");
  if (!navContainer) return;
  try { installAppShell(activePage); } catch (_) {}

  let pages = [
    { id: "dashboard", href: "index.html", icon: "fa-chart-pie", label: "Dashboard" },
    { id: "pos", href: "pos.html", icon: "fa-cash-register", label: "POS (ဆိုင်ရောင်း)" },
    { id: "orders", href: "orders.html", icon: "fa-receipt", label: "Orders" },
    { id: "products", href: "products.html", icon: "fa-box", label: "Products" },
    { id: "inventory", href: "inventory.html", icon: "fa-warehouse", label: "Inventory" },
    { id: "customers", href: "customers.html", icon: "fa-users", label: "Customers" },
    { id: "revenue", href: "revenue.html", icon: "fa-chart-line", label: "Revenue" },
    { id: "analytics", href: "analytics.html", icon: "fa-chart-column", label: "Analytics" },
    { id: "visitors", href: "visitors.html", icon: "fa-eye", label: "Visitors" },
    { id: "accounts", href: "accounts.html", icon: "fa-user-check", label: "Login အကောင့်များ" },
    { id: "security", href: "security.html", icon: "fa-shield-halved", label: "Security" },
    { id: "report", href: "report.html", icon: "fa-file-pdf", label: "အစီရင်ခံစာ" },
    { id: "live", href: "live.html", icon: "fa-tower-broadcast", label: "Live Sale" },
    { id: "dinger", href: "dinger.html", icon: "fa-credit-card", label: "Dinger Test" },
    { id: "ai", href: "ai.html", icon: "fa-wand-magic-sparkles", label: "AI Assistant" },
    { id: "notifications", href: "notifications.html", icon: "fa-bell", label: "Notifications" },
    { id: "content", href: "content.html", icon: "fa-wand-magic-sparkles", label: "ဆိုင်မျက်နှာစာ" },
    { id: "settings", href: "settings.html", icon: "fa-gear", label: "Settings" }
  ];
  const me = getMe();
  if (me.staff && me.staff.role === "cashier") {
    const allowed = ["pos", "orders", "settings"];
    pages = pages.filter(p => allowed.includes(p.id));
    if (!allowed.includes(activePage) && activePage !== "counter") { location.replace("orders.html"); return; }
  }
  if (me.role === "owner") pages.splice(pages.length - 1, 0, { id: "shops", href: "shops.html", icon: "fa-store", label: "ဆိုင်များ (Marketplace)" });
  // ဆိုင်အမည်ကို ဘေးဘားတွင် ပြ၊ Owner က တခြားဆိုင်ကြည့်နေလျှင် သတိပေး
  const brandB = document.querySelector(".sidebar .brand b");
  const viewing = getViewShop();
  if (brandB) {
    const nm = viewing ? (localStorage.getItem(VIEW_SHOP_STORAGE + "_name") || "ဆိုင် #" + viewing) : (me.shop && me.shop.name) || "";
    if (nm) brandB.textContent = nm;
  }
  const title = document.getElementById("sidebarNav");
  if (title && !document.getElementById("viewBanner") && viewing) {
    const bn = document.createElement("div");
    bn.id = "viewBanner";
    bn.style.cssText = "margin:0 12px 10px;padding:9px 11px;border-radius:12px;background:#FFF3DF;color:#8A4B00;font-size:12px;font-weight:700;line-height:1.5;";
    bn.innerHTML = '👁 ဝင်ကြည့်နေသည်<br><button type="button" style="margin-top:4px;border:0;background:#8A4B00;color:#fff;border-radius:8px;padding:4px 10px;font-weight:800;font-size:11px;" onclick="setViewShop(\'\');location.href=\'shops.html\'">ကိုယ့်ဆိုင်သို့ ပြန်မည်</button>';
    title.parentNode.insertBefore(bn, title);
  }
  if (!window.__meRefreshed && getAdminKey()) {   // Role/ဆိုင်အမည် အသစ်ယူ (နောက်ကွယ်မှ)
    window.__meRefreshed = true;
    fetch(API_BASE + "/api/admin/ping", { headers: { "X-Admin-Key": getAdminKey() } })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d) return;
        const old = JSON.stringify(getMe());
        const nw = JSON.stringify({ role: d.role || "owner", shop: d.shop || null, staff: d.staff || null, sub: d.sub || null });
        if (old !== nw) { localStorage.setItem(ME_STORAGE, nw); renderAdminLayout(activePage); }
      }).catch(() => {});
  }

  navContainer.innerHTML = pages.map(p => `
    <button onclick="window.location.href='${p.href}'" class="${activePage === p.id ? 'active' : ''}">
      <i class="fa-solid ${p.icon}"></i> ${p.label}
    </button>
  `).join('') + `
    <button onclick="logout()" style="margin-top: auto; color: #ef4444;">
      <i class="fa-solid fa-right-from-bracket"></i> Logout
    </button>
  `;
}

// 8. အော်ဒါအသစ် သတိပေးချက် (အသံ / တုန်ခါမှု / tab title badge / Telegram စမ်းသပ်)
//    ရွေးချယ်မှုများကို Settings စာမျက်နှာမှ ပြောင်းနိုင်သည် (ဤစက်၏ browser တွင်သာ သိမ်း)
const PREF = {
  get(k, d) { try { const v = localStorage.getItem("yns_" + k); return v === null ? d : v; } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem("yns_" + k, String(v)); return true; } catch (_) { return false; } },
  del(k) { try { localStorage.removeItem("yns_" + k); } catch (_) {} },
};
const TONES = {
  bell:  { name: "ခေါင်းလောင်း", desc: "အသံပြတ်သား၊ ကြားလွယ်", notes: [[880, 0, .2], [880, .24, .2], [1175, .48, .3]], type: "sine", gain: .45 },
  chime: { name: "တေးသံလေး", desc: "ညင်သာပြီး သာယာ", notes: [[523, 0, .22], [659, .18, .22], [784, .36, .22], [1047, .54, .4]], type: "triangle", gain: .5 },
  ding:  { name: "ဆိုင် ding", desc: "ဆိုင်ကောင်တာ ခေါင်းလောင်းလို", notes: [[1318, 0, .7], [1318, .8, .7]], type: "sine", gain: .5 },
  alarm: { name: "နှိုးစက်", desc: "ကျယ်လောင်၊ ဆူညံသောနေရာအတွက်", notes: [[960, 0, .14], [720, .16, .14], [960, .32, .14], [720, .48, .14], [960, .64, .14], [720, .8, .14]], type: "square", gain: .28 },
  siren: { name: "ဆိုင်ရင်း (siren)", desc: "အသံမြင့်ကြီး တက်ကျ", notes: [[600, 0, .5, 1200], [600, .55, .5, 1200], [600, 1.1, .5, 1200]], type: "sawtooth", gain: .22 },
  soft:  { name: "တိုးညင်းသံ", desc: "အသံမလွန်ကဲ", notes: [[440, 0, .5], [554, .35, .6]], type: "sine", gain: .4 },
};
let _audioCtx = null, _lastBeep = 0, _customAudio = null;

function soundOn() { return PREF.get("sound", "1") !== "0"; }
function setSound(on) { PREF.set("sound", on ? "1" : "0"); }
function soundVol() { const v = parseFloat(PREF.get("vol", "0.8")); return Number.isFinite(v) ? Math.min(1, Math.max(0.05, v)) : 0.8; }
function soundTone() { const t = PREF.get("tone", "bell"); return t === "custom" ? (PREF.get("custom_sound", "") ? "custom" : "bell") : (TONES[t] ? t : "bell"); }

// Browser များက အသံကို user တစ်ချက်နှိပ်ပြီးမှသာ ခွင့်ပြုသည်
function unlockAudio() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!_audioCtx) _audioCtx = new AC();
    if (_audioCtx.state === "suspended") _audioCtx.resume();
  } catch (_) {}
}
["pointerdown", "keydown", "touchstart"].forEach(ev => document.addEventListener(ev, unlockAudio, { passive: true }));

function playTone(name, vol) {
  vol = vol == null ? soundVol() : vol;
  try {
    if (name === "custom") {
      const src = PREF.get("custom_sound", "");
      if (!src) return playTone("bell", vol);
      if (!_customAudio || _customAudio._src !== src) { _customAudio = new Audio(src); _customAudio._src = src; }
      _customAudio.volume = vol; _customAudio.currentTime = 0;
      const p = _customAudio.play(); if (p && p.catch) p.catch(() => {});
      return;
    }
    unlockAudio();
    const c = _audioCtx, T = TONES[name] || TONES.bell;
    if (!c || c.state !== "running") return;
    T.notes.forEach(([f, t, d, f2]) => {
      const o = c.createOscillator(), g = c.createGain(), at = c.currentTime + t;
      o.type = T.type; o.frequency.setValueAtTime(f, at);
      if (f2) o.frequency.linearRampToValueAtTime(f2, at + d);
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(Math.max(0.001, T.gain * vol), at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, at + d + 0.05);
      o.connect(g); g.connect(c.destination); o.start(at); o.stop(at + d + 0.08);
    });
  } catch (_) {}
}
function vibrate(pattern) { try { if (PREF.get("vib", "1") !== "0" && navigator.vibrate) navigator.vibrate(pattern || [300, 120, 300, 120, 500]); } catch (_) {} }

// အော်ဒါအသစ်ဝင်လာသောအခါ ခေါ်သည် (ရွေးထားသော အသံ + တုန်ခါမှု)
function playBeep() {
  _lastBeep = Date.now();
  vibrate();
  if (!soundOn()) return;
  playTone(soundTone());
}
function previewTone(name) { playTone(name); }

// လက်ခံသည်အထိ ထပ်ခါထပ်ခါ မြည် (Admin page ဖွင့်ထားချိန်)
function nagCheck(n) {
  if (!(n > 0) || PREF.get("nag", "1") === "0" || !soundOn()) return;
  const gap = Math.max(15, parseInt(PREF.get("nag_sec", "60"), 10) || 60) * 1000;
  if (Date.now() - _lastBeep >= gap) { playBeep(); }
}

// Tab title တွင် စောင့်နေသော အော်ဒါအရေအတွက် (2) Orders ပုံစံ
function setTitleBadge(n, base) {
  document.title = (n > 0 ? "(" + n + ") " : "") + base;
  nagCheck(n);
}

// Telegram သို့ စမ်းသပ်မက်ဆေ့ချ် ပို့ကြည့်ရန် (မအောင်မြင်လျှင် apiFetch က အကြောင်းရင်းကို toast ပြမည်)
async function testTelegram() {
  try {
    await apiFetch("/api/admin/test-telegram", { method: "POST" });
    showToast("Telegram သို့ စမ်းသပ်မက်ဆေ့ချ် ပို့ပြီးပါပြီ ✅ Telegram ကို ကြည့်ပါ", 5000);
  } catch (_) { /* error ကို apiFetch က toast ပြပြီးသား */ }
}

// 9. ဖန်သားပြင် မပိတ်စေရန် (Wake Lock) — ဆိုင်မှာ tablet/ဖုန်းကို ထောင်ထားချိန် အသံမပျက်စေရန်
let _wake = null;
async function applyWakeLock() {
  try {
    if (PREF.get("wake", "0") !== "1") { if (_wake) { await _wake.release(); _wake = null; } return; }
    if (!("wakeLock" in navigator) || document.visibilityState !== "visible" || _wake) return;
    _wake = await navigator.wakeLock.request("screen");
    _wake.addEventListener("release", () => { _wake = null; });
  } catch (_) {}
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") applyWakeLock(); });

// 10. PWA (Home screen သို့ ထည့်နိုင်ရန်) + Service Worker သို့ key/API လိပ်စာ ပို့ပေးခြင်း
(function initPwa() {
  try {
    const h = document.head;
    if (!document.querySelector('link[rel="manifest"]')) { const l = document.createElement("link"); l.rel = "manifest"; l.href = "manifest.json"; h.appendChild(l); }
    if (!document.querySelector('meta[name="theme-color"]')) { const m = document.createElement("meta"); m.name = "theme-color"; m.content = "#0f172a"; h.appendChild(m); }
    if (!document.querySelector('link[rel="apple-touch-icon"]')) { const l = document.createElement("link"); l.rel = "apple-touch-icon"; l.href = "/icons/icon-180.png"; h.appendChild(l); }
  } catch (_) {}
})();
function syncSwConfig() {
  try {
    if (!("serviceWorker" in navigator)) return;
    navigator.serviceWorker.getRegistration().then(r => {
      const w = r && (r.active || r.waiting || r.installing);
      if (w) w.postMessage({ type: "cfg", cfg: { api: API_BASE, key: getAdminKey() } });
    }).catch(() => {});
  } catch (_) {}
}
window.addEventListener("load", () => { applyWakeLock(); syncSwConfig(); });


/* ===== ဖုန်းပိတ်ထားလည်း အော်ဒါ notification ရရန် — ဤဖုန်း မချိတ်ရသေးလျှင် တစ်ချက်နှိပ်ဖွင့်ခိုင်းသော bar ===== */
(function pushGuard() {
  const IOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const STANDALONE = (window.matchMedia && matchMedia("(display-mode: standalone)").matches) || navigator.standalone === true;
  const u8 = b => { const s = (b + "=".repeat((4 - b.length % 4) % 4)).replace(/-/g, "+").replace(/_/g, "/"); return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };
  async function subscribe() {
    const reg = await navigator.serviceWorker.register("sw.js");
    await navigator.serviceWorker.ready;
    const k = await apiFetch("/api/admin/push/key");
    const want = u8(k.publicKey);
    let sub = await reg.pushManager.getSubscription();
    if (sub) {
      const cur = sub.options && sub.options.applicationServerKey ? new Uint8Array(sub.options.applicationServerKey) : null;
      if (!cur || cur.length !== want.length || cur.some((v, i) => v !== want[i])) { await sub.unsubscribe(); sub = null; }
    }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: want });
    await apiFetch("/api/admin/push/subscribe", { method: "POST", body: JSON.stringify({ subscription: sub.toJSON(), label: (IOS ? "iPhone" : "Android/PC") }) });
    syncSwConfig();
  }
  function bar(html, onclick) {
    if (document.getElementById("pushBar")) return;
    const d = document.createElement("div"); d.id = "pushBar";
    d.style.cssText = "position:sticky;top:0;z-index:9999;background:#b45309;color:#fff;padding:10px 14px;font:600 13px/1.4 'Noto Sans Myanmar',sans-serif;display:flex;gap:10px;align-items:center;justify-content:space-between";
    d.innerHTML = '<span>' + html + '</span>' + (onclick ? '<button type="button" style="background:#fff;color:#b45309;border:0;border-radius:10px;padding:7px 12px;font:700 13px inherit;white-space:nowrap">ဖွင့်မည်</button>' : "");
    if (onclick) d.querySelector("button").onclick = onclick;
    document.body.insertBefore(d, document.body.firstChild);
  }
  async function check() {
    if (!getAdminKey || !getAdminKey()) return;
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
      if (IOS && !STANDALONE) bar("🔔 ဖုန်းပိတ်ထားလျှင် အသံမြည်ရန် — Safari ရဲ့ မျှဝေခလုတ် ⬆️ → “Add to Home Screen” လုပ်ပြီး Home Screen ထဲက App ကို ဖွင့်ပါ");
      return;
    }
    if (Notification.permission === "denied") { bar("🔕 Notification ပိတ်ထားသည် — ဖုန်း Settings → Apps → Chrome → Notifications ကို ဖွင့်ပါ"); return; }
    let sub = null;
    try { const r = await navigator.serviceWorker.getRegistration(); sub = r && r.pushManager ? await r.pushManager.getSubscription() : null; } catch (_) {}
    if (Notification.permission === "granted") { try { await subscribe(); } catch (_) {} if (sub) return; }   // ခွင့်ပြုပြီးသား — ကိုယ်တိုင် ပြန်ချိတ်
    if (sub) return;
    bar("🔔 ဤဖုန်းမှာ အော်ဒါ notification မချိတ်ရသေးပါ — ဖုန်းပိတ်ထားလျှင် အသံ/သတိပေးချက် မလာပါ", async () => {
      try {
        const p = await Notification.requestPermission();
        if (p !== "granted") return showToast("ခွင့်ပြုချက် မပေးထားပါ");
        await subscribe();
        const b = document.getElementById("pushBar"); if (b) b.remove();
        showToast("ဖုန်းသို့ အသိပေးချက် ချိတ်ပြီးပါပြီ ✅");
      } catch (e) { showToast("ချိတ်မရပါ: " + (e && e.message || e)); }
    });
    if (Notification.permission === "granted") { const b = document.getElementById("pushBar"); if (b) b.remove(); }
  }
  window.addEventListener("load", () => setTimeout(() => { check().catch(() => {}); }, 1200));
})();

// Admin App ထည့်လို့ရရန် Service Worker ကို စာမျက်နှာတိုင်းမှာ မှတ်ပုံတင်ထားသည်
window.addEventListener("load", () => { try { if ("serviceWorker" in navigator && /^https?:$/.test(location.protocol)) navigator.serviceWorker.register("sw.js").then(syncSwConfig).catch(() => {}); } catch (_) {} });


/* ===== လက်ဗွေ / Face ID (Passkey) ဖြင့် ဝင်ခြင်း ===== */
const PK_FLAG = "yns_pk_on";
const _b64 = {
  enc(buf) { const b = new Uint8Array(buf); let s = ""; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); },
  dec(s) { s = String(s).replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); },
};
function pkAvailable() { return !!(window.PublicKeyCredential && navigator.credentials && /(^|\.)myintharchickenbbq\.shop$/.test(location.hostname)); }
function pkEnabled() { try { return localStorage.getItem(PK_FLAG) === "1"; } catch (_) { return false; } }
async function pkLogin() {
  const o = await (await fetch(API_BASE + "/api/passkey/login-options")).json();
  if (!o.ok) throw new Error(o.error || "options");
  let sid = ""; try { sid = localStorage.getItem("yns_pk_id") || ""; } catch (_) {}
  const cred = await navigator.credentials.get({ publicKey: { challenge: _b64.dec(o.challenge), rpId: o.rpId, userVerification: "required", timeout: 60000,
    ...(sid ? { allowCredentials: [{ type: "public-key", id: _b64.dec(sid), transports: ["internal", "hybrid"] }] } : {}) } });
  const r = cred.response;
  const res = await fetch(API_BASE + "/api/passkey/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
    id: cred.id, clientDataJSON: _b64.enc(r.clientDataJSON), authenticatorData: _b64.enc(r.authenticatorData), signature: _b64.enc(r.signature) }) });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || !d.ok) throw new Error(d.error || ("Server " + res.status));
  localStorage.setItem(ADMIN_KEY_STORAGE, d.key);
  try { localStorage.setItem(ME_STORAGE, JSON.stringify({ role: d.role || "owner", shop: d.shop || null })); } catch (_) {}
  setViewShop("");
  return d.key;
}
async function pkRegister(label) {
  if (!pkAvailable()) throw new Error("ဤ browser/လိပ်စာတွင် လက်ဗွေ မပံ့ပိုးပါ (myintharchickenbbq.shop မှ ဖွင့်ပါ)");
  const o = await apiFetch("/api/admin/passkey/options");
  const cred = await navigator.credentials.create({ publicKey: {
    rp: { name: "YNS Kitchen", id: o.rpId }, user: { id: _b64.dec(o.userId), name: o.label, displayName: o.label },
    challenge: _b64.dec(o.challenge), pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "required", requireResidentKey: true, userVerification: "required" },
    attestation: "none", timeout: 60000 } });
  const r = cred.response;
  if (!r.getPublicKey || !r.getAuthenticatorData) throw new Error("ဤ browser အဟောင်းလွန်းသည် — Chrome/Safari အသစ်ကို သုံးပါ");
  await apiFetch("/api/admin/passkey/register", { method: "POST", body: JSON.stringify({
    id: cred.id, clientDataJSON: _b64.enc(r.clientDataJSON), authenticatorData: _b64.enc(r.getAuthenticatorData()), publicKey: _b64.enc(r.getPublicKey()), label: label || "" }) });
  try { localStorage.setItem(PK_FLAG, "1"); localStorage.setItem("yns_pk_id", cred.id); } catch (_) {}
}


/* ===== ငှားရမ်းခ သက်တမ်း သတိပေး bar ===== */
(function subBar() {
  window.addEventListener("load", () => setTimeout(() => {
    try {
      const me = getMe(); const sb = me && me.sub; if (!sb || me.staff) return;
      if (!["due_soon", "grace", "expired"].includes(sb.state) || document.getElementById("subBar")) return;
      const txt = sb.state === "expired" ? "⛔ သက်တမ်းကုန်ပြီး ဆိုင်ပိတ်ထားသည်" : sb.state === "grace" ? "⚠️ သက်တမ်းကုန်ပြီ — ခွင့်ပေးကာလ ကုန်ခါနီး" : "⏰ သက်တမ်း " + sb.days_left + " ရက်သာ ကျန်ပါတော့သည်";
      const d = document.createElement("div"); d.id = "subBar";
      d.style.cssText = "position:sticky;top:0;z-index:9998;background:" + (sb.state === "due_soon" ? "#B45309" : "#B42318") + ";color:#fff;padding:9px 14px;font:700 12.5px/1.4 'Noto Sans Myanmar',sans-serif;display:flex;gap:10px;align-items:center;justify-content:space-between";
      d.innerHTML = "<span>" + txt + "</span><a href='settings.html#plan' style='background:#fff;color:#7f1d1d;border-radius:9px;padding:6px 11px;text-decoration:none;white-space:nowrap'>ကြေးပေးမည်</a>";
      document.body.insertBefore(d, document.body.firstChild);
    } catch (_) {}
  }, 800));
})();
