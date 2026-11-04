import { expect, test } from "bun:test"
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, planBranchName, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { runLockIsLive } from "../src/checkpointLock.ts"
import { requestStop } from "../src/checkpointStop.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import { runFactory } from "../src/factory.ts"
import { verifyPlanningExecution, verifyRepairFeasibility } from "../src/feasibility.ts"
import { implementationAdmission, implementationPrecheck } from "../src/feasibilityAdmission.ts"
import { configuredModelIssue, configuredModelRefusal } from "../src/feasibilityModels.ts"
import { runPlanPreflight } from "../src/feasibilityPreflight.ts"
import { feasibilityIssue } from "../src/feasibilitySection.ts"
import { gitOk } from "../src/git.ts"
import { commitAll } from "../src/gitTree.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/opencode/modelGrammar.ts"
import { loadPlan } from "../src/plan.ts"
import { verifyFactoryRunRecovery } from "../src/recover.ts"
import { RepairDriver, repairRequiredTargets } from "../src/repairDriver.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { SHARED_CONTROL_CHANGE } from "../src/sharedGitState.ts"
import {
  initTestRepository,
  LOCK_SCRATCH_COMMAND,
  scratchDirectories,
  unlockScratch,
} from "./execution.ts"
import { repairSessionHarness } from "./repairHarness.ts"
import { required } from "./required.ts"

const scratchDirectory = scratchDirectories("makina-feasibility-")
const SLUG = "0004-target"
const REFUSAL_PREFIX = /^refused: /u
const EXECUTION_LINE = /^execution_checks:.*\n/mu
/** Generous bound for a test whose preflight witness would otherwise sleep far longer. */
const STOPPED_PREFLIGHT_TIMEOUT_MS = 30_000
const WITNESS_POLL_MS = 20
const signal = () => new AbortController().signal
const models = {
  architect: "test/architect",
  reviewer: "test/architect",
  orchestrator: "test/main",
}

async function fixture(command = "git diff --check") {
  const root = await scratchDirectory()
  const path = join(root, "docs/plans", SLUG)
  await mkdir(join(path, "tasks"), { recursive: true })
  await mkdir(join(root, ".makina"))
  await writeFile(join(root, ".gitignore"), ".makina/\n")
  await writeFile(join(root, ".makina/factory.toml"), 'base_branch="main"\n')
  await writeFile(
    join(path, "PLAN.md"),
    `---\ntoolchains: [bun, git]\nobjective: Prove task\nstatus: todo\npreflight_checks: [{name: budget, command: ${JSON.stringify(command)}}]\nexecution_checks: [{name: execution, tasks: [proof], role: developer, operations: [edit], command: "test -f src/proof.ts", fixtures: [{source: "docs/plans/${SLUG}/execution/proof.ts", target: "src/proof.ts"}]}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "git diff --check"}]\nchecks: [{name: group, command: "git diff --check"}]\n---\n# Scope\n`,
  )
  await mkdir(join(path, "execution"))
  await writeFile(join(path, "execution/proof.ts"), "export const proof = true\n")
  await writeFile(join(path, "STATUS.md"), "---\nstatus: todo\n---\nPending\n")
  await writeFile(
    join(path, "ARCHITECTURE.md"),
    "# Architecture\n\n## Invariants\n\nNone — no shared invariants.\n\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| proof | Preserved sidebar 28 and padding 3 | Detail width is terminal minus sidebar minus padding | budget |\n\n## State\n\nNone — no state.\n\n## Untrusted inputs\n\nNone — no input.\n",
  )
  await writeFile(
    join(path, "tasks/0101-proof.md"),
    "---\nid: proof\ntitle: Prove task\nworkstream: '0100'\nkind: task\ndepends_on: []\ngated: false\ntouches: [src/proof.ts]\nstatus: todo\nmerged_as: ''\nchecks: [{name: focused, command: 'test -f src/proof.ts'}]\n---\n# Proof\n\n**Steps:**\n1. Implement the task and its focused proof.\n\n- **Done when:** `test -f src/proof.ts` succeeds.\n",
  )
  await initTestRepository(root)
  await commitAll(root, "test: feasibility fixture")
  return { root, plan: await loadPlan(path) }
}

test("feasibility requires a unique source/witness/check row for every runnable task", async () => {
  const { plan } = await fixture()
  expect(feasibilityIssue(plan)).toBeUndefined()
  expect(
    feasibilityIssue({
      ...plan,
      tasks: [{ ...plan.tasks[0], id: "task" }],
      architecture: plan.architecture.replace("| proof |", "| task |"),
    }),
  ).toBeUndefined()
  expect(
    feasibilityIssue({
      ...plan,
      architecture: plan.architecture.replace(
        "Preserved sidebar 28 and padding 3",
        "Source union A \\| B, sidebar 28",
      ),
    }),
  ).toBeUndefined()
  expect(feasibilityIssue({ ...plan, preflightChecks: undefined })).toContain("preflight_checks")
  expect(
    feasibilityIssue({
      ...plan,
      architecture: plan.architecture.replace("| proof |", "| other |"),
    }),
  ).toContain("cover task 'proof'")
  expect(
    feasibilityIssue({
      ...plan,
      architecture: plan.architecture.replace("| budget |", "| absent |"),
    }),
  ).toContain("unavailable preflight check")
  expect(
    feasibilityIssue({ ...plan, tasks: [...plan.tasks, { ...plan.tasks[0], id: "unstarted" }] }),
  ).toContain("unstarted")
})

test("feasibility rows may omit the trailing pipe and must name tasks of the plan", async () => {
  const { plan } = await fixture()
  const row =
    "| proof | Preserved sidebar 28 and padding 3 | Detail width is terminal minus sidebar minus padding | budget |"
  expect(plan.architecture).toContain(row)
  expect(
    feasibilityIssue({ ...plan, architecture: plan.architecture.replace(row, row.slice(0, -2)) }),
  ).toBeUndefined()
  expect(
    feasibilityIssue({
      ...plan,
      architecture: plan.architecture.replace(row, `${row}\n| retired | Old | Old | budget |`),
    }),
  ).toContain("unknown task 'retired'")
  const done = { ...required(plan.tasks[0], "plan tasks 0"), id: "landed", status: "done" as const }
  expect(
    feasibilityIssue({
      ...plan,
      tasks: [...plan.tasks, done],
      architecture: plan.architecture.replace(row, `${row}\n| landed | Old | Old | budget |`),
    }),
  ).toBeUndefined()
})

test("feasibility reads only the first table, with or without edge pipes", async () => {
  const { plan } = await fixture()
  const table =
    "| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| proof | Preserved sidebar 28 and padding 3 | Detail width is terminal minus sidebar minus padding | budget |\n"
  expect(plan.architecture).toContain(table)
  const replaced = (replacement: string) => ({
    ...plan,
    architecture: plan.architecture.replace(table, replacement),
  })
  // A later table in the section is not a feasibility row, nor is its delimiter row.
  expect(
    feasibilityIssue(replaced(`${table}\n| Resource | Limit |\n|---|---|\n| memory | 1 GiB |\n`)),
  ).toBeUndefined()
  // GFM headers, delimiters and rows may omit both edge pipes; one-dash delimiter cells are valid.
  expect(
    feasibilityIssue(
      replaced(
        "task | constraints and sources | compatibility witness | preflight check\n:- | - | -: | :-:\nproof | Union `A \\| B` | Width fits | `budget`\n",
      ),
    ),
  ).toBeUndefined()
  // Escaped pipes are unescaped, so a check name containing one is matched literally.
  expect(
    feasibilityIssue({
      ...replaced(table.replace("| budget |", "| bud\\|get |")),
      preflightChecks: [{ name: "bud|get", command: "git diff --check" }],
    }),
  ).toBeUndefined()
  // Rows end at the first non-table line, so a later row cannot cover the task.
  expect(
    feasibilityIssue(
      replaced(
        `${table.split("\n").slice(0, 2).join("\n")}\nprose ends the table\n| proof | A | B | budget |\n`,
      ),
    ),
  ).toContain("cover task 'proof'")
  // A thematic break under prose never starts a table.
  expect(feasibilityIssue(replaced("prose\n---\n| proof | A | B | budget |\n"))).toContain(
    "cover task 'proof'",
  )
  // A duplicate row in the first table still fails closed.
  expect(feasibilityIssue(replaced(`${table}| proof | Again | Again | budget |\n`))).toContain(
    "cover task 'proof'",
  )
})

test("a source-backed impossible width budget fails execution, not just document review", async () => {
  const { root, plan } = await fixture("test 24 -ge 31")
  await expect(runPlanPreflight(plan, root, () => undefined)).rejects.toThrow(
    "Plan feasibility failed",
  )
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
})

test("preflight refuses checkout mutation, cancellation and dirty inputs", async () => {
  const { root, plan } = await fixture("touch unexpected.txt")
  await expect(runPlanPreflight(plan, root, () => undefined)).rejects.toThrow(
    "gate 'budget' changed project files or Git state",
  )
  // The mutation happened only in the disposable proof checkout.
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
  await writeFile(join(root, "user.txt"), "preserve me\n")
  await expect(runPlanPreflight(plan, root, () => undefined)).rejects.toThrow("clean checkout")
  const clean = await fixture()
  const controller = new AbortController()
  controller.abort(new Error("cancelled feasibility"))
  await expect(
    runPlanPreflight(clean.plan, clean.root, () => undefined, controller.signal),
  ).rejects.toThrow("cancelled feasibility")
  await runPlanPreflight({ ...clean.plan, preflightChecks: undefined }, clean.root, () => undefined)
})

test("preflight returns its command output as evidence and never borrows warm ignored state", async () => {
  const warm = ".makina/warm-dependency"
  const { root, plan } = await fixture(`test -f ${warm} || printf 'fresh baseline'`)
  const [evidence, ...rest] = await runPlanPreflight(plan, root, () => undefined)
  expect(rest).toEqual([])
  expect(evidence).toStartWith(`Preflight '${SLUG}' (docs/plans/${SLUG}): 1 baseline check(s)`)
  expect(evidence).toContain("fresh baseline")
  const strict = await fixture(`test -f ${warm}`)
  await writeFile(join(strict.root, warm), "installed only on this machine\n")
  expect(await gitOk(strict.root, ["status", "--porcelain"])).toBe("")
  await expect(runPlanPreflight(strict.plan, strict.root, () => undefined)).rejects.toThrow(
    "Plan feasibility failed",
  )
  await expect(
    verifyRepairFeasibility(strict.root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow("Plan feasibility failed")
  expect(
    await runPlanPreflight({ ...plan, preflightChecks: undefined }, root, () => undefined),
  ).toEqual([])
})

test("preflight witnesses always execute instead of reusing a cached proof", async () => {
  const { root, plan } = await fixture()
  const runs = join(root, ".makina/runs.log")
  const cached = {
    ...plan,
    preflightChecks: [
      { name: "budget", command: `printf run >> ${JSON.stringify(runs)}`, inputs: ["docs/**"] },
    ],
  }
  await runPlanPreflight(cached, root, () => undefined)
  await runPlanPreflight(cached, root, () => undefined)
  expect(await readFile(runs, "utf8")).toBe("runrun")
})

test.each([
  ["a tag", "git tag witness-tag", "ref refs/tags/witness-tag"],
  ["a moved branch", "git update-ref refs/heads/side HEAD~0", "ref refs/heads/side"],
  ["a stash", "touch stashed.txt && git add stashed.txt && git stash -q", "ref refs/stash"],
  ["shared config", "git config core.hooksPath /dev/null", SHARED_CONTROL_CHANGE],
  [
    "object alternates",
    'common="$(git rev-parse --path-format=absolute --git-common-dir)" && printf "%s\\n" "$common/objects" >> "$common/objects/info/alternates"',
    SHARED_CONTROL_CHANGE,
  ],
  [
    "a shallow boundary",
    'git rev-parse HEAD >> "$(git rev-parse --path-format=absolute --git-common-dir)/shallow"',
    SHARED_CONTROL_CHANGE,
  ],
])("preflight refuses %s written to the shared repository", async (_kind, command, change) => {
  const { root, plan } = await fixture(command)
  await expect(runPlanPreflight(plan, root, () => undefined)).rejects.toThrow(
    `changed shared Git state: ${change}`,
  )
})

test("preflight violations are named as preflight, not execution witness", async () => {
  const tagged = await fixture("git tag preflight-tag")
  await expect(runPlanPreflight(tagged.plan, tagged.root, () => undefined)).rejects.toThrow(
    "Preflight changed shared Git state: ref refs/tags/preflight-tag",
  )
  const committed = await fixture(
    "git -c user.name=t -c user.email=t@example.invalid commit -q --no-verify --allow-empty -m 'test: preflight history'",
  )
  const rejected = await runPlanPreflight(committed.plan, committed.root, () => undefined).then(
    () => new Error("the history-moving preflight was accepted"),
    (error: unknown) => error as Error,
  )
  // The red gate's own output leads, and the history violation is appended to it.
  expect(rejected.message).toStartWith("Plan feasibility failed before implementation:")
  expect(rejected.message).toContain("\nPreflight changed Git history")
  expect(rejected.message).not.toContain("Execution witness")
})

test("preflight cleanup failures reach planning, repair and admission sinks without changing the proof", async () => {
  const { root, plan } = await fixture(LOCK_SCRATCH_COMMAND)
  const cleanupLine = "preflight checkout cleanup could not delete scratch: "
  try {
    const planning = await verifyPlanningExecution(root, plan)
    expect(planning[0]).toStartWith(`Preflight '${SLUG}'`)
    expect(planning.at(-1)).toStartWith(
      `Disposable checkout cleanup failed (proof results unchanged):\n${cleanupLine}`,
    )
    const repair = await verifyRepairFeasibility(root, SLUG, {
      modelGrammar: OPENCODE_MODEL_GRAMMAR,
    })
    expect(repair[0]).toStartWith(`Preflight '${SLUG}'`)
    expect(repair.at(-1)).toContain(cleanupLine)
    const logged: string[] = []
    const config = parseFactoryConfig('base_branch="main"')
    const outcome = await implementationAdmission(root, plan, config, {
      modelGrammar: OPENCODE_MODEL_GRAMMAR,
      log: (line) => logged.push(line),
    })
    expect(outcome.kind).toBe("ready")
    expect(logged.filter((line) => line.startsWith(cleanupLine))).toHaveLength(1)
  } finally {
    await unlockScratch(root)
  }
})

test("a failed planning or repair proof also names its failed checkout cleanup", async () => {
  const { root, plan } = await fixture(`${LOCK_SCRATCH_COMMAND} && exit 1`)
  const cleanupBlock =
    "\nDisposable checkout cleanup failed (proof results unchanged):\npreflight checkout cleanup could not delete scratch: "
  try {
    const proofs = [
      () => verifyPlanningExecution(root, plan),
      () => verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
    ]
    await forEachSequentially(proofs, async (proof) => {
      const rejected = await proof().then(
        () => new Error("the failing preflight was accepted"),
        (error: unknown) => error as Error,
      )
      // The proof's own failure leads, so callers keep their rejection prefix.
      expect(rejected.message).toStartWith("Plan feasibility failed before implementation:")
      expect(rejected.message).toContain(cleanupBlock)
      expect(rejected.cause).toBeInstanceOf(Error)
      expect((rejected.cause as Error).message).not.toContain(cleanupBlock)
      await unlockScratch(root)
    })
  } finally {
    await unlockScratch(root)
  }
})

test("admission distinguishes refusal from nothing to run by kind, not message text", async () => {
  const { root, plan } = await fixture()
  const config = parseFactoryConfig('base_branch="main"')
  await writeFile(join(root, "user.txt"), "preserve me\n")
  const refused = await implementationAdmission(root, plan, config, {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    log: () => undefined,
  })
  expect(refused).toMatchObject({
    kind: "refused",
    reason: expect.stringContaining("working tree is not clean"),
  })
  await rm(join(root, "user.txt"))
  const done = { ...plan, tasks: plan.tasks.map((task) => ({ ...task, status: "done" as const })) }
  expect(
    await implementationAdmission(root, done, config, {
      modelGrammar: OPENCODE_MODEL_GRAMMAR,
      log: () => undefined,
    }),
  ).toEqual({
    kind: "nothing",
    reason: `nothing to run: every task of ${SLUG} is already done or gated`,
  })
  const logged: string[] = []
  const ready = await implementationAdmission(root, plan, config, {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    log: (line) => logged.push(line),
  })
  expect(ready).toMatchObject({ kind: "ready" })
  // The returned evidence is exactly the preflight and execution blocks, each also logged.
  let evidence: string[]
  if (ready.kind === "ready") {
    ;({ evidence } = ready)
  } else {
    evidence = []
  }
  expect(evidence.map((block) => block.split(" ", 1)[0])).toEqual([
    "Preflight",
    "Execution",
    "Execution",
  ])
  expect(evidence.every((block) => logged.includes(block))).toBe(true)
})

test("only a plan's own defect makes an admission refusal repairable", async () => {
  const { root, plan } = await fixture()
  const config = parseFactoryConfig('base_branch="main"')
  const broad = { ...plan, tasks: plan.tasks.map((task) => ({ ...task, touches: ["src/**"] })) }
  expect(await implementationPrecheck(root, broad, config)).toMatchObject({
    kind: "refused",
    reason: expect.stringContaining("pending tasks exceed the junior-task bounds"),
    repairable: true,
  })
  // The repository's own state is the user's to fix, even when the plan is defective too.
  expect(
    await implementationPrecheck(root, broad, parseFactoryConfig('base_branch="trunk"')),
  ).toMatchObject({ kind: "refused", repairable: false })
  // A pending task without any proof is a witness-stage defect of the plan.
  const unchecked = { ...plan, tasks: plan.tasks.map((task) => ({ ...task, checks: [] })) }
  expect(
    await implementationAdmission(root, unchecked, config, {
      modelGrammar: OPENCODE_MODEL_GRAMMAR,
      log: () => undefined,
    }),
  ).toMatchObject({
    kind: "refused",
    repairable: true,
  })
})

test("the structural precheck refuses, finds nothing, or proceeds without any witness", async () => {
  const { root, plan } = await fixture()
  const config = parseFactoryConfig('base_branch="main"')
  const outside = await scratchDirectory()
  expect(await implementationPrecheck(outside, plan, config)).toMatchObject({
    kind: "refused",
    reason: expect.stringContaining(`refused: ${outside} is not a git repository`),
  })
  expect(
    await implementationPrecheck(root, plan, parseFactoryConfig('base_branch="trunk"')),
  ).toMatchObject({ kind: "refused", reason: expect.stringContaining("base_branch is 'trunk'") })
  await writeFile(join(root, "user.txt"), "preserve me\n")
  expect(await implementationPrecheck(root, plan, config)).toMatchObject({
    kind: "refused",
    reason: expect.stringContaining("working tree is not clean"),
    repairable: false,
  })
  await rm(join(root, "user.txt"))
  const done = { ...plan, tasks: plan.tasks.map((task) => ({ ...task, status: "done" as const })) }
  expect(await implementationPrecheck(root, done, config)).toMatchObject({ kind: "nothing" })
  expect(await implementationPrecheck(root, plan, config)).toEqual({
    kind: "proceed",
    saved: undefined,
  })
})

test("a configured model issue names the first missing role in role order and skips unset roles", async () => {
  const config = parseFactoryConfig(
    [
      'base_branch = "main"',
      "[models]",
      'reviewer = "test/missing-reviewer"',
      'developer = "test/missing-developer"',
      'orchestrator = "test/present"',
    ].join("\n"),
  )
  const lookups: string[] = []
  const modelExists = (model: string, root: string) => {
    lookups.push(`${model} in ${root}`)
    return Promise.resolve(model === "test/present")
  }
  expect(
    await configuredModelIssue("/repository", config, {
      grammar: OPENCODE_MODEL_GRAMMAR,
      modelExists,
    }),
  ).toBe(configuredModelRefusal("developer", "test/missing-developer", OPENCODE_MODEL_GRAMMAR))
  // Every configured role is looked up exactly once; unset roles never are.
  const expected = [
    "test/missing-developer in /repository",
    "test/missing-reviewer in /repository",
    "test/present in /repository",
  ]
  expect(lookups).toHaveLength(expected.length)
  expect(new Set(lookups)).toEqual(new Set(expected))
  expect(
    await configuredModelIssue("/repository", config, { grammar: OPENCODE_MODEL_GRAMMAR }),
  ).toBeUndefined()
  expect(
    await configuredModelIssue("/repository", config, {
      grammar: OPENCODE_MODEL_GRAMMAR,
      modelExists: () => Promise.resolve(true),
    }),
  ).toBeUndefined()
})

test("admission checks the cheap structure before configured models, then refuses a missing model", async () => {
  const { root, plan } = await fixture()
  const config = parseFactoryConfig(
    ['base_branch = "main"', "[models]", 'reviewer = "test/missing"'].join("\n"),
  )
  const lookups: string[] = []
  const modelExists = (model: string) => {
    lookups.push(model)
    return Promise.resolve(false)
  }
  await writeFile(join(root, "user.txt"), "preserve me\n")
  expect(
    await implementationAdmission(root, plan, config, {
      modelGrammar: OPENCODE_MODEL_GRAMMAR,
      log: () => undefined,
      modelExists,
    }),
  ).toMatchObject({ kind: "refused", reason: expect.stringContaining("working tree is not clean") })
  expect(lookups).toEqual([])
  await rm(join(root, "user.txt"))
  const logged: string[] = []
  expect(
    await implementationAdmission(root, plan, config, {
      modelGrammar: OPENCODE_MODEL_GRAMMAR,
      log: (line) => logged.push(line),
      modelExists,
    }),
  ).toEqual({
    kind: "refused",
    reason: configuredModelRefusal("reviewer", "test/missing", OPENCODE_MODEL_GRAMMAR),
    repairable: false,
  })
  expect(lookups).toEqual(["test/missing"])
  // The model refusal precedes every witness.
  expect(logged).toEqual([])
  expect(configuredModelRefusal("reviewer", "test/missing", OPENCODE_MODEL_GRAMMAR)).toBe(
    'refused: factory.toml models.reviewer = "test/missing" is not an available model in this opencode — fix or remove it; the factory never substitutes a model on its own',
  )
})

async function savedRun(root: string) {
  const base = await gitOk(root, ["rev-parse", "HEAD"])
  const integrationWorktree = join(slugDir(root, SLUG), "wt/plan")
  const planBranch = planBranchName(SLUG)
  await gitOk(root, ["worktree", "add", "-b", planBranch, integrationWorktree, "HEAD"])
  await saveCheckpoint(root, {
    slug: SLUG,
    planDir: `docs/plans/${SLUG}`,
    baseBranch: "main",
    base: base.trim(),
    phase: "failed",
    planBranch,
    integrationWorktree,
    startedAt: 0,
    updatedAt: 0,
    tasks: {},
  })
}

test("repair cannot accept a consistent saved run whose unstarted task remains infeasible", async () => {
  const { root } = await fixture("test 24 -ge 31")
  await savedRun(root)
  await verifyFactoryRunRecovery(root, SLUG)
  await expect(
    verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow("Plan feasibility failed")
  const h = repairSessionHarness(root)
  h.api.environment = () => Promise.resolve()
  h.sessions.set("coordinator", { title: "coordinator" })
  const driver = new RepairDriver({
    api: h.api,
    root,
    parentId: "coordinator",
    brief: "Repair every pending task",
    config: { ...parseFactoryConfig('base_branch="main"'), integrationReviewIterations: 1 },
    models,
    turns: { retries: 1, backoffMs: 1 },
    requiredTargets: await repairRequiredTargets(root, ""),
  })
  expect(await driver.advance("", signal())).toMatchObject({ stage: "review" })
  const outcome = await driver.advance("", signal())
  expect(outcome.outcome?.ok).toBe(false)
  expect(outcome.evidence).toContain("Plan feasibility failed")
  await driver.dispose()
})

test("repair executes passing baseline witnesses without pretending pending product work is done", async () => {
  const { root } = await fixture("test 55 -ge 31")
  // Repair keeps the admission's returned evidence blocks, never log text matched by prefix.
  const evidence = await verifyRepairFeasibility(root, SLUG, {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
  })
  expect(evidence.map((block) => block.split(" ", 2).join(" "))).toEqual([
    `Preflight '${SLUG}'`,
    "Execution 'execution':",
    "Execution 'integration-execution':",
  ])
  await savedRun(root)
  await verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR })
  const plan = await loadPlan(join(root, "docs/plans", SLUG))
  expect(plan.tasks[0].status).toBe("todo")
  expect(plan.tasks[0].mergedAs).toBe("")
})

async function replaceRecord(root: string, file: string, before: string, after: string) {
  const path = join(root, "docs/plans", SLUG, file)
  await writeFile(path, (await readFile(path, "utf8")).replace(before, after))
  await gitOk(root, ["add", "--", path])
  await gitOk(root, ["commit", "-qm", "test: change admission contract"])
}

async function refusedFixture(kind: string) {
  let choice: "test 24 -ge 31" | undefined
  if (kind === "failed baseline") {
    choice = "test 24 -ge 31"
  } else {
    choice = undefined
  }
  const { root } = await fixture(choice)
  if (kind === "undeclared witness") {
    await replaceRecord(root, "ARCHITECTURE.md", "| budget |", "| R+U+T |")
  }
  if (kind === "missing execution route") {
    const path = join(root, "docs/plans", SLUG, "PLAN.md")
    await writeFile(path, (await readFile(path, "utf8")).replace(EXECUTION_LINE, ""))
    await gitOk(root, ["add", "--", path])
    await gitOk(root, ["commit", "-qm", "test: absent execution contract"])
  }
  if (kind === "missing proof") {
    await replaceRecord(
      root,
      "tasks/0101-proof.md",
      "checks: [{name: focused, command: 'test -f src/proof.ts'}]\n",
      "",
    )
  }
  if (kind === "conflicting proof") {
    await writeFile(
      join(root, ".makina/factory.toml"),
      ['base_branch="main"', "[[gates]]", 'name="group"', 'command="git status --short"', ""].join(
        "\n",
      ),
    )
  }
  if (kind === "dirty checkout") {
    await writeFile(join(root, "user.txt"), "preserve me\n")
  }
  if (kind === "wrong branch") {
    await gitOk(root, ["switch", "-c", "other"])
  }
  if (kind === "unfinished dependency") {
    await replaceRecord(
      root,
      "PLAN.md",
      "status: todo",
      "status: todo\ndepends_on: [0003-prerequisite]",
    )
  }
  return root
}

test.each([
  ["undeclared witness", "unavailable preflight check"],
  ["missing execution route", "execution_checks covering every pending task"],
  ["failed baseline", "Plan feasibility failed"],
  ["missing proof", "no approved lightweight proof"],
  ["conflicting proof", "conflicts with factory configuration"],
  ["dirty checkout", "working tree is not clean"],
  ["wrong branch", "check out the base branch first"],
  ["unfinished dependency", "refused"],
])("repair and implementation agree before a checkpoint exists: %s", async (kind, message) => {
  const root = await refusedFixture(kind)
  const plan = await loadPlan(join(root, "docs/plans", SLUG))
  const h = repairSessionHarness(root)
  h.api.environment = () => Promise.resolve()
  const config = parseFactoryConfig(await readFile(join(root, ".makina/factory.toml"), "utf8"))
  const refusal = await runFactory({
    root,
    plan,
    config,
    api: h.api,
    [INVOKING_SESSION_ID_KEY]: "coordinator",
    toolCalling: "code-mode",
    log: () => undefined,
  })
  expect(refusal).toContain(message)
  expect(h.create).not.toHaveBeenCalled()
  expect(await loadCheckpoint(root, SLUG)).toBeUndefined()
  await expect(
    verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow(refusal.replace(REFUSAL_PREFIX, ""))
  h.sessions.set("coordinator", { title: "coordinator" })
  const driver = new RepairDriver({
    api: h.api,
    root,
    parentId: "coordinator",
    brief: "Repair original admission refusal",
    config: { ...config, integrationReviewIterations: 1 },
    models,
    turns: { retries: 1, backoffMs: 1 },
    requiredTargets: await repairRequiredTargets(root, ""),
  })
  expect(await driver.advance("", signal())).toMatchObject({ stage: "review" })
  const outcome = await driver.advance("", signal())
  expect(outcome.outcome?.ok).toBe(false)
  expect(outcome.evidence).toContain(message)
  expect(await loadCheckpoint(root, SLUG)).toBeUndefined()
  await driver.dispose()
})

/** Resolve once a file exists, polling so the caller can act while the writer keeps running. */
async function fileAppears(path: string): Promise<void> {
  const present = await access(path).then(
    () => true,
    () => false,
  )
  if (present) {
    return
  }
  await Bun.sleep(WITNESS_POLL_MS)
  return fileAppears(path)
}

test(
  "a stop requested during the witness preflight cancels it and refuses admission",
  async () => {
    const parent = await scratchDirectory()
    const started = join(parent, "witness-started")
    const { root, plan } = await fixture(`touch ${started} && sleep 120`)
    const h = repairSessionHarness(root)
    h.api.environment = () => Promise.resolve()
    const config = parseFactoryConfig(await readFile(join(root, ".makina/factory.toml"), "utf8"))
    const report = runFactory({
      root,
      plan,
      config,
      api: h.api,
      [INVOKING_SESSION_ID_KEY]: "coordinator",
      toolCalling: "code-mode",
      log: () => undefined,
    })
    // The lock is held before preflight, so the kill switch can target the run mid-witness.
    await fileAppears(started)
    expect(await runLockIsLive(root, SLUG)).toBe(true)
    await requestStop(root, SLUG, "dashboard")
    expect(await report).toBe("stopped safely before admission: stop requested from the dashboard")
    expect(await runLockIsLive(root, SLUG)).toBe(false)
    expect(h.create).not.toHaveBeenCalled()
    expect(await loadCheckpoint(root, SLUG)).toBeUndefined()
  },
  STOPPED_PREFLIGHT_TIMEOUT_MS,
)

test("repair refuses nonexistent targets rather than treating absent run state as readiness", async () => {
  const { root } = await fixture()
  await expect(
    verifyRepairFeasibility(root, "0005-missing", { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow()
})

test("admission catches ignored, uncommitted packets before startup or repair acceptance", async () => {
  const { root } = await fixture()
  const packet = `docs/plans/${SLUG}/tasks/0101-proof.md`
  await gitOk(root, ["rm", "--cached", "--", packet])
  await writeFile(join(root, ".gitignore"), `.makina/\n/${packet}\n`)
  await gitOk(root, ["add", ".gitignore"])
  await gitOk(root, ["commit", "-qm", "test: ignored packet is absent from baseline"])
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
  await expect(
    verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow("document is not committed")
  expect(await loadCheckpoint(root, SLUG)).toBeUndefined()
})

test("ordinary admission refuses a stale saved baseline without changing its checkpoint", async () => {
  const { root } = await fixture()
  await savedRun(root)
  const before = await loadCheckpoint(root, SLUG)
  await writeFile(join(root, "user.txt"), "new baseline\n")
  await gitOk(root, ["add", "user.txt"])
  await gitOk(root, ["commit", "-qm", "test: advance baseline"])
  await expect(
    verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow("repair its saved run first")
  expect(await loadCheckpoint(root, SLUG)).toEqual(before)
})

test("admission refuses a hijacked preserved checkout before any work is dispatched", async () => {
  const { root } = await fixture()
  await savedRun(root)
  const checkpoint = await loadCheckpoint(root, SLUG)
  if (!checkpoint) {
    throw new Error("missing fixture checkpoint")
  }
  await gitOk(checkpoint.integrationWorktree, ["switch", "-c", "user-branch"])
  await expect(
    verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow("outside factory ownership")
  expect(await gitOk(checkpoint.integrationWorktree, ["branch", "--show-current"])).toBe(
    "user-branch\n",
  )
})

test("repair independently executes baseline witnesses for never-started plans before accepting", async () => {
  const { root } = await fixture("printf 'witness executed'")
  const h = repairSessionHarness(root)
  h.api.environment = () => Promise.resolve()
  h.sessions.set("coordinator", { title: "coordinator" })
  const driver = new RepairDriver({
    api: h.api,
    root,
    parentId: "coordinator",
    brief: "Prove a never-started plan can begin",
    config: parseFactoryConfig('base_branch="main"'),
    models,
    turns: { retries: 1, backoffMs: 1 },
    requiredTargets: await repairRequiredTargets(root, ""),
  })
  expect(await driver.advance("", signal())).toMatchObject({ stage: "review" })
  const accepted = await driver.advance("", signal())
  expect(accepted.outcome?.ok).toBe(true)
  // The rerun witness's own output reaches repair evidence, not only progress lines.
  expect(accepted.evidence).toContain(`Preflight '${SLUG}'`)
  expect(accepted.evidence).toContain("witness executed")
  expect(await loadCheckpoint(root, SLUG)).toBeUndefined()
  expect((await loadPlan(join(root, "docs/plans", SLUG))).tasks[0].status).toBe("todo")
  await driver.dispose()
})

test("repair feasibility of a plan with nothing left to run proves nothing and refuses nothing", async () => {
  const { root } = await fixture()
  const landing = (await gitOk(root, ["rev-parse", "HEAD"])).trim()
  await replaceRecord(
    root,
    "tasks/0101-proof.md",
    "status: todo\nmerged_as: ''",
    `status: done\nmerged_as: '${landing}'`,
  )
  const head = await gitOk(root, ["rev-parse", "HEAD"])
  expect(
    await verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).toEqual([])
  expect(await loadCheckpoint(root, SLUG)).toBeUndefined()
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
})

test("admission cancellation reaches pending configured-model catalog lookups", async () => {
  const { root, plan } = await fixture()
  const config = parseFactoryConfig(
    ['base_branch = "main"', "[models]", 'reviewer = "test/slow"'].join("\n"),
  )
  const controller = new AbortController()
  const received: (AbortSignal | undefined)[] = []
  let started: () => void = () => undefined
  const pending = new Promise<void>((resolve) => {
    started = resolve
  })
  // Like the host catalog request, the lookup settles only when its signal aborts.
  const modelExists = (_model: string, _root: string, lookupSignal?: AbortSignal) => {
    received.push(lookupSignal)
    started()
    return new Promise<boolean>((_resolve, reject) => {
      lookupSignal?.addEventListener("abort", () => reject(lookupSignal.reason), { once: true })
    })
  }
  const stop = new Error("stopped by the dashboard")
  const admission = implementationAdmission(root, plan, config, {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    log: () => undefined,
    signal: controller.signal,
    modelExists,
  })
  await pending
  controller.abort(stop)
  await expect(admission).rejects.toBe(stop)
  expect(received).toEqual([controller.signal])
  // An already-aborted signal rejects before any lookup instead of refusing.
  await expect(
    configuredModelIssue(root, config, {
      grammar: OPENCODE_MODEL_GRAMMAR,
      modelExists,
      signal: controller.signal,
    }),
  ).rejects.toBe(stop)
  expect(received).toHaveLength(1)
})

test("planning execution refuses a plan without preflight checks instead of proving it unpinned", async () => {
  const { root, plan } = await fixture()
  await expect(
    verifyPlanningExecution(root, { ...plan, preflightChecks: undefined }),
  ).rejects.toThrow(`plan ${SLUG} must declare baseline-only preflight_checks`)
})

/** The frontmatter line a previous dependency rewrite left in the fixture plan. */
const DEPENDS_ON_LINE = /^depends_on:.*\n/mu

/** Rewrites the fixture plan to depend on one plan, then records that plan's own and roll-up status. */
async function withDependency(root: string, dependency: string, rollupCell: string, own: string) {
  const planPath = join(root, "docs/plans", SLUG, "PLAN.md")
  const planText = (await readFile(planPath, "utf8")).replace(DEPENDS_ON_LINE, "")
  await writeFile(
    planPath,
    planText.replace("status: todo\n", `status: todo\ndepends_on: [${dependency}]\n`),
  )
  const depDir = join(root, "docs/plans", dependency)
  await mkdir(depDir, { recursive: true })
  await writeFile(join(depDir, "STATUS.md"), `---\nstatus: ${own}\n---\nPending\n`)
  await writeFile(
    join(root, "docs/plans/STATUS.md"),
    `# Plans — roll-up board\n\n| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n| ${dependency.split("-")[0]} | Dep | ${rollupCell} | 0/1 | pending | [status](${dependency}/STATUS.md) |\n`,
  )
  await commitAll(root, "test: repair dependency fixture")
}

test("a repair defers a target waiting on an unfinished dependency, and refuses any other dependency problem", async () => {
  const { root } = await fixture()
  const dependency = "0003-dep"
  await withDependency(root, dependency, "📋 Planned", "todo")
  const deferred = await verifyRepairFeasibility(root, SLUG, {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
  })
  expect(deferred).toHaveLength(1)
  expect(deferred[0]).toContain(`${SLUG} waits on ${dependency}`)
  expect(deferred[0]).toContain("runs when they complete")

  // A dependency whose own and roll-up records disagree is not provably unfinished, so it stays refused.
  await withDependency(root, dependency, "📋 Planned", "completed")
  await expect(
    verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow("cannot start yet")
})
