import { describe, expect, test } from "bun:test"
import { bindConversationModel } from "./lib/conversation-model.mjs"

function stubFetch(reply) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify(reply), { status: 200 })
  }
  return { calls, restore: () => { globalThis.fetch = real } }
}

describe("bindConversationModel", () => {
  test("writes cmd 1114 with the model key onto the conversation", async () => {
    const { calls, restore } = stubFetch({ status_code: 0, status_desc: "OK" })
    const r = await bindConversationModel({
      cookie: "sessionid=abc",
      conversationId: "38452976506424322",
      modelItemKey: "person-glm-5-3-261111",
      reasoningEffort: 5,
    })
    restore()

    expect(r.ok).toBe(true)
    expect(calls).toHaveLength(1)
    const url = new URL(calls[0].url)
    expect(url.pathname).toBe("/im/conversation/modify")
    // These three were the difference between 712010202 and success.
    expect(url.searchParams.get("aid")).toBe("582478")
    expect(url.searchParams.has("device_id")).toBe(true)
    expect(url.searchParams.has("web_tab_id")).toBe(true)
    expect(calls[0].init.headers["agw-js-conv"]).toBe("str")
    expect(calls[0].init.headers["content-type"]).toContain("encoding=utf-8")

    const body = JSON.parse(calls[0].init.body)
    expect(body.cmd).toBe(1114)
    const up = body.uplink_body.modify_conversation_uplink_body
    expect(up.conversation_id).toBe("38452976506424322")
    expect(up.model_item_key).toBe("person-glm-5-3-261111")
    expect(up.reasoning_effort).toBe("5")
    expect(up.mode_id).toBe("3")
    expect(up.conversation_type).toBe(3)
  })

  test("a business error is reported, not swallowed", async () => {
    const { restore } = stubFetch({ status_code: 712010202, status_desc: "参数错误" })
    const r = await bindConversationModel({ cookie: "a=b", conversationId: "1", modelItemKey: "9" })
    restore()
    expect(r.ok).toBe(false)
    expect(r.code).toBe(712010202)
    expect(r.error).toContain("712010202")
  })

  test("missing inputs short-circuit without a request", async () => {
    let called = 0
    const real = globalThis.fetch
    globalThis.fetch = async () => { called++; return new Response("{}") }
    expect((await bindConversationModel({ cookie: "", conversationId: "1", modelItemKey: "9" })).ok).toBe(false)
    expect((await bindConversationModel({ cookie: "a=b", conversationId: "", modelItemKey: "9" })).ok).toBe(false)
    expect((await bindConversationModel({ cookie: "a=b", conversationId: "1", modelItemKey: "" })).ok).toBe(false)
    globalThis.fetch = real
    expect(called).toBe(0)
  })

  test("a network failure becomes an error object, never a throw", async () => {
    const real = globalThis.fetch
    globalThis.fetch = async () => { throw new Error("boom") }
    const r = await bindConversationModel({ cookie: "a=b", conversationId: "1", modelItemKey: "9" })
    globalThis.fetch = real
    expect(r.ok).toBe(false)
    expect(r.error).toContain("boom")
  })
})
