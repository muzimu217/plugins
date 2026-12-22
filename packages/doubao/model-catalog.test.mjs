import { describe, expect, test } from "bun:test"
import { catalogItems, fetchModelCatalog, idForKey, modelsFromCatalog } from "./lib/model-catalog.mjs"

// A trimmed copy of what brief_list really returns: agent_mode 1 rows are
// models, agent_mode 2 rows are the 快速/专家 chat modes and must be dropped.
const ITEMS = [
  { model_item_key: "9", item_id: "9", name: "工作任务 Auto", agent_mode: 1, conversation_mode_list: ["office", "creation"], reasoning_effort_config: { default_level: 3 } },
  { model_item_key: "seed-lite-7b", item_id: "10001", name: "豆包 2.1 Lite", agent_mode: 1, reasoning_effort_config: { default_level: 3 } },
  { model_item_key: "0", item_id: "0", name: "快速", agent_mode: 2, reasoning_effort_config: { default_level: 1 } },
  { model_item_key: "3", item_id: "3", name: "专家", agent_mode: 2, reasoning_effort_config: { default_level: 1 } },
  { model_item_key: "5", item_id: "5", name: "工作任务 Pro", agent_mode: 1, reasoning_effort_config: { default_level: 4 } },
  { model_item_key: "person-glm-5-3-261111", item_id: "10001", name: "GLM 5.3", agent_mode: 1, reasoning_effort_config: { default_level: 5 } },
]

describe("catalogItems", () => {
  test("pulls menu_conf.item_list out of the action-bar payload", () => {
    const payload = { data: { entry_list: [{ action_bar_key: "other" }, { action_bar_key: "coco_deep_thinking", active_switch_conf: { menu_conf: { item_list: ITEMS } } }] } }
    expect(catalogItems(payload)).toHaveLength(ITEMS.length)
  })
  test("an unrelated payload yields nothing instead of throwing", () => {
    expect(catalogItems({})).toEqual([])
    expect(catalogItems(null)).toEqual([])
    expect(catalogItems({ data: { entry_list: [{}, null] } })).toEqual([])
  })
})

describe("modelsFromCatalog", () => {
  const models = modelsFromCatalog(ITEMS)

  test("agent_mode 2 rows (快速/专家) are chat modes, not models", () => {
    const names = Object.values(models).map((m) => m.name)
    expect(names).not.toContain("快速")
    expect(names).not.toContain("专家")
    expect(names).not.toContain("快速 (深度思考)")
  })

  test("every model carries the key needed to bind it", () => {
    for (const m of Object.values(models)) {
      expect(typeof m.switch.modelItemKey).toBe("string")
      expect(m.switch.modelItemKey.length).toBeGreaterThan(0)
      expect(m.switch.modeId).toBe("3")
    }
    expect(models["doubao-2.1-lite"].switch.modelItemKey).toBe("seed-lite-7b")
    expect(models["glm-5.3"].switch.modelItemKey).toBe("person-glm-5-3-261111")
  })

  test("each model also gets a deep-thinking twin that only differs by the flag", () => {
    expect(models["doubao-2.1-lite"].reasoning).toBe(false)
    expect(models["doubao-2.1-lite-deep"].reasoning).toBe(true)
    expect(models["doubao-2.1-lite-deep"].switch.deepThink).toBe(true)
    expect(models["doubao-2.1-lite-deep"].switch.modelItemKey).toBe(models["doubao-2.1-lite"].switch.modelItemKey)
  })

  test("the workspace wording is replaced with what a chat shows", () => {
    expect(models["doubao-auto"].name).toBe("自动")
    expect(models["doubao-2.1-pro"].name).toBe("豆包 2.1 Pro")
  })

  test("reasoning effort comes from the row, not a constant", () => {
    expect(models["doubao-2.1-lite"].switch.reasoningEffort).toBe(3)
    expect(models["doubao-2.1-pro"].switch.reasoningEffort).toBe(4)
    expect(models["glm-5.3"].switch.reasoningEffort).toBe(5)
  })

  test("ids are the stable ones an agent may have saved", () => {
    expect(Object.keys(models)).toContain("doubao-auto")
    expect(Object.keys(models)).toContain("doubao-2.1-lite")
    expect(models["doubao-auto"].id).toBe("doubao-auto")
    // Keys not in this fixture still resolve through idForKey; that table is
    // what keeps an agent's saved model id pointing at the same model.
    expect(idForKey("person-kimi-k3-1-pro-261111")).toBe("kimi-k3.1-pro")
  })

  test("an unknown model still gets a usable id from its key", () => {
    const [id, m] = Object.entries(modelsFromCatalog([{ model_item_key: "person-qwen-next-999999", item_id: "10001", name: "Qwen Next", agent_mode: 1 }]))[0]
    expect(id).toBe("qwen-next")
    expect(m.switch.modelItemKey).toBe("person-qwen-next-999999")
  })
})

describe("idForKey", () => {
  test("known keys map to their published id", () => {
    expect(idForKey("9")).toBe("doubao-auto")
    expect(idForKey("person-deepseek-v4-pro-ga-260813")).toBe("deepseek-v4-pro")
  })
  test("unknown keys are slugged, never empty", () => {
    expect(idForKey("person-foo-bar-261111")).toBe("foo-bar")
    expect(idForKey("")).toBe("model")
  })
})

describe("fetchModelCatalog", () => {
  test("no cookie means no request at all", async () => {
    let called = 0
    const real = globalThis.fetch
    globalThis.fetch = async () => { called++; return new Response("{}") }
    const r = await fetchModelCatalog({ cookie: "" })
    globalThis.fetch = real
    expect(r.ok).toBe(false)
    expect(called).toBe(0)
  })

  test("a refused call reports the code instead of pretending to succeed", async () => {
    const real = globalThis.fetch
    globalThis.fetch = async () => new Response(JSON.stringify({ code: 710022004, message: "risk" }))
    const r = await fetchModelCatalog({ cookie: "a=b", deviceId: "1", webId: "2", tabId: "t" })
    globalThis.fetch = real
    expect(r.ok).toBe(false)
    expect(r.error).toContain("710022004")
  })
})
