// Which Doubao account a cookie jar belongs to — without ever exposing a
// cookie value.
//
// The desktop client reports `uid_tt` as a 32-char hex string, while magpie's
// stored `auth.uid` is usually a numeric passport uid. Those are DIFFERENT
// fields, so comparing them produces a false "another account is signed in"
// verdict even when it is the same account (observed 2026-11-14: host uid
// 7693903615005885994 vs client uid_tt 9e550aa3646fdc715d33ddb60834539b).
//
// A session fingerprint is instead derived from the identity cookies that
// actually authenticate a request. It is stable while the login lasts, differs
// between two accounts, and is comparable across the host store, a pasted
// cookie header and CDP's Network.getCookies result. It is a hash, never a
// secret, so it is safe to store and to print.

import { createHash } from "node:crypto"

// Identity cookies are the ones that must be replaced when switching accounts.
// Device-scoped cookies (ttwid, s_v_web_id, msToken, dbx-web-theme, i18next)
// are deliberately excluded: they are not account-bound and overwriting them
// would make the client look like a brand-new device on every switch.
export const FINGERPRINT_NAMES = [
  "uid_tt",
  "uid_tt_ss",
  "sessionid",
  "sessionid_ss",
  "sid_tt",
  "sid_guard",
  "multi_sids",
  "ssid_ucp_v1",
  "sid_ucp_v1",
]

// The ONE cookie that anchors the fingerprint. Security cookies (sid_guard,
// sid_tt, multi_sids, msToken, csrf) rotate on a page reload or a session
// refresh; hashing all of them made a single account look like two different
// accounts between a stored header and a CDP-read jar. `sessionid` is the
// login session itself and is present in every jar we compare (host store,
// pasted header, CDP getCookies). It is also the only value needed to tell two
// accounts apart, so the fingerprint stays stable when the cookie *set*
// differs — which is the common case for a manually pasted cookie.
const ANCHOR_NAMES = ["sessionid", "sessionid_ss", "uid_tt", "sid_tt"]

const IDENTITY_EXTRA = [
  "passport_csrf_token",
  "passport_csrf_token_default",
  "has_biz_token",
  "is_staff_user",
  "n_mh",
  "bd_sso_hi3jfd",
  "session_tlb_tag",
  "odin_tt",
  "tt_scid",
  "biz_trace_id",
  "LARK_SUITE_ACCESS_TOKEN",
  "LARK_SUITE_DPOP",
  "feishu_dpop_keypair",
]

const IDENTITY_RE = /^(?:session|sid|uid|ssid|passport|has_biz|multi_sids|odin_tt|tt_scid|biz_trace_id|is_staff|n_mh|bd_sso|LARK_SUITE|feishu_)/i

const IDENTITY_NAMES = new Set([...FINGERPRINT_NAMES, ...IDENTITY_EXTRA])

/** Whether a cookie carries account identity (and must be swapped on switch). */
export function isIdentityCookie(name) {
  const n = String(name ?? "").trim()
  if (!n) return false
  return IDENTITY_NAMES.has(n) || IDENTITY_RE.test(n)
}

/**
 * Parse a Cookie header (`a=1; b=2`) into [{name, value}]. Values may contain
 * `=` (base64/JWT), so only the first separator is used. Works for CDP cookie
 * arrays too, so callers can pass either shape.
 */
export function parseCookieHeader(input) {
  if (Array.isArray(input)) {
    return input
      .filter((c) => c && typeof c === "object" && c.name)
      .map((c) => ({ name: String(c.name), value: String(c.value ?? "") }))
  }
  if (input && typeof input === "object") {
    return Object.entries(input).map(([name, value]) => ({ name: String(name), value: String(value ?? "") }))
  }
  const out = []
  for (const piece of String(input ?? "").split(";")) {
    const raw = piece.trim()
    if (!raw) continue
    const i = raw.indexOf("=")
    if (i < 0) continue
    const name = raw.slice(0, i).trim()
    if (!name) continue
    out.push({ name, value: raw.slice(i + 1).trim() })
  }
  return out
}

/** A Cookie header from rows (CDP getCookies, or parseCookieHeader output). */
export function cookieHeaderOf(rows) {
  return parseCookieHeader(rows).map((c) => `${c.name}=${c.value}`).join("; ")
}

/**
 * A 24-char stable hash of ONE account-level session cookie.
 *
 * Deliberately not a hash of every identity cookie: sid_guard / sid_tt /
 * multi_sids / msToken / csrf rotate on reload, and a pasted header rarely has
 * the same set as CDP's getCookies. Hashing the whole set produced false
 * "another account is signed in" verdicts for the SAME account. A single
 * anchor is stable across both rotation and set differences, and still differs
 * between two accounts. An identity-less jar returns "" (unknown, never a
 * false match).
 */
export function sessionFingerprint(input) {
  const rows = parseCookieHeader(input)
  let anchor = ""
  for (const name of ANCHOR_NAMES) {
    const value = rows.find((c) => c.name === name)?.value
    if (value) { anchor = value; break }
  }
  if (!anchor) return ""
  return createHash("sha256").update(`doubao-account:${anchor}`).digest("hex").slice(0, 24)
}

/** Does the client's jar belong to the account described by `target`? */
export function identityMatches(clientJar, targetCookie) {
  const a = sessionFingerprint(clientJar)
  const b = sessionFingerprint(targetCookie)
  if (!a || !b) return null // unknown: no evidence either way
  return a === b
}

/** A short, non-secret id for one credential. Stable across cookie refreshes. */
export function accountIdOf(cookie) {
  const fp = sessionFingerprint(cookie)
  return fp ? `acct:${fp.slice(0, 12)}` : ""
}

/**
 * Never log a cookie: this is the only shape allowed in logs and CLI output.
 * Whitelist, not a blacklist — an unexpected field (metadata.cookie,
 * rawCookie, a debug blob) must never be able to leak through publicAccounts.
 */
export function redactAccount(account) {
  if (!account) return null
  const cookie = account.cookie ?? account.key
  return {
    id: account.id,
    uid: account.uid,
    label: account.label,
    name: account.name || "",
    source: account.source,
    addedAt: account.addedAt,
    updatedAt: account.updatedAt,
    lastCheckinAt: account.lastCheckinAt,
    lastResult: account.lastResult,
    cookieCount: parseCookieHeader(cookie).length,
    fingerprint: account.fingerprint || sessionFingerprint(cookie),
  }
}

/** A printable, non-secret description of a cookie jar. */
export function cookiePreview(cookie) {
  const rows = parseCookieHeader(cookie)
  return { count: rows.length, fingerprint: sessionFingerprint(rows) || null }
}
