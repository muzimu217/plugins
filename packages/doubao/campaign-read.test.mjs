import { describe, expect, test } from "bun:test"
import { mapDetailBody, readCampaign, recommendPrompts, summarizeCampaign } from "./lib/campaign-read.mjs"

const COOKIE = "sessionid=abc; sid_tt=def; uid_tt=123"

function detail({ checkedIn = false, credits = 900, milestones = [], tasks = [] } = {}) {
  return {
    code: 0,
    data: {
      progress: { total_amount: credits },
      milestones,
      tasks: [
        {
          campaign_code: "daily_signin",
          task_kind: "daily_signin",
          task_status: checkedIn ? 3 : 1,
          title: "每日签到",
          daily_checkin: { checked_in_today: checkedIn, continuous_days: 4, reward: { reward_amount: 200 } },
        },
        ...tasks,
      ],
    },
  }
}

describe("campaign-read", () => {
  test("maps sign-in, balance, milestones and double-encoded prompts", () => {
    const st = mapDetailBody(detail({
      checkedIn: false,
      milestones: [{ task_kind: "points_milestone", campaign_code: "points_milestone_500", milestone_threshold: 500, task_status: 2, title: "累计 500 点", reward_summaries: [{ reward_amount: 200 }] }],
      tasks: [{ campaign_code: "pc_task_use_skill_v2", task_kind: "chat_activity", task_status: 1, campaign_type: "SkillUsed", title: "调用技能", reward_summaries: [{ reward_amount: 100 }], recommend_prompts: [JSON.stringify({ skill_name: "doc", show_prompt: "写周报", prompt: "帮我写周报" }), "plain prompt"] }],
    }))
    expect(st.auth).toBe(true)
    expect(st.totalAmount).toBe(900)
    expect(st.checkin.checkedIn).toBe(false)
    expect(st.checkin.rewardAmount).toBe(200)
    expect(st.milestones[0]).toMatchObject({ code: "points_milestone_500", status: 2, reward: 200 })
    expect(st.tasks[1].prompts[0]).toEqual({ prompt: "帮我写周报", title: "写周报", skill: "doc" })
    expect(st.tasks[1].prompts[1].prompt).toBe("plain prompt")
  })

  test("a dead session and an error body are never read as 'nothing to claim'", () => {
    expect(mapDetailBody({ code: 710012001 }).loginInvalid).toBe(true)
    expect(mapDetailBody(null).unexpected).toBe(true)
    expect(mapDetailBody({ code: 710010702, msg: "系统错误" }).unexpected).toBe(true)
    expect(mapDetailBody({ code: 0, msg: "请重新登录" }).loginInvalid).toBe(true)
    expect(mapDetailBody(detail(), 401).loginInvalid).toBe(true)
  })

  test("readCampaign posts with the full cookie and never writes", async () => {
    let seen
    const fetchImpl = async (url, init) => {
      seen = { url, init }
      return Response.json(detail({ checkedIn: true }))
    }
    const st = await readCampaign(COOKIE, { deviceSeed: "uid-1", fetchImpl })
    expect(seen.init.method).toBe("POST")
    expect(seen.init.headers.Cookie).toBe(COOKIE)
    expect(seen.url).toContain("/alice/ug/campaign/v3/detail/")
    expect(seen.url).toContain("aid=497858")
    expect(JSON.parse(seen.init.body)).toEqual({ campaign_group_code: "pc_incentive_task_mvp_v3" })
    expect(st.checkin.checkedIn).toBe(true)
  })

  test("a 429 is a cooldown, not an empty campaign", async () => {
    const st = await readCampaign(COOKIE, { fetchImpl: async () => new Response("slow down", { status: 429 }) })
    expect(st.cooling).toBe(true)
    expect(st.checkin).toBeNull()
  })

  test("recommendPrompts tolerates malformed entries", () => {
    expect(recommendPrompts({ recommend_prompts: ["{bad", null, 7, { prompt: " ok " }] })).toEqual([
      { prompt: "{bad", title: "", skill: "" },
      { prompt: "ok", title: "", skill: "" },
    ])
  })

  test("the summary names the pending credit and the todo count", () => {
    const st = mapDetailBody(detail({
      milestones: [{ task_kind: "points_milestone", campaign_code: "points_milestone_500", task_status: 2, reward_summaries: [{ reward_amount: 200 }] }],
      tasks: [{ campaign_code: "pc_task_use_skill_v2", task_kind: "chat_activity", task_status: 1, title: "技能" }],
    }))
    const line = summarizeCampaign(st)
    expect(line).toContain("累计 900 点")
    expect(line).toContain("待领 400 点")
    expect(line).toContain("1 个任务可做")
  })
})
