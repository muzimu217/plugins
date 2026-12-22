// Targeted: pick "豆包 2.1 Pro" as the FIRST switch, capture its mode_switch
// report (pro model_item_key) and detect any upgrade dialog.
import { listTargets, CdpSession, isCdpUp } from "./client-checkin.mjs"
const CDP = Number(process.env.DOUBAO_CDP_PORT ?? 9333)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const SWITCH = ["mode_switch", "active_switch", "switch_banner", "report", "banner", "upgrade", "pay", "subscribe"]
async function clickPt(s, pt) {
  await s.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 })
  await s.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 })
  await sleep(180)
}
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
        if (SWITCH.some((k) => url.toLowerCase().includes(k))) {
          let obj; try { obj = JSON.parse(p.request.postData) } catch { obj = null }
          console.log(`\n[SWITCH POST] ${url.slice(0, 100)}`)
          console.log("  " + JSON.stringify(obj).slice(0, 1200))
        }
      }
    })
    ws.addEventListener("error", () => {})
  }
  await sleep(400)

  // open menu
  const trig = await s.evaluate(() => { const b = document.querySelector('[data-valid-btn="model-select-action-btn"] button'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })
  if (!trig) { console.log("no trigger"); process.exit(2) }
  await s.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: trig.x, y: trig.y }).catch(() => {})
  await sleep(200); await clickPt(s, trig); await sleep(1500)

  // pick pro
  let picked = false
  for (let a = 0; a < 6 && !picked; a++) {
    const pt = await s.evaluate(() => {
      const BAD = /测试模型|云电脑|项目|技能|插件|今天|昨天|置顶|更多|新建|升级/
      const menus = [...document.querySelectorAll('[role=menu][data-state=open]')]
      const root = menus[menus.length - 1] || document.querySelector('[data-radix-popper-content-wrapper]') || document
      const els = [...root.querySelectorAll("*")].filter((el) => { const t = (el.innerText || el.textContent || "").trim().replace(/\s+/g, " "); if (!t || !t.includes("豆包 2.1 Pro") || BAD.test(t) || t.length > 30) return false; if (el.getAttribute("role") === "menuitem" || el.hasAttribute("data-radix-collection-item")) return true; if (el.children.length === 0) return true; return false })
      if (!els.length) return null
      els.sort((a, b) => { const ra = a.getAttribute("role") === "menuitem" ? 0 : 1, rb = b.getAttribute("role") === "menuitem" ? 0 : 1; return ra - rb || a.children.length - b.children.length })
      const el = els[0]; const r = el.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), txt: (el.innerText || "").trim().slice(0, 24) }
    })
    if (pt) { console.log(`pick "${pt.txt}" @ ${pt.x},${pt.y}`); await clickPt(s, pt); picked = true; await sleep(1500) } else await sleep(500)
  }
  if (!picked) console.log("[!] pro not found")

  // detect upgrade dialog
  const dlg = await s.evaluate(() => {
    const txt = (document.body.innerText || "")
    const m = txt.match(/升级|会员|开通|Pro 会员|订阅|付费|购买.{0,12}/g)
    const dialog = [...document.querySelectorAll('[role=dialog], [data-state=open]')].map((d) => (d.innerText || "").trim().slice(0, 120)).filter(Boolean).slice(0, 5)
    return { hits: m ? [...new Set(m)].slice(0, 10) : [], dialogs: dialog }
  })
  console.log("upgrade/dlg:", JSON.stringify(dlg, null, 2))
  await s.close().catch(() => {})
  process.exit(0)
}
main().catch((e) => { console.error("FATAL", e); process.exit(1) })
