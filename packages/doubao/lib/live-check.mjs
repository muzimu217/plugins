// Live check for the two new modules, using the cookie of the running client.
// Prints what the catalog returns and whether a binding write is accepted.
import { CdpSession, listTargets, isCdpUp } from "./client-checkin.mjs"
import { fetchModelCatalog } from "./model-catalog.mjs"
import { bindConversationModel } from "./conversation-model.mjs"

const PORT = 9333
const CONV = process.argv[2] || ""
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
if (!(await isCdpUp(PORT, 2000))) { console.log("CDP down"); process.exit(1) }
const targets = await listTargets(PORT)
const page = targets.find((t) => /doubao-chat\/chat/.test(t.url || "") && t.type === "page")
  ?? targets.find((t) => /doubao/.test(t.url || "") && t.type === "page")
const s = new CdpSession(page.webSocketDebuggerUrl)
await s.opened
await s.send("Runtime.enable", {})
const ck = (await s.send("Network.getCookies", { urls: ["https://www.doubao.com"] })).cookies || []
const cookie = ck.map((c) => `${c.name}=${c.value}`).join("; ")
const csrf = ck.find((c) => c.name === "passport_csrf_token")?.value ?? ""
await s.close().catch(() => {})

// The ids the plugin derives for an account, NOT the client's own device id.
const seed = "7693903615005885994"
const crypto1 = await import("node:crypto")
const h = crypto1.createHash("sha256").update(`doubao-dev:${seed}`).digest()
const webId = "76" + [...h.subarray(0, 8)].map((b) => b % 10).join("")
const teaUuid = [...h.subarray(8, 16)].map((b) => b % 10).join("").padEnd(16, "7")
console.log("derived device_id:", teaUuid, "| web_id:", webId)

console.log("\n=== 1) catalog (HTTP) ===")
const cat = await fetchModelCatalog({
  cookie, deviceId: teaUuid, webId, tabId: crypto.randomUUID(), conversationId: CONV,
})
console.log("ok:", cat.ok, "| error:", cat.error ?? "-")
if (cat.ok) {
  const base = Object.values(cat.models).filter((m) => !m.id.endsWith("-deep"))
  for (const m of base) console.log(`  ${m.id.padEnd(22)} ${m.name.padEnd(20)} key=${m.switch.modelItemKey}`)
  console.log("total entries:", Object.keys(cat.models).length, "(base + deep)")
}

console.log("\n=== 2) bind a model to the conversation ===")
if (CONV) {
  const pick = cat.ok ? Object.values(cat.models).find((m) => m.id === "glm-5.3") : null
  const key = pick?.switch.modelItemKey ?? "person-glm-5-3-261111"
  const r = await bindConversationModel({
    cookie, csrfToken: csrf, conversationId: CONV, modelItemKey: key,
    reasoningEffort: 3, deviceId: teaUuid, webId, tabId: crypto.randomUUID(),
  })
  console.log(`bind ${key} -> ok=${r.ok} code=${r.code ?? "-"} desc=${r.desc ?? r.error ?? "-"}`)
} else {
  console.log("skipped (pass a conversation id)")
}
process.exit(0)
