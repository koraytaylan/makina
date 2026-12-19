/** Dashboard polling on checkouts whose historical records exceed the file caches. */
import { expect, spyOn, test } from "bun:test"
import { mkdir, rm, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { CHECKPOINT_FILE, planBranchName, slugDir } from "../src/checkpoint.ts"
import { type DashboardPlanPoll, loadDashboardPlan, loadDashboardPlans } from "../src/dashboard.ts"
import { MAX_CACHED_DOCUMENTS } from "../src/dashboardFiles.ts"
import type { DashboardPlan } from "../src/dashboardTypes.ts"
import { PRIVATE_FILE_MODE, writeFileAtomic } from "../src/fsPath.ts"
import { MAX_DASHBOARD_RECORDS } from "../src/intakeHistory.ts"
import {
  intakeDirectory,
  intakeFileName,
  listDashboardIntake,
  listIntakeRecords,
} from "../src/intakeRecord.ts"
import { autoImplementTargets } from "../src/modeRuns.ts"
import { loadNowViewInputs } from "../src/nowViewLoad.ts"
import { formatPlanNumber } from "../src/planNumbers.ts"
import {
  PLAN_SCOPE_DOCUMENT,
  PLAN_STATUS_DOCUMENT,
  planDirPath,
  TASK_PACKETS_DIRECTORY,
} from "../src/planPaths.ts"
import { mapBounded } from "../src/sequential.ts"
import { sha256Hex } from "../src/sha256.ts"
import { baseCheckpoint } from "./checkpointFixtures.ts"
import { useDashboardFixtures, withDashboardState } from "./dashboardFixtures.ts"
import { scratchDirectories } from "./execution.ts"
import { JIRA } from "./intakeFixture.ts"

const fs = await import("node:fs/promises")
const scratch = scratchDirectories("makina-now-plan-reads-")
const PLAN_COUNT = 150
const PACKETS_PER_PLAN = 18
const FIXTURE_WRITERS = 8
const SETTLED = new Date(0)
const SLUG = "0001-history"
const CHECKPOINT_COUNT = 640
const DOCUMENTS_PER_SUMMARY = 2
const SUMMARY_PLAN_COUNT = 1200
const LARGE_DASHBOARD_RECORD_COUNT = MAX_DASHBOARD_RECORDS * 2
const MAX_WARM_SUMMARY_READS = SUMMARY_PLAN_COUNT * DOCUMENTS_PER_SUMMARY - MAX_CACHED_DOCUMENTS + 1

async function writeHistory(root: string): Promise<void> {
  await mapBounded(
    Array.from({ length: PLAN_COUNT }, (_, i) => formatPlanNumber(i + 1)),
    FIXTURE_WRITERS,
    async (number) => {
      const dir = planDirPath(root, `${number}-history`)
      await mkdir(join(dir, TASK_PACKETS_DIRECTORY), { recursive: true })
      const docs = [
        [PLAN_SCOPE_DOCUMENT, "# Scope"],
        [PLAN_STATUS_DOCUMENT, `# Plan ${number} — Old title\n`],
        ...Array.from(
          { length: PACKETS_PER_PLAN },
          (_, i) => [`${TASK_PACKETS_DIRECTORY}/${i}.md`, "# Historical packet"] as const,
        ),
      ] as const
      await Promise.all(
        docs.map(async ([path, content]) => {
          const file = join(dir, path)
          await writeFile(file, content)
          await utimes(file, SETTLED, SETTLED)
        }),
      )
    },
  )
}

test("an unchanged live poll reads no Markdown on a 150-plan checkout and loads a changed or opened plan on the next poll", () =>
  withDashboardState(scratch, "history", async ({ root }) => {
    const poll = () => loadNowViewInputs(root, { work: undefined })
    await writeHistory(root)
    const reads = spyOn(fs, "readFile")
    const markdownReads = () =>
      reads.mock.calls.map(([file]) => String(file)).filter((path) => path.endsWith(".md"))
    try {
      const first = await poll()
      expect(first.plans).toHaveLength(PLAN_COUNT)
      const cold = markdownReads()
      reads.mockClear()
      await poll()
      expect(markdownReads().length).toBe(0)
      expect(cold).toHaveLength(PLAN_COUNT * 2)
      await autoImplementTargets(root)
      expect(markdownReads().length).toBe(0)
      const snapshot = await loadDashboardPlans(root, { previous: [] })
      expect(snapshot).toHaveLength(PLAN_COUNT)
      reads.mockClear()
      await loadDashboardPlans(root, { previous: snapshot })
      expect(markdownReads().length).toBe(0)
      await poll()
      expect(markdownReads().length).toBe(0)
      const dir = planDirPath(root, SLUG)
      const packet = join(TASK_PACKETS_DIRECTORY, "0.md")
      await writeFile(join(dir, packet), "# Revised packet")
      const changed = await loadDashboardPlans(root, { previous: snapshot })
      expect(
        changed.find((plan) => plan.slug === SLUG)?.files.find((file) => file.path === packet)
          ?.content,
      ).toBe("# Revised packet")
      expect(markdownReads()).toEqual([join(dir, packet)])
      await writeFile(join(dir, PLAN_STATUS_DOCUMENT), "# Plan 0001 — New title\n")
      expect((await poll()).plans.find(({ slug }) => slug === SLUG)?.title).toBe("New title")
      const open = await loadNowViewInputs(root, { work: undefined, taskDetails: new Set([SLUG]) })
      expect(open.plans.find(({ slug }) => slug === SLUG)?.tasks).toHaveLength(PACKETS_PER_PLAN)
      expect((await loadDashboardPlan(root, SLUG))?.files).toHaveLength(PACKETS_PER_PLAN + 2)
    } finally {
      reads.mockRestore()
    }
  }))

test("ordered dashboard scans beyond the summary cache reuse most unchanged documents", () =>
  withDashboardState(scratch, "summary-cache", async ({ root }) => {
    const slugs = Array.from(
      { length: SUMMARY_PLAN_COUNT },
      (_, index) => `${formatPlanNumber(index + 1)}-history`,
    )
    await mapBounded(slugs, FIXTURE_WRITERS, async (slug) => {
      const directory = planDirPath(root, slug)
      await mkdir(directory, { recursive: true })
      await Promise.all(
        [PLAN_SCOPE_DOCUMENT, PLAN_STATUS_DOCUMENT].map(async (name) => {
          const path = join(directory, name)
          await writeFile(path, "# Original")
          await utimes(path, SETTLED, SETTLED)
        }),
      )
    })
    const poll = () => loadDashboardPlans(root, "schedule")
    const reads = spyOn(fs, "readFile")
    try {
      expect(await poll()).toHaveLength(SUMMARY_PLAN_COUNT)
      const slug = slugs[0] ?? SLUG
      const path = join(planDirPath(root, slug), PLAN_SCOPE_DOCUMENT)
      await writeFile(path, "# Revision")
      await utimes(path, SETTLED, SETTLED)
      reads.mockClear()
      const warm = await poll()
      expect(warm.find((plan) => plan.slug === slug)?.scope).toBe("# Revision")
      const summaryReads = reads.mock.calls.filter(([file]) => String(file).endsWith(".md"))
      expect(summaryReads.length).toBeLessThanOrEqual(MAX_WARM_SUMMARY_READS)
    } finally {
      reads.mockRestore()
    }
  }))

test("a settled history shares its snapshots with the scheduler without evicting active items", () =>
  withDashboardState(scratch, "intake-cache", async ({ root }) => {
    const directory = await intakeDirectory(root, JIRA, root)
    await mkdir(directory, { recursive: true })
    const keys = Array.from({ length: LARGE_DASHBOARD_RECORD_COUNT }, (_, index) => `item-${index}`)
    await mapBounded(keys, FIXTURE_WRITERS, (key) => {
      const record = {
        ...JIRA,
        key,
        url: `https://example.atlassian.net/browse/${key}`,
        title: "Item title",
        digest: sha256Hex(key),
        state: "done",
        ...(key === "item-999" && { state: "planning" }),
        branch: "plans/item",
        plans: [SLUG],
        attempts: 1,
      }
      return writeFileAtomic(join(directory, intakeFileName(key)), JSON.stringify(record), {
        mode: PRIVATE_FILE_MODE,
      })
    })
    const first = await listDashboardIntake(root, JIRA, root)
    expect(first).toHaveLength(LARGE_DASHBOARD_RECORD_COUNT)
    const opens = spyOn(fs, "open")
    try {
      const second = await listDashboardIntake(root, JIRA, root)
      expect(second).toHaveLength(first.length)
      expect(second.every((record, index) => record === first[index])).toBe(true)
      expect(opens).not.toHaveBeenCalled()
      const records = await listIntakeRecords(root, JIRA, root)
      expect(records).toHaveLength(first.length)
      expect(opens.mock.calls.map(([path]) => path)).toEqual([
        join(directory, intakeFileName("item-999")),
      ])
    } finally {
      opens.mockRestore()
    }
  }))

async function writeCheckpoints(root: string): Promise<void> {
  await mapBounded(
    Array.from(
      { length: CHECKPOINT_COUNT },
      (_, index) => `${formatPlanNumber(index + 1)}-history`,
    ),
    FIXTURE_WRITERS,
    async (slug) => {
      const planDir = planDirPath(root, slug)
      const runDir = slugDir(root, slug)
      await mkdir(planDir, { recursive: true })
      await mkdir(runDir, { recursive: true })
      const file = join(runDir, CHECKPOINT_FILE)
      const checkpoint = baseCheckpoint(root, {
        slug,
        planDir,
        planBranch: planBranchName(slug),
        phase: "landed",
      })
      await writeFileAtomic(file, JSON.stringify(checkpoint), { mode: PRIVATE_FILE_MODE })
      await utimes(file, SETTLED, SETTLED)
    },
  )
}

const checkpointPolls = {
  schedule: (root: string) => {
    const poll: DashboardPlanPoll = {}
    return () => loadDashboardPlans(root, "schedule", poll)
  },
  detail: (root: string) => (previous: readonly DashboardPlan[]) =>
    loadDashboardPlans(root, { previous }),
  live: (root: string) => {
    const planPoll: DashboardPlanPoll = {}
    return async () => (await loadNowViewInputs(root, { work: undefined, planPoll })).plans
  },
}

test.each(Object.entries(checkpointPolls))(
  "%s polls reuse all 640 unchanged checkpoints and observe replacement, corruption and removal",
  (_mode, makePoll) =>
    withDashboardState(scratch, "checkpoints", async ({ root }) => {
      await writeCheckpoints(root)
      const poll = makePoll(root)
      const reads = spyOn(fs, "readFile")
      const checkpointReads = () =>
        reads.mock.calls
          .map(([file]) => String(file))
          .filter((file) => file.endsWith(CHECKPOINT_FILE))
      try {
        const first = await poll([])
        expect(first).toHaveLength(CHECKPOINT_COUNT)
        expect(checkpointReads()).toHaveLength(CHECKPOINT_COUNT)
        reads.mockClear()

        const warm = await poll(first)
        expect(checkpointReads()).toHaveLength(0)
        expect(warm.find(({ slug }) => slug === SLUG)?.checkpoint).toBe(
          first.find(({ slug }) => slug === SLUG)?.checkpoint,
        )

        const target = join(slugDir(root, SLUG), CHECKPOINT_FILE)
        const old = await fs.readFile(target, "utf8")
        await writeFileAtomic(target, old.replace('"landed"', '"failed"'), {
          mode: PRIVATE_FILE_MODE,
        })
        await utimes(target, SETTLED, SETTLED)
        reads.mockClear()
        const changed = await poll(warm)
        expect(checkpointReads()).toEqual([target])
        expect(changed.find(({ slug }) => slug === SLUG)?.execution).toBe("failed")

        await writeFileAtomic(target, "invalid checkpoint", { mode: PRIVATE_FILE_MODE })
        reads.mockClear()
        const corrupt = await poll(changed)
        expect(checkpointReads()).toEqual([target])
        expect(corrupt.find(({ slug }) => slug === SLUG)?.checkpointError).toBe(
          "the checkpoint is invalid",
        )
        expect(await fs.readFile(target, "utf8")).toBe("invalid checkpoint")

        await rm(target)
        const removed = await poll(corrupt)
        const plan = removed.find(({ slug }) => slug === SLUG)
        expect(plan?.checkpoint).toBeUndefined()
        expect(plan?.checkpointError).toBeUndefined()
        expect(plan?.execution).toBe("not started")
      } finally {
        reads.mockRestore()
      }
    }),
)

test("a detail poll rereads a checkpoint with a future timestamp", () =>
  withDashboardState(scratch, "recent-checkpoint", async ({ root, stateBase }) => {
    const runDir = await useDashboardFixtures(root, stateBase)
    const file = join(runDir, CHECKPOINT_FILE)
    const future = new Date("2100-01-01")
    await utimes(file, future, future)
    const checkpointModule = await import("../src/checkpoint.ts")
    const loadSpy = spyOn(checkpointModule, "loadCheckpoint")
    try {
      const first = await loadDashboardPlans(root, { previous: [] })
      const second = await loadDashboardPlans(root, { previous: first })
      expect(second[1]?.checkpoint).toEqual(first[1]?.checkpoint)
      expect(loadSpy).toHaveBeenCalledTimes(2)
    } finally {
      loadSpy.mockRestore()
    }
  }))
