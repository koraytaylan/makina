import { describe, expect, test } from "bun:test"
import { formatModelId, modelOption, optionSearch, variantIds, ROLE_DESCRIPTIONS } from "../src/tuiHelpers.ts"

const MODEL = {
  providerID: "ollama-cloud",
  modelID: "glm-5.3",
  name: "GLM 5.3",
  variants: ["low", "high"],
  cost: [{ input: 1.4, output: 4.4 }],
}

describe("TUI picker helpers", () => {
  test("formatModelId appends the chosen variant", () => {
    expect(formatModelId("ollama-cloud", "glm-5.3")).toBe("ollama-cloud/glm-5.3")
    expect(formatModelId("ollama-cloud", "glm-5.3", "high")).toBe("ollama-cloud/glm-5.3#high")
  })

  test("modelOption builds the searchable option", () => {
    const option = modelOption(MODEL)
    expect(option.title).toBe("ollama-cloud/glm-5.3")
    expect(option.category).toBe("ollama-cloud")
    expect(option.description).toContain("GLM 5.3")
    expect(option.description).toContain("variants: low, high")
    expect(option.description).toContain("$1.4/$4.4")
    expect(option.value).toBe(MODEL)
  })

  test("optionSearch matches on title and description, case-insensitively", () => {
    const options = [modelOption(MODEL), modelOption({ providerID: "openai", modelID: "gpt-5.5", name: "GPT" })]
    expect(optionSearch("glm", options)).toHaveLength(1)
    expect(optionSearch("GPT", options)).toHaveLength(1)
    expect(optionSearch("variants", options)).toHaveLength(1)
    expect(optionSearch("", options)).toHaveLength(2)
    expect(optionSearch("nothing-matches", options)).toHaveLength(0)
  })

  test("variantIds accepts both plain strings and { id } objects", () => {
    expect(variantIds({ providerID: "a", modelID: "b", variants: ["low", "high"] })).toEqual(["low", "high"])
    expect(variantIds({ providerID: "a", modelID: "b", variants: [{ id: "low" }, { id: "max" }] })).toEqual(["low", "max"])
    expect(variantIds({ providerID: "a", modelID: "b" })).toEqual([])
  })

  test("the three factory roles are described", () => {
    expect(Object.keys(ROLE_DESCRIPTIONS).sort()).toEqual(["architect", "developer", "reviewer"])
  })
})