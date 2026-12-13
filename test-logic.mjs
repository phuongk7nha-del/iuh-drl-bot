import assert from "node:assert";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseModalDetails,
  findScheduleConflict,
  findRegisterControl,
  extractAllEvents,
  buildDiscordEmbedPayload,
  loadSchedule,
  isQuietHoursVn,
  isEligibleEvent,
  hasSignificantSlotChange,
} from "./watcher.mjs";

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

// 5. loadSchedule: env var priority, safe error, and local file fallback
const fromEnv = loadSchedule(JSON.stringify({ buffer_minutes: 15, weekly_classes: [] }));
assert.strictEqual(fromEnv.buffer_minutes, 15);
assert.throws(
  () => loadSchedule("{bad-secret-json"),
  (err) => err.message === "SCHEDULE_JSON không phải JSON hợp lệ" && !err.message.includes("bad-secret")
);
assert.strictEqual(loadSchedule("").buffer_minutes, schedule.buffer_minutes);

// 6. isQuietHoursVn boundaries (01:00 - 06:59 GMT+7 = 18:00 - 23:59 UTC)
assert.strictEqual(isQuietHoursVn(new Date("2026-12-01T00:00:00Z")), false); // 07:00 VN
assert.strictEqual(isQuietHoursVn(new Date("2026-12-01T16:59:00Z")), false); // 23:59 VN
assert.strictEqual(isQuietHoursVn(new Date("2026-12-01T17:00:00Z")), false); // 00:00 VN
assert.strictEqual(isQuietHoursVn(new Date("2026-12-01T17:59:00Z")), false); // 00:59 VN
assert.strictEqual(isQuietHoursVn(new Date("2026-12-01T18:00:00Z")), true);  // 01:00 VN
assert.strictEqual(isQuietHoursVn(new Date("2026-12-01T23:59:00Z")), true);  // 06:59 VN

// 7. isEligibleEvent checks
assert.strictEqual(isEligibleEvent(activeRes.events[0]), true);
assert.strictEqual(isEligibleEvent(conflictRes.events[0]), false);
assert.strictEqual(isEligibleEvent(sampleRes.events[0]), false);
assert.strictEqual(
  isEligibleEvent({ isAvailable: true, conflictInfo: { isConflict: false }, slots: { registered: 50, total: 50, remaining: 0 } }),
  false
);
assert.strictEqual(
  isEligibleEvent({ isAvailable: true, conflictInfo: { isConflict: false }, slots: null }),
  true
);

// 8. hasSignificantSlotChange checks
assert.strictEqual(hasSignificantSlotChange(250, { registered: 0, total: 250, remaining: 250 }), false);
assert.strictEqual(hasSignificantSlotChange(250, { registered: 5, total: 250, remaining: 245 }), false);
assert.strictEqual(hasSignificantSlotChange(250, { registered: 50, total: 250, remaining: 200 }), true);
assert.strictEqual(hasSignificantSlotChange(15, { registered: 40, total: 50, remaining: 10 }), true);
assert.strictEqual(hasSignificantSlotChange(0, { registered: 47, total: 50, remaining: 3 }), true);
assert.strictEqual(hasSignificantSlotChange(undefined, { registered: 47, total: 50, remaining: 3 }), false);
assert.strictEqual(hasSignificantSlotChange(5, null), false);

// 9. Discord Embed with changedSlotsMap
const slotChangePayload = buildDiscordEmbedPayload([activeRes.events[0]], {
  changedSlotsMap: new Map([["4343", 20]]),
  targetUrl,
  isForceReport: false,
});
assert.ok(slotChangePayload.embeds[0].title.includes("thay đổi slot"));
assert.ok(slotChangePayload.embeds[0].fields[0].name.startsWith("🔄 "));
assert.ok(slotChangePayload.embeds[0].fields[0].value.includes("trước: 20"));

console.log("All checks passed!");
