/** Taking one item: the claim saved before the tracker is told, its planning, and what the planning came to. */

import { countOf } from "./countText.ts"
import { printableStart } from "./excerpt.ts"
import { continueReady } from "./intakeApprove.ts"
import { type AnsweredDecision, readyComment, TAKEN_COMMENT } from "./intakeComments.ts"
import {
  blockItem,
  type IntakeContext,
  itemFields,
  nameOf,
  tell,
  toldTracker,
} from "./intakeContext.ts"
import { saveIntakeRecord } from "./intakeRecord.ts"
import { type IntakeRecord, MAX_INTAKE_TITLE_CHARACTERS } from "./intakeRecordShape.ts"
import {
  intakeObjective,
  intakeReference,
  itemDigest,
  postableText,
  postedRoleText,
  quotationRefusal,
} from "./intakeText.ts"
import type { IntakeStep } from "./intakeTypes.ts"
import type { PlanningAsk } from "./planningDirect.ts"
import { type DirectPlanningOutcome, recommendedOption } from "./planningDirectEnding.ts"
import { listPlanningRecords } from "./planningRecords.ts"
import { sourceSelection } from "./sourceSelection.ts"
import type { WorkItem } from "./workSource.ts"

/** Planning attempts one version of an item gets before an interrupted planning blocks it. */
const MAX_PLANNING_ATTEMPTS = 2

/** The answer intake gives a decision: the option discovery recommended, as `runDirectPlanning` compares it. */
function recommendedAnswer(question: AnsweredDecision["question"]): string {
  return recommendedOption(question) ?? ""
}

/** An ask that answers every decision with its recommended option and remembers what it answered. */
function recommendingAsk(answered: AnsweredDecision[]): PlanningAsk {
  return (questions) => {
    const answers = questions.map(recommendedAnswer)
    answered.push(...questions.map((question, index) => ({ question, answer: answers[index] })))
    return Promise.resolve(answers)
  }
}

/**
 * Plan the item through the caller's planning. A start the planner refused gives its attempt back
 * and rethrows, so the item is planned again on a later step.
 */
async function planItem(
  context: IntakeContext,
  record: IntakeRecord,
  item: WorkItem,
  answered: AnsweredDecision[],
): Promise<DirectPlanningOutcome> {
  const { log, sessionId, signal } = context
  try {
    return await context.plan({
      sessionId,
      objective: intakeObjective(context.source.name, item),
      reference: intakeReference(context.source.name, item),
      ask: recommendingAsk(answered),
      onPhase: (phase) => log(`intake planning of item ${item.key}: ${phase?.phase ?? "ended"}`),
      signal,
    })
  } catch (error) {
    if (!signal.aborted) {
      await saveIntakeRecord(context.root, { ...record, attempts: record.attempts - 1 })
    }
    throw error
  }
}

/**
 * `answered` as a comment holds it: each decision's question and its answer are a planning role's
 * words, so each is put in the form that lets no name in it notify anyone and no reference in it
 * link another item.
 */
function postedDecisions(root: string, answered: readonly AnsweredDecision[]): AnsweredDecision[] {
  return answered.map(({ question, answer }) => ({
    question: { ...question, question: postedRoleText(root, question.question) },
    answer: postedRoleText(root, answer),
  }))
}

/**
 * Record the ready branch, tell the item what was decided and what follows, then go on to approval.
 * Only the role's words in the comment take the role's form ({@link postedDecisions}): the branch
 * and the plans are names the host made and a person copies, so they are posted byte for byte, in
 * the host's own form.
 */
async function recordReady(
  context: IntakeContext,
  record: IntakeRecord,
  branch: string,
  answered: readonly AnsweredDecision[],
): Promise<IntakeStep> {
  const ready: IntakeRecord = { ...itemFields(record), state: "ready", branch }
  await saveIntakeRecord(context.root, ready)
  const planning = (await listPlanningRecords(context.root)).find(
    (candidate) => candidate.branch === branch,
  )
  const plans = planning?.plans.map((plan) => plan.slug) ?? []
  const item = { key: record.key, title: record.title }
  const decisions = postedDecisions(context.root, answered)
  const comment = postableText(
    context.root,
    readyComment(branch, plans, decisions, context.automatic),
  )
  await toldTracker(context, item, "post its plan", (signal) =>
    context.source.comment({ ...item, body: "", url: record.url }, comment, signal),
  )
  await tell(context, `Intake: ${nameOf(context, item)} is planned on ${branch}.`)
  return await continueReady(context, ready)
}

/**
 * Plan a claimed item and settle what the planning came to: a ready branch goes on to approval, an
 * ending without one blocks the item, and a stop leaves the record in planning for a later step.
 */
async function planClaimed(
  context: IntakeContext,
  record: IntakeRecord,
  item: WorkItem,
): Promise<IntakeStep> {
  const answered: AnsweredDecision[] = []
  const outcome = await planItem(context, record, item, answered)
  if (outcome.kind === "ready") {
    return await recordReady(context, record, outcome.branch, answered)
  }
  if (outcome.kind === "stopped") {
    context.signal.throwIfAborted()
    throw new Error(`intake planning of item ${item.key} stopped: ${outcome.cause}`)
  }
  // The cause of a planning that made no branch may be a planning role's own words.
  return await blockItem(context, record, `planning ${outcome.kind}: ${outcome.cause}`, "role")
}

/**
 * Take `item`: save its claim before anything else, tell the tracker, then plan it. `previous` is
 * the record of an earlier attempt; its attempts count only while the item is unchanged, and the
 * tracker is told again only when that attempt was not an interrupted planning. An item its source
 * refuses, or one that cannot be quoted whole, is blocked instead, with no attempt spent.
 */
async function takeItem(
  context: IntakeContext,
  item: WorkItem,
  previous?: IntakeRecord,
): Promise<IntakeStep> {
  const digest = itemDigest(item)
  let spent = 0
  if (previous?.digest === digest) {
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
  }
  const refusal = item.refusal ?? quotationRefusal(context.source.name, item)
  if (refusal !== undefined) {
    return await blockItem(context, claim, refusal)
  }
  const record = { ...claim, attempts: spent + 1, ...openPartKeys(item) }
  await saveIntakeRecord(context.root, record)
  await tell(
    context,
    `Intake: took ${nameOf(context, item)} (${item.url}), ${partsClause(item)}one of the ${sourceSelection(context.config)}, and is planning it.`,
  )
  if (previous?.state !== "planning") {
    await claimOnTracker(context, item)
  }
  return await planClaimed(context, record, item)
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

/** Tell the tracker the item was taken and mark it started; neither failure undoes the claim. */
async function claimOnTracker(context: IntakeContext, item: WorkItem): Promise<void> {
  await toldTracker(context, item, "post that it was taken", (signal) =>
    context.source.comment(item, TAKEN_COMMENT, signal),
  )
  await toldTracker(context, item, "mark it started", (signal) =>
    context.source.mark(item, "started", signal),
  )
}

/**
 * Plan again an item whose planning was interrupted, while its attempts are under the cap, from the
 * item as the tracker holds it now; an item the tracker no longer admits, or past the cap, is blocked.
 */
async function retakeInterrupted(
  context: IntakeContext,
  record: IntakeRecord,
): Promise<IntakeStep> {
  const items = await context.source.items(context.signal)
  const item = items.find((candidate) => candidate.key === record.key)
  if (item === undefined) {
    return await blockItem(
      context,
      record,
      `its planning was interrupted and it is no longer among the open ${sourceSelection(context.config)}`,
    )
  }
  if (itemDigest(item) === record.digest && record.attempts >= MAX_PLANNING_ATTEMPTS) {
    return await blockItem(
      context,
      record,
      `its planning was interrupted ${record.attempts} times without settling`,
    )
  }
  return await takeItem(context, item, record)
}

export { MAX_PLANNING_ATTEMPTS, retakeInterrupted, takeItem }
