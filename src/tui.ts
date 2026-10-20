/**
 * The TUI side of the makina plugin. It registers the plan/factory dashboard,
 * the per-role model pickers and model reset, the interactive stop command,
 * the composer's factory progress footer, and /makina-config: a short guided
 * editor (base branch, land strategy, concurrency) applied through the same
 * fail-closed config validation the factory uses. None of these spend model
 * calls.
 */

import { Plugin } from "@opencode/plugin/tui"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { parseFactoryConfig, readFactoryConfigText } from "./config.ts"
import { type ConfigValues, editedConfig } from "./configEdit.ts"
import { errorMessage } from "./errorMessage.ts"
import { isGitRepo, repositoryRoot } from "./git.ts"
import { ignoreRejection } from "./noop.ts"
import { registerMakinaDashboard } from "./tuiDashboard.tsx"
import { registerRoleModelPickers, writeFactoryConfigText } from "./tuiModel.ts"
import { registerFactoryProgress } from "./tuiProgress.ts"
import { registerStopCommand } from "./tuiStop.ts"
import type { FactoryConfig } from "./types.ts"

const MAX_CONCURRENCY_PROMPTS = 3

/** TUI entrypoint for guided settings and the plan/factory dashboard. */
export default Plugin.define({
  id: "makina.cli",
  /** Install UI integrations and return cleanup for the registered render slots. */
  setup(context) {
    registerRoleModelPickers(context)
    registerStopCommand(context)
    const unregisterDashboard = registerMakinaDashboard(context)
    const unregisterProgress = registerFactoryProgress(context)
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "makina.config",
          title: "Makina factory settings",
          group: "Makina",
          palette: true,
          slash: { name: "makina-config" },
          run: () => {
            ignoreRejection(
              runConfig(context).catch((error) => {
                ignoreRejection(
                  context.ui.toast.show({
                    title: "Makina config failed",
                    message: errorMessage(error),
                    variant: "error",
                  }),
                )
              }),
            )
          },
        },
      ],
    }))
    return () => {
      unregisterDashboard()
      unregisterProgress()
    }
  },
})

/** Edit only confirmed settings in a Git checkout, validating the full result without model calls. */
async function runConfig(context: TuiContext): Promise<void> {
  const directory = (context.location ?? context.data.location.default()).directory
  if (!(await isGitRepo(directory))) {
    showRefusedToast(context, directory)
    return
  }
  const root = await repositoryRoot(directory)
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
  showWrittenToast(context, persisted.before, persisted.after, values)
}

function showRefusedToast(context: TuiContext, root: string): void {
  ignoreRejection(
    context.ui.toast.show({
      title: "Makina config refused",
      message: `${root} is not a git repository — the factory works inside git repositories only`,
      variant: "error",
      duration: 6000,
    }),
  )
}

function showCancelledToast(context: TuiContext): void {
  ignoreRejection(
    context.ui.toast.show({ message: "Cancelled — nothing written", variant: "info" }),
  )
}

function showUnchangedToast(context: TuiContext): void {
  ignoreRejection(
    context.ui.toast.show({
      message: "Nothing to change — settings untouched",
      variant: "info",
    }),
  )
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
      message: `${errorMessage(error)}\n\nFix the file and run /makina-config again.`,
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
    options: [
      {
        title: "squash",
        value: "squash",
        description: "One commit on the base branch",
      },
      {
        title: "merge",
        value: "merge",
        description: "Keep the plan branch's commits with a merge commit",
      },
    ],
  })
  if (land !== "squash" && land !== "merge") {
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
  if (Number.isSafeInteger(parsed) && parsed >= 1) {
    return parsed
  }
  const remaining = attemptsLeft - 1
  await context.ui.dialog.alert({
    title: "Invalid concurrency",
    message:
      remaining > 0
        ? "Enter an integer >= 1, or leave empty to keep the current value."
        : `No valid concurrency after ${MAX_CONCURRENCY_PROMPTS} attempts — nothing will be written.`,
  })
  return remaining > 0 ? promptConcurrency(context, current, remaining) : undefined
}

function changedSettings(
  config: FactoryConfig,
  baseBranch: string,
  land: "squash" | "merge",
  concurrency: number | null,
): ConfigValues {
  const values: ConfigValues = {}
  if (baseBranch.trim() !== "" && baseBranch.trim() !== config.baseBranch) {
    values.base_branch = baseBranch.trim()
  }
  if (land !== config.landStrategy) {
    values.land_strategy = land
  }
  if (concurrency !== null && concurrency !== config.concurrency) {
    values.concurrency = concurrency
  }
  return values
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

function showWrittenToast(
  context: TuiContext,
  before: FactoryConfig,
  after: FactoryConfig,
  values: ConfigValues,
): void {
  const summary = [
    `base: ${editedSummary(before.baseBranch, values.base_branch)}`,
    `land: ${editedSummary(before.landStrategy, values.land_strategy)}`,
    `concurrency: ${editedSummary(String(before.concurrency), values.concurrency === undefined ? undefined : String(after.concurrency))}`,
  ].join(" · ")
  ignoreRejection(
    context.ui.toast.show({
      title: "Factory settings written",
      message: summary,
      variant: "success",
      duration: 6000,
    }),
  )
}

function editedSummary(current: string, next: string | undefined): string {
  return next === undefined || next === current ? current : `${current} → ${next}`
}
