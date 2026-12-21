/** What the planning suites of the Now view share: the block of a headline and the refs of its buttons. */
import type { NowBlock, NowView } from "@makina/core/nowViewTypes.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import { actionsOf, viewWhen } from "./nowViewRepairFixture.ts"
import type { PlanningApi } from "./planningApi.ts"

/** The start of every planning's ref. */
const PLANNING_REF_PREFIX = "planning-"

/** The repair of the batch the fixture's proposal makes. */
const BATCH_REPAIR = "planning:math-tools/0001-math-core"

function headed(view: NowView, headline: string): NowBlock | undefined {
  return view.blocks.find((block) => block.headline === headline)
}

/**
 * The view of `root` and its block of `headline`.
 * @throws {Error} When no block of that headline shows in time.
 */
async function blockWhen(
  root: string,
  headline: string,
): Promise<{ view: NowView; block: NowBlock }> {
  const view = await viewWhen(root, (read) => headed(read, headline) !== undefined)
  const block = headed(view, headline)
  if (block === undefined) {
    const shown = view.blocks.map((found) => found.headline).join(", ")
    throw new Error(`no block is headed "${headline}", only: ${shown}`)
  }
  return { view, block }
}

/** Hold the fake's discovery turns until released, telling when the first one began. */
function heldDiscovery(api: PlanningApi) {
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  api.discoveryStarted = () => started.resolve()
  api.holdDiscovery = () => gate.promise
  return {
    started: () => within(started.promise, "the discovery turn", STEP_WAIT_MS),
    release: () => gate.resolve(),
  }
}

/**
 * `target` of a planning's button.
 * @throws {Error} When it names no planning.
 */
function planningRef(target: string | undefined): string {
  if (!target?.startsWith(PLANNING_REF_PREFIX)) {
    throw new Error(`no planning is named by ${target}`)
  }
  return target
}

/** The argument of the block's stop button. */
function stopRef(block: NowBlock): string {
  return planningRef(block.actions.find((action) => action.kind === "stop")?.target)
}

/** The argument of the view's dismiss button. */
function dismissRef(view: NowView): string {
  return planningRef(actionsOf(view).find((action) => action.kind === "dismiss")?.target)
}

/** The quiet rows of the batches not reviewed yet. */
function unreviewedRows(view: NowView) {
  return view.quiet.flatMap((section) => {
    if (section.kind === "rows" && section.id === "planning") {
      return [...section.rows]
    }
    return []
  })
}

export { BATCH_REPAIR, blockWhen, dismissRef, headed, heldDiscovery, stopRef, unreviewedRows }
