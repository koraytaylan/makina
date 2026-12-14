import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint } from "../src/checkpoint.ts"
import { REVIEWER_SESSION_ID_KEY } from "../src/externalKeys.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { statusClean } from "../src/gitStatus.ts"
import { commitAll } from "../src/gitTree.ts"
import { landedDependenciesMissing, mergeLandedDependencies } from "../src/taskDependencies.ts"
import { prepareTask } from "../src/taskPrepare.ts"
import type { Plan } from "../src/types.ts"
import { initTestRepository, removeFixtures, scratchDirectories } from "./execution.ts"
import {
  blockerBehindDependency,
  fixture,
  lifecycleDirectories,
  SLUG,
} from "./lifecycleFixtures.ts"

const scratch = scratchDirectories("task-dependencies-")
afterEach(() => removeFixtures(lifecycleDirectories.splice(0)))

const PLAN_PATH = "docs/plans/0001-x"
const PACKET = `${PLAN_PATH}/tasks/0101-work.md`

/** A repository with `work` forked from `plan` before `plan` landed the dependency `shared.txt`. */
async function forkedBeforeLanding() {
  const root = await scratch()
  await initTestRepository(root)
  await mkdir(join(root, PLAN_PATH, "tasks"), { recursive: true })
  await writeFile(join(root, PACKET), "status: todo\n")
  await writeFile(join(root, "code.txt"), "base\n")
  await commitAll(root, "chore: base")
  await gitOk(root, ["checkout", "-q", "-b", "work"])
  await writeFile(join(root, "work.txt"), "work\n")
  await commitAll(root, "feat: work")
  await gitOk(root, ["checkout", "-q", "main"])
  await writeFile(join(root, "shared.txt"), "landed\n")
  await commitAll(root, "feat: dependency")
  const planTip = await revParse(root, "HEAD")
  await gitOk(root, ["checkout", "-q", "work"])
  return { root, planTip, merge: { taskId: "work", planTip, planPath: PLAN_PATH } }
}

const DEPENDENT = { dependsOn: ["dep", "unlanded"] }

test("a branch forked before its dependency landed lacks it, and the merge brings it", async () => {
  const { root, planTip, merge } = await forkedBeforeLanding()
  const tasks = { dep: { landingOid: planTip }, unlanded: {} } as never
  expect(await landedDependenciesMissing(root, DEPENDENT, { tasks })).toEqual(["dep"])
  expect(await mergeLandedDependencies(root, merge)).toBe("merged")
  expect(await readFile(join(root, "shared.txt"), "utf8")).toBe("landed\n")
  expect(await readFile(join(root, "work.txt"), "utf8")).toBe("work\n")
  expect(await landedDependenciesMissing(root, DEPENDENT, { tasks })).toEqual([])
})

test("uncommitted task work survives the merge", async () => {
  const { root, merge } = await forkedBeforeLanding()
  await writeFile(join(root, "work.txt"), "unfinished\n")
  expect(await mergeLandedDependencies(root, merge)).toBe("merged")
  expect(await readFile(join(root, "work.txt"), "utf8")).toBe("unfinished\n")
  expect(await statusClean(root)).toBe(true)
})

test("a plan-record conflict takes the plan branch's record and keeps the task's work", async () => {
  const { root, merge } = await forkedBeforeLanding()
  await writeFile(join(root, PACKET), "status: in_progress\n")
  await commitAll(root, "chore: claim")
  await gitOk(root, ["checkout", "-q", "main"])
  await writeFile(join(root, PACKET), "status: failed\n")
  await commitAll(root, "chore: record")
  const planTip = await revParse(root, "HEAD")
  await gitOk(root, ["checkout", "-q", "work"])
  expect(await mergeLandedDependencies(root, { ...merge, planTip })).toBe("merged")
  expect(await readFile(join(root, PACKET), "utf8")).toBe("status: failed\n")
  expect(await readFile(join(root, "work.txt"), "utf8")).toBe("work\n")
  expect(await statusClean(root)).toBe(true)
})

test("work that conflicts with the plan branch is reported and left as it was", async () => {
  const { root, merge } = await forkedBeforeLanding()
  await writeFile(join(root, "shared.txt"), "mine\n")
  await commitAll(root, "feat: same file")
  const head = await revParse(root, "HEAD")
  expect(await mergeLandedDependencies(root, merge)).toBe("conflicted")
  expect(await revParse(root, "HEAD")).toBe(head)
  expect(await statusClean(root)).toBe(true)
})

/** The setup of the saved `bootstrap` task, resumed from `stage`, against a real repository. */
async function resumeSaved(root: string, plan: Plan, stage: "review" | "failed") {
  const checkpoint = await loadCheckpoint(root, SLUG)
  if (!checkpoint) {
    throw new Error("missing fixture checkpoint")
  }
  checkpoint.tasks.bootstrap.stage = stage
  await saveCheckpoint(root, checkpoint)
  const [task] = plan.tasks
  const logs: string[] = []
  const deps = { root, plan, log: (line: string) => logs.push(line) } as unknown as FactoryDeps
  const serialized = <T>(work: () => Promise<T>) => work()
  const options = { checkpoint, task, serialized, statuses: new Map(), contract: {} } as never
  const context = await prepareTask(deps, options)
  return { context, logs }
}

test("a resumed task saved past its gates carries the landed dependency and returns to them", async () => {
  const { root } = await fixture()
  const plan = await blockerBehindDependency(root, "landed.txt")
  const { context, logs } = await resumeSaved(root, plan, "review")
  expect(await readFile(join(context.worktree, "landed.txt"), "utf8")).toBe("landed\n")
  expect(context.tstate.stage).toBe("gate")
  expect(logs.some((line) => line.includes("to carry landed prerequisite"))).toBe(true)
  expect((await loadCheckpoint(root, SLUG))?.tasks.bootstrap.stage).toBe("gate")
})

test("a resumed task whose work conflicts with the landed dependency restarts from the plan tip, its work preserved", async () => {
  const { root } = await fixture()
  const plan = await blockerBehindDependency(root, "package.json")
  const { context, logs } = await resumeSaved(root, plan, "failed")
  expect(await readFile(join(context.worktree, "package.json"), "utf8")).toBe("landed\n")
  expect(context.tstate.stage).toBe("registered")
  expect(
    logs.some((line) => line.includes("because its work conflicts with landed prerequisite")),
  ).toBe(true)
  const preserved = await gitOk(root, ["for-each-ref", `refs/makina/preserved/${SLUG}/`])
  expect(preserved).toContain("bootstrap")
})

test("a restarted task clears stale reviewer session, review ledger and attempt counters", async () => {
  const { root } = await fixture()
  const plan = await blockerBehindDependency(root, "package.json")
  const checkpoint = await loadCheckpoint(root, SLUG)
  if (!checkpoint) {
    throw new Error("missing fixture checkpoint")
  }
  const staleAttempts = 2
  Object.assign(checkpoint.tasks.bootstrap, {
    [REVIEWER_SESSION_ID_KEY]: "stale-session",
    gateAttempts: staleAttempts,
    reviewAttempts: staleAttempts,
    reviewRecoveries: staleAttempts,
    consultations: 1,
    architectTakenOver: true,
  })
  await saveCheckpoint(root, checkpoint)
  const { context } = await resumeSaved(root, plan, "failed")
  expect(context.tstate[REVIEWER_SESSION_ID_KEY]).toBeUndefined()
  expect(context.tstate.gateAttempts).toBe(0)
  expect(context.tstate.reviewAttempts).toBe(0)
  expect(context.tstate.reviewRecoveries).toBe(0)
  expect(context.tstate.consultations).toBe(0)
  expect(context.tstate.architectTakenOver).toBe(false)
})
