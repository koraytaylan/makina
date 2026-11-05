/**
 * The settings panel's model as the Claude Code mod draws it: the factory settings the typed
 * /makina-config edits, the run caps, each role's model (or `inherit`), and the model references a
 * role may pick. The engine builds the model from the factory settings (settingsCommands.ts) and
 * sends it as JSON through the host_command bridge tool; this module only encodes, parses and
 * bounds it, so the mod can load it inside Claude's loader.
 */

import { CONFIG_EDIT_KEYS, PRODUCT_NAME } from "../commandText.ts"
import { parseJsonTextOrError } from "../jsonSpans.ts"
import { ROLE_LABELS } from "../modelPicker.ts"
import { hasExactKeys, isPlainRecord, isPositiveSafeInteger } from "../record.ts"
import { MAX_COMMAND_TEXT_CHARS } from "./bridgeProtocol.ts"

/** The id the settings panel opens under. */
const SETTINGS_PANE_ID = `${PRODUCT_NAME}-settings`

/** The panel's tab label. */
const SETTINGS_PANE_TITLE = "Makina settings"

/** The argument the mod sends its internal request command to get the settings model. */
const SETTINGS_REQUEST_ARGUMENT = "--settings"

/** Most characters of one setting value, cap name or model reference the panel carries. */
const SETTINGS_VALUE_CHARACTERS = 100

/** Most caps the panel lists. */
const MAX_SETTINGS_CAPS = 8

/** Most model references a role's picker offers, inherit included. */
const MAX_SETTINGS_MODEL_OPTIONS = 32

/** The configured role this host has no session for: the core drives its stages, with no coordinator. */
const COORDINATOR_ROLE = "orchestrator"

/** A role the panel sets a model for, in the order the panel lists them. */
type SettingsRole = Exclude<keyof typeof ROLE_LABELS, typeof COORDINATOR_ROLE>
const SETTINGS_ROLES = Object.keys(ROLE_LABELS).filter(
  (role): role is SettingsRole => role !== COORDINATOR_ROLE,
)

/** One factory setting the typed /makina-config edits, its value as text. */
interface SettingsField {
  readonly key: string
  readonly value: string
}

/** One run cap under its `[caps]` key. */
interface SettingsCap {
  readonly key: string
  readonly value: number
}

/** One role's model: a `<model>#<effort>` reference, or `inherit`. */
interface SettingsRoleModel {
  readonly role: SettingsRole
  readonly value: string
}

/**
 * The whole panel. `factory` holds exactly the editable settings in their command order, `roles`
 * exactly the roles in panel order, and `models` the references every role's picker offers.
 */
interface SettingsModel {
  readonly factory: readonly SettingsField[]
  readonly caps: readonly SettingsCap[]
  readonly roles: readonly SettingsRoleModel[]
  readonly models: readonly string[]
}

const MODEL_KEYS = ["factory", "caps", "roles", "models"] as const
const PAIR_KEYS = ["key", "value"] as const
const ROLE_KEYS = ["role", "value"] as const

/** Whether a value is one bounded, non-empty line of panel text. */
function isSettingsText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= SETTINGS_VALUE_CHARACTERS &&
    !value.includes("\n")
  )
}

/** Encodes the model as the JSON text the bridge carries. */
function encodeSettingsModel(model: SettingsModel): string {
  return JSON.stringify(model)
}

/** The factory settings, refused unless they are exactly the editable keys in their order. */
function parseFactory(value: unknown): SettingsField[] | undefined {
  if (!Array.isArray(value) || value.length !== CONFIG_EDIT_KEYS.length) {
    return undefined
  }
  const fields = value.map((entry, index): SettingsField | undefined => {
    const key = CONFIG_EDIT_KEYS[index]
    if (!(isPlainRecord(entry) && hasExactKeys(entry, PAIR_KEYS))) {
      return undefined
    }
    if (key === undefined || entry.key !== key || !isSettingsText(entry.value)) {
      return undefined
    }
    return { key, value: entry.value }
  })
  if (!fields.every((field) => field !== undefined)) {
    return undefined
  }
  return fields
}

/** The caps, refused when there are too many, a name is unbounded or a value is not a positive whole number. */
function parseCaps(value: unknown): SettingsCap[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_SETTINGS_CAPS) {
    return undefined
  }
  const caps = value.map((entry): SettingsCap | undefined => {
    if (!(isPlainRecord(entry) && hasExactKeys(entry, PAIR_KEYS))) {
      return undefined
    }
    if (!(isSettingsText(entry.key) && isPositiveSafeInteger(entry.value))) {
      return undefined
    }
    return { key: entry.key, value: entry.value }
  })
  if (!caps.every((cap) => cap !== undefined)) {
    return undefined
  }
  return caps
}

/** The role models, refused unless they are exactly the panel's roles in order, each with a bounded value. */
function parseRoles(value: unknown): SettingsRoleModel[] | undefined {
  if (!Array.isArray(value) || value.length !== SETTINGS_ROLES.length) {
    return undefined
  }
  const roles = value.map((entry, index): SettingsRoleModel | undefined => {
    const role = SETTINGS_ROLES[index]
    if (!(isPlainRecord(entry) && hasExactKeys(entry, ROLE_KEYS))) {
      return undefined
    }
    if (role === undefined || entry.role !== role || !isSettingsText(entry.value)) {
      return undefined
    }
    return { role, value: entry.value }
  })
  if (!roles.every((role) => role !== undefined)) {
    return undefined
  }
  return roles
}

/** The model references, refused when empty, too many, repeated or unbounded. */
function parseModels(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SETTINGS_MODEL_OPTIONS) {
    return undefined
  }
  if (!value.every(isSettingsText) || new Set(value).size !== value.length) {
    return undefined
  }
  return value
}

/**
 * Parses the JSON the engine sent, or undefined when it is not a settings model. A text longer than
 * one bridge reply, any shape or key the mod does not expect, and any value over its bound is
 * refused rather than drawn.
 */
function parseSettingsModel(text: string): SettingsModel | undefined {
  if (text.length > MAX_COMMAND_TEXT_CHARS) {
    return undefined
  }
  const parsed = parseJsonTextOrError(text)
  if (
    "error" in parsed ||
    !isPlainRecord(parsed.value) ||
    !hasExactKeys(parsed.value, MODEL_KEYS)
  ) {
    return undefined
  }
  const factory = parseFactory(parsed.value.factory)
  const caps = parseCaps(parsed.value.caps)
  const roles = parseRoles(parsed.value.roles)
  const models = parseModels(parsed.value.models)
  if (factory === undefined || caps === undefined || roles === undefined || models === undefined) {
    return undefined
  }
  return { factory, caps, roles, models }
}

export type { SettingsCap, SettingsField, SettingsModel, SettingsRole, SettingsRoleModel }
export {
  COORDINATOR_ROLE,
  encodeSettingsModel,
  MAX_SETTINGS_CAPS,
  MAX_SETTINGS_MODEL_OPTIONS,
  parseSettingsModel,
  SETTINGS_PANE_ID,
  SETTINGS_PANE_TITLE,
  SETTINGS_REQUEST_ARGUMENT,
  SETTINGS_ROLES,
  SETTINGS_VALUE_CHARACTERS,
}
