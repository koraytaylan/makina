/**
 * The plan, implement and repair command runs of the second host. Each starts its workflow through
 * the direct workflows the core bound (directBinding.ts), with no model turn, and returns one line
 * once the work is admitted or refused; the work runs detached, and its outcome arrives as the
 * run's summary. Each needs the main session's id, which the progress band, the role model
 * inheritance and the report all name.
 */

import {
  IMPLEMENT_COMMAND_NAME,
  PLAN_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
} from "../commandText.ts"
import { compareCodeUnits } from "../compare.ts"
import { checkoutRoot, loadDashboardPlans } from "../dashboard.ts"
import { runRefusal } from "../dashboardRun.ts"
import { errorMessage, refusalReason } from "../errorMessage.ts"
import { parsePlanNumber } from "../planNumbers.ts"
import { loadRunTarget } from "../pluginAdmission.ts"
import type { MakinaToolResult } from "../pluginContract.ts"
import type { PlanStatus } from "../types.ts"
import { commandUsage } from "./commandCatalog.ts"
import { CommandRefusal } from "./commandRefusal.ts"
import type { CommandContext } from "./commandSupport.ts"
import { boundDirectWorkflows } from "./directBinding.ts"
import { askThroughMod } from "./planQuestions.ts"

/** The commands this module runs, whose core commands the engine does not register. */
const DIRECT_COMMAND_NAMES: ReadonlySet<string> = new Set([
  PLAN_COMMAND_NAME,
  IMPLEMENT_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
])

/**
 * The main session's id.
 * @throws {CommandRefusal} When the host reported none, since nothing could report back to it.
 */
function requireSessionId(context: CommandContext, name: string): string {
  if (context.sessionId === undefined) {
    throw new CommandRefusal(
      "command-failed",
      `/${name} needs the main chat's session id, which Claude Code did not report; nothing was started`,
    )
  }
  return context.sessionId
}

/**
 * The start's reply: `line` once the start admitted its background work, or the start's own text for
 * any other outcome it reports (such as an automatic repair it handed the start to).
 * @throws {CommandRefusal} With the start's own text when it was refused.
 */
function startedLine(result: MakinaToolResult, line = result.content): string {
  if (result.failed === true) {
    throw new CommandRefusal("command-failed", result.content)
  }
  if (result.started === true) {
    return line
  }
  return result.content
}

/** The one line of an admitted implementation run: the plan, and the command that stops it at once. */
function implementingLine(slug: string): string {
  const stopTarget = parsePlanNumber(slug) ?? slug
  return `Implementing ${slug}; /${STOP_PLAN_COMMAND_TEXT.name} ${stopTarget} stops it.`
}

/** Starts host-driven planning of the objective; its decisions are asked through the mod. */
async function runPlan(args: string, context: CommandContext): Promise<string> {
  const objective = args.trim()
  if (objective === "") {
    throw new CommandRefusal("invalid-arguments", `Usage: ${commandUsage(PLAN_COMMAND_NAME)}`)
  }
  const sessionId = requireSessionId(context, PLAN_COMMAND_NAME)
  return startedLine(
    await boundDirectWorkflows().startPlanning({ sessionId, objective, ask: askThroughMod }),
  )
}

/** The plan status a plan's own record states once its implementation is complete. */
const COMPLETED_PLAN_STATUS: PlanStatus = "completed"

/** The refusal of a bare /makina-implement when no plan waits to be implemented. */
const NO_WAITING_PLAN_TEXT = "No approved plan is waiting to be implemented; nothing was started."

/**
 * The published plans a bare /makina-implement may start, in plan-number order: the plans the
 * dashboard would let a person run (not a proposal, not landed, not live or stopping, not behind an
 * unverified lock) whose own record does not already state them completed.
 */
async function implementCandidates(root: string): Promise<string[]> {
  const plans = await loadDashboardPlans(root)
  return plans
    .filter((plan) => runRefusal(plan) === undefined && plan.status !== COMPLETED_PLAN_STATUS)
    .map((plan) => plan.slug)
    .sort(compareCodeUnits)
}

/**
 * The plan a bare /makina-implement starts: the one plan waiting to be implemented.
 * @throws {CommandRefusal} When no plan waits, or several do, naming them.
 */
async function waitingPlan(root: string): Promise<string> {
  const candidates = await implementCandidates(root)
  const [only] = candidates
  if (only === undefined) {
    throw new CommandRefusal("command-failed", NO_WAITING_PLAN_TEXT)
  }
  if (candidates.length > 1) {
    throw new CommandRefusal(
      "invalid-arguments",
      `Several approved plans are waiting to be implemented: ${candidates.join(", ")}; name one with ${commandUsage(IMPLEMENT_COMMAND_NAME)}.`,
    )
  }
  return only
}

/**
 * The mod's request for the plans a bare /makina-implement may start, one slug per line in
 * plan-number order, so an interactive session can ask which one to start.
 */
async function implementChoicesReply(context: CommandContext): Promise<string> {
  return (await implementCandidates(await checkoutRoot(context.projectDir))).join("\n")
}

/**
 * The slug of the plan an implementation would run, checked read-only (path, settings, publication
 * and the plan itself).
 * @throws {CommandRefusal} Naming the cause, when the target cannot be loaded.
 */
async function runTargetSlug(root: string, plan: string): Promise<string> {
  const loaded = await loadRunTarget(root, plan).then(
    (target): { readonly slug: string } | { readonly refused: string } => ({
      slug: target.plan.slug,
    }),
    (error: unknown) => ({
      refused: `Makina implementation refused: ${refusalReason(errorMessage(error))}`,
    }),
  )
  if ("refused" in loaded) {
    throw new CommandRefusal("command-failed", loaded.refused)
  }
  return loaded.slug
}

/**
 * Starts the implementation run of one published plan, or bare, of the one plan waiting to be
 * implemented. The plan is checked read-only first (path, settings, publication and the plan
 * itself), so a refused target starts nothing.
 */
async function runImplement(args: string, context: CommandContext): Promise<string> {
  const sessionId = requireSessionId(context, IMPLEMENT_COMMAND_NAME)
  const direct = boundDirectWorkflows()
  const root = await checkoutRoot(context.projectDir)
  const plan = args.trim() || (await waitingPlan(root))
  const slug = await runTargetSlug(root, plan)
  return startedLine(await direct.startImplementation({ sessionId, plan }), implementingLine(slug))
}

/**
 * Starts a repair of the named plans, or of every plan with an unfinished run when none is named,
 * and answers one line naming what it repairs.
 */
async function runRepair(args: string, context: CommandContext): Promise<string> {
  const sessionId = requireSessionId(context, REPAIR_COMMAND_NAME)
  const target = args.trim()
  const scope = target || "every plan with an unfinished run"
  return startedLine(
    await boundDirectWorkflows().startRepair({ sessionId, target }),
    `Repairing ${scope}; its verified outcome arrives as a summary.`,
  )
}

export { DIRECT_COMMAND_NAMES, implementChoicesReply, runImplement, runPlan, runRepair }
