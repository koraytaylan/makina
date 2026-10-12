import { describe, expect, test } from "bun:test"
import { formatModelId, modelOption, optionSearch, stripVariant, variantIds, ROLE_DESCRIPTIONS } from "../src/tuiHelpers.ts"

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

  test("stripVariant removes the variant for current-selection matching", () => {
    expect(stripVariant("ollama-cloud/glm-5.3#high")).toBe("ollama-cloud/glm-5.3")
    expect(stripVariant("ollama-cloud/glm-5.3")).toBe("ollama-cloud/glm-5.3")
  })

  test("modelOption styles like the native picker: name title, id description, pricing footer, provider category", () => {
    const option = modelOption(MODEL, "Ollama Cloud")
    expect(option.title).toBe("GLM 5.3")
    expect(option.description).toContain("ollama-cloud/glm-5.3")
    expect(option.description).toContain("variants: low, high")
    expect(option.footer).toBe("$1.4 in / $4.4 out per M")
    expect(option.category).toBe("Ollama Cloud")
    expect(option.value).toBe("ollama-cloud/glm-5.3")
  })

  test("modelOption falls back to the id and provider id when metadata is missing", () => {
    const option = modelOption({ providerID: "x", modelID: "y" })
    expect(option.title).toBe("y")
    expect(option.category).toBe("x")
    expect(option.footer).toBeUndefined()
  })

  test("variantIds accepts both plain strings and { id } objects", () => {
    expect(variantIds({ providerID: "a", modelID: "b", variants: ["low", "high"] })).toEqual(["low", "high"])
    expect(variantIds({ providerID: "a", modelID: "b", variants: [{ id: "low" }, { id: "max" }] })).toEqual(["low", "max"])
    expect(variantIds({ providerID: "a", modelID: "b" })).toEqual([])
  })

  test("optionSearch ranks substring hits by field, then falls back to fuzzy subsequence", () => {
    const options = [
      modelOption(MODEL, "Ollama Cloud"),
      modelOption({ providerID: "openai", modelID: "gpt-5.5", name: "GPT", cost: [{ input: 2, output: 8 }] }, "OpenAI"),
    ]
    expect(optionSearch("glm", options)).toHaveLength(1)
    expect(optionSearch("GPT", options)).toHaveLength(1)
    expect(optionSearch("variants", options)).toHaveLength(1)
    expect(optionSearch("", options)).toHaveLength(2)
    // Fuzzy subsequence: "glm53" matches "GLM 5.3" despite the missing dot.
    expect(optionSearch("glm53", options)).toHaveLength(1)
    expect(optionSearch("nothing-matches", options)).toHaveLength(0)
  })

  test("the three factory roles are described", () => {
    expect(Object.keys(ROLE_DESCRIPTIONS).sort()).toEqual(["architect", "developer", "reviewer"])
  })
})