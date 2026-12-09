/** What every list of the Now view's drawing in OpenTUI is given. */

import type { NowAction } from "@makina/core/nowViewTypes.ts"
import type { Drawing } from "./nowDrawText.ts"
import type { SidebarPalette } from "./taskStageDraw.ts"
import type { TaskDetailRef } from "./tuiSidebarLive.ts"

/** The drawing, the palette, and what a press on a task or on an action does. */
interface ListProps {
  readonly drawing: Drawing
  readonly palette: SidebarPalette
  /** Opens the detail tab of a task whose card or row is pressed. */
  readonly onOpen: (ref: TaskDetailRef) => void
  /** Runs an action whose line is pressed (`./tuiNowActions.ts`). */
  readonly onAct: (action: NowAction) => void
}

export type { ListProps }
