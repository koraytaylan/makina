/**
 * The TUI side of the makina plugin: /makina-config becomes a short guided
 * editor — base branch, land strategy, concurrency prompts — applied through
 * the same fail-closed config validation the factory uses. Zero model spend.
 */
import { Plugin } from "@opencode/plugin/tui"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "./config.ts"
import { editedConfig } from "./configEdit.ts"
import { isGitRepo } from "./git.ts"
import { applyPlanRepairs, scanPlanRepairs, type RepairReport } from "./repair.ts"
import { registerPlanReview } from "./tuiPlan.tsx"
import { registerMakinaDashboard } from "./tuiDashboard.tsx"
import { registerFactoryProgress } from "./tuiProgress.ts"

export default Plugin.define({
  id: "makina.cli",
  setup(context) {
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
            void runConfig(context).catch((error) => {
              void context.ui.toast.show({ title: "Makina config failed", message: String((error as Error)?.message ?? error), variant: "error" })
            })
          },
        },
        {
          id: "makina.repair",
          title: "Makina plan status repair",
          group: "Makina",
          palette: true,
          slash: { name: "makina-repair" },
          run: () => {
            void runRepair(context).catch((error) => {
              void context.ui.toast.show({ title: "Makina repair failed", message: String((error as Error)?.message ?? error), variant: "error" })
            })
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

async function runConfig(context: TuiContext): Promise<void> {
  const location = context.location ?? context.data.location.default()
  const root = location.directory
  const cancel = () => {
    void context.ui.toast.show({ message: "Cancelled — nothing written", variant: "info" })
  }

  // Refuse before anything opens when this is not a git repository.
  if (!(await isGitRepo(root))) {
    void context.ui.toast.show({
      title: "Makina config refused",
      message: `${root} is not a git repository — the factory works inside git repositories only`,
      variant: "error",
      duration: 6000,
    })
    return
  }

  const configPath = join(root, ".makina", "factory.toml")
  const text = await readFile(configPath, "utf8").catch(() => "")
  let config
  try {
    config = parseFactoryConfig(text)
  } catch (error) {
    await context.ui.dialog.alert({
      title: "factory.toml is invalid",
      message: `${(error as Error).message}\n\nFix the file and run /makina-config again.`,
    })
    return
  }

  const baseBranch = await context.ui.dialog.prompt({ title: "Base branch", placeholder: config.baseBranch })
  if (baseBranch === undefined) return cancel()

  const land = await context.ui.dialog.select({
    title: "Land strategy",
    current: config.landStrategy,
    options: [
      { title: "squash", value: "squash", description: "One commit on the base branch" },
      { title: "merge", value: "merge", description: "Keep the plan branch's commits with a merge commit" },
    ],
  })
  if (land === undefined) return cancel()

  let concurrency: number | undefined
  for (let attempt = 0; attempt < 3; attempt++) {
    const raw = await context.ui.dialog.prompt({ title: "Concurrency", placeholder: String(config.concurrency) })
    if (raw === undefined) return cancel()
    if (raw.trim() === "") break
    const parsed = Number.parseInt(raw.trim(), 10)
    if (Number.isInteger(parsed) && parsed >= 1) {
      concurrency = parsed
      break
    }
    await context.ui.dialog.alert({ title: "Invalid concurrency", message: "Enter an integer >= 1, or leave empty to keep the current value." })
  }

  const values: Record<string, unknown> = {}
  if (baseBranch.trim() !== "" && baseBranch.trim() !== config.baseBranch) values.base_branch = baseBranch.trim()
  if (land !== config.landStrategy) values.land_strategy = land
  if (concurrency !== undefined && concurrency !== config.concurrency) values.concurrency = concurrency
  if (Object.keys(values).length === 0) {
    void context.ui.toast.show({ message: "Nothing to change — settings untouched", variant: "info" })
    return
  }

  try {
    const edited = editedConfig(text, values as never)
    await mkdir(join(root, ".makina"), { recursive: true })
    await writeFile(configPath, edited.text.endsWith("\n") ? edited.text : edited.text + "\n")
  } catch (error) {
    await context.ui.dialog.alert({ title: "Refused", message: (error as Error).message })
    return
  }

  const summary = [
    `base: ${editedSummary(config.baseBranch, values.base_branch as string | undefined)}`,
    `land: ${editedSummary(config.landStrategy, values.land_strategy as string | undefined)}`,
    `concurrency: ${editedSummary(String(config.concurrency), values.concurrency === undefined ? undefined : String(values.concurrency))}`,
  ].join(" · ")
  void context.ui.toast.show({ title: "Factory settings written", message: summary, variant: "success", duration: 6000 })
}

function editedSummary(current: string, next: string | undefined): string {
  return next === undefined || next === current ? current : `${current} → ${next}`
}

/** Format a repair report for a dialog: what was fixed, what needs a human. */
function repairMessage(report: RepairReport): string {
  const lines: string[] = []
  if (report.repaired.length > 0) {
    lines.push("Repaired:")
    for (const repair of report.repaired) lines.push(`- ${repair.slug}: ${repair.changes.join("; ")}`)
  } else {
    lines.push("No repairs were needed — every plan's status records match its tasks.")
  }
  if (report.healthy.length > 0) lines.push("", `Already up to date: ${report.healthy.join(", ")}`)
  if (report.flagged.length > 0) {
    lines.push("", "Left for a human:")
    for (const finding of report.flagged) lines.push(`- ${finding}`)
  }
  if (report.commit) lines.push("", `Committed as ${report.commit.slice(0, 10)}${report.branch ? ` on ${report.branch}` : ""}.`)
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
    void context.ui.toast.show({
      title: "Makina repair refused",
      message: `${root} is not a git repository — the plan records live inside git; run /makina-repair inside a repository`,
      variant: "error",
      duration: 6000,
    })
    return
  }

  const scan = await scanPlanRepairs(root)
  if (scan.repaired.length === 0) {
    await context.ui.dialog.alert({ title: "Makina repair", message: repairMessage(scan) })
    return
  }

  const mode = await context.ui.dialog.select({
    title: `Repair ${scan.repaired.length} plan(s)? Where should the fixes be committed?`,
    options: [
      { title: "Commit directly", value: "direct", description: "Commit the status fixes on the current branch" },
      { title: "New branch", value: "branch", description: "Commit the status fixes on a fresh repair/<date> branch" },
    ],
  })
  if (mode !== "direct" && mode !== "branch") return

  const report = await applyPlanRepairs(root, scan, (message) => console.log("[makina]", message), mode)
  await context.ui.dialog.alert({ title: "Makina repair", message: repairMessage(report) })
}
