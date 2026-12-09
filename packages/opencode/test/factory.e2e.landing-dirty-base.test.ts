import { expect, test } from "bun:test"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { gitOk } from "@makina/core/git.ts"
import { branchExists, revParse } from "@makina/core/gitRepository.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/** The person's work in the base checkout: a tracked file edited, another edited and staged, and a new file. */
const UNSTAGED = "README.md"
const STAGED = "checks/verify-mathops.ts"
const UNTRACKED = "notes.txt"

/** Leave the person's three kinds of uncommitted change in `root`; what each file holds is returned. */
async function personsWork(root: string): Promise<Record<string, string>> {
  const work = {
    [UNSTAGED]: "# mathmod, edited by hand\n",
    [STAGED]: "// a staged edit of the person's\n",
    [UNTRACKED]: "a note the person keeps\n",
  }
  await Promise.all(Object.entries(work).map(([path, text]) => writeFile(join(root, path), text)))
  await gitOk(root, ["add", "--", STAGED])
  return work
}

/**
 * The person's own status lines. The run's state files are left out: their ignore rule is committed
 * by the settings migration, which a base checkout holding the person's changes defers.
 */
async function personsStatus(root: string): Promise<string[]> {
  const status = await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])
  return status.split("\n").filter((line) => line !== "" && !line.startsWith("?? .makina/"))
}

test.each(["merge", "squash"] as const)(
  "a base checkout with an unstaged, a staged and an untracked change is admitted and landed on with the %s strategy, and keeps all three as they were",
  async (strategy) => {
    const h = await harness(`dirty-base-${strategy}`, "true", { develop: DEVELOP, review: ACCEPT })
    h.config.landStrategy = strategy
    const work = await personsWork(h.root)
    const status = await personsStatus(h.root)
    const base = await revParse(h.root, "HEAD")
    expect(await h.run()).toStartWith(`completed: plan ${PLAN_SLUG}`)
    expect(await loadCheckpoint(h.root, PLAN_SLUG)).toMatchObject({ phase: "landed" })
    expect(await revParse(h.root, "HEAD")).not.toBe(base)
    expect(await gitOk(h.root, ["show", "HEAD:src/mathmod.ts"])).not.toBe("")
    expect(await personsStatus(h.root)).toEqual(status)
    expect(await gitOk(h.root, ["diff", "--cached", "--name-only"])).toBe(`${STAGED}\n`)
    await Promise.all(
      Object.entries(work).map(async ([path, text]) =>
        expect(await readFile(join(h.root, path), "utf8")).toBe(text),
      ),
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a landing whose plan changes a file holding an uncommitted change is refused naming it, moves and stages nothing, keeps the plan branch, and lands once the change is gone",
  async () => {
    const h = await harness("dirty-base-held", "true", { develop: DEVELOP, review: ACCEPT })
    const held = "src/mathmod.ts"
    await personsWork(h.root)
    await mkdir(join(h.root, "src"), { recursive: true })
    await writeFile(join(h.root, held), "the person's own file\n")
    const base = await revParse(h.root, "HEAD")
    const outcome = await h.run().catch((error: unknown) => errorMessage(error))
    expect(outcome).toContain(
      `refused: the base checkout ${h.root} has uncommitted changes in 1 file that the move to `,
    )
    expect(outcome).toContain(`(${held})`)
    expect(outcome).toContain("preserving user work and the unlanded plan branch")
    const checkpoint = await loadCheckpoint(h.root, PLAN_SLUG)
    expect(checkpoint?.phase).toBe("failed")
    expect(await revParse(h.root, "HEAD")).toBe(base)
    expect(await gitOk(h.root, ["diff", "--cached", "--name-only"])).toBe(`${STAGED}\n`)
    expect(await readFile(join(h.root, held), "utf8")).toBe("the person's own file\n")
    expect(await branchExists(h.root, checkpoint?.planBranch ?? "")).toBe(true)
    await rm(join(h.root, held))
    expect(await h.run()).toStartWith(`completed: plan ${PLAN_SLUG}`)
    expect(await gitOk(h.root, ["show", `HEAD:${held}`])).not.toBe("")
    expect(await gitOk(h.root, ["diff", "--cached", "--name-only"])).toBe(`${STAGED}\n`)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
