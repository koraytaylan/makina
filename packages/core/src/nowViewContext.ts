/** What the Now view's builders share: the inputs indexed once, and the draft each builder returns. */
import type { DashboardPlan } from "./dashboardTypes.ts"
import type { NowIntake, NowRunInput, NowViewInputs } from "./nowViewInputs.ts"
import type { NowBlock } from "./nowViewTypes.ts"
import { isOperationCard, operationLive } from "./operationRecords.ts"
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
  /** The keys of the items an intake step works on right now. */
  readonly working: ReadonlySet<string>
  /** The intake record that owns each plan, by the plan's slug. */
  readonly owners: ReadonlyMap<string, NowIntake>
  /** The intake record that owns each planning branch, by its name. */
  readonly branches: ReadonlyMap<string, NowIntake>
  /** The targets of the approvals being proven in the background. */
  readonly approving: ReadonlySet<string>
  /** Whether the watch is on and takes the item `key`: it is unscoped, or scoped to that item. */
  readonly watchCovers: (key: string) => boolean
  /** An unscoped watch cannot process its intake queue while any of its records are unreadable. */
  readonly intakeQueueBlocked: boolean
  /** Whether `/makina-implement <item>` would not be refused for a reason the view can see ({@link itemCommandAllowed}). */
  readonly itemCommandAllowed: boolean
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

/**
 * Whether `/makina-implement <item>` would not be refused for a reason the view can see, which
 * mirrors `startItemIfNamed` (`itemImplement.ts`): it is refused while any mode of the repository is
 * live, a watch or auto mode, and a mode whose lock cannot be judged is refused with that cause. A
 * watch that only `resumes` (its record says it is on, no process runs it) registers no lock, so the
 * command starts. A watch record that cannot be read is treated as a live one, since the command's
 * own listing of the modes could not be told apart from it. Refusals of the tracker (an item no
 * longer selected, or one already closed) are not seen here.
 */
function itemCommandAllowed(inputs: NowViewInputs): boolean {
  return !inputs.auto && (inputs.watch.kind === "off" || inputs.watch.kind === "resumes")
}

/** The context of `inputs` at `now`. */
function nowContext(inputs: NowViewInputs, now: number): NowContext {
  const readings = new Map<string, StoredWorkCard>()
  for (const card of inputs.workCards) {
    if (card.kind === "reading" && card.item !== undefined && !card.stale) {
      readings.set(card.item, card)
    }
  }
  const working = new Set<string>()
  for (const card of inputs.workCards.filter(isOperationCard)) {
    if (card.item !== undefined && operationLive(card)) {
      working.add(card.item)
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
  const { watch } = inputs
  return {
    inputs,
    now,
    published: inputs.plans.filter((plan) => !(plan.staged || plan.invalidRecord)),
    runs: new Map(inputs.runs.map((run) => [run.slug, run])),
    readings,
    working,
    owners,
    branches,
    approving: new Set(inputs.approving),
    watchCovers: (key) => watch.kind === "on" && (watch.item === undefined || watch.item === key),
    intakeQueueBlocked:
      inputs.intakeIncomplete === true && watch.kind === "on" && watch.item === undefined,
    itemCommandAllowed: itemCommandAllowed(inputs),
  }
}

export type { NowContext, NowDraft, NowGroup }
export { nowContext }
