/** The pull or merge request a finished plan is delivered as: its title and body, and finding or opening it. */
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import type { Checkpoint } from "./checkpointTypes.ts"
import { excerpt } from "./excerpt.ts"
import { landedTaskLines } from "./factoryLanding.ts"
import { gateLines, landingSubject } from "./factoryMerge.ts"
import type { FactoryExecutionState } from "./factoryTypes.ts"
import type { ChangeRequest, Forge, RequestDraft } from "./forge.ts"
import { unlessMissing } from "./fsPath.ts"
import { planTitlePattern } from "./patterns.ts"
import { finalSweepChecks } from "./planChecks.ts"
import { planStatusPath } from "./planPaths.ts"
import type { FactoryConfig, Plan } from "./types.ts"

/**
 * Longest request body sent, in characters: below GitHub's limit of 65,536 for a pull request's
 * body, so a plan with very many tasks still opens its request, its middle cut.
 */
const MAX_REQUEST_BODY_CHARACTERS = 60_000

/** The last line of every request body. */
const OPENED_BY_MAKINA =
  "This request was opened by makina; it lands on the base branch when it is merged."

/** The plan's title, as its own STATUS.md heading states it, or its slug when the heading names none. */
async function planTitle(integrationWorktree: string, plan: Plan): Promise<string> {
  const status = await unlessMissing(
    readFile(planStatusPath(join(integrationWorktree, plan.relPath)), "utf8"),
  )
  return status?.match(planTitlePattern)?.groups?.title?.trim() || plan.slug
}

/**
 * The body of the request: the plan's title and slug, the tasks it landed, the gated tasks it
 * skipped, the gates that passed, and who opened it, bounded by {@link MAX_REQUEST_BODY_CHARACTERS}.
 */
async function requestBody(
  plan: Plan,
  config: FactoryConfig,
  state: Pick<
    FactoryExecutionState,
    "checkpoint" | "runnable" | "statuses" | "skipped" | "integrationWorktree"
  >,
): Promise<string> {
  const title = await planTitle(state.integrationWorktree, plan)
  const sections = [
    `Plan ${plan.slug}: ${title}`,
    `Tasks landed:\n${landedTaskLines(state) || "- none"}`,
  ]
  if (state.skipped.length > 0) {
    sections.push(`Gated tasks skipped:\n${state.skipped.map((id) => `- ${id}`).join("\n")}`)
  }
  const { gates } = finalSweepChecks(plan, config)
  sections.push(`Final plan gates passed:\n${gateLines(gates) || "- none declared"}`)
  sections.push(OPENED_BY_MAKINA)
  return excerpt(sections.join("\n\n"), MAX_REQUEST_BODY_CHARACTERS)
}

/** The request a delivery opens: the local landing's subject as its title, the plan branch against the base. */
async function requestDraft(
  plan: Plan,
  config: FactoryConfig,
  state: Pick<
    FactoryExecutionState,
    "checkpoint" | "runnable" | "statuses" | "skipped" | "integrationWorktree" | "planBranch"
  >,
): Promise<RequestDraft> {
  return {
    branch: state.planBranch,
    base: config.baseBranch,
    title: landingSubject(config.landStrategy, plan.slug),
    body: await requestBody(plan, config, state),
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
export { findOrOpenRequest, MAX_REQUEST_BODY_CHARACTERS, requestDraft }
