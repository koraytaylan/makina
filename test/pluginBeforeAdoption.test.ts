import { expect, test } from "bun:test"
import { readAutoResumeMarker, UNLOAD_REASON, writeAutoResumeMarker } from "../src/backgroundRun.ts"
import { loadCheckpoint, saveCheckpoint } from "../src/checkpoint.ts"
import { noop } from "../src/noop.ts"
import { autoResumeInterruptedRuns, DEFAULT_LOCK_WAIT } from "../src/pluginAutoResume.ts"
import type { AutoResumeScope } from "../src/pluginContract.ts"
import { PluginLifetime } from "../src/pluginLifetime.ts"
import { savedRun } from "./claudeRoleLifecycleFixtures.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("plugin-before-adoption-")

test("a host gate that answers false adopts nothing, and tells its log why", async () => {
  const root = await scratch()
  const slug = "0001-held"
  await savedRun(root, slug, "stopped", "ses_main")
  const saved = await loadCheckpoint(root, slug)
  if (saved === undefined) {
    throw new Error("the saved run was not written")
  }
  await saveCheckpoint(root, saved)
  writeAutoResumeMarker(root, slug, { at: Date.now(), attempts: 1, reason: UNLOAD_REASON })
  const logged: string[] = []
  const asked: AbortSignal[] = []
  const lifetime = new PluginLifetime()
  await autoResumeInterruptedRuns({
    directory: root,
    log: (line: string) => logged.push(line),
    lifetime,
    lockWait: DEFAULT_LOCK_WAIT,
    beforeAdoption: (signal: AbortSignal) => {
      asked.push(signal)
      return Promise.resolve(false)
    },
    keepRunLocationLoaded: noop,
  } as unknown as AutoResumeScope)
  expect(asked).toEqual([lifetime.signal])
  expect(readAutoResumeMarker(root, slug)).toBeDefined()
  expect(logged.join("\n")).toContain("every resume marker stays")
})
