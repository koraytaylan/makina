/** Keep the real two-task lifecycle within its operation budgets on both CI platforms. */
import { expect, spyOn, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { commandIndex } from "@makina/core/gitHostArguments.ts"
import { hasLinuxKernel, hostPlatform } from "@makina/core/hostPlatform.ts"
import { withJournal } from "@makina/core/journal.ts"
import { mapBounded } from "@makina/core/sequential.ts"
import { journalEntries, testJournal } from "@makina/core/test/journalFixture.ts"
import { required } from "@makina/core/test/required.ts"
import {
  EXPECTED_SESSION_OPERATIONS,
  FACTORY_TEST_TIMEOUT_MS,
  MATHMOD_TS,
  MATHOPS_TS,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { type Harness, harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

const BASE_GIT_OPERATIONS = 260
/** Bubblewrap prepares the linked checkout's Git configuration before each role starts. */
const BUBBLEWRAP_GIT_CALLS_PER_ROLE = 6
function gitBudget(): number {
  if (hasLinuxKernel(hostPlatform())) {
    return BASE_GIT_OPERATIONS + EXPECTED_SESSION_OPERATIONS * BUBBLEWRAP_GIT_CALLS_PER_ROLE
  }
  return BASE_GIT_OPERATIONS
}

const MAX_CHECKOUT_SCANS = 16
const TRACKED_FIXTURE_FILES = 2000
const FILE_BYTES = 1024
const SEED_CONCURRENCY = 16

async function populate(root: string): Promise<void> {
  const folder = join(root, "payload")
  await mkdir(folder)
  const body = "x".repeat(FILE_BYTES)
  await mapBounded(
    Array.from({ length: TRACKED_FIXTURE_FILES }, (_, index) => String(index)),
    SEED_CONCURRENCY,
    (file) => writeFile(join(folder, file), body),
  )
}

type Event = Record<string, unknown>

function timings(events: Event[], type: string) {
  const selected = events.filter((event) => event.type === type)
  return { count: selected.length, ms: selected.reduce((sum, event) => sum + Number(event.ms), 0) }
}

function gitCommandsByName(events: Event[]) {
  const counts = new Map<string, number>()
  for (const { type, args } of events) {
    if (type === "git" && Array.isArray(args)) {
      const name = String(args[commandIndex(args)])
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }
  }
  return Object.fromEntries(counts)
}

function scanStages(events: Event[]) {
  const stages = new Map<string, { count: number; ms: number; entries: number }>()
  for (const scan of events.filter((event) => event.type === "checkout.snapshot")) {
    const stage = String(scan.stage)
    const total = stages.get(stage) ?? { count: 0, ms: 0, entries: 0 }
    total.count += 1
    total.ms += Number(scan.ms)
    total.entries += Number(scan.files)
    stages.set(stage, total)
  }
  return Object.fromEntries(stages)
}

/** Sum the intervals between consecutive stage reports of each task and the plan's own card. */
function stageTimes(events: Event[]) {
  const previous = new Map<string, { stage: string; at: number }>()
  const totals = new Map<string, number>()
  for (const event of events.filter((entry) => entry.type === "stage")) {
    const task = String(event.task)
    const stage = String(event.stage)
    const at = Date.parse(String(event.at))
    const before = previous.get(task)
    if (before !== undefined) {
      totals.set(before.stage, (totals.get(before.stage) ?? 0) + at - before.at)
    }
    previous.set(task, { stage, at })
  }
  return Object.fromEntries(totals)
}

async function measureLifecycle(h: Harness) {
  const journal = await testJournal()
  const admission = await import("@makina/core/factoryAdmission.ts")
  const decide = admission.admissionDecision
  let admissionDecisionMs = 0
  const measured = spyOn(admission, "admissionDecision").mockImplementation(async (...args) => {
    const started = performance.now()
    try {
      return await decide(...args)
    } finally {
      admissionDecisionMs = Math.round(performance.now() - started)
    }
  })
  try {
    const started = performance.now()
    const report = await withJournal(journal, () => h.run())
    const wallMs = Math.round(performance.now() - started)
    return {
      report,
      wallMs,
      admissionDecisionMs,
      admissions: measured.mock.calls.length,
      events: await journalEntries(journal.directory),
    }
  } finally {
    measured.mockRestore()
  }
}

function summarize(events: Event[]) {
  const runs = events.filter((event) => event.type === "run.timing")
  const run = required(runs[0], "run timing")
  return {
    checkoutScans: timings(events, "checkout.snapshot"),
    checkoutScansByStage: scanStages(events),
    gateCommands: timings(events, "gate.command"),
    gatesPassed: events.filter((event) => event.type === "gate.command" && event.passed).length,
    gitCommands: timings(events, "git"),
    gitCommandsByName: gitCommandsByName(events),
    declaredInputReads: timings(events, "proof.inputs"),
    taskAndPlanStageMs: stageTimes(events),
    runTimings: runs.length,
    run,
  }
}

test(
  "benchmark a two-task factory lifecycle with real Git, checks, review and local landing",
  async () => {
    const fixtureStarted = performance.now()
    const h = await harness(
      "lifecycle-benchmark",
      "bun run checks/verify-mathmod.ts",
      { develop: DEVELOP, review: ACCEPT },
      { secondTask: true, prepare: populate },
    )
    h.config.gates.push({
      name: "combined-math",
      command: "bun run checks/verify-mathops.ts",
      inputs: ["src/**", "checks/**"],
    })
    const fixtureMs = Math.round(performance.now() - fixtureStarted)
    const { report, wallMs, admissionDecisionMs, admissions, events } = await measureLifecycle(h)
    expect(report).toStartWith("completed:")
    expect(report).toContain("final plan gates passed")
    expect(admissions).toBe(1)
    const checkpoint = required(await loadCheckpoint(h.root, h.plan.slug), "landed checkpoint")
    expect(checkpoint.phase).toBe("landed")
    expect(Object.values(checkpoint.tasks).map((task) => task.stage)).toEqual(
      h.plan.tasks.map(() => "done"),
    )
    expect(h.api.created).toHaveLength(EXPECTED_SESSION_OPERATIONS)
    expect(await Bun.file(join(h.root, "src/mathmod.ts")).text()).toBe(MATHMOD_TS)
    expect(await Bun.file(join(h.root, "src/mathops.ts")).text()).toBe(MATHOPS_TS)
    const summary = summarize(events)
    process.stdout.write(
      `${JSON.stringify({
        trackedFixtureFiles: TRACKED_FIXTURE_FILES,
        fixtureMs,
        wallMs,
        admissionDecisionMs,
        tasks: h.plan.tasks.length,
        roleSessions: h.api.created.length,
        ...summary,
      })}\n`,
    )
    expect(summary.runTimings).toBe(1)
    expect(summary.checkoutScans.count).toBeGreaterThan(0)
    expect(summary.checkoutScans.count).toBeLessThanOrEqual(MAX_CHECKOUT_SCANS)
    expect(summary.gateCommands.count).toBeGreaterThan(0)
    expect(summary.gatesPassed).toBe(summary.gateCommands.count)
    expect(summary.gitCommands.count).toBeGreaterThan(0)
    expect(summary.gitCommands.count).toBeLessThanOrEqual(gitBudget())
  },
  FACTORY_TEST_TIMEOUT_MS,
)
