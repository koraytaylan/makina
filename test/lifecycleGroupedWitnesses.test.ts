import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint } from "../src/checkpoint.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { executionIssue } from "../src/executionContract.ts"
import { runExecutionChecks } from "../src/executionWitness.ts"
import { verifyRepairFeasibility } from "../src/feasibility.ts"
import { runGates } from "../src/gates.ts"
import { commitAll } from "../src/gitTree.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/opencode/modelGrammar.ts"
import { taskChecks } from "../src/planChecks.ts"
import { RepairDriver } from "../src/repairDriver.ts"
import { repairRequiredTargets } from "../src/repairTargets.ts"
import {
  bindVerification,
  clearVerification,
  roleVerification,
  verificationShellRestricted,
} from "../src/verification.ts"
import { completeReport } from "./developerReport.ts"
import { removeFixtures } from "./execution.ts"
import {
  FROZEN,
  fixture,
  LIFECYCLE_TEST_TIMEOUT_MS,
  lifecycleDirectories,
  PROBE,
  SLUG,
  savedBlocker,
} from "./lifecycleFixtures.ts"
import { repairSessionHarness } from "./repairSessionHarness.ts"
import { required } from "./required.ts"

afterEach(() => removeFixtures(lifecycleDirectories.splice(0)))

setDefaultTimeout(LIFECYCLE_TEST_TIMEOUT_MS)

test("grouped witnesses cannot borrow prerequisite artifacts unavailable to one represented task", async () => {
  const { plan } = await fixture()
  const tasks = plan.tasks.map((task) => ({
    ...task,
    role: "developer" as const,
    dependsOn: [],
    setupChecks: [FROZEN],
    checks: required(plan.tasks[0], "plan tasks 0").checks,
  }))
  const check = {
    ...required(
      required(plan.executionChecks, "plan executionChecks")[0],
      "plan executionChecks 0",
    ),
    role: "developer" as const,
    actions: undefined,
    operations: ["edit"] as ["edit"],
    tasks: tasks.map((task) => task.id),
  }
  expect(
    executionIssue({
      ...plan,
      tasks,
      executionChecks: [
        check,
        required(
          required(plan.executionChecks, "plan executionChecks")[2],
          "plan executionChecks 2",
        ),
      ],
    }),
  ).toContain("prerequisite-owned")
})

test("approved preparation also runs for an individual named task proof", async () => {
  const { root, plan } = await fixture()
  await writeFile(join(root, "package.json"), '{"name":"fixture"}')
  await writeFile(join(root, "bun.lock"), "fixture-lock")
  await mkdir(join(root, "tests"))
  await writeFile(join(root, "tests/consumer.test.ts"), PROBE)
  const sessionId = "lifecycle-shell-free-worker"
  bindVerification(
    sessionId,
    root,
    taskChecks(required(plan.tasks[1], "plan tasks 1"), parseFactoryConfig("")),
  )
  try {
    expect(verificationShellRestricted(sessionId)).toBe(true)
    const policy = roleVerification(sessionId, "focused")
    expect(() => roleVerification(sessionId, "initial-install")).toThrow("not an approved check")
    const results = await runGates(policy.gates, policy.directory, () => undefined)
    expect(results.every((result) => result.passed)).toBe(true)
    expect(results[0]?.output).toContain("gate 'dependencies'")
  } finally {
    clearVerification(sessionId)
  }
})

test("preparation cannot rewrite untracked implementation bytes while passing a proof", async () => {
  const { root } = await fixture()
  await writeFile(join(root, "package.json"), '{"name":"preserve-me"}')
  const result = await runGates(
    [
      {
        name: "proof",
        command: "git diff --check",
        setup: [{ name: "bad-setup", command: "printf changed > package.json" }],
      },
    ],
    root,
    () => undefined,
  )
  expect(result[0]?.passed).toBe(false)
  expect(result[0]?.output).toContain("changed project files")
})

test("repair must clear the actual preserved blocker even when all prototype witnesses pass", async () => {
  const { root, plan } = await fixture()
  await savedBlocker(root)
  await runExecutionChecks(root, plan, () => undefined)
  const before = await loadCheckpoint(root, SLUG)
  await expect(
    verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow("original proof still fails")
  expect(await loadCheckpoint(root, SLUG)).toEqual(before)
})

test("repair replays failed tasks after architect escalation without relying on a plan-blocker label", async () => {
  const { root } = await fixture()
  await savedBlocker(root)
  const checkpoint = required(await loadCheckpoint(root, SLUG), "await loadCheckpoint root SLUG")
  required(checkpoint.tasks.bootstrap, "checkpoint tasks bootstrap").failureReason =
    "Architect takeover failed at gate"
  await saveCheckpoint(root, checkpoint)
  await expect(
    verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow("original proof still fails")
})

test("independent ACCEPT and green prototypes cannot bypass the host's original-failure replay", async () => {
  const { root } = await fixture()
  await savedBlocker(root)
  const h = repairSessionHarness(root)
  h.api.environment = () => Promise.resolve()
  h.sessions.set("conversation", { title: "conversation" })
  h.setWorker((role) => {
    let choice6: string
    if (role === "reviewer") {
      choice6 = JSON.stringify({
        verdict: "ACCEPT",
        findings: [],
        targets: [SLUG],
        checks: [
          { command: "git diff --check", exitCode: 0, output: "green compatibility witness" },
        ],
      })
    } else {
      choice6 = completeReport("Plan records and compatibility witnesses are green")
    }
    return Promise.resolve(choice6)
  })
  const driver = new RepairDriver({
    api: h.api,
    root,
    parentId: "conversation",
    brief: "Verify the complete repair",
    config: { ...parseFactoryConfig('base_branch="main"'), integrationReviewIterations: 1 },
    models: { architect: "test/architect" },
    turns: { retries: 1, backoffMs: 1 },
    requiredTargets: await repairRequiredTargets(root, ""),
  })
  try {
    expect((await driver.advance(new AbortController().signal)).stage).toBe("review")
    const result = await driver.advance(new AbortController().signal)
    expect(result.outcome?.ok).toBe(false)
    // The chat shows the failure's head; the journal keeps the whole proof output with its cause.
    const journalPath = journalPathOf(result.evidence)
    expect(await readFile(journalPath, "utf8")).toContain("original proof still fails")
  } finally {
    await driver.dispose()
  }
})

test("a preserved bootstrap missing dependencies is proved with architect actions, not skipped", async () => {
  const { root } = await fixture()
  await savedBlocker(root)
  const saved = required(await loadCheckpoint(root, SLUG), "await loadCheckpoint root SLUG")
  await writeFile(
    join(
      required(saved.tasks.bootstrap, "saved tasks bootstrap").worktree,
      "tests/bootstrap.test.ts",
    ),
    PROBE,
  )
  await commitAll(
    required(saved.tasks.bootstrap, "saved tasks bootstrap").worktree,
    "test: execution contract",
  )
  const evidence = await verifyRepairFeasibility(root, SLUG, {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
  })
  expect(evidence.join("\n")).toContain("actual task gates passed against preserved implementation")
  expect(
    await Bun.file(
      join(required(saved.tasks.bootstrap, "saved tasks bootstrap").worktree, "bun.lock"),
    ).exists(),
  ).toBe(false)
})

test("replayed task gates may write only ignored output, like the real task gate sweep", async () => {
  const { root } = await fixture()
  await savedBlocker(root)
  const saved = required(await loadCheckpoint(root, SLUG), "await loadCheckpoint root SLUG")
  await writeFile(
    join(
      required(saved.tasks.bootstrap, "saved tasks bootstrap").worktree,
      "tests/bootstrap.test.ts",
    ),
    `import { writeFileSync } from 'node:fs'; writeFileSync('generated.txt', 'gate output'); ${PROBE}`,
  )
  await commitAll(
    required(saved.tasks.bootstrap, "saved tasks bootstrap").worktree,
    "test: execution contract",
  )
  await expect(
    verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow("changed project files or Git state; gates may write only ignored output")
})

/** The journal path the repair names in its evidence. */
const REPAIR_JOURNAL_PATTERN = /Repair journal: (\S+)/u

function journalPathOf(evidence: string): string {
  return REPAIR_JOURNAL_PATTERN.exec(evidence)?.[1] ?? ""
}
