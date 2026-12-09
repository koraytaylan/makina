/**
 * One process that contends for a guard, run as a child by `lockGuard.test.ts`: it takes the guard
 * up to the given number of times, and appends a line to the log at the start and at the end of each
 * hold. Arguments: the guard, the log, this contender's name, its holds, and the time at which it
 * stops (epoch milliseconds, 0 for none). With a stop time a refused attempt is skipped, not fatal.
 */
import { appendFile } from "node:fs/promises"
import process from "node:process"
import { LockHeldError, underLockGuard } from "../src/checkpointLock.ts"
import { REPEAT, repeatSequentially } from "../src/sequential.ts"

const ARGUMENTS_START = 2

const [guard = "", log = "", name = "", holds = "", until = "0"] =
  process.argv.slice(ARGUMENTS_START)
const stopAt = Number(until)

await repeatSequentially(async (attempt) => {
  if (attempt >= Number(holds) || (stopAt > 0 && Date.now() >= stopAt)) {
    return
  }
  try {
    await underLockGuard(guard, "the contended guard is busy", async () => {
      await appendFile(log, `+${name}\n`)
      await appendFile(log, `-${name}\n`)
    })
  } catch (error) {
    if (stopAt === 0 || !(error instanceof LockHeldError)) {
      throw error
    }
  }
  return REPEAT
})
