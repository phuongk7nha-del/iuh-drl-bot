import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import * as cheerio from "cheerio";
import { reloginWithPlaywright } from "./auth-relogin.mjs";
import {
  isSupabaseConfigured,
  hashSnapshotContent,
  shouldUpsertSnapshot,
  upsertBotState,
  fetchBotState,
  fetchDeviceTokens,
  deleteDeviceTokens,
  fetchUserConfig,
} from "./supabase-sync.mjs";
import {
  parseServiceAccount,
  sendFcmToTokens,
  buildFcmEventPushPayload,
} from "./fcm.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TARGET_URL = "https://doantn.iuh.edu.vn/doanvien.html@211@Tra-cuu";
const EXCLUDED_KEYWORDS = ["đã đủ số lượng", "hết hạn", "đã đăng ký"];
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SESSION_CACHE_DIR = path.join(__dirname, ".session-cache");
const SESSION_COOKIE_FILE = path.join(SESSION_CACHE_DIR, "cookie.txt");
const SNAPSHOT_META_FILE = path.join(SESSION_CACHE_DIR, "snapshot-meta.json");
const DYNAMIC_SCHEDULE_PATH = path.join(__dirname, "dynamic-schedule.json");
const STATIC_SCHEDULE_PATH = path.join(__dirname, "schedule.json");

export const BOT_DISABLED = true;
export const NEED_PLAYWRIGHT_EXIT_CODE = 42;
export function shouldAutoRegisterEvent(event, userConfig) {
  if (userConfig?.auto_register_enabled !== true) return false;
  if (!Array.isArray(userConfig?.auto_register_days) || userConfig.auto_register_days.length === 0) {
    return false;
  }
  if (event?.isAvailable !== true) return false;
  if (event?.conflictInfo?.isConflict !== false) return false;
  if (!Number.isInteger(event?.vnDay)) return false;
  return userConfig.auto_register_days.includes(event.vnDay);
}

// shortcut: live IUH active register button HTML not yet captured; supports direct href GET if present, otherwise skips safely
async function tryAutoRegisterEvent(event, { cookie, targetUrl, fetchImpl = fetch } = {}) {
  if (BOT_DISABLED) {
    return { ok: false, reason: "bot_disabled" };
  }
  const href = String(event?.registerHref || "").trim();
  if (!href) {
    return { ok: false, reason: "missing_register_href" };
  }
  try {
    const resolvedUrl = new URL(href, targetUrl).toString();
    const res = await fetchImpl(resolvedUrl, {
      method: "GET",
      headers: buildWatcherRequestHeaders(targetUrl, cookie),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      return { ok: false, reason: `HTTP ${res.status}` };
    }
    return { ok: true, url: resolvedUrl };
  } catch (err) {
    return { ok: false, reason: err?.message || "request_error" };
  }
}

export const ALERT_COOLDOWN_MS = 4 * 60 * 60 * 1000;

export function canSendCooldownAlert(
  lastAlertAtIso,
  { cooldownMs = ALERT_COOLDOWN_MS, nowMs = Date.now(), force = false } = {}
) {
  if (force) return true;
  if (!lastAlertAtIso) return true;
  const lastMs = Date.parse(lastAlertAtIso);
  if (!Number.isFinite(lastMs)) return true;
  return nowMs - lastMs >= cooldownMs;
}

export function isDaytimeVn(now = new Date()) {
  const vnMinutes = ((now.getUTCHours() + 7) % 24) * 60 + now.getUTCMinutes();
  return vnMinutes >= 7 * 60 && vnMinutes < 21 * 60 + 30;
}

export function isNotifyWindowVn(now = new Date()) {
  const vnHour = (now.getUTCHours() + 7) % 24;
  return vnHour >= 7 || vnHour < 1;
}

export function isQuietHoursVn(now = new Date()) {
  const vnMinutes = ((now.getUTCHours() + 7) % 24) * 60 + now.getUTCMinutes();
  return vnMinutes < 6 * 60 + 30;
}

export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  const raw = String(headerValue || "").trim();
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) {
    const secs = Number(raw);
    return secs > 0 ? secs * 1000 : 0;
  }
  const targetMs = Date.parse(raw);
  if (!Number.isFinite(targetMs)) return 0;
  return Math.max(0, targetMs - nowMs);
}

export function isFatalAuthMessage(msg) {
  const normalized = String(msg || "").toLowerCase();
  const keywords = [
    "bị khóa",
    "tạm khóa",
    "đã khóa",
    "quá số lần",
    "sai mật khẩu",
    "mật khẩu không đúng",
    "không đúng mật khẩu",
    "tài khoản không tồn tại",
    "too many requests",
    "429",
    "khẩn cấp",
  ];
  return keywords.some((kw) => normalized.includes(kw));
}

export function isCooldownActive(state, nowMs = Date.now()) {
  const until = state?.cooldownUntil || null;
  if (!until) return { active: false, remainingMs: 0, until: null, reason: state?.cooldownReason || null };
  const untilMs = Date.parse(until);
  if (!Number.isFinite(untilMs) || untilMs <= nowMs) {
    return { active: false, remainingMs: 0, until: null, reason: state?.cooldownReason || null };
  }
  return {
    active: true,
    remainingMs: untilMs - nowMs,
    until,
    reason: state?.cooldownReason || null,
  };
}

export function applyWatcherBreaker(state, { kind, retryAfterMs = 0, reason = "", nowMs = Date.now() }) {
  if (kind === "reset") {
    state.consecutiveFailures = 0;
    state.reloginFailures = 0;
    state.cooldownUntil = null;
    state.cooldownReason = null;
    return { tripped: false, cooldownMs: 0, state };
  }

  let cooldownMs = 0;
  if (kind === "429") {
    state.consecutiveFailures = (Number(state.consecutiveFailures) || 0) + 1;
    cooldownMs = Math.max(4 * 3600_000, Number(retryAfterMs) || 0);
  } else if (kind === "403" || kind === "fatal_auth") {
    state.consecutiveFailures = (Number(state.consecutiveFailures) || 0) + 1;
    cooldownMs = 6 * 3600_000;
  } else if (kind === "relogin_failed") {
    state.reloginFailures = (Number(state.reloginFailures) || 0) + 1;
    cooldownMs = state.reloginFailures === 1 ? 30 * 60_000 : 2 * 3600_000;
  } else {
    state.consecutiveFailures = (Number(state.consecutiveFailures) || 0) + 1;
    if (state.consecutiveFailures >= 3) {
      cooldownMs = 2 * 3600_000;
    }
  }

  if (cooldownMs > 0) {
    state.cooldownUntil = new Date(nowMs + cooldownMs).toISOString();
    state.cooldownReason = reason || kind;
  }
  return { tripped: cooldownMs > 0, cooldownMs, state };
}

export function shouldSkipInitialFetch({ forceRelogin, skipPlaywright, hasCredentials }) {
  return Boolean(forceRelogin && !skipPlaywright && hasCredentials);
}

export function buildWatcherRequestHeaders(targetUrl, cookie) {
  return {
    Cookie: cookie,
    "User-Agent": BROWSER_UA,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "vi-VN,vi;q=0.9",
    Referer: targetUrl,
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "same-origin",
    "Upgrade-Insecure-Requests": "1",
  };
}

// Load pure parser/schedule functions from content.js (classic MV3 script) without duplicating logic
function loadContentHelpers() {
  const sandbox = { module: { exports: {} } };
  vm.runInNewContext(readFileSync(path.join(__dirname, "content.js"), "utf8"), sandbox);
  return sandbox.module.exports;
}

export const { parseModalDetails, findScheduleConflict, findRegisterControl } = loadContentHelpers();

export function loadScheduleWithMeta(
  envSchedule = process.env.SCHEDULE_JSON,
  {
    dynamicPath = DYNAMIC_SCHEDULE_PATH,
    staticPath = STATIC_SCHEDULE_PATH,
    maxStaleHours = Number(process.env.SYNC_STALE_HOURS ?? 36),
    now = new Date(),
  } = {}
) {
  if (dynamicPath && existsSync(dynamicPath)) {
    try {
      const dynamic = JSON.parse(readFileSync(dynamicPath, "utf8"));
      const hasValidArray = Array.isArray(dynamic?.weekly_classes);
      const isFailedSync = dynamic?.sync_status === "failed" || dynamic?.fetched_weeks === 0;
      const isSuspiciousEmpty =
        hasValidArray &&
        dynamic.weekly_classes.length === 0 &&
        !(dynamic.sync_status === "ok" && Number(dynamic.fetched_weeks) > 0);

      if (hasValidArray && !isFailedSync && !isSuspiciousEmpty) {
        const updatedMs = Date.parse(dynamic?.updated_at);
        const ageHours = Number.isFinite(updatedMs) ? (now.getTime() - updatedMs) / 3600000 : NaN;
        if (Number.isFinite(ageHours) && ageHours > maxStaleHours) {
          return {
            schedule: dynamic,
            scheduleSource: "dynamic_stale",
            scheduleWarning: `Lịch học động đã cũ (${ageHours.toFixed(1)}h), đồng bộ gần nhất có thể bị lỗi.`,
          };
        }
        if (dynamic.sync_status === "partial" || dynamic.current_week_ok === false) {
          return {
            schedule: dynamic,
            scheduleSource: "dynamic_partial",
            scheduleWarning: "Lịch học động thiếu tuần hiện tại từ sv.iuh.edu.vn.",
          };
        }
        return {
          schedule: dynamic,
          scheduleSource: "dynamic_ok",
          scheduleWarning: null,
        };
      }
      console.warn("[watcher] dynamic-schedule.json không hợp lệ hoặc rỗng bất thường, fallback sang lịch dự phòng");
    } catch {
      console.warn("[watcher] dynamic-schedule.json lỗi JSON, fallback sang lịch dự phòng");
    }
  }
  if (envSchedule && envSchedule.trim()) {
    try {
      return {
        schedule: JSON.parse(envSchedule),
        scheduleSource: "fallback_env_json",
        scheduleWarning: "Đang dùng lịch dự phòng từ SCHEDULE_JSON (chưa đồng bộ được lịch động từ sv.iuh.edu.vn).",
      };
    } catch {
      throw new Error("SCHEDULE_JSON không phải JSON hợp lệ");
    }
  }
  return {
    schedule: JSON.parse(readFileSync(staticPath, "utf8")),
    scheduleSource: "fallback_static",
    scheduleWarning: "Đang dùng lịch tĩnh schedule.json (chưa đồng bộ được lịch động từ sv.iuh.edu.vn).",
  };
}

export function loadSchedule(envSchedule = process.env.SCHEDULE_JSON, opts = {}) {
  return loadScheduleWithMeta(envSchedule, opts).schedule;
}

export function resolveScheduleFromBotState(
  snapshot,
  { maxStaleHours = Number(process.env.SYNC_STALE_HOURS ?? 36), now = new Date() } = {}
) {
  if (!Array.isArray(snapshot?.weekly_classes) || snapshot.weekly_classes.length === 0) {
    return null;
  }
  const updatedAt = snapshot.schedule_updated_at || snapshot.updated_at || "";
  const updatedMs = Date.parse(updatedAt);
  const ageHours = Number.isFinite(updatedMs) ? (now.getTime() - updatedMs) / 3600000 : NaN;
  const isPartial = snapshot.schedule_source === "dynamic_partial";
  const schedule = {
    updated_at: updatedAt,
    buffer_minutes: Number(snapshot.buffer_minutes ?? 30),
    weekly_classes: snapshot.weekly_classes,
    schedules_by_week: Array.isArray(snapshot.schedules_by_week) ? snapshot.schedules_by_week : [],
    sync_status: isPartial ? "partial" : "ok",
  };
  if (Number.isFinite(ageHours) && ageHours > maxStaleHours) {
    return {
      schedule,
      scheduleSource: "dynamic_stale",
      scheduleWarning: `Lịch học trên Supabase đã cũ (${ageHours.toFixed(1)}h), đồng bộ gần nhất có thể bị lỗi.`,
    };
  }
  if (isPartial) {
    return {
      schedule,
      scheduleSource: "dynamic_partial",
      scheduleWarning: snapshot.schedule_warning || "Lịch học động thiếu tuần hiện tại từ sv.iuh.edu.vn.",
    };
  }
  return {
    schedule,
    scheduleSource: "dynamic_ok",
    scheduleWarning: null,
  };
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

export function mergeSetCookieHeaders(currentCookie, setCookieHeaders) {
  const jar = new Map();
  for (const part of String(currentCookie || "").split(";")) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0) {
      jar.set(trimmed.slice(0, eqIdx).trim(), trimmed.slice(eqIdx + 1).trim());
    }
  }

  const headers = Array.isArray(setCookieHeaders)
    ? setCookieHeaders
    : setCookieHeaders
      ? [setCookieHeaders]
      : [];

  for (const rawHeader of headers) {
    const pair = String(rawHeader || "").split(";")[0].trim();
    const eqIdx = pair.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = pair.slice(0, eqIdx).trim();
    const value = pair.slice(eqIdx + 1).trim();
    if (!value || value.toLowerCase() === "deleted" || /\bmax-age\s*=\s*0\b/i.test(String(rawHeader))) {
      jar.delete(name);
    } else {
      jar.set(name, value);
    }
  }

  return Array.from(jar.entries(), ([k, v]) => `${k}=${v}`).join("; ");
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

    const actionAnchor = tds.eq(5).find("a[href]").first();
    const rawHref = (actionAnchor.attr("href") || "").trim();
    const registerHref =
      rawHref && rawHref !== "#" && !rawHref.toLowerCase().startsWith("javascript:") ? rawHref : "";

    events.push({
      id: eventId,
      title,
      points: tds.eq(3).text().trim(),
      rawStatus,
      isAvailable,
      slots,
      vnDay: details?.vnDay || null,
      registerHref,
      timeText: details?.timeText || "",
      startIso: details?.startIso || "",
      endIso: details?.endIso || "",
      location: details?.location || "",
      conflictInfo,
    });
  });

  return { hasTable: true, events };
}

export function buildDiscordEmbedPayload(events, { newIdsSet = new Set(), targetUrl, isForceReport = false }) {
  const hasFreeAvailable = events.some((ev) => ev.isAvailable && !ev.conflictInfo.isConflict);
  const fields = events.slice(0, 25).map((ev) => {
    const prefix = !isForceReport && newIdsSet.has(ev.id) ? "🆕 " : "";
    const slotLine = ev.slots
      ? `👥 ${ev.slots.registered}/${ev.slots.total} (Còn ${ev.slots.remaining} slot)`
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
    : `📢 IUH ĐRL — ${newIdsSet.size} sự kiện mới (${events.length} đang mở)`;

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
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    throw new Error(`Discord Webhook HTTP ${res.status}`);
  }
}

function saveState(statePath, state) {
  // Chỉ lưu trạng thái sự kiện & cờ cảnh báo, tuyệt đối không lưu cookie hay thông tin đăng nhập
  const safeState = {
    notifiedIds: Array.isArray(state.notifiedIds) ? state.notifiedIds : [],
    autoRegisteredIds: Array.isArray(state.autoRegisteredIds) ? state.autoRegisteredIds : [],
    sessionExpiredAlerted: Boolean(state.sessionExpiredAlerted),
    lastSessionAlertAt: state.lastSessionAlertAt || null,
    lastSyncAlertAt: state.lastSyncAlertAt || null,
    lastSupabaseAlertAt: state.lastSupabaseAlertAt || null,
    consecutiveFailures: Number(state.consecutiveFailures) || 0,
    reloginFailures: Number(state.reloginFailures) || 0,
    cooldownUntil: state.cooldownUntil || null,
    cooldownReason: state.cooldownReason || null,
  };
  writeFileSync(statePath, `${JSON.stringify(safeState, null, 2)}\n`, "utf8");
}

function readSnapshotMeta() {
  if (!existsSync(SNAPSHOT_META_FILE)) return { hash: "", updatedAt: "" };
  try {
    const parsed = JSON.parse(readFileSync(SNAPSHOT_META_FILE, "utf8"));
    return {
      hash: String(parsed?.hash || ""),
      updatedAt: String(parsed?.updatedAt || ""),
    };
  } catch {
    return { hash: "", updatedAt: "" };
  }
}

function writeSnapshotMeta(meta) {
  mkdirSync(SESSION_CACHE_DIR, { recursive: true });
  writeFileSync(SNAPSHOT_META_FILE, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
}

async function syncSnapshotSafe({
  sessionOk,
  events,
  schedule,
  scheduleSource,
  scheduleWarning,
  targetUrl,
  state,
  statePath,
  webhookUrl,
  force = false,
}) {
  if (!isSupabaseConfigured()) return;
  try {
    const nowIso = new Date().toISOString();
    const snapshot = {
      updated_at: nowIso,
      target_url: targetUrl,
      schedule_source: scheduleSource,
      schedule_warning: scheduleWarning || null,
      session_ok: Boolean(sessionOk),
      events: Array.isArray(events) ? events : [],
      weekly_classes: Array.isArray(schedule?.weekly_classes) ? schedule.weekly_classes : [],
      schedules_by_week: Array.isArray(schedule?.schedules_by_week) ? schedule.schedules_by_week : [],
      buffer_minutes: Number(schedule?.buffer_minutes ?? 30),
    };
    const nextHash = hashSnapshotContent(snapshot);
    const meta = readSnapshotMeta();
    if (
      !shouldUpsertSnapshot({
        prevHash: meta.hash,
        nextHash,
        lastUpsertAt: meta.updatedAt,
        force,
      })
    ) {
      return;
    }

    const res = await upsertBotState(snapshot);
    if (res.ok) {
      writeSnapshotMeta({ hash: nextHash, updatedAt: nowIso });
      if (state.lastSupabaseAlertAt) {
        state.lastSupabaseAlertAt = null;
        saveState(statePath, state);
      }
      console.log("[supabase] Đã đồng bộ bot_state snapshot.");
    } else if (!res.skipped) {
      console.warn("[supabase] Đồng bộ thất bại:", res.error);
      if (canSendCooldownAlert(state.lastSupabaseAlertAt)) {
        await sendDiscord(webhookUrl, {
          content: `⚠️ **[IUH ĐRL Watcher] Lỗi đồng bộ Supabase** (có thể project Free đang bị pause): ${res.error}`,
        }).catch(() => {});
        state.lastSupabaseAlertAt = nowIso;
        saveState(statePath, state);
      }
    }
  } catch (err) {
    console.warn("[supabase] Lỗi ngoại lệ khi đồng bộ:", err?.message || "unknown");
  }
}

async function pushFcmSafe(payload) {
  if (!payload) return;
  try {
    const serviceAccount = parseServiceAccount();
    if (!serviceAccount || !isSupabaseConfigured()) return;

    const tokRes = await fetchDeviceTokens();
    if (!tokRes.ok || tokRes.tokens.length === 0) return;

    const result = await sendFcmToTokens({
      tokens: tokRes.tokens,
      notification: payload.notification,
      data: payload.data,
      serviceAccount,
    });
    console.log(`[fcm] Đã gửi ${result.sent}/${tokRes.tokens.length} thiết bị (lỗi: ${result.failed}).`);
    if (result.deadTokens.length > 0) {
      const delRes = await deleteDeviceTokens(result.deadTokens);
      console.log(`[fcm] Đã xóa ${delRes.deleted || 0} token UNREGISTERED khỏi Supabase.`);
    }
  } catch (err) {
    console.warn("[fcm] Lỗi ngoại lệ khi gửi push:", err?.message || "unknown");
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchEventsHtml(targetUrl, cookie) {
  const res = await fetch(targetUrl, {
    headers: buildWatcherRequestHeaders(targetUrl, cookie),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    const err = new Error(`Fetch IUH HTTP ${res.status}`);
    err.status = res.status;
    err.retryAfterMs = parseRetryAfterMs(res.headers?.get?.("retry-after"));
    throw err;
  }
  const setCookies =
    typeof res.headers?.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : res.headers?.get?.("set-cookie")
        ? [res.headers.get("set-cookie")]
        : [];
  return { html: await res.text(), setCookies };
}

async function pollOnce({
  targetUrl,
  session,
  webhookUrl,
  schedule,
  scheduleSource,
  scheduleWarning,
  userConfig,
  state,
  statePath,
  forceReport,
  forceRelogin = false,
}) {
  const hasCredentials = Boolean((process.env.IUH_USER || "").trim() && (process.env.IUH_PASS || "").trim());
  const skipPlaywright = process.env.SKIP_PLAYWRIGHT === "true";

  let html = "";
  let setCookies = [];
  let parsed = { hasTable: false, events: [] };

  if (shouldSkipInitialFetch({ forceRelogin, skipPlaywright, hasCredentials }) && !session.reloginAttemptedThisRun) {
    session.reloginAttemptedThisRun = true;
    console.log("[watcher] FORCE_RELOGIN=true: bỏ qua fetch cookie cũ, đăng nhập lại bằng Playwright...");
    try {
      const freshCookie = await reloginWithPlaywright();
      if (freshCookie) {
        session.cookie = freshCookie.trim();
        saveCookieToCache(session.cookie);
        ({ html, setCookies } = await fetchEventsHtml(targetUrl, session.cookie));
        parsed = extractAllEvents(html, schedule);
      }
    } catch (err) {
      console.error("[relogin] Tự động đăng nhập lại thất bại:", err.message);
      if (isFatalAuthMessage(err.message)) {
        applyWatcherBreaker(state, { kind: "fatal_auth", reason: err.message });
        saveState(statePath, state);
        await sendDiscord(webhookUrl, {
          content: `🚨 **[IUH ĐRL Watcher] Dừng khẩn cấp (6 giờ)**: ${err.message}`,
        }).catch(() => {});
        return { stop: true };
      }
      applyWatcherBreaker(state, { kind: "relogin_failed", reason: err.message });
      saveState(statePath, state);
      return { stop: true };
    }
  } else {
    ({ html, setCookies } = await fetchEventsHtml(targetUrl, session.cookie));
    parsed = extractAllEvents(html, schedule);
  }

  if (!parsed.hasTable && !session.reloginAttemptedThisRun) {
    if (hasCredentials) {
      if (skipPlaywright) {
        console.log("[watcher] Phiên hết hạn trên fast-path, thoát mã 42 để chạy Playwright relogin.");
        process.exit(NEED_PLAYWRIGHT_EXIT_CODE);
      }
      session.reloginAttemptedThisRun = true;
      console.log("Phát hiện session hết hạn, đang thử tự động đăng nhập lại...");
      try {
        const freshCookie = await reloginWithPlaywright();
        if (freshCookie) {
          session.cookie = freshCookie.trim();
          saveCookieToCache(session.cookie);
          ({ html, setCookies } = await fetchEventsHtml(targetUrl, session.cookie));
          parsed = extractAllEvents(html, schedule);
        }
      } catch (err) {
        console.error("[relogin] Tự động đăng nhập lại thất bại:", err.message);
        if (isFatalAuthMessage(err.message)) {
          applyWatcherBreaker(state, { kind: "fatal_auth", reason: err.message });
          saveState(statePath, state);
          await sendDiscord(webhookUrl, {
            content: `🚨 **[IUH ĐRL Watcher] Dừng khẩn cấp (6 giờ)**: ${err.message}`,
          }).catch(() => {});
          return { stop: true };
        }
        applyWatcherBreaker(state, { kind: "relogin_failed", reason: err.message });
        saveState(statePath, state);
      }
    }
  }

  if (parsed.hasTable && (state.consecutiveFailures || state.reloginFailures || state.cooldownUntil)) {
    applyWatcherBreaker(state, { kind: "reset" });
    saveState(statePath, state);
  }

  if (parsed.hasTable && setCookies.length > 0) {
    const mergedCookie = mergeSetCookieHeaders(session.cookie, setCookies);
    if (mergedCookie && mergedCookie !== session.cookie) {
      session.cookie = mergedCookie;
      saveCookieToCache(session.cookie);
      console.log("[watcher] Đã cập nhật Set-Cookie mới vào .session-cache.");
    }
  }

  const { hasTable, events } = parsed;

  if (!hasTable) {
    await syncSnapshotSafe({
      sessionOk: false,
      events: [],
      schedule,
      scheduleSource,
      scheduleWarning,
      targetUrl,
      state,
      statePath,
      webhookUrl,
      force: true,
    });

    if (canSendCooldownAlert(state.lastSessionAlertAt, { force: forceReport })) {
      await pushFcmSafe({
        notification: {
          title: "⚠️ IUH ĐRL — Phiên đăng nhập hết hạn",
          body: "Bot không tự đăng nhập lại được. Kiểm tra Discord hoặc GitHub Actions.",
        },
        data: { type: "session_expired", targetUrl },
      });
      state.lastSessionAlertAt = new Date().toISOString();
      saveState(statePath, state);
    }

    if (!state.sessionExpiredAlerted || forceReport) {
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

  if (state.sessionExpiredAlerted || state.lastSessionAlertAt) {
    state.sessionExpiredAlerted = false;
    state.lastSessionAlertAt = null;
    saveState(statePath, state);
  }

  const isScheduleDegraded =
    scheduleSource === "fallback_static" ||
    scheduleSource === "fallback_env_json" ||
    scheduleSource === "dynamic_stale" ||
    scheduleSource === "dynamic_partial";
  if (isScheduleDegraded) {
    if (canSendCooldownAlert(state.lastSyncAlertAt)) {
      await pushFcmSafe({
        notification: {
          title: "⚠️ IUH ĐRL — Cảnh báo đồng bộ lịch học",
          body: scheduleWarning || "Bot đang dùng lịch dự phòng hoặc lịch cũ.",
        },
        data: { type: "sync_warning", scheduleSource, targetUrl },
      });
      state.lastSyncAlertAt = new Date().toISOString();
      saveState(statePath, state);
    }
  } else if (state.lastSyncAlertAt) {
    state.lastSyncAlertAt = null;
    saveState(statePath, state);
  }

  await syncSnapshotSafe({
    sessionOk: true,
    events,
    schedule,
    scheduleSource,
    scheduleWarning,
    targetUrl,
    state,
    statePath,
    webhookUrl,
    force: forceReport,
  });

  const openEvents = events.filter((ev) => ev.isAvailable);

  if (forceReport) {
    await sendDiscord(
      webhookUrl,
      buildDiscordEmbedPayload(events, { targetUrl, isForceReport: true })
    );
    await pushFcmSafe(buildFcmEventPushPayload(openEvents, events, { targetUrl, isForceReport: true }));
    console.log(`Đã gửi báo cáo thủ công (${events.length} sự kiện trên bảng).`);
    return { stop: true };
  }

  const newEvents = openEvents.filter((ev) => !state.notifiedIds.includes(ev.id));
  if (newEvents.length > 0) {
    if (!isNotifyWindowVn()) {
      console.log(
        `[watcher] Ngoài khung giờ thông báo (01:00 - 06:59 VN), tạm hoãn gửi ${newEvents.length} sự kiện mới.`
      );
      return { stop: false };
    }
    const newIdsSet = new Set(newEvents.map((ev) => ev.id));
    await sendDiscord(
      webhookUrl,
      buildDiscordEmbedPayload(openEvents, { newIdsSet, targetUrl, isForceReport: false })
    );
    const fcmPayload = buildFcmEventPushPayload(newEvents, openEvents, { targetUrl, isForceReport: false });
    if (fcmPayload) {
      await pushFcmSafe(fcmPayload);
    } else {
      console.log("[fcm] Các sự kiện mới đều trùng lịch học, bỏ qua push FCM theo cấu hình F7.");
    }
    state.notifiedIds.push(...newIdsSet);

    if (userConfig?.auto_register_enabled) {
      for (const ev of newEvents) {
        if (!shouldAutoRegisterEvent(ev, userConfig) || state.autoRegisteredIds.includes(ev.id)) {
          continue;
        }
        const regRes = await tryAutoRegisterEvent(ev, { cookie: session.cookie, targetUrl });
        if (regRes.ok) {
          state.autoRegisteredIds.push(ev.id);
          await sendDiscord(webhookUrl, {
            content: `🤖 **[IUH ĐRL Auto-Register]** Đã tự động gửi yêu cầu đăng ký: **${ev.title}** (${ev.timeText})`,
          }).catch(() => {});
          await pushFcmSafe({
            notification: {
              title: "✅ Đã tự động đăng ký ĐRL",
              body: `${ev.title}${ev.timeText ? ` (${ev.timeText})` : ""}`,
            },
            data: { type: "auto_register_ok", eventId: String(ev.id), targetUrl },
          });
        } else {
          await sendDiscord(webhookUrl, {
            content: `⚠️ **[IUH ĐRL Auto-Register]** Không thể tự đăng ký **${ev.title}** (${regRes.reason}). Vui lòng mở link đăng ký thủ công: ${targetUrl}`,
          }).catch(() => {});
        }
      }
    }

    saveState(statePath, state);
    console.log(`Đã gửi Discord Embed cho ${newEvents.length} sự kiện mới (${openEvents.length} đang mở).`);
  } else {
    console.log(`Keep-alive OK (${openEvents.length}/${events.length} sự kiện đang mở, không có mới).`);
  }

  return { stop: false };
}

async function main() {
  if (BOT_DISABLED) {
    console.log("[watcher] BOT ĐÃ BỊ TẮT KHẨN CẤP (BOT_DISABLED=true). Không thực hiện bất kỳ yêu cầu nào tới trang sinh viên.");
    return;
  }
  const targetUrl = (process.env.TARGET_URL || DEFAULT_TARGET_URL).trim();
  const webhookUrl = (process.env.DISCORD_WEBHOOK_URL || "").trim();
  const forceReport = process.env.FORCE_REPORT === "true";
  const forceRelogin = process.env.FORCE_RELOGIN === "true";

  if (!forceReport && isQuietHoursVn()) {
    console.log("[watcher] Đang trong Quiet Hours (00:00–06:29 VN), bỏ qua lượt quét.");
    return;
  }

  const statePath = path.join(__dirname, "state.json");
  const rawState = JSON.parse(readFileSync(statePath, "utf8"));
  const state = {
    notifiedIds: Array.isArray(rawState.notifiedIds) ? rawState.notifiedIds : [],
    autoRegisteredIds: Array.isArray(rawState.autoRegisteredIds) ? rawState.autoRegisteredIds : [],
    sessionExpiredAlerted: Boolean(rawState.sessionExpiredAlerted),
    lastSessionAlertAt: rawState.lastSessionAlertAt || null,
    lastSyncAlertAt: rawState.lastSyncAlertAt || null,
    lastSupabaseAlertAt: rawState.lastSupabaseAlertAt || null,
    consecutiveFailures: Number(rawState.consecutiveFailures) || 0,
    reloginFailures: Number(rawState.reloginFailures) || 0,
    cooldownUntil: rawState.cooldownUntil || null,
    cooldownReason: rawState.cooldownReason || null,
  };

  if (!forceReport) {
    const cd = isCooldownActive(state);
    if (cd.active) {
      const mins = Math.ceil(cd.remainingMs / 60000);
      console.log(`[watcher] Circuit breaker đang nghỉ (${mins} phút nữa, đến ${cd.until}, lý do: ${cd.reason}).`);
      return;
    }
  }

  const daytime = isDaytimeVn();
  const singleShot = forceReport || !daytime;
  const pollDurationMs = singleShot ? 0 : Math.max(0, Number(process.env.POLL_DURATION_MS ?? 360000));
  const pollIntervalMs = Math.max(1000, Number(process.env.POLL_INTERVAL_MS ?? 65000));
  const pollJitterMs = Math.max(0, Number(process.env.POLL_JITTER_MS ?? 25000));

  const skipPlaywright = process.env.SKIP_PLAYWRIGHT === "true";
  const hasCredentials = Boolean((process.env.IUH_USER || "").trim() && (process.env.IUH_PASS || "").trim());
  const session = {
    cookie: loadInitialCookie(),
    reloginAttemptedThisRun: false,
  };

  if (!session.cookie && !hasCredentials) {
    throw new Error("Thiếu IUH_COOKIE và không có IUH_USER/IUH_PASS để đăng nhập");
  }
  if (!session.cookie && hasCredentials && skipPlaywright) {
    console.log("[watcher] Chưa có IUH_COOKIE trên fast-path, thoát mã 42 để chạy Playwright relogin.");
    process.exit(NEED_PLAYWRIGHT_EXIT_CODE);
  }
  if (!webhookUrl) throw new Error("Thiếu biến môi trường DISCORD_WEBHOOK_URL");

  let { schedule, scheduleSource, scheduleWarning } = loadScheduleWithMeta();
  if ((scheduleSource === "fallback_static" || scheduleSource === "fallback_env_json") && isSupabaseConfigured()) {
    const bsRes = await fetchBotState();
    const fromSupabase = bsRes.ok ? resolveScheduleFromBotState(bsRes.snapshot) : null;
    if (fromSupabase) {
      ({ schedule, scheduleSource, scheduleWarning } = fromSupabase);
      console.log("[watcher] Đã nạp lịch học từ Supabase bot_state (chưa có dynamic-schedule.json local).");
    }
  }
  const cfgRes = await fetchUserConfig();
  const userConfig = cfgRes.config;
  if (Number.isFinite(userConfig?.buffer_minutes) && userConfig.buffer_minutes >= 0) {
    schedule.buffer_minutes = userConfig.buffer_minutes;
  }
  console.log(`[watcher] Nguồn lịch: ${scheduleSource}${scheduleWarning ? ` — ${scheduleWarning}` : ""}`);

  const deadline = Date.now() + pollDurationMs;
  let attempt = 0;
  let anySuccess = false;
  let breakerTripped = false;

  while (true) {
    attempt += 1;
    try {
      const { stop } = await pollOnce({
        targetUrl,
        session,
        webhookUrl,
        schedule,
        scheduleSource,
        scheduleWarning,
        userConfig,
        state,
        statePath,
        forceReport,
        forceRelogin,
      });
      anySuccess = true;
      if (stop || singleShot) break;
    } catch (err) {
      console.error(`[watcher] Lần quét #${attempt} lỗi:`, err.message);
      const kind = err.status === 429 ? "429" : err.status === 403 ? "403" : "transient";
      const br = applyWatcherBreaker(state, {
        kind,
        retryAfterMs: err.retryAfterMs || 0,
        reason: err.message,
      });
      saveState(statePath, state);
      breakerTripped = br.tripped;
      if (kind === "403") {
        await sendDiscord(webhookUrl, {
          content: `🚨 **[IUH ĐRL Watcher] Bị chặn HTTP 403 — Tạm nghỉ 6 giờ**: ${err.message}`,
        }).catch(() => {});
      } else if (br.tripped) {
        console.warn(`[watcher] Circuit breaker kích hoạt (${kind}): nghỉ đến ${state.cooldownUntil}.`);
      }
      break;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs < 1000) break;
    const jitter = pollJitterMs > 0 ? Math.floor(Math.random() * (pollJitterMs + 1)) : 0;
    await sleep(Math.min(pollIntervalMs + jitter, remainingMs));
  }

  if (!anySuccess && !breakerTripped) {
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error("[watcher]", err.message || "Lỗi không xác định");
    process.exit(1);
  });
}