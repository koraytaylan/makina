import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { executionIssue } from "@makina/core/executionContract.ts"
import { parseExecutionChecks } from "@makina/core/executionParse.ts"
import { verifyPlanningExecution, verifyRepairFeasibility } from "@makina/core/feasibility.ts"
import { runPlanPreflight } from "@makina/core/feasibilityPreflight.ts"
import { runGates } from "@makina/core/gates.ts"
import { gitOk } from "@makina/core/git.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { loadPlan, validatePlan } from "@makina/core/plan.ts"
import { withFrontmatter } from "@makina/core/planFrontmatter.ts"
import { recoverFactoryRun } from "@makina/core/recover.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import {
  EXPECTED_EXECUTION_ROUTES,
  executionChecks,
  FROZEN_ARTIFACT_BYTES,
  fixture,
  LIFECYCLE_TEST_TIMEOUT_MS,
  lifecycleDirectories,
  manifest,
  PREFLIGHT_EVIDENCE,
  REL,
  SLUG,
  savedBlocker,
} from "@makina/core/test/lifecycleFixtures.ts"
import { required } from "@makina/core/test/required.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"

afterEach(() => removeFixtures(lifecycleDirectories.splice(0)))

setDefaultTimeout(LIFECYCLE_TEST_TIMEOUT_MS)

test("host fixture copying cannot grant exact-copy authority to a developer", async () => {
  const { plan } = await fixture()
  const check = {
    ...required(
      required(plan.executionChecks, "plan executionChecks")[1],
      "plan executionChecks 1",
    ),
    operations: ["copy"] as ["copy"],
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
  ).toContain("assign its tasks to an architect")
  expect(
    executionIssue({
      ...plan,
      executionChecks: required(plan.executionChecks, "plan executionChecks").map((entry) => ({
        ...entry,
        operations: undefined,
      })),
    }),
  ).toContain("authoring operations")
  expect(() =>
    parseExecutionChecks([
      {
        name: "invalid",
        tasks: ["bootstrap"],
        role: "architect",
        command: "git diff --check",
        operations: ["unknown"],
      },
    ]),
  ).toThrow("execution operations")
})

test("architect copy actions demonstrate byte-exact large artifact handling without changing the source checkout", async () => {
  const { root } = await fixture()
  const artifact = Buffer.alloc(FROZEN_ARTIFACT_BYTES, "frozen\0artifact\n")
  await writeFile(join(root, REL, "execution/frozen.bin"), artifact)
  const packetPath = join(root, REL, "tasks/0102-consumer.md")
  const command = `cmp -s ${REL}/execution/frozen.bin tests/consumer.test.ts`
  await writeFile(
    packetPath,
    withFrontmatter(await readFile(packetPath, "utf8"), {
      role: "architect",
      checks: JSON.stringify([{ name: "exact-copy", command }]),
    }),
  )
  const checks = executionChecks()
  checks[1] = {
    ...required(checks[1], "checks 1"),
    role: "architect",
    operations: ["copy", "shell"],
    command,
    actions: [
      {
        name: "copy-frozen",
        command: `mkdir -p tests && cp ${REL}/execution/frozen.bin tests/consumer.test.ts`,
        scope: "task",
      },
    ],
    fixtures: required(checks[1], "checks 1").fixtures.filter(
      (entry) => entry.target !== "tests/consumer.test.ts",
    ),
  }
  const plan = await manifest(root, checks)
  expect((await verifyPlanningExecution(root, plan)).join("\n")).toContain("copy-frozen")
  expect(await Bun.file(join(root, "tests/consumer.test.ts")).exists()).toBe(false)
  expect(await Bun.file(join(root, REL, "execution/frozen.bin")).bytes()).toEqual(
    new Uint8Array(artifact),
  )
})

test("planning and repair execute source-specific frozen-policy constraints behind a green runner", async () => {
  const { root } = await fixture()
  const path = join(root, REL, "tasks/0102-consumer.md")
  const task = await readFile(path, "utf8")
  await writeFile(
    path,
    withFrontmatter(task, {
      checks: JSON.stringify([
        { name: "focused", command: "bun test ./tests/consumer.test.ts" },
        { name: "frozen-naming", command: `bun ${REL}/policy.ts` },
      ]),
    }),
  )
  await writeFile(
    join(root, REL, "policy.ts"),
    `const requiredNodeOptions = {bigint:true}; const frozenVocabulary = ['descriptor']; for (const key of Object.keys(requiredNodeOptions)) { if (!frozenVocabulary.includes(key)) throw new Error('Frozen naming policy rejects required Node property: '+key); }`,
  )
  const checks = executionChecks().map((check) => {
    if (check.tasks.includes("consumer")) {
      return {
        ...check,
        constraints: [
          {
            task: "consumer",
            name: "external-property-compatibility",
            sources: [`${REL}/policy.ts`],
            checks: [{ name: "frozen-naming", command: `bun ${REL}/policy.ts` }],
          },
        ],
      }
    }
    return check
  })
  const plan = await manifest(root, checks)
  await runPlanPreflight(plan, root, () => undefined)
  await expect(verifyPlanningExecution(root, plan)).rejects.toThrow(
    "Frozen naming policy rejects required Node property: bigint",
  )
  await expect(
    verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow("Frozen naming policy rejects required Node property: bigint")
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
})

test("legacy execution records remain loadable and lifecycle-recoverable but not implicitly ready", async () => {
  const { root } = await fixture()
  await savedBlocker(root)
  const checks = executionChecks().map(({ operations: _operations, ...check }) => check)
  await manifest(root, checks)
  expect((await validatePlan(join(root, REL))).plan).toBeDefined()
  expect(await recoverFactoryRun(root, SLUG)).toContain("implementation was not started")
  await expect(
    verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow("authoring operations")
})

test("new-plan feasibility does not require future task or full integration implementations", async () => {
  const { root } = await fixture()
  await Promise.all(
    ["0101-bootstrap", "0102-consumer"].map(async (file) => {
      const path = join(root, REL, "tasks", `${file}.md`)
      await writeFile(
        path,
        withFrontmatter(await readFile(path, "utf8"), {
          checks: JSON.stringify([
            { name: "future-product", command: "bun scripts/future-product.ts" },
          ]),
        }),
      )
    }),
  )
  const checks = executionChecks().map((check) => ({
    ...check,
    constraints: check.tasks.map((task) => ({
      task,
      name: "dependency-api-and-runner",
      sources: [`${REL}/execution/probe.ts`],
      checks: [{ name: "baseline-sample", command: check.command }],
    })),
  }))
  await manifest(root, checks)
  const path = join(root, REL, "PLAN.md")
  await writeFile(
    path,
    withFrontmatter(await readFile(path, "utf8"), {
      checks: JSON.stringify([
        { name: "future-integration", command: "bun scripts/future-integration.ts" },
      ]),
    }),
  )
  await commitAll(root, "test: execution contract")
  const plan = await loadPlan(join(root, REL))
  plan.relPath = REL
  expect((await verifyPlanningExecution(root, plan)).join("\n")).toContain("baseline-sample")
  expect(
    await verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).toHaveLength(PREFLIGHT_EVIDENCE + EXPECTED_EXECUTION_ROUTES)
  expect(plan.tasks.every((task) => task.status === "todo")).toBe(true)
  const acceptance = await runGates(required(plan.checks, "plan checks"), root, () => undefined)
  expect(acceptance[0]?.passed).toBe(false)
  expect(acceptance[0]?.output).toContain("future-integration.ts")
})

test("constraint schemas reject absent proofs, unsafe sources and cached evidence", () => {
  const constraint = {
    task: "task",
    name: "API compatibility",
    sources: ["api.ts"],
    checks: [{ name: "proof", command: "bun proof.ts" }],
  }
  const incomplete = "execution constraint requires task, name and executable checks"
  const unsafe = "execution constraint requires safe, nonempty source paths"
  // Entry errors name the failing constraint; the list-level error names the check.
  const check = "execution_checks[0]"
  const first = `${check}.constraints[0]`
  for (const [constraints, message, where] of [
    [[], "execution constraints must be a nonempty list", check],
    [[null], "execution constraint must be an object", first],
    [[{ ...constraint, task: "" }], incomplete, first],
    [[{ ...constraint, sources: [] }], unsafe, first],
    [[{ ...constraint, sources: ["../outside"] }], unsafe, first],
    [[{ ...constraint, checks: undefined }], incomplete, first],
    [[constraint, { ...constraint, name: " " }], incomplete, `${check}.constraints[1]`],
    [
      [{ ...constraint, checks: [{ name: "cached", command: "bun proof.ts", inputs: ["*.ts"] }] }],
      "execution constraint proofs must run uncached",
      first,
    ],
  ] as const) {
    expect(() =>
      parseExecutionChecks([
        {
          name: "route",
          tasks: ["task"],
          role: "developer",
          operations: ["edit"],
          command: "bun environment.ts",
          constraints,
        },
      ]),
    ).toThrow(`${where}: ${message}`)
  }
})
