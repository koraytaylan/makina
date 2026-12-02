import { expect, test } from "bun:test"
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { approvePlan } from "@makina/core/author.ts"
import { draftsDir, listDrafts } from "@makina/core/drafts.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { gitOk } from "@makina/core/git.ts"
import { noop } from "@makina/core/noop.ts"
import { validatePlan } from "@makina/core/plan.ts"
import { existingPlans, parsePlanNumber } from "@makina/core/planNumbers.ts"
import { createPlanningBranch } from "@makina/core/planningBranch.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import { sh } from "@makina/core/test/execution.ts"
import {
  ARCHITECTURE,
  AUTHORING_TEST_TIMEOUT_MS,
  refusal,
  registerAuthorFixtures,
  stageDraft,
  TASK_0101,
} from "./authorFixtures.ts"

const { buildRepo, stagingFor } = registerAuthorFixtures()

const DRAFT = ["0004-add-math-functions"]
const LEGACY_PREFLIGHT_CASES = {
  passing: {
    command: `test -f docs/plans/${DRAFT[0]}/witness.txt && git diff --quiet && git diff --cached --quiet`,
    outcome: { status: "fulfilled", text: /^approved:/u },
    ...{ published: true, drafts: [], witness: "baseline witness\n" },
  },
  failed: {
    command: "exit 1",
    outcome: { status: "rejected", text: /Plan feasibility failed/u },
    ...{ published: false, drafts: DRAFT, witness: "" },
  },
  mutating: {
    command: "touch unexpected.txt",
    outcome: { status: "rejected", text: /gate 'baseline' changed project files or Git state/u },
    ...{ published: false, drafts: DRAFT, witness: "" },
  },
} as const

test(
  "approval publishes the draft under docs/plans/ and commits only it",
  async () => {
    stagingFor()
    const root = await buildRepo("approve")
    await stageDraft(root, "0004-add-math-functions")

    const report = await approvePlan({ root, arg: "0004", log: noop })
    expect(report).toContain(
      "approved: plan 0004-add-math-functions published at docs/plans/0004-add-math-functions",
    )
    expect(report).toContain("- add-math-functions: Add math functions to mathmod")
    expect(report).toContain("implementation was not started")
    expect(report).not.toContain("Run it with")

    // The published plan validates, the draft is consumed, and the repository is clean.
    const { issues } = await validatePlan(join(root, "docs", "plans", "0004-add-math-functions"))
    expect(issues).toEqual([])
    expect(await listDrafts(root)).toEqual([])
    const status = await sh(root, "git status --porcelain")
    expect(status.output.trim()).toBe("")
    const log = await sh(root, "git log --format='%s'")
    expect(log.output).toContain("docs(plans): publish legacy 0004-add-math-functions")
    // The commit holds exactly the plan directory.
    const files = await sh(root, "git show --stat --format='' HEAD")
    expect(files.output).toContain("docs/plans/0004-add-math-functions/PLAN.md")
    expect(files.output).not.toContain("checks/verify-mathmod.ts")

    // Approving again finds nothing staged.
    expect(await refusal(approvePlan({ root, arg: "", log: noop }))).toStartWith(
      "nothing to approve",
    )
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test.each(["passing", "failed", "mutating"] as const)(
  "legacy approval proves the final published path in isolation: %s witness",
  async (kind) => {
    stagingFor()
    const root = await buildRepo(`legacy-preflight-${kind}`)
    const name = "0004-add-math-functions"
    const draft = await stageDraft(root, name)
    const { command, outcome, published, drafts, witness } = LEGACY_PREFLIGHT_CASES[kind]
    await writeFile(join(draft, "witness.txt"), "baseline witness\n")
    await writeFile(
      join(draft, "PLAN.md"),
      `---\ntoolchains: [bun, git]\nobjective: Add math functions\npreflight_checks: [{name: baseline, command: ${JSON.stringify(command)}}]\n---\n# Plan\n`,
    )
    await writeFile(
      join(draft, "ARCHITECTURE.md"),
      `${ARCHITECTURE}\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| add-math-functions | Existing baseline | Published fixture is readable | baseline |\n`,
    )
    await writeFile(join(root, "notes.txt"), "preserve staged work\n")
    await gitOk(root, ["add", "notes.txt"])
    const head = await gitOk(root, ["rev-parse", "HEAD"])
    const staged = await gitOk(root, ["diff", "--cached", "--binary"])
    const settled = await approvePlan({ root, arg: "0004", log: noop }).then(
      (report) => ({ status: "fulfilled", text: report }),
      (error: unknown) => ({ status: "rejected", text: errorMessage(error) }),
    )
    expect(settled.status).toBe(outcome.status)
    expect(settled.text).toMatch(outcome.text)
    expect((await gitOk(root, ["rev-parse", "HEAD"])) === head).toBe(!published)
    expect(await listDrafts(root)).toEqual(drafts)
    expect(await Bun.file(join(root, "docs/plans", name, "PLAN.md")).exists()).toBe(published)
    expect(
      await Bun.file(join(root, "docs/plans", name, "witness.txt"))
        .text()
        .catch(() => ""),
    ).toBe(witness)
    expect(await gitOk(root, ["diff", "--cached", "--binary"])).toBe(staged)
    expect(await gitOk(root, ["worktree", "list", "--porcelain"])).not.toContain("/approval")
    expect(await Bun.file(join(root, "unexpected.txt")).exists()).toBe(false)
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "an empty argument approves the only draft; several drafts are listed instead",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-empty")
    await stageDraft(root, "0004-add-math-functions")
    const report = await approvePlan({ root, arg: "", log: noop })
    expect(report).toContain("approved: plan 0004-add-math-functions")

    await stageDraft(root, "0005-second")
    await mkdir(join(draftsDir(root), "0006-third"), { recursive: true })
    const ambiguous = await refusal(approvePlan({ root, arg: "", log: noop }))
    expect(ambiguous).toStartWith("several drafts are staged")
    expect(ambiguous).toContain("0005-second")
    expect(ambiguous).toContain("0006-third")

    expect(await refusal(approvePlan({ root, arg: "9999", log: noop }))).toStartWith(
      "no staged draft matches '9999'",
    )
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "an invalid draft is refused fail-closed and stays staged",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-invalid")
    const draft = await stageDraft(root, "0004-add-math-functions")
    await rm(join(draft, "STATUS.md"))

    const report = await refusal(approvePlan({ root, arg: "0004", log: noop }))
    expect(report).toStartWith(
      "refused: draft 0004-add-math-functions does not satisfy the authoring contract",
    )
    expect(report).toContain("missing STATUS.md")

    // Nothing was written or committed, and the draft survives for fixing.
    expect(await existingPlans(root)).toEqual(["0003-existing-thing"])
    const log = await sh(root, "git log --oneline")
    expect(log.output.trim().split("\n")).toHaveLength(1)
    expect(await listDrafts(root)).toEqual(["0004-add-math-functions"])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a gated draft is refused fail-closed and stays staged",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-gated")
    const draft = await stageDraft(root, "0004-add-math-functions")
    const taskPath = join(draft, "tasks", "0101-add-math-functions.md")
    await writeFile(taskPath, TASK_0101.replace("gated: false", "gated: true"))
    await writeFile(
      join(draft, "tasks", "0102-other.md"),
      TASK_0101.replace("id: add-math-functions", "id: other").replace(
        "src/mathmod.ts",
        "src/other.ts",
      ),
    )

    const report = await refusal(approvePlan({ root, arg: "0004", log: noop }))
    expect(report).toStartWith(
      "refused: draft 0004-add-math-functions does not satisfy the authoring contract",
    )
    expect(report).toContain("unattended factory implementation")

    expect(await existingPlans(root)).toEqual(["0003-existing-thing"])
    const log = await sh(root, "git log --oneline")
    expect(log.output.trim().split("\n")).toHaveLength(1)
    expect(await listDrafts(root)).toEqual(["0004-add-math-functions"])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a draft whose number was taken since drafting is renumbered at publish",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-collision")
    // A plan lands at 0004 after the draft was staged as 0004.
    await mkdir(join(root, "docs", "plans", "0004-taken"), { recursive: true })
    await sh(root, "git add -A && git commit -qm 'chore: land 0004-taken'")
    await stageDraft(root, "0004-add-math-functions")

    const report = await approvePlan({ root, arg: "0004", log: noop })
    expect(report).toContain(
      "approved: plan 0005-add-math-functions published at docs/plans/0005-add-math-functions",
    )
    expect(report).toContain("renumbered from draft 0004-add-math-functions")
    expect(report).toContain("implementation was not started")
    expect(report).not.toContain("Run it with")

    // Name references inside the plan were rewritten.
    const { issues } = await validatePlan(join(root, "docs", "plans", "0005-add-math-functions"))
    expect(issues).toEqual([])
    const statusText = await Bun.file(
      join(root, "docs", "plans", "0005-add-math-functions", "STATUS.md"),
    ).text()
    expect(statusText).toContain("0005-add-math-functions")
    expect(statusText).not.toContain("0004-add-math-functions")
    const log = await sh(root, "git log --format='%s'")
    expect(log.output).toContain("docs(plans): publish legacy 0005-add-math-functions")
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a draft whose number a pending planning batch reserves is renumbered past the batch",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-pending-batch")
    // The pending batch reserves 0004 above the published 0003.
    const record = await createPlanningBranch(root, "math-batch", "main", [
      { slug: "math-core", objective: "Provide integer addition", dependsOn: [] },
    ])
    expect(record.plans.map((plan) => plan.slug)).toEqual(["0004-math-core"])
    await stageDraft(root, "0004-add-math-functions")
    const logged: string[] = []

    const report = await approvePlan({
      root,
      arg: "0004",
      log: (message) => logged.push(message),
    })
    expect(report).toContain(
      "approved: plan 0005-add-math-functions published at docs/plans/0005-add-math-functions",
    )
    expect(report).toContain("renumbered from draft 0004-add-math-functions")
    expect(logged).toContain(
      `draft 0004-add-math-functions's number is taken by pending planning batch ${record.branch} (0004-math-core) — publishing as 0005-add-math-functions`,
    )
    // The batch's reserved numbers stay free in the base, so it remains approvable.
    const published = await existingPlans(root)
    expect(published).toEqual(["0003-existing-thing", "0005-add-math-functions"])
    const [pending] = await listPlanningRecords(root)
    expect(pending.approvedOid).toBeUndefined()
    const numbers = new Set(published.map(parsePlanNumber))
    expect(pending.plans.filter((plan) => numbers.has(parsePlanNumber(plan.slug)))).toEqual([])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "renumbering keeps references to a published plan that shares the draft's name as a prefix",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-prefix")
    await mkdir(join(root, "docs", "plans", "0004-add-math-functions-core"), { recursive: true })
    await writeFile(
      join(root, "docs", "plans", "0004-add-math-functions-core", "PLAN.md"),
      "---\ntoolchains: [bun, git]\nobjective: x\n---\n# x\n",
    )
    await sh(root, "git add -A && git commit -qm 'chore: land 0004-add-math-functions-core'")
    const draft = await stageDraft(root, "0004-add-math-functions")
    await appendFile(
      join(draft, "PLAN.md"),
      "\nBuilds on 0004-add-math-functions-core; this plan is 0004-add-math-functions.\n",
    )

    const report = await approvePlan({ root, arg: "0004", log: noop })
    expect(report).toContain("approved: plan 0005-add-math-functions")
    const plan = await readFile(
      join(root, "docs", "plans", "0005-add-math-functions", "PLAN.md"),
      "utf8",
    )
    expect(plan).toContain(
      "Builds on 0004-add-math-functions-core; this plan is 0005-add-math-functions.",
    )
  },
  AUTHORING_TEST_TIMEOUT_MS,
)
