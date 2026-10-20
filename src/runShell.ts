import { spawn } from "node:child_process"
import { constants } from "node:os"
import process from "node:process"
import { StringDecoder } from "node:string_decoder"
import { executionEnvironment } from "./execution.ts"

const MAX_OUTPUT_BYTES = 67_108_864
/** Exit code for a gate the host terminated for exceeding its deadline or output bound. */
const TERMINATED_EXIT_CODE = 124
const SPAWN_ERROR_EXIT_CODE = 127
/** Shell convention: a process killed by signal N reports 128 + N. */
const SIGNAL_EXIT_CODE_BASE = 128
const INTERRUPTED_EXIT_CODE = 130
const DEFAULT_GATE_TIMEOUT_MS = 3_600_000
export const MAX_GATE_TIMEOUT_MS = 2_147_483_647

/** Why the host stopped a gate; the first cause wins, except that interruption always reports 130. */
type StopReason = "overflow" | "timeout" | "interrupt"

/** Captured gate exit status and combined output. */
interface ShellResult {
  code: number
  output: string
  timedOut?: boolean
}

/**
 * Run a gate in Bash with combined, bounded stdout and stderr, each decoded as UTF-8
 * by its own streaming decoder so a scalar split across reads is never corrupted.
 * Output overflow and deadlines kill the process group and return code 124 with a
 * diagnostic line; explicit cancellation returns 130; an external signal kill returns
 * 128 + the signal number and names the signal; spawn failure returns code 127 rather
 * than rejecting. When Bash exits, remaining members of its process group are reaped
 * so background jobs neither leak nor hold the output pipes open; descendants that
 * leave the group (for example via `setsid`) escape this best-effort reaping.
 * Scratch space is always cleaned up.
 */
export async function runShell(
  workdir: string,
  command: string,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_GATE_TIMEOUT_MS,
): Promise<ShellResult> {
  if (signal?.aborted) {
    return { code: INTERRUPTED_EXIT_CODE, output: "gate interrupted" }
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_GATE_TIMEOUT_MS) {
    throw new Error(
      `gate timeout must be a positive integer <= ${MAX_GATE_TIMEOUT_MS} milliseconds`,
    )
  }
  const environment = await executionEnvironment(workdir)
  try {
    if (signal?.aborted) return { code: INTERRUPTED_EXIT_CODE, output: "gate interrupted" }
    return await executeShell(workdir, command, {
      variables: environment.variables,
      signal,
      timeoutMs,
    })
  } finally {
    await environment.dispose()
  }
}

function executeShell(
  workdir: string,
  command: string,
  options: { variables: Record<string, string>; signal?: AbortSignal; timeoutMs: number },
): Promise<ShellResult> {
  const { variables, signal, timeoutMs } = options
  return new Promise((resolve) => {
    const child = spawn("/bin/bash", ["-c", command], {
      cwd: workdir,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...variables },
    })
    const output = new BoundedOutput()
    const diagnostics: string[] = []
    let reason: StopReason | undefined
    const reap = (): void => {
      const failure = child.pid ? killGroup(child.pid) : undefined
      if (failure) diagnostics.push(`gate process group could not be terminated: ${failure}`)
    }
    const stop = (cause: StopReason): void => {
      if (cause === "interrupt" || !reason) reason = cause
      reap()
    }
    const cancel = (): void => stop("interrupt")
    signal?.addEventListener("abort", cancel, { once: true })
    if (signal?.aborted) cancel()
    const timer = setTimeout(() => stop("timeout"), timeoutMs)
    child.stdout.on("data", (chunk: Buffer) => {
      if (output.add(output.stdout, chunk)) stop("overflow")
    })
    child.stderr.on("data", (chunk: Buffer) => {
      if (output.add(output.stderr, chunk)) stop("overflow")
    })
    const settle = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", cancel)
    }
    child.once("error", (error) => {
      settle()
      resolve({ code: SPAWN_ERROR_EXIT_CODE, output: error.message })
    })
    // Bash has exited: reap leftover group members, then let "close" drain the pipes.
    child.once("exit", reap)
    child.once("close", (code, exitSignal) => {
      settle()
      resolve(
        shellResult({ code, exitSignal, reason, timeoutMs, diagnostics, text: output.text() }),
      )
    })
  })
}

/** Map the raw exit and the host's stop cause to the reported gate result. */
function shellResult(outcome: {
  code: number | null
  exitSignal: NodeJS.Signals | null
  reason: StopReason | undefined
  timeoutMs: number
  diagnostics: string[]
  text: string
}): ShellResult {
  const { code, exitSignal, reason, timeoutMs, diagnostics, text } = outcome
  const lines = [...diagnostics]
  let status: number
  if (reason === "interrupt") status = INTERRUPTED_EXIT_CODE
  else if (reason === "timeout") {
    status = TERMINATED_EXIT_CODE
    lines.unshift(`gate timed out after ${timeoutMs} ms; process group terminated`)
  } else if (reason === "overflow") {
    status = TERMINATED_EXIT_CODE
    lines.unshift(`gate output exceeded ${MAX_OUTPUT_BYTES} bytes; process group terminated`)
  } else if (code !== null) status = code
  else if (exitSignal) {
    status = SIGNAL_EXIT_CODE_BASE + (constants.signals[exitSignal] ?? 0)
    lines.unshift(`gate process killed by ${exitSignal}`)
  } else status = SPAWN_ERROR_EXIT_CODE
  return {
    code: status,
    output: [text.trim(), ...lines].filter((line) => line !== "").join("\n"),
    ...(reason === "timeout" ? { timedOut: true } : {}),
  }
}

/**
 * Combined stdout/stderr text in arrival order, bounded by raw byte count. Each
 * stream has its own decoder so a partial scalar on one stream never merges with
 * the other; once the bound is crossed, partial scalars are dropped, not replaced.
 */
class BoundedOutput {
  readonly stdout = new StringDecoder("utf8")
  readonly stderr = new StringDecoder("utf8")
  private readonly parts: string[] = []
  private bytes = 0

  /** Append a chunk from `decoder`'s stream; true when the byte bound is exceeded. */
  add(decoder: StringDecoder, chunk: Buffer): boolean {
    const available = MAX_OUTPUT_BYTES - this.bytes
    if (available > 0) this.parts.push(decoder.write(chunk.subarray(0, available)))
    this.bytes += chunk.length
    return this.bytes > MAX_OUTPUT_BYTES
  }

  /** The decoded text; complete streams flush, truncated output drops trailing partial scalars. */
  text(): string {
    if (this.bytes <= MAX_OUTPUT_BYTES) this.parts.push(this.stdout.end(), this.stderr.end())
    return this.parts.join("")
  }
}

/**
 * SIGKILL a process group; an already-empty group is success. Never throws, because
 * it runs from timer, abort and exit callbacks; returns the failure message instead.
 */
function killGroup(pid: number): string | undefined {
  try {
    process.kill(-pid, "SIGKILL")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") return (error as Error).message
  }
  return undefined
}
