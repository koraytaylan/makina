import { expect, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"
import { ConfigEditError } from "../src/configEdit.ts"
import { editedRoleModel, MODEL_ROLES } from "../src/configModelEdit.ts"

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

test("refuses invalid input or invalid model references", () => {
  expect(() => editedArchitectModel("concurrency = 0\n", "example/new")).toThrow()
  expect(() => editedArchitectModel(WITH_MODELS, "not-a-model")).toThrow()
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
