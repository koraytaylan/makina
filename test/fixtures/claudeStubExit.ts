/**
 * Part of the Claude role-process stub: see claudeStub.ts.
 */

import process from "node:process"
import { NEWLINE } from "../../src/claude/roleSession.ts"

/** Named delay between the two halves of the split stderr message, in milliseconds. */
const STDERR_SPLIT_MS = 50

/** A two-byte UTF-8 character, written across two stderr writes. */
const SPLIT_CHARACTER = "\u00e9"

const EXIT_FAILURE = 1

/**
 * Writes a stderr message whose two-byte character is split across two writes, then exits 1. A
 * decoder that works per chunk turns the character into replacement characters.
 */
export function exitWithSplitStderr(): void {
  const [first, second] = Buffer.from(SPLIT_CHARACTER)
  process.stderr.write(Buffer.concat([Buffer.from("resume failed: "), Buffer.from([first ?? 0])]))
  setTimeout(() => {
    process.stderr.write(Buffer.from([second ?? 0, NEWLINE]), () => process.exit(EXIT_FAILURE))
  }, STDERR_SPLIT_MS)
}
