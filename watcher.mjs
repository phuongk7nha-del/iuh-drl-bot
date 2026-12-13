import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import * as cheerio from "cheerio";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TARGET_URL = "https://doantn.iuh.edu.vn/doanvien.html@211@Tra-cuu";
const EXCLUDED_KEYWORDS = ["đã đủ số lượng", "hết hạn", "đã đăng ký"];
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SESSION_CACHE_DIR = path.join(__dirname, ".session-cache");
const SESSION_COOKIE_FILE = path.join(SESSION_CACHE_DIR, "cookie.txt");

export function isQuietHoursVn(now = new Date()) {
  const vnHour = (now.getUTCHours() + 7) % 24;
  return vnHour >= 1 && vnHour < 7;
}

export function isEligibleEvent(ev) {
  return Boolean(
    ev.isAvailable && !ev.conflictInfo?.isConflict && (ev.slots === null || ev.slots.remaining > 0)
  );
}

export function hasSignificantSlotChange(prevRemaining, slots) {
  if (typeof prevRemaining !== "number" || !slots) return false;
  const curr = slots.remaining;
  if (curr === prevRemaining) return false;
  if (prevRemaining === 0 && curr > 0) return true;
  if (prevRemaining > 10 && curr <= 10) return true;
  return Math.abs(curr - prevRemaining) >= Math.max(10, Math.ceil(slots.total * 0.2));
}

// Load pure parser/schedule functions from content.js (classic MV3 script) without duplicating logic
function loadContentHelpers() {
  const sandbox = { module: { exports: {} } };
  vm.runInNewContext(readFileSync(path.join(__dirname, "content.js"), "utf8"), sandbox);
  return sandbox.module.exports;
}

export const { parseModalDetails, findScheduleConflict, findRegisterControl } = loadContentHelpers();

export function loadSchedule(envSchedule = process.env.SCHEDULE_JSON) {
  if (envSchedule && envSchedule.trim()) {
    try {
      return JSON.parse(envSchedule);
    } catch {
      throw new Error("SCHEDULE_JSON không phải JSON hợp lệ");
    }
  }
  return JSON.parse(readFileSync(path.join(__dirname, "schedule.json"), "utf8"));
}

function loadInitialCookie() {
  if (existsSync(SESSION_COOKIE_FILE)) {
    const cached = readFileSync(SESSION_COOKIE_FILE, "utf8").trim();
    if (cached) return cached;
  }
  return (process.env.IUH_COOKIE || "").trim();
}

function saveCookieToCache(cookieValue) {
  const cleaned = (cookieValue || "").trim();
  if (!cleaned) return;
  mkdirSync(SESSION_CACHE_DIR, { recursive: true });
  writeFileSync(SESSION_COOKIE_FILE, `${cleaned}\n`, "utf8");
}

export function parseSlotCounts(title, tds) {
  const inTitle = title.match(/\((\d+)\s*\/\s*(\d+)\)/);
  if (inTitle) {
    const registered = Number(inTitle[1]);
    const total = Number(inTitle[2]);
    return { registered, total, remaining: Math.max(0, total - registered) };
  }

  // Fallback: check other columns (skip TT, Học kỳ "1/2026 - 2027", and date column)
  for (let i = 0; i < tds.length; i++) {
    if (i === 0 || i === 2 || i === 4) continue;
    const m = tds.eq(i).text().trim().match(/\b(\d+)\s*\/\s*(\d+)\b/);
    if (m) {
      const registered = Number(m[1]);
      const total = Number(m[2]);
      return { registered, total, remaining: Math.max(0, total - registered) };
    }
  }
  return null;
}

export function extractAllEvents(html, schedule) {
  const $ = cheerio.load(html);
  if ($("table.tblDoanvien").length === 0) {
    return { hasTable: false, events: [] };
  }

  const events = [];
  $("table.tblDoanvien tbody tr").each((_, row) => {
    const tds = $(row).find("td");
    if (tds.length < 6) return;

    const rawStatus = tds.eq(5).text().trim();
    const statusLower = rawStatus.toLowerCase();
    const isAvailable = !EXCLUDED_KEYWORDS.some((kw) => statusLower.includes(kw));

    const titleLink = tds.eq(1).find("a[data-target]").first();
    const linkEl = titleLink.length ? titleLink : tds.eq(1).find("a").first();
    const title = (linkEl.text() || tds.eq(1).text()).trim();
    const modalSelector = linkEl.attr("data-target") || "";
    const eventId = modalSelector.match(/(\d+)/)?.[1] || title;
    const slots = parseSlotCounts(title, tds);

    const modalBody = modalSelector ? $(modalSelector).find(".modal-body").first() : null;
    const modalHtml = modalBody?.length ? modalBody.html() || "" : "";
    const modalText = cheerio.load(modalHtml.replace(/<br\s*\/?>/gi, "\n")).text();
    const details = parseModalDetails(modalText);
    const conflict = details ? findScheduleConflict(details, schedule) : null;

    const conflictInfo = {
      isConflict: Boolean(conflict),
      subject: conflict?.subject || null,
      label: !details
        ? "❓ Không rõ lịch"
        : conflict
          ? `⚠️ Trùng môn ${conflict.subject}`
          : "✅ Trống lịch",
    };

    events.push({
      id: eventId,
      title,
      points: tds.eq(3).text().trim(),
      rawStatus,
      isAvailable,
      slots,
      timeText: details?.timeText || "",
      location: details?.location || "",
      conflictInfo,
    });
  });

  return { hasTable: true, events };
}

export function buildDiscordEmbedPayload(
  events,
  { newIdsSet = new Set(), changedSlotsMap = new Map(), targetUrl, isForceReport = false }
) {
  const hasFreeAvailable = events.some((ev) => ev.isAvailable && !ev.conflictInfo.isConflict);
  const fields = events.slice(0, 25).map((ev) => {
    const prefix =
      !isForceReport && newIdsSet.has(ev.id)
        ? "🆕 "
        : !isForceReport && changedSlotsMap.has(ev.id)
          ? "🔄 "
          : "";
    const slotSuffix =
      !isForceReport && changedSlotsMap.has(ev.id)
        ? `, trước: ${changedSlotsMap.get(ev.id)}`
        : "";
    const slotLine = ev.slots
      ? `👥 ${ev.slots.registered}/${ev.slots.total} (Còn ${ev.slots.remaining} slot${slotSuffix})`
      : "👥 Không rõ số lượng";
    const metaParts = [];
    if (ev.timeText) metaParts.push(`🕒 ${ev.timeText}`);
    if (ev.location) metaParts.push(`📍 ${ev.location}`);
    if (ev.points) metaParts.push(`⭐ ${ev.points} điểm`);

    const lines = [];
    if (isForceReport) {
      lines.push(ev.isAvailable ? "🟢 Đang mở đăng ký" : `🔒 ${ev.rawStatus || "Đã đóng"}`);
    }
    lines.push(slotLine, ev.conflictInfo.label);
    if (metaParts.length) lines.push(metaParts.join(" • "));

    return {
      name: `${prefix}[#${ev.id}] ${ev.title}`.slice(0, 256),
      value: lines.join("\n").slice(0, 1024),
      inline: false,
    };
  });

  const title = isForceReport
    ? `📋 IUH ĐRL — Báo cáo kiểm tra thủ công (${events.length} sự kiện)`
    : newIdsSet.size > 0 && changedSlotsMap.size > 0
      ? `📢 IUH ĐRL — ${newIdsSet.size} sự kiện mới, ${changedSlotsMap.size} thay đổi slot`
      : changedSlotsMap.size > 0
        ? `🔄 IUH ĐRL — ${changedSlotsMap.size} sự kiện thay đổi slot`
        : `📢 IUH ĐRL — ${newIdsSet.size} sự kiện mới (${events.length} hợp lệ)`;

  const description = events.length
    ? `🔗 [Mở trang đăng ký IUH](${targetUrl})`
    : `Hiện chưa có sự kiện nào trên bảng.\n🔗 [Mở trang đăng ký IUH](${targetUrl})`;

  return {
    embeds: [
      {
        title,
        url: targetUrl,
        description,
        color: isForceReport ? 0x2563eb : hasFreeAvailable ? 0x16a34a : 0xf59e0b,
        fields,
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

async function sendDiscord(webhookUrl, payload) {
  if (!webhookUrl.startsWith("https://discord.com/api/webhooks/")) {
    throw new Error("DISCORD_WEBHOOK_URL không hợp lệ");
  }
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`Discord Webhook HTTP ${res.status}`);
  }
}

function saveState(statePath, state) {
  // Chỉ lưu trạng thái sự kiện & cờ cảnh báo, tuyệt đối không lưu cookie hay thông tin đăng nhập
  const safeState = {
    notifiedIds: Array.isArray(state.notifiedIds) ? [...new Set(state.notifiedIds)] : [],
    notifiedSlots:
      state.notifiedSlots && typeof state.notifiedSlots === "object" && !Array.isArray(state.notifiedSlots)
        ? state.notifiedSlots
        : {},
    sessionExpiredAlerted: Boolean(state.sessionExpiredAlerted),
  };
  writeFileSync(statePath, `${JSON.stringify(safeState, null, 2)}\n`, "utf8");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchEventsHtml(targetUrl, cookie) {
  const res = await fetch(targetUrl, {
    headers: {
      Cookie: cookie,
      "User-Agent": BROWSER_UA,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "vi-VN,vi;q=0.9",
      Referer: DEFAULT_TARGET_URL,
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`Fetch IUH HTTP ${res.status}`);
  }
  return res.text();
}

async function pollOnce({ targetUrl, session, webhookUrl, schedule, state, statePath, forceReport }) {
  let html = await fetchEventsHtml(targetUrl, session.cookie);
  let parsed = extractAllEvents(html, schedule);

  if (!parsed.hasTable && !session.reloginAttemptedThisRun) {
    const hasCredentials = Boolean((process.env.IUH_USER || "").trim() && (process.env.IUH_PASS || "").trim());
    if (hasCredentials) {
      session.reloginAttemptedThisRun = true;
      console.log("Phát hiện session hết hạn, đang thử tự động đăng nhập lại...");
      try {
        const { reloginWithPlaywright } = await import("./auth-relogin.mjs");
        const freshCookie = await reloginWithPlaywright();
        if (freshCookie) {
          session.cookie = freshCookie.trim();
          saveCookieToCache(session.cookie);
          html = await fetchEventsHtml(targetUrl, session.cookie);
          parsed = extractAllEvents(html, schedule);
        }
      } catch (err) {
        console.error("[relogin] Tự động đăng nhập lại thất bại:", err.message);
      }
    }
  }

  const { hasTable, events } = parsed;
  const quietHours = !forceReport && isQuietHoursVn();

  if (!hasTable) {
    if (quietHours) {
      console.log("Session hết hạn trong khung giờ nghỉ 01:00-07:00 VN (bỏ qua cảnh báo Discord).");
    } else if (!state.sessionExpiredAlerted || forceReport) {
      await sendDiscord(webhookUrl, {
        content: [
          "⚠️ **[IUH ĐRL Watcher] Session đã hết hạn hoặc tự động đăng nhập lại thất bại**",
          "Không tìm thấy bảng `table.tblDoanvien`. Vui lòng kiểm tra `IUH_USER`, `IUH_PASS`, `GEMINI_API_KEY` hoặc cập nhật `IUH_COOKIE`.",
          `Link kiểm tra: ${targetUrl}`,
        ].join("\n"),
      });
      if (!state.sessionExpiredAlerted) {
        state.sessionExpiredAlerted = true;
        saveState(statePath, state);
      }
      console.log("Đã gửi cảnh báo hết hạn session qua Discord.");
    } else {
      console.log("Session vẫn hết hạn (đã cảnh báo trước đó, thoát êm).");
    }
    return { stop: true };
  }

  if (state.sessionExpiredAlerted) {
    state.sessionExpiredAlerted = false;
    saveState(statePath, state);
  }

  if (forceReport) {
    await sendDiscord(
      webhookUrl,
      buildDiscordEmbedPayload(events, { targetUrl, isForceReport: true })
    );
    console.log(`Đã gửi báo cáo thủ công (${events.length} sự kiện trên bảng).`);
    return { stop: true };
  }

  if (quietHours) {
    console.log("Khung giờ nghỉ 01:00-07:00 VN: bỏ qua gửi thông báo sự kiện.");
    return { stop: true };
  }

  let slotsStateDirty = false;
  for (const ev of events) {
    if (state.notifiedIds.includes(ev.id) && (!ev.isAvailable || ev.slots?.remaining === 0)) {
      if (state.notifiedSlots[ev.id] !== 0) {
        state.notifiedSlots[ev.id] = 0;
        slotsStateDirty = true;
      }
    }
  }

  const eligibleEvents = events.filter(isEligibleEvent);
  const newEvents = eligibleEvents.filter((ev) => !state.notifiedIds.includes(ev.id));
  const slotChangedEvents = eligibleEvents.filter(
    (ev) =>
      state.notifiedIds.includes(ev.id) &&
      hasSignificantSlotChange(state.notifiedSlots[ev.id], ev.slots)
  );

  if (newEvents.length > 0 || slotChangedEvents.length > 0) {
    const newIdsSet = new Set(newEvents.map((ev) => ev.id));
    const changedSlotsMap = new Map(
      slotChangedEvents.map((ev) => [ev.id, state.notifiedSlots[ev.id]])
    );
    const notifyEvents = [...newEvents, ...slotChangedEvents];
    await sendDiscord(
      webhookUrl,
      buildDiscordEmbedPayload(notifyEvents, {
        newIdsSet,
        changedSlotsMap,
        targetUrl,
        isForceReport: false,
      })
    );
    state.notifiedIds.push(...newIdsSet);
    for (const ev of notifyEvents) {
      if (ev.slots) state.notifiedSlots[ev.id] = ev.slots.remaining;
    }
    saveState(statePath, state);
    console.log(
      `Đã gửi Discord Embed: ${newEvents.length} mới, ${slotChangedEvents.length} đổi slot (${eligibleEvents.length} hợp lệ).`
    );
  } else {
    if (slotsStateDirty) saveState(statePath, state);
    console.log(
      `Keep-alive OK (${eligibleEvents.length}/${events.length} sự kiện hợp lệ, không có mới/đổi slot).`
    );
  }

  return { stop: false };
}

function parseEnvMs(rawValue, fallback, minValue = 0) {
  if (rawValue === undefined || rawValue === "") return fallback;
  const parsed = Number(rawValue);
  return Number.isFinite(parsed) ? Math.max(minValue, parsed) : fallback;
}

async function main() {
  const targetUrl = (process.env.TARGET_URL || DEFAULT_TARGET_URL).trim();
  const webhookUrl = (process.env.DISCORD_WEBHOOK_URL || "").trim();
  const forceReport = process.env.FORCE_REPORT === "true";
  const singleShot = forceReport || isQuietHoursVn();
  const pollDurationMs = singleShot ? 0 : parseEnvMs(process.env.POLL_DURATION_MS, 240000);
  const pollIntervalMs = parseEnvMs(process.env.POLL_INTERVAL_MS, 15000, 1000);
  const pollJitterMs = parseEnvMs(process.env.POLL_JITTER_MS, 5000);

  const session = {
    cookie: loadInitialCookie(),
    reloginAttemptedThisRun: false,
  };

  if (!session.cookie && !(process.env.IUH_USER && process.env.IUH_PASS)) {
    throw new Error("Thiếu IUH_COOKIE và không có IUH_USER/IUH_PASS để đăng nhập");
  }
  if (!webhookUrl) throw new Error("Thiếu biến môi trường DISCORD_WEBHOOK_URL");

  const statePath = path.join(__dirname, "state.json");
  const schedule = loadSchedule();
  const rawState = JSON.parse(readFileSync(statePath, "utf8"));
  const state = {
    notifiedIds: Array.isArray(rawState.notifiedIds) ? rawState.notifiedIds : [],
    notifiedSlots:
      rawState.notifiedSlots && typeof rawState.notifiedSlots === "object" && !Array.isArray(rawState.notifiedSlots)
        ? rawState.notifiedSlots
        : {},
    sessionExpiredAlerted: Boolean(rawState.sessionExpiredAlerted),
  };

  const deadline = Date.now() + pollDurationMs;
  let attempt = 0;
  let anySuccess = false;

  while (true) {
    attempt += 1;
    try {
      const { stop } = await pollOnce({
        targetUrl,
        session,
        webhookUrl,
        schedule,
        state,
        statePath,
        forceReport,
      });
      anySuccess = true;
      if (stop || singleShot) break;
    } catch (err) {
      console.error(`[watcher] Lần quét #${attempt} lỗi:`, err.message);
      if (singleShot) break;
    }

    const jitter = pollJitterMs > 0 ? Math.floor(Math.random() * (pollJitterMs + 1)) : 0;
    const waitMs = pollIntervalMs + jitter;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= waitMs) break;
    await sleep(waitMs);
  }

  if (!anySuccess) {
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error("[watcher]", err.message || "Lỗi không xác định");
    process.exit(1);
  });
}