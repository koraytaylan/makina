/**
 * Left-press handling for the OpenTUI boxes of the Makina views: a press on a box runs its action,
 * and the props are spread onto the box.
 */

import { MouseButton, type MouseEvent } from "@opentui/core"

/**
 * The props that run `onClick` on a left press of a `<box>`. They are spread onto the box
 * because the lint's `a11y` rule reads a handler on a lowercase tag as a DOM element, which
 * a terminal box is not.
 */
function leftClickProps(onClick: (() => void) | undefined): {
  onMouseDown: (event: MouseEvent) => void
} {
  return {
    onMouseDown: (event) => {
      if (event.button === MouseButton.LEFT) {
        onClick?.()
      }
    },
  }
}

export { leftClickProps }
