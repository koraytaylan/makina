import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { cp, readFile, writeFile } from "node:fs/promises"
import { basename, join, relative } from "node:path"
import process from "node:process"
import { integrationWorktreePath, planBranchName, saveCheckpoint } from "@makina/core/checkpoint.ts"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { autoImplementTargets } from "@makina/core/modeRuns.ts"
import { PLAN_SCOPE_DOCUMENT, planDirPath, TASK_PACKETS_DIRECTORY } from "@makina/core/planPaths.ts"
import { PlanReadError } from "@makina/core/pluginAdmission.ts"
import { baseCheckpoint } from "@makina/core/test/checkpointFixtures.ts"
import { withoutAccess } from "@makina/core/test/dashboardFixtures.ts"
import { pollUntil, STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  RESULT_TASK_PATH,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import {
  fakeSource,
  SHORT_POLL_MS,
  startedRun,
  startWatch,
  stopWatch,
  WATCH_POLLS,
  watchRecord,
} from "./watchHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

const SECOND_SLUG = "0002-second"
const RETRY_PASSES = 3
const READ_FAILURE = "could not read tasks/0101-result.md (permission denied)"

async function independentPlan(): Promise<string> {
  const dir = planDirPath(root, SECOND_SLUG)
  await cp(planDirPath(root, RESULT_SLUG), dir, { recursive: true })
  const packet = join(dir, TASK_PACKETS_DIRECTORY, basename(RESULT_TASK_PATH))
  await writeFile(
    packet,
    (await readFile(packet, "utf8")).replace('workstream: "0001"', 'workstream: "0002"'),
  )
  return packet
}

describe.skipIf(process.getuid?.() === 0)("unreadable admissions", () => {
  test("auto mode defers an unreadable stopped plan without spending its attempt and runs an independent plan", async () => {
    await repository()
    const packet = await independentPlan()
    await commitAll(root, "docs: approve a second plan")
    await saveCheckpoint(
      root,
      baseCheckpoint(root, {
        slug: SECOND_SLUG,
        planDir: relative(root, planDirPath(root, SECOND_SLUG)),
        base: await revParse(root, "HEAD"),
        planBranch: planBranchName(SECOND_SLUG),
        integrationWorktree: integrationWorktreePath(root, SECOND_SLUG),
      }),
    )
    const api = new CommandSessions(() => root)
    const { command: implement } = await command(api)
    const cause = `${SECOND_SLUG} cannot start: could not read`
    const restored = Promise.withResolvers<void>()
    const synthetic = api.synthetic.bind(api)
    const reportDeferral = spyOn(api, "synthetic").mockImplementation(async (input) => {
      const result = await synthetic(input)
      if (String(input.description).includes(cause)) {
        // Restore the packet before the next plan's shared Git cleanliness check, which
        // also refuses while Git itself cannot read the packet.
        await restored.promise
      }
      return result
    })
    try {
      await withoutAccess([packet], async () => {
        await implement.execute({
          [SESSION_ID_FIELD]: "parent",
          prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
          delivery: "steer",
        } as never)
        await within(api.waitForNoticeContaining(cause), "deferred admission")
      })
    } finally {
      restored.resolve()
      reportDeferral.mockRestore()
    }
    const finished = await within(
      api.waitForNoticeContaining("Makina auto mode finished"),
      "remaining plans",
      STEP_WAIT_MS,
    )
    expect(String(finished.description)).toBe(
      `Makina auto mode finished: 1 plan attempted; these are still unfinished: ${SECOND_SLUG}.`,
    )
    const notices = api.notices.map((notice) => String(notice.description))
    expect(notices).toContain(`Makina auto mode: implementing ${RESULT_SLUG}.`)
    expect(
      notices.filter((notice) => notice === `Makina auto mode: resuming ${SECOND_SLUG}.`),
    ).toHaveLength(1)
    expect(api.reports).toHaveLength(1)
    expect(api.reports[0]).toContain(RESULT_SLUG)
    expect(await autoImplementTargets(root)).toEqual([{ slug: SECOND_SLUG, resumed: true }])
  })
})

test("a watch defers an unreadable admission, runs another plan and checks the tracker before retrying on a poll", async () => {
  await repository()
  await independentPlan()
  const dependent = planDirPath(root, "0003-dependent")
  await cp(planDirPath(root, RESULT_SLUG), dependent, { recursive: true })
  const scope = join(dependent, PLAN_SCOPE_DOCUMENT)
  await writeFile(
    scope,
    (await readFile(scope, "utf8")).replace("depends_on: []", `depends_on: ["${RESULT_SLUG}"]`),
  )
  await commitAll(root, "docs: approve independent and dependent plans")
  let readable = false
  const intakes: unknown[] = []
  const probe = await startWatch({
    start: (slug) => {
      if (slug === RESULT_SLUG && !readable) {
        return Promise.reject(new Error("refused", { cause: new PlanReadError(READ_FAILURE) }))
      }
      return startedRun(`started ${slug}`, Promise.resolve("landed"))
    },
    source: () => Promise.resolve(fakeSource()),
    intake: async () => {
      intakes.push((await watchRecord())?.history)
      return { kind: "idle" }
    },
    pollMs: () => {
      readable = true
      return SHORT_POLL_MS
    },
  })
  try {
    expect(await pollUntil(() => intakes.length > 1, WATCH_POLLS)).toBe(true)
    expect(probe.starts).toEqual([RESULT_SLUG, SECOND_SLUG, RESULT_SLUG])
    expect(intakes[0]).toEqual({ [SECOND_SLUG]: null })
    expect(intakes[1]).toEqual({ [SECOND_SLUG]: null, [RESULT_SLUG]: null })
    expect(probe.notices).toContainEqual(expect.stringContaining(READ_FAILURE))
  } finally {
    await stopWatch(probe)
  }
})

test("an unchanged admission read failure waits once per poll without repeating its notices", async () => {
  await repository()
  const reason = `Makina watch: ${RESULT_SLUG} cannot start: ${READ_FAILURE}`
  const probe = await startWatch({
    start: () => Promise.reject(new Error("refused", { cause: new PlanReadError(READ_FAILURE) })),
    pollMs: () => SHORT_POLL_MS,
  })
  try {
    expect(await pollUntil(() => probe.waits >= RETRY_PASSES, WATCH_POLLS)).toBe(true)
    expect(probe.starts.length).toBeGreaterThanOrEqual(RETRY_PASSES)
    expect(probe.notices).toEqual([
      `Makina watch: implementing ${RESULT_SLUG}.`,
      reason,
      `${reason}; it looks again every 60 s.`,
    ])
  } finally {
    expect(await stopWatch(probe)).toContain("0 plans attempted")
  }
})
