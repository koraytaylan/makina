import { expect, test } from "bun:test"
import { join } from "node:path"
import {
  readAutoResumeMarker,
  UNLOAD_REASON,
  writeAutoResumeMarker,
} from "@makina/core/backgroundRun.ts"
import { loadCheckpoint, saveCheckpoint } from "@makina/core/checkpoint.ts"
import { noop } from "@makina/core/noop.ts"
import { autoResumeInterruptedRuns, DEFAULT_LOCK_WAIT } from "@makina/core/pluginAutoResume.ts"
import type { AutoResumeScope } from "@makina/core/pluginContract.ts"
import { PluginLifetime } from "@makina/core/pluginLifetime.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { savedRun } from "./claudeRoleLifecycleFixtures.ts"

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

test("a location deleted since the host opened it has no run to resume, and logs no failure", async () => {
  const logged: string[] = []
  await autoResumeInterruptedRuns({
    directory: join(await scratch(), "deleted"),
    log: (line: string) => logged.push(line),
    lifetime: new PluginLifetime(),
    lockWait: DEFAULT_LOCK_WAIT,
    keepRunLocationLoaded: noop,
  } as unknown as AutoResumeScope)
  expect(logged).toEqual([])
})
