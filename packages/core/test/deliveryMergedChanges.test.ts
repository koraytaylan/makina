import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { gitOk, shortOid } from "../src/git.ts"
import { mergeOnForge } from "./deliveryFixtures.ts"
import {
  REPOSITORY,
  type ReviewFixture,
  refusedSettlement,
  reviewFixture,
  settled,
  TOKEN,
} from "./deliverySettleFixtures.ts"
import { withFakeGithub } from "./fakeGithub.ts"

const GITHUB = { repository: REPOSITORY, token: TOKEN }

/** Merge the fixture's request on the forge by `method` and tell the fake GitHub; the merge commit. */
async function merged(fixture: ReviewFixture, method: "merge" | "squash"): Promise<string> {
  const commit = await mergeOnForge(fixture, method)
  fixture.github.merge(fixture.number, commit)
  return commit
}

/** The base checkout's porcelain listing, untracked files included. */
function listing(root: string): Promise<string> {
  return gitOk(root, ["status", "--porcelain=v1", "--untracked-files=all"])
}

/** Hold an unstaged and an untracked change, and a staged one when `staged`, in files no merge changes; the listing then. */
async function holdUnrelatedChanges(root: string, staged: boolean): Promise<string> {
  await writeFile(join(root, "file.txt"), "unstaged\n")
  await writeFile(join(root, "untracked.txt"), "untracked\n")
  if (staged) {
    await writeFile(join(root, "staged.txt"), "staged\n")
    await gitOk(root, ["add", "staged.txt"])
  }
  return listing(root)
}

const LANDINGS = [
  { method: "merge", staged: true },
  { method: "squash", staged: false },
] as const

for (const { method, staged } of LANDINGS) {
  test(`a ${method}-merged request lands the plan past unrelated uncommitted changes and leaves them as they were`, async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const fixture = await reviewFixture(github)
      const commit = await merged(fixture, method)
      const held = await holdUnrelatedChanges(fixture.root, staged)
      const outcome = await settled(fixture)
      expect(outcome.report).toStartWith(`completed: plan ${fixture.slug}`)
      expect([outcome.phase, outcome.head]).toEqual(["landed", commit])
      expect(await listing(fixture.root)).toBe(held)
      expect(await readFile(join(fixture.root, "file.txt"), "utf8")).toBe("unstaged\n")
    })
  })
}

test("an uncommitted change in a file the merge changes refuses the landing, names the file and changes nothing", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await merged(fixture, "merge")
    await writeFile(join(fixture.root, "task.txt"), "mine\n")
    const outcome = await refusedSettlement(fixture)
    expect(outcome.report).toStartWith(
      `refused: plan ${fixture.slug} cannot land yet: the base checkout ${fixture.root} has uncommitted changes in 1 file that the move to `,
    )
    expect(outcome.report).toEndWith(
      `(task.txt); commit, stash or move them, then run the command again; nothing changed; plan ${fixture.slug} stays in review`,
    )
    expect([outcome.phase, outcome.unchanged, outcome.worktree]).toEqual(["review", true, true])
  })
})

test("a staged change refuses the landing by the proven move, which would unstage it, and changes nothing", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const commit = await merged(fixture, "squash")
    await writeFile(join(fixture.root, "staged.txt"), "staged\n")
    await gitOk(fixture.root, ["add", "staged.txt"])
    const outcome = await refusedSettlement(fixture)
    expect(outcome.report).toBe(
      `refused: plan ${fixture.slug} cannot land yet: the base checkout ${fixture.root} has staged changes, which the move to ${shortOid(commit)} would unstage; commit or unstage them; nothing changed; plan ${fixture.slug} stays in review`,
    )
    expect([outcome.phase, outcome.unchanged, outcome.worktree]).toEqual(["review", true, true])
  })
})
