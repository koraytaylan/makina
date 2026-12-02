import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fixtureScratchRoot } from "../src/execution.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { repairRunPlanRecord } from "../src/repair.ts"
import { initTestRepository, removeFixtures } from "./execution.ts"
import { done, fixture, PLAN, roots, TASK } from "./runPlanRepairFixture.ts"

afterEach(async () => {
  await removeFixtures(roots.splice(0))
})

test("an approved packet without a task id fails with a named record error", async () => {
  const { root, checkpoint } = await fixture()
  const packet = `${PLAN.relPath}/tasks/0102-nameless.md`
  await writeFile(join(root, packet), "---\nstatus: planned\n---\n# Requirements\n")
  checkpoint.base = await commitAll(root, "chore: fixture")
  await writeFile(join(root, packet), "---\nstatus: done\n---\n# Requirements\n")
  await commitAll(root, "chore: fixture")
  await expect(repairRunPlanRecord(root, PLAN, checkpoint)).rejects.toThrow(
    `cannot repair task record ${packet}: approved packet has no task id`,
  )
})

test("an approved packet with malformed frontmatter fails with a named record error", async () => {
  const { root, checkpoint } = await fixture()
  const packet = `${PLAN.relPath}/tasks/0102-malformed.md`
  await writeFile(join(root, packet), "---\nid: [unclosed\nstatus: planned\n---\n# Requirements\n")
  checkpoint.base = await commitAll(root, "chore: fixture")
  await writeFile(join(root, packet), "---\nid: malformed\nstatus: done\n---\n# Requirements\n")
  const head = await commitAll(root, "chore: fixture")
  const refusal = repairRunPlanRecord(root, PLAN, checkpoint)
  await expect(refusal).rejects.toThrow(`cannot repair task record ${packet}: `)
  // The parse failure itself is named, not mistaken for a well-formed packet without an id.
  await expect(refusal).rejects.not.toThrow("approved packet has no task id")
  expect(await revParse(root, "HEAD")).toBe(head)
})

test("a plan directory under a tasks/ segment repairs PLAN.md and STATUS.md as plan documents", async () => {
  const plan = { slug: "0001-nested", relPath: "work/tasks/0001-nested" }
  const packet = `${plan.relPath}/tasks/0101-a.md`
  const root = join(fixtureScratchRoot(), `makina-run-repair-${crypto.randomUUID()}`)
  roots.push(root)
  await mkdir(join(root, plan.relPath, "tasks"), { recursive: true })
  await writeFile(join(root, packet), TASK)
  await writeFile(join(root, plan.relPath, "PLAN.md"), "# Approved plan\n")
  await writeFile(join(root, plan.relPath, "STATUS.md"), "---\nstatus: todo\n---\n# Status\n")
  await initTestRepository(root)
  const base = await commitAll(root, "chore: fixture")
  await writeFile(join(root, "implementation.ts"), "export const implemented = true\n")
  const landingOid = await commitAll(root, "chore: fixture")
  const checkpoint = { base, tasks: { a: done(landingOid) } }
  await writeFile(join(root, plan.relPath, "PLAN.md"), "# Rewritten plan\n")
  await writeFile(
    join(root, plan.relPath, "STATUS.md"),
    "---\nstatus: failed\n---\n# Rewritten status\n",
  )
  await commitAll(root, "chore: fixture")
  const report = await repairRunPlanRecord(root, plan, checkpoint)
  expect(report.commit).toBe(await revParse(root, "HEAD"))
  expect(await readFile(join(root, plan.relPath, "PLAN.md"), "utf8")).toBe("# Approved plan\n")
  const status = await readFile(join(root, plan.relPath, "STATUS.md"), "utf8")
  expect(status).toContain("status: failed")
  expect(status).toContain("# Status")
  const repaired = await readFile(join(root, packet), "utf8")
  expect(repaired).toContain("status: done")
  expect(repaired).toContain(`merged_as: "${landingOid}"`)
  expect(await repairRunPlanRecord(root, plan, checkpoint)).toEqual({ changes: [] })
})
