/**
 * The synchronous form of a system program's run (runProgram.ts), with the parts both forms share. It signals no
 * process group itself, so processGroup.ts can read the process list through it while runProgram.ts signals a
 * program's group through processGroup.ts.
 */

import { type ChildProcessByStdio, spawn, spawnSync } from "node:child_process"
import type { Readable, Writable } from "node:stream"
import { errorMessage } from "./errorMessage.ts"
import { noop } from "./noop.ts"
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

function startProgramProcess(
  executable: string,
  args: readonly string[],
  options: ProgramOptions,
): ChildProcessByStdio<Writable, Readable, Readable> | ProgramRun {
  try {
    const child = spawn(executable, [...args], {
      cwd: PROGRAM_DIRECTORY,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...options.variables },
    })
    // A program that ends before it reads its input leaves a broken pipe, which its exit status already tells.
    child.stdin.on("error", noop)
    child.stdin.end(options.input ?? "")
    return child
  } catch (error) {
    return failed(`${executable} could not start: ${errorMessage(error)}`)
  }
}

function boundedProgramOutput(maxBytes: number): {
  add: (stream: "stdout" | "stderr", chunk: Buffer) => boolean
  text: () => { stdout: string; stderr: string }
} {
  const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] }
  let bytes = 0
  return {
    add(stream, chunk) {
      bytes += chunk.length
      chunks[stream].push(chunk)
      return bytes <= maxBytes
    },
    text: () => ({
      stdout: Buffer.concat(chunks.stdout).toString("utf8"),
      stderr: Buffer.concat(chunks.stderr).toString("utf8"),
    }),
  }
}

function runProgramAsync(
  executable: string,
  args: readonly string[],
  options: ProgramOptions,
  killGroup: (pid: number) => void,
): Promise<ProgramRun> {
  const started = startProgramProcess(executable, args, options)
  if ("ended" in started) {
    return Promise.resolve(started)
  }
  return new Promise((resolve) => {
    const output = boundedProgramOutput(options.maxBytes)
    let settled = false
    const finish = (run: ProgramRun): void => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve(run)
      }
    }
    const stop = (reason: string): void => {
      if (started.pid !== undefined) {
        killGroup(started.pid)
      }
      started.stdout.destroy()
      started.stderr.destroy()
      finish(failed(reason))
    }
    const timer = setTimeout(
      () => stop(`${executable} gave no answer within ${options.timeoutMs} ms`),
      options.timeoutMs,
    )
    const collect = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
      if (!output.add(stream, chunk)) {
        stop(`${executable} wrote more than ${options.maxBytes} bytes`)
      }
    }
    started.stdout.on("data", collect("stdout"))
    started.stderr.on("data", collect("stderr"))
    started.once("error", (error) =>
      finish(failed(`${executable} could not start: ${error.message}`)),
    )
    started.once("close", (code, signal) =>
      finish(exitRun(executable, { code, signal }, output.text())),
    )
  })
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

export { exitRun, failed, PROGRAM_DIRECTORY, runProgramAsync, runProgramSync }
