/** The journal's record of each Git invocation the host runs (git.ts). */
import { errorMessage } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import type { RunResult } from "./gitProcess.ts"
import { journalEvent } from "./journal.ts"

/** Runs one Git invocation and records it with what it answered, or with how it failed. */
async function journaled(
  invocation: { cwd: string; args: string[]; input: string | undefined },
  run: () => Promise<RunResult>,
): Promise<RunResult> {
  const started = Date.now()
  try {
    const result = await run()
    journalGit({ ...invocation, ms: Date.now() - started }, result)
    return result
  } catch (error) {
    journalGit({ ...invocation, ms: Date.now() - started }, { error: errorMessage(error) })
    throw error
  }
}

/** Longest part of one Git stream, and of its input, a journal keeps. */
const MAX_JOURNALED_GIT_CHARACTERS = 65_536

/** Records one Git invocation and what it answered. */
function journalGit(
  invocation: { cwd: string; args: string[]; input: string | undefined; ms: number },
  answer: RunResult | { error: string },
): void {
  const bounded = (text: string): string => excerpt(text, MAX_JOURNALED_GIT_CHARACTERS)
  const { input, ...rest } = invocation
  let outcome: Readonly<Record<string, unknown>> = { ...answer }
  if ("stdout" in answer) {
    outcome = { code: answer.code, stdout: bounded(answer.stdout), stderr: bounded(answer.stderr) }
  }
  journalEvent("git", {
    ...rest,
    ...(input !== undefined && { input: bounded(input) }),
    ...outcome,
  })
}

export { journaled }
