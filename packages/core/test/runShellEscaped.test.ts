import { expect, test } from "bun:test"
import process from "node:process"
import { runShellWith } from "../src/runShell.ts"
import { scratchDirectories } from "./execution.ts"
import { setsidCommand } from "./newSession.ts"
import {
  abortAfterFirstLine,
  EXPECTED_FAILURE_CODE,
  INTERRUPTED_EXIT_CODE,
  OUTPUT_LIMIT_EXIT_CODE,
  printedPid,
  STARTED_DEADLINE_MS,
} from "./runShellFixtures.ts"

const fixtures = scratchDirectories("makina-run-shell-")

/** Escaped descendants outlive every bound below, so only a forced settle can end the wait. */
const ESCAPED_SLEEP_SECONDS = 30
/** runShell's drain grace plus scheduling slack, far below the escaped descendant's lifetime. */
const ESCAPED_SETTLE_BOUND_MS = 3000
/** The file an escaped descendant writes its pid to once it has left the gate's group. */
const ESCAPED_PID_FILE = "escaped.pid"
/** Polls of Bash for {@link ESCAPED_PID_FILE}, 10 ms apart. */
const ESCAPED_PID_POLLS = 1000
const ESCAPED_DIAGNOSTIC =
  "a descendant outside the gate's process group still held the output pipes"
/** Above Bash's own runtime with an escaped descendant, below runShell's drain grace of one second. */
const PRE_DRAIN_DEADLINE_MS = 900

type ShellResult = Awaited<ReturnType<typeof runShellWith>>

/**
 * Run, in a scratch directory, a command whose first output line is the pid of a descendant that has already
 * left the gate's process group, then `tail`; kill the descendant afterwards whatever happens. `elapsed` runs
 * from that first line to the settled result. With `cancel`, the run is cancelled at that line.
 */
async function withEscapedDescendant(
  tail: string,
  { timeoutMs, cancel = false }: { timeoutMs?: number; cancel?: boolean },
): Promise<{ result: ShellResult; elapsed: number }> {
  const directory = await fixtures()
  const leave = `${setsidCommand()} /bin/sh -c 'echo $$ > ${ESCAPED_PID_FILE}; exec sleep ${ESCAPED_SLEEP_SECONDS}' &`
  const awaitLeft = `i=0; until [ -s ${ESCAPED_PID_FILE} ] || [ $i -ge ${ESCAPED_PID_POLLS} ]; do sleep 0.01; i=$((i+1)); done; cat ${ESCAPED_PID_FILE}`
  const line = abortAfterFirstLine()
  let signal: AbortSignal | undefined
  if (cancel) {
    ;({ signal } = line)
  }
  const result = await runShellWith(directory, `${leave} ${awaitLeft}${tail}`, {
    timeoutMs,
    signal,
    onOutput: line.onOutput,
  })
  const elapsed = Date.now() - line.lineAt()
  const pid = printedPid(result.output)
  try {
    process.kill(pid, "SIGKILL")
  } catch {
    // Already gone; the assertions below report any unexpected outcome.
  }
  return { result, elapsed }
}

test("a deadline settles even while an escaped descendant holds the output pipes", async () => {
  const { result, elapsed } = await withEscapedDescendant("; sleep 60", {
    timeoutMs: STARTED_DEADLINE_MS,
  })
  expect(elapsed).toBeLessThan(STARTED_DEADLINE_MS + ESCAPED_SETTLE_BOUND_MS)
  expect(result.code).toBe(OUTPUT_LIMIT_EXIT_CODE)
  expect(result.timedOut).toBe(true)
  expect(result.output).toContain(`timed out after ${STARTED_DEADLINE_MS} ms`)
  expect(result.output).toContain(ESCAPED_DIAGNOSTIC)
})

test("cancellation settles even while an escaped descendant holds the output pipes", async () => {
  const { result, elapsed } = await withEscapedDescendant("; sleep 60", { cancel: true })
  expect(elapsed).toBeLessThan(ESCAPED_SETTLE_BOUND_MS)
  expect(result.code).toBe(INTERRUPTED_EXIT_CODE)
  expect(result.output).toContain(ESCAPED_DIAGNOSTIC)
})

test("a normal exit settles with its own status while an escaped descendant holds the pipes", async () => {
  const { result, elapsed } = await withEscapedDescendant("; echo done; exit 7", {})
  expect(elapsed).toBeLessThan(ESCAPED_SETTLE_BOUND_MS)
  expect(result.code).toBe(EXPECTED_FAILURE_CODE)
  expect(result.timedOut).toBeUndefined()
  expect(result.output.split("\n").slice(1)).toEqual([
    "done",
    expect.stringContaining(ESCAPED_DIAGNOSTIC),
  ])
})

test("a deadline after Bash exits never relabels its status while an escaped descendant drains", async () => {
  const { result, elapsed } = await withEscapedDescendant("; exit 7", {
    timeoutMs: PRE_DRAIN_DEADLINE_MS,
  })
  // Measured from a moment after the deadline was armed, so the settle came after the deadline's time too.
  expect(elapsed).toBeGreaterThan(PRE_DRAIN_DEADLINE_MS)
  expect(elapsed).toBeLessThan(ESCAPED_SETTLE_BOUND_MS)
  expect(result.code).toBe(EXPECTED_FAILURE_CODE)
  expect(result.timedOut).toBeUndefined()
  expect(result.output).not.toContain("timed out")
  expect(result.output).toContain(ESCAPED_DIAGNOSTIC)
})
