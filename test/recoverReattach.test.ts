/** Recovery of checkouts lost in a crash window: reattachment, restart, adoption and refusal. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { acquireLock } from "../src/checkpointLock.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { MERGED_AS_KEY } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { noop } from "../src/noop.ts"
import { loadPlan } from "../src/plan.ts"
import { withFrontmatter } from "../src/planFrontmatter.ts"
import { recoverFactoryRun } from "../src/recover.ts"
import { verifiedExecutionBaseline, verifyFactoryRunAdmission } from "../src/recoverAdmission.ts"
import { preserveIntegrationEdits } from "../src/recoverPreserve.ts"
import { verifyFactoryRunRecovery } from "../src/recoverVerify.ts"
import { removeFixtures } from "./execution.ts"
import {
  DEVELOP_FACTORY_CONFIG,
  fixture,
  RECOVERY_TEST_TIMEOUT_MS,
  REL,
  recoveryDirectories,
  SLUG,
} from "./recoverFixture.ts"
import { required } from "./required.ts"

setDefaultTimeout(RECOVERY_TEST_TIMEOUT_MS)
afterEach(() => removeFixtures(recoveryDirectories.splice(0)))

test("recovery reattaches a pending task worktree lost in a crash window and keeps its branch work", async () => {
  const h = await fixture()
  await writeFile(join(h.taskPath, "implementation.ts"), "export const preserved = true\n")
  const implementation = await commitAll(h.taskPath, "chore: fixture")
  await gitOk(h.root, ["worktree", "remove", "--force", h.taskPath])
  const report = await recoverFactoryRun(h.root, "4")
  expect(report).toContain("Recovered")
  expect(report).toContain(`; reattached ${h.taskPath} to makina/${SLUG}/b; backup:`)
  expect(await readFile(join(h.taskPath, "implementation.ts"), "utf8")).toBe(
    "export const preserved = true\n",
  )
  await gitOk(h.taskPath, ["merge-base", "--is-ancestor", implementation, "HEAD"])
  await gitOk(h.root, ["worktree", "remove", "--force", h.taskPath])
  await verifyFactoryRunRecovery(h.root, SLUG)
  expect(await Bun.file(join(h.taskPath, "implementation.ts")).exists()).toBe(false)
  // A current baseline still names the reattachment rather than claiming nothing changed.
  expect(await recoverFactoryRun(h.root, "4")).toBe(
    `Saved baseline for ${SLUG} is already current; reattached ${h.taskPath} to makina/${SLUG}/b.`,
  )
})

test("recovery restarts a pending task with neither worktree nor branch", async () => {
  const h = await fixture()
  await gitOk(h.root, ["worktree", "remove", "--force", h.taskPath])
  await gitOk(h.root, ["branch", "-D", `makina/${SLUG}/b`])
  expect(await recoverFactoryRun(h.root, "4")).toContain("Recovered")
  expect(await Bun.file(h.taskPath).exists()).toBe(false)
  await verifyFactoryRunRecovery(h.root, SLUG)
})

test.each(["unverified landing", "registered", "registered integration"])(
  "recovery fails closed with the actual cause for a %s checkout",
  async (kind) => {
    const h = await fixture()
    const expected = required(
      {
        "unverified landing": `cannot recover task b: committed done record has unverified landing OID ${h.oldHead}; it must be the head of the task branch makina/${SLUG}/b`,
        registered: "still registered with Git",
        "registered integration": `still registered with Git; prune the stale worktree before repair: ${h.path}`,
      }[kind],
      "unverified landing cannot recover task b committed done record has unverified landing OID h oldHead it must be the head of the task branch makina SLUG b registered still registered with Git registered integration still registered with Git prune the stale worktree before repair h path kind",
    )
    if (kind === "unverified landing") {
      // The claimed commit is reachable from the integration head but is not the task branch head.
      const record = join(h.path, REL, "tasks/0102-b.md")
      await writeFile(
        record,
        withFrontmatter(await readFile(record, "utf8"), {
          status: "done",
          [MERGED_AS_KEY]: h.oldHead,
        }),
      )
      await commitAll(h.path, "chore: fixture")
    }
    if (kind === "registered") {
      await rm(h.taskPath, { recursive: true, force: true })
    }
    if (kind === "registered integration") {
      await rm(h.path, { recursive: true, force: true })
    }
    const state = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
    await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(expected)
    expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(state)
  },
)

test("recovery adopts a crash-window landing that names the task branch head", async () => {
  const h = await fixture()
  await writeFile(join(h.taskPath, "b.ts"), "export const b = true\n")
  const landing = await commitAll(h.taskPath, "chore: fixture")
  await gitOk(h.path, ["merge", "-q", "--no-ff", "-m", "chore: merge b", `makina/${SLUG}/b`])
  const record = join(h.path, REL, "tasks/0102-b.md")
  await writeFile(
    record,
    withFrontmatter(await readFile(record, "utf8"), { status: "done", [MERGED_AS_KEY]: landing }),
  )
  await commitAll(h.path, "chore: fixture")
  expect(await recoverFactoryRun(h.root, "4")).toContain(
    `adopted verified landing(s): b at ${landing}`,
  )
  const saved = required(await loadCheckpoint(h.root, SLUG), "await loadCheckpoint h root SLUG")
  expect(saved.tasks.b).toMatchObject({ stage: "done", landingOid: landing })
  // The landed task's branch is evidence, never advanced as pending work.
  expect(await revParse(h.root, `makina/${SLUG}/b`)).toBe(landing)
  const records = await loadPlan(join(h.path, REL))
  expect(records.tasks.find((task) => task.id === "b")).toMatchObject({
    status: "done",
    mergedAs: landing,
  })
  await verifyFactoryRunRecovery(h.root, SLUG)
  expect(await recoverFactoryRun(h.root, "4")).toContain("already current")
})

test("recovery reattaches an unregistered integration checkout to its preserved plan branch", async () => {
  const h = await fixture()
  await gitOk(h.root, ["worktree", "remove", "--force", h.path])
  expect(await recoverFactoryRun(h.root, "4")).toContain("Recovered")
  expect(await gitOk(h.path, ["branch", "--show-current"])).toBe(`plan/${SLUG}\n`)
  await gitOk(h.path, ["merge-base", "--is-ancestor", h.oldHead, "HEAD"])
  await gitOk(h.path, ["merge-base", "--is-ancestor", h.published, "HEAD"])
  const recovered = await revParse(h.path, "HEAD")
  // Verification judges an absent checkout from its branch without reattaching it.
  await gitOk(h.root, ["worktree", "remove", "--force", h.path])
  await verifyFactoryRunRecovery(h.root, SLUG)
  expect(await Bun.file(join(h.path, REL, "STATUS.md")).exists()).toBe(false)
  const plan = await loadPlan(join(h.root, REL))
  const config = parseFactoryConfig(DEVELOP_FACTORY_CONFIG)
  const admission = await verifyFactoryRunAdmission(h.root, plan, config)
  expect(admission.integration?.path).toBe(h.path)
  expect(admission.overlay).toBeUndefined()
  const release = await acquireLock(h.root, SLUG)
  try {
    expect(await preserveIntegrationEdits(h.root, plan, config)).toBeUndefined()
  } finally {
    await release()
  }
  const baseline = await verifiedExecutionBaseline(h.root, plan, config, noop)
  expect(baseline.ref).toBe(recovered)
  await baseline.unchanged()
  expect(await recoverFactoryRun(h.root, "4")).toBe(
    `Saved baseline for ${SLUG} is already current; reattached ${h.path} to plan/${SLUG}.`,
  )
  expect(await revParse(h.path, "HEAD")).toBe(recovered)
})

test("recovery creates a missing integration checkout and branch from the pinned base", async () => {
  const h = await fixture()
  await gitOk(h.root, ["worktree", "remove", "--force", h.path])
  await gitOk(h.root, ["branch", "-D", `plan/${SLUG}`])
  await gitOk(h.root, ["worktree", "remove", "--force", h.taskPath])
  await gitOk(h.root, ["branch", "-D", `makina/${SLUG}/b`])
  const saved = h.checkpoint
  saved.tasks = { b: required(saved.tasks.b, "saved tasks b") }
  await saveCheckpoint(h.root, saved)
  const plan = await loadPlan(join(h.root, REL))
  await expect(
    verifyFactoryRunAdmission(h.root, plan, parseFactoryConfig(DEVELOP_FACTORY_CONFIG)),
  ).rejects.toThrow("repair its saved run first")
  const report = await recoverFactoryRun(h.root, "4")
  expect(report).toContain(`Recovered ${SLUG} at ${h.published}`)
  expect(report).toContain(`; created plan/${SLUG} at ${saved.base} for ${h.path}; backup:`)
  expect(await gitOk(h.path, ["branch", "--show-current"])).toBe(`plan/${SLUG}\n`)
  await gitOk(h.path, ["merge-base", "--is-ancestor", saved.base, "HEAD"])
  await gitOk(h.path, ["merge-base", "--is-ancestor", h.published, "HEAD"])
  expect(await revParse(h.path, "HEAD^{tree}")).toBe(await revParse(h.root, "HEAD^{tree}"))
  await verifyFactoryRunRecovery(h.root, SLUG)
})

test("a missing integration checkout whose plan branch is checked out elsewhere is refused", async () => {
  const h = await fixture()
  await gitOk(h.root, ["worktree", "remove", "--force", h.path])
  const elsewhere = join(slugDir(h.root, SLUG), "elsewhere")
  await gitOk(h.root, ["worktree", "add", "-q", elsewhere, `plan/${SLUG}`])
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    `refused: owned branch plan/${SLUG} is checked out outside its factory checkout`,
  )
  expect(await Bun.file(h.path).exists()).toBe(false)
})

test.each([
  ["unparseable YAML", "---\nstatus: [done\n---\n# B\n"],
  ["a non-mapping header", "---\n- status: done\n---\n# B\n"],
  ["an unknown status", "---\nstatus: landed\n---\n# B\n"],
])(
  "a task record with %s on the integration branch carries no landing evidence",
  async (_kind, text) => {
    const h = await fixture()
    await writeFile(join(h.path, REL, "tasks/0102-b.md"), text)
    await commitAll(h.path, "chore: fixture")
    await gitOk(h.root, ["worktree", "remove", "--force", h.taskPath])
    await gitOk(h.root, ["branch", "-D", `makina/${SLUG}/b`])
    expect(await recoverFactoryRun(h.root, "4")).toContain("Recovered")
    await verifyFactoryRunRecovery(h.root, SLUG)
  },
)
