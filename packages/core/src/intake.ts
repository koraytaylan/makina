/**
 * Intake: one tracker item at a time read into an approved plan, and closed once it is complete.
 * Each step does the first thing that applies and at most one: close a finished item, continue the
 * item in flight, wait for its plans, or take the next item.
 */
import { trackerBackoffMs } from "./backoff.ts"
import { asRefusal } from "./errorMessage.ts"
import { printableExcerpt } from "./excerpt.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { continueReady } from "./intakeApprove.ts"
import { completionComment } from "./intakeComments.ts"
import {
  askedComment,
  askedTracker,
  type IntakeContext,
  nameOf,
  noticeOnce,
  recordItem,
  tell,
} from "./intakeContext.ts"
import {
  intakeDirectory,
  listIntakeRecords,
  readIntakeRecord,
  saveIntakeRecord,
} from "./intakeRecord.ts"
import {
  type IntakeRecord,
  type IntakeSourceKind,
  MAX_INTAKE_CAUSE_CHARACTERS,
} from "./intakeRecordShape.ts"
import { retakeAuthored, retakeInterrupted } from "./intakeRetake.ts"
import { takeItem } from "./intakeTake.ts"
import { itemDigest } from "./intakeText.ts"
import type { IntakeInputs, IntakeStep } from "./intakeTypes.ts"
import { PLAN_DOCUMENT_READ_LIMIT } from "./planPaths.ts"
import { findSequentially, mapBounded } from "./sequential.ts"
import { assessPlanCompletion } from "./statusDependencies.ts"
import { readRollupBoard } from "./statusRollup.ts"
import type { FactoryConfig, SourceSettings } from "./types.ts"
import type { WorkItem } from "./workSource.ts"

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

/** A call of a close that the tracker refused: what was asked of it, and why it failed. */
interface CloseFailure {
  readonly what: string
  readonly cause: string
}

/** One call of an item's close: a refusal is logged, never noticed here, and returned. */
async function closeCall(
  context: IntakeContext,
  item: WorkItem,
  what: string,
  call: (signal: AbortSignal) => Promise<void>,
): Promise<CloseFailure | undefined> {
  const cause = await askedTracker(context, item, what, call)
  if (cause === undefined) {
    return undefined
  }
  return { what, cause }
}

/**
 * Close on the tracker every sub-item the item was read with and worked, in order, stopping at the
 * first the tracker refuses; that refusal, or undefined once all are closed. Closing one again changes
 * nothing, so a later step repeats the whole list.
 */
function closeParts(
  context: IntakeContext,
  item: WorkItem,
  parts: readonly string[],
): Promise<CloseFailure | undefined> {
  return findSequentially(parts, (key) =>
    closeCall(context, item, `close its sub-item ${key}`, (signal) =>
      context.source.mark({ key, title: "", body: "", url: "" }, "done", signal),
    ),
  )
}

/**
 * Post that the item's plans are complete, at most once: the record says so before anything is
 * posted, so a close that is tried again never posts the comment twice, and a comment the tracker
 * refused is lost. Answers the record as saved, and the refusal of a comment posted now.
 */
async function postCompletion(
  context: IntakeContext,
  record: IntakeRecord,
): Promise<{ posted: IntakeRecord; failure: CloseFailure | undefined }> {
  if (record.completionPosted === true) {
    return { posted: record, failure: undefined }
  }
  const marked: IntakeRecord = { ...record, completionPosted: true }
  await saveIntakeRecord(context.root, marked)
  const what = "post that its plans are complete"
  const { record: posted, cause } = await askedComment(context, marked, {
    target: recordItem(record),
    what,
    text: completionComment(record.plans ?? [], record.parts ?? [], record.left ?? []),
  })
  if (cause === undefined) {
    return { posted, failure: undefined }
  }
  return { posted, failure: { what, cause } }
}

/** The step of a close the tracker refused: the item stays approved, and the refusal is noticed once. */
async function closeRefused(
  context: IntakeContext,
  record: IntakeRecord,
  failure: CloseFailure,
): Promise<IntakeStep> {
  const item = recordItem(record)
  const { what, cause } = failure
  const failures = Math.min(Number.MAX_SAFE_INTEGER, (record.closeRetry?.failures ?? 0) + 1)
  const reason = printableExcerpt(`could not ${what}: ${cause}`, MAX_INTAKE_CAUSE_CHARACTERS)
  await noticeOnce(context, record, `Intake: closing ${nameOf(context, item)} failed: ${reason}`, {
    failures,
    at: Date.now() + trackerBackoffMs(failures),
    cause: reason,
  })
  return { kind: "in-progress", item, plans: record.plans ?? [], cause }
}

/**
 * Close an item whose plans are complete: close the sub-items it was read with, comment, mark it
 * done, then save it done. A call the tracker refuses ends the step and leaves the item approved,
 * so the close is tried again, without the comment once that was tried; the refusal is noticed once.
 */
async function closeItem(context: IntakeContext, record: IntakeRecord): Promise<IntakeStep> {
  const item = recordItem(record)
  const unclosed = await closeParts(context, item, record.parts ?? [])
  if (unclosed !== undefined) {
    return await closeRefused(context, record, unclosed)
  }
  const { posted, failure } = await postCompletion(context, record)
  const refused =
    failure ??
    (await closeCall(context, item, "mark it done", (signal) =>
      context.source.mark(item, "done", signal),
    ))
  if (refused !== undefined) {
    return await closeRefused(context, posted, refused)
  }
  const { closeRetry: _retry, noticed: _noticed, ...closed } = posted
  await saveIntakeRecord(context.root, { ...closed, state: "done" })
  await tell(context, `Intake: ${nameOf(context, item)} is complete and closed.`)
  return { kind: "closed", item, plans: record.plans ?? [] }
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
): Promise<{ item: WorkItem; previous?: IntakeRecord } | undefined> {
  const asked = context.only !== undefined
  const byKey = new Map(records.map((record) => [record.key, record]))
  const hydrate = (candidate: WorkItem): Promise<WorkItem> => {
    if (context.source.withParts === undefined) {
      return Promise.resolve(candidate)
    }
    return context.source.withParts(candidate, context.signal)
  }
  const found = await findSequentially(items, async (candidate) => {
    const previous = byKey.get(candidate.key)
    if (previous !== undefined && previous.state !== "blocked") {
      return
    }
    const hydrated = await hydrate(candidate)
    if (previous === undefined || asked || previous.digest !== itemDigest(hydrated)) {
      return { item: hydrated, previous }
    }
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
  const ready = records.find((record) => record.state === "ready")
  if (ready !== undefined) {
    return (await retakeAuthored(context, ready)) ?? (await continueReady(context, ready))
  }
  const planning = records.find((record) => record.state === "planning")
  if (planning !== undefined) {
    return await retakeInterrupted(context, planning)
  }
  if (waiting !== undefined && !context.skipInProgress) {
    return undefined
  }
  const includeParts = context.source.withParts === undefined
  const items = (
    await context.source.items(context.signal, { includeParts, only: context.only })
  ).filter((item) => context.only === undefined || item.key === context.only)
  const next = await nextItem(context, items, records)
  context.signal.throwIfAborted()
  if (next !== undefined) {
    return await takeItem(context, next.item, next.previous)
  }
  return undefined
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
  if (work !== undefined) {
    return work
  }
  if (finished !== undefined && due) {
    return await closeItem(context, finished)
  }
  if (waiting === undefined) {
    return { kind: "idle" }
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
