import { expect, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"
import { ConfigEditError } from "../src/configEditValues.ts"
import { editedAllRoleModels, editedRoleModel } from "../src/configModelEdit.ts"
import { MODEL_ROLES, RETIRED_MODEL_ROLE } from "../src/configModels.ts"

const editedArchitectModel = (text: string, model: string | null) =>
  editedRoleModel(text, "architect", model)

const WITH_MODELS = `# Repository settings
base_branch = "main"

[models] # Role overrides
developer = "example/developer" # Keep this comment
architect = "example/old"
reviewer = "example/reviewer"
orchestrator = "example/orchestrator"
spawn = true

[caps]
gate_iterations = 4

[[gates]]
name = "unit"
command = "bun test"
`

test("appends a models table without moving other sections", () => {
  const text = "[caps]\ngate_iterations = 4\n"
  const next = editedArchitectModel(text, "example/team/model#high")
  expect(next).toStartWith(text)
  expect(parseFactoryConfig(next).models.architect).toBe("example/team/model#high")
})

test("changes only the architect declaration", () => {
  expect(editedArchitectModel(WITH_MODELS, "example/new#high")).toBe(
    WITH_MODELS.replace('architect = "example/old"', 'architect = "example/new#high"'),
  )
})

test("inserts a missing architect key into the existing table", () => {
  const text = `[models]
developer = "example/developer"
[caps]
gate_iterations = 4
`
  const next = editedArchitectModel(text, "example/new")
  expect(next).toBe(
    text.replace(
      "[models]",
      `[models]
architect = "example/new"`,
    ),
  )
})

test("removes an override while preserving other role settings and comments", () => {
  const next = editedArchitectModel(WITH_MODELS, null)
  expect(next).toBe(WITH_MODELS.replace('architect = "example/old"\n', ""))
  expect(parseFactoryConfig(next).models.architect).toBeUndefined()
  expect(parseFactoryConfig(next).models.developer).toBe("example/developer")
})

test("unchanged values and absent inheritance leave text byte-for-byte unchanged", () => {
  expect(editedArchitectModel(WITH_MODELS, "example/old")).toBe(WITH_MODELS)
  expect(editedArchitectModel("", null)).toBe("")
})

test("supports quoted table and key names and CRLF files", () => {
  const text = `["models"]
"architect" = "example/old"
`.replaceAll("\n", "\r\n")
  const next = editedArchitectModel(text, "example/new")
  expect(parseFactoryConfig(next).models.architect).toBe("example/new")
})

test("replaces a complete multiline string declaration", () => {
  const text = `[models]
architect = """
example/old"""
reviewer = "example/reviewer"
`
  expect(editedArchitectModel(text, "example/new")).toBe(
    `[models]
architect = "example/new"
reviewer = "example/reviewer"
`,
  )
})

test("refuses inline and dotted models instead of rewriting unrelated configuration", () => {
  expect(() =>
    editedArchitectModel('models = { developer = "example/developer" }\n', "example/new"),
  ).toThrow(ConfigEditError)
  expect(() => editedArchitectModel('models.architect = "example/old"\n', null)).toThrow(
    ConfigEditError,
  )
})

test("refuses invalid input; a model reference is shape-checked here and its host grammar applies where used", () => {
  expect(() => editedArchitectModel("concurrency = 0\n", "example/new")).toThrow()
  expect(() => editedArchitectModel(WITH_MODELS, "not-a-model")).not.toThrow()
  expect(() => editedArchitectModel(WITH_MODELS, "not a model")).toThrow()
})

test.each(MODEL_ROLES)(
  "editing and resetting %s preserves every other role and section",
  (role) => {
    const text = WITH_MODELS.replace(" # Keep this comment", "")
    const current = parseFactoryConfig(text).models[role]
    const declaration = `${role} = "${current}"`
    const replacement = `${role} = "example/new#high"`
    const next = editedRoleModel(text, role, "example/new#high")
    expect(next).toBe(text.replace(declaration, replacement))
    expect(parseFactoryConfig(next).models).toEqual({
      ...parseFactoryConfig(text).models,
      [role]: "example/new#high",
    })
    const reset = editedRoleModel(next, role, null)
    expect(reset).toBe(text.replace(`${declaration}\n`, ""))
    expect(parseFactoryConfig(reset).models[role]).toBeUndefined()
  },
)

test.each(MODEL_ROLES)("%s supports new tables, quoted keys, and unchanged inheritance", (role) => {
  const next = editedRoleModel("", role, "example/new")
  expect(parseFactoryConfig(next).models[role]).toBe("example/new")
  const quoted = `["models"]\n"${role}" = "example/old"\n`
  expect(parseFactoryConfig(editedRoleModel(quoted, role, "example/new")).models[role]).toBe(
    "example/new",
  )
  expect(editedRoleModel("", role, null)).toBe("")
})

test.each(MODEL_ROLES)(
  "%s reports unsupported table representations without rewriting them",
  (role) => {
    const text = `models.${role} = "example/old"\n`
    expect(() => editedRoleModel(text, role, null)).toThrow(
      `Use a [models] table before editing the ${role} model.`,
    )
  },
)

test("a replaced override keeps its trailing comment", () => {
  const next = editedRoleModel(WITH_MODELS, "developer", "example/new")
  expect(next).toBe(
    WITH_MODELS.replace(
      'developer = "example/developer" # Keep this comment',
      'developer = "example/new" # Keep this comment',
    ),
  )
})

/** Write `lines` as one text whose every line, the last included, ends with `ending`. */
const linesText = (lines: readonly string[], ending: string) =>
  lines.map((line) => `${line}${ending}`).join("")

const HASHED_MODEL = "example/team/model#high"

test("a # inside a model value round-trips and is never taken as a comment", () => {
  const text = linesText(["[models]", 'architect = "example/old#high" # tuned'], "\n")
  const next = editedArchitectModel(text, HASHED_MODEL)
  expect(next).toBe(linesText(["[models]", `architect = "${HASHED_MODEL}" # tuned`], "\n"))
  expect(parseFactoryConfig(next).models.architect).toBe(HASHED_MODEL)
  expect(editedArchitectModel(next, "example/new")).toBe(
    linesText(["[models]", 'architect = "example/new" # tuned'], "\n"),
  )
})

const CRLF = "\r\n"
const ARCHITECT_LINE = 'architect = "example/old"'
const REVIEWER_LINE = 'reviewer = "example/r"'

test("a CRLF edit keeps every line ending and the rest of the table", () => {
  const text = linesText(["[models]", ARCHITECT_LINE, REVIEWER_LINE], CRLF)
  expect(editedArchitectModel(text, "example/new")).toBe(
    linesText(["[models]", 'architect = "example/new"', REVIEWER_LINE], CRLF),
  )
  expect(editedArchitectModel(text, null)).toBe(linesText(["[models]", REVIEWER_LINE], CRLF))
  expect(editedRoleModel(text, "developer", "example/d")).toBe(
    linesText(["[models]", 'developer = "example/d"', ARCHITECT_LINE, REVIEWER_LINE], CRLF),
  )
})

test("a CRLF file gains a models table with CRLF endings", () => {
  const next = editedArchitectModel(linesText(['base_branch = "main"'], CRLF), "example/new")
  expect(next.split(CRLF)).toEqual([
    'base_branch = "main"',
    "",
    "[models]",
    'architect = "example/new"',
    "",
  ])
})

test("an empty file gains a models table without leading blank lines", () => {
  expect(editedArchitectModel("", "example/new")).toBe(
    linesText(["[models]", 'architect = "example/new"'], "\n"),
  )
})

test("a newline-terminated file gains a models table after exactly one blank line", () => {
  for (const ending of ["\n", CRLF]) {
    const setting = "concurrency = 2"
    expect(editedArchitectModel(linesText([setting], ending), "example/new")).toBe(
      linesText([setting, "", "[models]", 'architect = "example/new"'], ending),
    )
    // Existing trailing blank lines stay after the appended table.
    expect(editedArchitectModel(linesText([setting, ""], ending), "example/new")).toBe(
      linesText([setting, "", "[models]", 'architect = "example/new"', ""], ending),
    )
  }
})

test("a model id TOML cannot hold raw is refused by the post-edit parse", () => {
  // JSON escaping leaves U+007F raw, which TOML basic strings forbid.
  expect(() => editedArchitectModel(WITH_MODELS, "example/del\u007f")).toThrow()
  expect(() => editedArchitectModel("", "example/del\u007f")).toThrow()
})

test("a reset of every role model removes the retired orchestrator declaration with the overrides", () => {
  const next = editedAllRoleModels(WITH_MODELS)
  expect(next).toBe(
    WITH_MODELS.replace('developer = "example/developer" # Keep this comment\n', "")
      .replace('architect = "example/old"\n', "")
      .replace('reviewer = "example/reviewer"\n', "")
      .replace('orchestrator = "example/orchestrator"\n', ""),
  )
  expect(parseFactoryConfig(next).models).toEqual({})
})

test("a reset removes a retired declaration that is the table's only one, and leaves a file without it untouched", () => {
  expect(editedAllRoleModels(`[models]\n${RETIRED_MODEL_ROLE} = "old"\n`)).toBe("[models]\n")
  const text = "[caps]\ngate_iterations = 4\n"
  expect(editedAllRoleModels(text)).toBe(text)
})

test("a reset refuses a retired declaration it cannot edit line by line", () => {
  expect(() => editedAllRoleModels('models = { orchestrator = "example/old" }\n')).toThrow(
    new ConfigEditError("Use a [models] table before removing the retired orchestrator model."),
  )
})
