// Bind a model to a conversation.
//
// Doubao's chat request carries no model field — the client's own
// /chat/completion body has only `option.need_deep_think`. The model lives on
// the conversation and is set by
//   POST /im/conversation/modify
//   {cmd:1114, uplink_body:{modify_conversation_uplink_body:{
//      conversation_id, conversation_type:3, bot_conversation_type:3,
//      mode_id:"3", model_item_key, reasoning_effort:"3"}}}
// which answers status_code 0 / "modify success". Verified end to end: after a
// write from Node, /im/chain/recent_conv returns that conversation with the
// written `model_item_key`.
//
// Consequence for callers: the binding is per conversation and survives between
// turns, so it only has to be written when the wanted model changes.

import { postIm } from "./im-http.mjs"

/**
 * @param {object} o
 * @param {string} o.cookie            web session cookie
 * @param {string} o.conversationId    server conversation id (numeric)
 * @param {string} o.modelItemKey      e.g. "seed-lite-7b" / "person-glm-5-3-261111"
 * @param {string} [o.modeId]          "3" for chat
 * @param {number} [o.agentMode]       1 for a model
 * @param {number} [o.reasoningEffort] default 3 (低)
 * @returns {Promise<{ok:boolean, code?:number, desc?:string, error?:string}>}
 */
export async function bindConversationModel({
  cookie,
  csrfToken = "",
  conversationId,
  modelItemKey,
  modeId = "3",
  agentMode = 1,
  reasoningEffort = 3,
  deviceId = "",
  webId = "",
  tabId = "",
  timeoutMs = 10000,
} = {}) {
  if (!cookie) return { ok: false, error: "no cookie" }
  if (!conversationId) return { ok: false, error: "no conversation id" }
  if (!modelItemKey) return { ok: false, error: "no model key" }

  const r = await postIm(
    "/im/conversation/modify",
    {
      cmd: 1114,
      uplink_body: {
        modify_conversation_uplink_body: {
          conversation_id: String(conversationId),
          conversation_type: 3,
          bot_conversation_type: 3,
          mode_id: String(modeId),
          model_item_key: String(modelItemKey),
          reasoning_effort: String(reasoningEffort),
        },
      },
      sequence_id: crypto.randomUUID(),
      channel: 2,
      version: "1",
    },
    { cookie, csrfToken, deviceId, webId, tabId, timeoutMs },
  )

  const code = Number(r.json?.status_code ?? -1)
  if (r.status === 200 && code === 0) return { ok: true, code, desc: r.json?.status_desc ?? "OK" }
  return {
    ok: false,
    code,
    desc: r.json?.status_desc ?? "",
    error: r.status === 0
      ? `network error: ${r.text}`
      : r.status === 200
        ? `modify refused (code ${code}${r.json?.status_desc ? `: ${r.json.status_desc}` : ""})`
        : `modify failed (HTTP ${r.status})`,
  }
}
