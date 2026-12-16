/**
 * What a press on an action line of the run panel does. The action's confirmation comes first (one
 * confirming choice a confirm dialog, two a selection), then a stop writes the dashboard marker directly or the command is sent to the session the
 * panel belongs to as if the person had typed it there, and a toast says so. An action is pressed once
 * at a time: a press is held from the moment it is made until the panel's poll no longer shows the
 * action (its effect is observable) or its grace window passes outside a running queue, and a press on a held action sends
 * nothing and says why. `plans` opens the dashboard on the plan the action names.
 */

import { STOP_PLAN_COMMAND_TEXT } from "@makina/core/commandText.ts"
import { checkoutRoot } from "@makina/core/dashboard.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import {
  type ActionChoice,
  type ActionCommand,
  actionSteps,
  RUN_ADMISSION_GRACE_MS,
} from "@makina/core/nowAction.ts"
import type { NowAction, NowView } from "@makina/core/nowViewTypes.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { invokingLocation, READABLE_TOAST_DURATION_MS, stopDashboardPlan } from "./tuiCommand.ts"
import { askDashboardToSelect, DASHBOARD_OPEN_COMMAND_ID } from "./tuiDashboardFocus.ts"

/** Registry name of the actions pressed on the run panel and not yet seen to take effect, shared by every reloaded instance. */
const NOW_ACTION_HOLDS_REGISTRY = "now-action-holds"

/** The title of the toast that refuses a press, and its words when there is no session to send to. */
const REFUSED_TITLE = "Makina action refused"
const NO_SESSION_MESSAGE = "Open a session first: the command is sent to it."

/** The check mark that ends a confirming label, which a toast's title leaves out. */
const CHECK_MARK_SUFFIX = /\s*✓$/u

/** The choice that ends a selection without sending anything. */
const CANCELLED = Symbol("cancelled")

/** A press that is held: still being asked, or sent and not yet seen to take effect. */
interface ActionHold {
  /** The checkout the action belongs to. */
  readonly scope: string
  readonly queuedIn?: string
  readonly sent: boolean
  readonly expiresAt: number
}

/** The held presses, keyed by checkout and action. */
function actionHolds(): Map<string, ActionHold> {
  return reloadSafeRegistry(NOW_ACTION_HOLDS_REGISTRY, () => new Map<string, ActionHold>())
}

/** The checkout directory the actions of the panel of `sessionId` belong to. */
function scopeOf(context: TuiContext, sessionId: string | undefined): string {
  let known: string | undefined
  if (sessionId !== undefined) {
    known = context.data.session.get(sessionId)?.location.directory
  }
  return known ?? invokingLocation(context).directory
}

/** What identifies an action within one checkout: its kind and what it names. */
function actionKey(scope: string, action: NowAction): string {
  return JSON.stringify([
    scope,
    action.kind,
    action.plan,
    action.task,
    action.target,
    action.item,
    action.destination?.tracker,
  ])
}

/** The key of every action the view offers, in a card, a row or a block. */
function viewActionKeys(scope: string, view: NowView): Set<string> {
  const keys = new Set<string>()
  const add = (actions: readonly NowAction[]) => {
    for (const action of actions) {
      keys.add(actionKey(scope, action))
    }
  }
  for (const block of view.blocks) {
    add(block.actions)
  }
  for (const section of [...view.blocks.flatMap((block) => block.sections), ...view.quiet]) {
    if (section.kind === "cards") {
      for (const card of section.cards) {
        add(card.actions)
      }
    } else {
      for (const row of section.rows) {
        add(row.actions)
      }
    }
  }
  return keys
}

/** Ends the hold of every sent action of `scope` that `view`, the panel's newest poll, no longer offers. */
function releaseSeenActions(scope: string, view: NowView): void {
  const offered = viewActionKeys(scope, view)
  const holds = actionHolds()
  for (const [key, hold] of holds) {
    if (hold.scope === scope && hold.sent && !offered.has(key)) {
      holds.delete(key)
    }
  }
}

/** The command as a person types it. */
function typed(command: ActionCommand): string {
  return `/${command.name} ${command.displayArgs ?? command.args}`.trim()
}

/** A toast that says what a press did not do, for a refusal or a cancellation. */
function tell(context: TuiContext, message: string, variant: "info" | "error", title?: string) {
  context.ui.toast.show({
    ...(title !== undefined && { title }),
    message,
    variant,
    duration: READABLE_TOAST_DURATION_MS,
  })
}

/** The words of a toast saying a confirmation was left without sending anything. */
function cancelledMessage(label: string): string {
  return `${label} cancelled; nothing changed.`
}

/** Tell the person nothing was sent because the confirmation was cancelled or dismissed. */
function showCancelled(context: TuiContext, label: string): void {
  tell(context, cancelledMessage(label), "info")
}

/** Send `command` to `sessionId` as if it were typed there: queued while that session runs a turn, else at once. */
async function sendCommandToSession(
  context: TuiContext,
  sessionId: string,
  command: ActionCommand,
): Promise<"queue" | "steer"> {
  let delivery: "queue" | "steer"
  if (context.data.session.status(sessionId) === "running") {
    delivery = "queue"
  } else {
    delivery = "steer"
  }
  await context.client.session.command({
    [SESSION_ID_FIELD]: sessionId,
    name: command.name,
    text: command.args,
    delivery,
  })
  return delivery
}

/** The choice the person confirms for `action`, or undefined when they cancel or dismiss. */
async function chosenStep(
  context: TuiContext,
  steps: NonNullable<ReturnType<typeof actionSteps>>,
): Promise<ActionChoice | undefined> {
  const [only, ...others] = steps.choices
  if (only !== undefined && others.length === 0) {
    let message = `Sends ${typed(only)} to this session.`
    if (only.name === STOP_PLAN_COMMAND_TEXT.name) {
      message = "Requests the stop immediately, even while this session is busy."
    }
    const confirmed = await context.ui.dialog.confirm({
      title: steps.question,
      message,
      label: { confirm: only.label, cancel: steps.cancel },
    })
    if (confirmed === true) {
      return only
    }
    return undefined
  }
  const picked = await context.ui.dialog.select<ActionChoice | typeof CANCELLED>({
    title: steps.question,
    options: [
      ...steps.choices.map((choice) => ({
        title: choice.label,
        value: choice,
        description: typed(choice),
      })),
      { title: steps.cancel, value: CANCELLED },
    ],
  })
  if (picked === undefined || picked === CANCELLED) {
    return undefined
  }
  return picked
}

/** Open the dashboard, on `action`'s plan when it names one the dashboard knows. */
async function openDashboard(context: TuiContext, action: NowAction): Promise<void> {
  if (action.plan !== undefined) {
    const scope = scopeOf(context, context.ui.panel.current()?.sessionID)
    const root = await checkoutRoot(scope).catch(() => scope)
    askDashboardToSelect(context, action.plan, root)
  }
  context.keymap.dispatch(DASHBOARD_OPEN_COMMAND_ID)
}

function stillHeld(context: TuiContext, hold: ActionHold): boolean {
  return (
    Date.now() < hold.expiresAt ||
    (hold.queuedIn !== undefined && context.data.session.status(hold.queuedIn) === "running")
  )
}

/** Says a press was not made because its action is held, and why. */
function showHeld(context: TuiContext, action: NowAction, hold: ActionHold): void {
  if (hold.sent) {
    const message = `${action.label} was already sent; the panel updates when it takes effect.`
    tell(context, message, "info")
    return
  }
  tell(context, `${action.label} is waiting for your answer.`, "info")
}

/**
 * Confirm a panel action, then request a stop directly or send the command to its session. A
 * press with no session, on a held action or on one that is cancelled sends nothing; a send that fails
 * is reported and releases the press at once.
 */
async function pressNowAction(context: TuiContext, action: NowAction): Promise<void> {
  if (action.kind === "plans") {
    await openDashboard(context, action)
    return
  }
  const steps = actionSteps(action)
  if (steps === undefined) {
    return
  }
  const sessionId = context.ui.panel.current()?.sessionID
  if (sessionId === undefined) {
    tell(context, NO_SESSION_MESSAGE, "error", REFUSED_TITLE)
    return
  }
  const scope = scopeOf(context, sessionId)
  const key = actionKey(scope, action)
  const holds = actionHolds()
  const held = holds.get(key)
  if (held && stillHeld(context, held)) {
    showHeld(context, action, held)
    return
  }
  holds.set(key, { scope, sent: false, expiresAt: Number.POSITIVE_INFINITY })
  let queuedIn: string | undefined
  let choice: ActionChoice | undefined
  try {
    choice = await chosenStep(context, steps)
    if (choice === undefined) {
      holds.delete(key)
      showCancelled(context, action.label)
      return
    }
    if (action.kind === "stop") {
      const root = await checkoutRoot(scope)
      if (!(await stopDashboardPlan(context, root, choice.args))) {
        holds.delete(key)
        return
      }
    } else {
      const delivery = await sendCommandToSession(context, sessionId, choice)
      if (delivery === "queue") {
        queuedIn = sessionId
      }
    }
  } catch (cause) {
    holds.delete(key)
    tell(
      context,
      errorMessage(cause),
      "error",
      `Could not send ${(choice?.label ?? action.label).replace(CHECK_MARK_SUFFIX, "")}`,
    )
    return
  }
  holds.set(key, { scope, sent: true, queuedIn, expiresAt: Date.now() + RUN_ADMISSION_GRACE_MS })
  if (action.kind !== "stop") {
    showSent(context, choice, queuedIn)
  }
}

function showSent(context: TuiContext, choice: ActionChoice, queuedIn?: string): void {
  let verb = "Sent"
  if (queuedIn !== undefined) {
    verb = "Queued"
  }
  tell(
    context,
    `${verb} ${typed(choice)}; its reply arrives in the conversation.`,
    "info",
    choice.label.replace(CHECK_MARK_SUFFIX, ""),
  )
}

export {
  NO_SESSION_MESSAGE,
  NOW_ACTION_HOLDS_REGISTRY,
  pressNowAction,
  REFUSED_TITLE,
  releaseSeenActions,
  scopeOf,
  sendCommandToSession,
  showCancelled,
  tell,
  typed,
}
