/**
 * Intake: one tracker item at a time read into an approved plan, and closed once it is complete.
 * Each step does the first thing that applies and at most one: close a finished item, continue the
 * item in flight, wait for its plans, or take the next item.
 */
import { trackerBackoffMs } from "./backoff.ts"
import { asRefusal } from "./errorMessage.ts"
import { printableExcerpt } from "./excerpt.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { approvalBackoffScan, continueReady } from "./intakeApprove.ts"
import { closeItem } from "./intakeClose.ts"
import { type IntakeContext, nameOf, recordItem, tell } from "./intakeContext.ts"
import { type PreparedItem, prepareCandidate } from "./intakeDependencies.ts"
import {
  intakeDirectory,
  listIntakeRecords,
  readIntakeRecord,
  saveIntakeRecord,
} from "./intakeRecord.ts"
import {
  type IntakeRecord,
  type IntakeRetry,
  type IntakeSourceKind,
  MAX_INTAKE_CAUSE_CHARACTERS,
} from "./intakeRecordShape.ts"
import { retakeAuthored, retakeInterrupted } from "./intakeRetake.ts"
import { intakeScan } from "./intakeScan.ts"
import { itemRecord, takeItem } from "./intakeTake.ts"
import { intakeRetryTime } from "./intakeText.ts"
import type { IntakeInputs, IntakeStep } from "./intakeTypes.ts"
import { PLAN_DOCUMENT_READ_LIMIT } from "./planPaths.ts"
import { findSequentially, mapBounded } from "./sequential.ts"
import { assessPlanCompletion } from "./statusDependencies.ts"
import { readRollupBoard } from "./statusRollup.ts"
import type { FactoryConfig, SourceSettings } from "./types.ts"
import { ItemRetrievalError, type WorkItem } from "./workSource.ts"

/** The intake directories a step runs for in this process, so two steps never take the same queue at once. */
function activeSteps(): Set<string> {
  return reloadSafeRegistry("intake.activeSteps", () => new Set<string>())
}

/** The tracker source the settings name; refused when the source is the plan records. */
function trackerSource(config: FactoryConfig): Extract<SourceSettings, { kind: IntakeSourceKind }> {
  const { source } = config
  if (source === undefined) {
    throw new Error(
      asRefusal('intake needs factory.toml [source] kind = "github", "gitlab", "azure" or "jira"'),
    )
  }
  return source
}

/** Check all plans against one board. First closes keep record order, then the oldest retry wins. */
async function completedItem(
  { root, signal }: IntakeContext,
  approved: readonly IntakeRecord[],
): Promise<IntakeRecord | undefined> {
  const slugs = [...new Set(approved.flatMap((record) => record.plans ?? []))]
  if (slugs.length === 0) {
    return undefined
  }
  const board = await readRollupBoard(root)
  const assessments = await mapBounded(
    slugs,
    PLAN_DOCUMENT_READ_LIMIT,
    async (slug) => [slug, (await assessPlanCompletion(root, slug, board)).completed] as const,
    { parent: signal },
  )
  const completed = new Map(assessments)
  return approved
    .toSorted((a, b) => (a.closeRetry?.at ?? 0) - (b.closeRetry?.at ?? 0))
    .find(
      ({ plans }) =>
        plans !== undefined && plans.length > 0 && plans.every((slug) => completed.get(slug)),
    )
}

async function deferItem(
  context: IntakeContext,
  item: WorkItem,
  previous: IntakeRecord | undefined,
  error: ItemRetrievalError,
): Promise<IntakeRetry> {
  const failures = Math.min(Number.MAX_SAFE_INTEGER, (previous?.partsRetry?.failures ?? 0) + 1)
  const cause = printableExcerpt(error.message, MAX_INTAKE_CAUSE_CHARACTERS)
  const partsRetry = { failures, cause, at: Date.now() + trackerBackoffMs(failures) }
  const record = previous ?? { ...itemRecord(context, item), state: "deferred" as const }
  await saveIntakeRecord(context.root, { ...record, partsRetry })
  if (previous?.partsRetry?.cause !== cause) {
    await tell(
      context,
      `Intake: deferred ${nameOf(context, item)}, ${intakeRetryTime(partsRetry)}. ${cause}`,
    )
  }
  return partsRetry
}

/** Only an item-specific retrieval error can yield its place to another candidate. */
async function tryItem<T>(
  context: IntakeContext,
  item: WorkItem,
  previous: IntakeRecord | undefined,
  read: () => Promise<T>,
): Promise<T | undefined> {
  context.signal.throwIfAborted()
  let retry = previous?.partsRetry
  const explicit = context.only !== undefined && (context.retryClose ?? "now") === "now"
  if (retry === undefined || retry.at <= Date.now() || explicit) {
    try {
      return await read()
    } catch (error) {
      context.signal.throwIfAborted()
      if (!(error instanceof ItemRetrievalError)) {
        throw error
      }
      retry = await deferItem(context, item, previous, error)
    }
  }
  if (context.deferred === undefined || retry.at < context.deferred.retry.at) {
    context.deferred = { kind: "deferred", item, retry }
  }
}

/**
 * The first item the tracker lists that is not taken yet, or is blocked and has changed since. A
 * blocked item that a person named (`only`) is taken again as it is: what a reader asked about is
 * answered in a comment, which the digest does not cover. When the source provides `withParts`,
 * parts are fetched only for candidate items rather than every open item in the listing.
 */
async function nextItem(
  context: IntakeContext,
  items: readonly WorkItem[],
  records: readonly IntakeRecord[],
): Promise<{ prepared: PreparedItem; previous?: IntakeRecord } | undefined> {
  const byKey = new Map(records.map((record) => [record.key, record]))
  const seen = new Set<string>()
  const hydrate = (candidate: WorkItem): Promise<WorkItem | undefined> => {
    if (context.source.withParts === undefined) {
      return Promise.resolve(candidate)
    }
    return context.source.withParts(candidate, context.signal)
  }
  const found = await findSequentially(items, async (candidate) => {
    if (seen.has(candidate.key)) {
      return
    }
    seen.add(candidate.key)
    const previous = byKey.get(candidate.key)
    if (previous !== undefined && previous.state !== "blocked" && previous.state !== "deferred") {
      return
    }
    return await tryItem(context, candidate, previous, async () => {
      const hydrated = await hydrate(candidate)
      context.signal.throwIfAborted()
      if (hydrated !== undefined) {
        const prepared = await prepareCandidate(context, hydrated, previous)
        if (prepared !== undefined) {
          return { prepared, previous }
        }
      }
    })
  })
  return found
}

async function stepRecords({ root, source, only }: IntakeContext): Promise<IntakeRecord[]> {
  if (only === undefined) {
    return await listIntakeRecords(root, source.target)
  }
  const record = await readIntakeRecord(root, source.target, only)
  if (record === undefined) {
    return []
  }
  return [record]
}

async function continueOrTake(
  context: IntakeContext,
  records: readonly IntakeRecord[],
  waiting: IntakeRecord | undefined,
): Promise<IntakeStep | undefined> {
  const pending = [
    ...records.filter((record) => record.state === "ready"),
    ...records.filter((record) => record.state === "planning"),
  ]
  const approvalInBackoff = approvalBackoffScan(context)
  let refused: IntakeStep | undefined
  const continued = await findSequentially(pending, async (record) => {
    const result = await tryItem(context, recordItem(record), record, async () => {
      const backoff = await approvalInBackoff(record)
      if (backoff !== undefined) {
        return backoff
      }
      if (record.state === "planning") {
        return await retakeInterrupted(context, record)
      }
      return (await retakeAuthored(context, record)) ?? (await continueReady(context, record))
    })
    if (
      context.skipInProgress &&
      result?.kind === "awaiting-approval" &&
      result.cause !== undefined
    ) {
      refused ??= result
      return
    }
    return result
  })
  if (continued !== undefined) {
    return continued
  }
  if (waiting !== undefined && !context.skipInProgress) {
    return undefined
  }
  const { source, only, signal } = context
  const includeParts = source.withParts === undefined
  const cursor = await intakeScan(context.root, source, only)
  const items = (await source.items(signal, { includeParts, only, scan: cursor?.scan })).filter(
    (item) => only === undefined || item.key === only,
  )
  const next = await nextItem(context, items, records)
  context.signal.throwIfAborted()
  if (next !== undefined) {
    return await takeItem(context, next.prepared, next.previous)
  }
  // Only advance after checking every candidate, so taking one never skips its neighbours.
  await cursor?.save()
  if (cursor?.scan.nextPage !== undefined) {
    return { kind: "scanning", page: cursor.scan.nextPage }
  }
  return refused
}

/** A refused close never takes another item's turn. Only an explicit retry skips the delay. */
async function step(context: IntakeContext): Promise<IntakeStep> {
  const records = await stepRecords(context)
  const approved = records.filter((record) => record.state === "approved")
  const finished = await completedItem(context, approved)
  context.signal.throwIfAborted()
  const retry = finished?.closeRetry
  let order = context.retryClose ?? "last"
  if (context.retryClose === undefined && !context.skipInProgress) {
    order = "now"
  }
  const due = retry === undefined || retry.at <= Date.now() || order === "now"
  if (finished !== undefined && due && (retry === undefined || order !== "last")) {
    return await closeItem(context, finished)
  }
  const waiting = finished ?? approved[0]
  const work = await continueOrTake(context, records, waiting)
  if (work !== undefined && work.kind !== "scanning") {
    return work
  }
  if (finished !== undefined && due) {
    return await closeItem(context, finished)
  }
  return work ?? waitingStep(context, waiting, retry)
}

function waitingStep(
  context: IntakeContext,
  waiting: IntakeRecord | undefined,
  retry: IntakeRetry | undefined,
): IntakeStep {
  if (waiting === undefined) {
    return context.deferred ?? { kind: "idle" }
  }
  return {
    kind: "in-progress",
    item: recordItem(waiting),
    plans: waiting.plans ?? [],
    ...(retry !== undefined && { cause: retry.cause }),
  }
}

/**
 * Do the first thing that applies to the source's queue, and at most one of them. Every state
 * change is saved before the tracker is told; a stop rethrows and never records a block.
 * @throws {Error} A refusal when the settings name no tracker or a step already runs for this
 * queue in this process; an invalid record, a failed listing of the tracker's items, or a stop.
 */
async function intakeStep(inputs: IntakeInputs): Promise<IntakeStep> {
  const settings = trackerSource(inputs.config)
  const context: IntakeContext = {
    ...inputs,
    automatic: settings.approve === "automatic",
  }
  const key = await intakeDirectory(inputs.root, inputs.source.target)
  const active = activeSteps()
  if (active.has(key)) {
    throw new Error(asRefusal(`an intake step already runs for this ${inputs.source.name} queue`))
  }
  active.add(key)
  try {
    inputs.signal.throwIfAborted()
    return await step(context)
  } finally {
    active.delete(key)
  }
}

export { intakeStep }
