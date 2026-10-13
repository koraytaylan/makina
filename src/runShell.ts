import { spawn } from "node:child_process"
import process from "node:process"
import { executionEnvironment } from "./execution.ts"

const MAX_OUTPUT_BYTES = 67_108_864
const OUTPUT_LIMIT_EXIT_CODE = 124
const SPAWN_ERROR_EXIT_CODE = 127
const INTERRUPTED_EXIT_CODE = 130
export const DEFAULT_GATE_TIMEOUT_MS = 3_600_000
export const MAX_GATE_TIMEOUT_MS = 2_147_483_647

/**
 * Run a gate in Bash with combined, bounded stdout and stderr.
 * Output overflow kills the process group and returns code 124;
 * deadlines and explicit cancellation kill descendants; scratch space is always cleaned up.
 * spawn failure returns code 127 rather than rejecting.
 */
export async function runShell(
  workdir: string,
  command: string,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_GATE_TIMEOUT_MS,
): Promise<{ code: number; output: string; timedOut?: boolean }> {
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
): Promise<{ code: number; output: string; timedOut?: boolean }> {
  const { variables, signal, timeoutMs } = options
  return new Promise((resolve) => {
    const child = spawn("/bin/bash", ["-c", command], {
      cwd: workdir,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...variables },
    })
    const chunks: string[] = []
    let bytes = 0
    let stopped = false
    let interrupted = false
    let timedOut = false
    const terminate = (): void => {
      stopped = true
      if (child.pid) killGroup(child.pid)
    }
    const cancel = (): void => {
      interrupted = true
      terminate()
    }
    signal?.addEventListener("abort", cancel, { once: true })
    if (signal?.aborted) cancel()
    const timer = setTimeout(() => {
      timedOut = true
      terminate()
    }, timeoutMs)
    const collect = (chunk: Buffer): void => {
      const available = MAX_OUTPUT_BYTES - bytes
      chunks.push(chunk.subarray(0, Math.max(0, available)).toString())
      bytes += chunk.length
      if (bytes > MAX_OUTPUT_BYTES) terminate()
    }
    child.stdout.on("data", collect)
    child.stderr.on("data", collect)
    child.once("error", (error) => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", cancel)
      resolve({ code: SPAWN_ERROR_EXIT_CODE, output: error.message })
    })
    child.once("close", (code) => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", cancel)
      resolve({
        code: interrupted
          ? INTERRUPTED_EXIT_CODE
          : stopped
            ? OUTPUT_LIMIT_EXIT_CODE
            : (code ?? SPAWN_ERROR_EXIT_CODE),
        output: `${chunks.join("").trim()}${timedOut ? `\ngate timed out after ${timeoutMs} ms; process group terminated` : ""}`,
        ...(timedOut ? { timedOut: true } : {}),
      })
    })
  })
}

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
  }
}
