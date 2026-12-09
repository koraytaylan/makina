/**
 * The record of a reading: the item's plan written on a planning branch by the host, validated by the
 * validators every plan passes, and marked ready, or no branch at all.
 */
import { mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { writeFileAtomic } from "./fsPath.ts"
import { revParse } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"
import { workedTasks } from "./itemQuotation.ts"
import type { ItemReading, ItemReadingOutcome, ItemReadingRequest } from "./itemReadingTypes.ts"
import { ITEM_OBJECTIVE, itemRecordFiles, itemSlug, resolvedDependencies } from "./itemRecord.ts"
import { createPlanningBranch, discardPlanningBranch } from "./planningBranch.ts"
import { commitPlanningFiles } from "./planningFiles.ts"
import { savePlanningRecord } from "./planningRecords.ts"
import type { PlanningState } from "./planningState.ts"
import type { PlanningRun } from "./planningTypes.ts"
import { validatePlanningRecord } from "./planningValidation.ts"
import { planRecordDir } from "./planPaths.ts"

/** What a reading's record is written with. */
interface RecordingContext {
  readonly state: PlanningState
  readonly request: ItemReadingRequest
  readonly run: PlanningRun
}

/**
 * Write the item's plan on a planning branch, validate it and mark it ready, or leave nothing.
 * The record holds the worked tasks only. The dependencies the readings name are completed with
 * the host's own before the record is written, so the outcome's reading is the one the record holds.
 */
async function recordReading(
  context: RecordingContext,
  read: ItemReading,
): Promise<ItemReadingOutcome> {
  const { state, request, run } = context
  const { item, onPhase } = request
  const dependencies = resolvedDependencies(workedTasks(item, read.left), read)
  const reading: ItemReading = {
    ...read,
    tasks: read.tasks.map((task, index) => ({
      ...task,
      dependsOn: dependencies[index] ?? [],
    })),
  }
  const files = itemRecordFiles({ item, reading })
  const slug = itemSlug(item.key)
  const { root } = run.record
  run.record = await createPlanningBranch(root, slug, run.config.baseBranch, [
    { slug, objective: ITEM_OBJECTIVE, dependsOn: [] },
  ])
  const { record } = run
  try {
    const [plan] = record.plans
    if (plan === undefined) {
      throw new Error("the planning branch holds no plan")
    }
    const directory = join(record.directory, planRecordDir(plan.slug))
    await Promise.all(
      files.map(async (file) => {
        const path = join(directory, file.path)
        await mkdir(dirname(path), { recursive: true })
        await writeFileAtomic(path, file.content)
      }),
    )
    await commitPlanningFiles(
      state,
      run,
      [planRecordDir(plan.slug)],
      `docs(plans): record ${plan.slug}`,
    )
    await validatePlanningRecord(record)
    if (!(await statusClean(record.directory))) {
      throw new Error("planning checkout contains uncommitted changes")
    }
    record.readyOid = await revParse(record.directory, "HEAD")
    await savePlanningRecord(record)
    onPhase({ phase: "ready", branch: record.branch })
    return { kind: "ready", branch: record.branch, plan: plan.slug, reading }
  } catch (error) {
    return await discardPlanningBranch(error, root, record, {
      made: { attached: true, saved: true },
      expectedOid: await branchHead(record.directory, record.baseOid),
    })
  }
}

/** The commit the planning checkout is at, or `fallback` when it cannot be read. */
async function branchHead(directory: string, fallback: string): Promise<string> {
  try {
    return await revParse(directory, "HEAD")
  } catch {
    return fallback
  }
}

export type { RecordingContext }
export { recordReading }
