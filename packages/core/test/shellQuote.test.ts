import { expect, test } from "bun:test"
import { shellQuote } from "../src/execution.ts"
import { runShell } from "../src/runShell.ts"
import { scratchDirectories } from "./execution.ts"

const quoteFixture = scratchDirectories("makina-quote-")
/** Deadline for the shell that reads a quoted word back. */
const READ_BACK_TIMEOUT_MS = 10_000

test("shellQuote yields one POSIX single-quoted word that a shell reads back unchanged", async () => {
  const directory = await quoteFixture()
  const value = 'it\'s $HOME `id` "x"'
  expect(shellQuote(value)).toBe(`'it'\\''s $HOME \`id\` "x"'`)
  const { output } = await runShell(
    directory,
    `printf %s ${shellQuote(value)}`,
    undefined,
    READ_BACK_TIMEOUT_MS,
  )
  expect(output).toBe(value)
})
