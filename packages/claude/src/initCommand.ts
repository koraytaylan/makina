/**
 * The `/makina-init` run of the Claude Code engine: its flags, and the wizard asked through the mod's
 * dialogs when this session has a main chat to show them in.
 */
import { canonicalPath } from "@makina/core/fsCanonicalPath.ts"
import { initializeMakina } from "@makina/core/init.ts"
import { parseInitArguments } from "@makina/core/initAnswers.ts"
import type { InitWizardPort } from "@makina/core/initSettings.ts"
import type { CommandContext } from "./commandSupport.ts"
import { askThroughMod } from "./planQuestions.ts"
import { recordRunEvent } from "./runEvents.ts"

/** The folder argument as initializeMakina takes it: undefined when the person named none. */
function folderOrUndefined(folder: string): string | undefined {
  if (folder === "") {
    return undefined
  }
  return folder
}

/**
 * Initializes this folder or the given path, and tells the person where to restart Claude Code when
 * the initialized folder is not the one this session already runs in. Answers stated as flags are
 * written as given; with none, a first setup asks its questions through the mod's dialogs, which only a
 * session with a main chat can show, so a command without one takes the defaults and never waits.
 */
async function runInit(args: string, context: CommandContext): Promise<string> {
  const { folder, answers, setup, skipCheck } = parseInitArguments(args.trim())
  recordRunEvent("Initializing makina: setting up this folder.")
  let wizard: InitWizardPort | undefined
  if (context.sessionId !== undefined) {
    wizard = { ask: askThroughMod, signal: new AbortController().signal }
  }
  const { directory, report } = await initializeMakina(
    context.projectDir,
    folderOrUndefined(folder),
    "direct",
    { answers, setup, skipCheck, wizard },
  )
  if (directory === (await canonicalPath(context.projectDir))) {
    return report
  }
  return `${report}\nClaude Code cannot move this session; restart it in ${directory} to continue there.`
}

export { runInit }
