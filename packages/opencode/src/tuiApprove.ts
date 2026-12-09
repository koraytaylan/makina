/**
 * A typed `/makina-approve` in the OpenCode TUI. The server's command lands the approval at once; typed
 * in a TUI it asks first, as Claude Code's does and as a press on the run panel's approve line does,
 * unless the person typed the confirm flag. What was typed (the target and a trailing `--start`) goes to
 * the server's command unchanged, minus the confirm flag. OpenCode runs a TUI command registered with
 * arguments for the typed name before it looks for the server's command of that name, so this one is
 * the typed `/makina-approve` of a TUI and the server's stays the one headless clients and the panel's
 * press reach by `client.session.command`.
 */

import { approvalArguments } from "@makina/core/approvalWording.ts"
import { APPROVE_COMMAND_NAME, CONFIRM_FLAG } from "@makina/core/commandText.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { APPROVE_CONFIRM_LABEL, approveQuestion, CANCEL_LABEL } from "@makina/core/nowAction.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { routeSessionId } from "./runPanel.ts"
import { READABLE_TOAST_DURATION_MS } from "./tuiCommand.ts"
import {
  NO_SESSION_MESSAGE,
  REFUSED_TITLE,
  sendCommandToSession,
  showCancelled,
  tell,
  typed,
} from "./tuiNowActions.ts"

/** What separates the words of a typed command. */
const WORD_SEPARATOR = /\s+/u

/** The word a toast and a cancellation name the command by. */
const APPROVE_LABEL = "Approve"

/** `text` as its words without the confirm flag, and whether it held one. */
function withoutConfirmFlag(text: string): { readonly words: string; readonly confirmed: boolean } {
  const all = text.split(WORD_SEPARATOR).filter((word) => word !== "")
  return {
    words: all.filter((word) => word !== CONFIRM_FLAG).join(" "),
    confirmed: all.includes(CONFIRM_FLAG),
  }
}

/**
 * Run a typed `/makina-approve`: refuse with no session, ask `approveQuestion` unless the confirm flag
 * was typed, then send the server's command with the typed arguments to the session. A cancel or a
 * dismissal changes nothing.
 */
async function runApprove(context: TuiContext, input: string | undefined): Promise<void> {
  const sessionId = routeSessionId(context)
  if (sessionId === undefined) {
    tell(context, NO_SESSION_MESSAGE, "error", REFUSED_TITLE)
    return
  }
  const { words, confirmed } = withoutConfirmFlag(input ?? "")
  const command = { name: APPROVE_COMMAND_NAME, args: words }
  if (!confirmed) {
    const answer = await context.ui.dialog.confirm({
      title: approveQuestion(approvalArguments(words).target),
      message: `Sends ${typed(command)} to this session.`,
      label: { confirm: APPROVE_CONFIRM_LABEL, cancel: CANCEL_LABEL },
    })
    if (answer !== true) {
      showCancelled(context, APPROVE_LABEL)
      return
    }
  }
  try {
    await sendCommandToSession(context, sessionId, command)
  } catch (cause) {
    tell(context, errorMessage(cause), "error", `Could not send ${APPROVE_LABEL}`)
    return
  }
  context.ui.toast.show({
    title: APPROVE_LABEL,
    message: `Sent ${typed(command)}; its reply arrives in the conversation.`,
    variant: "info",
    duration: READABLE_TOAST_DURATION_MS,
  })
}

export { runApprove }
