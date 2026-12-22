// Automate the *interactive* agent-explore tasks — the ones whose button reads
// 去完成 / 去做任务 / 立即参与 (as opposed to the claim-shaped 立即领取 handled by
// ./rewards.mjs). Like the sign-in, these are front-end locked to the desktop
// client's webview, so they are driven over CDP.
//
// Verified live on pc/agent-explore (2026-11-15):
//   * Every interactive task is a [data-reward-code] card with ONE button whose
//     text is 去完成 (class action-mMDQ_e).
//   * Clicking 去完成 opens an IN-PAGE option picker (no new tab). IMPORTANT:
//     the button only reacts to a NATIVE element .click(); a synthetic
//     Input.dispatchMouseEvent at its centre does NOT open the picker. This was
//     the single most important finding while building this — the reward-claim
//     path in ./rewards.mjs uses coordinate clicks (which work for 立即领取), but
//     these 去完成 buttons need element .click().
//   * The picker shows per-task template buttons
//     (e.g. excel → 论文文献整理成研究表格 / 分门别类整理复杂客户资料 …).
//
// What is NOT yet reliable: selecting a template does not, in the current client
// build, navigate the webview to a chat or open a new target under synthetic
// events (both element .click() and coordinate clicks were tried; the main
// doubao:// chat window is unchanged). So this module drives the *reachable*
// part of the flow (open the task, open its picker, pick an option) and then
// hands off / reports, rather than pretending the whole conversation round-trip
// is automated. The whole thing is gated behind `autoTasks` (default OFF) so a
// read of the plugin never silently spends model quota or claims benefits.

import { connectSession, CdpSession, listTargets, isCdpUp, isDoubaoRunning, launchClient } from "./client-checkin.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Closing a CDP websocket can hang after a page has been driven hard; the work
// is already done by then, so bound the wait instead of blocking the CLI.
const safeClose = async (s, ms = 1500) => {
  if (!s?.close) return
  try { await Promise.race([s.close(), sleep(ms)]) } catch {}
}
const DEFAULT_PORT = Number(process.env.DOUBAO_CDP_PORT ?? 9333)
const ACTIVITY = "https://www.doubao.com/pc/agent-explore"

// A minimal, human-like prompt per task kind (used by callers that complete the
// conversation step themselves; this module only opens the task + picker).
export const DEFAULT_PROMPTS = {
  pc_task_complete_work_task_daily: "帮我写一段今天的工作小结，三句话。",
  select_work_fields: null,
  pc_task_generate_document_v2: "请帮我生成一份项目周报模板。",
  pc_task_generate_excel_v2: "请帮我做一张简单的客户信息表。",
  pc_task_generate_ppt_v2: "请帮我生成一份产品介绍大纲。",
  pc_task_create_schedule_v2: "提醒我明早九点开会。",
}

// Positive option pattern: template / scenario / generation verbs. Excludes the
// activity's own controls and points counters (a counter like "1800点" or a
// "去完成" control must NOT count as an option).
const OPTION_RE = /生成|制作|撰写|整理|创建|汇报|模板|表格|PPT|提醒|方案|设计|写|做|开始|完成|确认|体验|使用|选择|提交/

// ---------------------------------------------------------------------------
// Page-side helpers (serialised into the webview; must be standalone).
// All clicking is done with NATIVE element .click() — the only mechanism that
// the activity's React handlers actually honour.
// ---------------------------------------------------------------------------

/* c8 ignore start -- runs in the page */
function cardPresent(code) {
  return !!document.querySelector(`[data-reward-code="${code}"]`)
}

function cardButton(code) {
  const b = document.querySelector(`[data-reward-code="${code}"]`)?.querySelector("button, [role=button]")
  return b ? (b.textContent || "").replace(/\s+/g, " ").trim() : null
}

// Every card whose own button currently reads as claimable. Used to discover
// pending rewards generically, so newly added tasks work without code changes.
function listClaimableCards() {
  const norm = (t) => (t || "").replace(/\s+/g, " ").trim()
  const re = /^(?:领奖励|领取奖励|领取\s*[\d,]+\s*额度|立即签到|签到)$/
  const out = []
  for (const card of document.querySelectorAll("[data-reward-code]")) {
    const code = card.getAttribute("data-reward-code")
    const b = card.querySelector("button, [role=button]")
    const label = b ? norm(b.textContent) : ""
    if (code && re.test(label)) out.push({ code, label })
  }
  return out
}

function clickTaskGo(arg) {
  const norm = (t) => (t || "").replace(/\s+/g, " ").trim()
  const { code, labelRe } = arg
  const card = document.querySelector(`[data-reward-code="${code}"]`)
  if (!card) return { ok: false, reason: "card-missing" }
  const re = new RegExp(labelRe || "去完成|去做任务|去体验|立即参与")
  const btn = [...card.querySelectorAll("button, [role=button]")].find((b) => re.test(norm(b.textContent)))
  if (!btn) return { ok: false, reason: "no-button" }
  btn.click()
  return { ok: true, label: norm(btn.textContent) }
}

function clickOption(arg) {
  const norm = (t) => (t || "").replace(/\s+/g, " ").trim()
  const re = new RegExp(arg.pickRe)
  for (const btn of document.querySelectorAll("button, [role=button]")) {
    const t = norm(btn.textContent)
    if (re.test(t) && !/去完成/.test(t)) { btn.click(); return { ok: true, label: t } }
  }
  return { ok: false, reason: "not-found" }
}

function pickerState(arg) {
  const norm = (t) => (t || "").replace(/\s+/g, " ").trim()
  const re = new RegExp(arg?.pickRe || "")
  const opts = [...document.querySelectorAll("button, [role=button]")]
    .map((b) => norm(b.textContent))
    .filter((t) => t && re.test(t) && !/去完成/.test(t))
  return { open: opts.length >= 1, sample: opts.slice(0, 6) }
}

function findChatInput() {
  const el = document.querySelector("textarea, input[type=text], input:not([type]), [contenteditable=true]")
  if (!el) return { ok: false }
  return { ok: true, tag: el.tagName, ph: el.getAttribute("placeholder") || null }
}

function typeInto(arg) {
  const { selector, text } = arg
  const el = document.querySelector(selector)
  if (!el) return { ok: false, reason: "no-input" }
  if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
    const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set
    if (setter) setter.call(el, text); else el.value = text
  } else {
    el.textContent = text
  }
  el.dispatchEvent(new Event("input", { bubbles: true }))
  el.dispatchEvent(new Event("change", { bubbles: true }))
  return { ok: true }
}

function clickSend() {
  const norm = (t) => (t || "").replace(/\s+/g, " ").trim()
  for (const b of document.querySelectorAll("button, [role=button]")) {
    const t = norm(b.textContent)
    if (/^发送$|^生成$|^创建$|^开始$/.test(t)) { b.click(); return { ok: true, label: t } }
  }
  for (const b of document.querySelectorAll("button, [role=button]")) {
    if (/send|submit/i.test((b.className || "").toString())) { b.click(); return { ok: true, label: "send-class" } }
  }
  return { ok: false, reason: "no-send" }
}

function clickStop() {
  const norm = (t) => (t || "").replace(/\s+/g, " ").trim()
  for (const b of document.querySelectorAll("button, [role=button]")) {
    const t = norm(b.textContent)
    if (/停止|结束|终止/.test(t)) { b.click(); return { ok: true, label: t } }
  }
  return { ok: false }
}

// --- select_work_fields panel (verified live 2026-11-15: check → 确定 → 领奖励
// completes + claims the +100 task in-page). ---
function selectWorkFieldPanel(arg) {
  const norm = (t) => (t || "").replace(/\s+/g, " ").trim()
  const inputs = [...document.querySelectorAll("input[type=checkbox]")]
  if (!inputs.length) return { ok: false, reason: "no-panel" }
  let target = inputs[0]
  let label = norm((inputs[0].closest("label,[class*='option'],[class*='item'],[class*='card']") || inputs[0].parentElement)?.textContent || "").slice(0, 16)
  if (arg?.label) {
    for (const inp of inputs) {
      const host = inp.closest("label,[class*='option'],[class*='item'],[class*='card']") || inp.parentElement
      const txt = norm(host?.textContent || "")
      if (txt.includes(arg.label)) { target = inp; label = norm(txt).slice(0, 16); break }
    }
  }
  target.click()
  return { ok: true, checked: target.checked, label }
}

function confirmDialog() {
  const norm = (t) => (t || "").replace(/\s+/g, " ").trim()
  for (const b of document.querySelectorAll("button, [role=button]")) {
    if (norm(b.textContent) === "确定") { b.click(); return { ok: true } }
  }
  return { ok: false, reason: "no-confirm" }
}

// Click the first recommended-prompt template inside the
// incentive-task-recommend-prompt-dialog. This fills the MAIN chat window's
// input with the task's prompt (verified live 2026-11-15) — it does NOT open a
// conversation by itself; the caller must then SEND it in the main chat.
function clickTemplateOption() {
  const norm = (t) => (t || "").replace(/\s+/g, " ").trim()
  // Scope STRICTLY to the recommend-prompt dialog. Falling back to the whole
  // document once clicked "立即签到" on tasks that open no dialog at all.
  const d = document.querySelector('[data-testid="incentive-task-recommend-prompt-dialog"]')
  if (!d) return { ok: false, reason: "no-dialog" }
  for (const b of d.querySelectorAll("button, [role=button]")) {
    const t = norm(b.textContent)
    // Never pick a card control (去完成 / 领奖励), a points counter (2400点 /
    // 额外领 …), or a dialog button as a "template".
    if (t && !/取消|确定|关闭|去完成|去领取|领奖励|领取|额外领|立即领|签到|^\d+\s*点?$/.test(t)) { b.click(); return { ok: true, label: t } }
  }
  return { ok: false, reason: "no-template" }
}

// Click a card's own button when it reads as a claim label (领奖励 / 领取奖励 …).
function claimCard(code) {
  const norm = (t) => (t || "").replace(/\s+/g, " ").trim()
  const card = document.querySelector(`[data-reward-code="${code}"]`)
  const b = card?.querySelector("button, [role=button]")
  if (!b) return { ok: false, reason: "no-button" }
  const t = norm(b.textContent)
  if (!/^(?:领奖励|领取奖励|领取\s*[\d,]+\s*额度|立即签到|签到)$/.test(t)) return { ok: false, reason: "not-claimable", label: t }
  b.click()
  return { ok: true, label: t }
}

function readPoints() {
  const m = (document.body?.textContent || "").match(/累计获得额度[：:]\s*([\d,]+)\s*点/)
  return m ? m[1] : null
}
/* c8 ignore stop */

// ---------------------------------------------------------------------------
// Node-side helpers.
// ---------------------------------------------------------------------------

// Re-attach to whichever doubao page target is currently active (SPA navigation
// can invalidate the old execution context).
async function reattachActivePage(port, exceptUrlRe) {
  let targets
  try { targets = await listTargets(port) } catch { return null }
  const pages = (targets || []).filter((t) => t.type === "page" && t.webSocketDebuggerUrl && /doubao/.test(t.url || ""))
  for (const pg of pages) {
    if (exceptUrlRe && exceptUrlRe.test(pg.url || "")) continue
    try {
      const s = new CdpSession(pg.webSocketDebuggerUrl)
      await Promise.race([s.opened, new Promise((_, rej) => setTimeout(() => rej(new Error("open-timeout")), 8000))])
      await s.send("Page.enable").catch(() => {})
      await s.send("Runtime.enable").catch(() => {})
      return s
    } catch { /* try next */ }
  }
  return null
}

// Send a prompt in the MAIN chat window (doubao://doubao-chat/chat).
//
// Two callers:
//   * generate tasks — a template click already dropped the prompt into the
//     composer, so we just press Enter. Verified live 2026-11-15: the task
//     flipped 未完成 → 待领取 the moment the message was sent.
//   * 每日工作任务 — clicking 去完成 only switches to the main chat (no template
//     dialog), so we type `text` ourselves. Verified live 2026-11-16: sending a
//     real work request flipped status 1 → 2.
//
// @param {number} port
// @param {string} [text]  prompt to type when the composer is empty
// @returns {Promise<{ok:boolean, reason?:string, value?:string, cleared?:boolean, typed?:boolean}>}
async function sendInMainChat(port, text) {
  let targets
  try { targets = await listTargets(port) } catch { return { ok: false, reason: "list-targets-failed" } }
  const mt = (targets || []).find((t) => /doubao-chat/.test(t.url || "") && t.webSocketDebuggerUrl)
  if (!mt) return { ok: false, reason: "no-main-chat-target" }
  let s
  try {
    s = new CdpSession(mt.webSocketDebuggerUrl)
    await Promise.race([s.opened, new Promise((_, rej) => setTimeout(() => rej(new Error("open-timeout")), 6000))])
    await s.send("Runtime.enable").catch(() => {})
    await sleep(400)
    // Dismiss a modal/toast that would swallow the Enter (e.g. "签到成功").
    await s.evaluate(() => {
      for (const b of document.querySelectorAll("button, [role=button]")) {
        const t = (b.textContent || "").trim()
        if (/^(知道了|我知道了|好的|关闭)$/.test(t) && b.offsetParent) { b.click(); return }
      }
    }).catch(() => {})
    await sleep(400)
    const v = await s.evaluate(() => {
      const ta = document.querySelector("textarea, [contenteditable=true]")
      if (!ta) return { ok: false }
      ta.focus()
      return { ok: true, value: (ta.value || ta.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40) }
    }).catch(() => ({ ok: false }))
    if (!v.ok) return { ok: false, reason: "no-input" }

    // If nothing was pre-filled (no template) and a prompt was supplied, type it
    // with a real input event so the composer's React state updates.
    let typed = false
    if (!v.value && text) {
      await s.send("Input.insertText", { text }).catch(() => {})
      await sleep(600)
      const now = await s.evaluate(() => {
        const ta = document.querySelector("textarea, [contenteditable=true]")
        return (ta?.value || ta?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40)
      }).catch(() => "")
      typed = !!now
      v.value = now
    }

    for (const type of ["keyDown", "keyUp"]) {
      await s.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: type === "keyDown" ? "\r" : undefined }).catch(() => {})
    }
    await sleep(1200)
    const cleared = await s.evaluate(() => {
      const ta = document.querySelector("textarea, [contenteditable=true]")
      return ta ? ((ta.value || ta.textContent || "").trim().length === 0) : false
    }).catch(() => false)
    return { ok: true, value: v.value, cleared, typed }
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e) }
  } finally {
    await safeClose(s)
  }
}

/**
 * Claim one card's reward, retrying until the server accepts.
 *
 * Verified live 2026-11-16: a card can show 领奖励 (status 2) while the claim
 * endpoint still answers `biz_error「当前暂不符合领取条件」` — the server needs time
 * to settle the task before it releases the reward. Repeated polls (15s apart)
 * then succeed with `{"biz_error":{"code":0,"message":"领取成功"},"task_status":3}`.
 * So "rejected" must NEVER be reported as a hard gate: poll instead.
 *
 * Success is verified by the card's own button changing away from the claim label.
 *
 * @param {object} o
 * @param {string} o.code
 * @param {object} o.session
 * @param {number} [o.attempts=8]  how many claim attempts
 * @param {number} [o.gapMs=15000] wait between attempts
 * @returns {Promise<{code:string, claimed:string|null, attempts:number, steps:string[]}>}
 */
export async function claimRewardPolling(o = {}) {
  const { code, session } = o
  const attempts = Number(o.attempts ?? 8)
  const gapMs = Number(o.gapMs ?? 15000)
  const settleMs = Number(o.settleMs ?? 2200)
  const CLAIM_LABEL = /^(?:领奖励|领取奖励|领取\s*[\d,]+\s*额度|立即签到|签到)$/
  const result = { code, claimed: null, attempts: 0, steps: [] }

  for (let i = 1; i <= attempts; i++) {
    result.attempts = i
    const cl = await session.evaluate(claimCard, code).catch(() => ({ ok: false, reason: "eval-error" }))
    if (!cl?.ok) {
      // Nothing claimable on the card: either already claimed, or not yet status 2.
      const label = await session.evaluate(cardButton, code).catch(() => null)
      result.steps.push(`attempt ${i}: not claimable (${cl?.reason ?? "?"}${label ? `, label=${label}` : ""})`)
      if (label && !CLAIM_LABEL.test(label)) return result // already claimed / no claim button
      if (i < attempts) await sleep(gapMs)
      continue
    }

    await sleep(settleMs)
    const after = await session.evaluate(cardButton, code).catch(() => null)
    if (after !== cl.label) {
      result.claimed = cl.label
      result.steps.push(`attempt ${i}: claimed (${cl.label} → ${after ?? "gone"})`)
      return result
    }
    result.steps.push(`attempt ${i}: server did not accept yet (${cl.label} unchanged)`)
    if (i < attempts) await sleep(gapMs)
  }
  return result
}

/**
 * Discover every claimable card on the activity page and claim each one with
 * polling. Works for tasks added later — discovery is by button label, not by a
 * hardcoded code list.
 *
 * @param {object} o
 * @param {object} o.session
 * @param {string[]} [o.codes]   restrict to these codes (default: discover all)
 * @returns {Promise<{found:object[], results:object[], claimed:string[]}>}
 */
export async function claimPendingRewards(o = {}) {
  const { session } = o
  const out = { found: [], results: [], claimed: [] }
  let found = await session.evaluate(listClaimableCards).catch(() => [])
  if (!Array.isArray(found)) found = []

  const wanted = Array.isArray(o.codes) && o.codes.length ? new Set(o.codes) : null
  if (wanted) {
    // Caller asked for specific codes: try them even if not currently claimable
    // (a stale page may hide the label), but keep discovered ones too.
    const seen = new Set(found.map((f) => f.code))
    for (const c of wanted) if (!seen.has(c)) found.push({ code: c, label: "(not rendered)" })
  }
  out.found = found

  const seen = new Set()
  for (const f of found) {
    if (seen.has(f.code)) continue
    seen.add(f.code)
    const r = await claimRewardPolling({
      code: f.code, session, attempts: o.attempts, gapMs: o.gapMs, settleMs: o.settleMs,
    })
    out.results.push(r)
    if (r.claimed) out.claimed.push(f.code)
  }
  return out
}

/**
 * Open one interactive task end-to-end as far as the client webview allows:
 * 去完成 (native click) → option picker (native click on the first template).
 *
 * @param {object} o
 * @param {string} o.code            reward code, e.g. pc_task_generate_excel_v2
 * @param {object} o.session         an open CdpSession on agent-explore
 * @param {boolean}[o.pickOption]    click the first picker option (default true)
 * @param {number} [o.timeoutMs]     per-step ceiling
 * @returns {Promise<{code:string, opened:boolean, picked?:string, picker?:string[],
 *   error?:string, steps:string[]}>}
 */
export async function openInteractiveTask(o) {
  const { code, session } = o
  const timeoutMs = o.timeoutMs ?? 20000
  const pickOption = o.pickOption ?? true
  const steps = []
  const result = { code, opened: false, steps }

  try {
    // 0) Wait for the card to exist (no reload: reloading an already-healthy
    //    activity page intermittently leaves it blank — the main flake source).
    const present = await session.evaluate(cardPresent, code).catch(() => false)
    if (!present) { result.error = "task card not rendered"; return result }

    // 1) 去完成 — native click is REQUIRED (synthetic dispatch does not work).
    const go = await session.evaluate(clickTaskGo, { code, labelRe: "去完成|去做任务|去体验|立即参与" })
      .catch((e) => ({ ok: false, reason: String(e?.message ?? e) }))
    if (!go?.ok) { result.error = `去完成 not clickable: ${go?.reason ?? "?"}`; return result }
    steps.push("clicked 去完成 (.click)")
    await sleep(1500)

    // 2) Option picker: click the first template/option (native click).
    if (pickOption) {
      const st = await session.evaluate(pickerState, { pickRe: OPTION_RE.source }).catch(() => ({ open: false }))
      if (st?.open) {
        result.picker = st.sample
        const t = await session.evaluate(clickOption, { pickRe: OPTION_RE.source }).catch(() => ({ ok: false }))
        if (t?.ok) { result.picked = t.label; steps.push(`picked option: ${t.label}`) }
      }
    } else {
      steps.push("picker left for caller")
    }
    result.opened = true
    return result
  } catch (e) {
    result.error = String(e?.message ?? e)
    return result
  }
}

/**
 * FULLY complete the "选择工作领域" task. Verified live 2026-11-15: 去完成 →
 * check one field → 确定 credits the task in-page and the card flips to 领奖励,
 * which this then claims (1800 → 1900 points observed). Other interactive tasks
 * need real content generation and are NOT handled here — see openInteractiveTask
 * for the picker-only path.
 *
 * @param {object} o
 * @param {string} [o.code]    default select_work_fields
 * @param {string} [o.field]   preferred field label (e.g. 办公/金融); default 办公
 * @param {object} o.session   open CdpSession on agent-explore
 * @returns {Promise<{code:string, opened:boolean, checked?:string, confirmed:boolean,
 *   claimed?:string|null, pointsBefore?:string|null, pointsAfter?:string|null,
 *   error?:string, steps:string[]}>}
 */
export async function completeWorkFieldSelection(o = {}) {
  const { code = "select_work_fields", session } = o
  const field = o.field || "办公"
  const result = {
    code, opened: false, checked: null, confirmed: false, claimed: null,
    pointsBefore: null, pointsAfter: null, error: null, steps: [],
  }
  try {
    const present = await session.evaluate(cardPresent, code).catch(() => false)
    if (!present) { result.error = "task card not rendered"; return result }

    const go = await session.evaluate(clickTaskGo, { code, labelRe: "去完成|去做任务" }).catch(() => ({ ok: false }))
    if (!go?.ok) { result.error = `去完成 not clickable: ${go?.reason ?? "?"}`; return result }
    result.opened = true; result.steps.push("clicked 去完成")
    await sleep(1800)

    const chk = await session.evaluate(selectWorkFieldPanel, { label: field }).catch(() => ({ ok: false }))
    if (!chk?.ok) { result.error = `no work-field panel: ${chk?.reason ?? "?"}`; return result }
    result.checked = chk.label || "first"
    result.steps.push(`checked field: ${result.checked}`)
    await sleep(500)

    const cf = await session.evaluate(confirmDialog).catch(() => ({ ok: false }))
    if (!cf?.ok) { result.error = "no 确定 button"; return result }
    result.confirmed = true; result.steps.push("clicked 确定")
    await sleep(3200)

    result.pointsBefore = await session.evaluate(readPoints).catch(() => null)
    const cl = await session.evaluate(claimCard, code).catch(() => ({ ok: false }))
    result.claimed = cl?.ok ? cl.label : null
    result.steps.push(cl?.ok ? `claimed: ${cl.label}` : `claim skipped: ${cl?.reason ?? "?"}`)
    await sleep(1600)
    result.pointsAfter = await session.evaluate(readPoints).catch(() => null)
    return result
  } catch (e) {
    result.error = String(e?.message ?? e)
    return result
  }
}

// Which interactive tasks this module can FULLY complete.
// Verified live 2026-11-15:
//   * select_work_fields  → in-page checkbox panel (completeWorkFieldSelection)
//   * document/excel/ppt/schedule → 去完成 → template → SEND in main chat → claim
//     (completeGenerateTask)
// daily work is attempted with the same generate flow (it opens the main chat).
export const COMPLETABLE_TASKS = new Set([
  "select_work_fields",
  "pc_task_complete_work_task_daily",
  "pc_task_generate_document_v2",
  "pc_task_generate_excel_v2",
  "pc_task_generate_ppt_v2",
  "pc_task_create_schedule_v2",
])

/**
 * FULLY complete a "generate" style interactive task. Verified live 2026-11-15:
 * 去完成 (native click) → click a template → the template fills the MAIN chat
 * input → SEND it there → the task credits (status 1 → 2) → reload the activity
 * and claim it (status 2 → 3, +100). All clicks must be native .click(); synthetic
 * coordinate dispatch does NOT work for these buttons.
 *
 * @param {object} o
 * @param {string} o.code       the reward code
 * @param {object} o.session    open CdpSession on agent-explore
 * @param {number} [o.port]     CDP port for the main-chat target lookup
 * @returns {Promise<{code:string, opened:boolean, picked?:string, sent:boolean,
 *   claimed?:string|null, error?:string, steps:string[]}>}
 */
export async function completeGenerateTask(o = {}) {
  const { code, session } = o
  const port = Number(o.port ?? DEFAULT_PORT)
  const result = { code, opened: false, picked: null, sent: false, claimed: null, error: null, steps: [] }
  try {
    if (!(await session.evaluate(cardPresent, code).catch(() => false))) { result.error = "task card not rendered"; return result }

    // 1) 去完成 → recommended-prompt dialog
    const go = await session.evaluate(clickTaskGo, { code, labelRe: "去完成|去做任务" }).catch(() => ({ ok: false }))
    if (!go?.ok) { result.error = `去完成 not clickable: ${go?.reason ?? "?"}`; return result }
    result.opened = true; result.steps.push("clicked 去完成")
    await sleep(1800)

    // 2) Click a template → it fills the MAIN chat input.
    //    Some tasks (每日工作任务) open NO dialog: 去完成 just switches to the main
    //    chat. In that case we type our own minimal prompt below instead.
    const t = await session.evaluate(clickTemplateOption).catch(() => ({ ok: false }))
    if (t?.ok) {
      result.picked = t.label; result.steps.push(`picked template: ${t.label}`)
      await sleep(2000)
    } else {
      result.steps.push(`no template dialog (${t?.reason ?? "?"}) — will type a prompt in main chat`)
      await sleep(1200)
    }

    // 3) SEND in the main chat window — this is what credits the task.
    const sendFn = o.send ?? sendInMainChat
    const prompt = t?.ok ? undefined : (o.prompt ?? DEFAULT_PROMPTS[code] ?? "帮我整理一份本周工作要点清单。")
    const send = await sendFn(port, prompt)
    if (!send.ok) { result.error = `send failed: ${send.reason}`; return result }
    result.sent = true
    result.steps.push(`sent in main chat${send.typed ? " (typed prompt)" : ""}${send.value ? `: ${send.value.slice(0, 18)}…` : ""}`)
    await sleep(2800)

    // 4) reload the activity so the card reflects status 2, then claim it (.click)
    await session.navigate(ACTIVITY).catch(() => {})
    await sleep(3500)
    for (let i = 0; i < 20; i++) { if (await session.evaluate(cardPresent, code).catch(() => false)) break; await sleep(500) }
    // Reward may need a few polls before the server releases it — see
    // claimRewardPolling's note. Never report "rejected" as success.
    const claim = await claimRewardPolling({
      code, session, attempts: o.claimAttempts ?? 4, gapMs: o.claimGapMs ?? 8000,
      settleMs: o.claimSettleMs,
    })
    result.claimed = claim.claimed
    result.steps.push(...claim.steps)
    await sleep(1200)
    return result
  } catch (e) {
    result.error = String(e?.message ?? e)
    return result
  }
}

/**
 * Complete every completable task in `codes` (default: only what's supported),
 * claiming each reward. Tasks outside COMPLETABLE_TASKS are reported as
 * unsupported rather than silently skipped.
 */
export async function completeTasks(o = {}) {
  const port = Number(o.port ?? DEFAULT_PORT)
  const codes = Array.isArray(o.codes) ? o.codes : [...COMPLETABLE_TASKS]
  const out = { clientFound: false, results: [], error: null }
  if (!(await isCdpUp(port, 1500))) {
    if (!o.autoLaunch) { out.error = "cdp-not-reachable"; return out }
    if (isDoubaoRunning()) { out.error = "client-running-without-debug"; return out }
    const launched = await launchClient({ port })
    if (!launched.ok) { out.error = launched.error ?? "launch-failed"; return out }
  }
  out.clientFound = true
  let session = null
  try {
    session = await connectSession({ port, activity: ACTIVITY })
    // Multi-account guard: before spending quota or claiming, verify the client
    // webview is still on the account whose cookie the caller passed. Without
    // this, a batch patrol could drive tasks into whichever account the client
    // drifted to. Verify-only in spirit; a re-assert keeps a drifted jar honest.
    if (o.cookie) {
      const { assertClientAccount } = await import("./client-switch.mjs")
      const guard = await assertClientAccount(session, o.cookie).catch((e) => ({ ok: false, error: String(e?.message ?? e) }))
      if (!guard.ok) { out.error = `账号守卫拒绝：${guard.error ?? "指纹不一致"}`; return out }
      out.accountGuard = guard
    }
    for (const code of codes) {
      if (code === "select_work_fields") {
        out.results.push(await completeWorkFieldSelection({ code, session, field: o.field }))
      } else {
        out.results.push(await completeGenerateTask({ code, session, port }))
      }
    }
    // Final sweep: claim anything still sitting at 领奖励 (including tasks that
    // only became claimable after the server settled them). Kept short here so
    // `tasks-complete` stays bounded; use `tasks-claim` for longer polling.
    if (o.claimSweep !== false) {
      out.claimSweep = await claimPendingRewards({
        session,
        attempts: o.claimAttempts ?? 3,
        gapMs: o.claimGapMs ?? 6000,
        settleMs: o.claimSettleMs,
      })
    }
    return out
  } catch (e) {
    out.error = String(e?.message ?? e)
    return out
  } finally {
    await safeClose(session)
  }
}

/**
 * Claim every reward already sitting at 领奖励, with polling. This is the
 * "tasks are done, just wait for the server" path: it never clicks 去完成 and
 * never sends a conversation — it only collects rewards the server will release.
 *
 * @param {object} o
 * @param {string[]} [o.codes]      restrict to these codes
 * @param {number} [o.attempts=8]
 * @param {number} [o.gapMs=15000]
 * @param {boolean}[o.autoLaunch]
 * @returns {Promise<{clientFound:boolean, found:object[], results:object[],
 *   claimed:string[], error:string|null}>}
 */
export async function claimAllPending(o = {}) {
  const port = Number(o.port ?? DEFAULT_PORT)
  const out = { clientFound: false, found: [], results: [], claimed: [], error: null }
  if (!(await isCdpUp(port, 1500))) {
    if (!o.autoLaunch) { out.error = "cdp-not-reachable"; return out }
    if (isDoubaoRunning()) { out.error = "client-running-without-debug"; return out }
    const launched = await launchClient({ port })
    if (!launched.ok) { out.error = launched.error ?? "launch-failed"; return out }
  }
  out.clientFound = true
  let session = null
  try {
    session = await connectSession({ port, activity: ACTIVITY })
    // Give the activity page a moment to render the cards (no reload: reloading
    // an already-healthy page intermittently blanks it).
    for (let i = 0; i < 30; i++) {
      const any = await session.evaluate(() => !!document.querySelector("[data-reward-code]")).catch(() => false)
      if (any) break
      await sleep(500)
    }
    const r = await claimPendingRewards({
      session, codes: o.codes, attempts: o.attempts, gapMs: o.gapMs,
    })
    out.found = r.found
    out.results = r.results
    out.claimed = r.claimed
    return out
  } catch (e) {
    out.error = String(e?.message ?? e)
    return out
  } finally {
    await safeClose(session)
  }
}

/**
 * Drive every interactive task's open (去完成 + picker). Gated by `autoTasks`
 * (default OFF) at the caller. This does NOT send a conversation or claim.
 *
 * @returns {Promise<{clientFound:boolean, results:object[], error?:string}>}
 */
export async function openInteractiveTasks(o = {}) {
  const port = Number(o.port ?? DEFAULT_PORT)
  const codes = Array.isArray(o.codes) ? o.codes : Object.keys(DEFAULT_PROMPTS)
  const out = { clientFound: false, results: [], error: null }
  if (!(await isCdpUp(port, 1500))) {
    if (!o.autoLaunch) { out.error = "cdp-not-reachable"; return out }
    if (isDoubaoRunning()) { out.error = "client-running-without-debug"; return out }
    const launched = await launchClient({ port })
    if (!launched.ok) { out.error = launched.error ?? "launch-failed"; return out }
  }
  out.clientFound = true
  let session = null
  try {
    session = await connectSession({ port, activity: ACTIVITY })
    for (const code of codes) {
      out.results.push(await openInteractiveTask({ code, session, timeoutMs: o.timeoutMs, pickOption: o.pickOption }))
    }
    return out
  } catch (e) {
    out.error = String(e?.message ?? e)
    return out
  } finally {
    await safeClose(session)
  }
}
