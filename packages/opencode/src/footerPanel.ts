/**
 * When the footer asks the host for the wide run panel: at each look at the Now view, by the core's one
 * rule (`./runPanel.ts`), and when a session whose person left the panel open is shown again with its
 * run live. It also tells `./runPanel.ts` when the person closed the panel, so no later look undoes it.
 */

import type { FactoryProgressSnapshot } from "@makina/core/factoryProgress.ts"
import type { NowView } from "@makina/core/nowViewTypes.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { createEffect, untrack } from "solid-js"
import {
  forgetRunPanelClosedInSession,
  openRunPanelAtLook,
  restoreRunPanel,
  runPanelIsOpen,
} from "./runPanel.ts"

/** Sets up the footer's three effects over its session, its run's progress and its work. */
function useFooterPanel(
  props: { context: TuiContext; sessionId?: string },
  progress: () => FactoryProgressSnapshot | undefined,
  work: () => NowView | undefined,
  workScope?: () => string | undefined,
): void {
  // A session shown again after the host closed the panel on leaving it gets it back with its run live.
  createEffect(() => {
    const run = progress()
    const { sessionId } = props
    if (run && sessionId) {
      untrack(() => restoreRunPanel(props.context, sessionId, run))
    }
  })

  // Each look at the Now view, of a run or of other work, opens the panel by the core's rule.
  createEffect(() => {
    const view = work()
    const scope = workScope?.()
    const { sessionId } = props
    if (view && sessionId) {
      untrack(() =>
        openRunPanelAtLook(props.context, view.opens, {
          scope,
          incomplete: view.failures.length > 0,
        }),
      )
    }
  })

  createEffect(
    (previous: { open: boolean; sessionId: string | undefined }) => {
      const open = runPanelIsOpen(props.context)
      const { sessionId } = props
      if (previous.open && !open && previous.sessionId === sessionId && sessionId !== undefined) {
        untrack(() => forgetRunPanelClosedInSession(props.context, sessionId))
      }
      return { open, sessionId }
    },
    { open: false, sessionId: undefined },
  )
}

export { useFooterPanel }
