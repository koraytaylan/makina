import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { cp, mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { readAutoResumeMarker, SELF_REPAIR_REASON } from "@makina/core/backgroundRun.ts"
import { saveCheckpoint, slugDir } from "@makina/core/checkpoint.ts"
import { acquireLock } from "@makina/core/checkpointLock.ts"
import type { Checkpoint } from "@makina/core/checkpointTypes.ts"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { autoImplementTargets } from "@makina/core/modeRuns.ts"
import type { RunDependencies } from "@makina/core/pluginContract.ts"
import type { PluginLifetime } from "@makina/core/pluginLifetime.ts"
import { repairEnd } from "@makina/core/pluginSelfRepair.ts"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  FAILING_PROOF_SETTINGS,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import { eventually, resumeNotice } from "./pluginImplementationScenarios.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

/** The slug of the plan the fixture repository holds. */
const FIRST_SLUG = "0001-result"
/** The slug of the second plan a test publishes beside the fixture's. */
const SECOND_SLUG = "0002-second"
/** How long before the stopped run's checkpoint the saved run began. */
const STOPPED_RUN_AGE_MS = 1000

/** Publishes a second plan beside the fixture's, with the given packet content. */
async function secondPlan(packet: string): Promise<void> {
  await cp(join(root, `docs/plans/${FIRST_SLUG}`), join(root, `docs/plans/${SECOND_SLUG}`), {
    recursive: true,
  })
  await writeFile(join(root, `docs/plans/${SECOND_SLUG}/tasks/0101-result.md`), packet)
  await commitAll(root, `chore: add ${SECOND_SLUG}`)
}

/** Publishes a second plan whose dependency is missing, so it cannot start. */
async function blockedPlan(): Promise<void> {
  await secondPlan(
    `---\nid: result\ntitle: Create result module\nworkstream: "0002"\nkind: task\ndepends_on: []\ngated: false\ntouches: [src/result.ts]\nstatus: todo\nmerged_as: ""\n---\n# Create result module\n`,
  )
  const plan = join(root, `docs/plans/${SECOND_SLUG}/PLAN.md`)
  await writeFile(
    plan,
    (await readFile(plan, "utf8")).replace("depends_on: []", 'depends_on: ["9999-missing"]'),
  )
  await commitAll(root, `chore: block ${SECOND_SLUG}`)
}

/** A checkpoint of a run that stopped, as a saved run leaves it. */
async function stoppedRun(slug: string): Promise<void> {
  const base = await revParse(root, "HEAD")
  const checkpoint: Checkpoint = {
    slug,
    planDir: `docs/plans/${slug}`,
    baseBranch: "main",
    base,
    phase: "stopped",
    planBranch: `makina/plan/${slug}`,
    integrationWorktree: join(root, ".makina/factory", slug, "integration"),
    startedAt: Date.now() - STOPPED_RUN_AGE_MS,
    updatedAt: Date.now(),
    tasks: {},
  }
  await saveCheckpoint(root, checkpoint)
}

/** The notices the conversation received, as their displayed text. */
const noticeTexts = (api: CommandSessions): string[] =>
  api.notices.map((notice) => String(notice.description))

test("a bare implement starts auto mode and runs the plans it finds, one after another", async () => {
  await repository()
  // The second plan cannot be loaded, so its start is refused and auto mode continues past it.
  await secondPlan("# no frontmatter\n")
  const api = new CommandSessions(() => root)
  const { command: implement } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
    delivery: "steer",
  } as never)
  expect(api.lastNotice()).toContain("Makina auto mode started")
  const finished = await api.waitForNoticeContaining("Makina auto mode finished")
  expect(String(finished.description)).toBe(
    `Makina auto mode finished: 2 plans attempted; these are still unfinished: ${SECOND_SLUG}.`,
  )
  // The first plan ran and landed; the second one was refused before any run started.
  expect(noticeTexts(api)).toContain(`Makina auto mode: implementing ${FIRST_SLUG}.`)
  expect(noticeTexts(api)).toContain(`Makina auto mode: implementing ${SECOND_SLUG}.`)
  expect(
    api.reports.some((text) => text.includes("Makina factory report for docs/plans/0001-result")),
  ).toBe(true)
  expect(
    api.reports.some((text) => text.includes("Makina factory report for docs/plans/0002-second")),
  ).toBe(false)
})

test("auto mode names a plan it could not start as still unfinished", async () => {
  await repository()
  await blockedPlan()
  const api = new CommandSessions(() => root)
  const { command: implement } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
    delivery: "steer",
  } as never)
  const finished = await api.waitForNoticeContaining("Makina auto mode finished")
  expect(String(finished.description)).toBe(
    `Makina auto mode finished: 1 plan attempted; these are still unfinished: ${SECOND_SLUG}.`,
  )
})

test("auto mode tells the conversation why a plan could not start when its model is unavailable", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { command: implement } = await command(api, false)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
    delivery: "steer",
  } as never)
  const refusal = await api.waitForNoticeContaining("could not start")
  expect(String(refusal.description)).toContain(
    `Makina auto mode could not start ${FIRST_SLUG}: Makina factory refused to start: `,
  )
  expect(String(refusal.description)).toContain(
    "is unavailable; select an available main-chat model or",
  )
  const finished = await api.waitForNoticeContaining("Makina auto mode finished")
  expect(String(finished.description)).toBe(
    `Makina auto mode finished: 1 plan attempted; these are still unfinished: ${FIRST_SLUG}.`,
  )
  expect(api.children).toEqual([])
  expect(api.reports).toEqual([])
})

test("a bare implement with no plan left to run refuses and starts nothing", async () => {
  await repository()
  await writeFile(
    join(root, `docs/plans/${FIRST_SLUG}/STATUS.md`),
    "---\nstatus: completed\n---\n# Status\n\nCompleted.\n",
  )
  await commitAll(root, "chore: complete the plan")
  const api = new CommandSessions(() => root)
  const { command: implement } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
    delivery: "steer",
  } as never)
  expect(api.lastNotice()).toBe(
    "No unfinished plan is waiting to be implemented; nothing was started.",
  )
  expect(api.children).toEqual([])
  expect(api.reports).toEqual([])
})

test("auto mode resumes a stopped run before it starts a plan with no run", async () => {
  await repository()
  await secondPlan(
    `---\nid: result\ntitle: Create result module\nworkstream: "0002"\nkind: task\ndepends_on: []\ngated: false\ntouches: [src/result.ts]\nstatus: todo\nmerged_as: ""\n---\n# Create result module\n`,
  )
  await stoppedRun(SECOND_SLUG)
  expect(await autoImplementTargets(root)).toEqual([
    { slug: SECOND_SLUG, resumed: true },
    { slug: FIRST_SLUG, resumed: false },
  ])
})

test("auto mode leaves a plan the dashboard would not offer alone", async () => {
  await repository()
  // A live run's lock keeps its plan out of the mode's targets.
  const release = await acquireLock(root, FIRST_SLUG)
  try {
    expect(await autoImplementTargets(root)).toEqual([])
  } finally {
    await release()
  }
})

/** The notice an auto mode that a plugin reload interrupted tells its conversation. */
const INTERRUPTED_AUTO_MODE = "Makina auto mode was interrupted by a host plugin reload"

/**
 * Starts auto mode, then unloads its plugin instance while the first plan's developer works, as
 * a plugin reload does; `beforeUnload` runs just before the unload. Resolves once the interrupted
 * auto mode told its conversation.
 */
async function reloadDuringAutoMode(
  api: CommandSessions,
  beforeUnload?: () => Promise<void>,
): Promise<string> {
  const { command: implement, dispose } = await command(api)
  api.onDevelop = async () => {
    api.onDevelop = undefined
    await beforeUnload?.()
    // The unload drains this very run, so it must not be awaited here.
    setTimeout(() => dispose(), 0)
  }
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
    delivery: "steer",
  } as never)
  const interruption = await api.waitForNoticeContaining(INTERRUPTED_AUTO_MODE)
  return String(interruption.description)
}

test("a plugin reload during auto mode resumes the interrupted run and carries auto mode on", async () => {
  await repository()
  // The second plan cannot be loaded, so its start is refused after the first plan lands.
  await secondPlan("# no frontmatter\n")
  const api = new CommandSessions(() => root)
  expect(await reloadDuringAutoMode(api)).toBe(
    `${INTERRUPTED_AUTO_MODE} after 1 plan attempted; the next load resumes ${FIRST_SLUG}, and auto mode then carries on with the remaining plans.`,
  )
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toMatchObject({ auto: new Set() })
  expect(noticeTexts(api).some((text) => text.includes("auto mode finished"))).toBe(false)
  await command(api)
  const finished = await api.waitForNoticeContaining("Makina auto mode finished")
  expect(String(finished.description)).toBe(
    `Makina auto mode finished: 2 plans attempted; these are still unfinished: ${SECOND_SLUG}.`,
  )
  expect(noticeTexts(api)).toContain(`Makina auto mode: implementing ${SECOND_SLUG}.`)
  expect(api.reports.some((text) => text.includes("completed: plan 0001-result"))).toBe(true)
})

test("auto mode remembers a refused plan across a reload until a new invocation", async () => {
  await repository()
  await secondPlan("# no frontmatter\n")
  await stoppedRun(SECOND_SLUG)
  const api = new CommandSessions(() => root)
  await reloadDuringAutoMode(api)
  await command(api)
  const finished = await api.waitForNoticeContaining("Makina auto mode finished")
  const attempt = `Makina auto mode: resuming ${SECOND_SLUG}.`
  expect(noticeTexts(api).filter((text) => text === attempt)).toHaveLength(1)
  expect(String(finished.description)).toContain("2 plans attempted")
  const next = new CommandSessions(() => root)
  const { command: implement } = await command(next)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
    delivery: "steer",
  } as never)
  await next.waitForNoticeContaining("Makina auto mode finished")
  expect(noticeTexts(next)).toContain(attempt)
})

test("a reload that left no resume marker tells the person to run auto mode again and starts no other plan", async () => {
  await repository()
  await secondPlan("# no frontmatter\n")
  const api = new CommandSessions(() => root)
  // A directory at the marker path makes the unload's marker write fail and the marker unreadable.
  const interruption = await reloadDuringAutoMode(api, async () => {
    await mkdir(join(slugDir(root, RESULT_SLUG), "auto-resume.json", "keep"), { recursive: true })
  })
  expect(interruption).toBe(
    `${INTERRUPTED_AUTO_MODE} after 1 plan attempted; run /${IMPLEMENT_COMMAND_NAME} again to carry on with the remaining plans.`,
  )
  expect(noticeTexts(api)).not.toContain(`Makina auto mode: implementing ${SECOND_SLUG}.`)
})

test("an auto-resume refused for an unavailable model keeps auto mode on its retained marker", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await reloadDuringAutoMode(api)
  await command(api, false)
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toMatchObject({ attempts: 2, auto: new Set() })
})

test("an automatic repair that a reload interrupts keeps auto mode on its marker only for a run auto mode started", async () => {
  const log = (): undefined => undefined
  const plan = { slug: RESULT_SLUG } as RunDependencies["plan"]
  await repository(FAILING_PROOF_SETTINGS)
  const unloaded = new AbortController()
  unloaded.abort()
  const interrupted = (auto?: ReadonlySet<string>) =>
    repairEnd({ log, root, plan } as unknown as RunDependencies, undefined, {
      lifetime: { signal: unloaded.signal } as PluginLifetime,
      priorAttempts: 0,
      stopCause: () => "unused",
      auto,
    })
  expect(await interrupted(new Set([SECOND_SLUG]))).toEqual({ kind: "unloaded" })
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toMatchObject({
    reason: SELF_REPAIR_REASON,
    auto: new Set([SECOND_SLUG]),
  })
  expect(await interrupted()).toEqual({ kind: "unloaded" })
  expect(readAutoResumeMarker(root, RESULT_SLUG)).not.toHaveProperty("auto")
})
