/**
 * The dashboard pane's plan rows on the engine's side: one row per plan of the dashboard data, the
 * digest that names a whole list, and the latest list kept for the mod's page requests. A page is
 * served from that list with no disk read, so the mod's pages of one read all show the same plans.
 */

import {
  dependencyViews,
  needsText,
  type PlanDependencyView,
  unblocksText,
} from "@makina/core/dashboardDependencies.ts"
import {
  canRequestStop,
  executionMayBeLive,
  offeredForImplementation,
} from "@makina/core/dashboardRun.ts"
import { type DashboardPlan, RUN_STATE_LABELS } from "@makina/core/dashboardTypes.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { normalizePlanStatus } from "@makina/core/planStatus.ts"
import { formatDuration } from "@makina/core/progress.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { formatTokenTotal } from "@makina/core/tokenUsage.ts"
import { MAX_COMMAND_TEXT_CHARS } from "./bridgeProtocol.ts"
import { planCauses, SUMMARY_SEPARATOR } from "./dashboardSummary.ts"
import {
  PANE_DIGEST_CHARACTERS,
  PANE_FIELD_CHARACTERS,
  PANE_REASON_CHARACTERS,
  paneText,
} from "./paneFields.ts"
import {
  encodePanePlanPage,
  type LivePlanMetrics,
  MAX_LIVE_PLAN_METRICS,
  type PanePlan,
  type PanePlanAction,
  type PanePlanState,
  type PlanMetrics,
  parsePanePlansRequest,
} from "./panePlanModel.ts"
import { replyPageEnd } from "./replyPage.ts"

/** The registry name the latest plan rows live under. */
const PANE_PLANS_REGISTRY_NAME = "claude-pane-plans"

/** The execution label of a plan no run was observed for. */
const NOT_STARTED = "not started"

/** The dash the dashboard shows for a plan with no progress line. */
const NO_PROGRESS = "—"

/** The rows one list of plans holds and the digest that names them, kept while the mod pages them. */
interface PanePlanList {
  digest: string
  rows: readonly PanePlan[]
}

/** The executions whose plan no press starts (landed, or in review), so its dependencies block nothing. */
const SETTLED_EXECUTIONS: ReadonlySet<DashboardPlan["execution"]> = new Set([
  RUN_STATE_LABELS.landed,
  RUN_STATE_LABELS.review,
])

/** The state a plan's run shows as, for every run the dashboard observed. */
const RUN_PLAN_STATES: Readonly<
  Record<Exclude<DashboardPlan["execution"], typeof NOT_STARTED>, PanePlanState>
> = {
  running: "running",
  repairing: "running",
  starting: "running",
  "stop requested": "stopping",
  complete: "done",
  failed: "failed",
  interrupted: "failed",
  stopped: "stopped",
  "in review": "review",
  "lock unverified": "unknown",
  unreadable: "unknown",
}

/** The state of a plan with no run: a proposal awaits approval once authored, else its own record says. */
function restingState(plan: DashboardPlan): PanePlanState {
  if (plan.staged) {
    if (plan.planningAuthoring) {
      return "waiting"
    }
    return "pending"
  }
  const status = normalizePlanStatus(plan.status)
  if (status === "completed") {
    return "done"
  }
  if (status === "failed") {
    return "failed"
  }
  return "waiting"
}

/** A plan's state; unreadable host records outweigh any run or status they might otherwise show. */
function planState(plan: DashboardPlan): PanePlanState {
  if (
    plan.checkpointError !== undefined ||
    plan.readError !== undefined ||
    plan.invalidRecord === true
  ) {
    return "unknown"
  }
  if (plan.execution === NOT_STARTED) {
    return restingState(plan)
  }
  return RUN_PLAN_STATES[plan.execution]
}

/** A plan's status column: its run's label once a run was observed, else its own status. */
function statusLabel(plan: DashboardPlan): string {
  if (plan.execution === NOT_STARTED) {
    return plan.status
  }
  return plan.execution
}

/**
 * What a press on a plan's row may run: a stop while the dashboard would let a person stop it, else a
 * start, or a resume of an observed run, exactly when auto mode would offer it, unless
 * its dependencies keep it from starting, which a press only explains. A plan in review offers
 * nothing: its row's note names the request whose merge it awaits.
 */
function planAction(plan: DashboardPlan): PanePlanAction | undefined {
  if (canRequestStop(plan)) {
    return "stop"
  }
  // A blocked plan is explained whatever its other state would offer: a landed or completed
  // plan still cannot start again, and a press only names why.
  if (plan.dependencyBlockers !== undefined && !SETTLED_EXECUTIONS.has(plan.execution)) {
    return "blocked"
  }
  if (!offeredForImplementation(plan)) {
    return undefined
  }
  if (plan.execution === NOT_STARTED) {
    return "start"
  }
  return "resume"
}

/**
 * A plan row's action, with why its dependencies block it for a blocked one. A slug the pane bound cut
 * names no plan a command could find, so its row has no action.
 */
function actionFields(plan: DashboardPlan, slug: string): Pick<PanePlan, "action" | "blocked"> {
  const action = planAction(plan)
  if (action === undefined || slug !== plan.slug) {
    return {}
  }
  if (action !== "blocked") {
    return { action }
  }
  const blockers = plan.dependencyBlockers ?? []
  return {
    action,
    blocked: paneText(`${slug} cannot start yet: ${blockers.join("; ")}`, PANE_REASON_CHARACTERS),
  }
}

/** One short field of a plan row. */
function field(text: string): string {
  return paneText(text, PANE_FIELD_CHARACTERS)
}

/** A plan's dependency fields: what it needs and what still waits on it, each present only when it has any. */
function dependencyFields(view?: PlanDependencyView): Pick<PanePlan, "needs" | "frees"> {
  return {
    ...(view !== undefined && view.needs.length > 0 && { needs: paneText(needsText(view.needs)) }),
    ...(view !== undefined &&
      view.unblocks.length > 0 && { frees: paneText(unblocksText(view.unblocks)) }),
  }
}

/** One plan's row: its state, name and status, then what else the dashboard knows of it. */
function planRow(plan: DashboardPlan, view?: PlanDependencyView): PanePlan {
  const causes = planCauses(plan)
  const slug = paneText(plan.slug)
  return {
    state: planState(plan),
    slug,
    ...(plan.title !== plan.slug && { title: paneText(plan.title) }),
    status: field(statusLabel(plan)),
    ...(plan.progress !== NO_PROGRESS && { progress: field(plan.progress) }),
    ...(plan.elapsedMs !== undefined && { elapsed: field(formatDuration(plan.elapsedMs)) }),
    ...(plan.tokens !== undefined && { tokens: field(formatTokenTotal(plan.tokens)) }),
    ...(causes.length > 0 && { note: paneText(causes.join(SUMMARY_SEPARATOR)) }),
    ...actionFields(plan, slug),
    ...dependencyFields(view),
  }
}

/** The rows of every plan, in the order the plans came, each with what it needs and what waits on it. */
function planRows(plans: readonly DashboardPlan[]): PanePlan[] {
  const views = dependencyViews(plans)
  return plans.map((plan, index) => planRow(plan, views[index]))
}

/** The digest that names exactly these rows in this order. */
function panePlanDigest(rows: readonly PanePlan[]): string {
  return sha256Hex(JSON.stringify(rows)).slice(0, PANE_DIGEST_CHARACTERS)
}

/** Keep the page digest exact. The separate base remains valid even across missed clock ticks. */
function livePlanMetrics(
  plans: readonly DashboardPlan[],
  rows: readonly PanePlan[],
): LivePlanMetrics | undefined {
  const metrics: PlanMetrics[] = []
  let base: PanePlan[] | undefined
  for (const [index, plan] of plans.entries()) {
    if (executionMayBeLive(plan.execution)) {
      if (metrics.length === MAX_LIVE_PLAN_METRICS) {
        return undefined
      }
      const { elapsed, progress, tokens, ...fixed } = rows[index]
      metrics.push({ index, elapsed, progress, tokens })
      base ??= [...rows]
      base[index] = fixed
    }
  }
  return base && { base: panePlanDigest(base), metrics }
}

/** The latest rows the pane model named; a fresh engine holds none. */
function latestPanePlans(): PanePlanList {
  return reloadSafeRegistry(
    PANE_PLANS_REGISTRY_NAME,
    (): PanePlanList => ({ digest: panePlanDigest([]), rows: [] }),
  )
}

/** Keeps `plans` as the rows the mod's page requests read, in place of the ones before. */
function rememberPanePlans({ digest, rows }: Readonly<PanePlanList>): void {
  const latest = latestPanePlans()
  latest.digest = digest
  latest.rows = rows
}

/**
 * The encoded page a page request names, or undefined for any other text. The page comes from the
 * kept rows alone. A digest that is not the kept one gets no rows and the kept digest, which tells the
 * mod its sequence went stale.
 */
function panePlansReply(args: string): string | undefined {
  const request = parsePanePlansRequest(args)
  if (request === undefined) {
    return undefined
  }
  const { digest, start } = request
  const latest = latestPanePlans()
  if (digest !== latest.digest) {
    return encodePanePlanPage({ digest: latest.digest, start, rows: [] })
  }
  return encodePanePlanPage({
    digest,
    start,
    rows: latest.rows.slice(
      start,
      replyPageEnd(
        encodePanePlanPage({ digest, start, rows: [] }),
        latest.rows,
        start,
        MAX_COMMAND_TEXT_CHARS,
      ),
    ),
  })
}

export { livePlanMetrics, panePlanDigest, panePlansReply, planRow, planRows, rememberPanePlans }
