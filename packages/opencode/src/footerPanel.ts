/**
 * When the footer asks the host for the wide run panel: a run's first live poll, and the first time work
 * that is not a run is seen under way (`./runPanel.ts` keeps what was already offered). It also tells
 * `./runPanel.ts` when the person closed the panel, so the next poll does not undo it.
 */

import type { FactoryProgressSnapshot } from "@makina/core/factoryProgress.ts"
import type { NowView } from "@makina/core/nowViewTypes.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { createEffect, untrack } from "solid-js"
import {
  forgetRunPanelClosedInSession,
  openRunPanelForLiveRun,
  openRunPanelForWork,
  restoreRunPanel,
  runPanelIsOpen,
} from "./runPanel.ts"

/** Sets up the footer's three effects over its session, its run's progress and its work. */
function useFooterPanel(
  props: { context: TuiContext; sessionId?: string },
  progress: () => FactoryProgressSnapshot | undefined,
  work: () => NowView | undefined,
): void {
  // A run's first live poll opens the wide run panel; what follows is the person's to toggle.
  // A session shown again after the host closed the panel on leaving it gets it back first.
  createEffect(() => {
    const run = progress()
    const { sessionId } = props
    if (run && sessionId) {
      untrack(() => {
        restoreRunPanel(props.context, sessionId, run)
        openRunPanelForLiveRun(props.context, sessionId, run)
      })
    }
  })

  // Work that is not a run, such as a reading, opens the panel once as a run does.
  createEffect(() => {
    const view = work()
    const { sessionId } = props
    if (view && sessionId) {
      untrack(() => openRunPanelForWork(props.context, view.blocks))
    }
  })

  createEffect((wasOpen: boolean) => {
    const open = runPanelIsOpen(props.context)
    const { sessionId } = props
    if (wasOpen && !open && sessionId) {
      untrack(() => forgetRunPanelClosedInSession(props.context, sessionId))
    }
    return open
  }, false)
}

export { useFooterPanel }
