/**
 * The `/makina-init` wizard of the OpenCode TUI. The questions are the host-neutral ones of the
 * core's wizard, put as the TUI's own dialogs: an option is picked from a list and any other answer is
 * typed into a prompt. The answers are then sent as the flags of the server's `/makina-init`, which
 * writes the settings, so the server stays the one writer and keeps working where no dialog exists.
 */

import { INIT_COMMAND_TEXT } from "@makina/core/commandText.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { tryRepositoryRoot } from "@makina/core/gitRepository.ts"
import { initFlags, parseInitArguments, SKIP_CHECK_FLAG } from "@makina/core/initAnswers.ts"
import { remoteForgeOf, wizardContext } from "@makina/core/initSettings.ts"
import { runInitWizard } from "@makina/core/initWizard.ts"
import type { InitAsk, InitCheck, InitWizardContext } from "@makina/core/initWizardAsk.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { invokingLocation, showCancelledToast } from "./tuiCommand.ts"

/** The option that opens a prompt for an answer the list does not hold. */
const OTHER_OPTION = "Type another answer…"

/** Unique marker for the option that opens the prompt, so no listed answer can equal it. */
const OTHER_VALUE = Symbol("other")

/** The session the TUI shows, which the server command is sent to. */
function currentSessionId(context: TuiContext): string | undefined {
  const route = context.ui.router.current()
  if (route.type === "session") {
    return route[SESSION_ID_FIELD]
  }
  return undefined
}

/** One question as dialogs: its options, then a prompt when the person types their own. */
async function askOne(
  context: TuiContext,
  question: Parameters<InitAsk>[0][number],
): Promise<string | undefined> {
  const picked = await context.ui.dialog.select<string | typeof OTHER_VALUE>({
    title: `${question.header}: ${question.question}`,
    options: [
      ...question.options.map((option) => ({ title: option, value: option })),
      { title: OTHER_OPTION, value: OTHER_VALUE },
    ],
    current: question.options[question.recommended],
  })
  if (picked === undefined) {
    return undefined
  }
  if (picked !== OTHER_VALUE) {
    return picked
  }
  return context.ui.dialog.prompt({ title: question.header, description: question.question })
}

/** The wizard's port over the TUI's dialogs; one answer per question, undefined once any is dismissed. */
function dialogAsk(context: TuiContext): InitAsk {
  return async (questions, signal) => {
    const answers: string[] = []
    for (const question of questions) {
      if (signal.aborted) {
        return
      }
      // Dialogs are shown one after another, as a person answers them.
      // biome-ignore lint/performance/noAwaitInLoops: each dialog replaces the one before it.
      const answer = await askOne(context, question)
      if (answer === undefined) {
        return
      }
      answers.push(answer)
    }
    return answers
  }
}

/** What the wizard is told of the repository the session is in: its settings as defaults, and the check of the answers. */
async function repositoryContext(
  context: TuiContext,
  checked: { last?: InitCheck },
): Promise<InitWizardContext> {
  const root = await tryRepositoryRoot(invokingLocation(context).directory)
  if (root === undefined) {
    return {}
  }
  return wizardContext(root, await remoteForgeOf(root), undefined, checked)
}

/**
 * Runs `/makina-init` from the TUI: flags the person already typed go to the server command as they
 * are, a bare command asks the wizard's questions first, with the settings the repository already has
 * as the defaults and the answers checked against their services. Answers saved after a failed check
 * go with the flag that says so. Dismissing any dialog changes nothing.
 */
async function runInit(context: TuiContext, input: string | undefined): Promise<void> {
  const typed = (input ?? "").trim()
  const parsed = parseInitArguments(typed)
  const sessionId = currentSessionId(context)
  if (sessionId === undefined) {
    context.ui.toast.show({
      title: "Makina init refused",
      message: "Open a session first: the setup is sent to it.",
      variant: "error",
    })
    return
  }
  let text = typed
  if (Object.keys(parsed.answers).length === 0) {
    const checked: { last?: InitCheck } = {}
    let wizard: InitWizardContext = {}
    if (parsed.folder === "") {
      wizard = await repositoryContext(context, checked)
    }
    const answers = await runInitWizard(dialogAsk(context), new AbortController().signal, wizard)
    if (answers === undefined) {
      showCancelledToast(context)
      return
    }
    let skipCheck = ""
    if (checked.last?.ok === false) {
      skipCheck = `--${SKIP_CHECK_FLAG}`
    }
    text = [parsed.folder, initFlags(answers), skipCheck].filter((part) => part !== "").join(" ")
  }
  try {
    await context.client.session.command({
      [SESSION_ID_FIELD]: sessionId,
      name: INIT_COMMAND_TEXT.name,
      text,
      delivery: "steer",
    })
  } catch (error) {
    context.ui.toast.show({
      title: "Makina init failed",
      message: errorMessage(error),
      variant: "error",
    })
  }
}

export { runInit }
