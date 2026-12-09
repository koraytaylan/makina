/** A repair's own commits in the working tree it repairs: host configuration among them is rejected before any review. */
import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { gitOk, shortOid } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { hostConfigurationRule } from "@makina/core/hostConfigurationChanges.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { seededRepairRepository } from "./repairHarness.ts"
import { repairDriverOver, repairSessionHarness } from "./repairSessionHarness.ts"

const scratch = scratchDirectories("makina-repair-host-configuration-")

/** Settings whose repair gets three architect passes. */
const THREE_PASSES = { ...parseFactoryConfig(""), integrationReviewIterations: 3 }

/** Commit `files` (path and text) in `root`, as an architect that is allowed to commit would. */
async function commitFiles(root: string, files: ReadonlyArray<readonly [string, string]>) {
  await Promise.all(
    files.map(async ([path, text]) => {
      await mkdir(dirname(join(root, path)), { recursive: true })
      await writeFile(join(root, path), text)
    }),
  )
  await gitOk(root, ["add", "-A", "-f"])
  await gitOk(root, ["commit", "-q", "-m", "test: the architect's commit"])
}

/** A repair over a seeded repository whose architect passes run `passes` in turn, recording the roles asked. */
async function repairWhoseArchitect(
  passes: ReadonlyArray<(root: string) => Promise<void>>,
): Promise<{
  root: string
  roles: string[]
  started: string
  repair: ReturnType<typeof repairDriverOver>
}> {
  const { root } = await seededRepairRepository(scratch)
  const started = await revParse(root, "HEAD")
  const sessions = repairSessionHarness(root)
  const roles: string[] = []
  let pass = 0
  sessions.setWorker(async (role) => {
    roles.push(role)
    if (role === "architect") {
      await passes[pass]?.(root)
      pass += 1
    }
    return completeReport("Repair complete")
  })
  return { root, roles, started, repair: repairDriverOver(root, sessions, THREE_PASSES) }
}

test("a pass whose architect commits host configuration in the root is rejected with the paths and the way out, and the reviewer is never asked", async () => {
  const run = await repairWhoseArchitect([(root) => commitFiles(root, [["opencode.json", "{}\n"]])])
  const { signal } = new AbortController()
  const rejected = await run.repair.advance(signal)
  const now = shortOid(await revParse(run.root, "HEAD"))
  expect(rejected).toMatchObject({ stage: "architect", done: false })
  expect(rejected.evidence).toContain(
    `The repair committed a change of host configuration on main (${shortOid(run.started)}..${now}): ${hostConfigurationRule(["opencode.json"])}. Remove it with a new commit that restores each path to what ${shortOid(run.started)} held; nothing else of the repair is judged until it is gone.`,
  )
  expect(run.roles).toEqual(["architect"])
})

test("the next pass whose architect commits the removal goes on to review", async () => {
  const run = await repairWhoseArchitect([
    (root) => commitFiles(root, [["opencode.json", "{}\n"]]),
    async (root) => {
      await gitOk(root, ["rm", "-q", "opencode.json"])
      await gitOk(root, ["commit", "-q", "-m", "test: remove the host configuration"])
    },
  ])
  const { signal } = new AbortController()
  expect(await run.repair.advance(signal)).toMatchObject({ stage: "architect", done: false })
  expect(await run.repair.advance(signal)).toMatchObject({ stage: "review", done: false })
  expect(run.roles).toEqual(["architect", "architect"])
})

test("a pass whose architect commits ordinary files goes on to review as before", async () => {
  const run = await repairWhoseArchitect([
    (root) =>
      commitFiles(root, [
        ["notes/claude/settings.json", "{}\n"],
        ["src/ordinary.ts", "x\n"],
      ]),
  ])
  const { signal } = new AbortController()
  expect(await run.repair.advance(signal)).toMatchObject({ stage: "review", done: false })
})

test("a pass whose architect commits host configuration on a detached HEAD says so", async () => {
  const run = await repairWhoseArchitect([
    async (root) => {
      await gitOk(root, ["checkout", "-q", "--detach"])
      await commitFiles(root, [[".mcp.json", "{}\n"]])
    },
  ])
  const rejected = await run.repair.advance(new AbortController().signal)
  expect(rejected.evidence).toContain("on a detached HEAD (")
})
