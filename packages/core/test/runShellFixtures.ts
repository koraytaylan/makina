import { spawnSync } from "node:child_process"

/** A deadline that fires only after Bash has started its jobs and printed their pids, even on a loaded machine. */
export const STARTED_DEADLINE_MS = 2000
export const OUTPUT_LIMIT_EXIT_CODE = 124
export const EXPECTED_FAILURE_CODE = 7
export const INTERRUPTED_EXIT_CODE = 130

/**
 * How long a background job the gate's end killed is given to leave the process list: the kill is sent before
 * the gate returns, and the kernel ends the job a moment later.
 */
export const GONE_POLL = { attempts: 100, intervalMs: 10 }

/**
 * The pid a command printed on the first line of its output.
 * @throws When that line is no pid, so a missing line never reads as a process that is gone.
 */
export function printedPid(output: string): number {
  const line = output.split("\n")[0] ?? ""
  const pid = Number(line)
  if (!(Number.isInteger(pid) && pid > 0)) {
    throw new Error(`expected a pid on the first output line, got ${JSON.stringify(line)}`)
  }
  return pid
}

/** Whether `pid` no longer runs (absent or an unreaped zombie). */
export function processGone(pid: number): boolean {
  const status = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
  }).stdout.trim()
  return status === "" || status.startsWith("Z")
}

/**
 * The options of a run that is cancelled once its output holds a whole line, so cancellation never races the
 * shell's start, and the times of that line and of the cancellation.
 */
export function abortAfterFirstLine(): {
  signal: AbortSignal
  onOutput: (text: string) => void
  lineAt: () => number
} {
  const controller = new AbortController()
  let text = ""
  let at = 0
  return {
    signal: controller.signal,
    onOutput: (chunk) => {
      text += chunk
      if (text.includes("\n") && !controller.signal.aborted) {
        at = Date.now()
        controller.abort()
      }
    },
    lineAt: () => at,
  }
}
