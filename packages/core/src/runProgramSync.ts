/**
 * The synchronous form of a system program's run (runProgram.ts), with the parts both forms share. It signals no
 * process group itself, so processGroup.ts can read the process list through it while runProgram.ts signals a
 * program's group through processGroup.ts.
 */

import { spawnSync } from "node:child_process"
import { errorMessage } from "./errorMessage.ts"
import type { ProgramOptions, ProgramRun } from "./runProgram.ts"

/** The directory every program runs in, which always exists. */
const PROGRAM_DIRECTORY = "/"

function failed(reason: string): ProgramRun {
  return { ended: "failed", reason }
}

/** The run of a program whose exit `code` and `signal` Node reported, with its collected output. */
function exitRun(
  executable: string,
  status: { code: number | null; signal: NodeJS.Signals | null },
  output: { stdout: string; stderr: string },
): ProgramRun {
  if (status.code === null) {
    return failed(`${executable} was ended by ${status.signal ?? "an unknown signal"}`)
  }
  return { ended: "exited", code: status.code, ...output }
}

/**
 * The run of a program for a caller that cannot wait, such as a sampler read between two task starts. It blocks
 * until the program ends, so it is only for a program that answers at once; its deadline still bounds the wait.
 */
function runProgramSync(
  executable: string,
  args: readonly string[],
  options: ProgramOptions,
): ProgramRun {
  const result = spawnSync(executable, [...args], {
    cwd: PROGRAM_DIRECTORY,
    env: { ...options.variables },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: options.timeoutMs,
    maxBuffer: options.maxBytes,
    killSignal: "SIGKILL",
  })
  if (result.error !== undefined) {
    return failed(`${executable} gave no answer: ${errorMessage(result.error)}`)
  }
  return exitRun(
    executable,
    { code: result.status, signal: result.signal },
    { stdout: result.stdout, stderr: result.stderr },
  )
}

export { exitRun, failed, PROGRAM_DIRECTORY, runProgramSync }
