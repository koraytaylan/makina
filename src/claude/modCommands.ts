/**
 * The Claude Code mod's command registration: the catalog listing, each command's refusal from a
 * factory role, its confirmation step, the panes a bare command opens, the main session's model
 * and effort posted before its engine run, and the reply shown for its engine outcome.
 */

import { IMPLEMENT_COMMAND_NAME, STOP_COMMAND_NAME, SUMMARY_COMMAND_NAME } from "../commandText.ts"
import { excerpt } from "../excerpt.ts"
import { ignoreRejection } from "../noop.ts"
import { MAX_COMMAND_TEXT_CHARS } from "./bridgeProtocol.ts"
import {
  CLAUDE_COMMAND_CATALOG,
  type ClaudeCommandSpec,
  commandLabel,
  IMPLEMENT_CHOICES_REQUEST_ARGUMENT,
  MOD_REQUEST_COMMAND_NAME,
  parseConfirmation,
} from "./commandCatalog.ts"
import { chosenPlan, confirmedArguments } from "./commandConfirm.ts"
import { whileCommandRuns } from "./modBridge.ts"
import { postFactsBeforeCommand } from "./modFacts.ts"
import { openDashboardPane, paneCommandReply } from "./modPane.ts"
import { isMainChatSession, runCommandInEngine, toastText } from "./modSupport.ts"
import type { ModHookContext, ModOn } from "./modTypes.js"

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

/** The reply of a command the person cancelled at its dialog, which runs nothing, shown as a toast too. */
function cancelledReply($: ModHookContext, name: string): string {
  const text = `${commandLabel(name)} cancelled; nothing changed.`
  $.ui.toast(toastText(text))
  return text
}

/**
 * The argument text a bare /makina-implement runs with in an interactive session: with several plans
 * waiting, the one the person picks, or undefined when they dismissed the dialog. A read of the plans
 * that fails or finds at most one runs the bare command, whose engine run starts that plan or refuses
 * with its cause, as it does in a non-interactive session.
 */
async function implementArguments(
  $: ModHookContext,
  args: string,
  interactive: boolean,
): Promise<string | undefined> {
  if (!interactive || args.trim() !== "") {
    return args
  }
  const outcome = await runCommandInEngine(
    $,
    MOD_REQUEST_COMMAND_NAME,
    IMPLEMENT_CHOICES_REQUEST_ARGUMENT,
  )
  if (!outcome.ok) {
    return args
  }
  const candidates = outcome.text.split("\n").filter((line) => line !== "")
  if (candidates.length <= 1) {
    return args
  }
  return chosenPlan($, candidates)
}

/** The argument text a command runs with after its dialog, or undefined when the person cancelled it. */
function dialogArguments(
  $: ModHookContext,
  name: string,
  args: string,
  interactive: boolean,
): Promise<string | undefined> {
  if (name === IMPLEMENT_COMMAND_NAME) {
    return implementArguments($, args, interactive)
  }
  return confirmedArguments($, name, args, interactive)
}

/**
 * Whether a command's ok reply opens the dashboard pane: a command the catalog marks so, in an
 * interactive session. Bare /makina opens it before its run instead, and its text form never does.
 */
function opensPaneAfterReply(spec: ClaudeCommandSpec, interactive: boolean): boolean {
  return spec.opensPane === true && spec.name !== SUMMARY_COMMAND_NAME && interactive
}

/**
 * The reply of one makina command run after its dialog: the engine's outcome, shown as a
 * toast too. The main session's model and effort are posted first, so a start command in a session
 * with no model turn yet still finds the model its unset roles inherit. A command that opens the pane opens it once its reply is ok, and the reply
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
  const runArgs = await dialogArguments($, name, args, session.interactive)
  if (runArgs === undefined) {
    return cancelledReply($, name)
  }
  await postFactsBeforeCommand($)
  const outcome = await runCommandInEngine($, name, runArgs)
  $.ui.toast(toastText(outcome.text))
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
 * the dashboard pane and an interactive bare /makina-config or /makina-model the settings panel, a
 * destructive command asks its confirmation dialog, an interactive bare /makina-implement with
 * several plans waiting asks which to start, and any other run goes to the engine; an
 * interactive plan, implement or repair start opens the dashboard pane after its ok reply. A main-chat
 * run counts as in progress until it returns, so a summary that arrives meanwhile shows after its reply.
 */
function registerCommandRuns(on: ModOn, session: MainSession): void {
  for (const spec of CLAUDE_COMMAND_CATALOG) {
    on("command.run", { command: spec.name }, async ($, e) => {
      // A factory role process holds no main credential, so a makina command it receives is refused here.
      if (!(await isMainChatSession($))) {
        return { text: mainChatOnlyRefusal(spec.name) }
      }
      return whileCommandRuns($, async () => {
        const paneText = await paneCommandReply($, spec.name, e.args, session.interactive)
        if (paneText !== undefined) {
          return { text: paneText }
        }
        return { text: await commandRunReply($, spec, e.args, session) }
      })
    })
  }
}

export { type MainSession, registerCommandRuns, registerCommands }
