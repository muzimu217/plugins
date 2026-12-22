// Replay a REAL brief_list response, the shape the official
// magpie-community/plugins package `packages/doubao-work` reads
// (testdata/brief-list-2026-11-13.json, captured 2026-11-13).
//
// Our parser originally only understood `data.entry_list[].active_switch_conf`
// and required `agent_mode === 1` on every row. The official response has
// neither: it puts the models under `conf.mode_list` / `conf.model_list` and
// omits agent_mode entirely. Feeding it through the old parser produced ZERO
// models. These tests pin both shapes so a client-side change can't silently
// empty the provider's model list again.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { catalogItems, fetchModelCatalog, modelsFromCatalog } from "./lib/model-catalog.mjs"

const fixture = JSON.parse(
  readFileSync(new URL("./testdata/brief-list-2026-11-13.json", import.meta.url), "utf8"),
)

const EXPECTED = [
  ["9", "doubao-auto", "自动"],
  ["seed-lite-7b", "doubao-2.1-lite", "豆包 2.1 Lite"],
  ["5", "doubao-2.1-pro", "豆包 2.1 Pro"],
  ["person-deepseek-v4-1-flash-261017", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"],
  ["person-kimi-k3-1-pro-261111", "kimi-k3.1-pro", "Kimi K3.1 Pro"],
  ["person-kimi-k3-1-pro-highspeed-261111", "kimi-k3.1-pro-fast", "Kimi K3.1 Pro 高速"],
  ["person-kimi-k3-261111", "kimi-k3", "Kimi K3"],
  ["person-glm-5-3-261111", "glm-5.3", "GLM 5.3"],
  ["person-glm-5-3-flash-261111", "glm-5.3-flash", "GLM 5.3 Flash"],
  ["person-deepseek-v4-pro-ga-260813", "deepseek-v4-pro", "DeepSeek V4 Pro"],
]

describe("official brief_list shape (conf.mode_list / conf.model_list)", () => {
  test("reads all ten real models from the captured response", () => {
    const items = catalogItems(fixture)
    expect(items).toHaveLength(10)
    expect(items.map((i) => i.model_item_key)).toEqual(EXPECTED.map(([key]) => key))
  })

  test("rows without agent_mode are models, not discarded", () => {
    const models = modelsFromCatalog(catalogItems(fixture))
    expect(Object.keys(models)).toHaveLength(20) // 10 models + 10 deep twins
    for (const [key, id, name] of EXPECTED) {
      expect(models[id]).toBeDefined()
      expect(models[id].name).toBe(name)
      expect(models[id].switch.modelItemKey).toBe(key)
      expect(models[`${id}-deep`].switch.modelItemKey).toBe(key)
    }
  })

  test("every real model keeps a bindable key and its reasoning-effort levels", () => {
    for (const m of Object.values(modelsFromCatalog(catalogItems(fixture)))) {
      expect(m.switch.modelItemKey.length).toBeGreaterThan(0)
      expect(m.switch.modeId).toBe("3")
      expect(Array.isArray(m.switch.efforts)).toBe(true)
      expect(m.switch.efforts.length).toBeGreaterThan(0)
      expect(m.switch.reasoningEffort).toBeGreaterThan(0)
    }
  })

  test("a mode without its own list takes the shared list", () => {
    const payload = { conf: { model_list: { item_list: fixture.conf.model_list.item_list } } }
    expect(catalogItems(payload)).toHaveLength(10)
  })

  test("support_models filters the shared list when a mode names them", () => {
    const all = fixture.conf.model_list.item_list
    const payload = {
      conf: {
        mode_list: { item_list: [{ mode_id: "3", support_models: [{ model_item_key: "9" }, { model_item_key: "5" }] }] },
        model_list: { item_list: all },
      },
    }
    expect(catalogItems(payload).map((i) => i.model_item_key)).toEqual(["9", "5"])
  })

  test("an unrelated payload still yields nothing", () => {
    expect(catalogItems({})).toEqual([])
    expect(catalogItems(null)).toEqual([])
    expect(catalogItems({ conf: { mode_list: { item_list: [{ mode_id: "3" }] } } })).toEqual([])
  })
})

describe("fetchModelCatalog on the official response", () => {
  test("an HTTP-200 conf.* response is accepted, not reported as catalog empty", async () => {
    const real = globalThis.fetch
    globalThis.fetch = async () => new Response(JSON.stringify(fixture), { status: 200 })
    try {
      const r = await fetchModelCatalog({ cookie: "sessionid=fixture", deviceId: "d", webId: "w", tabId: "t" })
      expect(r.ok).toBe(true)
      expect(r.items).toHaveLength(10)
      expect(Object.keys(r.models)).toHaveLength(20)
    } finally {
      globalThis.fetch = real
    }
  })
})

describe("both shapes in one payload", () => {
  test("the chat action-bar shape keeps priority when present", () => {
    const mine = [{ model_item_key: "9", name: "工作任务 Auto", agent_mode: 1 }]
    const payload = {
      data: { entry_list: [{ active_switch_conf: { menu_conf: { item_list: mine } } }] },
      conf: fixture.conf,
    }
    expect(catalogItems(payload)).toEqual(mine)
    expect(modelsFromCatalog(mine)["doubao-auto"].switch.modelItemKey).toBe("9")
  })
})
