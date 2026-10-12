import { describe, expect, test } from "bun:test"
import { invokingModelRef, NOTE_FRAME, notifier, parseModelRef, REPORT_FRAME, resolveRoleModels, spawnSession } from "../src/sessions.ts"

describe("model id parsing", () => {
  test("parses provider/model", () => {
    expect(parseModelRef("anthropic/claude-haiku-5.5")).toEqual({
      providerID: "anthropic",
      id: "claude-haiku-5.5",
    })
  })

  test("parses provider/model#variant", () => {
    expect(parseModelRef("anthropic/claude-haiku-5.5#high")).toEqual({
      providerID: "anthropic",
      id: "claude-haiku-5.5",
      variant: "high",
    })
  })
})

describe("invoking session model", () => {
  test("reads the session info's model as provider/model[#variant]", () => {
    expect(invokingModelRef({ model: { providerID: "ollama-cloud", id: "glm-5.3", variant: "max" } })).toBe("ollama-cloud/glm-5.3#max")
    expect(invokingModelRef({ model: { providerID: "anthropic", id: "claude-haiku-5.5" } })).toBe("anthropic/claude-haiku-5.5")
  })

  test("returns undefined for a model-less session info", () => {
    expect(invokingModelRef({ id: "ses_1", title: "no model" })).toBeUndefined()
    expect(invokingModelRef({ model: undefined })).toBeUndefined()
  })

  test("fails closed on a malformed model field", () => {
    expect(invokingModelRef({ model: { id: "glm-5.3" } })).toBeUndefined()
    expect(invokingModelRef({ model: { providerID: "ollama-cloud" } })).toBeUndefined()
    expect(invokingModelRef({ model: { providerID: "", id: "glm-5.3" } })).toBeUndefined()
    expect(invokingModelRef({ model: "ollama-cloud/glm-5.3" })).toBeUndefined()
  })
})

describe("role model resolution", () => {
  test("factory.toml roles win; unset roles fall back to the invoking session's model", () => {
    const { models, missing } = resolveRoleModels(
      { developer: "a/dev", reviewer: undefined, architect: undefined },
      "fallback/model",
    )
    expect(models).toEqual({ developer: "a/dev", reviewer: "fallback/model", architect: "fallback/model" })
    expect(missing).toEqual([])
  })

  test("a role with neither config nor fallback is named in missing", () => {
    expect(resolveRoleModels({ developer: "a/dev" }, undefined)).toEqual({
      models: undefined,
      missing: ["reviewer", "architect"],
    })
    expect(resolveRoleModels({}, "fallback/model").missing).toEqual([])
  })
})

describe("model-less spawn refusal", () => {
  const base = {
    parentID: "p",
    title: "t",
    directory: "/d",
    agent: "build",
    permissions: [] as Array<{ action: string; resource: string; effect: string }>,
  }

  test("every child session is created with its model", async () => {
    let created: Record<string, unknown> | undefined
    const api = {
      create: async (input?: Record<string, unknown>) => {
        created = input
        return { id: "s" }
      },
    } as unknown as Parameters<typeof spawnSession>[0]
    const id = await spawnSession(api, { ...base, model: "a/b#high" })
    expect(id).toBe("s")
    expect(created!.model).toEqual({ providerID: "a", id: "b", variant: "high" })
  })

  test("an empty or absent model is refused before the api is touched", async () => {
    let touched = false
    const api = {
      create: async () => {
        touched = true
        throw new Error("must not be reached")
      },
    } as unknown as Parameters<typeof spawnSession>[0]
    await expect(spawnSession(api, { ...base, model: "" } as never)).rejects.toThrow(/model-less child session/)
    await expect(spawnSession(api, { ...base } as never)).rejects.toThrow(/model-less child session/)
    expect(touched).toBe(false)
  })
})

describe("invoking-chat notifier", () => {
  test("note frames the status line as synthetic and logs it", async () => {
    let synthetic: Record<string, unknown> | undefined
    const logged: string[] = []
    const api = {
      prompt: async () => ({}),
      synthetic: async (input: Record<string, unknown>) => {
        synthetic = input
      },
    }
    notifier(api, "session-1", (message) => logged.push(message)).note("plan 0004: authoring session author-1 started")
    await new Promise((resolve) => setTimeout(resolve, 0)) // the synthetic call is fire-and-forget

    expect(synthetic).toMatchObject({ sessionID: "session-1" })
    expect(String(synthetic?.text)).toStartWith(NOTE_FRAME)
    expect(String(synthetic?.text)).toContain("plan 0004: authoring session author-1 started")
    expect(logged).toEqual(["plan 0004: authoring session author-1 started"])
  })

  test("note stays in the log when the host has no synthetic api", async () => {
    const logged: string[] = []
    notifier({ prompt: async () => ({}) }, "session-1", (message) => logged.push(message)).note("factory started")
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(logged).toEqual(["factory started"])
  })

  test("report relays through a framed prompt", async () => {
    let prompted: Record<string, unknown> | undefined
    const api = {
      prompt: async (input: Record<string, unknown>) => {
        prompted = input
      },
    }
    await notifier(api, "session-1", () => {}).report("Makina plan authoring report:\n\napproved", "queue")

    expect(prompted).toMatchObject({ sessionID: "session-1", delivery: "queue" })
    expect(String(prompted?.text)).toStartWith(REPORT_FRAME)
    expect(String(prompted?.text)).toContain("Makina plan authoring report:\n\napproved")
  })
})