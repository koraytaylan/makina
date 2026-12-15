import { expect, test } from "bun:test"
import {
  BASE_BRANCH_CONFIG_KEY,
  CONCURRENCY_CONFIG_KEY,
  CONFIG_EDIT_KEYS,
} from "@makina/core/commandText.ts"
import { INHERIT_MODEL, ROLE_LABELS } from "@makina/core/modelPicker.ts"
import { SETTINGS_ROLES, type SettingsModel } from "../src/settingsPane.ts"
import {
  CAPS_NOTE_TEXT,
  CUSTOM_MODEL_HINT_TEXT,
  INHERIT_OPTION_LABEL,
  SETTINGS_FALLBACK_TEXT,
  SETTINGS_FOOTER_TEXT,
  SETTINGS_LOADING_TEXT,
  type SettingsActions,
  type SettingsPanelState,
  settingsPaneTree,
} from "../src/settingsPaneView.tsx"
import {
  drawnForm,
  drawnForms,
  drawnText,
  RECORDING_ELEMENTS,
  RECORDING_FORM_ELEMENTS,
} from "./claudeModUiHarness.ts"

/** A role model no offered reference names, which the role's picker still offers. */
const CUSTOM_MODEL = "claude-opus-4-1#high"

/** The model the view tests draw: the defaults, one cap, and the reviewer on a custom model. */
const MODEL: SettingsModel = {
  factory: CONFIG_EDIT_KEYS.map((key) => ({ key, value: `${key}-value` })),
  caps: [{ key: "developer_retries", value: 2 }],
  roles: SETTINGS_ROLES.map((role) => {
    if (role === "reviewer") {
      return { role, value: CUSTOM_MODEL }
    }
    return { role, value: INHERIT_MODEL }
  }),
  models: [INHERIT_MODEL, "opus#high"],
}

/** The saves a drawing's actions received, in order. */
function recordingActions(): { actions: SettingsActions; saves: string[] } {
  const saves: string[] = []
  return {
    saves,
    actions: {
      saveSetting: (key, value) => saves.push(`setting ${key} ${value}`),
      saveModel: (role, value) => saves.push(`model ${role} ${value}`),
    },
  }
}

/** A panel state for a model or line, in a section, with no message. */
function stateOf(
  model: SettingsPanelState["model"],
  section: SettingsPanelState["section"] = "factory",
): SettingsPanelState {
  return { model, message: undefined, section }
}

test("a panel whose model has not loaded draws its title and the loading line", () => {
  const { actions } = recordingActions()
  expect(drawnText(settingsPaneTree(RECORDING_ELEMENTS, stateOf(undefined), actions))).toEqual([
    "⬢ Makina settings",
    SETTINGS_LOADING_TEXT,
  ])
})

test("a panel whose model could not be read draws that line under the last save's message", () => {
  const { actions } = recordingActions()
  const state = { ...stateOf("unreadable"), message: "concurrency set to 2." }
  expect(drawnText(settingsPaneTree(RECORDING_ELEMENTS, state, actions))).toEqual([
    "⬢ Makina settings",
    "concurrency set to 2.",
    "unreadable",
  ])
})

test("a surface without text fields or pickers draws every value as text and names the typed commands", () => {
  const { actions } = recordingActions()
  const tree = settingsPaneTree(RECORDING_ELEMENTS, stateOf(MODEL), actions)
  const text = drawnText(tree)
  expect(text).toContain(`${BASE_BRANCH_CONFIG_KEY} = ${BASE_BRANCH_CONFIG_KEY}-value`)
  expect(text).toContain("developer_retries = 2")
  expect(text).toContain(CAPS_NOTE_TEXT)
  expect(text).toContain(`${ROLE_LABELS.reviewer} = ${CUSTOM_MODEL}`)
  expect(text.slice(-SETTINGS_FALLBACK_TEXT.length)).toEqual(SETTINGS_FALLBACK_TEXT)
  expect(drawnForms(tree)).toEqual([])
})

test("a surface with only text fields still falls back to text", () => {
  const { actions } = recordingActions()
  const { Select: _select, ...inputOnly } = RECORDING_FORM_ELEMENTS
  const text = drawnText(settingsPaneTree(inputOnly, stateOf(MODEL), actions))
  expect(text.slice(-SETTINGS_FALLBACK_TEXT.length)).toEqual(SETTINGS_FALLBACK_TEXT)
})

test("the factory settings draw as text fields whose Enter saves the setting, with the keyboard on the first", () => {
  const { actions, saves } = recordingActions()
  const tree = settingsPaneTree(RECORDING_FORM_ELEMENTS, stateOf(MODEL), actions)
  const keys = drawnForms(tree).map((props) => props.key)
  expect(keys).toEqual([
    ...CONFIG_EDIT_KEYS.map((key) => `setting:${key}`),
    ...SETTINGS_ROLES.map((role) => `model:${role}`),
  ])
  const base = drawnForm(tree, `setting:${BASE_BRANCH_CONFIG_KEY}`)
  expect(base.value).toBe(`${BASE_BRANCH_CONFIG_KEY}-value`)
  expect(base.autoFocus).toBe(true)
  expect(drawnForm(tree, `model:${SETTINGS_ROLES[0]}`).autoFocus).toBeUndefined()
  const concurrency = drawnForm(tree, `setting:${CONCURRENCY_CONFIG_KEY}`)
  ;(concurrency.onSubmit as (value: string) => void)("4")
  expect(saves).toEqual([`setting ${CONCURRENCY_CONFIG_KEY} 4`])
  const landStrategy = drawnForm(tree, "setting:land_strategy")
  expect(landStrategy.options).toEqual([
    { value: "squash" },
    { value: "merge" },
    { value: "land_strategy-value" },
  ])
  ;(landStrategy.onSelect as (value: string) => void)("merge")
  expect(saves).toContain("setting land_strategy merge")
  const text = drawnText(tree)
  expect(text).toContain(CAPS_NOTE_TEXT)
  expect(text).toContain(CUSTOM_MODEL_HINT_TEXT)
  expect(text).toContain(SETTINGS_FOOTER_TEXT)
})

test("each role draws a picker of inherit, the offered references and its own, whose pick saves the role's model", () => {
  const { actions, saves } = recordingActions()
  const tree = settingsPaneTree(RECORDING_FORM_ELEMENTS, stateOf(MODEL, "models"), actions)
  const first = drawnForm(tree, `model:${SETTINGS_ROLES[0]}`)
  expect(first.autoFocus).toBe(true)
  expect(drawnForm(tree, `setting:${BASE_BRANCH_CONFIG_KEY}`).autoFocus).toBeUndefined()
  expect(first.options).toEqual([
    { value: INHERIT_MODEL, label: INHERIT_OPTION_LABEL },
    { value: "opus#high" },
  ])
  const reviewer = drawnForm(tree, "model:reviewer")
  expect(reviewer.label).toBe(ROLE_LABELS.reviewer)
  expect(reviewer.value).toBe(CUSTOM_MODEL)
  expect(reviewer.options).toContainEqual({ value: CUSTOM_MODEL })
  ;(reviewer.onSelect as (value: string) => void)(INHERIT_MODEL)
  expect(saves).toEqual([`model reviewer ${INHERIT_MODEL}`])
})
