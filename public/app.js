// ============================================================
// MERLIN'S DISH -- LIFF ORDERING APP
// ============================================================
// This is a plain JavaScript single-page app (no build step, no
// framework) so it can be edited directly on GitHub like the rest
// of the bot. It talks to the same Express server as the LINE bot
// (see server.js for the /api/* routes this file calls).
//
// ONE THING TO EDIT: paste your real LIFF ID below once you've
// created it in the LINE Developers Console (see README).
// ============================================================

const LIFF_ID = "2011487934-vA458ABe";

let MENU = [];
let CATEGORIES = [];
let PASTA_OPTIONS = [];
let SIZE_OPTIONS = [];
let ANNOUNCEMENT = null;
let SHOP_INFO = {};
let LINE_USER_ID = null;
let LINE_DISPLAY_NAME = "";
let SAVED_PROFILE = null; // { name, phone, location, addressText, addressNote } remembered against this LINE account

// Where this customer came from (e.g. ?src=gnew on the new Grab customer card, ?src=gback on the return card, ?src=ig
// on Instagram). Read once, kept for the session, and sent with the order. LIFF may hand the query over in liff.state.
const CARD_SOURCES = ["gnew", "gback"]; // must match GRAB_CARD_SOURCES in server.js
function entrySource() {
  try {
    const saved = sessionStorage.getItem("entrySrc");
    if (saved) return saved;
  } catch (e) { /* storage blocked, read it fresh below */ }
  let src = "";
  try {
    const q = new URLSearchParams(location.search);
    src = q.get("src") || "";
    if (!src && q.get("liff.state")) src = new URLSearchParams(String(q.get("liff.state")).replace(/^\//, "").replace(/^\?/, "")).get("src") || "";
  } catch (e) { /* no source, fine */ }
  src = String(src).toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 12);
  try { if (src) sessionStorage.setItem("entrySrc", src); } catch (e) { /* skip */ }
  return src;
}

// cart: lineId -> { itemId, name, price, qty, pastaChoice, sizeChoice }
let cart = {};

let timing = "ASAP";
// Pre-order date/time, picked via the calendar + dropdown on the delivery
// screen. Both are set once the customer picks a date and the slots load;
// scheduleTime resets whenever scheduleDate changes since valid times
// depend on the date.
let scheduleDate = null; // "YYYY-MM-DD"
let scheduleTime = null; // "HH:mm"
let deliveryLocation = null; // { lat, lng } or null
let fulfilment = "DELIVERY"; // or "PICKUP" (Sathorn only)
let manualAddress = "";
let needsManualFee = null; // true/false/null (unknown yet) -- only true beyond the flat-rate tiers (>10km)
let confirmedDeliveryFee = 0; // auto-set for 0-5km tiers, or set once Merlin's Dish replies for a >5km order
let feeRequestId = null; // sent back with the final order so the server can verify the fee itself
let distanceKm = null;

// ---------- delivery fee tiers ----------
// 0-2km: free when the food total (after promos and rewards) reaches the
// minimum spend, otherwise a small flat fee. 2-5km: flat ฿50 whatever the
// spend. 5-7.5km: flat ฿120. 7.5-10km: flat ฿180. >10km: manual confirmation by Merlin's Dish. The minimum spend and
// small fee come from the server (/api/shop-info), so a change in Railway
// variables reaches the app with no code edit. Mirrors server.js.
function freeDeliveryMin() {
  return SHOP_INFO.freeDeliveryMin != null ? SHOP_INFO.freeDeliveryMin : 300;
}
function smallOrderFee() {
  return SHOP_INFO.smallOrderFee != null ? SHOP_INFO.smallOrderFee : 30;
}
// The three flat zone fees come from the server (/api/shop-info zoneFees). If they are missing the old numbers are used.
function zoneFee(key, fallback) {
  const z = SHOP_INFO && SHOP_INFO.zoneFees;
  return z && z[key] != null && Number.isFinite(Number(z[key])) ? Number(z[key]) : fallback;
}
function computeDeliveryFee(km, foodTotal) {
  if (km <= 2) {
    const fee = foodTotal >= freeDeliveryMin() ? 0 : smallOrderFee();
    return { fee, manual: false, label: fee === 0 ? "FREE (within 2km)" : `฿${fee} (under ฿${freeDeliveryMin()})` };
  }
  if (km <= 5) return { fee: zoneFee("zone2to5", 50), manual: false, label: `฿${zoneFee("zone2to5", 50)} (2-5km)` };
  if (km <= 7.5) return { fee: zoneFee("zone5to75", 120), manual: false, label: `฿${zoneFee("zone5to75", 120)} (5-7.5km)` };
  if (km <= 10) return { fee: zoneFee("zone75to10", 180), manual: false, label: `฿${zoneFee("zone75to10", 180)} (7.5-10km)` };
  return { fee: null, manual: true, label: null };
}

// The fee shown and charged right now. Within 0-5km it follows the cart, so
// it is recalculated every time; for manual fees (over 5km or a typed
// address) it is the amount Merlin's Dish confirmed.
function currentDeliveryFee() {
  if (fulfilment === "PICKUP") return 0;
  if (!needsManualFee && distanceKm != null) {
    return computeDeliveryFee(distanceKm, cartTotal()).fee;
  }
  return confirmedDeliveryFee;
}

// Cart screen hint, before the customer has picked a location.
function updateCartDeliveryHint() {
  const el = document.getElementById("cart-delivery-hint");
  if (!el) return;
  const total = cartTotal();
  const min = freeDeliveryMin();
  if (total === 0) {
    el.classList.add("hidden");
    return;
  }
  el.classList.remove("hidden");
  el.textContent =
    total >= min
      ? "🎉 You've unlocked free delivery within 2km"
      : `Add ฿${min - total} more for free delivery within 2km (otherwise ฿${smallOrderFee()})`;
}
let addressNote = "";
let paymentMethod = "bank";
let slipFile = null;

// ---------- loyalty / free pasta reward ----------
// ---------- loyalty / reward ladder ----------
const TIER_LOW = 5;
const TIER_HIGH = 10;
const REWARD_LINE_ID = "__reward__"; // reserved cart key, never a real menu id
let loyaltyState = null; // last /api/customer-lookup response, or null before first lookup
let redeemChosen = false; // customer ticked the reward checkbox
let redeemTier = null; // 5 | 10 -- which tier is being redeemed, when eligible for both
let selectedRewardDishId = null; // tier 10 only -- which dish from the dropdown
let selectedRewardPastaId = "rigatoni"; // only relevant if that dish requiresPasta
let lastLookedUpPhone = "";
let lastLookupKey = ""; // phone digits + first name of the last lookup, so we only ask the server when one of them changes
let lookupTimer = null;

// ---------- small formatting helpers ----------

function digitsOnly(str) {
  return (str || "").replace(/\D/g, "");
}

function formatDateDDMMYYYY(isoDate) {
  const [y, m, d] = isoDate.split("-");
  return `${d}/${m}/${y}`;
}

// ---------- screen navigation ----------

function showScreen(id) {
  document.querySelectorAll(".screen").forEach((el) => el.classList.remove("active"));
  document.getElementById(id).classList.add("active");
  window.scrollTo(0, 0);
  if (id === "delivery-screen") renderLocationResult();
}

function showToast(message, isError) {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.classList.toggle("toast-error", !!isError);
  toast.classList.remove("hidden");
  setTimeout(() => toast.classList.add("hidden"), isError ? 5000 : 3500);
}

function flashInvalid(elementId) {
  const el = document.getElementById(elementId);
  el.classList.add("flash-invalid");
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  setTimeout(() => el.classList.remove("flash-invalid"), 1600);
}

// ---------- personalisation (remembered per LINE account) ----------

// Asks the server who this LINE user is (it verifies the LIFF access token
// with LINE) and what they last told us. Never blocks the menu: any failure
// just means no greeting and no prefill.
async function loadSavedProfile() {
  try {
    if (typeof liff === "undefined" || !LINE_USER_ID) {
      showGreeting();
      return;
    }
    const token = liff.getAccessToken();
    if (!token) { showGreeting(); return; }
    // Where the customer came from (e.g. ?src=ig on the Instagram link). LIFF may hand the query over inside liff.state.
    let src = "";
    try {
      const q = new URLSearchParams(location.search);
      src = q.get("src") || "";
      if (!src && q.get("liff.state")) src = new URLSearchParams(String(q.get("liff.state")).replace(/^\//, "").replace(/^\?/, "")).get("src") || "";
    } catch (e) { /* no source, fine */ }
    const res = await fetch(`/api/me${src ? `?src=${encodeURIComponent(src)}` : ""}`, { headers: { Authorization: `Bearer ${token}` } });
    const data = await res.json();
    if (data && data.known) {
      SAVED_PROFILE = {
        name: data.name || "",
        phone: data.phone || "",
        location: data.location || null,
        addressText: data.addressText || "",
        addressNote: data.addressNote || "",
      };
    }
    if (data && data.displayName) LINE_DISPLAY_NAME = data.displayName;
  } catch (err) {
    console.error("Couldn't load saved details:", err);
  }
  showGreeting();
  applySavedProfile();
}

// "Hello Lily!" as the first line of the page. Uses the name they gave us at
// checkout, falling back to their LINE display name on a first visit.
function showGreeting() {
  const el = document.getElementById("greeting");
  if (!el) return;
  const full = (SAVED_PROFILE && SAVED_PROFILE.name) || LINE_DISPLAY_NAME || "";
  const first = full.trim().split(/\s+/)[0];
  if (!first) { el.classList.add("hidden"); return; }
  el.textContent = `Hello ${first}! 👋`;
  el.classList.remove("hidden");
}

// Big "Hello Lily!" card that fades away by itself after 3 seconds. The
// smaller greeting in the header stays on screen afterwards.
function showWelcomePopup() {
  const full = (SAVED_PROFILE && SAVED_PROFILE.name) || LINE_DISPLAY_NAME || "";
  const first = full.trim().split(/\s+/)[0];
  if (!first) return;
  const pop = document.getElementById("welcome-pop");
  document.getElementById("welcome-pop-title").textContent = `Hello ${first}! 👋`;
  document.getElementById("welcome-pop-sub").textContent = SAVED_PROFILE ? "Welcome back to Merlin's Dish" : "Welcome to Merlin's Dish";
  pop.classList.add("show");
  const hide = () => pop.classList.remove("show");
  pop.addEventListener("click", hide, { once: true });
  setTimeout(hide, 3000);
}

// Fills the contact fields and the rider note from what we remembered.
// Only fills empty fields, so anything the customer typed is never overwritten.
function applySavedProfile() {
  if (!SAVED_PROFILE) return;
  const setIfEmpty = (id, value) => {
    const el = document.getElementById(id);
    if (el && value && !el.value.trim()) el.value = value;
  };
  setIfEmpty("cart-name-input", SAVED_PROFILE.name);
  setIfEmpty("cart-phone-input", SAVED_PROFILE.phone);
  setIfEmpty("address-note", SAVED_PROFILE.addressNote);
  setIfEmpty("manual-address", SAVED_PROFILE.addressText);
  const savedHint = document.getElementById("cart-saved-hint");
  if (savedHint) savedHint.classList.remove("hidden");
  updateCheckoutEnabled();
  if (typeof updateCheckRewardEnabled === "function") updateCheckRewardEnabled();
}

// Puts the pin on the last delivery address. Returns true if it did, so the
// caller can skip jumping to the phone's GPS instead.
function applySavedLocation() {
  if (!SAVED_PROFILE || !SAVED_PROFILE.location || deliveryLocation || !map || !mapMarker) return false;
  const { lat, lng } = SAVED_PROFILE.location;
  map.setView([lat, lng], 16);
  mapMarker.setLatLng([lat, lng]);
  setDeliveryLocation(lat, lng);
  if (SAVED_PROFILE.addressText) manualAddress = SAVED_PROFILE.addressText;
  const txt = document.getElementById("saved-address-text");
  txt.textContent = SAVED_PROFILE.addressText || "";
  txt.classList.toggle("hidden", !SAVED_PROFILE.addressText);
  document.getElementById("saved-address-hint").classList.remove("hidden");
  document.getElementById("drag-hint").classList.add("hidden");
  return true;
}

// ---------- LINE OA links ----------
// "Contact us" sits quietly at the foot of the menu, and a one line "Add us on LINE" sits under the confirmation
// button. Both point at the Official Account (LINE_OA_URL on the server) and stay hidden until that is set. The
// confirmation line is skipped for customers already inside LINE, since they reached the app through the OA.
function setupLineLinks() {
  const url = SHOP_INFO && SHOP_INFO.oaUrl;
  if (!url) return;
  document.getElementById("contact-us-btn").href = url;
  document.getElementById("menu-foot").classList.remove("hidden");
  if (!LINE_USER_ID) {
    document.getElementById("line-news-btn").href = url;
    document.getElementById("line-news").classList.remove("hidden");
  }
}

// ---------- startup ----------

async function init() {
  // The menu does not depend on LINE sign-in, so start fetching it now instead of after liff.init.
  const dataPromise = Promise.all([
    fetch("/api/menu").then((r) => r.json()),
    fetch("/api/shop-info").then((r) => r.json()),
  ]);
  dataPromise.catch(() => {});
  try {
    await liff.init({ liffId: LIFF_ID });
    if (liff.isLoggedIn()) {
      const profile = await liff.getProfile();
      LINE_USER_ID = profile.userId;
      LINE_DISPLAY_NAME = profile.displayName || "";
    }
  } catch (err) {
    console.error("LIFF init failed (continuing anyway for browser testing):", err);
  }

  // Not signed in to LINE (e.g. opened from Instagram): count the visit anonymously, once per browser session.
  if (!LINE_USER_ID) {
    try {
      if (!sessionStorage.getItem("openLogged")) {
        sessionStorage.setItem("openLogged", "1");
        const src = new URLSearchParams(location.search).get("src") || "";
        fetch(`/api/app-open${src ? `?src=${encodeURIComponent(src)}` : ""}`, { method: "POST", keepalive: true }).catch(() => {});
      }
    } catch (e) { /* storage blocked, skip */ }
  }

  try {
    const [menuRes, shopRes] = await dataPromise;
    MENU = menuRes.items;
    AGE_CONSENT_TEXT = menuRes.ageConsentText || "";
    CATEGORIES = menuRes.categories;
    PASTA_OPTIONS = menuRes.pastaOptions;
    SIZE_OPTIONS = menuRes.sizeOptions;
    ANNOUNCEMENT = menuRes.announcement || null;
    SHOP_INFO = shopRes;
    setupLineLinks();
    setupBranches();
    // Keep the delivery wording in the static page in step with the server's numbers.
    const dfNote = document.getElementById("free-delivery-note");
    if (dfNote) {
      dfNote.innerHTML = `
        <div class="rate-cell rate-free"><span>Within 2km</span><strong>Free*</strong></div>
        <div class="rate-cell"><span>2-5km</span><strong>฿${zoneFee("zone2to5", 50)}</strong></div>
        <div class="rate-cell"><span>5-7.5km</span><strong>฿${zoneFee("zone5to75", 120)}</strong></div>
        <div class="rate-cell"><span>7.5-10km</span><strong>฿${zoneFee("zone75to10", 180)}</strong></div>`;
      const foot = document.getElementById("rate-foot");
      if (foot) foot.textContent = `*Free on orders over ฿${freeDeliveryMin()}, or ฿${smallOrderFee()} flat`;
    }
    const dfLi = document.getElementById("direct-free-delivery-li");
    if (dfLi) dfLi.textContent = `🚚 Free delivery within 2km`;
  } catch (err) {
    console.error(err);
    showToast("Couldn't load the menu. Please reopen the app.");
    return;
  }

  renderCategoryTabs();
  renderItemList();
  renderIntroCard();
  wireStaticEvents();
  await loadSavedProfile();
  if (ANNOUNCEMENT) {
    showAnnouncementScreen();
  } else if (SHOW_DIRECT_ORDER_POPUP) {
    showDirectOrderScreen();
  } else {
    showScreen("menu-screen");
    showWelcomePopup();
  }
}

// Shown instead of the usual "why order direct" pop-up whenever an
// announcement is active (set by texting "announce ..." into the private
// group) -- e.g. a promo campaign or a new-menu-item notice. Fully replaces
// the normal entrance screen for as long as the announcement is live.
function showAnnouncementScreen() {
  document.getElementById("announcement-headline").textContent = ANNOUNCEMENT.headline;
  document.getElementById("announcement-body").textContent = ANNOUNCEMENT.body;
  document.getElementById("announcement-dates").textContent = ANNOUNCEMENT.dateRangeDisplay || "";
  showScreen("announcement-screen");
  const goToMenu = () => showScreen("menu-screen");
  document.getElementById("announcement-close").addEventListener("click", goToMenu, { once: true });
  document.getElementById("announcement-continue").addEventListener("click", goToMenu, { once: true });
}

// Shown once per app open, as its own screen between the loading screen and
// the menu -- closing it (X or the continue button) moves on to the menu
// screen where ordering actually happens.
function showDirectOrderScreen() {
  showScreen("direct-order-screen");
  const goToMenu = () => showScreen("menu-screen");
  document.getElementById("direct-order-modal-close").addEventListener("click", goToMenu, { once: true });
  document.getElementById("direct-order-modal-continue").addEventListener("click", goToMenu, { once: true });
}


// ---------- Welcome card for new visitors from Instagram and ads ----------
// Only people who arrive through the Instagram link (?src=ig) or a Meta ad (?src=ad, ad2 ...) see it. LINE, the Grab
// thank you cards, the LINE rich menu and plain web visits never do. It adds no step: it explains Merlin's in a few
// lines and shows three dishes to start with. Tapping one scrolls the menu to that dish's normal card and flashes it.
// To change the three picks, edit INTRO_PICKS. A pick that is not on the menu or is sold out is skipped.
const INTRO_PICKS = [
  { name: "Polished Pork Bolognese", tag: "Classic for a Reason", bg: "#FBF8F2", fg: "#95171A" },
  { name: "Red Wine Beef Stew", tag: "It's Bourguignon Baby", bg: "#00D2D3", fg: "#1A1210" },
  { name: "Braised Lamb Shank", tag: "Tender Enough for a Spoon", bg: "#FBF8F2", fg: "#1A1210" },
];
function introAudience(src) { return src === "ig" || /^ad\d*$/.test(src); }
function renderIntroCard() {
  const card = document.getElementById("intro-card");
  if (!card) return;
  try { if (!introAudience(entrySource()) || sessionStorage.getItem("introClosed")) return; } catch (e) { return; }
  const wrap = document.getElementById("intro-picks");
  wrap.innerHTML = "";
  INTRO_PICKS.forEach((p) => {
    const dish = MENU.find((d) => d.name === p.name && d.available);
    if (!dish) return;
    const b = document.createElement("button");
    b.type = "button";
    b.className = "intro-pick";
    b.innerHTML = `<span class="intro-pick-photo">${dish.image ? `<img class="intro-pick-img" src="${String(dish.image).replace("/upload/", "/upload/w_400,h_400,c_fill,q_auto,f_auto/")}" alt="" />` : `<span class="intro-pick-img">🍽️</span>`}<span class="intro-pick-tag"></span></span><span class="intro-pick-name"></span><span class="intro-pick-price">฿${dish.price}</span>`;
    const tg = b.querySelector(".intro-pick-tag");
    tg.textContent = p.tag; tg.style.background = p.bg; tg.style.color = p.fg;
    b.querySelector(".intro-pick-name").textContent = dish.name;
    b.addEventListener("click", () => {
      const el = document.querySelector(`.item-card[data-dish="${dish.id}"]`);
      if (!el) return;
      const target = () => Math.max(0, el.getBoundingClientRect().top + window.scrollY - 300); // leaves room under the sticky tabs
      window.scrollTo({ top: target(), behavior: "smooth" });
      // Some in-app browsers skip smooth scrolling, so if it has not arrived shortly, jump there.
      setTimeout(() => { if (Math.abs(el.getBoundingClientRect().top - 300) > 80) window.scrollTo({ top: target(), behavior: "auto" }); }, 900);
      el.classList.remove("intro-flash"); void el.offsetWidth; el.classList.add("intro-flash");
    });
    wrap.appendChild(b);
  });
  if (!wrap.children.length) return; // nothing to point at, so say nothing
  document.getElementById("intro-menu").addEventListener("click", () => {
    const list = document.getElementById("item-list");
    if (list) window.scrollTo({ top: Math.max(0, list.getBoundingClientRect().top + window.scrollY - 130), behavior: "smooth" });
  });
  document.getElementById("intro-close").addEventListener("click", () => {
    card.classList.add("hidden");
    try { sessionStorage.setItem("introClosed", "1"); } catch (e) { /* skip */ }
  }, { once: true });
  card.classList.remove("hidden");
}

// ---------- menu rendering ----------

// Entrance "Why order direct?" pop-up is switched off while the two entry
// links (Instagram and LINE) are being finalised. Set to true to bring it back.
const SHOW_DIRECT_ORDER_POPUP = false;

function renderCategoryTabs() {
  const nav = document.getElementById("category-tabs");
  nav.innerHTML = "";
  CATEGORIES.forEach((cat) => {
    const btn = document.createElement("button");
    btn.className = "cat-tab";
    // Emoji on top, short name underneath, so every category fits on screen.
    const m = String(cat.label).match(/^(\S+)\s+(.*)$/);
    const icon = document.createElement("span");
    icon.className = "cat-tab-icon";
    icon.textContent = m ? m[1] : "";
    const name = document.createElement("span");
    name.className = "cat-tab-name";
    name.textContent = cat.id === "mains" ? "Mains" : m ? m[2] : cat.label;
    btn.append(icon, name);
    btn.dataset.cat = cat.id;
    btn.addEventListener("click", () => {
      const section = document.getElementById(`section-${cat.id}`);
      if (!section) return;
      const navHeight = document.getElementById("category-tabs").offsetHeight;
      const top = section.getBoundingClientRect().top + window.scrollY - navHeight - 8;
      window.scrollTo({ top, behavior: "smooth" });
    });
    nav.appendChild(btn);
  });
  setActiveTab(CATEGORIES[0] && CATEGORIES[0].id);
}

function setActiveTab(catId) {
  document.querySelectorAll(".cat-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.cat === catId);
  });
}

// One continuous scrolling list, sectioned by category, instead of
// swiping between separate category screens.
function renderItemList() {
  const list = document.getElementById("item-list");
  list.innerHTML = "";

  CATEGORIES.forEach((cat) => {
    const items = MENU.filter((d) => d.category === cat.id);
    if (items.length === 0) return;

    const heading = document.createElement("h2");
    heading.className = "category-heading";
    heading.id = `section-${cat.id}`;
    heading.textContent = cat.label;
    list.appendChild(heading);

    // Items sharing a "group" in this category (for example Coke Original and Coke Zero Zero) show as one card.
    // The group card sits where its first item sits, and its sheet adds the flavour the customer picks.
    const groupCount = new Map();
    items.forEach((d) => { if (d.group) groupCount.set(d.group, (groupCount.get(d.group) || 0) + 1); });
    const done = new Set();
    items.forEach((dish) => {
      if (dish.group && groupCount.get(dish.group) > 1) {
        if (done.has(dish.group)) return;
        done.add(dish.group);
        list.appendChild(buildItemCard(groupDish(dish.group, items.filter((d) => d.group === dish.group))));
      } else {
        list.appendChild(buildItemCard(dish));
      }
    });
  });

  setupSectionScrollSpy();
}

// Highlights the matching tab as its section scrolls into view.
function setupSectionScrollSpy() {
  const sections = CATEGORIES.map((c) => document.getElementById(`section-${c.id}`)).filter(Boolean);
  if (!sections.length || !("IntersectionObserver" in window)) return;
  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          const catId = entry.target.id.replace("section-", "");
          setActiveTab(catId);
        }
      });
    },
    { rootMargin: "-30% 0px -60% 0px" }
  );
  sections.forEach((el) => observer.observe(el));
}

// Grab-style card: text on the left, a large photo on the right with the
// add control sitting on the photo corner. Dishes with no choices (Bacon
// Steak, soups, Tuscan Pork Braise, extras, drinks) add straight from the
// photo button. Dishes that need a size or pasta open the option sheet.
const DESCRIPTION_SEE_MORE_CHARS = 70;

function dishCartQty(dishId) {
  return cartLines().filter((l) => l.itemId === dishId).reduce((n, l) => n + l.qty, 0);
}

// A stand-in card for several items shown under one name. Each member stays a real menu item, so stock,
// sold out, prices, promos and the books all keep working per item.
function groupDish(name, members) {
  const open = members.filter((m) => m.available);
  const pick = open.find((m) => m.image) || members.find((m) => m.image) || members[0];
  return {
    id: `group:${name}`,
    name,
    price: Math.min(...members.map((m) => m.price)),
    image: pick.image || null,
    description: members.map((m) => m.name).join("<br>"), // small line under the headline so customers see there are options
    badge: null,
    available: open.length > 0,
    remaining: null,
    promoPercentOff: null,
    groupMembers: members,
  };
}

function buildItemCard(dish) {
  const card = document.createElement("div");
  card.className = "item-card" + (!dish.available ? " unavailable" : "");
  card.dataset.dish = dish.id;

  const isGroup = !!dish.groupMembers;
  const groupQty = () => dish.groupMembers.reduce((n, m) => n + dishCartQty(m.id), 0);
  const needsChoice = isGroup || !!(dish.requiresSize || dish.requiresPasta || dish.offersNoodles);

  let stockNote = "";
  if (!dish.available) {
    stockNote = `<p class="sold-out-note">Sold out today</p>`;
  } else if (dish.remaining === 1) {
    // Only the very last portion is announced: customers should not see how much stock there is until it is nearly gone.
    stockNote = `<p class="stock-note">Only 1 left</p>`;
  }

  const priceTag = (basePrice) => {
    if (isGroup) return `<p class="item-price">${dish.groupMembers.some((m) => m.price !== basePrice) ? "from " : ""}฿${basePrice}</p>`;
    if (dish.promoPercentOff == null || !dish.promoIsItemSpecific) return `<p class="item-price">฿${basePrice}</p>`;
    return `<p class="item-price"><span class="item-price-was">฿${basePrice}</span> ฿${promoPrice(dish, basePrice)} <span class="item-promo-badge">${dish.promoPercentOff}% off</span></p>`;
  };

  const img = dish.image
    ? `<img class="item-img" src="${dish.image}" alt="${dish.name}" loading="lazy" />`
    : `<div class="item-img placeholder">🍽️</div>`;

  const longDesc = !dish.groupMembers && dish.description && dish.description.length > DESCRIPTION_SEE_MORE_CHARS;

  card.innerHTML = `
    <div class="item-photo">${img}</div>
    <div class="item-body">
      ${dish.badge ? `<p class="item-badge">${dish.badge}</p>` : ""}
      <h3>${dish.name}</h3>
      ${dish.description ? `<p class="item-description${longDesc ? " clamped" : ""}">${dish.description}</p>` : ""}
      ${stockNote}
      <div class="item-foot">
        ${priceTag(dish.price)}
        ${longDesc ? `<button type="button" class="see-more-btn">See more</button>` : ""}
      </div>
    </div>
    <div class="item-control"></div>
  `;

  const desc = card.querySelector(".item-description");
  const seeMore = card.querySelector(".see-more-btn");
  if (seeMore) {
    seeMore.addEventListener("click", () => {
      const open = desc.classList.toggle("clamped") === false;
      seeMore.textContent = open ? "See less" : "See more";
    });
  }

  const control = card.querySelector(".item-control");
  card._renderControl = () => {
    const qty = isGroup ? groupQty() : dishCartQty(dish.id);
    if (!dish.available) {
      control.innerHTML = "";
      return;
    }
    if (needsChoice) {
      control.innerHTML = `<button type="button" class="add-circle" aria-label="Choose options for ${dish.name}">+${qty > 0 ? `<span class="add-badge">${qty}</span>` : ""}</button>`;
      control.querySelector(".add-circle").addEventListener("click", () => (isGroup ? openGroupSheet(dish) : openOptionSheet(dish)));
      return;
    }
    if (qty === 0) {
      control.innerHTML = `<button type="button" class="add-circle" aria-label="Add ${dish.name}">+</button>`;
      control.querySelector(".add-circle").addEventListener("click", () => addSimpleItem(dish));
    } else {
      control.innerHTML = `
        <div class="photo-stepper">
          <button type="button" class="minus" aria-label="Remove one">−</button>
          <span class="qty">${qty}</span>
          <button type="button" class="plus" aria-label="Add one">+</button>
        </div>`;
      control.querySelector(".minus").addEventListener("click", () => {
        if (!cart[dish.id]) return;
        cart[dish.id].qty -= 1;
        if (cart[dish.id].qty <= 0) delete cart[dish.id];
        updateCartBar();
      });
      control.querySelector(".plus").addEventListener("click", () => addSimpleItem(dish));
    }
  };
  card._renderControl();
  return card;
}

function promoPrice(dish, basePrice) {
  if (dish.promoPercentOff == null) return basePrice;
  return Math.round(basePrice * (1 - dish.promoPercentOff / 100));
}

function addSimpleItem(dish) {
  const existingQty = cart[dish.id] ? cart[dish.id].qty : 0;
  const max = dish.remaining != null ? dish.remaining : Infinity;
  if (existingQty >= max) {
    showToast(`Only ${max} of "${dish.name}" left`);
    return;
  }
  addToCart(dish.id, dish.id, dish.name, promoPrice(dish, dish.price), 1, null, undefined, dish.price);
  showToast(`Added 1x ${dish.name}`);
}

// Re-draws every card's add control so the photo badges and steppers
// always match the cart (called from updateCartBar).
function refreshCardControls() {
  document.querySelectorAll(".item-card").forEach((c) => c._renderControl && c._renderControl());
}

// ---------- option sheet (size / pasta, second step) ----------

// Puts one dish's noodles in the order Lily set for it: Recommended first, then her arranged order, then the main list order.
function orderForDish(dish, rows) {
  const rec = dish.noodleRecommend || [];
  const arranged = dish.noodleOrder || [];
  const rank = (id) => { const i = arranged.indexOf(id); return i < 0 ? 1e6 : i; };
  return rows
    .map((x, n) => ({ ...x, n, recommended: rec.includes(x.pasta.id) }))
    .sort((a, b) => (b.recommended - a.recommended) || (rank(a.pasta.id) - rank(b.pasta.id)) || a.n - b.n);
}

// Noodles for a pasta dish's compulsory choice: hidden ones and the ones this dish skips are left out.
function pastaChoices(dish) {
  const skip = dish.noodleSkip || [];
  return orderForDish(dish, PASTA_OPTIONS.filter((p) => !p.hideInPasta && !skip.includes(p.id)).map((p) => ({ pasta: p })));
}

// Optional noodle pairings for a main or soup: each noodle is sold as its own item in the Extras category.
function noodleChoices(dish) {
  if (!dish.offersNoodles || dish.requiresPasta) return [];
  const extras = MENU.filter((d) => d.category === "extras");
  const extraFor = (p) => extras.find((d) => d.id === `extra_${p.id}`) || extras.find((d) => d.name.toLowerCase().replace(/\(extra\)/, "").trim().startsWith(p.name.toLowerCase()));
  const skip = dish.noodleSkip || [];
  return orderForDish(dish, PASTA_OPTIONS.map((p) => ({ pasta: p, item: extraFor(p) })).filter((x) => x.item && !x.pasta.hideInPairing && !skip.includes(x.pasta.id)));
}

function openOptionSheet(dish) {
  closeOptionSheet();
  const isSize = !!dish.requiresSize;
  const hasPrimary = isSize || !!dish.requiresPasta;
  const pastaRows = dish.requiresPasta ? pastaChoices(dish) : [];
  const recById = new Map(pastaRows.map((x) => [x.pasta.id, x.recommended]));
  const options = isSize ? SIZE_OPTIONS : hasPrimary ? pastaRows.map((x) => x.pasta) : [];
  const label = isSize ? "Choose serving size" : "Choose your pasta";
  const soldOutIds = dish.unavailableVariants || [];
  const noodles = noodleChoices(dish);
  let selectedId = null;
  if (isSize) {
    const firstOpen = options.find((o) => !soldOutIds.includes(o.id));
    selectedId = firstOpen ? firstOpen.id : null;
  }
  let noodleId = null; // optional, tapping the chosen one again clears it
  let qty = 1;

  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.id = "option-sheet";
  overlay.innerHTML = `
    <div class="sheet-panel" role="dialog" aria-label="${dish.name}">
      <button type="button" class="sheet-close" aria-label="Close">✕</button>
      <h3 class="sheet-title">${dish.name}</h3>
      ${hasPrimary ? `<p class="sheet-label">${label}</p>
      <div class="sheet-options">
        ${options.map((o) => {
          const soldOut = soldOutIds.includes(o.id);
          const sur = o.mandatorySurcharge ? `+฿${o.mandatorySurcharge}` : "฿0";
          return `<button type="button" class="sheet-option" data-id="${o.id}" ${soldOut ? "disabled" : ""}>
            <span class="radio"></span>
            <span class="opt-name">${(isSize && dish.sizeLabels && dish.sizeLabels[o.id]) || o.label || o.name}${soldOut ? " (sold out)" : ""}${recById.get(o.id) && !soldOut ? `<span class="opt-rec">Recommended</span>` : ""}</span>
            <span class="opt-price">${sur}</span>
          </button>`;
        }).join("")}
      </div>` : ""}
      ${noodles.length ? `<p class="sheet-label sheet-label-gap">Pair with noodles <span class="sheet-optional">(optional)</span></p>
      <div class="sheet-options sheet-noodles">
        ${noodles.map(({ pasta, item, recommended }) => {
          const soldOut = !item.available;
          const rec = recommended && !soldOut ? `<span class="opt-rec">Recommended</span>` : "";
          return `<button type="button" class="sheet-option noodle-option" data-noodle="${pasta.id}" ${soldOut ? "disabled" : ""}>
            <span class="radio"></span>
            <span class="opt-name">${pasta.name}${soldOut ? " (sold out)" : ""}${rec}</span>
            <span class="opt-price">+฿${promoPrice(item, item.price)}</span>
          </button>`;
        }).join("")}
      </div>` : ""}
      <div class="sheet-footer">
        <div class="stepper sheet-stepper">
          <button type="button" class="minus">−</button>
          <span class="qty">1</span>
          <button type="button" class="plus">+</button>
        </div>
        <button type="button" class="sheet-add-btn" disabled>Add</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const addBtn = overlay.querySelector(".sheet-add-btn");
  const qtyEl = overlay.querySelector(".qty");
  const optionEls = overlay.querySelectorAll(".sheet-option[data-id]");
  const noodleEls = overlay.querySelectorAll(".noodle-option");

  const surchargeFor = () => {
    const o = options.find((x) => x.id === selectedId);
    return o ? o.mandatorySurcharge || 0 : 0;
  };
  const noodleItem = () => {
    const n = noodles.find((x) => x.pasta.id === noodleId);
    return n ? n.item : null;
  };
  const noodleUnit = () => {
    const it = noodleItem();
    return it ? promoPrice(it, it.price) : 0;
  };
  const refresh = () => {
    optionEls.forEach((el) => el.classList.toggle("selected", el.dataset.id === selectedId));
    noodleEls.forEach((el) => el.classList.toggle("selected", el.dataset.noodle === noodleId));
    qtyEl.textContent = qty;
    const ready = !hasPrimary || !!selectedId;
    addBtn.disabled = !ready;
    addBtn.textContent = ready
      ? `Add ฿${(promoPrice(dish, dish.price + surchargeFor()) + noodleUnit()) * qty}`
      : label;
  };
  optionEls.forEach((el) => el.addEventListener("click", () => { selectedId = el.dataset.id; refresh(); }));
  noodleEls.forEach((el) => el.addEventListener("click", () => {
    noodleId = noodleId === el.dataset.noodle ? null : el.dataset.noodle;
    refresh();
  }));
  overlay.querySelector(".minus").addEventListener("click", () => { if (qty > 1) { qty -= 1; refresh(); } });
  overlay.querySelector(".plus").addEventListener("click", () => {
    const max = dish.remaining != null ? dish.remaining : Infinity;
    if (qty < max) { qty += 1; refresh(); }
  });
  overlay.querySelector(".sheet-close").addEventListener("click", closeOptionSheet);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) closeOptionSheet(); });

  addBtn.addEventListener("click", () => {
    if (hasPrimary && !selectedId) return;
    if (hasPrimary) {
      const opt = options.find((o) => o.id === selectedId);
      const surcharge = opt.mandatorySurcharge || 0;
      const lineId = `${dish.id}:${selectedId}`;
      const name = `${dish.name} (${opt.name})`;
      addToCart(
        lineId, dish.id, name, promoPrice(dish, dish.price + surcharge), qty,
        isSize ? null : selectedId, isSize ? selectedId : undefined, dish.price + surcharge
      );
      showToast(`Added ${qty}x ${name}`);
    } else {
      addToCart(dish.id, dish.id, dish.name, promoPrice(dish, dish.price), qty, null, undefined, dish.price);
      showToast(`Added ${qty}x ${dish.name}`);
    }
    // One noodle portion per dish added. The noodle is its own extra line, so stock and price follow the extra.
    const nItem = noodleItem();
    if (nItem) {
      const inCart = cart[nItem.id] ? cart[nItem.id].qty : 0;
      const max = nItem.remaining != null ? nItem.remaining : Infinity;
      const nQty = Math.min(qty, Math.max(0, max - inCart));
      if (nQty > 0) addToCart(nItem.id, nItem.id, nItem.name, promoPrice(nItem, nItem.price), nQty, null, undefined, nItem.price);
      if (nQty < qty) showToast(`Only ${max} of "${nItem.name}" left`);
    }
    closeOptionSheet();
  });
  refresh();
}

// Sheet for a grouped card: pick the flavour, then add it as its own menu item.
function openGroupSheet(group) {
  closeOptionSheet();
  const members = group.groupMembers;
  let selectedId = (members.find((m) => m.available) || {}).id || null;
  let qty = 1;

  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.id = "option-sheet";
  overlay.innerHTML = `
    <div class="sheet-panel" role="dialog" aria-label="${group.name}">
      <button type="button" class="sheet-close" aria-label="Close">✕</button>
      <h3 class="sheet-title">${group.name}</h3>
      <p class="sheet-label">Choose one</p>
      <div class="sheet-options">
        ${members.map((m) => `<button type="button" class="sheet-option" data-id="${m.id}" ${m.available ? "" : "disabled"}>
            <span class="radio"></span>
            <span class="opt-name">${m.name}${m.available ? "" : " (sold out)"}</span>
            <span class="opt-price">฿${promoPrice(m, m.price)}</span>
          </button>`).join("")}
      </div>
      <div class="sheet-footer">
        <div class="stepper sheet-stepper">
          <button type="button" class="minus">−</button>
          <span class="qty">1</span>
          <button type="button" class="plus">+</button>
        </div>
        <button type="button" class="sheet-add-btn" disabled>Add</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const addBtn = overlay.querySelector(".sheet-add-btn");
  const qtyEl = overlay.querySelector(".qty");
  const optionEls = overlay.querySelectorAll(".sheet-option[data-id]");
  const chosen = () => members.find((m) => m.id === selectedId);
  const refresh = () => {
    optionEls.forEach((el) => el.classList.toggle("selected", el.dataset.id === selectedId));
    qtyEl.textContent = qty;
    const m = chosen();
    addBtn.disabled = !m;
    addBtn.textContent = m ? `Add ฿${promoPrice(m, m.price) * qty}` : "Choose one";
  };
  optionEls.forEach((el) => el.addEventListener("click", () => { selectedId = el.dataset.id; qty = 1; refresh(); }));
  overlay.querySelector(".minus").addEventListener("click", () => { if (qty > 1) { qty -= 1; refresh(); } });
  overlay.querySelector(".plus").addEventListener("click", () => {
    const m = chosen();
    const inCart = m && cart[m.id] ? cart[m.id].qty : 0;
    const max = m && m.remaining != null ? m.remaining - inCart : Infinity;
    if (qty < max) { qty += 1; refresh(); } else if (m) showToast(`Only ${m.remaining} of "${m.name}" left`);
  });
  overlay.querySelector(".sheet-close").addEventListener("click", closeOptionSheet);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) closeOptionSheet(); });
  addBtn.addEventListener("click", () => {
    const m = chosen();
    if (!m) return;
    const inCart = cart[m.id] ? cart[m.id].qty : 0;
    const max = m.remaining != null ? m.remaining : Infinity;
    if (inCart + qty > max) { showToast(`Only ${max} of "${m.name}" left`); return; }
    addToCart(m.id, m.id, m.name, promoPrice(m, m.price), qty, null, undefined, m.price);
    showToast(`Added ${qty}x ${m.name}`);
    closeOptionSheet();
  });
  refresh();
}

function closeOptionSheet() {
  const el = document.getElementById("option-sheet");
  if (el) el.remove();
}

function addToCart(lineId, itemId, name, price, qty, pastaChoice, sizeChoice, grossPrice) {
  if (cart[lineId]) {
    cart[lineId].qty += qty;
  } else {
    cart[lineId] = { itemId, name, price, qty, pastaChoice, sizeChoice: sizeChoice || null, grossPrice: grossPrice != null ? grossPrice : price };
  }
  updateCartBar();
}

function cartLines() {
  return Object.entries(cart).map(([lineId, entry]) => ({ lineId, ...entry }));
}

function cartTotal() {
  return cartLines().reduce((sum, l) => sum + l.price * l.qty, 0);
}

// ---------- loyalty lookup ----------

function updateCheckRewardEnabled() {
  // The separate "Check your reward" button is gone: the reward check now
  // runs automatically when the customer taps Checkout. Kept as a no-op so
  // existing callers don't break.
}

function lookupKey() {
  const digits = digitsOnly(document.getElementById("cart-phone-input").value.trim());
  const first = document.getElementById("cart-name-input").value.trim().toLowerCase().split(/\s+/)[0] || "";
  return `${digits}|${first}`;
}

// Runs the loyalty lookup shortly after the customer stops typing, so the
// reward card can appear on the cart page itself. Skips if nothing changed.
function scheduleLookup(delay) {
  clearTimeout(lookupTimer);
  lookupTimer = setTimeout(() => {
    const digits = digitsOnly(document.getElementById("cart-phone-input").value.trim());
    if (digits.length < 8) {
      if (loyaltyState) { lastLookupKey = ""; runCustomerLookup(); }
      return;
    }
    if (lookupKey() === lastLookupKey) return;
    runCustomerLookup();
  }, delay);
}

async function runCustomerLookup() {
  const phone = document.getElementById("cart-phone-input").value.trim();
  const digits = digitsOnly(phone);
  if (digits.length < 8) {
    loyaltyState = null;
    renderRewardBanner();
    return;
  }
  // A different number means a different customer: drop any reward they had ticked.
  const prevDigits = digitsOnly(lastLookedUpPhone);
  if (prevDigits && prevDigits !== digits) {
    redeemChosen = false;
    document.getElementById("redeem-reward-checkbox").checked = false;
  }
  lastLookedUpPhone = phone;
  lastLookupKey = lookupKey();

  try {
    const typedName = document.getElementById("cart-name-input").value.trim();
    const res = await fetch(
      `/api/customer-lookup?phone=${encodeURIComponent(phone)}&name=${encodeURIComponent(typedName)}`
    );
    loyaltyState = await res.json();
  } catch (err) {
    console.error("Customer lookup failed:", err);
    loyaltyState = null;
  }
  // A returning customer who isn't in LINE (for example from the Instagram
  // link) is recognised by phone number. Skipped when a LINE account already
  // supplied saved details, and never overwrites a pin they have dropped.
  if (loyaltyState && loyaltyState.saved && !SAVED_PROFILE) {
    const s = loyaltyState.saved;
    SAVED_PROFILE = {
      name: s.name || "",
      phone,
      location: s.location || null,
      addressText: s.addressText || "",
      addressNote: s.addressNote || "",
    };
    applySavedProfile();
  }
  // Default which tier to offer: prefer the lower one if both are somehow
  // open (shouldn't happen once redeemed, but keeps this defensive).
  if (loyaltyState) {
    if (loyaltyState.canRedeemLow) redeemTier = TIER_LOW;
    else if (loyaltyState.canRedeemHigh) redeemTier = TIER_HIGH;
    else redeemTier = null;
  }
  renderRewardBanner();
  updateCheckoutEnabled();
}

// Merlin doesn't do fluff or sweet talk, just a straight, warm nudge.
function progressCopy(state) {
  if (!state || !state.found) {
    if (CARD_SOURCES.includes(entrySource())) {
      return "Welcome to ordering direct. Your first order counts double, so you start at 2 of 5 towards a free Bacon Steak.";
    }
    return "You're new here. Don't worry, your rewards start counting now.";
  }
  if (state.canRedeemHigh) {
    return "Order ten. This one's on Merlin's.";
  }
  if (state.canRedeemLow) {
    const toGo = state.ordersToHigh;
    return `You've earned it. Take it now, or hold out, ${toGo} more order${toGo === 1 ? "" : "s"} gets you the bigger reward.`;
  }
  const toGo = state.ordersToLow;
  return `${toGo} order${toGo === 1 ? "" : "s"} to your first reward.`;
}

function renderRewardBanner() {
  const banner = document.getElementById("reward-banner");
  const progressText = document.getElementById("reward-progress-text");
  const toggleRow = document.getElementById("reward-toggle-row");
  const toggleLabel = document.getElementById("reward-toggle-label");
  const checkbox = document.getElementById("redeem-reward-checkbox");

  const canRedeemSomething = !!loyaltyState && (loyaltyState.canRedeemLow || loyaltyState.canRedeemHigh);

  // The reward card sits on the cart page and only appears for a customer
  // who has actually earned a reward. Anyone else sees nothing extra.
  if (!canRedeemSomething) {
    banner.classList.add("hidden");
    toggleRow.classList.add("hidden");
    checkbox.checked = false;
    redeemChosen = false;
    removeRewardLine();
    renderRedeemOptions();
    return;
  }

  banner.classList.remove("hidden");
  progressText.textContent = progressCopy(loyaltyState);
  toggleRow.classList.remove("hidden");

  const cfg = loyaltyState.rewardConfig || {};
  const itemLabel =
    redeemTier === TIER_LOW ? cfg.low.itemName : "pick your dish below";

  // Both tiers open at once only happens if canRedeemLow and canRedeemHigh
  // were both true, which the backend never actually returns together --
  // canRedeemLow is false once orderCount reaches 10. So there's always
  // exactly one tier on offer here.
  toggleLabel.textContent = `🎉 Use your reward now? (${itemLabel})`;
  renderRedeemOptions();
}

function renderRedeemOptions() {
  const select = document.getElementById("redeem-dish-select");
  const pastaSelect = document.getElementById("redeem-pasta-select");
  const surchargeNote = document.getElementById("redeem-surcharge-note");
  const cfg = loyaltyState && loyaltyState.rewardConfig;

  if (!redeemChosen || !cfg || redeemTier !== TIER_HIGH) {
    select.classList.add("hidden");
    pastaSelect.classList.add("hidden");
    surchargeNote.classList.add("hidden");
    syncRewardLine();
    return;
  }

  // Tier 10: show the dropdown of eligible dishes.
  select.classList.remove("hidden");
  select.innerHTML = cfg.high.dishChoices
    .map((d) => `<option value="${d.id}">${d.name}</option>`)
    .join("");
  if (!selectedRewardDishId || !cfg.high.dishChoices.some((d) => d.id === selectedRewardDishId)) {
    selectedRewardDishId = cfg.high.dishChoices[0] ? cfg.high.dishChoices[0].id : null;
  }
  select.value = selectedRewardDishId || "";

  // If the chosen dish requires a noodle pick (e.g. Bolognese), show the
  // pasta selector too, so premium noodle surcharges still apply even on
  // a free reward -- only the base dish is free, not an upgraded noodle.
  const chosenDish = MENU.find((d) => d.id === selectedRewardDishId);
  if (chosenDish && chosenDish.requiresPasta) {
    pastaSelect.classList.remove("hidden");
    pastaSelect.innerHTML = PASTA_OPTIONS.filter((p) => !p.hideInPasta).map(
      (p) => `<option value="${p.id}">${p.name}${p.mandatorySurcharge ? ` (+฿${p.mandatorySurcharge})` : ""}</option>`
    ).join("");
    if (!PASTA_OPTIONS.some((p) => p.id === selectedRewardPastaId)) {
      selectedRewardPastaId = PASTA_OPTIONS[0].id;
    }
    pastaSelect.value = selectedRewardPastaId;
    const chosenPasta = PASTA_OPTIONS.find((p) => p.id === selectedRewardPastaId);
    if (chosenPasta && chosenPasta.mandatorySurcharge) {
      surchargeNote.classList.remove("hidden");
      surchargeNote.textContent = `+฿${chosenPasta.mandatorySurcharge} noodle upgrade still applies on the free dish.`;
    } else {
      surchargeNote.classList.add("hidden");
    }
  } else {
    pastaSelect.classList.add("hidden");
    surchargeNote.classList.add("hidden");
  }

  syncRewardLine();
}

// Adds or removes the synthetic ฿0 reward line in the cart to match the
// current checkbox/dropdown state. This is the ONLY place that writes to
// cart[REWARD_LINE_ID], so the cart always reflects exactly what's chosen.
function syncRewardLine() {
  if (!redeemChosen || !redeemTier || !loyaltyState || !loyaltyState.rewardConfig) {
    removeRewardLine();
    updateCartBar();
    renderCartScreen();
    renderReviewLinesIfVisible();
    return;
  }

  const cfg = loyaltyState.rewardConfig;
  let dishId = null;
  if (redeemTier === TIER_LOW) {
    dishId = cfg.low.menuItemId;
  } else {
    dishId = selectedRewardDishId;
  }
  const dish = MENU.find((d) => d.id === dishId);
  if (!dish) {
    removeRewardLine();
    updateCartBar();
    renderCartScreen();
    return;
  }

  // Base dish is free; a premium noodle upgrade (Tubetti/Radiatori) still
  // carries its usual small surcharge even on a redeemed reward.
  let surcharge = 0;
  let pastaChoice = null;
  let displayName = dish.name;
  if (dish.requiresPasta) {
    pastaChoice = selectedRewardPastaId;
    const pasta = PASTA_OPTIONS.find((p) => p.id === pastaChoice);
    if (pasta) {
      surcharge = pasta.mandatorySurcharge || 0;
      displayName = `${dish.name} (${pasta.name})`;
    }
  }

  cart[REWARD_LINE_ID] = {
    itemId: dish.id,
    name: `${displayName} (reward, free)`,
    price: surcharge,
    qty: 1,
    pastaChoice: pastaChoice,
    isRewardLine: true,
  };
  updateCartBar();
  renderCartScreen();
  renderReviewLinesIfVisible();
}

function removeRewardLine() {
  delete cart[REWARD_LINE_ID];
}

// If the review screen happens to already be rendered (shouldn't usually
// change while on the cart screen, but the dropdown can be touched after
// coming back via the back button), keep it in sync too.
function renderReviewLinesIfVisible() {
  const reviewScreen = document.getElementById("review-screen");
  if (reviewScreen && reviewScreen.classList.contains("active")) {
    renderReviewScreen();
  }
}


function updateCartBar() {
  refreshCardControls();
  const bar = document.getElementById("cart-bar");
  const lines = cartLines();
  const count = lines.reduce((s, l) => s + l.qty, 0);
  if (count === 0) {
    bar.classList.add("hidden");
    return;
  }
  bar.classList.remove("hidden");
  document.getElementById("cart-count").textContent = `${count} item${count > 1 ? "s" : ""}`;
  document.getElementById("cart-total").textContent = `฿${cartTotal()}`;
  updateDeliveryNudge();
}

// Grab-style progress nudge above the cart bar: how far the basket is from
// free delivery (applies to deliveries within 2km).
function updateDeliveryNudge() {
  const nudge = document.getElementById("delivery-nudge");
  if (!nudge) return;
  const min = freeDeliveryMin();
  const total = cartTotal();
  const left = min - total;
  const text = document.getElementById("delivery-nudge-text");
  const fill = document.getElementById("delivery-nudge-fill");
  if (left > 0) {
    text.textContent = `Add ฿${left} more for free delivery within 2km`;
  } else {
    text.textContent = "🎉 You've unlocked free delivery within 2km";
  }
  fill.style.width = `${Math.min(100, Math.round((total / min) * 100))}%`;
}

// ---------- "Complete your meal" row on the cart page ----------

// Bacon Steak first, then the drinks. Built once per set of items so the
// swipe position isn't lost every time something is added; the buttons just
// update their count.
const ADDON_VISIBLE = 4;
function addonItems() {
  const bacon = MENU.filter((d) => d.id === "bacon_steak" && !isUnavailableClient(d));
  const drinks = MENU.filter((d) => d.category === "drinks" && !isUnavailableClient(d));
  return [...bacon, ...drinks];
}

function renderAddonsRow() {
  const section = document.getElementById("addons-section");
  const wrap = document.getElementById("addon-row");
  if (!section || !wrap) return;
  const items = addonItems();
  section.classList.toggle("hidden", items.length === 0);
  const sig = items.map((d) => d.id).join(",");

  if (wrap.dataset.sig !== sig) {
    wrap.dataset.sig = sig;
    wrap.innerHTML = "";
    items.forEach((dish) => {
      const finalPrice = dish.promoPercentOff != null ? Math.round(dish.price * (1 - dish.promoPercentOff / 100)) : dish.price;
      const priceHtml =
        finalPrice !== dish.price
          ? `<span class="item-price-was">฿${dish.price}</span>฿${finalPrice}`
          : `฿${dish.price}`;
      const cell = document.createElement("div");
      cell.className = "addon";
      cell.dataset.itemId = dish.id;
      cell.innerHTML = `
        <div class="addon-in">
          <div class="addon-name">${dish.name.replace(/(\d)\s+(ml|g|kg|l)\b/gi, "$1\u00a0$2")}</div>
          ${dish.badge ? `<span class="addon-tag">${dish.badge}</span>` : ""}
          <div class="addon-bottom">
            <span class="addon-price">${priceHtml}</span>
            <button type="button" class="addon-plus" aria-label="Add ${dish.name}">+</button>
          </div>
        </div>
      `;
      cell.querySelector(".addon-plus").addEventListener("click", () => {
        const inCart = cart[dish.id] ? cart[dish.id].qty : 0;
        const max = dish.remaining != null ? dish.remaining : Infinity;
        if (inCart >= max) {
          showToast(`Only ${max} of "${dish.name}" left`, true);
          return;
        }
        addToCart(dish.id, dish.id, dish.name, finalPrice, 1, null, undefined, dish.price);
        renderCartScreen();
        renderItemList();
      });
      cell.classList.toggle("addon-extra", wrap.children.length >= ADDON_VISIBLE);
      wrap.appendChild(cell);
    });
  }

  // Four suggestions show at once in a two column grid, so nothing hides behind a swipe. The rest open with one tap.
  let toggle = document.getElementById("addon-toggle");
  if (!toggle) {
    toggle = document.createElement("button");
    toggle.type = "button";
    toggle.id = "addon-toggle";
    toggle.className = "addon-toggle";
    toggle.addEventListener("click", () => { wrap.classList.toggle("open"); renderAddonsRow(); });
    wrap.after(toggle);
  }
  const extra = Math.max(0, items.length - ADDON_VISIBLE);
  toggle.classList.toggle("hidden", extra === 0);
  toggle.textContent = wrap.classList.contains("open") ? "Show less" : `More drinks (${extra})`;

  // Show how many of each are already in the cart on the button itself.
  wrap.querySelectorAll(".addon").forEach((cell) => {
    const qty = cart[cell.dataset.itemId] ? cart[cell.dataset.itemId].qty : 0;
    const btn = cell.querySelector(".addon-plus");
    btn.textContent = qty > 0 ? String(qty) : "+";
    btn.classList.toggle("has", qty > 0);
  });
}

// Client-side availability check mirroring isUnavailable() on the server --
// the /api/menu response already marks each item's "available" flag.
function isUnavailableClient(dish) {
  return !dish.available;
}

// ---------- cart review screen ----------

function renderCartScreen() {
  const wrap = document.getElementById("cart-lines");
  const lines = cartLines();
  wrap.innerHTML = "";
  if (lines.length === 0) {
    wrap.innerHTML = `<p class="empty-note">Your cart is empty.</p>`;
  } else {
    lines.forEach((l) => {
      const row = document.createElement("div");
      row.className = "cart-line";
      if (l.isRewardLine) {
        row.innerHTML = `
          <div class="cart-line-info">
            <div class="name">🎉 ${l.name}</div>
            <div class="price">฿0</div>
          </div>
        `;
        wrap.appendChild(row);
        return;
      }
      row.innerHTML = `
        <div class="cart-line-info">
          <div class="name">${l.name}</div>
          <div class="price">฿${l.price * l.qty}</div>
        </div>
        <div class="stepper cart-line-stepper">
          <button type="button" class="minus">−</button>
          <span class="qty">${l.qty}</span>
          <button type="button" class="plus">+</button>
        </div>
      `;
      const qtyEl = row.querySelector(".qty");
      row.querySelector(".minus").addEventListener("click", () => {
        cart[l.lineId].qty -= 1;
        if (cart[l.lineId].qty <= 0) delete cart[l.lineId];
        renderCartScreen();
        renderItemList();
        updateCartBar();
      });
      row.querySelector(".plus").addEventListener("click", () => {
        const dish = MENU.find((d) => d.id === l.itemId);
        const max = dish && dish.remaining != null ? dish.remaining : Infinity;
        if (l.qty >= max) {
          showToast(`Only ${max} of "${l.name}" left`, true);
          return;
        }
        cart[l.lineId].qty += 1;
        renderCartScreen();
        renderItemList();
        updateCartBar();
      });
      wrap.appendChild(row);
    });
  }
  document.getElementById("cart-screen-total").textContent = `฿${cartTotal()}`;
  renderAddonsRow();
  updateCartDeliveryHint();
  updateCheckoutEnabled();
}

// Tells the customer why Checkout and Check your reward are greyed out.
// Only appears once they have started typing in that field, so a fresh
// cart screen doesn't open with a warning. A 1-letter name (e.g. "K") is fine.
let nameTouched = false;
let phoneTouched = false;
function updateContactHint() {
  const el = document.getElementById("cart-contact-hint");
  if (!el) return;
  const name = document.getElementById("cart-name-input").value.trim();
  const phone = document.getElementById("cart-phone-input").value.trim();
  const problems = [];
  if (nameTouched && name.length < 1) problems.push("your name");
  if (phoneTouched && digitsOnly(phone).length < 8) problems.push("a phone number with at least 8 digits");
  if (problems.length === 0) {
    el.classList.add("hidden");
    return;
  }
  el.textContent = `Please enter ${problems.join(" and ")} to continue.`;
  el.classList.remove("hidden");
}

// ---------- age gate (wine) ----------
// Wine needs a date of birth showing 20 or over plus the tick, unless this phone number passed on an earlier order.
// Only appears when wine is in the cart. The server checks it again at order time.
let AGE_CONSENT_TEXT = "";
function cartHasAgeRestricted() {
  return cartLines().some((l) => { const m = MENU.find((x) => x.id === l.itemId); return m && m.ageRestricted; });
}
function ageStepNeeded() {
  return cartHasAgeRestricted() && !(loyaltyState && loyaltyState.ageVerified);
}
// The three boxes (DD, MM, YYYY) as YYYY-MM-DD, or "" until they hold a real calendar date.
function dobFromBoxes() {
  const d = document.getElementById("age-dd").value.trim();
  const m = document.getElementById("age-mm").value.trim();
  const y = document.getElementById("age-yyyy").value.trim();
  if (!/^\d{1,2}$/.test(d) || !/^\d{1,2}$/.test(m) || !/^\d{4}$/.test(y)) return "";
  const dt = new Date(Date.UTC(+y, +m - 1, +d));
  if (dt.getUTCFullYear() !== +y || dt.getUTCMonth() !== +m - 1 || dt.getUTCDate() !== +d) return "";
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
function isBuddhistYear() {
  return /^2[4-9]\d\d$/.test(document.getElementById("age-yyyy").value.trim());
}
function ageOfDob(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
  if (!m) return null;
  const now = new Date(Date.now() + 7 * 3600e3);
  let age = now.getUTCFullYear() - +m[1];
  const md = (now.getUTCMonth() + 1) * 100 + now.getUTCDate();
  if (md < +m[2] * 100 + +m[3]) age -= 1;
  return age >= 0 && age <= 120 ? age : null;
}
function ageGateOk() {
  if (!ageStepNeeded()) return true;
  const age = ageOfDob(dobFromBoxes());
  return age !== null && age >= 20 && document.getElementById("age-consent").checked;
}
function renderAgeBox() {
  const box = document.getElementById("age-section");
  if (!box) return;
  const needed = ageStepNeeded();
  box.classList.toggle("hidden", !needed);
  if (!needed) return;
  document.getElementById("age-consent-text").textContent = AGE_CONSENT_TEXT;
  const age = ageOfDob(dobFromBoxes());
  const under = age !== null && age < 20;
  const buddhist = isBuddhistYear();
  const msg = document.getElementById("age-msg");
  msg.textContent = buddhist ? "That looks like a B.E. year. Please type the C.E. year, for example 1995." : under ? "Sorry, wine is for ages 20 and over. You can remove it and still order your food." : "";
  msg.classList.toggle("hidden", !(under || buddhist));
  document.getElementById("age-remove-btn").classList.toggle("hidden", !under);
}
function removeAgeRestrictedLines() {
  cartLines().forEach((l) => { const m = MENU.find((x) => x.id === l.itemId); if (m && m.ageRestricted) delete cart[l.lineId]; });
  updateCartBar();
  renderCartScreen();
}

function updateCheckoutEnabled() {
  const name = document.getElementById("cart-name-input").value.trim();
  const phone = document.getElementById("cart-phone-input").value.trim();
  const hasItems = cartLines().length > 0;
  const hasContactInfo = name.length >= 1 && digitsOnly(phone).length >= 8;
  renderAgeBox();
  document.getElementById("checkout-btn").disabled = !(hasItems && hasContactInfo && ageGateOk());
}

// ---------- delivery details screen ----------

function distanceKmBetween(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

let map = null;
let mapMarker = null;

function ensureMapInitialized() {
  if (map) {
    // The map screen was hidden (display:none) when first created, so
    // its size wasn't known then -- fix that now that it's visible.
    setTimeout(() => map.invalidateSize(), 50);
    applySavedLocation();
    return;
  }
  if (typeof L === "undefined") {
    console.error("Leaflet failed to load -- falling back to manual address entry.");
    fallBackToManualAddress();
    return;
  }
  try {
    const defaultCenter = [SHOP_INFO.shopLat || 13.7563, SHOP_INFO.shopLng || 100.5018];
    map = L.map("map").setView(defaultCenter, 15);
    // CARTO's old raster tiles now print place names in the local script (Thai). Their vector tiles carry the
    // English name as "name:en", so with CARTO_KEY set we draw the vector style and point every label at name:en
    // first. Esri street tiles sit underneath as a fallback, so the map is never blank if the vector map fails.
    const esriTiles = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}", {
      maxZoom: 19,
      attribution: "Tiles &copy; Esri",
    }).addTo(map);
    if (SHOP_INFO.cartoKey && window.maplibregl && L.maplibreGL) {
      const key = encodeURIComponent(SHOP_INFO.cartoKey);
      fetch("https://basemaps.cartocdn.com/gl/positron-gl-style/style.json?key=" + key)
        .then((r) => { if (!r.ok) throw new Error("style " + r.status); return r.json(); })
        .then((style) => {
          // Put "name:en" first. Some labels switch on zoom with a top level "step" expression, and MapLibre only allows
          // zoom there, so for those the English name is added inside each step output rather than around the whole thing.
          const withEn = (expr) => {
            if (Array.isArray(expr) && expr[0] === "step") {
              return expr.map((part, i) => (i >= 2 && i % 2 === 0 ? withEn(part) : part));
            }
            return ["case", ["all", ["has", "name:en"], ["!=", ["get", "name:en"], ""]], ["get", "name:en"], expr];
          };
          (style.layers || []).forEach((layer) => {
            const lay = layer.layout;
            if (!lay || lay["text-field"] == null) return;
            let orig = lay["text-field"];
            if (typeof orig === "string") {
              const m = orig.match(/^\{(.+)\}$/);
              if (!m) return;
              orig = ["get", m[1]];
            }
            lay["text-field"] = withEn(orig);
          });
          // Its own pane above the Esri tiles (which sit at z-index 1 inside the tile pane), so it can never hide underneath them.
          const pane = map.createPane("vecPane");
          pane.style.zIndex = 250;
          const vec = L.maplibreGL({ style, pane: "vecPane", attribution: "&copy; OpenStreetMap contributors &copy; CARTO" }).addTo(map);
          const gl = vec.getMaplibreMap();
          gl.on("error", (ev) => console.error("Vector map error:", ev && ev.error && ev.error.message));
          gl.once("idle", () => { try { map.removeLayer(esriTiles); } catch (e) {} });
        })
        .catch((e) => console.error("Vector map failed, keeping the Esri street map:", e));
    }
    const redPinIcon = L.divIcon({
      className: "custom-pin-icon",
      iconSize: [36, 36],
      iconAnchor: [18, 18],
    });
    mapMarker = L.marker(defaultCenter, { draggable: true, icon: redPinIcon }).addTo(map);
    mapMarker.on("dragend", () => {
      document.getElementById("saved-address-hint").classList.add("hidden");
      document.getElementById("drag-hint").classList.remove("hidden");
      const pos = mapMarker.getLatLng();
      setDeliveryLocation(pos.lat, pos.lng);
    });
    // Try to center on the customer's real location first, but this is
    // just a starting point -- they can drag the pin anywhere from here,
    // e.g. when ordering for delivery somewhere they aren't right now.
    if (!applySavedLocation()) useMyLocation(true);
  } catch (err) {
    console.error("Map failed to initialize:", err);
    fallBackToManualAddress();
  }
}

function fallBackToManualAddress() {
  document.getElementById("map").outerHTML =
    '<p class="hint">Map couldn\'t load, please type your address below instead.</p>';
  document.getElementById("use-my-location-btn").classList.add("hidden");
  const details = document.querySelector(".manual-address-toggle");
  if (details) details.setAttribute("open", "");
}

function useMyLocation(silent) {
  if (!silent) {
    document.getElementById("saved-address-hint").classList.add("hidden");
    document.getElementById("drag-hint").classList.remove("hidden");
  }
  if (!map || !mapMarker) return; // map failed to load; manual address is already shown instead
  if (!navigator.geolocation) {
    if (!silent) showToast("Location isn't available on this device. Drag the pin manually.");
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const { latitude, longitude } = pos.coords;
      map.setView([latitude, longitude], 16);
      mapMarker.setLatLng([latitude, longitude]);
      setDeliveryLocation(latitude, longitude);
    },
    (err) => {
      console.error(err);
      if (!silent) showToast("Couldn't get your location. Please drag the pin manually.");
    },
    { enableHighAccuracy: true, timeout: 10000 }
  );
}

// Sathorn branch. SHOP_INFO.branches is only sent once Chan is switched on.
const chanBranch = () => ((SHOP_INFO.branches || []).find((b) => b.id === "chan") || null);
let nearestName = "";
function nearestBranch(lat, lng) {
  let best = null;
  for (const b of SHOP_INFO.branches || []) {
    const km = distanceKmBetween(b.lat, b.lng, lat, lng);
    if (!best || km < best.km) best = { name: b.name, km };
  }
  return best;
}
function setFulfilment(kind) {
  fulfilment = kind;
  const pickup = fulfilment === "PICKUP";
  const soon = pickup && !chanBranch(); // shown so people know about it, but nothing can be ordered
  document.querySelectorAll("[data-fulfil]").forEach((b) => b.classList.toggle("active", b.dataset.fulfil === fulfilment));
  ["location-group", "rider-note-group", "rate-strip"].forEach((id) => document.getElementById(id).classList.toggle("hidden", pickup));
  document.getElementById("pickup-card").classList.toggle("hidden", !pickup);
  ["timing-group", "to-review-btn"].forEach((id) => document.getElementById(id).classList.toggle("hidden", soon));
  document.getElementById("delivery-title").textContent = pickup ? "Pick up details" : "Delivery details";
  document.querySelector('label[for="schedule-date"]').textContent = pickup ? "Pick up date" : "Delivery date";
  document.querySelector('label[for="schedule-time"]').textContent = pickup ? "Pick up time" : "Delivery time";
  if (!pickup && map) setTimeout(() => map.invalidateSize(), 50);
}
function setupBranches() {
  document.querySelectorAll("[data-fulfil]").forEach((b) => b.addEventListener("click", () => setFulfilment(b.dataset.fulfil)));
  const chan = chanBranch();
  if (!chan) return;
  document.getElementById("pickup-status").textContent = "No delivery fee";
  document.querySelector(".branch-card").classList.remove("soon");
  document.getElementById("pickup-line").classList.add("hidden");
  document.getElementById("pickup-hint").classList.add("hidden");
  document.querySelector(".branch-card .intro-logo").classList.add("hidden");
  const link = document.getElementById("pickup-map");
  link.href = chan.mapUrl;
  link.textContent = "📍 Open in Google Maps";
  link.className = "branch-link";
  document.getElementById("pickup-status").className = "branch-status";
  document.getElementById("rate-title").textContent = "Delivery rates, same from Asok and Sathorn";
}

function setDeliveryLocation(lat, lng) {
  deliveryLocation = { lat, lng };
  manualAddress = "";
  const near = nearestBranch(lat, lng);
  nearestName = near ? near.name : "";
  if (near || (SHOP_INFO.shopLat != null && SHOP_INFO.shopLng != null)) {
    distanceKm = near ? near.km : distanceKmBetween(SHOP_INFO.shopLat, SHOP_INFO.shopLng, lat, lng);
    needsManualFee = computeDeliveryFee(distanceKm, cartTotal()).manual;
  } else {
    needsManualFee = true;
  }
  renderLocationResult();
}

// Writes the distance and fee message under the map. Called when the pin
// moves and again whenever the delivery screen opens, so it never shows a
// stale fee after the cart has changed.
function renderLocationResult() {
  const resultEl = document.getElementById("location-result");
  if (!deliveryLocation) return;
  resultEl.classList.remove("hidden", "free", "flat-fee", "manual");
  if (SHOP_INFO.shopLat != null && SHOP_INFO.shopLng != null && distanceKm != null) {
    const tier = computeDeliveryFee(distanceKm, cartTotal());
    if (tier.manual) {
      resultEl.textContent = `${distanceKm.toFixed(1)}km ${nearestName && SHOP_INFO.branches ? `from our ${nearestName} branch` : "away"}, outside our 10km delivery zone. Merlin's Dish will confirm the delivery fee shortly.`;
      resultEl.classList.add("manual");
    } else if (tier.fee === 0) {
      resultEl.textContent = `${distanceKm.toFixed(1)}km ${nearestName && SHOP_INFO.branches ? `from our ${nearestName} branch` : "away"}, free delivery! 🎉`;
      resultEl.classList.add("free");
    } else if (distanceKm <= 2) {
      resultEl.textContent = `${distanceKm.toFixed(1)}km ${nearestName && SHOP_INFO.branches ? `from our ${nearestName} branch` : "away"}, delivery ฿${tier.fee}. Add ฿${freeDeliveryMin() - cartTotal()} more to your order for free delivery.`;
      resultEl.classList.add("flat-fee");
    } else {
      resultEl.textContent = `${distanceKm.toFixed(1)}km ${nearestName && SHOP_INFO.branches ? `from our ${nearestName} branch` : "away"}, delivery fee ฿${tier.fee}.`;
      resultEl.classList.add("flat-fee");
    }
  } else {
    resultEl.textContent = "Location set. Delivery fee will be confirmed by Merlin's Dish.";
    resultEl.classList.add("manual");
  }
}

// ---------- pre-order scheduling (date + time picker) ----------

// Loads the first bookable weekday from the server and sets it as the
// date input's min/default, then loads that day's time slots. Called
// when the customer switches the timing pill to "Schedule".
async function initSchedulePicker() {
  try {
    const res = await fetch("/api/schedule-availability");
    const data = await res.json();
    const dateInput = document.getElementById("schedule-date");
    dateInput.min = data.firstAvailableDate;
    dateInput.value = data.firstAvailableDate;
    scheduleDate = data.firstAvailableDate;
    await loadScheduleSlots(scheduleDate);
  } catch (err) {
    console.error("Failed to load schedule availability:", err);
    showToast("Couldn't load available delivery dates. Please try again.", true);
  }
}

// Fetches the still-bookable time slots for a given date and fills the
// time dropdown. If the date turns out to be invalid (weekend, or a
// same-day date whose slots have all fallen inside the 2-hour lead time
// since the picker was opened), bounces back to the first valid date
// automatically rather than leaving the customer stuck.
async function loadScheduleSlots(dateStr) {
  const timeSelect = document.getElementById("schedule-time");
  timeSelect.innerHTML = "<option>Loading...</option>";
  try {
    const res = await fetch(`/api/schedule-slots?date=${encodeURIComponent(dateStr)}`);
    const data = await res.json();
    if (data.error) {
      showToast(data.error, true);
      const res2 = await fetch("/api/schedule-availability");
      const data2 = await res2.json();
      document.getElementById("schedule-date").value = data2.firstAvailableDate;
      scheduleDate = data2.firstAvailableDate;
      return loadScheduleSlots(scheduleDate);
    }
    scheduleDate = dateStr;
    timeSelect.innerHTML = data.slots.map((s) => `<option value="${s}">${s}</option>`).join("");
    scheduleTime = data.slots[0] || null;
    updateScheduleConfirmMsg();
  } catch (err) {
    console.error("Failed to load schedule slots:", err);
    showToast("Couldn't load delivery times. Please try again.", true);
  }
}

// Shows "You've selected delivery on DD/MM/YYYY at HH:mm..." once both a
// date and a time are picked.
function updateScheduleConfirmMsg() {
  const msg = document.getElementById("schedule-confirm-msg");
  if (!scheduleDate || !scheduleTime) {
    msg.classList.add("hidden");
    return;
  }
  msg.classList.remove("hidden");
  msg.innerHTML = `You've selected delivery on <strong>${formatDateDDMMYYYY(scheduleDate)}</strong> at <strong>${scheduleTime}</strong>.<br>Please proceed to payment to confirm this order.`;
}

// ---------- delivery fee confirmation (>5km orders) ----------

let feePollActive = false;

async function requestDeliveryFeeAndWait() {
  feePollActive = true;
  showScreen("waiting-fee-screen");
  document.getElementById("waiting-fee-status").textContent =
    "Letting Merlin's Dish know about your delivery location...";

  let requestId;
  try {
    const res = await fetch("/api/request-delivery-fee", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        lineUserId: LINE_USER_ID,
        items: cartLines().map((l) => ({ itemId: l.itemId, qty: l.qty, pastaChoice: l.pastaChoice, sizeChoice: l.sizeChoice })),
        distanceKm,
        addressNote,
        location: deliveryLocation,
        addressText: manualAddress || null,
        customerName: document.getElementById("cart-name-input").value.trim(),
        phone: document.getElementById("cart-phone-input").value.trim(),
      }),
    });
    const data = await res.json();
    requestId = data.requestId;
    feeRequestId = requestId;
  } catch (err) {
    console.error(err);
    document.getElementById("waiting-fee-status").textContent =
      "Couldn't reach Merlin's Dish. Please go back and try again.";
    return;
  }

  document.getElementById("waiting-fee-status").textContent =
    "Waiting for Merlin's Dish to confirm your delivery fee, this is usually quick...";
  pollDeliveryFee(requestId, 0);
}

function pollDeliveryFee(requestId, attempt) {
  if (!feePollActive) return; // customer navigated away -- stop polling

  if (attempt === 40) {
    // ~2 minutes in at 3s each -- reassure, but keep polling.
    document.getElementById("waiting-fee-status").textContent =
      "Still waiting, this is taking longer than usual. Feel free to keep waiting, or message us directly on LINE.";
  }

  fetch(`/api/delivery-fee/${requestId}`)
    .then((r) => r.json())
    .then((data) => {
      if (!feePollActive) return;
      if (data.status === "confirmed") {
        feePollActive = false;
        confirmedDeliveryFee = data.fee;
        renderReviewScreen();
        showScreen("review-screen");
      } else {
        setTimeout(() => pollDeliveryFee(requestId, attempt + 1), 3000);
      }
    })
    .catch((err) => {
      console.error(err);
      setTimeout(() => pollDeliveryFee(requestId, attempt + 1), 5000);
    });
}

// ---------- review & pay screen ----------

function renderReviewScreen() {
  const linesWrap = document.getElementById("review-lines");
  linesWrap.innerHTML = cartLines()
    .map((l) => `<div class="summary-line"><span>${l.isRewardLine ? "🎉 " : ""}${l.qty}x ${l.name}</span><span>฿${l.price * l.qty}</span></div>`)
    .join("");
  const foodTotal = cartTotal();

  // Discount isn't shown per-item on the menu, but the customer should
  // see it clearly summarised here at checkout. Each cart line already
  // stores its true gross (pre-discount) price from when it was added
  // (see addToCart) -- summing that directly avoids any rounding drift
  // that reversing the math from the already-rounded net price would
  // introduce.
  let grossTotal = 0;
  const promoLabelsSeen = new Set();
  cartLines().forEach((l) => {
    const lineGross = l.grossPrice != null ? l.grossPrice : l.price;
    grossTotal += lineGross * l.qty;
    if (!l.isRewardLine && lineGross !== l.price) {
      const dish = MENU.find((d) => d.id === l.itemId);
      if (dish && dish.promoPercentOff != null) {
        promoLabelsSeen.add(dish.promoLabel ? `${dish.promoPercentOff}% off (${dish.promoLabel})` : `${dish.promoPercentOff}% off`);
      }
    }
  });
  const discountTotal = Math.max(0, grossTotal - foodTotal);

  const discountRow = document.getElementById("review-discount-row");
  if (discountTotal > 0) {
    document.getElementById("review-subtotal").textContent = `฿${grossTotal}`;
    document.getElementById("review-discount").textContent = `-฿${discountTotal}`;
    document.getElementById("review-discount-label").textContent = [...promoLabelsSeen].join(", ") || "Discount";
    discountRow.classList.remove("hidden");
    document.getElementById("review-subtotal-row").classList.remove("hidden");
  } else {
    discountRow.classList.add("hidden");
    document.getElementById("review-subtotal-row").classList.add("hidden");
  }

  const deliveryFee = currentDeliveryFee();
  const grandTotal = foodTotal + deliveryFee;
  document.getElementById("review-food-total").textContent = `฿${foodTotal}`;
  document.getElementById("review-delivery").textContent =
    fulfilment === "PICKUP" ? "Pick up at Sathorn branch" : deliveryFee === 0 ? "FREE (within 2km)" : `฿${deliveryFee}`;
  document.getElementById("review-timing").textContent =
    timing === "ASAP"
      ? "Right away"
      : scheduleDate && scheduleTime
      ? `Scheduled: ${formatDateDDMMYYYY(scheduleDate)} at ${scheduleTime}`
      : "Scheduled: (not set)";
  document.getElementById("review-grand-total").textContent = `฿${grandTotal}`;

  {
    // Account name goes on its own line so it reads easily on a phone.
    const info = SHOP_INFO.paymentInfo || "our bank account";
    const m = info.match(/^(.*?)\s*\((.+)\)\s*$/);
    const el = document.getElementById("pay-bank-info");
    el.textContent = "";
    el.append(`Transfer to ${m ? m[1] : info}`);
    if (m) {
      el.append(document.createElement("br"));
      el.append(m[2]);
    }
  }
  const qrImg = document.getElementById("pay-qr-image");
  if (SHOP_INFO.qrImageUrl) {
    qrImg.src = SHOP_INFO.qrImageUrl;
  }
  applyPaymentMethodUI();
  updatePlaceOrderEnabled();
}

// True if the reward line is actually sitting in the cart right now.
// It only ever gets added by syncRewardLine() when eligible, so its
// mere presence is sufficient here -- the server re-validates
// eligibility independently regardless.
function isRedeemingReward() {
  return !!cart[REWARD_LINE_ID];
}

function applyPaymentMethodUI() {
  document.getElementById("pay-bank-info").classList.toggle("hidden", paymentMethod !== "bank");
  document.getElementById("pay-qr-image").classList.toggle("hidden", paymentMethod !== "qr");
}

function updatePlaceOrderEnabled() {
  const name = document.getElementById("cart-name-input").value.trim();
  const phone = document.getElementById("cart-phone-input").value.trim();
  const ok = !!slipFile && name.length >= 1 && digitsOnly(phone).length >= 8;
  document.getElementById("place-order-btn").disabled = !ok;
  const note = document.getElementById("place-order-note");
  if (note) {
    note.textContent = ok ? "" : !slipFile
      ? "Attach your payment slip above to unlock this button."
      : "Please check your name and phone number on the cart screen.";
  }
}

// ---------- submit order ----------

async function submitOrder() {
  const btn = document.getElementById("place-order-btn");
  const status = document.getElementById("submit-status");

  if (timing === "SCHEDULED" && (!scheduleDate || !scheduleTime)) {
    status.textContent = "Please pick a delivery date and time.";
    return;
  }

  btn.disabled = true;
  status.textContent = "Verifying your payment…";

  const order = {
    lineUserId: LINE_USER_ID,
    items: cartLines().map((l) => ({ itemId: l.itemId, qty: l.qty, pastaChoice: l.pastaChoice, sizeChoice: l.sizeChoice, isRewardLine: !!l.isRewardLine })),
    timing,
    fulfilment,
    scheduledFor: timing === "SCHEDULED" ? { date: scheduleDate, time: scheduleTime } : null,
    location: deliveryLocation,
    addressText: manualAddress || null,
    addressNote: document.getElementById("address-note").value.trim(),
    needsManualFee,
    feeRequestId: needsManualFee ? feeRequestId : null,
    distanceKm,
    name: document.getElementById("cart-name-input").value.trim(),
    phone: document.getElementById("cart-phone-input").value.trim(),
    paymentMethod,
    redeemTier: isRedeemingReward() ? redeemTier : null,
    age: cartHasAgeRestricted() ? { dob: dobFromBoxes() || (isBuddhistYear() ? `${document.getElementById("age-yyyy").value.trim()}-01-01` : ""), consent: document.getElementById("age-consent").checked } : null,
    src: entrySource(),
  };

  const form = new FormData();
  form.append("order", JSON.stringify(order));
  form.append("slip", slipFile);

  try {
    const res = await fetch("/api/place-order", { method: "POST", body: form });
    const data = await res.json();

    if (!data.success) {
      status.textContent = data.message || "Something went wrong, please try again.";
      btn.disabled = false;
      return;
    }

    SAVED_PROFILE = {
      name: order.name,
      phone: order.phone,
      location: deliveryLocation ? { lat: deliveryLocation.lat, lng: deliveryLocation.lng } : (SAVED_PROFILE && SAVED_PROFILE.location) || null,
      addressText: manualAddress || (SAVED_PROFILE && SAVED_PROFILE.addressText) || "",
      addressNote: order.addressNote || "",
    };
    const placedMessage =
      timing === "SCHEDULED" && scheduleDate && scheduleTime
        ? `Payment received! Your order is confirmed for delivery on ${formatDateDDMMYYYY(scheduleDate)} at ${scheduleTime}.`
        : "All set! The food will be with you shortly. You can close this window.";
    const finalMessage = fulfilment !== "PICKUP" ? placedMessage
      : timing === "SCHEDULED" ? `Payment received! Pick up at our Sathorn branch on ${formatDateDDMMYYYY(scheduleDate)} at ${scheduleTime}.`
      : "All set! Pick up at our Sathorn branch. You can close this window.";
    const confirmTitle = document.getElementById("confirm-title");
    const confirmMessage = document.getElementById("confirm-message");
    if (data.manualReview) {
      // The bank slip is being checked by hand. Say so, then flip to "Order
      // placed!" by itself within a few seconds of the kitchen approving it.
      confirmTitle.textContent = "Order received";
      confirmMessage.textContent = "We're checking your payment now. This page will update by itself.";
      showScreen("confirm-screen");
      watchManualOrder(data.statusToken, finalMessage);
    } else {
      confirmTitle.textContent = "Order placed!";
      confirmMessage.textContent = finalMessage;
      showScreen("confirm-screen");
    }
  } catch (err) {
    console.error(err);
    status.textContent = "Couldn't reach the kitchen. Check your connection and try again.";
    btn.disabled = false;
  }
}

// Asks the server every 3 seconds whether the kitchen has approved a slip that
// had to be checked by hand. Stops after 5 minutes (the customer still gets
// a LINE message when it is approved) or when they start a new order.
let manualWatchId = 0;
async function watchManualOrder(token, placedMessage) {
  const myId = ++manualWatchId;
  if (!token) return;
  const stopAt = Date.now() + 5 * 60 * 1000;
  while (myId === manualWatchId && Date.now() < stopAt) {
    await new Promise((r) => setTimeout(r, 3000));
    if (myId !== manualWatchId) return;
    try {
      const res = await fetch(`/api/order-status?token=${encodeURIComponent(token)}`, { cache: "no-store" });
      const data = await res.json();
      if (data.status === "placed") {
        document.getElementById("confirm-title").textContent = "Order placed!";
        document.getElementById("confirm-message").textContent = placedMessage;
        return;
      }
    } catch (err) {
      /* network blip: just try again on the next round */
    }
  }
  if (myId === manualWatchId) {
    document.getElementById("confirm-message").textContent =
      "This is taking a little longer than usual. We'll message you on LINE the moment your order is placed.";
  }
}

function resetOrder() {
  manualWatchId++; // stop any "waiting for approval" check from the last order
  cart = {};
  timing = "ASAP";
  scheduleDate = null;
  scheduleTime = null;
  deliveryLocation = null;
  manualAddress = "";
  needsManualFee = null;
  confirmedDeliveryFee = 0;
  feeRequestId = null;
  feePollActive = false;
  distanceKm = null;
  setFulfilment("DELIVERY");
  slipFile = null;
  document.getElementById("schedule-picker").classList.add("hidden");
  document.getElementById("schedule-confirm-msg").classList.add("hidden");
  document.querySelectorAll("[data-timing]").forEach((b) => b.classList.toggle("active", b.dataset.timing === "ASAP"));
  document.getElementById("cook-time-hint").classList.remove("hidden");
  document.getElementById("manual-address").value = "";
  document.getElementById("address-note").value = "";
  document.getElementById("cart-name-input").value = "";
  document.getElementById("cart-phone-input").value = "";
  nameTouched = false;
  phoneTouched = false;
  updateContactHint();
  document.getElementById("slip-input").value = "";
  document.getElementById("slip-preview").classList.add("hidden");
  document.getElementById("location-result").classList.add("hidden");
  loyaltyState = null;
  redeemChosen = false;
  redeemTier = null;
  selectedRewardDishId = null;
  selectedRewardPastaId = "rigatoni";
  lastLookedUpPhone = "";
  lastLookupKey = "";
  document.getElementById("redeem-reward-checkbox").checked = false;
  document.getElementById("reward-banner").classList.add("hidden");
  updateCartBar();
  renderItemList();
  showScreen("menu-screen");
  showGreeting();
  applySavedProfile();
}

// Checkout is the only button on the cart screen. The reward card and the
// add ons are already on this page, so this goes straight to delivery. The
// loyalty check only re-runs if the name or number changed since the last one.
async function onCheckout() {
  const btn = document.getElementById("checkout-btn");
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = "One moment…";
  try {
    clearTimeout(lookupTimer);
    if (lookupKey() !== lastLookupKey) await runCustomerLookup();
  } catch (err) {
    console.error(err);
  }
  btn.textContent = label;
  updateCheckoutEnabled();
  proceedFromCart();
}

function proceedFromCart() {
  showScreen("delivery-screen");
  ensureMapInitialized();
}

// ---------- closed screen ----------
// Closed hours only stop "right away" orders. Customers can still schedule a delivery
// for any open weekday between 11:00 and 21:00 (dates the shop is closed are skipped by the server).
function showClosedScreen() {
  const msg = document.getElementById("closed-message");
  const btn = document.getElementById("closed-schedule-btn");
  const next = SHOP_INFO.nextScheduleDate;
  if (next) {
    msg.textContent = `You can still schedule your order for delivery between 11:00 and 21:00. Our next available day is ${formatDateDDMMYYYY(next)}.`;
    btn.textContent = `Schedule for ${formatDateDDMMYYYY(next).slice(0, 5)}`;
    btn.classList.remove("hidden");
  } else {
    msg.textContent = SHOP_INFO.closedMessage || "Merlin's Dish is open Monday-Friday, 11:00-21:00.";
    btn.classList.add("hidden");
  }
  showScreen("closed-screen");
}

async function switchToScheduled() {
  timing = "SCHEDULED";
  document.getElementById("cook-time-hint").classList.add("hidden");
  document.querySelectorAll("[data-timing]").forEach((b) => b.classList.toggle("active", b.dataset.timing === "SCHEDULED"));
  document.getElementById("schedule-picker").classList.remove("hidden");
  showScreen("delivery-screen");
  await initSchedulePicker();
}

// ---------- wiring ----------

function wireStaticEvents() {
  document.querySelectorAll("[data-back]").forEach((btn) => {
    btn.addEventListener("click", () => showScreen(btn.dataset.back));
  });

  document.getElementById("view-cart-btn").addEventListener("click", () => {
    renderCartScreen();
    showScreen("cart-screen");
    scheduleLookup(0); // a returning customer's number is already filled in
  });

  document.getElementById("checkout-btn").addEventListener("click", onCheckout);
  [["age-dd", 2, "age-mm"], ["age-mm", 2, "age-yyyy"], ["age-yyyy", 4, null]].forEach(([id, len, next]) => {
    const el = document.getElementById(id);
    el.addEventListener("input", () => {
      el.value = el.value.replace(/\D/g, "").slice(0, len);
      if (next && el.value.length === len) document.getElementById(next).focus();
      updateCheckoutEnabled();
    });
  });
  document.getElementById("age-consent").addEventListener("change", updateCheckoutEnabled);
  document.getElementById("age-remove-btn").addEventListener("click", removeAgeRestrictedLines);

  document.getElementById("cart-name-input").addEventListener("input", () => {
    nameTouched = true;
    updateCheckoutEnabled();
    updateCheckRewardEnabled();
    updateContactHint();
    scheduleLookup(700);
  });
  document.getElementById("cart-phone-input").addEventListener("input", () => {
    phoneTouched = true;
    updateCheckoutEnabled();
    updateCheckRewardEnabled();
    updateContactHint();
    scheduleLookup(700);
  });

  document.getElementById("redeem-reward-checkbox").addEventListener("change", (e) => {
    redeemChosen = e.target.checked;
    renderRedeemOptions();
  });
  document.getElementById("redeem-dish-select").addEventListener("change", (e) => {
    selectedRewardDishId = e.target.value;
    renderRedeemOptions();
  });
  document.getElementById("redeem-pasta-select").addEventListener("change", (e) => {
    selectedRewardPastaId = e.target.value;
    renderRedeemOptions();
  });

  document.querySelectorAll("[data-timing]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      timing = btn.dataset.timing;
      document.getElementById("cook-time-hint").classList.toggle("hidden", timing !== "ASAP");
      document.querySelectorAll("[data-timing]").forEach((b) => b.classList.toggle("active", b === btn));
      document.getElementById("schedule-picker").classList.toggle("hidden", timing !== "SCHEDULED");
      if (timing === "SCHEDULED") {
        await initSchedulePicker();
      } else {
        scheduleDate = null;
        scheduleTime = null;
        document.getElementById("schedule-confirm-msg").classList.add("hidden");
      }
    });
  });

  document.getElementById("schedule-date").addEventListener("change", async (e) => {
    await loadScheduleSlots(e.target.value);
  });
  document.getElementById("schedule-time").addEventListener("change", (e) => {
    scheduleTime = e.target.value;
    updateScheduleConfirmMsg();
  });

  document.getElementById("use-my-location-btn").addEventListener("click", () => useMyLocation(false));
  document.getElementById("manual-address").addEventListener("input", (e) => {
    manualAddress = e.target.value;
    // When the map works, the pin stays the source of truth and a typed
    // address is just extra detail for the rider. Only when the map failed
    // to load does a typed address stand in for the pin.
    if (!map && manualAddress.trim().length >= 5) {
      deliveryLocation = null;
      needsManualFee = true;
      distanceKm = null;
    }
  });

  document.getElementById("to-review-btn").addEventListener("click", async () => {
    const pickup = fulfilment === "PICKUP";
    if (!pickup && map && !deliveryLocation) {
      showToast("Please tap \"Use my current location\" or drag the pin to your delivery spot first.", true);
      flashInvalid("map");
      return;
    }
    if (!pickup && !map && !deliveryLocation && manualAddress.trim().length < 5) {
      showToast("Please type your delivery address first.", true);
      flashInvalid("manual-address");
      return;
    }
    addressNote = document.getElementById("address-note").value.trim();
    if (!pickup && !addressNote) {
      showToast("Please add a note for the rider (unit number or where to deliver).", true);
      flashInvalid("address-note");
      return;
    }
    if (timing === "SCHEDULED" && (!scheduleDate || !scheduleTime)) {
      showToast("Please pick a delivery date and time.", true);
      flashInvalid("schedule-picker");
      return;
    }
    // Kitchen-hours gate only applies to "right away" orders -- scheduled
    // (pre-order) orders can proceed to payment 24/7.
    if (timing !== "SCHEDULED" && SHOP_INFO.isOpen === false) {
      showClosedScreen();
      return;
    }

    if (!pickup && needsManualFee) {
      await requestDeliveryFeeAndWait();
    } else {
      // The fee is worked out by currentDeliveryFee() when the review screen renders
      // (free or the small fee for <=2km depending on the food total, 50 for 2-5km);
      // typed manual addresses without a pin fall through to manual.
      renderReviewScreen();
      showScreen("review-screen");
    }
  });

  document.getElementById("waiting-fee-back-btn").addEventListener("click", () => {
    feePollActive = false;
    showScreen("delivery-screen");
  });

  document.querySelectorAll("[data-pay]").forEach((btn) => {
    btn.addEventListener("click", () => {
      paymentMethod = btn.dataset.pay;
      document.querySelectorAll("[data-pay]").forEach((b) => b.classList.toggle("active", b === btn));
      applyPaymentMethodUI();
    });
  });

  document.getElementById("slip-input").addEventListener("change", (e) => {
    slipFile = e.target.files[0] || null;
    const preview = document.getElementById("slip-preview");
    if (slipFile) {
      preview.innerHTML = `<img src="${URL.createObjectURL(slipFile)}" alt="Slip preview" />`;
      preview.classList.remove("hidden");
    } else {
      preview.classList.add("hidden");
    }
    updatePlaceOrderEnabled();
  });

  // Name/phone are now collected on the cart screen (see cart-name-input /
  // cart-phone-input wiring above), not here on the review screen.

  document.getElementById("place-order-btn").addEventListener("click", submitOrder);
  document.getElementById("new-order-btn").addEventListener("click", resetOrder);
  document.getElementById("closed-back-btn").addEventListener("click", () => showScreen("menu-screen"));
  document.getElementById("closed-schedule-btn").addEventListener("click", switchToScheduled);
}

init();
