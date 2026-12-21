/**
 * What the Now view says while a new host is about to resume a saved run by itself: from before the
 * pass's first wait the run reads as resuming, with a stop that really stops it, and a resume makina
 * gives up on stays with its cause. None of it reads as waiting for a person.
 */
import { expect, test } from "bun:test"
import { join } from "node:path"
import { readAutoResumeMarker, UNLOAD_REASON, writeAutoResumeMarker } from "../src/backgroundRun.ts"
import { loadCheckpoint, planBranchName, saveCheckpoint } from "../src/checkpoint.ts"
import { acquireAdmissionLock, acquireLock } from "../src/checkpointLock.ts"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import { interruptedCause } from "../src/factoryStop.ts"
import { gitOk } from "../src/git.ts"
import { noop } from "../src/noop.ts"
import { loadNowView } from "../src/nowViewLoad.ts"
import type { NowBlock } from "../src/nowViewTypes.ts"
import { requestNamedStop } from "../src/operationStop.ts"
import { planDirPath } from "../src/planPaths.ts"
import { autoResumeInterruptedRuns, DEFAULT_LOCK_WAIT } from "../src/pluginAutoResume.ts"
import type { AutoResumeScope } from "../src/pluginContract.ts"
import { PluginLifetime } from "../src/pluginLifetime.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { packetBody, packetFrontmatter, writePlanDirectory } from "./planFixture.ts"
import { pollUntil } from "./timing.ts"

const scratch = scratchDirectories("now-view-resume-")
const LOCK_POLLS = { attempts: 500, intervalMs: 10 }
const SLUG = "0001-widget"
const SESSION = "ses_main"
/** More host reloads than a resume is tried after. */
const SPENT_ATTEMPTS = 99

/** A published plan whose stopped run a host unload left with its resume marker. */
async function interrupted(attempts = 0): Promise<string> {
  const root = await scratch()
  await initTestRepository(root)
  await writePlanDirectory(join(root, "docs/plans", SLUG), [
    { name: "0101-a.md", frontmatter: packetFrontmatter(), body: packetBody() },
  ])
  await gitOk(root, ["add", "docs"])
  await gitOk(root, ["commit", "-qm", "docs: publish the plan"])
  await saveCheckpoint(root, {
    slug: SLUG,
    planDir: planDirPath(root, SLUG),
    baseBranch: "main",
    base: (await gitOk(root, ["rev-parse", "HEAD"])).trim(),
    phase: "stopped",
    planBranch: planBranchName(SLUG),
    integrationWorktree: join(root, "..", "integration"),
    startedAt: Date.now(),
    updatedAt: Date.now(),
    tasks: {},
    stopReason: interruptedCause(UNLOAD_REASON),
    [INVOKING_SESSION_ID_KEY]: SESSION,
  })
  writeAutoResumeMarker(root, SLUG, { at: Date.now(), attempts, reason: UNLOAD_REASON })
  return root
}

/** The scope of a resume pass hosted at `root`, whose reports are collected. */
function scope(
  root: string,
  reports: string[],
  gates: Partial<Pick<AutoResumeScope, "beforeAdoption" | "beforeResume">>,
): AutoResumeScope {
  const api = {
    get: () => Promise.resolve({ directory: root }),
    prompt: (input: { text: string }) => {
      reports.push(input.text)
      return Promise.resolve({})
    },
    synthetic: () => Promise.resolve(),
  }
  return {
    api,
    directory: root,
    log: noop,
    lifetime: new PluginLifetime(),
    lockWait: DEFAULT_LOCK_WAIT,
    keepRunLocationLoaded: noop,
    ...gates,
  } as unknown as AutoResumeScope
}

/**
 * The one block of the view of `root`.
 * @throws {Error} When the view holds more than one, which no test here expects.
 */
async function block(root: string): Promise<NowBlock | undefined> {
  const view = await loadNowView(root, { work: undefined })
  if (view.blocks.length > 1) {
    throw new Error(`the view holds ${view.blocks.length} blocks`)
  }
  return view.blocks[0]
}

test("a run a host is about to resume reads as resuming, and hands over to its admission", async () => {
  const root = await interrupted()
  const seen: (NowBlock | undefined)[] = []
  await autoResumeInterruptedRuns(
    scope(root, [], {
      beforeAdoption: async () => {
        seen.push(await block(root))
        const releaseAdmission = await acquireAdmissionLock(root, SLUG)
        const releaseRun = await acquireLock(root, SLUG)
        try {
          seen.push(await block(root))
        } finally {
          await releaseRun()
          await releaseAdmission()
        }
        return false
      },
    }),
  )
  const [waiting, admitted] = seen
  expect(waiting).toMatchObject({ headline: "Resuming", state: "working" })
  expect(waiting?.actions.map((action) => action.kind)).toEqual(["stop"])
  expect(admitted?.headline).toBe("Starting")
  // The gate held it back, which stays on the view with what to do.
  expect(await block(root)).toMatchObject({ headline: "Resume failed", state: "needs you" })
  expect((await block(root))?.sentence).toContain("not confirmed stopped")
})

test("a stop of a resume ends its wait, clears its marker and starts nothing", async () => {
  const root = await interrupted()
  const reports: string[] = []
  await autoResumeInterruptedRuns(
    scope(root, reports, {
      beforeResume: async (signal) => {
        const [stop] = (await block(root))?.actions ?? []
        if (stop?.kind !== "stop") {
          throw new Error("the resume offers no stop")
        }
        await requestNamedStop(root, stop.target ?? "", "dashboard")
        if (!signal.aborted) {
          await new Promise((resolve) => {
            signal.addEventListener("abort", resolve, { once: true })
          })
        }
      },
    }),
  )
  expect(readAutoResumeMarker(root, SLUG)).toBeUndefined()
  expect((await loadCheckpoint(root, SLUG))?.phase).toBe("stopped")
  expect(reports.join("\n")).toContain("skipped because you stopped it")
  expect((await block(root))?.headline).not.toContain("Resum")
})

test("a resume makina gives up on stays with its cause", async () => {
  const root = await interrupted(SPENT_ATTEMPTS)
  const reports: string[] = []
  await autoResumeInterruptedRuns(scope(root, reports, {}))
  const shown = await block(root)
  expect(shown).toMatchObject({ headline: "Resume failed", state: "needs you" })
  expect(shown?.sentence).toContain("host reload attempts")
})

test("a resume that waits for the run lock says so on the view", async () => {
  const root = await interrupted()
  const release = await acquireLock(root, SLUG)
  const said: string[] = []
  const resumed = autoResumeInterruptedRuns({
    ...scope(root, [], {}),
    lockWait: { retries: 200, baseDelayMs: 20, maxDelayMs: 20 },
  })
  await pollUntil(async () => {
    const shown = await block(root)
    said.push(shown?.sentence ?? "")
    return said.at(-1)?.includes("run lock") === true
  }, LOCK_POLLS)
  await release()
  expect(said.at(-1)).toContain("Waiting for the run lock of an earlier host to release")
  await resumed
})
