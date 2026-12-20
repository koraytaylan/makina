import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint } from "../src/checkpoint.ts"
import { acquireLock } from "../src/checkpointLock.ts"
import { IMPLEMENT_COMMAND_NAME } from "../src/commandText.ts"
import { writeFactoryConfigText } from "../src/config.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { planDirPath } from "../src/planPaths.ts"
import { linkedRequestLook } from "../src/watchLinked.ts"
import { watchStep } from "../src/watchPass.ts"
import { mergeOnForge } from "./deliveryFixtures.ts"
import {
  deliverySettingsLines,
  REPOSITORY,
  reviewFixture,
  savedRun,
  TOKEN,
  TOKEN_VARIABLE,
} from "./deliverySettleFixtures.ts"
import { withEnv } from "./env.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import { packetBody, packetFrontmatter, writePlanDirectory } from "./planFixture.ts"
import { POLL_INTERVAL_MS, watchSessionFixture } from "./watchSessionFixture.ts"

const scratch = scratchDirectories("makina-watch-linked-")
const GITHUB = { repository: REPOSITORY, token: TOKEN }

afterEach(() => {
  setSystemTime()
})

async function linkedWatch(github: FakeGithub, options: { onPost?: () => void } = {}) {
  const fixture = await reviewFixture(github, options)
  const { root: owner, slug, parent, deps } = fixture
  const root = join(parent, "watch")
  await gitOk(owner, ["worktree", "add", "-q", "-b", "watch", root])
  const prepare = async (checkout: string, branch: string) => {
    await writeFactoryConfigText(
      checkout,
      [`base_branch = "${branch}"`, ...deliverySettingsLines(github)].join("\n"),
    )
    await writePlanDirectory(planDirPath(checkout, slug), [
      { name: "0101-a.md", frontmatter: packetFrontmatter(), body: packetBody() },
    ])
  }
  await Promise.all([prepare(owner, "main"), prepare(root, "watch")])
  const session = watchSessionFixture(root)
  const ports = { ...session.ports, lookLinked: linkedRequestLook(deps, session) }
  const start = spyOn(session.ports, "start").mockResolvedValue({
    result: { content: "started", started: true },
    settled: Promise.resolve("unfinished"),
  })
  const watch = {
    ...session,
    ports,
    mode: { ...session, start, stop: session.control.signal },
  }
  return { fixture, watch, start }
}

test("a watch checks only the linked request state, lands a merge in its checkout and leaves the same local slug eligible", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const { fixture, watch, start } = await linkedWatch(github)
    const { root, slug, number, url } = fixture
    const local = await revParse(watch.root, "HEAD")
    const before = await savedRun(fixture)
    const calls = github.requests.length
    github.submitReview(number, {
      author: { login: "ana", permission: "write" },
      state: "CHANGES_REQUESTED",
      body: "Rename it",
    })
    await withEnv({ [TOKEN_VARIABLE]: TOKEN }, async () => {
      expect(await watchStep(watch)).toMatchObject({
        kind: "wait",
        reason: expect.stringContaining(url),
      })
      expect(github.requests).toHaveLength(calls + 1)
      expect(await savedRun(fixture)).toEqual(before)
      const merged = await mergeOnForge(fixture, "merge")
      github.merge(number, merged)
      expect(await watchStep(watch)).toEqual({ kind: "next" })
      expect(await revParse(root, "HEAD")).toBe(merged)
      expect((await savedRun(fixture))?.phase).toBe("landed")
      expect(await revParse(watch.root, "HEAD")).toBe(local)
      expect(await loadCheckpoint(watch.root, slug)).toBeUndefined()
      expect(watch.attempted.size).toBe(0)
      expect(start).not.toHaveBeenCalled()
      await watchStep(watch)
      expect(start.mock.calls.map(([target]) => target)).toEqual([slug])
    })
  })
})

test("a linked review waits for its own run lock and the forge retry deadline before recording a close", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const { fixture, watch, start } = await linkedWatch(github)
    const before = await savedRun(fixture)
    const look = spyOn(watch.ports, "lookLinked")
    const release = await acquireLock(fixture.root, fixture.slug)
    try {
      expect(await watchStep(watch)).toMatchObject({
        kind: "wait",
        reason: expect.stringContaining("is running"),
      })
      expect(look).not.toHaveBeenCalled()
    } finally {
      await release()
    }
    const retryAt = Date.now() + 2 * POLL_INTERVAL_MS
    look.mockResolvedValueOnce({ report: "rate limited", lookFailed: "rate limited", retryAt })
    const wait = { kind: "wait", reason: expect.stringContaining("rate limited"), retryAt }
    expect(await watchStep(watch)).toMatchObject(wait)
    github.close(fixture.number)
    setSystemTime(retryAt - 1)
    expect(await watchStep(watch)).toMatchObject(wait)
    expect(look).toHaveBeenCalledTimes(1)
    expect(await savedRun(fixture)).toEqual(before)
    setSystemTime(retryAt)
    await withEnv({ [TOKEN_VARIABLE]: TOKEN }, async () => {
      expect(await watchStep(watch)).toEqual({ kind: "next" })
    })
    expect(look).toHaveBeenCalledTimes(2)
    expect(await savedRun(fixture)).toMatchObject({ phase: "stopped", delivery: { closed: true } })
    expect(start).not.toHaveBeenCalled()
    expect(watch.attempted.size).toBe(0)
  })
})

test.each([
  ["owner", 'base_branch = "wrong"', "restore base_branch"],
  ["owner", 'base_branch = "main"', "sets no [delivery]"],
  ["watch", 'base_branch = "watch"', "delivery destination changed"],
] as const)(
  "a linked look refuses %s settings with %s and names the owner's command",
  async (site, base, message) => {
    await withFakeGithub(GITHUB, async (github) => {
      const { watch, fixture, start } = await linkedWatch(github)
      const { root, slug } = fixture
      const before = await savedRun(fixture)
      const calls = github.requests.length
      if (site === "watch") {
        await writeFactoryConfigText(
          watch.root,
          [base, ...deliverySettingsLines(github)].join("\n").replace(REPOSITORY, "other/repo"),
        )
      } else {
        await writeFactoryConfigText(root, base)
      }
      const step = await watchStep(watch)
      if (step.kind !== "wait") {
        throw new Error(`expected a wait, received ${step.kind}`)
      }
      expect(step.reason).toContain(message)
      expect(step.reason).toContain(`/${IMPLEMENT_COMMAND_NAME} ${slug} in ${root}`)
      expect(github.requests).toHaveLength(calls)
      expect(await savedRun(fixture)).toEqual(before)
      expect(start).not.toHaveBeenCalled()
      expect(watch.attempted.size).toBe(0)
    })
  },
)

test("a replacement checkout outside the watched repository cannot settle a linked request", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const { watch, fixture } = await linkedWatch(github)
    const unrelated = await scratch()
    await initTestRepository(unrelated)
    const before = await savedRun(fixture)
    const calls = github.requests.length
    await expect(
      watch.ports.lookLinked(
        unrelated,
        fixture.checkpoint,
        watch.control.signal,
        fixture.deps.config,
      ),
    ).rejects.toThrow("no longer a checkout of this repository")
    expect(github.requests).toHaveLength(calls)
    expect(await savedRun(fixture)).toEqual(before)
  })
})

test("a linked settlement cannot close a checkpoint whose checkout ownership changed during the look", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const { watch, fixture } = await linkedWatch(github)
    github.close(fixture.number)
    const changed = { ...fixture.checkpoint, integrationWorktree: watch.root }
    await saveCheckpoint(fixture.root, changed)
    const result = await withEnv({ [TOKEN_VARIABLE]: TOKEN }, () =>
      watch.ports.lookLinked(
        fixture.root,
        fixture.checkpoint,
        watch.control.signal,
        fixture.deps.config,
      ),
    )
    expect(result.report).toContain("checkout ownership changed")
    expect(await savedRun(fixture)).toEqual(changed)
    expect(await loadCheckpoint(watch.root, fixture.slug)).toBeUndefined()
  })
})

test("a watch stop during a linked look leaves the merge and both checkouts untouched", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const stop = new AbortController()
    const { watch, fixture, start } = await linkedWatch(github, { onPost: () => stop.abort() })
    const before = await savedRun(fixture)
    const local = await revParse(watch.root, "HEAD")
    github.merge(fixture.number, await mergeOnForge(fixture, "merge"))
    await withEnv({ [TOKEN_VARIABLE]: TOKEN }, () =>
      watchStep({ ...watch, control: { ...watch.control, signal: stop.signal } }),
    )
    expect(stop.signal.aborted).toBe(true)
    expect(await savedRun(fixture)).toEqual(before)
    expect(await revParse(fixture.root, "HEAD")).toBe(fixture.approval)
    expect(await revParse(watch.root, "HEAD")).toBe(local)
    expect(start).not.toHaveBeenCalled()
    expect(watch.attempted.size).toBe(0)
  })
})
