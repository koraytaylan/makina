import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { readAutoResumeMarker, SELF_REPAIR_REASON } from "@makina/core/backgroundRun.ts"
import { slugDir, stopRequestPath } from "@makina/core/checkpoint.ts"
import { requestStop, stopRequestReason } from "@makina/core/checkpointStop.ts"
import { STOP_PLAN_COMMAND_TEXT } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import type { RepairEnd, RunDependencies } from "@makina/core/pluginContract.ts"
import type { PluginLifetime } from "@makina/core/pluginLifetime.ts"
import { repairEnd } from "@makina/core/pluginSelfRepair.ts"
import { autoResumePassesSettled } from "@makina/core/supervisedRuns.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { pollUntil, STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { MAX_ANCHOR_STARTS } from "../src/locationAnchor.ts"
import { anchorFailureNotice } from "../src/plugin.ts"
import { CommandSessions, REPAIR_ARCHITECT_TITLE, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  executeFactory,
  FAILING_PROOF_SETTINGS,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  PASSING_PROOF_SETTINGS,
  READY_ARCHITECTURE,
  READY_PREFLIGHT,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import { eventually, factoryReports } from "./pluginImplementationScenarios.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

test("a run whose location cannot be anchored still completes and tells the conversation why", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  api.failAnchorCreation = true
  const { tool } = await command(api)
  expect(await executeFactory(tool)).toContain("completed: plan 0001-result")
  const notice = await api.waitForNoticeContaining("could not keep this location loaded")
  expect(String(notice.description)).toBe(
    anchorFailureNotice(
      "docs/plans/0001-result",
      `anchor creation unavailable; ${MAX_ANCHOR_STARTS} anchor sessions ended before the run settled`,
    ),
  )
  expect(api.anchors).toHaveLength(MAX_ANCHOR_STARTS)
})

test("a run that settles failed is repaired automatically in its conversation until a stop ends the repair", async () => {
  // A proof no work can pass fails the run once its retries are spent.
  await repository(FAILING_PROOF_SETTINGS)
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  let repairs = 0
  api.onRepair = async () => {
    repairs += 1
    await requestStop(root, RESULT_SLUG, "dashboard")
  }
  expect(await executeFactory(tool)).toStartWith("failed:")
  const notice = await api.waitForNoticeContaining("is repairing the run of docs/plans/0001-result")
  expect(String(notice.description)).toContain("automatically (attempt 1)")
  const report = await api.waitForReportContaining("Automatic repair stopped:")
  expect(report).toContain("Makina factory report for docs/plans/0001-result:")
  expect(report).toContain("failed:")
  expect(repairs).toBe(1)
  const repair = api.children.find((child) =>
    String(child.title).startsWith(REPAIR_ARCHITECT_TITLE),
  )
  // The repair's roles hang under the run's anchor, whose held turn no completion notice wakes.
  expect(repair?.parentID).toBe("anchor-1")
  // The anchor held the location through the repair, was released only after it, and is kept.
  expect(api.anchorInterrupts).toEqual(["anchor-1"])
  expect(api.removedAnchors).toEqual([])
})

test("a repair that spent its budget stops the run for good, and no later load repairs it again", async () => {
  await repository(FAILING_PROOF_SETTINGS)
  const api = new CommandSessions(() => root)
  const { tool, dispose } = await command(api)
  const log = (): undefined => undefined
  const plan = { slug: RESULT_SLUG } as RunDependencies["plan"]
  let repairs = 0
  let end: RepairEnd | undefined
  api.onRepair = async () => {
    repairs += 1
    end = await repairEnd({ log, root, plan } as unknown as RunDependencies, "budget spent", {
      lifetime: { signal: new AbortController().signal } as PluginLifetime,
      priorAttempts: 0,
      stopCause: () => "unused",
    })
  }
  expect(await executeFactory(tool)).toStartWith("failed:")
  await api.waitForReportContaining("Automatic repair stopped:")
  expect(end).toEqual({ kind: "stopped", reason: "budget spent" })
  expect(await stopRequestReason(root, RESULT_SLUG)).toContain("the automatic repair's own limit")
  await dispose()
  await command(api)
  await within(autoResumePassesSettled(root), "the startup auto-resume pass", STEP_WAIT_MS)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
  expect(repairs).toBe(1)
})

test("a repair the provider permanently rejected stops the run with the rejection named for whoever waits on it", async () => {
  const log = (): undefined => undefined
  const plan = { slug: RESULT_SLUG } as RunDependencies["plan"]
  await repository(FAILING_PROOF_SETTINGS)
  const end = await repairEnd({ log, root, plan } as unknown as RunDependencies, "credit spent", {
    lifetime: { signal: new AbortController().signal } as PluginLifetime,
    priorAttempts: 0,
    stopCause: () => "unused",
    rejected: true,
  })
  expect(end).toEqual({ kind: "stopped", reason: "credit spent", providerRejected: true })
})

test("a manual start is refused while an automatic repair owns the failed run", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  await mkdir(slugDir(root, RESULT_SLUG), { recursive: true })
  await writeFile(
    join(slugDir(root, RESULT_SLUG), "self-repair.lock"),
    JSON.stringify({ pid: process.pid }),
  )
  expect(await executeFactory(tool)).toBe(
    `Makina factory refused to start: makina is repairing docs/plans/0001-result automatically and starts it itself; stop the repair with /${STOP_PLAN_COMMAND_TEXT.name} docs/plans/0001-result to take over`,
  )
  expect(api.children).toEqual([])
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
})

test("a plugin reload during an automatic repair leaves a marker the next instance continues", async () => {
  await repository(FAILING_PROOF_SETTINGS)
  const api = new CommandSessions(() => root)
  const { tool, dispose } = await command(api)
  let repairs = 0
  const unloaded = Promise.withResolvers<void>()
  api.onRepair = () => {
    repairs += 1
    if (repairs === 1) {
      // Unload asynchronously: the instance drains this very repair.
      setTimeout(() => dispose().then(unloaded.resolve, unloaded.reject), 0)
      return
    }
    return requestStop(root, RESULT_SLUG, "dashboard")
  }
  expect(await executeFactory(tool)).toStartWith("failed:")
  await within(unloaded.promise, "the plugin's unload", STEP_WAIT_MS)
  await api.waitForNoticeContaining("automatic repair of docs/plans/0001-result was interrupted")
  expect(readAutoResumeMarker(root, RESULT_SLUG)?.reason).toBe(SELF_REPAIR_REASON)
  expect(factoryReports(api)).toEqual([])
  await command(api)
  const report = await api.waitForReportContaining("Automatic repair stopped:")
  // The next instance repaired the failed run instead of rerunning it.
  expect(repairs).toBe(2)
  expect(report).toContain("failed:")
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
})

/** Bounded wait for the repair hook of each reloaded instance to fire and drain. */
const REPAIR_INTERRUPT_POLL = { attempts: 400, intervalMs: 5 }

test("each reload that interrupts an automatic repair adds one attempt to its marker", async () => {
  await repository(FAILING_PROOF_SETTINGS)
  const api = new CommandSessions(() => root)
  let disposeInstance: () => Promise<void> = () => Promise.resolve()
  let interruptions = 0
  const disposals: Promise<void>[] = []
  api.onRepair = () => {
    interruptions += 1
    const dispose = disposeInstance
    setTimeout(() => disposals.push(dispose()), 0)
  }
  const first = await command(api)
  disposeInstance = first.dispose
  expect(await executeFactory(first.tool)).toStartWith("failed:")
  expect(
    await pollUntil(() => interruptions === 1 && disposals.length === 1, {
      ...REPAIR_INTERRUPT_POLL,
    }),
  ).toBe(true)
  await Promise.all(disposals)
  expect(
    await pollUntil(
      () => readAutoResumeMarker(root, RESULT_SLUG)?.attempts === 1,
      REPAIR_INTERRUPT_POLL,
    ),
  ).toBe(true)
  const second = await command(api)
  disposeInstance = second.dispose
  expect(
    await pollUntil(() => interruptions === 2 && disposals.length === 2, {
      ...REPAIR_INTERRUPT_POLL,
    }),
  ).toBe(true)
  await Promise.all(disposals)
  expect(
    await pollUntil(
      () => readAutoResumeMarker(root, RESULT_SLUG)?.attempts === 2,
      REPAIR_INTERRUPT_POLL,
    ),
  ).toBe(true)
})

test("a failed run no instance repairs is adopted on the next load unless its repair was stopped", async () => {
  await repository(FAILING_PROOF_SETTINGS)
  const api = new CommandSessions(() => root)
  const { tool, dispose } = await command(api)
  let repairs = 0
  api.onRepair = async () => {
    repairs += 1
    await requestStop(root, RESULT_SLUG, "dashboard")
  }
  expect(await executeFactory(tool)).toStartWith("failed:")
  await api.waitForReportContaining("Automatic repair stopped:")
  await dispose()
  // The stopped repair's kill-switch marker keeps the failed run out of adoption.
  const declined = await command(api)
  await declined.dispose()
  expect(repairs).toBe(1)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
  // Without it the failed run is unsupervised, as one that failed before a makina
  // with automatic repair loaded, and the next load repairs it.
  await rm(stopRequestPath(root, RESULT_SLUG), { force: true })
  await command(api)
  await api.waitForNoticeContaining("automatically (attempt 1)")
  expect(await eventually(() => factoryReports(api).length === 2)).toBe(true)
  expect(repairs).toBe(2)
  expect(factoryReports(api)[1]).toContain("Automatic repair stopped:")
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
})

test("a failed run is repaired automatically, resumed, and reported once, when it completes", async () => {
  await repository(FAILING_PROOF_SETTINGS, {
    preflight: READY_PREFLIGHT,
    architecture: READY_ARCHITECTURE,
  })
  const api = new CommandSessions(() => root)
  const { tool, tools } = await command(api)
  const recovery = tools.get("repair")
  if (!recovery) {
    throw new Error("repair tool missing")
  }
  api.repairWorker = async (role) => {
    if (role === "reviewer") {
      return JSON.stringify({
        verdict: "ACCEPT",
        findings: [],
        targets: [RESULT_SLUG],
        checks: [{ command: "git diff --check", exitCode: 0, output: "" }],
      })
    }
    // The repair corrects the impossible proof in the local, ignored factory settings and
    // preserves the failed task's work through the host's locked recovery.
    await writeFile(
      join(root, ".makina/factory.toml"),
      `base_branch = "main"\n${PASSING_PROOF_SETTINGS}`,
    )
    await recovery.execute({ plan: "1" }, {
      [SESSION_ID_FIELD]: "parent",
      signal: new AbortController().signal,
      progress: () => Promise.resolve(),
    } as unknown as ToolContext)
    return completeReport("Replaced the impossible task proof; the failed task's gate now passes.")
  }
  expect(await executeFactory(tool)).toStartWith("failed:")
  const report = await api.waitForReportContaining("completed: plan 0001-result")
  // The failure was repaired rather than reported; only the completed run is.
  expect(factoryReports(api)).toEqual([report])
  expect(
    api.children.filter((child) => String(child.title).startsWith(REPAIR_ARCHITECT_TITLE)),
  ).toHaveLength(1)
  expect(await Bun.file(join(root, "docs/plans/0001-result/STATUS.md")).text()).toContain(
    "status: completed",
  )
})
