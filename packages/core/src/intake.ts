/**
 * Intake: one tracker item at a time turned into approved plans, and closed once they are complete.
 * Each step does the first thing that applies and at most one: close a finished item, continue the
 * item in flight, wait for its plans, or take the next item.
 */
import { countOf } from "./countText.ts"
import { asRefusal } from "./errorMessage.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { continueReady } from "./intakeApprove.ts"
import {
  type IntakeContext,
  nameOf,
  noticeOnce,
  recordItem,
  tell,
  toldTracker,
} from "./intakeContext.ts"
import { intakeDirectory, listIntakeRecords, saveIntakeRecord } from "./intakeRecord.ts"
import type { IntakeRecord, IntakeSourceKind } from "./intakeRecordShape.ts"
import { retakeInterrupted, takeItem } from "./intakeTake.ts"
import { itemDigest } from "./intakeText.ts"
import type { IntakeInputs, IntakeStep } from "./intakeTypes.ts"
import { findSequentially } from "./sequential.ts"
import { assessPlanCompletion } from "./statusDependencies.ts"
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
      asRefusal('intake needs factory.toml [source] kind = "github", "gitlab" or "jira"'),
    )
  }
  return source
}

/** Whether every plan of an approved record is complete, by both of its completion records. */
async function plansComplete(root: string, record: IntakeRecord): Promise<boolean> {
  const plans = record.plans ?? []
  const assessed = await Promise.all(plans.map((slug) => assessPlanCompletion(root, slug)))
  return plans.length > 0 && assessed.every((assessment) => assessment.completed)
}

/**
 * Close on the tracker every sub-item the item was planned with, in order, stopping at the first
 * the tracker refuses; that refusal's cause, or undefined once all are closed. Closing one again
 * changes nothing, so a later step repeats the whole list.
 */
function closeParts(
  context: IntakeContext,
  item: WorkItem,
  parts: readonly string[],
): Promise<string | undefined> {
  return findSequentially(parts, (key) =>
    toldTracker(context, item, `close its sub-item ${key}`, (signal) =>
      context.source.mark({ key, title: "", body: "", url: "" }, "done", signal),
    ),
  )
}

/** The comment on an item whose plans are complete, counting the sub-items closed with it. */
function completionComment(plans: readonly string[], parts: readonly string[]): string {
  const completed = `Makina completed every plan of this item: ${plans.join(", ")}.`
  if (parts.length === 0) {
    return completed
  }
  return `${completed} Its ${countOf(parts.length, "sub-item")} ${wereClosed(parts.length)} closed with it.`
}

function wereClosed(count: number): string {
  if (count === 1) {
    return "was"
  }
  return "were"
}

/**
 * Close an item whose plans are complete: close the sub-items it was planned with, comment, mark it
 * done, then save it done. A tracker failure leaves it approved, so the close is tried again; its
 * cause is noticed once.
 */
async function closeItem(context: IntakeContext, record: IntakeRecord): Promise<IntakeStep> {
  const item = recordItem(record)
  const plans = record.plans ?? []
  const parts = record.parts ?? []
  const cause =
    (await closeParts(context, item, parts)) ??
    (await toldTracker(context, item, "post that its plans are complete", (signal) =>
      context.source.comment(item, completionComment(plans, parts), signal),
    )) ??
    (await toldTracker(context, item, "mark it done", (signal) =>
      context.source.mark(item, "done", signal),
    ))
  if (cause !== undefined) {
    await noticeOnce(context, record, `Intake: closing ${nameOf(context, item)} failed: ${cause}`)
    return { kind: "in-progress", item, plans, cause }
  }
  await saveIntakeRecord(context.root, { ...record, state: "done" })
  await tell(context, `Intake: ${nameOf(context, item)} is complete and closed.`)
  return { kind: "closed", item, plans }
}

/** The first item the tracker lists that is neither done nor blocked at the same title and body. */
function nextItem(
  items: readonly WorkItem[],
  records: readonly IntakeRecord[],
): { item: WorkItem; previous?: IntakeRecord } | undefined {
  const byKey = new Map(records.map((record) => [record.key, record]))
  const item = items.find((candidate) => {
    const previous = byKey.get(candidate.key)
    return (
      previous === undefined ||
      (previous.state === "blocked" && previous.digest !== itemDigest(candidate))
    )
  })
  if (item === undefined) {
    return undefined
  }
  return { item, previous: byKey.get(item.key) }
}

async function step(context: IntakeContext): Promise<IntakeStep> {
  const records = await listIntakeRecords(context.root, context.kind)
  const approved = records.filter((record) => record.state === "approved")
  const complete = await Promise.all(approved.map((record) => plansComplete(context.root, record)))
  const finished = approved.find((_record, index) => complete[index])
  if (finished !== undefined) {
    return await closeItem(context, finished)
  }
  const ready = records.find((record) => record.state === "ready")
  if (ready !== undefined) {
    return await continueReady(context, ready)
  }
  const planning = records.find((record) => record.state === "planning")
  if (planning !== undefined) {
    return await retakeInterrupted(context, planning)
  }
  const [waiting] = approved
  if (waiting !== undefined) {
    return { kind: "in-progress", item: recordItem(waiting), plans: waiting.plans ?? [] }
  }
  const next = nextItem(await context.source.items(context.signal), records)
  if (next === undefined) {
    return { kind: "idle" }
  }
  return await takeItem(context, next.item, next.previous)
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
    kind: settings.kind,
    automatic: settings.approve === "automatic",
  }
  const key = await intakeDirectory(inputs.root, settings.kind)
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
