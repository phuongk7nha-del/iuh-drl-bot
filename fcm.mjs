import { createSign } from "node:crypto";

const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";

let cachedAccessToken = null;
let cachedTokenExpiryMs = 0;

function toBase64Url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function parseServiceAccount(raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  const text = String(raw || "").trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON không phải JSON hợp lệ");
  }
  if (!parsed?.project_id || !parsed?.client_email || !parsed?.private_key) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON thiếu project_id, client_email hoặc private_key");
  }
  return parsed;
}

export function createSignedJwt(serviceAccount, nowSec = Math.floor(Date.now() / 1000)) {
  const tokenUri = serviceAccount.token_uri || DEFAULT_TOKEN_URI;
  const header = toBase64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = toBase64Url(
    JSON.stringify({
      iss: serviceAccount.client_email,
      sub: serviceAccount.client_email,
      aud: tokenUri,
      scope: FCM_SCOPE,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );
  const signingInput = `${header}.${payload}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = toBase64Url(signer.sign(serviceAccount.private_key));
  return `${signingInput}.${signature}`;
}

export async function getAccessToken(serviceAccount, { fetchImpl = fetch } = {}) {
  const nowMs = Date.now();
  if (cachedAccessToken && nowMs < cachedTokenExpiryMs - 60_000) {
    return cachedAccessToken;
  }

  const tokenUri = serviceAccount.token_uri || DEFAULT_TOKEN_URI;
  const assertion = createSignedJwt(serviceAccount, Math.floor(nowMs / 1000));
  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });

  const res = await fetchImpl(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`OAuth2 token HTTP ${res.status}: ${detail.slice(0, 140)}`);
  }

  const data = await res.json();
  if (!data?.access_token) {
    throw new Error("OAuth2 response thiếu access_token");
  }
  const expiresInSec = Number(data.expires_in) || 3600;
  cachedAccessToken = data.access_token;
  cachedTokenExpiryMs = nowMs + expiresInSec * 1000;
  return cachedAccessToken;
}

export function classifyFcmError(status, bodyJson) {
  const details = Array.isArray(bodyJson?.error?.details) ? bodyJson.error.details : [];
  const fcmDetail = details.find((d) => typeof d?.errorCode === "string");
  const errorCode = fcmDetail?.errorCode || "";
  const errorStatus = bodyJson?.error?.status || "";

  if (errorCode === "UNREGISTERED") {
    return { shouldDeleteToken: true, code: "UNREGISTERED" };
  }
  if (errorCode === "INVALID_ARGUMENT" || errorStatus === "INVALID_ARGUMENT" || status === 400) {
    return { shouldDeleteToken: false, code: "INVALID_ARGUMENT" };
  }
  return {
    shouldDeleteToken: false,
    code: errorCode || errorStatus || `HTTP_${status}`,
  };
}

function stringifyData(data = {}) {
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined && v !== null) {
      out[k] = String(v);
    }
  }
  return out;
}

export async function sendFcmToTokens({
  tokens,
  notification,
  data = {},
  serviceAccount,
  fetchImpl = fetch,
  accessTokenOverride,
} = {}) {
  if (!serviceAccount || !Array.isArray(tokens) || tokens.length === 0) {
    return { sent: 0, failed: 0, deadTokens: [] };
  }

  const accessToken = accessTokenOverride || (await getAccessToken(serviceAccount, { fetchImpl }));
  const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(serviceAccount.project_id)}/messages:send`;
  const stringData = stringifyData(data);

  let sent = 0;
  let failed = 0;
  const deadTokens = [];

  for (const token of tokens) {
    const cleaned = String(token || "").trim();
    if (!cleaned) continue;

    try {
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          message: {
            token: cleaned,
            notification,
            data: stringData,
            android: { priority: "high" },
          },
        }),
      });

      if (res.ok) {
        sent += 1;
        continue;
      }

      failed += 1;
      const errBody = await res.json().catch(() => ({}));
      const classified = classifyFcmError(res.status, errBody);
      if (classified.shouldDeleteToken) {
        deadTokens.push(cleaned);
      } else {
        console.warn(`[fcm] Gửi thất bại (${classified.code}), giữ lại token.`);
      }
    } catch (err) {
      failed += 1;
      console.warn("[fcm] Lỗi kết nối FCM:", err?.message || "unknown");
    }
  }

  return { sent, failed, deadTokens };
}

export function buildFcmEventPushPayload(newEvents, allOpenEvents, { targetUrl, isForceReport = false } = {}) {
  if (isForceReport) {
    const openCount = Array.isArray(allOpenEvents) ? allOpenEvents.length : 0;
    const freeCount = (allOpenEvents || []).filter((ev) => ev.isAvailable && !ev.conflictInfo?.isConflict).length;
    return {
      notification: {
        title: `📋 IUH ĐRL — Báo cáo thủ công (${openCount} sự kiện)`,
        body: freeCount > 0 ? `Có ${freeCount} sự kiện trống lịch phù hợp.` : "Mở app để xem danh sách chi tiết.",
      },
      data: {
        type: "force_report",
        count: String(openCount),
        freeCount: String(freeCount),
        targetUrl: targetUrl || "",
      },
    };
  }

  const freeNew = (newEvents || []).filter((ev) => !ev.conflictInfo?.isConflict);
  if (freeNew.length === 0) {
    return null;
  }

  const first = freeNew[0];
  const title =
    freeNew.length === 1
      ? `📢 IUH ĐRL — 1 sự kiện trống lịch mới`
      : `📢 IUH ĐRL — ${freeNew.length} sự kiện trống lịch mới`;
  const body =
    freeNew.length === 1
      ? `${first.title}${first.timeText ? ` (${first.timeText})` : ""}`
      : `Ưu tiên: ${first.title} (+${freeNew.length - 1} sự kiện khác)`;

  return {
    notification: { title, body },
    data: {
      type: "new_events",
      count: String(freeNew.length),
      eventId: String(first.id || ""),
      targetUrl: targetUrl || "",
    },
  };
}
