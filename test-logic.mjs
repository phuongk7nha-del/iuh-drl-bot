import assert from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseModalDetails,
  findScheduleConflict,
  findRegisterControl,
  extractAllEvents,
  buildDiscordEmbedPayload,
  loadSchedule,
  loadScheduleWithMeta,
  isDaytimeVn,
  isNotifyWindowVn,
  isQuietHoursVn,
  parseRetryAfterMs,
  isFatalAuthMessage,
  isCooldownActive,
  applyWatcherBreaker,
  shouldSkipInitialFetch,
  buildWatcherRequestHeaders,
  canSendCooldownAlert,
  shouldAutoRegisterEvent,
  mergeSetCookieHeaders,
  resolveScheduleFromBotState,
  ALERT_COOLDOWN_MS,
} from "./watcher.mjs";
import {
  buildWeekRequest,
  fetchWeekHtml,
  parseWeeklyScheduleHtml,
  shouldSyncSchedule,
  collectScheduleWeeks,
  isLoginPageHtml,
  applySvBreaker,
  loadInitialSvCookie,
} from "./sync-schedule.mjs";
import { hashSnapshotContent, shouldUpsertSnapshot } from "./supabase-sync.mjs";
import { parseServiceAccount, classifyFcmError, sendFcmToTokens, buildFcmEventPushPayload } from "./fcm.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schedule = JSON.parse(readFileSync(path.join(__dirname, "schedule.json"), "utf8"));
const sampleHtml = readFileSync(path.join(__dirname, "..", "sample-dom.html"), "utf8");

// 1. Parse sample-dom.html modal body
const bodyMatch = sampleHtml.match(/<div class="modal-body"[^>]*>([\s\S]*?)<\/div>/i);
assert.ok(bodyMatch, "Should find .modal-body in sample-dom.html");
const modalText = bodyMatch[1].replace(/<br\s*\/?>/gi, "\n");
const parsed = parseModalDetails(modalText);

assert.strictEqual(parsed.vnDay, 6);
assert.strictEqual(parsed.eventDate, "2026-12-04");
assert.strictEqual(parsed.startIso, "2026-12-04T08:00:00+07:00");
assert.strictEqual(parsed.endIso, "2026-12-04T11:30:00+07:00");
assert.strictEqual(parsed.location, "Hội trường  E4");

// 2. Date-range + overlap checks against schedule.json (buffer = 30m)
assert.strictEqual(
  findScheduleConflict(parsed, schedule),
  null,
  "Event on 04/12/2026 must NOT conflict with classes starting 28/12/2026 or 08/01/2027"
);

const friInTerm = parseModalDetails("- Thời gian: 08h00 - 11h30 ngày 08/01/2027");
assert.strictEqual(findScheduleConflict(friInTerm, schedule)?.subject, "Ngôn ngữ C (LT)");

const friAfternoon = parseModalDetails("- Thời gian: 13h00 - 15h00 ngày 08/01/2027");
assert.strictEqual(findScheduleConflict(friAfternoon, schedule), null);

const friBufferHit = parseModalDetails("- Thời gian: 12h00 - 13h00 ngày 08/01/2027");
assert.ok(findScheduleConflict(friBufferHit, schedule), "Buffer 30m should catch 12:00 start");

const friExactGap = parseModalDetails("- Thời gian: 12h10 - 13h00 ngày 08/01/2027");
assert.strictEqual(findScheduleConflict(friExactGap, schedule), null);

const friAfterTerm = parseModalDetails("- Thời gian: 08h00 - 11h30 ngày 19/03/2027");
assert.strictEqual(findScheduleConflict(friAfterTerm, schedule), null);

const sunMorning = parseModalDetails("- Thời gian: 08h00 - 10h00 ngày 03/01/2027");
assert.strictEqual(sunMorning.vnDay, 8);
assert.ok(findScheduleConflict(sunMorning, schedule));

const legacySchedule = {
  buffer_minutes: 30,
  weekly_classes: [{ day: 6, start: "08:10", end: "09:50", subject: "Môn không giới hạn ngày" }],
};
assert.ok(findScheduleConflict(parsed, legacySchedule));

// 3. findRegisterControl heuristic
const mockCell = (items) => ({ querySelectorAll: () => items });
assert.strictEqual(findRegisterControl(mockCell([])), null);
const activeLink = { tagName: "A", textContent: "Đăng ký" };
assert.strictEqual(findRegisterControl(mockCell([activeLink])), activeLink);
const alreadyReg = { tagName: "A", textContent: "Đã đăng ký" };
assert.strictEqual(findRegisterControl(mockCell([alreadyReg])), null);
const activeInput = { tagName: "INPUT", value: "Đăng ký tham gia" };
assert.strictEqual(findRegisterControl(mockCell([activeInput])), activeInput);

// 4. watcher.mjs extractAllEvents & Discord Embed checks
assert.deepStrictEqual(extractAllEvents("<html><body>Login</body></html>", schedule), {
  hasTable: false,
  events: [],
});

// sample-dom.html has 1 row with "Đã đủ số lượng" -> returned with isAvailable: false
const sampleRes = extractAllEvents(sampleHtml, schedule);
assert.strictEqual(sampleRes.hasTable, true);
assert.strictEqual(sampleRes.events.length, 1);
assert.strictEqual(sampleRes.events[0].isAvailable, false);
assert.deepStrictEqual(sampleRes.events[0].slots, { registered: 250, total: 250, remaining: 0 });
assert.strictEqual(sampleRes.events[0].conflictInfo.label, "✅ Trống lịch");

// FORCE_REPORT embed includes closed/full events with status + slots + link
const targetUrl = "https://doantn.iuh.edu.vn/doanvien.html@211@Tra-cuu";
const forcePayload = buildDiscordEmbedPayload(sampleRes.events, {
  targetUrl,
  isForceReport: true,
});
assert.ok(forcePayload.embeds[0].fields[0].value.includes("🔒 Đã đủ số lượng"));
assert.ok(forcePayload.embeds[0].fields[0].value.includes("👥 250/250 (Còn 0 slot)"));
assert.ok(forcePayload.embeds[0].description.includes(targetUrl));

// Open events (free vs conflicting) for cron mode
const activeHtml = sampleHtml
  .replace("(250/250)", "(45/50)")
  .replace("Đã đủ số lượng", '<a href="#">Đăng ký</a>');
const activeRes = extractAllEvents(activeHtml, schedule);
assert.strictEqual(activeRes.events[0].isAvailable, true);
assert.deepStrictEqual(activeRes.events[0].slots, { registered: 45, total: 50, remaining: 5 });

const conflictHtml = activeHtml.replace("04/12/2026", "08/01/2027");
const conflictRes = extractAllEvents(conflictHtml, schedule);
assert.strictEqual(conflictRes.events[0].conflictInfo.isConflict, true);
assert.strictEqual(conflictRes.events[0].conflictInfo.label, "⚠️ Trùng môn Ngôn ngữ C (LT)");

const cronPayload = buildDiscordEmbedPayload(
  [activeRes.events[0], { ...conflictRes.events[0], id: "4344" }],
  { newIdsSet: new Set(["4343"]), targetUrl, isForceReport: false }
);
assert.ok(cronPayload.embeds[0].fields[0].value.includes("👥 45/50 (Còn 5 slot)"));
assert.ok(cronPayload.embeds[0].fields[0].value.includes("✅ Trống lịch"));
assert.ok(cronPayload.embeds[0].fields[1].value.includes("⚠️ Trùng môn Ngôn ngữ C (LT)"));

// 5. loadSchedule: env var fallback, safe error, and local file fallback (when dynamicPath is missing)
const missingDyn = path.join(__dirname, "__missing-dynamic__.json");
const fromEnv = loadSchedule(JSON.stringify({ buffer_minutes: 15, weekly_classes: [] }), { dynamicPath: missingDyn });
assert.strictEqual(fromEnv.buffer_minutes, 15);
assert.throws(
  () => loadSchedule("{bad-secret-json", { dynamicPath: missingDyn }),
  (err) => err.message === "SCHEDULE_JSON không phải JSON hợp lệ" && !err.message.includes("bad-secret")
);
assert.strictEqual(loadSchedule("", { dynamicPath: missingDyn }).buffer_minutes, schedule.buffer_minutes);

// 6. isDaytimeVn boundaries (07:00 - 21:30 GMT+7 = 00:00 - 14:30 UTC)
assert.strictEqual(isDaytimeVn(new Date("2026-12-01T00:00:00Z")), true);  // 07:00 VN
assert.strictEqual(isDaytimeVn(new Date("2026-12-01T14:29:00Z")), true);  // 21:29 VN
assert.strictEqual(isDaytimeVn(new Date("2026-12-01T14:30:00Z")), false); // 21:30 VN
assert.strictEqual(isDaytimeVn(new Date("2026-12-01T23:59:00Z")), false); // 06:59 VN

// 7. isNotifyWindowVn boundaries (07:00 - 00:59 VN; quiet 01:00 - 06:59 VN)
assert.strictEqual(isNotifyWindowVn(new Date("2026-12-01T17:00:00Z")), true);  // 00:00 VN
assert.strictEqual(isNotifyWindowVn(new Date("2026-12-01T17:59:00Z")), true);  // 00:59 VN
assert.strictEqual(isNotifyWindowVn(new Date("2026-12-01T18:00:00Z")), false); // 01:00 VN
assert.strictEqual(isNotifyWindowVn(new Date("2026-12-01T23:59:00Z")), false); // 06:59 VN
assert.strictEqual(isNotifyWindowVn(new Date("2026-12-01T00:00:00Z")), true);  // 07:00 VN
assert.strictEqual(isNotifyWindowVn(new Date("2026-12-01T16:59:00Z")), true);  // 23:59 VN

// 8. parseWeeklyScheduleHtml on mocks (empty cells + hidden week anchors + login page)
const mockWeekHtml = readFileSync(path.join(__dirname, "mocks", "sv-schedule-week.html"), "utf8");
const mockWeekJsonHtml = readFileSync(path.join(__dirname, "mocks", "sv-lich-theo-tuan.json"), "utf8");
const mockLoginHtml = readFileSync(path.join(__dirname, "mocks", "sv-login.html"), "utf8");

for (const html of [mockWeekHtml, mockWeekJsonHtml]) {
  const parsedWeek = parseWeeklyScheduleHtml(html);
  assert.strictEqual(parsedWeek.hasTable, true);
  assert.deepStrictEqual(parsedWeek.items, []);
  assert.strictEqual(parsedWeek.prevWeek, "07/12/2026");
  assert.strictEqual(parsedWeek.currentWeek, "14/12/2026");
  assert.strictEqual(parsedWeek.nextWeek, "21/12/2026");
}
assert.strictEqual(parseWeeklyScheduleHtml(mockLoginHtml).hasTable, false);

// 9. parseWeeklyScheduleHtml on inline fixture (theory, makeup, exam, suspended) + conflict check
const fixtureWeekHtml = `
<table class="fl-table">
  <thead>
    <tr>
      <th>Ca học</th>
      <th>Thứ 2<br>14/12/2026</th>
      <th>Thứ 3<br>15/12/2026</th>
      <th>Thứ 4<br>16/12/2026</th>
      <th>Thứ 5<br>17/12/2026</th>
      <th>Thứ 6<br>18/12/2026</th>
      <th>Thứ 7<br>19/12/2026</th>
      <th>Chủ nhật<br>20/12/2026</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td lang="lichtheotuan-buoisang"><b>Sáng</b></td>
      <td>
        <div class="content colorSTLichHoc">
          <b>Khí cụ điện (LT)</b><br>Tiết: 3 - 4<br>Phòng: X11.02<br>GV: TS Bạch Thanh Quý
        </div>
      </td>
      <td>
        <div class="content colorSTTamNgung">
          <b>Môn tạm ngưng</b><br>Tiết: 1 - 3<br>Phòng: X11.01
        </div>
      </td>
      <td></td><td></td><td></td><td></td><td></td>
    </tr>
    <tr>
      <td lang="lichtheotuan-buoichieu"><b>Chiều</b></td>
      <td></td>
      <td>
        <div class="content">
          <b>Ngôn ngữ C (Học bù)</b><br>13:00 - 15:00<br>Phòng: X14.03<br>Giảng viên: TS Nguyễn Chí Cường
        </div>
      </td>
      <td>
        <div class="content color-lichthi-chinhthuc">
          <b>Máy điện</b><br>Tiết: 7 - 9<br>Phòng: H4.01
        </div>
      </td>
      <td></td><td></td><td></td><td></td>
    </tr>
    <tr>
      <td lang="lichtheotuan-buoitoi"><b>Tối</b></td>
      <td></td><td></td><td></td><td></td><td></td><td></td><td></td>
    </tr>
  </tbody>
</table>`;

const parsedFixture = parseWeeklyScheduleHtml(fixtureWeekHtml);
assert.strictEqual(parsedFixture.hasTable, true);
assert.strictEqual(parsedFixture.items.length, 3);

assert.deepStrictEqual(parsedFixture.items[0], {
  day: 2,
  subject: "Khí cụ điện (LT)",
  room: "X11.02",
  lecturer: "TS Bạch Thanh Quý",
  start: "08:10",
  end: "09:50",
  start_date: "2026-12-14",
  end_date: "2026-12-14",
  type: "theory",
  session: "Sáng",
});
assert.strictEqual(parsedFixture.items[1].type, "makeup");
assert.strictEqual(parsedFixture.items[1].start, "13:00");
assert.strictEqual(parsedFixture.items[1].end, "15:00");
assert.strictEqual(parsedFixture.items[2].type, "exam");
assert.strictEqual(parsedFixture.items[2].subject, "[Lịch thi] Máy điện");
assert.strictEqual(parsedFixture.items[2].start, "12:30");
assert.strictEqual(parsedFixture.items[2].end, "15:00");

const dynamicSchedule = { buffer_minutes: 30, weekly_classes: parsedFixture.items };
assert.strictEqual(
  findScheduleConflict(parseModalDetails("- Thời gian: 08h30 - 10h00 ngày 14/12/2026"), dynamicSchedule)?.subject,
  "Khí cụ điện (LT)"
);
assert.strictEqual(
  findScheduleConflict(parseModalDetails("- Thời gian: 07h00 - 09h00 ngày 15/12/2026"), dynamicSchedule),
  null,
  "Suspended class must be ignored"
);
assert.strictEqual(
  findScheduleConflict(parseModalDetails("- Thời gian: 13h30 - 14h30 ngày 15/12/2026"), dynamicSchedule)?.type,
  "makeup"
);
assert.strictEqual(
  findScheduleConflict(parseModalDetails("- Thời gian: 13h00 - 14h30 ngày 16/12/2026"), dynamicSchedule)?.type,
  "exam"
);

// 10. loadSchedule priority: dynamic-schedule.json > fallback SCHEDULE_JSON > fallback schedule.json
const tmpDir = mkdtempSync(path.join(os.tmpdir(), "iuh-drl-test-"));
try {
  const staticPath = path.join(tmpDir, "schedule.json");
  const dynamicPath = path.join(tmpDir, "dynamic-schedule.json");
  writeFileSync(staticPath, JSON.stringify({ buffer_minutes: 30, weekly_classes: [{ subject: "Static" }] }));
  writeFileSync(dynamicPath, JSON.stringify({ buffer_minutes: 20, weekly_classes: [{ subject: "Dynamic" }] }));

  assert.strictEqual(loadSchedule("", { dynamicPath, staticPath }).weekly_classes[0].subject, "Dynamic");
  assert.strictEqual(
    loadSchedule(JSON.stringify({ buffer_minutes: 10, weekly_classes: [{ subject: "Env" }] }), {
      dynamicPath,
      staticPath,
    }).weekly_classes[0].subject,
    "Dynamic"
  );

  writeFileSync(dynamicPath, "{corrupt-json");
  const envFallbackMeta = loadScheduleWithMeta(
    JSON.stringify({ buffer_minutes: 10, weekly_classes: [{ subject: "Env" }] }),
    { dynamicPath, staticPath }
  );
  assert.strictEqual(envFallbackMeta.scheduleSource, "fallback_env_json");
  assert.strictEqual(envFallbackMeta.schedule.weekly_classes[0].subject, "Env");
  assert.ok(envFallbackMeta.scheduleWarning);

  assert.strictEqual(loadSchedule("", { dynamicPath, staticPath }).weekly_classes[0].subject, "Static");
  assert.strictEqual(
    loadSchedule("", { dynamicPath: path.join(tmpDir, "missing.json"), staticPath }).weekly_classes[0].subject,
    "Static"
  );

  // 11. shouldSyncSchedule TTL / force / corrupt checks
  const missingSync = shouldSyncSchedule({ schedulePath: path.join(tmpDir, "none.json"), maxAgeHours: 20 });
  assert.strictEqual(missingSync.shouldSync, true);
  assert.strictEqual(missingSync.reason, "missing");

  const now = new Date("2026-12-16T01:00:00Z");
  const freshPath = path.join(tmpDir, "fresh.json");
  writeFileSync(
    freshPath,
    JSON.stringify({ updated_at: "2026-12-15T10:00:00Z", sync_status: "ok", fetched_weeks: 4, weekly_classes: [] }) // 15h old
  );
  const freshCheck = shouldSyncSchedule({ schedulePath: freshPath, maxAgeHours: 20, now });
  assert.strictEqual(freshCheck.shouldSync, false);
  assert.strictEqual(freshCheck.reason, "fresh");
  assert.strictEqual(shouldSyncSchedule({ schedulePath: freshPath, maxAgeHours: 20, force: true, now }).shouldSync, true);

  const stalePath = path.join(tmpDir, "stale.json");
  writeFileSync(
    stalePath,
    JSON.stringify({ updated_at: "2026-12-15T04:00:00Z", sync_status: "ok", fetched_weeks: 4, weekly_classes: [] }) // 21h old
  );
  const staleCheck = shouldSyncSchedule({ schedulePath: stalePath, maxAgeHours: 20, now });
  assert.strictEqual(staleCheck.shouldSync, true);
  assert.strictEqual(staleCheck.reason, "stale");

  assert.strictEqual(shouldSyncSchedule({ schedulePath: dynamicPath, maxAgeHours: 20, now }).reason, "invalid");

  // 11b. shouldSyncSchedule rejects legacy/broken empty cache, allows valid empty holiday cache
  const legacyEmptyPath = path.join(tmpDir, "legacy-empty.json");
  writeFileSync(legacyEmptyPath, JSON.stringify({ updated_at: "2026-12-15T20:00:00Z", weekly_classes: [] }));
  assert.strictEqual(shouldSyncSchedule({ schedulePath: legacyEmptyPath, maxAgeHours: 20, now }).reason, "invalid");

  const validHolidayPath = path.join(tmpDir, "holiday-empty.json");
  writeFileSync(
    validHolidayPath,
    JSON.stringify({
      updated_at: "2026-12-15T20:00:00Z",
      sync_status: "ok",
      fetched_weeks: 4,
      current_week_ok: true,
      weekly_classes: [],
    })
  );
  assert.strictEqual(shouldSyncSchedule({ schedulePath: validHolidayPath, maxAgeHours: 20, now }).shouldSync, false);

  // 11c. loadScheduleWithMeta states: dynamic_ok (holiday empty), fallback_static (legacy empty), dynamic_partial, dynamic_stale
  const holidayMeta = loadScheduleWithMeta("", { dynamicPath: validHolidayPath, staticPath, now });
  assert.strictEqual(holidayMeta.scheduleSource, "dynamic_ok");
  assert.strictEqual(holidayMeta.schedule.weekly_classes.length, 0);
  assert.strictEqual(holidayMeta.scheduleWarning, null);

  const legacyMeta = loadScheduleWithMeta("", { dynamicPath: legacyEmptyPath, staticPath, now });
  assert.strictEqual(legacyMeta.scheduleSource, "fallback_static");
  assert.strictEqual(legacyMeta.schedule.weekly_classes[0].subject, "Static");
  assert.ok(legacyMeta.scheduleWarning);

  const partialPath = path.join(tmpDir, "partial.json");
  writeFileSync(
    partialPath,
    JSON.stringify({
      updated_at: "2026-12-15T20:00:00Z",
      sync_status: "partial",
      fetched_weeks: 2,
      current_week_ok: false,
      weekly_classes: [{ subject: "Week2" }],
    })
  );
  const partialMeta = loadScheduleWithMeta("", { dynamicPath: partialPath, staticPath, now });
  assert.strictEqual(partialMeta.scheduleSource, "dynamic_partial");
  assert.ok(partialMeta.scheduleWarning);

  const staleDynamicPath = path.join(tmpDir, "stale-dynamic.json");
  writeFileSync(
    staleDynamicPath,
    JSON.stringify({
      updated_at: "2026-12-14T08:00:00Z", // 41h old vs now
      sync_status: "ok",
      fetched_weeks: 4,
      current_week_ok: true,
      weekly_classes: [{ subject: "OldDynamic" }],
    })
  );
  const staleMeta = loadScheduleWithMeta("", { dynamicPath: staleDynamicPath, staticPath, maxStaleHours: 36, now });
  assert.strictEqual(staleMeta.scheduleSource, "dynamic_stale");
  assert.ok(staleMeta.scheduleWarning);
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

// 12. buildWeekRequest & collectScheduleWeeks: sequential traversal + fetchedWeeks/currentWeekOk + login page
const reqSpec = buildWeekRequest("07/12/2026", "ASP.NET_SessionId=xyz");
assert.strictEqual(reqSpec.url, "https://sv.iuh.edu.vn/SinhVien/GetDanhSachLichTheoTuan");
assert.strictEqual(reqSpec.options.method, "POST");
assert.strictEqual(reqSpec.options.body, "pNgayHienTai=07%2F12%2F2026&pLoaiLich=0");
assert.strictEqual(reqSpec.options.headers.Origin, "https://sv.iuh.edu.vn");
assert.strictEqual(reqSpec.options.headers.Referer, "https://sv.iuh.edu.vn/lich-theo-tuan.html");
assert.strictEqual(reqSpec.options.headers["X-Requested-With"], "XMLHttpRequest");
assert.strictEqual(reqSpec.options.headers["Content-Type"], "application/x-www-form-urlencoded; charset=UTF-8");
assert.strictEqual(reqSpec.options.headers.Accept, "text/html, */*; q=0.01");
assert.ok(reqSpec.options.headers["Accept-Language"].includes("vi-VN"));
assert.strictEqual(reqSpec.options.headers.Cookie, "ASP.NET_SessionId=xyz");

const week1Html = fixtureWeekHtml;
const week3Html = fixtureWeekHtml
  .replace(/14\/12\/2026/g, "28/12/2026")
  .replace(/15\/12\/2026/g, "29/12/2026")
  .replace(/16\/12\/2026/g, "30/12/2026");

const seqRes = await collectScheduleWeeks({
  startDate: "14/12/2026",
  weeks: 3,
  sleepFn: async () => {},
  fetchWeek: async (d) => {
    if (d === "14/12/2026") return week1Html;
    if (d === "21/12/2026") return "<div>Chưa có lịch</div>";
    if (d === "28/12/2026") return week3Html;
    return "";
  },
});
assert.strictEqual(seqRes.sessionExpired, false);
assert.deepStrictEqual(seqRes.visitedWeeks, ["14/12/2026", "21/12/2026", "28/12/2026"]);
assert.strictEqual(seqRes.items.length, 6);
assert.strictEqual(seqRes.fetchedWeeks, 2);
assert.strictEqual(seqRes.currentWeekOk, true);
assert.strictEqual(seqRes.schedulesByWeek.length, 3);
assert.strictEqual(seqRes.schedulesByWeek[0].week_start, "2026-12-14");
assert.strictEqual(seqRes.schedulesByWeek[0].week_end, "2026-12-20");
assert.strictEqual(seqRes.schedulesByWeek[0].label, "14/12 - 20/12");
assert.strictEqual(seqRes.schedulesByWeek[0].has_table, true);
assert.strictEqual(seqRes.schedulesByWeek[0].classes.length, 3);
assert.strictEqual(seqRes.schedulesByWeek[1].has_table, false);
assert.strictEqual(seqRes.schedulesByWeek[1].classes.length, 0);

const missingWeek1Res = await collectScheduleWeeks({
  startDate: "14/12/2026",
  weeks: 2,
  currentWeekIndex: 0,
  sleepFn: async () => {},
  fetchWeek: async (d) => (d === "14/12/2026" ? "<div>Chưa có lịch</div>" : week3Html),
});
assert.strictEqual(missingWeek1Res.fetchedWeeks, 1);
assert.strictEqual(missingWeek1Res.currentWeekOk, false);

const offsetWeek1Res = await collectScheduleWeeks({
  startDate: "07/12/2026",
  weeks: 2,
  currentWeekIndex: 1,
  sleepFn: async () => {},
  fetchWeek: async (d) => (d === "07/12/2026" ? "<div>Chưa có lịch</div>" : week1Html),
});
assert.strictEqual(offsetWeek1Res.fetchedWeeks, 1);
assert.strictEqual(offsetWeek1Res.currentWeekOk, true);

assert.strictEqual(isLoginPageHtml(mockLoginHtml), true);
const expiredRes = await collectScheduleWeeks({
  startDate: "14/12/2026",
  weeks: 3,
  sleepFn: async () => {},
  fetchWeek: async () => mockLoginHtml,
});
assert.strictEqual(expiredRes.sessionExpired, true);
assert.strictEqual(expiredRes.failedWeek, "14/12/2026");

// 13. Phase 1: Optional Firebase + FCM error classification (UNREGISTERED vs INVALID_ARGUMENT)
assert.strictEqual(parseServiceAccount(""), null);
assert.strictEqual(parseServiceAccount(undefined), null);
assert.deepStrictEqual(
  classifyFcmError(404, { error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }),
  { shouldDeleteToken: true, code: "UNREGISTERED" }
);
assert.deepStrictEqual(
  classifyFcmError(400, { error: { status: "INVALID_ARGUMENT", details: [{ errorCode: "INVALID_ARGUMENT" }] } }),
  { shouldDeleteToken: false, code: "INVALID_ARGUMENT" }
);
assert.deepStrictEqual(
  classifyFcmError(500, { error: { status: "INTERNAL" } }),
  { shouldDeleteToken: false, code: "INTERNAL" }
);

const mockFcmResult = await sendFcmToTokens({
  tokens: ["tok-ok", "tok-unreg", "tok-bad-payload"],
  notification: { title: "Test", body: "Body" },
  data: { count: 2 },
  serviceAccount: { project_id: "demo-proj", client_email: "a@b.c", private_key: "k" },
  accessTokenOverride: "mock-oauth-token",
  fetchImpl: async (_url, init) => {
    const body = JSON.parse(init.body);
    const tok = body.message.token;
    if (tok === "tok-ok") return new Response(JSON.stringify({ name: "msg/1" }), { status: 200 });
    if (tok === "tok-unreg") {
      return new Response(
        JSON.stringify({ error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }),
        { status: 404 }
      );
    }
    return new Response(
      JSON.stringify({ error: { status: "INVALID_ARGUMENT", details: [{ errorCode: "INVALID_ARGUMENT" }] } }),
      { status: 400 }
    );
  },
});
assert.strictEqual(mockFcmResult.sent, 1);
assert.strictEqual(mockFcmResult.failed, 2);
assert.deepStrictEqual(mockFcmResult.deadTokens, ["tok-unreg"]);

// 14. Phase 1: F7 push filter (only push when >= 1 non-conflicting new event; FORCE_REPORT always pushes)
const conflictOnlyEv = { id: "10", title: "Trùng", isAvailable: true, conflictInfo: { isConflict: true } };
const freeEv = { id: "11", title: "Hội thảo AI", timeText: "08:00 - 10:00", isAvailable: true, conflictInfo: { isConflict: false } };
assert.strictEqual(buildFcmEventPushPayload([conflictOnlyEv], [conflictOnlyEv], { targetUrl, isForceReport: false }), null);

const f7Payload = buildFcmEventPushPayload([conflictOnlyEv, freeEv], [conflictOnlyEv, freeEv], {
  targetUrl,
  isForceReport: false,
});
assert.ok(f7Payload.notification.title.includes("1 sự kiện trống lịch mới"));
assert.ok(f7Payload.notification.body.includes("Hội thảo AI"));
assert.strictEqual(f7Payload.data.count, "1");

const forceFcmPayload = buildFcmEventPushPayload([], [conflictOnlyEv], { targetUrl, isForceReport: true });
assert.ok(forceFcmPayload.notification.title.includes("Báo cáo thủ công (1 sự kiện)"));

// 15. Phase 1: F4 cooldown (4h) & Supabase snapshot heartbeat (20m)
const baseMs = Date.parse("2026-12-16T08:00:00Z");
assert.strictEqual(canSendCooldownAlert(null, { nowMs: baseMs }), true);
assert.strictEqual(canSendCooldownAlert("2026-12-16T05:00:00Z", { nowMs: baseMs }), false); // 3h < 4h
assert.strictEqual(canSendCooldownAlert("2026-12-16T03:59:00Z", { nowMs: baseMs }), true); // > 4h
assert.strictEqual(canSendCooldownAlert("2026-12-16T07:55:00Z", { nowMs: baseMs, force: true }), true);
assert.strictEqual(ALERT_COOLDOWN_MS, 4 * 60 * 60 * 1000);

const snapA = { updated_at: "2026-12-16T08:00:00Z", session_ok: true, events: [freeEv], weekly_classes: [], buffer_minutes: 30 };
const snapB = { ...snapA, updated_at: "2026-12-16T08:05:00Z" };
const hashA = hashSnapshotContent(snapA);
const hashB = hashSnapshotContent(snapB);
assert.strictEqual(hashA, hashB);
assert.strictEqual(
  shouldUpsertSnapshot({ prevHash: hashA, nextHash: hashB, lastUpsertAt: "2026-12-16T07:50:00Z", nowMs: baseMs }),
  false
);
assert.strictEqual(
  shouldUpsertSnapshot({ prevHash: hashA, nextHash: hashB, lastUpsertAt: "2026-12-16T07:35:00Z", nowMs: baseMs }),
  true
);
assert.strictEqual(
  shouldUpsertSnapshot({ prevHash: hashA, nextHash: "other-hash", lastUpsertAt: "2026-12-16T07:59:00Z", nowMs: baseMs }),
  true
);

// 16. Phase 2: shouldAutoRegisterEvent (2-way user_config)
const freeFri = { isAvailable: true, vnDay: 6, conflictInfo: { isConflict: false } };
const busyFri = { isAvailable: true, vnDay: 6, conflictInfo: { isConflict: true } };
const closedFri = { isAvailable: false, vnDay: 6, conflictInfo: { isConflict: false } };
assert.strictEqual(shouldAutoRegisterEvent(freeFri, { auto_register_enabled: false, auto_register_days: [6] }), false);
assert.strictEqual(shouldAutoRegisterEvent(busyFri, { auto_register_enabled: true, auto_register_days: [6] }), false);
assert.strictEqual(shouldAutoRegisterEvent(closedFri, { auto_register_enabled: true, auto_register_days: [6] }), false);
assert.strictEqual(shouldAutoRegisterEvent(freeFri, { auto_register_enabled: true, auto_register_days: [2, 4] }), false);
assert.strictEqual(shouldAutoRegisterEvent(freeFri, { auto_register_enabled: true, auto_register_days: [6, 8] }), true);

// 17. Set-Cookie merge for fast-path session refresh
assert.strictEqual(
  mergeSetCookieHeaders("PHPSESSID=old123; theme=light", [
    "PHPSESSID=new456; Path=/; HttpOnly; Secure",
  ]),
  "PHPSESSID=new456; theme=light"
);
assert.strictEqual(
  mergeSetCookieHeaders("PHPSESSID=abc", [
    "token=a=b==; Path=/; SameSite=Lax",
    "uid=42; Path=/",
  ]),
  "PHPSESSID=abc; token=a=b==; uid=42"
);
assert.strictEqual(mergeSetCookieHeaders("PHPSESSID=abc", []), "PHPSESSID=abc");
assert.strictEqual(mergeSetCookieHeaders("PHPSESSID=abc", null), "PHPSESSID=abc");
assert.strictEqual(
  mergeSetCookieHeaders("PHPSESSID=abc; temp=1; gone=2", [
    "temp=deleted; Path=/",
    "gone=x; Max-Age=0; Path=/",
  ]),
  "PHPSESSID=abc"
);

// 18. Supabase bot_state schedule fallback
assert.strictEqual(resolveScheduleFromBotState(null), null);
assert.strictEqual(resolveScheduleFromBotState({ weekly_classes: [] }), null);
const sbFresh = resolveScheduleFromBotState(
  {
    schedule_updated_at: "2026-12-18T10:00:00Z",
    schedule_source: "dynamic_ok",
    buffer_minutes: 25,
    weekly_classes: [{ day: 2, start: "07:20", end: "09:50", subject: "Toán" }],
  },
  { now: new Date("2026-12-18T12:00:00Z"), maxStaleHours: 36 }
);
assert.strictEqual(sbFresh.scheduleSource, "dynamic_ok");
assert.strictEqual(sbFresh.schedule.buffer_minutes, 25);
assert.strictEqual(sbFresh.scheduleWarning, null);

const sbStale = resolveScheduleFromBotState(
  {
    schedule_updated_at: "2026-12-16T00:00:00Z",
    schedule_source: "dynamic_ok",
    weekly_classes: [{ day: 2, start: "07:20", end: "09:50", subject: "Toán" }],
  },
  { now: new Date("2026-12-18T12:00:00Z"), maxStaleHours: 36 }
);
assert.strictEqual(sbStale.scheduleSource, "dynamic_stale");
assert.ok(sbStale.scheduleWarning.includes("Supabase"));

const sbPartial = resolveScheduleFromBotState(
  {
    schedule_updated_at: "2026-12-18T10:00:00Z",
    schedule_source: "dynamic_partial",
    weekly_classes: [{ day: 2, start: "07:20", end: "09:50", subject: "Toán" }],
  },
  { now: new Date("2026-12-18T12:00:00Z"), maxStaleHours: 36 }
);
assert.strictEqual(sbPartial.scheduleSource, "dynamic_partial");
assert.ok(sbPartial.scheduleWarning);

// 19. Quiet Hours (00:00 - 06:29 VN)
assert.strictEqual(isQuietHoursVn(new Date("2026-12-01T16:59:00Z")), false); // 23:59 VN
assert.strictEqual(isQuietHoursVn(new Date("2026-12-01T17:00:00Z")), true);  // 00:00 VN
assert.strictEqual(isQuietHoursVn(new Date("2026-12-01T23:29:00Z")), true);  // 06:29 VN
assert.strictEqual(isQuietHoursVn(new Date("2026-12-01T23:30:00Z")), false); // 06:30 VN
assert.strictEqual(isQuietHoursVn(new Date("2026-12-01T00:00:00Z")), false); // 07:00 VN

// 20. Circuit Breaker: watcher (429 / 403 / fatal_auth / relogin backoff / transient / reset) & Retry-After
const brNow = Date.parse("2026-12-20T03:00:00Z");
assert.strictEqual(parseRetryAfterMs("120", brNow), 120_000);
assert.strictEqual(parseRetryAfterMs("18000", brNow), 18_000_000); // 5h > 4h
assert.strictEqual(parseRetryAfterMs("bad", brNow), 0);
assert.strictEqual(isFatalAuthMessage("Tài khoản đã bị khóa tạm thời"), true);
assert.strictEqual(isFatalAuthMessage("Network timeout"), false);

const wState = { consecutiveFailures: 0, reloginFailures: 0, cooldownUntil: null, cooldownReason: null };
const r429Default = applyWatcherBreaker({ ...wState }, { kind: "429", retryAfterMs: 60_000, nowMs: brNow });
assert.strictEqual(r429Default.cooldownMs, 4 * 3600_000);
assert.strictEqual(isCooldownActive(r429Default.state, brNow + 1000).active, true);

const r429Large = applyWatcherBreaker({ ...wState }, { kind: "429", retryAfterMs: 5 * 3600_000, nowMs: brNow });
assert.strictEqual(r429Large.cooldownMs, 5 * 3600_000);

const r403 = applyWatcherBreaker({ ...wState }, { kind: "403", reason: "HTTP 403", nowMs: brNow });
assert.strictEqual(r403.cooldownMs, 6 * 3600_000);

const rFatal = applyWatcherBreaker({ ...wState }, { kind: "fatal_auth", reason: "locked", nowMs: brNow });
assert.strictEqual(rFatal.cooldownMs, 6 * 3600_000);

const relogState = { ...wState };
const relog1 = applyWatcherBreaker(relogState, { kind: "relogin_failed", nowMs: brNow });
assert.strictEqual(relog1.cooldownMs, 30 * 60_000);
const relog2 = applyWatcherBreaker(relogState, { kind: "relogin_failed", nowMs: brNow });
assert.strictEqual(relog2.cooldownMs, 2 * 3600_000);

const transState = { ...wState };
assert.strictEqual(applyWatcherBreaker(transState, { kind: "transient", nowMs: brNow }).tripped, false);
assert.strictEqual(applyWatcherBreaker(transState, { kind: "transient", nowMs: brNow }).tripped, false);
const trans3 = applyWatcherBreaker(transState, { kind: "transient", nowMs: brNow });
assert.strictEqual(trans3.tripped, true);
assert.strictEqual(trans3.cooldownMs, 2 * 3600_000);

applyWatcherBreaker(transState, { kind: "reset" });
assert.strictEqual(transState.consecutiveFailures, 0);
assert.strictEqual(transState.cooldownUntil, null);
assert.strictEqual(isCooldownActive(transState, brNow).active, false);

// 21. Circuit Breaker: sync-schedule (403/fatal/relogin 6h, 429 4h, 2x transient 2h, reset)
const svState = { consecutiveFailures: 0, cooldownUntil: null, cooldownReason: null };
assert.strictEqual(applySvBreaker({ ...svState }, { kind: "403", nowMs: brNow }).cooldownMs, 6 * 3600_000);
assert.strictEqual(applySvBreaker({ ...svState }, { kind: "relogin_failed", nowMs: brNow }).cooldownMs, 6 * 3600_000);
assert.strictEqual(applySvBreaker({ ...svState }, { kind: "429", nowMs: brNow }).cooldownMs, 4 * 3600_000);
const svTrans = { ...svState };
assert.strictEqual(applySvBreaker(svTrans, { kind: "transient", nowMs: brNow }).tripped, false);
assert.strictEqual(applySvBreaker(svTrans, { kind: "transient", nowMs: brNow }).cooldownMs, 2 * 3600_000);
applySvBreaker(svTrans, { kind: "reset" });
assert.strictEqual(svTrans.consecutiveFailures, 0);
assert.strictEqual(svTrans.cooldownUntil, null);

// 22. Inter-week jitter (2500-5000ms) & 302 manual redirect + Set-Cookie callback
const sleepCalls = [];
const jitterRes = await collectScheduleWeeks({
  startDate: "14/12/2026",
  weeks: 4,
  sleepFn: async (ms) => {
    sleepCalls.push(ms);
  },
  fetchWeek: async () => week1Html,
});
assert.strictEqual(jitterRes.fetchedWeeks, 4);
assert.strictEqual(sleepCalls.length, 3);
for (const ms of sleepCalls) {
  assert.ok(ms >= 2500 && ms <= 5000, `Expected jitter in [2500, 5000], got ${ms}`);
}

let capturedRedirectOpt = "";
const redirFetch = await fetchWeekHtml("14/12/2026", "ASP.NET_SessionId=old", {
  fetchImpl: async (_url, init) => {
    capturedRedirectOpt = init.redirect;
    return new Response(null, {
      status: 302,
      headers: { location: "/sinh-vien-dang-nhap.html", "set-cookie": "ASP.NET_SessionId=new1; Path=/" },
    });
  },
});
assert.strictEqual(capturedRedirectOpt, "manual");
assert.strictEqual(redirFetch.redirectedToLogin, true);
assert.strictEqual(redirFetch.status, 302);
assert.ok(redirFetch.setCookies.length >= 1);

const capturedCookies = [];
const redirCollect = await collectScheduleWeeks({
  startDate: "14/12/2026",
  weeks: 4,
  sleepFn: async () => {},
  onSetCookies: (sc) => capturedCookies.push(...sc),
  fetchWeek: async () => redirFetch,
});
assert.strictEqual(redirCollect.sessionExpired, true);
assert.strictEqual(redirCollect.visitedWeeks.length, 1);
assert.ok(capturedCookies.length >= 1);

// 23. Standardized Chrome/131 + Sec-Fetch-* headers & cookie precedence & FORCE_RELOGIN
assert.ok(reqSpec.options.headers["User-Agent"].includes("Chrome/131.0.0.0"));
assert.strictEqual(reqSpec.options.headers["Sec-Fetch-Dest"], "empty");
assert.strictEqual(reqSpec.options.headers["Sec-Fetch-Mode"], "cors");
assert.strictEqual(reqSpec.options.headers["Sec-Fetch-Site"], "same-origin");

const watcherHdrs = buildWatcherRequestHeaders("https://doantn.iuh.edu.vn/custom", "PHPSESSID=abc");
assert.ok(watcherHdrs["User-Agent"].includes("Chrome/131.0.0.0"));
assert.strictEqual(watcherHdrs.Referer, "https://doantn.iuh.edu.vn/custom");
assert.strictEqual(watcherHdrs["Sec-Fetch-Dest"], "document");
assert.strictEqual(watcherHdrs["Sec-Fetch-Mode"], "navigate");
assert.strictEqual(watcherHdrs["Sec-Fetch-Site"], "same-origin");
assert.strictEqual(watcherHdrs["Upgrade-Insecure-Requests"], "1");

const tmpCookieDir = mkdtempSync(path.join(os.tmpdir(), "iuh-sv-cookie-"));
try {
  const cookiePath = path.join(tmpCookieDir, "sv-cookie.txt");
  writeFileSync(cookiePath, "ASP.NET_SessionId=from-cache\n");
  assert.strictEqual(
    loadInitialSvCookie({ env: { SV_IUH_COOKIE: "ASP.NET_SessionId=from-env" }, cookieFile: cookiePath }),
    "ASP.NET_SessionId=from-cache"
  );
  assert.strictEqual(
    loadInitialSvCookie({ env: { SV_IUH_COOKIE: "ASP.NET_SessionId=from-env" }, cookieFile: path.join(tmpCookieDir, "none.txt") }),
    "ASP.NET_SessionId=from-env"
  );
} finally {
  rmSync(tmpCookieDir, { recursive: true, force: true });
}

assert.strictEqual(shouldSkipInitialFetch({ forceRelogin: true, skipPlaywright: false, hasCredentials: true }), true);
assert.strictEqual(shouldSkipInitialFetch({ forceRelogin: true, skipPlaywright: true, hasCredentials: true }), false);
assert.strictEqual(shouldSkipInitialFetch({ forceRelogin: false, skipPlaywright: false, hasCredentials: true }), false);

console.log("All checks passed!");
