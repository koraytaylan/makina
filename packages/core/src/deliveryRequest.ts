/**
 * The pull or merge request a finished plan is delivered as: its title and body, the tracker item it
 * names, and finding or opening it.
 */
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import type { Checkpoint } from "./checkpointTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { landedTaskLines } from "./factoryLanding.ts"
import { gateLines, landingSubject } from "./factoryMerge.ts"
import type { FactoryDeps, FactoryExecutionState } from "./factoryTypes.ts"
import type { ChangeRequest, Forge, RequestDraft } from "./forge.ts"
import { unlessMissing } from "./fsPath.ts"
import { type PlanItem, planItem } from "./intakeStatus.ts"
import { postableText } from "./intakeText.ts"
import { isIssueKey } from "./jiraApi.ts"
import { planTitlePattern } from "./patterns.ts"
import { finalSweepChecks } from "./planChecks.ts"
import { planStatusPath } from "./planPaths.ts"
import type { FactoryConfig, Plan } from "./types.ts"

/**
 * Longest request body sent, in characters: below GitHub's limit of 65,536 for a pull request's
 * body, so a plan with very many tasks still opens its request, its middle cut.
 */
const MAX_REQUEST_BODY_CHARACTERS = 60_000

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
 * The tracker item the plan of `deps` was planned from, for its request to name. A record that
 * cannot be read is logged and the request is opened without the item: the reference is a courtesy
 * to its readers and never a reason to hold a finished plan back.
 */
async function requestItem(
  deps: Pick<FactoryDeps, "root" | "config" | "plan" | "log">,
): Promise<RequestItem | undefined> {
  try {
    return await planItem(deps.root, deps.config, deps.plan.slug)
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
 * the plan was planned from, when a work source's intake took one.
 */
interface RequestInputs {
  readonly root: string
  readonly plan: Plan
  readonly config: FactoryConfig
  readonly state: Pick<
    FactoryExecutionState,
    "checkpoint" | "runnable" | "statuses" | "skipped" | "integrationWorktree" | "planBranch"
  >
  readonly item?: RequestItem | undefined
}

/**
 * The body of the request: the plan's title and slug, the tracker item it came from, the tasks it
 * landed, the gated tasks it skipped, the gates that passed, and who opened it, bounded by
 * {@link MAX_REQUEST_BODY_CHARACTERS}. The item is named by its key and URL, never by its title,
 * and without a closing keyword: its tracker is told when every plan of the item is complete.
 */
async function requestBody(inputs: RequestInputs): Promise<string> {
  const { root, plan, config, state, item } = inputs
  const title = await planTitle(state.integrationWorktree, plan)
  const sections = [`Plan ${plan.slug}: ${title}`]
  if (item !== undefined) {
    sections.push(postableText(root, `Tracker item: ${item.key} ${item.url}`))
  }
  sections.push(`Tasks landed:\n${landedTaskLines(state) || "- none"}`)
  if (state.skipped.length > 0) {
    sections.push(`Gated tasks skipped:\n${state.skipped.map((id) => `- ${id}`).join("\n")}`)
  }
  const { gates } = finalSweepChecks(plan, config)
  sections.push(`Final plan gates passed:\n${gateLines(gates) || "- none declared"}`)
  sections.push(OPENED_BY_RUN)
  return excerpt(sections.join("\n\n"), MAX_REQUEST_BODY_CHARACTERS)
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
 * The open request of the plan branch: the one the checkpoint records while it is still open, else
 * the open one the forge has for the branch, else a new one. A recorded request that was closed
 * or merged is never reused.
 */
async function findOrOpenRequest(
  forge: Forge,
  checkpoint: Pick<Checkpoint, "delivery">,
  draft: RequestDraft,
  signal: AbortSignal | undefined,
): Promise<DeliveredRequest> {
  const recorded = checkpoint.delivery
  if (recorded !== undefined) {
    const request = await forge.readRequest(recorded.number, signal)
    if (request.state === "open") {
      return { request, existed: true }
    }
  }
  const found = await forge.findRequest(draft.branch, signal)
  if (found !== undefined) {
    return { request: found, existed: true }
  }
  return { request: await forge.openRequest(draft, signal), existed: false }
}

export type { DeliveredRequest }
export { findOrOpenRequest, MAX_REQUEST_BODY_CHARACTERS, requestDraft, requestItem }
