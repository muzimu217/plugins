// A standalone, read-only campaign reader for the multi-account CLI.
//
// index.mjs has its own `fetchDoubaoStatus` wrapped in the host's cooldown
// ledger. The batch runner needs the *same* status shape for an arbitrary
// cookie, without a host hook, without a per-account ledger and without ever
// writing anything. This module is that reader: one POST to the detail API,
// then the same mapping into the campaign.mjs shape.

import { claimableCredit, claimTargets, todoTasks } from "./campaign.mjs"
import { deviceIdsForSeed } from "./device-seed.mjs"

const DETAIL_URL = "https://www.doubao.com/alice/ug/campaign/v3/detail/"
const GROUP = "pc_incentive_task_mvp_v3"
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

const COMMON_PARAMS = {
  version_code: "20800",
  language: "zh",
  device_platform: "web",
  doubao_device_platform: "web",
  aid: "497858",
  real_aid: "497858",
  pkg_type: "release_version",
  pc_version: "2.32.6",
  doubao_pc_version: "5.72.66",
  samantha_web: "1",
  web_platform: "desktop",
  "use-olympus-account": "1",
  web_tab_id: "0",
}

const AUTH_FAIL = /(请(重新)?登录|登录(已)?失效|未登录|请完成验证|安全验证|人机验证|验证码|captcha|风控|账号异常)/i

/** `recommend_prompts` arrive as JSON strings, not objects. */
export function recommendPrompts(task) {
  const out = []
  for (const item of Array.isArray(task?.recommend_prompts) ? task.recommend_prompts : []) {
    let p = item
    if (typeof item === "string") {
      try { p = JSON.parse(item) } catch { p = { prompt: item } }
    }
    if (!p || typeof p !== "object") continue
    const prompt = typeof p.prompt === "string" ? p.prompt.trim() : ""
    if (!prompt) continue
    out.push({
      prompt,
      title: typeof p.show_prompt === "string" ? p.show_prompt : "",
      skill: typeof p.skill_name === "string" ? p.skill_name : "",
    })
  }
  return out
}

/** Map one detail response onto the shape every other module already speaks. */
export function mapDetailBody(body, http = 200) {
  const fail = (extra) => ({ auth: false, checkin: null, totalAmount: 0, http, ...extra })
  if (http === 401 || http === 403) return fail({ loginInvalid: true, code: "login-invalid" })
  if (!body || typeof body !== "object") return fail({ unexpected: true, code: `HTTP ${http}` })
  if (Number(body.code) === 710012001) return fail({ loginInvalid: true, code: "login-invalid" })
  if (Number(body.code) !== 0) return fail({ unexpected: true, code: `code ${body.code}` })
  const hay = `${body.msg ?? ""} ${body.message ?? ""}`
  if (AUTH_FAIL.test(hay)) return fail({ loginInvalid: true, code: "login-invalid" })

  const d = body.data ?? {}
  const tasks = Array.isArray(d.tasks) ? d.tasks : []
  const signin = tasks.find((t) => t?.task_kind === "daily_signin")
  const c = signin?.daily_checkin || {}
  return {
    auth: true,
    http,
    code: 0,
    checkin: signin
      ? {
          checkedIn: c.checked_in_today === true,
          continuousDays: Number(c.continuous_days) || 0,
          totalDays: Number(c.total_days) || 0,
          lastDate: typeof c.last_checkin_date === "string" ? c.last_checkin_date : null,
          rewardAmount: Number(c.reward?.reward_amount) || 0,
        }
      : null,
    totalAmount: Number(d.progress?.total_amount) || 0,
    milestones: (Array.isArray(d.milestones) ? d.milestones : [])
      .filter((m) => m && m.task_kind === "points_milestone")
      .map((m) => ({
        code: String(m.campaign_code ?? ""),
        threshold: Number(m.milestone_threshold) || 0,
        status: Number(m.task_status),
        reward: Number(m.reward_summaries?.[0]?.reward_amount) || 0,
        title: typeof m.title === "string" ? m.title : "",
      })),
    tasks: tasks.map((t) => ({
      code: String(t.campaign_code ?? ""),
      kind: String(t.task_kind ?? ""),
      status: Number(t.task_status),
      reward: Number(t.reward_summaries?.[0]?.reward_amount) || 0,
      title: typeof t.title === "string" ? t.title : "",
      type: String(t.campaign_type ?? ""),
      prompts: recommendPrompts(t),
    })),
  }
}

/**
 * Read one account's campaign. Read-only: no claim, no task, no state write.
 * @param {string} cookie full doubao.com Cookie header
 */
export async function readCampaign(cookie, { deviceSeed = "", timeoutMs = 20000, fetchImpl = globalThis.fetch } = {}) {
  if (!cookie) return { auth: false, loginInvalid: true, checkin: null, totalAmount: 0, code: "no-cookie" }
  const ids = deviceIdsForSeed(deviceSeed)
  const params = new URLSearchParams({
    ...COMMON_PARAMS,
    web_id: ids.web_id,
    tea_uuid: ids.tea_uuid,
    device_id: "",
    region: "",
    sys_region: "",
  })
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetchImpl(`${DETAIL_URL}?${params}`, {
      method: "POST",
      headers: {
        Cookie: String(cookie),
        "Content-Type": "application/json",
        Accept: "application/json, text/plain, */*",
        Referer: "https://www.doubao.com/pc/agent-explore",
        Origin: "https://www.doubao.com",
        "User-Agent": UA,
      },
      body: JSON.stringify({ campaign_group_code: GROUP }),
      signal: ctrl.signal,
    })
    if (res.status === 429) return { auth: false, cooling: true, checkin: null, totalAmount: 0, code: "rate-limited" }
    const text = await res.text()
    let body = null
    try { body = JSON.parse(text) } catch {}
    return mapDetailBody(body, res.status)
  } catch (e) {
    return { auth: false, unexpected: true, checkin: null, totalAmount: 0, code: String(e?.message ?? e) }
  } finally {
    clearTimeout(timer)
  }
}

/** One-line, non-secret summary for the CLI and the account panel. */
export function summarizeCampaign(st) {
  if (!st || st.loginInvalid) return "会话已失效，请重新捕获 Cookie"
  if (st.cooling) return "豆包限流中，稍后再查"
  if (st.unexpected) return `接口异常（${st.code}）`
  const claimable = claimableCredit(st)
  const targets = claimTargets(st)
  const todos = todoTasks(st)
  return [
    `累计 ${st.totalAmount} 点`,
    st.checkin ? (st.checkin.checkedIn ? "今日已签" : "今日未签") : "无签到任务",
    claimable > 0 ? `待领 ${claimable} 点／${targets.length} 项` : "无待领奖励",
    todos.length ? `${todos.length} 个任务可做` : "无待做任务",
  ].join(" · ")
}
