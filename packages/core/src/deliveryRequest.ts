/**
 * The pull or merge request a finished plan is delivered as: its title and body, the tracker item it
 * names, finding or opening it, and why nothing is published over a request the run already records.
 */
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import type { Checkpoint } from "./checkpointTypes.ts"
import { countOf } from "./countText.ts"
import { DeliveryFaultError } from "./deliveryFaultError.ts"
import { deliveryStep, type FaultScene } from "./deliveryFaults.ts"
import { assertRequestTarget } from "./deliveryLook.ts"
import type { DeliveryRecord } from "./deliveryRecord.ts"
import { closedRequestStop } from "./deliverySettlement.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { landedTaskLines } from "./factoryLanding.ts"
import { landingSubject } from "./factoryMerge.ts"
import type { FactoryDeps, FactoryExecutionState } from "./factoryTypes.ts"
import type { ChangeRequest, Forge, RequestDraft } from "./forge.ts"
import { unlessMissing } from "./fsPath.ts"
import { type PlanItem, planItem } from "./intakeStatus.ts"
import { postableText, postedCode, postedTitle } from "./intakeText.ts"
import { isIssueKey } from "./jiraApi.ts"
import { planTitlePattern } from "./patterns.ts"
import { planStatusPath } from "./planPaths.ts"
import { resolveTracker } from "./services.ts"
import type { FactoryConfig, Gate, Plan } from "./types.ts"
import { verificationScope } from "./verificationScope.ts"

/**
 * Longest request body sent, in characters: below GitHub's limit of 65,536 for a pull request's
 * body, so a plan with very many tasks still opens its request, its middle cut.
 */
const MAX_REQUEST_BODY_CHARACTERS = 60_000

/**
 * Longest list of the final gates a body holds, in characters: half the body, so the gates and the
 * closing line are never part of what a long body loses.
 */
const MAX_GATE_LINES_CHARACTERS = MAX_REQUEST_BODY_CHARACTERS / 2

/** What separates the sections of a body. */
const SECTION_BREAK = "\n\n"

/** The last line of every request body; like every comment, it does not name the tool. */
const OPENED_BY_RUN =
  "This request was opened by an automated run of the plan; it lands on the base branch when it is merged."

/** The plan's title, as its own STATUS.md heading states it, or its slug when the heading names none. */
async function planTitle(integrationWorktree: string, plan: Plan): Promise<string> {
  const status = await unlessMissing(
    readFile(planStatusPath(join(integrationWorktree, plan.relPath)), "utf8"),
  )
  return status?.match(planTitlePattern)?.groups?.title?.trim() || plan.slug
}

/** The tracker item a request names: where the work of its plan was asked for. */
type RequestItem = Pick<PlanItem, "source" | "key" | "url">

/**
 * The tracker item the plan of `deps` was read from, for its request to name. A record that
 * cannot be read is logged and the request is opened without the item: the reference is a courtesy
 * to its readers and never a reason to hold a finished plan back.
 */
async function requestItem(
  deps: Pick<FactoryDeps, "root" | "config" | "plan" | "log">,
): Promise<RequestItem | undefined> {
  try {
    const { source } = deps.config
    if (source === undefined) {
      return undefined
    }
    const { target } = await resolveTracker(deps, source)
    return await planItem(deps.root, target, deps.plan.slug)
  } catch (error) {
    deps.log(`the request names no tracker item: ${errorMessage(error)}`)
    return undefined
  }
}

/**
 * The request's title: the local landing's subject, followed by the Jira issue key of the plan's
 * item, which is how Jira links a pull or merge request to its issue. GitHub and GitLab link an
 * issue from the URL in the body, so their title stays the subject.
 */
function requestTitle(subject: string, item: RequestItem | undefined): string {
  if (item?.source === "jira" && isIssueKey(item.key)) {
    return `${subject} (${item.key})`
  }
  return subject
}

/**
 * What a request is written from: the finished plan, its settings and run, and the tracker item
 * the plan was read from, when a work source's intake took one.
 */
interface RequestInputs {
  readonly root: string
  readonly gates: readonly Gate[]
  readonly plan: Plan
  readonly config: FactoryConfig
  readonly state: Pick<
    FactoryExecutionState,
    "checkpoint" | "runnable" | "statuses" | "skipped" | "integrationWorktree" | "planBranch"
  >
  readonly item?: RequestItem | undefined
}

/** The tasks the plan landed, one line each, their titles in the form a title is posted in. */
function landedTasksSection(state: RequestInputs["state"]): string {
  const lines = landedTaskLines(state)
  if (lines === "") {
    return "- none"
  }
  return lines.split("\n").map(postedTitle).join("\n")
}

/**
 * The final gates that passed, one line each, a gate's name and its command each as code: a
 * command names packages, people and paths as a shell reads them, and inside a code span no forge
 * takes one for a name to notify or an issue to link. A command of several lines is posted as one.
 * Only whole lines are listed: past {@link MAX_GATE_LINES_CHARACTERS} the rest are counted, so no
 * cut ever opens a code span that nothing closes.
 */
function passedGateLines(root: string, gates: readonly Gate[]): string {
  const { request } = verificationScope(gates)
  if (gates.length === 0) {
    return request
  }
  const lines = gates.map(
    (gate) => `- ${postedCode(root, gate.name)}: ${postedCode(root, gate.command)}`,
  )
  const kept: string[] = []
  let length = 0
  for (const line of lines) {
    length += line.length + 1
    if (length > MAX_GATE_LINES_CHARACTERS) {
      kept.push(`- and ${countOf(lines.length - kept.length, "more gate")}`)
      break
    }
    kept.push(line)
  }
  return `${request}\n${kept.join("\n")}`
}

/**
 * The body of the request: the plan's title and slug, the tracker item it came from, the tasks it
 * landed, the gated tasks it skipped, the gates that passed, and who opened it, bounded by
 * {@link MAX_REQUEST_BODY_CHARACTERS}: a body too long loses the middle of what stands before the
 * gates. The plan's title and its tasks' are words a planning role wrote, so no name in them
 * notifies anyone and no reference in them links or closes anything. The item is named by its key
 * and URL, never by its title, and without a closing keyword: its tracker is told when every plan
 * of the item is complete.
 */
async function requestBody(inputs: RequestInputs): Promise<string> {
  const { root, plan, gates, state, item } = inputs
  const title = await planTitle(state.integrationWorktree, plan)
  const sections = [`Plan ${plan.slug}: ${postedTitle(title)}`]
  if (item !== undefined) {
    sections.push(postableText(root, `Tracker item: ${item.key} ${item.url}`))
  }
  sections.push(`Tasks landed:\n${landedTasksSection(state)}`)
  if (state.skipped.length > 0) {
    sections.push(`Gated tasks skipped:\n${state.skipped.map((id) => `- ${id}`).join("\n")}`)
  }
  const ending = [passedGateLines(root, gates), OPENED_BY_RUN].join(SECTION_BREAK)
  const room = MAX_REQUEST_BODY_CHARACTERS - ending.length - SECTION_BREAK.length
  return [excerpt(sections.join(SECTION_BREAK), room), ending].join(SECTION_BREAK)
}

/** The request a delivery opens: the plan branch against the base, titled and described as above. */
async function requestDraft(inputs: RequestInputs): Promise<RequestDraft> {
  const { plan, config, state, item } = inputs
  return {
    branch: state.planBranch,
    base: config.baseBranch,
    title: requestTitle(landingSubject(config.landStrategy, plan.slug), item),
    body: await requestBody(inputs),
    draft: config.delivery?.draft ?? false,
  }
}

/** A request and whether it was open before this delivery. */
interface DeliveredRequest {
  readonly request: ChangeRequest
  readonly existed: boolean
}

/**
 * The request the checkpoint records, as the forge has it now, or undefined when it records none.
 * A delivery reads it before it pushes anything: one that merged is never delivered a second time,
 * and one that was closed is replaced only after its close was told.
 */
function recordedRequest(
  forge: Forge,
  checkpoint: Pick<Checkpoint, "delivery">,
  signal: AbortSignal | undefined,
): Promise<ChangeRequest | undefined> {
  const recorded = checkpoint.delivery
  if (recorded === undefined) {
    return Promise.resolve(undefined)
  }
  return forge.readRequest(recorded.number, signal)
}

/** What a stopped delivery's report says besides its cause, and what the stop records. */
interface DeliveryStop {
  /** Where the run stopped, as the report's first words go on. */
  readonly situation: string
  /** What the stop leaves and what the next start does. */
  readonly kept: string
  /**
   * What the stop saw of the recorded request, which the record then says: true for the first sight
   * of its close, false for a merge, which a request closed before may have reached since. Absent
   * when the stop saw nothing of it.
   */
  readonly closed?: boolean
}

/** The words every stop during a delivery but a closed request's begins its report with. */
const WHILE_DELIVERING = " while delivering the plan"

/** The stop of a delivery a fault stopped, so a person knows nothing was merged and nothing is lost. */
const FAULT_STOP: DeliveryStop = {
  situation: WHILE_DELIVERING,
  kept: "the plan's completion is recorded on its branch and nothing was merged; running the plan again repeats the delivery",
}

/** The stop of a delivery whose recorded request is merged: the next start lands the plan. */
const MERGED_STOP: DeliveryStop = {
  closed: false,
  situation: WHILE_DELIVERING,
  kept: "the plan's completion is recorded on its branch and its delivery record is kept; the next start of the plan looks at that request and lands the plan from its merge",
}

/**
 * A delivery that published nothing because of what became of the request the run records: it is
 * merged, or it was closed and the record does not yet say that close was seen. The stop's cause
 * and its wording.
 */
interface Unpublished {
  readonly cause: string
  readonly stop: DeliveryStop
}

/**
 * Why nothing is published over the request the run records (`recorded`, as the forge has it now),
 * or undefined when the delivery goes on. A merged request is never delivered a second time. A
 * request closed without a merge is replaced by a new one only once the record says its close was
 * seen, which a look, a start of the stopped run and this stop each record: the first time the
 * close is seen the run stops and says so, whoever started it, so nobody gets a second request
 * they were not told about. A record an older version wrote does not say, which counts as not seen.
 */
function unpublished(
  forge: Forge,
  recorded: ChangeRequest | undefined,
  delivery: DeliveryRecord | undefined,
): Unpublished | undefined {
  if (recorded?.state === "merged") {
    return {
      cause: `this plan was delivered as ${forge.requestNoun} ${recorded.number}, which is merged, so nothing was pushed and no second request was opened`,
      stop: MERGED_STOP,
    }
  }
  if (recorded?.state !== "closed" || delivery === undefined || delivery.closed === true) {
    return undefined
  }
  // The report of the look that finds a request closed, word for word.
  const { cause, kept } = closedRequestStop(delivery)
  return { cause, stop: { situation: "", kept, closed: true } }
}

/** Check the destination before updating a branch that may already have a request. */
async function existingRequest(
  forge: Forge,
  recorded: ChangeRequest | undefined,
  scene: FaultScene,
  signal: AbortSignal | undefined,
): Promise<ChangeRequest | undefined> {
  let existing = recorded
  if (existing?.state !== "open") {
    existing = await deliveryStep("request", scene, () =>
      forge.findRequest(scene.branch, signal, scene.baseBranch),
    )
  }
  if (existing !== undefined) {
    assertRequestTarget(existing, scene.baseBranch)
  }
  return existing
}

/** Recheck a reused request after pushing. A create conflict may also return an existing request. */
async function findOrOpenRequest(
  forge: Forge,
  existing: ChangeRequest | undefined,
  draft: RequestDraft,
  { scene, signal }: { scene: FaultScene; signal: AbortSignal | undefined },
): Promise<DeliveredRequest> {
  const request = await deliveryStep("request", scene, () => {
    if (existing !== undefined) {
      return forge.readRequest(existing.number, signal)
    }
    return forge.openRequest(draft, signal)
  })
  assertRequestTarget(request, draft.base)
  if (request.state !== "open") {
    throw new DeliveryFaultError(
      `request ${request.number} was ${request.state} during delivery. Check the request before continuing`,
    )
  }
  return { request, existed: existing !== undefined }
}

export type { DeliveredRequest, DeliveryStop, Unpublished }
export {
  existingRequest,
  FAULT_STOP,
  findOrOpenRequest,
  MAX_REQUEST_BODY_CHARACTERS,
  recordedRequest,
  requestDraft,
  requestItem,
  unpublished,
}
