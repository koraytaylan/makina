import { afterEach, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { stopRequestReason } from "@makina/core/checkpointStop.ts"
import { STOP_COMMAND_NAME } from "@makina/core/commandText.ts"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { CURRENT_SESSION_ID_KEY } from "@makina/core/externalKeys.ts"
import { MAX_SESSION_TITLE_LABEL } from "@makina/core/stopControl.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { fixture, STOP_COMMAND, stopScratchDirectories } from "./tuiStopFixture.ts"

afterEach(() => removeFixtures(stopScratchDirectories.splice(0)))

test("the kill switch lists running sessions and interrupts them immediately after confirmation", async () => {
  const h = await fixture({
    sessions: [
      { id: "ses-a", title: "Factory run", status: "running" },
      { id: "ses-b", title: "Unrelated chat", status: "running" },
      { id: "ses-c", title: "Reviewer", status: "running" },
    ],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
    families: { "ses-a": ["ses-a", "ses-c"], "ses-b": ["ses-b"] },
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toContain("- Factory run\n")
  expect(h.dialogs[0]?.message).toContain("- Reviewer")
  expect(h.dialogs[0]?.message).not.toContain("ses-a")
  expect(h.dialogs[0]?.message).not.toContain("Unrelated chat")
  expect(h.dialogs[0]?.title).toBe("Stop 2 relevant running session(s)?")
  expect(h.commands.get("makina.stop")?.title).toBe("Makina stop relevant sessions and runs")
  expect(h.interrupts.toSorted((left, right) => left.localeCompare(right))).toEqual([
    "ses-a",
    "ses-c",
  ])
  expect(toast.title).toBe("Makina stopped")
  expect(toast.variant).toBe("success")
  expect(toast.message).toContain("2 session(s) interrupted immediately")
})

test("cancelling the confirmation stops nothing", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    confirm: false,
    [CURRENT_SESSION_ID_KEY]: "ses-a",
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.interrupts).toEqual([])
  expect(toast.message).toContain("Cancelled")
})

test("reports when nothing is running", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
    [CURRENT_SESSION_ID_KEY]: "ses-b",
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.interrupts).toEqual([])
  expect(toast.message).toContain("Nothing relevant is running")
})

test("writes a stop marker for a live factory run before interrupting sessions", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
  })
  const slugDir = join(h.root, ".makina", "factory", "0001-a")
  await mkdir(slugDir, { recursive: true })
  await writeFile(join(slugDir, "run.lock"), `${JSON.stringify({ pid: process.pid })}\n`)
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.title).toBe("Stop 1 relevant running session(s) and 1 Makina run(s)?")
  expect(h.dialogs[0]?.message).toContain("Makina will request stops for: 0001-a")
  expect(await stopRequestReason(h.root, "0001-a")).toBe(
    `stop requested from the /${STOP_COMMAND_NAME} kill switch`,
  )
  expect(h.interrupts).toEqual(["ses-a"])
  expect(toast.message).toContain("stop requested for 0001-a")
})

test("writes a stop marker for a failed run under automatic repair, which holds no run lock", async () => {
  const h = await fixture({ sessions: [], [CURRENT_SESSION_ID_KEY]: "ses-a" })
  const slugDir = join(h.root, ".makina", "factory", "0001-a")
  await mkdir(slugDir, { recursive: true })
  await writeFile(join(slugDir, "self-repair.lock"), `${JSON.stringify({ pid: process.pid })}\n`)
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toContain("Makina will request stops for: 0001-a")
  expect(await stopRequestReason(h.root, "0001-a")).toBe(
    `stop requested from the /${STOP_COMMAND_NAME} kill switch`,
  )
  expect(toast.message).toContain("stop requested for 0001-a")
})

test("names only the Makina runs when no relevant session is running", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
    [CURRENT_SESSION_ID_KEY]: "ses-b",
  })
  const slugDir = join(h.root, ".makina", "factory", "0001-a")
  await mkdir(slugDir, { recursive: true })
  await writeFile(join(slugDir, "run.lock"), `${JSON.stringify({ pid: process.pid })}\n`)
  h.commands.get("makina.stop")?.run()
  await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.title).toBe("Stop 1 Makina run(s)?")
  expect(h.interrupts).toEqual([])
})

test("outside a git repository the relevant sessions are still interrupted", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
    git: false,
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.interrupts).toEqual(["ses-a"])
  expect(h.dialogs[0]?.message).not.toContain("Makina will request stops")
  expect(toast.title).toBe("Makina stopped")
  expect(toast.message).toBe("1 session(s) interrupted immediately")
})

test("a rejected repository probe still interrupts the relevant sessions and names the unresolved runs, approvals and modes", async () => {
  const missing = join(fixtureScratchRoot(), "makina-tui-stop-missing", "deleted-worktree")
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
    directory: missing,
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.interrupts).toEqual(["ses-a"])
  expect(h.dialogs[0]?.title).toBe(
    "Stop 1 relevant running session(s), 1 Makina run(s), 1 plan approval(s), auto mode and the watch?",
  )
  expect(h.dialogs[0]?.message).toContain("Makina runs (repository unresolved: ")
  expect(h.dialogs[0]?.message).toContain("plan approvals (repository unresolved: ")
  expect(toast.title).toBe("Makina partially stopped")
  expect(toast.variant).toBe("error")
  expect(toast.message).toContain("1 session(s) interrupted immediately")
  expect(toast.message).toContain("stop request failed for Makina runs: repository unresolved: ")
  expect(toast.message).toContain("stop request failed for plan approvals: repository unresolved: ")
  expect(toast.message).toContain("stop request failed for auto mode: repository unresolved: ")
  expect(toast.message).toContain("stop request failed for the watch: repository unresolved: ")
})

test("a session without a title is named as an untitled session, never by its id", async () => {
  const h = await fixture({
    sessions: [
      { id: "ses-a", title: "Factory run", status: "running" },
      { id: "ses-u", title: "", status: "running" },
    ],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
    families: { "ses-a": ["ses-a", "ses-u"] },
    rejectInterrupt: new Set(["ses-u"]),
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toContain("- an untitled session")
  expect(toast.message).toContain(
    "interrupt failed for an untitled session: an unexpected error occurred",
  )
  expect(h.dialogs[0]?.message).not.toContain("ses-u")
})

test("a multi-line session title is flattened to one bounded confirmation entry", async () => {
  const title = `Factory\nrun ${"x".repeat(MAX_SESSION_TITLE_LABEL)}`
  const h = await fixture({
    sessions: [{ id: "ses-a", title, status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
  })
  h.commands.get("makina.stop")?.run()
  await within(h.completion, STOP_COMMAND)
  const entries = (h.dialogs[0]?.message ?? "").split("\n").filter((line) => line.startsWith("- "))
  expect(entries).toHaveLength(1)
  expect(entries[0]).toStartWith("- Factory run x")
  expect(entries[0]?.length).toBeLessThanOrEqual(MAX_SESSION_TITLE_LABEL + "- ".length)
})

test("a rejected interrupt is named with its cause while the other sessions still stop", async () => {
  const h = await fixture({
    sessions: [
      { id: "ses-a", title: "Factory run", status: "running" },
      { id: "ses-c", title: "Reviewer", status: "running" },
    ],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
    families: { "ses-a": ["ses-a", "ses-c"] },
    rejectInterrupt: new Set(["ses-c"]),
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.interrupts.toSorted((left, right) => left.localeCompare(right))).toEqual([
    "ses-a",
    "ses-c",
  ])
  expect(toast.message).toContain("1 session(s) interrupted immediately")
  expect(toast.message).toContain("interrupt failed for Reviewer: an unexpected error occurred")
  expect(toast.title).toBe("Makina partially stopped")
  expect(toast.variant).toBe("error")
})

test("writes a stop marker for a starting plan holding admission.lock", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory start", status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
  })
  const slugDir = join(h.root, ".makina", "factory", "0001-a")
  await mkdir(slugDir, { recursive: true })
  await writeFile(join(slugDir, "admission.lock"), `${JSON.stringify({ pid: process.pid })}\n`)
  h.commands.get("makina.stop")?.run()
  await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toContain("Makina will request stops for: 0001-a")
  expect(await stopRequestReason(h.root, "0001-a")).toBe(
    `stop requested from the /${STOP_COMMAND_NAME} kill switch`,
  )
})
