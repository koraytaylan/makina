import { spawn } from "node:child_process"
import process from "node:process"

const GATE_TIMEOUT_MINUTES = 15
const MILLISECONDS_PER_MINUTE = 60_000
const GATE_TIMEOUT_MS = GATE_TIMEOUT_MINUTES * MILLISECONDS_PER_MINUTE
const MAX_OUTPUT_BYTES = 67_108_864
const TIMED_OUT_EXIT_CODE = 124
const SPAWN_ERROR_EXIT_CODE = 127
const INTERRUPTED_EXIT_CODE = 130

/**
 * Run a gate in Bash with combined, bounded stdout and stderr.
 * Timeout or output overflow kills the process group and returns code 124;
 * spawn failure returns code 127 rather than rejecting.
 */
export function runShell(
  workdir: string,
  command: string,
  timeoutMs = GATE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<{ code: number; output: string }> {
  if (signal?.aborted)
    return Promise.resolve({ code: INTERRUPTED_EXIT_CODE, output: "gate interrupted" })
  return new Promise((resolve) => {
    const child = spawn("/bin/bash", ["-c", command], {
      cwd: workdir,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const chunks: string[] = []
    let bytes = 0
    let stopped = false
    let interrupted = false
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
    const collect = (chunk: Buffer): void => {
      const available = MAX_OUTPUT_BYTES - bytes
      chunks.push(chunk.subarray(0, Math.max(0, available)).toString())
      bytes += chunk.length
      if (bytes > MAX_OUTPUT_BYTES) terminate()
    }
    child.stdout.on("data", collect)
    child.stderr.on("data", collect)
    const timer = setTimeout(terminate, timeoutMs)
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
            ? TIMED_OUT_EXIT_CODE
            : (code ?? SPAWN_ERROR_EXIT_CODE),
        output: chunks.join("").trim(),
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
