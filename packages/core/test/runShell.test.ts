import { expect, spyOn, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { access, realpath } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { buildDirectory } from "../src/execution.ts"
import { CARGO_TARGET_DIR_KEY, GIT_DIR_KEY, GIT_INDEX_FILE_KEY } from "../src/externalKeys.ts"
import { GATE_TIMEOUT_RULE, isGateTimeout, runShell, runShellWith } from "../src/runShell.ts"
import { withEnv } from "./env.ts"
import { removeFixtures, scratchDirectories } from "./execution.ts"
import {
  abortAfterFirstLine,
  EXPECTED_FAILURE_CODE,
  GONE_POLL,
  INTERRUPTED_EXIT_CODE,
  OUTPUT_LIMIT_EXIT_CODE,
  printedPid,
  processGone,
  STARTED_DEADLINE_MS,
} from "./runShellFixtures.ts"
import { pollUntil } from "./timing.ts"

const fixtures = scratchDirectories("makina-run-shell-")

const TIMEOUT_MS = 100
/** The largest delay a JavaScript timer accepts, the gate timeout ceiling. */
const MAX_TIMER_DELAY_MS = 2_147_483_647
/** Shell convention for a command that could not be started. */
const SPAWN_ERROR_EXIT_CODE = 127
const SIGTERM_EXIT_CODE = 143
const SPLIT_DELAY_SECONDS = 0.05
const BACKGROUND_BOUND_MS = 5000
const EMOJI = "\u{1F600}"

test("gate output and failing exit codes are preserved", async () => {
  const result = await runShell(process.cwd(), "echo stdout; echo stderr >&2; exit 7")
  expect(result.code).toBe(EXPECTED_FAILURE_CODE)
  expect(result.output).toContain("stdout")
  expect(result.output).toContain("stderr")
})

test("a UTF-8 scalar split across pipe reads decodes intact", async () => {
  const result = await runShell(
    process.cwd(),
    `printf '\\360\\237'; sleep ${SPLIT_DELAY_SECONDS}; printf '\\230\\200\\n'`,
  )
  expect(result).toEqual({ code: 0, output: EMOJI })
})

test("an interleaved stderr write never corrupts a split stdout scalar", async () => {
  const result = await runShell(
    process.cwd(),
    `printf '\\360\\237'; sleep ${SPLIT_DELAY_SECONDS}; echo err >&2; sleep ${SPLIT_DELAY_SECONDS}; printf '\\230\\200'`,
  )
  expect(result).toEqual({ code: 0, output: `err\n${EMOJI}` })
})

test("a background job holding the output pipes neither stalls nor outlives the gate", async () => {
  const started = Date.now()
  const result = await runShell(process.cwd(), "sleep 60 & echo $!")
  expect(Date.now() - started).toBeLessThan(BACKGROUND_BOUND_MS)
  expect(result.code).toBe(0)
  const job = printedPid(result.output)
  expect(await pollUntil(() => processGone(job), GONE_POLL)).toBe(true)
})

test("a redirected background job is reaped when the gate exits", async () => {
  const result = await runShell(process.cwd(), "sleep 60 >/dev/null 2>&1 & echo $!")
  expect(result.code).toBe(0)
  const job = printedPid(result.output)
  expect(await pollUntil(() => processGone(job), GONE_POLL)).toBe(true)
})

test("invalid deadline values refuse execution under the shared gate timeout rule", async () => {
  expect(GATE_TIMEOUT_RULE).toBe(`must be an integer from 1 to ${MAX_TIMER_DELAY_MS} milliseconds`)
  expect([1, MAX_TIMER_DELAY_MS].map(isGateTimeout)).toEqual([true, true])
  const invalid = [0, -1, SPLIT_DELAY_SECONDS, MAX_TIMER_DELAY_MS + 1, Number.NaN, "100"]
  expect(invalid.map(isGateTimeout)).toEqual(invalid.map(() => false))
  await expect(runShell(process.cwd(), "true", undefined, 0)).rejects.toThrow(
    `gate timeout ${GATE_TIMEOUT_RULE}`,
  )
})

test("inherited Git repository and index overrides never redirect Git inside a gate", async () => {
  const root = await fixtures()
  const checkout = join(root, "checkout")
  const foreign = join(root, "foreign")
  for (const directory of [checkout, foreign]) {
    spawnSync("git", ["init", "-q", directory], { stdio: "ignore" })
  }
  const redirect = {
    [GIT_DIR_KEY]: join(foreign, ".git"),
    [GIT_INDEX_FILE_KEY]: join(foreign, ".git", "index"),
  }
  const result = await withEnv(redirect, () =>
    runShell(checkout, "git rev-parse --absolute-git-dir"),
  )
  expect(result).toEqual({ code: 0, output: await realpath(join(checkout, ".git")) })
})

test("an external signal kill reports its signal rather than command-not-found", async () => {
  const result = await runShell(process.cwd(), "echo before; kill -TERM $$")
  expect(result.code).toBe(SIGTERM_EXIT_CODE)
  expect(result.output).toBe("before\ngate process killed by SIGTERM")
})

test("a gate deadline kills descendants and reports its millisecond bound", async () => {
  const result = await runShell(
    process.cwd(),
    "sleep 60 & echo $!; wait",
    undefined,
    STARTED_DEADLINE_MS,
  )
  expect(result.code).toBe(OUTPUT_LIMIT_EXIT_CODE)
  expect(result.timedOut).toBe(true)
  expect(result.output).toContain(`timed out after ${STARTED_DEADLINE_MS} ms`)
  const job = printedPid(result.output)
  expect(await pollUntil(() => processGone(job), GONE_POLL)).toBe(true)
})

test("an unset CARGO_TARGET_DIR still builds into the checkout's own target directory", async () => {
  const probe = 'unset CARGO_TARGET_DIR; printf "%s" "$CARGO_BUILD_TARGET_DIR"'
  expect((await runShell(process.cwd(), probe)).output).toBe(
    `${buildDirectory(process.cwd())}/target`,
  )
})

test("gate environments override shared Cargo targets and clean private scratch", async () => {
  await withEnv({ [CARGO_TARGET_DIR_KEY]: "/shared-target" }, async () => {
    const first = await runShell(process.cwd(), 'printf "%s\\n%s" "$CARGO_TARGET_DIR" "$TMPDIR"')
    const second = await runShell(process.cwd(), 'printf "%s\\n%s" "$CARGO_TARGET_DIR" "$TMPDIR"')
    const [target, scratch] = first.output.split("\n")
    expect(target).toBe(`${buildDirectory(process.cwd())}/target`)
    expect(second.output.split("\n")[0]).toBe(target)
    expect(second.output.split("\n")[1]).not.toBe(scratch)
    await expect(access(scratch ?? "")).rejects.toThrow()
    expect(buildDirectory(`${process.cwd()}/sibling`)).not.toBe(buildDirectory(process.cwd()))
  })
})

test("a command Node refuses to spawn synchronously settles as exit 127 instead of rejecting", async () => {
  const result = await runShell(process.cwd(), "echo a\u0000b")
  expect(result.code).toBe(SPAWN_ERROR_EXIT_CODE)
  expect(result.terminated).toBe(true)
  expect(result.output).toContain("null bytes")
})

test("a deadline and a run that exits on its own differ in whether the host terminated them", async () => {
  const timed = await runShell(process.cwd(), "sleep 60", undefined, TIMEOUT_MS)
  expect(timed.timedOut).toBe(true)
  expect(timed.terminated).toBe(true)
  const exited = await runShell(process.cwd(), `exit ${EXPECTED_FAILURE_CODE}`)
  expect(exited.code).toBe(EXPECTED_FAILURE_CODE)
  expect(exited.terminated).toBeUndefined()
})

test("an asynchronous spawn error such as a missing working directory settles as exit 127", async () => {
  const missing = join(await fixtures(), "missing")
  try {
    const result = await runShell(missing, "echo unreachable")
    expect(result.code).toBe(SPAWN_ERROR_EXIT_CODE)
    expect(result.terminated).toBe(true)
    expect(result.output).not.toContain("unreachable")
  } finally {
    // A path that never existed is no scratch entry, so its build directory is removed by name.
    await removeFixtures([missing])
  }
})

test("explicit task-tool cancellation kills the gate process group", async () => {
  const result = await runShellWith(
    process.cwd(),
    "sleep 60 & echo $!; wait",
    abortAfterFirstLine(),
  )
  expect(result.code).toBe(INTERRUPTED_EXIT_CODE)
  const job = printedPid(result.output)
  expect(await pollUntil(() => processGone(job), GONE_POLL)).toBe(true)
})

test("a non-Error group-kill failure still reaches the gate diagnostics", async () => {
  const kill = process.kill.bind(process)
  // The group really dies, then the kill reports a thrown non-Error value.
  const spy = spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
    const delivered = kill(pid, signal)
    if (pid < 0 && signal === "SIGKILL") {
      // Typed unknown so the thrown value stays a non-Error without a bare string throw.
      const denied: unknown = "kill denied"
      throw denied
    }
    return delivered
  })
  try {
    const result = await runShellWith(
      process.cwd(),
      "sleep 60 & echo started; wait",
      abortAfterFirstLine(),
    )
    expect(result.code).toBe(INTERRUPTED_EXIT_CODE)
    expect(result.output).toContain("gate process group could not be terminated: kill denied")
  } finally {
    spy.mockRestore()
  }
})

test("an already interrupted gate never starts", async () => {
  const controller = new AbortController()
  controller.abort()
  expect(await runShell(process.cwd(), "exit 0", controller.signal)).toEqual({
    code: INTERRUPTED_EXIT_CODE,
    output: "gate interrupted",
  })
})
