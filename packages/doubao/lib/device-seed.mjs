// Stable pseudo-device ids for read-only API calls.
//
// Doubao's web endpoints expect a `web_id` / `tea_uuid` pair. They are derived
// from a per-account seed so the same account always looks like the same device
// even after a cookie recapture — a fresh id on every read is a classic
// risk-control trigger. This is the same derivation index.mjs uses.

import { createHash } from "node:crypto"

export function deviceIdsForSeed(seed) {
  const digest = createHash("sha256").update(`doubao-dev:${String(seed || "anonymous")}`).digest()
  const web_id = "76" + [...digest.subarray(0, 8)].map((b) => b % 10).join("")
  const tea_uuid = [...digest.subarray(8, 16)].map((b) => b % 10).join("").padEnd(16, "7")
  return { web_id, tea_uuid }
}
