import { cp, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  abortBackgroundRun,
  backgroundRunKey,
  backgroundRunOutcome,
  readAutoResumeMarker,
} from "@makina/core/backgroundRun.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { createPlanningBranch } from "@makina/core/planningBranch.ts"
import { savePlanningRecord } from "@makina/core/planningRecords.ts"
import { autoResumePassesSettled } from "@makina/core/supervisedRuns.ts"
import { pollUntil, STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import { type CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  AUTO_RESUME_POLL_MS,
  AUTO_RESUME_POLLS,
  command,
  executeFactory,
  PLAN_NUMBER_LENGTH,
  PLANNING_REGISTRY_KEY,
  READY_ARCHITECTURE,
  READY_PREFLIGHT,
  root,
} from "./pluginImplementationHarness.ts"

/** Displayed text that opens a run's host-reload interruption notice. */
export const RELOAD_INTERRUPTION = "was interrupted by a host plugin reload"

/** Framed final factory reports delivered to the invoking conversation. */
export const factoryReports = (api: CommandSessions) =>
  api.reports.filter((text) => text.includes("Makina factory report for"))

/** Host-reload interruption notices delivered to the invoking conversation. */
export const reloadInterruptions = (api: CommandSessions) =>
  api.notices.filter(
    (notice) =>
      notice.sessionID === "parent" && String(notice.description).includes(RELOAD_INTERRUPTION),
  )

/** Abort the fixture plan's run exactly as its owning plugin instance's unload would. */
export function unloadFixtureRun(): void {
  abortBackgroundRun(backgroundRunKey(root, RESULT_SLUG))
}

/** Wait for startup adoption to finish before checking for a new run of the fixture plan. */
export async function resumedOutcome(
  previous: Promise<string> | undefined,
): Promise<string | undefined> {
  await within(autoResumePassesSettled(root), "startup auto-resume", STEP_WAIT_MS)
  const candidate = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  if (candidate !== previous) {
    return candidate
  }
  return undefined
}

/** Poll asynchronous plugin setup work until the condition holds or the bounded budget ends. */
export function eventually(condition: () => boolean): Promise<boolean> {
  return pollUntil(condition, { attempts: AUTO_RESUME_POLLS, intervalMs: AUTO_RESUME_POLL_MS })
}

/** Leave one saved run interrupted by a plugin unload with its auto-resume marker. */
export async function interruptedRun(api: CommandSessions): Promise<void> {
  const { tool } = await command(api)
  api.onDevelop = unloadFixtureRun
  const report = await executeFactory(tool)
  api.onDevelop = undefined
  if (!report.includes("reason: interrupted: plugin unloaded")) {
    throw new Error(`expected a plugin-unload interruption, got: ${report}`)
  }
  if (!readAutoResumeMarker(root, RESULT_SLUG)) {
    throw new Error("auto-resume marker missing")
  }
}

export const resumeNotice = (api: CommandSessions) =>
  api.reports.find((text) => text.includes("did not auto-resume"))

/** Observable admission side effects: role sessions, lock, checkpoint, tracked run and HEAD. */
export async function admissionTrace(api: CommandSessions): Promise<Record<string, unknown>> {
  const runDirectory = join(root, ".makina/factory", RESULT_SLUG)
  return {
    children: api.children.length,
    lock: await Bun.file(join(runDirectory, "run.lock")).exists(),
    checkpoint: await Bun.file(join(runDirectory, "state.json")).exists(),
    tracked: backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG)) !== undefined,
    head: await gitOk(root, ["rev-parse", "HEAD"]),
  }
}

/** The trace of a repository where no run was admitted. */
export const notAdmitted = (head: string) => ({
  children: 0,
  lock: false,
  checkpoint: false,
  tracked: false,
  head,
})

/** Run one registered command by name as the parent conversation. */
export async function runCommand(
  commands: ReadonlyMap<string, { execute: (input: never) => Promise<void> }>,
  name: string,
  prompt: Record<string, unknown>,
): Promise<void> {
  const definition = commands.get(name)
  if (!definition) {
    throw new Error(`${name} is not registered`)
  }
  await definition.execute({ [SESSION_ID_FIELD]: "parent", prompt, delivery: "steer" } as never)
}

/** Slug of the planning batch a background approval test reviews and approves. */
export const APPROVAL_SLUG = "result-copy"

/**
 * Author one reviewed planning branch holding a copy of the fixture plan for each of `slugs`, as the
 * planning workflow leaves it once independent review marks its commit ready.
 */
export async function reviewedPlanningBranch(
  slugs: readonly string[] = [APPROVAL_SLUG],
): Promise<void> {
  const record = await createPlanningBranch(
    root,
    APPROVAL_SLUG,
    "main",
    slugs.map((slug) => ({ slug, objective: "Copy the result module", dependsOn: [] })),
  )
  await Promise.all(
    record.plans.map(async (brief) => {
      const source = join(root, "docs/plans/0001-result")
      const target = join(record.directory, "docs/plans", brief.slug)
      await cp(source, target, { recursive: true })
      const plan = join(target, "PLAN.md")
      await writeFile(
        plan,
        (await readFile(plan, "utf8")).replace(
          "status: todo\n",
          `status: todo\n${READY_PREFLIGHT}`,
        ),
      )
      await writeFile(join(target, "ARCHITECTURE.md"), READY_ARCHITECTURE)
      const task = join(target, "tasks/0101-result.md")
      await writeFile(
        task,
        (await readFile(task, "utf8")).replace(
          'workstream: "0001"',
          `workstream: "${brief.slug.slice(0, PLAN_NUMBER_LENGTH)}"`,
        ),
      )
    }),
  )
  await gitOk(record.directory, ["add", "docs/plans"])
  await gitOk(record.directory, ["commit", "-qm", "docs(plans): author result copy"])
  await savePlanningRecord({ ...record, readyOid: await revParse(record.directory, "HEAD") })
}

/** Whether a plugin instance holds the planning owner registration for `sessionId`. */
export function planningOwnerRegistered(sessionId: string): boolean {
  const registry = (globalThis as Record<symbol, { owners: Map<string, unknown> } | undefined>)[
    PLANNING_REGISTRY_KEY
  ]
  return registry?.owners.has(sessionId) ?? false
}
