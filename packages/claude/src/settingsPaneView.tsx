/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * The drawing of the settings panel: the mod's ui.render hook for the Pane component returns this
 * tree for the settings panel's id. It shows the panel's message line, then the FACTORY settings as
 * text fields, the CAPS as read-only rows and the ROLE MODELS as one picker per role. A field's
 * Enter or a picker's pick calls the panel's actions, which run the typed command's engine run. A
 * surface without text fields or pickers draws the values as text and names the typed commands.
 */

import {
  CONFIG_COMMAND_NAME,
  LAND_STRATEGY_CONFIG_KEY,
  MODEL_COMMAND_NAME,
} from "../../core/src/commandText.ts"
import { INHERIT_MODEL, ROLE_LABELS } from "../../core/src/modelPicker.ts"
import { LAND_STRATEGIES } from "../../core/src/types.ts"
import { commandUsage } from "./commandCatalog.ts"
import type { ModElements, ModNode } from "./modTypes.js"
import { SUBTLE_COLOR } from "./paneDraw.ts"
import {
  SETTINGS_PANE_TITLE,
  type SettingsModel,
  type SettingsRole,
  type SettingsRoleModel,
} from "./settingsPane.ts"

/** The section the panel's keyboard starts in: the factory settings, or the role models. */
type SettingsSection = "factory" | "models"

/**
 * What the panel draws: its model, the line naming why no model is shown, or nothing yet; the line
 * the last save answered; and the section the keyboard starts in.
 */
interface SettingsPanelState {
  readonly model: SettingsModel | string | undefined
  readonly message: string | undefined
  readonly section: SettingsSection
}

/** What a field's Enter and a picker's pick do: save one setting, or one role's model. */
interface SettingsActions {
  readonly saveSetting: (key: string, value: string) => void
  readonly saveModel: (role: SettingsRole, value: string) => void
}

/** The line the panel shows before its first model arrives. */
const SETTINGS_LOADING_TEXT = `Loading the ${SETTINGS_PANE_TITLE}...`

/** The read-only caps' note: no typed command edits them. */
const CAPS_NOTE_TEXT = "Caps change only in the [caps] table of the factory settings file."

/** The footer: how to save and how to leave. */
const SETTINGS_FOOTER_TEXT = "Enter saves a field; a pick saves a model; Esc closes."

/** Hint naming the command that sets any model ID outside the offered picker list. */
const CUSTOM_MODEL_HINT_TEXT = `Custom IDs: ${commandUsage(MODEL_COMMAND_NAME)}`

/** The text a surface without text fields or pickers shows instead of them. */
const SETTINGS_FALLBACK_TEXT = [
  `Change a setting with /${CONFIG_COMMAND_NAME} <setting> <value>`,
  `and a role model with ${commandUsage(MODEL_COMMAND_NAME)}.`,
]

/** The label the inherit option shows. */
const INHERIT_OPTION_LABEL = `${INHERIT_MODEL} (main chat model)`

/** A section: its bold heading, then its rows. */
function settingsSection(elements: ModElements, title: string, rows: ModNode[]): ModNode {
  const { Box, Text } = elements
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text weight="bold" dimColor={true}>
        {title}
      </Text>
      {rows}
    </Box>
  )
}

/** One dim line. */
function dimText(elements: ModElements, text: string): ModNode {
  const { Text } = elements
  return (
    <Text dimColor={true} wrap="truncate-end">
      {text}
    </Text>
  )
}

/** One `key = value` row. */
function valueRow(elements: ModElements, key: string, value: string | number): ModNode {
  const { Text } = elements
  return <Text wrap="truncate-end">{`${key} = ${value}`}</Text>
}

/** A role picker's options: inherit and the offered references, plus the role's own when it is not offered. */
function roleOptions(
  models: readonly string[],
  current: string,
): { value: string; label?: string }[] {
  const values = [...models]
  if (!values.includes(current)) {
    values.push(current)
  }
  return values.map((value) => {
    if (value === INHERIT_MODEL) {
      return { value, label: INHERIT_OPTION_LABEL }
    }
    return { value }
  })
}

function landStrategyOptions(current: string): { value: string; label?: string }[] {
  const values: string[] = [...LAND_STRATEGIES]
  if (!values.includes(current)) {
    values.push(current)
  }
  return values.map((value) => ({ value }))
}

/** The rows of a surface with text fields and pickers: the factory fields, the caps and the role pickers. */
function formSections(
  elements: ModElements,
  model: SettingsModel,
  state: SettingsPanelState,
  actions: SettingsActions,
): ModNode[] {
  const { Input, Select } = elements
  if (Input === undefined || Select === undefined) {
    return []
  }
  const factory = model.factory.map((field, index) => {
    if (field.key === LAND_STRATEGY_CONFIG_KEY) {
      return (
        <Select
          key={`setting:${field.key}`}
          label={field.key}
          options={landStrategyOptions(field.value)}
          value={field.value}
          autoFocus={autoFocusOf(state.section === "factory" && index === 0)}
          onSelect={(value: string) => actions.saveSetting(field.key, value)}
        />
      )
    }
    return (
      <Input
        key={`setting:${field.key}`}
        label={field.key}
        value={field.value}
        submitLabel="save"
        autoFocus={autoFocusOf(state.section === "factory" && index === 0)}
        onSubmit={(value: string) => actions.saveSetting(field.key, value)}
      />
    )
  })
  const roles = model.roles.map((entry: SettingsRoleModel, index) => (
    <Select
      key={`model:${entry.role}`}
      label={ROLE_LABELS[entry.role]}
      options={roleOptions(model.models, entry.value)}
      value={entry.value}
      autoFocus={autoFocusOf(state.section === "models" && index === 0)}
      onSelect={(value: string) => actions.saveModel(entry.role, value)}
    />
  ))
  roles.push(dimText(elements, CUSTOM_MODEL_HINT_TEXT))
  return [
    settingsSection(elements, "FACTORY", factory),
    capsSection(elements, model),
    settingsSection(elements, "ROLE MODELS", roles),
  ]
}

/** The `autoFocus` prop: present only on the element the keyboard starts on. */
function autoFocusOf(focused: boolean): true | undefined {
  if (focused) {
    return true
  }
  return undefined
}

/** The read-only caps and their note. */
function capsSection(elements: ModElements, model: SettingsModel): ModNode {
  const rows = model.caps.map((cap) => valueRow(elements, cap.key, cap.value))
  rows.push(dimText(elements, CAPS_NOTE_TEXT))
  return settingsSection(elements, "CAPS", rows)
}

/** The rows of a surface without text fields or pickers: every value as text, then the typed commands. */
function fallbackSections(elements: ModElements, model: SettingsModel): ModNode[] {
  const factory = model.factory.map((field) => valueRow(elements, field.key, field.value))
  const roles = model.roles.map((entry) => valueRow(elements, ROLE_LABELS[entry.role], entry.value))
  return [
    settingsSection(elements, "FACTORY", factory),
    capsSection(elements, model),
    settingsSection(elements, "ROLE MODELS", roles),
    settingsSection(
      elements,
      "CHANGE",
      SETTINGS_FALLBACK_TEXT.map((line) => dimText(elements, line)),
    ),
  ]
}

/** Whether the surface draws both text fields and pickers. */
function hasFormElements(elements: ModElements): boolean {
  return elements.Input !== undefined && elements.Select !== undefined
}

/** The panel's body for a state: its loading or failure line, or its sections. */
function settingsBody(
  elements: ModElements,
  state: SettingsPanelState,
  actions: SettingsActions,
): ModNode[] {
  const { Box, Text } = elements
  const { model } = state
  if (model === undefined) {
    return [dimText(elements, SETTINGS_LOADING_TEXT)]
  }
  if (typeof model === "string") {
    return [<Text>{model}</Text>]
  }
  if (!hasFormElements(elements)) {
    return fallbackSections(elements, model)
  }
  return [
    ...formSections(elements, model, state, actions),
    <Box marginTop={1}>{dimText(elements, SETTINGS_FOOTER_TEXT)}</Box>,
  ]
}

/** The panel's whole tree: its title, the last save's answer, then its body. */
function settingsPaneTree(
  elements: ModElements,
  state: SettingsPanelState,
  actions: SettingsActions,
): ModNode {
  const { Box, Text } = elements
  const nodes: ModNode[] = [<Text weight="bold" color="claude">{`⬢ ${SETTINGS_PANE_TITLE}`}</Text>]
  if (state.message !== undefined) {
    nodes.push(<Text color={SUBTLE_COLOR}>{state.message}</Text>)
  }
  nodes.push(...settingsBody(elements, state, actions))
  return <Box flexDirection="column">{nodes}</Box>
}

export type { SettingsActions, SettingsPanelState, SettingsSection }
export {
  CAPS_NOTE_TEXT,
  CUSTOM_MODEL_HINT_TEXT,
  INHERIT_OPTION_LABEL,
  SETTINGS_FALLBACK_TEXT,
  SETTINGS_FOOTER_TEXT,
  SETTINGS_LOADING_TEXT,
  settingsPaneTree,
}
