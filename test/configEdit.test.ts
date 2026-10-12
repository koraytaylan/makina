import { describe, expect, test } from "bun:test"
import { applyConfigValues, editedConfig, ConfigEditError } from "../src/configEdit.ts"
import { parseFactoryConfig } from "../src/config.ts"

const WITH_EVERYTHING = `# Factory run config for this repository.

base_branch = "develop"   # trunk
land_strategy = "squash"
concurrency = 2

[caps]
gate_iterations = 4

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
  })

  test("inserts missing top-level keys before the first table", () => {
    const text = "[caps]\ngate_iterations = 4\n"
    const next = applyConfigValues(text, { base_branch: "main" })
    const config = parseFactoryConfig(next)
    expect(config.baseBranch).toBe("main")
    expect(config.gateIterations).toBe(4)
    expect(next.indexOf('base_branch = "main"')).toBeLessThan(next.indexOf("[caps]"))
  })

  test("editedConfig refuses values that would fail validation", () => {
    expect(() => editedConfig(WITH_EVERYTHING, { concurrency: 0 })).toThrow(ConfigEditError)
    expect(() => editedConfig(WITH_EVERYTHING, { land_strategy: "rebase" })).toThrow(ConfigEditError)
    expect(() => editedConfig(WITH_EVERYTHING, { concurrency: 4 })).not.toThrow()
  })

  test("editedConfig tolerates a valid opt-in [models] section and preserves it", () => {
    const withModels = `${WITH_EVERYTHING}\n[models]\nspawn = true\ndeveloper = "a/b"\n`
    const edited = editedConfig(withModels, { concurrency: 4 })
    expect(edited.config.concurrency).toBe(4)
    expect(edited.config.models.developer).toBe("a/b")
    expect(edited.text).toContain("[models]")
    expect(edited.text).toContain('developer = "a/b"')
  })

  test("editedConfig refuses a [models] section whose roles lack the spawn opt-in", () => {
    const withModels = `${WITH_EVERYTHING}\n[models]\ndeveloper = "a/b"\n`
    expect(() => editedConfig(withModels, { concurrency: 4 })).toThrow(ConfigEditError)
  })

  test("empty text with no values is untouched", () => {
    expect(applyConfigValues("", {})).toBe("")
    expect(applyConfigValues(WITH_EVERYTHING, {})).toBe(WITH_EVERYTHING)
  })
})