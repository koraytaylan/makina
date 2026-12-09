import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, readdir, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import {
  type ControlKind,
  controlStopPath,
  liveControls,
  requestControlStop,
  type StopStep,
  startControl,
} from "../src/backgroundControl.ts"
import { pathPresent } from "../src/fsPath.ts"
import { repositoryIdentity } from "../src/stateHome.ts"
import { assignEnv, captureEnv } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { rejectionOf } from "./httpServer.ts"
import { pollUntil } from "./timing.ts"

/** Fast marker polling so a requested stop is observed well inside the test window. */
const POLL_INTERVAL_MS = 10
/** Bounds how long a test waits for the work's signal to abort. */
const ABORT_WAIT = { attempts: 200, intervalMs: POLL_INTERVAL_MS }
/** A poll interval no test outlasts, for work whose watcher must not see a marker written while it is still live. */
const NEVER_POLLS_MS = 60_000
const KIND: ControlKind = {
  directory: "test-work",
  stopReason: "the test work was stopped",
  finished: "the test work already ended",
}
const restoreEnv = captureEnv(["XDG_STATE_HOME"])
const scratch = scratchDirectories("makina-control-")
const root = "/checkout/background-control"

beforeEach(async () => {
  assignEnv("XDG_STATE_HOME", await scratch())
})

afterEach(() => {
  restoreEnv()
})

function work(pollIntervalMs = POLL_INTERVAL_MS) {
  return startControl(KIND, root, new AbortController().signal, {
    label: "work",
    token: "work",
    pollIntervalMs,
  })
}

/** The directory the kind's locks and markers of the fixture repository live in. */
async function kindDirectory(): Promise<string> {
  return dirname(controlStopPath(KIND, await repositoryIdentity(root), "work"))
}

/** Do `act` when a stop request has passed `step`, and nothing at its other step. */
function at(step: StopStep, act: () => Promise<unknown>): (reached: StopStep) => Promise<void> {
  return async (reached) => {
    if (reached === step) {
      await act()
    }
  }
}

test("a stop the work obeys before the request looks at its lock again is no refusal", async () => {
  const control = await work()
  // The owner sees the marker and ends, lock and all, while the request is still under way.
  const obeyed = at("marked", async () => {
    await pollUntil(() => control.signal.aborted, ABORT_WAIT)
    await control.dispose()
  })
  await requestControlStop(KIND, root, "work", obeyed)
  expect((control.signal.reason as Error).message).toBe(KIND.stopReason)
  await expect(readdir(await kindDirectory())).rejects.toThrow("ENOENT")
})

test("work that ends on its own while a stop is requested is no refusal either, and no marker is left", async () => {
  const beforeMarker = await work(NEVER_POLLS_MS)
  await requestControlStop(KIND, root, "work", at("looked", beforeMarker.dispose))
  expect(beforeMarker.signal.aborted).toBe(false)
  await expect(readdir(await kindDirectory())).rejects.toThrow("ENOENT")
  const afterMarker = await work(NEVER_POLLS_MS)
  await requestControlStop(KIND, root, "work", at("marked", afterMarker.dispose))
  expect(afterMarker.signal.aborted).toBe(false)
  await expect(readdir(await kindDirectory())).rejects.toThrow("ENOENT")
})

test("work that ended before the request is refused, and nothing is written for it", async () => {
  const control = await work()
  await control.dispose()
  await expect(requestControlStop(KIND, root, "work")).rejects.toThrow(KIND.finished)
  expect(await liveControls(KIND, root)).toEqual([])
  await expect(readdir(await kindDirectory())).rejects.toThrow("ENOENT")
})

test("a registration removes a stop marker left for its token when no lock is on disk", async () => {
  const marker = controlStopPath(KIND, await repositoryIdentity(root), "work")
  await mkdir(dirname(marker), { recursive: true })
  await writeFile(marker, "1\n")
  const control = await work()
  expect(await pathPresent(marker)).toBe(false)
  expect(
    await pollUntil(() => control.signal.aborted, { attempts: 20, intervalMs: POLL_INTERVAL_MS }),
  ).toBe(false)
  await control.dispose()
})

test("a second registration of a fixed token leaves the first's stop marker, which still stops the first", async () => {
  const first = await work()
  await requestControlStop(KIND, root, "work")
  const refusal = await rejectionOf(work(), "the second registration's refusal")
  expect(refusal).toMatchObject({ code: "EEXIST" })
  expect(await pathPresent(controlStopPath(KIND, await repositoryIdentity(root), "work"))).toBe(
    true,
  )
  expect(await pollUntil(() => first.signal.aborted, ABORT_WAIT)).toBe(true)
  await first.dispose()
})
