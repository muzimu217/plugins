// Capture the model-selection field the Doubao web chat actually sends, so the
// real consumer models (自动 / 豆包 2.1 Lite / 豆包 2.1 Pro / 推理强度) can be
// wired into index.mjs MODELS. Two modes:
//
//   1. Static:  node lib/capture-models.mjs --body ./req.json
//      `req.json` is a saved request body (the JSON DevTools shows for a
//      /samantha/chat/completion POST after you switch the model and send one
//      message). Prints the fields that differ between models.
//
//   2. Live:   node lib/capture-models.mjs --live [--port 9333]
//      Attaches to every page/iframe target of the running desktop client over
//      CDP, enables Network, and dumps the next chat request body. Switch the
//      model in the client, send a message, and the payload prints here.
//
// Whatever the field turns out to be (bot_id / model_config / conversation_
// init_ext), copy its value into the matching MODELS[].botId entry.

import { readFileSync } from "node:fs"

const CDP = Number(process.env.DOUBAO_CDP_PORT || 9333)
const CHAT_PATHS = ["/samantha/chat/completion", "/chat/completion"]

function show(body) {
  let obj
  try { obj = typeof body === "string" ? JSON.parse(body) : body } catch { obj = body }
  const pick = {}
  for (const k of ["bot_id", "botId", "model", "model_config", "conversation_init_ext", "model_config_v2"]) {
    if (obj?.[k] !== undefined) pick[k] = obj[k]
  }
  if (obj?.completion_option) pick.completion_option = obj.completion_option
  if (obj?.option) pick.option = obj.option
  console.log(JSON.stringify(pick, null, 2))
  return pick
}

async function live() {
  const listUrl = `http://127.0.0.1:${CDP}/json/list`
  let targets
  try {
    targets = await (await fetch(listUrl)).json()
  } catch (e) {
    console.error(`[capture] cannot reach CDP on :${CDP} (${e.message}). Is the Doubao desktop client running with the debug port open?`)
    process.exit(1)
  }
  const pages = (targets || []).filter((t) => t.webSocketDebuggerUrl)
  console.log(`[capture] attached to ${pages.length} targets on :${CDP}. Switch the model in Doubao and send a message (one per model)…`)
  const seen = new Set()
  for (const t of pages) {
    let ws
    try {
      ws = new WebSocket(t.webSocketDebuggerUrl)
    } catch {
      continue
    }
    ws.addEventListener("open", () => ws.send(JSON.stringify({ id: 1, method: "Network.enable", params: {} })))
    ws.addEventListener("message", (ev) => {
      let m
      try { m = JSON.parse(ev.data.toString()) } catch { return }
      const p = m?.params
      if (m?.method === "Network.requestWillBeSent" && p?.request?.method === "POST") {
        const url = p.request.url || ""
        if (!CHAT_PATHS.some((s) => url.includes(s))) return
        const data = p.request.postData
        if (!data) return
        const key = data.slice(0, 200)
        if (seen.has(key)) return
        seen.add(key)
        console.log(`\n[chat request] ${url}`)
        show(data)
      }
    })
    ws.addEventListener("error", () => {})
  }
}

function main() {
  const args = process.argv.slice(2)
  const bodyIdx = args.indexOf("--body")
  const live_ = args.includes("--live")
  const portIdx = args.indexOf("--port")
  if (portIdx >= 0) process.env.DOUBAO_CDP_PORT = args[portIdx + 1]
  if (bodyIdx >= 0) {
    show(readFileSync(args[bodyIdx + 1], "utf8"))
  } else if (live_) {
    live()
  } else {
    console.error("usage:\n  node lib/capture-models.mjs --body ./req.json\n  node lib/capture-models.mjs --live [--port 9333]")
    process.exit(2)
  }
}

main()
