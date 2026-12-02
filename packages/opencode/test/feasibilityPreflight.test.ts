import { afterEach, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { verifyPlanningExecution, verifyRepairFeasibility } from "@makina/core/feasibility.ts"
import { implementationAdmission } from "@makina/core/feasibilityAdmission.ts"
import { runPlanPreflight } from "@makina/core/feasibilityPreflight.ts"
import { feasibilityIssue } from "@makina/core/feasibilitySection.ts"
import { gitOk } from "@makina/core/git.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { READINESS_PROOFS_REGISTRY } from "@makina/core/readinessProof.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { SHARED_CONTROL_CHANGE } from "@makina/core/sharedGitState.ts"
import { LOCK_SCRATCH_COMMAND, removeFixtures, unlockScratch } from "@makina/core/test/execution.ts"
import { required } from "@makina/core/test/required.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"
import { feasibilityDirectories, fixture, SLUG } from "./feasibilityFixtures.ts"

afterEach(() => removeFixtures(feasibilityDirectories.splice(0)))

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
    runPlanPreflight(clean.plan, clean.root, () => undefined, { signal: controller.signal }),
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
    // The repair proved these exact inputs; forget that so admission runs its own proof.
    reloadSafeRegistry(READINESS_PROOFS_REGISTRY, () => new Map<string, unknown>()).clear()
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
