import { afterEach, expect, test } from "bun:test"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { stopRequestPath } from "@makina/core/checkpoint.ts"
import { CURRENT_SESSION_ID_KEY } from "@makina/core/externalKeys.ts"
import { stopOutcome, stopTitle } from "@makina/core/stopControl.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { fixture, liveRun, STOP_COMMAND, stopScratchDirectories } from "./tuiStopFixture.ts"

/** A failure carrying an errno code, as a Node file operation rejects with. */
const errnoError = (code: string): Error => Object.assign(new Error(`simulated ${code}`), { code })

afterEach(() => removeFixtures(stopScratchDirectories.splice(0)))

test("the confirmation title names every non-empty stop scope", () => {
  expect(stopTitle({ sessions: 2, runs: 0, approvals: 0 })).toBe(
    "Stop 2 relevant running session(s)?",
  )
  expect(stopTitle({ sessions: 0, runs: 1, approvals: 0 })).toBe("Stop 1 Makina run(s)?")
  expect(stopTitle({ sessions: 0, runs: 0, approvals: 1 })).toBe("Stop 1 plan approval(s)?")
  expect(stopTitle({ sessions: 0, runs: 2, approvals: 1 })).toBe(
    "Stop 2 Makina run(s) and 1 plan approval(s)?",
  )
  expect(stopTitle({ sessions: 3, runs: 0, approvals: 2 })).toBe(
    "Stop 3 relevant running session(s) and 2 plan approval(s)?",
  )
  expect(stopTitle({ sessions: 3, runs: 2, approvals: 1 })).toBe(
    "Stop 3 relevant running session(s), 2 Makina run(s) and 1 plan approval(s)?",
  )
})

test("the stop outcome reports total failure with every rejected operation's cause", () => {
  const outcome = stopOutcome(
    [
      { label: "0001-a", result: { status: "rejected", reason: errnoError("EACCES") } },
      { label: "0002-b", result: { status: "rejected", reason: errnoError("ENOSPC") } },
    ],
    [{ label: "ses-a", result: { status: "rejected", reason: "gone" } }],
  )
  expect(outcome).toEqual({
    title: "Makina stop failed",
    message:
      "0 session(s) interrupted immediately; stop request failed for 0001-a: permission was denied; stop request failed for 0002-b: the disk is full; interrupt failed for ses-a: an unexpected error occurred",
    variant: "error",
  })
})

test("a run that ended while the confirmation was open is reported as already finished, not failed", async () => {
  let root = ""
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
    whileConfirming: () => rm(join(root, ".makina", "factory", "0001-a", "run.lock")),
  })
  ;({ root } = h)
  await liveRun(h.root, "0001-a")
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toContain("0001-a")
  expect(await Bun.file(stopRequestPath(h.root, "0001-a")).exists()).toBe(false)
  expect(toast).toEqual({
    title: "Makina stopped",
    message: "1 session(s) interrupted immediately; already finished: 0001-a",
    variant: "success",
  })
})

test("an already-finished target counts as neither success nor failure in the stop outcome", () => {
  const finished = { status: "rejected", reason: new Error("no active Makina run") } as const
  expect(
    stopOutcome(
      [
        { label: "0001-a", result: finished, ended: true },
        { label: "0002-b", result: { status: "rejected", reason: errnoError("EACCES") } },
      ],
      [],
    ),
  ).toEqual({
    title: "Makina stop failed",
    message:
      "0 session(s) interrupted immediately; already finished: 0001-a; stop request failed for 0002-b: permission was denied",
    variant: "error",
  })
  // A fulfilled request is never reclassified, even when flagged.
  expect(
    stopOutcome(
      [{ label: "0001-a", result: { status: "fulfilled", value: undefined }, ended: true }],
      [],
    ).message,
  ).toBe("0 session(s) interrupted immediately; stop requested for 0001-a")
})
