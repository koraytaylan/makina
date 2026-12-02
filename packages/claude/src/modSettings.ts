/**
 * The Claude Code mod's settings panel: its state holder, the engine model it reads, the saves that
 * run the typed /makina-config and /makina-model engine runs, and the reply of the bare command that
 * opens it. Validation and the settings file write stay in those engine runs; the panel only shows
 * their answer on its message line and reads the model again.
 */

import { CONFIG_COMMAND_NAME, MODEL_COMMAND_NAME } from "../../core/src/commandText.ts"
import { plainCauseText } from "../../core/src/errorMessage.ts"
import { printableExcerpt } from "../../core/src/excerpt.ts"
import { reloadSafeRegistry } from "../../core/src/hostRegistry.ts"
import { ignoreRejection } from "../../core/src/noop.ts"
import { commandLabel, MOD_REQUEST_COMMAND_NAME } from "./commandCatalog.ts"
import {
  type CommandOutcome,
  engineCommandOutcome,
  logDebug,
  runCommandInEngine,
  toastText,
} from "./modSupport.ts"
import type { ModHookContext, ModNode, ModUiRender } from "./modTypes.js"
import {
  parseSettingsModel,
  SETTINGS_PANE_ID,
  SETTINGS_PANE_TITLE,
  SETTINGS_REQUEST_ARGUMENT,
  type SettingsModel,
} from "./settingsPane.ts"
import {
  type SettingsActions,
  type SettingsPanelState,
  type SettingsSection,
  settingsPaneTree,
} from "./settingsPaneView.tsx"

/** Registry name of the settings panel's state, shared by the command, its saves and its render hook. */
const SETTINGS_PANE_REGISTRY_NAME = "claudeSettingsPane"

/** The line a bare /makina-config or /makina-model answers once the panel is drawn. */
const SETTINGS_PANE_OPENED_TEXT = `${SETTINGS_PANE_TITLE} panel is open.`

/** The line the panel shows when the engine's settings model cannot be read. */
const SETTINGS_UNREADABLE_TEXT = "The settings could not be read."

/** The message line of a save made while another save still runs; nothing is saved. */
const SAVE_BUSY_TEXT = "A save is still running; nothing else was saved."

/** What a failure line calls the panel's internal request, in place of the request command's name. */
const SETTINGS_REQUEST_LABEL = "the settings request"

/** Most characters of the message line. */
const SETTINGS_MESSAGE_CHARACTERS = 300

/** The section each bare command opens the panel at. */
const COMMAND_SECTIONS: ReadonlyMap<string, SettingsSection> = new Map<string, SettingsSection>([
  [CONFIG_COMMAND_NAME, "factory"],
  [MODEL_COMMAND_NAME, "models"],
])

/**
 * The panel's state: what it draws, plus `generation`, which numbers each model read so a slower,
 * older read never replaces a newer one, and `saving`, true while a save runs.
 */
interface SettingsHolder {
  model: SettingsModel | string | undefined
  message: string | undefined
  section: SettingsSection
  generation: number
  saving: boolean
}

/** The shared panel state; the registry keeps it across reloads. */
function settingsHolder(): SettingsHolder {
  return reloadSafeRegistry(
    SETTINGS_PANE_REGISTRY_NAME,
    (): SettingsHolder => ({
      model: undefined,
      message: undefined,
      section: "factory",
      generation: 0,
      saving: false,
    }),
  )
}

/** The model an engine answer carries, or the line the panel shows instead. */
function settingsOf(outcome: CommandOutcome): SettingsModel | string {
  if (!outcome.ok) {
    return outcome.text.replaceAll(commandLabel(MOD_REQUEST_COMMAND_NAME), SETTINGS_REQUEST_LABEL)
  }
  return parseSettingsModel(outcome.text) ?? SETTINGS_UNREADABLE_TEXT
}

/**
 * Reads the engine's settings model into the panel. A refused, failed or unreadable reply shows its
 * line instead, so a stale model is never drawn as current; a read that a newer one overtook is dropped.
 */
async function readSettings($: ModHookContext): Promise<void> {
  const holder = settingsHolder()
  holder.generation += 1
  const { generation } = holder
  let model: SettingsModel | string = SETTINGS_UNREADABLE_TEXT
  try {
    model = settingsOf(
      await engineCommandOutcome($, MOD_REQUEST_COMMAND_NAME, SETTINGS_REQUEST_ARGUMENT),
    )
  } catch (error) {
    logDebug($, `the settings panel could not be read: ${plainCauseText(error)}`)
  }
  if (generation === holder.generation) {
    holder.model = model
  }
}

/**
 * Saves through one typed command's engine run, shows its answer on the message line, reads the
 * model again and redraws. A save while another runs is refused on the message line, so one Enter
 * never races another's write.
 */
async function saveThroughEngine($: ModHookContext, name: string, args: string): Promise<void> {
  const holder = settingsHolder()
  if (holder.saving) {
    holder.message = SAVE_BUSY_TEXT
    $.ui.invalidate("ui.render")
    return
  }
  holder.saving = true
  try {
    const outcome = await runCommandInEngine($, name, args)
    holder.message = printableExcerpt(outcome.text, SETTINGS_MESSAGE_CHARACTERS)
    await readSettings($)
  } finally {
    holder.saving = false
  }
  $.ui.invalidate("ui.render")
}

/** The panel's actions for one render hook's context. */
function settingsActions($: ModHookContext): SettingsActions {
  return {
    saveSetting: (key, value) =>
      ignoreRejection(saveThroughEngine($, CONFIG_COMMAND_NAME, `${key} ${value}`)),
    saveModel: (role, value) =>
      ignoreRejection(saveThroughEngine($, MODEL_COMMAND_NAME, `${role} ${value}`)),
  }
}

/**
 * Opens the settings panel with the keyboard at `section` and fills it. False when the panel is not
 * drawn (an unplaced or refused open, whose cause goes to debug), so the bare command runs as typed.
 */
async function openSettingsPane($: ModHookContext, section: SettingsSection): Promise<boolean> {
  const holder = settingsHolder()
  try {
    const { isPlaced } = await $.ui.open({
      id: SETTINGS_PANE_ID,
      title: SETTINGS_PANE_TITLE,
      focus: true,
      closeOnEscape: true,
      holdToasts: true,
    })
    if (!isPlaced) {
      return false
    }
  } catch (error) {
    logDebug($, `settings panel did not open: ${plainCauseText(error)}`)
    return false
  }
  holder.section = section
  holder.message = undefined
  await readSettings($)
  $.ui.invalidate("ui.render")
  return true
}

/**
 * The reply of an interactive bare /makina-config or /makina-model that drew the settings panel, or
 * undefined where the engine answers: any other command, or a panel not drawn.
 */
async function settingsCommandReply($: ModHookContext, name: string): Promise<string | undefined> {
  const section = COMMAND_SECTIONS.get(name)
  if (section === undefined || !(await openSettingsPane($, section))) {
    return undefined
  }
  $.ui.toast(toastText(SETTINGS_PANE_OPENED_TEXT))
  return SETTINGS_PANE_OPENED_TEXT
}

/** The settings panel's tree for one render of its Pane. */
function drawSettingsPane($: ModHookContext, e: ModUiRender): ModNode {
  const { model, message, section } = settingsHolder()
  const state: SettingsPanelState = { model, message, section }
  return settingsPaneTree($.ui.resolve(e), state, settingsActions($))
}

export {
  drawSettingsPane,
  SAVE_BUSY_TEXT,
  SETTINGS_PANE_OPENED_TEXT,
  SETTINGS_UNREADABLE_TEXT,
  settingsCommandReply,
}
