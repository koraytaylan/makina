import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { registeredTask } from "../src/checkpoint.ts"
import type { Checkpoint, TaskCheckpoint } from "../src/checkpointTypes.ts"
import { fixtureScratchRoot } from "../src/execution.ts"
import { commitAll } from "../src/gitTree.ts"
import { initTestRepository } from "./execution.ts"

export const PLAN = { slug: "0001-test", relPath: "docs/plans/0001-test" }
export const TASK_PATH = `${PLAN.relPath}/tasks/0101-a.md`
export const TASK =
  '---\nid: a\nstatus: todo\nmerged_as: ""\n---\n# Requirements\n\nRun the real proof.\n'
/** Fixture roots each importing test file removes in its own `afterEach`. */
export const roots: string[] = []

export async function fixture(): Promise<{
  root: string
  checkpoint: Pick<Checkpoint, "base" | "planApproved" | "tasks">
}> {
  const root = join(fixtureScratchRoot(), `makina-run-repair-${crypto.randomUUID()}`)
  roots.push(root)
  await mkdir(join(root, PLAN.relPath, "tasks"), { recursive: true })
  await writeFile(join(root, TASK_PATH), TASK)
  await writeFile(join(root, PLAN.relPath, "PLAN.md"), "# Approved plan\n")
  await writeFile(join(root, PLAN.relPath, "ARCHITECTURE.md"), "# Approved architecture\n")
  await writeFile(join(root, PLAN.relPath, "STATUS.md"), "---\nstatus: todo\n---\n# Status\n")
  await initTestRepository(root)
  return { root, checkpoint: { base: await commitAll(root, "chore: fixture"), tasks: {} } }
}

export const TASK_BRANCH = `makina/${PLAN.slug}/a`

/** A task the checkpoint saw land on `branch` but whose completion save was lost. */
export function landing(branch = TASK_BRANCH): TaskCheckpoint {
  return { ...done(), stage: "land", landingOid: undefined, branch }
}

export function done(landingOid?: string): TaskCheckpoint {
  return { ...registeredTask(), stage: "done", landingOid }
}
