/**
 * The pickers of the second host's bare /makina-model and /makina-config. A picker asks each step
 * as a dialog (roles then models and efforts, or settings then values) and turns the answers into
 * the typed command's arguments, which the engine validates exactly as it validates a typed run.
 * Any dismissed step settles on nothing, so nothing is written. The dialog offers at most four
 * labels, so each step offers its most useful choices and any other value is typed under Other.
 * The module imports only pure modules, so the mod can load it inside Claude's loader.
 */

import {
  BASE_BRANCH_CONFIG_KEY,
  CONFIG_COMMAND_NAME,
  CONFIG_EDIT_KEYS,
  LAND_STRATEGY_CONFIG_KEY,
} from "../commandText.ts"
import { printableExcerpt } from "../excerpt.ts"
import { INHERIT_MODEL, ROLE_LABELS } from "../modelPicker.ts"
import { DEFAULT_BASE_BRANCH, LAND_STRATEGIES } from "../types.ts"
import { MODEL_COMMAND_NAME } from "./commandCatalog.ts"
import type { ModHookContext } from "./modTypes.js"
import { CLAUDE_EFFORT_LEVELS, CLAUDE_MODEL_ALIASES } from "./roleContract.ts"

/** Most labels one dialog step offers: the dialog takes two to four options. */
const PICKER_OPTION_LIMIT = 4

/** Most characters of the current settings the first config step quotes in its question. */
const SETTINGS_QUESTION_CHARACTERS = 300

/** The separator of a `<model>#<effort>` reference. */
const EFFORT_SEPARATOR = "#"

/** The base branch a value step suggests beside the default, so the step always has two choices. */
const ALTERNATE_BASE_BRANCH = "main"

/** The concurrency values a value step suggests. */
const CONCURRENCY_CHOICES = ["1", "2", "3", "4"] as const

/** The model aliases a model step offers beside the inherit choice, within the dialog's limit. */
const MODEL_STEP_ALIASES = CLAUDE_MODEL_ALIASES.slice(0, PICKER_OPTION_LIMIT - 1)

/** The model aliases a model step leaves out, which the person types under Other. */
const TYPED_MODEL_ALIASES = CLAUDE_MODEL_ALIASES.slice(PICKER_OPTION_LIMIT - 1)

/** The effort levels an effort step offers; the levels it leaves out are typed under Other. */
const EFFORT_STEP_LEVELS = CLAUDE_EFFORT_LEVELS.slice(0, PICKER_OPTION_LIMIT)

/** The effort levels an effort step leaves out, which the person types under Other. */
const TYPED_EFFORT_LEVELS = CLAUDE_EFFORT_LEVELS.slice(PICKER_OPTION_LIMIT)

/** The engine's answer to one typed run: whether it succeeded and the text it shows. */
interface EngineReply {
  readonly ok: boolean
  readonly text: string
}

/**
 * What a picker run settles on: the typed arguments the engine runs, a reply to show instead when
 * the settings cannot be read, or undefined when a step was dismissed.
 */
type PickedRun = { readonly args: string } | { readonly reply: string } | undefined

/**
 * Whether a bare command opens its picker: an interactive main chat with no argument text, for the
 * two commands that have one. Any other run goes to the engine unchanged.
 */
function opensPicker(name: string, args: string, interactive: boolean): boolean {
  return (
    interactive &&
    args.trim() === "" &&
    (name === MODEL_COMMAND_NAME || name === CONFIG_COMMAND_NAME)
  )
}

/**
 * Runs one dialog step. The dialog rejects when the person dismisses it; a picker opens only in an
 * interactive session, so a rejection is taken as that cancellation and nothing is written.
 */
async function askStep(
  $: ModHookContext,
  question: string,
  labels: readonly string[],
): Promise<string | undefined> {
  try {
    return await $.ui.ask(question, [...new Set(labels)].slice(0, PICKER_OPTION_LIMIT))
  } catch {
    return undefined
  }
}

/** The role a step's answer names: its ROLE_LABELS key when the label matches, otherwise the typed text. */
function roleOf(answer: string): string {
  const role = (Object.keys(ROLE_LABELS) as (keyof typeof ROLE_LABELS)[]).find(
    (key) => ROLE_LABELS[key] === answer,
  )
  return role ?? answer
}

/**
 * The model picker: the role, then the model, then the effort when the model names no effort yet.
 * Inherit takes no effort step, and a typed reference with its effort takes none either.
 */
async function modelRun($: ModHookContext): Promise<PickedRun> {
  const roleAnswer = await askStep($, "Which role's model?", Object.values(ROLE_LABELS))
  if (roleAnswer === undefined) {
    return undefined
  }
  const label = printableExcerpt(roleAnswer, SETTINGS_QUESTION_CHARACTERS)
  const typedModels = TYPED_MODEL_ALIASES.join(" or ")
  const model = await askStep(
    $,
    `Model for ${label}? Type ${typedModels} or a full model id under Other.`,
    [INHERIT_MODEL, ...MODEL_STEP_ALIASES],
  )
  if (model === undefined) {
    return undefined
  }
  const role = roleOf(roleAnswer)
  if (model === INHERIT_MODEL || model.includes(EFFORT_SEPARATOR)) {
    return { args: `${role} ${model}` }
  }
  const typedEfforts = TYPED_EFFORT_LEVELS.join(" or ")
  const effort = await askStep(
    $,
    `Effort for ${printableExcerpt(model, SETTINGS_QUESTION_CHARACTERS)}? Type ${typedEfforts} under Other.`,
    EFFORT_STEP_LEVELS,
  )
  if (effort === undefined) {
    return undefined
  }
  return { args: `${role} ${model}${EFFORT_SEPARATOR}${effort}` }
}

/** The choices a value step offers for one setting; free text is always available under Other. */
function valueChoices(key: string): readonly string[] {
  if (key === BASE_BRANCH_CONFIG_KEY) {
    return [DEFAULT_BASE_BRANCH, ALTERNATE_BASE_BRANCH]
  }
  if (key === LAND_STRATEGY_CONFIG_KEY) {
    return LAND_STRATEGIES
  }
  return CONCURRENCY_CHOICES
}

/**
 * The config picker: the setting, then its value. It first reads the current settings through the
 * engine, so a checkout whose settings cannot be read shows that reply and asks nothing.
 */
async function settingRun(
  $: ModHookContext,
  engine: (args: string) => Promise<EngineReply>,
): Promise<PickedRun> {
  const current = await engine("")
  if (!current.ok) {
    return { reply: current.text }
  }
  const settings = printableExcerpt(
    current.text.replaceAll("\n", "; "),
    SETTINGS_QUESTION_CHARACTERS,
  )
  const key = await askStep($, `Which setting? Now: ${settings}`, CONFIG_EDIT_KEYS)
  if (key === undefined) {
    return undefined
  }
  if (!(CONFIG_EDIT_KEYS as readonly string[]).includes(key)) {
    return { args: key }
  }
  const value = await askStep(
    $,
    `New value for ${key}? Type another under Other.`,
    valueChoices(key),
  )
  if (value === undefined) {
    return undefined
  }
  return { args: `${key} ${value}` }
}

/**
 * The typed arguments a bare picker command runs after its dialog steps, the reply that replaces
 * the run, or undefined when the person dismissed a step. A typed answer is never checked here: the
 * engine validates it as it validates any typed run.
 */
function pickedRun(
  name: string,
  $: ModHookContext,
  engine: (args: string) => Promise<EngineReply>,
): Promise<PickedRun> {
  if (name === CONFIG_COMMAND_NAME) {
    return settingRun($, engine)
  }
  return modelRun($)
}

export type { EngineReply, PickedRun }
export { ALTERNATE_BASE_BRANCH, askStep, CONCURRENCY_CHOICES, opensPicker, pickedRun }
