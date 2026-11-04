/** Baseline recovery of a saved run: publication, preserved history and progress, base changes and the repair tool. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { cp, mkdir, readdir, readFile, rename, stat, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { PERMISSION_MODULUS } from "../src/config.ts"
import { SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { PRIVATE_FILE_MODE } from "../src/fsPath.ts"
import { gitOk, gitOkWithInput } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { setupMakina } from "../src/opencode/plugin.ts"
import { loadPlan } from "../src/plan.ts"
import { recoverFactoryRun } from "../src/recover.ts"
import { repairRunPlanRecord } from "../src/repair.ts"
import { removeFixtures } from "./execution.ts"
import { pluginRegistry, withPluginHooks } from "./pluginHooks.ts"
import {
  fixture,
  LARGE_INPUT_BYTES,
  RECOVERY_TEST_TIMEOUT_MS,
  REL,
  type RepairTool,
  recoveryDirectories,
  SHA1_HEX_LENGTH,
  SLUG,
  seed,
} from "./recoverFixture.ts"
import { required } from "./required.ts"

setDefaultTimeout(RECOVERY_TEST_TIMEOUT_MS)
afterEach(() => removeFixtures(recoveryDirectories.splice(0)))

test("recovery accepts a symlinked published plan entry and refuses a plan outside docs/plans", async () => {
  const { root } = await seed()
  await writeFile(join(root, REL, "PLAN.md"), "# Published execution manifest\n")
  const archived = `archive/${SLUG}`
  await mkdir(join(root, "archive"))
  await cp(join(root, REL), join(root, archived), { recursive: true })
  await expect(recoverFactoryRun(root, archived)).rejects.toThrow(
    "refused: recovery requires the published plan under docs/plans",
  )
  // An in-checkout directory that is not a plan is refused for publication before it is parsed.
  await mkdir(join(root, "src"))
  await writeFile(join(root, "src", "index.ts"), "export {}\n")
  await expect(recoverFactoryRun(root, "src")).rejects.toThrow(
    "refused: recovery requires the published plan under docs/plans",
  )
  const records = `records/${SLUG}`
  await mkdir(join(root, "records"))
  await rename(join(root, REL), join(root, records))
  await symlink(join("..", "..", records), join(root, REL), "dir")
  expect(await recoverFactoryRun(root, REL)).toBe(`No saved run to recover for ${SLUG}.`)
})

test("recovers a legacy saved run, preserves history and progress, and survives normal factory record repair", async () => {
  const h = await fixture()
  expect(await recoverFactoryRun(h.root, "4")).toContain("implementation was not started")
  const saved = required(await loadCheckpoint(h.root, SLUG), "await loadCheckpoint h root SLUG")
  expect(saved.base).toBe(h.published)
  expect(saved.tasks).toEqual(h.checkpoint.tasks)
  expect(saved.phase).toBe("failed")
  expect(await revParse(h.root, "HEAD")).toBe(h.published)
  await gitOk(h.path, ["merge-base", "--is-ancestor", h.oldHead, "HEAD"])
  await gitOk(h.path, ["merge-base", "--is-ancestor", h.published, "HEAD"])
  expect(await revParse(h.path, "HEAD^{tree}")).toBe(await revParse(h.root, "HEAD^{tree}"))
  expect(await revParse(h.taskPath, "HEAD^{tree}")).toBe(await revParse(h.root, "HEAD^{tree}"))
  const plan = await loadPlan(join(h.path, REL))
  plan.relPath = REL
  expect(plan.tasks.find((task) => task.id === "b")?.status).toBe("todo")
  expect(await repairRunPlanRecord(h.path, plan, saved)).toEqual({ changes: [] })
  const backup = required(
    (await readdir(slugDir(h.root, SLUG))).find((name) => name.startsWith("recovery-")),
    "await readdir slugDir h root SLUG find name name startsWith recovery",
  )
  expect(
    JSON.parse(await readFile(join(slugDir(h.root, SLUG), backup), "utf8")).checkpoint,
  ).toEqual(h.checkpoint)
  expect((await stat(join(slugDir(h.root, SLUG), backup))).mode % PERMISSION_MODULUS).toBe(
    PRIVATE_FILE_MODE,
  )
  expect(await recoverFactoryRun(h.root, "4")).toContain("already current")
})

test("recovery preserves unlanded implementation while refreshing records and allowing an idempotent resume", async () => {
  const h = await fixture()
  await writeFile(join(h.taskPath, "implementation.ts"), "export const preserved = true\n")
  const implementation = await commitAll(h.taskPath, "chore: fixture")
  await recoverFactoryRun(h.root, "4")
  expect(await readFile(join(h.taskPath, "implementation.ts"), "utf8")).toBe(
    "export const preserved = true\n",
  )
  expect(await readFile(join(h.taskPath, REL, "PLAN.md"), "utf8")).toBe(
    "# Published execution manifest\n",
  )
  await gitOk(h.taskPath, ["merge-base", "--is-ancestor", implementation, "HEAD"])
  await gitOk(h.taskPath, ["merge-base", "--is-ancestor", h.published, "HEAD"])
  expect((await loadCheckpoint(h.root, SLUG))?.tasks).toEqual(h.checkpoint.tasks)
  expect(await revParse(h.root, "HEAD")).toBe(h.published)
  const head = await revParse(h.taskPath, "HEAD")
  expect(await recoverFactoryRun(h.root, "4")).toContain("already current")
  expect(await revParse(h.taskPath, "HEAD")).toBe(head)
})

test("recovery incorporates unrelated base changes and preserves unrelated user edits", async () => {
  const h = await fixture()
  await writeFile(join(h.root, "base.ts"), "export const base = true\n")
  const published = await commitAll(h.root, "chore: fixture")
  await writeFile(join(h.root, "base.ts"), "user work\n")
  await writeFile(join(h.root, "user.txt"), "unstaged\n")
  const before = await gitOk(h.root, ["status", "--porcelain"])
  await recoverFactoryRun(h.root, "4")
  expect(await readFile(join(h.taskPath, "base.ts"), "utf8")).toBe("export const base = true\n")
  expect(await readFile(join(h.root, "base.ts"), "utf8")).toBe("user work\n")
  expect(await gitOk(h.root, ["status", "--porcelain"])).toBe(before)
  expect((await loadCheckpoint(h.root, SLUG))?.base).toBe(published)
})

test.each(["moved", "pinned"] as const)(
  "recovery makes every checkout descend from a tree-neutral new base (checkpoint base %s)",
  async (state) => {
    const h = await fixture()
    await recoverFactoryRun(h.root, "4")
    await gitOk(h.root, ["commit", "-q", "--allow-empty", "-m", "chore: tree-neutral base"])
    const base = await revParse(h.root, "HEAD")
    if (state === "pinned") {
      // A run an earlier recovery left pinned to the new base without that base in its history.
      await saveCheckpoint(h.root, {
        ...required(await loadCheckpoint(h.root, SLUG), "await loadCheckpoint h root SLUG"),
        base,
      })
    }
    const trees = await Promise.all(
      [h.path, h.taskPath].map((path) => revParse(path, "HEAD^{tree}")),
    )
    expect(await recoverFactoryRun(h.root, "4")).toContain(`Recovered ${SLUG} at ${base}`)
    await Promise.all(
      [h.path, h.taskPath].map(async (path, index) => {
        await gitOk(path, ["merge-base", "--is-ancestor", base, "HEAD"])
        expect(await revParse(path, "HEAD^{tree}")).toBe(required(trees[index], "trees index"))
      }),
    )
    expect((await loadCheckpoint(h.root, SLUG))?.base).toBe(base)
    const head = await revParse(h.path, "HEAD")
    expect(await recoverFactoryRun(h.root, "4")).toContain("already current")
    expect(await revParse(h.path, "HEAD")).toBe(head)
  },
)

test("recovery is idempotent after a crash before the checkpoint save, without rewriting recovered commits", async () => {
  const h = await fixture()
  await recoverFactoryRun(h.root, "4")
  const head = await revParse(h.path, "HEAD")
  await saveCheckpoint(h.root, h.checkpoint)
  await recoverFactoryRun(h.root, "4")
  expect(await revParse(h.path, "HEAD")).toBe(head)
  expect((await loadCheckpoint(h.root, SLUG))?.base).toBe(h.published)
})

test("baseline recovery starts a fresh integration campaign for the repaired contract", async () => {
  const h = await fixture()
  h.checkpoint.failureReason = "round 12: protected plan-record change"
  h.checkpoint.integration = {
    rounds: 12,
    stalled: 1,
    lastFindings: 2,
    reviewedHead: h.oldHead,
    openFindings: [{ title: "superseded finding", severity: "major" }],
  }
  await saveCheckpoint(h.root, h.checkpoint)
  await recoverFactoryRun(h.root, "4")
  const saved = await loadCheckpoint(h.root, SLUG)
  expect(saved?.base).toBe(h.published)
  expect(saved?.integration).toBeUndefined()
  expect(saved?.failureReason).toContain(`baseline recovered at ${h.published}`)
  expect(saved?.failureReason).toContain("previous failure: round 12: protected plan-record change")
})

test("the repair tool recovers the invoking session repository and returns explicit failures", async () => {
  const h = await fixture()
  const { context, tools } = pluginRegistry<RepairTool>({
    session: { get: () => Promise.resolve({ location: { directory: h.root } }) },
  })
  const dispose = await setupMakina(withPluginHooks(context).context)
  try {
    const tool = tools.get("repair")
    if (!tool) {
      throw new Error("repair tool not registered")
    }
    const execution = { [SESSION_ID_FIELD]: "invoking-session" }
    expect(JSON.parse((await tool.execute({ plan: "4" }, execution)).content)).toMatchObject({
      ok: true,
    })
    expect((await loadCheckpoint(h.root, SLUG))?.base).toBe(h.published)
    expect(JSON.parse((await tool.execute({}, execution)).content)).toMatchObject({
      ok: false,
      error: "plan is required",
    })
    expect(JSON.parse((await tool.execute({ plan: "missing" }, execution)).content)).toMatchObject({
      ok: false,
    })
  } finally {
    await dispose()
  }
})

test("recovery refuses a rewritten saved base with an explicit ancestry reason", async () => {
  const h = await fixture()
  h.checkpoint.base = (
    await gitOk(h.root, ["commit-tree", "HEAD^{tree}", "-m", "test: rewritten base"])
  ).trim()
  await saveCheckpoint(h.root, h.checkpoint)
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    `refused: saved base ${h.checkpoint.base} is no longer an ancestor of HEAD ${h.published}`,
  )
  expect(await revParse(h.path, "HEAD")).toBe(h.oldHead)
})

test("stdin-fed Git survives early exits and reports Git's own diagnostics", async () => {
  const { root, base } = await seed()
  const input = "x".repeat(LARGE_INPUT_BYTES)
  const missing = "0".repeat(SHA1_HEX_LENGTH)
  expect(await gitOkWithInput(root, ["rev-parse", "HEAD"], input)).toBe(base)
  await expect(gitOkWithInput(root, ["cat-file", "-t", missing], input)).rejects.toThrow(
    `git cat-file -t ${missing} failed in ${root}:`,
  )
  const blob = new Bun.CryptoHasher("sha1").update("blob 3\0abc").digest("hex")
  expect(await gitOkWithInput(root, ["hash-object", "--stdin"], "abc")).toBe(blob)
})
