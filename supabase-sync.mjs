import { createHash } from "node:crypto";

function getSupabaseConfig(env = process.env) {
  const url = String(env?.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const key = String(env?.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  return { url, key };
}

export function isSupabaseConfigured(env = process.env) {
  const { url, key } = getSupabaseConfig(env);
  return Boolean(url && key);
}

function buildAuthHeaders(key, extra = {}) {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    ...extra,
  };
}

export function hashSnapshotContent(snapshot) {
  const content = {
    schedule_source: snapshot?.schedule_source ?? null,
    schedule_warning: snapshot?.schedule_warning ?? null,
    session_ok: Boolean(snapshot?.session_ok),
    events: Array.isArray(snapshot?.events) ? snapshot.events : [],
    weekly_classes: Array.isArray(snapshot?.weekly_classes) ? snapshot.weekly_classes : [],
    schedules_by_week: Array.isArray(snapshot?.schedules_by_week) ? snapshot.schedules_by_week : [],
    buffer_minutes: Number(snapshot?.buffer_minutes ?? 30),
  };
  return createHash("sha256").update(JSON.stringify(content)).digest("hex");
}

export function shouldUpsertSnapshot({
  prevHash,
  nextHash,
  lastUpsertAt,
  force = false,
  heartbeatMs = 20 * 60 * 1000,
  nowMs = Date.now(),
}) {
  if (force) return true;
  if (!prevHash || prevHash !== nextHash) return true;
  if (!lastUpsertAt) return true;
  const lastMs = Date.parse(lastUpsertAt);
  if (!Number.isFinite(lastMs)) return true;
  return nowMs - lastMs >= heartbeatMs;
}

export async function upsertBotState(snapshot, { env = process.env, fetchImpl = fetch } = {}) {
  const { url, key } = getSupabaseConfig(env);
  if (!url || !key) return { ok: false, skipped: true };

  try {
    const res = await fetchImpl(`${url}/rest/v1/bot_state?on_conflict=id`, {
      method: "POST",
      headers: buildAuthHeaders(key, {
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      }),
      body: JSON.stringify([
        {
          id: "default",
          snapshot,
          updated_at: snapshot?.updated_at || new Date().toISOString(),
        },
      ]),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      return { ok: false, error: `Supabase HTTP ${res.status}: ${detail.slice(0, 140)}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || "Supabase upsert error" };
  }
}

export async function fetchBotState({ env = process.env, fetchImpl = fetch } = {}) {
  const { url, key } = getSupabaseConfig(env);
  if (!url || !key) return { ok: false, skipped: true, snapshot: null };

  try {
    const res = await fetchImpl(`${url}/rest/v1/bot_state?id=eq.default&select=snapshot,updated_at&limit=1`, {
      method: "GET",
      headers: buildAuthHeaders(key),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      return { ok: false, snapshot: null, error: `Supabase HTTP ${res.status}: ${detail.slice(0, 140)}` };
    }
    const rows = await res.json();
    const row = Array.isArray(rows) ? rows[0] : null;
    return { ok: true, snapshot: row?.snapshot || null, updatedAt: row?.updated_at || null };
  } catch (err) {
    return { ok: false, snapshot: null, error: err?.message || "Supabase fetch bot_state error" };
  }
}

export async function fetchDeviceTokens({ env = process.env, fetchImpl = fetch } = {}) {
  const { url, key } = getSupabaseConfig(env);
  if (!url || !key) return { ok: false, skipped: true, tokens: [] };

  try {
    const res = await fetchImpl(`${url}/rest/v1/device_tokens?select=token,platform`, {
      method: "GET",
      headers: buildAuthHeaders(key),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      return { ok: false, tokens: [], error: `Supabase HTTP ${res.status}: ${detail.slice(0, 140)}` };
    }
    const rows = await res.json();
    const tokens = Array.isArray(rows)
      ? rows.map((r) => String(r?.token || "").trim()).filter(Boolean)
      : [];
    return { ok: true, tokens };
  } catch (err) {
    return { ok: false, tokens: [], error: err?.message || "Supabase fetch tokens error" };
  }
}

export async function deleteDeviceTokens(tokens, { env = process.env, fetchImpl = fetch } = {}) {
  const { url, key } = getSupabaseConfig(env);
  if (!url || !key || !Array.isArray(tokens) || tokens.length === 0) {
    return { ok: false, skipped: true, deleted: 0 };
  }

  let deleted = 0;
  try {
    for (const token of tokens) {
      const cleaned = String(token || "").trim();
      if (!cleaned) continue;
      const res = await fetchImpl(`${url}/rest/v1/device_tokens?token=eq.${encodeURIComponent(cleaned)}`, {
        method: "DELETE",
        headers: buildAuthHeaders(key),
      });
      if (res.ok) deleted += 1;
    }
    return { ok: true, deleted };
  } catch (err) {
    return { ok: false, deleted, error: err?.message || "Supabase delete tokens error" };
  }
}

const DEFAULT_USER_CONFIG = {
  auto_register_enabled: false,
  auto_register_days: [],
  buffer_minutes: null,
};

export async function fetchUserConfig({ env = process.env, fetchImpl = fetch } = {}) {
  const { url, key } = getSupabaseConfig(env);
  if (!url || !key) return { ok: false, skipped: true, config: { ...DEFAULT_USER_CONFIG } };

  try {
    const res = await fetchImpl(
      `${url}/rest/v1/user_config?select=auto_register_enabled,auto_register_days,buffer_minutes&limit=1`,
      {
        method: "GET",
        headers: buildAuthHeaders(key),
      }
    );
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      return {
        ok: false,
        config: { ...DEFAULT_USER_CONFIG },
        error: `Supabase HTTP ${res.status}: ${detail.slice(0, 140)}`,
      };
    }
    const rows = await res.json();
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return { ok: true, config: { ...DEFAULT_USER_CONFIG } };

    const days = Array.isArray(row.auto_register_days)
      ? row.auto_register_days.map(Number).filter((d) => Number.isInteger(d) && d >= 2 && d <= 8)
      : [];
    const buf = Number(row.buffer_minutes);
    return {
      ok: true,
      config: {
        auto_register_enabled: Boolean(row.auto_register_enabled),
        auto_register_days: days,
        buffer_minutes: Number.isFinite(buf) && buf >= 0 ? buf : null,
      },
    };
  } catch (err) {
    return {
      ok: false,
      config: { ...DEFAULT_USER_CONFIG },
      error: err?.message || "Supabase fetch user_config error",
    };
  }
}
