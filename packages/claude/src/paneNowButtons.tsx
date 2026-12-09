/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * The buttons of the Now tab: one per action of a card, a row or a block, drawn only where the surface
 * draws buttons and the view handles a press. What the Now tab shares between its pieces: how it is
 * drawn this time and what a press on an action or on a card's title does.
 */

import { actionCommand } from "../../core/src/nowAction.ts"
import type { NowAction } from "../../core/src/nowViewTypes.ts"
import type { ModElements, ModNode } from "./modTypes.js"
import { truncate } from "./paneDraw.ts"
import { BUTTON_CHROME_CELLS } from "./panePlanDraw.ts"

/** The task a press on a card's title or an action opens a log for. */
interface NowTaskRef {
  readonly plan: string
  readonly task: string
}

/**
 * How the Now tab is drawn this time: the element table, the refresh tick's count, the body's width in
 * cells, and what a press does, which a drawing with nobody to press leaves out.
 */
interface NowDraw {
  readonly elements: ModElements
  readonly frame: number
  readonly columns: number
  /** Runs one action of a card, a row or a block. */
  readonly press?: (action: NowAction) => void
  /** Opens a task's detail tab on a press on its card or row. */
  readonly openDetail?: (ref: NowTaskRef) => void
}

/** The key a surface finds an action's button again by after a redraw. */
function actionKey(action: NowAction, owner: string): string {
  return `now-${owner}-${action.kind}-${action.plan ?? ""}-${action.task ?? ""}`
}

/** Whether this drawing draws the actions' buttons. */
function drawsActions(draw: NowDraw): boolean {
  return draw.elements.Button !== undefined && draw.press !== undefined
}

/** The variant of an action's button: the primary action stands out, the others keep the surface's default. */
function actionVariant(action: NowAction): "primary" | undefined {
  if (action.primary) {
    return "primary"
  }
  return undefined
}

/** The buttons of `actions` for the owner `owner`, or none where the drawing draws no buttons. */
function actionButtons(draw: NowDraw, actions: readonly NowAction[], owner: string): ModNode[] {
  const { Button } = draw.elements
  const { press } = draw
  if (Button === undefined || press === undefined) {
    return []
  }
  return actions.map((action) => (
    <Button
      key={actionKey(action, owner)}
      label={action.label}
      variant={actionVariant(action)}
      onPress={() => press(action)}
    />
  ))
}

/** The cells the buttons of `actions` take as the terminal draws them, with the blanks between them. */
function buttonsRoom(draw: NowDraw, actions: readonly NowAction[]): number {
  if (!drawsActions(draw) || actions.length === 0) {
    return 0
  }
  const cells = actions.map((action) => action.label.length + BUTTON_CHROME_CELLS)
  return cells.reduce((sum, width) => sum + width, 0) + actions.length - 1
}

/**
 * Where a drawing draws no buttons, the words of each action that runs a command, `<label>: /<name>
 * <args>`, so a surface that cannot press still shows the way on. A drawing with buttons, and an action
 * that opens a view, give none.
 */
function actionTexts(draw: NowDraw, actions: readonly NowAction[]): string[] {
  if (drawsActions(draw)) {
    return []
  }
  return actions.flatMap((action) => {
    const command = actionCommand(action)
    if (command === undefined) {
      return []
    }
    return [`${action.label}: /${command.name} ${command.args}`]
  })
}

/** The lines of {@link actionTexts}, each dim and cut to `room` cells. */
function actionLines(draw: NowDraw, actions: readonly NowAction[], room: number): ModNode[] {
  const { Text } = draw.elements
  return actionTexts(draw, actions).map((text) => (
    <Text dimColor={true} wrap="truncate-end">
      {truncate(text, room)}
    </Text>
  ))
}

export type { NowDraw, NowTaskRef }
export { actionButtons, actionLines, actionTexts, buttonsRoom }
