/**
 * Loads what `nowView` is built from, from the checkout at `root`. Every read is guarded on its own:
 * what cannot be read becomes a line of `failures` and the view shows what it could.
 */
import { stat } from "node:fs/promises"
import { join } from "node:path"
import { loadFactoryConfig } from "./config.ts"
import { loadDashboardPlans } from "./dashboard.ts"
import { executionMayBeLive } from "./dashboardRun.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { type DashboardWork, loadDashboardWork } from "./dashboardWork.ts"
import { errorMessage } from "./errorMessage.ts"
import { unlessMissing } from "./fsPath.ts"
import { intakeDirectory, intakeFileName, listIntakeRecords } from "./intakeRecord.ts"
import { nowView } from "./nowView.ts"
import type { NowIntake, NowRunInput, NowSettings, NowViewInputs } from "./nowViewInputs.ts"
import type { NowView } from "./nowViewTypes.ts"
import { readFactoryActivity } from "./progress.ts"
import { mapBounded } from "./sequential.ts"
import { sourceSelection } from "./sourceSelection.ts"
import { readStageRecord } from "./stageRecord.ts"
import type { FactoryConfig } from "./types.ts"
import { watchView } from "./watchView.ts"
import { readWorkCards, type StoredWorkCard } from "./workCards.ts"

/** The runs whose records are read together. */
const RUN_READ_LIMIT = 4

/**
 * What a host may hand the loader in place of a read it already made: the plans its poll loaded
 * (`loadDashboardPlans`), the tracker's work (`loadDashboardWork`, whose look is shared for thirty
 * seconds anyway) and the clock. Whatever is absent is read here.
 */
interface NowViewSources {
  readonly plans?: readonly DashboardPlan[]
  readonly work?: DashboardWork | undefined
  readonly now?: number
}

/** The value of `read`, or `fallback` and a failure line saying `what` could not be read. */
async function guarded<Value>(
  failures: string[],
  what: string,
  fallback: Value,
  read: () => Promise<Value>,
): Promise<Value> {
  try {
    return await read()
  } catch (error) {
    failures.push(`${what} cannot be read: ${errorMessage(error)}`)
    return fallback
  }
}

/** The settings the view reads, or none when the settings cannot be loaded. */
function settingsOf(config: FactoryConfig | undefined): NowSettings {
  if (config === undefined) {
    return { delivers: false, selection: "" }
  }
  return {
    delivers: config.delivery !== undefined,
    selection: sourceSelection(config),
    ...(config.source !== undefined && { source: config.source.kind }),
  }
}

/** Whether a plan's run left records the view draws: a live run, or a settled one with cards to show. */
function hasRunRecords(plan: DashboardPlan): boolean {
  return (
    executionMayBeLive(plan.execution) ||
    plan.execution === "failed" ||
    plan.execution === "stopped" ||
    plan.execution === "interrupted" ||
    plan.execution === "in review"
  )
}

/** One run's activity snapshot and stage record, each read on its own so one that fails costs the other nothing. */
async function runInput(root: string, slug: string): Promise<NowRunInput> {
  const causes: string[] = []
  const [activity, record] = await Promise.all([
    guarded(causes, "the activity", undefined, () => readFactoryActivity(root, slug)),
    guarded(causes, "the stage record", undefined, () => readStageRecord(root, slug)),
  ])
  return {
    slug,
    ...(activity !== undefined && { activity }),
    ...(record !== undefined && { record }),
    ...(causes.length > 0 && { error: causes.join("; ") }),
  }
}

/** The tracker's own records of the items it took, when the settings name a tracker. */
async function intakeOf(
  root: string,
  config: FactoryConfig | undefined,
  failures: string[],
): Promise<NowIntake[]> {
  const kind = config?.source?.kind
  if (kind === undefined) {
    return []
  }
  return await guarded(failures, "the tracker's records", [], async () => {
    const directory = await intakeDirectory(root, kind)
    const records = await listIntakeRecords(root, kind)
    return await mapBounded(records, RUN_READ_LIMIT, async (record): Promise<NowIntake> => {
      const saved = await unlessMissing(stat(join(directory, intakeFileName(record.key))))
      if (saved === undefined) {
        return record
      }
      return { ...record, savedAt: saved.mtimeMs }
    })
  })
}

/** The work cards of readings and plannings, and a line for each file that could not be shown. */
async function cardsOf(root: string, failures: string[]): Promise<StoredWorkCard[]> {
  const read = await guarded(failures, "the work cards", { cards: [], issues: [] }, () =>
    readWorkCards(root),
  )
  for (const issue of read.issues) {
    failures.push(`a work card cannot be shown: ${issue.cause}`)
  }
  return read.cards
}

/** The tracker's work: handed over, else looked at; undefined when the settings name no tracker. */
async function workOf(
  root: string,
  sources: NowViewSources,
  now: number,
  failures: string[],
): Promise<DashboardWork | undefined> {
  if ("work" in sources) {
    return sources.work
  }
  return await guarded(failures, "the tracker's work", undefined, () =>
    loadDashboardWork(root, { now }),
  )
}

/** Everything `nowView` is built from, read from `root`. */
async function loadNowViewInputs(
  root: string,
  sources: NowViewSources = {},
): Promise<NowViewInputs> {
  const now = sources.now ?? Date.now()
  const failures: string[] = []
  const config = await guarded<FactoryConfig | undefined>(failures, "the settings", undefined, () =>
    loadFactoryConfig(root),
  )
  const plans =
    sources.plans ?? (await guarded(failures, "the plans", [], () => loadDashboardPlans(root)))
  const [runs, intake, workCards, watch, work] = await Promise.all([
    mapBounded(plans.filter(hasRunRecords), RUN_READ_LIMIT, (plan) => runInput(root, plan.slug)),
    intakeOf(root, config, failures),
    cardsOf(root, failures),
    watchView(root),
    workOf(root, sources, now, failures),
  ])
  return {
    plans,
    runs,
    intake,
    workCards,
    watch,
    ...(work !== undefined && { work }),
    settings: settingsOf(config),
    failures,
  }
}

/** The Now view of the checkout at `root`. */
async function loadNowView(root: string, sources: NowViewSources = {}): Promise<NowView> {
  const now = sources.now ?? Date.now()
  return nowView(await loadNowViewInputs(root, { ...sources, now }), now)
}

export type { NowViewSources }
export { loadNowView, loadNowViewInputs }
