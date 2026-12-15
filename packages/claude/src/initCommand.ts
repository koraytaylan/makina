/**
 * The `/makina-init` run of the Claude Code engine: its flags, and the wizard asked through the mod's
 * dialogs when this session has a main chat to show them in.
 */
import { canonicalPath } from "@makina/core/fsCanonicalPath.ts"
import { initializeMakina } from "@makina/core/init.ts"
import { parseInitArguments } from "@makina/core/initAnswers.ts"
import type { InitWizardPort } from "@makina/core/initSettings.ts"
import { ENGINE_COMMAND_TIMEOUT_MS } from "./bridgeProtocol.ts"
import { invalidateCheckoutRootCache } from "./checkoutRootCache.ts"
import type { CommandContext } from "./commandSupport.ts"
import { askThroughMod } from "./planQuestions.ts"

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
  let wizard: InitWizardPort | undefined
  let wizardStop: AbortController | undefined
  if (context.sessionId !== undefined) {
    wizardStop = new AbortController()
    const signals = [wizardStop.signal, AbortSignal.timeout(ENGINE_COMMAND_TIMEOUT_MS)]
    if (context.signal !== undefined) {
      signals.push(context.signal)
    }
    wizard = { ask: askThroughMod, signal: AbortSignal.any(signals) }
  }
  try {
    const { directory, report } = await initializeMakina(
      context.projectDir,
      folderOrUndefined(folder),
      "direct",
      { answers, setup, skipCheck, wizard },
    )
    invalidateCheckoutRootCache()
    if (directory === (await canonicalPath(context.projectDir))) {
      return report
    }
    return `${report}\nClaude Code cannot move this session; restart it in ${directory} to continue there.`
  } finally {
    wizardStop?.abort()
  }
}

export { runInit }
