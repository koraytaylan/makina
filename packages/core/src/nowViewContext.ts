/** What the Now view's builders share: the inputs indexed once, and the draft each builder returns. */
import type { DashboardPlan } from "./dashboardTypes.ts"
import type { NowIntake, NowRunInput, NowViewInputs } from "./nowViewInputs.ts"
import type { NowBlock } from "./nowViewTypes.ts"
import type { StoredWorkCard } from "./workCards.ts"

/** The inputs and the clock, with the lookups every builder needs. */
interface NowContext {
  readonly inputs: NowViewInputs
  readonly now: number
  /** The plans a run can be of: published ones, never a proposal or an unreadable entry. */
  readonly published: readonly DashboardPlan[]
  readonly runs: ReadonlyMap<string, NowRunInput>
  /** The reading card of each tracker item, by the item's key. */
  readonly readings: ReadonlyMap<string, StoredWorkCard>
  /** The intake record that owns each plan, by the plan's slug. */
  readonly owners: ReadonlyMap<string, NowIntake>
  /** The intake record that owns each planning branch, by its name. */
  readonly branches: ReadonlyMap<string, NowIntake>
}

/** Which group a block belongs to, in the order the view lists them. */
type NowGroup = "needs" | "repairing" | "working" | "review"

/**
 * One block a builder made. `at` orders the blocks that need a person, newest first, and `slugs` are
 * the plans (and planning branches) the block shows, which the quiet lists leave out.
 */
interface NowDraft {
  readonly block: NowBlock
  readonly group: NowGroup
  readonly at: number
  readonly slugs: readonly string[]
}

/** The context of `inputs` at `now`. */
function nowContext(inputs: NowViewInputs, now: number): NowContext {
  const readings = new Map<string, StoredWorkCard>()
  for (const card of inputs.workCards) {
    if (card.kind === "reading" && card.item !== undefined && !card.stale) {
      readings.set(card.item, card)
    }
  }
  const owners = new Map<string, NowIntake>()
  const branches = new Map<string, NowIntake>()
  for (const record of inputs.intake) {
    for (const slug of record.plans ?? []) {
      owners.set(slug, record)
    }
    if (record.branch !== undefined) {
      branches.set(record.branch, record)
    }
  }
  return {
    inputs,
    now,
    published: inputs.plans.filter((plan) => !(plan.staged || plan.invalidRecord)),
    runs: new Map(inputs.runs.map((run) => [run.slug, run])),
    readings,
    owners,
    branches,
  }
}

export type { NowContext, NowDraft, NowGroup }
export { nowContext }
