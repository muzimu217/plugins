// Fetch the real Doubao account nickname.
//
// The desktop app shows whatever the host stores as `name` / `accountId` on the
// auth entry. Our old code synthesized `豆包 <8-hex-of-fingerprint>`, which is a
// random-looking code — not the name the user set on Doubao. The user noticed
// exactly that.
//
// The real name lives at `https://accounts.doubao.com/passport/account/info/v2/`
// (NOT www.doubao.com — that host answers "非法应用"). The page calls it on every
// load; we call it with the same cookie and minimal params and read
// `data.name` (fallback `data.screen_name`). `data.uid` is often absent there,
// so callers must still keep their own uid if they have one.
//
// Network is best-effort: a failure returns ok:false and the caller falls back
// to a fingerprint label. No exception escapes this module.

const ACCOUNT_INFO_HOST = "accounts.doubao.com"
const ACCOUNT_INFO_PATH = "/passport/account/info/v2/"

function buildUrl(aid) {
  const q = new URLSearchParams({
    runtime: "web",
    language: "zh",
    device_platform: "web",
    aid: String(aid ?? 582478),
    real_aid: String(aid ?? 582478),
    pkg_type: "release_version",
    use_olympus_account: "1",
    version_code: "20800",
    sdk_version: "2.2.10",
  })
  return `https://${ACCOUNT_INFO_HOST}${ACCOUNT_INFO_PATH}?${q.toString()}`
}

/**
 * @param {string} cookie raw Cookie header value
 * @param {object} [opts]
 * @param {(url: string, init?: object) => Promise<Response>} [opts.fetchImpl]
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.aid]
 * @returns {Promise<{ok:boolean, name?:string, screenName?:string, avatarUrl?:string, error?:string}>}
 */
export async function fetchDoubaoProfile(cookie, opts = {}) {
  const cookieStr = String(cookie ?? "").trim()
  if (!cookieStr) return { ok: false, error: "没有 Cookie" }
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const timeoutMs = Number(opts.timeoutMs ?? 8000)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(buildUrl(opts.aid), {
      headers: {
        Cookie: cookieStr,
        Referer: "https://www.doubao.com/pc/agent-explore",
        Origin: "https://www.doubao.com",
        "Content-Type": "application/json",
      },
      signal: controller.signal,
    })
    const text = await res.text()
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` }
    let j
    try { j = JSON.parse(text) } catch { return { ok: false, error: "响应不是 JSON" } }
    const data = j?.data
    if (!data || typeof data !== "object") return { ok: false, error: `响应缺少 data 字段${j?.message ? `（${j.message}）` : ""}` }
    const name = String(data.name ?? "").trim() || String(data.screen_name ?? "").trim() || ""
    if (!name) return { ok: false, error: "响应中没有昵称字段" }
    return {
      ok: true,
      name,
      screenName: String(data.screen_name ?? "").trim() || undefined,
      avatarUrl: String(data.avatar_url ?? "").trim() || undefined,
    }
  } catch (e) {
    if (e?.name === "AbortError") return { ok: false, error: `超时 ${timeoutMs}ms` }
    return { ok: false, error: e?.message ?? String(e) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Pick a display name. Prefers the real nickname; falls back to a stable
 * fingerprint label so the UI still shows *something* offline.
 */
export function displayName(profile, fingerprint) {
  const real = profile?.ok ? (profile.name || profile.screenName || "") : ""
  if (real) return real
  if (fingerprint) return `豆包 ${String(fingerprint).slice(0, 8)}`
  return "豆包账号"
}
