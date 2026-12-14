/**
 * The Phase 4 mod commands that read or change factory settings and role models: /makina-config,
 * /makina-model and /makina-model-reset, and the settings panel's model the mod reads. Each run
 * edits the config text through the narrow editors and reports an unchanged setting as a no-op
 * without rewriting the file.
 */

import {
  BASE_BRANCH_CONFIG_KEY,
  CONCURRENCY_CONFIG_KEY,
  CONFIG_COMMAND_NAME,
  CONFIG_EDIT_KEYS,
  CONFIRM_FLAG,
  LAND_STRATEGY_CONFIG_KEY,
  MODEL_COMMAND_NAME,
  MODEL_RESET_COMMAND_NAME,
  RESET_SCOPE_TEXT,
} from "@makina/core/commandText.ts"
import {
  loadFactoryConfig,
  readFactoryConfigText,
  writeFactoryConfigText,
} from "@makina/core/config.ts"
import { CAP_KEYS } from "@makina/core/configCaps.ts"
import { editedConfig } from "@makina/core/configEdit.ts"
import { editedAllRoleModels, editedRoleModel } from "@makina/core/configModelEdit.ts"
import { RETIRED_MODEL_ROLE } from "@makina/core/configModels.ts"
import { checkoutRoot } from "@makina/core/dashboard.ts"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { INHERIT_MODEL, ROLE_LABELS } from "@makina/core/modelPicker.ts"
import { argumentWords, commandUsage, parseConfirmation } from "./commandCatalog.ts"
import { CommandRefusal } from "./commandRefusal.ts"
import { type CommandContext, requireNoArguments } from "./commandSupport.ts"
import { CLAUDE_EFFORT_LEVELS, CLAUDE_MODEL_ALIASES } from "./roleContract.ts"
import {
  claudeModelRefusal,
  MODEL_EFFORT_SEPARATOR,
  parseClaudeModelReference,
} from "./sessionModel.ts"
import {
  encodeSettingsModel,
  parseSettingsModel,
  SETTINGS_ROLES,
  type SettingsModel,
  type SettingsRole,
} from "./settingsPane.ts"

/** The one line that refuses a model for the retired coordinator role. */
const RETIRED_ROLE_MESSAGE = `the host drives every stage itself, so the ${RETIRED_MODEL_ROLE} role is retired and takes no model`

/** Shows the factory settings, or sets one of them as `<key> <value>`. */
async function runConfig(args: string, context: CommandContext): Promise<string> {
  const root = await checkoutRoot(context.projectDir)
  const trimmed = args.trim()
  if (trimmed === "") {
    const config = await loadFactoryConfig(root, { apply: false })
    return [
      `${BASE_BRANCH_CONFIG_KEY} = ${config.baseBranch}`,
      `${LAND_STRATEGY_CONFIG_KEY} = ${config.landStrategy}`,
      `${CONCURRENCY_CONFIG_KEY} = ${config.concurrency}`,
    ].join("\n")
  }
  const [key = "", ...valueWords] = argumentWords(trimmed)
  if (valueWords.length === 0) {
    return `Usage: /${CONFIG_COMMAND_NAME} <${CONFIG_EDIT_KEYS.join("|")}> <value>`
  }
  const value = valueWords.join(" ")
  const values = { [key]: settingValue(key, value) }
  const text = await readFactoryConfigText(root)
  const next = editedConfig(text, values).text
  if (next === text) {
    return `${key} is already ${value}; nothing changed.`
  }
  await writeFactoryConfigText(root, next)
  return `${key} set to ${value}.`
}

/** A setting's value as the config editor takes it: concurrency is a number, the others are text. */
function settingValue(key: string, value: string): number | string {
  if (key === CONCURRENCY_CONFIG_KEY) {
    return Number(value)
  }
  return value
}

/** Whether a word names one of the factory roles this host takes a model override for. */
function isModelRole(word: string): word is SettingsRole {
  return (SETTINGS_ROLES as readonly string[]).includes(word)
}

/**
 * Sets one role's model as `<model>#<effort>`, or restores inheritance with `inherit`. The retired
 * coordinator role is refused however it is asked: its key only stays loadable in a settings file.
 */
async function runModel(args: string, context: CommandContext): Promise<string> {
  const [role = "", reference = "", ...extra] = argumentWords(args)
  if (role === RETIRED_MODEL_ROLE) {
    throw new Error(asRefusal(RETIRED_ROLE_MESSAGE))
  }
  const usage = commandUsage(MODEL_COMMAND_NAME)
  if (role === "" || reference === "" || extra.length > 0) {
    return `Usage: ${usage}`
  }
  if (!isModelRole(role)) {
    throw new Error(asRefusal(`unknown role "${role}"; roles are ${SETTINGS_ROLES.join(", ")}`))
  }
  const model = modelOrNull(reference, role)
  const root = await checkoutRoot(context.projectDir)
  const text = await readFactoryConfigText(root)
  const next = editedRoleModel(text, role, model)
  if (next === text) {
    return `${ROLE_LABELS[role]} model is already ${model ?? "inherited"}; nothing changed.`
  }
  await writeFactoryConfigText(root, next)
  return `${ROLE_LABELS[role]} model set to ${model ?? "the main chat model"}; the chat model is unchanged.`
}

/** The override a model argument names: null for inherit, otherwise the reference the grammar must accept. */
function modelOrNull(reference: string, role: SettingsRole): string | null {
  if (reference === INHERIT_MODEL) {
    return null
  }
  return claudeReference(reference, role)
}

/** The reference as written when the grammar accepts it, otherwise the refusal naming the role. */
function claudeReference(reference: string, role: SettingsRole): string {
  if (parseClaudeModelReference(reference) === undefined) {
    throw new Error(asRefusal(claudeModelRefusal(reference, ROLE_LABELS[role])))
  }
  return reference
}

/** Removes every role model override so all roles inherit the main chat model; needs --yes. */
async function runModelReset(args: string, context: CommandContext): Promise<string> {
  const { confirmed, rest } = parseConfirmation(args)
  requireNoArguments(rest, commandUsage(MODEL_RESET_COMMAND_NAME))
  const root = await checkoutRoot(context.projectDir)
  const text = await readFactoryConfigText(root)
  const next = editedAllRoleModels(text)
  if (next === text) {
    return "No role model preferences to remove; every role already inherits the main chat model."
  }
  if (!confirmed) {
    return `Resetting removes ${RESET_SCOPE_TEXT}, so each role would inherit the main chat model. Run /${MODEL_RESET_COMMAND_NAME} ${CONFIRM_FLAG} to reset.`
  }
  await writeFactoryConfigText(root, next)
  return "All roles use the main chat model now; the chat model is unchanged."
}

/** The references a role's picker offers: inherit, then every model alias at every effort level. */
const SETTINGS_MODEL_OPTIONS: readonly string[] = [
  INHERIT_MODEL,
  ...CLAUDE_MODEL_ALIASES.flatMap((alias) =>
    CLAUDE_EFFORT_LEVELS.map((effort) => `${alias}${MODEL_EFFORT_SEPARATOR}${effort}`),
  ),
]

/**
 * The settings panel's encoded model, read from the checkout's factory settings. Settings the panel
 * cannot carry (a value over its bound) are refused with a pointer to the typed command, so the panel
 * never offers a shortened value to save back.
 */
async function settingsPaneReply(context: CommandContext): Promise<string> {
  const config = await loadFactoryConfig(await checkoutRoot(context.projectDir), { apply: false })
  const values: Record<(typeof CONFIG_EDIT_KEYS)[number], string> = {
    [BASE_BRANCH_CONFIG_KEY]: config.baseBranch,
    [LAND_STRATEGY_CONFIG_KEY]: config.landStrategy,
    [CONCURRENCY_CONFIG_KEY]: String(config.concurrency),
  }
  const model: SettingsModel = {
    factory: CONFIG_EDIT_KEYS.map((key) => ({ key, value: values[key] })),
    caps: CAP_KEYS.map(([key, setting]) => ({ key, value: config[setting] })),
    roles: SETTINGS_ROLES.map((role) => ({ role, value: config.models[role] ?? INHERIT_MODEL })),
    models: SETTINGS_MODEL_OPTIONS,
  }
  const text = encodeSettingsModel(model)
  if (parseSettingsModel(text) === undefined) {
    throw new CommandRefusal(
      "command-failed",
      `the factory settings are too long for the settings panel; use /${CONFIG_COMMAND_NAME} and /${MODEL_COMMAND_NAME} instead`,
    )
  }
  return text
}

export {
  RETIRED_ROLE_MESSAGE,
  runConfig,
  runModel,
  runModelReset,
  SETTINGS_MODEL_OPTIONS,
  settingsPaneReply,
}
