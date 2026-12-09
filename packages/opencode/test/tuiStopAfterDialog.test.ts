import { afterEach, expect, test } from "bun:test"
import { stopRequestReason } from "@makina/core/checkpointStop.ts"
import { STOP_COMMAND_NAME } from "@makina/core/commandText.ts"
import { compareCodeUnits } from "@makina/core/compare.ts"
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

afterEach(() => removeFixtures(stopScratchDirectories.splice(0)))

test("a relevant session that starts a turn while the confirmation is open is interrupted too", async () => {
  const reviewer = { id: "ses-c", title: "Reviewer", status: "idle" as "idle" | "running" }
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }, reviewer],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
    families: { "ses-a": ["ses-a", "ses-c"] },
    whileConfirming: () => {
      reviewer.status = "running"
      return Promise.resolve()
    },
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).not.toContain("Reviewer")
  expect(h.interrupts.toSorted(compareCodeUnits)).toEqual(["ses-a", "ses-c"])
  expect(toast.message).toBe("2 session(s) interrupted immediately")
})

test("a run admitted while the confirmation is open gets its stop marker and its family is interrupted", async () => {
  let root = ""
  const h = await fixture({
    sessions: [
      { id: "ses-a", title: "Current chat", status: "running" },
      { id: "ses-run", title: "Run driver", status: "idle" },
      { id: "ses-role", title: "Developer", status: "running" },
    ],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
    families: { "ses-run": ["ses-run", "ses-role"] },
    whileConfirming: async () => {
      await liveRun(root, "0002-b")
      await runCheckpoint(root, "0002-b", "ses-run")
    },
  })
  ;({ root } = h)
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).not.toContain("0002-b")
  expect(await stopRequestReason(h.root, "0002-b")).toBe(
    `stop requested from the /${STOP_COMMAND_NAME} kill switch`,
  )
  expect(h.interrupts.toSorted(compareCodeUnits)).toEqual(["ses-a", "ses-role"])
  expect(toast.message).toBe("2 session(s) interrupted immediately; stop requested for 0002-b")
  expect(toast.variant).toBe("success")
})
