import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import {
  BASE_BRANCH_CONFIG_KEY,
  CONCURRENCY_CONFIG_KEY,
  CONFIG_COMMAND_NAME,
  CONFIG_EDIT_KEYS,
  LAND_STRATEGY_CONFIG_KEY,
  MODEL_COMMAND_NAME,
} from "@makina/core/commandText.ts"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { LOCAL_FACTORY_SETTINGS } from "@makina/core/gitStatus.ts"
import { INHERIT_MODEL } from "@makina/core/modelPicker.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pinHermeticGitIdentity } from "@makina/core/test/init.ts"
import { MAX_COMMAND_TEXT_CHARS } from "../src/bridgeProtocol.ts"
import { MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import { SETTINGS_MODEL_OPTIONS } from "../src/settingsCommands.ts"
import {
  encodeSettingsModel,
  MAX_SETTINGS_CAPS,
  MAX_SETTINGS_MODEL_OPTIONS,
  parseSettingsModel,
  SETTINGS_REQUEST_ARGUMENT,
  SETTINGS_ROLES,
  SETTINGS_VALUE_CHARACTERS,
  type SettingsModel,
} from "../src/settingsPane.ts"
import { command, reasonOf, repository, textOf } from "./claudeBridgeHarness.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-settings-pane-model-")

/** The concurrency and role model the engine tests write before reading the model. */
const SET_CONCURRENCY = 3
const SET_MODEL = "opus#high"

/** The engine's settings model for a checkout, parsed the way the mod parses it. */
async function engineModel(root: string): Promise<SettingsModel | undefined> {
  return parseSettingsModel(
    textOf(await command(root, MOD_REQUEST_COMMAND_NAME, SETTINGS_REQUEST_ARGUMENT)),
  )
}

/** A valid model with the defaults, for the parser tests to break one field of. */
function validModel(): SettingsModel {
  return {
    factory: CONFIG_EDIT_KEYS.map((key) => ({ key, value: "x" })),
    caps: [{ key: "developer_retries", value: 1 }],
    roles: SETTINGS_ROLES.map((role) => ({ role, value: INHERIT_MODEL })),
    models: [INHERIT_MODEL],
  }
}

/** The encoded valid model with one top-level field replaced. */
function withField(key: keyof SettingsModel, value: unknown): string {
  return JSON.stringify({ ...validModel(), [key]: value })
}

test("the engine's settings model carries the factory settings, every cap, each role's model and the offered references", () =>
  withStateHome("claude-settings-pane-engine-", async () => {
    const root = await repository(scratch)
    textOf(await command(root, CONFIG_COMMAND_NAME, `${CONCURRENCY_CONFIG_KEY} ${SET_CONCURRENCY}`))
    textOf(await command(root, MODEL_COMMAND_NAME, `reviewer ${SET_MODEL}`))
    const defaults = parseFactoryConfig("")
    const model = await engineModel(root)
    expect(model?.factory).toEqual([
      { key: BASE_BRANCH_CONFIG_KEY, value: defaults.baseBranch },
      { key: LAND_STRATEGY_CONFIG_KEY, value: defaults.landStrategy },
      { key: CONCURRENCY_CONFIG_KEY, value: String(SET_CONCURRENCY) },
    ])
    expect(model?.caps).toContainEqual({
      key: "developer_retries",
      value: defaults.developerRetries,
    })
    expect(model?.caps).toContainEqual({
      key: "agent_retry_backoff_ms",
      value: defaults.agentRetryBackoffMs,
    })
    expect(model?.roles.find((entry) => entry.role === "reviewer")?.value).toBe(SET_MODEL)
    expect(model?.roles.find((entry) => entry.role === "architect")?.value).toBe(INHERIT_MODEL)
    expect(model?.models).toEqual([...SETTINGS_MODEL_OPTIONS])
    expect(SETTINGS_MODEL_OPTIONS[0]).toBe(INHERIT_MODEL)
    expect(SETTINGS_MODEL_OPTIONS).toContain(SET_MODEL)
  }))

test("the panel hides a kept models.orchestrator, refuses a model naming that role, and leaves the key in the file", () =>
  withStateHome("claude-settings-pane-retired-", async () => {
    const root = await repository(scratch)
    const settings = join(root, LOCAL_FACTORY_SETTINGS)
    const kept = `[models]\norchestrator = "${SET_MODEL}"\n`
    await mkdir(dirname(settings), { recursive: true })
    await writeFile(settings, kept)
    const model = await engineModel(root)
    expect(model?.roles.map((entry) => entry.role)).toEqual(["architect", "developer", "reviewer"])
    expect(await readFile(settings, "utf8")).toBe(kept)
    const roles = [...validModel().roles, { role: "orchestrator", value: INHERIT_MODEL }]
    expect(parseSettingsModel(withField("roles", roles))).toBeUndefined()
  }))

test("settings the engine cannot read are refused with the cause, and nothing is written", () =>
  withStateHome("claude-settings-pane-unreadable-", async () => {
    const root = await repository(scratch)
    const settings = join(root, LOCAL_FACTORY_SETTINGS)
    await mkdir(dirname(settings), { recursive: true })
    await writeFile(settings, "concurrency = [\n")
    const result = await command(root, MOD_REQUEST_COMMAND_NAME, SETTINGS_REQUEST_ARGUMENT)
    expect(reasonOf(result)).toBe("command-failed")
    expect(await readFile(settings, "utf8")).toBe("concurrency = [\n")
  }))

test("a setting too long for the panel is refused with a pointer to the typed commands, never shortened", () =>
  withStateHome("claude-settings-pane-long-", async () => {
    const root = await repository(scratch)
    const branch = "b".repeat(SETTINGS_VALUE_CHARACTERS + 1)
    textOf(await command(root, CONFIG_COMMAND_NAME, `${BASE_BRANCH_CONFIG_KEY} ${branch}`))
    const result = await command(root, MOD_REQUEST_COMMAND_NAME, SETTINGS_REQUEST_ARGUMENT)
    expect(reasonOf(result)).toBe("command-failed")
    if (!result.ok) {
      expect(result.message).toBe(
        `the factory settings are too long for the settings panel; use /${CONFIG_COMMAND_NAME} and /${MODEL_COMMAND_NAME} instead`,
      )
    }
  }))

test("a valid model round-trips through its encoding", () => {
  const model = validModel()
  expect(parseSettingsModel(encodeSettingsModel(model))).toEqual(model)
})

test("the parser refuses malformed JSON, a missing or unknown key, and a text over one bridge reply", () => {
  expect(parseSettingsModel("{")).toBeUndefined()
  const { caps: _caps, ...missing } = validModel()
  expect(parseSettingsModel(JSON.stringify(missing))).toBeUndefined()
  expect(parseSettingsModel(JSON.stringify({ ...validModel(), extra: 1 }))).toBeUndefined()
  const padded = `${encodeSettingsModel(validModel())}${" ".repeat(MAX_COMMAND_TEXT_CHARS)}`
  expect(parseSettingsModel(padded)).toBeUndefined()
})

test("the parser refuses factory settings out of order, unbounded, multi-line or with an unknown key", () => {
  const fields = CONFIG_EDIT_KEYS.map((key) => ({ key, value: "x" }))
  expect(parseSettingsModel(withField("factory", [...fields].reverse()))).toBeUndefined()
  expect(parseSettingsModel(withField("factory", fields.slice(1)))).toBeUndefined()
  const long = "x".repeat(SETTINGS_VALUE_CHARACTERS + 1)
  expect(
    parseSettingsModel(withField("factory", [{ ...fields[0], value: long }, ...fields.slice(1)])),
  ).toBeUndefined()
  expect(
    parseSettingsModel(withField("factory", [{ ...fields[0], value: "a\nb" }, ...fields.slice(1)])),
  ).toBeUndefined()
  expect(
    parseSettingsModel(withField("factory", [{ ...fields[0], value: "" }, ...fields.slice(1)])),
  ).toBeUndefined()
  expect(
    parseSettingsModel(withField("factory", [{ ...fields[0], extra: 1 }, ...fields.slice(1)])),
  ).toBeUndefined()
})

test("the parser refuses too many caps and a cap that is not a whole number of at least zero", () => {
  const cap = { key: "developer_retries", value: 1 }
  expect(
    parseSettingsModel(
      withField(
        "caps",
        Array.from({ length: MAX_SETTINGS_CAPS + 1 }, () => cap),
      ),
    ),
  ).toBeUndefined()
  expect(parseSettingsModel(withField("caps", [{ ...cap, value: -1 }]))).toBeUndefined()
  // A cap may be zero: plan_gate_seconds = 0 turns the landing sweeps off.
  expect(parseSettingsModel(withField("caps", [{ ...cap, value: 0 }]))?.caps).toEqual([
    { ...cap, value: 0 },
  ])
  expect(parseSettingsModel(withField("caps", [{ ...cap, value: "1" }]))).toBeUndefined()
  expect(parseSettingsModel(withField("caps", [{ key: "", value: 1 }]))).toBeUndefined()
  expect(parseSettingsModel(withField("caps", []))?.caps).toEqual([])
})

test("the parser refuses roles out of order, missing or with an unbounded value", () => {
  const roles = SETTINGS_ROLES.map((role) => ({ role, value: INHERIT_MODEL }))
  expect(parseSettingsModel(withField("roles", [...roles].reverse()))).toBeUndefined()
  expect(parseSettingsModel(withField("roles", roles.slice(1)))).toBeUndefined()
  const long = { ...roles[0], value: "x".repeat(SETTINGS_VALUE_CHARACTERS + 1) }
  expect(parseSettingsModel(withField("roles", [long, ...roles.slice(1)]))).toBeUndefined()
})

test("the parser refuses no model references, too many, or a repeated one", () => {
  expect(parseSettingsModel(withField("models", []))).toBeUndefined()
  const many = Array.from({ length: MAX_SETTINGS_MODEL_OPTIONS + 1 }, (_, index) => `m${index}`)
  expect(parseSettingsModel(withField("models", many))).toBeUndefined()
  expect(parseSettingsModel(withField("models", [INHERIT_MODEL, INHERIT_MODEL]))).toBeUndefined()
  expect(parseSettingsModel(withField("models", [1]))).toBeUndefined()
})
