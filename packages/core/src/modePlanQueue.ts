/** Plan selection shared by the schedulers and the Now view. Admission still checks a fresh read. */
import { automaticRepairAdvice } from "./checkpointStop.ts"
import { compareCodeUnits } from "./compare.ts"
import { offeredForImplementation } from "./dashboardRun.ts"
import type { DashboardPlan, RunStateLabel } from "./dashboardTypes.ts"
import {
  closeSeen,
  feedbackLeft,
  feedbackLeftForPerson,
  leftForPerson,
} from "./deliverySettlement.ts"
import { planSelected } from "./sourceFilter.ts"
import type { PlanFilter } from "./types.ts"

const RESUMED_EXECUTIONS: ReadonlySet<RunStateLabel> = new Set(["stopped", "failed", "interrupted"])

/** The runnable plans in plan-number order, including plans a person may start by name. */
function offeredPlans(plans: readonly DashboardPlan[]): DashboardPlan[] {
  return plans
    .filter(offeredForImplementation)
    .sort((left, right) => compareCodeUnits(left.slug, right.slug))
}

/** An automatic repair stop, a fatal host fault, a closed request or a stopped feedback round requires a person to name the plan. */
function leftReason(plan: DashboardPlan): string | undefined {
  if (plan.checkpoint?.fatalHostFault) {
    return plan.checkpoint.failureReason ?? `A host fault prevented ${plan.slug} from finishing.`
  }
  if (plan.automaticRepairStop) {
    return automaticRepairAdvice(plan.slug)
  }
  const delivery = plan.checkpoint?.delivery
  if (closeSeen(delivery)) {
    return leftForPerson(plan.slug, delivery)
  }
  if (feedbackLeft(delivery)) {
    return feedbackLeftForPerson(plan.slug, delivery)
  }
  return undefined
}

/** Select untried plans in plan-number order. Saved work resumes before any fresh start. */
function scheduledPlans(
  offered: readonly DashboardPlan[],
  filter?: PlanFilter,
  only?: ReadonlySet<string>,
  attempted?: ReadonlySet<string> | null,
): { plan: DashboardPlan; resumed: boolean }[] {
  if (attempted === null) {
    return []
  }
  const selected = offered
    .filter((plan) => !attempted?.has(plan.slug))
    .filter((plan) => (only === undefined || only.has(plan.slug)) && planSelected(filter, plan))
    .filter((plan) => leftReason(plan) === undefined)
    .map((plan) => ({ plan, resumed: RESUMED_EXECUTIONS.has(plan.execution) }))
  return [
    ...selected.filter(({ resumed }) => resumed),
    ...selected.filter(({ resumed }) => !resumed),
  ]
}

export { leftReason, offeredPlans, scheduledPlans }
