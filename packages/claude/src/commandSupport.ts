/**
 * The engine context and argument helpers shared by the Phase 4 mod command runs. A run receives
 * its raw argument text and the directory the engine was launched in. Destructive runs read the
 * --yes confirmation with parseConfirmation (commandCatalog.ts), and runs that take no arguments
 * refuse any text they do not accept.
 */

import { asRefusal } from "@makina/core/errorMessage.ts"
import { excerpt } from "@makina/core/excerpt.ts"
import { MAX_COMMAND_TEXT_CHARS } from "./bridgeProtocol.ts"
import type { CommandRegistry } from "./contract.ts"

/**
 * Where a command runs: the directory the engine was launched in, the main chat's session id when
 * the host reported one (the progress band finds that session's run through it, and an approval
 * reports to it), and the commands the core registered on this engine (an approval runs the core's).
 */
interface CommandContext {
  readonly projectDir: string
  readonly sessionId?: string
  readonly commands?: Pick<CommandRegistry, "find">
  readonly signal?: AbortSignal
}

/** Refuses any argument text a command does not accept; empty text is accepted. */
function requireNoArguments(rest: string, usage: string): void {
  if (rest !== "") {
    throw new Error(
      asRefusal(`unexpected argument "${excerpt(rest, MAX_COMMAND_TEXT_CHARS)}"; usage: ${usage}`),
    )
  }
}

export type { CommandContext }
export { requireNoArguments }
