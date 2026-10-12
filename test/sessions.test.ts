import { describe, expect, test } from "bun:test"
import { parseModelRef } from "../src/sessions.ts"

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