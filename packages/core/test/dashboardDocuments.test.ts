import { expect, spyOn, test } from "bun:test"
import { lstat, mkdir, readFile, symlink, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { type DashboardPlanPoll, loadDashboardPlans } from "../src/dashboard.ts"
import { offeredForImplementation } from "../src/dashboardRun.ts"
import { readPlanTasks } from "../src/dashboardTasks.ts"
import {
  PLAN_SCOPE_DOCUMENT,
  planDirPath,
  planStatusPath,
  TASK_PACKETS_DIRECTORY,
  taskPacketRelPath,
} from "../src/planPaths.ts"
import { MAX_PLAN_RECORD_BYTES } from "../src/status.ts"
import { withDashboardState } from "./dashboardFixtures.ts"
import { scratchDirectories, sh } from "./execution.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("makina-dashboard-documents-")
const SETTLED = new Date(0)

test("a summary cannot reuse the signature of a document changed during its read", () =>
  withDashboardState(scratch, "racing-read", async ({ root }) => {
    const dir = planDirPath(root, "0001-example")
    await mkdir(dir, { recursive: true })
    const path = join(dir, PLAN_SCOPE_DOCUMENT)
    await writeFile(path, "# Original")
    const status = planStatusPath(dir)
    await writeFile(status, "---\nstatus: completed\n---\n")
    await Promise.all([utimes(path, SETTLED, SETTLED), utimes(status, SETTLED, SETTLED)])
    const boundedRead = await import("../src/fsBoundedRead.ts")
    const read = boundedRead.readBoundedStateFile
    const reads = spyOn(boundedRead, "readBoundedStateFile").mockImplementation(async (...args) => {
      const content = await read(...args)
      if (args[0] === path) {
        await writeFile(path, "# Revised")
        await utimes(path, SETTLED, SETTLED)
      }
      return content
    })
    const poll: DashboardPlanPoll = {}
    const refresh = () => loadDashboardPlans(root, "schedule", poll)
    try {
      expect((await refresh())[0]?.scope).toBe("# Original")
    } finally {
      reads.mockRestore()
    }
    const [revised] = await refresh()
    expect(revised?.scope).toBe("# Revised")
    expect((await refresh())[0]).toBe(revised)
  }))

test.each([
  [PLAN_SCOPE_DOCUMENT, true],
  [taskPacketRelPath("0101-task"), false],
] as const)(
  "an oversized dashboard document %s is reported by path and retried after shortening",
  (document, schedulingReadsDocument) =>
    withDashboardState(scratch, "oversized-document", async ({ root }) => {
      const dir = planDirPath(root, "0001-example")
      await mkdir(join(dir, TASK_PACKETS_DIRECTORY), { recursive: true })
      await writeFile(planStatusPath(dir), "---\nstatus: todo\n---\n")
      const path = join(dir, document)
      const exact = "# Document\n".padEnd(MAX_PLAN_RECORD_BYTES, "x")
      const oversized = `${exact}x`
      await writeFile(path, oversized)
      const [failed] = await loadDashboardPlans(root)
      const reason = `${document} exceeds ${MAX_PLAN_RECORD_BYTES} bytes`
      expect(failed?.readError).toBe(reason)
      expect(failed?.files.find((file) => file.path === document)).toEqual({
        path: document,
        content: "",
        unreadable: reason,
      })
      expect(failed && offeredForImplementation(failed)).toBe(false)
      expect(await readFile(path, "utf8")).toBe(oversized)
      const [scheduled] = await loadDashboardPlans(root, "schedule")
      expect(scheduled?.readError === reason).toBe(schedulingReadsDocument)
      await writeFile(path, exact)
      const [readable] = await loadDashboardPlans(root)
      expect(readable?.readError).toBeUndefined()
      expect(readable?.files.find((file) => file.path === document)?.content).toBe(exact)
    }),
)

test("a symbolic link in a scope document is reported without following it", () =>
  withDashboardState(scratch, "linked-document", async ({ root }) => {
    const dir = planDirPath(root, "0001-example")
    await mkdir(dir, { recursive: true })
    await writeFile(planStatusPath(dir), "---\nstatus: todo\n---\n")
    const target = join(root, "other.md")
    await writeFile(target, "# Target")
    await symlink(target, join(dir, PLAN_SCOPE_DOCUMENT))
    const [plan] = await loadDashboardPlans(root, "schedule")
    expect(plan?.files.find((file) => file.path === PLAN_SCOPE_DOCUMENT)).toEqual({
      path: PLAN_SCOPE_DOCUMENT,
      content: "",
      unreadable: "a state file is a symbolic link",
    })
    expect(plan?.readError).toBe("could not read the plan files")
    expect(plan && offeredForImplementation(plan)).toBe(false)
    expect(await readFile(target, "utf8")).toBe("# Target")
  }))

test("a FIFO scope document is unreadable without waiting for a writer", () =>
  withDashboardState(scratch, "fifo-document", async ({ root }) => {
    const dir = planDirPath(root, "0001-example")
    await mkdir(dir, { recursive: true })
    await writeFile(planStatusPath(dir), "---\nstatus: todo\n---\n")
    expect((await sh(dir, `mkfifo ${PLAN_SCOPE_DOCUMENT}`)).code).toBe(0)
    const path = join(dir, PLAN_SCOPE_DOCUMENT)
    const [plan] = await within(loadDashboardPlans(root, "schedule"), "the FIFO dashboard read")
    expect(plan?.files.find((file) => file.path === PLAN_SCOPE_DOCUMENT)).toEqual({
      path: PLAN_SCOPE_DOCUMENT,
      content: "",
      unreadable: `${path} is not a regular file`,
    })
    expect(plan?.readError).toBe("could not read the plan files")
    expect(plan && offeredForImplementation(plan)).toBe(false)
    expect((await lstat(path)).isFIFO()).toBe(true)
  }))

test("a packet-only read reports an oversized packet until it fits", () =>
  withDashboardState(scratch, "oversized-packet", async ({ root }) => {
    const dir = planDirPath(root, "0001-example")
    await mkdir(join(dir, TASK_PACKETS_DIRECTORY), { recursive: true })
    const packet = taskPacketRelPath("0101-task")
    const path = join(dir, packet)
    const valid = "---\nid: task\nstatus: todo\n---\n"
    const oversized = valid.padEnd(MAX_PLAN_RECORD_BYTES + 1, "x")
    await writeFile(path, oversized)
    expect((await readPlanTasks(dir)).readError).toBe(
      `${packet} exceeds ${MAX_PLAN_RECORD_BYTES} bytes`,
    )
    expect(await readFile(path, "utf8")).toBe(oversized)
    await writeFile(path, valid)
    const { tasks, readError } = await readPlanTasks(dir)
    expect(readError).toBeUndefined()
    expect(tasks[0]?.id).toBe("task")
  }))
