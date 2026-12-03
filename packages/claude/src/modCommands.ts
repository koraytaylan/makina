/**
 * The Claude Code mod's command registration: the catalog listing, each command's whole text written
 * on the transcript before it runs, its refusal from a factory role, its confirmation step, the panes
 * a bare command opens, the main session's model and effort posted before its engine run, and the
 * reply shown for its engine outcome.
 */

import { STOP_COMMAND_NAME, SUMMARY_COMMAND_NAME } from "../../core/src/commandText.ts"
import { codePointPrefix, excerpt } from "../../core/src/excerpt.ts"
import { ignoreRejection } from "../../core/src/noop.ts"
import { MAX_COMMAND_TEXT_CHARS } from "./bridgeProtocol.ts"
import {
  CLAUDE_COMMAND_CATALOG,
  type ClaudeCommandSpec,
  commandLabel,
  parseConfirmation,
} from "./commandCatalog.ts"
import { cancelledReply, confirmedArguments } from "./commandConfirm.ts"
import { type Attachment, ensureAttached } from "./modAttach.ts"
import { whileCommandRuns } from "./modDelivery.ts"
import { postFactsBeforeCommand } from "./modFacts.ts"
import { openDashboardPane, paneCommandReply } from "./modPane.ts"
import {
  isMainChatSession,
  logTranscript,
  MAX_TRANSCRIPT_LINE_CHARACTERS,
  runCommandInEngine,
  toastText,
} from "./modSupport.ts"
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

/**
 * The transcript rows that show a command as the person typed it, `/name` and its whole argument
 * text: one row per nonblank line, and a line longer than one row continued on the next, so nothing
 * of the text is cut.
 */
function commandEchoRows(name: string, args: string): string[] {
  const rows: string[] = []
  for (const line of `${commandLabel(name)} ${args}`.split("\n")) {
    let rest = line
    while (rest.trim() !== "") {
      const row = codePointPrefix(rest, MAX_TRANSCRIPT_LINE_CHARACTERS)
      rows.push(row)
      rest = rest.slice(row.length)
    }
  }
  return rows
}

/**
 * Writes a command with argument text on the transcript before anything else runs, so the text is in
 * the session whatever the command then does: Claude Code records a mod command's name but not its
 * arguments.
 */
function echoCommand($: ModHookContext, name: string, args: string): void {
  if (args.trim() === "") {
    return
  }
  for (const row of commandEchoRows(name, args)) {
    logTranscript($, row)
  }
}

/**
 * The main session's state the hooks share: whether it is interactive, the id of its latest model
 * turn, and its attachment to the engine server's request stream with the signal of the session's end.
 */
interface MainSession {
  interactive: boolean
  turnId: string | undefined
  readonly attachment: Attachment
  readonly ending: AbortSignal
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
  const runArgs = await confirmedArguments($, name, args, session.interactive)
  if (runArgs === undefined) {
    return cancelledReply($, name)
  }
  await postFactsBeforeCommand($)
  const outcome = await runCommandInEngine($, name, runArgs)
  // A lost attachment returns with the next command, and never by a timer.
  ensureAttached($, session.attachment, session.ending)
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
 * destructive command asks its confirmation dialog, and any other run goes to the engine; an
 * interactive plan, implement or repair start opens the dashboard pane after its ok reply. A main-chat
 * run counts as in progress until it returns, so a summary that arrives meanwhile shows after its reply.
 */
function registerCommandRuns(on: ModOn, session: MainSession): void {
  for (const spec of CLAUDE_COMMAND_CATALOG) {
    on("command.run", { command: spec.name }, async ($, e) => {
      echoCommand($, spec.name, e.args)
      // A factory role process holds no main credential, so a makina command it receives is refused here.
      if (!(await isMainChatSession($))) {
        return { text: mainChatOnlyRefusal(spec.name) }
      }
      const paneText = await paneCommandReply($, spec.name, e.args, session.interactive)
      if (paneText !== undefined) {
        return { text: paneText }
      }
      return {
        text: await whileCommandRuns($, () => commandRunReply($, spec, e.args, session)),
      }
    })
  }
}

export { type MainSession, registerCommandRuns, registerCommands }
