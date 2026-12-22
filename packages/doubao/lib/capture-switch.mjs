// Capture the side requests fired when switching models on the cron-jobs view
// (where the Radix menu mounts). The mode_switch/report + active_switch_banner
// bodies likely carry the per-model identifier without needing to send a chat.
import { listTargets, CdpSession, isCdpUp } from "./client-checkin.mjs"
import { writeFileSync } from "node:fs"
const CDP = Number(process.env.DOUBAO_CDP_PORT ?? 9333)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const CHAT = ["/samantha/chat/completion", "/chat/completion"]
const SWITCH = ["mode_switch", "active_switch", "switch_banner", "report", "banner"]
async function clickPt(s, pt) {
  await s.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 })
  await s.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 })
  await sleep(180)
}
async function esc(s) { await s.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); await s.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); await sleep(300) }
async function openMenu(s) {
  const trig = await s.evaluate(() => { const b = document.querySelector('[data-valid-btn="model-select-action-btn"] button'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })
  if (!trig) return false
  await s.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: trig.x, y: trig.y }).catch(() => {})
  await sleep(200); await clickPt(s, trig); await sleep(1400); return true
}
async function pickItem(s, text) {
  for (let a = 0; a < 5; a++) {
    const pt = await s.evaluate((txt) => {
      const BAD = /测试模型|云电脑|项目|技能|插件|今天|昨天|置顶|更多|新建|升级/
      const menus = [...document.querySelectorAll('[role=menu][data-state=open]')]
      const root = menus[menus.length - 1] || document.querySelector('[data-radix-popper-content-wrapper]') || document
      const els = [...root.querySelectorAll("*")].filter((el) => { const t = (el.innerText || el.textContent || "").trim().replace(/\s+/g, " "); if (!t || !t.includes(txt) || BAD.test(t) || t.length > 30) return false; if (el.getAttribute("role") === "menuitem" || el.hasAttribute("data-radix-collection-item")) return true; if (el.children.length === 0) return true; return false })
      if (!els.length) return null
      els.sort((a, b) => { const ra = a.getAttribute("role") === "menuitem" ? 0 : 1, rb = b.getAttribute("role") === "menuitem" ? 0 : 1; return ra - rb || a.children.length - b.children.length })
      const el = els[0]; const r = el.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), txt: (el.innerText || "").trim().slice(0, 20) }
    }, text)
    if (pt) { console.log(`  pick "${pt.txt}" @ ${pt.x},${pt.y}`); await clickPt(s, pt); await sleep(700); return true }
    await sleep(500)
  }
  console.log(`  [!] "${text}" not found`); return false
}
const seen = new Set()
async function main() {
  if (!(await isCdpUp(CDP, 2000))) { console.error("CDP down"); process.exit(1) }
  let t = (await listTargets(CDP)).find((x) => /doubao-chat\/chat/.test(x.url || "") && x.type === "page")
  if (!t) t = (await listTargets(CDP)).find((x) => x.type === "page")
  const s = new CdpSession(t.webSocketDebuggerUrl); await s.opened
  await s.send("Runtime.enable").catch(() => {}); await s.send("Input.enable").catch(() => {})
  if (!/cron-jobs/.test(t.url || "")) { await s.navigate("doubao://doubao-chat/chat/cron-jobs").catch(() => {}); await sleep(3000); t = (await listTargets(CDP)).find((x) => /doubao-chat\/chat/.test(x.url || "") && x.type === "page") || t }
  console.log("view:", t.url)

  for (const tg of (await listTargets(CDP)).filter((x) => x.webSocketDebuggerUrl)) {
    let ws; try { ws = new WebSocket(tg.webSocketDebuggerUrl) } catch { continue }
    ws.addEventListener("open", () => ws.send(JSON.stringify({ id: 1, method: "Network.enable", params: {} })))
    ws.addEventListener("message", (ev) => {
      let m; try { m = JSON.parse(ev.data.toString()) } catch { return }
      const p = m?.params
      if (m?.method === "Network.requestWillBeSent" && p?.request?.method === "POST") {
        const url = p.request.url || ""
        const isSwitch = SWITCH.some((k) => url.toLowerCase().includes(k))
        const isChat = CHAT.some((c) => url.includes(c))
        if (!isSwitch && !isChat) return
        const data = p.request.postData || ""
        const key = url + "|" + data
        if (seen.has(key)) return; seen.add(key)
        let obj; try { obj = JSON.parse(data) } catch { obj = null }
        console.log(`\n[POST] ${url.slice(0, 95)}`)
        if (isSwitch) {
          // extract to_mode / from_mode model identifiers
          const toM = obj?.to_mode, fromM = obj?.from_mode
          const mi = (mode) => mode ? JSON.stringify({ mode_id: mode.mode_id, model_item: mode.model_item, model_item_key: mode.model_item_key, model_id: mode.model_id, model_name: mode.model_name, conversation_mode_list: mode.conversation_mode_list }) : null
          console.log("  FROM: " + (mi(fromM) || "(none)"))
          console.log("  TO  : " + (mi(toM) || "(none)"))
          if (obj?.memory_item) console.log("  memory_item: " + JSON.stringify(obj.memory_item))
          if (obj?.model_item) console.log("  model_item: " + JSON.stringify(obj.model_item))
          console.log("  FULL: " + JSON.stringify(obj).slice(0, 1200))
        } else {
          console.log("  body: " + JSON.stringify(obj).slice(0, 600))
        }
      }
    })
    ws.addEventListener("error", () => {})
  }
  await sleep(500)

  const jobs = [
    { model: "auto", label: "自动" },
    { model: "lite", label: "豆包 2.1 Lite" },
    { model: "pro", label: "豆包 2.1 Pro" },
  ]
  for (const job of jobs) {
    console.log(`\n=========== switch -> ${job.model} (${job.label}) ===========`)
    if (!(await openMenu(s))) { console.log("  menu won't open"); continue }
    if (!(await pickItem(s, job.label))) { await esc(s); continue }
    await sleep(1500) // let switch requests fire
    await esc(s)
    await sleep(500)
  }
  console.log("\n========== DONE ==========")
  await s.close().catch(() => {})
  process.exit(0)
}
main().catch((e) => { console.error("FATAL", e); process.exit(1) })
