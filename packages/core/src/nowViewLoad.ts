/**
 * Loads what `nowView` is built from, from the checkout at `root`. Every read is guarded on its own:
 * what cannot be read becomes a line of `failures` and the view shows what it could.
 */
import { liveApprovals } from "./approvalControl.ts"
import { LEGACY_APPROVAL_PREFIX } from "./approvalWording.ts"
import { PLANNING_BRANCH_PREFIX } from "./checkpoint.ts"
import { loadFactoryConfig } from "./config.ts"
import { type DashboardPlanPoll, loadDashboardPlansIn } from "./dashboard.ts"
import { executionMayBeLive } from "./dashboardRun.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { type DashboardWork, loadDashboardWork } from "./dashboardWork.ts"
import { errorMessage, refusalReason } from "./errorMessage.ts"
import { type DashboardIntakeRead, readDashboardIntake } from "./intakeRecord.ts"
import { pidIsLive } from "./lockGuard.ts"
import { liveAutoModes } from "./modeControl.ts"
import { nowView } from "./nowView.ts"
import type { NowIntake, NowRunInput, NowSettings, NowViewInputs } from "./nowViewInputs.ts"
import type { NowView } from "./nowViewTypes.ts"
import { readFactoryActivity } from "./progress.ts"
import { mapBounded } from "./sequential.ts"
import { type ResolvedTracker, resolveTracker } from "./services.ts"
import { sourceSelection } from "./sourceSelection.ts"
import { readStageRecord, type StageRecord } from "./stageRecord.ts"
import { repositoryIdentity } from "./stateHome.ts"
import type { FactoryConfig } from "./types.ts"
import { viewAttempts, watchView } from "./watchView.ts"
import { readWorkCards, type StoredWorkCard } from "./workCards.ts"
import { sourceSkipsCompletion } from "./workSource.ts"

/** What an approval's lock label joins the planning branches it approves with. */
const APPROVAL_LABEL_SEPARATOR = ", "

const RUN_READ_LIMIT = 4

/**
 * What a host may hand the loader in place of a read it already made: the plans its poll loaded
 * (`loadDashboardPlans`), the tracker's work (`loadDashboardWork`, whose look is shared for thirty
 * seconds anyway) and the clock. Whatever is absent is read here; `work` handed over as undefined
 * means the tracker is not asked at all, for a view that draws none of its open items, and
 * `workFreshMs` is how old a look at the tracker a reader that does draw them still takes, for a view
 * that stays on screen unattended. `stageRecord` is how a host that keeps
 * its cards in memory and writes no stage record (Claude Code's run board) supplies a plan's record in
 * place of the read from disk: it is asked for each plan the view draws a run of, a plan it answers
 * nothing for has no record, and one that throws is a failure line of that run.
 */
interface NowViewSources {
  readonly plans?: readonly DashboardPlan[]
  /** Checkpoint entries held by the caller across polls. */
  readonly planPoll?: DashboardPlanPoll
  readonly bandAt?: number
  /** Plans whose open task detail tabs still need packets after their runs land. */
  readonly taskDetails?: ReadonlySet<string>
  readonly work?: DashboardWork | undefined
  readonly workFreshMs?: number
  readonly backgroundTracker?: boolean
  readonly now?: number
  readonly stageRecord?: (
    slug: string,
  ) => StageRecord | undefined | Promise<StageRecord | undefined>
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
  const source = config?.source
  return {
    delivers: config?.delivery !== undefined,
    selection: "",
    ...(config !== undefined && { selection: sourceSelection(config) }),
    ...(config?.planFilter !== undefined && { planFilter: config.planFilter }),
    ...(source !== undefined && { source: source.kind, approves: source.approve }),
    ...(sourceSkipsCompletion(source) && { skipsTrackerCompletion: true }),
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
async function runInput(
  root: string,
  slug: string,
  stageRecord: NowViewSources["stageRecord"],
): Promise<NowRunInput> {
  const causes: string[] = []
  const [activity, record] = await Promise.all([
    guarded(causes, "the activity", undefined, () => readFactoryActivity(root, slug)),
    guarded(causes, "the stage record", undefined, async () => {
      if (stageRecord === undefined) {
        return await readStageRecord(root, slug)
      }
      return await stageRecord(slug)
    }),
  ])
  let writerLive: boolean | undefined
  if (record?.writer !== undefined) {
    try {
      writerLive = pidIsLive(record.writer.pid)
    } catch {
      writerLive = true
    }
  }
  return {
    slug,
    ...(activity !== undefined && { activity }),
    ...(record !== undefined && { record }),
    ...(writerLive !== undefined && { writerLive }),
    ...(causes.length > 0 && { error: causes.join("; ") }),
  }
}

/** The tracker's raw records when the settings name a tracker, shared with {@link workOf}. */
async function rawIntakeOf(
  root: string,
  tracker: Promise<ResolvedTracker> | undefined,
  repositoryOf: () => Promise<string>,
): Promise<(DashboardIntakeRead & { intake: readonly NowIntake[] }) | undefined> {
  if (tracker === undefined) {
    return undefined
  }
  try {
    const { target } = await tracker
    const read = await readDashboardIntake(root, target, await repositoryOf())
    return { ...read, intake: read.records.map((record) => ({ ...record, destination: target })) }
  } catch (error) {
    return { records: [], intake: [], error: refusalReason(errorMessage(error)) }
  }
}

/** The work cards of readings and plannings, and a line for each file that could not be shown. */
async function cardsOf(
  root: string,
  failures: string[],
  repositoryOf: () => Promise<string>,
): Promise<StoredWorkCard[]> {
  const read = await guarded(failures, "the work cards", { cards: [], issues: [] }, async () =>
    readWorkCards(root, await repositoryOf()),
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
  context: {
    readonly config: FactoryConfig | undefined
    readonly failures: string[]
    readonly repositoryOf: () => Promise<string>
    readonly tracker: Promise<ResolvedTracker> | undefined
    readonly rawIntake: Promise<DashboardIntakeRead | undefined>
  },
): Promise<DashboardWork | undefined> {
  if ("work" in sources) {
    return sources.work
  }
  const { config, failures, repositoryOf, tracker, rawIntake } = context
  if (config !== undefined && config.source === undefined) {
    return undefined
  }
  const { now, workFreshMs: freshMs } = sources
  return await guarded(failures, "the tracker's work", undefined, async () => {
    const [repository, intakeRead] = await Promise.all([
      repositoryOf().catch(() => undefined),
      rawIntake,
    ])
    return loadDashboardWork(root, {
      ...(now !== undefined && { now }),
      ...(sources.backgroundTracker && { background: true }),
      ...(freshMs !== undefined && { freshMs }),
      ...(config !== undefined && { config }),
      ...(repository !== undefined && { repository }),
      ...(tracker !== undefined && { tracker }),
      ...(intakeRead !== undefined && { intakeRecords: intakeRead.records }),
      ...(intakeRead?.error !== undefined && { intakeError: intakeRead.error }),
    })
  })
}

/** Whether auto mode is live in the checkout's repository. */
async function autoOf(
  root: string,
  failures: string[],
  repositoryOf: () => Promise<string>,
): Promise<boolean> {
  const modes = await guarded<readonly { kind: string }[]>(failures, "the modes", [], async () =>
    liveAutoModes(root, await repositoryOf()),
  )
  return modes.length > 0
}

/** The targets of the plan approvals under way, as the approval command registered them: its branches, or a legacy draft's name. */
function approvalTargets(label: string | undefined): string[] {
  if (label === undefined || label === "") {
    return []
  }
  if (label.startsWith(PLANNING_BRANCH_PREFIX)) {
    return label.split(APPROVAL_LABEL_SEPARATOR)
  }
  return [`${LEGACY_APPROVAL_PREFIX}${label}`]
}

/** The targets of every approval being proven in the background. */
async function approvingOf(
  root: string,
  failures: string[],
  repositoryOf: () => Promise<string>,
): Promise<string[]> {
  const approvals = await guarded(failures, "the approvals under way", [], async () =>
    liveApprovals(root, await repositoryOf()),
  )
  return approvals.flatMap((approval) => approvalTargets(approval.label))
}

function reportIntakeIssue(
  failures: string[],
  error: string | undefined,
  work: DashboardWork | undefined,
) {
  if (error !== undefined && work?.intakeError !== error && work?.error !== error) {
    failures.push(`the tracker's records cannot be read: ${error}`)
  }
}

/** Everything `nowView` is built from, read from `root`. */
async function loadNowViewInputs(
  root: string,
  sources: NowViewSources = {},
): Promise<NowViewInputs> {
  const failures: string[] = []
  let resolvedRepository: Promise<string> | undefined
  const repositoryOf = (): Promise<string> => {
    resolvedRepository ??= repositoryIdentity(root)
    return resolvedRepository
  }
  const config = await guarded<FactoryConfig | undefined>(failures, "the settings", undefined, () =>
    loadFactoryConfig(root, { apply: false }),
  )
  const plans =
    sources.plans ??
    (await guarded(failures, "the plans", [], async () =>
      loadDashboardPlansIn(root, await repositoryOf(), {
        taskDetails: sources.taskDetails,
        poll: sources.planPoll,
        bandAt: sources.bandAt,
      }),
    ))
  const tracker = config?.source && resolveTracker({ root, config }, config.source)
  const rawIntake = rawIntakeOf(root, tracker, repositoryOf)
  const sharedContext = { config, failures, repositoryOf, tracker, rawIntake }
  const [runs, intakeRead, workCards, watch, work, auto, approving] = await Promise.all([
    mapBounded(plans.filter(hasRunRecords), RUN_READ_LIMIT, (plan) =>
      runInput(root, plan.slug, sources.stageRecord),
    ),
    rawIntake,
    cardsOf(root, failures, repositoryOf),
    watchView(root, repositoryOf()),
    workOf(root, sources, sharedContext),
    autoOf(root, failures, repositoryOf),
    approvingOf(root, failures, repositoryOf),
  ])
  reportIntakeIssue(failures, intakeRead?.error, work)
  return {
    plans,
    runs,
    intake: intakeRead?.intake ?? [],
    ...(intakeRead?.error !== undefined && { intakeIncomplete: true }),
    workCards,
    watch,
    auto,
    attempted: await guarded(failures, "the attempted plans", null, () =>
      viewAttempts(repositoryOf, auto, watch),
    ),
    approving,
    ...(work !== undefined && { work }),
    settings: settingsOf(config),
    failures,
  }
}

async function loadNowView(root: string, sources: NowViewSources = {}): Promise<NowView> {
  const now = sources.now ?? Date.now()
  return nowView(await loadNowViewInputs(root, sources), now)
}

export type { NowViewSources }
export { loadNowView, loadNowViewInputs }
