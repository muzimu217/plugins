import { describe, expect, test, mock } from "bun:test"
import { fetchDoubaoProfile, displayName } from "./lib/doubao-profile.mjs"

// A fake fetch that returns a fixed JSON body, so the test never touches the
// network and never depends on a real Doubao account.
function jsonFetch(body, { status = 200, ok = true } = {}) {
  return async () => ({
    ok,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  })
}

const COOKIE = "sessionid=abc; sid_tt=xyz; uid_tt=1234567890abcdef1234567890abcdef"

describe("fetchDoubaoProfile", () => {
  test("reads data.name from accounts.doubao.com", async () => {
    const fetchImpl = jsonFetch({ data: { name: "木长沙", screen_name: "木长沙", avatar_url: "http://x/y.png" } })
    const r = await fetchDoubaoProfile(COOKIE, { fetchImpl })
    expect(r.ok).toBe(true)
    expect(r.name).toBe("木长沙")
    expect(r.screenName).toBe("木长沙")
    expect(r.avatarUrl).toBe("http://x/y.png")
  })

  test("falls back to data.screen_name when name is empty", async () => {
    const fetchImpl = jsonFetch({ data: { screen_name: "只显示名" } })
    const r = await fetchDoubaoProfile(COOKIE, { fetchImpl })
    expect(r.ok).toBe(true)
    expect(r.name).toBe("只显示名")
  })

  test("rejects when there is no data", async () => {
    const fetchImpl = jsonFetch({ message: "error" })
    const r = await fetchDoubaoProfile(COOKIE, { fetchImpl })
    expect(r.ok).toBe(false)
    expect(r.error).toContain("data")
  })

  test("rejects a response missing the name field", async () => {
    const fetchImpl = jsonFetch({ data: { uid: "123" } })
    const r = await fetchDoubaoProfile(COOKIE, { fetchImpl })
    expect(r.ok).toBe(false)
    expect(r.error).toContain("昵称")
  })

  test("rejects a non-JSON body", async () => {
    const fetchImpl = jsonFetch("<!doctype html>", { ok: true })
    const r = await fetchDoubaoProfile(COOKIE, { fetchImpl })
    expect(r.ok).toBe(false)
  })

  test("rejects an HTTP error status", async () => {
    const fetchImpl = jsonFetch({ message: "forbidden" }, { status: 403, ok: false })
    const r = await fetchDoubaoProfile(COOKIE, { fetchImpl })
    expect(r.ok).toBe(false)
    expect(r.error).toContain("403")
  })

  test("aborts and returns ok:false on timeout", async () => {
    const slow = (url, init) => new Promise((resolve, reject) => {
      const t = setTimeout(() => resolve({ ok: true, status: 200, text: async () => "{}" }), 5000)
      init?.signal?.addEventListener?.("abort", () => { clearTimeout(t); const e = new Error("aborted"); e.name = "AbortError"; reject(e) })
    })
    const r = await fetchDoubaoProfile(COOKIE, { fetchImpl: slow, timeoutMs: 30 })
    expect(r.ok).toBe(false)
    expect(r.error).toContain("超时")
  })

  test("empty cookie is a hard fail", async () => {
    const r = await fetchDoubaoProfile("", { fetchImpl: jsonFetch({ data: { name: "x" } }) })
    expect(r.ok).toBe(false)
  })

  test("targets accounts.doubao.com, not www.doubao.com", async () => {
    let hit = ""
    const fetchImpl = async (url) => { hit = url; return { ok: true, status: 200, text: async () => JSON.stringify({ data: { name: "ok" } }) } }
    await fetchDoubaoProfile(COOKIE, { fetchImpl })
    expect(hit).toContain("accounts.doubao.com/passport/account/info/v2/")
    expect(hit).toContain("aid=582478")
  })
})

describe("displayName", () => {
  test("prefers the real nickname", () => {
    expect(displayName({ ok: true, name: "木长沙" }, "aabbccdd")).toBe("木长沙")
  })
  test("falls back to a fingerprint label when no profile", () => {
    expect(displayName(null, "aabbccdd")).toBe("豆包 aabbccdd")
  })
  test("falls back when profile has no name", () => {
    expect(displayName({ ok: false }, "aabbccdd")).toBe("豆包 aabbccdd")
  })
})
