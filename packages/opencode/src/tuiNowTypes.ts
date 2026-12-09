/** What every list of the Now view's drawing in OpenTUI is given. */

import type { Drawing } from "./nowDrawText.ts"
import type { SidebarPalette } from "./taskStageDraw.ts"
import type { TaskDetailRef } from "./tuiSidebarLive.ts"

/** The drawing, the palette and what a press on a task does. */
interface ListProps {
  readonly drawing: Drawing
  readonly palette: SidebarPalette
  /** Opens the detail tab of a task whose card or row is pressed. */
  readonly onOpen: (ref: TaskDetailRef) => void
}

export type { ListProps }
