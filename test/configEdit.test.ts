import { describe, expect, test } from "bun:test"
import { applyConfigValues, editedConfig, ConfigEditError } from "../src/configEdit.ts"
import { parseFactoryConfig } from "../src/config.ts"

const WITH_EVERYTHING = `# Factory run config for this repository.

base_branch = "develop"   # trunk
land_strategy = "squash"
concurrency = 2

[caps]
gate_iterations = 4

[models]
developer = "test/dev"

[[gates]]
name = "unit"
command = "cargo test"
`

describe("factory.toml editing", () => {
  test("replaces top-level scalars in place, preserving comments and sections", () => {
    const next = applyConfigValues(WITH_EVERYTHING, { base_branch: "main", concurrency: 8 })
    expect(next).toContain("# Factory run config for this repository.")
    expect(next).toContain('base_branch = "main"')
    expect(next).not.toContain('base_branch = "develop"')
    expect(next).toContain("concurrency = 8")
    expect(next).toContain("[caps]")
    expect(next).toContain("gate_iterations = 4")
    expect(next).toContain('name = "unit"')
    const config = parseFactoryConfig(next)
    expect(config.baseBranch).toBe("main")
    expect(config.concurrency).toBe(8)
    expect(config.models.developer).toBe("test/dev")
  })

  test("inserts missing top-level keys before the first table", () => {
    const text = "[caps]\ngate_iterations = 4\n"
    const next = applyConfigValues(text, { base_branch: "main" })
    const config = parseFactoryConfig(next)
    expect(config.baseBranch).toBe("main")
    expect(config.gateIterations).toBe(4)
    expect(next.indexOf('base_branch = "main"')).toBeLessThan(next.indexOf("[caps]"))
  })

  test("creates the [models] section when absent and replaces role values when present", () => {
    const created = applyConfigValues("", { developer: "a/b", architect: "c/d#high" })
    expect(parseFactoryConfig(created).models).toEqual({ developer: "a/b", architect: "c/d#high" })

    const replaced = applyConfigValues(WITH_EVERYTHING, { developer: "x/y", reviewer: "z/w" })
    const config = parseFactoryConfig(replaced)
    expect(config.models).toEqual({ developer: "x/y", reviewer: "z/w" })
  })

  test("an empty role string unsets the model", () => {
    const next = applyConfigValues(WITH_EVERYTHING, { developer: "" })
    expect(parseFactoryConfig(next).models).toEqual({})
    expect(next).toContain("[models]")
  })

  test("editedConfig refuses values that would fail validation", () => {
    expect(() => editedConfig(WITH_EVERYTHING, { concurrency: 0 })).toThrow(ConfigEditError)
    expect(() => editedConfig(WITH_EVERYTHING, { land_strategy: "rebase" })).toThrow(ConfigEditError)
    expect(() => editedConfig(WITH_EVERYTHING, { developer: "not-a-model" })).toThrow(ConfigEditError)
    expect(() => editedConfig(WITH_EVERYTHING, { reviewer: "ok/model" })).not.toThrow()
  })

  test("empty text with no values is untouched", () => {
    expect(applyConfigValues("", {})).toBe("")
    expect(applyConfigValues(WITH_EVERYTHING, {})).toBe(WITH_EVERYTHING)
  })
})