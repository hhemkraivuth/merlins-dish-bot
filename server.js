// ============================================================
// MERLIN'S DISH -- LINE BOT + LIFF ORDERING APP
// ============================================================
// This server now does two jobs:
//   1. The LINE Messaging API webhook (/webhook) -- unchanged, handles
//      the "menu" text trigger for people who don't use the app,
//      admin commands, greetings, and pushing order confirmations.
//   2. The LIFF ordering app's backend (/api/*) -- serves menu data
//      to the web app in /public, and receives finished orders from
//      it (see handlePlaceOrder below). The web app itself lives in
//      /public/index.html, style.css, and app.js.
//
// Admin (you) can text the bot directly from your own LINE account:
//   "remove <item>"         -> takes a dish off the menu for good (survives restarts)
//   "restore <item>"        -> puts a removed dish back ("restore" alone lists them)
//   "additem <category> | <name> | <price> | <description>"
//                           -> adds a new dish, then send its photo (see below)
//   "setimage <item>"       -> then send a photo to set or replace that dish's photo
//   "stock"                 -> lists sold-out items and any tracked stock counts
//   "soldout <item_id>"     -> hides that item from customers
//   "instock <item_id>"     -> brings it back with no stock limit
//   "keywords"              -> lists every short keyword for dishes, sizes and pasta
//   "left <item> <n>"       -> same as setstock, e.g. "left chix 5" ("left chix 0" = sold out)
//   "left tpb 3, bolo 8, noir 0" -> several dishes in one message (commas or one per line), 0 = sold out
//   "setstock <item_id> <n>" -> sets a remaining-count limit for that item;
//                                the bot won't let customers order more than
//                                this, and it auto-decreases as orders come in
// Item ids are the short codes in menu.js (e.g. rws_r, bolognese).
//
// You should not need to touch this file for day-to-day changes.
// Prices, dish names, categories, and dish images live in menu.js instead.
//
// PRE-ORDER / SCHEDULED DELIVERY (added):
//   Customers can schedule delivery for a future weekday time slot
//   instead of ordering "right away". Slots run 11:00-21:00 every 30
//   minutes, weekdays only, and must be at least 2 hours from the
//   moment of ordering (same-day pre-orders are allowed if a slot is
//   still >=2hrs out). Payment/slip verification works the exact same
//   way and is available 24/7, even when the kitchen itself is closed
//   -- only "right away" orders are blocked while closed. See
//   scheduling.js for the date/time logic and scheduled-reminder.js
//   for the private-group reminder pushes.
// ============================================================

require("dotenv").config();
const path = require("path");
const express = require("express");
const multer = require("multer");
const line = require("@line/bot-sdk");
const axios = require("axios");
const FormData = require("form-data");
const cloudinary = require("cloudinary").v2;
const dayjs = require("dayjs");
require("dayjs/plugin/utc");
require("dayjs/plugin/timezone");
const { MENU, CATEGORIES, PASTA_OPTIONS, SIZE_OPTIONS } = require("./menu");
const noodleLib = require("./noodles");
const aliasLib = require("./aliases");
const stockState = require("./stockState");
const { resolveItemId, resolveVariantId, ITEM_ALIASES, SIZE_ALIASES, PASTA_ALIASES } = aliasLib;
const { splitCloseReason, isPastDayRolled, removeDaysFromClosures } = require("./closeText");
const { variantRemainingList } = require("./variantStock");
const stockSale = require("./stockSale");
const countedAt = new Map(); // dish id -> when its stock was last counted
const { activePromoForItem, discountedPrice, getStorewidePromo, setStorewidePromo, getItemPromos, setItemPromo, clearItemPromo, bangkokTodayStr, isPromoLiveToday } = require("./promos");
const { isAnnouncementLiveToday, getAnnouncement, setAnnouncement, clearAnnouncement } = require("./announcements");
const { logOrder, logMenuTap, getTodaysMaxOrderNo, getDishOrderCounts, hasPassedAgeCheck, logAgeCheck } = require("./sheetLogger");
const { checkAge, todayBangkokISO, CONSENT_TEXT, MESSAGES: AGE_MESSAGES } = require("./ageGate");
const {
  getCustomer,
  getCustomerByLineId,
  recordOrder,
  normalisePhone,
  getRewardConfig,
  setRewardConfig,
  parseRewardChangeCommand,
  TIER_LOW,
  TIER_HIGH,
} = require("./customerStore");
const {
  TZ: SCHEDULE_TZ,
  firstAvailableDate,
  slotsForDate,
  validateSchedule,
  setDateBlocker,
  setSlotBlocker,
  isDateBlocked,
} = require("./scheduling");
const { markOrderForReminderJob, startReminderCron } = require("./scheduled-reminder");
const { isRiderMessage, relayRider, relayGrabScreen } = require("./riderRelay");
const menuStore = require("./menuStore");

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

const hasCloudinaryCreds =
  !!process.env.CLOUDINARY_CLOUD_NAME && !!process.env.CLOUDINARY_API_KEY && !!process.env.CLOUDINARY_API_SECRET;
if (hasCloudinaryCreds) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });
}

// Saves a slip photo permanently (for your own accounting records) and
// returns a stable URL, or null if Cloudinary isn't configured yet or
// the upload fails -- callers should treat that as "couldn't archive
// it, but don't block the order over it."
async function uploadSlipPhoto(buffer, mimetype) {
  if (!hasCloudinaryCreds) return null;
  try {
    const base64 = `data:${mimetype || "image/jpeg"};base64,${buffer.toString("base64")}`;
    const result = await cloudinary.uploader.upload(base64, {
      folder: "merlins-dish-slips",
      resource_type: "image",
    });
    return result.secure_url;
  } catch (err) {
    console.error("Cloudinary slip upload failed (order still proceeds):", err.message);
    return null;
  }
}

// Same idea as uploadSlipPhoto, but for dish photos sent from the LINE
// group. Stored in its own Cloudinary folder and shrunk to a sensible
// size so the menu stays quick to load. Returns a URL, or null on failure.
async function uploadMenuPhoto(buffer, mimetype) {
  if (!hasCloudinaryCreds) return null;
  try {
    const base64 = `data:${mimetype || "image/jpeg"};base64,${buffer.toString("base64")}`;
    const result = await cloudinary.uploader.upload(base64, {
      folder: "merlins-dish-menu",
      resource_type: "image",
      transformation: [{ width: 1000, crop: "limit", quality: "auto" }],
    });
    return result.secure_url;
  } catch (err) {
    console.error("Cloudinary menu photo upload failed:", err.message);
    return null;
  }
}

// The dish waiting for its photo: set by "additem" / "setimage", used by
// the next photo you send, and forgotten after 15 minutes.
let pendingMenuImage = null; // { itemId, expiresAt }
const MENU_IMAGE_WINDOW_MS = 15 * 60 * 1000;

const config = {
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
  channelSecret: process.env.LINE_CHANNEL_SECRET,
};
const client = new line.Client(config);
const app = express();
app.use(express.static(path.join(__dirname, "public")));

// Pre-order reminder cron -- pushes "1 hour before" and "kitchen open"
// reminders to your private group for scheduled orders. See
// scheduled-reminder.js for the exact firing rules.
startReminderCron(async (text) => {
  const target = process.env.LINE_INTERNAL_TARGET_ID;
  if (!target) return;
  try {
    await client.pushMessage(target, { type: "text", text });
  } catch (err) {
    console.error("Failed to push scheduled-order reminder:", err.message);
  }
});

// In-memory cart/session per customer. Resets if the server restarts --
// fine for a solo, evening-only operation.
const sessions = new Map();
function getSession(userId) {
  if (!sessions.has(userId)) {
    sessions.set(userId, { step: "idle", cart: {} });
  }
  return sessions.get(userId);
}
function resetSession(userId) {
  sessions.set(userId, { step: "idle", cart: {} });
}

// Sold-out items, controlled by you via LINE text commands. Also resets
// on restart -- if that ever matters to you, say so and we'll persist it.
const soldOut = new Set();

// Sold-out VARIANTS -- a specific size or pasta choice within a dish that
// still has other sizes/choices available, e.g. "Large" Red Wine Beef
// Stew sold out but "Regular" still fine, or "Bolognese with Lumache"
// out but every other pasta choice for Bolognese still fine. Keyed as
// "itemId:variantId" (e.g. "rws:large", "bolognese:lumache") -- variantId
// is a SIZE_OPTIONS id for requiresSize dishes, or a PASTA_OPTIONS id for
// requiresPasta dishes. Checked in ADDITION to soldOut/stockCount above,
// never instead of -- marking the whole item sold out still takes the
// whole thing off the menu regardless of what's in this set.
const soldOutVariants = new Set();
// Remaining stock per variant, set via "setstock <itemId> <sizeOrPastaId> <n>".
// Mirrors the whole-item `stockCount` map below but keyed the same way as
// soldOutVariants. If a variant has no entry here, it's unlimited (subject
// to the whole item's own stockCount/soldOut, checked separately).
const variantStockCount = new Map();
function variantKey(itemId, variantId) {
  return `${itemId}:${variantId}`;
}
function remainingVariantStock(itemId, variantId) {
  const key = variantKey(itemId, variantId);
  return variantStockCount.has(key) ? variantStockCount.get(key) : Infinity;
}
// Called when an order is accepted: takes the ordered quantity off a
// size/pasta count, if one was set, and marks it sold out at zero.
function deductVariantStock(itemId, variantId, qty) {
  if (!variantId) return;
  const key = variantKey(itemId, variantId);
  if (!variantStockCount.has(key)) return;
  const remaining = variantStockCount.get(key) - qty;
  variantStockCount.set(key, remaining);
  if (remaining <= 0) soldOutVariants.add(key);
}
function variantIdForEntry(itemId, entry) {
  const dish = MENU.find((d) => d.id === itemId);
  if (!dish) return null;
  if (dish.requiresSize) return entry.sizeChoice || null;
  if (dish.requiresPasta) return entry.pastaChoice || null;
  return null;
}
function isVariantUnavailable(itemId, variantId) {
  return soldOutVariants.has(variantKey(itemId, variantId)) || remainingVariantStock(itemId, variantId) <= 0;
}

// Manual "close"/"open" override, controlled by you via LINE text commands
// in your private group (see handleAdminCommand). Resets on restart --
// if you close and the bot redeploys, it'll come back to normal hours
// automatically, so remember to re-close if that happens on a day off.
// null = no override, follow the regular Mon-Fri 11:00-13:30 / 15:00-21:00 schedule.
// true = force open even outside/on a normally-closed day.
// false = force closed even during normal hours.
let manualOpenOverride = null;

// Scheduled closures, set via "close D/M" or "close D/M-D/M" in the private
// group -- e.g. "close 11/9" or "close 11/9-13/9". D/M matches the DD/MM/YYYY
// convention used elsewhere. Each entry is { start: "YYYY-MM-DD", end: "YYYY-MM-DD" }
// (inclusive), assumed to be the current or next occurrence of that date in
// Bangkok time. Checked automatically every time isShopOpen() runs -- no
// need to remember to text "open" afterwards, it clears itself once the
// date range has passed. Resets on restart, same as manualOpenOverride.
let scheduledClosures = [];

// Part-day blocks for scheduled orders, set with "block 13/11 11:00-14:00" in the private group or from the back
// office Index page: { date: "YYYY-MM-DD", start: "HH:MM", end: "HH:MM" }. Every 30 minute slot from start to end,
// both included, can't be booked. Right away orders are not affected. Past dates are dropped when the list is read.
let slotBlocks = [];
function liveSlotBlocks() {
  const todayStr = bangkokDateStr(bangkokNow());
  slotBlocks = slotBlocks.filter((b) => b.date >= todayStr);
  return slotBlocks;
}

// One-off opening windows for a single date, for closing early or opening late: { date: "YYYY-MM-DD", open: "HH:MM", close: "HH:MM" }.
// On that date the window replaces the normal hours (no lunch gap). Set from the back office web app.
let specialHours = [];
function specialHoursToday() {
  const todayStr = bangkokDateStr(bangkokNow());
  specialHours = specialHours.filter((x) => x.date >= todayStr);
  return specialHours.find((x) => x.date === todayStr) || null;
}
function minutesOf(hhmm) {
  const [h, m] = String(hhmm).split(":").map(Number);
  return h * 60 + m;
}

// Regular hours: Monday-Friday, 11:00-13:30 and 15:00-21:00, Bangkok time
// (UTC+7, no DST). Closed during the 13:30-15:00 gap and on weekends by
// default. This is the default until Lily changes it or texts a special
// closing date into the private LINE group.
//
// NOTE: these "right away" hours are separate from pre-order scheduling
// hours (see scheduling.js), which run 11:00-21:00 continuously (no
// 13:30-15:00 gap) since a pre-order can be prepped ahead of time.
const OPEN_HOUR = 11;
const OPEN_MINUTE = 0;
const LUNCH_CLOSE_HOUR = 13;
const LUNCH_CLOSE_MINUTE = 30;
const DINNER_OPEN_HOUR = 15;
const DINNER_OPEN_MINUTE = 0;
const CLOSE_HOUR = 21;
const CLOSE_MINUTE = 0;

function bangkokNow() {
  // The server's own clock may be in any timezone (Railway defaults to
  // UTC) -- always compute "now" as if read from a Bangkok wall clock.
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Bangkok" }));
}

// "YYYY-MM-DD" for the given Bangkok-time Date, used to compare against
// scheduledClosures without any timezone ambiguity.
function bangkokDateStr(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

// Parses "D/M" or "D/M-D/M" into { start, end, startWasToday } YYYY-MM-DD
// strings, picking the current year, or next year if that date has
// already passed this year (so closing dates typed in December for
// January still land correctly). Returns null if the text doesn't look
// like a valid date/range.
//
// The START token (only) also accepts the literal word "today" (any
// case), which resolves to the current Bangkok-time date. This works
// identically across every command that calls this function (close,
// promo, itempromo, announce) -- there's nothing announce-specific
// about it, so mixing "today" on one command and an explicit D/M on
// another within the same campaign period just works. "today" is NOT
// accepted as the END token -- an end date is still required and must
// be a real D/M value.
//
// startWasToday is true only when the start token was literally typed
// as "today". It's a PERMANENT label choice, not a live check -- once
// set, it stays true forever, even after that date is long in the past.
// It exists purely so CUSTOMER-facing displays can print the word
// "Today" instead of a resolved date. Every ADMIN-facing display in
// this file (announce/promo/itempromo status checks, close/status
// replies, confirmation messages) MUST ignore this flag and always
// print the real resolved "start" date instead, so you're never left
// guessing what date something actually means. Only the customer-facing
// announcement payload (/api/menu's dateRangeDisplay) should honour it.
function parseCloseDateRange(rest) {
  const parts = rest.split("-").map((p) => p.trim());
  if (parts.length !== 1 && parts.length !== 2) return null;

  const parseOne = (str, roll = true) => {
    const m = str.match(/^(\d{1,2})\/(\d{1,2})$/);
    if (!m) return null;
    const day = parseInt(m[1], 10);
    const month = parseInt(m[2], 10);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const now = bangkokNow();
    let year = now.getFullYear();
    let candidate = new Date(year, month - 1, day);
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (roll && candidate < today) {
      year += 1;
      candidate = new Date(year, month - 1, day);
    }
    if (candidate.getMonth() !== month - 1 || candidate.getDate() !== day) return null; // e.g. 31/4
    return bangkokDateStr(candidate);
  };

  // "today" is only meaningful as a start date -- an explicit end date
  // is still always required, so this does NOT introduce open-ended
  // ranges. It resolves against the same Bangkok wall clock as every
  // other date in this file.
  const parseStart = (str) => {
    if (str.trim().toLowerCase() === "today") return { date: bangkokDateStr(bangkokNow()), wasToday: true };
    const date = parseOne(str);
    return date ? { date, wasToday: false } : null;
  };

  // A run that began in the past and ends today or later ("12/11-16/11" typed on the 14th) keeps this year's start, instead of
  // rolling the start into next year and finding it after the end.
  if (parts.length === 2 && parts[0].toLowerCase() !== "today") {
    const rawStart = parseOne(parts[0], false);
    const rawEnd = parseOne(parts[1], false);
    const todayStr = bangkokDateStr(bangkokNow());
    if (rawStart && rawEnd && rawStart < todayStr && rawEnd >= todayStr && rawEnd >= rawStart) {
      return { start: rawStart, end: rawEnd, startWasToday: false };
    }
  }

  const startResult = parseStart(parts[0]);
  if (!startResult) return null;
  const end = parts.length === 2 ? parseOne(parts[1]) : startResult.date;
  if (!end) return null;
  if (end < startResult.date) return null;
  return { start: startResult.date, end, startWasToday: startResult.wasToday };
}

function formatDateRangeForDisplay(range) {
  const fmt = (str) => {
    const [y, m, d] = str.split("-");
    return `${d}/${m}/${y}`;
  };
  return range.start === range.end ? fmt(range.start) : `${fmt(range.start)}-${fmt(range.end)}`;
}

const LONG_MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

// "15 September - 30 September 2026" style, used for announcement
// messages. Other admin commands (promo, closures) keep the short
// D/M/YYYY format via formatDateRangeForDisplay, this one is
// announcement-only per Lily's request.
//
// honourToday (default false): when true AND range.startWasToday is
// true, the start half prints as the literal word "Today" instead of
// the resolved date. This is a CUSTOMER-facing display choice only --
// every admin-facing call site (status checks, confirmations back to
// Lily) must call this WITHOUT honourToday (or leave it false/omitted)
// so admin text always shows the real date and never "Today", avoiding
// any confusion about what date something actually means. Once
// startWasToday is true it stays true forever -- this is a permanent
// label, not a live "is it actually today" check, so a stale
// announcement from last month still shows "Today" here if that's
// literally what was typed when it was set.
function formatDateRangeLong(range, honourToday) {
  const fmt = (str) => {
    const [y, m, d] = str.split("-");
    return { day: parseInt(d, 10), month: LONG_MONTH_NAMES[parseInt(m, 10) - 1], year: y };
  };
  const end = fmt(range.end);
  const startLabel = honourToday && range.startWasToday ? "Today" : null;

  if (startLabel) {
    // "Today - 31 December 2026" -- start never needs a year/month of
    // its own since it's just the word "Today".
    return range.start === range.end ? startLabel : `${startLabel} - ${end.day} ${end.month} ${end.year}`;
  }

  const start = fmt(range.start);
  if (range.start === range.end) return `${start.day} ${start.month} ${start.year}`;
  if (start.year === end.year && start.month === end.month) {
    return `${start.day} - ${end.day} ${end.month} ${end.year}`;
  }
  return `${start.day} ${start.month}${start.year !== end.year ? ` ${start.year}` : ""} - ${end.day} ${end.month} ${end.year}`;
}

// True if today (Bangkok time) falls inside any scheduled closure. Also
// prunes closures whose end date has already passed, so the list doesn't
// grow forever and "status" doesn't show stale dates.
function isScheduledClosureToday() {
  const todayStr = bangkokDateStr(bangkokNow());
  scheduledClosures = scheduledClosures.filter((r) => r.end >= todayStr);
  return scheduledClosures.some((r) => todayStr >= r.start && todayStr <= r.end);
}

// Scheduled orders follow the shop's closed dates: a date inside a scheduled
// closure can't be booked, and neither can today when the shop is closed for
// the day. Ordinary closed hours never block a scheduled order.
setDateBlocker((dateStr) =>
  scheduledClosures.some((r) => dateStr >= r.start && dateStr <= r.end) ||
  (manualOpenOverride === false && dateStr === bangkokDateStr(bangkokNow()))
);

setSlotBlocker((dateStr, hhmm) => slotBlocks.some((b) => b.date === dateStr && hhmm >= b.start && hhmm <= b.end));

// "11", "11.30", "11:30" -> "11:00", "11:30". Returns null if it isn't a time.
function parseBlockTime(str) {
  const m = String(str).trim().match(/^(\d{1,2})(?:[:.](\d{2}))?$/);
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const min = m[2] ? parseInt(m[2], 10) : 0;
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

// "13/11 11:00-14:00" -> { date, start, end } or null.
function parseBlockText(rest) {
  const m = String(rest).trim().match(/^(\S+)\s+(\S+?)\s*-\s*(\S+)$/);
  if (!m) return null;
  const range = parseCloseDateRange(m[1]);
  const start = parseBlockTime(m[2]);
  const end = parseBlockTime(m[3]);
  if (!range || range.start !== range.end || !start || !end || end < start) return null;
  return { date: range.start, start, end };
}

function formatBlock(b) {
  const [y, mo, d] = b.date.split("-");
  return `${d}/${mo}/${y} ${b.start}-${b.end}`;
}

function isShopOpen() {
  if (manualOpenOverride !== null) return manualOpenOverride;
  if (isScheduledClosureToday()) return false;
  const special = specialHoursToday();
  if (special) {
    const nowS = bangkokNow();
    const mins = nowS.getHours() * 60 + nowS.getMinutes();
    return mins >= minutesOf(special.open) && mins < minutesOf(special.close);
  }
  const now = bangkokNow();
  const day = now.getDay(); // 0 = Sunday, 6 = Saturday
  if (day === 0 || day === 6) return false;
  const minutesNow = now.getHours() * 60 + now.getMinutes();
  const openStart = OPEN_HOUR * 60 + OPEN_MINUTE;
  const lunchClose = LUNCH_CLOSE_HOUR * 60 + LUNCH_CLOSE_MINUTE;
  const dinnerOpen = DINNER_OPEN_HOUR * 60 + DINNER_OPEN_MINUTE;
  const closeEnd = CLOSE_HOUR * 60 + CLOSE_MINUTE;
  const inLunchWindow = minutesNow >= openStart && minutesNow < lunchClose;
  const inDinnerWindow = minutesNow >= dinnerOpen && minutesNow < closeEnd;
  return inLunchWindow || inDinnerWindow;
}

function closedMessage() {
  if (manualOpenOverride === false) {
    return "Merlin's Dish is closed today. Sorry for the inconvenience, please check back another day! 🙏";
  }
  if (manualOpenOverride === null && isScheduledClosureToday()) {
    return "Merlin's Dish is closed today for a scheduled day off. Sorry for the inconvenience, please check back another day! 🙏";
  }
  const specialNow = manualOpenOverride === null ? specialHoursToday() : null;
  if (specialNow) {
    return `Merlin's Dish is open ${specialNow.open}-${specialNow.close} today. We're closed right now, please come back during those hours, or schedule an order for another time! 🕐`;
  }
  return `Merlin's Dish is open Monday-Friday, 11:00-13:30 and 15:00-21:00. We're closed right now, please come back during our hours! 🕐`;
}

// Pending ">5km" delivery-fee requests from the LIFF app, waiting on you
// to reply with a number in your private group. Keyed by a short request
// id; oldest unresolved request is matched to your next numeric reply.
// This assumes you're not juggling many >5km orders at the exact same
// moment -- reasonable for a solo, low-volume kitchen, but worth knowing
// if that ever changes.
const pendingFeeRequests = new Map();
function makeRequestId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// Simple daily order number: 001 for the first order of the day (Bangkok
// time), 002 for the next, and so on. The number is given out the first
// time a customer reaches you (a delivery-fee request, or a placed order)
// and stays the same for that customer's whole order. After a restart the
// counter carries on from the highest number already logged in the Orders
// sheet today (column M), so numbers don't repeat. A customer who asks for
// a fee and never orders leaves a gap in the sequence, which is harmless.
let orderNoDate = null;
let orderNoCounter = 0;
let orderNoSeed = Promise.resolve(0);
async function nextOrderNo() {
  const today = new Date().toLocaleDateString("en-GB", { timeZone: "Asia/Bangkok" });
  if (orderNoDate !== today) {
    orderNoDate = today;
    orderNoCounter = 0;
    orderNoSeed = getTodaysMaxOrderNo(today);
  }
  const seeded = await orderNoSeed;
  orderNoCounter = Math.max(orderNoCounter, seeded) + 1;
  return String(orderNoCounter).padStart(3, "0");
}

// A tappable Google Maps link for the private group: exact pin when the
// customer dropped one, otherwise a search for the typed address.
function mapsLinkFor(location, addressText) {
  if (location && typeof location.lat === "number" && typeof location.lng === "number") {
    return `https://www.google.com/maps?q=${location.lat},${location.lng}`;
  }
  if (addressText && addressText.trim()) {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(addressText.trim())}`;
  }
  return null;
}

// Remaining stock per item, controlled by "setstock <id> <n>". If an item
// has no entry here, it's treated as unlimited. Also resets on restart.
const stockCount = new Map();
function remainingStock(itemId) {
  return stockCount.has(itemId) ? stockCount.get(itemId) : Infinity;
}
// True when a dish has size/pasta variants AND every one of them is
// individually sold out (soldOutVariants) -- i.e. nothing orderable is
// left even though the dish itself was never marked sold out at the
// item level. Dishes with no variants (requiresSize/requiresPasta both
// false) always return false here, since they have nothing to check.
function allVariantsSoldOut(itemId) {
  const dish = MENU.find((d) => d.id === itemId);
  if (!dish) return false;
  const variantList = dish.requiresSize ? SIZE_OPTIONS : dish.requiresPasta ? PASTA_OPTIONS : [];
  if (variantList.length === 0) return false;
  return variantList.every((v) => isVariantUnavailable(itemId, v.id));
}

// The single source of truth for "can a customer order this dish right
// now" -- used for the customer-facing menu (availableMenu, category
// listing, LIFF /api/menu, checkout re-validation) AND for the admin
// "stock" display's tick/cross. Covers all three ways a dish can become
// unorderable: explicit "soldout <id>", remaining count hitting 0, or
// every one of its size/pasta variants being individually sold out.
function isUnavailable(itemId) {
  return soldOut.has(itemId) || remainingStock(itemId) <= 0 || allVariantsSoldOut(itemId);
}

// ---------- small helpers ----------

function availableMenu() {
  return MENU.filter((d) => !isUnavailable(d.id));
}

// Cart entries are keyed by a "line id", not just the item id, because the
// same dish can appear as separate lines with different pasta choices
// (e.g. two Bolognese lines, one with Spaghetti, one with Rigatoni).
// Each entry looks like: { itemId, qty, pastaChoice }
// A "side_pasta" itemId is a standalone add-on line, not a real MENU item.

function cartLines(cart) {
  return Object.entries(cart)
    .filter(([, entry]) => entry.qty > 0)
    .map(([lineId, entry]) => {
      if (entry.itemId === "side_pasta") {
        const pasta = PASTA_OPTIONS.find((p) => p.id === entry.pastaChoice);
        return {
          id: lineId,
          name: `Side Pasta -- ${pasta ? pasta.name : entry.pastaChoice}`,
          price: pasta ? pasta.extraPrice : 0,
          qty: entry.qty,
        };
      }
      const dish = MENU.find((d) => d.id === entry.itemId);
      const pasta = entry.pastaChoice ? PASTA_OPTIONS.find((p) => p.id === entry.pastaChoice) : null;
      const surcharge = pasta && dish.requiresPasta ? pasta.mandatorySurcharge || 0 : 0;
      const name = pasta ? `${dish.name} (${pasta.name})` : dish.name;
      return { id: lineId, name, price: dish.price + surcharge, qty: entry.qty };
    });
}

// Total quantity of a given real menu item already sitting in the cart,
// across all its pasta-choice variations -- used for stock checks.
function qtyInCartForItem(cart, itemId) {
  return Object.values(cart)
    .filter((entry) => entry.itemId === itemId)
    .reduce((sum, entry) => sum + entry.qty, 0);
}

function ordinalSuffix(n) {
  const rem100 = n % 100;
  if (rem100 >= 11 && rem100 <= 13) return "th";
  switch (n % 10) {
    case 1: return "st";
    case 2: return "nd";
    case 3: return "rd";
    default: return "th";
  }
}

function cartTotal(cart) {
  return cartLines(cart).reduce((sum, l) => sum + l.price * l.qty, 0);
}

function cartSummaryText(cart) {
  const lines = cartLines(cart);
  if (lines.length === 0) return "Your cart is empty.";
  const body = lines.map((l) => `${l.qty}x ${l.name} — ฿${l.price * l.qty}`).join("\n");
  return `Your order so far:\n${body}\n\nTotal: ฿${cartTotal(cart)}`;
}

const branchLib = require("./branches");

// Straight-line distance in km between two coordinates (Haversine formula).
function distanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Delivery fee tiers, mirrored from public/app.js's computeDeliveryFee():
// 0-2km: free when the food total (after promos and loyalty rewards) reaches
// FREE_DELIVERY_MIN, otherwise a flat SMALL_ORDER_FEE. 2-5km: flat ฿50 no
// matter how much is ordered. 5-7.5km: flat ฿120. 7.5-10km: flat ฿180.
// Beyond 10km needs Merlin's manual confirmation.
// Both numbers can be changed in Railway variables, no code edit needed.
// All of these can also be changed from the back office web app (see adminApi.js), which saves them
// to the Shop Settings tab so they survive a restart.
let FREE_DELIVERY_MIN = Number(process.env.FREE_DELIVERY_MIN || 300);
let SMALL_ORDER_FEE = Number(process.env.SMALL_ORDER_FEE || 30);
const ZONE_FEES = { zone2to5: 50, zone5to75: 120, zone75to10: 180 };
function computeDeliveryFee(km, foodTotal) {
  if (km <= 2) {
    return { fee: foodTotal >= FREE_DELIVERY_MIN ? 0 : SMALL_ORDER_FEE, manual: false };
  }
  if (km <= 5) return { fee: ZONE_FEES.zone2to5, manual: false };
  if (km <= 7.5) return { fee: ZONE_FEES.zone5to75, manual: false };
  if (km <= 10) return { fee: ZONE_FEES.zone75to10, manual: false };
  return { fee: null, manual: true };
}

// Chat (legacy) flow: the fee depends on the cart total, which can still
// change after the location is shared, so always work it out fresh.
function legacyDeliveryFee(session) {
  if (session.needsManualFee === false && session.distanceKm != null) {
    return computeDeliveryFee(session.distanceKm, cartTotal(session.cart)).fee;
  }
  return session.deliveryFee || 0;
}

// Best-effort: turn coordinates from the LIFF app's map into something
// you can actually act on -- a readable address (via OpenStreetMap's
// free Nominatim service, no API key needed) plus a Google Maps link
// you can tap to open directly and share with a Grab rider. If the
// reverse-geocode lookup fails for any reason, the Maps link alone is
// still enough to work with.
async function describeLocation(lat, lng) {
  const mapsLink = `https://www.google.com/maps?q=${lat},${lng}`;
  try {
    const res = await axios.get("https://nominatim.openstreetmap.org/reverse", {
      params: { lat, lon: lng, format: "json" },
      headers: { "User-Agent": "MerlinsDishBot/1.0" },
      timeout: 5000,
    });
    if (res.data && res.data.display_name) {
      return `${res.data.display_name}\n${mapsLink}`;
    }
  } catch (err) {
    console.error("Reverse geocode failed (Maps link still included):", err.message);
  }
  return mapsLink;
}

// ---------- menu display (categories + Flex carousel) ----------

function availableInCategory(catId) {
  return MENU.filter((d) => d.category === catId && !isUnavailable(d.id));
}

function buildPastaFlex(mode, itemId) {
  // mode is "pastafor" (mandatory choice tied to a specific dish) or
  // "sidepasta" (optional add-on, includes a "No thanks" card at the end).
  const bubbles = PASTA_OPTIONS.filter((p) => !(mode === "pastafor" ? p.hideInPasta : p.hideInPairing)).map((p) => {
    const data = mode === "pastafor" ? `pastafor:${itemId}:${p.id}` : `sidepasta:${p.id}`;
    const bodyContents = [{ type: "text", text: p.name, weight: "bold", size: "md", wrap: true }];
    if (mode === "sidepasta") {
      bodyContents.push({ type: "text", text: `+฿${p.extraPrice}`, size: "sm", color: "#999999" });
    } else if (p.mandatorySurcharge > 0) {
      bodyContents.push({ type: "text", text: `+฿${p.mandatorySurcharge}`, size: "sm", color: "#999999" });
    }
    const bubble = {
      type: "bubble",
      size: "micro",
      body: { type: "box", layout: "vertical", contents: bodyContents },
      footer: {
        type: "box",
        layout: "vertical",
        contents: [
          { type: "button", style: "primary", color: "#E8302A", action: { type: "postback", label: "Choose", data } },
        ],
      },
    };
    if (p.image) {
      bubble.hero = { type: "image", url: p.image, size: "full", aspectRatio: "1:1", aspectMode: "cover" };
    }
    return bubble;
  });

  if (mode === "sidepasta") {
    bubbles.push({
      type: "bubble",
      size: "micro",
      body: {
        type: "box",
        layout: "vertical",
        contents: [{ type: "text", text: "No thanks", weight: "bold", size: "md" }],
      },
      footer: {
        type: "box",
        layout: "vertical",
        contents: [
          { type: "button", style: "secondary", action: { type: "postback", label: "No thanks", data: "sidepasta:no" } },
        ],
      },
    });
  }

  return {
    type: "flex",
    altText: "Choose your pasta",
    contents: { type: "carousel", contents: bubbles },
  };
}

function buildMenuFlex(catId) {
  const bubbles = availableInCategory(catId).map((dish) => {
    const bubble = {
      type: "bubble",
      size: "kilo",
      body: {
        type: "box",
        layout: "vertical",
        spacing: "sm",
        contents: [
          { type: "text", text: dish.name, weight: "bold", size: "md", wrap: true },
          { type: "text", text: `฿${dish.price}`, size: "sm", color: "#999999" },
        ],
      },
      footer: {
        type: "box",
        layout: "vertical",
        contents: [
          {
            type: "button",
            style: "primary",
            color: "#E8302A",
            action: { type: "postback", label: "Add to order", data: `add:${dish.id}` },
          },
        ],
      },
    };
    // Only add an image block if this dish has one configured in menu.js.
    // Without this check, a missing/broken image URL would show a blank
    // broken-image icon instead of just skipping gracefully.
    if (dish.image) {
      bubble.hero = {
        type: "image",
        url: dish.image,
        size: "full",
        aspectRatio: "1:1",
        aspectMode: "cover",
      };
    }
    return bubble;
  });

  return {
    type: "flex",
    altText: "Merlin's Dish menu",
    contents: { type: "carousel", contents: bubbles },
  };
}

function categoryQuickReply() {
  return {
    items: CATEGORIES.map((c) => ({
      type: "action",
      action: { type: "postback", label: c.label, data: `category:${c.id}` },
    })),
  };
}

function categoryActionsQuickReply() {
  return {
    items: [
      { type: "action", action: { type: "postback", label: "🔙 All categories", data: "show_menu" } },
      { type: "action", action: { type: "postback", label: "✏️ Edit cart", data: "edit_order" } },
      { type: "action", action: { type: "postback", label: "✅ Checkout", data: "checkout" } },
      { type: "action", action: { type: "postback", label: "🗑 Clear cart", data: "clear" } },
      { type: "action", action: { type: "postback", label: "❌ Cancel order", data: "cancel_order_full" } },
    ],
  };
}

function qtyQuickReply(itemId) {
  const items = [1, 2, 3].map((n) => ({
    type: "action",
    action: { type: "postback", label: `${n}`, data: `qty:${itemId}:${n}` },
  }));
  return cancelOnlyQuickReply(items);
}

function cartActionsQuickReply() {
  return {
    items: [
      { type: "action", action: { type: "postback", label: "➕ Add more", data: "reopen_category" } },
      { type: "action", action: { type: "postback", label: "✏️ Edit cart", data: "edit_order" } },
      { type: "action", action: { type: "postback", label: "✅ Checkout", data: "checkout" } },
      { type: "action", action: { type: "postback", label: "🗑 Clear cart", data: "clear" } },
      { type: "action", action: { type: "postback", label: "❌ Cancel order", data: "cancel_order_full" } },
    ],
  };
}

// A real cart review: each item shown with its own remove button, not
// just "add more" or "clear everything". This is what "Edit cart" opens.
function buildCartReviewFlex(cart) {
  const lines = cartLines(cart);
  const rows = [];
  lines.forEach((l, i) => {
    if (i > 0) rows.push({ type: "separator", margin: "md" });
    rows.push({
      type: "box",
      layout: "horizontal",
      margin: "md",
      alignItems: "center",
      contents: [
        { type: "text", text: `${l.qty}x ${l.name}`, size: "sm", wrap: true, flex: 5 },
        { type: "text", text: `฿${l.price * l.qty}`, size: "sm", align: "end", flex: 2 },
        {
          type: "button",
          style: "link",
          height: "sm",
          flex: 1,
          action: { type: "postback", label: "🗑", data: `remove_line:${l.id}` },
        },
      ],
    });
  });

  return {
    type: "flex",
    altText: "Your cart",
    contents: {
      type: "bubble",
      size: "mega",
      body: {
        type: "box",
        layout: "vertical",
        spacing: "sm",
        contents: [
          { type: "text", text: "Your Cart", weight: "bold", size: "lg" },
          { type: "separator", margin: "md" },
          ...rows,
          { type: "separator", margin: "md" },
          { type: "text", text: `Total: ฿${cartTotal(cart)}`, weight: "bold", margin: "md" },
        ],
      },
    },
  };
}

async function showCartReview(userId, replyToken) {
  const session = getSession(userId);
  if (cartLines(session.cart).length === 0) {
    await client.replyMessage(replyToken, {
      type: "text",
      text: "Your cart is empty. What are you in the mood for?",
      quickReply: cancelOnlyQuickReply(categoryQuickReply().items),
    });
    return;
  }
  await client.replyMessage(replyToken, [
    buildCartReviewFlex(session.cart),
    {
      type: "text",
      text: "Tap 🗑 to remove an item, or use the buttons below.",
      quickReply: cartActionsQuickReply(),
    },
  ]);
}

async function handleRemoveLine(userId, replyToken, lineId) {
  const session = getSession(userId);
  delete session.cart[lineId];
  return showCartReview(userId, replyToken);
}

async function sendCategoryCarousel(replyToken, catId, leadText) {
  const cat = CATEGORIES.find((c) => c.id === catId);
  const flex = buildMenuFlex(catId);
  flex.quickReply = categoryActionsQuickReply();
  await client.replyMessage(replyToken, [
    { type: "text", text: leadText || `${cat.label} — tap a dish to add it 👇` },
    flex,
  ]);
}

// ---------- menu & cart handlers ----------

async function showMenu(userId, replyToken) {
  getSession(userId).step = "ordering";
  await client.replyMessage(replyToken, {
    type: "text",
    text: "What are you in the mood for?",
    quickReply: cancelOnlyQuickReply(categoryQuickReply().items),
  });
}

async function showCategoryMenu(userId, replyToken, catId) {
  const session = getSession(userId);
  session.step = "ordering";
  session.lastCategory = catId;
  await sendCategoryCarousel(replyToken, catId);
}

async function handleAddPrompt(userId, replyToken, itemId) {
  const session = getSession(userId);
  if (isUnavailable(itemId)) {
    const cat = session.lastCategory || (CATEGORIES[0] && CATEGORIES[0].id);
    await sendCategoryCarousel(replyToken, cat, "Sorry, that one's sold out today! Pick another below.");
    return;
  }
  session.pendingItemId = itemId;
  const dish = MENU.find((d) => d.id === itemId);

  // Bolognese/Ragu: ask which pasta FIRST, then how many -- one sauce
  // plus one noodle choice makes one plate, so the noodle has to be
  // picked before we can ask "how many of that plate would you like?"
  if (dish.requiresPasta) {
    await client.replyMessage(replyToken, [
      { type: "text", text: `Which pasta would you like with your "${dish.name}"?` },
      { ...buildPastaFlex("pastafor", itemId), quickReply: cancelOnlyQuickReply() },
    ]);
    return;
  }

  await client.replyMessage(replyToken, {
    type: "text",
    text: `How many "${dish.name}" would you like?`,
    quickReply: qtyQuickReply(itemId),
  });
}

// Called once a quantity has been picked. Any pending pasta choice
// (set earlier by handlePastaChosen, for Bolognese/Ragu) rides along
// automatically; everything else adds straight away, and a "mains"
// dish (a stew) gets offered pasta as a side add-on afterward.
async function proceedAfterQty(userId, replyToken, itemId, qty) {
  const dish = MENU.find((d) => d.id === itemId);
  const session = getSession(userId);
  const pastaChoice = session.pendingPastaChoice || null;
  session.pendingPastaChoice = null;
  await addToCart(userId, replyToken, itemId, qty, pastaChoice, dish.category === "mains");
}

async function handlePastaChosen(userId, replyToken, itemId, pastaId) {
  const session = getSession(userId);
  session.pendingItemId = itemId;
  session.pendingPastaChoice = pastaId;
  const dish = MENU.find((d) => d.id === itemId);
  const pasta = PASTA_OPTIONS.find((p) => p.id === pastaId);
  await client.replyMessage(replyToken, {
    type: "text",
    text: `How many "${dish.name}" (${pasta ? pasta.name : pastaId}) would you like?`,
    quickReply: qtyQuickReply(itemId),
  });
}

async function addToCart(userId, replyToken, itemId, qty, pastaChoice, offerSidePasta) {
  const session = getSession(userId);

  const remaining = remainingStock(itemId);
  if (remaining !== Infinity) {
    const already = qtyInCartForItem(session.cart, itemId);
    const available = remaining - already;
    const dish = MENU.find((d) => d.id === itemId);
    if (available <= 0) {
      session.pendingItemId = null;
      session.pendingQty = null;
      await client.replyMessage(replyToken, {
        type: "text",
        text: `Sorry, "${dish.name}" just sold out! You already have all we have left in your cart.`,
        quickReply: cartActionsQuickReply(),
      });
      return;
    }
    if (qty > available) {
      qty = available;
      await client.pushMessage(userId, {
        type: "text",
        text: `Heads up, only ${available} of "${dish.name}" left, so we've added ${available} instead.`,
      });
    }
  }

  const lineId = pastaChoice ? `${itemId}:${pastaChoice}` : itemId;
  const existing = session.cart[lineId];
  session.cart[lineId] = existing
    ? { ...existing, qty: existing.qty + qty }
    : { itemId, qty, pastaChoice: pastaChoice || null };
  session.pendingItemId = null;
  session.pendingQty = null;
  session.step = "ordering";

  if (offerSidePasta) {
    await client.replyMessage(replyToken, [
      { type: "text", text: `${cartSummaryText(session.cart)}\n\nWould you like to add pasta on the side?` },
      { ...buildPastaFlex("sidepasta", null), quickReply: cancelOnlyQuickReply() },
    ]);
    return;
  }

  await client.replyMessage(replyToken, {
    type: "text",
    text: cartSummaryText(session.cart),
    quickReply: cartActionsQuickReply(),
  });
}

async function handleSidePasta(userId, replyToken, pastaId) {
  const session = getSession(userId);
  if (pastaId !== "no") {
    const lineId = `side_pasta:${pastaId}`;
    const existing = session.cart[lineId];
    session.cart[lineId] = existing
      ? { ...existing, qty: existing.qty + 1 }
      : { itemId: "side_pasta", qty: 1, pastaChoice: pastaId };
  }
  await client.replyMessage(replyToken, {
    type: "text",
    text: cartSummaryText(session.cart),
    quickReply: cartActionsQuickReply(),
  });
}


async function handleClearCart(userId, replyToken) {
  const session = getSession(userId);
  session.cart = {};
  session.step = "ordering";
  if (session.lastCategory) {
    const cat = CATEGORIES.find((c) => c.id === session.lastCategory);
    await sendCategoryCarousel(replyToken, session.lastCategory, `Cart cleared. ${cat.label} — tap a dish to add it 👇`);
  } else {
    await client.replyMessage(replyToken, {
      type: "text",
      text: "Cart cleared. What are you in the mood for?",
      quickReply: categoryQuickReply(),
    });
  }
}

function cancelOnlyQuickReply(extraItems) {
  const items = extraItems ? [...extraItems] : [];
  items.push({ type: "action", action: { type: "postback", label: "❌ Cancel order", data: "cancel_order_full" } });
  return { items };
}

// Same as above, but also offers to go back and edit the cart -- for
// prompts before payment method is chosen, where reconsidering what's
// in the cart still makes sense (timing, location, address note).
function cancelAndEditQuickReply(extraItems) {
  const items = extraItems ? [...extraItems] : [];
  items.push({ type: "action", action: { type: "postback", label: "✏️ Edit cart", data: "edit_order" } });
  items.push({ type: "action", action: { type: "postback", label: "❌ Cancel order", data: "cancel_order_full" } });
  return { items };
}

async function handleCheckout(userId, replyToken) {
  const session = getSession(userId);
  if (cartLines(session.cart).length === 0) {
    await client.replyMessage(replyToken, {
      type: "text",
      text: "Your cart is empty -- add a dish first. What are you in the mood for?",
      quickReply: categoryQuickReply(),
    });
    return;
  }
  session.step = "awaiting_timing";
  await client.replyMessage(replyToken, {
    type: "text",
    text: "Would you like this delivered right away, or scheduled for later?",
    quickReply: cancelAndEditQuickReply([
      { type: "action", action: { type: "postback", label: "🕐 Right away", data: "timing:asap" } },
      { type: "action", action: { type: "postback", label: "📅 Schedule", data: "timing:schedule" } },
    ]),
  });
}

const ADDRESS_NOTE_PROMPT = "Please include unit number or a place to deliver for our rider eg. lobby";

async function askLocationPrompt(replyToken) {
  await client.replyMessage(replyToken, {
    type: "text",
    text:
      `Please share your delivery location so we can work out the fee, any of these work:\n` +
      `1. Tap the "+" icon > Location > choose your drop-off point\n` +
      `2. Paste a Google Maps link to your location\n` +
      `3. Type your full address`,
    quickReply: cancelAndEditQuickReply(),
  });
}

async function handleTimingAsap(userId, replyToken) {
  const session = getSession(userId);
  session.timing = "ASAP";
  session.scheduledFor = null;
  session.step = "awaiting_location";
  await askLocationPrompt(replyToken);
}

// Builds a quick-reply of weekday date options for the chat-bot scheduling
// flow (mirrors the LIFF app's calendar picker, adapted for LINE quick
// replies which can't show a real calendar widget). Offers the next 5
// bookable weekdays starting from firstAvailableDate().
function buildScheduleDateQuickReply() {
  const items = [];
  let d = firstAvailableDate();
  while (items.length < 5) {
    const label = d.format("ddd D/M"); // e.g. "Mon 29/9" -- fits LINE's 20-char quick-reply label limit
    items.push({
      type: "action",
      action: { type: "postback", label, data: `scheduledate:${d.format("YYYY-MM-DD")}` },
    });
    d = d.add(1, "day");
    while (![1, 2, 3, 4, 5].includes(d.day()) || isDateBlocked(d)) d = d.add(1, "day");
  }
  return cancelAndEditQuickReply(items);
}

async function handleTimingSchedule(userId, replyToken) {
  const session = getSession(userId);
  session.step = "awaiting_schedule_date";
  await client.replyMessage(replyToken, {
    type: "text",
    text: "Which day would you like it delivered? (Weekdays only)",
    quickReply: buildScheduleDateQuickReply(),
  });
}

async function handleScheduleDateChosen(userId, replyToken, dateStr) {
  const session = getSession(userId);
  const d = dayjs.tz(dateStr, SCHEDULE_TZ);
  const slots = slotsForDate(d);
  if (slots.length === 0) {
    // Slots can run out between listing the date and picking it (e.g.
    // waited too long on a same-day option) -- send them back to pick
    // a fresh date rather than dead-ending.
    await client.replyMessage(replyToken, {
      type: "text",
      text: "Sorry, no delivery times are left for that day anymore. Please pick another day.",
      quickReply: buildScheduleDateQuickReply(),
    });
    return;
  }
  session.pendingScheduleDate = dateStr;
  session.step = "awaiting_schedule_time";
  const timeItems = slots.map((hhmm) => ({
    type: "action",
    action: { type: "postback", label: hhmm, data: `scheduletime:${hhmm}` },
  }));
  // LINE quick replies cap at 13 items -- if more slots than that remain
  // (e.g. a fresh future day with the full 11:00-21:00 range), show only
  // the first 13; customers wanting a later slot can pick a different day
  // or, realistically, 13 half-hour options from 11:00 already covers
  // 11:00-17:00, which is plenty of choice in one screen.
  await client.replyMessage(replyToken, {
    type: "text",
    text: `What time on ${d.format("DD/MM/YYYY")}?`,
    quickReply: cancelAndEditQuickReply(timeItems.slice(0, 13)),
  });
}

async function handleScheduleTimeChosen(userId, replyToken, timeStr) {
  const session = getSession(userId);
  const dateStr = session.pendingScheduleDate;
  const validation = validateSchedule(dateStr, timeStr);
  if (!validation.valid) {
    await client.replyMessage(replyToken, {
      type: "text",
      text: `${validation.reason} Let's pick a day again.`,
      quickReply: buildScheduleDateQuickReply(),
    });
    return;
  }
  session.timing = "SCHEDULED";
  session.scheduledFor = validation.scheduledFor; // dayjs instance
  session.pendingScheduleDate = null;
  session.step = "awaiting_location";
  await client.replyMessage(replyToken, {
    type: "text",
    text: `You've selected delivery on ${validation.scheduledFor.format("DD/MM/YYYY")} at ${validation.scheduledFor.format("HH:mm")}. Please proceed to payment to confirm this order.`,
  });
  await askLocationPrompt(replyToken);
}

// ---------- delivery location & fee ----------

// Pulls latitude/longitude out of a Google Maps URL, checking the most
// specific pattern first (the exact pin, "!3d..!4d..") before falling
// back to the map's center point ("@lat,long") or a "q=lat,long" param.
function extractLatLngFromGoogleMapsUrl(url) {
  let m = url.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
  if (m) return { lat: parseFloat(m[1]), lng: parseFloat(m[2]) };
  m = url.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (m) return { lat: parseFloat(m[1]), lng: parseFloat(m[2]) };
  m = url.match(/[?&]q=(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (m) return { lat: parseFloat(m[1]), lng: parseFloat(m[2]) };
  return null;
}

// "Place share" links (as opposed to "pin drop" links) resolve to a
// q=<place name and address> parameter instead of coordinates. Getting
// real lat/lng out of those needs a paid Google Places API call, which
// this bot doesn't use -- so instead, pull out that readable address
// text and use it directly, at least saving a re-type and giving a
// clean, correctly formatted address rather than a customer's own typing.
function extractAddressFromGoogleMapsUrl(url) {
  const m = url.match(/[?&]q=([^&]+)/);
  if (!m) return null;
  const raw = m[1].replace(/\+/g, " ");
  try {
    const decoded = decodeURIComponent(raw);
    // A bare "lat,lng" q= param isn't a readable address, skip it --
    // extractLatLngFromGoogleMapsUrl already handles that case.
    if (/^-?\d+\.\d+,-?\d+\.\d+$/.test(decoded.trim())) return null;
    return decoded;
  } catch (e) {
    return null;
  }
}

async function handleGoogleMapsLink(userId, replyToken, url) {
  const session = getSession(userId);
  let coords = null;
  let readableAddress = null;
  try {
    // Short links (maps.app.goo.gl) usually redirect to the real
    // maps.google.com URL that contains the coordinates. But Google
    // often does this redirect via a JavaScript landing page rather
    // than a clean HTTP redirect, which a server-side fetch never runs.
    // So: try the final URL after any real HTTP redirects first, then
    // fall back to scanning the raw page content for an embedded maps
    // URL or coordinate pair, which is usually present as plain text
    // even when the JS redirect itself doesn't fire for us.
    const response = await axios.get(url, {
      maxRedirects: 10,
      timeout: 8000,
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
      validateStatus: () => true,
    });
    const finalUrl = (response.request && response.request.res && response.request.res.responseUrl) || url;
    coords = extractLatLngFromGoogleMapsUrl(finalUrl);
    readableAddress = extractAddressFromGoogleMapsUrl(finalUrl);

    if (!coords && typeof response.data === "string") {
      const body = response.data;
      const embeddedUrlMatch = body.match(/https:\/\/www\.google\.com\/maps[^\s"'<>\\]+/);
      if (embeddedUrlMatch) {
        const decodedEmbedded = decodeURIComponent(embeddedUrlMatch[0]);
        coords = extractLatLngFromGoogleMapsUrl(decodedEmbedded);
        if (!readableAddress) readableAddress = extractAddressFromGoogleMapsUrl(decodedEmbedded);
      }
      if (!coords) {
        coords = extractLatLngFromGoogleMapsUrl(body);
      }
    }
  } catch (err) {
    console.error("Failed to resolve Google Maps link:", err.message);
  }

  if (!coords) {
    session.addressBase = readableAddress || url;
    session.needsManualFee = true;
    session.distanceKm = null;
    session.step = "awaiting_address_note";
    await pingManualFeeNeeded(null);
    const note = readableAddress
      ? `Got it: ${readableAddress}\n\nMerlin's Dish will confirm your delivery fee shortly.`
      : `We couldn't read the location from that link, so Merlin's Dish will confirm your delivery fee shortly.`;
    await client.replyMessage(replyToken, {
      type: "text",
      text: `${note}\n\n${ADDRESS_NOTE_PROMPT}`,
      quickReply: cancelAndEditQuickReply(),
    });
    return;
  }

  // From here it's identical to a shared location pin.
  return handleLocationShared(userId, replyToken, {
    latitude: coords.lat,
    longitude: coords.lng,
    address: null,
    title: null,
  });
}

async function handleLocationShared(userId, replyToken, message) {
  const session = getSession(userId);
  const shopLat = parseFloat(process.env.SHOP_LAT);
  const shopLng = parseFloat(process.env.SHOP_LNG);

  const label = message.address || message.title || "";
  session.addressBase = label;

  if (isNaN(shopLat) || isNaN(shopLng)) {
    session.needsManualFee = true;
    session.distanceKm = null;
    console.warn("SHOP_LAT/SHOP_LNG not set -- cannot calculate delivery distance.");
  } else {
    const d = distanceKm(shopLat, shopLng, message.latitude, message.longitude);
    session.distanceKm = d;
    const tier = computeDeliveryFee(d, cartTotal(session.cart));
    session.needsManualFee = tier.manual;
    if (tier.manual) {
      await pingManualFeeNeeded(d);
    } else {
      session.deliveryFee = tier.fee;
    }
  }

  session.step = "awaiting_address_note";
  const feeMsg =
    session.needsManualFee === false
      ? legacyDeliveryFee(session) === 0
        ? "You're within our free delivery zone! 🎉"
        : session.distanceKm <= 2
        ? `Delivery is ฿${legacyDeliveryFee(session)} for orders under ฿${FREE_DELIVERY_MIN}, and free from ฿${FREE_DELIVERY_MIN}.`
        : `Delivery fee for your location: ฿${legacyDeliveryFee(session)}.`
      : "Noted -- Merlin's Dish will confirm your delivery fee shortly.";
  await client.replyMessage(replyToken, {
    type: "text",
    text: `${feeMsg}\n\n${ADDRESS_NOTE_PROMPT}`,
    quickReply: cancelAndEditQuickReply(),
  });
}

async function handleCancelOrder(userId, replyToken) {
  const session = getSession(userId);
  const alreadyPaid = !!session.slipRef;

  if (alreadyPaid) {
    const target = process.env.LINE_INTERNAL_TARGET_ID;
    if (target) {
      let displayName = userId;
      try {
        const profile = await client.getProfile(userId);
        displayName = profile.displayName;
      } catch (e) {
        /* ignore -- lookup can fail */
      }
      try {
        await client.pushMessage(target, {
          type: "text",
          text:
            `⚠️ CUSTOMER CANCELLED AFTER PAYING\n` +
            `Customer: ${displayName}\n` +
            `Slip amount: ฿${session.slipAmount}\n` +
            `Slip ref: ${session.slipRef}\n` +
            `Please sort out a refund or resolution directly with them.`,
        });
      } catch (err) {
        console.error("Failed to push paid-cancellation alert:", err.message);
      }
    }
    resetSession(userId);
    await client.replyMessage(replyToken, {
      type: "text",
      text: "Since you've already paid, we've let Merlin's Dish know directly to sort out your cancellation. They'll be in touch shortly.",
    });
    return;
  }

  resetSession(userId);
  await client.replyMessage(replyToken, {
    type: "text",
    text: "Your order has been cancelled, no worries! Type \"menu\" anytime you're ready to order again 🍲",
  });
}

async function handleChangePaymentMethod(userId, replyToken) {
  const session = getSession(userId);
  if (cartLines(session.cart).length === 0) {
    await client.replyMessage(replyToken, {
      type: "text",
      text: "You don't have an order in progress yet. Type \"menu\" to start one!",
    });
    return;
  }
  return askPaymentMethod(userId, replyToken);
}

async function handleChangeAddress(userId, replyToken) {
  const session = getSession(userId);
  session.addressBase = null;
  session.address = null;
  session.addressNote = null;
  session.distanceKm = null;
  session.needsManualFee = null;
  session.step = "awaiting_location";
  await client.replyMessage(replyToken, [
    { type: "text", text: "No problem, let's update your delivery location." },
    {
      type: "text",
      text:
        `Please share your delivery location so we can work out the fee, any of these work:\n` +
        `1. Tap the "+" icon > Location > choose your drop-off point\n` +
        `2. Paste a Google Maps link to your location\n` +
        `3. Type your full address`,
    },
  ]);
}

async function pingManualFeeNeeded(d) {
  const target = process.env.LINE_INTERNAL_TARGET_ID;
  if (!target) return;
  const distanceText = d == null ? "an unknown distance (customer typed their address instead of sharing a pin)" : `${d.toFixed(1)}km away (outside the 10km flat-rate zone)`;
  try {
    await client.pushMessage(target, {
      type: "text",
      text:
        `📍 DELIVERY FEE NEEDED\n` +
        `Customer is ${distanceText}.\n` +
        `Their order is still coming in -- please work out the fee and message ` +
        `them directly once it lands in this group.`,
    });
  } catch (err) {
    console.error("Failed to push distance-flag message:", err.message);
  }
}

async function showFinalSummary(userId, replyToken) {
  const session = getSession(userId);
  session.step = "awaiting_final_confirm";
  const lines = cartLines(session.cart);
  const total = cartTotal(session.cart);
  const body = lines.map((l) => `${l.qty}x ${l.name} — ฿${l.price * l.qty}`).join("\n");
  const timingLine =
    session.timing === "ASAP"
      ? "Timing: Right away"
      : `Timing: Scheduled for ${session.scheduledFor.format("DD/MM/YYYY")} at ${session.scheduledFor.format("HH:mm")}`;
  const deliveryLine =
    session.needsManualFee === false
      ? legacyDeliveryFee(session) === 0
        ? "Delivery: FREE (within 2km)"
        : `Delivery fee: ฿${legacyDeliveryFee(session)} (${session.distanceKm <= 2 ? `under ฿${FREE_DELIVERY_MIN}, within 2km` : session.distanceKm <= 5 ? "2-5km" : session.distanceKm <= 7.5 ? "5-7.5km" : "7.5-10km"})`
      : "Delivery fee: to be confirmed by Merlin's Dish";

  await client.replyMessage(replyToken, {
    type: "text",
    text: `Please confirm your order:\n${body}\n\n${timingLine}\n${deliveryLine}\n\nFood total: ฿${total}`,
    quickReply: {
      items: [
        { type: "action", action: { type: "postback", label: "✅ Confirm", data: "confirm_order" } },
        { type: "action", action: { type: "postback", label: "📍 Change address", data: "change_address" } },
        { type: "action", action: { type: "postback", label: "✏️ Edit order", data: "edit_order" } },
        { type: "action", action: { type: "postback", label: "❌ Cancel order", data: "cancel_order_full" } },
      ],
    },
  });
}

// ---------- payment ----------

function paymentAndCancelQuickReply() {
  return {
    items: [
      { type: "action", action: { type: "postback", label: "🔁 Change payment", data: "change_payment" } },
      { type: "action", action: { type: "postback", label: "❌ Cancel order", data: "cancel_order_full" } },
    ],
  };
}

async function askPaymentMethod(userId, replyToken) {
  getSession(userId).step = "awaiting_payment_choice";
  await client.replyMessage(replyToken, {
    type: "text",
    text: "How would you like to pay?",
    quickReply: {
      items: [
        { type: "action", action: { type: "postback", label: "💳 Bank Transfer", data: "pay:bank" } },
        { type: "action", action: { type: "postback", label: "🔲 QR Code", data: "pay:qr" } },
      ],
    },
  });
}

async function handlePayBank(userId, replyToken) {
  const session = getSession(userId);
  session.step = "awaiting_slip";
  const total = cartTotal(session.cart);
  const paymentInfo = process.env.BUSINESS_PAYMENT_INFO || "our bank account";
  await client.replyMessage(replyToken, {
    type: "text",
    text: `Total to pay: ฿${total}\n\nPlease transfer to ${paymentInfo}, then send a photo of your payment slip here.`,
    quickReply: paymentAndCancelQuickReply(),
  });
}

async function handlePayQr(userId, replyToken) {
  const session = getSession(userId);
  session.step = "awaiting_slip";
  const total = cartTotal(session.cart);
  const qrUrl = process.env.QR_IMAGE_URL;
  if (!qrUrl) {
    console.warn("QR_IMAGE_URL not set -- falling back to bank details text.");
    return handlePayBank(userId, replyToken);
  }
  try {
    await client.replyMessage(replyToken, [
      { type: "image", originalContentUrl: qrUrl, previewImageUrl: qrUrl },
      {
        type: "text",
        text: `Total to pay: ฿${total}\n\nScan the QR above, then send a photo of your payment slip here.`,
        quickReply: paymentAndCancelQuickReply(),
      },
    ]);
  } catch (err) {
    // LINE rejects the whole message if the image URL is bad (wrong
    // format, private repo, spaces in the filename, too large, etc).
    // Fall back to bank details rather than leaving the customer with
    // nothing at all.
    console.error("Sending QR payment message failed, falling back to bank details:", err.message);
    const paymentInfo = process.env.BUSINESS_PAYMENT_INFO || "our bank account";
    await client.pushMessage(userId, {
      type: "text",
      text:
        `Total to pay: ฿${total}\n\n` +
        `Our QR image isn't loading right now, please use bank transfer instead:\n` +
        `Transfer to ${paymentInfo}, then send a photo of your payment slip here.`,
      quickReply: paymentAndCancelQuickReply(),
    });
  }
}

// ---------- slip verification ----------

async function verifySlip(imageBuffer, expectedAmount) {
  const form = new FormData();
  form.append("image", imageBuffer, { filename: "slip.jpg" });
  form.append("matchAmount", String(expectedAmount));
  form.append("checkDuplicate", "true");

  const response = await axios.post("https://api.thunder.in.th/v2/verify/bank", form, {
    headers: {
      Authorization: `Bearer ${process.env.THUNDER_API_KEY}`,
      ...form.getHeaders(),
    },
    validateStatus: () => true,
  });

  return response.data;
}

async function handleSlipImage(userId, messageId) {
  const session = getSession(userId);
  const total = cartTotal(session.cart);

  let imageBuffer;
  try {
    const stream = await client.getMessageContent(messageId);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    imageBuffer = Buffer.concat(chunks);
  } catch (err) {
    console.error("Downloading slip image failed:", err.message);
    await forwardForManualReview(userId, session, "Could not download the slip image.");
    await client.pushMessage(userId, {
      type: "text",
      text: "We couldn't process that photo, so I've sent it to Merlin's Dish directly. We'll confirm with you shortly!",
    });
    return;
  }

  // Every response below uses pushMessage, not replyMessage. This step calls
  // an external API and can take a few seconds -- long enough for LINE's
  // reply token to expire. Push messages have no such expiry.

  let result;
  try {
    result = await verifySlip(imageBuffer, total);
  } catch (err) {
    console.error("Thunder API request failed:", err.message);
    await forwardForManualReview(userId, session, "Slip check API did not respond.");
    await client.pushMessage(userId, {
      type: "text",
      text: "We couldn't verify that automatically, so I've sent it to Merlin's Dish directly. We'll confirm with you shortly!",
    });
    return;
  }

  if (!result.success) {
    const code = result.error && result.error.code;
    if (code === "SLIP_PENDING") {
      await client.pushMessage(userId, {
        type: "text",
        text: "This slip is still processing on the bank's side. Please wait a couple of minutes and send it again.",
      });
      return;
    }
    if (code === "SLIP_NOT_FOUND" || code === "INVALID_IMAGE_FORMAT") {
      await client.pushMessage(userId, {
        type: "text",
        text: "We couldn't read a slip in that photo. Please make sure the QR code area is clear and try again.",
      });
      return;
    }
    await forwardForManualReview(userId, session, `Slip check error: ${code || "unknown"}`);
    await client.pushMessage(userId, {
      type: "text",
      text: "We couldn't verify that automatically, so I've sent it to Merlin's Dish directly. We'll confirm with you shortly!",
    });
    return;
  }

  const slip = result.data;

  if (slip.isDuplicate) {
    await client.pushMessage(userId, {
      type: "text",
      text: "This slip has already been used for a previous order. Please send the slip for this new payment.",
    });
    return;
  }

  if (slip.isAmountMatched === false) {
    await client.pushMessage(userId, {
      type: "text",
      text:
        `The slip shows ฿${slip.amountInSlip}, but your order total is ฿${total}. ` +
        `Please send the correct slip, or contact us directly if this looks wrong.`,
    });
    return;
  }

  session.slipAmount = slip.amountInSlip;
  session.slipRef = slip.transRef;
  session.slipUrl = await uploadSlipPhoto(imageBuffer, "image/jpeg");
  session.step = "awaiting_name_phone";
  await client.pushMessage(userId, {
    type: "text",
    text:
      "Payment verified! ✅ Please send your name and contact number together, " +
      "separated by a comma (e.g. \"John Doe, 0812345678\").",
  });
}

async function forwardForManualReview(userId, session, reason) {
  const target = process.env.LINE_INTERNAL_TARGET_ID;
  if (!target) return;
  let displayName = userId;
  try {
    const profile = await client.getProfile(userId);
    displayName = profile.displayName;
  } catch (e) {
    /* profile lookup can fail if not friends yet -- ignore */
  }
  const lines = cartLines(session.cart);
  const body = lines.map((l) => `${l.qty}x ${l.name}`).join(", ");
  try {
    await client.pushMessage(target, {
      type: "text",
      text:
        `⚠️ NEEDS MANUAL SLIP CHECK\n` +
        `Customer: ${displayName}\n` +
        `Order: ${body}\n` +
        `Total: ฿${cartTotal(session.cart)}\n` +
        `Reason: ${reason}\n` +
        `Please check their chat directly in the LINE Official Account app.`,
    });
  } catch (err) {
    console.error("Failed to push manual-review message to internal target:", err.message);
  }
  resetSession(userId);
}

// ---------- name & phone, then finish ----------


async function finishOrder(userId, replyToken, session) {
  const lines = cartLines(session.cart);
  const foodTotal = cartTotal(session.cart);
  const deliveryFeeAmount = session.needsManualFee ? 0 : legacyDeliveryFee(session);
  const total = foodTotal + deliveryFeeAmount;
  const orderText = lines.map((l) => `${l.qty}x ${l.name} — ฿${l.price * l.qty}`).join("\n");

  // Deduct from any tracked stock counts now that the order is confirmed.
  for (const entry of Object.values(session.cart)) {
    if (entry.itemId === "side_pasta") continue;
    deductVariantStock(entry.itemId, variantIdForEntry(entry.itemId, entry), entry.qty);
    if (!stockCount.has(entry.itemId)) continue;
    const remaining = stockCount.get(entry.itemId) - entry.qty;
    stockCount.set(entry.itemId, remaining);
    if (remaining <= 0) soldOut.add(entry.itemId);
  }

  const fullAddress = session.addressBase
    ? `${session.addressBase}${session.addressNote && session.addressNote !== "-" ? " -- " + session.addressNote : ""}`
    : session.address || "(not provided)";

  const isScheduled = session.timing === "SCHEDULED" && session.scheduledFor;
  const timingLine = isScheduled
    ? `PRE-ORDER -- scheduled for ${session.scheduledFor.format("DD/MM/YYYY")} at ${session.scheduledFor.format("HH:mm")}`
    : "Right away";

  const deliveryLine =
    session.needsManualFee === false
      ? deliveryFeeAmount === 0
        ? `Delivery: FREE (${session.distanceKm.toFixed(1)}km, within 2km zone)`
        : `Delivery: ฿${deliveryFeeAmount} (${session.distanceKm.toFixed(1)}km, ${session.distanceKm <= 2 ? `under ฿${FREE_DELIVERY_MIN} order` : session.distanceKm <= 5 ? "2-5km zone" : session.distanceKm <= 7.5 ? "5-7.5km zone" : "7.5-10km zone"})`
      : session.distanceKm != null
      ? `Delivery fee: TO BE CONFIRMED (${session.distanceKm.toFixed(1)}km, outside 10km zone)`
      : `Delivery fee: TO BE CONFIRMED (typed address, distance not calculated)`;

  const target = process.env.LINE_INTERNAL_TARGET_ID;
  if (target) {
    try {
      const messages = [
        {
          type: "text",
          text:
            `🧾 ${isScheduled ? "NEW PRE-ORDER" : "NEW ORDER"}\n\n${orderText}\n\nFood total: ฿${foodTotal}\nTiming: ${timingLine}\n${deliveryLine}\nTotal paid: ฿${total}\n\n` +
            `Name: ${session.name}\nAddress: ${fullAddress}\nPhone: ${session.phone}\n\n` +
            `Paid via: ${session.paymentMethod || "unknown"}\n` +
            `Slip amount: ฿${session.slipAmount}\nSlip ref: ${session.slipRef}`,
        },
      ];
      if (session.slipUrl) {
        messages.push({ type: "image", originalContentUrl: session.slipUrl, previewImageUrl: session.slipUrl });
      }
      await client.pushMessage(target, messages);
    } catch (err) {
      console.error("Failed to push new-order message to internal target:", err.message);
    }
  } else {
    console.warn("LINE_INTERNAL_TARGET_ID is not set -- order was not forwarded anywhere.");
  }

  await logOrder({
    name: session.name,
    address: fullAddress,
    phone: session.phone,
    items: lines,
    total,
    slipRef: session.slipRef,
    slipUrl: session.slipUrl,
    deliveryFee: deliveryFeeAmount,
  });

  // Register the reminder job for scheduled (chat-bot) orders too --
  // same 1hr-before + conditional-11:00 rule as the LIFF app's orders.
  if (isScheduled) {
    markOrderForReminderJob({
      orderId: session.slipRef,
      customerName: session.name,
      itemsSummary: itemRows(lines),
      scheduledFor: session.scheduledFor,
    });
  }

  const customerDeliveryLine =
    session.needsManualFee === false
      ? deliveryFeeAmount === 0
        ? "Delivery is free for you!"
        : `Your delivery fee is ฿${deliveryFeeAmount}.`
      : "We'll confirm your delivery fee with you shortly.";

  let confirmationText;
  if (isScheduled) {
    const prettyDate = session.scheduledFor.format("DD/MM/YYYY");
    const prettyTime = session.scheduledFor.format("HH:mm");
    confirmationText = isShopOpen()
      ? `Payment received! Your order is confirmed for delivery on ${prettyDate} at ${prettyTime}. ${customerDeliveryLine} Thank you for ordering with Merlin's Dish.`
      : `Payment received! The kitchen is currently closed, but your order is confirmed. We'll process it and have your meal delivered on ${prettyDate} at ${prettyTime}. ${customerDeliveryLine}`;
  } else {
    confirmationText = `All set! Your order is confirmed and on its way to the kitchen. ${customerDeliveryLine} Thank you for ordering from Merlin's Dish! 🍲`;
  }

  await client.pushMessage(userId, {
    type: "text",
    text: confirmationText,
  });

  resetSession(userId);
}

// ---------- admin commands (you only) ----------

// Your photo for a dish waiting after "additem" / "setimage". Uses
// pushMessage, not replyMessage, because the download and upload take
// longer than a reply token stays valid.
async function handleMenuImage(event, userId) {
  const { itemId } = pendingMenuImage;
  const target = event.source.groupId || event.source.roomId || userId;
  const dish = MENU.find((d) => d.id === itemId);
  if (!dish) {
    pendingMenuImage = null;
    await client.pushMessage(target, { type: "text", text: "That dish is no longer on the menu, so I didn't attach the photo." });
    return;
  }
  try {
    const stream = await client.getMessageContent(event.message.id);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const url = await uploadMenuPhoto(Buffer.concat(chunks), "image/jpeg");
    if (!url) throw new Error("upload returned no url");
    const result = await menuStore.updateItem(MENU, itemId, { image: url });
    pendingMenuImage = null;
    await client.pushMessage(target, {
      type: "text",
      text:
        `Photo set for "${dish.name}". Customers will see it next time they open the menu.` +
        (result.saved ? "" : "\n\nNote: I couldn't save this to the sheet, so it may revert if the bot restarts."),
    });
  } catch (err) {
    console.error("Setting menu photo failed:", err.message);
    await client.pushMessage(target, {
      type: "text",
      text: `Couldn't set that photo just now. Send it again, or text "setimage ${itemId}" and then the photo.`,
    });
  }
}

const { isStockCount, createStockCommand, stockBody } = require("./stockCommand");
const stockCommand = createStockCommand({
  onCount: (id) => countedAt.set(id, Date.now()),
  MENU, SIZE_OPTIONS, PASTA_OPTIONS, resolveItemId, resolveVariantId, variantKey,
  stockCount, soldOut, variantStockCount, soldOutVariants,
});

async function handleAdminCommand(replyToken, text) {
  // "Instock dbs 9r 4l" / "in stock dbs 9r 4l" is a count (what is left), not "bring it back": the dish word
  // followed by numbers is read exactly like "setstock dbs 9r 4l". "instock rws l" (no numbers) still means back in stock.
  {
    const m = String(text).trim().match(/^in\s?stock[\s:]+(\S+)\s+(.*\d.*)$/i);
    if (m && !m[1].includes(",") && resolveItemId(m[1], MENU)) text = `setstock ${m[1]} ${m[2]}`;
  }
  const lower = text.toLowerCase().trim();

  if (lower === "close" || lower === "close today") {
    manualOpenOverride = false;
    await client.replyMessage(replyToken, {
      type: "text",
      text: `Shop marked CLOSED. Customers will see a closed message until you text "open".`,
    });
    return true;
  }
  if (lower.startsWith("close ")) {
    const rest = text.trim().slice(6).trim();
    const { datePart } = splitCloseReason(rest); // anything after the date is a reason, kept by BOH for the reports
    const range = parseCloseDateRange(datePart);
    if (!range) {
      await client.replyMessage(replyToken, {
        type: "text",
        text: `Couldn't read that date. Use "close D/M" for one day (e.g. "close 11/9") or "close D/M-D/M" for a range (e.g. "close 11/9-13/9").`,
      });
      return true;
    }
    if (isPastDayRolled(range.end, bangkokDateStr(bangkokNow()))) {
      await client.replyMessage(replyToken, {
        type: "text",
        text: `${formatDateRangeForDisplay(range)} would be next year, so that day has already passed. Nothing was scheduled on the order app.`,
      });
      return true;
    }
    scheduledClosures.push(range);
    await client.replyMessage(replyToken, {
      type: "text",
      text: `Got it, closed on ${formatDateRangeForDisplay(range)}. This clears itself automatically once the date has passed, no need to text "open" after. Text "status" anytime to see all scheduled closures.`,
    });
    return true;
  }
  if (/^(unclose|reopen)\s/.test(lower)) {
    const rest = text.trim().replace(/^\S+\s+/, "").trim();
    const { datePart } = splitCloseReason(rest);
    const range = parseCloseDateRange(datePart);
    if (!range) {
      await client.replyMessage(replyToken, { type: "text", text: `Couldn't read that date. Use "unclose D/M" for one day (e.g. "unclose 12/11") or "unclose D/M-D/M" for a range.` });
      return true;
    }
    const before = scheduledClosures.length;
    scheduledClosures = removeDaysFromClosures(scheduledClosures, range.start, range.end);
    const touched = before !== scheduledClosures.length || scheduledClosures.some((r) => r.start === range.end || r.end === range.start);
    await client.replyMessage(replyToken, {
      type: "text",
      text: touched
        ? `Done, ${formatDateRangeForDisplay(range)} is no longer a scheduled closure. Text "status" to see what is still scheduled.`
        : `Nothing was scheduled as closed on ${formatDateRangeForDisplay(range)} on the order app, so nothing changed.`,
    });
    return true;
  }
  if (lower.startsWith("block ")) {
    const b = parseBlockText(text.trim().slice(6));
    if (!b) {
      await client.replyMessage(replyToken, {
        type: "text",
        text: `Couldn't read that. Use "block D/M start-end", for example "block 13/11 11:00-14:00". Text "unblock 13/11" to clear the day.`,
      });
      return true;
    }
    slotBlocks = slotBlocks.filter((x) => !(x.date === b.date && x.start === b.start && x.end === b.end));
    slotBlocks.push(b);
    const open = slotsForDate(dayjs.tz(b.date, SCHEDULE_TZ));
    await client.replyMessage(replyToken, {
      type: "text",
      text: `Blocked ${formatBlock(b)} for scheduled orders (both times included). Customers can't book those slots, right away orders are not affected. ${open.length ? `Still bookable that day: ${open[0]} to ${open[open.length - 1]}.` : "Nothing is bookable that day now."} Text "unblock ${b.date.slice(8)}/${b.date.slice(5, 7)}" to undo.`,
    });
    return true;
  }
  if (lower.startsWith("unblock ")) {
    const rest = text.trim().slice(8).trim();
    const parts = rest.split(/\s+/);
    const range = parseCloseDateRange(parts[0]);
    if (!range) {
      await client.replyMessage(replyToken, { type: "text", text: `Couldn't read that date. Use "unblock D/M", for example "unblock 13/11".` });
      return true;
    }
    const before = slotBlocks.length;
    const only = parts.length > 1 ? parseBlockText(rest) : null;
    slotBlocks = slotBlocks.filter((x) => !(x.date === range.start && (!only || (x.start === only.start && x.end === only.end))));
    const removed = before - slotBlocks.length;
    await client.replyMessage(replyToken, {
      type: "text",
      text: removed ? `Cleared ${removed} block${removed === 1 ? "" : "s"} on ${formatDateRangeForDisplay(range)}.` : `There were no blocks on ${formatDateRangeForDisplay(range)}.`,
    });
    return true;
  }
  if (lower === "open" || lower === "open today" || lower === "open now") {
    manualOpenOverride = true;
    await client.replyMessage(replyToken, {
      type: "text",
      text: `Shop marked OPEN, even outside your normal Mon-Fri 11:00-13:30 / 15:00-21:00 hours. Text "close" when you're done for the day, or "normal hours" to go back to following your regular schedule automatically.`,
    });
    return true;
  }
  if (lower === "normal hours" || lower === "reset hours" || lower === "auto hours") {
    manualOpenOverride = null;
    await client.replyMessage(replyToken, {
      type: "text",
      text: `Back to following your normal Mon-Fri 11:00-13:30 / 15:00-21:00 hours automatically.\n(Currently: ${isShopOpen() ? "OPEN" : "CLOSED"})`,
    });
    return true;
  }
  if (lower === "status" || lower === "hours") {
    const override =
      manualOpenOverride === null ? "none (following normal schedule)" : manualOpenOverride ? "forced OPEN" : "forced CLOSED";
    isScheduledClosureToday(); // prune any expired entries before displaying
    const closuresText =
      scheduledClosures.length === 0
        ? "none"
        : scheduledClosures.map((r) => formatDateRangeForDisplay(r)).join(", ");
    await client.replyMessage(replyToken, {
      type: "text",
      text: `Currently: ${isShopOpen() ? "OPEN" : "CLOSED"}\nOverride: ${override}\nScheduled closures: ${closuresText}\nBlocked slots: ${liveSlotBlocks().length ? liveSlotBlocks().map(formatBlock).join(", ") : "none"}\nNormal hours: Mon-Fri, ${OPEN_HOUR}:00-${LUNCH_CLOSE_HOUR}:${String(LUNCH_CLOSE_MINUTE).padStart(2, "0")} and ${DINNER_OPEN_HOUR}:00-${CLOSE_HOUR}:00`,
    });
    return true;
  }

  // ---------- menu changes: remove / restore / additem / setimage ----------

  // Finds a dish from whatever you typed: the short keyword, the id, or
  // part of its name ("juza", "pepsi", "forever lemon"). Returns the MENU
  // entry, or null if nothing (or more than one dish) matches.
  const findDishFromText = (typed) => {
    const id = resolveItemId(typed, MENU);
    if (id) return MENU.find((d) => d.id === id) || null;
    const q = typed.trim().toLowerCase();
    if (!q) return null;
    const hits = MENU.filter((d) => d.name.toLowerCase().includes(q));
    return hits.length === 1 ? hits[0] : null;
  };

  if (lower.startsWith("remove ")) {
    const typed = text.trim().slice("remove ".length).trim();
    const dish = findDishFromText(typed);
    if (!dish) {
      await client.replyMessage(replyToken, {
        type: "text",
        text: `Couldn't find "${typed}" on the menu. Text "stock" to see every item and its id, then try "remove <id>".`,
      });
      return true;
    }
    // Never remove a dish that is currently a loyalty reward -- the next
    // customer to redeem it would hit a dead end.
    try {
      const rc = await getRewardConfig(MENU);
      const rewardIds = [rc.low.menuItemId, ...rc.high.dishChoices.map((c) => c.id)];
      if (rewardIds.includes(dish.id)) {
        await client.replyMessage(replyToken, {
          type: "text",
          text: `"${dish.name}" is currently a loyalty reward. Change the reward first (e.g. "change the 5 point reward to bacon steak"), then remove it.`,
        });
        return true;
      }
    } catch (err) {
      console.error("Reward check before remove failed, continuing:", err.message);
    }
    const result = await menuStore.removeItem(MENU, dish.id);
    soldOut.delete(dish.id);
    stockCount.delete(dish.id);
    await client.replyMessage(replyToken, {
      type: "text",
      text:
        `Removed "${dish.name}" from the menu. Customers can't see or order it any more.` +
        (result.saved ? "" : "\n\nNote: I couldn't save this to the sheet, so it will come back if the bot restarts. Text the same command again once the sheet is reachable.") +
        `\n\nChanged your mind? Text "restore ${dish.id}".`,
    });
    return true;
  }

  if (lower === "restore" || lower === "removed") {
    const gone = menuStore.listRemoved();
    await client.replyMessage(replyToken, {
      type: "text",
      text: gone.length
        ? `Removed dishes:\n${gone.map((d) => `${d.id} -- ${d.name}`).join("\n")}\n\nText "restore <id>" to bring one back.`
        : "No dishes are currently removed.",
    });
    return true;
  }

  if (lower.startsWith("restore ")) {
    const typed = text.trim().slice("restore ".length).trim().toLowerCase();
    const gone = menuStore.listRemoved();
    const dish =
      gone.find((d) => d.id.toLowerCase() === typed) ||
      gone.find((d) => d.name.toLowerCase().includes(typed));
    if (!dish) {
      await client.replyMessage(replyToken, {
        type: "text",
        text: gone.length
          ? `Couldn't find "${typed}" in the removed list. Removed dishes:\n${gone.map((d) => `${d.id} -- ${d.name}`).join("\n")}`
          : "No dishes are currently removed.",
      });
      return true;
    }
    const result = await menuStore.restoreItem(MENU, dish.id);
    await client.replyMessage(replyToken, {
      type: "text",
      text:
        `"${dish.name}" is back on the menu.` +
        (result.saved ? "" : "\n\nNote: I couldn't save this to the sheet, so it may disappear again if the bot restarts."),
    });
    return true;
  }

  if (lower.startsWith("additem")) {
    const usage =
      `To add a dish, text:\nadditem <category> | <name> | <price> | <description>\n\n` +
      `Example:\nadditem drinks | Pepsi Max | 38 | Zero sugar, ice cold\n\n` +
      `Categories: spotlight, mains, pasta, soup, extras, drinks. The description is optional. ` +
      `After that I'll ask for the photo, just send it as a normal picture.\n\n` +
      `For a dish that needs a noodle choice or Regular/Large sizes, add "pasta" or "size" as a 5th part, e.g.\n` +
      `additem pasta | Spicy Rosso + Pasta | 215 | Fiery tomato ragu | pasta`;
    const parts = text.trim().slice("additem".length).split("|").map((p) => p.trim());
    if (parts.length < 3 || !parts[0] || !parts[1] || !parts[2]) {
      await client.replyMessage(replyToken, { type: "text", text: usage });
      return true;
    }
    const catWord = parts[0].toLowerCase();
    const CATEGORY_WORDS = {
      spotlight: "spotlight",
      main: "mains", mains: "mains", stew: "mains", stews: "mains",
      pasta: "pasta", pastas: "pasta",
      soup: "soup", soups: "soup",
      extra: "extras", extras: "extras", side: "extras", sides: "extras",
      drink: "drinks", drinks: "drinks",
    };
    const category = CATEGORY_WORDS[catWord];
    if (!category) {
      await client.replyMessage(replyToken, {
        type: "text",
        text: `"${parts[0]}" isn't a category. Use one of: spotlight, mains, pasta, soup, extras, drinks.\n\n${usage}`,
      });
      return true;
    }
    const name = parts[1];
    const price = parseInt(parts[2].replace(/[^0-9]/g, ""), 10);
    if (!Number.isFinite(price) || price <= 0) {
      await client.replyMessage(replyToken, { type: "text", text: `Couldn't read the price "${parts[2]}". Use a whole number in baht, e.g. 38.\n\n${usage}` });
      return true;
    }
    const flag = (parts[4] || "").toLowerCase();
    const description = parts[3] || "";
    const item = {
      id: menuStore.makeItemId(name, MENU),
      name,
      price,
      category,
      image: null,
    };
    if (description) item.description = description;
    if (flag === "pasta") item.requiresPasta = true;
    if (flag === "size") item.requiresSize = true;
    const result = await menuStore.addItem(MENU, item);
    pendingMenuImage = { itemId: item.id, expiresAt: Date.now() + MENU_IMAGE_WINDOW_MS };
    const catLabel = (CATEGORIES.find((c) => c.id === category) || {}).label || category;
    await client.replyMessage(replyToken, {
      type: "text",
      text:
        `Added "${item.name}" to ${catLabel} at ฿${item.price} (id: ${item.id}). It is live on the menu now.` +
        (result.saved ? "" : "\n\nNote: I couldn't save this to the sheet, so it will disappear if the bot restarts.") +
        (hasCloudinaryCreds
          ? `\n\nNow send its photo in this chat within 15 minutes and I'll attach it. Skip it and the dish shows without a picture; text "setimage ${item.id}" any time to add one later.`
          : `\n\nPhoto hosting (Cloudinary) isn't set up on the server, so I can't attach a photo yet.`),
    });
    return true;
  }

  if (lower.startsWith("setimage")) {
    const typed = text.trim().slice("setimage".length).trim();
    const dish = typed ? findDishFromText(typed) : null;
    if (!dish) {
      await client.replyMessage(replyToken, {
        type: "text",
        text: typed
          ? `Couldn't find "${typed}" on the menu. Text "stock" to see every item and its id.`
          : `Text "setimage <item>", e.g. "setimage juza", then send the photo.`,
      });
      return true;
    }
    if (!hasCloudinaryCreds) {
      await client.replyMessage(replyToken, { type: "text", text: "Photo hosting (Cloudinary) isn't set up on the server, so I can't attach photos yet." });
      return true;
    }
    pendingMenuImage = { itemId: dish.id, expiresAt: Date.now() + MENU_IMAGE_WINDOW_MS };
    await client.replyMessage(replyToken, {
      type: "text",
      text: `Send the new photo for "${dish.name}" now (within 15 minutes) and I'll replace the current one.`,
    });
    return true;
  }

  if (lower === "keywords") {
    const nameOf = (id) => {
      const d = MENU.find((m) => m.id === id);
      return d ? d.name : id;
    };
    const itemLines = Object.entries(ITEM_ALIASES).map(([id, list]) => `${nameOf(id)}: ${list.join(", ")}`);
    const sizeLines = Object.entries(SIZE_ALIASES).map(([id, list]) => `${id}: ${list.join(", ")}`);
    const pastaLines = Object.entries(PASTA_ALIASES).map(([id, list]) => `${id}: ${list.join(", ")}`);
    await client.replyMessage(replyToken, {
      type: "text",
      text:
        `Dish keywords:\n${itemLines.join("\n")}\n\nSizes (e.g. "left rws l 2"):\n${sizeLines.join("\n")}\n\nPasta choices (e.g. "left bolo luma 3"):\n${pastaLines.join("\n")}`,
    });
    return true;
  }
  if (lower === "stock") {
    // Kitchen-friendly: just the dish name and how many are left.
    const stockLine = (d) => {
      const variantList = d.requiresSize ? SIZE_OPTIONS : d.requiresPasta ? PASTA_OPTIONS : [];
      const variantNotes = variantList
        .filter((v) => isVariantUnavailable(d.id, v.id) || variantStockCount.has(variantKey(d.id, v.id)))
        .map((v) => (isVariantUnavailable(d.id, v.id) ? `${v.name} 0` : `${v.name} ${remainingVariantStock(d.id, v.id)}`));
      const variantNote = variantNotes.length ? ` (${variantNotes.join(", ")})` : "";
      let status;
      if (isUnavailable(d.id)) status = "❌";
      else if (stockCount.has(d.id)) status = `${stockCount.get(d.id)} left`;
      else status = "available";
      return `${d.name}: ${status}${variantNote}`;
    };
    // Group by category so each category stays together, in menu order. Dishes
    // added later (e.g. wine) may sit at the end of MENU, so bucket by category
    // first; any category not listed in CATEGORIES gets its own section after.
    const catOrder = CATEGORIES.map((c) => c.id);
    for (const d of MENU) if (!catOrder.includes(d.category)) catOrder.push(d.category);
    const catLabel = (id) => {
      const c = CATEGORIES.find((x) => x.id === id);
      if (c) return c.label;
      const t = String(id || "other").replace(/_/g, " ");
      return t.charAt(0).toUpperCase() + t.slice(1);
    };
    const body = catOrder
      .map((id) => {
        const items = MENU.filter((d) => d.category === id);
        return items.length ? `${catLabel(id)}\n${items.map(stockLine).join("\n")}` : "";
      })
      .filter(Boolean)
      .join("\n\n");
    await client.replyMessage(replyToken, { type: "text", text: `Stock status:\n${body}` });
    return true;
  }
  // "left" / "setstock": one dish, sizes, pastas, or several dishes in one message (see stockCommand.js).
  const stockBodyText = stockBody(text);
  if (stockBodyText !== null) {
    await client.replyMessage(replyToken, { type: "text", text: stockCommand.run(stockBodyText) });
    return true;
  }
  // ---- Promo commands ----
  // "promo" -- show current storewide + item promo status
  // "promo off" -- turn off the storewide promo
  // "promo <percent> <D/M-D/M> [label]" -- set the storewide promo, e.g.
  //   "promo 10 14/9-30/9 Launch Campaign"
  // "itempromo <itemId> off" -- clear one item's specific promo
  // "itempromo <itemId> <percent> <D/M-D/M> [label]" -- set one item's
  //   specific promo, e.g. "itempromo bolognese 20 14/9-30/9 Bolognese Deal"
  //   An item promo always wins over the storewide one for that item.
  //
  // NOTE: like "close" and "announce", the date-range token here goes
  // through parseCloseDateRange, so its start half also accepts the
  // literal word "today" (e.g. "promo 10 today-30/9 Launch Campaign"),
  // completely independently of whatever you type for "announce" in the
  // same campaign -- one command can use "today", another an explicit
  // date, for the same period.
  if (lower === "promo" || lower === "promos") {
    const sw = getStorewidePromo();
    const swLine = isPromoLiveToday(sw)
      ? `Storewide: ${sw.percentOff}% off "${sw.label}" (${formatDateRangeForDisplay({ start: sw.startDate, end: sw.endDate })}) -- LIVE NOW`
      : sw.active
      ? `Storewide: ${sw.percentOff}% off "${sw.label}" (${formatDateRangeForDisplay({ start: sw.startDate, end: sw.endDate })}) -- not live today`
      : "Storewide: none active";
    const items = getItemPromos();
    const itemLines = Object.entries(items).map(([id, p]) => {
      const live = isPromoLiveToday(p) ? "LIVE NOW" : p.active ? "not live today" : "inactive";
      return `- ${id}: ${p.percentOff}% off "${p.label}" (${formatDateRangeForDisplay({ start: p.startDate, end: p.endDate })}) -- ${live}`;
    });
    const itemText = itemLines.length ? itemLines.join("\n") : "none set";
    await client.replyMessage(replyToken, {
      type: "text",
      text: `${swLine}\n\nItem-specific promos:\n${itemText}\n\nRemember: an item with its own promo never also gets the storewide discount.`,
    });
    return true;
  }
  if (lower === "promo off") {
    const sw = getStorewidePromo();
    setStorewidePromo({ ...sw, active: false });
    await client.replyMessage(replyToken, { type: "text", text: `Storewide promo turned off.` });
    return true;
  }
  if (lower.startsWith("promo ")) {
    const parts = text.trim().split(/\s+/);
    const percent = parseInt(parts[1], 10);
    const dateRangeRaw = parts[2];
    const label = parts.slice(3).join(" ") || "Promotion";
    if (isNaN(percent) || percent <= 0 || percent > 100) {
      await client.replyMessage(replyToken, {
        type: "text",
        text: `Couldn't read that. Use "promo <percent> <D/M-D/M> [label]", e.g. "promo 10 14/9-30/9 Launch Campaign". The start date can also be "today", e.g. "promo 10 today-30/9 Launch Campaign".`,
      });
      return true;
    }
    const range = parseCloseDateRange(dateRangeRaw || "");
    if (!range) {
      await client.replyMessage(replyToken, {
        type: "text",
        text: `Couldn't read that date range. Use "promo <percent> <D/M-D/M> [label]", e.g. "promo 10 14/9-30/9 Launch Campaign". The start date can also be "today".`,
      });
      return true;
    }
    setStorewidePromo({ active: true, label, percentOff: percent, startDate: range.start, endDate: range.end });
    await client.replyMessage(replyToken, {
      type: "text",
      text: `Storewide promo set: ${percent}% off "${label}", ${formatDateRangeForDisplay(range)}. Applies to every item without its own item-specific promo. Text "promo" anytime to check status.`,
    });
    return true;
  }
  if (lower.startsWith("itempromo ")) {
    const parts = text.trim().split(/\s+/);
    const itemId = parts[1];
    if (!itemId || !MENU.find((d) => d.id === itemId)) {
      await client.replyMessage(replyToken, { type: "text", text: `Unknown item id "${itemId || ""}". Text "stock" to see valid ids.` });
      return true;
    }
    if ((parts[2] || "").toLowerCase() === "off") {
      clearItemPromo(itemId);
      await client.replyMessage(replyToken, { type: "text", text: `Promo cleared for "${itemId}". It now follows the storewide promo, if any.` });
      return true;
    }
    const percent = parseInt(parts[2], 10);
    const dateRangeRaw = parts[3];
    const label = parts.slice(4).join(" ") || "Promotion";
    if (isNaN(percent) || percent <= 0 || percent > 100) {
      await client.replyMessage(replyToken, {
        type: "text",
        text: `Couldn't read that. Use "itempromo <itemId> <percent> <D/M-D/M> [label]", e.g. "itempromo bolognese 20 14/9-30/9 Bolognese Deal". Or "itempromo <itemId> off" to clear it. The start date can also be "today".`,
      });
      return true;
    }
    const range = parseCloseDateRange(dateRangeRaw || "");
    if (!range) {
      await client.replyMessage(replyToken, {
        type: "text",
        text: `Couldn't read that date range. Use "itempromo <itemId> <percent> <D/M-D/M> [label]", e.g. "itempromo bolognese 20 14/9-30/9 Bolognese Deal". The start date can also be "today".`,
      });
      return true;
    }
    setItemPromo(itemId, { active: true, label, percentOff: percent, startDate: range.start, endDate: range.end });
    await client.replyMessage(replyToken, {
      type: "text",
      text: `Promo set for "${itemId}": ${percent}% off "${label}", ${formatDateRangeForDisplay(range)}. This item will use this instead of the storewide promo. Text "promo" anytime to check status.`,
    });
    return true;
  }

  // ---- Announcement (entrance pop-up) commands ----
  // "announce <headline> | <body text> | D/M-D/M" -- replaces the usual
  //   "why order direct" pop-up with this announcement while the date
  //   range is active. e.g.:
  //   "announce 10% Off Everything! | Our launch campaign is here, enjoy 10% off your whole order. | 14/9-30/9"
  //   The start date can also be the word "today", e.g.
  //   "announce ... | today-31/12" -- resolved the same way as every
  //   other command that uses parseCloseDateRange, nothing announce-
  //   specific about it. The end date is still always required.
  // "announce off" -- clear it, back to the normal benefits pop-up
  // "announce" (alone) -- check current status
  // "announcement" also works everywhere "announce" does, in case that's
  // the word that comes to mind when typing.
  const announceCmdMatch = lower.match(/^(announce|announcement)\b(.*)$/);
  if (announceCmdMatch) {
    const cmdRest = announceCmdMatch[2].trim();
    if (cmdRest === "") {
      const a = getAnnouncement();
      if (!a.active) {
        await client.replyMessage(replyToken, { type: "text", text: `No announcement set. Customers see the normal "why order direct" pop-up.` });
      } else {
        const live = isAnnouncementLiveToday() ? "LIVE NOW" : "not live today (outside date range)";
        await client.replyMessage(replyToken, {
          type: "text",
          text: `Headline: ${a.headline}\nBody: ${a.body}\nDates: ${formatDateRangeLong({ start: a.startDate, end: a.endDate })}\nStatus: ${live}`,
        });
      }
      return true;
    }
    if (cmdRest === "off") {
      clearAnnouncement();
      await client.replyMessage(replyToken, { type: "text", text: `Announcement cleared. Customers will see the normal "why order direct" pop-up again.` });
      return true;
    }
    // Use the ORIGINAL text (not lowercased) from just after the command
    // word, so headline/body keep their original capitalization.
    const originalRest = text.trim().replace(/^(announcement|announce)\s*/i, "");
    // Forgiving cleanup: angle brackets around a segment are just visual
    // framing, not part of the content -- strip a leading/trailing "<"/">"
    // per segment. Also accept a dash with spaces around it in the date
    // range ("15/9 - 30/9" as well as "15/9-30/9").
    const segments = originalRest.split("|").map((s) => s.trim().replace(/^<|>$/g, "").trim());
    if (segments.length !== 3) {
      await client.replyMessage(replyToken, {
        type: "text",
        text: `Couldn't read that -- need exactly 3 parts separated by "|". Use "announce <headline> | <body text> | D/M-D/M", e.g.\n"announce 10% Off Everything! | Our launch campaign is here, enjoy 10% off your whole order. | 14/9-30/9"\nThe start date can also be "today", e.g. "today-31/12".`,
      });
      return true;
    }
    const [headline, body, dateRangeRaw] = segments;
    const normalizedDateRange = dateRangeRaw.replace(/\s*-\s*/g, "-"); // "15/9 - 30/9" -> "15/9-30/9"
    const range = parseCloseDateRange(normalizedDateRange);
    if (!range) {
      await client.replyMessage(replyToken, {
        type: "text",
        text: `Couldn't read that date range ("${dateRangeRaw}"). Use D/M-D/M, e.g. "14/9-30/9" or "15/9 - 30/9". The start date can also be "today", e.g. "today-31/12".`,
      });
      return true;
    }
    // startWasToday is stored alongside the resolved dates purely so the
    // CUSTOMER-facing payload (/api/menu, see dateRangeDisplay below) can
    // print the literal word "Today" if that's what was typed. This
    // confirmation message back to Lily always uses the real resolved
    // date (formatDateRangeLong called WITHOUT honourToday), so admin
    // and customer displays never disagree about what date this means.
    setAnnouncement({ active: true, headline, body, startDate: range.start, endDate: range.end, startWasToday: range.startWasToday });
    await client.replyMessage(replyToken, {
      type: "text",
      text: `Announcement set: "${headline}", ${formatDateRangeLong(range)}. This replaces the normal entrance pop-up while it's live. Text "announce" anytime to check status, or "announce off" to clear it.`,
    });
    return true;
  }

  if (lower.startsWith("soldout ")) {
    // Two forms:
    //  1. Whole item(s), comma-separated: "soldout a, b, c" (unchanged).
    //  2. One specific size/pasta variant: "soldout rws l" or
    //     "soldout bolo luma" -- exactly one item keyword followed by
    //     exactly one size/pasta keyword, space-separated. This only
    //     affects that one variant; other sizes/pasta choices for the
    //     same dish stay available. Both keywords are resolved through
    //     aliases.js, so any of your shorthand words work here, not just
    //     the internal ids.
    const rest = text.trim().slice("soldout ".length).trim();
    const spaceParts = rest.split(/\s+/);
    if (spaceParts.length === 2 && !rest.includes(",")) {
      const [typedItem, typedVariant] = spaceParts;
      const itemId = resolveItemId(typedItem, MENU);
      const dish = itemId ? MENU.find((d) => d.id === itemId) : null;
      if (!dish) {
        await client.replyMessage(replyToken, { type: "text", text: `Unknown item id "${typedItem}". Text "stock" to see valid ids.` });
        return true;
      }
      const variantId = resolveVariantId(dish, typedVariant);
      const validVariant = variantId
        ? (dish.requiresSize ? SIZE_OPTIONS : PASTA_OPTIONS).find((v) => v.id === variantId)
        : null;
      if (!validVariant) {
        const validList = dish.requiresSize
          ? SIZE_OPTIONS.map((s) => s.id).join(", ")
          : dish.requiresPasta
          ? PASTA_OPTIONS.map((p) => p.id).join(", ")
          : null;
        await client.replyMessage(replyToken, {
          type: "text",
          text: validList
            ? `"${dish.id}" doesn't have a size/pasta choice called "${typedVariant}". Valid choices: ${validList}.`
            : `"${dish.id}" doesn't have separate sizes or pasta choices -- use "soldout ${dish.id}" to mark the whole item sold out instead.`,
        });
        return true;
      }
      soldOutVariants.add(variantKey(dish.id, variantId));
      await client.replyMessage(replyToken, {
        type: "text",
        text: `Marked "${validVariant.name}" sold out for "${dish.name}" only -- other sizes/choices for this dish stay available. Text "instock ${dish.id} ${variantId}" to bring it back.`,
      });
      return true;
    }

    // Accepts one or more item keywords, comma-separated: "soldout a, b, c"
    // (spaces around commas are optional). Each is resolved through
    // aliases.js. Reports back which ones were marked (by canonical id)
    // and which ones weren't recognised, so a typo in a long list
    // doesn't get silently skipped.
    const typedIds = rest
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    if (typedIds.length === 0) {
      await client.replyMessage(replyToken, { type: "text", text: `Please include at least one item id, e.g. "soldout rws" or "soldout rws, dbs". For one size/pasta choice only, use "soldout <itemId> <sizeOrPastaId>", e.g. "soldout rws l".` });
      return true;
    }

    const marked = [];
    const unknown = [];
    for (const typed of typedIds) {
      const resolved = resolveItemId(typed, MENU);
      if (!resolved) {
        unknown.push(typed);
        continue;
      }
      soldOut.add(resolved);
      marked.push(resolved);
    }

    const lines = [];
    if (marked.length) lines.push(`Marked sold out (hidden from customers): ${marked.join(", ")}`);
    if (unknown.length) lines.push(`Unknown item id${unknown.length > 1 ? "s" : ""} (skipped, text "stock" to see valid ids): ${unknown.join(", ")}`);
    await client.replyMessage(replyToken, { type: "text", text: lines.join("\n") });
    return true;
  }
  if (lower.startsWith("instock ")) {
    const rest = text.trim().slice("instock ".length).trim();
    const spaceParts = rest.split(/\s+/);
    if (spaceParts.length === 2 && !rest.includes(",")) {
      const [typedItem, typedVariant] = spaceParts;
      const itemId = resolveItemId(typedItem, MENU);
      const dish = itemId ? MENU.find((d) => d.id === itemId) : null;
      const variantId = dish ? resolveVariantId(dish, typedVariant) : null;
      const isKnownVariant = dish && variantId && (dish.requiresSize ? SIZE_OPTIONS : PASTA_OPTIONS).some((v) => v.id === variantId);
      if (isKnownVariant) {
        soldOutVariants.delete(variantKey(dish.id, variantId));
        await client.replyMessage(replyToken, { type: "text", text: `Back in stock: "${variantId}" for "${dish.name}".` });
        return true;
      }
      // Falls through to the whole-item form below if it's not a
      // recognised variant -- e.g. "instock rws l" when "l" isn't valid
      // for that dish just gets treated as two separate item keywords,
      // same as before, rather than silently failing here.
    }

    // Same comma-separated form as "soldout" above.
    const typedIds = rest
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    if (typedIds.length === 0) {
      await client.replyMessage(replyToken, { type: "text", text: `Please include at least one item id, e.g. "instock rws" or "instock rws, dbs". For one size/pasta choice only, use "instock <itemId> <sizeOrPastaId>", e.g. "instock rws l".` });
      return true;
    }

    const resolvedIds = [];
    const unknown = [];
    for (const typed of typedIds) {
      const resolved = resolveItemId(typed, MENU);
      if (!resolved) {
        unknown.push(typed);
        continue;
      }
      soldOut.delete(resolved);
      stockCount.delete(resolved);
      resolvedIds.push(resolved);
    }

    const lines = [];
    if (resolvedIds.length) lines.push(`Back in stock (no limit set): ${resolvedIds.join(", ")}`);
    if (unknown.length) lines.push(`Unknown item id${unknown.length > 1 ? "s" : ""} (skipped, text "stock" to see valid ids): ${unknown.join(", ")}`);
    await client.replyMessage(replyToken, { type: "text", text: lines.join("\n") });
    return true;
  }
  return false;
}

async function handleFeeReply(replyToken, fee, orderNo) {
  // "003 50" confirms order 003. A bare "50" only works when exactly one
  // request is waiting, so a fee can never land on the wrong customer.
  const waiting = [];
  for (const [id, entry] of pendingFeeRequests.entries()) {
    if (entry.status === "waiting") waiting.push([id, entry]);
  }

  let match = null;
  if (orderNo) {
    match = waiting.find(([, e]) => e.orderNo === orderNo) || null;
    if (!match) {
      await client.replyMessage(replyToken, {
        type: "text",
        text: `No delivery fee request is waiting for #${orderNo}.` +
          (waiting.length ? ` Waiting now: ${waiting.map(([, e]) => `#${e.orderNo} ${e.customerName}`).join(", ")}.` : ""),
      });
      return;
    }
  } else if (waiting.length === 1) {
    match = waiting[0];
  } else if (waiting.length > 1) {
    waiting.sort((a, b) => a[1].createdAt - b[1].createdAt);
    await client.replyMessage(replyToken, {
      type: "text",
      text:
        `${waiting.length} customers are waiting. Reply with the order number and the fee, for example "${waiting[0][1].orderNo} 50".\n` +
        waiting.map(([, e]) => `#${e.orderNo} ${e.customerName}`).join("\n"),
    });
    return;
  } else {
    // No pending request -- probably just an unrelated number typed in the
    // group chat, say nothing so as not to be confusing.
    return;
  }

  const [, entry] = match;
  entry.status = "confirmed";
  entry.fee = fee;

  await client.replyMessage(replyToken, {
    type: "text",
    text: `✅ #${entry.orderNo} ${entry.customerName}: delivery fee of ฿${fee} confirmed. The customer's app will pick this up automatically.`,
  });

  // Clean up old entries so this map doesn't grow forever over many days.
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const [id, e] of pendingFeeRequests.entries()) {
    if (e.createdAt < cutoff) pendingFeeRequests.delete(id);
  }
}

async function handleHumanHandoff(userId, replyToken, triggerText) {
  const session = getSession(userId);
  session.step = "with_staff";

  const target = process.env.LINE_INTERNAL_TARGET_ID;
  if (target) {
    let displayName = userId;
    try {
      const profile = await client.getProfile(userId);
      displayName = profile.displayName;
    } catch (e) {
      /* ignore -- not friends yet or lookup failed */
    }
    try {
      await client.pushMessage(target, {
        type: "text",
        text:
          `💬 CUSTOMER WANTS TO TALK\n` +
          `Customer: ${displayName}\n` +
          `Their message: "${triggerText}"\n` +
          `Please reply to them directly in the LINE Official Account app. ` +
          `The bot will stay quiet for them until they type "menu" again.`,
      });
    } catch (err) {
      console.error("Failed to push human-handoff message to internal target:", err.message);
    }
  }

  await client.replyMessage(replyToken, {
    type: "text",
    text: "Sure! I've let Merlin's Dish know, they'll get back to you here shortly 💬",
  });
}

async function sendOrderAppLink(userId, replyToken, trigger) {
  // Fire-and-forget: log every menu open so you can see engagement over
  // time, without ever delaying or breaking the reply to the customer.
  logMenuTapSafely(userId, trigger || "menu");

  // Customers can still browse the menu and get to the delivery step
  // while closed -- the LIFF app itself blocks them at "Continue" on
  // the delivery screen (see closed-screen in index.html/app.js) and
  // /api/place-order blocks as a final backstop (for "right away" orders
  // only -- scheduled/pre-orders are allowed through 24/7). So no
  // isShopOpen() gate here; always show the Order Now card.
  const liffId = process.env.LIFF_ID;
  if (!liffId) {
    // LIFF isn't set up yet -- fall back to the old chat ordering flow
    // rather than leaving a real customer with a dead end.
    return showMenu(userId, replyToken);
  }
  await client.replyMessage(replyToken, {
    type: "template",
    altText: "Order from Merlin's Dish",
    template: {
      type: "buttons",
      text: "Ready to order? Tap below to browse the full menu and order directly 🍲",
      actions: [{ type: "uri", label: "🥘 Order Now", uri: `https://liff.line.me/${liffId}` }],
    },
  });
}

// Looks up the customer's display name (best-effort) and appends a row to
// the "Menu Taps" sheet tab. Never awaited by callers -- a slow or failed
// lookup/log must never delay the reply to the customer.
async function logMenuTapSafely(userId, trigger) {
  let displayName = "";
  try {
    const profile = await client.getProfile(userId);
    displayName = profile.displayName;
  } catch (e) {
    /* not friends yet or lookup failed -- log without a name */
  }
  try {
    await logMenuTap({ userId, displayName, trigger });
  } catch (err) {
    console.error("logMenuTap failed:", err.message);
  }
}

async function handleFollow(userId, replyToken) {
  await client.replyMessage(replyToken, {
    type: "text",
    text:
      `Hello, welcome to the kitchen 🥘✨\n\n` +
      `We're a small neighbourhood kitchen crafting slow cooked stews, soups, and pasta, made for homey comfort. 🤌🏼\n\n` +
      `Ready to order? Just tap Order Now in the menu below, or type "menu" anytime.\n\n` +
      `🪄 Order with us here for lower menu prices, free delivery within 2km on orders from ฿${FREE_DELIVERY_MIN}, ฿${SMALL_ORDER_FEE} below that, a flat ฿${ZONE_FEES.zone2to5} up to 5km, ฿${ZONE_FEES.zone5to75} from 5 to 7.5km, and ฿${ZONE_FEES.zone75to10} from 7.5 to 10km.\n` +
      `⚡ Ordering direct also means no middle man taking a cut, so more of what you pay goes straight into the kitchen, the ingredients, and keeping this a small, real thing.\n\n` +
      `Got a question instead? Just ask, we're happy to help.\n\n` +
      `Comfort Food Made With Magic ✨\n` +
      `—Merlin's Dish`,
  });
}

// ---------- LIFF app API ----------
// Backend for the web app in /public. It reuses the same helper
// functions, menu data, stock tracking, and LINE push logic as the
// chat-based bot above -- this is genuinely the same server, just a
// second way in for customers.

// "Most ordered" tag: worked out from real direct orders in the Orders tab
// (last 60 days), refreshed in the background every 10 minutes. Only mains,
// pastas and soups can carry it. The top dish gets the tag; a tie for first
// place shares it, but only once that top count is at least 2.
let mostOrderedIds = new Set();
let mostOrderedAt = 0;
const MOST_ORDERED_TTL_MS = 10 * 60 * 1000;
const TAGGABLE_CATEGORIES = new Set(["mains", "pasta", "soup"]);
async function refreshMostOrdered() {
  mostOrderedAt = Date.now(); // set first so slow reads don't pile up
  const { counts, ok } = await getDishOrderCounts(MENU);
  if (!ok) return;
  const entries = MENU.filter((d) => TAGGABLE_CATEGORIES.has(d.category) && counts[d.id] > 0)
    .map((d) => [d.id, counts[d.id]]);
  if (!entries.length) { mostOrderedIds = new Set(); return; }
  const top = Math.max(...entries.map((e) => e[1]));
  const leaders = entries.filter((e) => e[1] === top).map((e) => e[0]);
  mostOrderedIds = leaders.length === 1 || top >= 2 ? new Set(leaders) : new Set();
}

// Mains and soups offer an optional noodle pairing unless switched off for that dish (offersNoodles: false).
function offersNoodles(d) {
  if (d.offersNoodles === true || d.offersNoodles === false) return d.offersNoodles;
  return (d.category === "mains" || d.category === "soup") && !d.requiresPasta;
}

app.get("/api/menu", (req, res) => {
  if (Date.now() - mostOrderedAt > MOST_ORDERED_TTL_MS) refreshMostOrdered().catch(() => {});
  const items = MENU.map((d) => {
    const promo = activePromoForItem(d.id);
    // Which of this dish's own size/pasta choices are sold out
    // individually (see "soldout <itemId> <variantId>" above) -- the
    // client uses this to disable just that option in the dropdown,
    // while every other size/pasta choice for the same dish stays pickable.
    const variantList = d.requiresSize ? SIZE_OPTIONS : d.requiresPasta ? PASTA_OPTIONS : [];
    const unavailableVariants = variantList.filter((v) => isVariantUnavailable(d.id, v.id)).map((v) => v.id);
    return {
      id: d.id,
      name: d.name,
      price: d.price,
      discountedPrice: discountedPrice(d.id, d.price),
      promoLabel: promo ? promo.label : null,
      promoPercentOff: promo ? promo.percentOff : null,
      promoIsItemSpecific: promo ? !!promo.isItemSpecific : false,
      category: d.category,
      image: d.image,
      description: d.description || null,
      badge: d.badge || (mostOrderedIds.has(d.id) ? "Most ordered" : null),
      requiresPasta: !!d.requiresPasta,
      requiresSize: !!d.requiresSize,
      sizeLabels: d.sizeLabels || null,
      offersNoodles: offersNoodles(d),
      noodleSkip: noodleLib.skippedIds(d),
      noodleOrder: noodleLib.orderIds(d),
      noodleRecommend: noodleLib.recommendedIds(d, PASTA_OPTIONS),
      ageRestricted: !!d.ageRestricted,
      group: d.group || null,
      available: !isUnavailable(d.id),
      unavailableVariants,
      remaining: stockCount.has(d.id) ? stockCount.get(d.id) : null,
      // Per size counts (Regular and Large kept apart), only when a count was set for a size. Read only, for BOH.
      variantRemaining: variantRemainingList(variantList, d.id, variantStockCount),
    };
  });
  res.json({
    categories: CATEGORIES,
    ageConsentText: CONSENT_TEXT,
    items,
    pastaOptions: PASTA_OPTIONS,
    sizeOptions: SIZE_OPTIONS,
    // dateRangeDisplay is the ONLY place "Today" is allowed to appear --
    // this is the customer-facing payload, so honourToday is passed here
    // and nowhere else in this file. If the announcement's start was
    // originally typed as "today" (a.startWasToday), this prints the
    // literal word "Today" permanently, even long after that date has
    // passed -- it's a label choice Lily made at set-time, not a live
    // "is it actually today" check.
    announcement: isAnnouncementLiveToday()
      ? (() => {
          const a = getAnnouncement();
          return {
            ...a,
            dateRangeDisplay: formatDateRangeLong({ start: a.startDate, end: a.endDate, startWasToday: a.startWasToday }, true),
          };
        })()
      : null,
  });
});

app.get("/api/shop-info", (req, res) => {
  res.json({
    cartoKey: process.env.CARTO_KEY || null,
    shopLat: process.env.SHOP_LAT ? parseFloat(process.env.SHOP_LAT) : null,
    shopLng: process.env.SHOP_LNG ? parseFloat(process.env.SHOP_LNG) : null,
    paymentInfo: process.env.BUSINESS_PAYMENT_INFO || "our bank account",
    qrImageUrl: process.env.QR_IMAGE_URL || null,
    liffId: process.env.LIFF_ID || null,
    oaUrl: process.env.LINE_OA_URL || null,
    isOpen: isShopOpen(),
    closedMessage: closedMessage(),
    nextScheduleDate: firstAvailableDate().format("YYYY-MM-DD"),
    freeDeliveryMin: FREE_DELIVERY_MIN,
    smallOrderFee: SMALL_ORDER_FEE,
    zoneFees: ZONE_FEES,
    // Only filled in once Chan is switched on, so the order web stays exactly as before until then.
    branches: branchLib.state.chanOpen ? branchLib.openBranches() : null,
  });
});

// ---------- pre-order scheduling API (LIFF app) ----------

// First bookable weekday, for the date picker's min-value/default.
// Pre-order slots run 11:00-21:00 continuously -- unlike "right away"
// hours, which have the 13:30-15:00 lunch gap -- since a scheduled
// order can be prepped ahead of time.
app.get("/api/schedule-availability", (req, res) => {
  const first = firstAvailableDate();
  res.json({ firstAvailableDate: first.format("YYYY-MM-DD") });
});

// Still-bookable "HH:mm" slots for a given date (?date=YYYY-MM-DD).
app.get("/api/schedule-slots", (req, res) => {
  const { date } = req.query;
  if (!date) return res.status(400).json({ error: "Missing date." });

  const d = dayjs.tz(date, SCHEDULE_TZ);
  if (!d.isValid()) return res.status(400).json({ error: "Invalid date." });

  const day = d.day();
  if (day === 0 || day === 6) {
    return res.status(400).json({ error: "That date is a weekend. Please choose a weekday." });
  }
  if (isDateBlocked(d)) {
    return res.status(400).json({ error: "Merlin's Dish is closed on that date. Please choose another day." });
  }

  const slots = slotsForDate(d);
  if (slots.length === 0) {
    return res.status(400).json({ error: "No delivery slots remain for that date. Please choose another." });
  }

  res.json({ slots });
});

// Called when a LIFF customer is beyond the 10km flat-rate zone (0-2km free,
// 2-5km ฿50, 5-7.5km ฿120 and 7.5-10km ฿180 are all handled automatically and never reach this route).
// Pings your private group and hands back a request id the app polls for the fee.
app.post("/api/request-delivery-fee", express.json(), async (req, res) => {
  const { lineUserId, items, distanceKm: reportedKm, addressNote, location, addressText, customerName, phone } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "EMPTY_CART" });
  }

  const lines = [];
  for (const reqItem of items) {
    const dish = MENU.find((d) => d.id === reqItem.itemId);
    if (dish) lines.push(`${reqItem.qty}x ${dish.name}`);
  }

  // Name typed on the cart screen wins; the LINE display name is the fallback.
  let displayName = (customerName || "").trim();
  if (!displayName && lineUserId) {
    try {
      const profile = await client.getProfile(lineUserId);
      displayName = profile.displayName;
    } catch (e) {
      /* not friends yet or lookup failed -- keep the generic label */
    }
  }
  if (!displayName) displayName = "Customer";

  // Work the distance out here from the pin when we can, so it is never
  // "unknown" just because the browser did not send one.
  let km = typeof reportedKm === "number" ? reportedKm : null;
  const hasPin = location && typeof location.lat === "number" && typeof location.lng === "number";
  const shopLat = parseFloat(process.env.SHOP_LAT);
  const shopLng = parseFloat(process.env.SHOP_LNG);
  if (km == null && hasPin && !isNaN(shopLat) && !isNaN(shopLng)) {
    km = distanceKm(shopLat, shopLng, location.lat, location.lng);
  }

  let fromBranch = "";
  if (branchLib.state.chanOpen && hasPin) {
    const near = branchLib.nearest(location.lat, location.lng);
    if (near) { km = near.km; fromBranch = ` from ${near.branch.name}`; }
  }

  const orderNo = await nextOrderNo();
  const requestId = makeRequestId();
  pendingFeeRequests.set(requestId, {
    status: "waiting",
    fee: null,
    createdAt: Date.now(),
    orderNo,
    customerName: displayName,
  });

  const mapsLink = mapsLinkFor(hasPin ? location : null, addressText);
  const target = process.env.LINE_INTERNAL_TARGET_ID;
  if (target) {
    try {
      await client.pushMessage(target, {
        type: "text",
        text:
          `📍 DELIVERY FEE NEEDED #${orderNo}\n` +
          `Customer: ${displayName}${phone ? ` (${phone})` : ""}\n` +
          `Order: ${lines.join(", ")}\n` +
          `Distance: ${km != null ? km.toFixed(1) + "km" + fromBranch : "unknown"}\n` +
          `${hasPin ? "Pin" : "Typed address"}: ${mapsLink || "not provided"}\n` +
          `${addressText && addressText.trim() ? `Address: ${addressText.trim()}\n` : ""}` +
          `${addressNote ? `Notes: ${addressNote}\n` : ""}` +
          `Reply with the order number and fee, e.g. "${orderNo} 50". ` +
          `They're waiting in the app for your reply.`,
      });
    } catch (err) {
      console.error("Failed to push delivery-fee request:", err.message);
    }
  }

  res.json({ requestId });
});

// The LIFF app polls this every few seconds while waiting.
app.get("/api/delivery-fee/:requestId", (req, res) => {
  const entry = pendingFeeRequests.get(req.params.requestId);
  if (!entry) return res.status(404).json({ status: "not_found" });
  res.json({ status: entry.status, fee: entry.fee });
});

// Called from the cart screen once the customer has typed enough digits.
// Never trusted for pricing -- only tells the browser what banner/copy to
// show. Eligibility is re-checked server-side again in /api/place-order
// before any discount is actually applied.
//
// Returning customers who aren't inside LINE (for example Instagram visitors
// opening the short link) are recognised by phone number. Their saved address,
// pin and rider note are only sent back when the first name typed on the cart
// screen also matches the name on file, so a stranger who guesses a number
// can't read someone else's address.
function sameFirstName(a, b) {
  const first = (s) => String(s || "").trim().toLowerCase().split(/\s+/)[0] || "";
  const x = first(a);
  const y = first(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
}

app.get("/api/customer-lookup", async (req, res) => {
  const phone = normalisePhone(req.query.phone || "");
  const rewardConfig = await getRewardConfig(MENU);
  const customer = await getCustomer(phone);
  if (!customer) {
    return res.json({ found: false, ageVerified: await hasPassedAgeCheck(phone), orderCount: 0, canRedeemLow: false, canRedeemHigh: false, ordersToLow: TIER_LOW, ordersToHigh: TIER_HIGH, rewardConfig });
  }
  const hasSavedPlace =
    (customer.lastLat != null && customer.lastLng != null) || !!customer.lastAddress;
  const saved =
    customer.found && hasSavedPlace && sameFirstName(req.query.name, customer.name)
      ? {
          name: customer.name,
          location:
            customer.lastLat != null && customer.lastLng != null
              ? { lat: customer.lastLat, lng: customer.lastLng }
              : null,
          addressText: customer.lastAddress || "",
          addressNote: customer.lastNote || "",
        }
      : null;
  res.set("Cache-Control", "no-store");
  res.json({
    found: customer.found,
    ageVerified: await hasPassedAgeCheck(phone),
    name: customer.name,
    orderCount: customer.orderCount,
    canRedeemLow: customer.canRedeemLow,
    canRedeemHigh: customer.canRedeemHigh,
    ordersToLow: customer.ordersToLow,
    ordersToHigh: customer.ordersToHigh,
    rewardConfig,
    saved,
  });
});

// Every time the order app itself opens (however the customer got there: the rich menu link, the Order Now card, an old
// bookmark) the app asks /api/me who this is, so that is where an open is counted. It goes in the same "Menu Taps" tab
// with the trigger "order app open". One row per customer per 10 minutes, so reloads and back-and-forth do not inflate it.
const APP_OPEN_GAP_MS = 10 * 60 * 1000;
const lastAppOpen = new Map();
function logAppOpen(userId, displayName, src) {
  const now = Date.now();
  const last = lastAppOpen.get(userId) || 0;
  if (now - last < APP_OPEN_GAP_MS) return;
  lastAppOpen.set(userId, now);
  if (lastAppOpen.size > 5000) { for (const [k, t] of lastAppOpen) { if (now - t > APP_OPEN_GAP_MS) lastAppOpen.delete(k); } }
  // Fire and forget: logging must never slow down or break the customer's page.
  Promise.resolve(logMenuTap({ userId, displayName: displayName || "", trigger: src ? `order app open (${src})` : "order app open" })).catch((err) => console.error("logAppOpen failed:", err.message));
}

// Visitors who open the plain web link (e.g. from Instagram) are not signed in to LINE, so there is no name to log.
// The page pings here once per visit so they still show up in "Menu Taps" as "order app open (ig)" and so on.
const lastWebOpen = new Map();
app.post("/api/app-open", (req, res) => {
  res.status(204).end();
  const src = String(req.query.src || "").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 12) || "web";
  const key = `${req.ip}|${src}`;
  const now = Date.now();
  if (now - (lastWebOpen.get(key) || 0) < APP_OPEN_GAP_MS) return;
  lastWebOpen.set(key, now);
  if (lastWebOpen.size > 5000) { for (const [k, t] of lastWebOpen) { if (now - t > APP_OPEN_GAP_MS) lastWebOpen.delete(k); } }
  Promise.resolve(logMenuTap({ userId: "(not signed in)", displayName: "Web visitor", trigger: `order app open (${src})` })).catch((err) => console.error("app-open log failed:", err.message));
});

// Personalisation: who is this LINE user, and what did they last tell us?
// The browser sends its LIFF access token; we ask LINE who that token belongs
// to, so a customer can only ever read their OWN saved details (a bare
// lineUserId sent from the browser could be faked, a token cannot).
app.get("/api/me", async (req, res) => {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) return res.json({ known: false });
  try {
    const profileRes = await axios.get("https://api.line.me/v2/profile", {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 5000,
    });
    const { userId, displayName } = profileRes.data || {};
    if (!userId) return res.json({ known: false });
    const src = String(req.query.src || "").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 12);
    logAppOpen(userId, displayName, src);
    const saved = await getCustomerByLineId(userId);
    res.set("Cache-Control", "no-store");
    res.json({
      known: !!saved,
      displayName: displayName || "",
      name: saved ? saved.name : "",
      phone: saved ? saved.phone : "",
      location: saved && saved.lastLat != null && saved.lastLng != null ? { lat: saved.lastLat, lng: saved.lastLng } : null,
      addressText: saved ? saved.lastAddress : "",
      addressNote: saved ? saved.lastNote : "",
    });
  } catch (err) {
    console.error("/api/me failed:", err.message);
    res.json({ known: false });
  }
});

app.post("/api/place-order", upload.single("slip"), async (req, res) => {
  let order;
  try {
    order = JSON.parse(req.body.order || "{}");
  } catch (err) {
    return res.status(400).json({ success: false, error: "BAD_REQUEST", message: "Invalid order data." });
  }

  // The kitchen-hours gate only applies to "right away" orders. Scheduled
  // (pre-order) orders can be paid for and confirmed 24 hours a day -- the
  // kitchen just processes them once it opens. Validate the schedule
  // itself here too, since it decides which branch of the confirmation
  // logic further down applies. order.scheduledForMoment (a dayjs
  // instance) is attached here for use later in this handler.
  let scheduledForMoment = null;
  if (order.timing === "SCHEDULED") {
    const { date, time } = order.scheduledFor || {};
    if (!date || !time) {
      return res.status(400).json({ success: false, error: "MISSING_SCHEDULE", message: "Missing scheduled date/time." });
    }
    const validation = validateSchedule(date, time);
    if (!validation.valid) {
      return res.status(400).json({ success: false, error: "INVALID_SCHEDULE", message: validation.reason });
    }
    scheduledForMoment = validation.scheduledFor;
  } else if (!isShopOpen()) {
    return res.status(409).json({ success: false, error: "SHOP_CLOSED", message: closedMessage() });
  }

  if (!req.file) {
    return res.status(400).json({ success: false, error: "NO_SLIP", message: "No payment slip was attached." });
  }
  if (!Array.isArray(order.items) || order.items.length === 0) {
    return res.status(400).json({ success: false, error: "EMPTY_CART", message: "Your cart is empty." });
  }
  if (!order.name || !order.phone) {
    return res.status(400).json({ success: false, error: "MISSING_INFO", message: "Name and phone are required." });
  }
  if (order.fulfilment !== "PICKUP" && (!order.addressNote || !order.addressNote.trim())) {
    return res.status(400).json({ success: false, error: "MISSING_INFO", message: "Please add a note for the rider (unit number or where to deliver)." });
  }

  // Reward redemption: the reward line is now explicit -- the customer's
  // cart contains a specific line marked isRewardLine:true (added when
  // they ticked the checkbox and, for tier 10, picked a dish from the
  // dropdown). Never trust the price or the "it's free" claim from the
  // browser -- re-validate eligibility and that the claimed dish is
  // actually allowed for that tier before zeroing anything.
  let redeemTier = null; // 5 | 10 | null
  let redeemApplied = false;
  const rewardConfig = await getRewardConfig(MENU);
  const rewardLineReq = order.items.find((i) => i.isRewardLine);
  if (rewardLineReq && (order.redeemTier === TIER_LOW || order.redeemTier === TIER_HIGH)) {
    const requestedPhone = normalisePhone(order.phone);
    const customer = requestedPhone ? await getCustomer(requestedPhone) : null;
    const eligible =
      customer &&
      ((order.redeemTier === TIER_LOW && customer.canRedeemLow) ||
        (order.redeemTier === TIER_HIGH && customer.canRedeemHigh));
    const allowedIds =
      order.redeemTier === TIER_LOW
        ? [rewardConfig.low.menuItemId]
        : rewardConfig.high.dishChoices.map((d) => d.id);
    const dishAllowed = allowedIds.includes(rewardLineReq.itemId);
    if (eligible && dishAllowed) redeemTier = order.redeemTier;
    // If eligibility fails (e.g. they lied, someone else redeemed it for
    // this phone in the meantime, or they picked a dish not on the tier's
    // list), we simply don't waive the price -- order still goes through
    // at full price for that line rather than failing the checkout.
  }

  // Recompute everything server-side from menu.js -- never trust prices
  // or availability sent by the browser.
  const lines = [];
  for (const reqItem of order.items) {
    const dish = MENU.find((d) => d.id === reqItem.itemId);
    if (!dish) {
      return res.status(400).json({ success: false, error: "UNKNOWN_ITEM", message: `Unknown item: ${reqItem.itemId}` });
    }
    if (isUnavailable(dish.id)) {
      return res.status(409).json({ success: false, error: "OUT_OF_STOCK", message: `"${dish.name}" just sold out. Please remove it and try again.` });
    }
    const remaining = remainingStock(dish.id);
    if (remaining !== Infinity && reqItem.qty > remaining) {
      return res.status(409).json({
        success: false,
        error: "OUT_OF_STOCK",
        message: `Only ${remaining} of "${dish.name}" left. Please adjust the quantity and try again.`,
      });
    }
    // Never trust the dropdown's disabled state alone -- re-check a
    // sold-out size/pasta variant here too, in case of a stale page or a
    // direct API call bypassing the UI.
    if (dish.requiresSize && reqItem.sizeChoice && isVariantUnavailable(dish.id, reqItem.sizeChoice)) {
      const size = SIZE_OPTIONS.find((s) => s.id === reqItem.sizeChoice);
      return res.status(409).json({
        success: false,
        error: "OUT_OF_STOCK",
        message: `"${size ? size.name : reqItem.sizeChoice}" ${dish.name} just sold out. Please pick a different size and try again.`,
      });
    }
    {
      const vId = dish.requiresSize ? reqItem.sizeChoice : dish.requiresPasta ? reqItem.pastaChoice : null;
      const vLeft = vId ? remainingVariantStock(dish.id, vId) : Infinity;
      if (vLeft !== Infinity && vLeft > 0 && reqItem.qty > vLeft) {
        const vOpt = (dish.requiresSize ? SIZE_OPTIONS : PASTA_OPTIONS).find((v) => v.id === vId);
        return res.status(409).json({
          success: false,
          error: "OUT_OF_STOCK",
          message: `Only ${vLeft} of "${dish.name}" (${vOpt ? vOpt.name : vId}) left. Please adjust the quantity and try again.`,
        });
      }
    }
    if (dish.requiresPasta && reqItem.pastaChoice && isVariantUnavailable(dish.id, reqItem.pastaChoice)) {
      const pasta = PASTA_OPTIONS.find((p) => p.id === reqItem.pastaChoice);
      return res.status(409).json({
        success: false,
        error: "OUT_OF_STOCK",
        message: `"${dish.name}" with ${pasta ? pasta.name : reqItem.pastaChoice} just sold out. Please pick a different pasta and try again.`,
      });
    }
    let price = dish.price;
    let name = dish.name;
    if (reqItem.pastaChoice) {
      const pasta = PASTA_OPTIONS.find((p) => p.id === reqItem.pastaChoice);
      if (pasta) {
        name = `${dish.name} (${pasta.name})`;
        if (dish.requiresPasta) price += pasta.mandatorySurcharge || 0;
      }
    }
    if (reqItem.sizeChoice) {
      const size = SIZE_OPTIONS.find((s) => s.id === reqItem.sizeChoice);
      if (size && dish.requiresSize) {
        name = `${dish.name} (${size.name})`;
        price += size.mandatorySurcharge || 0;
      }
    }

    // Promo discount, recalculated server-side from promos.js -- never
    // trust a discounted price sent by the client. Reward lines (free or
    // surcharge-only) are excluded: a loyalty reward and a promo are two
    // separate mechanisms and shouldn't compound -- customers keep earning
    // and redeeming points as normal regardless of any active promo.
    //
    // Item names stay clean (no "(20% off)" text baked in) so they keep
    // matching cleanly against the Menu Summary tab for cost lookups, same
    // as the Grab workflow: the gross/full price is what's shown per item,
    // and the discount is logged separately -- see discountAmount below,
    // rolled up into its own deduction-style row in logOrder.
    const grossPrice = price;
    let promoLabel = null;
    if (!reqItem.isRewardLine) {
      const promo = activePromoForItem(dish.id);
      if (promo) {
        price = Math.round(price * (1 - promo.percentOff / 100));
        promoLabel = promo.label;
      }
    }
    const discountAmount = grossPrice - price;

    if (reqItem.isRewardLine && redeemTier && !redeemApplied) {
      // Zero out only the base dish price. Any noodle surcharge (already
      // folded into `price` above) still applies. Reward lines are
      // always qty 1 -- ignore anything else the client might send here.
      const surcharge = price - dish.price;
      lines.push({ itemId: dish.id, name: `${name} (reward redeemed)`, price: surcharge, qty: 1, pastaChoice: reqItem.pastaChoice || null, sizeChoice: reqItem.sizeChoice || null, discountAmount: 0, promoLabel: null });
      redeemApplied = true;
    } else if (reqItem.isRewardLine && !redeemApplied) {
      // Reward line was requested but didn't validate (see eligibility
      // check above) -- charge it at full price rather than silently
      // dropping the item from the order.
      lines.push({ itemId: dish.id, name, price, qty: reqItem.qty, pastaChoice: reqItem.pastaChoice || null, sizeChoice: reqItem.sizeChoice || null, discountAmount: 0, promoLabel: null });
    } else {
      lines.push({ itemId: dish.id, name, price, qty: reqItem.qty, pastaChoice: reqItem.pastaChoice || null, sizeChoice: reqItem.sizeChoice || null, discountAmount, promoLabel });
    }
  }

  // Age restricted items (wine): the customer must be 20 or over. A new buyer gives a date of birth and ticks the box;
  // a phone number that passed before skips it. Checked here, not just in the page, so a stale page cannot get past it.
  let ageRecord = null;
  if (lines.some((l) => { const d = MENU.find((x) => x.id === l.itemId); return d && d.ageRestricted; })) {
    const verifiedBefore = await hasPassedAgeCheck(order.phone);
    const verdict = checkAge(order.age || {}, todayBangkokISO(), { verifiedBefore });
    if (!verdict.ok) return res.status(400).json({ success: false, error: verdict.code, message: AGE_MESSAGES[verdict.code] });
    ageRecord = { dob: (order.age || {}).dob || "", viaPrevious: !!verdict.viaPrevious };
  }

  const totalDiscount = lines.reduce((sum, l) => sum + (l.discountAmount || 0) * l.qty, 0);
  const promoLabelsUsed = [...new Set(lines.filter((l) => l.discountAmount > 0 && l.promoLabel).map((l) => l.promoLabel))];

  const foodTotal = lines.reduce((sum, l) => sum + l.price * l.qty, 0);


  // Never trust a fee number from the browser. For >5km orders, look up
  // what Merlin's Dish actually confirmed via the pending request id. For
  // 0-5km orders, recompute the flat-rate tier here from the distance the
  // browser reported, rather than trusting order.needsManualFee/fee directly.
  // Pick up is Chan only. Delivery is priced from whichever open branch is closest to the pin, worked out here.
  const isPickup = order.fulfilment === "PICKUP";
  delete order.branchName;
  if (isPickup) {
    if (!branchLib.state.chanOpen) {
      return res.status(409).json({ success: false, error: "PICKUP_UNAVAILABLE", message: "Pick up isn't available right now. Please choose delivery." });
    }
    Object.assign(order, { branchName: "Sathorn", distanceKm: null, needsManualFee: false, feeRequestId: null, location: null, addressText: null, addressNote: "" });
  } else if (branchLib.state.chanOpen && order.location && Number.isFinite(order.location.lat) && Number.isFinite(order.location.lng)) {
    const near = branchLib.nearest(order.location.lat, order.location.lng);
    if (near) { order.distanceKm = near.km; order.branchName = near.branch.name; }
  }

  let deliveryFeeAmount = 0;
  if (typeof order.distanceKm === "number") {
    const tier = computeDeliveryFee(order.distanceKm, foodTotal);
    if (tier.manual) {
      const feeEntry = order.feeRequestId ? pendingFeeRequests.get(order.feeRequestId) : null;
      if (!feeEntry || feeEntry.status !== "confirmed") {
        return res.status(409).json({
          success: false,
          error: "FEE_NOT_CONFIRMED",
          message: "Your delivery fee hasn't been confirmed yet. Please go back and wait for confirmation.",
        });
      }
      deliveryFeeAmount = feeEntry.fee;
    } else {
      deliveryFeeAmount = tier.fee;
    }
  } else if (order.needsManualFee) {
    // No distance available (typed address) -- must go through manual confirmation.
    const feeEntry = order.feeRequestId ? pendingFeeRequests.get(order.feeRequestId) : null;
    if (!feeEntry || feeEntry.status !== "confirmed") {
      return res.status(409).json({
        success: false,
        error: "FEE_NOT_CONFIRMED",
        message: "Your delivery fee hasn't been confirmed yet. Please go back and wait for confirmation.",
      });
    }
    deliveryFeeAmount = feeEntry.fee;
  }

  const total = foodTotal + deliveryFeeAmount;

  // Same number the customer already got on their delivery-fee request, if
  // they had one; otherwise the next number of the day.
  const earlierFeeEntry = order.feeRequestId ? pendingFeeRequests.get(order.feeRequestId) : null;
  const orderNo = (earlierFeeEntry && earlierFeeEntry.orderNo) || (await nextOrderNo());
  if (ageRecord) logAgeCheck({ phone: order.phone, name: order.name, dob: ageRecord.dob, orderNo, viaPrevious: ageRecord.viaPrevious, consentText: CONSENT_TEXT }).catch(() => {});

  let slipResult;
  try {
    slipResult = await verifySlip(req.file.buffer, total);
  } catch (err) {
    console.error("Thunder API request failed (LIFF order):", err.message);
    const held = await forwardLiffOrderForManualReview({ order, lines, foodTotal, deliveryFeeAmount, total, totalDiscount, promoLabelsUsed, redeemApplied, redeemTier, scheduledForMoment }, "Slip check API did not respond.", orderNo, req.file);
    return res.json({
      success: true,
      manualReview: true,
      statusToken: held ? held.statusToken : null,
      needsManualFee: order.needsManualFee,
      message: "We couldn't verify your slip automatically, so Merlin's Dish will confirm it directly.",
    });
  }

  if (!slipResult.success) {
    const code = slipResult.error && slipResult.error.code;
    if (code === "SLIP_PENDING") {
      return res.status(409).json({ success: false, error: "SLIP_PENDING", message: "This slip is still processing on the bank's side. Please wait a couple of minutes and try again." });
    }
    if (code === "SLIP_NOT_FOUND" || code === "INVALID_IMAGE_FORMAT") {
      return res.status(409).json({ success: false, error: "SLIP_NOT_FOUND", message: "We couldn't read a slip in that photo. Please make sure the QR code area is clear." });
    }
    const held = await forwardLiffOrderForManualReview({ order, lines, foodTotal, deliveryFeeAmount, total, totalDiscount, promoLabelsUsed, redeemApplied, redeemTier, scheduledForMoment }, `Slip check error: ${code || "unknown"}`, orderNo, req.file);
    return res.json({
      success: true,
      manualReview: true,
      statusToken: held ? held.statusToken : null,
      needsManualFee: order.needsManualFee,
      message: "We couldn't verify that automatically, so Merlin's Dish will confirm it directly.",
    });
  }

  const slip = slipResult.data;
  if (slip.isDuplicate) {
    return res.status(409).json({ success: false, error: "DUPLICATE_SLIP", message: "This slip has already been used for a previous order." });
  }
  if (slip.isAmountMatched === false) {
    return res.status(409).json({
      success: false,
      error: "AMOUNT_MISMATCH",
      message: `The slip shows ฿${slip.amountInSlip}, but your total is ฿${total}. Please check and try again.`,
    });
  }

  const slipUrl = await uploadSlipPhoto(req.file.buffer, req.file.mimetype);

  await completeLiffOrder({
    order, lines, foodTotal, deliveryFeeAmount, total, totalDiscount, promoLabelsUsed,
    redeemApplied, redeemTier, scheduledForMoment, orderNo, slipUrl,
    slip: { amountInSlip: slip.amountInSlip, transRef: slip.transRef },
    manual: false,
  });

  res.json({
    success: true,
    total,
    needsManualFee: order.needsManualFee,
    distanceKm: order.distanceKm,
    slipRef: slip.transRef,
  });
});

// Orders waiting for you to check the slip by eye. Typing "ok" (or "ok 001")
// in the private group finishes them. Kept in memory, so a restart or
// redeploy clears the list.
const pendingManualOrders = new Map(); // orderNo -> { ctx, createdAt }
// What the customer's app asks while it waits: token -> { status: "waiting" | "placed", createdAt }.
// The token is random, so only the customer who placed the order can look it up.
const manualOrderStatus = new Map();

app.get("/api/order-status", (req, res) => {
  const entry = manualOrderStatus.get(String(req.query.token || ""));
  res.set("Cache-Control", "no-store");
  res.json({ status: entry ? entry.status : "unknown" });
});

// One order line per row, so it can be read at a glance in the kitchen.
function itemRows(lines) {
  return lines.map((l) => `${l.qty}x ${l.name}  ฿${l.price * l.qty}`).join("\n");
}

// Everything that happens once an order is really accepted: stock, the kitchen
// ticket in the private group, the Orders sheet, loyalty points, reminders and
// the customer's LINE confirmation. Used both for slips the bot verified and
// for slips you approved with "ok".
async function completeLiffOrder(ctx) {
  const { order, lines, foodTotal, deliveryFeeAmount, total, totalDiscount, promoLabelsUsed,
    redeemApplied, redeemTier, scheduledForMoment, orderNo, slipUrl, slip, manual } = ctx;

  for (const line of lines) {
    deductVariantStock(line.itemId, variantIdForEntry(line.itemId, line), line.qty);
    if (!stockCount.has(line.itemId)) continue;
    const remaining = stockCount.get(line.itemId) - line.qty;
    stockCount.set(line.itemId, remaining);
    if (remaining <= 0) soldOut.add(line.itemId);
  }

  const isPickup = order.fulfilment === "PICKUP";
  const fullAddress = isPickup
    ? "PICK UP at Sathorn"
    : order.location
    ? await describeLocation(order.location.lat, order.location.lng)
    : order.addressText || "(not provided)";
  const addressWithNote = order.addressNote ? `${fullAddress} -- ${order.addressNote}` : fullAddress;
  const isScheduled = order.timing === "SCHEDULED" && scheduledForMoment;
  const timingLine = isScheduled
    ? `PRE-ORDER for ${scheduledForMoment.format("DD/MM/YYYY")} at ${scheduledForMoment.format("HH:mm")}`
    : "Right away";
  const deliveryLine = isPickup
    ? "none, customer picks up"
    : deliveryFeeAmount === 0 && !order.needsManualFee
      ? `FREE (${(order.distanceKm || 0).toFixed(1)}km, within 2km zone)`
      : `฿${deliveryFeeAmount}${
          order.distanceKm
            ? ` (${order.distanceKm.toFixed(1)}km${order.distanceKm <= 2 ? `, under ฿${FREE_DELIVERY_MIN} order` : ""})`
            : ""
        }`;
  const orderText = lines.map((l) => `${l.qty}x ${l.name} — ฿${l.price * l.qty}`).join("\n");
  const mapsLink = mapsLinkFor(order.location, order.addressText);

  const target = process.env.LINE_INTERNAL_TARGET_ID;
  if (target) {
    try {
      const head = manual
        ? `✅ ORDER PLACED #${orderNo} for ${order.name}\n(you checked the slip, customer told)`
        : `🧾 ${isScheduled ? "NEW PRE-ORDER" : "NEW ORDER"} #${orderNo} for ${order.name}`;
      // Timing sits right above ITEMS so one glance says whether to start cooking now or wait.
      const timingHeadline = isScheduled ? `📅 TIMING: ${timingLine}` : "⏰ TIMING: RIGHT AWAY";
      const text = [
        head,
        timingHeadline,
        ...(order.branchName ? [`BRANCH: ${order.branchName.toUpperCase()}${isPickup ? " (PICK UP)" : ""}`] : []),
        `ITEMS\n${itemRows(lines)}`,
        `TOTAL ฿${total}\nFood ฿${foodTotal}\n${totalDiscount > 0 ? `Discount -฿${totalDiscount}${promoLabelsUsed.length ? ` (${promoLabelsUsed.join(", ")})` : ""}\n` : ""}Delivery ${deliveryLine}`,
        isPickup
          ? `PICK UP AT SATHORN\n${order.name}\n${order.phone}`
          : `DELIVER TO\n${order.name}\n${order.phone}\n${/^https?:/.test(fullAddress) ? (order.addressText || "(pin only)") : fullAddress}\nRider note: ${order.addressNote || "none"}${mapsLink ? `\nMap: ${mapsLink}` : ""}`,
        manual
          ? `PAYMENT\nPaid via: ${order.paymentMethod}\nSlip checked by you`
          : `PAYMENT\nPaid via: ${order.paymentMethod}\nSlip ฿${slip.amountInSlip}\nRef: ${slip.transRef}`,
      ].join("\n\n");
      const messages = [{ type: "text", text }];
      if (slipUrl && !manual) {
        messages.push({ type: "image", originalContentUrl: slipUrl, previewImageUrl: slipUrl });
      }
      await client.pushMessage(target, messages);
    } catch (err) {
      console.error("Failed to push LIFF order to internal target:", err.message);
    }
  }

  await logOrder({
    name: order.name,
    address: addressWithNote,
    phone: order.phone,
    items: lines,
    total,
    slipRef: slip.transRef,
    slipUrl,
    orderNo,
    promoLabel: promoLabelsUsed.length ? promoLabelsUsed.join(", ") : null,
    deliveryFee: deliveryFeeAmount,
    src: String(order.src || "").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 12),
  });

  const loyaltyResult = await recordOrder({
    phone: order.phone,
    name: order.name,
    lineUserId: order.lineUserId,
    redeemedTier: redeemApplied ? redeemTier : null,
    lastLat: order.location && Number.isFinite(order.location.lat) ? order.location.lat : null,
    lastLng: order.location && Number.isFinite(order.location.lng) ? order.location.lng : null,
    lastAddress: order.addressText ? String(order.addressText).slice(0, 300) : "",
    lastNote: order.addressNote ? String(order.addressNote).slice(0, 200) : "",
    // A phone number not seen before: the first direct order counts as 2 of 5.
    startBonus: 1,
  });

  if (loyaltyResult && loyaltyResult.resetHappened && target) {
    const redeemedLine = redeemApplied ? lines.find((l) => l.name.includes("(reward redeemed)")) : null;
    const rewardLabel = redeemedLine ? redeemedLine.name.replace(" (reward redeemed)", "") : "their reward";
    try {
      await client.pushMessage(target, {
        type: "text",
        text: redeemApplied
          ? `🎉 ${order.name} just redeemed ${rewardLabel}. Back to a clean slate for their next round.`
          : `🎉 ${order.name} just placed their 10th order and earned ${rewardLabel}, on the house.`,
      });
    } catch (err) {
      console.error("Failed to push milestone notification:", err.message);
    }
  }

  // Register the reminder job for scheduled orders (1hr-before always,
  // plus an 11:00 same-day-of-delivery heads-up only if it's not for
  // today -- see scheduled-reminder.js for the exact rule).
  if (isScheduled) {
    markOrderForReminderJob({
      orderId: orderNo,
      customerName: order.name,
      itemsSummary: itemRows(lines),
      scheduledFor: scheduledForMoment,
    });
  }

  if (order.lineUserId) {
    let confirmationText;
    if (isPickup) {
      const when = isScheduled ? ` on ${scheduledForMoment.format("DD/MM/YYYY")} at ${scheduledForMoment.format("HH:mm")}` : "";
      confirmationText = `Payment received! Your order is confirmed for pick up at our Sathorn branch${when}.\n${branchLib.CHAN.mapUrl}\nThank you for ordering from Merlin's Dish!`;
    } else if (isScheduled) {
      const prettyDate = scheduledForMoment.format("DD/MM/YYYY");
      const prettyTime = scheduledForMoment.format("HH:mm");
      confirmationText = isShopOpen()
        ? `Payment received! Your order is confirmed for delivery on ${prettyDate} at ${prettyTime}. Thank you for ordering with Merlin's Dish.`
        : `Payment received! The kitchen is currently closed, but your order is confirmed. We'll process it and have your meal delivered on ${prettyDate} at ${prettyTime}.`;
    } else {
      confirmationText = `Order placed! Your payment is confirmed and your order is on its way to the kitchen. Thank you for ordering from Merlin's Dish! 🍲`;
    }
    try {
      await client.pushMessage(order.lineUserId, { type: "text", text: confirmationText });
    } catch (err) {
      console.error("Failed to push confirmation to customer (order still succeeded):", err.message);
    }
  }

  if (order.feeRequestId) {
    pendingFeeRequests.delete(order.feeRequestId);
  }
}

// "ok" or "ok 001" typed in the private group after you've checked a slip.
async function handleManualOk(replyToken, wantedNo) {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const [no, e] of pendingManualOrders.entries()) {
    if (e.createdAt < cutoff) pendingManualOrders.delete(no);
  }
  for (const [t, e] of manualOrderStatus.entries()) {
    if (e.createdAt < cutoff) manualOrderStatus.delete(t);
  }
  const waiting = [...pendingManualOrders.entries()];

  if (wantedNo) {
    const key = wantedNo.padStart(3, "0");
    const entry = pendingManualOrders.get(key);
    if (!entry) {
      await client.replyMessage(replyToken, {
        type: "text",
        text: `I have no order #${key} waiting for a slip check.\nIt may already be placed, or the bot restarted since it came in.${
          waiting.length ? `\n\nWaiting now:\n${waiting.map(([n, e]) => `#${n} ${e.ctx.order.name} ฿${e.ctx.total}`).join("\n")}` : ""
        }`,
      });
      return;
    }
    return confirmManualOrder(replyToken, key, entry);
  }

  if (waiting.length === 0) return; // plain "ok" with nothing waiting is just chat
  if (waiting.length > 1) {
    await client.replyMessage(replyToken, {
      type: "text",
      text: `Which order?\nReply "ok" with the number, for example "ok ${waiting[0][0]}".\n\nWaiting now:\n${waiting.map(([n, e]) => `#${n} ${e.ctx.order.name} ฿${e.ctx.total}`).join("\n")}`,
    });
    return;
  }
  return confirmManualOrder(replyToken, waiting[0][0], waiting[0][1]);
}

async function confirmManualOrder(replyToken, orderNo, entry) {
  pendingManualOrders.delete(orderNo); // delete first so a double "ok" can't place it twice
  try {
    await completeLiffOrder(entry.ctx);
  } catch (err) {
    console.error("Failed to finish manually approved order:", err);
    pendingManualOrders.set(orderNo, entry);
    await client.replyMessage(replyToken, {
      type: "text",
      text: `⚠️ Something went wrong placing #${orderNo} for ${entry.ctx.order.name}.\nIt is still waiting. Reply "ok ${orderNo}" to try again.`,
    });
    return;
  }
  const st = manualOrderStatus.get(entry.ctx.statusToken);
  if (st) st.status = "placed";
  // The ticket itself is pushed by completeLiffOrder; this is the short answer to your "ok".
  await client.replyMessage(replyToken, {
    type: "text",
    text: `✅ Order #${orderNo} placed for ${entry.ctx.order.name}.\nTheir confirmation has been sent.`,
  });
}

async function forwardLiffOrderForManualReview(ctx, reason, orderNo, slipFile) {
  const { order, lines, total, foodTotal, deliveryFeeAmount } = ctx;
  const target = process.env.LINE_INTERNAL_TARGET_ID;
  if (!target) return;

  // Save the slip photo so you can see it right here in the group and
  // check the payment yourself, without opening Cloudinary.
  let slipUrl = null;
  if (slipFile && slipFile.buffer) {
    try {
      slipUrl = await uploadSlipPhoto(slipFile.buffer, slipFile.mimetype);
    } catch (err) {
      console.error("Could not save slip photo for manual review:", err.message);
    }
  }

  // Hold the order until you type "ok". The customer's app polls the token
  // below and flips to "Order placed" as soon as you do.
  const statusToken = require("crypto").randomBytes(16).toString("hex");
  manualOrderStatus.set(statusToken, { status: "waiting", createdAt: Date.now() });
  pendingManualOrders.set(orderNo, {
    createdAt: Date.now(),
    ctx: { ...ctx, orderNo, slipUrl, slip: { amountInSlip: total, transRef: `manual-${orderNo}` }, manual: true, statusToken },
  });

  const mapsLink = mapsLinkFor(order.location, order.addressText);

  // Distance from the Asok shop, worked out here from the pin so it does
  // not depend on what the browser reported.
  let km = typeof order.distanceKm === "number" ? order.distanceKm : null;
  const shopLat = parseFloat(process.env.SHOP_LAT);
  const shopLng = parseFloat(process.env.SHOP_LNG);
  if (order.location && typeof order.location.lat === "number" && !isNaN(shopLat) && !isNaN(shopLng)) {
    km = distanceKm(shopLat, shopLng, order.location.lat, order.location.lng);
  }
  const isPickup = order.fulfilment === "PICKUP";
  if (order.branchName) km = order.distanceKm;
  const distanceLine = km != null ? `${km.toFixed(1)}km from ${order.branchName || "Asok"}` : `Distance unknown (typed address, no pin)`;
  const addressLine = order.addressText && order.addressText.trim() ? order.addressText.trim() : "(pin only)";

  const text = [
    `⚠️ CHECK SLIP #${orderNo} for ${order.name || "unknown"}\n${order.phone || "no phone"}`,
    `ITEMS\n${itemRows(lines)}`,
    `SLIP SHOULD SHOW ฿${total}\nFood ฿${foodTotal}\nDelivery ฿${deliveryFeeAmount}`,
    isPickup ? "PICK UP AT SATHORN" : `DELIVER TO\n${addressLine}\nRider note: ${order.addressNote || "none"}\n${distanceLine}${mapsLink ? `\nMap: ${mapsLink}` : ""}`,
    `WHY: ${reason}`,
    slipUrl
      ? `Slip is below. If it shows ฿${total}, reply:\nok ${orderNo}`
      : `The slip photo could not be saved. Ask the customer to send it to you, then reply:\nok ${orderNo}`,
  ].join("\n\n");

  const messages = [{ type: "text", text }];
  if (slipUrl) {
    messages.push({ type: "image", originalContentUrl: slipUrl, previewImageUrl: slipUrl });
  }
  try {
    await client.pushMessage(target, messages);
  } catch (err) {
    console.error("Failed to push LIFF manual-review alert:", err.message);
  }
  return { statusToken };
}

// ---------- webhook ----------

app.post("/webhook", line.middleware(config), async (req, res) => {
  res.status(200).end();
  const events = req.body.events || [];
  for (const event of events) {
    try {
      await handleEvent(event);
    } catch (err) {
      console.error("Error handling event:", err);
    }
  }
});

async function handleEvent(event) {
  const userId = event.source && event.source.userId;
  if (!userId) return;

  console.log("Event from source:", JSON.stringify(event.source));

  if (event.type === "follow") {
    return handleFollow(userId, event.replyToken);
  }

  if (event.type === "postback") {
    const data = event.postback.data;
    if (data.startsWith("add:")) return handleAddPrompt(userId, event.replyToken, data.split(":")[1]);
    if (data.startsWith("qty:")) {
      const parts = data.split(":");
      const itemId = parts[1];
      const qtyPart = parts[2];
      return proceedAfterQty(userId, event.replyToken, itemId, parseInt(qtyPart, 10));
    }
    if (data.startsWith("pastafor:")) {
      const parts = data.split(":");
      const itemId = parts[1];
      const pastaId = parts[2];
      return handlePastaChosen(userId, event.replyToken, itemId, pastaId);
    }
    if (data.startsWith("sidepasta:")) return handleSidePasta(userId, event.replyToken, data.split(":")[1]);
    if (data.startsWith("category:")) return showCategoryMenu(userId, event.replyToken, data.split(":")[1]);
    if (data === "reopen_category") {
      const session = getSession(userId);
      if (session.lastCategory) return showCategoryMenu(userId, event.replyToken, session.lastCategory);
      return showMenu(userId, event.replyToken);
    }
    if (data === "show_menu") return showMenu(userId, event.replyToken);
    if (data === "checkout") return handleCheckout(userId, event.replyToken);
    if (data === "clear") return handleClearCart(userId, event.replyToken);
    if (data === "timing:asap") return handleTimingAsap(userId, event.replyToken);
    if (data === "timing:schedule") return handleTimingSchedule(userId, event.replyToken);
    if (data.startsWith("scheduledate:")) return handleScheduleDateChosen(userId, event.replyToken, data.slice("scheduledate:".length));
    if (data.startsWith("scheduletime:")) return handleScheduleTimeChosen(userId, event.replyToken, data.slice("scheduletime:".length));
    if (data === "confirm_order") return askPaymentMethod(userId, event.replyToken);
    if (data === "edit_order") return showCartReview(userId, event.replyToken);
    if (data.startsWith("remove_line:")) return handleRemoveLine(userId, event.replyToken, data.slice("remove_line:".length));
    if (data === "pay:bank") return handlePayBank(userId, event.replyToken);
    if (data === "pay:qr") return handlePayQr(userId, event.replyToken);
    if (data === "change_address") return handleChangeAddress(userId, event.replyToken);
    if (data === "change_payment") return handleChangePaymentMethod(userId, event.replyToken);
    if (data === "cancel_order_full") return handleCancelOrder(userId, event.replyToken);
    return;
  }

  if (
    event.type === "message" &&
    event.message.type === "image" &&
    process.env.ADMIN_USER_ID &&
    userId === process.env.ADMIN_USER_ID &&
    pendingMenuImage &&
    Date.now() < pendingMenuImage.expiresAt
  ) {
    return handleMenuImage(event, userId);
  }

  // Pictures in the private order group are never payment slips. A Grab menu screenshot there sets the stock.
  if (event.type === "message" && event.message.type === "image" && event.source.type === "group" && event.source.groupId === process.env.LINE_INTERNAL_TARGET_ID) {
    try {
      const chunks = [];
      for await (const chunk of await client.getMessageContent(event.message.id)) chunks.push(chunk);
      const reply = await relayGrabScreen(Buffer.concat(chunks));
      if (reply) await client.replyMessage(event.replyToken, { type: "text", text: reply });
    } catch (err) {
      console.error("Order group picture failed:", err.message);
    }
    return;
  }

  if (event.type === "message" && event.message.type === "image") {
    const session = getSession(userId);
    if (session.step === "awaiting_slip") {
      return handleSlipImage(userId, event.message.id);
    }
    return;
  }

  if (event.type === "message" && event.message.type === "location") {
    const session = getSession(userId);
    if (session.step === "awaiting_location") {
      return handleLocationShared(userId, event.replyToken, event.message);
    }
    return;
  }

  if (event.type === "message" && event.message.type === "text") {
    const text = event.message.text.trim();

    // Anyone in your private group can change what the 5-point or
    // 10-point loyalty reward is by typing something like "change the
    // 5 point reward to bacon steak" -- this is a convenience layer over
    // the Reward Config sheet tab, which stays the source of truth and
    // can always be edited directly instead. The bot always confirms
    // what it changed (or says it couldn't understand), so a misfire
    // in a busy group chat gets caught immediately rather than silently
    // applying to the next customer who redeems.
    if (event.source.type === "group" && event.source.groupId === process.env.LINE_INTERNAL_TARGET_ID) {
      const parsed = parseRewardChangeCommand(text, MENU);
      if (parsed) {
        if (parsed.unmatchedName) {
          await client.replyMessage(event.replyToken, {
            type: "text",
            text: `Couldn't find "${parsed.unmatchedName}" on the menu. Try the exact dish name, or edit the Reward Config tab directly.`,
          });
          return;
        }
        const configPayload = parsed.tier === TIER_LOW ? parsed.item : parsed.items;
        const ok = await setRewardConfig(parsed.tier, configPayload);
        const label =
          parsed.tier === TIER_LOW ? parsed.item.name : parsed.items.map((d) => d.name).join(" or ");
        await client.replyMessage(event.replyToken, {
          type: "text",
          text: ok
            ? `Done. The ${parsed.tier}-point reward is now ${label}.`
            : `Couldn't update the Reward Config sheet just now. Try again in a moment, or edit it directly.`,
        });
        return;
      }
    }

    // Rider fees typed right under the order, so nobody has to switch to the back of house group.
    if (event.source.type === "group" && event.source.groupId === process.env.LINE_INTERNAL_TARGET_ID && isRiderMessage(text)) {
      return client.replyMessage(event.replyToken, { type: "text", text: await relayRider(text.trim()) });
    }

    // "ok" / "ok 001" / "001 ok" in the private group places an order whose
    // slip you checked by eye (see forwardLiffOrderForManualReview).
    if (event.source.type === "group" && event.source.groupId === process.env.LINE_INTERNAL_TARGET_ID) {
      const okMatch = /^(?:(?:ok|okay|โอเค)\s*#?(\d{1,4})?|#?(\d{1,4})\s*(?:ok|okay|โอเค))$/i.exec(text.trim());
      if (okMatch) return handleManualOk(event.replyToken, okMatch[1] || okMatch[2] || null);
    }

    // A bare number typed in your private group is treated as the fee
    // reply for the oldest still-waiting delivery-fee request -- this
    // has to be checked before any customer-facing logic below, and
    // only ever matches messages actually sent in that specific group.
    if (
      event.source.type === "group" &&
      event.source.groupId === process.env.LINE_INTERNAL_TARGET_ID &&
      /^(\d{1,4}\s+)?\d+(\.\d+)?$/.test(text.trim())
    ) {
      const parts = text.trim().split(/\s+/);
      if (parts.length === 2) {
        return handleFeeReply(event.replyToken, parseFloat(parts[1]), parts[0].padStart(3, "0"));
      }
      return handleFeeReply(event.replyToken, parseFloat(parts[0]), null);
    }

    // Stock counts ("left dbs 1, cs 4") work for anyone in the private order group, so staff can keep them up to
    // date. Every other admin command stays with the owner's own account (below).
    if (event.source.type === "group" && event.source.groupId === process.env.LINE_INTERNAL_TARGET_ID && isStockCount(text)) {
      const handled = await handleAdminCommand(event.replyToken, text);
      if (handled) {
        persistShopSettings().catch(() => {});
        return;
      }
    }

    if (process.env.ADMIN_USER_ID && userId === process.env.ADMIN_USER_ID) {
      const handled = await handleAdminCommand(event.replyToken, text);
      if (handled) {
        persistShopSettings().catch(() => {});
        return;
      }
    }

    const session = getSession(userId);

    const helpTriggers = ["help", "human", "talk to someone", "staff", "คุยกับคน", "สอบถาม", "ติดต่อ"];
    if (helpTriggers.includes(text.toLowerCase())) {
      return handleHumanHandoff(userId, event.replyToken, text);
    }

    const addressChangeTriggers = ["change address", "edit address", "เปลี่ยนที่อยู่", "แก้ที่อยู่"];
    if (addressChangeTriggers.includes(text.toLowerCase())) {
      return handleChangeAddress(userId, event.replyToken);
    }

    const paymentChangeTriggers = ["change payment", "different payment", "เปลี่ยนการชำระเงิน", "เปลี่ยนวิธีชำระเงิน"];
    if (paymentChangeTriggers.includes(text.toLowerCase())) {
      return handleChangePaymentMethod(userId, event.replyToken);
    }

    const cancelTriggers = ["cancel", "cancel order", "ยกเลิก", "ยกเลิกออเดอร์"];
    if (cancelTriggers.includes(text.toLowerCase())) {
      return handleCancelOrder(userId, event.replyToken);
    }

    const menuTriggers = ["menu", "order", "เมนู", "สั่งอาหาร"];
    if (menuTriggers.includes(text.toLowerCase())) {
      return sendOrderAppLink(userId, event.replyToken, text);
    }

    switch (session.step) {
      case "with_staff":
        // Bot stays quiet here so you can reply personally in the LINE
        // Official Account app without the bot talking over you. Typing
        // "menu" (caught above) is still the way back into ordering.
        return;

      case "awaiting_schedule_date":
      case "awaiting_schedule_time":
        // These steps are driven entirely by quick-reply postbacks
        // (scheduledate:.../scheduletime:...) -- if the customer types
        // free text here instead of tapping a button, just re-show the
        // relevant picker rather than trying to parse their text.
        if (session.step === "awaiting_schedule_date") {
          await client.replyMessage(event.replyToken, {
            type: "text",
            text: "Please tap one of the day options below.",
            quickReply: buildScheduleDateQuickReply(),
          });
        } else {
          await client.replyMessage(event.replyToken, {
            type: "text",
            text: "Please tap one of the time options above, or pick a different day.",
            quickReply: buildScheduleDateQuickReply(),
          });
        }
        return;

      case "awaiting_location": {
        const isMapsLink = /(google\.com\/maps|maps\.app\.goo\.gl|goo\.gl\/maps)/i.test(text);
        if (isMapsLink) {
          return handleGoogleMapsLink(userId, event.replyToken, text);
        }
        // Customer typed an address instead of sharing a location pin or
        // a Maps link. We can't calculate distance from plain text, so
        // flag the fee as manual.
        if (text.length < 5) {
          await client.replyMessage(event.replyToken, {
            type: "text",
            text: "Please share your location (+  > Location), paste a Google Maps link, or type your full address.",
            quickReply: cancelAndEditQuickReply(),
          });
          return;
        }
        session.addressBase = text;
        session.needsManualFee = true;
        session.distanceKm = null;
        session.step = "awaiting_address_note";
        await pingManualFeeNeeded(null);
        await client.replyMessage(event.replyToken, {
          type: "text",
          text: `Noted -- Merlin's Dish will confirm your delivery fee shortly.\n\n${ADDRESS_NOTE_PROMPT}`,
          quickReply: cancelAndEditQuickReply(),
        });
        return;
      }

      case "awaiting_address_note":
        session.addressNote = text;
        // Kitchen-hours gate only applies to "right away" orders --
        // scheduled/pre-orders can proceed to payment 24/7.
        if (session.timing !== "SCHEDULED" && !isShopOpen()) {
          await client.replyMessage(event.replyToken, { type: "text", text: closedMessage() });
          return;
        }
        return showFinalSummary(userId, event.replyToken);

      case "awaiting_name_phone": {
        const commaIndex = text.indexOf(",");
        const name = commaIndex === -1 ? "" : text.slice(0, commaIndex).trim();
        const phone = commaIndex === -1 ? "" : text.slice(commaIndex + 1).trim();
        const phoneDigits = phone.replace(/\D/g, "");
        if (name.length < 2 || phoneDigits.length < 8) {
          await client.replyMessage(event.replyToken, {
            type: "text",
            text:
              "That didn't quite work. Please send your name and number together, " +
              "separated by a comma (e.g. \"John Doe, 0812345678\").",
          });
          return;
        }
        session.name = name;
        session.phone = phone;
        return finishOrder(userId, event.replyToken, session);
      }

      case "awaiting_slip":
        await client.replyMessage(event.replyToken, {
          type: "text",
          text: "Please send a photo of your payment slip to continue.",
          quickReply: paymentAndCancelQuickReply(),
        });
        return;

      default:
        // Not mid-order and not a recognised keyword. Stay quiet rather
        // than hijacking with the menu -- this is likely a genuine
        // question, and Response Method is set to Manual chat so you
        // can reply to it yourself in the LINE Official Account app.
        return;
    }
  }
}

// ---------- shop settings: saved copy + back office control API ----------
const shopSettings = require("./shopSettings");
const adminApi = require("./adminApi");

function shopSnapshot() {
  return {
    announcement: getAnnouncement(),
    storewide: getStorewidePromo(),
    itemPromos: getItemPromos(),
    hours: { override: manualOpenOverride, closures: scheduledClosures, special: specialHours, blocks: liveSlotBlocks() },
    tiers: { freeMin: FREE_DELIVERY_MIN, smallFee: SMALL_ORDER_FEE, ...ZONE_FEES },
  };
}

function applyTiers(t) {
  if (!t) return;
  const ok = (v) => Number.isFinite(Number(v)) && Number(v) >= 0;
  if (ok(t.freeMin)) FREE_DELIVERY_MIN = Number(t.freeMin);
  if (ok(t.smallFee)) SMALL_ORDER_FEE = Number(t.smallFee);
  ["zone2to5", "zone5to75", "zone75to10"].forEach((k) => { if (ok(t[k])) ZONE_FEES[k] = Number(t[k]); });
}

function applyHours(h) {
  if (!h) return;
  manualOpenOverride = h.override === true ? true : h.override === false ? false : null;
  scheduledClosures = Array.isArray(h.closures) ? h.closures.filter((c) => c && c.start && c.end) : [];
  specialHours = Array.isArray(h.special) ? h.special.filter((x) => x && x.date && x.open && x.close) : [];
  // A caller that doesn't mention blocks (an older back office) leaves them as they are.
  if (Array.isArray(h.blocks)) slotBlocks = h.blocks.filter((x) => x && x.date && x.start && x.end);
}

function applyShopSettings(saved) {
  if (!saved) return;
  if (saved.announcement) setAnnouncement(saved.announcement);
  if (saved.storewide) setStorewidePromo(saved.storewide);
  if (saved.itemPromos && typeof saved.itemPromos === "object") {
    Object.keys(getItemPromos()).forEach((id) => clearItemPromo(id));
    Object.entries(saved.itemPromos).forEach(([id, p]) => setItemPromo(id, p));
  }
  applyHours(saved.hours);
  applyTiers(saved.tiers);
  if (saved.branches) branchLib.state.chanOpen = saved.branches.chanOpen === true;
}

// Stock counts and sold out flags are saved to the Shop Settings tab a few seconds after any change, and once more when the
// server is told to stop for a deploy, so a restart no longer wipes what was typed into the stock box or LINE group.
const liveStock = () => ({ soldOut, stockCount, soldOutVariants, variantStockCount, countedAt });
let lastStockJson = null;
let savingStock = false;
// Saving only starts once the saved stock has been read back, so a sheet that was briefly unreachable at start up can never
// be overwritten with an empty list.
let stockSavingOn = false;
async function saveStockIfChanged() {
  if (savingStock || !stockSavingOn) return;
  const json = JSON.stringify(stockState.snapshot(liveStock()));
  if (json === lastStockJson) return;
  savingStock = true;
  try {
    const ok = await shopSettings.save("stock", JSON.parse(json));
    if (ok) lastStockJson = json;
  } finally { savingStock = false; }
}
setInterval(() => { saveStockIfChanged().catch(() => {}); }, 5000).unref();
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => { saveStockIfChanged().catch(() => {}).finally(() => process.exit(0)); });
}

// Saves the live state, one tab row per group. Quiet and safe: never throws.
async function persistShopSettings() {
  const snap = shopSnapshot();
  const results = await Promise.all([
    shopSettings.save("announcement", snap.announcement),
    shopSettings.save("promos", { storewide: snap.storewide, itemPromos: snap.itemPromos }),
    shopSettings.save("hours", snap.hours),
    shopSettings.save("tiers", snap.tiers),
    shopSettings.save("noodles", noodleLib.snapshot(PASTA_OPTIONS)),
    shopSettings.save("aliases", aliasLib.customAliases()),
    shopSettings.save("branches", branchLib.state),
  ]);
  return results.every(Boolean);
}

// Lets BOH run any admin text command (close, promo, soldout, left and so on) and hand back what the bot would have replied.
// Replies for a relay token are collected here instead of going to LINE. Every other reply passes straight through.
const relayReplies = new Map();
const replyToLine = client.replyMessage.bind(client);
client.replyMessage = (token, messages, ...rest) => {
  const sink = relayReplies.get(token);
  if (!sink) return replyToLine(token, messages, ...rest);
  for (const m of [].concat(messages)) sink.push(m && m.type === "text" ? m.text : "(a picture or card was sent)");
  return Promise.resolve({});
};
async function runRelayedCommand(text) {
  const token = `boh-relay-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const replies = [];
  relayReplies.set(token, replies);
  try {
    const handled = await handleAdminCommand(token, String(text || ""));
    if (handled) await persistShopSettings().catch(() => {});
    return { handled: !!handled, replies };
  } finally {
    relayReplies.delete(token);
  }
}

try {
  adminApi.mount(app, {
    runCommand: runRelayedCommand,
    menu: MENU,
    noodles: PASTA_OPTIONS,
    categories: CATEGORIES,
    menuStore,
    uploadMenuPhoto,
    persist: persistShopSettings,
    runStock: (body) => stockCommand.run(body),
    sellStock: (lines, day) => stockSale.sell(liveStock(), MENU, lines, day),
    returnStock: (taken) => stockSale.giveBack(liveStock(), taken),
    setAnnouncement,
    clearAnnouncement,
    getStorewidePromo,
    setStorewidePromo,
    setItemPromo,
    clearItemPromo,
    setHours: (h) => applyHours(h),
    setTiers: (t) => applyTiers(t),
    setChanOpen: (open) => { branchLib.state.chanOpen = open; },
    state: () => ({
      now: bangkokNow().toISOString(),
      open: { isOpen: isShopOpen(), message: isShopOpen() ? null : closedMessage(), override: manualOpenOverride, closures: scheduledClosures, special: specialHours, blocks: liveSlotBlocks(), normalHours: `Mon-Fri ${OPEN_HOUR}:00-${LUNCH_CLOSE_HOUR}:${String(LUNCH_CLOSE_MINUTE).padStart(2, "0")} and ${DINNER_OPEN_HOUR}:00-${CLOSE_HOUR}:00` },
      announcement: { ...getAnnouncement(), live: isAnnouncementLiveToday() },
      storewidePromo: getStorewidePromo(),
      itemPromos: getItemPromos(),
      categories: CATEGORIES,
      menu: MENU.map((d) => ({ id: d.id, name: d.name, price: d.price, category: d.category, description: d.description || "", available: !isUnavailable(d.id), image: d.image || null, requiresPasta: !!d.requiresPasta, requiresSize: !!d.requiresSize, offersNoodles: offersNoodles(d), noodleSkip: noodleLib.skippedIds(d), noodleOrder: noodleLib.orderIds(d), noodleRecommend: noodleLib.recommendedIds(d, PASTA_OPTIONS), ageRestricted: !!d.ageRestricted, group: d.group || "" })),
      noodles: noodleLib.snapshot(PASTA_OPTIONS),
      chanOpen: branchLib.state.chanOpen,
      removed: menuStore.listRemoved().map((d) => ({ id: d.id, name: d.name, price: d.price, category: d.category })),
      delivery: { freeMin: FREE_DELIVERY_MIN, smallFee: SMALL_ORDER_FEE, ...ZONE_FEES },
    }),
  });
} catch (err) {
  console.error("Back office control API failed to start, the bot carries on without it:", err.message);
}

const PORT = process.env.PORT || 3000;
app.get("/health", (req, res) => res.send("Merlin's Dish bot is running."));
// Apply any menu changes saved from the LINE group (removed dishes, new
// dishes, new photos) before taking customers, so a restart never brings
// back a dish you removed.
menuStore
  .loadMenuOverrides(MENU)
  .catch((err) => console.error("Menu overrides failed to load:", err.message))
  .then(() => shopSettings.loadAll())
  .then((saved) => {
    // Bring back what was set before the last restart. If nothing was saved, the built in defaults stay.
    noodleLib.applySaved(PASTA_OPTIONS, saved.noodles);
    aliasLib.applyCustomAliases(saved.aliases, MENU);
    stockState.apply(liveStock(), saved.stock);
    lastStockJson = JSON.stringify(stockState.snapshot(liveStock()));
    if (Object.keys(saved).length > 0) stockSavingOn = true;
    else {
      // Nothing came back at all, which usually means the sheet could not be read. Try once more before saving anything.
      setTimeout(async () => {
        const again = await shopSettings.loadAll();
        const st = liveStock();
        if (!st.soldOut.size && !st.stockCount.size && !st.soldOutVariants.size && !st.variantStockCount.size) stockState.apply(st, again.stock);
        lastStockJson = JSON.stringify(stockState.snapshot(st));
        stockSavingOn = true;
      }, 20000).unref();
    }
    applyShopSettings({ announcement: saved.announcement, storewide: saved.promos && saved.promos.storewide, itemPromos: saved.promos && saved.promos.itemPromos, hours: saved.hours, tiers: saved.tiers, branches: saved.branches });
  })
  .catch((err) => console.error("Shop settings failed to apply:", err.message))
  .finally(() => {
    app.listen(PORT, () => console.log(`Server listening on port ${PORT}`));
  });
