import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { rmSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  backgroundRunKey,
  backgroundRunOutcome,
  readAutoResumeMarker,
} from "@makina/core/backgroundRun.ts"
import { gitOk } from "@makina/core/git.ts"
import { AnnouncingSessions } from "./announcingSessions.ts"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  executeFactory,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import {
  admissionTrace,
  eventually,
  factoryReports,
  interruptedRun,
  notAdmitted,
  reloadInterruptions,
  resumedOutcome,
  resumeNotice,
} from "./pluginImplementationScenarios.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

/** Catalog that calls `onCall` once, then hangs until the host request signal aborts. */
function hangingCatalog(onCall: () => void): () => Promise<unknown> {
  let called = false
  return ((_input: unknown, options?: { signal?: AbortSignal }) => {
    if (!called) {
      called = true
      onCall()
    }
    const signal = options?.signal
    return new Promise((_resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason)
      }
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
  }) as () => Promise<unknown>
}

/** Configure a role model so the witness preflight itself queries the host catalog. */
async function configureRoleModel(): Promise<void> {
  const path = join(root, ".makina/factory.toml")
  await writeFile(path, `${await Bun.file(path).text()}[models]\ndeveloper = "test/chosen"\n`)
}

test("a tool-call interruption during preflight refuses and cancels the pending preflight", async () => {
  await repository()
  await configureRoleModel()
  const api = new CommandSessions(() => root)
  const controller = new AbortController()
  const { tool } = await command(
    api,
    true,
    hangingCatalog(() => controller.abort()),
  )
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  const report = await executeFactory(tool, { signal: controller.signal })
  expect(report).toBe(
    "Makina factory report for docs/plans/0001-result:\n\nstopped safely before starting: implementation was interrupted",
  )
  expect(await admissionTrace(api)).toEqual(notAdmitted(before))
})

test("a plugin unload during preflight aborts the pending admission and refuses new starts", async () => {
  await repository()
  await configureRoleModel()
  const api = new CommandSessions(() => root)
  let disposing: Promise<void> | undefined
  const plugin = await command(
    api,
    true,
    hangingCatalog(() => {
      disposing = plugin.dispose()
    }),
  )
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  const report = await executeFactory(plugin.tool)
  expect(report).toBe("Makina factory refused to start: plugin is unloading")
  await disposing
  expect(await admissionTrace(api)).toEqual(notAdmitted(before))
  expect(await executeFactory(plugin.tool)).toBe(
    "Makina factory refused to start: plugin is unloading",
  )
  expect(await admissionTrace(api)).toEqual(notAdmitted(before))
})

test("an unload right after admission returns the run's own stop report, not a refusal", async () => {
  await repository()
  const api = new AnnouncingSessions(() => root)
  let disposing: Promise<void> | undefined
  const plugin = await command(api)
  api.onModelsAnnounced = () => {
    disposing = plugin.dispose()
  }
  const report = await executeFactory(plugin.tool)
  expect(report).toBe(
    "Makina factory report for docs/plans/0001-result:\n\nstopped safely before starting: interrupted: plugin unloaded",
  )
  expect(disposing).toBeDefined()
  await disposing
  // The admitted run was aborted for the unload, so it leaves a marker and releases its lock.
  expect(readAutoResumeMarker(root, RESULT_SLUG)?.attempts).toBe(1)
  const runDirectory = join(root, ".makina/factory", RESULT_SLUG)
  expect(await Bun.file(join(runDirectory, "run.lock")).exists()).toBe(false)
  // It stopped before saving a checkpoint, so the next instance has nothing to resume.
  expect(await Bun.file(join(runDirectory, "state.json")).exists()).toBe(false)
  const next = await command(api)
  expect(await eventually(() => readAutoResumeMarker(root, RESULT_SLUG) === undefined)).toBe(true)
  expect(resumeNotice(api)).toBeUndefined()
  expect(await executeFactory(next.tool)).toContain("completed: plan 0001-result")
})

test("an unload during auto-resume admission keeps the marker without starting the run", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  const children = api.children.length
  let disposing: Promise<void> | undefined
  const plugin = await command(
    api,
    true,
    hangingCatalog(() => {
      disposing = plugin.dispose()
    }),
  )
  expect(await eventually(() => disposing !== undefined)).toBe(true)
  await disposing
  expect(api.children).toHaveLength(children)
  // Any resumed start would replace the interrupted run as the plan's recorded outcome.
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
  expect(await Bun.file(join(root, ".makina/factory", RESULT_SLUG, "run.lock")).exists()).toBe(
    false,
  )
  expect(readAutoResumeMarker(root, RESULT_SLUG)?.attempts).toBe(1)
  expect(resumeNotice(api)).toBeUndefined()
})

/**
 * Auto-resume an interrupted run whose admission the plugin's unload overtakes,
 * returning once that unload has drained (and so forgotten) the resumed run.
 */
async function unloadDuringResumedAdmission(
  api: AnnouncingSessions,
  beforeUnload: () => void = () => undefined,
): Promise<void> {
  await interruptedRun(api)
  let plugin: Awaited<ReturnType<typeof command>> | undefined
  let disposing: Promise<void> | undefined
  // The resumed run announces its models once admitted, before startFactory returns.
  api.onModelsAnnounced = () => {
    beforeUnload()
    disposing = plugin?.dispose()
  }
  plugin = await command(api)
  if (!(await eventually(() => disposing !== undefined))) {
    throw new Error("the resumed run never announced its models")
  }
  await disposing
}

test("a resumed run admitted while the plugin unloads tells the conversation it will resume", async () => {
  await repository()
  const api = new AnnouncingSessions(() => root)
  await unloadDuringResumedAdmission(api)
  // The first interruption plus the overtaken admission's own notice.
  expect(await eventually(() => reloadInterruptions(api).length === 2)).toBe(true)
  expect(String(reloadInterruptions(api)[1]?.description)).toContain(
    "stopped safely before starting: interrupted: plugin unloaded",
  )
  expect(factoryReports(api)).toEqual([])
  expect(readAutoResumeMarker(root, RESULT_SLUG)?.attempts).toBe(2)
  // Let the next plugin instance finish the resumed run so no work outlives the test.
  await command(api)
  const finished = await resumedOutcome(undefined)
  expect(await finished).toContain("completed: plan 0001-result")
})

test("a resumed run admitted while the plugin unloads reports finally when it cannot resume", async () => {
  await repository()
  const api = new AnnouncingSessions(() => root)
  // A stop that leaves no resumable checkpoint (here: none at all) gets its final report.
  const statePath = join(root, ".makina/factory", RESULT_SLUG, "state.json")
  await unloadDuringResumedAdmission(api, () => rmSync(statePath, { force: true }))
  expect(await eventually(() => factoryReports(api).length === 1)).toBe(true)
  expect(factoryReports(api)[0]).toContain("stopped safely before starting")
  expect(reloadInterruptions(api)).toHaveLength(1)
  // The next instance finds nothing to resume and drops the marker without a notice.
  await command(api)
  expect(await eventually(() => readAutoResumeMarker(root, RESULT_SLUG) === undefined)).toBe(true)
  expect(resumeNotice(api)).toBeUndefined()
})
