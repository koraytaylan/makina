import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { errorCode } from "../src/errorMessage.ts"
import { type ProgramRun, runProgram } from "../src/runProgram.ts"
import { runProgramSync } from "../src/runProgramSync.ts"
import { scratchDirectories } from "./execution.ts"
import { pollUntil, within } from "./timing.ts"

const scratch = scratchDirectories("makina-run-program-")

const SHELL = "/bin/sh"
/** The one variable each test program is given. */
const VARIABLE = "MAKINA_PROGRAM_TEST"
const OPTIONS = { variables: { [VARIABLE]: "seen" }, timeoutMs: 5000, maxBytes: 1024 }
/** A deadline short enough that a sleeping program misses it. */
const SHORT_DEADLINE_MS = 200
/** A deadline a sleeping program misses only after it has written its pid, even on a loaded machine. */
const STARTED_DEADLINE_MS = 2000
/** Polls, about five seconds, for a killed program to be gone. */
const GONE_BUDGET = { attempts: 500, intervalMs: 10 }

/** Whether no process has `pid` any more. */
function gone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return errorCode(error) === "ESRCH"
  }
}

test("a program's exit status, stdout and stderr come back apart, in the environment it was given alone", async () => {
  const script = `printf "%s|" "$${VARIABLE}"; [ -n "$HOME" ] || printf none; echo oops >&2; exit 3`
  const expected: ProgramRun = { ended: "exited", code: 3, stdout: "seen|none", stderr: "oops\n" }
  expect(await runProgram(SHELL, ["-c", script], OPTIONS)).toEqual(expected)
  expect(runProgramSync(SHELL, ["-c", script], OPTIONS)).toEqual(expected)
})

test("a program that misses its deadline fails and is killed", async () => {
  const pidFile = join(await scratch(), "pid")
  const run = await within(
    runProgram(SHELL, ["-c", `echo $$ > '${pidFile}'; exec sleep 30`], {
      ...OPTIONS,
      timeoutMs: STARTED_DEADLINE_MS,
    }),
    "the deadline",
  )
  expect(run).toEqual({
    ended: "failed",
    reason: `${SHELL} gave no answer within ${STARTED_DEADLINE_MS} ms`,
  })
  const pid = Number(await readFile(pidFile, "utf8"))
  expect(await pollUntil(() => gone(pid), GONE_BUDGET)).toBe(true)
  const blocked = runProgramSync(SHELL, ["-c", "exec sleep 30"], {
    ...OPTIONS,
    timeoutMs: SHORT_DEADLINE_MS,
  })
  expect(blocked.ended).toBe("failed")
})

test("a program that writes past its bound fails", async () => {
  const flood = ["-c", "while :; do echo xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx; done"]
  expect(await within(runProgram(SHELL, flood, OPTIONS), "the overflow")).toEqual({
    ended: "failed",
    reason: `${SHELL} wrote more than ${OPTIONS.maxBytes} bytes`,
  })
  expect(runProgramSync(SHELL, flood, OPTIONS).ended).toBe("failed")
})

test("a program that cannot start, or that a signal ends, fails naming why", async () => {
  const missing = await runProgram("/nonexistent/program", [], OPTIONS)
  expect(missing.ended).toBe("failed")
  expect(runProgramSync("/nonexistent/program", [], OPTIONS).ended).toBe("failed")
  expect(await runProgram(SHELL, ["-c", "kill -KILL $$"], OPTIONS)).toEqual({
    ended: "failed",
    reason: `${SHELL} was ended by SIGKILL`,
  })
})
