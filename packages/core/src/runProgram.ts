/**
 * A system program the host runs to read the machine's state (`ps`, `lsof`, `sysctl`): by absolute path, with
 * its arguments as words and no shell, under a deadline and a byte bound, in an environment the caller states
 * whole. Its answer keeps stdout and stderr apart and its exit status exact, so a reader can tell "no such
 * process" from a failure. Such a program starts no process of its own, so only a deadline or an overflow
 * signals its group; a normal exit leaves nothing behind to reap.
 */

import { type ChildProcessByStdio, spawn, spawnSync } from "node:child_process"
import type { Readable, Writable } from "node:stream"
import { errorMessage } from "./errorMessage.ts"
import { noop } from "./noop.ts"
import { signalProcessGroup } from "./processGroup.ts"

/** What a program came to: its exit status and output, or why it gave no usable answer. */
type ProgramRun =
  | {
      readonly ended: "exited"
      readonly code: number
      readonly stdout: string
      readonly stderr: string
    }
  | { readonly ended: "failed"; readonly reason: string }

/** How a program runs. */
interface ProgramOptions {
  /** The program's whole environment: nothing of the host's own is passed on. */
  readonly variables: Readonly<Record<string, string>>
  readonly timeoutMs: number
  /** Bound on stdout and stderr together; a program that writes more is killed and fails. */
  readonly maxBytes: number
  /** What the program reads on its standard input, which is closed after it; none, and the input is empty. */
  readonly input?: string
}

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

function startProgram(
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

/** Both outputs of a program, bounded together; `add` answers false once the bound is crossed. */
function boundedOutput(maxBytes: number): {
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

/** Settles `resolve` with what the started program comes to: its exit, its deadline or its overflow. */
function settleProgram(
  child: ChildProcessByStdio<Writable, Readable, Readable>,
  executable: string,
  options: ProgramOptions,
  resolve: (run: ProgramRun) => void,
): void {
  const output = boundedOutput(options.maxBytes)
  let settled = false
  const finish = (run: ProgramRun): void => {
    if (!settled) {
      settled = true
      clearTimeout(timer)
      resolve(run)
    }
  }
  // A deadline or an overflow settles at once, without waiting for the pipes to close.
  const stop = (reason: string): void => {
    if (child.pid !== undefined) {
      signalProcessGroup(child.pid, "SIGKILL")
    }
    child.stdout.destroy()
    child.stderr.destroy()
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
  child.stdout.on("data", collect("stdout"))
  child.stderr.on("data", collect("stderr"))
  child.once("error", (error) => finish(failed(`${executable} could not start: ${error.message}`)))
  child.once("close", (code, signal) =>
    finish(exitRun(executable, { code, signal }, output.text())),
  )
}

/** Runs `executable` with `args` and settles with its answer; it never rejects. */
function runProgram(
  executable: string,
  args: readonly string[],
  options: ProgramOptions,
): Promise<ProgramRun> {
  return new Promise((resolve) => {
    const child = startProgram(executable, args, options)
    if ("ended" in child) {
      resolve(child)
      return
    }
    settleProgram(child, executable, options, resolve)
  })
}

/**
 * {@link runProgram} for a caller that cannot wait, such as a sampler read between two task starts. It blocks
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

export type { ProgramOptions, ProgramRun }
export { runProgram, runProgramSync }
