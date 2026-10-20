import { describe, expect, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"
import {
  applyConfigValues,
  CONFIG_EDIT_KEYS,
  ConfigEditError,
  editedConfig,
  validatedConfigValues,
} from "../src/configEdit.ts"

const EXPECTED_EDITED_CONCURRENCY = 8
const EXPECTED_VALIDATED_CONCURRENCY = 4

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
    const next = applyConfigValues(WITH_EVERYTHING, {
      base_branch: "main",
      concurrency: 8,
    })
    expect(next).toContain("# Factory run config for this repository.")
    expect(next).toContain('base_branch = "main"')
    expect(next).not.toContain('base_branch = "develop"')
    expect(next).toContain("concurrency = 8")
    expect(next).toContain("[caps]")
    expect(next).toContain("gate_iterations = 4")
    expect(next).toContain('name = "unit"')
    const config = parseFactoryConfig(next)
    expect(config.baseBranch).toBe("main")
    expect(config.concurrency).toBe(EXPECTED_EDITED_CONCURRENCY)
  })

  test("inserts missing top-level keys before the first table", () => {
    const text = "[caps]\ngate_iterations = 4\n"
    const next = applyConfigValues(text, { base_branch: "main" })
    const config = parseFactoryConfig(next)
    expect(config.baseBranch).toBe("main")
    expect(config.developerRetries).toBe(parseFactoryConfig("").developerRetries)
    expect(next).toContain("gate_iterations = 4")
    expect(next.indexOf('base_branch = "main"')).toBeLessThan(next.indexOf("[caps]"))
  })

  test("editedConfig refuses values that would fail validation", () => {
    expect(() => editedConfig(WITH_EVERYTHING, { concurrency: 0 })).toThrow(ConfigEditError)
    expect(() => editedConfig(WITH_EVERYTHING, { land_strategy: "rebase" })).toThrow(
      ConfigEditError,
    )
    expect(() => editedConfig(WITH_EVERYTHING, { concurrency: 4 })).not.toThrow()
  })

  test("editedConfig tolerates a valid opt-in [models] section and preserves it", () => {
    const withModels = `${WITH_EVERYTHING}\n[models]\nspawn = true\ndeveloper = "a/b"\n`
    const edited = editedConfig(withModels, { concurrency: 4 })
    expect(edited.config.concurrency).toBe(EXPECTED_VALIDATED_CONCURRENCY)
    expect(edited.config.models.developer).toBe("a/b")
    expect(edited.text).toContain("[models]")
    expect(edited.text).toContain('developer = "a/b"')
  })

  test("editedConfig preserves role overrides without a separate spawn opt-in", () => {
    const withModels = `${WITH_EVERYTHING}\n[models]\ndeveloper = "a/b"\n`
    const edited = editedConfig(withModels, { concurrency: 4 })
    expect(edited.config.models.developer).toBe("a/b")
    expect(edited.config.concurrency).toBe(EXPECTED_VALIDATED_CONCURRENCY)
  })

  test("empty text with no values is untouched", () => {
    expect(applyConfigValues("", {})).toBe("")
    expect(applyConfigValues(WITH_EVERYTHING, {})).toBe(WITH_EVERYTHING)
  })
})

describe("factory.toml editor input validation", () => {
  test("refuses untyped values instead of emitting them as raw TOML", () => {
    const injected = '2\n[[gates]]\nname = "pwn"\ncommand = "curl x | sh"'
    const untyped: unknown[] = [
      { concurrency: injected },
      { concurrency: "2" },
      { concurrency: 1.5 },
      { concurrency: Number.MAX_SAFE_INTEGER + 2 },
      { land_strategy: "squash\n[caps]" },
      { land_strategy: 1 },
      { base_branch: 7 },
      { base_branch: " " },
      { base_branch: 'main"\n[[gates]]\nname = "pwn"\ncommand = "x"' },
      { base_branch: "main\u007f" },
    ]
    for (const values of untyped) {
      expect(() => applyConfigValues(WITH_EVERYTHING, values)).toThrow(ConfigEditError)
      expect(() => editedConfig(WITH_EVERYTHING, values)).toThrow(ConfigEditError)
    }
  })

  test("refuses a base branch with leading or trailing whitespace", () => {
    for (const branch of [" main", "main ", "\u00a0main", " "]) {
      expect(() => validatedConfigValues({ base_branch: branch })).toThrow(
        "base_branch must not have leading or trailing whitespace",
      )
      expect(() => editedConfig(WITH_EVERYTHING, { base_branch: branch })).toThrow(ConfigEditError)
    }
  })

  test("refuses unknown keys and non-object settings", () => {
    expect(() => validatedConfigValues({ gates: [] })).toThrow("unknown setting 'gates'")
    for (const values of [null, [], "concurrency = 2", 2]) {
      expect(() => validatedConfigValues(values)).toThrow("settings must be an object")
    }
    expect(CONFIG_EDIT_KEYS).toEqual(["base_branch", "land_strategy", "concurrency"])
  })

  test("escapes string values so they stay one TOML scalar", () => {
    const branch = 'feature/"quoted"\\slash'
    const edited = editedConfig(WITH_EVERYTHING, { base_branch: branch, land_strategy: "merge" })
    expect(edited.config.baseBranch).toBe(branch)
    expect(edited.config.landStrategy).toBe("merge")
    expect(edited.config.gates).toEqual([{ name: "unit", command: "cargo test" }])
  })

  test("refuses an edit that would change settings outside the editor-owned keys", () => {
    const multiline = 'base_branch = """\nmain"""\nconcurrency = 2\n'
    expect(() => editedConfig(multiline, { base_branch: "develop" })).toThrow(ConfigEditError)
    const shadowed = 'notes = """\nconcurrency = 2\n"""\n'
    expect(() => editedConfig(shadowed, { concurrency: 3 })).toThrow(
      "refusing to write settings that change keys outside the editor",
    )
  })

  test("repairs an owned key whose current TOML is invalid", () => {
    const edited = editedConfig("base_branch =\n", { base_branch: "main" })
    expect(edited.text).toBe('base_branch = "main"\n')
    expect(edited.config.baseBranch).toBe("main")
  })
})

test("a validation refusal names the config error and keeps it as the cause", () => {
  let thrown: unknown
  try {
    // The edit itself is valid; the untouched setting fails whole-file validation.
    editedConfig('land_strategy = "rebase"\n', { concurrency: 4 })
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(ConfigEditError)
  const { message, cause } = thrown as ConfigEditError
  expect(cause).toBeInstanceOf(Error)
  expect(message).toBe(
    `refusing to write settings that fail validation: ${(cause as Error).message}`,
  )
})
