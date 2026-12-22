// The switch engine against a fake CDP session that keeps a real cookie jar.
// No client, no GUI, no network — but the delete/rewrite/reload/verify order
// is exercised exactly as it is against the desktop client.

import { describe, expect, test } from "bun:test"
import { cookieHeaderOf, sessionFingerprint } from "./lib/account-identity.mjs"
import {
  assertClientAccount,
  probeCookieWrite,
  verifyClientAccount,
  readClientIdentity,
  restoreClientAccount,
  switchClientAccount,
  uidFromJar,
} from "./lib/client-switch.mjs"

const IDENTITY = ["sessionid", "sessionid_ss", "sid_tt", "sid_guard", "uid_tt", "passport_csrf_token", "has_biz_token"]
const DEVICES = ["ttwid", "s_v_web_id", "msToken", "dbx-web-theme"]

function jarOf(tag) {
  return [
    ...IDENTITY.map((name) => ({
      name,
      value: `${tag}-${name}`,
      domain: ".doubao.com",
      path: "/",
      secure: name === "sessionid_ss",
      httpOnly: name !== "passport_csrf_token",
      expires: -1,
    })),
    ...DEVICES.map((name) => ({ name, value: `device-${name}`, domain: "www.doubao.com", path: "/", secure: false, httpOnly: false, expires: -1 })),
  ]
}

const headerOf = (tag) => cookieHeaderOf(jarOf(tag).filter((c) => IDENTITY.includes(c.name)))

class FakeClient {
  constructor(tag, { reinjectOnReload, corruptReadsUntilReload = 0 } = {}) {
    this.jar = jarOf(tag)
    this.reinjectOnReload = reinjectOnReload
    // Model a native layer that keeps serving its own session cookie on every
    // read until the client is reloaded again (which is what rollback does).
    this.corruptReadsUntilReload = corruptReadsUntilReload
    this.writes = 0
    this.deletes = 0
    this.deleteCalls = []
    this.reloadCount = 0
  }
  get connect() {
    const self = this
    return async () => self.session()
  }
  session() {
    const self = this
    return {
      async getCookies() {
        const jar = self.jar.map((c) => ({ ...c }))
        if (self.reloadCount < self.corruptReadsUntilReload) {
          const row = jar.find((c) => c.name === "sessionid")
          if (row) row.value = "A-sessionid"
        }
        return jar
      },
      async send(method, params) {
        if (method === "Network.setCookie") {
          self.writes++
          const row = {
            name: params.name,
            value: params.value,
            domain: params.domain || ".doubao.com",
            path: params.path || "/",
            secure: Boolean(params.secure),
            httpOnly: Boolean(params.httpOnly),
            expires: params.expires ?? -1,
          }
          const at = self.jar.findIndex((c) => c.name === row.name && c.domain === row.domain && c.path === row.path)
          if (at >= 0) self.jar[at] = row
          else self.jar.push(row)
          return { success: true }
        }
        if (method === "Network.deleteCookies") {
          self.deletes++
          self.deleteCalls.push({ ...params })
          // Live finding 2026-11-14: a bare {name} delete leaves a host-only
          // cookie behind; only a scope-qualified delete removes it. Model that
          // so the suite actually catches a regression to name-only deletes.
          const scoped = Boolean(params.domain || params.url)
          self.jar = self.jar.filter((c) => {
            if (c.name !== params.name) return true
            if (scoped) return false
            return c.domain === "www.doubao.com"
          })
          return {}
        }
        if (method === "Page.reload") {
          self.reloadCount++
          self.reinjectOnReload?.(self.jar)
          return {}
        }
        return {}
      },
      async navigate() { return {} },
      async close() {},
    }
  }
  get fingerprint() { return sessionFingerprint(this.jar) }
}

const fast = { reloadMs: 0, restoreMs: 0 }

describe("client account switch", () => {
  test("readClientIdentity reports a fingerprint and a display-only uid", async () => {
    const c = new FakeClient("A")
    const r = await readClientIdentity({ connect: c.connect })
    expect(r.ok).toBe(true)
    expect(r.fingerprint).toHaveLength(24)
    expect(r.uid).toContain("A-uid_tt")
    expect(r.count).toBe(IDENTITY.length + DEVICES.length)
  })

  test("switching changes the session fingerprint and preserves device cookies", async () => {
    const c = new FakeClient("A")
    const before = c.fingerprint
    const target = sessionFingerprint(headerOf("B"))
    const r = await switchClientAccount({ cookie: headerOf("B"), connect: c.connect, ...fast })
    expect(r.ok).toBe(true)
    expect(r.switched).toBe(true)
    expect(r.from).toBe(before)
    expect(r.to).toBe(target)
    expect(c.fingerprint).toBe(target)
    for (const n of DEVICES) expect(c.jar.some((x) => x.name === n && x.value === `device-${n}`)).toBe(true)
    expect(r.snapshot.length).toBe(IDENTITY.length + DEVICES.length)
  })

  test("switching to the already-signed-in account writes nothing", async () => {
    const c = new FakeClient("A")
    const r = await switchClientAccount({ cookie: headerOf("A"), connect: c.connect, ...fast })
    expect(r.ok).toBe(true)
    expect(r.switched).toBe(false)
    expect(c.writes).toBe(0)
    expect(c.deletes).toBe(0)
  })

  test("a failed verification rolls the client back to its original account", async () => {
    const original = jarOf("A")
    const c = new FakeClient("A", {
      // The native layer keeps serving its own session on every read, so the
      // switch cannot verify even after the retry. Only a reload during the
      // rollback clears it — which is exactly what must be reported.
      corruptReadsUntilReload: 2,
    })
    const before = c.fingerprint
    const r = await switchClientAccount({ cookie: headerOf("B"), connect: c.connect, ...fast })
    expect(r.ok).toBe(false)
    expect(r.code).toBe("switch-verify-failed")
    expect(r.restored).toBe(true)
    expect(c.fingerprint).toBe(before)
    expect(c.jar.find((x) => x.name === "sessionid").value).toBe(original.find((x) => x.name === "sessionid").value)
  })

  test("restoreClientAccount puts the original jar back and verifies it", async () => {
    const c = new FakeClient("A")
    const snapshot = c.jar.map((x) => ({ ...x }))
    const before = c.fingerprint
    await switchClientAccount({ cookie: headerOf("B"), connect: c.connect, ...fast })
    expect(c.fingerprint).not.toBe(before)
    const r = await restoreClientAccount({ snapshot, connect: c.connect, reloadMs: 0 })
    expect(r.ok).toBe(true)
    expect(r.restored).toBe(true)
    expect(c.fingerprint).toBe(before)
  })

  test("a snapshot that cannot be restored is reported, never swallowed", async () => {
    const r = await restoreClientAccount({ snapshot: [], connect: new FakeClient("A").connect, reloadMs: 0 })
    expect(r.ok).toBe(false)
    expect(r.restored).toBe(false)
    expect(r.error).toContain("快照")
  })

  test("a cookie with no session fields is refused before touching the client", async () => {
    const c = new FakeClient("A")
    const r = await switchClientAccount({ cookie: "dbx-web-theme=dark", connect: c.connect, ...fast })
    expect(r.ok).toBe(false)
    expect(r.code).toBe("no-identity-in-cookie")
    expect(c.writes).toBe(0)
  })

  test("every identity delete is scope-qualified (a bare name-only delete is not enough)", async () => {
    const c = new FakeClient("A")
    await switchClientAccount({ cookie: headerOf("B"), connect: c.connect, ...fast })
    expect(c.deleteCalls.length).toBeGreaterThan(0)
    const scopedNames = new Set(c.deleteCalls.filter((d) => d.domain || d.url).map((d) => d.name))
    for (const n of IDENTITY) expect(scopedNames.has(n)).toBe(true)
  })

  test("restore leaves no duplicate identity cookie at two scopes", async () => {
    const c = new FakeClient("A")
    const snapshot = c.jar.map((x) => ({ ...x }))
    await switchClientAccount({ cookie: headerOf("B"), connect: c.connect, ...fast })
    // Simulate a stale host-only session cookie that a name-only delete would
    // have left behind during the restore.
    c.jar.push({ name: "sessionid", value: "B-sessionid", domain: "www.doubao.com", path: "/", secure: false, httpOnly: true, expires: -1 })
    const r = await restoreClientAccount({ snapshot, connect: c.connect, reloadMs: 0 })
    expect(r.ok).toBe(true)
    const dupes = c.jar.filter((x) => x.name === "sessionid")
    expect(dupes).toHaveLength(1)
    expect(dupes[0].value).toBe("A-sessionid")
  })

  test("probeCookieWrite writes and removes a throwaway cookie", async () => {
    const c = new FakeClient("A")
    const r = await probeCookieWrite({ connect: c.connect })
    expect(r).toEqual({ ok: true, written: true, removed: true })
    expect(c.jar.some((x) => x.name === "__doubao_switch_probe__")).toBe(false)
  })

  test("assertClientAccount re-asserts a drifted jar before any click", async () => {
    const c = new FakeClient("A")
    const session = c.session()
    const first = await assertClientAccount(session, headerOf("B"))
    expect(first.ok).toBe(true)
    expect(first.reasserted).toBe(true)
    expect(c.fingerprint).toBe(sessionFingerprint(headerOf("B")))
    const second = await assertClientAccount(session, headerOf("B"))
    expect(second.ok).toBe(true)
    expect(second.reasserted).toBe(false)
  })

  test("assertClientAccount refuses the click when the jar cannot be corrected", async () => {
    const c = new FakeClient("B", { corruptReadsUntilReload: 999 })
    const r = await assertClientAccount(c.session(), headerOf("B"))
    expect(r.ok).toBe(false)
    expect(r.error).toContain("拒绝点击")
  })

  test("verifyClientAccount refuses a mismatch without rewriting the client", async () => {
    const c = new FakeClient("A")
    const before = c.fingerprint
    const bad = await verifyClientAccount(c.session(), headerOf("B"))
    expect(bad.ok).toBe(false)
    expect(bad.error).toContain("拒绝点击")
    expect(c.fingerprint).toBe(before)
    expect(c.writes).toBe(0)
    expect(await verifyClientAccount(c.session(), headerOf("A"))).toEqual({ ok: true })
  })

  test("uidFromJar prefers uid_tt and falls back to sessionid", () => {
    expect(uidFromJar(jarOf("A"))).toContain("A-uid_tt")
    expect(uidFromJar([{ name: "sessionid", value: "s" }])).toBe("s")
    expect(uidFromJar([])).toBe("")
  })
})
