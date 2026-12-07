/**
 * How the dashboards show the dependencies between plans: for each plan, what it needs and how each
 * need stands, and what it holds back. Pure over the loaded plans, so both hosts read one judgement:
 * a plan holds back exactly the plans that still wait on it, so a plan whose dependents have all
 * started frees nothing. A proposal has no dependencies loaded (it is judged at its own run) and a
 * dependency that is no loaded plan is still shown, as missing.
 */

import { compareCodeUnits } from "./compare.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"

/** The mark of a dependency that is complete, still to do, or that no record can vouch for. */
const DEPENDENCY_MARKS = { complete: "✓", waiting: "○", missing: "✗", unreadable: "✗" } as const

/** One thing a plan needs and where it stands. */
interface PlanNeed {
  readonly slug: string
  readonly state: keyof typeof DEPENDENCY_MARKS
  readonly mark: (typeof DEPENDENCY_MARKS)[keyof typeof DEPENDENCY_MARKS]
  /** Why it blocks, absent for a complete one. */
  readonly detail?: string
}

/** What one plan needs and what it holds back. */
interface PlanDependencyView {
  readonly needs: readonly PlanNeed[]
  /** The plans that still wait on this one, in slug order. */
  readonly unblocks: readonly string[]
}

/** The needs of `plan`, in the order its `depends_on` names them. */
function needsOf(plan: DashboardPlan): PlanNeed[] {
  return (plan.dependencies ?? []).map((entry) => {
    const need = { slug: entry.dep, state: entry.state, mark: DEPENDENCY_MARKS[entry.state] }
    if (entry.state === "complete") {
      return need
    }
    return { ...need, detail: entry.detail }
  })
}

/**
 * The dependency view of every plan, in the order of `plans`. A plan is listed as holding back each
 * plan that needs it while that need is not complete.
 */
function dependencyViews(plans: readonly DashboardPlan[]): PlanDependencyView[] {
  const waiting = new Map<string, Set<string>>()
  for (const plan of plans) {
    for (const need of needsOf(plan).filter((entry) => entry.state !== "complete")) {
      const dependents = waiting.get(need.slug) ?? new Set<string>()
      dependents.add(plan.slug)
      waiting.set(need.slug, dependents)
    }
  }
  return plans.map((plan) => ({
    needs: needsOf(plan),
    unblocks: [...(waiting.get(plan.slug) ?? [])].toSorted(compareCodeUnits),
  }))
}

/** The needs as one line: `0001 ✓ · 0003 ○`, each slug cut to its plan number when it has one. */
function needsText(needs: readonly PlanNeed[]): string {
  return needs.map((need) => `${planLabel(need.slug)} ${need.mark}`).join(" · ")
}

/** The plans held back as one line: `0005, 0006`. */
function unblocksText(unblocks: readonly string[]): string {
  return unblocks.map(planLabel).join(", ")
}

/** The leading plan number of a slug (`0004` of `0004-add-widget`), else the whole slug. */
const PLAN_NUMBER = /^\d+(?=-)/u

/** A plan as a short label: its number when its slug has one, else the slug. */
function planLabel(slug: string): string {
  return PLAN_NUMBER.exec(slug)?.[0] ?? slug
}

export type { PlanDependencyView, PlanNeed }
export { dependencyViews, needsText, planLabel, unblocksText }
