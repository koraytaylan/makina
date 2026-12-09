/** Taking one item: the claim saved before the tracker is told, its reading, and what the reading came to. */

import { countOf } from "./countText.ts"
import { printableStart } from "./excerpt.ts"
import { continueReady } from "./intakeApprove.ts"
import { TAKEN_COMMENT } from "./intakeComments.ts"
import {
  blockItem,
  commentedOnTracker,
  type IntakeContext,
  itemFields,
  nameOf,
  tell,
  toldTracker,
} from "./intakeContext.ts"
import { postFindings } from "./intakeFindings.ts"
import { saveIntakeRecord } from "./intakeRecord.ts"
import { type IntakeRecord, MAX_INTAKE_TITLE_CHARACTERS } from "./intakeRecordShape.ts"
import { itemDigest } from "./intakeText.ts"
import type { IntakeStep } from "./intakeTypes.ts"
import { itemQuotationRefusal } from "./itemQuotation.ts"
import type { ItemReadingOutcome } from "./itemReadingTypes.ts"
import { sourceSelection } from "./sourceSelection.ts"
import type { WorkItem } from "./workSource.ts"

/** Reading attempts one version of an item gets before an interrupted reading blocks it. */
const MAX_READING_ATTEMPTS = 2

/** The ids and digests of comments already posted on `previous`'s item, which its next record keeps. */
function carriedFrom(previous: IntakeRecord | undefined): Pick<IntakeRecord, "posted" | "noted"> {
  if (previous === undefined) {
    return {}
  }
  const { posted, noted } = previous
  return { ...(posted !== undefined && { posted }), ...(noted !== undefined && { noted }) }
}

/** The record with one reading attempt given back, as it stands now. */
function attemptGivenBack(record: IntakeRecord): IntakeRecord {
  return { ...record, attempts: record.attempts - 1 }
}

/**
 * The item read whole by its source, when the source reads comments; the item as listed otherwise.
 * A failure gives the attempt back and rethrows, so the item is read again on a later step, unless
 * the step was stopped.
 */
async function readWhole(
  context: IntakeContext,
  record: IntakeRecord,
  item: WorkItem,
): Promise<WorkItem> {
  const { source, signal } = context
  if (source.read === undefined) {
    return item
  }
  try {
    return await source.read(item, record.posted ?? [], signal)
  } catch (error) {
    if (!signal.aborted) {
      await saveIntakeRecord(context.root, attemptGivenBack(record))
    }
    throw error
  }
}

/**
 * Start the caller's reading of `whole`. A start the reader refused gives its attempt back and
 * rethrows, so the item is read again on a later step.
 */
async function startReading(
  context: IntakeContext,
  record: IntakeRecord,
  whole: WorkItem,
): Promise<ItemReadingOutcome> {
  const { log, sessionId, signal } = context
  try {
    return await context.read({
      sessionId,
      source: context.source.name,
      item: whole,
      onPhase: (phase) => log(`intake reading of item ${whole.key}: ${phase?.phase ?? "ended"}`),
      signal,
    })
  } catch (error) {
    if (!signal.aborted) {
      await saveIntakeRecord(context.root, attemptGivenBack(record))
    }
    throw error
  }
}

/**
 * Record the ready branch, post what the readers found, tell the conversation, then go on to
 * approval.
 */
async function recordReady(
  context: IntakeContext,
  record: IntakeRecord,
  ready: Extract<ItemReadingOutcome, { kind: "ready" }>,
  item: WorkItem,
): Promise<IntakeStep> {
  const saved: IntakeRecord = {
    ...itemFields(record),
    state: "ready",
    branch: ready.branch,
    read: true,
  }
  await saveIntakeRecord(context.root, saved)
  const posted = await postFindings(context, saved, ready, item)
  const name = nameOf(context, record)
  await tell(
    context,
    `Intake: ${name} was read into ${ready.branch} as ${ready.plan}: ${countOf(ready.reading.tasks.length, "task")}.`,
  )
  return await continueReady(context, posted)
}

/**
 * Settle what a reading came to: a ready branch goes on to approval, an ending without one blocks
 * the item, and a stop leaves the record in `planning` for a later step.
 */
async function settleReading(
  context: IntakeContext,
  record: IntakeRecord,
  item: WorkItem,
  outcome: ItemReadingOutcome,
): Promise<IntakeStep> {
  if (outcome.kind === "ready") {
    return await recordReady(context, record, outcome, item)
  }
  if (outcome.kind === "stopped") {
    context.signal.throwIfAborted()
    throw new Error(`intake reading of item ${item.key} stopped: ${outcome.cause}`)
  }
  // The cause of a reading that made no branch may be a reader's own words.
  if (outcome.kind === "declined") {
    return await blockItem(context, record, outcome.cause, "role")
  }
  return await blockItem(context, record, `the reading failed: ${outcome.cause}`, "role")
}

/** The keys of the item's open sub-items as its record keeps them; nothing for an item without any. */
function openPartKeys(item: WorkItem): Pick<IntakeRecord, "parts"> {
  const keys = (item.parts ?? []).filter((part) => part.open).map((part) => part.key)
  if (keys.length === 0) {
    return {}
  }
  return { parts: keys }
}

/** How a notice counts the open sub-items an item was taken with; empty without any. */
function partsClause(item: WorkItem): string {
  const open = (item.parts ?? []).filter((part) => part.open).length
  if (open === 0) {
    return ""
  }
  return `with its ${countOf(open, "open sub-item")}, `
}

/**
 * Read a claimed item: whole from its source where the source reads comments, then through the
 * caller's reading. An item that cannot be quoted whole once its comments are in is blocked, with
 * its attempt given back.
 */
async function readClaimed(
  context: IntakeContext,
  claimed: IntakeRecord,
  item: WorkItem,
): Promise<IntakeStep> {
  const whole = await readWhole(context, claimed, item)
  let record = claimed
  if (whole !== item) {
    // The sub-items the item was read with are the ones it is closed with.
    record = { ...claimed, ...openPartKeys(whole) }
    await saveIntakeRecord(context.root, record)
  }
  const refusal = itemQuotationRefusal(whole)
  if (refusal !== undefined) {
    return await blockItem(context, attemptGivenBack(record), refusal)
  }
  return await settleReading(context, record, whole, await startReading(context, record, whole))
}

/** Tell the tracker the item was taken and mark it started; neither failure undoes the claim. */
async function claimOnTracker(
  context: IntakeContext,
  record: IntakeRecord,
  item: WorkItem,
): Promise<IntakeRecord> {
  const claimed = await commentedOnTracker(context, record, {
    target: item,
    what: "post that it was taken",
    text: TAKEN_COMMENT,
  })
  await toldTracker(context, item, "mark it started", (signal) =>
    context.source.mark(item, "started", signal),
  )
  return claimed
}

/**
 * Take `item`: save its claim before anything else, tell the tracker, then read it. `previous` is
 * the record of an earlier attempt; its attempts count only while the item is unchanged and its
 * reading was interrupted, and the tracker is told again only when that attempt was not an
 * interrupted reading. An item its source refuses, or one that cannot be quoted whole, is blocked
 * instead, with no attempt spent.
 */
async function takeItem(
  context: IntakeContext,
  item: WorkItem,
  previous?: IntakeRecord,
): Promise<IntakeStep> {
  const digest = itemDigest(item)
  let spent = 0
  if (previous?.state === "planning" && previous.digest === digest) {
    spent = previous.attempts
  }
  const claim: IntakeRecord = {
    source: context.kind,
    key: item.key,
    url: item.url,
    title: printableStart(item.title, MAX_INTAKE_TITLE_CHARACTERS),
    digest,
    state: "planning",
    attempts: spent,
    ...carriedFrom(previous),
  }
  const refusal = item.refusal ?? itemQuotationRefusal(item)
  if (refusal !== undefined) {
    return await blockItem(context, claim, refusal)
  }
  let record: IntakeRecord = { ...claim, attempts: spent + 1, ...openPartKeys(item) }
  await saveIntakeRecord(context.root, record)
  await tell(
    context,
    `Intake: took ${nameOf(context, item)} (${item.url}), ${partsClause(item)}one of the ${sourceSelection(context.config)}, and is reading it.`,
  )
  if (previous?.state !== "planning") {
    record = await claimOnTracker(context, record, item)
  }
  return await readClaimed(context, record, item)
}

export { MAX_READING_ATTEMPTS, takeItem }
