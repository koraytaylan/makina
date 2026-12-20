/** Taking one item: the claim saved before the tracker is told, its reading, and what the reading came to. */

import { trackerBackoffMs } from "./backoff.ts"
import { countOf } from "./countText.ts"
import { printableExcerpt, printableStart } from "./excerpt.ts"
import { HttpRequestError } from "./httpRequestError.ts"
import { continueReady } from "./intakeApprove.ts"
import { openReadingCard } from "./intakeCard.ts"
import { TAKEN_COMMENT } from "./intakeComments.ts"
import {
  blockItem,
  commentedOnce,
  type IntakeContext,
  itemFields,
  nameOf,
  tell,
  toldTracker,
} from "./intakeContext.ts"
import type { PreparedItem } from "./intakeDependencies.ts"
import { blockDeclined, postFindings } from "./intakeFindings.ts"
import { leftReasonsOf } from "./intakeLeftReasons.ts"
import { saveIntakeRecord } from "./intakeRecord.ts"
import {
  type IntakeRecord,
  type IntakeRetry,
  MAX_INTAKE_CAUSE_CHARACTERS,
  MAX_INTAKE_TITLE_CHARACTERS,
} from "./intakeRecordShape.ts"
import { intakeRetryTime, itemDigest, leftOutNotice } from "./intakeText.ts"
import type { IntakeStep } from "./intakeTypes.ts"
import { itemQuotationRefusal } from "./itemQuotation.ts"
import type { ItemReadingOutcome, LeftOut } from "./itemReadingTypes.ts"
import { sourceSelection } from "./sourceSelection.ts"
import { ItemRetrievalError, type WorkItem } from "./workSource.ts"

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

/** A failed comment read keeps the new claim but counts failures from the previous retry. */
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
  const card = openReadingCard(context, whole)
  try {
    return await context.read({
      sessionId,
      source: context.source.name,
      item: whole,
      onPhase: (phase) => {
        log(`intake reading of item ${whole.key}: ${phase?.phase ?? "ended"}`)
        card.phase(phase)
      },
      onReader: card.reader,
      signal,
    })
  } catch (error) {
    const deterministic = error instanceof HttpRequestError && error.kind === "malformed"
    if (!(signal.aborted || deterministic)) {
      await saveIntakeRecord(context.root, attemptGivenBack(record))
    }
    throw error
  } finally {
    await card.end()
  }
}

/**
 * The sub-items a reading works and the ones it left out, as the record keeps them: the worked ones
 * are the ones the item is closed with, and the record holds no `left` when none was left out.
 */
function workedAndLeft(
  record: IntakeRecord,
  left: readonly LeftOut[],
  item: WorkItem,
): Pick<IntakeRecord, "parts" | "left" | "leftReasons"> {
  const keys = left.map((entry) => entry.key)
  const parts = (record.parts ?? []).filter((key) => !keys.includes(key))
  return {
    ...(parts.length > 0 && { parts }),
    ...(left.length > 0 && { left: keys, leftReasons: leftReasonsOf(left, item.parts) }),
  }
}

async function markStarted(context: IntakeContext, item: WorkItem): Promise<void> {
  await toldTracker(context, item, "mark it started", (signal) =>
    context.source.mark(item, "started", signal),
  )
}

/**
 * A Jira transition can remove the ticket from the JQL required for a retry. Attempt it only
 * when saving a new ready branch, after the record can resume directly at approval.
 */
async function recordReady(
  context: IntakeContext,
  record: IntakeRecord,
  ready: Extract<ItemReadingOutcome, { kind: "ready" }>,
  item: WorkItem,
): Promise<IntakeStep> {
  const { reading } = ready
  const saved: IntakeRecord = {
    ...itemFields(record),
    ...workedAndLeft(record, reading.left, item),
    state: "ready",
    branch: ready.branch,
    read: true,
  }
  await saveIntakeRecord(context.root, saved)
  if (saved.source === "jira") {
    await markStarted(context, item)
  }
  const posted = await postFindings(context, saved, ready, item)
  const name = nameOf(context, record)
  await tell(
    context,
    `Intake: ${name} was read into ${ready.branch} as ${ready.plan}: ${countOf(reading.tasks.length, "task")}.${leftOutNotice(reading.left)}`,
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
  context.signal.throwIfAborted()
  if (outcome.kind === "stopped") {
    throw new Error(`intake reading of item ${item.key} stopped: ${outcome.cause}`)
  }
  if (outcome.kind === "declined") {
    return await blockDeclined(context, record, item, outcome)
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
  partsRetry: IntakeRetry | undefined,
): Promise<IntakeStep> {
  const { source, signal } = context
  let whole = item
  if (source.read !== undefined) {
    try {
      whole = await source.read(item, claimed.posted ?? [], signal)
    } catch (error) {
      signal.throwIfAborted()
      const refunded = attemptGivenBack(claimed)
      if (error instanceof ItemRetrievalError) {
        const retry = await deferItem(context, item, { ...refunded, partsRetry }, error)
        return { kind: "deferred", item, retry }
      }
      if (!(error instanceof HttpRequestError && error.kind === "malformed")) {
        await saveIntakeRecord(context.root, refunded)
      }
      throw error
    }
  }
  let record = claimed
  if (whole !== item) {
    // The sub-items the item was read with are the ones it is closed with.
    const { parts: _stale, ...base } = claimed
    record = { ...base, ...openPartKeys(whole) }
    await saveIntakeRecord(context.root, record)
  }
  const refusal = itemQuotationRefusal(whole)
  if (refusal !== undefined) {
    return await blockItem(context, attemptGivenBack(record), refusal)
  }
  return await settleReading(context, record, whole, await startReading(context, record, whole))
}

/**
 * Post the claim once, skipping even an older record without a comment digest when it already
 * spent a reading attempt. Jira's start transition waits for the ready branch.
 */
async function claimOnTracker(
  context: IntakeContext,
  record: IntakeRecord,
  item: WorkItem,
  previous: IntakeRecord | undefined,
): Promise<IntakeRecord> {
  let claimed = record
  if (previous === undefined || previous.attempts === 0) {
    claimed = await commentedOnce(context, record, {
      target: item,
      what: "post that it was taken",
      text: TAKEN_COMMENT,
    })
  }
  if (record.source !== "jira") {
    await markStarted(context, item)
  }
  return claimed
}

/** A new record starts with no reading attempts, even when the first retrieval is deferred. */
function itemRecord(context: IntakeContext, item: WorkItem): IntakeRecord {
  return {
    ...context.source.target,
    key: item.key,
    url: item.url,
    title: printableStart(item.title, MAX_INTAKE_TITLE_CHARACTERS),
    digest: itemDigest(item),
    state: "planning",
    attempts: 0,
  }
}

/**
 * Take `item`: save its claim before anything else, tell the tracker, then read it. `previous` is
 * the record of an earlier attempt; its attempts count only while the item is unchanged and its
 * reading was interrupted, and the tracker is told again only when that attempt was not an
 * interrupted reading. The item is told it was taken once, and never when `previous` spent a
 * reading attempt (`claimOnTracker`). An item its source refuses, or one that cannot be quoted
 * whole, is blocked instead, with no attempt spent.
 */
async function takeItem(
  context: IntakeContext,
  { item, refusal, cycleCheck }: PreparedItem,
  previous?: IntakeRecord,
): Promise<IntakeStep> {
  context.signal.throwIfAborted()
  const claim = { ...itemRecord(context, item), ...carriedFrom(previous) }
  if (previous?.state === "planning" && previous.digest === claim.digest) {
    claim.attempts = previous.attempts
  }
  if (refusal !== undefined) {
    return await blockItem(
      context,
      { ...claim, ...(cycleCheck !== undefined && { cycleCheck }) },
      refusal,
    )
  }
  let record: IntakeRecord = { ...claim, attempts: claim.attempts + 1, ...openPartKeys(item) }
  await saveIntakeRecord(context.root, record)
  await tell(
    context,
    `Intake: took ${nameOf(context, item)} (${item.url}), ${partsClause(item)}one of the ${sourceSelection(context.config)}, and is reading it.`,
  )
  if (previous?.state !== "planning") {
    record = await claimOnTracker(context, record, item, previous)
  }
  return await readClaimed(context, record, item, previous?.partsRetry)
}

export { deferItem, MAX_READING_ATTEMPTS, takeItem }
