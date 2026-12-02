import { afterEach, expect, test } from "bun:test"
import { mkdir, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { stopRequestPath } from "@makina/core/checkpoint.ts"
import { stopRequestReason } from "@makina/core/checkpointStop.ts"
import { STOP_COMMAND_NAME } from "@makina/core/commandText.ts"
import { CURRENT_SESSION_ID_KEY } from "@makina/core/externalKeys.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import {
  fixture,
  liveRun,
  runCheckpoint,
  STOP_COMMAND,
  stopScratchDirectories,
} from "./tuiStopFixture.ts"

/** One day: backdates a lock well past the factory's 30-minute stale age so its owner must be parsed. */
const STALE_LOCK_AGE_MS = 86_400_000
const FAILED_MARKER_PATTERN = /stop request failed for 0002-b: an unexpected error occurred/u
const UNREADABLE_STATE_DETAIL = /Makina runs \(state unreadable: a state path is not a directory\)/u
const UNREADABLE_STATE_OUTCOME =
  /stop request failed for Makina runs: state unreadable: a state path is not a directory/u

afterEach(() => removeFixtures(stopScratchDirectories.splice(0)))

test("interrupts a live run's session family outside the current session family", async () => {
  const h = await fixture({
    sessions: [
      { id: "ses-idle", title: "Idle chat", status: "idle" },
      { id: "ses-run", title: "Run driver", status: "idle" },
      { id: "ses-role", title: "Developer", status: "running" },
      { id: "ses-other", title: "Unrelated chat", status: "running" },
    ],
    [CURRENT_SESSION_ID_KEY]: "ses-idle",
    families: { "ses-run": ["ses-run", "ses-role"] },
  })
  await liveRun(h.root, "0001-a")
  await runCheckpoint(h.root, "0001-a", "ses-run")
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toContain("- Developer")
  expect(h.dialogs[0]?.message).not.toContain("ses-role")
  expect(h.dialogs[0]?.message).not.toContain("Unrelated chat")
  expect(h.interrupts).toEqual(["ses-role"])
  expect(toast.message).toBe("1 session(s) interrupted immediately; stop requested for 0001-a")
  expect(toast.variant).toBe("success")
})

test("a run family the host cannot expand still interrupts the run's invoking session", async () => {
  const h = await fixture({
    sessions: [
      { id: "ses-idle", title: "Idle chat", status: "idle" },
      { id: "ses-run", title: "Run driver", status: "running" },
    ],
    [CURRENT_SESSION_ID_KEY]: "ses-idle",
    familyThrows: new Set(["ses-run"]),
  })
  await liveRun(h.root, "0001-a")
  await runCheckpoint(h.root, "0001-a", "ses-run")
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toContain("- Run driver")
  expect(h.dialogs[0]?.message).toContain(
    "0001-a (sessions could not be identified: an unexpected error occurred)",
  )
  expect(h.interrupts).toEqual(["ses-run"])
  // The run's role sessions could not be identified, so the stop is only partial.
  expect(toast.variant).toBe("error")
  expect(toast.title).toBe("Makina partially stopped")
  expect(toast.message).toContain(
    "sessions that could not be identified for 0001-a: an unexpected error occurred",
  )
})

test("an unexpandable current session family is named as a partial stop", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Current chat", status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
    familyThrows: new Set(["ses-a"]),
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.interrupts).toEqual(["ses-a"])
  expect(toast.title).toBe("Makina partially stopped")
  expect(toast.message).toContain(
    "sessions that could not be identified for current session: an unexpected error occurred",
  )
})

test("an unlistable run state directory is named as a failed stop instead of nothing running", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
    [CURRENT_SESSION_ID_KEY]: "ses-b",
  })
  // A file where the state directory belongs makes the listing fail with ENOTDIR.
  await mkdir(join(h.root, ".makina"), { recursive: true })
  await writeFile(join(h.root, ".makina", "factory"), "not a directory\n")
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toMatch(UNREADABLE_STATE_DETAIL)
  expect(h.interrupts).toEqual([])
  expect(toast.variant).toBe("error")
  expect(toast.title).toBe("Makina stop failed")
  expect(toast.message).toMatch(UNREADABLE_STATE_OUTCOME)
})

test("an unreadable checkpoint of a live run is named in the confirmation and outcome", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
  })
  const slugDir = await liveRun(h.root, "0001-a")
  await writeFile(join(slugDir, "state.json"), "not json\n")
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toContain(
    "0001-a (sessions could not be identified: an unexpected error occurred)",
  )
  // The marker still fails toward stopping even though the run's sessions are unknown.
  expect(await stopRequestReason(h.root, "0001-a")).toBe(
    `stop requested from the /${STOP_COMMAND_NAME} kill switch`,
  )
  expect(h.interrupts).toEqual(["ses-a"])
  expect(toast.message).toContain("stop requested for 0001-a")
  expect(toast.message).toContain(
    "sessions that could not be identified for 0001-a: an unexpected error occurred",
  )
  expect(toast.title).toBe("Makina partially stopped")
  expect(toast.variant).toBe("error")
})

test("names only the runs whose stop marker was written and the cause of each failed marker", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
  })
  await liveRun(h.root, "0001-a")
  await liveRun(h.root, "0002-b")
  // A directory at the marker path makes this one marker write fail while its lock stays live.
  await mkdir(stopRequestPath(h.root, "0002-b"))
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(await Bun.file(stopRequestPath(h.root, "0001-a")).exists()).toBe(true)
  expect(h.interrupts).toEqual(["ses-a"])
  expect(toast.message).toContain("stop requested for 0001-a;")
  expect(toast.message).not.toContain("stop requested for 0001-a, 0002-b")
  expect(toast.message).toMatch(FAILED_MARKER_PATTERN)
  expect(toast.title).toBe("Makina partially stopped")
  expect(toast.variant).toBe("error")
})

test("a corrupt stale run lock still receives a stop marker and never blocks interrupts", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
  })
  await liveRun(h.root, "0001-a")
  const corruptDir = join(h.root, ".makina", "factory", "0002-corrupt")
  await mkdir(corruptDir, { recursive: true })
  const lock = join(corruptDir, "run.lock")
  await writeFile(lock, "not json\n")
  const stale = new Date(Date.now() - STALE_LOCK_AGE_MS)
  await utimes(lock, stale, stale)
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toContain("0002-corrupt (lock unverified:")
  expect(h.interrupts).toEqual(["ses-a"])
  expect(await Bun.file(stopRequestPath(h.root, "0001-a")).exists()).toBe(true)
  // An indeterminate lock fails toward stopping: its run may still be live.
  expect(await stopRequestReason(h.root, "0002-corrupt")).toBe(
    `stop requested from the /${STOP_COMMAND_NAME} kill switch`,
  )
  expect(toast.message).toBe(
    "1 session(s) interrupted immediately; stop requested for 0001-a, 0002-corrupt",
  )
  expect(toast.variant).toBe("success")
})
