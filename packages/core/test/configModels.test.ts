import { expect, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"
import { MODEL_ROLES, RETIRED_MODEL_ROLE } from "../src/configModels.ts"
import { refusal } from "./configRefusal.ts"

const modelsTableRefusal = /models must be a table/u
/** One character past the longest model reference a [models] entry may hold. */
const OVER_LONG_MODEL_LENGTH = 97
const developerModelRefusal =
  /models\.developer must be a model reference of 1 to 96 printable characters/u

test("[models] configures the per-role subagent models alongside the legacy spawn key", () => {
  const config = parseFactoryConfig(`
[models]
spawn = true
developer = "ollama-cloud/deepseek-v4.1-flash#high"
reviewer = "ollama-cloud/deepseek-v4.1-flash#high"
architect = "ollama-cloud/glm-5.3-flash#max"
`)
  expect(config.models).toEqual({
    developer: "ollama-cloud/deepseek-v4.1-flash#high",
    reviewer: "ollama-cloud/deepseek-v4.1-flash#high",
    architect: "ollama-cloud/glm-5.3-flash#max",
  })
  expect(config.models.developer).toBe("ollama-cloud/deepseek-v4.1-flash#high")
  expect(config.models.reviewer).toBe("ollama-cloud/deepseek-v4.1-flash#high")
  expect(config.models.architect).toBe("ollama-cloud/glm-5.3-flash#max")
})

test("[models] loads the retired orchestrator key without retaining it", () => {
  const config = parseFactoryConfig(
    `[models]\n${RETIRED_MODEL_ROLE} = "test/coordinator#high"\nreviewer = "test/rev"\n`,
  )
  expect(config.models).toEqual({ reviewer: "test/rev" })
  expect(RETIRED_MODEL_ROLE in config.models).toBe(false)
  expect(MODEL_ROLES).toEqual(["architect", "developer", "reviewer"])
})

test("[models] still fails closed on a malformed retired orchestrator value", () => {
  for (const value of ["5", '"has space"', '""']) {
    expect(() => parseFactoryConfig(`[models]\n${RETIRED_MODEL_ROLE} = ${value}\n`)).toThrow(
      "factory.toml: models.orchestrator must be a model reference of 1 to 96 printable characters",
    )
  }
})

test("[models] is optional and the legacy spawn key is accepted without being retained", () => {
  expect(parseFactoryConfig("").models).toEqual({})
  expect(parseFactoryConfig(`[models]\nspawn = ${String(false)}\n`).models).toEqual({})
  expect(parseFactoryConfig(`[models]\nspawn = ${String(true)}\n`).models).toEqual({})
})

test("[models] still fails closed on a malformed legacy spawn value", () => {
  expect(() => parseFactoryConfig(`[models]\nspawn = ${JSON.stringify("yes")}\n`)).toThrow(
    "factory.toml: models.spawn must be a boolean",
  )
})

test("[models] role overrides do not require a separate spawn opt-in", () => {
  expect(parseFactoryConfig('[models]\nreviewer = "test/rev"\n').models.reviewer).toBe("test/rev")
  expect(
    parseFactoryConfig(`[models]\nspawn = ${String(false)}\ndeveloper = "test/dev"\n`).models
      .developer,
  ).toBe("test/dev")
})

test("[models] fails closed on bad values and unknown roles", () => {
  expect(() => parseFactoryConfig("models = 5")).toThrow(modelsTableRefusal)
  expect(() => parseFactoryConfig('[models]\ndeveloper = "has space"')).toThrow(
    developerModelRefusal,
  )
  const overLongModel = "a".repeat(OVER_LONG_MODEL_LENGTH)
  expect(() => parseFactoryConfig(`[models]\ndeveloper = "${overLongModel}"`)).toThrow(
    developerModelRefusal,
  )
  expect(() => parseFactoryConfig("[models]\ndeveloper = 5")).toThrow(developerModelRefusal)
  expect(() => parseFactoryConfig('[models]\nplanner = "test/p"')).toThrow(
    "factory.toml: models.planner is not a setting",
  )
  expect(refusal("[models]", "reviwer = 0")).toContain("Did you mean 'reviewer'?")
})

test("[models] accepts both hosts' reference shapes, which the host grammar checks at use", () => {
  expect(parseFactoryConfig('[models]\ndeveloper = "sonnet#high"').models.developer).toBe(
    "sonnet#high",
  )
  expect(parseFactoryConfig('[models]\ndeveloper = "test/dev#fast"').models.developer).toBe(
    "test/dev#fast",
  )
})

test("namespaced model ids are accepted without truncation", () => {
  expect(
    parseFactoryConfig(`[models]
spawn = true
reviewer = "openrouter/meta-llama/llama-4"
`).models.reviewer,
  ).toBe("openrouter/meta-llama/llama-4")
})

test("model ids keep tag characters such as ':' and '~'", () => {
  expect(
    parseFactoryConfig(`[models]
architect = "ollama-cloud/deepseek-v4.1-flash:1017#max"
`).models.architect,
  ).toBe("ollama-cloud/deepseek-v4.1-flash:1017#max")
  expect(parseFactoryConfig('[models]\ndeveloper = "local/qwen3.5:397b"').models.developer).toBe(
    "local/qwen3.5:397b",
  )
})
