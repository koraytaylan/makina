import { afterEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { BASH_PROGRAM } from "@makina/core/execution.ts"
import { TMPDIR_KEY } from "@makina/core/externalKeys.ts"
import { implementingArchitectRules } from "@makina/core/factoryRoles.ts"
import { signalProcessGroup } from "@makina/core/processGroup.ts"
import { sandboxAvailable } from "@makina/core/roleConfinement.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { roleSystemPrompt } from "../src/roleAgentSpec.ts"
import { roleArguments } from "../src/roleProcessArguments.ts"
import { ROLE_TOOL_GUIDANCE } from "../src/roleRules.ts"
import {
  MAX_KEPT_SHELL_JOBS,
  ROLE_SHELL_GUIDANCE,
  recordedShellCommand,
  SHELL_JOBS_DIRECTORY,
  shellJobsDirectory,
} from "../src/roleShellJobs.ts"
import { runCommand } from "./claudeRoleCommand.ts"
import { ask, type Fixture, fixture, removeRoleHookFixtures, scratch } from "./claudeRoleHarness.ts"
import { withRoleVariables } from "./claudeRoleShellScreenFixture.ts"

/** One call a test started in its own process group, and its exit. */
interface StartedCall {
  shell: ReturnType<typeof spawn>
  exited: Promise<number | null>
}

/** Calls the running test started, whose groups are killed after it whatever its outcome. */
const calls: StartedCall[] = []

afterEach(async () => {
  await forEachSequentially(calls.splice(0), async ({ shell, exited }) => {
    signalProcessGroup(shell.pid ?? 0, "SIGKILL")
    await within(exited, "started call exit")
  })
  await removeRoleHookFixtures()
})

/** Whether this host creates the sandboxes the tests below run their commands in. */
const BUBBLEWRAP = await sandboxAvailable(process.cwd())

/** How long a stopped or killed job may take to show its state: past the recorder's two-second look. */
const STATE_WINDOW_MS = 10_000

/** Finished jobs a test makes beyond the bound, all of which a start must remove. */
const PAST_BOUND = 8

/** Digits of a made-up finished job's index in its name, so the names sort in order. */
const FAKE_INDEX_DIGITS = 2

/** How often, and how many times, a test looks for a job's first record: about ten seconds. */
const RECORD_POLL = { attempts: 200, intervalMs: 50 }

/**
 * Bound on a test that starts a recorded call and waits for its record, then for its state: both waits whole,
 * with headroom, so their own errors name a slow sandbox rather than the test's limit.
 */
const JOB_TEST_TIMEOUT_MS = 25_000

/** Resolves once some recorded job reads `running`; fails past the poll budget. */
async function untilRunning(jobs: string): Promise<void> {
  const running = await pollUntil(
    async () =>
      existsSync(jobs) && (await states(jobs).catch((): string[] => [])).includes("running"),
    RECORD_POLL,
  )
  if (!running) {
    throw new Error("no job of the role ever read running")
  }
}

/** A role whose shell environment names a private build directory, as every factory role's does. */
async function jobFixture(): Promise<{ f: Fixture; jobs: string }> {
  const base = await fixture(implementingArchitectRules())
  const build = await scratch()
  const tmp = join(build, "tmp")
  await mkdir(tmp)
  const f = await withRoleVariables(base, implementingArchitectRules(), { [TMPDIR_KEY]: tmp })
  return { f, jobs: join(build, SHELL_JOBS_DIRECTORY) }
}

/** The command the hook rewrites one Bash call to. */
async function rewritten(f: Fixture, command: string): Promise<string> {
  const verdict = await ask(f, "Bash", { command })
  if (verdict.decision !== "allow") {
    throw new Error(`the hook refused ${command}: ${String(verdict.reason)}`)
  }
  return String(verdict.input?.command)
}

/** The state of every recorded job, oldest first. */
async function states(jobs: string): Promise<string[]> {
  const names = (await readdir(jobs)).sort()
  return Promise.all(
    names.map(async (name) => (await readFile(join(jobs, name, "state"), "utf8")).trim()),
  )
}

/**
 * Starts one rewritten call as Claude Code does, in its own process group, and resolves when it exits. The group
 * is killed after the test.
 */
function startCall(command: string, cwd: string): StartedCall {
  const shell = spawn(BASH_PROGRAM, ["-c", command], { cwd, detached: true, stdio: "ignore" })
  const exited = new Promise<number | null>((resolve) => shell.once("exit", resolve))
  const call = { shell, exited }
  calls.push(call)
  return call
}

test("a role's shell record lies beside its TMPDIR, and a role with no TMPDIR keeps none", () => {
  expect(shellJobsDirectory({ [TMPDIR_KEY]: "/build/a1/tmp" })).toBe(
    `/build/a1/${SHELL_JOBS_DIRECTORY}`,
  )
  expect(shellJobsDirectory({})).toBeUndefined()
  expect(shellJobsDirectory({ [TMPDIR_KEY]: "" })).toBeUndefined()
})

/** The system prompt a role process's command line appends. */
function appendedSystemPrompt(): string | undefined {
  const spec = {
    sessionId: "6f1f4c4e-1f0c-4e5d-9a52-3f9c2b1d7a10",
    pin: { model: "haiku", effort: "low" },
  } as Parameters<typeof roleArguments>[0]
  const flags = { allowedTools: [], disallowedTools: [], settings: {} } as unknown as Parameters<
    typeof roleArguments
  >[1]
  const args = roleArguments(spec, flags, "/state/mcp.json", false)
  return args[args.indexOf("--append-system-prompt") + 1]
}

test("both role runtimes are told how to see and stop their own shell jobs", () => {
  expect(roleSystemPrompt(undefined)).toContain(ROLE_SHELL_GUIDANCE)
  expect(roleSystemPrompt("Be brief.")).toContain(ROLE_SHELL_GUIDANCE)
  expect(appendedSystemPrompt()).toContain(ROLE_SHELL_GUIDANCE)
})

test("both role runtimes are told to load a deferred host tool before reporting it missing", () => {
  expect(ROLE_TOOL_GUIDANCE).toContain("load it with ToolSearch")
  expect(roleSystemPrompt(undefined)).toContain(ROLE_TOOL_GUIDANCE)
  expect(appendedSystemPrompt()).toContain(ROLE_TOOL_GUIDANCE)
})

describe.skipIf(!BUBBLEWRAP)("a recorded command under bubblewrap", () => {
  test("a command runs recorded with its streams and exit status untouched", async () => {
    const { f, jobs } = await jobFixture()
    const run = await runCommand(
      await rewritten(f, `echo out; echo err >&2; echo kept > "$MAKINA_SHELL_JOB/output"; exit 3`),
      f.checkout,
    )
    expect(run).toEqual({ code: 3, stdout: "out\n", stderr: "err\n" })
    const [job] = await readdir(jobs)
    const record = join(jobs, String(job))
    expect(await readFile(join(record, "state"), "utf8")).toBe("exit 3\n")
    expect(await readFile(join(record, "command"), "utf8")).toContain("exit 3")
    expect(await readFile(join(record, "output"), "utf8")).toBe("kept\n")
  })

  test(
    "a later call sees a command an earlier call left running and stops it, before it can write",
    async () => {
      const { f, jobs } = await jobFixture()
      const late = join(f.checkout, "late.txt")
      const first = startCall(await rewritten(f, `sleep 31; echo late > ${late}`), f.checkout)
      await untilRunning(jobs)
      // The later call's own namespace hides the first call's processes, so only the record shows it.
      const seen = await runCommand(
        await rewritten(
          f,
          `pgrep -fx 'sleep 31' || echo unseen; for j in "$MAKINA_SHELL_JOBS"/*/; do grep -qx running "$j/state" && touch "$j/stop"; done; true`,
        ),
        f.checkout,
      )
      expect(seen.stdout).toBe("unseen\n")
      await within(first.exited, "stopped call exit", STATE_WINDOW_MS)
      expect(await states(jobs)).toEqual(["stopped", "exit 0"])
      expect(existsSync(late)).toBe(false)
    },
    JOB_TEST_TIMEOUT_MS,
  )
})

describe.skipIf(!BUBBLEWRAP)("a later call under bubblewrap", () => {
  test(
    "a call killed outright reads as killed to the next call, never as running",
    async () => {
      const { f, jobs } = await jobFixture()
      const first = startCall(await rewritten(f, "sleep 30"), f.checkout)
      await untilRunning(jobs)
      process.kill(-(first.shell.pid ?? 0), "SIGKILL")
      await within(first.exited, "killed call exit")
      const next = await runCommand(
        await rewritten(f, `cat "$MAKINA_SHELL_JOBS"/*/state`),
        f.checkout,
      )
      expect(next.stdout).toBe("killed\nrunning\n")
      expect(await states(jobs)).toEqual(["killed", "exit 0"])
    },
    JOB_TEST_TIMEOUT_MS,
  )

  test(
    "a start removes the oldest finished jobs past the bound, and keeps one that still runs",
    async () => {
      const { f, jobs } = await jobFixture()
      startCall(await rewritten(f, "sleep 30"), f.checkout)
      await untilRunning(jobs)
      const [held] = await readdir(jobs)
      // Older finished jobs, named before the running one.
      await Promise.all(
        Array.from({ length: MAX_KEPT_SHELL_JOBS + PAST_BOUND }, async (_, index) => {
          const dir = join(
            jobs,
            `20000101T0000${String(index).padStart(FAKE_INDEX_DIGITS, "0")}Z-1`,
          )
          await mkdir(dir)
          await writeFile(join(dir, "state"), "exit 0\n")
        }),
      )
      await runCommand(await rewritten(f, "true"), f.checkout)
      const kept = await readdir(jobs)
      expect(kept.length).toBe(MAX_KEPT_SHELL_JOBS)
      expect(kept).toContain(String(held))
      expect(kept).not.toContain("20000101T000000Z-1")
    },
    JOB_TEST_TIMEOUT_MS,
  )
})

const NO_WATCHER_STALL_MS = 1000

test("short recorded command finishes immediately without waiting for the 2s watcher poll", async () => {
  const { f } = await jobFixture()
  const command = await rewritten(f, "echo fast")
  const startedAt = Date.now()
  const result = await runCommand(command, f.checkout)
  const elapsedMs = Date.now() - startedAt
  expect(result.stdout.trim()).toBe("fast")
  expect(elapsedMs).toBeLessThan(NO_WATCHER_STALL_MS)
})

test("recordedShellCommand reads states with builtin read, zero-pads RANDOM, and drops %N on macOS", () => {
  const macos = recordedShellCommand("echo hi", "/build/jobs", "macos")
  expect(macos).toContain("read -r state")
  expect(macos).not.toContain("cat -- ")
  expect(macos).toContain("printf -v tag")
  expect(macos).toContain("%Y%m%dT%H%M%SZ")
  expect(macos).not.toContain("%N")

  const linux = recordedShellCommand("echo hi", "/build/jobs", "linux")
  expect(linux).toContain("read -r state")
  expect(linux).not.toContain("cat -- ")
  expect(linux).toContain("printf -v tag")
  expect(linux).toContain("%Y%m%dT%H%M%S.%NZ")
})
