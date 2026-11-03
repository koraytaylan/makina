/**
 * The engine context and argument helpers shared by the Phase 4 mod command runs. A run receives
 * its raw argument text and the directory the engine was launched in. Destructive runs use
 * parseConfirmation, and runs that take no arguments refuse any text they do not accept.
 */

import { excerpt } from "../excerpt.ts"
import { MAX_COMMAND_TEXT_CHARS } from "./bridgeProtocol.ts"
import { argumentWords, CONFIRM_FLAG } from "./commandCatalog.ts"

/** Where a command runs: the directory the engine was launched in. */
interface CommandContext {
  readonly projectDir: string
}

/** Splits the argument text and separates the --yes confirmation from the rest. */
function parseConfirmation(args: string): { readonly confirmed: boolean; readonly rest: string } {
  const words = argumentWords(args)
  return {
    confirmed: words.includes(CONFIRM_FLAG),
    rest: words.filter((word) => word !== CONFIRM_FLAG).join(" "),
  }
}

/** Refuses any argument text a command does not accept; empty text is accepted. */
function requireNoArguments(rest: string, usage: string): void {
  if (rest !== "") {
    throw new Error(
      `unexpected argument "${excerpt(rest, MAX_COMMAND_TEXT_CHARS)}"; usage: ${usage}`,
    )
  }
}

export type { CommandContext }
export { parseConfirmation, requireNoArguments }
