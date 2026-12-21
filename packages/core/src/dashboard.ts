import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { automaticRepairStop } from "./checkpointStop.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { compareCodeUnits } from "./compare.ts"
import {
  type CheckpointPoll,
  type DetailPoll,
  type PlanFileSelection,
  readCachedCheckpoint,
  readPlanFiles,
  startSummaryScan,
} from "./dashboardFiles.ts"
import {
  type BandHistory,
  bandScan,
  type PlanSummary,
  summaryUnchanged,
} from "./dashboardHistory.ts"
import {
  listPlanDirectories,
  UNREADABLE_LEGACY_DRAFTS,
  UNREADABLE_PUBLISHED_PLANS,
} from "./dashboardInvalid.ts"
import { startLockScan } from "./dashboardLocks.ts"
import { readPendingPlanningRecords } from "./dashboardPlanning.ts"
import {
  executionRunsTasks,
  observeRunState,
  planExecution,
  runMetrics,
  taskCompletionCounts,
} from "./dashboardRun.ts"
import { packetTasks } from "./dashboardTasks.ts"
import type {
  DashboardFile,
  DashboardPlan,
  ObservedRunState,
  RunStateLabel,
  TaskCompletionCounts,
} from "./dashboardTypes.ts"
import { draftsDir } from "./drafts.ts"
import { plainCauseText } from "./errorMessage.ts"
import { DEPENDS_ON_KEY } from "./externalKeys.ts"
import { type RepositoryRootOptions, tryRepositoryRoot } from "./gitRepository.ts"
import { checkpointFailureText } from "./invalidCheckpointError.ts"
import { trailingPeriodPattern } from "./patterns.ts"
import { parsePlanText } from "./planDocument.ts"
import {
  PLAN_SCOPE_DOCUMENT,
  PLAN_STATUS_DOCUMENT,
  planDirPath,
  plansDirPath,
} from "./planPaths.ts"
import { mapBounded } from "./sequential.ts"
import { type PlanStatusRecord, planStatusRecordFromText, planTitleFromStatus } from "./status.ts"
import { blockersOf, type PlanDependencyState, planDependencyStates } from "./statusDependencies.ts"
import { type RollupBoard, readRollupBoard } from "./statusRollup.ts"

/** Resolve a TUI location to the checkout root that owns `.makina` state; other paths are kept. */
async function checkoutRoot(directory: string, options?: RepositoryRootOptions): Promise<string> {
  return (await tryRepositoryRoot(directory, options)) ?? directory
}

/** The directory a plan's documents are read from: its planning branch's checkout, a staged draft or the plans. */
function planDocumentDirectory(
  root: string,
  slug: string,
  staged: boolean,
  source?: { directory: string; branch: string },
): string {
  if (source) {
    return planDirPath(source.directory, slug)
  }
  if (staged) {
    return join(draftsDir(root), slug)
  }
  return join(plansDirPath(root), slug)
}

/** A published plan's checkpoint; a staged draft has none, and a failed read is reported as its error. */
async function readPlanCheckpoint(
  root: string,
  slug: string,
  staged: boolean,
  poll?: CheckpointPoll,
): Promise<{ checkpoint?: Checkpoint; checkpointError?: string }> {
  if (staged) {
    return {}
  }
  try {
    return { checkpoint: await readCachedCheckpoint(root, slug, poll) }
  } catch (error) {
    return { checkpointError: checkpointFailureText(error) }
  }
}

/** A proposal is judged after approval. Malformed dependencies hold a plan back as they do at admission. */
function needsOf(scope: string, staged: boolean, checkpoint?: Checkpoint): PlanSummary["needs"] {
  if (staged || checkpoint?.phase === "landed") {
    return
  }
  const { dependsOn, dependencyIssues } = parsePlanText(scope, false)
  if (dependsOn.length > 0 || dependencyIssues.length > 0) {
    return { dependsOn, dependencyIssues }
  }
}

async function withDependencies(
  root: string,
  summary: PlanSummary,
  board?: RollupBoard,
  statusRecords?: Map<string, Promise<PlanStatusRecord>>,
): Promise<PlanSummary> {
  if (!summary.needs) {
    return summary
  }
  const { dependsOn, dependencyIssues } = summary.needs
  const unreadable = dependencyIssues.map(
    (detail): PlanDependencyState => ({ dep: DEPENDS_ON_KEY, state: "unreadable", detail }),
  )
  const dependencies = [
    ...unreadable,
    ...(await planDependencyStates(root, dependsOn, board, statusRecords)),
  ]
  if (isDeepStrictEqual(summary.plan.dependencies, dependencies)) {
    return summary
  }
  const { dependencyBlockers: _, ...plan } = summary.plan
  const dependencyBlockers = blockersOf(dependencies)
  return {
    ...summary,
    plan: { ...plan, dependencies, ...(dependencyBlockers.length > 0 && { dependencyBlockers }) },
  }
}

/**
 * The status and flags of a plan read from a planning batch: unreviewed authoring is not an
 * approvable proposal, so it is never shown as pending approval.
 */
function planningBatchFields(source: {
  branch: string
  readyOid?: string
  headOid?: string
  savedAt?: number
}): Pick<
  DashboardPlan,
  "planningBranch" | "planningAuthoring" | "planningChanged" | "planningSavedAt" | "status"
> {
  let saved: { planningSavedAt: number } | undefined
  if (source.savedAt !== undefined) {
    saved = { planningSavedAt: source.savedAt }
  }
  if (source.readyOid === undefined) {
    return {
      planningBranch: source.branch,
      planningAuthoring: true,
      ...saved,
      status: "Unreviewed",
    }
  }
  // Approval refuses a branch that moved after its review.
  if (source.headOid !== undefined && source.headOid !== source.readyOid) {
    return {
      planningBranch: source.branch,
      planningAuthoring: true,
      planningChanged: true,
      ...saved,
      status: "Changed since review",
    }
  }
  return { planningBranch: source.branch, ...saved, status: "Pending approval" }
}

/** The latest completed summaries and checkpoint entries kept by one polling reader. */
interface DashboardPlanPoll {
  pending?: { root: string; repository?: string; plans: Promise<DashboardPlan[]> }
  history?: BandHistory
  checkpoints?: CheckpointPoll["current"]
}

/** A live reader with an open task tab still needs its packets after the run ends. */
interface LivePlanRead {
  /** Only passive progress bands may defer a read of completed documents. */
  bandAt?: number
  taskDetails?: ReadonlySet<string>
  /** Text summaries keep packet-derived progress for landed runs. */
  landedTaskCounts?: boolean
  schedule?: boolean
  detail?: DetailPoll
  poll?: DashboardPlanPoll
}

function planFileSelection(
  live: LivePlanRead | undefined,
  slug: string,
  staged: boolean,
  execution: RunStateLabel,
): PlanFileSelection {
  if (live?.schedule) {
    return "summary"
  }
  if (live === undefined || (live.detail && !live.taskDetails)) {
    return "all"
  }
  if (
    staged ||
    live.taskDetails?.has(slug) ||
    (execution !== "not started" && (execution !== "complete" || live.landedTaskCounts))
  ) {
    if (live.detail) {
      return "all"
    }
    return "summary-tasks"
  }
  return "summary"
}

async function priorSummary(root: string, slug: string, options: PlanReadOptions) {
  const prior = options.history?.summary(slug)
  if (!prior || options.live?.taskDetails?.has(slug)) {
    return
  }
  if (
    options.live?.bandAt === undefined &&
    !(
      options.summaryScan &&
      (await summaryUnchanged(planDirPath(root, slug), prior.signatures, options.summaryScan))
    )
  ) {
    return
  }
  return prior
}

async function readRun(root: string, slug: string, staged: boolean, options: PlanReadOptions) {
  const prior = await priorSummary(root, slug, options)
  if (prior && !prior.plan.checkpoint && options.history?.absent(slug)) {
    return { prior }
  }
  const { checkpoint, checkpointError } = await readPlanCheckpoint(
    root,
    slug,
    staged,
    options.checkpoints,
  )
  let observed: ObservedRunState | undefined
  if (!staged) {
    observed = await observeRunState(root, slug, checkpoint, options.locks)
  }
  const execution = planExecution(observed?.state, checkpoint, checkpointError)
  if (prior && prior.plan.execution === execution && prior.plan.checkpoint === checkpoint) {
    return { prior }
  }
  return { checkpoint, checkpointError, observed, execution }
}

interface PlanReadOptions {
  locks?: ReturnType<typeof startLockScan>
  live?: LivePlanRead
  history?: Awaited<ReturnType<typeof bandScan>>
  checkpoints?: CheckpointPoll
  summaryScan?: ReturnType<typeof startSummaryScan>
  source?: {
    directory: string
    branch: string
    readyOid?: string
    headOid?: string
    savedAt?: number
  }
}

async function readRepairStop(root: string, plan: DashboardPlan): Promise<void> {
  const { staged, execution, status, slug } = plan
  if (
    !staged &&
    (execution === "failed" ||
      execution === "stopped" ||
      execution === "interrupted" ||
      (execution === "not started" && status !== "completed"))
  ) {
    try {
      const hold = await automaticRepairStop(root, slug)
      if (hold) {
        plan.automaticRepairStop = hold
      }
    } catch (error) {
      plan.readError ??= plainCauseText(error)
    }
  }
}

async function readSummary(
  root: string,
  slug: string,
  staged: boolean,
  options: PlanReadOptions,
): Promise<PlanSummary> {
  const { source } = options
  const run = await readRun(root, slug, staged, options)
  const { prior, checkpoint, checkpointError, observed, execution } = run
  if (prior) {
    return prior
  }
  const selection = planFileSelection(options.live, slug, staged, execution)
  const { files, signatures, readError } = await readPlanFiles(
    planDocumentDirectory(root, slug, staged, source),
    selection,
    options.live?.detail,
    options.summaryScan,
  )
  // Judge the status from the STATUS.md this poll already read, never a second, possibly newer read.
  const statusFile = files.find((file) => file.path === PLAN_STATUS_DOCUMENT)
  const statusText = statusFile?.content ?? ""
  const scope = files.find((file) => file.path === PLAN_SCOPE_DOCUMENT)?.content ?? ""
  let record: PlanStatusRecord | undefined
  let status = "Draft — staged"
  if (!staged) {
    record = planStatusRecordOf(statusFile)
    status = planStatusLabel(record)
  }
  const { end, metrics } = runMetrics(checkpoint, execution)
  const tasks = packetTasks(files, { checkpoint, end, poolRunning: executionRunsTasks(execution) })
  let progress = statusField(statusText, "Progress")
  if (checkpoint && selection !== "summary") {
    progress = formatTaskCompletionCounts(taskCompletionCounts(tasks, checkpoint.tasks))
  }
  const plan: DashboardPlan = {
    slug,
    title: planTitleFromStatus(statusText, slug),
    status,
    progress,
    outcome: statusField(statusText, "Outcome"),
    scope,
    tasks,
    files,
    ...(options.live?.detail && selection === "summary" && { summaryOnly: true as const }),
    staged,
    ...(source && planningBatchFields(source)),
    checkpoint,
    ...metrics,
    ...(checkpointError && { checkpointError }),
    ...(observed?.manualRepair && { manualRepair: true as const }),
    ...(observed?.lockError && { lockError: observed.lockError }),
    ...(readError && { readError }),
    execution,
  }
  await readRepairStop(root, plan)
  return { plan, signatures, record, needs: needsOf(scope, staged, checkpoint) }
}

async function readPlan(
  root: string,
  slug: string,
  staged: boolean,
  options: PlanReadOptions = {},
): Promise<DashboardPlan> {
  const summary = await readSummary(root, slug, staged, options)
  return (await withDependencies(root, summary)).plan
}

function formatTaskCompletionCounts(progress: TaskCompletionCounts): string {
  return `${progress.completed}/${progress.total} tasks`
}

/**
 * The status the dependency gate reads (frontmatter first, then the legacy
 * bullet), so the dashboard never contradicts what releases dependents; an
 * unrecognized value shows as authored and an unreadable record names its code.
 */
/** The status record of a plan's STATUS.md as {@link readPlanFiles} read it. */
function planStatusRecordOf(file: DashboardFile | undefined): PlanStatusRecord {
  if (!file) {
    return { kind: "absent" }
  }
  if (file.unreadable !== undefined) {
    return { kind: "unreadable", code: file.unreadable }
  }
  return planStatusRecordFromText(file.content)
}

function planStatusLabel(record: PlanStatusRecord): string {
  if (record.kind === "status") {
    return record.status
  }
  if (record.kind === "unreadable") {
    return `unreadable (${record.code})`
  }
  let authored: string | undefined
  if (record.kind === "unrecognized") {
    authored = record.raw ?? record.invalid
  } else {
    authored = undefined
  }
  return authored ?? "—"
}

/** A free-text legacy `- **Name:**` bullet, without its trailing period. */
function statusField(statusText: string, name: string): string {
  const match = statusText.match(new RegExp(`^- \\*\\*${name}:\\*\\*\\s*(.+)$`, "mu"))
  return match?.[1]?.trim().replace(trailingPeriodPattern, "") ?? "—"
}

/** Load a single plan (published, legacy draft, or pending planning batch) by `slug`, without scanning all other plans. */
async function loadDashboardPlan(root: string, slug: string): Promise<DashboardPlan | undefined> {
  const published = await listPlanDirectories(plansDirPath(root), UNREADABLE_PUBLISHED_PLANS)
  if (published.slugs.includes(slug)) {
    return readPlan(root, slug, false)
  }
  const invalidPublished = published.invalid.find((entry) => entry.slug === slug)
  if (invalidPublished !== undefined) {
    return invalidPublished
  }
  const staged = await listPlanDirectories(draftsDir(root), UNREADABLE_LEGACY_DRAFTS)
  if (staged.slugs.includes(slug)) {
    return readPlan(root, slug, true)
  }
  const invalidStaged = staged.invalid.find((entry) => entry.slug === slug)
  if (invalidStaged !== undefined) {
    return invalidStaged
  }
  const planning = await readPendingPlanningRecords(root)
  for (const batch of planning.batches) {
    if (batch.plans.some((plan) => plan.slug === slug)) {
      return readPlan(root, slug, true, { source: batch })
    }
  }
  return planning.invalid.find((entry) => entry.slug === slug)
}

/** Across all three sources, at most this many plans issue bounded document reads at once. */
const PLAN_READ_LIMIT = 4

/**
 * Load published plans, pending branch batches, and legacy drafts without authoring validation,
 * sharing a single roll-up board read and optional resolved `repository` identity. With `live`,
 * read only the documents the view and its open plans use. Each poll keeps the validated
 * checkpoint entries of its last scan, so traversing a long plan history cannot evict its own hits.
 */
async function loadDashboardPlansIn(
  root: string,
  repository?: string,
  live?: LivePlanRead,
): Promise<DashboardPlan[]> {
  const poll = live?.poll
  if (!poll || live.detail || live.landedTaskCounts) {
    return scanPlans(root, repository, live)
  }
  if (live.schedule || live.taskDetails) {
    return scanPlans(root, repository, live, Date.now())
  }
  // A passive band may join a pane's snapshot. A pane always revalidates its documents.
  const { pending } = poll
  if (live.bandAt !== undefined && pending?.root === root && pending.repository === repository) {
    return pending.plans
  }
  const plans = scanPlans(root, repository, live, live.bandAt ?? Date.now())
  poll.pending = { root, repository, plans }
  try {
    return await plans
  } finally {
    if (poll.pending?.plans === plans) {
      poll.pending = undefined
    }
  }
}

/** Reuse only readable statuses checked in this scan. Passive bands may carry older summaries. */
async function resolveDependencies(
  root: string,
  summaries: PlanSummary[],
  deferred?: Awaited<ReturnType<typeof bandScan>>,
): Promise<PlanSummary[]> {
  const current = (summary: PlanSummary) => deferred?.summary(summary.plan.slug) !== summary
  if (!summaries.some((summary) => summary.needs && current(summary))) {
    return summaries
  }
  const statusRecords = new Map<string, Promise<PlanStatusRecord>>()
  for (const summary of summaries) {
    const { record, plan } = summary
    if (record && record.kind !== "absent" && record.kind !== "unreadable" && current(summary)) {
      statusRecords.set(plan.slug, Promise.resolve(record))
    }
  }
  let board: RollupBoard | undefined
  if (summaries.some((summary) => summary.needs?.dependsOn.length && current(summary))) {
    board = await readRollupBoard(root)
  }
  return mapBounded(summaries, PLAN_READ_LIMIT, (summary) => {
    if (!current(summary)) {
      return Promise.resolve(summary)
    }
    return withDependencies(root, summary, board, statusRecords)
  })
}

async function scanPlans(
  root: string,
  repository?: string,
  live?: LivePlanRead,
  historyAt?: number,
): Promise<DashboardPlan[]> {
  const poll = live?.poll
  const checkpoints: CheckpointPoll | undefined = poll && {
    previous: poll.checkpoints,
    current: new Map(),
  }
  const summaryScan = startSummaryScan()
  const locks = startLockScan()
  const [published, staged, planning, history] = await Promise.all([
    listPlanDirectories(plansDirPath(root), UNREADABLE_PUBLISHED_PLANS, live?.schedule),
    listPlanDirectories(draftsDir(root), UNREADABLE_LEGACY_DRAFTS),
    readPendingPlanningRecords(root, repository),
    bandScan(root, historyAt, poll?.history),
  ])
  const reads = [
    ...published.slugs.map(
      (slug) => () =>
        readSummary(root, slug, false, {
          live,
          checkpoints,
          locks,
          history,
          summaryScan,
        }),
    ),
    ...staged.slugs.map((slug) => () => readSummary(root, slug, true, { live, summaryScan })),
    ...planning.batches.flatMap((batch) =>
      batch.plans.map(
        (plan) => () => readSummary(root, plan.slug, true, { live, summaryScan, source: batch }),
      ),
    ),
  ]
  const summaries = await mapBounded(reads, PLAN_READ_LIMIT, (read) => read())
  let deferred: typeof history
  if (live?.bandAt !== undefined) {
    deferred = history
  }
  const refreshed = await resolveDependencies(root, summaries, deferred)
  locks.publish()
  summaryScan.publish()
  if (poll && checkpoints) {
    poll.checkpoints = checkpoints.current
    poll.history = history?.finish(refreshed, live.taskDetails)
  }
  const plans = refreshed.map(({ plan }) => plan)
  return [...plans, ...published.invalid, ...staged.invalid, ...planning.invalid].sort(
    (left, right) =>
      compareCodeUnits(right.slug, left.slug) || Number(left.staged) - Number(right.staged),
  )
}

// Drop details with the snapshot that already displays them.
const detailSnapshots = new WeakMap<
  readonly DashboardPlan[],
  DashboardPlanPoll & { readonly documents: DetailPoll["current"] }
>()

/**
 * Schedulers need only status and scope and require a readable published plan list.
 * A dashboard can restrict packet and document reads for idle published plans to its
 * selected and expanded slugs. Proposals and runs still carry their full details.
 */
async function loadDashboardPlans(
  root: string,
  read?:
    | "schedule"
    | { previous: readonly DashboardPlan[]; taskDetails?: ReadonlySet<string>; passiveAt?: number },
  schedulePoll?: DashboardPlanPoll,
): Promise<DashboardPlan[]> {
  if (read === "schedule") {
    return loadDashboardPlansIn(root, undefined, { schedule: true, poll: schedulePoll })
  }
  if (!read) {
    return loadDashboardPlansIn(root)
  }
  const previous = detailSnapshots.get(read.previous)
  const detail: DetailPoll = { previous: previous?.documents, current: new Map() }
  const poll = {
    checkpoints: previous?.checkpoints,
    documents: detail.current,
    history: previous?.history,
  }
  // Only timer refreshes of a partially open dashboard may reuse collapsed history.
  const plans = await scanPlans(
    root,
    undefined,
    {
      detail,
      poll,
      taskDetails: read.taskDetails,
    },
    read.taskDetails && read.passiveAt,
  )
  // Before the first navigation the dashboard selects the first row.
  if (read.taskDetails?.size === 0 && plans[0]?.summaryOnly) {
    plans[0] = await readPlan(root, plans[0].slug, false, { live: { detail } })
  }
  detailSnapshots.set(plans, poll)
  return plans
}

/** Structural equality for polled snapshots, so an unchanged poll does not rebuild every view. */
function sameDashboardPlans(
  left: readonly DashboardPlan[],
  right: readonly DashboardPlan[],
): boolean {
  if (left === right) {
    return true
  }
  return left.length === right.length && isDeepStrictEqual(left, right)
}

export type { DashboardPlanPoll }
export {
  checkoutRoot,
  loadDashboardPlan,
  loadDashboardPlans,
  loadDashboardPlansIn,
  readPlanCheckpoint,
  sameDashboardPlans,
}
