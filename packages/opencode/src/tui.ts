/**
 * Setup of the OpenCode TUI plugin that `../tui.ts` exports, its run panel in
 * `session.panel`, its /makina-config guided settings editor and its /makina-init and /makina-approve
 * commands, which ask first and send the server's command.
 */

import {
  APPROVE_COMMAND_NAME,
  BASE_BRANCH_CONFIG_KEY,
  CONCURRENCY_CONFIG_KEY,
  CONFIG_COMMAND_NAME,
  INIT_COMMAND_TEXT,
  LAND_STRATEGY_CONFIG_KEY,
} from "@makina/core/commandText.ts"
import {
  parseFactoryConfig,
  readFactoryConfigText,
  writeFactoryConfigText,
} from "@makina/core/config.ts"
import { isLandStrategy } from "@makina/core/configBasic.ts"
import { editedConfig } from "@makina/core/configEdit.ts"
import { type ConfigValues, changedSettings } from "@makina/core/configEditValues.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { isPositiveSafeInteger } from "@makina/core/record.ts"
import { type FactoryConfig, LAND_STRATEGIES, type LandStrategy } from "@makina/core/types.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { runApprove } from "./tuiApprove.ts"
import {
  READABLE_TOAST_DURATION_MS,
  registerMakinaCommands,
  requireRepositoryRoot,
  showCancelledToast,
} from "./tuiCommand.ts"
import { registerMakinaDashboard } from "./tuiDashboardRegister.tsx"
import { registerHostNotices } from "./tuiHostNotice.ts"
import { runInit } from "./tuiInit.ts"
import { registerRoleModelPickers } from "./tuiModel.ts"
import { registerFactoryProgress } from "./tuiProgress.ts"
import { registerRunSidebar } from "./tuiSidebarRun.tsx"
import { registerStopCommand } from "./tuiStop.ts"

const MAX_CONCURRENCY_PROMPTS = 3

/** /makina-config select descriptions, one per supported land strategy. */
const LAND_STRATEGY_DESCRIPTIONS: Readonly<Record<LandStrategy, string>> = Object.freeze({
  squash: "One commit on the base branch",
  merge: "Keep the plan branch's commits with a merge commit",
})

/** Edit only confirmed settings in a Git checkout, validating the full result without model calls. */
async function runConfig(context: TuiContext): Promise<void> {
  const root = await requireRepositoryRoot(context, "Makina config refused")
  if (!root) {
    return
  }
  const loaded = await loadSettings(context, root)
  if (!loaded) {
    return
  }
  const values = await promptSettings(context, loaded.config)
  if (!values) {
    showCancelledToast(context)
    return
  }
  if (Object.keys(values).length === 0) {
    showUnchangedToast(context)
    return
  }
  const persisted = await persistSettings(context, root, values)
  if (persisted === undefined) {
    return
  }
  if (persisted === UNCHANGED) {
    showUnchangedToast(context)
    return
  }
  showWrittenToast(context, persisted.before, persisted.after)
}

function showUnchangedToast(context: TuiContext): void {
  context.ui.toast.show({
    message: "Nothing to change — settings untouched",
    variant: "info",
  })
}

/** Parse the current settings for prompt defaults, refusing an invalid file before any dialog opens. */
async function loadSettings(
  context: TuiContext,
  root: string,
): Promise<{ config: FactoryConfig } | undefined> {
  const text = await readFactoryConfigText(root)
  try {
    return { config: parseFactoryConfig(text) }
  } catch (error) {
    await context.ui.dialog.alert({
      title: "factory.toml is invalid",
      message: `${errorMessage(error)}\n\nFix the file and run /${CONFIG_COMMAND_NAME} again.`,
    })
    return undefined
  }
}

async function promptSettings(
  context: TuiContext,
  config: FactoryConfig,
): Promise<ConfigValues | undefined> {
  const baseBranch = await context.ui.dialog.prompt({
    title: "Base branch",
    placeholder: config.baseBranch,
  })
  if (baseBranch === undefined) {
    return undefined
  }

  const land = await context.ui.dialog.select({
    title: "Land strategy",
    current: config.landStrategy,
    options: LAND_STRATEGIES.map((value) => ({
      title: value,
      value,
      description: LAND_STRATEGY_DESCRIPTIONS[value],
    })),
  })
  if (!isLandStrategy(land)) {
    return undefined
  }
  const concurrency = await promptConcurrency(context, config.concurrency)
  if (concurrency === undefined) {
    return undefined
  }
  return changedSettings(config, baseBranch, land, concurrency)
}

/**
 * Ask for a concurrency, re-prompting after each invalid entry. Resolves to the
 * parsed value, `null` to keep the current value (empty input), or `undefined`
 * when the user cancels or exhausts every attempt, so an entry the user tried
 * to change is never silently discarded while other settings are written.
 */
async function promptConcurrency(
  context: TuiContext,
  current: number,
  attemptsLeft = MAX_CONCURRENCY_PROMPTS,
): Promise<number | null | undefined> {
  const raw = await context.ui.dialog.prompt({
    title: "Concurrency",
    placeholder: String(current),
  })
  if (raw === undefined) {
    return undefined
  }
  const trimmed = raw.trim()
  if (trimmed === "") {
    return null
  }
  const parsed = Number(trimmed)
  if (isPositiveSafeInteger(parsed)) {
    return parsed
  }
  const remaining = attemptsLeft - 1
  let choice:
    | "Enter an integer >= 1, or leave empty to keep the current value."
    | "No valid concurrency after 3 attempts — nothing will be written."
  if (remaining > 0) {
    choice = "Enter an integer >= 1, or leave empty to keep the current value."
  } else {
    choice = `No valid concurrency after ${MAX_CONCURRENCY_PROMPTS} attempts — nothing will be written.`
  }
  await context.ui.dialog.alert({
    title: "Invalid concurrency",
    message: choice,
  })
  if (remaining > 0) {
    return promptConcurrency(context, current, remaining)
  }
  return undefined
}

/** Marker for a confirmed edit that the current file already satisfies. */
const UNCHANGED = Symbol("unchanged")

/**
 * Apply only the confirmed keys to the file as it is now, not the snapshot read
 * before the dialogs, so edits made meanwhile (role models, the makina_config
 * tool, manual changes) survive; the full fresh result is still validated.
 */
async function persistSettings(
  context: TuiContext,
  root: string,
  values: ConfigValues,
): Promise<{ before: FactoryConfig; after: FactoryConfig } | typeof UNCHANGED | undefined> {
  try {
    const text = await readFactoryConfigText(root)
    const before = parseFactoryConfig(text)
    const edited = editedConfig(text, values)
    if (edited.text === text) {
      return UNCHANGED
    }
    await writeFactoryConfigText(root, edited.text)
    return { before, after: edited.config }
  } catch (error) {
    await context.ui.dialog.alert({
      title: "Refused",
      message: errorMessage(error),
    })
    return undefined
  }
}

/**
 * Report every setting from the validated configs read before and produced by
 * the write, so the toast never echoes an unvalidated request value; a setting
 * the write left unchanged shows only its current value.
 */
function showWrittenToast(context: TuiContext, before: FactoryConfig, after: FactoryConfig): void {
  const summary = [
    `${BASE_BRANCH_CONFIG_KEY}: ${editedSummary(before.baseBranch, after.baseBranch)}`,
    `${LAND_STRATEGY_CONFIG_KEY}: ${editedSummary(before.landStrategy, after.landStrategy)}`,
    `${CONCURRENCY_CONFIG_KEY}: ${editedSummary(String(before.concurrency), String(after.concurrency))}`,
  ].join(" · ")
  context.ui.toast.show({
    title: "Factory settings written",
    message: summary,
    variant: "success",
    duration: READABLE_TOAST_DURATION_MS,
  })
}

function editedSummary(current: string, next: string): string {
  if (next === current) {
    return current
  }
  return `${current} → ${next}`
}

/** Install the TUI integrations and return cleanup for the registered render slots. */
export function setupTui(context: TuiContext): () => void {
  registerRoleModelPickers(context)
  registerStopCommand(context)
  const unregisterDashboard = registerMakinaDashboard(context)
  const unregisterProgress = registerFactoryProgress(context)
  const unregisterSidebar = registerRunSidebar(context)
  const unregisterNotices = registerHostNotices(context)
  registerMakinaCommands(context, [
    {
      id: "makina.init",
      title: "Set up makina in this repository",
      slash: INIT_COMMAND_TEXT.name,
      arguments: true,
      failureTitle: "Makina init failed",
      run: runInit,
    },
    {
      id: "makina.approve",
      title: "Approve a reviewed planning branch",
      slash: APPROVE_COMMAND_NAME,
      arguments: true,
      failureTitle: "Makina approve failed",
      run: runApprove,
    },
    {
      id: "makina.config",
      title: "Makina factory settings",
      slash: CONFIG_COMMAND_NAME,
      failureTitle: "Makina config failed",
      run: runConfig,
    },
  ])
  return () => {
    unregisterDashboard()
    unregisterProgress()
    unregisterSidebar()
    unregisterNotices()
  }
}
