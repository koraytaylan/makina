import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "../src/config.ts"
import { executionBaselineIssues } from "../src/executionBaseline.ts"
import { executionIssue } from "../src/executionContract.ts"
import { runExecutionChecks } from "../src/executionWitness.ts"
import { verifyPlanningExecution } from "../src/feasibility.ts"
import { runPlanPreflight } from "../src/feasibilityPreflight.ts"
import { gitOk } from "../src/git.ts"
import { commitAll } from "../src/gitTree.ts"
import { replayPlanBlockers } from "../src/planBlockerReplay.ts"
import type { Gate } from "../src/types.ts"
import { EXECUTABLE_MODE, removeFixtures } from "./execution.ts"
import {
  EXPECTED_EXECUTION_ROUTES,
  executionChecks,
  FROZEN,
  fixture,
  INITIAL,
  LIFECYCLE_TEST_TIMEOUT_MS,
  lifecycleDirectories,
  manifest,
  PREFLIGHT_EVIDENCE,
  quietWitness,
  REL,
  savedBlocker,
  UNTRACKED_LISTING,
} from "./lifecycleFixtures.ts"
import { required } from "./required.ts"

afterEach(() => removeFixtures(lifecycleDirectories.splice(0)))

setDefaultTimeout(LIFECYCLE_TEST_TIMEOUT_MS)

for (const [edit, command, hideUntracked] of [
  ["rewrites", `printf tampered >> ${REL}/STATUS.md`, false],
  ["adds to", `printf extra > ${REL}/EXTRA.md`, false],
  ["silently adds to", `printf extra > ${REL}/EXTRA.md`, true],
  [
    "self-ignores a forged authorization in",
    `printf '*\\n' > ${REL}/.gitignore && printf forged > ${REL}/AUTHORIZATION.md`,
    false,
  ],
] as const) {
  test(`an execution witness that ${edit} the approved plan record is refused`, async () => {
    const { root } = await fixture()
    // The disposable worktree shares this config; the audit must list untracked files anyway.
    if (hideUntracked) {
      await gitOk(root, ["config", UNTRACKED_LISTING, "no"])
    }
    const tamper: Gate = { name: "tamper-record", command, scope: "task" }
    const checks = executionChecks().map((check) => {
      if (check.name === "bootstrap-route") {
        return { ...check, actions: [INITIAL, tamper] }
      }
      return check
    })
    const plan = await manifest(root, checks)
    await expect(runExecutionChecks(root, plan, () => undefined)).rejects.toThrow(
      "Execution witness changed the approved plan record",
    )
    expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
  })
}

test("execution checks cannot name unknown or gated tasks or group different preparation routes", async () => {
  const { plan } = await fixture()
  const [bootstrap, consumer, integration] = required(plan.executionChecks, "plan executionChecks")
  const unknown = "execution check 'consumer-route' names an unknown or gated task"
  expect(
    executionIssue({
      ...plan,
      executionChecks: [
        required(bootstrap, "bootstrap"),
        { ...required(consumer, "consumer"), tasks: ["consumer", "ghost"] },
        required(integration, "integration"),
      ],
    }),
  ).toBe(unknown)
  expect(
    executionIssue({
      ...plan,
      tasks: plan.tasks.map((task) => {
        if (task.id === "consumer") {
          return { ...task, gated: true }
        }
        return task
      }),
    }),
  ).toBe(unknown)
  const architects = plan.tasks.map((task) => ({ ...task, role: "architect" as const }))
  const grouped = { ...required(bootstrap, "bootstrap"), tasks: ["bootstrap", "consumer"] }
  expect(
    executionIssue({
      ...plan,
      tasks: architects,
      executionChecks: [grouped, required(integration, "integration")],
    }),
  ).toBe("execution check 'bootstrap-route' groups tasks with different preparation routes")
  const prepared = architects.map((task) => ({ ...task, setupChecks: [FROZEN] }))
  expect(
    executionIssue({
      ...plan,
      tasks: prepared,
      executionChecks: [grouped, required(integration, "integration")],
    }) ?? "",
  ).not.toContain("preparation routes")
})

test("replay refuses a failed task whose execution route is missing", async () => {
  const { root, plan } = await fixture()
  await savedBlocker(root)
  const config = parseFactoryConfig('base_branch="main"')
  await expect(
    replayPlanBlockers(
      root,
      { ...plan, executionChecks: required(plan.executionChecks, "plan executionChecks").slice(1) },
      config,
      quietWitness,
    ),
  ).rejects.toThrow("Missing execution route for original plan blocker 'bootstrap'")
})

test("only authoring validation accepts uncommitted plan-owned regular files as sources", async () => {
  const { root, plan } = await fixture()
  const draft = `${REL}/execution/draft.ts`
  const linked = `${REL}/execution/linked.ts`
  const product = "src/draft.ts"
  await writeFile(join(root, draft), "export const draft = true\n")
  await symlink("draft.ts", join(root, linked))
  await mkdir(join(root, "src"))
  await writeFile(join(root, product), "export const draft = true\n")
  const proof = { name: "draft-proof", command: "git diff --check", scope: "task" as const }
  const audited = {
    ...plan,
    executionChecks: [
      {
        ...required(
          required(plan.executionChecks, "plan executionChecks")[1],
          "plan executionChecks 1",
        ),
        constraints: [
          { task: "consumer", name: "draft", sources: [draft, linked, product], checks: [proof] },
        ],
      },
    ],
  }
  const absent = (path: string) =>
    `execution check 'consumer-route' constraint 'consumer/draft' source '${path}' is absent at baseline 'HEAD'; cite only files already tracked there and list future files under the task's touches`
  expect(await executionBaselineIssues(root, audited)).toEqual([
    absent(draft),
    absent(linked),
    absent(product),
  ])
  expect(await executionBaselineIssues(root, audited, { allowPlanWorkingTree: true })).toEqual([
    absent(linked),
    absent(product),
  ])
})

test("authoring validation reports a source under a plan-record file as absent", async () => {
  const { root, plan } = await fixture()
  const nested = `${REL}/PLAN.md/extra`
  const product = "src/missing.ts"
  const proof = { name: "nested-proof", command: "git diff --check", scope: "task" as const }
  const audited = {
    ...plan,
    executionChecks: [
      {
        ...required(
          required(plan.executionChecks, "plan executionChecks")[1],
          "plan executionChecks 1",
        ),
        constraints: [
          { task: "consumer", name: "nested", sources: [nested, product], checks: [proof] },
        ],
      },
    ],
  }
  const absent = (path: string) =>
    `execution check 'consumer-route' constraint 'consumer/nested' source '${path}' is absent at baseline 'HEAD'; cite only files already tracked there and list future files under the task's touches`
  expect(await executionBaselineIssues(root, audited, { allowPlanWorkingTree: true })).toEqual([
    absent(nested),
    absent(product),
  ])
})

test("baseline audit refuses links and directories as cited sources even in authoring validation", async () => {
  const { root, plan } = await fixture()
  const linked = "src/linked.ts"
  const directory = "src/vendor"
  const executable = "src/run.sh"
  await mkdir(join(root, directory), { recursive: true })
  await writeFile(join(root, directory, "index.ts"), "export const vendor = true\n")
  await writeFile(join(root, executable), "#!/bin/sh\n")
  await chmod(join(root, executable), EXECUTABLE_MODE)
  await symlink("vendor/index.ts", join(root, linked))
  await commitAll(root, "test: execution contract")
  expect(await gitOk(root, ["ls-tree", "HEAD", "--", directory])).toStartWith("040000 tree ")
  expect(await gitOk(root, ["ls-tree", "HEAD", "--", linked])).toStartWith("120000 blob ")
  expect(await gitOk(root, ["ls-tree", "HEAD", "--", executable])).toStartWith("100755 blob ")
  const proof = { name: "mode-proof", command: "git diff --check", scope: "task" as const }
  const audited = {
    ...plan,
    executionChecks: [
      {
        ...required(
          required(plan.executionChecks, "plan executionChecks")[1],
          "plan executionChecks 1",
        ),
        constraints: [
          {
            task: "consumer",
            name: "modes",
            sources: [linked, directory, executable],
            checks: [proof],
          },
        ],
      },
    ],
  }
  const irregular = (path: string) =>
    `execution check 'consumer-route' constraint 'consumer/modes' source '${path}' is not a tracked regular file at baseline 'HEAD'`
  const expected = [irregular(linked), irregular(directory)]
  expect(await executionBaselineIssues(root, audited)).toEqual(expected)
  expect(await executionBaselineIssues(root, audited, { allowPlanWorkingTree: true })).toEqual(
    expected,
  )
})

test("planning verification tolerates a sibling plan's uncommitted authoring but not its own", async () => {
  const { root, plan } = await fixture()
  const sibling = join(root, "docs/plans/0002-sibling/tasks")
  await mkdir(sibling, { recursive: true })
  await writeFile(join(sibling, "0201-draft.md"), "half-written sibling packet\n")
  expect(await verifyPlanningExecution(root, plan)).toHaveLength(
    PREFLIGHT_EVIDENCE + EXPECTED_EXECUTION_ROUTES,
  )
  // Approval and admission still require the whole checkout clean.
  await expect(runPlanPreflight(plan, root, () => undefined)).rejects.toThrow("clean checkout")
  const own = join(root, REL, "tasks/0103-draft.md")
  await writeFile(own, "half-written own packet\n")
  await expect(verifyPlanningExecution(root, plan)).rejects.toThrow(
    `clean plan record: ${REL}/ has uncommitted changes`,
  )
  await rm(own)
  await writeFile(join(root, REL, "STATUS.md"), "---\nstatus: todo\n---\nstaged\n")
  await gitOk(root, ["add", `${REL}/STATUS.md`])
  await expect(verifyPlanningExecution(root, plan)).rejects.toThrow("clean plan record")
})
