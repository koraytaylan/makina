import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { executionIssue } from "@makina/core/executionContract.ts"
import { parseExecutionChecks } from "@makina/core/executionParse.ts"
import { runExecutionChecks } from "@makina/core/executionWitness.ts"
import { verifyRepairFeasibility } from "@makina/core/feasibility.ts"
import { runPlanPreflight } from "@makina/core/feasibilityPreflight.ts"
import { gitOk } from "@makina/core/git.ts"
import { EXECUTABLE_MODE, removeFixtures } from "@makina/core/test/execution.ts"
import {
  EXPECTED_EXECUTION_ROUTES,
  fixture,
  INITIAL,
  LIFECYCLE_TEST_TIMEOUT_MS,
  lifecycleDirectories,
  manifest,
  PREFLIGHT_EVIDENCE,
  PROBE,
  REL,
  SLUG,
} from "@makina/core/test/lifecycleFixtures.ts"
import { required } from "@makina/core/test/required.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"

afterEach(() => removeFixtures(lifecycleDirectories.splice(0)))

setDefaultTimeout(LIFECYCLE_TEST_TIMEOUT_MS)
const SETUP_LINE = /^setup_checks:.*\n/mu

test("repair proves bootstrap, sibling worktree setup and integration without retaining artifacts", async () => {
  const { root, plan } = await fixture()
  expect(executionIssue(plan)).toBeUndefined()
  const evidence = await verifyRepairFeasibility(root, SLUG, {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
  })
  expect(evidence).toHaveLength(PREFLIGHT_EVIDENCE + EXPECTED_EXECUTION_ROUTES)
  expect(evidence[0]).toStartWith(`Preflight '${SLUG}'`)
  expect(evidence[0]).toContain("gate 'baseline' (git diff --check) -> exit 0")
  expect(evidence.join("\n")).toContain("architect")
  expect(evidence.join("\n")).toContain("developer")
  expect(await Bun.file(join(root, "bun.lock")).exists()).toBe(false)
  expect(await Bun.file(join(root, "node_modules/fixture-dependency/index.js")).exists()).toBe(
    false,
  )
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
  expect(await gitOk(root, ["worktree", "list", "--porcelain"])).not.toContain("/lifecycle\n")
})

test("green baseline and warm dependencies cannot hide missing preparation in a fresh worktree", async () => {
  const { root } = await fixture()
  const task = join(root, REL, "tasks/0102-consumer.md")
  await writeFile(task, (await readFile(task, "utf8")).replace(SETUP_LINE, ""))
  const plan = await manifest(root)
  await runPlanPreflight(plan, root, () => undefined)
  await mkdir(join(root, "node_modules/fixture-dependency"), { recursive: true })
  await writeFile(
    join(root, "node_modules/fixture-dependency/package.json"),
    '{"type":"module","exports":"./index.js"}',
  )
  await writeFile(join(root, "node_modules/fixture-dependency/index.js"), "export const ready = 42")
  await expect(
    verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow("fixture-dependency")
})

test("execution witnesses do not borrow hidden setup from machine-local checkout hooks", async () => {
  const { root } = await fixture()
  await writeFile(
    join(root, REL, "execution/probe.ts"),
    `${PROBE}\nif (await Bun.file('.makina/automatic-hook').exists()) throw new Error('hidden setup ran');`,
  )
  const plan = await manifest(root)
  const hook = join(root, ".git/hooks/post-checkout")
  await mkdir(join(root, ".git/hooks"), { recursive: true })
  await writeFile(hook, "#!/bin/sh\nmkdir -p .makina\nprintf marker > .makina/automatic-hook\n")
  await chmod(hook, EXECUTABLE_MODE)
  await gitOk(root, ["config", "core.hooksPath", join(root, ".git/hooks")])
  expect(await runExecutionChecks(root, plan, () => undefined)).toHaveLength(
    EXPECTED_EXECUTION_ROUTES,
  )
})

test("execution contracts cover every task and integration with matching roles and setup", async () => {
  const { plan } = await fixture()
  const checks = required(plan.executionChecks, "plan executionChecks")
  expect(executionIssue({ ...plan, executionChecks: undefined })).toContain("execution_checks")
  expect(executionIssue({ ...plan, executionChecks: checks.slice(0, 1) })).toContain("consumer")
  expect(executionIssue({ ...plan, executionChecks: checks.slice(0, -1) })).toContain(
    "$integration",
  )
  expect(
    executionIssue({ ...plan, tasks: plan.tasks.map((task) => ({ ...task, role: "developer" })) }),
  ).toContain("implementation role")
  expect(() =>
    parseExecutionChecks([
      {
        name: "bad",
        command: "git diff --check",
        tasks: ["bootstrap"],
        role: "developer",
        actions: [INITIAL],
      },
    ]),
  ).toThrow("architect")
  const unique = "execution check tasks must be a nonempty list of unique task ids"
  const unsafe = "execution fixtures require safe source/target paths outside Git and factory state"
  const fixtureTo = (target: string) => ({ source: `${REL}/execution/probe.ts`, target })
  const base = { name: "bad", command: "git diff --check", tasks: ["bootstrap"], role: "architect" }
  // Entry errors name the failing fixture; list-level errors name the check.
  const check = "execution_checks[0]"
  const first = `${check}.fixtures[0]`
  for (const [fields, message, where] of [
    [{ tasks: [] }, unique, check],
    [{ tasks: ["x", "x"] }, unique, check],
    [{ role: "reviewer" }, "execution check role must be developer or architect", check],
    [{ inputs: ["*.ts"] }, "execution witnesses and actions must run uncached", check],
    [{ fixtures: [{ source: "../outside", target: "package.json" }] }, unsafe, first],
    [{ fixtures: [fixtureTo(".git/config")] }, unsafe, first],
    [{ fixtures: [fixtureTo("vendor/.git/hooks/post-checkout")] }, unsafe, first],
    [{ fixtures: [fixtureTo(".makina/factory.toml")] }, unsafe, first],
    [{ fixtures: [fixtureTo("a.ts"), fixtureTo(".git/config")] }, unsafe, `${check}.fixtures[1]`],
    [
      { fixtures: [fixtureTo("a.ts"), fixtureTo("a.ts")] },
      "execution fixtures have duplicate targets",
      check,
    ],
  ] as const) {
    expect(() => parseExecutionChecks([{ ...base, ...fields }])).toThrow(`${where}: ${message}`)
  }
  // Lifecycle scratch is the only factory-state location fixtures may seed.
  expect(
    parseExecutionChecks([{ ...base, fixtures: [fixtureTo(".makina/lifecycle/probe.ts")] }])?.[0]
      ?.fixtures,
  ).toEqual([fixtureTo(".makina/lifecycle/probe.ts")])
})
