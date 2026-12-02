import { expect, spyOn, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { access, mkdir, mkdtemp, realpath } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { buildDirectory, fixtureScratchRoot } from "../src/execution.ts"
import { CARGO_TARGET_DIR_KEY, GIT_DIR_KEY, GIT_INDEX_FILE_KEY } from "../src/externalKeys.ts"
import { GATE_TIMEOUT_RULE, isGateTimeout, runShell } from "../src/runShell.ts"
import { withEnv } from "./env.ts"
import { removeFixtures } from "./execution.ts"
import { setsidCommand } from "./newSession.ts"

const TIMEOUT_MS = 100
/** The largest delay a JavaScript timer accepts, the gate timeout ceiling. */
const MAX_TIMER_DELAY_MS = 2_147_483_647
const OUTPUT_LIMIT_EXIT_CODE = 124
const OUTPUT_LIMIT_BYTES = 67_108_864
const EXPECTED_FAILURE_CODE = 7
const OMITTED_NOTE = /^\[\d+ earlier output bytes omitted\]\n/u
/** The retained tail plus one pipe chunk and the note, far below the 64 MiB run bound. */
const RETAINED_LIMIT_BYTES = 5_000_000
const SCALAR_RUN_LENGTH = 1024
/** Shell convention for a command that could not be started. */
const SPAWN_ERROR_EXIT_CODE = 127
const INTERRUPTED_EXIT_CODE = 130
const SIGTERM_EXIT_CODE = 143
const SPLIT_DELAY_SECONDS = 0.05
const BACKGROUND_BOUND_MS = 5000
/** Escaped descendants outlive every bound below, so only a forced settle can end the wait. */
const ESCAPED_SLEEP_SECONDS = 30
/** runShell's drain grace plus scheduling slack, far below the escaped descendant's lifetime. */
const ESCAPED_SETTLE_BOUND_MS = 3000
/** Lets the background `setsid` leave the group before Bash exits and reaps the group. */
const SETSID_SETTLE_SECONDS = 0.2
const ESCAPED_DIAGNOSTIC =
  "a descendant outside the gate's process group still held the output pipes"
/** Above Bash's own runtime with an escaped descendant, below runShell's drain grace. */
const PRE_DRAIN_DEADLINE_MS = 600
const EMOJI = "\u{1F600}"
const REPLACEMENT_CHARACTER = "\uFFFD"

/** Whether `pid` no longer runs (absent or an unreaped zombie). */
function processGone(pid: number): boolean {
  const status = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
  }).stdout.trim()
  return status === "" || status.startsWith("Z")
}

test("gate output and failing exit codes are preserved", async () => {
  const result = await runShell(process.cwd(), "echo stdout; echo stderr >&2; exit 7")
  expect(result.code).toBe(EXPECTED_FAILURE_CODE)
  expect(result.output).toContain("stdout")
  expect(result.output).toContain("stderr")
})

test("gate output overflow stays bounded", async () => {
  const result = await runShell(process.cwd(), `head -c ${OUTPUT_LIMIT_BYTES + 1} /dev/zero`)
  expect(result.code).toBe(OUTPUT_LIMIT_EXIT_CODE)
  const diagnostic = `\ngate output exceeded ${OUTPUT_LIMIT_BYTES} bytes; process group terminated`
  expect(result.output.endsWith(diagnostic)).toBe(true)
  expect(result.output).toMatch(OMITTED_NOTE)
  expect(result.output.length).toBeLessThan(RETAINED_LIMIT_BYTES)
})

test("output truncated inside a multibyte scalar drops the partial scalar", async () => {
  const command = `head -c ${OUTPUT_LIMIT_BYTES - 1} /dev/zero | tr '\\0' a; printf '\\360\\237\\230\\200'`
  const result = await runShell(process.cwd(), command)
  expect(result.code).toBe(OUTPUT_LIMIT_EXIT_CODE)
  expect(result.output).not.toContain(REPLACEMENT_CHARACTER)
  expect(result.output).toContain("a".repeat(SCALAR_RUN_LENGTH))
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
  expect(processGone(Number(result.output))).toBe(true)
})

test("a redirected background job is reaped when the gate exits", async () => {
  const result = await runShell(process.cwd(), "sleep 60 >/dev/null 2>&1 & echo $!")
  expect(result.code).toBe(0)
  expect(processGone(Number(result.output))).toBe(true)
})

/** Run `body` with an escaped `setsid` descendant, killing it afterwards whatever happens. */
async function withEscapedDescendant(
  tail: string,
  run: (command: string) => Promise<Awaited<ReturnType<typeof runShell>>>,
): Promise<{ result: Awaited<ReturnType<typeof runShell>>; elapsed: number }> {
  const started = Date.now()
  const result = await run(`${setsidCommand()} sleep ${ESCAPED_SLEEP_SECONDS} & echo $!${tail}`)
  const elapsed = Date.now() - started
  const pid = Number(result.output.split("\n")[0])
  try {
    process.kill(pid, "SIGKILL")
  } catch {
    // Already gone; the assertions below report any unexpected outcome.
  }
  return { result, elapsed }
}

test("invalid deadline values refuse execution under the shared gate timeout rule", async () => {
  expect(GATE_TIMEOUT_RULE).toBe(`must be an integer from 1 to ${MAX_TIMER_DELAY_MS} milliseconds`)
  expect([1, MAX_TIMER_DELAY_MS].map(isGateTimeout)).toEqual([true, true])
  const invalid = [0, -1, SPLIT_DELAY_SECONDS, MAX_TIMER_DELAY_MS + 1, Number.NaN, "100"]
  expect(invalid.map(isGateTimeout)).toEqual(invalid.map(() => false))
  await expect(runShell(process.cwd(), "true", undefined, 0)).rejects.toThrow(
    `gate timeout ${GATE_TIMEOUT_RULE}`,
  )
})

test("a deadline settles even while an escaped descendant holds the output pipes", async () => {
  const { result, elapsed } = await withEscapedDescendant("; sleep 60", (command) =>
    runShell(process.cwd(), command, undefined, TIMEOUT_MS),
  )
  expect(elapsed).toBeLessThan(ESCAPED_SETTLE_BOUND_MS)
  expect(result.code).toBe(OUTPUT_LIMIT_EXIT_CODE)
  expect(result.timedOut).toBe(true)
  expect(result.output).toContain(`timed out after ${TIMEOUT_MS} ms`)
  expect(result.output).toContain(ESCAPED_DIAGNOSTIC)
})

test("cancellation settles even while an escaped descendant holds the output pipes", async () => {
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  const { result, elapsed } = await withEscapedDescendant("; sleep 60", (command) =>
    runShell(process.cwd(), command, signal),
  )
  expect(elapsed).toBeLessThan(ESCAPED_SETTLE_BOUND_MS)
  expect(result.code).toBe(INTERRUPTED_EXIT_CODE)
  expect(result.output).toContain(ESCAPED_DIAGNOSTIC)
})

test("a normal exit settles with its own status while an escaped descendant holds the pipes", async () => {
  const { result, elapsed } = await withEscapedDescendant(
    `; sleep ${SETSID_SETTLE_SECONDS}; echo done; exit 7`,
    (command) => runShell(process.cwd(), command),
  )
  expect(elapsed).toBeLessThan(ESCAPED_SETTLE_BOUND_MS)
  expect(result.code).toBe(EXPECTED_FAILURE_CODE)
  expect(result.timedOut).toBeUndefined()
  expect(result.output.split("\n").slice(1)).toEqual([
    "done",
    expect.stringContaining(ESCAPED_DIAGNOSTIC),
  ])
})

test("a deadline after Bash exits never relabels its status while an escaped descendant drains", async () => {
  const { result, elapsed } = await withEscapedDescendant(
    `; sleep ${SETSID_SETTLE_SECONDS}; exit 7`,
    (command) => runShell(process.cwd(), command, undefined, PRE_DRAIN_DEADLINE_MS),
  )
  expect(elapsed).toBeGreaterThan(PRE_DRAIN_DEADLINE_MS)
  expect(elapsed).toBeLessThan(ESCAPED_SETTLE_BOUND_MS)
  expect(result.code).toBe(EXPECTED_FAILURE_CODE)
  expect(result.timedOut).toBeUndefined()
  expect(result.output).not.toContain("timed out")
  expect(result.output).toContain(ESCAPED_DIAGNOSTIC)
})

test("inherited Git repository and index overrides never redirect Git inside a gate", async () => {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const root = await mkdtemp(join(fixtureScratchRoot(), "makina-gate-git-"))
  try {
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
  } finally {
    await removeFixtures([root])
  }
})

test("an external signal kill reports its signal rather than command-not-found", async () => {
  const result = await runShell(process.cwd(), "echo before; kill -TERM $$")
  expect(result.code).toBe(SIGTERM_EXIT_CODE)
  expect(result.output).toBe("before\ngate process killed by SIGTERM")
})

test("a gate deadline kills descendants and reports its millisecond bound", async () => {
  const result = await runShell(process.cwd(), "sleep 60 & echo $!; wait", undefined, TIMEOUT_MS)
  expect(result.code).toBe(OUTPUT_LIMIT_EXIT_CODE)
  expect(result.timedOut).toBe(true)
  expect(result.output).toContain(`timed out after ${TIMEOUT_MS} ms`)
  expect(processGone(Number(result.output.split("\n")[0]))).toBe(true)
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
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const root = await mkdtemp(join(fixtureScratchRoot(), "makina-gate-spawn-"))
  try {
    const result = await runShell(join(root, "missing"), "echo unreachable")
    expect(result.code).toBe(SPAWN_ERROR_EXIT_CODE)
    expect(result.terminated).toBe(true)
    expect(result.output).not.toContain("unreachable")
  } finally {
    await removeFixtures([root, join(root, "missing")])
  }
})

test("explicit task-tool cancellation kills the gate process group", async () => {
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  const result = await runShell(process.cwd(), "sleep 60 & echo $!; wait", signal)
  expect(result.code).toBe(INTERRUPTED_EXIT_CODE)
  expect(processGone(Number(result.output.trim()))).toBe(true)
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
    const result = await runShell(process.cwd(), "sleep 60 & wait", AbortSignal.timeout(TIMEOUT_MS))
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
