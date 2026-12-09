/**
 * One process that takes a guard as the released version did, run as a child by `lockGuard.test.ts`:
 * `mkdir` the guard (an existing one is waited for a millisecond), hold it empty, then remove it
 * with its contents. It appends a line to the log at the start and at the end of each hold, until
 * the given time (epoch milliseconds). Arguments: the guard, the log, this contender's name, the stop time.
 */
import { appendFile, mkdir, rm } from "node:fs/promises"
import process from "node:process"
import { setTimeout as delay } from "node:timers/promises"
import { errorCode } from "../src/errorMessage.ts"
import { REPEAT, repeatSequentially } from "../src/sequential.ts"

const ARGUMENTS_START = 2
const RETRY_MS = 1

const [guard = "", log = "", name = "", until = "0"] = process.argv.slice(ARGUMENTS_START)

await repeatSequentially(async () => {
  if (Date.now() >= Number(until)) {
    return
  }
  try {
    await mkdir(guard)
  } catch (error) {
    if (errorCode(error) !== "EEXIST") {
      throw error
    }
    await delay(RETRY_MS)
    return REPEAT
  }
  await appendFile(log, `+${name}\n`)
  await appendFile(log, `-${name}\n`)
  await rm(guard, { recursive: true, force: true })
  await delay(RETRY_MS)
  return REPEAT
})
