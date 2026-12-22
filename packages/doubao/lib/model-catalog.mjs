// Model catalog from Doubao's own action-bar API.
//
// The client's model menu is rendered from
//   POST /alice/slot/action_bar_v3/brief_list
// and Doubao answers in ONE OF TWO shapes, depending on the client/page:
//
//   A. Chat action bar (what this plugin first saw):
//      data.entry_list[coco_deep_thinking].active_switch_conf.menu_conf.item_list
//      rows carry agent_mode: 1 (models) / 2 (快速、专家 chat modes).
//   B. 工作任务 / newer desktop (the shape magpie-community's official
//      packages/doubao-work reads; see its testdata/brief-list-2026-11-13.json):
//      conf.mode_list.item_list[mode 3].model_list.item_list, or
//      conf.model_list.item_list filtered by the mode's support_models.
//      These rows carry NO agent_mode at all.
//
// Reading only A used to make the catalog silently empty whenever Doubao
// answered B. Both are handled now. Every row carries `model_item_key`, the
// value a conversation has to be bound to (see conversation-model.mjs), so
// reading the API beats scraping the dropdown: no visible window, no moving
// the user's UI, no empty Radix menu.

import { BOT_ID, postIm } from "./im-http.mjs"

const CONTEXT_WINDOW = 256000

// Stable ids for the models we know, so an agent's saved choice survives a
// catalog refresh. Unknown models fall back to a slug of their key.
const ID_BY_KEY = {
  "9": "doubao-auto",
  "seed-lite-7b": "doubao-2.1-lite",
  "5": "doubao-2.1-pro",
  "person-deepseek-v4-1-flash-261017": "deepseek-v4.1-flash",
  "person-kimi-k3-1-pro-261111": "kimi-k3.1-pro",
  "person-kimi-k3-1-pro-highspeed-261111": "kimi-k3.1-pro-fast",
  "person-kimi-k3-261111": "kimi-k3",
  "person-glm-5-3-261111": "glm-5.3",
  "person-glm-5-3-flash-261111": "glm-5.3-flash",
  "person-deepseek-v4-pro-ga-260813": "deepseek-v4-pro",
}

// The workspace menu labels the same models differently; in a chat the client
// shows 自动 / 豆包 2.1 Pro. Keep the chat wording.
const NAME_FIX = { "工作任务 Auto": "自动", "工作任务 Pro": "豆包 2.1 Pro" }

/** @param {string} key */
export function idForKey(key) {
  const k = String(key ?? "").trim()
  if (ID_BY_KEY[k]) return ID_BY_KEY[k]
  return k.replace(/^person-/, "").replace(/-\d{6}$/, "").replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "")
    || "model"
}

function entry(id, name, row, { deep = false } = {}) {
  return {
    id: deep ? `${id}-deep` : id,
    name: deep ? `${name} (深度思考)` : name,
    reasoning: deep,
    switch: {
      modelItemKey: String(row.model_item_key),
      itemId: String(row.item_id ?? ""),
      modeId: "3",
      agentMode: 1,
      reasoningEffort: Number(row?.reasoning_effort_config?.default_level) || 3,
      // The official package offers these as reasoning-effort variants; keep
      // them so a later change can expose 低/中/高/极高/最高 without another
      // protocol dig.
      efforts: (row?.reasoning_effort_config?.option_list ?? [])
        .map((o) => String(o?.name ?? "").trim()).filter(Boolean),
      ...(deep ? { deepThink: true } : {}),
    },
    attachment: false,
    modalities: { input: ["text"], output: ["text"] },
    limit: { context: CONTEXT_WINDOW, output: deep ? 32768 : 8192 },
    cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  }
}

/**
 * Pure: catalog rows -> model table.
 *
 * Shape A tags chat modes with `agent_mode: 2` (快速/专家) — those are dropped.
 * Shape B has NO `agent_mode` field at all, so requiring `=== 1` would throw
 * away every real model. Only an explicit non-1 mode is a reason to skip.
 * @param {Array<object>} items brief_list's model rows, either shape
 */
export function modelsFromCatalog(items = []) {
  const out = {}
  for (const row of items) {
    const mode = row?.agent_mode
    if (mode != null && Number(mode) !== 1) continue
    const key = String(row?.model_item_key ?? row?.item_id ?? "").trim()
    if (!key) continue
    const name = NAME_FIX[row.name] ?? String(row.name ?? key).trim()
    const id = idForKey(key)
    if (out[id]) continue
    const r = { ...row, model_item_key: key }
    out[id] = entry(id, name, r)
    out[`${id}-deep`] = entry(id, name, r, { deep: true })
  }
  return out
}

/**
 * Pull model rows out of a brief_list response, in either of the two shapes
 * described at the top of this file. The official package's `listOf()` picks
 * the 工作任务 mode the same way: mode_id "3", else agent_mode 1, else an
 * office mode; a mode without its own list takes the shared model_list rows
 * its support_models names.
 */
export function catalogItems(payload) {
  // A. chat action bar
  const entryList = payload?.data?.entry_list
  if (Array.isArray(entryList)) {
    const row = entryList.find((e) => Array.isArray(e?.active_switch_conf?.menu_conf?.item_list)
      && e.active_switch_conf.menu_conf.item_list.length)
    if (row) return row.active_switch_conf.menu_conf.item_list
  }
  // B. 工作任务 / newer desktop
  const conf = payload?.conf
  if (conf && typeof conf === "object") {
    const modes = Array.isArray(conf.mode_list?.item_list) ? conf.mode_list.item_list : []
    const mode =
      modes.find((m) => String(m?.mode_id) === "3") ??
      modes.find((m) => Number(m?.agent_mode) === 1) ??
      modes.find((m) => (m?.conversation_mode_list ?? []).includes("office")
        && String(m?.default_conversation_mode ?? "office") === "office")
    const own = Array.isArray(mode?.model_list?.item_list) ? mode.model_list.item_list : []
    if (own.length) return own
    const all = Array.isArray(conf.model_list?.item_list) ? conf.model_list.item_list : []
    const keys = new Set((mode?.support_models ?? [])
      .map((m) => String(m?.model_item_key ?? m ?? "")).filter(Boolean))
    if (keys.size) return all.filter((i) => keys.has(String(i?.model_item_key ?? "")))
    // No modes at all: the shared list is the only one there is.
    if (!modes.length) return all
  }
  return []
}

/**
 * @returns {Promise<{ok:boolean, models?:object, items?:Array, error?:string}>}
 */
export async function fetchModelCatalog({
  cookie,
  deviceId = "",
  webId = "",
  tabId = "",
  conversationId = "",
  botId = BOT_ID,
  timeoutMs = 12000,
} = {}) {
  if (!cookie) return { ok: false, error: "no cookie" }
  const r = await postIm(
    "/alice/slot/action_bar_v3/brief_list",
    { bot_id: botId, language_code: "zh", ...(conversationId ? { conversation_id: conversationId } : {}) },
    { cookie, deviceId, webId, tabId, timeoutMs },
  )
  if (r.status !== 200) return { ok: false, error: `HTTP ${r.status}` }
  const code = Number(r.json?.code ?? -1)
  if (code !== 0) return { ok: false, error: `code ${code}: ${r.json?.msg ?? r.json?.message ?? ""}`.trim() }
  const items = catalogItems(r.json)
  const models = modelsFromCatalog(items)
  if (!Object.keys(models).length) return { ok: false, error: "catalog empty", items }
  return { ok: true, models, items }
}
