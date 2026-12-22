// The IM-style web API Doubao's own client uses for control-plane calls.
//
// Two things here are load-bearing and were captured, not guessed:
//   * the query string — without `aid`/`device_id`/`web_tab_id` the server
//     answers 712010202 "参数错误";
//   * `agw-js-conv: str` plus `content-type: ...; encoding=utf-8` — without
//     them it answers 712012002 "不支持编码类型".

export const BASE = "https://www.doubao.com"
export const BOT_ID = "7338286299411103781"
export const PC_VERSION = "2.34.6"

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/147.0.7727.149 Safari/537.36 SamanthaDoubao/2.34.6"

/**
 * @param {{deviceId?:string, webId?:string, tabId?:string}} ids
 * @returns {string} query string (no leading "?")
 */
export function imQuery({ deviceId = "", webId = "", tabId = "" } = {}) {
  const p = new URLSearchParams({
    version_code: "20800",
    language: "zh",
    device_platform: "web",
    doubao_device_platform: "desktop",
    aid: "582478",
    real_aid: "582478",
    pkg_type: "release_version",
    device_id: deviceId,
    pc_version: PC_VERSION,
    doubao_pc_version: PC_VERSION,
    web_id: webId,
    tea_uuid: deviceId,
    region: "CN",
    sys_region: "CN",
    samantha_web: "1",
    web_platform: "desktop",
    "use-olympus-account": "1",
    runtime: "web",
    runtime_version: "3.44.2",
    client_platform: "pc_client",
    chromium_version: "147.0.7727.149",
    channel: "mac_official",
    fp: deviceId ? `verify_${deviceId}` : "",
    web_tab_id: tabId,
  })
  return p.toString()
}

export function imHeaders({ cookie = "", csrfToken = "" } = {}) {
  return {
    "content-type": "application/json; encoding=utf-8",
    "agw-js-conv": "str",
    accept: "application/json, text/plain, */*",
    ...(cookie ? { cookie } : {}),
    ...(csrfToken ? { "x-csrf-token": csrfToken } : {}),
    origin: BASE,
    referer: `${BASE}/chat/`,
    "user-agent": UA,
  }
}

/** POST JSON with a hard timeout; never throws for an HTTP error. */
export async function postIm(path, body, { cookie, csrfToken, deviceId, webId, tabId, timeoutMs = 12000 } = {}) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${BASE}${path}?${imQuery({ deviceId, webId, tabId })}`, {
      method: "POST",
      headers: imHeaders({ cookie, csrfToken }),
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  } catch (e) {
    return { status: 0, json: null, text: String(e?.message ?? e) }
  } finally {
    clearTimeout(timer)
  }
}
