const BOT_DISABLED = true;
const EXCLUDED_KEYWORDS = ["đã đủ số lượng", "hết hạn", "đã đăng ký"];

function pad2(n) {
  return String(n).padStart(2, "0");
}

function parseTimeStr(str) {
  const m = String(str).match(/(\d{1,2})\s*[h:]\s*(\d{2})/i);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function parseModalDetails(modalText) {
  if (!modalText) return null;
  const timeMatch = modalText.match(
    /(\d{1,2})\s*[h:]\s*(\d{2})\s*[-–]\s*(\d{1,2})\s*[h:]\s*(\d{2})[\s\S]*?(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})/i
  );
  if (!timeMatch) return null;

  const [, sh, sm, eh, em, d, mo, y] = timeMatch.map(Number);
  if (sh > 23 || eh > 23 || sm > 59 || em > 59 || mo < 1 || mo > 12 || d < 1 || d > 31) {
    return null;
  }

  const dateObj = new Date(y, mo - 1, d);
  const vnDay = dateObj.getDay() === 0 ? 8 : dateObj.getDay() + 1;
  const dateIso = `${y}-${pad2(mo)}-${pad2(d)}`;
  const locMatch = modalText.match(/Địa điểm:\s*([^\r\n]+)/i);

  return {
    startMin: sh * 60 + sm,
    endMin: eh * 60 + em,
    vnDay,
    eventDate: dateIso,
    startIso: `${dateIso}T${pad2(sh)}:${pad2(sm)}:00+07:00`,
    endIso: `${dateIso}T${pad2(eh)}:${pad2(em)}:00+07:00`,
    timeText: `${pad2(sh)}:${pad2(sm)} - ${pad2(eh)}:${pad2(em)} ngày ${pad2(d)}/${pad2(mo)}/${y}`,
    location: locMatch ? locMatch[1].trim() : "",
  };
}

function findScheduleConflict(eventTime, schedule) {
  const buffer = Number(schedule?.buffer_minutes) || 0;
  const evStart = eventTime.startMin - buffer;
  const evEnd = eventTime.endMin + buffer;
  const eventDate = eventTime.eventDate || (eventTime.startIso ? eventTime.startIso.slice(0, 10) : "");

  for (const cls of schedule?.weekly_classes || []) {
    if (cls.day !== eventTime.vnDay) continue;
    if (eventDate && cls.start_date && eventDate < cls.start_date) continue;
    if (eventDate && cls.end_date && eventDate > cls.end_date) continue;
    const clsStart = parseTimeStr(cls.start);
    const clsEnd = parseTimeStr(cls.end);
    if (clsStart === null || clsEnd === null) continue;
    if (evStart < clsEnd && evEnd > clsStart) return cls;
  }
  return null;
}

// shortcut: heuristic selector for td[5] register control, update once live IUH active-button HTML is inspected
function findRegisterControl(cell) {
  if (!cell) return null;
  const candidates = Array.from(
    cell.querySelectorAll('a, button, input[type="button"], input[type="submit"]')
  );
  const getLabel = (el) =>
    (el.tagName === "INPUT" ? el.value : el.textContent || "").trim().toLowerCase();
  const isExcluded = (txt) => EXCLUDED_KEYWORDS.some((kw) => txt.includes(kw));

  const explicit = candidates.find((el) => {
    const lbl = getLabel(el);
    return lbl.includes("đăng ký") && !isExcluded(lbl);
  });
  if (explicit) return explicit;

  return (
    candidates.find((el) => {
      const lbl = getLabel(el);
      return lbl.length > 0 && !isExcluded(lbl);
    }) || null
  );
}

function createBadge(text, bgColor) {
  const span = document.createElement("span");
  span.className = "iuh-drl-badge";
  span.textContent = text;
  span.style.cssText = `display:inline-block;margin-top:4px;padding:2px 6px;border-radius:4px;font-size:11px;font-weight:600;color:#fff;background:${bgColor};`;
  return span;
}

function upsertLog(logs, entry) {
  const next = logs.filter((item) => item.id !== entry.id);
  next.unshift({ ...entry, updatedAt: new Date().toLocaleString("vi-VN") });
  return next.slice(0, 50);
}

async function scanPage() {
  if (BOT_DISABLED) return;
  const rows = document.querySelectorAll("table.tblDoanvien tbody tr");
  if (!rows.length) return;

  const schedule = await fetch(chrome.runtime.getURL("schedule.json")).then((r) => r.json());
  const state = await chrome.storage.local.get({
    notifiedIds: [],
    registeredIds: [],
    eventLogs: [],
  });

  let { notifiedIds, registeredIds, eventLogs } = state;

  for (const row of rows) {
    const tds = row.querySelectorAll("td");
    if (tds.length < 6) continue;

    const titleLink = tds[1].querySelector("a[data-target]") || tds[1].querySelector("a");
    const title = (titleLink?.textContent || tds[1].textContent || "").trim();
    const modalSelector = titleLink?.getAttribute("data-target") || "";
    const eventId = modalSelector.match(/(\d+)/)?.[1] || title;
    const modalEl = modalSelector ? document.querySelector(modalSelector) : null;
    const modalBody = modalEl?.querySelector(".modal-body");
    const modalText = modalBody ? modalBody.innerText || modalBody.textContent : "";

    const details = parseModalDetails(modalText);
    if (!details) {
      eventLogs = upsertLog(eventLogs, {
        id: eventId,
        title,
        timeText: "Không rõ thời gian",
        status: "BỎ QUA (LỖI PARSE)",
      });
      continue;
    }

    const eventData = {
      id: eventId,
      title,
      pageUrl: window.location.href,
      ...details,
    };

    const actionCell = tds[5];
    const conflict = findScheduleConflict(details, schedule);
    if (conflict) {
      row.style.outline = "2px solid #dc2626";
      row.style.backgroundColor = "#fef2f2";
      if (!actionCell.querySelector(".iuh-drl-badge")) {
        actionCell.appendChild(document.createElement("br"));
        actionCell.appendChild(createBadge(`TRÙNG LỊCH: ${conflict.subject}`, "#dc2626"));
      }
      eventLogs = upsertLog(eventLogs, {
        id: eventId,
        title,
        timeText: details.timeText,
        status: `TRÙNG LỊCH (${conflict.subject})`,
      });
      continue;
    }

    const registerControl = findRegisterControl(actionCell);
    if (!registerControl) {
      const rawStatus = (actionCell.textContent || "").trim() || "Không khả dụng";
      eventLogs = upsertLog(eventLogs, {
        id: eventId,
        title,
        timeText: details.timeText,
        status: rawStatus,
      });
      continue;
    }

    // Valid, non-conflicting, registerable event
    row.style.outline = "2px solid #16a34a";
    row.style.backgroundColor = "#f0fdf4";

    if (!notifiedIds.includes(eventId)) {
      const res = await chrome.runtime
        .sendMessage({ type: "NOTIFY_DISCORD", event: eventData })
        .catch(() => ({ ok: false }));
      if (res?.ok) {
        notifiedIds = [...notifiedIds, eventId];
        await chrome.storage.local.set({ notifiedIds });
      }
    }

    if (registeredIds.includes(eventId)) {
      if (!actionCell.querySelector(".iuh-drl-badge")) {
        actionCell.appendChild(document.createElement("br"));
        actionCell.appendChild(createBadge("ĐÃ XÁC NHẬN ĐĂNG KÝ", "#0284c7"));
      }
      eventLogs = upsertLog(eventLogs, {
        id: eventId,
        title,
        timeText: details.timeText,
        status: "ĐÃ ĐĂNG KÝ",
      });
      continue;
    }

    if (!actionCell.querySelector(".iuh-drl-confirm-btn")) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "iuh-drl-confirm-btn";
      btn.textContent = "Xác nhận đăng ký";
      btn.style.cssText =
        "display:inline-block;margin-top:6px;padding:4px 10px;border:none;border-radius:4px;background:#16a34a;color:#fff;font-weight:600;font-size:12px;cursor:pointer;";

      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.textContent = "Đang đăng ký...";

        const cur = await chrome.storage.local.get({ registeredIds: [], eventLogs: [] });
        const nextReg = cur.registeredIds.includes(eventId)
          ? cur.registeredIds
          : [...cur.registeredIds, eventId];
        const nextLogs = upsertLog(cur.eventLogs, {
          id: eventId,
          title,
          timeText: details.timeText,
          status: "ĐÃ XÁC NHẬN ĐĂNG KÝ",
        });
        await chrome.storage.local.set({ registeredIds: nextReg, eventLogs: nextLogs });

        // Dispatch before clicking original control in case it triggers page navigation
        chrome.runtime.sendMessage({ type: "CREATE_CALENDAR_EVENT", event: eventData });
        registerControl.click();
        btn.textContent = "Đã xác nhận";
        btn.style.backgroundColor = "#0284c7";
      });

      actionCell.appendChild(document.createElement("br"));
      actionCell.appendChild(btn);
    }

    eventLogs = upsertLog(eventLogs, {
      id: eventId,
      title,
      timeText: details.timeText,
      status: "HỢP LỆ (CHỜ XÁC NHẬN)",
    });
  }

  await chrome.storage.local.set({ eventLogs });
}

if (!BOT_DISABLED && typeof document !== "undefined" && typeof chrome !== "undefined" && chrome.storage) {
  scanPage().catch((err) => console.error("[IUH ĐRL Assistant]", err));
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { parseTimeStr, parseModalDetails, findScheduleConflict, findRegisterControl };
}
