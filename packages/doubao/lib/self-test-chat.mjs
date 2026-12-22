// Self-verify: replay a REAL /samantha/chat/completion with the plugin's own
// buildPayload, using the running client's cookies. Tests whether the plugin
// can chat at all, and whether `option.model_item_key` is accepted.
import { listTargets, CdpSession, isCdpUp } from "./client-checkin.mjs"
import { buildPayload, chatURL, chatHeaders } from "./chat.mjs"
import { createHash } from "node:crypto"

const CDP = Number(process.env.DOUBAO_CDP_PORT ?? 9333)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const DEFAULT_FP = "verify_mlcfw5f7_TPq0YmFD_NrsC_4RuQ_BJPg_M5W7i58I7wV0"

function deviceIdsFor(deviceSeed) {
  const seed = createHash("sha256").update(`doubao-dev:${deviceSeed || "anonymous"}`).digest()
  const webId = "76" + [...seed.subarray(0, 8)].map((b) => b % 10).join("")
  const teaUuid = [...seed.subarray(8, 16)].map((b) => b % 10).join("").padEnd(16, "7")
  return { web_id: webId, tea_uuid: teaUuid }
}
function csrfOf(cookie) {
  const m = /(?:^|;\s*)(?:passport_csrf_token|passport_csrf_token_default)=([^;]+)/.exec(cookie ?? "")
  return m ? m[1].trim() : ""
}

async function main() {
  if (!(await isCdpUp(CDP, 2000))) { console.error("CDP down"); process.exit(1) }
  const t = (await listTargets(CDP)).find((x) => /doubao/.test(x.url || "") && x.type === "page")
  if (!t) { console.error("no doubao page target"); process.exit(1) }
  const s = new CdpSession(t.webSocketDebuggerUrl); await s.opened
  await s.send("Runtime.enable").catch(() => {})

  // cookies
  const { cookies } = await s.send("Network.getCookies", { urls: ["https://www.doubao.com"] })
  const cookieStr = cookies.map((c) => `${c.name}=${c.value}`).join("; ")
  const names = cookies.map((c) => c.name)
  console.log("cookie count:", cookies.length)
  console.log("cookie names:", names.join(", "))
  const csrf = csrfOf(cookieStr)
  console.log("csrf token present:", !!csrf)

  // look for uid / device ids in cookies + localStorage
  const probe = await s.evaluate(() => {
    const ls = {}
    try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); ls[k] = String(localStorage.getItem(k)).slice(0, 60) } } catch {}
    const dc = document.cookie
    const g = (re) => { const m = dc.match(re); return m ? m[1] : null }
    return {
      cookieUid: g(/(?:^|;\s*)(?:passport_uid|uid_tt|uid_tt_ss)=([^;]+)/),
      cookieWebId: g(/(?:^|;\s*)(?:_tea_web_id|web_id|s_v_web_id)=([^;]+)/),
      cookieTtwid: g(/(?:^|;\s*)ttwid=([^;]+)/),
      lsUidKeys: Object.keys(ls).filter((k) => /uid|user|web_id|device|tea/i.test(k)),
      lsSample: ls,
    }
  })
  console.log("probe:", JSON.stringify({ cookieUid: probe.cookieUid, cookieWebId: probe.cookieWebId, cookieTtwid: !!probe.cookieTtwid, lsUidKeys: probe.lsUidKeys }, null, 2))

  // uid candidates: cookieUid, or from localStorage
  let uid = probe.cookieUid || ""
  if (!uid) {
    for (const k of probe.lsUidKeys) { const v = probe.lsSample[k]; if (/^\d{5,}$/.test(v)) { uid = v; break } }
  }
  console.log("uid candidate:", uid || "(none)")

  const ids = deviceIdsFor(uid || "anonymous")
  console.log("derived device ids:", JSON.stringify(ids))

  const cases = [
    { name: "default(no option)", sw: {}, full: true },
    { name: "auto(key=9)", sw: { modelItemKey: "9", itemId: "9", modeId: "3", agentMode: 1, reasoningEffort: 4 } },
    { name: "lite(key=seed-lite-7b)", sw: { modelItemKey: "seed-lite-7b", itemId: "10001", modeId: "3", agentMode: 1, reasoningEffort: 4 } },
    { name: "INVALID(key=nonexistent-xyz-000)", sw: { modelItemKey: "nonexistent-xyz-000", itemId: "999999", modeId: "3", agentMode: 1, reasoningEffort: 4 } },
  ]
  for (const c of cases) {
    console.log(`\n===== CASE: ${c.name} =====`)
    const payload = buildPayload({ text: "用一句话回答：1+1=?", deepThink: 0, switch: c.sw, conversationId: "" })
    const url = chatURL({ deviceId: ids.tea_uuid, webId: ids.web_id, fp: DEFAULT_FP })
    const headers = { ...chatHeaders({ cookie: cookieStr, csrfToken: csrf }), Origin: "https://www.doubao.com", Referer: "https://www.doubao.com/chat/" }
    try {
      const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) })
      console.log("HTTP", res.status, "ct:", res.headers.get("content-type"))
      const reader = res.body.getReader()
      const dec = new TextDecoder()
      let text = "", done = false
      // The first case reads the whole stream so the actual answer is in the
      // log; the rest only need long enough to prove the header/bot_id shape.
      const budget = c.full ? 45000 : 9000
      const deadline = Date.now() + budget
      const MAX = 4 * 1024 * 1024
      while (!done && Date.now() < deadline && text.length < MAX) {
        const { value, done: d } = await reader.read()
        if (d) { done = true; break }
        text += dec.decode(value, { stream: true })
      }
      try { await reader.cancel() } catch {}
      // detect a non-zero biz code anywhere
      const codes = [...text.matchAll(/"code"\s*:\s*(-?\d+)/g)].map((m) => m[1]).filter((n) => n !== "0")
      // detect model-ish fields the server echoes back
      const modelFields = [...new Set([...text.matchAll(/"(model[_a-z]*|bot_name|agent_name|model_name|model_item_key)"\s*:\s*"([^"]{1,40})"/g)].map((m) => `${m[1]}=${m[2]}`))]
      // Take exactly one shape: the escaped form is what Doubao actually sends,
      // the unescaped one is a fallback. Concatenating both duplicates every
      // character, because the unescaped regex also matches inside the escaped
      // string.
      const pick = (re) => [...text.matchAll(re)].map((m) => m[1]).filter((v) => v && !/^\d{10,}$/.test(v))
      // Doubao emits the same answer twice (an incremental event and a final
      // one), so identical adjacent segments are collapsed. Genuine streamed
      // deltas differ from their neighbour and survive.
      const dedupe = (arr) => arr.filter((v, i) => i === 0 || v !== arr[i - 1])
      const ttsEsc = dedupe(pick(/\\"tts_content\\":\\"((?:[^\\"]|\\.)*)\\"/g))
      const ttsRaw = dedupe(pick(/"tts_content"\s*:\s*"((?:[^"\\]|\\.)*)"/g))
      const txtEsc = dedupe(pick(/\\"text\\":\\"((?:[^\\"]|\\.)*)\\"/g))
      const txtRaw = dedupe(pick(/"text"\s*:\s*"((?:[^"\\]|\\.)*)"/g))
      const tts = ttsEsc.length ? ttsEsc : ttsRaw
      const answer = (tts.length ? tts : (txtEsc.length ? txtEsc : txtRaw)).join("")
      // is there actual Chinese answer content?
      const hasZh = /[\u4e00-\u9fa5]{2,}/.test(text)
      console.log("streamClosed:", done, "| bytes:", text.length, "| nonzero biz codes:", codes.length ? codes.slice(0, 5) : "none", "| hasChineseAnswer(anywhere):", hasZh)
      console.log("model-ish fields echoed:", modelFields.slice(0, 8))
      console.log("ANSWER TEXT:", JSON.stringify(answer.slice(0, 300)))
      console.log("tail:", JSON.stringify(text.slice(-200)))
    } catch (e) {
      console.log("fetch error:", e.message)
    }
    await sleep(1500)
  }
  await s.close().catch(() => {})
  process.exit(0)
}
main().catch((e) => { console.error("FATAL", e); process.exit(1) })
