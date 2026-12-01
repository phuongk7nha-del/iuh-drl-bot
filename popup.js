const webhookInput = document.getElementById("webhookInput");
const saveBtn = document.getElementById("saveBtn");
const saveMsg = document.getElementById("saveMsg");
const logList = document.getElementById("logList");
const clearLogsBtn = document.getElementById("clearLogsBtn");

function renderLogs(logs) {
  logList.textContent = "";
  if (!logs.length) {
    const empty = document.createElement("li");
    empty.className = "log-item log-meta";
    empty.textContent = "Chưa có sự kiện nào được quét.";
    logList.appendChild(empty);
    return;
  }

  for (const item of logs) {
    const li = document.createElement("li");
    li.className = "log-item";

    const title = document.createElement("div");
    title.className = "log-title";
    title.textContent = item.title;

    const meta = document.createElement("div");
    meta.className = "log-meta";
    meta.textContent = `${item.timeText} • ${item.updatedAt || ""}`;

    const status = document.createElement("div");
    status.className = "log-status";
    status.textContent = item.status;
    if (item.status.startsWith("TRÙNG")) status.style.color = "#dc2626";
    else if (item.status.startsWith("HỢP LỆ") || item.status.startsWith("ĐÃ")) {
      status.style.color = "#16a34a";
    }

    li.append(title, meta, status);
    logList.appendChild(li);
  }
}

async function init() {
  const { discordWebhookUrl = "", eventLogs = [] } = await chrome.storage.local.get({
    discordWebhookUrl: "",
    eventLogs: [],
  });
  webhookInput.value = discordWebhookUrl;
  renderLogs(eventLogs);
}

saveBtn.addEventListener("click", async () => {
  const url = webhookInput.value.trim();
  if (url && !url.startsWith("https://discord.com/api/webhooks/")) {
    saveMsg.style.color = "#dc2626";
    saveMsg.textContent = "URL phải bắt đầu bằng https://discord.com/api/webhooks/";
    return;
  }
  await chrome.storage.local.set({ discordWebhookUrl: url });
  saveMsg.style.color = "#16a34a";
  saveMsg.textContent = url ? "Đã lưu Webhook URL." : "Đã xóa Webhook URL.";
});

clearLogsBtn.addEventListener("click", async () => {
  await chrome.storage.local.set({ eventLogs: [] });
  renderLogs([]);
});

init();
