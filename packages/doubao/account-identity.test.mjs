import { describe, expect, test } from "bun:test"
import {
  cookieHeaderOf,
  cookiePreview,
  identityMatches,
  isIdentityCookie,
  parseCookieHeader,
  sessionFingerprint,
} from "./lib/account-identity.mjs"

const jar = (uid) =>
  `dbx-web-theme=light; s_v_web_id=verify_abc; sessionid=sess-${uid}; sessionid_ss=sess-${uid}; sid_tt=sess-${uid}; uid_tt=${uid}; passport_csrf_token=csrf-${uid}; msToken=rotating-${Math.random()}`

describe("account identity", () => {
  test("parses a cookie header, keeping '=' inside values", () => {
    const rows = parseCookieHeader("a=1; sid_tt=eYJ9=abc==; b=2")
    expect(rows).toEqual([
      { name: "a", value: "1" },
      { name: "sid_tt", value: "eYJ9=abc==" },
      { name: "b", value: "2" },
    ])
  })

  test("parses a CDP cookie array and rebuilds the header", () => {
    const rows = [{ name: "sessionid", value: "x" }, { name: "uid_tt", value: "y" }, { name: "ignored", value: "" }]
    expect(cookieHeaderOf(rows)).toBe("sessionid=x; uid_tt=y; ignored=")
  })

  test("the fingerprint is stable when rotating tokens change", () => {
    const a = jar("acct-one")
    const b = jar("acct-one")
    expect(sessionFingerprint(a)).toBe(sessionFingerprint(b))
    expect(sessionFingerprint(a)).toHaveLength(24)
  })

  test("a rotating security cookie does not change the fingerprint", () => {
    const base = jar("acct-one")
    const rotated = base
      .replace(/sid_tt=sess-acct-one/, "sid_tt=ROTATED")
      .replace(/passport_csrf_token=csrf-acct-one/, "passport_csrf_token=ROTATED")
      .replace(/uid_tt=acct-one/, "uid_tt=ROTATED-UID")
      + "; sid_guard=brand-new; multi_sids=also-new; msToken=rotated-again"
    expect(sessionFingerprint(rotated)).toBe(sessionFingerprint(base))
  })

  test("a pasted header and a CDP jar with different cookie sets still match", () => {
    // The common real case: a manually pasted jar has fewer cookies than CDP's
    // Network.getCookies. Only the session anchor must agree.
    const pasted = "sessionid=sess-acct-one; uid_tt=acct-one; passport_csrf_token=x"
    const cdp = [
      { name: "sessionid", value: "sess-acct-one" },
      { name: "sessionid_ss", value: "sess-acct-one" },
      { name: "sid_guard", value: "rotating" },
      { name: "multi_sids", value: "rotating" },
      { name: "msToken", value: "rotating" },
    ]
    expect(sessionFingerprint(pasted)).toBe(sessionFingerprint(cdp))
  })

  test("two accounts never share a fingerprint", () => {
    expect(sessionFingerprint(jar("acct-one"))).not.toBe(sessionFingerprint(jar("acct-two")))
  })

  test("a jar with no session cookie is unknown, never a false match", () => {
    expect(sessionFingerprint("dbx-web-theme=light; ttwid=abc")).toBe("")
    expect(identityMatches("dbx-web-theme=light", jar("acct-one"))).toBeNull()
  })

  test("identityMatches compares a CDP jar against a stored header", () => {
    const rows = parseCookieHeader(jar("acct-one"))
    expect(identityMatches(rows, jar("acct-one"))).toBe(true)
    expect(identityMatches(rows, jar("acct-two"))).toBe(false)
  })

  test("device cookies are not identity cookies", () => {
    for (const n of ["ttwid", "s_v_web_id", "msToken", "dbx-web-theme", "i18next"]) {
      expect(isIdentityCookie(n)).toBe(false)
    }
    for (const n of ["sessionid", "sessionid_ss", "sid_tt", "uid_tt", "passport_csrf_token", "LARK_SUITE_ACCESS_TOKEN"]) {
      expect(isIdentityCookie(n)).toBe(true)
    }
  })

  test("a preview never carries a cookie value", () => {
    const p = cookiePreview(jar("acct-one"))
    expect(p.count).toBeGreaterThan(0)
    expect(p.fingerprint).toHaveLength(24)
    expect(JSON.stringify(p)).not.toContain("sess-")
  })
})
