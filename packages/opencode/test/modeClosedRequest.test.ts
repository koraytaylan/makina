/**
 * A plan whose delivered request was closed without a merge is never resumed by a mode: a resume
 * delivers it as a second request, which only a person who names the plan asks for. The modes
 * decide from the delivery record of the saved run on every pass, so a watch started anew and a
 * bare implement leave it too, and each says why once.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { cp, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { integrationWorktreePath, loadCheckpoint, saveCheckpoint } from "@makina/core/checkpoint.ts"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { autoImplementTargets, planStart, plansLeftForPerson } from "@makina/core/modeRuns.ts"
import { noop } from "@makina/core/noop.ts"
import type { RunEnding } from "@makina/core/pluginContract.ts"
import {
  deliverySettingsLines,
  REPOSITORY,
  saveReviewRun,
  TOKEN,
  TOKEN_VARIABLE,
} from "@makina/core/test/deliverySettleFixtures.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { type FakeGithub, withFakeGithub } from "@makina/core/test/fakeGithub.ts"
import { required } from "@makina/core/test/required.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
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
  deliveredRun,
  REQUEST_URL,
  SHORT_POLL_MS,
  startWatch,
  stopWatch,
  unloadWatch,
  WATCH_POLLS,
} from "./watchHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

/** A plan beside the fixture's whose packet cannot be read, so its start is refused at once. */
const BROKEN_SLUG = "0002-broken"
/** Passes a test lets a watch make. */
const PASSES = 3
/** Why a mode leaves the fixture plan once the record of its request at `url` says the close was seen. */
function leftForPerson(url: string): string {
  return `${RESULT_SLUG} is left for you: its pull request ${url} was closed without being merged when makina last looked, and /makina-implement ${RESULT_SLUG} looks again and, if it is still closed, delivers the plan as a new pull request`
}
const CLOSED = leftForPerson(REQUEST_URL)
const RESUMED = [{ slug: RESULT_SLUG, resumed: true }]

/** The fixture plan's saved run as the look that found its request closed leaves it. */
function closedRun(): Promise<void> {
  return deliveredRun("stopped", 0, RESULT_SLUG, true)
}

/** Let the watch make {@link PASSES} passes, stop it, and answer what it said. */
async function afterPasses(probe: Awaited<ReturnType<typeof startWatch>>): Promise<string[]> {
  if (!(await pollUntil(() => probe.waits >= PASSES, WATCH_POLLS))) {
    throw new Error(`the watch began ${probe.waits} of the ${PASSES} waits its passes end with`)
  }
  await stopWatch(probe)
  return probe.notices
}

test("the modes never offer a stopped run whose record says its request was closed, and name why", async () => {
  await repository()
  await closedRun()
  expect(await autoImplementTargets(root)).toEqual([])
  expect(await plansLeftForPerson(root)).toEqual([{ slug: RESULT_SLUG, reason: CLOSED }])
  // A plan the settings' filter leaves out is not the mode's to name.
  expect(await plansLeftForPerson(root, { title: "billing" })).toEqual([])
  expect(await plansLeftForPerson(root, undefined, new Set(["0002-other"]))).toEqual([])
})

test("a stopped run that was never delivered, one whose record does not say its request was closed and one that keeps a feedback round are resumed", async () => {
  await repository()
  // A record an older version wrote does not say: a close counts as not yet seen, and the start's
  // own look at the request judges it.
  await deliveredRun("stopped")
  expect(await autoImplementTargets(root)).toEqual(RESUMED)
  // A fault of the first delivery leaves no record: the forge did not answer, the push was refused.
  await deliveredRun("stopped", 0, RESULT_SLUG, false)
  const delivered = required(await loadCheckpoint(root, RESULT_SLUG), "the saved run")
  const delivery = required(delivered.delivery, "its delivery record")
  await saveCheckpoint(root, { ...delivered, delivery: undefined })
  expect(await autoImplementTargets(root)).toEqual(RESUMED)
  // A fault of a repeated delivery and a round that found no answer keep the record of an open request.
  await saveCheckpoint(root, delivered)
  expect(await autoImplementTargets(root)).toEqual(RESUMED)
  // A stopped round is carried on by its resume, which answers the request it has and opens none.
  const round = { kept: delivery.head, gated: true as const }
  await saveCheckpoint(root, { ...delivered, delivery: { ...delivery, closed: undefined, round } })
  expect(await autoImplementTargets(root)).toEqual(RESUMED)
  expect(await plansLeftForPerson(root)).toEqual([])
})

test("a watch started anew never resumes a plan whose request a look found closed, and says why once", async () => {
  await repository()
  await closedRun()
  const probe = await startWatch({ pollMs: () => SHORT_POLL_MS })
  const notices = await afterPasses(probe)
  expect(probe.starts).toEqual([])
  expect(notices.filter((text) => text === `Makina watch: ${CLOSED}.`)).toHaveLength(1)
})

test("a plan the watch's own look found closed stays left for a person after a plugin reload starts the watch again", async () => {
  await repository()
  await deliveredRun("review")
  const first = await startWatch({
    // The look finds the request closed without a merge: it saves the run stopped and starts none.
    start: async () => {
      await closedRun()
      return {
        result: { content: `stopped: ${REQUEST_URL} was closed without being merged` },
        settled: Promise.resolve<RunEnding>("unfinished"),
      }
    },
  })
  expect(await pollUntil(() => first.waits === 1, WATCH_POLLS)).toBe(true)
  expect(first.starts).toEqual([RESULT_SLUG])
  await unloadWatch(first)
  const second = await startWatch({ pollMs: () => SHORT_POLL_MS })
  const notices = await afterPasses(second)
  expect(second.starts).toEqual([])
  expect(notices.filter((text) => text === `Makina watch: ${CLOSED}.`)).toHaveLength(1)
})

test("a watch resumes a stopped delivery whose request was not closed, as any stopped run", async () => {
  await repository()
  await deliveredRun("stopped", 0, RESULT_SLUG, false)
  const probe = await startWatch()
  expect(await pollUntil(() => probe.waits === 1, WATCH_POLLS)).toBe(true)
  expect(probe.starts).toEqual([RESULT_SLUG])
  expect(probe.notices).toContain(`Makina watch: resuming ${RESULT_SLUG}.`)
  await stopWatch(probe)
})

/** Runs a bare implement in a fresh conversation and answers its sessions. */
async function bareImplement(): Promise<CommandSessions> {
  const api = new CommandSessions(() => root)
  const { command: implement } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
    delivery: "steer",
  } as never)
  return api
}

test("a bare implement with only a plan whose request was closed starts nothing and says how to deliver it again", async () => {
  await repository()
  await closedRun()
  const api = await bareImplement()
  expect(api.lastNotice()).toBe(`No plan can be started now, so nothing was started: ${CLOSED}.`)
  expect(api.children).toEqual([])
  expect(api.reports).toEqual([])
})

test("auto mode leaves a plan whose request was closed, says why once and names it as still unfinished", async () => {
  await repository()
  await cp(join(root, `docs/plans/${RESULT_SLUG}`), join(root, `docs/plans/${BROKEN_SLUG}`), {
    recursive: true,
  })
  await writeFile(
    join(root, `docs/plans/${BROKEN_SLUG}/tasks/0101-result.md`),
    "# no frontmatter\n",
  )
  await commitAll(root, `chore: add ${BROKEN_SLUG}`)
  await closedRun()
  const api = await bareImplement()
  const finished = await api.waitForNoticeContaining("Makina auto mode finished")
  expect(String(finished.description)).toBe(
    `Makina auto mode finished: 1 plan attempted; these are still unfinished: ${RESULT_SLUG}, ${BROKEN_SLUG}.`,
  )
  const told = api.notices.filter((notice) => notice.description === `Makina auto mode: ${CLOSED}.`)
  expect(told).toHaveLength(1)
  expect(api.children).toEqual([])
})

const GITHUB = { repository: REPOSITORY, token: TOKEN }
/** A remote nothing can be fetched from or pushed to: a start that reached it would fail. */
const UNREACHED_REMOTE = "/nonexistent/acme/widgets.git"

/**
 * The fixture plan's run stopped after its delivery on `github`, with settings that reach it, and
 * its request closed there since: no look saw the close, so the record still says what the delivery
 * wrote. The request's URL.
 */
async function closedSinceStop(github: FakeGithub): Promise<string> {
  await repository(`${deliverySettingsLines(github).join("\n")}\n`)
  await gitOk(root, ["remote", "add", "origin", UNREACHED_REMOTE])
  const base = await revParse(root, "HEAD")
  const checkpoint = await saveReviewRun(github, {
    root,
    slug: RESULT_SLUG,
    planDir: `docs/plans/${RESULT_SLUG}`,
    base,
    head: base,
    worktree: integrationWorktreePath(root, RESULT_SLUG),
  })
  await saveCheckpoint(root, {
    ...checkpoint,
    phase: "stopped",
    stopReason: "feedback round 1/5 could not be answered",
    delivery: { ...checkpoint.delivery, closed: false },
  })
  github.close(checkpoint.delivery.number)
  return checkpoint.delivery.url
}

/** What the first start after the close left: the saved run, what was asked to change on the forge, and the role sessions. */
async function afterFirstSight(github: FakeGithub, api: CommandSessions) {
  const saved = await loadCheckpoint(root, RESULT_SLUG)
  return {
    run: [saved?.phase, saved?.stopReason, saved?.delivery?.closed],
    written: github.requests.filter((request) => request.method !== "GET"),
    children: api.children,
  }
}

/** The stop every first sight of the close reports, and the state it leaves. */
function firstSight(url: string) {
  const cause = `the pull request ${url} was closed without being merged`
  return {
    report: `stopped safely; reason: ${cause}; the plan is not landed and its delivery record is kept; running it again delivers it as a new pull request`,
    left: { run: ["stopped", cause, true], written: [], children: [] },
    reason: leftForPerson(url),
  }
}

test("a watch that resumes a stopped run whose request was closed since stops it on the close, says so once and leaves it: nothing is pushed or opened", async () => {
  await withFakeGithub(GITHUB, (github) =>
    withEnv({ [TOKEN_VARIABLE]: TOKEN }, async () => {
      const expected = firstSight(await closedSinceStop(github))
      const api = new CommandSessions(() => root)
      // The start the watch is given outside a test: a start that admits no run reads nothing else.
      const start = planStart({ api, log: noop, toolCalling: "command" } as never, {
        sessionId: "parent",
        root,
      })
      const probe = await startWatch({ start, pollMs: () => SHORT_POLL_MS })
      const notices = await afterPasses(probe)
      expect(probe.starts).toEqual([RESULT_SLUG])
      expect(notices.filter((text) => text.includes(expected.report))).toHaveLength(1)
      expect(notices.filter((text) => text === `Makina watch: ${expected.reason}.`)).toHaveLength(1)
      expect(await afterFirstSight(github, api)).toEqual(expected.left)
    }),
  )
})

test("a mode's start of a run whose record said the close was seen only after the mode chose the plan starts no run and asks the forge nothing", async () => {
  await withFakeGithub(GITHUB, (github) =>
    withEnv({ [TOKEN_VARIABLE]: TOKEN }, async () => {
      const url = await closedSinceStop(github)
      // The mode chose the plan from the record as it was; a person's start has marked it since.
      expect(await autoImplementTargets(root)).toEqual(RESUMED)
      const chosen = required(await loadCheckpoint(root, RESULT_SLUG), "the saved run")
      const delivery = { ...required(chosen.delivery, "its delivery record"), closed: true }
      await saveCheckpoint(root, { ...chosen, delivery })
      const api = new CommandSessions(() => root)
      const start = planStart({ api, log: noop, toolCalling: "command" } as never, {
        sessionId: "parent",
        root,
      })
      const asked = github.requests.length
      const { result } = await start(RESULT_SLUG, new AbortController().signal)
      expect([result.started, result.content.includes(leftForPerson(url))]).toEqual([
        undefined,
        true,
      ])
      expect([github.requests.length, api.children]).toEqual([asked, []])
      expect((await loadCheckpoint(root, RESULT_SLUG))?.phase).toBe("stopped")
    }),
  )
})

test("a named start of a stopped run whose request was closed since stops on the close too, and starts no run", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const expected = firstSight(await closedSinceStop(github))
    const api = new CommandSessions(() => root)
    const { tool } = await command(api)
    const report = await withEnv({ [TOKEN_VARIABLE]: TOKEN }, () => executeFactory(tool))
    expect(report).toContain(expected.report)
    expect(await afterFirstSight(github, api)).toEqual(expected.left)
    // The close was told: the plan is now one only a person delivers again.
    expect(await autoImplementTargets(root)).toEqual([])
  })
})
