/**
 * The `/makina-init` wizard of the OpenCode TUI. The questions are the host-neutral ones of the
 * core's wizard, put as the TUI's own dialogs: an option is picked from a list and any other answer is
 * typed into a prompt. The answers are then sent as the flags of the server's `/makina-init`, which
 * writes the settings, so the server stays the one writer and keeps working where no dialog exists.
 */

import { resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { INIT_COMMAND_TEXT } from "@makina/core/commandText.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { canonicalPath } from "@makina/core/fsCanonicalPath.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { tryRepositoryRoot } from "@makina/core/gitRepository.ts"
import { expandInitializationPath } from "@makina/core/init.ts"
import {
  initFlags,
  parseInitArguments,
  SETUP_FLAG,
  SKIP_CHECK_FLAG,
} from "@makina/core/initAnswers.ts"
import { remoteForgeFor, type WizardChecks, wizardContext } from "@makina/core/initSettings.ts"
import { runInitWizard } from "@makina/core/initWizard.ts"
import type { InitAsk, InitWizardContext } from "@makina/core/initWizardAsk.ts"
import { findSequentially } from "@makina/core/sequential.ts"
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
    // Dialogs are shown one after another, as a person answers them; a dismissal ends the questions.
    const ended = await findSequentially(questions, async (question) => {
      if (signal.aborted) {
        return true
      }
      const answer = await askOne(context, question)
      if (answer === undefined) {
        return true
      }
      answers.push(answer)
    })
    if (ended) {
      return
    }
    return answers
  }
}

/** What the wizard is told of the repository the session or folder targets: its settings as defaults, and the check of the answers. */
async function repositoryContext(
  context: TuiContext,
  folder: string,
  checked: WizardChecks,
): Promise<InitWizardContext> {
  const baseDir = invokingLocation(context).directory
  if (folder === "") {
    const root = await tryRepositoryRoot(baseDir)
    if (root === undefined) {
      return {}
    }
    return wizardContext(root, await remoteForgeFor(root, {}), checked)
  }
  const candidate = await canonicalPath(resolve(baseDir, expandInitializationPath(folder)))
  if (!(await pathPresent(candidate))) {
    return {}
  }
  const found = await tryRepositoryRoot(candidate)
  if (found !== candidate) {
    return {}
  }
  return wizardContext(found, await remoteForgeFor(found, {}), checked)
}

/**
 * Runs `/makina-init` from the TUI: flags the person already typed go to the server command as they
 * are, a bare command asks the wizard's questions first, with the settings the repository already has
 * as the defaults and the answers checked against their services. The answers go with the flag that
 * says they are a whole setup, and, when saved after a failed check, the flag that says so. Dismissing
 * any dialog changes nothing.
 */
async function runInit(context: TuiContext, input: string | undefined): Promise<void> {
  const typed = (input ?? "").trim()
  const sessionId = currentSessionId(context)
  if (sessionId === undefined) {
    context.ui.toast.show({
      title: "Makina init refused",
      message: "Open a session first: the setup is sent to it.",
      variant: "error",
    })
    return
  }
  try {
    const parsed = parseInitArguments(typed)
    let text = typed
    if (Object.keys(parsed.answers).length === 0 && !parsed.setup && !parsed.skipCheck) {
      const checked: WizardChecks = {}
      const wizard = await repositoryContext(context, parsed.folder, checked)
      const answers = await runInitWizard(dialogAsk(context), new AbortController().signal, wizard)
      if (answers === undefined) {
        showCancelledToast(context)
        return
      }
      if (
        wizard.current !== undefined &&
        checked.last?.ok === true &&
        isDeepStrictEqual(answers, wizard.current)
      ) {
        context.ui.toast.show({
          title: "Makina settings checked",
          message: checked.last.lines.join(" ") || "Settings checked — nothing changed.",
          variant: "success",
        })
        return
      }
      let checkFlag = ""
      if (checked.last?.ok === false) {
        checkFlag = `--${SKIP_CHECK_FLAG}`
      }
      // The wizard's answers are whole, so the server writes them as they are rather than over the settings.
      text = [parsed.folder, initFlags(answers), `--${SETUP_FLAG}`, checkFlag]
        .filter((part) => part !== "")
        .join(" ")
    }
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
