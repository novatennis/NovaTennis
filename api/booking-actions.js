// /api/booking-actions.js
// All public (non-admin) reads/writes to the bookings/customers/discount_codes
// tables go through this single endpoint, using the Supabase Service Role Key
// server-side. The browser's anon key no longer has any direct table access
// at all — this closes the hole where anyone could previously query the
// entire bookings table (every customer's name/phone/price) in one request,
// and prevents a customer from tampering with price or setting their own
// booking status straight to "confirmed".

import crypto from "crypto";

// ─── LINE Login (ช่วยกรอกชื่อ/เบอร์อัตโนมัติ) ───────────────────────────────────────
// Channel ID/secret อ่านจาก Environment Variables ของ Vercel เท่านั้น (ห้ามฝังในโค้ด)
const LINE_LOGIN_CHANNEL_ID = process.env.LINE_LOGIN_CHANNEL_ID;
const LINE_LOGIN_CHANNEL_SECRET = process.env.LINE_LOGIN_CHANNEL_SECRET;
const LINE_REDIRECT_URI = "https://nova-tennis.vercel.app/line-callback"; // ต้องตรงกับ Callback URL ที่ตั้งใน LINE Developers เป๊ะ
const LINE_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // session อยู่ได้ 30 วัน

// session token = userId.expiry.signature (HMAC) — ไม่ต้องเก็บ session ฝั่งเซิร์ฟเวอร์
function signLineSession(userId) {
  const payload = `${userId}.${Date.now() + LINE_SESSION_TTL_MS}`;
  const sig = crypto.createHmac("sha256", LINE_LOGIN_CHANNEL_SECRET).update(payload).digest("hex");
  return `${payload}.${sig}`;
}
function verifyLineSession(token) {
  if (!token || typeof token !== "string" || !LINE_LOGIN_CHANNEL_SECRET) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [userId, expiryStr, sig] = parts;
  const expiry = Number(expiryStr);
  if (!userId || !expiry || Date.now() > expiry) return null;
  const expected = crypto.createHmac("sha256", LINE_LOGIN_CHANNEL_SECRET).update(`${userId}.${expiryStr}`).digest("hex");
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected)) ? userId : null;
  } catch { return null; }
}

const SUPABASE_URL = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_TELEGRAM_CHAT_IDS = process.env.ADMIN_TELEGRAM_CHAT_IDS; // comma-separated

// Telegram: ใส่เวลาหมดอายุ (ค่าเริ่มต้น 3 วินาที) — ถ้า Telegram ตอบช้า/เข้าไม่ถึง จะไม่ลากให้คำขอของลูกค้าค้างตามไปด้วย (การแจ้งเตือนเป็นแค่ส่วนเสริม)
const TELEGRAM_TIMEOUT_MS = Number(process.env.TELEGRAM_TIMEOUT_MS) || 3000;
async function notifyTelegram(text) {
  if (!TELEGRAM_BOT_TOKEN || !ADMIN_TELEGRAM_CHAT_IDS) return;
  const chatIds = ADMIN_TELEGRAM_CHAT_IDS.split(",").map(s => s.trim()).filter(Boolean);
  await Promise.all(chatIds.map(async (chatId) => {
    const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), TELEGRAM_TIMEOUT_MS);
    try {
      await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML" }), signal: ctrl.signal,
      });
    } catch (e) { console.error("TELEGRAM_FAIL", e?.name === "AbortError" ? "timeout" : e?.message); }
    finally { clearTimeout(timer); }
  }));
}
const minutesToLabel = (mins) => `${String(Math.floor(mins/60)).padStart(2,"0")}:${String(mins%60).padStart(2,"0")}`;

// เรียก Supabase: มีเวลาหมดอายุ (ค่าเริ่มต้น 4.5 วินาที/ครั้ง — อ่านลองซ้ำได้อีก 1 ครั้ง รวมไม่เกิน 9 วินาที ก่อนถึงขีดจำกัด 10 วินาทีของ Vercel) กันค้างจนถูกตัดทิ้ง / อ่านข้อมูล (GET) ลองซ้ำ 1 ครั้งเมื่อเครือข่ายสะดุดหรือฐานข้อมูลตอบ 5xx
// เขียนข้อมูล (POST/PATCH/DELETE) ไม่ลองซ้ำเอง (กันบันทึกซ้ำ) — ล้มเหลว/หมดเวลา = โยน error เหมือนเดิม (ตัวจัดการด้านนอกตอบ 500 และบันทึก log SB_FAIL ให้ค้นหาได้)
const SB_TIMEOUT_MS = Number(process.env.SB_TIMEOUT_MS) || 4500;
async function sb(path, options = {}) {
  const method = String(options.method || "GET").toUpperCase();
  const attempts = method === "GET" ? 2 : 1;
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), SB_TIMEOUT_MS);
    const outer = options.signal; const onAbort = () => ctrl.abort();
    if (outer) { if (outer.aborted) ctrl.abort(); else outer.addEventListener("abort", onAbort, { once: true }); }
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
        ...options,
        signal: ctrl.signal,
        headers: {
          apikey: SERVICE_KEY,
          Authorization: `Bearer ${SERVICE_KEY}`,
          "Content-Type": "application/json",
          ...(options.headers || {}),
        },
      });
      const ct = res.headers.get("content-type") || "";
      let body = null;
      if (ct.includes("application/json")) { try { body = await res.json(); } catch { body = null; } }
      if (res.status >= 500 && i < attempts - 1) { lastErr = new Error(`HTTP ${res.status}`); continue; }
      return { ok: res.ok, status: res.status, body };
    } catch (e) {
      lastErr = e;
      if (outer && outer.aborted) break; // ผู้เรียกยกเลิกเอง (เช่นล็อกอิน LINE หมดเวลาของมันเอง) ไม่ลองซ้ำ
    } finally { clearTimeout(timer); if (outer) outer.removeEventListener("abort", onAbort); }
  }
  const kind = lastErr && lastErr.name === "AbortError" ? "TIMEOUT" : "UNREACHABLE";
  console.error("SB_FAIL", JSON.stringify({ kind, method, table: String(path).split("?")[0], message: lastErr && lastErr.message }));
  const err = new Error(`SUPABASE_${kind}: ${method} ${String(path).split("?")[0]}`); err.code = `SUPABASE_${kind}`; throw err;
}

// ─── ราคา (ต้องตรงกับฝั่ง frontend เป๊ะ — เซิร์ฟเวอร์เป็นคนตัดสินราคาสุดท้ายเสมอ) ──
const RATE_TABLE = {
  promo:  { offpeak: { 30: 300, 60: 450 }, peak: { 30: 325, 60: 490 } },
  normal: { offpeak: { 30: 350, 60: 490 }, peak: { 30: 375, 60: 590 } },
};
const PROMO_START = new Date(2026, 8, 1, 0, 0, 0);
const PROMO_END = new Date(2026, 8, 30, 23, 59, 59);

// ─── ราคาแพ็คเกจสมาชิก (ตายตัว เซิร์ฟเวอร์เป็นคนตัดสินเสมอ ไม่เชื่อราคาจาก client) ──
const PACKAGE_PRICES = {
  offpeak: { 2: { price: 950, days: 7 }, 5: { price: 2350, days: 60 }, 10: { price: 4600, days: 90 } },
  peak:    { 2: { price: 1150, days: 7 }, 5: { price: 2750, days: 60 }, 10: { price: 5000, days: 90 } },
};

// ─── โปร Christmas & New Year MEGA SALE: ราคาชั่วโมงเล่น (ตัดสินจาก "วันที่เล่น") ทุกเวลา ทุกวัน ────────────
// ต้องตรงกับ XMAS_PROMO ใน nova-tennis.jsx — ใช้กับ 30/60/90/120 นาที (90 = 300 + 390) เซิร์ฟเวอร์เป็นคนตัดสินเสมอ
// ไม่ซ้อนกับโค้ดส่วนลด / โปรชวนเพื่อน (ผู้ชวนเพื่อนจ่ายราคาปกติ) / ผู้ที่ถูกเพื่อนชวนมาจ่ายราคาปกติ
const XMAS_PROMO = { startDate: "2026-12-25", endDate: "2027-01-15", prices: { 30: 300, 60: 390, 90: 690, 120: 780 } };
const xmasPrice = (bookingDate, durationMinutes) =>
  (typeof bookingDate === "string" && bookingDate >= XMAS_PROMO.startDate && bookingDate <= XMAS_PROMO.endDate)
    ? (XMAS_PROMO.prices[Number(durationMinutes)] ?? null) : null;

// ─── โปรพิเศษ 11.11 (แพ็คเกจระยะสั้น) — เซิร์ฟเวอร์เป็นคนตัดสินราคา/จำนวนครั้ง/วันใช้งานเสมอ ไม่เชื่อค่าจาก client ───
// ขายตั้งแต่ startsAt (10 พ.ย. 00:00) ถึง endsAt (17 พ.ย. สิ้นนาที 23:59) เวลาไทย / ไม่จำกัดจำนวนแพ็คเกจต่อคน / ไม่มีกำหนดเริ่มใช้ — อายุแพ็คเกจเริ่มนับจากวันเล่นครั้งแรกที่จองด้วยแพ็คเกจ (กติกาเดียวกับแพ็คเกจปกติ)
// "ALL" = ใช้ได้ทุกเวลา (tier peak) / "DAY" = จันทร์–ศุกร์ ก่อน 16:00 (tier offpeak) — ต้องตรงกับ PROMO_1111 ใน admin-actions.js และ nova-tennis.jsx (มีเทสต์เทียบไฟล์ไว้)
const PROMO_1111 = {
  startsAt: "2026-11-10T00:00:00+07:00",
  endsAt: "2026-11-17T23:59:59.999+07:00",
  items: {
    "ALL-3":  { name: "Starter",           tier: "peak",    credits: 3,  price: 1590, days: 30 },
    "ALL-6":  { name: "Plus",              tier: "peak",    credits: 6,  price: 2990, days: 60 },
    "ALL-11": { name: "11.11 Special",     tier: "peak",    credits: 11, price: 4999, days: 111 },
    "DAY-3":  { name: "Day Starter",       tier: "offpeak", credits: 3,  price: 1290, days: 30 },
    "DAY-6":  { name: "Day Plus",          tier: "offpeak", credits: 6,  price: 2490, days: 60 },
    "DAY-11": { name: "Day 11.11 Special", tier: "offpeak", credits: 11, price: 4399, days: 111 },
    // Christmas & New Year Special Package: 15 ชม. ทุกเวลา อายุ 90 วันนับจากวันแรกที่ใช้ — ขายเฉพาะ 25 ธ.ค. 69 – 15 ม.ค. 70 (มีช่วงขายของตัวเอง)
    "XMAS-15": { name: "Christmas 15 ชม.", label: "Christmas & New Year", tier: "peak", credits: 15, price: 5625, days: 90, startsAt: "2026-12-25T00:00:00+07:00", endsAt: "2027-01-15T23:59:59.999+07:00" },
  },
};
const PROMO_TAG = "1111:";
const promoOpen = (item) => Date.now() >= Date.parse(item?.startsAt || PROMO_1111.startsAt) && Date.now() <= Date.parse(item?.endsAt || PROMO_1111.endsAt);
const promoNotStarted = (item) => Date.now() < Date.parse(item?.startsAt || PROMO_1111.startsAt);
const promoName = (item) => `${item?.label ? "" : "โปร 11.11 "}${item?.label || item?.name}${item?.label ? ` ${item.name}` : ""}`;

// ─── ตรวจค่าที่ผู้ใช้ส่งมา (กันคำขอที่ปั้นขึ้นเอง: ระยะเวลาแปลกๆ ราคา ฿0, เวลานอกเวลาทำการ, วันที่ย้อนหลัง/ไกลเกิน, ค่าที่แทรกเข้า URL ของฐานข้อมูล) ──
const BOOKING_MAX_DAYS_AHEAD = 62; // หน้าเว็บให้จองล่วงหน้าได้ ~1 เดือน เผื่อไว้ 2 เดือน
const bkkToday = () => new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
const isIsoDate = (d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d + "T00:00:00Z")) && new Date(d + "T00:00:00Z").toISOString().slice(0, 10) === d;
const isCourtId = (c) => /^[12]$/.test(String(c));
// คืนข้อความรหัสข้อผิดพลาด หรือ null ถ้าใช้ได้ — เวลาเปิดทำการ 06:00–23:00 ช่องละ 30 นาที ระยะเวลา 30/60/90/120 นาที
function slotInputError({ bookingDate, hour, startMinute, durationMinutes }) {
  if (!isIsoDate(bookingDate)) return "bad_date";
  const today = bkkToday();
  const last = new Date(Date.parse(today + "T00:00:00Z") + BOOKING_MAX_DAYS_AHEAD * 86400000).toISOString().slice(0, 10);
  if (bookingDate < today || bookingDate > last) return "date_out_of_range";
  const h = Number(hour), m = startMinute == null ? 0 : Number(startMinute), d = Number(durationMinutes);
  if (!Number.isInteger(h) || !(m === 0 || m === 30) || ![30, 60, 90, 120].includes(d)) return "bad_time";
  const start = h * 60 + m;
  if (start < 6 * 60 || start + d > 23 * 60) return "outside_hours";
  return null;
}

function getDurationPrice(startHour, dateObj, durationMinutes) {
  const inPromo = dateObj >= PROMO_START && dateObj <= PROMO_END;
  const day = dateObj.getDay();
  const isWeekend = day === 0 || day === 6;
  const isPeak = isWeekend || startHour >= 16;
  const tier = inPromo ? RATE_TABLE.promo : RATE_TABLE.normal;
  const rate = isPeak ? tier.peak : tier.offpeak;
  const numHours = Math.floor(durationMinutes / 60);
  const rem = durationMinutes % 60;
  return numHours * rate[60] + (rem === 30 ? rate[30] : 0);
}

// โปรโมชั่นจองครั้งแรก (ต่อชั่วโมง) — จันทร์-ศุกร์ ฿450 / เสาร์-อาทิตย์ ฿490 ไม่ว่าช่วง Off Peak/Peak
// โปรจองครั้งแรก: ถาวร ไม่มีวันสิ้นสุด — ต้องแก้ราคาให้ตรงกับ FIRST_TIME_PROMO ใน nova-tennis.jsx ด้วยถ้าเปลี่ยน
// การจอง/ซื้อแพ็คเกจต้องมาจากบัญชี LINE ที่ผูกเบอร์แล้วเท่านั้น — เซิร์ฟเวอร์ใช้ "เบอร์ที่ผูกไว้" เสมอ ไม่เชื่อเบอร์ที่ส่งมาจากหน้าเว็บ
// ผลคือลูกค้าเปลี่ยนเบอร์เองไม่ได้ (ล็อกจริงที่เซิร์ฟเวอร์ ไม่ใช่แค่ซ่อนช่องในหน้าจอ)
// ชื่อที่ใช้ในการจอง = ชื่อ LINE (ตัดไม่เกิน 16 ตัวอักษรตามกติกาเดิม โดยไม่ตัดกลาง emoji)
const NAME_MAX = 20; // ข้อกำหนดชื่อ LINE: ไม่เกิน 20 ตัวอักษร
// นับเป็น "ตัวอักษรที่ตามองเห็น" (ไม่ใช่จำนวนรหัสตัวอักษร) — ชื่อไทยที่มีสระ/วรรณยุกต์ หรือ emoji จึงไม่ถูกตัดผิดตำแหน่ง/ผิดจำนวน
const graphemes = (s) => {
  const str = String(s ?? "");
  try { return Array.from(new Intl.Segmenter("th", { granularity: "grapheme" }).segment(str), (x) => x.segment); }
  catch { return Array.from(str); }
};
const toBookingName = (s) => graphemes(String(s || "").trim()).slice(0, NAME_MAX).join("").trim();
// ชื่อจาก LINE อาจมีอักขระ < > & ซึ่งทำให้ข้อความ Telegram (โหมด HTML) ส่งไม่ผ่าน — escape ก่อนใส่ในข้อความ
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ─── โค้ดส่วนลด: วันหมดอายุ / ล็อกการใช้ / คืนโค้ด ───
const todayBangkok = () => new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
// หมดอายุ = วันที่ปัจจุบัน (เวลาไทย) เลยวันที่ในคอลัมน์ expires_at ไปแล้ว — ใช้ได้ถึงสิ้นวันที่ระบุ / ไม่ใส่ = ไม่หมดอายุ
// ─── อายุแพ็คเกจ: เริ่มนับจาก "วันเล่นครั้งแรก" ที่จองด้วยแพ็คเกจนั้น (ไม่ใช่วันที่ซื้อ/ยืนยัน) ──────────────────────
// ซื้อ/ยืนยัน = ยังไม่เริ่มนับ (expiry_date ว่าง) → จองด้วยแพ็คเกจครั้งแรก วันเล่นของการจองนั้นเป็นวันที่ 1 → ใช้เล่นได้ตามจำนวนวันของแพ็คเกจ
// เช่น แพ็ค 7 วัน จองเล่นครั้งแรก 2 พ.ย. ใช้เล่นได้ 2–8 พ.ย. (ถ้าต้องการนับ "7 วันนับจากวันถัดไป" เปลี่ยน COUNT_FIRST_PLAY_DAY เป็น false)
// แพ็คเกจเก่าที่เริ่มนับไปแล้ว (มี expiry_date แต่ไม่มี first_use_date) ใช้วันหมดอายุเดิม ไม่ถูกแก้ ฟังก์ชันชุดนี้ต้องเหมือนกันใน booking-actions.js และ admin-actions.js
const COUNT_FIRST_PLAY_DAY = true;
const addDaysIso = (iso, n) => { const [y, m, d] = iso.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const packageWindowEnd = (firstPlayDate, days) => addDaysIso(firstPlayDate, Math.max(1, Number(days) || 1) - (COUNT_FIRST_PLAY_DAY ? 1 : 0));
// ตรวจวันเล่นกับอายุแพ็คเกจ (ไม่แก้ข้อมูล): คืน { error, ... } หรือ { unstarted: true/false }
function checkPackageWindow(pkg, bookingDate) {
  const exp = pkg.expiry_date ? String(pkg.expiry_date).slice(0, 10) : null;
  if (!exp) return { unstarted: true };
  if (exp < todayBangkok()) return { error: "package_expired", expiry_date: exp };
  const start = pkg.first_use_date ? String(pkg.first_use_date).slice(0, 10) : null;
  if (start && bookingDate < start) return { error: "package_date_before_start", start_date: start, expiry_date: exp };
  if (bookingDate > exp) return { error: "package_date_out_of_range", expiry_date: exp };
  return { unstarted: false };
}
// เริ่มนับอายุแพ็คเกจ (ถ้ายังไม่เริ่ม) แบบ atomic — ถ้ามีคนเริ่มนับตัดหน้าพร้อมกัน จะอ่านช่วงใหม่แล้วตรวจวันเล่นของเรากับช่วงนั้น
async function startPackageIfNeeded(pkg, bookingDate) {
  if (pkg.expiry_date) return { ok: true, started: false };
  const end = packageWindowEnd(bookingDate, pkg.expiry_days);
  const upd = await sb(`packages?id=eq.${pkg.id}&expiry_date=is.null`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ first_use_date: bookingDate, expiry_date: end }) });
  if (!upd.ok) return /first_use_date/.test(JSON.stringify(upd.body || "")) ? { error: "package_columns_missing" } : { error: "package_busy" }; // ยังไม่ได้รัน add-package-first-use-date.sql
  if (Array.isArray(upd.body) && upd.body.length > 0) return { ok: true, started: true, expiry_date: end };
  const { body } = await sb(`packages?id=eq.${pkg.id}&select=*`);
  const fresh = Array.isArray(body) ? body[0] : null;
  if (!fresh) return { error: "package_not_active" };
  const chk = checkPackageWindow(fresh, bookingDate);
  if (chk.error) return chk;
  return chk.unstarted ? { error: "package_busy" } : { ok: true, started: false };
}
// ถ้าแพ็คเกจนี้ไม่เหลือการจองที่ใช้งานอยู่เลย (ยกเลิกหมด/บันทึกไม่สำเร็จ) → ถอยกลับเป็น "ยังไม่เริ่มนับ" ไม่ให้เสียวันฟรี (ไม่แตะแพ็คเกจเก่าที่ไม่มี first_use_date)
async function releasePackageStartIfUnused(packageId) {
  const { body } = await sb(`bookings?package_id=eq.${packageId}&status=neq.cancelled&select=id&limit=1`);
  if (Array.isArray(body) && body.length === 0) await sb(`packages?id=eq.${packageId}&first_use_date=not.is.null`, { method: "PATCH", body: JSON.stringify({ first_use_date: null, expiry_date: null }) });
}

const isDiscountExpired = (d) => !!d.expires_at && String(d.expires_at).slice(0, 10) < todayBangkok();
// โค้ดแบบ "กำหนดราคาสุดท้าย" (fixed_price): ใส่โค้ดแล้วจ่ายเท่าที่ตั้งไว้ ไม่ว่าราคาปกติเท่าไร (ลดไปเหลือเท่านั้น)
// ไม่เคยทำให้ราคาแพงขึ้น — ถ้าราคาปกติของรายการ ≤ ราคาของโค้ด โค้ดไม่ลดอะไร (ปฏิเสธ reason=no_effect โดยไม่ตัดสิทธิ์การใช้โค้ด)
const isFixedPriceCode = (d) => !!d && d.fixed_price !== null && d.fixed_price !== undefined && Number.isFinite(Number(d.fixed_price));
const discountAmountFor = (d, basePrice) => isFixedPriceCode(d) ? Math.max(0, basePrice - Number(d.fixed_price)) : Math.min(basePrice, d.discount_amount > 0 ? d.discount_amount : Math.round(basePrice * d.discount_percent / 100)); // ส่วนลดไม่เกินราคา (โค้ดมูลค่ามากกว่าราคา = ฟรี บันทึกส่วนลดเท่าราคาจริง)

// ล็อกการใช้โค้ด "ก่อน" สร้างการจอง ด้วยการอัปเดตแบบมีเงื่อนไข (used_count ต้องยังเท่าค่าที่เพิ่งอ่าน)
// ถ้ามีคนใช้ตัดหน้าไปพร้อมกัน เงื่อนไขจะไม่ตรง → อ่านใหม่แล้วตรวจอีกรอบ จึงไม่มีทางที่โค้ดใช้ได้ครั้งเดียวถูกใช้ซ้ำสองครั้ง
async function claimDiscount(discountId, basePrice) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { body } = await sb(`discount_codes?id=eq.${encodeURIComponent(discountId)}&select=*`);
    const d = (body || [])[0];
    if (!d || !d.active) return { error: "invalid" };
    if (isDiscountExpired(d)) return { error: "expired" };
    if (d.used_count >= d.max_uses) return { error: "used" };
    if (isFixedPriceCode(d) && basePrice <= Number(d.fixed_price)) return { error: "no_effect", fixed_price: Number(d.fixed_price) }; // ไม่ลดอะไรให้ → ไม่ตัดสิทธิ์โค้ด
    const { ok, body: upd } = await sb(`discount_codes?id=eq.${d.id}&used_count=eq.${d.used_count}`, {
      method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ used_count: d.used_count + 1 }),
    });
    if (ok && upd && upd.length > 0) {
      const amount = discountAmountFor(d, basePrice);
      return { row: upd[0], amount };
    }
  }
  return { error: "used" };
}
// ดูผลของโค้ดกับราคานี้ "โดยยังไม่ตัดสิทธิ์" (ใช้เทียบกับโปรจองครั้งแรกว่าอันไหนถูกกว่า) — เงื่อนไขเดียวกับ claimDiscount
async function peekDiscount(discountId, basePrice) {
  const { body } = await sb(`discount_codes?id=eq.${encodeURIComponent(discountId)}&select=*`);
  const d = (body || [])[0];
  if (!d || !d.active) return { error: "invalid" };
  if (isDiscountExpired(d)) return { error: "expired" };
  if (d.used_count >= d.max_uses) return { error: "used" };
  if (isFixedPriceCode(d) && basePrice <= Number(d.fixed_price)) return { error: "no_effect", fixed_price: Number(d.fixed_price) };
  return { row: d, amount: discountAmountFor(d, basePrice) };
}
// คืนสิทธิ์การใช้โค้ด 1 ครั้ง (ใช้ตอนสร้างการจองไม่สำเร็จ หรือยกเลิกรายการที่ยังไม่ได้ชำระ/ยังไม่ได้ยืนยัน)
async function releaseDiscountById(id) {
  const { body } = await sb(`discount_codes?id=eq.${encodeURIComponent(id)}&select=id,used_count`);
  const d = (body || [])[0];
  if (d && d.used_count > 0) await sb(`discount_codes?id=eq.${d.id}`, { method: "PATCH", body: JSON.stringify({ used_count: d.used_count - 1 }) });
}
async function releaseDiscountByCode(code) {
  if (!code) return;
  const { body } = await sb(`discount_codes?code=eq.${encodeURIComponent(code)}&select=id`);
  if ((body || [])[0]) await releaseDiscountById(body[0].id);
}

// สิทธิ์แพ็คเกจที่ถูกจองค้างไว้ (การจองสถานะ "รอการยืนยัน" ที่ยังไม่ถูกหัก) — 60 นาที = 1 ครั้ง, 120 นาที = 2 ครั้ง
async function getReservedCredits(packageId) {
  const { body } = await sb(`bookings?package_id=eq.${packageId}&status=eq.reviewing&select=duration_minutes`);
  return (Array.isArray(body) ? body : []).reduce((s, b) => s + Math.max(1, Math.round((b.duration_minutes || 60) / 60)), 0);
}

// ล็อกอิน LINE อยู่หรือไม่ (ผูกเบอร์แล้วหรือยังก็ได้) — ใช้กับคำสั่งที่ต้องรู้ว่า "เป็นลูกค้าที่ล็อกอิน" แต่ยังไม่ต้องเป็นเจ้าของรายการ
async function getSessionUser(sessionToken) {
  const userId = verifyLineSession(sessionToken);
  if (!userId) return { error: "line_required" };
  const { body } = await sb(`line_users?line_user_id=eq.${encodeURIComponent(userId)}&select=phone`);
  const row = Array.isArray(body) ? body[0] : null;
  if (!row) return { error: "line_required" };
  return { userId, phone: row.phone || null };
}

// ลิงก์สลิปต้องเป็นไฟล์ที่อัปโหลดเข้า bucket ของเราเองและตั้งชื่อตามรายการนี้เท่านั้น (กันแนบลิงก์ภายนอก/ใช้สลิปของรายการอื่น)
// รูปแบบที่หน้าเว็บสร้าง: <SUPABASE_URL>/storage/v1/object/public/slips/slips/<key>_<timestamp>.<นามสกุลรูปภาพ>
function isOwnSlipUrl(url, key) {
  const prefix = `${SUPABASE_URL}/storage/v1/object/public/slips/slips/${key}_`;
  const u = String(url || "");
  return u.startsWith(prefix) && /^\d{10,16}\.(jpe?g|png|webp|heic|heif|gif)$/i.test(u.slice(prefix.length));
}

// แจ้งเตือน Telegram จากเซิร์ฟเวอร์เอง โดยดึงข้อมูลจากฐานข้อมูล (เดิมหน้าเว็บเป็นคนส่งข้อมูลมาให้ ซึ่งใครก็ยิงข้อความปลอมเข้า Telegram แอดมินได้)
// บันทึกสลิปไม่สำเร็จ → หาสาเหตุจริงจากข้อมูลปัจจุบัน (ไม่ตอบแค่ "ไม่สำเร็จ") + บันทึก log "SLIP_FAIL" ให้ค้นหาใน Vercel Logs ได้
// reason: not_found (ไม่ใช่รายการของบัญชีนี้/ไม่มีรายการ) / booking_cancelled (ถูกยกเลิกแล้ว) / already_confirmed (ยืนยันแล้ว — ถือว่าได้รับสลิปแล้ว) / update_failed (อื่นๆ)
async function slipFailReason(kind, table, id, phone) {
  let reason = "update_failed", cur = null;
  try {
    const { body } = await sb(`${table}?id=eq.${encodeURIComponent(id)}&select=*`);
    cur = (body || [])[0] || null;
    reason = !cur || String(cur.customer_id) !== String(phone) ? "not_found" : cur.status === "cancelled" ? "booking_cancelled" : (cur.status === "confirmed" || cur.status === "active") ? "already_confirmed" : "update_failed";
  } catch { /* ใช้ update_failed */ }
  console.error("SLIP_FAIL", JSON.stringify({ kind, id: String(id), reason, status: cur ? cur.status : null }));
  return { reason, cur };
}
async function notifySlipBooking(row) {
  try {
    let all = [row];
    if (row.group_id) {
      const { body } = await sb(`bookings?group_id=eq.${encodeURIComponent(row.group_id)}&select=*&order=court_id.asc`);
      if (Array.isArray(body) && body.length) all = body;
    }
    const startMin = (row.hour || 0) * 60 + (row.start_minute || 0);
    const dur = row.duration_minutes || 60;
    const sentAt = new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().substr(11, 5);
    let refLine = "";
    try { const { body: rr } = await sb(`referrals?booking_id=eq.${row.id}&select=invited_phone,status`); if (rr && rr[0] && rr[0].status === "pending") refLine = `👫 ชวนเพื่อน: ${rr[0].invited_phone} (ได้แพ็คเกจฟรี 1 ชม. ทั้งคู่ หลังเพื่อนจองครั้งแรกสำเร็จ ตั้งแต่ 60 นาทีขึ้นไป)\n`; } catch { /* no-op */ }
    await notifyTelegram(
      `🔔 <b>มีลูกค้าส่งสลิปใหม่</b>\n\n` +
      `🎾 สนาม: ${all.map((r) => `Court ${r.court_id}`).join(" + ")}\n` +
      `📅 วันที่: ${row.booking_date}\n` +
      `🕐 เวลา: ${minutesToLabel(startMin)}–${minutesToLabel(startMin + dur)}\n` +
      `💰 ยอด: ฿${all.reduce((s, r) => s + (r.price || 0), 0).toLocaleString()}\n` +
      `👤 ชื่อ: ${esc(row.customer_name || "-")}\n` +
      `📞 เบอร์: ${row.customer_id}\n` + refLine +
      `🕓 ส่งสลิปเมื่อเวลา: ${sentAt} น. (ไทย)\n\n` +
      `สถานะ: รอการตรวจสอบ\nกรุณาเข้าไปตรวจสอบและยืนยันที่หน้า Admin Dashboard`
    );
  } catch (e) { console.error("notifySlipBooking failed:", e); }
}
async function notifySlipPackage(row) {
  try {
    const sentAt = new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().substr(11, 5);
    await notifyTelegram(
      `🔔 <b>มีลูกค้าส่งสลิปซื้อแพ็คเกจ</b>\n\n` +
      `🎟 ${row.promo_code && PROMO_1111.items[String(row.promo_code).slice(PROMO_TAG.length)] ? `${promoName(PROMO_1111.items[String(row.promo_code).slice(PROMO_TAG.length)])} (${row.tier === "peak" ? "ทุกเวลา" : "จ.–ศ. ก่อน 16:00"})` : `แพ็คเกจ ${row.tier === "peak" ? "Peak" : "Off Peak"}`} × ${row.total_credits} ครั้ง\n` +
      `💰 ยอด: ฿${(row.price || 0).toLocaleString()}\n` +
      `👤 ชื่อ: ${esc(row.customer_name || "-")}\n` +
      `📞 เบอร์: ${row.customer_id}\n` +
      `🕓 ส่งสลิปเมื่อเวลา: ${sentAt} น. (ไทย)\n\n` +
      `สถานะ: รอการตรวจสอบ\nกรุณาเข้าไปตรวจสอบและยืนยันที่แท็บ "🎟 แพ็คเกจ" ใน Admin Dashboard`
    );
  } catch (e) { console.error("notifySlipPackage failed:", e); }
}

// บันทึกการจองผ่านฟังก์ชัน SQL ที่ "ล็อกต่อสนาม/วัน → เช็คว่าง → บันทึก" ในธุรกรรมเดียว กัน 2 คนกดจองช่วงเดียวกันพร้อมกันแล้วผ่านทั้งคู่
// ถ้ายังไม่ได้รัน SQL (ไม่มีฟังก์ชัน) หรือฟังก์ชันผิดพลาดแบบอื่น → ถอยกลับไปใช้วิธีเดิม (เช็คไว้แล้วก่อนหน้า แล้วบันทึกตรงๆ) การจองจึงไม่หยุดทำงาน
async function insertBookingsAtomic(rows) {
  const r = await sb(`rpc/create_bookings_if_free`, { method: "POST", body: JSON.stringify({ rows }) });
  if (r.ok && Array.isArray(r.body) && r.body.length === rows.length) return { rows: r.body };
  const msg = String(r.body?.message || "");
  if (msg.includes("slot_taken")) return { error: "slot_taken", court: Number(msg.split(":")[1]) || null };
  if (r.body?.code !== "PGRST202") console.error("create_bookings_if_free failed — fallback to plain insert:", r.body);
  const ins = await sb(`bookings`, { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(rows) });
  if (!ins.ok || !Array.isArray(ins.body) || ins.body.length !== rows.length) return { error: "insert_failed" };
  return { rows: ins.body };
}

// ─── เรียนกับโค้ช (สนาม+โค้ช) ─────────────────────────────────────────────────────────
// ซื้อคอร์สแล้วแอดมินนัดวัน-เวลากับลูกค้าทาง LINE OA เอง ไม่มีการเลือกวัน/เวลา/โค้ชในระบบ — ราคาที่นี่เป็นตัวตัดสินเสมอ หน้าเว็บดึงไปแสดง
// ราคาตามป้ายของร้านเป็น "ต่อคน" (Duo = 2 คน : 1 โค้ช) ระบบคิดยอดรวมเป็น ต่อคน × จำนวนคน — ถ้าร้านต้องการขาย Duo ต่อคน ให้เปลี่ยน people ของ duo เป็น 1
const COACH_PRICES = {
  adult: { private: { people: 1, 1: 1190, 5: 5750, 10: 11000 }, duo: { people: 2, 1: 750, 5: 3500, 10: 6500 } },
  kid:   { private: { people: 1, 1: 1190, 5: 5750, 10: 11000 }, duo: { people: 2, 1: 699, 5: 3295, 10: 6290 } },
};
const COACH_SESSIONS = [1, 5, 10];
function coachQuote(audience, type, sessions) {
  const row = COACH_PRICES[audience]?.[type];
  const n = Number(sessions);
  if (!row || !COACH_SESSIONS.includes(n)) return null;
  const perPerson = row[n];
  return { audience, type, sessions: n, people: row.people, perPerson, perSessionPerPerson: Math.round(perPerson / n), total: perPerson * row.people };
}
const coachLabel = (o) => `${o.type === "duo" ? "Private Duo (2 คน : 1 โค้ช)" : "Private (1 คน : 1 โค้ช)"} • ${o.audience === "kid" ? "เด็ก" : "ผู้ใหญ่"} • ${Number(o.sessions) === 1 ? "ครั้งเดียว" : `แพ็ค ${o.sessions} ครั้ง`}`;
const publicCoachOrder = (r) => ({ id: r.id, customer_name: r.customer_name, customer_id: r.customer_id, audience: r.audience, type: r.type, sessions: r.sessions, people: r.people, price: r.price, learner_note: r.learner_note, status: r.status, sessions_used: r.sessions_used || 0, line_pushed: !!r.line_pushed, created_time: r.created_time });

// สวิตช์ส่งข้อความอัตโนมัติจาก OA ไปหาลูกค้า — ปิดไว้เป็นค่าตั้งต้น (ตอนนี้ใช้แบบ "ให้ลูกค้ากดปุ่มทักไลน์ OA เอง")
// เปิดโดยตั้ง Environment Variable  COACH_LINE_PUSH=on  ที่ Vercel (ต้องมี LINE_CHANNEL_ACCESS_TOKEN ด้วย) แล้ว Redeploy — ไม่ต้องแก้โค้ด
const coachPushOn = () => process.env.COACH_LINE_PUSH === "on";

// ส่งข้อความจาก LINE OA ไปหาลูกค้า (ต้องเป็นเพื่อน OA และยังไม่ได้บล็อก; นับโควตาข้อความของแผน OA) — ล้มเหลวแล้วไม่ทำให้การสั่งซื้อพัง คืน false ให้หน้าเว็บโชว์ปุ่มทักไลน์แทน
async function pushLine(to, text) {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!token || !to) return false;
  try {
    const r = await fetch("https://api.line.me/v2/bot/message/push", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ to, messages: [{ type: "text", text }] }),
    });
    if (!r.ok) { console.error("LINE push failed:", r.status, await r.text().catch(() => "")); return false; }
    return true;
  } catch (e) { console.error("LINE push error:", e?.message); return false; }
}
const coachCreatedText = (o) =>
  `👤 NOVA Tennis — รับคำขอเรียนกับโค้ชแล้วค่ะ\n\n` +
  `คอร์ส: ${coachLabel(o)}\n` +
  `ยอดชำระ: ฿${Number(o.price).toLocaleString()}${o.people > 1 ? ` (฿${(o.price / o.people).toLocaleString()} × ${o.people} คน)` : ""}\n` +
  `รหัสคำสั่งซื้อ: C-${o.id}\n\n` +
  `👉 ชำระเงินและส่งสลิปในหน้าเว็บให้เรียบร้อย แล้วแอดมินจะนัดวัน-เวลาเรียนกับโค้ชในแชทนี้ค่ะ\n` +
  `ตอบกลับแชทนี้ได้เลย เช่น วัน-เวลาที่สะดวกเรียนค่ะ 🙏`;

async function getLinkedCustomer(sessionToken) {
  const userId = verifyLineSession(sessionToken);
  if (!userId) return { error: "line_required" };
  const { body } = await sb(`line_users?line_user_id=eq.${encodeURIComponent(userId)}&select=*`);
  const row = (body || [])[0];
  if (!row) return { error: "line_required" };
  if (!row.phone) return { error: "phone_not_linked" };
  // ชื่อในการจองมาจาก LINE เสมอ (ไม่เชื่อชื่อที่ส่งมาจากหน้าเว็บ) — ชื่อ LINE ล่าสุดที่บันทึกตอนล็อกอิน
  return { userId, phone: row.phone, name: toBookingName(row.display_name) || toBookingName(row.customer_name) || "ลูกค้า LINE" };
}

const FIRST_TIME_PROMO = { weekday: 450, weekend: 490 }; // ถาวร: ไม่มีวันสิ้นสุด
function getFirstTimePrice(bookingDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(bookingDate || "")) return null;
  const day = new Date(bookingDate + "T00:00:00").getDay();
  return (day === 0 || day === 6) ? FIRST_TIME_PROMO.weekend : FIRST_TIME_PROMO.weekday;
}

// "เคยจองแล้ว" นับเฉพาะ: ยืนยันแล้ว / ส่งสลิปแล้ว (รอตรวจ) / รอชำระที่ยังไม่เกิน 5 นาที (กันเปิดจองซ้อนหลายรายการพร้อมกันแล้วได้โปรทุกรายการ)
// รายการที่กดจองแล้วทิ้งไว้จนหมดเวลา หรือถูกยกเลิก ไม่นับ — ลูกค้าจะไม่เสียสิทธิ์โปรไปโดยไม่เคยได้ใช้จริง
async function isFirstTimeCustomer(customerId) {
  const freshCutoff = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const { ok, body } = await sb(
    `bookings?customer_id=eq.${customerId}&or=(status.in.(confirmed,reviewing),and(status.eq.pending,created_time.gte.${freshCutoff}))&select=id&limit=1`
  );
  if (!ok) { console.error("isFirstTimeCustomer query failed"); return false; } // เช็คไม่ได้ → ไม่ให้โปร (ปลอดภัยฝั่งร้านไว้ก่อน)
  return !(body && body.length > 0);
}

// ─── โปร "ชวนเพื่อนมาตี" ──────────────────────────────────────────────────────────
// A จอง (จ่ายจริง ตั้งแต่ 60 นาที) แล้วใส่เบอร์เพื่อน B → แพ็คเกจฟรี 1 ชั่วโมง (60 นาที) ของ A และ B (คนละ 1 แพ็คเกจ ไม่มีวันหมดอายุ ใช้ได้ทุกวัน ทุกเวลา) จะเกิดขึ้นเมื่อครบ 2 ข้อ:
//   (1) แอดมินยืนยันการจองของ A  และ  (2) B "จองครั้งแรกสำเร็จ" = มีการจองที่จ่ายเงินจริงของเบอร์ B ที่แอดมินยืนยันแล้ว (กันการสุ่ม/ใส่เบอร์ปลอมรับของฟรี)
//   สถานะ referrals: pending (รอแอดมินยืนยันการจองของ A) → awaiting (รอ B จองครั้งแรก) → rewarded (ให้ทั้งคู่แล้ว)
// ไฟล์นี้: ตรวจสิทธิ์เบอร์เพื่อน + "จองเบอร์เพื่อนไว้" ตอนสร้างการจอง / การให้สิทธิ์จริงอยู่ที่ admin-actions.js (onBookingConfirmedReferral)
// กติกา (ปรับได้ที่ REFERRAL): เพื่อนต้องเป็นเบอร์ใหม่ (ยังไม่เคยจอง/ไม่มีแพ็คเกจ) ถูกชวนได้ครั้งเดียว และไม่ใช่เบอร์ตัวเอง
const REFERRAL = { minDurationMinutes: 60, holdMinutes: 30 };
// รายการชวนของ "เบอร์เพื่อน" ที่ยังนับอยู่ = rewarded หรือ pending ที่การจองของผู้ชวนยังมีชีวิต
// pending ที่การจองถูกยกเลิก/ค้างรอชำระเกิน holdMinutes = ทิ้งแล้ว → ปล่อยเบอร์เพื่อนคืน (ตั้งเป็น cancelled) ไม่ให้เบอร์เพื่อนถูกล็อกค้างตลอดไป
async function activeReferralsFor(invitedPhone, ownerInviter = null) { // ownerInviter = เบอร์คนที่กำลังจะชวน: ถ้าแถวค้างเป็น "ความพยายามก่อนหน้าของเขาเอง" ที่การจองยังรอชำระ (pending) → ปล่อยให้ชวนเบอร์เดิมใหม่ได้ทันที
  const { ok, body } = await sb(`referrals?invited_phone=eq.${invitedPhone}&status=in.(pending,awaiting,rewarded)&select=*`);
  if (!ok || !Array.isArray(body)) return null; // ยังไม่มีตาราง (ยังไม่ได้รัน SQL)
  const live = [];
  for (const r of body) {
    if (r.status === "rewarded" || r.status === "awaiting") { live.push(r); continue; } // awaiting = การจองของ A ยืนยันแล้ว รอเพื่อนมาจองครั้งแรก — ยังล็อกเบอร์เพื่อนไว้
    let stale;
    if (r.booking_id == null) stale = Date.now() - new Date(r.created_time).getTime() > 2 * 60 * 1000; // การจองยังสร้างไม่เสร็จ (เพิ่งจองเบอร์ไว้) ไม่เกิน 2 นาที
    else {
      const { body: bk } = await sb(`bookings?id=eq.${r.booking_id}&select=status,created_time`);
      const b = (bk || [])[0];
      stale = !b || b.status === "cancelled" || (b.status === "pending" && (Date.now() - new Date(b.created_time).getTime() > REFERRAL.holdMinutes * 60 * 1000 || (ownerInviter && r.inviter_phone === ownerInviter)));
    }
    if (stale) await sb(`referrals?id=eq.${r.id}&status=eq.pending`, { method: "PATCH", body: JSON.stringify({ status: "cancelled" }) });
    else live.push(r);
  }
  return live;
}
// reason: bad_format / self / too_short / friend_not_eligible (เพื่อนไม่ใช่เบอร์ใหม่ หรือถูกชวนไปแล้ว — ตอบรวมกัน ไม่บอกว่าเป็นเพราะอะไร กันคนไล่เดาว่าเบอร์ไหนเป็นลูกค้า) / not_ready (ยังไม่ได้รัน SQL)
async function validateReferral(inviterPhone, friendPhone, durationMinutes) {
  if (!/^[0-9]{10}$/.test(friendPhone || "")) return { ok: false, reason: "bad_format" };
  if (friendPhone === inviterPhone) return { ok: false, reason: "self" };
  if (durationMinutes != null && durationMinutes < REFERRAL.minDurationMinutes) return { ok: false, reason: "too_short" };
  const live = await activeReferralsFor(friendPhone, inviterPhone);
  if (live === null) return { ok: false, reason: "not_ready" };
  if (live.length) return { ok: false, reason: "friend_not_eligible" };
  if (!(await isFirstTimeCustomer(friendPhone))) return { ok: false, reason: "friend_not_eligible" };
  const { body: pk } = await sb(`packages?customer_id=eq.${friendPhone}&status=neq.cancelled&select=id&limit=1`);
  if (pk && pk.length) return { ok: false, reason: "friend_not_eligible" };
  return { ok: true };
}
// เบอร์ที่ "ถูกเพื่อนชวนมาตี" (มีรายการชวนที่ยังมีผล: pending/awaiting/rewarded) → ไม่เข้าโปรจองครั้งแรก ฿450/฿490 — การจองครั้งแรกของคนที่ถูกชวนต้องเป็นราคาปกติ
// (รายการที่ค้างรอชำระนาน/ถูกยกเลิกถือว่าทิ้งแล้ว → เบอร์นั้นกลับมามีสิทธิ์โปรจองครั้งแรกได้ตามปกติ) ถ้ายังไม่มีตารางชวนเพื่อน = ไม่ถือว่าถูกชวน
async function isInvitedFriend(phone) {
  try { const live = await activeReferralsFor(phone); return !!(live && live.length); } catch { return false; }
}
async function cancelReferralForBooking(bookingId) { // การจองถูกยกเลิกก่อนยืนยัน → ปล่อยเบอร์เพื่อนคืน
  try { await sb(`referrals?booking_id=eq.${bookingId}&status=eq.pending`, { method: "PATCH", body: JSON.stringify({ status: "cancelled" }) }); } catch { /* no-op */ }
}

async function getActiveIntervals(bookingDate, courtId) {
  const { body } = await sb(
    `bookings?booking_date=eq.${bookingDate}&court_id=eq.${courtId}&status=neq.cancelled&select=hour,start_minute,duration_minutes,status,created_time`
  );
  const now = Date.now();
  return (body || [])
    .filter((b) => {
      if (b.status === "pending") {
        const created = new Date(b.created_time).getTime();
        return now - created < 5 * 60 * 1000; // รอชำระเกิน 5 นาที ไม่นับว่าบล็อกอีกต่อไป
      }
      return true;
    })
    .map((b) => {
      const s = (b.hour || 0) * 60 + (b.start_minute || 0);
      const dur = b.duration_minutes || 60;
      return [s, s + dur];
    });
}

// ─── LINE Login: ทนต่อกดซ้ำ/รีเฟรช/ช้า ───────────────────────────────────────────────
// ปัญหาเดิม: code ของ LINE ใช้ได้ "ครั้งเดียว" แต่ขั้นตอนทั้งหมด (LINE ×3 + ฐานข้อมูล ×3–6) ทำต่อกันโดยไม่มีเวลาจำกัด ถ้าช้า/ลูกค้ารีเฟรช → แลก code ซ้ำ → ล้มเหลว
// ตอนนี้: (1) code เดิมที่เข้ามาซ้ำ/กำลังประมวลผลอยู่ → คืนผลเดิม ไม่ไปแลกกับ LINE ซ้ำ (2) ทุกการเรียกมีเวลาจำกัด (3) โปรไฟล์+เช็คเพื่อนทำพร้อมกัน (4) ขั้นตอนเสริมพังก็ไม่ให้ล็อกอินล้ม
// (5) ล้มเหลวทุกครั้งมีรหัสบอกขั้นตอน + log ชัดเจน (ค้นใน Vercel → Logs ด้วยคำว่า LINE_LOGIN_FAIL)
const LINE_LOGIN_TIMEOUT_MS = Number(process.env.LINE_LOGIN_TIMEOUT_MS) || 8000;
const LINE_CODE_TTL_MS = 2 * 60 * 1000;
const lineLoginCache = new Map(); // sha256(code) → { at, inflight?, stage1?, final? } (อยู่ในหน่วยความจำของ instance เดียวกัน — ช่วยกรณีกดซ้ำ/รีเฟรชซึ่งมักเข้า instance เดิม)
const isAbortErr = (e) => e && (e.name === "AbortError" || e.code === 20);
async function withTimeout(fn, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fn(ctrl.signal); } finally { clearTimeout(t); }
}
const lineFail = (step, status, error, extra = {}, log = {}) => {
  console.error("LINE_LOGIN_FAIL", JSON.stringify({ step, error, ...log }));
  return { fail: { status, body: { error, step, ...extra } } };
};
const lineJson = async (r) => ({ ok: r.ok, status: r.status, body: await r.json().catch(() => ({})) });

async function lineStage1(code) { // ขั้นตอนที่คุยกับ LINE: แลก code → โปรไฟล์ → (เสริม) สถานะเพื่อน
  let tok;
  try {
    tok = await withTimeout(async (signal) => lineJson(await fetch("https://api.line.me/oauth2/v2.1/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, signal,
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: LINE_REDIRECT_URI, client_id: LINE_LOGIN_CHANNEL_ID, client_secret: LINE_LOGIN_CHANNEL_SECRET }).toString(),
    })), LINE_LOGIN_TIMEOUT_MS);
  } catch (e) { return lineFail("token", isAbortErr(e) ? 504 : 502, isAbortErr(e) ? "line_timeout" : "line_unreachable", {}, { message: e?.message }); }
  if (tok.status >= 500) return lineFail("token", 502, "line_unreachable", {}, { http: tok.status, line_error: tok.body?.error }); // LINE ขัดข้องชั่วคราว → หน้าเว็บลองซ้ำให้เอง
  if (!tok.ok || !tok.body.access_token) {
    return lineFail("token", 400, "line_token_failed", { line_error: tok.body?.error || null }, { http: tok.status, line_error: tok.body?.error, line_error_description: tok.body?.error_description });
  }
  const auth = { Authorization: `Bearer ${tok.body.access_token}` };
  const [profR, frR] = await Promise.allSettled([
    withTimeout(async (signal) => lineJson(await fetch("https://api.line.me/v2/profile", { headers: auth, signal })), LINE_LOGIN_TIMEOUT_MS),
    withTimeout(async (signal) => lineJson(await fetch("https://api.line.me/friendship/v1/status", { headers: auth, signal })), Math.min(3000, LINE_LOGIN_TIMEOUT_MS)),
  ]);
  if (profR.status === "rejected") return lineFail("profile", isAbortErr(profR.reason) ? 504 : 502, isAbortErr(profR.reason) ? "line_timeout" : "line_unreachable", {}, { message: profR.reason?.message });
  if (profR.value.status >= 500) return lineFail("profile", 502, "line_unreachable", {}, { http: profR.value.status });
  if (!profR.value.ok || !profR.value.body.userId) return lineFail("profile", 400, "line_profile_failed", {}, { http: profR.value.status });
  let isFriend = null; // true = เป็นเพื่อนแล้ว / false = ยังไม่เป็น / null = เช็คไม่ได้ → หน้าเว็บจะไม่บล็อกลูกค้า
  if (frR.status === "fulfilled" && frR.value.ok && typeof frR.value.body.friendFlag === "boolean") isFriend = frR.value.body.friendFlag;
  else console.error("LINE_FRIENDSHIP_CHECK_SKIPPED", frR.status === "rejected" ? (isAbortErr(frR.reason) ? "timeout" : frR.reason?.message) : frR.value.status);
  return { prof: profR.value.body, isFriend };
}

async function lineStage2(prof, isFriend) { // ขั้นตอนฐานข้อมูล: บันทึกผู้ใช้ → อ่านเบอร์/ชื่อที่ผูกไว้ → (เสริม) ซิงก์ชื่อ
  const dbT = (path, options) => withTimeout((signal) => sb(path, { ...options, signal }), LINE_LOGIN_TIMEOUT_MS);
  const upsertBody = { line_user_id: prof.userId, display_name: prof.displayName || null, last_login: new Date().toISOString() };
  if (isFriend !== null) upsertBody.is_friend = isFriend;
  const upsert = () => dbT(`line_users`, { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify(upsertBody) });
  let up;
  try {
    up = await upsert();
    if (!up.ok && "is_friend" in upsertBody) { // คอลัมน์ is_friend ยังไม่ถูกสร้าง (ยังไม่ได้รัน SQL) — บันทึกส่วนอื่นให้ก่อน ล็อกอินจะได้ไม่พัง
      console.error("line_users upsert with is_friend failed — run add-line-friend-column.sql");
      delete upsertBody.is_friend; up = await upsert();
    }
  } catch (e) { return lineFail("db_upsert", isAbortErr(e) ? 504 : 500, "db_failed", {}, { message: e?.message }); }
  if (!up.ok) return lineFail("db_upsert", 500, "db_failed", {}, { http: up.status });
  let row = {};
  try {
    const { body: rows } = await dbT(`line_users?line_user_id=eq.${encodeURIComponent(prof.userId)}&select=*`);
    row = (rows || [])[0] || {};
  } catch (e) { console.error("LINE_LOGIN_FAIL", JSON.stringify({ step: "db_select", message: e?.message, note: "ไม่ล้มทั้งล็อกอิน (ลูกค้าจะเห็นเหมือนยังไม่ผูกเบอร์)" })); }
  if (row.phone && prof.displayName) { // ซิงก์ชื่อตามชื่อ LINE ล่าสุด — งานเสริม ทำพร้อมกัน พังก็ไม่ให้ล็อกอินล้ม
    const lineName = toBookingName(prof.displayName);
    if (lineName && lineName !== row.customer_name) {
      const patch = (t, col, val) => dbT(`${t}?${col}=eq.${encodeURIComponent(val)}`, { method: "PATCH", body: JSON.stringify({ customer_name: lineName }) });
      const r = await Promise.allSettled([patch("line_users", "line_user_id", prof.userId), patch("customers", "customer_id", row.phone), patch("packages", "customer_id", row.phone)]);
      if (r.some((x) => x.status === "rejected")) console.error("LINE_NAME_SYNC_SKIPPED", r.map((x) => x.status).join(","));
      row.customer_name = lineName;
    }
  }
  return { ok: { session: signLineSession(prof.userId), profile: { displayName: prof.displayName || "", pictureUrl: prof.pictureUrl || "", name: row.customer_name || "", phone: row.phone || "", isFriend: isFriend ?? (typeof row.is_friend === "boolean" ? row.is_friend : null) } } };
}

async function runLineLogin(code) {
  const key = crypto.createHash("sha256").update(code).digest("hex");
  const now = Date.now();
  for (const [k, v] of lineLoginCache) if (now - v.at > LINE_CODE_TTL_MS * 2) lineLoginCache.delete(k); // เก็บกวาด
  const ent = lineLoginCache.get(key);
  if (ent && now - ent.at <= LINE_CODE_TTL_MS) {
    if (ent.final) return ent.final;                 // เคยสำเร็จแล้ว → คืนผลเดิม (กดซ้ำ/รีเฟรช)
    if (ent.inflight) return ent.inflight;           // กำลังประมวลผลอยู่ → รอผลเดียวกัน
  }
  const stage1Cached = ent && now - ent.at <= LINE_CODE_TTL_MS ? ent.stage1 : null;   // ส่วนที่คุยกับ LINE สำเร็จไปแล้ว (แต่ฐานข้อมูลพลาด) → ลองฐานข้อมูลใหม่ได้โดยไม่ต้องแลก code ซ้ำ
  const entry = { at: now, stage1: stage1Cached };
  entry.inflight = (async () => {
    const s1 = entry.stage1 || await lineStage1(code);
    if (s1.fail) return s1.fail;
    entry.stage1 = s1;
    const s2 = await lineStage2(s1.prof, s1.isFriend);
    if (s2.fail) return s2.fail;
    return { status: 200, body: s2.ok };
  })();
  lineLoginCache.set(key, entry);
  let result;
  try { result = await entry.inflight; }
  catch (e) { console.error("LINE_LOGIN_FAIL", JSON.stringify({ step: "unexpected", message: e?.message })); result = { status: 500, body: { error: "internal error", step: "unexpected" } }; }
  entry.inflight = null;
  if (result.status === 200) entry.final = result; else if (!entry.stage1) lineLoginCache.delete(key);   // ล้มก่อนถึง LINE → ไม่จำผลล้มเหลว (ลองใหม่ได้เต็มที่)
  return result;
}

export default async function handler(req, res) {
  // เปิด https://<เว็บของคุณ>/api/booking-actions?ping=1 ในเบราว์เซอร์ เพื่อดูว่าฟังก์ชันรันที่ภูมิภาคไหน และเรียกฐานข้อมูลช้าแค่ไหน (วินิจฉัยอาการระบบช้า/ค้าง) — ไม่คืนข้อมูลลับใดๆ
  if (req.method === "GET" && req.query && req.query.ping !== undefined) {
    const timeIt = async () => { const t0 = Date.now(); try { const r = await sb(`bookings?select=id&limit=1`); return { ms: Date.now() - t0, ok: r.ok }; } catch { return { ms: Date.now() - t0, ok: false }; } };
    const first = await timeIt(); const second = await timeIt();
    let host = ""; try { host = new URL(SUPABASE_URL).hostname; } catch { /* no-op */ }
    res.status(200).json({ ok: first.ok && second.ok, vercelRegion: process.env.VERCEL_REGION || null, supabaseHost: host, dbMsFirst: first.ms, dbMsWarm: second.ms, hint: "dbMsWarm ควรต่ำกว่าประมาณ 150 ms ถ้าสูงกว่า 300 ms มาก แสดงว่า Vercel Function Region อยู่ไกลจากฐานข้อมูล Supabase (ควรตั้งให้ภูมิภาคเดียวกัน เช่น Singapore sin1)" });
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }
  if (!SUPABASE_URL || !SERVICE_KEY) {
    res.status(500).json({ error: "Server not configured" });
    return;
  }

  const { action, ...p } = req.body || {};

  try {
    switch (action) {
      case "coachCatalog": {
        // ราคาคอร์สเรียนกับโค้ชทั้งหมด (ข้อมูลสาธารณะ ไม่มีข้อมูลลูกค้า) — หน้าเว็บดึงจากที่นี่ จึงแก้ราคาที่เดียว
        const items = [];
        for (const audience of ["adult", "kid"]) for (const type of ["duo", "private"]) for (const s of COACH_SESSIONS) items.push(coachQuote(audience, type, s));
        res.status(200).json({ items });
        return;
      }

      case "createCoachOrder": {
        const who = await getLinkedCustomer(p.session);
        if (who.error) { res.status(403).json({ error: who.error }); return; }
        const q = coachQuote(p.audience, p.type, p.sessions);
        if (!q) { res.status(400).json({ error: "invalid_product" }); return; }
        const note = Array.from(String(p.learnerNote || "").trim()).slice(0, 120).join("");

        // กันซ้ำ/กันยิงรัว: คำสั่งซื้อเดิมที่ยังรอชำระของคอร์สเดียวกัน (ภายใน 1 ชม.) ใช้ใบเดิมต่อ ไม่สร้างใหม่/ไม่ส่งข้อความซ้ำ — และไม่เกิน 6 ใบต่อชั่วโมง
        const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        const { body: recent } = await sb(`coach_orders?customer_id=eq.${who.phone}&created_time=gte.${since}&select=*`);
        const recentRows = Array.isArray(recent) ? recent : [];
        const same = recentRows.find((r) => r.status === "pending" && r.audience === q.audience && r.type === q.type && Number(r.sessions) === q.sessions);
        if (same) { res.status(200).json({ order: publicCoachOrder(same), linePushed: !!same.line_pushed, reused: true }); return; }
        if (recentRows.length >= 6) { res.status(429).json({ error: "too_many_orders" }); return; }

        const ins = await sb(`coach_orders`, {
          method: "POST", headers: { Prefer: "return=representation" },
          body: JSON.stringify({
            customer_id: who.phone, customer_name: who.name, line_user_id: who.userId,
            audience: q.audience, type: q.type, sessions: q.sessions, people: q.people, price: q.total,
            learner_note: note || null, status: "pending",
          }),
        });
        const order = Array.isArray(ins.body) ? ins.body[0] : null;
        if (!ins.ok || !order) { console.error("createCoachOrder insert failed:", ins.body); res.status(500).json({ error: "insert_failed" }); return; }

        // ส่งข้อความเข้า LINE OA ของลูกค้าทันที (ให้เกิดห้องแชทใน OA และแอดมินรู้ว่าลูกค้าคือใคร ทักกลับได้ แม้ลูกค้ายังไม่จ่ายเงิน)
        const pushed = coachPushOn() ? await pushLine(who.userId, coachCreatedText(order)) : false;
        if (pushed) await sb(`coach_orders?id=eq.${order.id}`, { method: "PATCH", body: JSON.stringify({ line_pushed: true }) });
        await notifyTelegram(
          `👤 <b>มีคำขอเรียนกับโค้ชใหม่ (ยังไม่ชำระ)</b>\n\n` +
          `👤 ${esc(who.name)} (LINE)\n📞 ${who.phone}\n` +
          `📚 ${esc(coachLabel(order))}\n💰 ฿${Number(order.price).toLocaleString()}\n` +
          (note ? `📝 ผู้เรียน: ${esc(note)}\n` : "") +
          (coachPushOn()
            ? `💬 ส่งข้อความเข้า LINE OA ของลูกค้า: ${pushed ? "สำเร็จ ✅" : "ไม่สำเร็จ ❌ (ลูกค้าอาจบล็อก OA / โควตาหมด / ยังไม่ได้ตั้งค่า token) — กรุณาติดต่อลูกค้าเอง"}`
            : `💬 รอลูกค้ากดปุ่ม "ทักไลน์ OA" เอง — ข้อความจะมีรหัส C-${order.id} (ถ้ายังไม่ทักมา ติดต่อที่เบอร์ ${who.phone})`)
        );
        res.status(200).json({ order: publicCoachOrder({ ...order, line_pushed: pushed }), linePushed: pushed, pushEnabled: coachPushOn() });
        return;
      }

      case "updateCoachSlip": {
        const { orderId, slipUrl } = p;
        if (!orderId || !slipUrl) { res.status(400).json({ error: "missing params" }); return; }
        const who = await getLinkedCustomer(p.session);
        if (who.error) { res.status(403).json({ error: who.error }); return; }
        if (!isOwnSlipUrl(slipUrl, `coach_${orderId}`)) { res.status(400).json({ error: "invalid_slip_url" }); return; }
        const { body: prevRows } = await sb(`coach_orders?id=eq.${encodeURIComponent(orderId)}&customer_id=eq.${who.phone}&select=slip_url,status`);
        const sameSlipAgain = !!(prevRows && prevRows[0]) && prevRows[0].status === "reviewing" && prevRows[0].slip_url === slipUrl; // ส่งซ้ำด้วยสลิปเดิม ไม่แจ้งแอดมินซ้ำ
        const { ok, body } = await sb(`coach_orders?id=eq.${encodeURIComponent(orderId)}&customer_id=eq.${who.phone}&status=in.(pending,reviewing)`, {
          method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ slip_url: slipUrl, status: "reviewing" }),
        });
        const row = Array.isArray(body) ? body[0] : null;
        if (!ok || !row) {
          const { reason, cur: now } = await slipFailReason("coach", "coach_orders", orderId, who.phone);
          if (reason === "already_confirmed") { res.status(200).json({ order: publicCoachOrder(now) }); return; }
          res.status(409).json({ error: reason }); return;
        }
        if (sameSlipAgain) { res.status(200).json({ order: publicCoachOrder(row) }); return; }
        const sentAt = new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().substr(11, 5);
        await notifyTelegram(
          `🔔 <b>มีลูกค้าส่งสลิปคอร์สเรียนกับโค้ช</b>\n\n` +
          `📚 ${esc(coachLabel(row))}\n💰 ฿${Number(row.price).toLocaleString()}\n` +
          `👤 ${esc(row.customer_name || "-")}\n📞 ${row.customer_id}\n` +
          (row.learner_note ? `📝 ผู้เรียน: ${esc(row.learner_note)}\n` : "") +
          `🕓 ส่งสลิปเมื่อเวลา: ${sentAt} น. (ไทย)\n\nกรุณาตรวจสอบและกดยืนยันที่แท็บ "👤 โค้ช" ใน Admin Dashboard แล้วนัดวัน-เวลากับลูกค้าทาง LINE OA`
        );
        res.status(200).json({ order: publicCoachOrder(row) });
        return;
      }

      case "cancelCoachOrder": {
        // ลูกค้ายกเลิกได้เฉพาะคำสั่งซื้อที่ "ยังไม่ชำระ" ของตัวเอง
        const { orderId } = p;
        if (!orderId) { res.status(400).json({ error: "missing orderId" }); return; }
        const who = await getLinkedCustomer(p.session);
        if (who.error) { res.status(403).json({ error: who.error }); return; }
        const { ok, body } = await sb(`coach_orders?id=eq.${encodeURIComponent(orderId)}&customer_id=eq.${who.phone}&status=eq.pending`, {
          method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ status: "cancelled" }),
        });
        const row = Array.isArray(body) ? body[0] : null;
        if (ok && row) await notifyTelegram(`❌ <b>ลูกค้ายกเลิกคำสั่งซื้อคอร์สโค้ช (ยังไม่ชำระ)</b>\n\n📚 ${esc(coachLabel(row))}\n👤 ${esc(row.customer_name || "-")}\n📞 ${row.customer_id}`);
        res.status(200).json({ ok: !!(ok && row) });
        return;
      }

      case "myCoachOrders": {
        const who = await getLinkedCustomer(p.session);
        if (who.error === "phone_not_linked") { res.status(200).json({ orders: [] }); return; }
        if (who.error) { res.status(403).json({ error: who.error }); return; }
        const { body } = await sb(`coach_orders?customer_id=eq.${who.phone}&status=neq.cancelled&select=*&order=created_time.desc&limit=30`);
        res.status(200).json({ orders: (Array.isArray(body) ? body : []).map(publicCoachOrder) });
        return;
      }

      case "checkAvailability": {
        const { date, courtId } = p;
        if (!date || !courtId) { res.status(400).json({ error: "missing params" }); return; }
        if (!isIsoDate(date) || !isCourtId(courtId)) { res.status(400).json({ error: "invalid_slot" }); return; }
        const { body } = await sb(
          `bookings?booking_date=eq.${date}&court_id=eq.${courtId}&status=neq.cancelled&select=hour,start_minute,duration_minutes,status,created_time`
        );
        res.status(200).json({ bookings: body || [] });
        return;
      }

      case "getBooking": {
        const { id } = p;
        if (!id) { res.status(400).json({ error: "missing id" }); return; }
        const who = await getLinkedCustomer(p.session); // ดูได้เฉพาะการจองของตัวเอง (บัญชี LINE ที่ผูกเบอร์นั้น)
        if (who.error) { res.status(403).json({ error: who.error }); return; }
        const { body } = await sb(`bookings?id=eq.${encodeURIComponent(id)}&customer_id=eq.${who.phone}&select=*`);
        const booking = (Array.isArray(body) ? body[0] : null) || null;
        let group = null;
        if (booking?.group_id) {
          const { body: gRows } = await sb(`bookings?group_id=eq.${encodeURIComponent(booking.group_id)}&select=*&order=court_id.asc`);
          group = gRows || null;
        }
        res.status(200).json({ booking, group });
        return;
      }

      case "myBookings": {
        const { phone } = p;
        if (!/^[0-9]{10}$/.test(phone || "")) { res.status(400).json({ error: "invalid phone" }); return; }
        const me = await getSessionUser(p.session);
        if (me.error) { res.status(403).json({ error: me.error }); return; }
        if (!me.phone) { res.status(200).json({ bookings: [] }); return; } // ยังไม่ผูกเบอร์ = ยังไม่มีการจองของตัวเอง
        if (me.phone !== phone) { res.status(403).json({ error: "not_owner" }); return; } // ดูได้เฉพาะเบอร์ที่ผูกกับบัญชี LINE ของตัวเอง
        const { body } = await sb(`bookings?customer_id=eq.${phone}&select=*&order=booking_date.desc`);
        let list = body || [];
        try { // ใส่สถานะ "ชวนเพื่อน" ให้ผู้ชวนเห็นในการจองของตัวเอง
          const { ok: rok, body: refs } = await sb(`referrals?inviter_phone=eq.${phone}&select=booking_id,invited_phone,status`);
          if (rok && Array.isArray(refs) && refs.length) { const m = new Map(refs.map((x) => [String(x.booking_id), x])); list = list.map((b) => m.has(String(b.id)) ? { ...b, referral: { invited_phone: m.get(String(b.id)).invited_phone, status: m.get(String(b.id)).status } } : b); }
        } catch { /* no-op */ }
        res.status(200).json({ bookings: list });
        return;
      }

      case "checkDiscount": {
        const me = await getSessionUser(p.session);
        if (me.error) { res.status(403).json({ error: me.error }); return; }
        const { code } = p;
        if (!code) { res.status(200).json({ valid: false }); return; }
        const { body } = await sb(`discount_codes?code=eq.${encodeURIComponent(String(code).trim().toUpperCase())}&select=*`);
        const d = (body || [])[0];
        if (!d || !d.active) { res.status(200).json({ valid: false, reason: "invalid" }); return; }
        if (isDiscountExpired(d)) { res.status(200).json({ valid: false, reason: "expired", expires_at: d.expires_at }); return; }
        if (d.used_count >= d.max_uses) { res.status(200).json({ valid: false, reason: "used" }); return; }
        res.status(200).json({
          valid: true, id: d.id, code: d.code,
          discount_amount: d.discount_amount, discount_percent: d.discount_percent, expires_at: d.expires_at || null,
          fixed_price: isFixedPriceCode(d) ? Number(d.fixed_price) : null,
        });
        return;
      }

      case "createBooking": {
        const { courtId, bookingDate, hour, startMinute, durationMinutes, discountCodeId, packageId } = p;
        const referralPhone = p.referralPhone ? String(p.referralPhone).trim() : ""; // ชวนเพื่อนมาตี: เบอร์เพื่อน (ไม่บังคับ)
        const who = await getLinkedCustomer(p.session);
        if (who.error) { res.status(403).json({ error: who.error }); return; }
        const customerId = who.phone; // เบอร์ที่ผูกกับบัญชี LINE เท่านั้น
        const customerName = who.name; // ชื่อจากบัญชี LINE เท่านั้น
        if (!courtId || !customerName || !bookingDate || hour == null || !durationMinutes) {
          res.status(400).json({ error: "missing params" }); return;
        }
        if (!/^[0-9]{10}$/.test(customerId)) { res.status(400).json({ error: "invalid phone" }); return; }
        if (String(customerName).trim().length < 1) {
          res.status(400).json({ error: "invalid name" }); return;
        }
        if (!isCourtId(courtId) || slotInputError({ bookingDate, hour, startMinute, durationMinutes })) { res.status(400).json({ error: "invalid_slot" }); return; }
        if (packageId != null && !/^[0-9]{1,18}$/.test(String(packageId))) { res.status(400).json({ error: "package_not_active" }); return; }

        const startMin = hour * 60 + (startMinute || 0);
        const endMin = startMin + durationMinutes;

        // เช็คชนกับรายการที่ยัง active จริงอีกครั้งฝั่งเซิร์ฟเวอร์ (กัน race condition / กันแก้ไขจาก client)
        const activeIntervals = await getActiveIntervals(bookingDate, courtId);
        const overlap = activeIntervals.some(([s, e]) => startMin < e && endMin > s);
        if (overlap) { res.status(409).json({ error: "slot_taken" }); return; }

        const dateObj = new Date(bookingDate + "T00:00:00");
        const day = dateObj.getDay();
        const isWeekend = day === 0 || day === 6;
        const isPeak = isWeekend || hour >= 16;
        if (referralPhone && packageId) { res.status(400).json({ error: "referral_invalid", reason: "not_with_package" }); return; } // การจองด้วยแพ็คเกจไม่นับเป็นการชวนเพื่อน (กันสิทธิ์ฟรีเกิดสิทธิ์ฟรี)

        // ─── จองด้วยสิทธิ์แพ็คเกจ ──────────────────────────────────────────────────
        // ไม่ตัดสิทธิ์ทันที — สร้างเป็นสถานะ "รอการยืนยัน" ก่อน แจ้งเตือนแอดมินทันที
        // สิทธิ์จะถูกหักจริงก็ต่อเมื่อแอดมินกดยืนยัน (ป้องกันลูกค้ากดจองมั่ว/พลาด แล้วเสียสิทธิ์ฟรี)
        if (packageId) {
          // จองด้วยแพ็คเกจได้ 60 นาที (ตัด 1 ครั้ง) หรือ 120 นาที (ตัด 2 ครั้ง) เท่านั้น
          if (![60, 120].includes(durationMinutes)) { res.status(400).json({ error: "package_duration" }); return; }
          const units = durationMinutes / 60;
          const { body: pkgRows } = await sb(`packages?id=eq.${packageId}&customer_id=eq.${customerId}&select=*`);
          const pkg = (pkgRows || [])[0];
          if (!pkg || pkg.status !== "active") { res.status(400).json({ error: "package_not_active" }); return; }
          // อายุแพ็คเกจเริ่มนับจาก "วันเล่นครั้งแรก" ที่จองด้วยแพ็คเกจนี้ — วันเล่นต้องอยู่ในช่วงนั้น (ถ้ายังไม่เริ่มนับ การจองนี้คือวันแรก)
          const win = checkPackageWindow(pkg, bookingDate);
          if (win.error) { res.status(400).json(win); return; }
          // สิทธิ์ที่ใช้ได้จริง = คงเหลือ − สิทธิ์ที่จองค้างรอแอดมินยืนยันอยู่ (ยังไม่ถูกหัก) กันส่งหลายออเดอร์ซ้อนจนเล่นเกินสิทธิ์
          const reserved = await getReservedCredits(packageId);
          if (pkg.remaining_credits - reserved < units) { res.status(400).json({ error: "package_no_credits", available: Math.max(0, pkg.remaining_credits - reserved), needed: units }); return; }
          // แต่ละชั่วโมงที่จองต้องอยู่ในช่วงที่แพ็คครอบคลุม: แพ็ค Peak ใช้ได้ทุกชั่วโมง / แพ็ค Off Peak ใช้ได้เฉพาะชั่วโมงที่เป็น Off Peak (จ.–ศ. ก่อน 16:00)
          // เช่น แพ็ค Off Peak จอง 15:00–17:00 ไม่ได้ เพราะชั่วโมงหลังเป็น Peak
          const hourIsPeak = (h) => isWeekend || h >= 16;
          const allHoursOk = Array.from({ length: units }, (_, i) => hour + i).every((h) => pkg.tier === "peak" || !hourIsPeak(h));
          if (!allHoursOk) { res.status(400).json({ error: "package_wrong_tier" }); return; }

          await sb(`customers`, {
            method: "POST",
            headers: { Prefer: "resolution=ignore-duplicates" },
            body: JSON.stringify({ customer_id: customerId, customer_name: customerName }),
          });

          // เริ่มนับอายุแพ็คเกจ (ถ้าเป็นการจองครั้งแรกด้วยแพ็คเกจนี้) — ถ้าบันทึกการจองไม่สำเร็จด้านล่าง จะถอยกลับให้
          const st = await startPackageIfNeeded(pkg, bookingDate);
          if (st.error) { res.status(st.error === "package_columns_missing" ? 500 : 400).json(st); return; }

          const pins = await insertBookingsAtomic([{
            court_id: courtId, customer_id: customerId, customer_name: customerName,
            booking_date: bookingDate, hour, start_minute: startMinute || 0, duration_minutes: durationMinutes,
            price: 0, package_id: packageId, status: "reviewing", // รอแอดมินกดยืนยันก่อนถึงจะหักสิทธิ์จริง
          }]);
          if (pins.error === "slot_taken") { if (st.started) await releasePackageStartIfUnused(pkg.id); res.status(409).json({ error: "slot_taken" }); return; }
          const bookingRow = (pins.rows || [])[0];
          if (!bookingRow) { if (st.started) await releasePackageStartIfUnused(pkg.id); res.status(500).json({ error: "insert_failed" }); return; }

          const nowBangkok = new Date(Date.now() + 7 * 60 * 60 * 1000);
          const timeStr = nowBangkok.toISOString().substr(11, 5);
          const text =
            `🎟 <b>มีการจองด้วยสิทธิ์แพ็คเกจ</b>\n` +
            `รอการยืนยันจากแอดมิน (จะหักสิทธิ์ก็ต่อเมื่อกดยืนยันแล้วเท่านั้น)\n\n` +
            `👤 ${esc(customerName)}\n` +
            `📞 ${customerId}\n` +
            `🎾 Court ${courtId}\n` +
            `📅 ${bookingDate}\n` +
            `🕐 ${minutesToLabel(startMin)}–${minutesToLabel(endMin)}\n` +
            `🎫 จองครั้งนี้ใช้ ${units} ครั้ง • สิทธิ์เหลือก่อนจอง: ${pkg.remaining_credits} / ${pkg.total_credits} ครั้ง\n` +
            (st.started ? `🗓 เป็นการจองครั้งแรกของแพ็คเกจนี้ → เริ่มนับอายุวันที่ ${bookingDate} ใช้เล่นได้ถึง ${st.expiry_date}\n` : "") +
            `🕓 กดจองเมื่อเวลา ${timeStr} น. (ไทย)`;
          await notifyTelegram(text);

          res.status(200).json({ booking: bookingRow });
          return;
        }

        // ─── จองจ่ายเงินสดตามปกติ ────────────────────────────────────────────────
        const regularPrice = getDurationPrice(hour, dateObj, durationMinutes);
        let basePrice = regularPrice;

        // โปรโมชั่นจองครั้งแรก — เฉพาะจอง 60 นาที และยังไม่เคยมีการจอง (ที่ไม่ถูกยกเลิก) มาก่อนเลยในระบบ
        // เช็คที่เซิร์ฟเวอร์เสมอ ไม่เชื่อ flag จาก client — ถ้าราคาปกติถูกกว่าอยู่แล้วก็ใช้ราคาปกติ (ลูกค้าได้ราคาที่ถูกที่สุดเสมอ)
        let isFirstTimePromo = false, isXmasPromo = false;
        let promoPrice = durationMinutes === 60 ? getFirstTimePrice(bookingDate) : null;
        // โปร Christmas (ทุกคน ทุกระยะเวลา ตามวันที่เล่น): ถูกกว่าโปรครั้งแรกเสมอ จึงใช้แทนกัน / คนที่ชวนเพื่อนหรือถูกเพื่อนชวนมา = ราคาปกติ
        const xmas = xmasPrice(bookingDate, durationMinutes);
        if (xmas != null && !referralPhone && xmas < basePrice && !(await isInvitedFriend(customerId))) {
          basePrice = xmas; isXmasPromo = true; promoPrice = xmas;
        } else if (!referralPhone && promoPrice != null && basePrice > promoPrice) {
        // คนที่ "ชวนเพื่อน" ในการจองนี้ = ราคาปกติเสมอ ไม่ได้ราคาโปรลูกค้าใหม่ (ชวนเพื่อนแล้วได้แพ็คเกจฟรีแทน)
          const firstTime = await isFirstTimeCustomer(customerId);
          if (firstTime && !(await isInvitedFriend(customerId))) { basePrice = promoPrice; isFirstTimePromo = true; } // ผู้ที่ถูกเพื่อนชวนมาตีไม่ได้โปรจองครั้งแรก (จ่ายราคาปกติ)
        }
        // ลูกค้าใหม่ที่ใส่โค้ดมาด้วย: โปรจองครั้งแรกกับโค้ด "ไม่ซ้อนกัน" แต่ลูกค้าได้ราคาที่ถูกกว่าเสมอ
        //   โค้ดให้ราคาต่ำกว่าโปร → ใช้โค้ด (ตัดสิทธิ์โค้ด ไม่ใช้โปร) / โปรถูกกว่าหรือเท่ากัน → ใช้โปร และไม่ตัดสิทธิ์โค้ด
        if ((isFirstTimePromo || isXmasPromo) && discountCodeId) {
          const peek = await peekDiscount(discountCodeId, regularPrice);
          if (peek.error === "invalid" || peek.error === "expired" || peek.error === "used") { res.status(400).json({ error: "discount_invalid", reason: peek.error }); return; } // โค้ดใช้ไม่ได้จริง → บอกลูกค้า ไม่แอบเงียบ
          if (!peek.error && regularPrice - peek.amount < promoPrice) { isFirstTimePromo = false; isXmasPromo = false; basePrice = regularPrice; }
        }

        // ชวนเพื่อนมาตี: ตรวจเบอร์เพื่อน แล้ว "จองเบอร์เพื่อนไว้" ก่อน (ดัชนีเฉพาะที่ฐานข้อมูลกัน 2 คนชวนเพื่อนคนเดียวกันพร้อมกัน) — ถ้าขั้นตอนถัดไปล้มเหลวจะยกเลิกการจองเบอร์
        let referralRow = null;
        if (referralPhone) {
          const rv = await validateReferral(customerId, referralPhone, durationMinutes);
          if (!rv.ok) { res.status(400).json({ error: "referral_invalid", reason: rv.reason }); return; }
          const rins = await sb(`referrals`, { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ inviter_phone: customerId, invited_phone: referralPhone, status: "pending" }) });
          referralRow = Array.isArray(rins.body) ? rins.body[0] : null;
          if (!rins.ok || !referralRow) {
            if (rins.status === 409) { res.status(400).json({ error: "referral_invalid", reason: "friend_not_eligible" }); return; }
            console.error("referral insert failed:", rins.status, rins.body); res.status(500).json({ error: "referral_invalid", reason: "not_ready" }); return;
          }
        }
        const dropReferral = async () => { if (referralRow) { try { await sb(`referrals?id=eq.${referralRow.id}`, { method: "DELETE" }); } catch { /* no-op */ } } };

        let discountAmount = 0;
        let discountRow = null;
        if (discountCodeId && !isFirstTimePromo && !isXmasPromo) {
          const claim = await claimDiscount(discountCodeId, basePrice);
          if (claim.error) { await dropReferral(); res.status(400).json({ error: "discount_invalid", reason: claim.error, ...(claim.fixed_price != null ? { fixed_price: claim.fixed_price } : {}) }); return; } // โค้ดหมดอายุ/ถูกใช้แล้ว/ใช้ไม่ได้ — ไม่แอบคิดราคาเต็มโดยลูกค้าไม่รู้
          discountAmount = claim.amount;
          discountRow = claim.row;
        }
        const finalPrice = Math.max(0, basePrice - discountAmount);
        // โค้ดครอบคลุมทั้งยอด (เหลือ 0 บาท) = ไม่มีอะไรให้โอน/แนบสลิป → ส่งเป็น "รอแอดมินยืนยัน" ตรงๆ เหมือนการจองด้วยแพ็คเกจ
        const isFree = finalPrice === 0 && !!discountRow;
        if (referralRow && finalPrice === 0) { // การจองที่ไม่ต้องจ่ายเงิน (ฟรีด้วยโค้ด) ไม่นับเป็นการชวนเพื่อน
          await dropReferral(); if (discountRow) await releaseDiscountById(discountRow.id);
          res.status(400).json({ error: "referral_invalid", reason: "free_booking" }); return;
        }

        await sb(`customers`, {
          method: "POST",
          headers: { Prefer: "resolution=ignore-duplicates" },
          body: JSON.stringify({ customer_id: customerId, customer_name: customerName }),
        });

        const cins = await insertBookingsAtomic([{
          court_id: courtId, customer_id: customerId, customer_name: customerName,
          booking_date: bookingDate, hour, start_minute: startMinute || 0, duration_minutes: durationMinutes,
          price: finalPrice, discount_code: discountRow?.code || null, discount_amount: discountAmount,
          status: isFree ? "reviewing" : "pending",
        }]);
        const bookingRow = (cins.rows || [])[0];
        if (!bookingRow) {
          await dropReferral();
          if (discountRow) await releaseDiscountById(discountRow.id); // สร้างการจองไม่สำเร็จ (หรือมีคนจองตัดหน้าพอดี) → คืนสิทธิ์โค้ด
          if (cins.error === "slot_taken") { res.status(409).json({ error: "slot_taken" }); return; }
          res.status(500).json({ error: "insert_failed" }); return;
        }

        if (referralRow) await sb(`referrals?id=eq.${referralRow.id}`, { method: "PATCH", body: JSON.stringify({ booking_id: bookingRow.id }) }); // ผูกรายการชวนกับการจองนี้
        if (isFree) {
          await notifyTelegram(
            `🎁 <b>มีการจองด้วยโค้ดส่วนลดเต็มจำนวน</b>\n` +
            `ไม่มียอดที่ต้องโอน — รอแอดมินยืนยัน\n\n` +
            `👤 ${esc(customerName)}\n📞 ${customerId}\n🎾 Court ${courtId}\n📅 ${bookingDate}\n` +
            `🕐 ${minutesToLabel(startMin)}–${minutesToLabel(endMin)}\n🏷 โค้ด ${esc(discountRow.code)} (฿${discountAmount})`
          );
        }
        res.status(200).json({ booking: bookingRow, isFirstTimePromo, isXmasPromo, free: isFree, referral: referralRow ? { phone: referralPhone } : null });
        return;
      }

      case "createBookingMulti": {
        // จอง 2 สนามช่วงเวลาเดียวกันในครั้งเดียว — สร้าง 2 แถวพร้อมกัน (all-or-nothing) ใช้ group_id เดียวกัน โอนทีเดียว
        // ราคาปกติเท่านั้น (ไม่ร่วมกับโค้ดส่วนลด/โปรจองครั้งแรก/ชวนเพื่อน) — แต่ใช้สิทธิ์แพ็คเกจได้ (packageId): ตัด 2 เท่า (60 นาที 2 สนาม = 2 ครั้ง) เพื่อให้ยอดรวมชัดเจน ไม่สับสน
        const { courtIds, bookingDate, hour, startMinute, durationMinutes, packageId } = p;
        const who = await getLinkedCustomer(p.session);
        if (who.error) { res.status(403).json({ error: who.error }); return; }
        const customerId = who.phone;
        const customerName = who.name;
        const ids = Array.isArray(courtIds) ? [...new Set(courtIds.map(Number))].sort() : [];
        if (ids.length !== 2 || ids[0] !== 1 || ids[1] !== 2) { res.status(400).json({ error: "invalid courts" }); return; }
        if (!customerName || !bookingDate || hour == null || ![30, 60, 90, 120].includes(durationMinutes)) {
          res.status(400).json({ error: "missing params" }); return;
        }
        if (!/^[0-9]{10}$/.test(customerId)) { res.status(400).json({ error: "invalid phone" }); return; }
        if (String(customerName).trim().length < 1) { res.status(400).json({ error: "invalid name" }); return; }
        if (slotInputError({ bookingDate, hour, startMinute, durationMinutes })) { res.status(400).json({ error: "invalid_slot" }); return; }

        const startMin = hour * 60 + (startMinute || 0);
        const endMin = startMin + durationMinutes;
        for (const cid of ids) {
          const activeIntervals = await getActiveIntervals(bookingDate, cid);
          if (activeIntervals.some(([s, e]) => startMin < e && endMin > s)) { res.status(409).json({ error: "slot_taken" }); return; }
        }

        const dateObj = new Date(bookingDate + "T00:00:00");
        const groupId = crypto.randomUUID();

        // ─── จอง 2 สนามด้วยสิทธิ์แพ็คเกจ ───────────────────────────────────────────
        // เหมือนการจอง 1 สนามด้วยแพ็คเกจ: ไม่ตัดสิทธิ์ทันที สร้าง 2 แถว (กลุ่มเดียวกัน) เป็น "รอการยืนยัน" ให้แอดมินกดยืนยัน แล้วค่อยตัดสิทธิ์รวมทั้งกลุ่มครั้งเดียว
        if (packageId != null && packageId !== "") {
          if (!/^[0-9]{1,18}$/.test(String(packageId))) { res.status(400).json({ error: "package_not_active" }); return; }
          if (![60, 120].includes(durationMinutes)) { res.status(400).json({ error: "package_duration" }); return; }
          const perCourt = durationMinutes / 60;
          const units = perCourt * ids.length; // 2 สนาม: 60 นาที = 2 ครั้ง, 120 นาที = 4 ครั้ง
          const { body: pkgRows } = await sb(`packages?id=eq.${packageId}&customer_id=eq.${customerId}&select=*`);
          const pkg = (pkgRows || [])[0];
          if (!pkg || pkg.status !== "active") { res.status(400).json({ error: "package_not_active" }); return; }
          const win = checkPackageWindow(pkg, bookingDate);
          if (win.error) { res.status(400).json(win); return; }
          const reserved = await getReservedCredits(packageId);
          if (pkg.remaining_credits - reserved < units) { res.status(400).json({ error: "package_no_credits", available: Math.max(0, pkg.remaining_credits - reserved), needed: units }); return; }
          const weekendDay = dateObj.getDay() === 0 || dateObj.getDay() === 6;
          const allHoursOk = Array.from({ length: perCourt }, (_, i) => hour + i).every((h) => pkg.tier === "peak" || !(weekendDay || h >= 16));
          if (!allHoursOk) { res.status(400).json({ error: "package_wrong_tier" }); return; }

          await sb(`customers`, { method: "POST", headers: { Prefer: "resolution=ignore-duplicates" }, body: JSON.stringify({ customer_id: customerId, customer_name: customerName }) });
          const st = await startPackageIfNeeded(pkg, bookingDate); // เริ่มนับอายุแพ็คเกจถ้านี่คือการจองครั้งแรก (ถอยกลับให้ถ้าบันทึกไม่สำเร็จ)
          if (st.error) { res.status(st.error === "package_columns_missing" ? 500 : 400).json(st); return; }
          const pRows = ids.map(cid => ({
            court_id: cid, customer_id: customerId, customer_name: customerName,
            booking_date: bookingDate, hour, start_minute: startMinute || 0, duration_minutes: durationMinutes,
            price: 0, discount_amount: 0, status: "reviewing", group_id: groupId, package_id: Number(packageId),
          }));
          const pm = await insertBookingsAtomic(pRows);
          if (pm.error === "slot_taken") { if (st.started) await releasePackageStartIfUnused(pkg.id); res.status(409).json({ error: "slot_taken" }); return; }
          if (!pm.rows) { if (st.started) await releasePackageStartIfUnused(pkg.id); console.error("createBookingMulti(package) insert failed"); res.status(500).json({ error: "insert_failed" }); return; }
          const timeStr = new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().substr(11, 5);
          await notifyTelegram(
            `🎟 <b>มีการจอง 2 สนามด้วยสิทธิ์แพ็คเกจ</b>\n` +
            `รอการยืนยันจากแอดมิน (จะหักสิทธิ์ก็ต่อเมื่อกดยืนยันแล้วเท่านั้น)\n\n` +
            `👤 ${esc(customerName)}\n📞 ${customerId}\n` +
            `🎾 ${ids.map(c => `Court ${c}`).join(" + ")}\n📅 ${bookingDate}\n` +
            `🕐 ${minutesToLabel(startMin)}–${minutesToLabel(endMin)}\n` +
            `🎫 จองครั้งนี้ใช้ ${units} ครั้ง (${ids.length} สนาม × ${perCourt}) • สิทธิ์เหลือก่อนจอง: ${pkg.remaining_credits} / ${pkg.total_credits} ครั้ง\n` +
            (st.started ? `🗓 เป็นการจองครั้งแรกของแพ็คเกจนี้ → เริ่มนับอายุวันที่ ${bookingDate}\n` : "") +
            `🕓 กดจองเมื่อเวลา ${timeStr} น. (ไทย)`
          );
          res.status(200).json({ bookings: pm.rows, groupId });
          return;
        }

        let unitPrice = getDurationPrice(hour, dateObj, durationMinutes);
        const xmasUnit = xmasPrice(bookingDate, durationMinutes); // โปร Christmas ต่อสนาม (คนที่ถูกเพื่อนชวนมาจ่ายราคาปกติ)
        if (xmasUnit != null && xmasUnit < unitPrice && !(await isInvitedFriend(customerId))) unitPrice = xmasUnit;

        await sb(`customers`, {
          method: "POST",
          headers: { Prefer: "resolution=ignore-duplicates" },
          body: JSON.stringify({ customer_id: customerId, customer_name: customerName }),
        });

        const rowsToInsert = ids.map(cid => ({
          court_id: cid, customer_id: customerId, customer_name: customerName,
          booking_date: bookingDate, hour, start_minute: startMinute || 0, duration_minutes: durationMinutes,
          price: unitPrice, discount_amount: 0, status: "pending", group_id: groupId,
        }));
        const mins = await insertBookingsAtomic(rowsToInsert);
        if (mins.error === "slot_taken") { res.status(409).json({ error: "slot_taken" }); return; }
        if (!mins.rows) { console.error("createBookingMulti insert failed"); res.status(500).json({ error: "insert_failed" }); return; }
        res.status(200).json({ bookings: mins.rows, groupId });
        return;
      }

      case "updateSlip": {
        const { bookingId, slipUrl } = p;
        if (!bookingId || !slipUrl) { res.status(400).json({ error: "missing params" }); return; }
        const who = await getLinkedCustomer(p.session);
        if (who.error) { res.status(403).json({ error: who.error }); return; }
        if (!isOwnSlipUrl(slipUrl, bookingId)) { res.status(400).json({ error: "invalid_slip_url" }); return; }

        // สลิปที่ส่ง "ช้า": รายการรอชำระที่หมดเวลา 5 นาทีไปแล้ว ช่วงเวลานั้นถูกปล่อยให้คนอื่นจองได้ จึงอาจมีคนจองต่อไปแล้ว
        // → รับสลิปได้ก็ต่อเมื่อช่วงเวลายังว่างอยู่จริง ถ้าไม่ว่าง: ไม่รับเป็นการจอง (กันจองซ้อน) แต่ลูกค้าอาจโอนเงินไปแล้ว
        //   จึงเก็บสลิปไว้ที่รายการ + แจ้ง Telegram แอดมินพร้อมลิงก์สลิป ให้ติดต่อคืนเงินหรือจัดเวลาใหม่ (ไม่ปล่อยให้เงียบ)
        const { body: curRows } = await sb(`bookings?id=eq.${encodeURIComponent(bookingId)}&customer_id=eq.${who.phone}&select=*`);
        const cur = Array.isArray(curRows) ? curRows[0] : null;
        if (cur && cur.status === "pending" && Date.now() - new Date(cur.created_time).getTime() >= 5 * 60 * 1000) {
          let mineRows = [cur];
          if (cur.group_id) {
            const { body: g } = await sb(`bookings?group_id=eq.${encodeURIComponent(cur.group_id)}&select=*&order=court_id.asc`);
            if (Array.isArray(g) && g.length) mineRows = g;
          }
          let clash = false;
          for (const r of mineRows) {
            const s0 = (r.hour || 0) * 60 + (r.start_minute || 0);
            const e0 = s0 + (r.duration_minutes || 60);
            const taken = await getActiveIntervals(r.booking_date, r.court_id); // รายการของเราเองหมดเวลาแล้วจึงไม่ถูกนับรวม
            if (taken.some(([a, b]) => s0 < b && e0 > a)) { clash = true; break; }
          }
          if (clash) {
            await sb(cur.group_id ? `bookings?group_id=eq.${encodeURIComponent(cur.group_id)}&status=eq.pending` : `bookings?id=eq.${encodeURIComponent(bookingId)}&status=eq.pending`, {
              method: "PATCH", body: JSON.stringify({ status: "cancelled", slip_url: slipUrl }),
            });
            if (cur.discount_code) await releaseDiscountByCode(cur.discount_code);
            await cancelReferralForBooking(cur.id);
            const s1 = (cur.hour || 0) * 60 + (cur.start_minute || 0);
            await notifyTelegram(
              `⚠️ <b>ลูกค้าส่งสลิปช้า แต่ช่วงเวลานี้ถูกจองไปแล้ว</b>\n` +
              `ไม่ได้รับเป็นการจอง (ยกเลิกรายการแล้ว) — ลูกค้าอาจโอนเงินมาแล้ว กรุณาติดต่อเพื่อคืนเงินหรือจัดเวลาใหม่\n\n` +
              `👤 ${esc(cur.customer_name || "-")}\n📞 ${cur.customer_id}\n` +
              `🎾 ${mineRows.map((r) => `Court ${r.court_id}`).join(" + ")}\n📅 ${cur.booking_date}\n` +
              `🕐 ${minutesToLabel(s1)}–${minutesToLabel(s1 + (cur.duration_minutes || 60))}\n` +
              `💰 ฿${mineRows.reduce((t, r) => t + (r.price || 0), 0).toLocaleString()}\n` +
              `🧾 สลิป: ${esc(slipUrl)}`
            );
            res.status(409).json({ error: "slot_taken_late" });
            return;
          }
        }

        // เงื่อนไข: ต้องเป็นการจองของเบอร์ที่ผูกกับบัญชีนี้ + status=in.(pending,reviewing) (แก้ได้เฉพาะรายการที่ยังไม่ถูกยืนยัน/ยกเลิก)
        // (เผื่อกรณีลูกค้ากดส่งสลิปซ้ำ หรือกลับมาแนบสลิปใหม่หลัง resume session — ไม่ให้ค้างเหมือนก่อนหน้านี้)
        const sameSlipAgain = !!cur && cur.status === "reviewing" && cur.slip_url === slipUrl; // ส่งซ้ำด้วยสลิปเดิม (หน้าเว็บลองซ้ำเพราะเน็ตหลุดหลังบันทึกสำเร็จ) — ไม่แจ้งแอดมินซ้ำ
        const { ok, body } = await sb(`bookings?id=eq.${encodeURIComponent(bookingId)}&customer_id=eq.${who.phone}&status=in.(pending,reviewing)`, {
          method: "PATCH",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify({ slip_url: slipUrl, status: "reviewing" }),
        });
        const row = (body || [])[0] || null;
        if (!ok || !row) {
          const { reason, cur: now } = await slipFailReason("booking", "bookings", bookingId, who.phone);
          if (reason === "already_confirmed") { res.status(200).json({ booking: now }); return; } // ยืนยันไปแล้ว: ลูกค้ากดซ้ำ ถือว่าได้รับสลิปเรียบร้อย
          res.status(409).json({ error: reason });
          return;
        }
        // การจองคู่ (2 สนามพร้อมกัน) โอนทีเดียว — ใส่สลิปเดียวกันให้อีกแถวในกลุ่มด้วย
        if (row.group_id) {
          await sb(`bookings?group_id=eq.${encodeURIComponent(row.group_id)}&id=neq.${bookingId}&status=in.(pending,reviewing)`, {
            method: "PATCH",
            body: JSON.stringify({ slip_url: slipUrl, status: "reviewing" }),
          });
        }
        if (!sameSlipAgain) await notifySlipBooking(row);
        res.status(200).json({ booking: row });
        return;
      }

      case "cancelPending": {
        // ลูกค้ากดยกเลิกเองจากหน้าชำระเงิน (เช่นกดหมดเวลาแล้วไม่รอ) — ปล่อยช่วงเวลาคืนทันที + แจ้งเตือนแอดมิน
        const { bookingId } = p;
        if (!bookingId) { res.status(400).json({ error: "missing bookingId" }); return; }
        const who = await getLinkedCustomer(p.session);
        if (who.error) { res.status(403).json({ error: who.error }); return; }
        // ยกเลิกได้เฉพาะการจองของตัวเอง (เงื่อนไข customer_id) — ของคนอื่นจะไม่ตรงเงื่อนไข ไม่เกิดอะไรขึ้น
        const { ok, body } = await sb(`bookings?id=eq.${encodeURIComponent(bookingId)}&customer_id=eq.${who.phone}&status=in.(pending,reviewing)`, {
          method: "PATCH",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify({ status: "cancelled" }),
        });
        const row = (body || [])[0] || null;
        if (ok && row) {
          if (row.discount_code) await releaseDiscountByCode(row.discount_code); // ยกเลิกรายการที่ยังไม่ได้ชำระ/ยังไม่ยืนยัน → คืนสิทธิ์ใช้โค้ด
          await cancelReferralForBooking(row.id); // ปล่อยเบอร์เพื่อนที่ชวนไว้คืน
          if (row.package_id) await releasePackageStartIfUnused(row.package_id); // การจองด้วยแพ็คเกจถูกยกเลิก → ถ้าไม่เหลือการจองอื่น ถอยกลับเป็นยังไม่เริ่มนับอายุ
          let courtLabel = `Court ${row.court_id}`;
          let totalPrice = row.price || 0;
          if (row.group_id) {
            const { body: others } = await sb(`bookings?group_id=eq.${encodeURIComponent(row.group_id)}&id=neq.${bookingId}&status=in.(pending,reviewing)`, {
              method: "PATCH",
              headers: { Prefer: "return=representation" },
              body: JSON.stringify({ status: "cancelled" }),
            });
            const ids = [row, ...(others || [])].map(r => r.court_id).sort();
            courtLabel = ids.map(c => `Court ${c}`).join(" + ");
            totalPrice += (others || []).reduce((s, r) => s + (r.price || 0), 0);
          }
          const startMin = (row.hour || 0) * 60 + (row.start_minute || 0);
          const dur = row.duration_minutes || 60;
          const text =
            `❌ <b>ลูกค้ายกเลิกการจองเอง</b>\n\n` +
            `👤 ${esc(row.customer_name || "-")}\n` +
            `📞 ${row.customer_id}\n` +
            `🎾 ${courtLabel}\n` +
            `📅 ${row.booking_date}\n` +
            `🕐 ${minutesToLabel(startMin)}–${minutesToLabel(startMin+dur)}\n` +
            `💰 ฿${totalPrice.toLocaleString()}`;
          await notifyTelegram(text);
        }
        res.status(200).json({ ok: true });
        return;
      }

      case "createPackage": {
        // ซื้อแพ็คเกจใหม่ — เซิร์ฟเวอร์เป็นคนตัดสินราคา/วันหมดอายุเองเสมอ ไม่เชื่อค่าจาก client
        const who = await getLinkedCustomer(p.session);
        if (who.error) { res.status(403).json({ error: who.error }); return; }
        const customerId = who.phone;
        const customerName = who.name;
        // โปรพิเศษ 11.11: เลือกด้วยรหัสโปร (เช่น ALL-11) — ประเภท/จำนวนครั้ง/ราคา/อายุ มาจากตารางโปรของเซิร์ฟเวอร์ ไม่ใช่ค่าที่ส่งมา
        const promoItem = p.promo ? PROMO_1111.items[p.promo] : null;
        if (p.promo && !promoItem) { res.status(400).json({ error: "invalid promo" }); return; }
        if (promoItem && !promoOpen(promoItem)) { res.status(400).json({ error: promoNotStarted(promoItem) ? "promo_not_started" : "promo_ended" }); return; }
        const tier = promoItem ? promoItem.tier : p.tier;
        const credits = promoItem ? promoItem.credits : p.credits;
        if (!["offpeak", "peak"].includes(tier)) { res.status(400).json({ error: "invalid tier" }); return; }
        const def = promoItem ? { price: promoItem.price, days: promoItem.days } : PACKAGE_PRICES[tier]?.[credits];
        if (!def) { res.status(400).json({ error: "invalid credits" }); return; }
        if (!/^[0-9]{10}$/.test(customerId || "")) { res.status(400).json({ error: "invalid phone" }); return; }
        if (!customerName || String(customerName).trim().length < 1) {
          res.status(400).json({ error: "invalid name" }); return;
        }

        await sb(`customers`, {
          method: "POST",
          headers: { Prefer: "resolution=ignore-duplicates" },
          body: JSON.stringify({ customer_id: customerId, customer_name: customerName }),
        });

        const ins = await sb(`packages`, {
          method: "POST",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify({
            customer_id: customerId, customer_name: customerName, tier,
            total_credits: credits, remaining_credits: credits,
            price: def.price, expiry_days: def.days, status: "pending",
            ...(promoItem ? { promo_code: PROMO_TAG + p.promo } : {}),
          }),
        });
        const pkgRow = Array.isArray(ins.body) ? ins.body[0] : null;
        if (!pkgRow) { res.status(500).json({ error: /promo_code/.test(JSON.stringify(ins.body || "")) ? "promo_columns_missing" : "insert_failed" }); return; }
        res.status(200).json({ package: pkgRow });
        return;
      }

      case "updatePackageSlip": {
        const { packageId, slipUrl } = p;
        if (!packageId || !slipUrl) { res.status(400).json({ error: "missing params" }); return; }
        const who = await getLinkedCustomer(p.session);
        if (who.error) { res.status(403).json({ error: who.error }); return; }
        if (!isOwnSlipUrl(slipUrl, `pkg_${packageId}`)) { res.status(400).json({ error: "invalid_slip_url" }); return; }
        const { body: prevRows } = await sb(`packages?id=eq.${encodeURIComponent(packageId)}&customer_id=eq.${who.phone}&select=slip_url,status`);
        const sameSlipAgain = !!(prevRows && prevRows[0]) && prevRows[0].status === "reviewing" && prevRows[0].slip_url === slipUrl; // ส่งซ้ำด้วยสลิปเดิม ไม่แจ้งแอดมินซ้ำ
        const { ok, body } = await sb(`packages?id=eq.${encodeURIComponent(packageId)}&customer_id=eq.${who.phone}&status=in.(pending,reviewing)`, {
          method: "PATCH",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify({ slip_url: slipUrl, status: "reviewing" }),
        });
        const row = (body || [])[0] || null;
        if (!ok || !row) {
          const { reason, cur: now } = await slipFailReason("package", "packages", packageId, who.phone);
          if (reason === "already_confirmed") { res.status(200).json({ package: now }); return; }
          res.status(409).json({ error: reason }); return;
        }
        if (!sameSlipAgain) await notifySlipPackage(row);
        res.status(200).json({ package: row });
        return;
      }

      case "cancelPendingPackage": {
        const { packageId } = p;
        if (!packageId) { res.status(400).json({ error: "missing packageId" }); return; }
        const who = await getLinkedCustomer(p.session);
        if (who.error) { res.status(403).json({ error: who.error }); return; }
        const { ok, body } = await sb(`packages?id=eq.${encodeURIComponent(packageId)}&customer_id=eq.${who.phone}&status=in.(pending,reviewing)`, {
          method: "PATCH",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify({ status: "cancelled" }),
        });
        const row = (body || [])[0] || null;
        if (ok && row) {
          const text =
            `❌ <b>ลูกค้ายกเลิกการซื้อแพ็คเกจเอง</b>\n\n` +
            `👤 ${esc(row.customer_name || "-")}\n` +
            `📞 ${row.customer_id}\n` +
            `🎟 ${row.tier === "peak" ? "Peak" : "Off Peak"} × ${row.total_credits} ครั้ง\n` +
            `💰 ฿${row.price?.toLocaleString?.() || row.price}`;
          await notifyTelegram(text);
        }
        res.status(200).json({ ok: true });
        return;
      }

      case "myPackages": {
        const { phone } = p;
        if (!/^[0-9]{10}$/.test(phone || "")) { res.status(400).json({ error: "invalid phone" }); return; }
        const me = await getSessionUser(p.session);
        if (me.error) { res.status(403).json({ error: me.error }); return; }
        if (me.phone && me.phone !== phone) { res.status(403).json({ error: "not_owner" }); return; }
        const { body } = await sb(`packages?customer_id=eq.${phone}&select=*&order=created_time.desc`);
        let pkgs = await Promise.all((Array.isArray(body) ? body : []).map(async ({ admin_note, ...pk }) => (pk.status === "active" ? { ...pk, reserved_credits: await getReservedCredits(pk.id) } : pk))); // admin_note = หมายเหตุภายในของแอดมิน ไม่ส่งให้ลูกค้า
        // ยังไม่ผูกเบอร์ (กำลังกรอกเบอร์เป็นครั้งแรกเพื่อให้ระบบหาสิทธิ์แพ็คเกจให้) → ส่งเฉพาะข้อมูลสิทธิ์ที่จำเป็น ไม่ส่งชื่อ/ราคา/สลิป
        if (!me.phone) pkgs = pkgs.map(({ id, tier, status, total_credits, remaining_credits, expiry_date, expiry_days, first_use_date, promo_code, reserved_credits }) => ({ id, tier, status, total_credits, remaining_credits, expiry_date, expiry_days, first_use_date, promo_code, reserved_credits }));
        res.status(200).json({ packages: pkgs });
        return;
      }

      case "lineLogin": {
        // แลก code จาก LINE เป็นข้อมูลโปรไฟล์ — ทำที่เซิร์ฟเวอร์ทั้งหมด secret ไม่หลุดไปที่เบราว์เซอร์ (รายละเอียดความทนทานดูที่ runLineLogin ด้านบน)
        const { code } = p;
        if (!LINE_LOGIN_CHANNEL_ID || !LINE_LOGIN_CHANNEL_SECRET) { console.error("LINE_LOGIN_FAIL", JSON.stringify({ step: "config", error: "line_not_configured" })); res.status(500).json({ error: "line_not_configured" }); return; }
        if (!code || typeof code !== "string" || code.length > 512) { res.status(400).json({ error: "missing code" }); return; }
        const r = await runLineLogin(code);
        res.status(r.status).json(r.body);
        return;
      }

      case "lineLoginFailed": {
        // หน้าเว็บแจ้งว่าล็อกอิน LINE ไม่สำเร็จ (บางกรณีเซิร์ฟเวอร์ไม่เคยเห็นคำขอเลย เช่นลูกค้ากดยกเลิก/เปิดจากเบราว์เซอร์คนละตัว) — บันทึกเป็น log เพื่อไล่หาสาเหตุ ไม่เก็บข้อมูลส่วนตัว
        const reasons = ["cancelled", "line_denied", "no_code", "state", "timeout", "network", "server", "bad_response", "line_token_failed", "line_timeout", "line_unreachable", "line_profile_failed", "db_failed", "line_not_configured", "unexpected"];
        const reason = reasons.includes(p.reason) ? p.reason : "other";
        console.error("LINE_LOGIN_CLIENT_FAIL", JSON.stringify({ reason, line_error: typeof p.line_error === "string" ? p.line_error.slice(0, 40) : null, inapp: !!p.inapp, ua: typeof p.ua === "string" ? p.ua.slice(0, 140) : null }));
        res.status(200).json({ ok: true });
        return;
      }

      case "lineMe": {
        const userId = verifyLineSession(p.session);
        if (!userId) { res.status(401).json({ error: "invalid_session" }); return; }
        const { body: rows } = await sb(`line_users?line_user_id=eq.${encodeURIComponent(userId)}&select=*`);
        const row = (rows || [])[0];
        if (!row) { res.status(401).json({ error: "invalid_session" }); return; }
        res.status(200).json({ profile: { displayName: row.display_name || "", name: row.customer_name || "", phone: row.phone || "", isFriend: typeof row.is_friend === "boolean" ? row.is_friend : null } });
        return;
      }

      case "lineLinkPhone": {
        // ผูกเบอร์ + ชื่อกับบัญชี LINE นี้ "ครั้งแรกครั้งเดียว" แล้วล็อกถาวร
        //  - 1 เบอร์ผูกได้กับ 1 บัญชี LINE เท่านั้น / 1 บัญชี LINE มีได้ 1 เบอร์ (เปลี่ยนเบอร์ต้องให้แอดมินทำ)
        //  - ชื่อที่ส่งมา (ค่าตั้งต้น = ชื่อ LINE) จะแทนชื่อเดิมในข้อมูลลูกค้าของเบอร์นี้ (เช่นชื่อที่แอดมินใส่ตอนจองให้) เพื่อไม่ให้ข้อมูลซ้ำซ้อน
        //  - ถ้าเบอร์นี้มีประวัติเดิมอยู่ (เช่นแอดมินเคยจองให้) แจ้ง Telegram ให้แอดมินตรวจว่าเป็นเจ้าของเบอร์จริง
        const userId = verifyLineSession(p.session);
        if (!userId) { res.status(401).json({ error: "invalid_session" }); return; }
        const { phone } = p;
        if (!/^[0-9]{10}$/.test(phone || "")) { res.status(400).json({ error: "invalid phone" }); return; }

        const { body: meRows } = await sb(`line_users?line_user_id=eq.${encodeURIComponent(userId)}&select=*`);
        const me = (meRows || [])[0];
        // ชื่อ = ชื่อ LINE ของบัญชีนี้ (ถ้ายังไม่มีในฐานข้อมูลจริงๆ ใช้ชื่อที่หน้าเว็บส่งมาเป็นตัวสำรอง)
        const cleanName = toBookingName(me?.display_name) || toBookingName(p.name);
        if (cleanName.length < 1) { res.status(400).json({ error: "invalid name" }); return; }
        if (me?.phone) {
          // ผูกไว้แล้ว: เบอร์เดิมเท่านั้น (ส่งเบอร์เดิมซ้ำ = ไม่เป็นไร / ส่งเบอร์ใหม่ = ปฏิเสธ)
          if (me.phone === phone) { res.status(200).json({ ok: true, phone: me.phone, name: me.customer_name || cleanName, already: true }); return; }
          res.status(409).json({ error: "phone_locked", phone: me.phone }); return;
        }

        const { body: others } = await sb(`line_users?phone=eq.${phone}&line_user_id=neq.${encodeURIComponent(userId)}&select=line_user_id&limit=1`);
        if (others && others.length > 0) { res.status(409).json({ error: "phone_linked_elsewhere" }); return; }

        // ดูประวัติเดิมของเบอร์นี้ก่อนผูก (ไว้แจ้งแอดมิน)
        const { body: oldCust } = await sb(`customers?customer_id=eq.${phone}&select=customer_name`);
        const { body: oldBookings } = await sb(`bookings?customer_id=eq.${phone}&status=neq.cancelled&select=id,customer_name&limit=50`);
        const { body: oldPkgs } = await sb(`packages?customer_id=eq.${phone}&status=neq.cancelled&select=id&limit=50`);

        const link = await sb(`line_users`, {
          method: "POST",
          headers: { Prefer: "resolution=merge-duplicates" },
          body: JSON.stringify({ line_user_id: userId, phone, customer_name: cleanName }),
        });
        if (!link.ok) { res.status(500).json({ error: "link_failed" }); return; }

        // ชื่อในข้อมูลลูกค้า = ชื่อที่ลงทะเบียนกับ LINE (แทนชื่อที่แอดมินใส่ครั้งแรก)
        await sb(`customers`, {
          method: "POST",
          headers: { Prefer: "resolution=merge-duplicates" },
          body: JSON.stringify({ customer_id: phone, customer_name: cleanName }),
        });
        await sb(`packages?customer_id=eq.${phone}`, { method: "PATCH", body: JSON.stringify({ customer_name: cleanName }) });

        const hadHistory = (oldCust || []).length > 0 || (oldBookings || []).length > 0 || (oldPkgs || []).length > 0;
        if (hadHistory) {
          const oldName = (oldCust || [])[0]?.customer_name || (oldBookings || [])[0]?.customer_name || "-";
          await notifyTelegram(
            `🔗 <b>มีลูกค้าผูกเบอร์ที่มีประวัติเดิม</b>\n\n` +
            `📞 ${phone}\n` +
            `👤 ชื่อเดิมในระบบ: ${esc(oldName)} → ชื่อ LINE: ${esc(cleanName)}\n` +
            `📋 ประวัติเดิม: จอง ${(oldBookings || []).length} รายการ, แพ็คเกจ ${(oldPkgs || []).length} รายการ\n\n` +
            `กรุณาตรวจสอบว่าเป็นเจ้าของเบอร์จริง (เช่นทักถามผ่าน LINE) ถ้าไม่ใช่ ให้เปลี่ยนเบอร์ที่ผูกในหน้า Admin`
          );
        }
        res.status(200).json({ ok: true, phone, name: cleanName, hadHistory });
        return;
      }

      case "recordSource": {
        // บันทึกแหล่งที่มา (UTM จากโฆษณา) ติดกับการจอง/แพ็คเกจ — ทำแยกหลังสร้างรายการเสร็จ ถ้าล้มเหลว (เช่นยังไม่ได้รัน SQL) การจองหลักไม่กระทบ
        const { kind, id } = p;
        const who = await getLinkedCustomer(p.session);
        if (who.error) { res.status(200).json({ ok: false }); return; }
        const ALLOWED = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];
        const utm = {};
        if (p.utm && typeof p.utm === "object") {
          for (const k of ALLOWED) { const v = p.utm[k]; if (typeof v === "string" && v.trim()) utm[k] = v.trim().slice(0, 80); }
        }
        if (!id || !["booking", "package"].includes(kind) || Object.keys(utm).length === 0) { res.status(200).json({ ok: false }); return; }
        const table = kind === "package" ? "packages" : "bookings";
        // เขียนได้ครั้งเดียว (utm ต้องยังว่าง) — กันถูกเขียนทับภายหลัง
        const { ok, body } = await sb(`${table}?id=eq.${encodeURIComponent(id)}&customer_id=eq.${who.phone}&utm=is.null`, {
          method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ utm }),
        });
        if (ok && kind === "booking" && body?.[0]?.group_id) {
          await sb(`bookings?group_id=eq.${encodeURIComponent(body[0].group_id)}&utm=is.null`, { method: "PATCH", body: JSON.stringify({ utm }) });
        }
        res.status(200).json({ ok: !!ok });
        return;
      }

      case "checkReferral": {
        // ตรวจเบอร์เพื่อนก่อนกดยืนยัน (หน้ายืนยันการจองเรียกตอนกรอกครบ 10 หลัก) — ผลสุดท้ายเซิร์ฟเวอร์ตรวจซ้ำตอนสร้างการจองเสมอ
        const who = await getLinkedCustomer(p.session);
        if (who.error) { res.status(403).json({ error: who.error }); return; }
        const v = await validateReferral(who.phone, String(p.phone || "").trim(), p.durationMinutes == null ? null : Number(p.durationMinutes));
        res.status(200).json(v);
        return;
      }

      case "checkFirstTime": {
        const me = await getSessionUser(p.session); if (me.error) { res.status(403).json({ error: me.error }); return; }
        const { phone, bookingDate } = p;
        if (!/^[0-9]{10}$/.test(phone || "")) { res.status(200).json({ eligible: false }); return; }
        if (me.phone !== phone) { res.status(200).json({ eligible: false }); return; } // ถามได้เฉพาะเบอร์ของตัวเอง (กันคนอื่นลองเดาเบอร์เพื่อดูว่าใครเคยจองแล้ว)
        const promoPrice = getFirstTimePrice(bookingDate); // null = รูปแบบวันที่ไม่ถูกต้อง
        if (promoPrice == null) { res.status(200).json({ eligible: false }); return; }
        let eligible = await isFirstTimeCustomer(phone), invited = false;
        if (eligible && await isInvitedFriend(phone)) { eligible = false; invited = true; } // ถูกเพื่อนชวนมา → ไม่ใช่ "ลูกค้าใหม่จองครั้งแรก" ของโปรนี้
        res.status(200).json({ eligible, price: promoPrice, weekday: FIRST_TIME_PROMO.weekday, weekend: FIRST_TIME_PROMO.weekend, ...(invited && me.phone === phone ? { invited: true } : {}) }); // บอกว่า "ถูกชวน" เฉพาะเมื่อถามเบอร์ของตัวเอง (ไม่เปิดเผยสถานะของเบอร์คนอื่น)
        return;
      }

      default:
        res.status(400).json({ error: "unknown action" });
    }
  } catch (err) {
    console.error("booking-actions error:", err);
    res.status(500).json({ error: "internal error" });
  }
}
