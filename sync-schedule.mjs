import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as cheerio from "cheerio";
import { loginSvWithPlaywright } from "./auth-relogin.mjs";
import { isSupabaseConfigured, fetchBotState, upsertBotState } from "./supabase-sync.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SV_ORIGIN = "https://sv.iuh.edu.vn";
const SCHEDULE_ENDPOINT = `${SV_ORIGIN}/SinhVien/GetDanhSachLichTheoTuan`;
const SESSION_CACHE_DIR = path.join(__dirname, ".session-cache");
const SV_COOKIE_FILE = path.join(SESSION_CACHE_DIR, "sv-cookie.txt");
const DYNAMIC_SCHEDULE_PATH = path.join(__dirname, "dynamic-schedule.json");
const STATIC_SCHEDULE_PATH = path.join(__dirname, "schedule.json");
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

export const NEED_PLAYWRIGHT_EXIT_CODE = 42;

const PERIOD_TIMES = {
  1: ["06:30", "07:20"],
  2: ["07:20", "08:10"],
  3: ["08:10", "09:00"],
  4: ["09:00", "09:50"],
  5: ["10:00", "10:50"],
  6: ["10:50", "11:40"],
  7: ["12:30", "13:20"],
  8: ["13:20", "14:10"],
  9: ["14:10", "15:00"],
  10: ["15:10", "16:00"],
  11: ["16:00", "16:50"],
  12: ["16:50", "17:40"],
  13: ["18:00", "18:50"],
  14: ["18:50", "19:40"],
  15: ["19:40", "20:30"],
  16: ["20:30", "21:20"],
};

const SESSION_WINDOWS = {
  Sáng: ["06:30", "11:40"],
  Chiều: ["12:30", "17:40"],
  Tối: ["18:00", "21:20"],
};

function pad2(n) {
  return String(n).padStart(2, "0");
}

export function parseVnDate(ddmmyyyy) {
  const m = String(ddmmyyyy || "").match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  if (!m) return null;
  const d = Number(m[1]);
  const mo = Number(m[2]);
  const y = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  const vnDay = dt.getUTCDay() === 0 ? 8 : dt.getUTCDay() + 1;
  return { iso: `${y}-${pad2(mo)}-${pad2(d)}`, vnDay };
}

export function formatVnDate(date = new Date()) {
  const vn = new Date(date.getTime() + 7 * 60 * 60 * 1000);
  return `${pad2(vn.getUTCDate())}/${pad2(vn.getUTCMonth() + 1)}/${vn.getUTCFullYear()}`;
}

function addDaysVnDate(ddmmyyyy, days) {
  const parsed = parseVnDate(ddmmyyyy);
  if (!parsed) return "";
  const [y, mo, d] = parsed.iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d + days));
  return `${pad2(dt.getUTCDate())}/${pad2(dt.getUTCMonth() + 1)}/${dt.getUTCFullYear()}`;
}

function getWeekBoundsFromVnDate(ddmmyyyy) {
  const parsed = parseVnDate(ddmmyyyy);
  if (!parsed) return null;
  const [y, mo, d] = parsed.iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  const mondayOffset = -(parsed.vnDay - 2);
  const mon = new Date(dt.getTime() + mondayOffset * 86400000);
  const sun = new Date(mon.getTime() + 6 * 86400000);
  const fmtIso = (x) => `${x.getUTCFullYear()}-${pad2(x.getUTCMonth() + 1)}-${pad2(x.getUTCDate())}`;
  const fmtShort = (x) => `${pad2(x.getUTCDate())}/${pad2(x.getUTCMonth() + 1)}`;
  return {
    week_start: fmtIso(mon),
    week_end: fmtIso(sun),
    label: `${fmtShort(mon)} - ${fmtShort(sun)}`,
  };
}

function detectSession(firstTd) {
  const lang = (firstTd.attr("lang") || "").toLowerCase();
  const txt = firstTd.text().trim().toLowerCase();
  if (lang.includes("buoisang") || txt.includes("sáng")) return "Sáng";
  if (lang.includes("buoichieu") || txt.includes("chiều")) return "Chiều";
  if (lang.includes("buoitoi") || txt.includes("tối")) return "Tối";
  return "Sáng";
}

function classifyCard(metaLower, textLower) {
  if (metaLower.includes("tamngung") || textLower.includes("tạm ngưng")) return "suspended";
  if (
    metaLower.includes("lichthi") ||
    metaLower.includes("#e8ffe1") ||
    textLower.includes("lịch thi") ||
    textLower.includes("phòng thi")
  ) {
    return "exam";
  }
  if (textLower.includes("học bù") || textLower.includes("lịch bù")) return "makeup";
  if (
    metaLower.includes("#92d6ff") ||
    metaLower.includes("146, 214, 255") ||
    textLower.includes("trực tuyến")
  ) {
    return "online";
  }
  if (
    metaLower.includes("#71cb35") ||
    metaLower.includes("113, 203, 53") ||
    textLower.includes("thực hành")
  ) {
    return "practice";
  }
  return "theory";
}

function extractTimeRange(text, session) {
  const timeMatch = text.match(/(\d{1,2})\s*[h:]\s*(\d{2})\s*[-–]\s*(\d{1,2})\s*[h:]\s*(\d{2})/i);
  if (timeMatch) {
    const [, sh, sm, eh, em] = timeMatch.map(Number);
    if (sh <= 23 && eh <= 23 && sm <= 59 && em <= 59) {
      return { start: `${pad2(sh)}:${pad2(sm)}`, end: `${pad2(eh)}:${pad2(em)}` };
    }
  }

  const periodMatch = text.match(/Tiết\s*:?\s*(\d{1,2})\s*[-–]\s*(\d{1,2})/i);
  if (periodMatch) {
    const pStart = Number(periodMatch[1]);
    const pEnd = Number(periodMatch[2]);
    const startPair = PERIOD_TIMES[pStart];
    const endPair = PERIOD_TIMES[pEnd];
    if (startPair && endPair && pStart <= pEnd) {
      return { start: startPair[0], end: endPair[1] };
    }
  }

  const [start, end] = SESSION_WINDOWS[session] || SESSION_WINDOWS.Sáng;
  return { start, end };
}

export function parseWeeklyScheduleHtml(html) {
  const $ = cheerio.load(String(html || ""));
  const table = $("table.fl-table").first();
  if (table.length === 0) {
    return { hasTable: false, items: [], prevWeek: "", currentWeek: "", nextWeek: "" };
  }

  const prevWeek = ($("#firstDatePrevOffWeek").val() || "").toString().trim();
  const currentWeek = ($("#firstDateOffWeek").val() || "").toString().trim();
  const nextWeek = ($("#firstDateNextOffWeek").val() || "").toString().trim();

  const colDates = [];
  table.find("thead tr th").each((idx, th) => {
    if (idx === 0) return;
    const headerText = ($(th).html() || $(th).text()).replace(/<[^>]+>/g, " ");
    colDates[idx] = parseVnDate(headerText);
  });

  const items = [];
  table.find("tbody tr").each((_, row) => {
    const tds = $(row).find("td");
    if (tds.length < 2) return;
    const session = detectSession(tds.eq(0));

    for (let col = 1; col < tds.length && col <= 7; col++) {
      const colDate = colDates[col];
      if (!colDate) continue;

      const td = tds.eq(col);
      if (!td.text().trim()) continue;

      let cards = td.find(".content");
      if (cards.length === 0) {
        cards = td.children("div").filter((_, el) => Boolean($(el).text().trim()));
      }
      if (cards.length === 0) {
        cards = td;
      }

      cards.each((__, cardEl) => {
        const card = $(cardEl);
        const cardHtml = (card.html() || "").replace(/<br\s*\/?>/gi, "\n");
        const text = cheerio.load(cardHtml).text();
        const lines = text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        if (lines.length === 0) return;

        const metaAttr = [
          card.attr("class") || "",
          card.attr("style") || "",
          card.find("[class],[style]").map((i, el) => `${$(el).attr("class") || ""} ${$(el).attr("style") || ""}`).get().join(" "),
        ]
          .join(" ")
          .toLowerCase();

        const type = classifyCard(metaAttr, text.toLowerCase());
        if (type === "suspended") return;

        let subject = card.find("b, a, strong").first().text().trim() || lines[0];
        if (type === "exam" && !/lịch thi/i.test(subject)) {
          subject = `[Lịch thi] ${subject}`;
        } else if (type === "makeup" && !/học bù/i.test(subject)) {
          subject = `[Học bù] ${subject}`;
        }

        const { start, end } = extractTimeRange(text, session);
        const roomMatch = text.match(/Phòng\s*:?\s*([^\r\n]+)/i);
        const lecturerMatch = text.match(/(?:GV|Giảng viên)\s*:?\s*([^\r\n]+)/i);

        items.push({
          day: colDate.vnDay,
          subject,
          room: roomMatch ? roomMatch[1].trim() : "",
          lecturer: lecturerMatch ? lecturerMatch[1].trim() : "",
          start,
          end,
          start_date: colDate.iso,
          end_date: colDate.iso,
          type,
          session,
        });
      });
    }
  });

  return { hasTable: true, items, prevWeek, currentWeek, nextWeek };
}

function loadInitialSvCookie() {
  const fromEnv = (process.env.SV_IUH_COOKIE || "").trim();
  if (fromEnv) return fromEnv;
  if (existsSync(SV_COOKIE_FILE)) {
    return readFileSync(SV_COOKIE_FILE, "utf8").trim();
  }
  return "";
}

function saveSvCookie(cookieValue) {
  const cleaned = (cookieValue || "").trim();
  if (!cleaned) return;
  mkdirSync(SESSION_CACHE_DIR, { recursive: true });
  writeFileSync(SV_COOKIE_FILE, `${cleaned}\n`, "utf8");
}

export function buildWeekRequest(dateStr, cookie) {
  const body = new URLSearchParams({
    pNgayHienTai: dateStr,
    pLoaiLich: "0",
  });
  return {
    url: SCHEDULE_ENDPOINT,
    options: {
      method: "POST",
      headers: {
        Accept: "text/html, */*; q=0.01",
        "Accept-Language": "vi-VN,vi;q=0.9,fr-FR;q=0.8,fr;q=0.7,en-US;q=0.6,en;q=0.5",
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Origin: SV_ORIGIN,
        Referer: `${SV_ORIGIN}/lich-theo-tuan.html`,
        "X-Requested-With": "XMLHttpRequest",
        "User-Agent": BROWSER_UA,
        Cookie: cookie,
      },
      body: body.toString(),
    },
  };
}

async function fetchWeekHtml(dateStr, cookie) {
  const { url, options } = buildWeekRequest(dateStr, cookie);
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(20000) });
  if (!res.ok) {
    throw new Error(`Fetch sv.iuh.edu.vn HTTP ${res.status}`);
  }
  const html = await res.text();
  return {
    html,
    status: res.status,
    location: res.headers.get("location") || (res.redirected ? res.url : ""),
    contentType: res.headers.get("content-type") || "",
    snippet: html.replace(/\s+/g, " ").trim().slice(0, 120),
  };
}

function readBufferMinutes() {
  if (!existsSync(STATIC_SCHEDULE_PATH)) return 30;
  try {
    const parsed = JSON.parse(readFileSync(STATIC_SCHEDULE_PATH, "utf8"));
    const buf = Number(parsed?.buffer_minutes);
    return Number.isFinite(buf) && buf >= 0 ? buf : 30;
  } catch {
    return 30;
  }
}

export function isLoginPageHtml(html) {
  const lower = String(html || "").toLowerCase();
  return lower.includes('id="form-login"') || lower.includes("sinh-vien-dang-nhap");
}

export function shouldSyncSchedule({
  schedulePath = DYNAMIC_SCHEDULE_PATH,
  maxAgeHours = 20,
  force = false,
  now = new Date(),
} = {}) {
  if (force) return { shouldSync: true, reason: "forced" };
  if (!existsSync(schedulePath)) return { shouldSync: true, reason: "missing" };

  try {
    const parsed = JSON.parse(readFileSync(schedulePath, "utf8"));
    const updatedMs = Date.parse(parsed?.updated_at);
    if (!Array.isArray(parsed?.weekly_classes) || !Number.isFinite(updatedMs)) {
      return { shouldSync: true, reason: "invalid" };
    }
    if (
      parsed.weekly_classes.length === 0 &&
      (parsed.sync_status !== "ok" || Number(parsed.fetched_weeks) === 0)
    ) {
      return { shouldSync: true, reason: "invalid" };
    }
    const ageHours = (now.getTime() - updatedMs) / 3600000;
    if (ageHours < maxAgeHours) {
      return { shouldSync: false, reason: "fresh", ageHours, existing: parsed };
    }
    return { shouldSync: true, reason: "stale", ageHours };
  } catch {
    return { shouldSync: true, reason: "invalid" };
  }
}

export async function collectScheduleWeeks({
  startDate,
  weeks,
  fetchWeek,
  currentWeekIndex = 0,
}) {
  const items = [];
  const visitedWeeks = [];
  const schedulesByWeek = [];
  let cursorDate = startDate;
  let fetchedWeeks = 0;
  let currentWeekOk = false;

  for (let w = 0; w < weeks && cursorDate; w++) {
    visitedWeeks.push(cursorDate);
    const bounds = getWeekBoundsFromVnDate(cursorDate);
    const weekT0 = Date.now();
    const fetched = await fetchWeek(cursorDate);
    const weekSec = ((Date.now() - weekT0) / 1000).toFixed(1);
    const html = typeof fetched === "string" ? fetched : String(fetched?.html || "");
    if (isLoginPageHtml(html)) {
      console.log(`[sync-schedule] Tuần ${cursorDate}: phiên hết hạn (${weekSec}s).`);
      const failedDiag = {
        status: typeof fetched === "object" && fetched ? (fetched.status ?? null) : null,
        location: typeof fetched === "object" && fetched ? (fetched.location || "") : "",
        contentType: typeof fetched === "object" && fetched ? (fetched.contentType || "") : "",
        snippet:
          typeof fetched === "object" && fetched && typeof fetched.snippet === "string"
            ? fetched.snippet
            : html.replace(/\s+/g, " ").trim().slice(0, 120),
      };
      return {
        sessionExpired: true,
        failedWeek: cursorDate,
        failedDiag,
        items,
        visitedWeeks,
        schedulesByWeek,
        fetchedWeeks,
        currentWeekOk,
      };
    }

    const parsed = parseWeeklyScheduleHtml(html);
    if (!parsed.hasTable) {
      console.log(`[sync-schedule] Tuần ${cursorDate}: chưa có bảng lịch (${weekSec}s), tiếp tục tuần kế tiếp.`);
      if (bounds) {
        schedulesByWeek.push({ ...bounds, has_table: false, classes: [] });
      }
      cursorDate = addDaysVnDate(cursorDate, 7);
      continue;
    }

    fetchedWeeks += 1;
    if (w === currentWeekIndex) currentWeekOk = true;

    const sortedClasses = [...parsed.items].sort(
      (a, b) => a.day - b.day || String(a.start).localeCompare(String(b.start))
    );
    if (bounds) {
      schedulesByWeek.push({ ...bounds, has_table: true, classes: sortedClasses });
    }

    console.log(
      parsed.items.length > 0
        ? `[sync-schedule] Tuần ${cursorDate}: tìm thấy ${parsed.items.length} buổi (${weekSec}s).`
        : `[sync-schedule] Tuần ${cursorDate}: bảng lịch trống (${weekSec}s).`
    );
    items.push(...parsed.items);
    cursorDate = parsed.nextWeek || addDaysVnDate(cursorDate, 7);
  }

  return {
    sessionExpired: false,
    items,
    visitedWeeks,
    schedulesByWeek,
    fetchedWeeks,
    currentWeekOk,
  };
}

export async function syncSchedule() {
  const maxAgeHours = Math.max(1, Number(process.env.SYNC_INTERVAL_HOURS ?? 20));
  const force = process.env.FORCE_SYNC_SCHEDULE === "true";
  const skipPlaywright = process.env.SKIP_PLAYWRIGHT === "true";
  const check = shouldSyncSchedule({ maxAgeHours, force });
  if (!check.shouldSync) {
    console.log(
      `[sync-schedule] Bỏ qua đồng bộ (${check.ageHours.toFixed(1)}h < ${maxAgeHours}h): dùng dynamic-schedule.json hiện có.`
    );
    return check.existing;
  }

  let cookie = loadInitialSvCookie();
  let reloggedThisRun = false;
  if (!cookie) {
    if (skipPlaywright) {
      console.log("[sync-schedule] Thiếu cookie sv.iuh.edu.vn trên fast-path, thoát mã 42 để chạy Playwright.");
      process.exit(NEED_PLAYWRIGHT_EXIT_CODE);
    }
    console.log("[sync-schedule] Chưa có cookie sv.iuh.edu.vn, đang đăng nhập...");
    const loginT0 = Date.now();
    cookie = (await loginSvWithPlaywright()).trim();
    console.log(`[sync-schedule] Làm mới phiên sv.iuh.edu.vn hoàn tất sau ${((Date.now() - loginT0) / 1000).toFixed(1)}s.`);
    if (!cookie) {
      throw new Error("loginSvWithPlaywright không trả về cookie hợp lệ");
    }
    saveSvCookie(cookie);
    reloggedThisRun = true;
  }

  const todayVn = formatVnDate(new Date());
  const startOffsetDays = Number(process.env.SYNC_START_OFFSET_DAYS ?? -7);
  const startDate = startOffsetDays !== 0 ? addDaysVnDate(todayVn, startOffsetDays) || todayVn : todayVn;
  const currentWeekIndex = startOffsetDays === -7 ? 1 : 0;
  const weeks = Math.max(1, Number(process.env.SYNC_WEEKS ?? 4));
  let result = await collectScheduleWeeks({
    startDate,
    weeks,
    currentWeekIndex,
    fetchWeek: (d) => fetchWeekHtml(d, cookie),
  });

  if (result.sessionExpired && !reloggedThisRun) {
    if (skipPlaywright) {
      console.log("[sync-schedule] Phiên hết hạn trên fast-path, thoát mã 42 để chạy Playwright.");
      process.exit(NEED_PLAYWRIGHT_EXIT_CODE);
    }
    console.log(`[sync-schedule] Phiên hết hạn tại tuần ${result.failedWeek}, đang đăng nhập lại...`);
    const loginT0 = Date.now();
    cookie = (await loginSvWithPlaywright()).trim();
    console.log(`[sync-schedule] Làm mới phiên sv.iuh.edu.vn hoàn tất sau ${((Date.now() - loginT0) / 1000).toFixed(1)}s.`);
    if (!cookie) {
      throw new Error("loginSvWithPlaywright không trả về cookie hợp lệ");
    }
    saveSvCookie(cookie);
    result = await collectScheduleWeeks({
      startDate,
      weeks,
      currentWeekIndex,
      fetchWeek: (d) => fetchWeekHtml(d, cookie),
    });
  }

  if (result.sessionExpired) {
    const d = result.failedDiag || {};
    console.error(
      `[sync-schedule] Chẩn đoán GetDanhSachLichTheoTuan (tuần ${result.failedWeek}): status=${d.status ?? "n/a"}, location=${d.location || "none"}, content-type=${d.contentType || "none"}, body="${d.snippet || ""}"`
    );
    throw new Error(`Phiên sv.iuh.edu.vn vẫn hết hạn tại tuần ${result.failedWeek} sau khi đăng nhập lại`);
  }

  if (result.fetchedWeeks === 0) {
    throw new Error("Không tìm thấy bảng lịch (table.fl-table) ở bất kỳ tuần nào; giữ nguyên dữ liệu lịch cũ.");
  }

  const seen = new Set();
  const weekly_classes = [];
  for (const item of result.items) {
    const key = `${item.start_date}|${item.start}|${item.end}|${item.subject}`;
    if (seen.has(key)) continue;
    seen.add(key);
    weekly_classes.push(item);
  }

  const sync_status = result.currentWeekOk ? "ok" : "partial";
  if (sync_status === "partial") {
    console.warn("[sync-schedule] Cảnh báo: thiếu bảng lịch của tuần hiện tại (tuần 1), gắn sync_status='partial'.");
  }

  const payload = {
    updated_at: new Date().toISOString(),
    source: "sv.iuh.edu.vn",
    sync_status,
    fetched_weeks: result.fetchedWeeks,
    current_week_ok: result.currentWeekOk,
    buffer_minutes: readBufferMinutes(),
    weekly_classes,
    schedules_by_week: result.schedulesByWeek,
  };

  const tmpPath = `${DYNAMIC_SCHEDULE_PATH}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tmpPath, DYNAMIC_SCHEDULE_PATH);

  console.log(
    `[sync-schedule] Đã đồng bộ ${weekly_classes.length} buổi học/thi (${result.fetchedWeeks}/${weeks} tuần, status=${sync_status}) -> dynamic-schedule.json`
  );

  if (isSupabaseConfigured()) {
    try {
      const existing = await fetchBotState();
      const baseSnapshot = existing.ok && existing.snapshot && typeof existing.snapshot === "object"
        ? existing.snapshot
        : {};
      const nextSnapshot = {
        ...baseSnapshot,
        updated_at: baseSnapshot.updated_at || payload.updated_at,
        schedule_updated_at: payload.updated_at,
        schedule_source: sync_status === "ok" ? "dynamic_ok" : "dynamic_partial",
        schedule_warning: sync_status === "partial"
          ? "Lịch học động thiếu tuần hiện tại từ sv.iuh.edu.vn."
          : null,
        weekly_classes,
        schedules_by_week: result.schedulesByWeek,
        buffer_minutes: payload.buffer_minutes,
      };
      const upRes = await upsertBotState(nextSnapshot);
      if (upRes.ok) {
        console.log("[sync-schedule] Đã đồng bộ lịch 4 tuần lên Supabase bot_state.");
      } else if (!upRes.skipped) {
        console.warn("[sync-schedule] Đồng bộ Supabase bot_state thất bại:", upRes.error);
      }
    } catch (err) {
      console.warn("[sync-schedule] Lỗi ngoại lệ khi đồng bộ Supabase bot_state:", err?.message || "unknown");
    }
  }

  return payload;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  syncSchedule().catch((err) => {
    console.error("[sync-schedule]", err.message || "Lỗi không xác định");
    process.exit(1);
  });
}
