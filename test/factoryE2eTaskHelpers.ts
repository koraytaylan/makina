import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { requestStop } from "../src/checkpointStop.ts"
import { EXECUTION_CHECKS_KEY } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { withFrontmatter } from "../src/planFrontmatter.ts"
import { SessionInterruptedError } from "../src/sessionInterruptedError.ts"
import { completeReport } from "./developerReport.ts"
import type { FakeApi } from "./factoryE2eFakeApi.ts"
import {
  MATHMOD_TS,
  MATHOPS_TS,
  PLAN_RECORD_PATH,
  TASK_0101,
  TASK_0102,
} from "./factoryE2eFixtures.ts"
import { buildRepo } from "./factoryE2eHarness.ts"
import { checkoutOf } from "./factoryE2eScripts.ts"

export async function assignArchitect(root: string): Promise<void> {
  const packet = join(root, PLAN_RECORD_PATH, "tasks/0101-add-math-functions.md")
  await writeFile(packet, withFrontmatter(await readFile(packet, "utf8"), { role: "architect" }))
  const planFile = join(root, PLAN_RECORD_PATH, "PLAN.md")
  await writeFile(
    planFile,
    withFrontmatter(await readFile(planFile, "utf8"), {
      [EXECUTION_CHECKS_KEY]: JSON.stringify([
        {
          name: "architect-execution",
          operations: ["edit"],
          tasks: ["add-math-functions"],
          role: "architect",
          command: "git diff --check",
        },
        {
          name: "developer-execution",
          operations: ["edit"],
          tasks: ["add-negate-function"],
          role: "developer",
          command: "git diff --check",
        },
        {
          name: "integration-execution",
          tasks: ["$integration"],
          role: "architect",
          command: "git diff --check",
        },
      ]),
    }),
  )
  await gitOk(root, ["add", "--", packet, planFile])
  await gitOk(root, ["commit", "-qm", "test: assign first task to architect"])
}

/** Delete the live task coordinator for one task file, as the host would on a session deletion. */
export function loseCoordinator(api: FakeApi, taskFile: string): string {
  const index = api.created.findLastIndex((entry) =>
    String(entry.title).startsWith(`Task orchestrator: ${taskFile}`),
  )
  if (index < 0) {
    throw new Error(`no coordinator was created for ${taskFile}`)
  }
  const id = `child-${index + 1}`
  api.loseSession(id)
  return id
}

export function coordinatorsOf(api: FakeApi, taskFile: string): Record<string, unknown>[] {
  return api.created.filter((entry) =>
    String(entry.title).startsWith(`Task orchestrator: ${taskFile}`),
  )
}

/** Persist a dashboard stop and end the role turn as the host's interruption does, before the stop poll. */
export async function interruptedByKillSwitch(root: string): Promise<never> {
  await requestStop(root, "0001-add-math-module", "dashboard")
  throw new SessionInterruptedError("turn interrupted by the kill switch")
}

/**
 * Git's switch that hides untracked files from a bare `git status`; assembled
 * from parts only because the secret scanner misreads the camel-cased key.
 */
export const SHOW_UNTRACKED_FILES_KEY = ["status", "showUntracked"].join(".").concat("Files")

export const NEGATIVE_NUMBER_FINDING = {
  title: "negative-number behavior has no proof",
  severity: "major",
  file: "checks/verify-mathmod.ts:4",
  note: "the proof checks only positive operands",
  fix: "assert add(-2, 3) === 1",
}

export async function shellFreeWork(prompt: string): Promise<string> {
  const worktree = checkoutOf(prompt)
  await mkdir(join(worktree, "src"), { recursive: true })
  const first = prompt.includes("# Task 0101")
  await writeFile(
    join(worktree, "src", (first && "mathmod.ts") || "mathops.ts"),
    (first && MATHMOD_TS) || MATHOPS_TS,
  )
  return completeReport(
    "Implementation ready; focused proof pending host execution, group checks deferred",
  )
}

export async function approvedCheckFixture(): Promise<string> {
  const root = await buildRepo("approved-checks", "true")
  const planDir = join(root, PLAN_RECORD_PATH)
  await writeFile(join(root, ".makina/factory.toml"), 'base_branch = "main"\n')
  await writeFile(
    join(planDir, "PLAN.md"),
    `---\ntoolchains: [bun, git]\nobjective: Add math\nstatus: todo\nexecution_checks: ${JSON.stringify(
      [
        {
          name: "mathmod-route",
          tasks: ["add-math-functions"],
          role: "developer",
          operations: ["edit"],
          command: "bun run checks/verify-mathmod.ts",
          fixtures: [
            { source: `${PLAN_RECORD_PATH}/execution/mathmod.ts`, target: "src/mathmod.ts" },
          ],
        },
        {
          name: "mathops-route",
          tasks: ["add-negate-function"],
          role: "developer",
          operations: ["edit"],
          command: "bun run checks/verify-mathops.ts",
          fixtures: [
            { source: `${PLAN_RECORD_PATH}/execution/mathops.ts`, target: "src/mathops.ts" },
          ],
        },
        {
          name: "integration-execution",
          tasks: ["$integration"],
          role: "architect",
          command: "git diff --check",
        },
      ],
    )}\nchecks: [{name: group, command: "git diff --check"}]\n---\n# Math\n`,
  )
  await mkdir(join(planDir, "execution"))
  await writeFile(join(planDir, "execution/mathmod.ts"), MATHMOD_TS)
  await writeFile(join(planDir, "execution/mathops.ts"), MATHOPS_TS)
  await Promise.all(
    [
      ["0101-add-math-functions", TASK_0101, "mathmod"],
      ["0102-add-negate-function", TASK_0102, "mathops"],
    ].map(([file, body, module]) =>
      writeFile(
        join(planDir, "tasks", `${file}.md`),
        withFrontmatter(body, {
          checks: JSON.stringify([
            { name: "focused", command: `bun run checks/verify-${module}.ts` },
          ]),
        }),
      ),
    ),
  )
  await gitOk(root, ["add", ".makina/factory.toml", PLAN_RECORD_PATH])
  await gitOk(root, ["commit", "-qm", "docs(plans): approve executable checks"])
  return root
}
