const NOTIF_ICON =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function notifyUser(title, message) {
  chrome.notifications.create({
    type: "basic",
    iconUrl: NOTIF_ICON,
    title,
    message,
  });
}

function getAuthToken() {
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken({ interactive: true }, (token) => {
      if (chrome.runtime.lastError || !token) {
        reject(new Error(chrome.runtime.lastError?.message || "Không lấy được OAuth token"));
        return;
      }
      resolve(token);
    });
  });
}

async function sendDiscordWebhook(event) {
  const { discordWebhookUrl = "" } = await chrome.storage.local.get("discordWebhookUrl");
  const url = discordWebhookUrl.trim();
  if (!url) return { ok: false, error: "Chưa cấu hình Discord Webhook URL" };
  if (!url.startsWith("https://discord.com/api/webhooks/")) {
    return { ok: false, error: "Discord Webhook URL không hợp lệ" };
  }

  const content = [
    "**[IUH ĐRL] Sự kiện mới hợp lệ (không trùng lịch)**",
    `- **Sự kiện:** ${event.title}`,
    `- **Thời gian:** ${event.timeText}`,
    `- **Địa điểm:** ${event.location || "Không rõ"}`,
    `- **Link:** ${event.pageUrl}`,
  ].join("\n");

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  });

  if (!res.ok) {
    throw new Error(`Discord HTTP ${res.status}`);
  }
  return { ok: true };
}

async function createCalendarEvent(event) {
  const { calendarCreatedIds = [] } = await chrome.storage.local.get("calendarCreatedIds");
  if (calendarCreatedIds.includes(event.id)) {
    return { ok: true, skipped: true };
  }

  const token = await getAuthToken();
  const body = {
    summary: event.title,
    location: event.location || "",
    description: event.pageUrl ? `Đăng ký tại: ${event.pageUrl}` : "",
    start: { dateTime: event.startIso, timeZone: "Asia/Ho_Chi_Minh" },
    end: { dateTime: event.endIso, timeZone: "Asia/Ho_Chi_Minh" },
    reminders: {
      useDefault: false,
      overrides: [
        { method: "popup", minutes: 60 },
        { method: "popup", minutes: 15 },
      ],
    },
  };

  const res = await fetch(
    "https://www.googleapis.com/calendar/v3/calendars/primary/events",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }
  );

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Calendar API HTTP ${res.status}: ${detail.slice(0, 120)}`);
  }

  calendarCreatedIds.push(event.id);
  await chrome.storage.local.set({ calendarCreatedIds });
  notifyUser("Đã tạo lịch nhắc ĐRL", `${event.title} (${event.timeText})`);
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "NOTIFY_DISCORD") {
    sendDiscordWebhook(msg.event)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg?.type === "CREATE_CALENDAR_EVENT") {
    createCalendarEvent(msg.event)
      .then(sendResponse)
      .catch((err) => {
        notifyUser("Lỗi tạo Google Calendar", err.message);
        sendResponse({ ok: false, error: err.message });
      });
    return true;
  }

  return false;
});
