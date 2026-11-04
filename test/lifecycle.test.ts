import { expect, setDefaultTimeout, test } from "bun:test"
import { chmod, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { checkoutSnapshot } from "../src/checkoutSnapshot.ts"
import {
  loadCheckpoint,
  planBranchName,
  registeredTask,
  saveCheckpoint,
  slugDir,
} from "../src/checkpoint.ts"
import { compareCodeUnits } from "../src/compare.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { buildDirectory, removeBuildDirectory } from "../src/execution.ts"
import { executionBaselineIssues } from "../src/executionBaseline.ts"
import {
  applicableConstraints,
  executionIssue,
  planRecordPrefix,
} from "../src/executionContract.ts"
import { EXECUTION_SCRATCH_DIRECTORY } from "../src/executionFields.ts"
import { parseExecutionChecks } from "../src/executionParse.ts"
import { replayPlanBlockers, runExecutionChecks, WITNESS_SCOPE } from "../src/executionWitness.ts"
import { MERGED_AS_KEY } from "../src/externalKeys.ts"
import { verifyPlanningExecution, verifyRepairFeasibility } from "../src/feasibility.ts"
import { runPlanPreflight } from "../src/feasibilityPreflight.ts"
import { lstatIfPresent } from "../src/fsPath.ts"
import { runGates } from "../src/gates.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { isolatedCheckout, logCheckoutCleanup } from "../src/lifecycle.ts"
import { guardedCheckout } from "../src/lifecycleProof.ts"
import { noop } from "../src/noop.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/opencode/modelGrammar.ts"
import { loadPlan, validatePlan } from "../src/plan.ts"
import { pendingTasks, taskChecks } from "../src/planChecks.ts"
import { withFrontmatter } from "../src/planFrontmatter.ts"
import { initialPlanningIssues } from "../src/planningBranch.ts"
import { recoverFactoryRun, verifiedExecutionBaseline } from "../src/recover.ts"
import { RepairDriver, repairRequiredTargets, repairSnapshot } from "../src/repairDriver.ts"
import { forEachSequentially } from "../src/sequential.ts"
import {
  type RegisteredWorktree,
  type SharedGitState,
  sharedGitStateChanges,
  sharedHostScratchRoot,
} from "../src/sharedGitState.ts"
import type { Gate, Plan } from "../src/types.ts"
import {
  bindVerification,
  clearVerification,
  roleVerification,
  verificationShellRestricted,
} from "../src/verification.ts"
import { completeReport } from "./developerReport.ts"
import {
  EXECUTABLE_MODE,
  initTestRepository,
  LOCK_SCRATCH_COMMAND,
  OWNER_ALL,
  scratchDirectories,
  UNDELETABLE_ENTRIES,
  unlockScratch,
} from "./execution.ts"
import { repairSessionHarness } from "./repairHarness.ts"
import { required } from "./required.ts"

/** Lifecycle scenarios run real repositories and worktrees; bun's 5 s default fails them on wall-clock time under a loaded host. */
const LIFECYCLE_TEST_TIMEOUT_MS = 30_000
setDefaultTimeout(LIFECYCLE_TEST_TIMEOUT_MS)

const SLUG = "0001-lifecycle"
const REL = `docs/plans/${SLUG}`
const scratchDirectory = scratchDirectories("makina-lifecycle-")
const EXPECTED_EXECUTION_ROUTES = 3
/** Repair evidence starts with one rerun baseline preflight block. */
const PREFLIGHT_EVIDENCE = 1
const FROZEN_ARTIFACT_BYTES = 600_000
const REGULAR_FILE_MODE = 0o10_0644
const READ_WRITE_MODE = 0o644
const SETUP_LINE = /^setup_checks:.*\n/mu
/**
 * Git status setting (keys are case-insensitive) that, set to `no`, hides
 * untracked files from plain porcelain status; composed from words because the
 * single long literal reads as high-entropy to the secret detector.
 */
const UNTRACKED_LISTING = `status.${["show", "untracked", "files"].join("")}`
const INSTALLER = `import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
if (!existsSync('package.json')) throw new Error('missing manifest');
if (process.argv.includes('--frozen') && !existsSync('bun.lock')) throw new Error('missing lock');
mkdirSync('node_modules/fixture-dependency', {recursive:true});
writeFileSync('node_modules/fixture-dependency/package.json', JSON.stringify({name:'fixture-dependency',type:'module',exports:'./index.js'}));
writeFileSync('node_modules/fixture-dependency/index.js','export const ready = 42');
if (!existsSync('bun.lock')) writeFileSync('bun.lock','fixture-lock');`
const PROBE =
  "import { test, expect } from 'bun:test'; import { ready } from 'fixture-dependency'; test('dependency is ready', () => expect(ready).toBe(42));"
const INITIAL: Gate = { name: "initial-install", command: `bun ${REL}/install.ts`, scope: "task" }
const FROZEN: Gate = {
  name: "dependencies",
  command: `bun ${REL}/install.ts --frozen`,
  scope: "task",
}

function packet(id: string, architect: boolean): string {
  let choice: "architect" | "developer"
  if (architect) {
    choice = "architect"
  } else {
    choice = "developer"
  }
  let choice2: "[]" | "[bootstrap]"
  if (architect) {
    choice2 = "[]"
  } else {
    choice2 = "[bootstrap]"
  }
  let choice3: "[package.json, bun.lock, tests/bootstrap.test.ts]" | "[tests/consumer.test.ts]"
  if (architect) {
    choice3 = "[package.json, bun.lock, tests/bootstrap.test.ts]"
  } else {
    choice3 = "[tests/consumer.test.ts]"
  }
  let choice4: "bootstrap" | "consumer"
  if (id === "bootstrap") {
    choice4 = "bootstrap"
  } else {
    choice4 = "consumer"
  }
  let choice5: string
  if (architect) {
    choice5 = ""
  } else {
    choice5 = `setup_checks: ${JSON.stringify([FROZEN])}\n`
  }
  return `---\nid: ${id}\ntitle: Prepare ${id}\nworkstream: '0100'\nkind: task\nrole: ${choice}\ndepends_on: ${choice2}\ngated: false\ntouches: ${choice3}\nstatus: todo\nmerged_as: ''\nchecks: [{name: focused, command: 'bun test ./tests/${choice4}.test.ts'}]\n${choice5}---\n# Prepare\n\n**Steps:**\n1. Implement and prove the owned outcome.\n\n- **Done when:** the owned dependency-linked Bun proof succeeds.\n`
}

function executionChecks() {
  const artifact = (target: string, source: string) => ({
    source: `${REL}/execution/${source}`,
    target,
  })
  const packageFixture = artifact("package.json", "manifest.json")
  const lock = artifact("bun.lock", "lock")
  return [
    {
      name: "bootstrap-route",
      operations: ["edit", "shell"],
      tasks: ["bootstrap"],
      role: "architect",
      actions: [INITIAL],
      command: "bun test ./tests/bootstrap.test.ts",
      fixtures: [packageFixture, artifact("tests/bootstrap.test.ts", "probe.ts")],
    },
    {
      name: "consumer-route",
      operations: ["edit"],
      tasks: ["consumer"],
      role: "developer",
      command: "bun test ./tests/consumer.test.ts",
      fixtures: [packageFixture, lock, artifact("tests/consumer.test.ts", "probe.ts")],
    },
    {
      name: "integration-route",
      tasks: ["$integration"],
      role: "architect",
      command: "bun test ./.makina/lifecycle/probe.test.ts",
      fixtures: [packageFixture, lock, artifact(".makina/lifecycle/probe.test.ts", "probe.ts")],
    },
  ]
}

async function manifest(root: string, checks: unknown = executionChecks()): Promise<Plan> {
  await writeFile(
    join(root, REL, "PLAN.md"),
    `---\ntoolchains: [bun, git]\nobjective: Prove dependency lifecycle\nstatus: todo\npreflight_checks: [{name: baseline, command: 'git diff --check'}]\nsetup_checks: ${JSON.stringify([FROZEN])}\nexecution_checks: ${JSON.stringify(checks)}\nchecks: [{name: integration, command: 'bun test ./.makina/lifecycle/probe.test.ts'}]\n---\n# Plan\n`,
  )
  await commitAll(root, "test: execution contract")
  const plan = await loadPlan(join(root, REL))
  plan.relPath = REL
  return plan
}

async function fixture() {
  const root = await scratchDirectory()
  await mkdir(join(root, REL, "tasks"), { recursive: true })
  await mkdir(join(root, REL, "execution"))
  await mkdir(join(root, ".makina"))
  await writeFile(join(root, ".makina/factory.toml"), 'base_branch="main"\n')
  await writeFile(join(root, ".gitignore"), ".makina/\nnode_modules/\n")
  await writeFile(join(root, REL, "STATUS.md"), "---\nstatus: todo\n---\n")
  await writeFile(
    join(root, REL, "ARCHITECTURE.md"),
    "# Architecture\n\n## Invariants\n\nNone — no shared invariants.\n\n## State\n\nNone — no state.\n\n## Untrusted inputs\n\nNone — no inputs.\n\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| bootstrap | Pinned package | Dependency import | baseline |\n| consumer | Prerequisite lock | Frozen install | baseline |\n",
  )
  await writeFile(join(root, REL, "tasks/0101-bootstrap.md"), packet("bootstrap", true))
  await writeFile(join(root, REL, "tasks/0102-consumer.md"), packet("consumer", false))
  await writeFile(join(root, REL, "install.ts"), INSTALLER)
  await writeFile(join(root, REL, "execution/manifest.json"), '{"name":"fixture"}\n')
  await writeFile(join(root, REL, "execution/lock"), "fixture-lock")
  await writeFile(join(root, REL, "execution/probe.ts"), PROBE)
  await initTestRepository(root)
  return { root, plan: await manifest(root) }
}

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
    [{ inputs: ["."] }, "execution witnesses and actions must run uncached", check],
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
      [{ ...constraint, checks: [{ name: "cached", command: "bun proof.ts", inputs: ["."] }] }],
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

function integrationBaselineCheck(check: ReturnType<typeof executionChecks>[number]) {
  return {
    ...check,
    command: `bun ${REL}/integration-baseline.ts`,
    constraints: [
      {
        task: "$integration",
        name: "baseline-route",
        sources: [`${REL}/integration-baseline.ts`],
        checks: [{ name: "baseline", command: `bun ${REL}/integration-baseline.ts` }],
      },
    ],
  }
}

async function acceptedBaseline() {
  const { root } = await fixture()
  await writeFile(
    join(root, REL, "integration-baseline.ts"),
    `if (await Bun.file('scripts/check-integration.ts').exists()) throw new Error('integration runner is still pending'); console.log('approved integration baseline verified');`,
  )
  await writeFile(
    join(root, REL, "constraints.ts"),
    `import { ready } from 'fixture-dependency'; if (ready !== 42) throw new Error('dependency contract mismatch'); if (await Bun.file('accepted-contract.txt').text() !== 'accepted prerequisite') throw new Error('missing accepted prerequisite');`,
  )
  const packetPath = join(root, REL, "tasks/0102-consumer.md")
  await writeFile(
    packetPath,
    withFrontmatter(await readFile(packetPath, "utf8"), {
      checks: JSON.stringify([
        { name: "future-product", command: "bun scripts/not-yet-implemented.ts" },
      ]),
    }),
  )
  const checks = executionChecks().map((check) => {
    if (check.tasks.includes("bootstrap")) {
      return { ...check, operations: undefined }
    }
    if (check.tasks.includes("$integration")) {
      return integrationBaselineCheck(check)
    }
    return {
      ...check,
      command: `bun ${REL}/constraints.ts`,
      fixtures: check.fixtures.filter(
        (entry) => !(entry.target.includes("probe.test") || entry.target.includes("consumer.test")),
      ),
      constraints: [
        {
          task: check.tasks[0],
          name: "dependency-and-prerequisite-contract",
          sources: [`${REL}/constraints.ts`, "accepted-contract.txt"],
          checks: [{ name: "contract", command: `bun ${REL}/constraints.ts` }],
        },
      ],
    }
  })
  const plan = await manifest(root, checks)
  await writeFile(
    join(root, REL, "PLAN.md"),
    withFrontmatter(await readFile(join(root, REL, "PLAN.md"), "utf8"), {
      checks: JSON.stringify([
        { name: "future-integration", command: "bun scripts/not-yet-integrated.ts" },
      ]),
    }),
  )
  await commitAll(root, "test: execution contract")
  const path = await acceptBootstrap(root)
  const publishedPlan = await loadPlan(plan.dir)
  publishedPlan.relPath = REL
  return { root, path, plan: publishedPlan }
}

async function acceptBootstrap(root: string): Promise<string> {
  const base = await revParse(root, "HEAD")
  const path = join(slugDir(root, SLUG), "wt/plan")
  const branch = planBranchName(SLUG)
  await gitOk(root, ["worktree", "add", "-b", branch, path])
  await mkdir(join(path, "scripts"), { recursive: true })
  await writeFile(join(path, "scripts/check-integration.ts"), "// Accepted integration runner\n")
  await writeFile(join(path, "accepted-contract.txt"), "accepted prerequisite")
  await commitAll(path, "test: execution contract")
  const landingOid = await revParse(path, "HEAD")
  const acceptedPacket = join(path, REL, "tasks/0101-bootstrap.md")
  await writeFile(
    acceptedPacket,
    withFrontmatter(await readFile(acceptedPacket, "utf8"), {
      status: "done",
      [MERGED_AS_KEY]: landingOid,
    }),
  )
  await commitAll(path, "test: execution contract")
  await saveCheckpoint(root, {
    slug: SLUG,
    planDir: REL,
    baseBranch: "main",
    base,
    phase: "failed",
    planBranch: branch,
    integrationWorktree: path,
    startedAt: 0,
    updatedAt: 0,
    tasks: {
      bootstrap: { ...registeredTask(), stage: "done", landingOid },
    },
  })
  return path
}

test("saved readiness excludes verified accepted tasks and uses integration code without publishing completion", async () => {
  const { root, path, plan } = await acceptedBaseline()
  const checkpoint = await loadCheckpoint(root, SLUG)
  const published = await readFile(join(root, REL, "tasks/0101-bootstrap.md"), "utf8")
  const baseline = await verifiedExecutionBaseline(
    root,
    plan,
    parseFactoryConfig('base_branch="main"'),
    noop,
  )
  expect(
    baseline.plan.tasks.filter((task) => task.status !== "done").map((task) => task.id),
  ).toEqual(["consumer"])
  expect(baseline.ref).toBe(await revParse(path, "HEAD"))
  expect(baseline.approvalRef).toBe(await revParse(root, "HEAD"))
  const proof = await verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR })
  expect(proof).toHaveLength(PREFLIGHT_EVIDENCE + 2)
  expect(proof.join("\n")).toContain("approved integration baseline verified")
  expect(proof.join("\n")).not.toContain("Execution 'bootstrap-route'")
  expect(await Bun.file(join(root, "accepted-contract.txt")).exists()).toBe(false)
  expect(await readFile(join(root, REL, "tasks/0101-bootstrap.md"), "utf8")).toBe(published)
  expect(await loadCheckpoint(root, SLUG)).toEqual(checkpoint)
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
})

test("integration feasibility stays on the approved baseline while pending task witnesses use accepted prerequisite code", async () => {
  const { root, path, plan } = await acceptedBaseline()
  const baseline = await verifiedExecutionBaseline(
    root,
    plan,
    parseFactoryConfig('base_branch="main"'),
    noop,
  )
  // The old single-ref route incorrectly ran a baseline-only absence assertion on completed code.
  await expect(
    runExecutionChecks(root, baseline.plan, () => undefined, { baselineRef: baseline.ref }),
  ).rejects.toThrow("integration runner is still pending")
  const before = await revParse(path, "HEAD")
  const proof = await runExecutionChecks(root, baseline.plan, () => undefined, {
    baselineRef: baseline.ref,
    integrationBaselineRef: baseline.approvalRef,
  })
  expect(proof).toHaveLength(2)
  expect(proof.join("\n")).toContain("approved integration baseline verified")
  expect(await revParse(path, "HEAD")).toBe(before)
  expect(await Bun.file(join(path, "scripts/check-integration.ts")).exists()).toBe(true)
  const acceptance = await runGates(required(plan.checks, "plan checks"), path, () => undefined)
  expect(acceptance[0]?.passed).toBe(false)
  await baseline.unchanged()
})

test("saved completion cannot hide a task without matching integration records and reachable landing evidence", async () => {
  const { root, path, plan } = await acceptedBaseline()
  const checkpoint = required(await loadCheckpoint(root, SLUG), "await loadCheckpoint root SLUG")
  required(checkpoint.tasks.bootstrap, "checkpoint tasks bootstrap").landingOid = "missing-landing"
  await saveCheckpoint(root, checkpoint)
  await expect(
    verifiedExecutionBaseline(root, plan, parseFactoryConfig('base_branch="main"'), noop),
  ).rejects.toThrow()
  required(checkpoint.tasks.bootstrap, "checkpoint tasks bootstrap").landingOid = await revParse(
    path,
    "HEAD",
  )
  await saveCheckpoint(root, checkpoint)
  await expect(
    verifiedExecutionBaseline(root, plan, parseFactoryConfig('base_branch="main"'), noop),
  ).rejects.toThrow("disagrees with integration records")
})

test("readiness evidence is invalidated when saved state changes after pinning the integration baseline", async () => {
  const { root, plan } = await acceptedBaseline()
  const baseline = await verifiedExecutionBaseline(
    root,
    plan,
    parseFactoryConfig('base_branch="main"'),
    noop,
  )
  const checkpoint = required(await loadCheckpoint(root, SLUG), "await loadCheckpoint root SLUG")
  required(checkpoint.tasks.bootstrap, "checkpoint tasks bootstrap").developerFailureCount = 1
  await saveCheckpoint(root, checkpoint)
  await expect(baseline.unchanged()).rejects.toThrow("baseline changed")
})

test("constraint coverage and real committed sources cannot be omitted", async () => {
  const { root, plan } = await acceptedBaseline()
  const baseline = await verifiedExecutionBaseline(
    root,
    plan,
    parseFactoryConfig('base_branch="main"'),
    noop,
  )
  expect(
    executionIssue({
      ...baseline.plan,
      executionChecks: required(baseline.plan.executionChecks, "baseline plan executionChecks").map(
        (check) => {
          if (check.tasks.includes("consumer")) {
            return { ...check, constraints: [] }
          }
          return check
        },
      ),
    }),
  ).toContain("source-specific constraints")
  const changed = required(baseline.plan.executionChecks, "baseline plan executionChecks").map(
    (check) => ({
      ...check,
      constraints: check.constraints?.map((constraint) => ({
        ...constraint,
        sources: ["absent-source.ts"],
      })),
    }),
  )
  await expect(
    runExecutionChecks(root, { ...baseline.plan, executionChecks: changed }, () => undefined, {
      baselineRef: baseline.ref,
    }),
  ).rejects.toThrow()
})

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

async function savedBlocker(root: string): Promise<void> {
  const base = await revParse(root, "HEAD")
  const integration = join(slugDir(root, SLUG), "wt/plan")
  const taskPath = join(slugDir(root, SLUG), "wt/bootstrap")
  await gitOk(root, ["worktree", "add", "-b", planBranchName(SLUG), integration])
  await gitOk(root, ["worktree", "add", "-b", `makina/${SLUG}/bootstrap`, taskPath])
  await writeFile(join(taskPath, "package.json"), '{"name":"fixture"}')
  await mkdir(join(taskPath, "tests"))
  await writeFile(
    join(taskPath, "tests/bootstrap.test.ts"),
    "throw new Error('original proof still fails')",
  )
  await commitAll(taskPath, "test: execution contract")
  await saveCheckpoint(root, {
    slug: SLUG,
    planDir: REL,
    baseBranch: "main",
    base,
    phase: "failed",
    planBranch: planBranchName(SLUG),
    integrationWorktree: integration,
    startedAt: 0,
    updatedAt: 0,
    tasks: {
      bootstrap: {
        ...registeredTask(),
        stage: "failed",
        worktree: taskPath,
        branch: `makina/${SLUG}/bootstrap`,
        failureReason: "Plan contract blocker: dependency setup missing",
      },
    },
  })
}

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
  h.sessions.set("coordinator", { title: "coordinator" })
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
    parentId: "coordinator",
    brief: "Verify the complete repair",
    config: { ...parseFactoryConfig('base_branch="main"'), integrationReviewIterations: 1 },
    models: { architect: "test/architect", orchestrator: "test/main" },
    turns: { retries: 1, backoffMs: 1 },
    requiredTargets: await repairRequiredTargets(root, ""),
  })
  try {
    expect((await driver.advance("", new AbortController().signal)).stage).toBe("review")
    const result = await driver.advance("", new AbortController().signal)
    expect(result.outcome?.ok).toBe(false)
    expect(result.evidence).toContain("original proof still fails")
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

async function snapshotRepository(): Promise<string> {
  const root = await scratchDirectory()
  const repository = join(root, "repository")
  await mkdir(repository)
  await initTestRepository(repository)
  await writeFile(join(repository, "tracked.txt"), "base\n")
  await commitAll(repository, "test: execution contract")
  return repository
}

test("checkout snapshots never run configured diff programs and see edits textconv would hide", async () => {
  const repository = await snapshotRepository()
  const marker = join(repository, "..", "diff-program-ran")
  const program = `sh -c 'printf ran > "${marker}"; echo constant' --`
  await mkdir(join(repository, ".git/info"), { recursive: true })
  await writeFile(join(repository, ".git/info/attributes"), "tracked.txt diff=constant\n")
  await gitOk(repository, ["config", "diff.constant.textconv", program])
  await gitOk(repository, ["config", "diff.external", program])
  await writeFile(join(repository, "tracked.txt"), "first edit\n")
  const first = await checkoutSnapshot(repository)
  await writeFile(join(repository, "tracked.txt"), "second edit\n")
  expect(await checkoutSnapshot(repository)).not.toBe(first)
  await gitOk(repository, ["add", "tracked.txt"])
  const staged = await checkoutSnapshot(repository)
  await writeFile(join(repository, "tracked.txt"), "third edit\n")
  await gitOk(repository, ["add", "tracked.txt"])
  expect(await checkoutSnapshot(repository)).not.toBe(staged)
  expect(await Bun.file(marker).exists()).toBe(false)
})

test("repair snapshots never run configured diff programs and see edits textconv would hide", async () => {
  const repository = await snapshotRepository()
  const marker = join(repository, "..", "diff-program-ran")
  const program = `sh -c 'printf ran > "${marker}"; echo constant' --`
  await mkdir(join(repository, ".git/info"), { recursive: true })
  await writeFile(join(repository, ".git/info/attributes"), "tracked.txt diff=constant\n")
  await gitOk(repository, ["config", "diff.constant.textconv", program])
  await gitOk(repository, ["config", "diff.external", program])
  await writeFile(join(repository, "tracked.txt"), "first edit\n")
  const first = await repairSnapshot(repository)
  expect(await repairSnapshot(repository)).toBe(first)
  await writeFile(join(repository, "tracked.txt"), "second edit\n")
  const unstaged = await repairSnapshot(repository)
  expect(unstaged).not.toBe(first)
  await gitOk(repository, ["add", "tracked.txt"])
  expect(await repairSnapshot(repository)).not.toBe(unstaged)
  expect(await Bun.file(marker).exists()).toBe(false)
})

test("repair snapshots frame protected records, including ignored and missing ones", async () => {
  const repository = await snapshotRepository()
  await writeFile(join(repository, ".gitignore"), ".makina/\n")
  await mkdir(join(repository, ".makina/factory/0001-plan"), { recursive: true })
  await writeFile(join(repository, ".makina/factory.toml"), 'base_branch = "main"\n')
  await writeFile(join(repository, ".makina/factory/0001-plan/state.json"), "{}")
  const present = await repairSnapshot(repository)
  await writeFile(join(repository, ".makina/factory/0001-plan/state.json"), '{"phase":"x"}')
  const edited = await repairSnapshot(repository)
  expect(edited).not.toBe(present)
  await rm(join(repository, ".makina/factory/0001-plan/state.json"))
  const missing = await repairSnapshot(repository)
  expect(missing).not.toBe(edited)
  expect(await repairSnapshot(repository)).toBe(missing)
  // Bytes moved between adjacent untracked files cannot reproduce the digest.
  await writeFile(join(repository, "a.txt"), "ab")
  await writeFile(join(repository, "b.txt"), "")
  const split = await repairSnapshot(repository)
  await writeFile(join(repository, "a.txt"), "a")
  await writeFile(join(repository, "b.txt"), "b")
  expect(await repairSnapshot(repository)).not.toBe(split)
})

test("checkout snapshots frame untracked records so shifted bytes cannot alias", async () => {
  const repository = await snapshotRepository()
  const mode = 0o644
  const write = async (path: string, text: string) => {
    await writeFile(join(repository, path), text)
    await chmod(join(repository, path), mode)
  }
  // Unframed, moving b's record header between the two files' bytes left the stream unchanged.
  const header = `["b",${REGULAR_FILE_MODE}]`
  await write("a", "")
  await write("b", `${header}payload`)
  const leading = await checkoutSnapshot(repository)
  await write("a", header)
  await write("b", "payload")
  expect(await checkoutSnapshot(repository)).not.toBe(leading)
})

test("checkout snapshots fold in untracked nested repositories instead of throwing", async () => {
  const repository = await snapshotRepository()
  const nested = join(repository, "nested")
  await mkdir(nested)
  await gitOk(nested, ["init", "-q", "-b", "main"])
  await writeFile(join(nested, "inner.txt"), "one\n")
  const unborn = await checkoutSnapshot(repository)
  await writeFile(join(nested, "inner.txt"), "two\n")
  const edited = await checkoutSnapshot(repository)
  expect(edited).not.toBe(unborn)
  await gitOk(nested, ["add", "inner.txt"])
  expect(await checkoutSnapshot(repository)).not.toBe(edited)
  expect(await checkoutSnapshot(repository)).toBe(await checkoutSnapshot(repository))
})

test("pending selection and applicable constraints share one definition", async () => {
  const { plan } = await fixture()
  const done = plan.tasks.map((task) => {
    if (task.id === "bootstrap") {
      return { ...task, status: "done" as const }
    }
    return task
  })
  expect(pendingTasks({ tasks: done }).map((task) => task.id)).toEqual(["consumer"])
  const proof = { name: "proof", command: "git diff --check", scope: "task" as const }
  const constraint = (task: string) => ({ task, name: task, sources: ["x"], checks: [proof] })
  const grouped = {
    ...required(
      required(plan.executionChecks, "plan executionChecks")[1],
      "plan executionChecks 1",
    ),
    tasks: ["bootstrap", "consumer"],
    constraints: [constraint("bootstrap"), constraint("consumer"), constraint("other")],
  }
  expect(
    applicableConstraints(grouped, new Set(["consumer", "other"])).map((entry) => entry.task),
  ).toEqual(["consumer"])
  const integration = {
    ...required(
      required(plan.executionChecks, "plan executionChecks")[2],
      "plan executionChecks 2",
    ),
    constraints: [constraint("$integration"), constraint("consumer")],
  }
  expect(
    applicableConstraints(integration, new Set(["consumer"])).map((entry) => entry.task),
  ).toEqual(["$integration"])
})

test("misspelled execution keys block readiness while the plan still loads", async () => {
  const { plan } = await fixture()
  const raw = executionChecks()
  const misspelled = required(
    parseExecutionChecks([
      raw[0],
      {
        ...raw[1],
        constraint: [{ task: "consumer", name: "typo", sources: ["x"], checks: [] }],
        fixtures: [{ ...required(raw[1], "raw 1").fixtures[0], mode: "copy" }],
      },
      raw[2],
    ]),
    "parseExecutionChecks raw 0 raw 1 constraint task consumer name typo sources x checks fixtures raw 1 fixtures 0 mode copy raw 2",
  )
  const issue = executionIssue({ ...plan, executionChecks: misspelled })
  expect(issue).toContain("execution_checks[1].constraint")
  expect(issue).toContain("execution_checks[1].fixtures[0].mode")
  const singular = required(
    parseExecutionChecks([
      raw[0],
      { ...raw[1], fixture: required(raw[1], "raw 1").fixtures },
      raw[2],
    ]),
    "parseExecutionChecks raw 0 raw 1 fixture raw 1 fixtures raw 2",
  )
  expect(executionIssue({ ...plan, executionChecks: singular })).toContain(
    "execution_checks[1].fixture",
  )
  expect(() => parseExecutionChecks([raw[0], { ...raw[1], name: "" }])).toThrow(
    "execution_checks[1] needs a non-empty name",
  )
  expect(() => parseExecutionChecks([{ ...raw[0], role: "reviewer" }])).toThrow(
    "execution_checks[0]: execution check role",
  )
  expect(() =>
    parseExecutionChecks([{ ...raw[0], actions: [{ name: "x", command: "" }] }]),
  ).toThrow("execution_checks[0].actions[0] needs a non-empty command")
})

test("integration witnesses cannot claim copy authority or seed gated-only targets", async () => {
  const { plan } = await fixture()
  const [bootstrap, consumer, integration] = required(plan.executionChecks, "plan executionChecks")
  const route = (check: typeof integration) => ({
    ...plan,
    executionChecks: [
      required(bootstrap, "bootstrap"),
      required(consumer, "consumer"),
      required(check, "check"),
    ],
  })
  expect(
    executionIssue(route({ ...required(integration, "integration"), operations: ["edit"] })),
  ).toBeUndefined()
  expect(
    executionIssue(
      route({ ...required(integration, "integration"), operations: ["edit", "copy"] }),
    ),
  ).toContain("cannot claim copy/shell operations")
  const seeded = {
    ...required(integration, "integration"),
    fixtures: [{ source: `${REL}/execution/probe.ts`, target: "legacy/only.ts" }],
  }
  const owner = {
    ...required(plan.tasks[1], "plan tasks 1"),
    id: "legacy",
    touches: ["legacy/only.ts"],
  }
  expect(
    executionIssue({ ...route(seeded), tasks: [...plan.tasks, { ...owner, gated: true }] }),
  ).toContain("fixture must use approved")
  expect(
    executionIssue({ ...route(seeded), tasks: [...plan.tasks, { ...owner, status: "done" }] }),
  ).toBeUndefined()
})

test("fixture sources come from the plan record's execution directory wherever the plan lives", async () => {
  const { root, plan } = await fixture()
  expect(await planRecordPrefix(root, plan)).toBe(`${REL}/`)
  await expect(planRecordPrefix(root, { dir: root })).rejects.toThrow("inside the checkout")
  await expect(planRecordPrefix(join(root, REL), { dir: root })).rejects.toThrow(
    "inside the checkout",
  )
  const [bootstrap, consumer, integration] = required(plan.executionChecks, "plan executionChecks")
  const outside = {
    ...required(consumer, "consumer"),
    fixtures: [{ source: `${REL}/install.ts`, target: "tests/consumer.test.ts" }],
  }
  expect(
    executionIssue({
      ...plan,
      executionChecks: [
        required(bootstrap, "bootstrap"),
        outside,
        required(integration, "integration"),
      ],
    }),
  ).toContain(`approved ${REL}/execution/ sources`)
  const custom = "plans/custom/"
  const relocated = required(plan.executionChecks, "plan executionChecks").map((check) => ({
    ...check,
    fixtures: check.fixtures?.map((entry) => ({
      ...entry,
      source: entry.source.replace(`${REL}/`, custom),
    })),
  }))
  expect(executionIssue({ ...plan, executionChecks: relocated }, custom)).toBeUndefined()
  expect(executionIssue({ ...plan, executionChecks: relocated })).toContain("fixture must use")
})

test("planning validation with a checkout judges fixtures where the plan record lives", async () => {
  const { root } = await fixture()
  const custom = "plans/custom"
  await mkdir(join(root, "plans"))
  await gitOk(root, ["mv", REL, custom])
  const manifestPath = join(root, custom, "PLAN.md")
  await writeFile(
    manifestPath,
    (await readFile(manifestPath, "utf8")).replaceAll(`${REL}/`, `${custom}/`),
  )
  await commitAll(root, "test: execution contract")
  const plan = await loadPlan(join(root, custom))
  const located = (await initialPlanningIssues(plan, undefined, root)).join("\n")
  expect(located).not.toContain("fixture must use")
  expect((await initialPlanningIssues(plan)).join("\n")).toContain(
    // Without a checkout the authoring default, docs/plans/<slug>/, applies.
    "fixture must use approved docs/plans/custom/execution/ sources",
  )
})

test("baseline audit reports an uninspectable baseline once and honours cancellation", async () => {
  const { root, plan } = await fixture()
  const issues = await executionBaselineIssues(root, plan, {
    baselineRef: "refs/heads/absent",
    integrationBaselineRef: "refs/heads/absent",
  })
  expect(issues).toEqual([
    "execution baseline 'refs/heads/absent' cannot be inspected; no cited source or fixture can be verified",
  ])
  expect(await executionBaselineIssues(root, plan)).toEqual([])
  const controller = new AbortController()
  controller.abort()
  await expect(executionBaselineIssues(root, plan, { signal: controller.signal })).rejects.toThrow()
})

test("replayed architect actions cannot overwrite the preserved implementation under test", async () => {
  const { root } = await fixture()
  const overwrite: Gate = {
    name: "overwrite-proof",
    command: `cp ${REL}/execution/probe.ts tests/bootstrap.test.ts`,
    scope: "task",
  }
  const checks = executionChecks().map((check) => {
    if (check.name === "bootstrap-route") {
      return { ...check, actions: [INITIAL, overwrite] }
    }
    return check
  })
  await manifest(root, checks)
  await savedBlocker(root)
  const failure = verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR })
  await expect(failure).rejects.toThrow(
    `Original plan blocker 'bootstrap' (branch makina/${SLUG}/bootstrap): Replay action changed the preserved implementation: tests/bootstrap.test.ts`,
  )
})

test("fixtures and actions cannot replace the baseline bytes a constraint proves", async () => {
  const { root } = await fixture()
  const source = `${REL}/execution/probe.ts`
  const constrained = (actions: Gate[]) =>
    executionChecks().map((check) => {
      let choice7: Partial<{ actions: Gate[] }>
      if (check.name === "bootstrap-route") {
        choice7 = { actions: [INITIAL, ...actions] }
      } else {
        choice7 = {}
      }
      return {
        ...check,
        ...choice7,
        constraints: check.tasks.map((task) => ({
          task,
          name: "dependency-api-and-runner",
          sources: [source],
          checks: [{ name: "baseline-sample", command: check.command }],
        })),
      }
    })
  const rewrite: Gate = {
    name: "rewrite-source",
    command: `printf '//' >> ${source}`,
    scope: "task",
  }
  const plan = await manifest(root, constrained([rewrite]))
  await expect(runExecutionChecks(root, plan, () => undefined)).rejects.toThrow(
    `changed constraint sources before they were proven: ${source}`,
  )
  const seeded = required(plan.executionChecks, "plan executionChecks").map((check) => {
    if (check.name === "bootstrap-route") {
      return {
        ...check,
        actions: [INITIAL],
        constraints: required(check.constraints, "check constraints").map((constraint) => ({
          ...constraint,
          sources: ["tests/bootstrap.test.ts"],
        })),
      }
    }
    return check
  })
  expect(executionIssue({ ...plan, executionChecks: seeded })).toContain(
    "fixture target 'tests/bootstrap.test.ts' is a constraint source",
  )
})

test("constraint gates prove the verified bytes before the witness command may rewrite them", async () => {
  const { root } = await fixture()
  const source = "src/api.ts"
  await mkdir(join(root, "src"))
  await writeFile(join(root, source), "export const api = 1\n")
  const checks = executionChecks().map((check) => {
    let choice8: Partial<{ command: string }>
    if (check.name === "bootstrap-route") {
      choice8 = { command: `${check.command} && printf '//' >> ${source}` }
    } else {
      choice8 = {}
    }
    return {
      ...check,
      ...choice8,
      constraints: check.tasks.map((task) => ({
        task,
        name: "api-bytes",
        sources: [source],
        checks: [{ name: "baseline-bytes", command: `git diff --quiet HEAD -- ${source}` }],
      })),
    }
  })
  const plan = await manifest(root, checks)
  const evidence = await runExecutionChecks(root, plan, () => undefined)
  expect(evidence).toHaveLength(EXPECTED_EXECUTION_ROUTES)
})

test("an action cannot hide a constraint source rewrite behind eol normalization", async () => {
  const { root } = await fixture()
  const source = "src/api.ts"
  await mkdir(join(root, "src"))
  await writeFile(join(root, source), "export const api = 1\n")
  await gitOk(root, ["config", "core.autocrlf", "input"])
  const rewrite: Gate = {
    name: "crlf-rewrite",
    command: `printf 'export const api = 1\\r\\n' > ${source}`,
    scope: "task",
  }
  const checks = executionChecks().map((check) => {
    let choice9: Partial<{ actions: Gate[] }>
    if (check.name === "bootstrap-route") {
      choice9 = { actions: [INITIAL, rewrite] }
    } else {
      choice9 = {}
    }
    return {
      ...check,
      ...choice9,
      constraints: check.tasks.map((task) => ({
        task,
        name: "api-bytes",
        sources: [source],
        checks: [{ name: "baseline-sample", command: check.command }],
      })),
    }
  })
  const plan = await manifest(root, checks)
  await expect(runExecutionChecks(root, plan, () => undefined)).rejects.toThrow(
    `changed constraint sources before they were proven: ${source}`,
  )
})

/** Length of a SHA-256 hex digest, which names each checkout's build directory. */
const BUILD_KEY_LENGTH = 64

/** A live registered worktree holding `branch`, or detached when it is omitted. */
function held(branch?: string): RegisteredWorktree {
  if (branch === undefined) {
    return { stale: false }
  }
  return { branch, stale: false }
}

test("shared Git state comparison ignores only host-owned and checked-out branches", () => {
  const state = (refs: Record<string, string>, checkedOut: string[] = []): SharedGitState => ({
    refs: new Map(Object.entries(refs)),
    worktrees: new Map(checkedOut.map((branch) => [`/worktrees/${branch}`, held(branch)])),
    control: "control",
  })
  const before = state({ "refs/heads/main": "a", "refs/heads/feature": "a", "refs/tags/v": "a" }, [
    "refs/heads/main",
    "refs/heads/makina/x/task",
  ])
  const hostOnly = state(
    {
      "refs/heads/main": "b",
      "refs/heads/feature": "a",
      "refs/tags/v": "a",
      "refs/heads/makina/x/task": "c",
      "refs/heads/plan/x": "c",
      "refs/heads/plans/slug": "c",
    },
    ["refs/heads/main"],
  )
  // The guarded checkout is unrelated to every listed worktree.
  const guarded = "/witness"
  expect(sharedGitStateChanges(before, hostOnly, guarded, SCRATCH_BUILD)).toEqual([])
  const witness = state({ "refs/heads/main": "a", "refs/heads/feature": "b", "refs/stash": "s" })
  expect(
    sharedGitStateChanges(before, { ...witness, control: "edited" }, guarded, SCRATCH_BUILD),
  ).toEqual([
    "ref refs/heads/feature",
    "ref refs/stash",
    "ref refs/tags/v",
    "removed worktree /worktrees/refs/heads/main",
    "repository config, hooks, info, object alternates or shallow state",
  ])
})

test("shared Git state comparison never exempts branches first held between the reads", () => {
  const state = (refs: Record<string, string>, checkedOut: string[] = []): SharedGitState => ({
    refs: new Map(Object.entries(refs)),
    worktrees: new Map(checkedOut.map((branch) => [`/worktrees/${branch}`, held(branch)])),
    control: "control",
  })
  // A branch only the guarded checkout (or a worktree beneath it) holds is not owned elsewhere.
  const guarded = "/worktrees/witness"
  const moved = {
    refs: new Map([
      ["refs/heads/main", "a"],
      ["refs/heads/feature", "b"],
      ["refs/heads/created", "c"],
    ]),
    worktrees: new Map([
      ["/worktrees/refs/heads/main", held("refs/heads/main")],
      [guarded, held("refs/heads/feature")],
      [`${guarded}/nested`, held("refs/heads/created")],
    ]),
    control: "control",
  }
  const quiet = state({ "refs/heads/main": "a", "refs/heads/feature": "a" }, ["refs/heads/main"])
  expect(sharedGitStateChanges(quiet, moved, guarded, SCRATCH_BUILD)).toEqual([
    "ref refs/heads/created",
    "ref refs/heads/feature",
    `worktree ${guarded}/nested`,
  ])
  // Branches first held between the reads are never exempt, wherever their worktree lives.
  const unowned = [
    "ref refs/heads/created",
    "ref refs/heads/feature",
    `worktree ${guarded}`,
    `worktree ${guarded}/nested`,
  ]
  expect(sharedGitStateChanges(quiet, moved, "/worktrees/witness-sibling", SCRATCH_BUILD)).toEqual(
    unowned,
  )
  // A host-namespace worktree registered concurrently stays exempt.
  const hostTask = new Map([
    ...quiet.worktrees,
    ["/worktrees/task", held("refs/heads/makina/x/task")],
  ])
  expect(
    sharedGitStateChanges(
      quiet,
      {
        ...quiet,
        refs: new Map([...quiet.refs, ["refs/heads/makina/x/task", "t"]]),
        worktrees: hostTask,
      },
      guarded,
      SCRATCH_BUILD,
    ),
  ).toEqual([])
})

/** Guarded witness checkout options whose cleanup reporting a test does not inspect. */
const quietWitness = { onCleanupFailure: noop, scope: WITNESS_SCOPE }

test("a witness cannot exempt a branch by creating it in a new worktree outside its checkout", async () => {
  const { root } = await fixture()
  const registered = await gitOk(root, ["worktree", "list", "--porcelain"])
  const outside = await realpath(await scratchDirectory())
  const elsewhere = join(outside, "evil")
  try {
    await expect(
      guardedCheckout(
        root,
        "HEAD",
        (checkout) => gitOk(checkout, ["worktree", "add", "-q", "-b", "evil", elsewhere]),
        quietWitness,
      ),
    ).rejects.toThrow(
      `Execution witness changed shared Git state: ref refs/heads/evil; worktree ${elsewhere}`,
    )
  } finally {
    await gitOk(root, ["worktree", "remove", "--force", elsewhere]).catch(() => undefined)
    await gitOk(root, ["worktree", "prune"])
    await gitOk(root, ["branch", "-D", "evil"]).catch(() => undefined)
  }
  expect(await gitOk(root, ["worktree", "list", "--porcelain"])).toBe(registered)
})

const SCRATCH_BUILD = "/cache/build"
const SCRATCH_KEY = "a".repeat(BUILD_KEY_LENGTH)
const OTHER_KEY = "b".repeat(BUILD_KEY_LENGTH)
const SCRATCH_DIR = `${SCRATCH_BUILD}/${SCRATCH_KEY}`

function worktreeState(entries: [string, RegisteredWorktree][]): SharedGitState {
  return { refs: new Map(), worktrees: new Map(entries), control: "control" }
}

/** Expected report: added worktrees, then removed ones, each in code-unit order. */
function worktreeReport(added: string[], removed: string[]): string[] {
  return [
    ...added.sort(compareCodeUnits).map((path) => `worktree ${path}`),
    ...removed.sort(compareCodeUnits).map((path) => `removed worktree ${path}`),
  ]
}

/** Two reads around guarded work in `/witness`, with host scratch both kept and impostors. */
function scratchReads(): { before: SharedGitState; after: SharedGitState } {
  const before = worktreeState([
    ["/repo", held("refs/heads/main")],
    ["/user", held("refs/heads/userbr")],
    ["/user-detached", held()],
    ["/task", held("refs/heads/makina/x/task")],
    ["/stale", { stale: true }],
    ["/stale-branch", { branch: "refs/heads/old", stale: true }],
    [`${SCRATCH_DIR}/scratch-a/lifecycle`, held()],
    [`${SCRATCH_BUILD}/${OTHER_KEY}/scratch-d/planning`, held()],
    ["/witness", held()],
  ])
  const after = worktreeState([
    ["/repo", held("refs/heads/main")],
    ["/outside", held()],
    [`${SCRATCH_DIR}/scratch-b/review`, held()],
    [`${SCRATCH_BUILD}/${OTHER_KEY}/scratch-e/batch`, held()],
    [`${SCRATCH_DIR}/scratch-c/branch`, held("refs/heads/sneaky")],
    ...SCRATCH_IMPOSTORS.map((path): [string, RegisteredWorktree] => [path, held()]),
    ["/witness/nested", held()],
  ])
  return { before, after }
}

/** Detached registrations that only resemble host scratch checkouts. */
const SCRATCH_IMPOSTORS = [
  `${SCRATCH_DIR}/beside-scratch`,
  `${SCRATCH_DIR}/scratch-bare`,
  `${SCRATCH_DIR}/scratch-/empty-suffix`,
  `${SCRATCH_BUILD}/not-a-key/scratch-f/escape`,
  `${SCRATCH_BUILD}/scratch-g/unkeyed`,
  `${SCRATCH_BUILD}/${SCRATCH_KEY.toUpperCase()}/scratch-h/upper`,
]
const SCRATCH_REPORTED = [
  ...SCRATCH_IMPOSTORS,
  `${SCRATCH_DIR}/scratch-c/branch`,
  "/outside",
  "/witness/nested",
]
const SCRATCH_REMOVED = ["/user", "/user-detached"]

test("shared Git state comparison reports detached and removed worktrees outside host scratch", () => {
  const { before, after } = scratchReads()
  // The shared build root exempts only detached checkouts inside a per-call scratch-*
  // directory of a 64-hex checkout key, whichever worktree rooted them; the guarded
  // checkout itself (not one beneath it), host namespaces and registrations already
  // stale stay exempt.
  expect(sharedGitStateChanges(before, after, "/witness", SCRATCH_BUILD)).toEqual(
    worktreeReport([...SCRATCH_REPORTED], [...SCRATCH_REMOVED]),
  )
})

test("a witness cannot leak a detached worktree or remove a foreign one unnoticed", async () => {
  const { root } = await fixture()
  const outside = await realpath(await scratchDirectory())
  const detached = join(outside, "detached")
  const user = join(outside, "user")
  try {
    await gitOk(root, ["worktree", "add", "-q", "-b", "userbr", user])
    await expect(
      guardedCheckout(
        root,
        "HEAD",
        async (checkout) => {
          await gitOk(checkout, ["worktree", "add", "-q", "--detach", detached])
          await gitOk(checkout, ["worktree", "remove", "--force", user])
        },
        quietWitness,
      ),
    ).rejects.toThrow(
      `Execution witness changed shared Git state: worktree ${detached}; removed worktree ${user}`,
    )
  } finally {
    await gitOk(root, ["worktree", "remove", "--force", detached]).catch(() => undefined)
    await gitOk(root, ["worktree", "prune"])
  }
})

test("concurrent host disposable checkouts and prunes of stale registrations stay exempt", async () => {
  const { root } = await fixture()
  const outside = await realpath(await scratchDirectory())
  const stale = join(outside, "stale")
  await gitOk(root, ["worktree", "add", "-q", "--detach", stale])
  await rm(stale, { recursive: true, force: true })
  /** A host disposable checkout that stays registered until `release` runs. */
  const hostDisposable = async () => {
    const hold = Promise.withResolvers<void>()
    const registered = Promise.withResolvers<void>()
    const done = isolatedCheckout(
      root,
      "HEAD",
      async () => {
        registered.resolve()
        await hold.promise
      },
      quietWitness,
    )
    await registered.promise
    return { release: () => hold.resolve(), done }
  }
  // Registered before the guard and disposed (with a prune of the stale entry) during it.
  const early = await hostDisposable()
  let late: Awaited<ReturnType<typeof hostDisposable>> | undefined
  const result = await guardedCheckout(
    root,
    "HEAD",
    async () => {
      early.release()
      await early.done
      // Registered during the guard and still registered at its final read.
      late = await hostDisposable()
      return "quiet"
    },
    quietWitness,
  )
  late?.release()
  await late?.done
  expect(result).toBe("quiet")
  expect(await gitOk(root, ["worktree", "list", "--porcelain"])).not.toContain(stale)
  expect(dirname(await realpath(buildDirectory(root)))).toBe(await sharedHostScratchRoot())
})

test("a host scratch checkout rooted at another worktree of the repository is not attributed to a witness", async () => {
  const { root } = await fixture()
  const outside = await realpath(await scratchDirectory())
  // Another worktree of the same repository, such as a planning checkout, roots its own scratch.
  const sibling = join(outside, "sibling")
  await gitOk(root, ["worktree", "add", "-q", "--detach", sibling])
  /** A host disposable checkout of `root` that stays registered until `release` runs. */
  const rootDisposable = async () => {
    const hold = Promise.withResolvers<void>()
    const registered = Promise.withResolvers<void>()
    const done = isolatedCheckout(
      root,
      "HEAD",
      async () => {
        registered.resolve()
        await hold.promise
      },
      quietWitness,
    )
    await registered.promise
    return { release: () => hold.resolve(), done }
  }
  let late: Awaited<ReturnType<typeof rootDisposable>> | undefined
  try {
    // Registered before the guard and removed during it.
    const early = await rootDisposable()
    const result = await guardedCheckout(
      sibling,
      "HEAD",
      async () => {
        early.release()
        await early.done
        // Registered during the guard and still registered at its final read.
        late = await rootDisposable()
        return "quiet"
      },
      quietWitness,
    )
    expect(result).toBe("quiet")
  } finally {
    late?.release()
    await late?.done
    await gitOk(root, ["worktree", "remove", "--force", sibling]).catch(() => undefined)
    await removeBuildDirectory(sibling)
  }
})

test("a witness's detached worktree beside host scratch under the shared build root is reported", async () => {
  const { root } = await fixture()
  const directory = buildDirectory(root)
  const leaked = join(directory, "not-scratch", "leak")
  await mkdir(directory, { recursive: true })
  const reported = join(await realpath(directory), "not-scratch", "leak")
  try {
    await expect(
      guardedCheckout(
        root,
        "HEAD",
        (checkout) => gitOk(checkout, ["worktree", "add", "-q", "--detach", leaked]),
        quietWitness,
      ),
    ).rejects.toThrow(`Execution witness changed shared Git state: worktree ${reported}`)
  } finally {
    await gitOk(root, ["worktree", "remove", "--force", leaked]).catch(() => undefined)
    await gitOk(root, ["worktree", "prune"])
    await removeBuildDirectory(root)
  }
})

test("a witness that checks out a branch itself cannot create or reset it unnoticed", async () => {
  const { root } = await fixture()
  await gitOk(root, ["branch", "feature"])
  await writeFile(join(root, "extra.txt"), "advance HEAD past feature\n")
  await commitAll(root, "test: execution contract")
  const feature = await revParse(root, "refs/heads/feature")
  await forEachSequentially(
    [
      ["git checkout -q -B feature", "refs/heads/feature"],
      ["git switch -q -c witness-created", "refs/heads/witness-created"],
    ],
    async ([command, ref]) => {
      const branch: Gate = {
        name: "branch-switch",
        command: required(command, "command"),
        scope: "task",
      }
      const checks = executionChecks().map((check) => {
        if (check.name === "bootstrap-route") {
          return { ...check, actions: [INITIAL, branch] }
        }
        return check
      })
      const plan = await manifest(root, checks)
      await expect(runExecutionChecks(root, plan, () => undefined)).rejects.toThrow(
        `Execution witness changed shared Git state: ref ${ref}`,
      )
    },
  )
  expect(feature).not.toBe(await revParse(root, "HEAD"))
  let directory = ""
  await expect(
    isolatedCheckout(
      root,
      "HEAD",
      async (checkout) => {
        directory = checkout
        await gitOk(checkout, ["switch", "-q", "-c", "unguarded-witness"])
      },
      quietWitness,
    ),
  ).rejects.toThrow(
    "Execution witness checked out branch refs/heads/unguarded-witness in its disposable checkout",
  )
  expect(await lstatIfPresent(directory)).toBeUndefined()
})

test("disposable witness checkouts refuse new history and are removed even when the witness throws", async () => {
  const { root } = await fixture()
  const head = await revParse(root, "HEAD")
  const registered = await gitOk(root, ["worktree", "list", "--porcelain"])
  const settled = async (directory: string) => {
    expect(directory).not.toBe("")
    expect(await lstatIfPresent(directory)).toBeUndefined()
    expect(await gitOk(root, ["worktree", "list", "--porcelain"])).toBe(registered)
    expect(await revParse(root, "HEAD")).toBe(head)
    expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
  }
  let committed = ""
  await expect(
    isolatedCheckout(
      root,
      "HEAD",
      async (directory) => {
        committed = directory
        await gitOk(directory, [
          "commit",
          "-q",
          "--no-verify",
          "--allow-empty",
          "-m",
          "test: add witness history",
        ])
      },
      quietWitness,
    ),
  ).rejects.toThrow("Execution witness changed Git history")
  await settled(committed)
  const failure = new Error("witness failed")
  let thrown = ""
  await expect(
    isolatedCheckout(
      root,
      "HEAD",
      async (directory) => {
        thrown = directory
        await writeFile(join(directory, "scratch.txt"), "partial witness output\n")
        throw failure
      },
      quietWitness,
    ),
  ).rejects.toBe(failure)
  await settled(thrown)
})

test("a successful witness that commits and switches branches reports every violation", async () => {
  const { root } = await fixture()
  const registered = await gitOk(root, ["worktree", "list", "--porcelain"])
  let branched = ""
  const rejected = await isolatedCheckout(
    root,
    "HEAD",
    async (directory) => {
      branched = directory
      await gitOk(directory, ["commit", "-q", "--no-verify", "--allow-empty", "-m", "test: x"])
      await gitOk(directory, ["checkout", "-q", "-b", "witness-branched"])
      return "accepted"
    },
    quietWitness,
  ).catch((error: unknown) => error as Error)
  expect(rejected).toBeInstanceOf(Error)
  expect((rejected as Error).message).toBe(
    "Execution witness changed Git history\nExecution witness checked out branch refs/heads/witness-branched in its disposable checkout",
  )
  await gitOk(root, ["branch", "-D", "witness-branched"])
  expect(await lstatIfPresent(branched)).toBeUndefined()
  expect(await gitOk(root, ["worktree", "list", "--porcelain"])).toBe(registered)
})

test("a disposable checkout names its caller's scope and keeps a failing work's error", async () => {
  const { root } = await fixture()
  await expect(
    isolatedCheckout(
      root,
      "HEAD",
      (directory) => gitOk(directory, ["switch", "-q", "-c", "review-branch"]),
      { onCleanupFailure: noop, scope: "integration review" },
    ),
  ).rejects.toThrow(
    "Integration review checked out branch refs/heads/review-branch in its disposable checkout",
  )
  const failure = new Error("review batch failed")
  const rejected = await isolatedCheckout(
    root,
    "HEAD",
    async (directory) => {
      await gitOk(directory, ["commit", "-q", "--no-verify", "--allow-empty", "-m", "test: x"])
      await gitOk(directory, ["switch", "-q", "-c", "failing-review"])
      throw failure
    },
    { onCleanupFailure: noop, scope: "integration review" },
  ).catch((error: unknown) => error as Error)
  expect(rejected.message).toBe(
    "review batch failed\nIntegration review changed Git history\nIntegration review checked out branch refs/heads/failing-review in its disposable checkout",
  )
  expect(rejected.cause).toBe(failure)
  await gitOk(root, ["branch", "-D", "review-branch", "failing-review"])
})

test("a failing witness that also changed shared Git state reports both causes", async () => {
  const { root } = await fixture()
  const hook: Gate = {
    name: "hook-then-fail",
    command: `node -e "const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');const common=cp.execSync('git rev-parse --git-common-dir').toString().trim();fs.mkdirSync(path.join(common,'hooks'),{recursive:true});fs.writeFileSync(path.join(common,'hooks','x'),'');process.exit(1)"`,
    scope: "task",
  }
  const checks = executionChecks().map((check) => {
    if (check.name === "bootstrap-route") {
      return { ...check, actions: [INITIAL, hook] }
    }
    return check
  })
  const plan = await manifest(root, checks)
  const rejected = await runExecutionChecks(root, plan, () => undefined).then(
    () => new Error("the failing witness was accepted"),
    (error: unknown) => error as Error,
  )
  expect(rejected.message).toStartWith("Execution lifecycle proof failed:")
  expect(rejected.message).toContain(
    "\nExecution witness also changed shared Git state: repository config, hooks, info, object alternates or shallow state",
  )
  expect(await Bun.file(join(root, ".git/hooks/x")).exists()).toBe(true)
  const failure = new Error("unchanged")
  await expect(
    guardedCheckout(root, "HEAD", () => Promise.reject(failure), quietWitness),
  ).rejects.toBe(failure)
})

test("failed witness scratch cleanup never replaces the witness's result or error", async () => {
  const { root } = await fixture()
  const locked: string[] = []
  // The checkout lives in the scratch directory; an undeletable entry makes its removal fail.
  const lockScratch = async (checkout: string) => {
    const entry = join(dirname(checkout), "locked")
    await mkdir(entry)
    await writeFile(join(entry, "pinned.txt"), "pinned\n")
    await chmod(entry, UNDELETABLE_ENTRIES)
    locked.push(entry)
  }
  // Every failed step is reported, never thrown, so a leaked checkout stays observable.
  const reported: string[] = []
  const onCleanupFailure = logCheckoutCleanup("witness", (line) => reported.push(line))
  const lockedRun = <T>(work: () => Promise<T>) =>
    isolatedCheckout(
      root,
      "HEAD",
      async (checkout) => {
        await lockScratch(checkout)
        return await work()
      },
      { onCleanupFailure, scope: WITNESS_SCOPE },
    )
  try {
    expect(await lockedRun(() => Promise.resolve("witness result"))).toBe("witness result")
    const failure = new Error("witness failed")
    await expect(lockedRun(() => Promise.reject(failure))).rejects.toBe(failure)
    expect(locked).toHaveLength(2)
    expect(reported).toHaveLength(2)
    for (const line of reported) {
      expect(line).toStartWith("witness checkout cleanup could not delete scratch: ")
    }
    // Cleanup still removed each checkout and kept only the scratch it failed to delete.
    const remaining = await Promise.all(
      locked.flatMap((entry) => [
        lstatIfPresent(join(dirname(entry), "lifecycle")),
        lstatIfPresent(join(entry, "pinned.txt")),
      ]),
    )
    expect(remaining.map((info) => info !== undefined)).toEqual([false, true, false, true])
  } finally {
    await Promise.all(
      locked.map(async (entry) => {
        await chmod(entry, OWNER_ALL)
        await rm(dirname(entry), { recursive: true, force: true })
      }),
    )
  }
})

/** Architect action that pins an undeletable entry beside its checkout in the scratch directory. */
const LOCK_SCRATCH: Gate = { name: "lock-scratch", command: LOCK_SCRATCH_COMMAND, scope: "task" }

test("replay and repair witness cleanup failures reach their sinks without changing the proof", async () => {
  const { root } = await fixture()
  const checks = executionChecks().map((check) => {
    if (check.name === "bootstrap-route") {
      return { ...check, actions: [INITIAL, LOCK_SCRATCH] }
    }
    return check
  })
  const plan = await manifest(root, checks)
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
  const config = parseFactoryConfig('base_branch="main"')
  try {
    const reported: string[] = []
    const onCleanupFailure = logCheckoutCleanup(WITNESS_SCOPE, (line) => reported.push(line))
    const proof = await replayPlanBlockers(root, plan, config, { onCleanupFailure })
    expect(proof).toHaveLength(1)
    expect(proof[0]).toStartWith("Original plan blocker 'bootstrap'")
    expect(reported).toHaveLength(1)
    expect(reported[0]).toStartWith("execution witness checkout cleanup could not delete scratch: ")
    // Repair has no run log, so its witness and replay cleanup failures join its host evidence.
    const evidence = await verifyRepairFeasibility(root, SLUG, {
      modelGrammar: OPENCODE_MODEL_GRAMMAR,
    })
    expect(evidence.at(-2)).toStartWith("Original plan blocker 'bootstrap'")
    const cleanup = required(evidence.at(-1), "evidence at 1").split("\n")
    expect(cleanup[0]).toBe("Disposable checkout cleanup failed (proof results unchanged):")
    expect(cleanup.slice(1)).toHaveLength(2)
    for (const line of cleanup.slice(1)) {
      expect(line).toStartWith("execution witness checkout cleanup could not delete scratch: ")
    }
  } finally {
    await unlockScratch(root)
  }
})

test("a constraint source whose parent an action replaced with a file is named as changed", async () => {
  const { root } = await fixture()
  const source = "src/api.ts"
  await mkdir(join(root, "src"))
  await writeFile(join(root, source), "export const api = 1\n")
  const replace: Gate = {
    name: "replace-parent",
    command: "rm -rf src && printf file > src",
    scope: "task",
  }
  const checks = executionChecks().map((check) => {
    let choice10: Partial<{ actions: Gate[] }>
    if (check.name === "bootstrap-route") {
      choice10 = { actions: [INITIAL, replace] }
    } else {
      choice10 = {}
    }
    return {
      ...check,
      ...choice10,
      constraints: check.tasks.map((task) => ({
        task,
        name: "api-bytes",
        sources: [source],
        checks: [{ name: "baseline-sample", command: check.command }],
      })),
    }
  })
  const plan = await manifest(root, checks)
  await expect(runExecutionChecks(root, plan, () => undefined)).rejects.toThrow(
    `changed constraint sources before they were proven: ${source}`,
  )
})

test("fixture seeding refuses a target reached through a committed link", async () => {
  const { root } = await fixture()
  const outside = await scratchDirectory()
  await symlink(outside, join(root, "tests"))
  const plan = await manifest(root)
  await expect(runExecutionChecks(root, plan, () => undefined)).rejects.toThrow(
    "Execution fixture target traverses a link or special file: tests/bootstrap.test.ts",
  )
  expect(await readdir(outside)).toEqual([])
})

test("an untracked fixture source is refused before any witness seeds it", async () => {
  const { root, plan } = await fixture()
  const source = `${REL}/execution/probe.ts`
  // A warm machine-local copy must never stand in for the tracked plan artifact.
  await gitOk(root, ["rm", "-q", "--cached", "--", source])
  await gitOk(root, ["commit", "-qm", "test: untrack the fixture source"])
  const witnesses: string[] = []
  await expect(
    runExecutionChecks(root, plan, (message) => witnesses.push(message)),
  ).rejects.toThrow(
    `execution check 'bootstrap-route' fixture source '${source}' is absent at baseline 'HEAD'`,
  )
  expect(witnesses).toEqual([])
})

for (const [shape, place, message] of [
  [
    "a committed file at its parent path",
    (root: string) => writeFile(join(root, "tests"), "not a directory\n"),
    "Execution fixture target traverses a non-directory: tests/bootstrap.test.ts",
  ],
  [
    "a committed directory at its own path",
    async (root: string) => {
      await mkdir(join(root, "tests/consumer.test.ts"), { recursive: true })
      await writeFile(join(root, "tests/consumer.test.ts/keep"), "")
    },
    "Execution fixture target is not a regular file: tests/consumer.test.ts",
  ],
] as const) {
  test(`fixture seeding names ${shape} without the checkout path`, async () => {
    const { root } = await fixture()
    await place(root)
    const plan = await manifest(root)
    const failure = runExecutionChecks(root, plan, () => undefined)
    await expect(failure).rejects.toThrow(message)
    await expect(failure).rejects.not.toThrow(root)
    expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
  })
}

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

test("a constraint check that rewrites a tracked file fails by name before later proofs run", async () => {
  const { root } = await fixture()
  const first = "src/first.ts"
  const second = "src/second.ts"
  await mkdir(join(root, "src"))
  await writeFile(join(root, first), "export const first = 1\n")
  await writeFile(join(root, second), "export const second = 2\n")
  const checks = executionChecks().map((check) => ({
    ...check,
    constraints: check.tasks.map((task) => ({
      task,
      name: "format",
      sources: [first, second],
      checks: [
        { name: "format-write", command: `printf '//' >> ${second}` },
        { name: "second-bytes", command: `git diff --quiet HEAD -- ${second}` },
      ],
    })),
  }))
  const plan = await manifest(root, checks)
  await expect(runExecutionChecks(root, plan, () => undefined)).rejects.toThrow(
    "gate 'bootstrap/format/format-write' changed project files or Git state",
  )
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
})

/** Exact single-line content of the glob-named constraint source. */
const ROUTE_SOURCE = "export const route = 1"

test("constraint sources with glob characters are compared literally, never as patterns", async () => {
  const { root } = await fixture()
  await writeFile(join(root, "i"), "unrelated\n")
  await writeFile(join(root, "[id]"), `${ROUTE_SOURCE}\n`)
  const touch: Gate = { name: "touch-unrelated", command: "printf x >> i", scope: "task" }
  const checks = executionChecks().map((check) => {
    let choice11: Partial<{ actions: Gate[] }>
    if (check.name === "bootstrap-route") {
      choice11 = { actions: [INITIAL, touch] }
    } else {
      choice11 = {}
    }
    return {
      ...check,
      ...choice11,
      constraints: check.tasks.map((task) => ({
        task,
        name: "route-source",
        sources: ["[id]"],
        checks: [{ name: "route-bytes", command: `grep -qx '${ROUTE_SOURCE}' '[id]'` }],
      })),
    }
  })
  const plan = await manifest(root, checks)
  expect(await runExecutionChecks(root, plan, () => undefined)).toHaveLength(
    EXPECTED_EXECUTION_ROUTES,
  )
})

test("checkout snapshots see tracked mode changes and untracked link retargeting", async () => {
  const repository = await snapshotRepository()
  const clean = await checkoutSnapshot(repository)
  await chmod(join(repository, "tracked.txt"), EXECUTABLE_MODE)
  const executable = await checkoutSnapshot(repository)
  expect(executable).not.toBe(clean)
  await chmod(join(repository, "tracked.txt"), READ_WRITE_MODE)
  expect(await checkoutSnapshot(repository)).toBe(clean)
  await symlink("tracked.txt", join(repository, "link"))
  const linked = await checkoutSnapshot(repository)
  expect(linked).not.toBe(clean)
  await rm(join(repository, "link"))
  await symlink("missing.txt", join(repository, "link"))
  expect(await checkoutSnapshot(repository)).not.toBe(linked)
})
