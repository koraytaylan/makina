/**
 * The TUI side of the makina plugin: /makina-config becomes a short guided
 * editor — base branch, land strategy, concurrency prompts — applied through
 * the same fail-closed config validation the factory uses. Zero model spend.
 */

import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin/tui"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { parseFactoryConfig, readFactoryConfigText } from "./config.ts"
import { editedConfig } from "./configEdit.ts"
import { errorMessage } from "./errorMessage.ts"
import { isGitRepo, repositoryRoot } from "./git.ts"
import { ignoreRejection, noop } from "./noop.ts"
import { applyPlanRepairs, type RepairReport, scanPlanRepairs } from "./repair.ts"
import { registerMakinaDashboard } from "./tuiDashboard.tsx"
import { registerArchitectModelPicker } from "./tuiModel.ts"
import type { FactoryConfig } from "./types.ts"

const MAX_CONCURRENCY_PROMPTS = 3

import { registerPlanReview } from "./tuiPlan.tsx"
import { registerFactoryProgress } from "./tuiProgress.ts"

/** TUI entrypoint for guided settings, status repair, draft review, and factory dashboards. */
export default Plugin.define({
  id: "makina.cli",
  /** Install UI integrations and return cleanup for the registered review route and render slots. */
  setup(context) {
    registerArchitectModelPicker(context)
    const unregisterReview = registerPlanReview(context)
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
        {
          id: "makina.repair",
          title: "Makina plan status repair",
          group: "Makina",
          palette: true,
          slash: { name: "makina-repair" },
          run: () => {
            ignoreRejection(
              runRepair(context).catch((error) => {
                ignoreRejection(
                  context.ui.toast.show({
                    title: "Makina repair failed",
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
      unregisterReview()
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
  const edited = await persistSettings(context, root, loaded.text, values)
  if (!edited) {
    return
  }
  showWrittenToast(context, loaded.config, edited, values)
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

async function loadSettings(
  context: TuiContext,
  root: string,
): Promise<{ text: string; config: FactoryConfig } | undefined> {
  const text = await readFactoryConfigText(root)
  try {
    return { text, config: parseFactoryConfig(text) }
  } catch (error) {
    await context.ui.dialog.alert({
      title: "factory.toml is invalid",
      message: `${(error as Error).message}\n\nFix the file and run /makina-config again.`,
    })
    return undefined
  }
}

async function promptSettings(
  context: TuiContext,
  config: FactoryConfig,
): Promise<Record<string, unknown> | undefined> {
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
  if (land === undefined) {
    return undefined
  }
  const concurrency = await promptConcurrency(context, config.concurrency)
  if (concurrency === undefined) {
    return undefined
  }
  return changedSettings(config, baseBranch, land, concurrency)
}

async function promptConcurrency(
  context: TuiContext,
  current: number,
): Promise<number | null | undefined> {
  let concurrency: number | undefined
  // biome-ignore lint/performance/noAwaitInLoops: Each prompt consumes the prior answer before retrying.
  for (let attempt = 0; attempt < MAX_CONCURRENCY_PROMPTS; attempt++) {
    // biome-ignore lint/performance/noAwaitInLoops: The next prompt depends on whether this answer was valid.
    const raw = await context.ui.dialog.prompt({
      title: "Concurrency",
      placeholder: String(current),
    })
    if (raw === undefined) {
      return undefined
    }
    if (raw.trim() === "") {
      break
    }
    const parsed = Number(raw.trim())
    if (Number.isSafeInteger(parsed) && parsed >= 1) {
      concurrency = parsed
      break
    }
    await context.ui.dialog.alert({
      title: "Invalid concurrency",
      message: "Enter an integer >= 1, or leave empty to keep the current value.",
    })
  }
  return concurrency ?? null
}

function changedSettings(
  config: FactoryConfig,
  baseBranch: string,
  land: string,
  concurrency: number | null,
): Record<string, unknown> {
  const values: Record<string, unknown> = {}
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

async function persistSettings(
  context: TuiContext,
  root: string,
  text: string,
  values: Record<string, unknown>,
): Promise<FactoryConfig | undefined> {
  try {
    const edited = editedConfig(text, values as never)
    await mkdir(join(root, ".makina"), { recursive: true })
    const output = edited.text.endsWith("\n") ? edited.text : `${edited.text}\n`
    await writeFile(join(root, ".makina", "factory.toml"), output)
    return edited.config
  } catch (error) {
    await context.ui.dialog.alert({
      title: "Refused",
      message: (error as Error).message,
    })
    return undefined
  }
}

function showWrittenToast(
  context: TuiContext,
  before: FactoryConfig,
  after: FactoryConfig,
  values: Record<string, unknown>,
): void {
  const summary = [
    `base: ${editedSummary(before.baseBranch, values.base_branch as string | undefined)}`,
    `land: ${editedSummary(before.landStrategy, values.land_strategy as string | undefined)}`,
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

/** Format a repair report for a dialog: what was fixed, what needs a human. */
function repairMessage(report: RepairReport): string {
  const lines: string[] = []
  if (report.repaired.length > 0) {
    lines.push("Repaired:")
    for (const repair of report.repaired) {
      lines.push(`- ${repair.slug}: ${repair.changes.join("; ")}`)
    }
  } else {
    lines.push("No repairs were needed — every plan's status records match its tasks.")
  }
  if (report.healthy.length > 0) {
    lines.push("", `Already up to date: ${report.healthy.join(", ")}`)
  }
  if (report.flagged.length > 0) {
    lines.push("", "Left for a human:")
    for (const finding of report.flagged) {
      lines.push(`- ${finding}`)
    }
  }
  if (report.commit) {
    lines.push(
      "",
      `Committed as ${report.commit.slice(0, 10)}${report.branch ? ` on ${report.branch}` : ""}.`,
    )
  }
  return lines.join("\n")
}

/**
 * /makina-repair: audit every published plan's status records against its
 * task packets, then either report that everything is current or ask where
 * the fixes should be committed — directly on the current branch, or on a
 * fresh repair/<date> branch.
 */
async function runRepair(context: TuiContext): Promise<void> {
  const location = context.location ?? context.data.location.default()
  const root = location.directory

  if (!(await isGitRepo(root))) {
    ignoreRejection(
      context.ui.toast.show({
        title: "Makina repair refused",
        message: `${root} is not a git repository — the plan records live inside git; run /makina-repair inside a repository`,
        variant: "error",
        duration: 6000,
      }),
    )
    return
  }

  const repository = await repositoryRoot(root)
  const scan = await scanPlanRepairs(repository)
  if (scan.repaired.length === 0) {
    await context.ui.dialog.alert({
      title: "Makina repair",
      message: repairMessage(scan),
    })
    return
  }

  const mode = await context.ui.dialog.select({
    title: `Repair ${scan.repaired.length} plan(s)? Where should the fixes be committed?`,
    options: [
      {
        title: "Commit directly",
        value: "direct",
        description: "Commit the status fixes on the current branch",
      },
      {
        title: "New branch",
        value: "branch",
        description: "Commit the status fixes on a fresh repair/<date> branch",
      },
    ],
  })
  if (mode !== "direct" && mode !== "branch") {
    return
  }

  const report = await applyPlanRepairs(repository, scan, noop, mode)
  await context.ui.dialog.alert({
    title: "Makina repair",
    message: repairMessage(report),
  })
}
