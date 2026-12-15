import { expect, test } from "bun:test"
import { startControl } from "@makina/core/backgroundControl.ts"
import { CONFIRM_FLAG, STOP_COMMAND_NAME } from "@makina/core/commandText.ts"
import { repositoryRoot } from "@makina/core/gitRepository.ts"
import {
  AUTO_MODE,
  AUTO_MODE_STOP_REASON,
  startWatchControl,
  WATCH_STOP_REASON,
} from "@makina/core/modeControl.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pinHermeticGitIdentity } from "@makina/core/test/init.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { command, repository, textOf } from "./claudeBridgeHarness.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-stop-modes-")
/** Fast marker polling so a requested stop is observed well inside the test window. */
const POLL_INTERVAL_MS = 10
const POLLING = { pollIntervalMs: POLL_INTERVAL_MS }
const ABORT_WAIT = { attempts: 200, intervalMs: POLL_INTERVAL_MS }

test(`/${STOP_COMMAND_NAME} names the watch and auto mode, and a confirmed one ends both`, async () => {
  const root = await repository(scratch)
  await withStateHome("stop-modes-", async () => {
    const checkout = await repositoryRoot(root)
    const never = new AbortController().signal
    const watch = await startWatchControl(checkout, never, POLLING)
    const auto = await startControl(AUTO_MODE, checkout, never, {
      ...POLLING,
      label: "auto mode",
      token: "auto",
    })
    try {
      expect(textOf(await command(root, STOP_COMMAND_NAME))).toBe(
        `Stopping would request a stop for: the watch, auto mode. Run /${STOP_COMMAND_NAME} ${CONFIRM_FLAG} to stop them.`,
      )
      expect(watch.signal.aborted || auto.signal.aborted).toBe(false)
      const text = textOf(await command(root, STOP_COMMAND_NAME, CONFIRM_FLAG))
      expect(text).toContain("stop requested for the watch\nstop requested for auto mode")
      await pollUntil(() => watch.signal.aborted && auto.signal.aborted, ABORT_WAIT)
      expect((watch.signal.reason as Error).message).toBe(WATCH_STOP_REASON)
      expect((auto.signal.reason as Error).message).toBe(AUTO_MODE_STOP_REASON)
    } finally {
      await Promise.all([watch.dispose(), auto.dispose()])
    }
  })
})
