/** How a test reads what a watch shows: the Now view of the fixture repository, and an item's scope. */
import { loadNowView } from "@makina/core/nowViewLoad.ts"
import type { NowView } from "@makina/core/nowViewTypes.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { root } from "./pluginImplementationHarness.ts"
import { fakeSource, ITEM, WATCH_POLLS } from "./watchHarness.ts"

/** The item a run is scoped to. */
const ITEM_SCOPE = { item: ITEM.key, tracker: fakeSource().target.tracker }

/** The Now view of the fixture repository, `later` milliseconds from now. */
function view(later = 0): Promise<NowView> {
  return loadNowView(root, { work: undefined, now: Date.now() + later })
}

/** The first view `holds` accepts, else the last one read. */
async function viewOnce(holds: (shown: NowView) => boolean, later = 0): Promise<NowView> {
  let shown = await view(later)
  await pollUntil(async () => {
    shown = await view(later)
    return holds(shown)
  }, WATCH_POLLS)
  return shown
}

/** The actions of the cards of the first block. */
function cardActions(shown: NowView) {
  return (shown.blocks[0]?.sections ?? []).flatMap((section) => {
    if (section.kind !== "cards") {
      return []
    }
    return section.cards.flatMap((card) => card.actions)
  })
}

export { cardActions, ITEM_SCOPE, view, viewOnce }
