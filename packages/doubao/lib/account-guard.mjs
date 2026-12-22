// One client, many accounts.
//
// magpie keys accounts as `doubao` / `doubao#xxxxxx`, and this plugin's usage
// and chat are per-account because each carries its own cookie. Claiming is
// different: it drives the *desktop client*, and that client is signed in to
// exactly one account at a time. Clicking "立即领取" while the client is on
// account B, for a check-in asked on behalf of account A, credits B — the
// wrong person, silently.
//
// So a claim is only attempted when the client's identity matches the
// account's. An unknown identity on either side is not a mismatch: the caller
// has no evidence to act on, and the sweep reports "client unreachable" on its
// own.
//
// IMPORTANT (2026-11-14): do NOT compare uid strings for this. The client's
// `uid_tt` is a 32-char hex token while magpie may store a numeric passport
// uid; those are different fields and produce a false mismatch for the SAME
// account. Compare session fingerprints instead (lib/account-identity.mjs).

/**
 * @param {string} clientUid  the uid read from the running client, "" if unknown
 * @param {string} accountUid the uid of the account asking to check in
 * @returns {{ok:true}|{ok:false, code:"client-account-mismatch", message:string}}
 */
/**
 * Identity verdict from session fingerprints (the reliable form).
 *
 * @param {string} clientFingerprint hash of the client's identity cookies
 * @param {string} accountFingerprint hash of the account's cookie jar
 * @returns {{ok:true, unknown?:boolean}|{ok:false, code:string, message:string}}
 */
export function checkClientIdentity(clientFingerprint, accountFingerprint) {
  const c = String(clientFingerprint ?? "").trim()
  const a = String(accountFingerprint ?? "").trim()
  if (!c || !a) return { ok: true, unknown: true }
  if (c === a) return { ok: true }
  return {
    ok: false,
    code: "client-account-mismatch",
    message:
      `豆包客户端当前登录的是另一个账号（会话指纹 ${c.slice(0, 8)}），不是这个账号（${a.slice(0, 8)}）。` +
      `签到必须在客户端里由该账号发起，所以默认不代点，以免把奖励领到别人头上。` +
      `可在插件设置开启「多账号自动切换」（autoSwitchAccounts），或运行 \`node accounts.mjs checkin-all\`：插件会逐个切换账号、领取，最后恢复你原来的账号。` +
      `（读余额、对话不受影响：每个账号用的是自己的 Cookie。）`,
  }
}

/**
 * Legacy uid comparison. Kept for callers that only have uid strings, but it
 * MUST NOT be used to gate a claim — see the header. Both uids unknown means
 * "no evidence", not a match.
 * @deprecated use checkClientIdentity
 */
export function checkClientAccount(clientUid, accountUid) {
  const c = String(clientUid ?? "").trim()
  const a = String(accountUid ?? "").trim()
  if (!c || !a) return { ok: true }
  if (c === a) return { ok: true }
  return {
    ok: false,
    code: "client-account-mismatch",
    message:
      `豆包客户端当前登录的是另一个账号（uid ${c}），不是这个账号（uid ${a}）。` +
      `签到必须由客户端里已登录的那个账号发起，所以请先在客户端切换登录，再让插件签到这个账号。` +
      `（读余额、对话不受影响：每个账号用的是自己的 Cookie。）`,
  }
}
