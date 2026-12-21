/**
 * What the Now view says while the host holds a plan's run lock, or works on its delivered request,
 * without running its tasks: a person's look at a request, the landing of a merged one, a recovery of
 * a saved run and the automatic repair's own proofs. None of them reads as tasks under way.
 */
import { expect, spyOn, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { saveCheckpoint } from "../src/checkpoint.ts"
import { acquireAdmissionLock, acquireLock, acquireSelfRepairLock } from "../src/checkpointLock.ts"
import { gitOk } from "../src/git.ts"
// biome-ignore lint/performance/noNamespaceImport: the module object is what the spy replaces a function of.
import * as leftCheckouts from "../src/leftCheckouts.ts"
import { loadNowView } from "../src/nowViewLoad.ts"
import type { NowBlock, NowView } from "../src/nowViewTypes.ts"
import { recoverFactoryRun } from "../src/recover.ts"
import { mergeOnForge } from "./deliveryFixtures.ts"
import {
  REPOSITORY,
  type ReviewFixture,
  reviewFixture,
  savedRun,
  startAnswer,
  TOKEN,
} from "./deliverySettleFixtures.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { labelsOf } from "./nowViewFixture.ts"
import { packetBody, packetFrontmatter, writePlanDirectory } from "./planFixture.ts"

const GITHUB = { repository: REPOSITORY, token: TOKEN }
const SERVICE_UNAVAILABLE = 503

/** The delivered run's fixture with its plan's records in the checkout, so the view has its plan. */
async function delivered(github: Parameters<typeof reviewFixture>[0]): Promise<ReviewFixture> {
  const fixture = await reviewFixture(github)
  await writePlanDirectory(join(fixture.root, "docs/plans", fixture.slug), [
    { name: "0101-a.md", frontmatter: packetFrontmatter(), body: packetBody() },
  ])
  return fixture
}

/** The view of `root`, without asking a tracker. */
function view(root: string): Promise<NowView> {
  return loadNowView(root, { work: undefined })
}

/** The kinds of the actions any block or quiet row of `shown` offers for the plan `slug`. */
function offered(shown: NowView, slug: string): string[] {
  const rows = [...shown.blocks.flatMap((block) => block.sections), ...shown.quiet].flatMap(
    (section) => {
      if (section.kind === "rows") {
        return section.rows.filter((row) => row.plan === slug).flatMap((row) => row.actions)
      }
      return section.cards.flatMap((card) => card.actions)
    },
  )
  return [...rows, ...shown.blocks.flatMap((block) => block.actions)].map((action) => action.kind)
}

/** Read the view while the host asks the forge for the request, and keep the first reading. */
function readDuringLook(root: string): { readonly seen: NowView[]; readonly restore: () => void } {
  const seen: NowView[] = []
  const original = globalThis.fetch
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    if (seen.length === 0 && String(input).includes("/pulls/")) {
      seen.push(await view(root))
    }
    return original(input, init)
  }) as typeof fetch)
  return { seen, restore: () => spy.mockRestore() }
}

test("a person's look at a delivered request says so and offers no second look", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await delivered(github)
    expect(offered(await view(fixture.root), fixture.slug)).toContain("check")
    const look = readDuringLook(fixture.root)
    try {
      await startAnswer(fixture)
    } finally {
      look.restore()
    }
    const [during] = look.seen
    expect(during?.blocks.map((block) => block.headline)).toEqual(["Checking request"])
    expect(offered(during as NowView, fixture.slug)).toEqual([])
    expect((await view(fixture.root)).blocks).toEqual([])
  })
})

/** The refused service is retried with waits, which outlast the default limit of a focused run. */
const REFUSED_LOOK_TIMEOUT_MS = 30_000

test(
  "a look that cannot read the request stays on the view with its cause",
  async () => {
    let failing = false
    const refusal = () => {
      if (failing) {
        return new Response("unavailable", { status: SERVICE_UNAVAILABLE })
      }
    }
    await withFakeGithub({ ...GITHUB, refusal }, async (github) => {
      const fixture = await delivered(github)
      failing = true
      await startAnswer(fixture)
      const [block] = (await view(fixture.root)).blocks
      expect(block).toMatchObject({ headline: "Request check failed", state: "needs you" })
      expect(block?.sentence).toContain("could not look at")
    })
  },
  REFUSED_LOOK_TIMEOUT_MS,
)

test("the landing of a merged request reads as landing, never as answering its review", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await delivered(github)
    const commit = await mergeOnForge(fixture, "merge")
    github.merge(fixture.number, commit)
    const seen: NowBlock[] = []
    const post = fixture.deps.api.synthetic?.bind(fixture.deps.api)
    fixture.deps.api.synthetic = async (input) => {
      const [block] = (await view(fixture.root)).blocks
      if (block !== undefined) {
        seen.push(block)
      }
      return (await post?.(input)) as never
    }
    await startAnswer(fixture)
    expect((await savedRun(fixture))?.phase).toBe("landed")
    expect([...new Set(seen.map((block) => block.headline))]).toEqual([
      "Landing the merged request",
    ])
    expect(seen.flatMap((block) => block.actions)).toEqual([])
  })
})

test("the automatic repair's own proofs under the run lock read as the repair", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await delivered(github)
    await saveCheckpoint(fixture.root, {
      ...fixture.checkpoint,
      delivery: undefined,
      phase: "failed",
      failureReason: "the unit gate failed",
    })
    const releaseRepair = await acquireSelfRepairLock(fixture.root, fixture.slug)
    const releaseRun = await acquireLock(fixture.root, fixture.slug)
    try {
      const [block] = (await view(fixture.root)).blocks
      expect(block).toMatchObject({ state: "repairing", headline: "Repairing by itself" })
      expect(labelsOf(block as NowBlock, "up-next")).toEqual([])
    } finally {
      await releaseRun()
      await releaseRepair()
    }
  })
})

test("the admission of a delivered plan's feedback reads as checking the request", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await delivered(github)
    const releaseAdmission = await acquireAdmissionLock(fixture.root, fixture.slug)
    const releaseRun = await acquireLock(fixture.root, fixture.slug)
    try {
      const [block] = (await view(fixture.root)).blocks
      expect(block?.headline).toBe("Checking request")
    } finally {
      await releaseRun()
      await releaseAdmission()
    }
  })
})

test("a recovery of a saved run says so and offers no stop", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await delivered(github)
    await saveCheckpoint(fixture.root, {
      ...fixture.checkpoint,
      delivery: undefined,
      phase: "stopped",
    })
    // A recovery refuses a plan that is not published, or on another base, before it reads the run.
    await mkdir(join(fixture.root, ".makina"), { recursive: true })
    await writeFile(join(fixture.root, ".makina", "factory.toml"), 'base_branch = "main"\n')
    await gitOk(fixture.root, ["add", "docs/plans"])
    await gitOk(fixture.root, ["commit", "-qm", "docs: publish the plan"])
    const seen: NowView[] = []
    const original = leftCheckouts.settleLeftCheckouts
    const spy = spyOn(leftCheckouts, "settleLeftCheckouts").mockImplementation(async (...args) => {
      seen.push(await view(fixture.root))
      return original(...args)
    })
    try {
      // What the recovery then finds is not this test's concern: the view is read inside it.
      await recoverFactoryRun(fixture.root, fixture.slug).catch(() => "refused")
    } finally {
      spy.mockRestore()
    }
    const [block] = seen[0]?.blocks ?? []
    expect(block?.headline).toBe("Recovering the saved run")
    expect(block?.actions).toEqual([])
    expect((await view(fixture.root)).blocks.map((shown) => shown.headline)).not.toContain(
      "Recovering the saved run",
    )
  })
})
