/**
 * The Claude Code mod's command registration: the catalog listing, each command's refusal from a
 * factory role, its confirmation and picker steps, and the reply shown for its engine outcome.
 */

import { STOP_COMMAND_NAME, SUMMARY_COMMAND_NAME } from "../commandText.ts"
import { excerpt, printableExcerpt } from "../excerpt.ts"
import { ignoreRejection } from "../noop.ts"
import { MAX_COMMAND_TEXT_CHARS } from "./bridgeProtocol.ts"
import {
  CLAUDE_COMMAND_CATALOG,
  type ClaudeCommandSpec,
  commandLabel,
  parseConfirmation,
} from "./commandCatalog.ts"
import { confirmedArguments } from "./commandConfirm.ts"
import { openDashboardPane, paneCommandReply } from "./modPane.ts"
import {
  type CommandOutcome,
  isMainChatSession,
  runCommandInEngine,
  TOAST_CHARACTERS,
} from "./modSupport.ts"
import type { ModHookContext, ModOn } from "./modTypes.js"
import { opensPicker, pickedRun } from "./settingsPicker.ts"

/** Refusal of a mod command run from a factory role, which only the main chat may run. */
function mainChatOnlyRefusal(name: string): string {
  return `${commandLabel(name)} runs only in the main chat, not in a factory role`
}

/**
 * Lists every mod command with Claude Code, passing only the fields Claude Code takes. The listing is
 * best-effort: a refusal is ignored, and the command runs stay registered.
 */
function registerCommands($: ModHookContext): void {
  for (const { name, description, argumentHint } of CLAUDE_COMMAND_CATALOG) {
    ignoreRejection($.command.register({ name, description, argumentHint }))
  }
}

/** The main session's state the hooks share: whether it is interactive and the id of its latest model turn. */
interface MainSession {
  interactive: boolean
  turnId: string | undefined
}

/**
 * The outcome of one command run: the engine's answer to its arguments, or for a bare picker command
 * the engine's answer to the arguments its dialog steps picked. Undefined when a step was dismissed.
 */
async function outcomeOfRun(
  $: ModHookContext,
  name: string,
  args: string,
  interactive: boolean,
): Promise<CommandOutcome | undefined> {
  const engineRun = (typed: string) => runCommandInEngine($, name, typed)
  if (!opensPicker(name, args, interactive)) {
    return engineRun(args)
  }
  const picked = await pickedRun(name, $, engineRun)
  if (picked === undefined) {
    return undefined
  }
  if ("reply" in picked) {
    return { ok: false, text: picked.reply }
  }
  return engineRun(picked.args)
}

/** The reply of a command the person cancelled at its dialog or a picker, which runs nothing, shown as a toast too. */
function cancelledReply($: ModHookContext, name: string): string {
  const text = `${commandLabel(name)} cancelled; nothing changed.`
  $.ui.toast(printableExcerpt(text, TOAST_CHARACTERS))
  return text
}

/**
 * Whether a command's ok reply opens the dashboard pane: a command the catalog marks so, in an
 * interactive session. Bare /makina opens it before its run instead, and its text form never does.
 */
function opensPaneAfterReply(spec: ClaudeCommandSpec, interactive: boolean): boolean {
  return spec.opensPane === true && spec.name !== SUMMARY_COMMAND_NAME && interactive
}

/**
 * The reply of one makina command run after its confirmation: the engine's or the picker's outcome,
 * shown as a toast too. A command that opens the pane opens it once its reply is ok, and the reply
 * stays its only output. Only a confirmed stop that wrote a marker aborts the session's current turn:
 * the engine answers ok only for such a stop, so an unconfirmed, refused or fully failed /makina-stop
 * never interrupts work.
 */
async function commandRunReply(
  $: ModHookContext,
  spec: ClaudeCommandSpec,
  args: string,
  session: MainSession,
): Promise<string> {
  const { name } = spec
  const runArgs = await confirmedArguments($, name, args, session.interactive)
  if (runArgs === undefined) {
    return cancelledReply($, name)
  }
  const outcome = await outcomeOfRun($, name, runArgs, session.interactive)
  if (outcome === undefined) {
    return cancelledReply($, name)
  }
  $.ui.toast(printableExcerpt(outcome.text, TOAST_CHARACTERS))
  if (outcome.ok && opensPaneAfterReply(spec, session.interactive)) {
    await openDashboardPane($)
  }
  const { confirmed } = parseConfirmation(runArgs)
  if (name === STOP_COMMAND_NAME && confirmed && outcome.ok && session.turnId !== undefined) {
    ignoreRejection($.turn.abort({ turnId: session.turnId }))
  }
  return excerpt(outcome.text, MAX_COMMAND_TEXT_CHARS)
}

/**
 * Registers each makina command's run: a factory role refuses it, an interactive bare /makina opens
 * the dashboard pane, a destructive command asks its confirmation dialog, an interactive bare
 * /makina-model or /makina-config opens its picker, and any other run goes to the engine; an
 * interactive plan, implement or repair start opens the dashboard pane after its ok reply.
 */
function registerCommandRuns(on: ModOn, session: MainSession): void {
  for (const spec of CLAUDE_COMMAND_CATALOG) {
    on("command.run", { command: spec.name }, async ($, e) => {
      // A factory role process holds no main credential, so a makina command it receives is refused here.
      if (!(await isMainChatSession($))) {
        return { text: mainChatOnlyRefusal(spec.name) }
      }
      const paneText = await paneCommandReply($, spec.name, e.args, session.interactive)
      if (paneText !== undefined) {
        return { text: paneText }
      }
      return { text: await commandRunReply($, spec, e.args, session) }
    })
  }
}

export { type MainSession, registerCommandRuns, registerCommands }
