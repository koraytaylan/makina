import { afterEach, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import {
  approvalControlDir,
  approvalStopPath,
  liveApprovals,
  startApprovalControl,
} from "@makina/core/approvalControl.ts"
import { stopRequestReason } from "@makina/core/checkpointStop.ts"
import { STOP_COMMAND_NAME } from "@makina/core/commandText.ts"
import { CURRENT_SESSION_ID_KEY } from "@makina/core/externalKeys.ts"
import { repositoryRoot } from "@makina/core/gitRepository.ts"
import { repositoryIdentity } from "@makina/core/stateHome.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import {
  fixture,
  liveRun,
  STOP_COMMAND,
  stopScratchDirectories,
  TUI_STOP_STATE_PREFIX,
} from "./tuiStopFixture.ts"

const UNREADABLE_REGISTRY_DETAIL =
  /plan approvals \(registry unreadable: a state path is not a directory\)/u
const UNREADABLE_REGISTRY_OUTCOME =
  /stop request failed for plan approvals: registry unreadable: a state path is not a directory/u

afterEach(() => removeFixtures(stopScratchDirectories.splice(0)))

test("a plan approval proving in the background is named and receives its stop marker", async () => {
  await withStateHome(TUI_STOP_STATE_PREFIX, async () => {
    const h = await fixture({
      sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
      [CURRENT_SESSION_ID_KEY]: "ses-b",
    })
    const root = await repositoryRoot(h.root)
    const control = await startApprovalControl(
      root,
      new AbortController().signal,
      "plans/test-approval",
    )
    try {
      const [approval] = await liveApprovals(root)
      if (!approval) {
        throw new Error("approval is not registered")
      }
      h.commands.get("makina.stop")?.run()
      const toast = await within(h.completion, STOP_COMMAND)
      expect(h.dialogs[0]?.title).toBe("Stop 1 plan approval(s)?")
      expect(h.dialogs[0]?.message).toContain("plan approval plans/test-approval")
      expect(await Bun.file(approvalStopPath(root, approval.token)).exists()).toBe(true)
      expect(toast.message).toContain("stop requested for plan approval plans/test-approval")
      expect(toast.variant).toBe("success")
    } finally {
      await control.dispose()
    }
  })
})

test("an unreadable approval registry is named as a failed stop instead of nothing running", async () => {
  await withStateHome(TUI_STOP_STATE_PREFIX, async () => {
    const h = await fixture({
      sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
      [CURRENT_SESSION_ID_KEY]: "ses-b",
    })
    // A file where the approval registry belongs makes its listing fail with ENOTDIR.
    const registry = approvalControlDir(await repositoryIdentity(h.root))
    await mkdir(dirname(registry), { recursive: true })
    await writeFile(registry, "not a directory\n")
    h.commands.get("makina.stop")?.run()
    const toast = await within(h.completion, STOP_COMMAND)
    expect(h.dialogs[0]?.message).toMatch(UNREADABLE_REGISTRY_DETAIL)
    expect(h.interrupts).toEqual([])
    expect(toast.variant).toBe("error")
    expect(toast.message).toMatch(UNREADABLE_REGISTRY_OUTCOME)
  })
})

test("a live run and a background plan approval are both named in the confirmation title", async () => {
  await withStateHome(TUI_STOP_STATE_PREFIX, async () => {
    const h = await fixture({
      sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
      [CURRENT_SESSION_ID_KEY]: "ses-b",
    })
    const root = await repositoryRoot(h.root)
    await liveRun(root, "0001-a")
    const control = await startApprovalControl(
      root,
      new AbortController().signal,
      "plans/test-approval",
    )
    try {
      h.commands.get("makina.stop")?.run()
      const toast = await within(h.completion, STOP_COMMAND)
      expect(h.dialogs[0]?.title).toBe("Stop 1 Makina run(s) and 1 plan approval(s)?")
      expect(await stopRequestReason(root, "0001-a")).toBe(
        `stop requested from the /${STOP_COMMAND_NAME} kill switch`,
      )
      expect(toast.variant).toBe("success")
    } finally {
      await control.dispose()
    }
  })
})

test("a plan approval that finished while the confirmation was open is reported as already finished", async () => {
  await withStateHome(TUI_STOP_STATE_PREFIX, async () => {
    let dispose: () => Promise<void> = () => Promise.resolve()
    const h = await fixture({
      sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
      [CURRENT_SESSION_ID_KEY]: "ses-b",
      whileConfirming: () => dispose(),
    })
    const root = await repositoryRoot(h.root)
    const control = await startApprovalControl(
      root,
      new AbortController().signal,
      "plans/test-approval",
    )
    dispose = () => control.dispose()
    try {
      const [approval] = await liveApprovals(root)
      if (!approval) {
        throw new Error("approval is not registered")
      }
      h.commands.get("makina.stop")?.run()
      const toast = await within(h.completion, STOP_COMMAND)
      expect(h.dialogs[0]?.title).toBe("Stop 1 plan approval(s)?")
      expect(toast).toEqual({
        title: "Makina stopped",
        message:
          "0 session(s) interrupted immediately; already finished: plan approval plans/test-approval",
        variant: "success",
      })
    } finally {
      await control.dispose()
    }
  })
})
