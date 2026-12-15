import { afterEach, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { startControl } from "@makina/core/backgroundControl.ts"
import { CURRENT_SESSION_ID_KEY } from "@makina/core/externalKeys.ts"
import { repositoryRoot } from "@makina/core/gitRepository.ts"
import {
  AUTO_MODE,
  AUTO_MODE_STOP_REASON,
  startWatchControl,
  WATCH_STOP_REASON,
  watchRecordPath,
} from "@makina/core/modeControl.ts"
import { repositoryIdentity } from "@makina/core/stateHome.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import {
  fixture,
  STOP_COMMAND,
  stopScratchDirectories,
  TUI_STOP_STATE_PREFIX,
} from "./tuiStopFixture.ts"

/** Fast marker polling so a requested stop is observed well inside the test window. */
const POLL_INTERVAL_MS = 10
const POLLING = { pollIntervalMs: POLL_INTERVAL_MS }
const ABORT_WAIT = { attempts: 200, intervalMs: POLL_INTERVAL_MS }
const IDLE_CHAT = {
  sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" as const }],
  [CURRENT_SESSION_ID_KEY]: "ses-b",
}

afterEach(() => removeFixtures(stopScratchDirectories.splice(0)))

test("the watch and an auto mode are named and each is ended by its own stop marker", async () => {
  await withStateHome(TUI_STOP_STATE_PREFIX, async () => {
    const h = await fixture(IDLE_CHAT)
    const root = await repositoryRoot(h.root)
    const never = new AbortController().signal
    const watch = await startWatchControl(root, never, POLLING)
    const auto = await startControl(AUTO_MODE, root, never, {
      ...POLLING,
      label: "auto mode",
      token: "auto",
    })
    try {
      h.commands.get("makina.stop")?.run()
      const toast = await within(h.completion, STOP_COMMAND)
      expect(h.dialogs[0]?.title).toBe("Stop the watch and auto mode?")
      expect(h.dialogs[0]?.message).toBe("Makina will request stops for: the watch, auto mode")
      expect(toast.message).toContain("stop requested for the watch, auto mode")
      expect(toast.variant).toBe("success")
      await pollUntil(() => watch.signal.aborted && auto.signal.aborted, ABORT_WAIT)
      expect((watch.signal.reason as Error).message).toBe(WATCH_STOP_REASON)
      expect((auto.signal.reason as Error).message).toBe(AUTO_MODE_STOP_REASON)
    } finally {
      await Promise.all([watch.dispose(), auto.dispose()])
    }
  })
})

test("a mode registry that cannot be listed is named as failed stops instead of nothing running", async () => {
  await withStateHome(TUI_STOP_STATE_PREFIX, async () => {
    const h = await fixture(IDLE_CHAT)
    // A file where the watch's registry belongs makes its listing fail with ENOTDIR.
    const registry = dirname(watchRecordPath(await repositoryIdentity(h.root)))
    await mkdir(dirname(registry), { recursive: true })
    await writeFile(registry, "not a directory\n")
    h.commands.get("makina.stop")?.run()
    const toast = await within(h.completion, STOP_COMMAND)
    expect(h.dialogs[0]?.title).toBe("Stop auto mode and the watch?")
    expect(toast.variant).toBe("error")
    expect(toast.message).toContain(
      "stop request failed for auto mode: registry unreadable: a state path is not a directory",
    )
    expect(toast.message).toContain(
      "stop request failed for the watch: registry unreadable: a state path is not a directory",
    )
  })
})
