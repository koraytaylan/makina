import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "../src/config.ts"
import { executionBaselineIssues } from "../src/executionBaseline.ts"
import { executionIssue } from "../src/executionContract.ts"
import { EXECUTION_SCRATCH_DIRECTORY } from "../src/executionFields.ts"
import { parseExecutionChecks } from "../src/executionParse.ts"
import { runExecutionChecks } from "../src/executionWitness.ts"
import { revParse } from "../src/gitRepository.ts"
import { readinessKey } from "../src/readinessProof.ts"
import { withEnv } from "./env.ts"
import { EXECUTABLE_MODE, removeFixtures } from "./execution.ts"
import {
  fixture,
  LIFECYCLE_TEST_TIMEOUT_MS,
  lifecycleDirectories,
  REL,
} from "./lifecycleFixtures.ts"
import { withProgramStub } from "./programStub.ts"
import { required } from "./required.ts"

afterEach(() => removeFixtures(lifecycleDirectories.splice(0)))

setDefaultTimeout(LIFECYCLE_TEST_TIMEOUT_MS)

async function readinessFixture() {
  const { root, plan } = await fixture()
  const ref = await revParse(root, "HEAD")
  const config = parseFactoryConfig("")
  return { root, plan, key: () => readinessKey({ root, plan, ref, approvalRef: ref, config }) }
}

test("readiness cannot reuse proofs with a checkout script or a Bash startup file", async () => {
  const { root, plan, key } = await readinessFixture()
  const route = required(plan.executionChecks?.[0], "bootstrap route")
  const { command } = route
  route.command = "./check.sh"
  const before = await key()
  expect(before.reusable).toBe(false)
  await writeFile(join(root, "check.sh"), "#!/bin/sh\nexit 0\n", { mode: EXECUTABLE_MODE })
  expect(await key()).toEqual(before)
  route.command = command
  const variable = "BASH_ENV"
  await withEnv({ [variable]: "startup" }, async () => {
    expect((await key()).reusable).toBe(false)
  })
})

test("an acceptance-only command stays in the plan digest but its executable does not", async () => {
  const { plan, key } = await readinessFixture()
  const command = "makina-test-acceptance-only"
  await withProgramStub(command, "exit 0", async (file) => {
    const before = await key()
    required(plan.checks, "plan checks").push({ name: "suite", command })
    const added = await key()
    expect(added.digest).not.toBe(before.digest)
    await writeFile(file, "#!/bin/sh\nexit 123\n")
    expect(await key()).toEqual(added)
  })
})

test("program discovery on resume includes active witnesses and their setup", async () => {
  const { plan, key } = await readinessFixture()
  const indirect = { name: "suite", command: "sh -c 'bun test'" }
  const bootstrap = required(plan.tasks[0], "bootstrap task")
  const route = required(plan.executionChecks?.[0], "bootstrap route")
  const consumer = required(plan.executionChecks?.[1], "consumer route")
  required(plan.checks, "plan checks").push(indirect)
  required(bootstrap.checks, "bootstrap checks").push(indirect)
  expect((await key()).reusable).toBe(true)
  route.actions = [indirect]
  expect((await key()).reusable).toBe(false)
  bootstrap.status = "done"
  route.command = indirect.command
  expect((await key()).reusable).toBe(true)
  // Integration still prepares every ungated task, including the one that landed.
  bootstrap.setupChecks = [indirect]
  expect((await key()).reusable).toBe(false)
  bootstrap.setupChecks = undefined
  const source = { name: "probe", sources: [`${REL}/execution/probe.ts`] }
  consumer.tasks.push(bootstrap.id)
  consumer.constraints = [
    { ...source, task: bootstrap.id, checks: [indirect] },
    { ...source, task: "consumer", checks: [{ name: "check", command: "git diff --check" }] },
  ]
  expect((await key()).reusable).toBe(true)
  required(consumer.constraints[1], "consumer constraint").checks = [indirect]
  expect((await key()).reusable).toBe(false)
})

test("execution task and operation lists must be nonempty, distinct and well-formed", () => {
  const tasks = "execution check tasks must be a nonempty list of unique task ids"
  const operations = "execution operations must be a nonempty unique list of edit, copy or shell"
  const base = { name: "bad", command: "git diff --check", tasks: ["bootstrap"], role: "architect" }
  for (const [fields, message] of [
    [{ tasks: [""] }, tasks],
    [{ operations: [] }, operations],
    [{ operations: ["edit", "edit"] }, operations],
    [{ operations: ["move"] }, operations],
  ] as const) {
    expect(() => parseExecutionChecks([{ ...base, ...fields }])).toThrow(
      `execution_checks[0]: ${message}`,
    )
  }
  const parsed = parseExecutionChecks([{ ...base, operations: ["shell", "edit"] }])
  expect(parsed?.[0]?.operations).toEqual(["shell", "edit"])
})

test("only targets inside the lifecycle scratch directory escape the factory-state ban", () => {
  const unsafe = "execution fixtures require safe source/target paths outside Git and factory state"
  const check = {
    name: "scratch",
    command: "git diff --check",
    tasks: ["bootstrap"],
    role: "architect",
  }
  const seed = (target: string) => [
    { ...check, fixtures: [{ source: `${REL}/execution/probe.ts`, target }] },
  ]
  expect(EXECUTION_SCRATCH_DIRECTORY).toBe(".makina/lifecycle/")
  expect(parseExecutionChecks(seed(`${EXECUTION_SCRATCH_DIRECTORY}probe.ts`))).toHaveLength(1)
  expect(() => parseExecutionChecks(seed(".makina/lifecycle"))).toThrow(unsafe)
  expect(() => parseExecutionChecks(seed(".makina/lifecycle-probe.ts"))).toThrow(unsafe)
})

test("execution baseline sources must already exist and every gap is reported", async () => {
  const { root, plan } = await fixture()
  const existing = `${REL}/execution/probe.ts`
  const missing = `${REL}/execution/future.ts`
  const check = {
    ...required(
      required(plan.executionChecks, "plan executionChecks")[1],
      "plan executionChecks 1",
    ),
    constraints: [
      {
        task: "consumer",
        name: "consumer-source",
        sources: [existing, missing, `${REL}/execution/second-future.ts`],
        checks: [{ name: "consumer-proof", command: "git diff --check", scope: "task" as const }],
      },
    ],
  }
  const issues = await executionBaselineIssues(root, { ...plan, executionChecks: [check] })
  expect(issues.some((issue) => issue.includes("probe.ts"))).toBe(false)
  expect(issues.some((issue) => issue.includes("future.ts") && issue.includes("is absent"))).toBe(
    true,
  )
  expect(issues.some((issue) => issue.includes("second-future.ts"))).toBe(true)
  const fixtureCheck = {
    ...required(
      required(plan.executionChecks, "plan executionChecks")[1],
      "plan executionChecks 1",
    ),
    fixtures: [
      ...required(
        required(
          required(plan.executionChecks, "plan executionChecks")[1],
          "plan executionChecks 1",
        ).fixtures,
        "plan executionChecks 1 fixtures",
      ),
      {
        source: `${REL}/execution/missing-fixture.ts`,
        target: ".makina/lifecycle/probe/missing.ts",
      },
    ],
  }
  const fixtureIssues = await executionBaselineIssues(root, {
    ...plan,
    executionChecks: [fixtureCheck],
  })
  expect(fixtureIssues.some((issue) => issue.includes("missing-fixture.ts"))).toBe(true)
})

test("readiness refuses missing baseline sources before running any execution gates", async () => {
  const { root, plan } = await fixture()
  const bootstrap = {
    ...required(
      required(plan.executionChecks, "plan executionChecks")[0],
      "plan executionChecks 0",
    ),
    constraints: [
      {
        task: "bootstrap",
        name: "bootstrap-source",
        sources: [`${REL}/execution/future-bootstrap.ts`],
        checks: [{ name: "bootstrap-proof", command: "git diff --check", scope: "task" as const }],
      },
    ],
  }
  await expect(
    runExecutionChecks(
      root,
      {
        ...plan,
        executionChecks: [
          bootstrap,
          required(
            required(plan.executionChecks, "plan executionChecks")[1],
            "plan executionChecks 1",
          ),
          required(
            required(plan.executionChecks, "plan executionChecks")[2],
            "plan executionChecks 2",
          ),
        ],
      },
      () => undefined,
    ),
  ).rejects.toThrow("future-bootstrap.ts")
})

test("a generic shared environment probe cannot certify distinct approved packet proofs", async () => {
  const { plan } = await fixture()
  const check = {
    ...required(
      required(plan.executionChecks, "plan executionChecks")[1],
      "plan executionChecks 1",
    ),
    command: "git diff --check",
  }
  expect(
    executionIssue({
      ...plan,
      executionChecks: [
        required(
          required(plan.executionChecks, "plan executionChecks")[0],
          "plan executionChecks 0",
        ),
        check,
        required(
          required(plan.executionChecks, "plan executionChecks")[2],
          "plan executionChecks 2",
        ),
      ],
    }),
  ).toContain("actual approved packet check")
})

test("a legacy witness cannot certify a task that declares no packet checks", async () => {
  const { plan } = await fixture()
  const [bootstrap, consumer, integration] = required(plan.executionChecks, "plan executionChecks")
  const tasks = plan.tasks.map((task) => {
    if (task.id === "consumer") {
      return { ...task, checks: undefined }
    }
    return task
  })
  const probe = { ...required(consumer, "consumer"), command: "echo ok" }
  const issue = executionIssue({
    ...plan,
    tasks,
    executionChecks: [
      required(bootstrap, "bootstrap"),
      probe,
      required(integration, "integration"),
    ],
  })
  expect(issue).toContain("actual approved packet check")
  expect(issue).toContain("source-specific constraints")
  // The unchanged command is still rejected: no packet command exists to match.
  expect(
    executionIssue({
      ...plan,
      tasks,
      executionChecks: [
        required(bootstrap, "bootstrap"),
        required(consumer, "consumer"),
        required(integration, "integration"),
      ],
    }),
  ).toContain("actual approved packet check")
})

test("a legacy integration witness cannot certify a plan that declares no integration checks", async () => {
  const { plan } = await fixture()
  const [bootstrap, consumer, integration] = required(plan.executionChecks, "plan executionChecks")
  const probe = { ...required(integration, "integration"), command: "echo ok" }
  const issue = executionIssue({
    ...plan,
    checks: undefined,
    executionChecks: [required(bootstrap, "bootstrap"), required(consumer, "consumer"), probe],
  })
  expect(issue).toContain("actual approved integration check")
  expect(issue).toContain("source-specific constraints")
  expect(
    executionIssue({
      ...plan,
      checks: [],
      executionChecks: [
        required(bootstrap, "bootstrap"),
        required(consumer, "consumer"),
        required(integration, "integration"),
      ],
    }),
  ).toContain("actual approved integration check")
  expect(executionIssue(plan)).toBeUndefined()
})
