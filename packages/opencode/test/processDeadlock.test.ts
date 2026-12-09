import { afterEach, describe, expect, test } from "bun:test"
import { type ChildProcess, spawn } from "node:child_process"
import { open, readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { PARENT_ID_KEY, TMPDIR_KEY } from "@makina/core/externalKeys.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { hasLinuxKernel, hostPlatform } from "@makina/core/hostPlatform.ts"
import {
  deadlockWatch,
  futexSyscall,
  stopDeadlocked,
  waitsForGood,
} from "@makina/core/processDeadlock.ts"
import { promptAndExtract } from "@makina/core/promptTurn.ts"
import { finishRoleSession } from "@makina/core/roleFinish.ts"
import { spawnSession } from "@makina/core/roleSpawn.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import type { SessionInfo } from "@makina/core/sessionShapes.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { Fake } from "./fakeSessionApi.ts"

const scratch = scratchDirectories("makina-deadlock-")

/** The variable the watched processes carry, as a role's private `TMPDIR` is carried. */
const MARK = "MAKINA_DEADLOCK_TEST"

/** Python source of `lines`, one statement per line. */
function source(...lines: string[]): string {
  return lines.join("\n")
}

/** A lock taken twice by its only thread: an untimed wait on a private futex that nothing can wake. */
const SELF_DEADLOCK = source(
  "import threading",
  "lock = threading.Lock()",
  "lock.acquire()",
  "lock.acquire()",
)

/** Two threads, each waiting for good on a lock the other never releases. */
const TWO_THREAD_DEADLOCK = source(
  "import threading",
  "lock = threading.Lock()",
  "lock.acquire()",
  "threading.Thread(target=lock.acquire).start()",
  "lock.acquire()",
)

/** A lock taken twice with a timeout: a timed wait, which ends on its own. */
const TIMED_WAIT = source(
  "import threading",
  "lock = threading.Lock()",
  "lock.acquire()",
  "lock.acquire(True, 600)",
)

/** A sleep: a timer wait, never a lock. */
const SLEEP = source("import time", "time.sleep(600)")

/** A call number the unit cases name as `futex`; the judgement takes it from its caller. */
const FUTEX = 202
/** The `futex` call number of arm64 Linux. */
const ARM64_FUTEX = 98

/** Whether this system shows a thread's system call, which only Linux does. */
const READS_SYSTEM_CALLS = hasLinuxKernel(hostPlatform())

/** How long a fixture is given to reach its wait: four seconds, inside a test's five. */
const WAIT_BUDGET = { attempts: 200, intervalMs: 20 }

interface Fixture {
  readonly child: ChildProcess
  readonly pid: number
  readonly output: string
  readonly exited: Promise<void>
}

/** Every fixture the running test started, ended after it whatever its outcome. */
const fixtures: Fixture[] = []

afterEach(async () => {
  await forEachSequentially(fixtures.splice(0), (fixture) =>
    within(end(fixture), "a fixture's exit"),
  )
})

/** `code` run by Python with `variables` added, its output in a file, after a moment to reach its wait. */
async function python(code: string, variables: Record<string, string>): Promise<Fixture> {
  const output = join(await scratch(), "output")
  const file = await open(output, "w")
  const child = spawn("python3", ["-c", code], {
    env: { ...hostEnvironment(), ...variables },
    stdio: ["ignore", file.fd, file.fd],
  })
  await file.close()
  const { pid } = child
  if (pid === undefined) {
    throw new Error("python did not start")
  }
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
  const fixture = { child, pid, output, exited }
  fixtures.push(fixture)
  await waitForWait(pid)
  return fixture
}

/** Resolve once the main thread of `pid` is inside a system call, or when the budget runs out. */
async function waitForWait(pid: number): Promise<void> {
  await pollUntil(async () => {
    const line = await readFile(`/proc/${pid}/syscall`, "utf8").catch(() => "running")
    return !line.startsWith("running") && line.trim() !== ""
  }, WAIT_BUDGET)
}

function end(fixture: Fixture): Promise<void> {
  fixture.child.kill("SIGKILL")
  return fixture.exited
}

/** Whether every thread of `pid` waits for good: the state a deadlocked fixture reaches and never leaves. */
async function everyThreadWaitsForGood(pid: number): Promise<boolean> {
  const futex = futexSyscall(hostPlatform(), process.arch)
  const tasks = `/proc/${pid}/task`
  const ids = await readdir(tasks).catch(() => [])
  const lines = await Promise.all(
    ids.map((id) => readFile(join(tasks, id, "syscall"), "utf8").catch(() => "running")),
  )
  return futex !== undefined && lines.length > 0 && lines.every((line) => waitsForGood(line, futex))
}

/**
 * A fixture that deadlocks, once every thread of it waits for good. A main thread inside some system call proves
 * nothing: a starting interpreter on a loaded machine blocks in the calls that read its own files.
 */
async function stuck(code: string, variables: Record<string, string>): Promise<Fixture> {
  const fixture = await python(code, variables)
  if (!(await pollUntil(() => everyThreadWaitsForGood(fixture.pid), WAIT_BUDGET))) {
    throw new Error("the fixture never reached its deadlock")
  }
  return fixture
}

/** A watch over the processes carrying `value` in {@link MARK}. */
function watchOf(value: string) {
  return deadlockWatch({ variable: { name: MARK, value } })
}

test("an untimed wait on a private futex is a wait for good; a timed, shared or other call is not", () => {
  expect(waitsForGood(`${FUTEX} 0x7f00 0x189 0x0 0x0 0x0 0xffffffff 0x7ff0 0x7ff1`, FUTEX)).toBe(
    true,
  )
  expect(waitsForGood(`${FUTEX} 0x7f00 0x80 0x1 0x0 0x0 0x0 0x7ff0 0x7ff1`, FUTEX)).toBe(true)
  // A timeout: the wait ends on its own.
  expect(waitsForGood(`${FUTEX} 0x7f00 0x89 0x0 0x7ffe 0x0 0xffffffff 0x7ff0 0x7ff1`, FUTEX)).toBe(
    false,
  )
  // Shared: another process may wake it.
  expect(waitsForGood(`${FUTEX} 0x7f00 0x9 0x0 0x0 0x0 0xffffffff 0x7ff0 0x7ff1`, FUTEX)).toBe(
    false,
  )
  // A wake, not a wait.
  expect(waitsForGood(`${FUTEX} 0x7f00 0x81 0x1 0x0 0x0 0x0 0x7ff0 0x7ff1`, FUTEX)).toBe(false)
  expect(waitsForGood("230 0x1 0x1 0x7ffe 0x0 0x0 0x0 0x7ff0 0x7ff1", FUTEX)).toBe(false)
  expect(waitsForGood("running", FUTEX)).toBe(false)
  expect(waitsForGood("-1 0x7ff0 0x7ff1", FUTEX)).toBe(false)
})

test("the watch judges only where a Linux kernel shows the futex call of a known architecture", () => {
  expect(futexSyscall("linux", "x64")).toBe(FUTEX)
  expect(futexSyscall("wsl", "arm64")).toBe(ARM64_FUTEX)
  expect(futexSyscall("linux", "riscv64")).toBeUndefined()
  expect(futexSyscall("macos", "arm64")).toBeUndefined()
  expect(futexSyscall("windows", "x64")).toBeUndefined()
  expect(futexSyscall("other", "x64")).toBeUndefined()
})

test("a look at a unit with no deadlocked process finds none and fails nothing, on every system", async () => {
  const watch = watchOf(crypto.randomUUID())
  expect(await watch.look()).toEqual([])
  expect(await watch.look()).toEqual([])
})

describe.skipIf(!READS_SYSTEM_CALLS)("where /proc shows each thread's system call", () => {
  test("a process every thread of which waits for good is deadlocked at the second look, not the first", async () => {
    const value = crypto.randomUUID()
    const fixture = await stuck(TWO_THREAD_DEADLOCK, { [MARK]: value })
    const watch = watchOf(value)
    expect(await watch.look()).toEqual([])
    const [found, ...others] = await watch.look()
    expect(others).toEqual([])
    expect(found?.pid).toBe(fixture.pid)
    expect(found?.threads).toBe(2)
    expect(found?.command).toContain("python3 -c")
  })

  test("a deadlocked process is told why in its output and killed", async () => {
    const value = crypto.randomUUID()
    const fixture = await stuck(`print("before", flush=True)\n${SELF_DEADLOCK}`, { [MARK]: value })
    const watch = watchOf(value)
    await watch.look()
    const [found] = await watch.look()
    if (found === undefined) {
      throw new Error("the deadlock was not found")
    }
    const report = await stopDeadlocked(found)
    await within(fixture.exited, "the deadlocked process's exit")
    expect(report).toContain(`killed process ${fixture.pid}`)
    expect(report).toContain("deadlocked")
    const output = await readFile(fixture.output, "utf8")
    // The note is appended once, after what the process wrote, never over it.
    expect(output).toStartWith("before\n")
    expect(output.match(/makina: the host killed process/gu)).toHaveLength(1)
  })

  test("a timed wait, a sleep and a process of another unit are never deadlocked", async () => {
    const value = crypto.randomUUID()
    await python(TIMED_WAIT, { [MARK]: value })
    await python(SLEEP, { [MARK]: value })
    await stuck(SELF_DEADLOCK, { [MARK]: crypto.randomUUID() })
    const watch = watchOf(value)
    await watch.look()
    expect(await watch.look()).toEqual([])
    expect(await watch.look()).toEqual([])
  })
})

const createChild = (): Promise<{ id: string }> => Promise.resolve({ id: "child" })

const settled = (): Promise<void> => Promise.resolve()

/** A host whose role session waits until the role's deadlocked command is gone, then replies. */
class DeadlockedRole extends Fake {
  directory = "/parent"
  variables: Record<string, string> = {}
  ended: Promise<void> = Promise.resolve()

  override create = createChild

  move(input: { directory: string }): Promise<void> {
    this.directory = input.directory
    return Promise.resolve()
  }

  override get = (): Promise<SessionInfo> =>
    Promise.resolve({ id: "child", directory: this.directory, model: undefined })

  environment(input: { variables: Record<string, string> }): Promise<void> {
    this.variables = input.variables
    return Promise.resolve()
  }

  clearEnvironment = settled

  interrupt = settled

  override remove = settled

  override wait = async (): Promise<unknown> => {
    await this.ended
    return undefined
  }
}

describe.skipIf(!READS_SYSTEM_CALLS)(
  "a role turn, where /proc shows each thread's system call",
  () => {
    test("a role turn waiting on a deadlocked command of the role's sees it killed and reported, and ends", async () => {
      const api = new DeadlockedRole()
      const checkout = await scratch()
      const id = await spawnSession(api, {
        [PARENT_ID_KEY]: "parent",
        title: "developer",
        directory: checkout,
        permissions: [],
        model: "test/model",
      })
      try {
        const fixture = await stuck(SELF_DEADLOCK, { [TMPDIR_KEY]: api.variables[TMPDIR_KEY] })
        api.ended = fixture.exited
        const notices: string[] = []
        const reply = await within(
          promptAndExtract(api, id, "go", {
            retries: 0,
            backoffMs: 1,
            waitTickMs: 50,
            onNotice: (text) => notices.push(text),
          }),
          "the role's turn",
        )
        expect(reply).toBe("reply to: go")
        expect(notices).toHaveLength(1)
        expect(notices[0]).toContain(`killed process ${fixture.pid}`)
        expect(await readFile(fixture.output, "utf8")).toContain("could never finish")
      } finally {
        await finishRoleSession(api, "parent", id)
      }
    })
  },
)
