/** A repair whose target plan is in review is refused at admission, before any role is spawned. */
import { afterEach, expect, test } from "bun:test"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { attemptRecordDirectory } from "@makina/core/attemptRecord.ts"
import { saveCheckpoint, slugDir } from "@makina/core/checkpoint.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { closeRepairFixtures, fixture, lastNotice } from "./repairCommandFixture.ts"

afterEach(closeRepairFixtures)

const SLUG = "0004-target"
const URL = "https://github.com/owner/name/pull/7"
/** Hex digits of a full SHA-1 object id. */
const SHA1_HEX_LENGTH = 40

test("a repair naming a plan in review is refused with its request's URL, spawns nothing and keeps the run", async () => {
  const h = await fixture({ nested: true })
  await saveCheckpoint(h.root, {
    slug: SLUG,
    planDir: `docs/plans/${SLUG}`,
    baseBranch: "main",
    base: await revParse(h.root, "HEAD"),
    phase: "review",
    planBranch: `plan/${SLUG}`,
    integrationWorktree: join(h.root, "wt"),
    startedAt: 0,
    updatedAt: 0,
    tasks: {},
    delivery: {
      forge: "github",
      number: 7,
      url: URL,
      branch: `plan/${SLUG}`,
      head: "a".repeat(SHA1_HEX_LENGTH),
      rounds: 0,
    },
  })
  const state = join(slugDir(h.root, SLUG), "state.json")
  const before = await readFile(state, "utf8")
  await h.invoke(`repair ${SLUG}`)
  const refusal = `${SLUG} is in review: awaiting the merge of ${URL}, and a repair needs a failed or stopped run`
  expect(lastNotice(h)).toContain(refusal)
  expect(h.create).not.toHaveBeenCalled()
  const directory = attemptRecordDirectory(h.root, "repairs")
  const [record] = await readdir(directory)
  const saved = JSON.parse(await readFile(join(directory, record ?? ""), "utf8"))
  expect(saved).toMatchObject({ phase: "refused" })
  expect(saved.detail).toContain(refusal)
  expect(await readFile(state, "utf8")).toBe(before)
})
