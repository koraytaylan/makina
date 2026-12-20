import { expect, test } from "bun:test"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { approvePlan } from "@makina/core/author.ts"
import { listDrafts } from "@makina/core/drafts.ts"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { gitOk, shortOid } from "@makina/core/git.ts"
import { noop } from "@makina/core/noop.ts"
import { validatePlan } from "@makina/core/plan.ts"
import { existingPlans } from "@makina/core/planNumbers.ts"
import { planningDirectory } from "@makina/core/planningRecordRead.ts"
import { initTestRepository, sh } from "@makina/core/test/execution.ts"
import {
  ARCHITECTURE,
  AUTHORING_TEST_TIMEOUT_MS,
  declarePreflight,
  READ_ONLY_DIRECTORY_MODE,
  refusal,
  registerAuthorFixtures,
  stageDraft,
  TASK_0101,
  WRITABLE_DIRECTORY_MODE,
} from "./authorFixtures.ts"

const { buildRepo, stagingFor, track } = registerAuthorFixtures()

test(
  "a failed approval commit removes the copied plan and keeps unrelated staged work",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-hook")
    await writeFile(join(root, "notes.txt"), "user work\n")
    await gitOk(root, ["add", "notes.txt"])
    // A signing program that fails makes Git refuse the publication commit.
    await gitOk(root, ["config", "gpg.program", "false"])
    await gitOk(root, ["config", "commit.gpgsign", "true"])
    await stageDraft(root, "0004-add-math-functions")

    await expect(approvePlan({ root, arg: "0004", log: noop })).rejects.toThrow()
    expect(await existingPlans(root)).toEqual(["0003-existing-thing"])
    expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("notes.txt\n")
    expect(await gitOk(root, ["status", "--porcelain", "--", "docs"])).toBe("")
    expect(await listDrafts(root)).toEqual(["0004-add-math-functions"])
    const log = await sh(root, "git log --oneline")
    expect(log.output.trim().split("\n")).toHaveLength(1)

    // The number stays free, so a retry once Git can commit publishes without renumbering.
    await gitOk(root, ["config", "commit.gpgsign", "false"])
    const report = await approvePlan({ root, arg: "0004", log: noop })
    expect(report).toContain("approved: plan 0004-add-math-functions")
    expect(report).not.toContain("renumbered")
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a failed removal of the copied plan is reported beside the failed commit, never in its place",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-discard")
    await gitOk(root, ["config", "gpg.program", "false"])
    await gitOk(root, ["config", "commit.gpgsign", "true"])
    const name = "0004-add-math-functions"
    const draft = await stageDraft(root, name)
    // The copy keeps the read-only tasks directory, so its removal fails after the commit does.
    await chmod(join(draft, "tasks"), READ_ONLY_DIRECTORY_MODE)
    const copied = join(root, "docs", "plans", name, "tasks")
    let failure: unknown
    try {
      failure = await approvePlan({ root, arg: "0004", log: noop }).then(
        () => undefined,
        (error: unknown) => error,
      )
    } finally {
      await chmod(join(draft, "tasks"), WRITABLE_DIRECTORY_MODE)
      await chmod(copied, WRITABLE_DIRECTORY_MODE)
    }
    expect(failure).toBeInstanceOf(AggregateError)
    const [original, cleanupFailure] = (failure as AggregateError).errors
    expect((failure as Error).message).toBe((original as Error).message)
    expect((original as Error).message).toContain("gpg failed to sign")
    expect((cleanupFailure as Error).message).toContain(`publication of ${name} cleanup failed`)
    // The failed removal skipped nothing before it: the plan path is unstaged.
    expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("")
    expect(await listDrafts(root)).toEqual([name])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a draft removal failure after the commit still reports success and names the leftover draft",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-leftover")
    const name = "0004-add-math-functions"
    const draft = await stageDraft(root, name)
    const logged: string[] = []
    await chmod(draft, READ_ONLY_DIRECTORY_MODE)
    let report: string
    try {
      report = await approvePlan({ root, arg: "0004", log: (line) => logged.push(line) })
    } finally {
      await chmod(draft, WRITABLE_DIRECTORY_MODE)
    }
    expect(report).toContain(`approved: plan ${name}`)
    expect(report).toContain(`the staged draft ${draft} could not be removed`)
    expect(report).toContain("delete it by hand so it is not approved again")
    expect(logged.some((line) => line.startsWith(`approved draft removal failed: ${draft}`))).toBe(
      true,
    )
    expect(await existingPlans(root)).toEqual(["0003-existing-thing", name])
    const subjects = await gitOk(root, ["log", "--format=%s"])
    expect(subjects.split("\n").filter((line) => line.startsWith("docs(plans):"))).toEqual([
      `docs(plans): publish legacy ${name}`,
    ])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "legacy approval runs declared execution witnesses even without preflight checks",
  async () => {
    stagingFor()
    const root = await buildRepo("legacy-execution-only")
    const name = "0004-add-math-functions"
    const draft = await stageDraft(root, name)
    // The approved packet check fails on the baseline, which lacks src/mathmod.ts.
    const check = "bun run checks/verify-mathmod.ts"
    await writeFile(
      join(draft, "tasks", "0101-add-math-functions.md"),
      TASK_0101.replace(
        'merged_as: ""',
        `merged_as: ""\nchecks: [{name: verify, command: '${check}'}]`,
      ),
    )
    await writeFile(
      join(draft, "PLAN.md"),
      `---\ntoolchains: [bun, git]\nobjective: Add math functions\nchecks: [{name: group, command: "git diff --check"}]\nexecution_checks: [{name: execution, tasks: [add-math-functions], role: developer, operations: [edit], command: "${check}"}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "git diff --check"}]\n---\n# Plan\n`,
    )
    const head = await gitOk(root, ["rev-parse", "HEAD"])
    await expect(approvePlan({ root, arg: "0004", log: noop })).rejects.toThrow(
      "gate 'execution' (bun run checks/verify-mathmod.ts) -> exit 1",
    )
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
    expect(await existingPlans(root)).toEqual(["0003-existing-thing"])
    expect(await gitOk(root, ["status", "--porcelain", "--", "docs"])).toBe("")
    expect(await listDrafts(root)).toEqual([name])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a plan number taken by a concurrent publication while proofs ran is refused without committing",
  async () => {
    stagingFor()
    const root = await buildRepo("legacy-number-race")
    const name = "0004-add-math-functions"
    const draft = await stageDraft(root, name)
    // The proof window is where a concurrent approval publishes the same number.
    const rival = join(root, "docs", "plans", "0004-rival")
    const command = `mkdir -p ${JSON.stringify(rival)}`
    await writeFile(
      join(draft, "PLAN.md"),
      `---\ntoolchains: [bun, git]\nobjective: Add math functions\npreflight_checks: [{name: baseline, command: ${JSON.stringify(command)}}]\n---\n# Plan\n`,
    )
    await writeFile(
      join(draft, "ARCHITECTURE.md"),
      `${ARCHITECTURE}\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| add-math-functions | Existing baseline | Baseline is readable | baseline |\n`,
    )
    const head = await gitOk(root, ["rev-parse", "HEAD"])
    const report = await refusal(approvePlan({ root, arg: "0004", log: noop }))
    expect(report).toStartWith(
      "refused: plan number 0004 was taken by concurrently published plan 0004-rival",
    )
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
    expect(await existingPlans(root)).toEqual(["0003-existing-thing", "0004-rival"])
    expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("")
    expect(await listDrafts(root)).toEqual([name])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a pending batch reserving the identical plan name while proofs ran is refused without committing",
  async () => {
    stagingFor()
    const root = await buildRepo("legacy-batch-race")
    const name = "0004-add-math-functions"
    const draft = await stageDraft(root, name)
    // The proof window is where a planning batch reserves exactly this plan name.
    const base = planningDirectory(root)
    const head = (await gitOk(root, ["rev-parse", "HEAD"])).trim()
    const record = {
      branch: "plans/rival",
      root,
      directory: join(base, "rival"),
      baseBranch: "main",
      baseOid: head,
      plans: [{ slug: name, objective: "Rival math", dependsOn: [] }],
    }
    const staged = join(root, "..", `rival-record-${crypto.randomUUID()}.json`)
    track(staged)
    await writeFile(staged, JSON.stringify(record))
    const command = `git -C ${JSON.stringify(root)} branch plans/rival ${head} && mkdir -p ${JSON.stringify(base)} && cp ${JSON.stringify(staged)} ${JSON.stringify(join(base, "rival.json"))}`
    await writeFile(
      join(draft, "PLAN.md"),
      `---\ntoolchains: [bun, git]\nobjective: Add math functions\npreflight_checks: [{name: baseline, command: ${JSON.stringify(command)}}]\n---\n# Plan\n`,
    )
    await writeFile(
      join(draft, "ARCHITECTURE.md"),
      `${ARCHITECTURE}\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| add-math-functions | Existing baseline | Baseline is readable | baseline |\n`,
    )
    const report = await refusal(approvePlan({ root, arg: "0004", log: noop }))
    expect(report).toStartWith(
      `refused: plan number 0004 was taken by pending planning batch plans/rival plan ${name}`,
    )
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(`${head}\n`)
    expect(await existingPlans(root)).toEqual(["0003-existing-thing"])
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await listDrafts(root)).toEqual([name])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a renumbered copy that fails validation is refused and its publication is discarded",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-copied-invalid")
    await mkdir(join(root, "docs", "plans", "0004-taken"), { recursive: true })
    await sh(root, "git add -A && git commit -qm 'chore: land 0004-taken'")
    const draft = await stageDraft(root, "0004-add-math-functions")
    // Valid as staged, but renumbering to 0005 turns this dependency into a self-dependency.
    await writeFile(
      join(draft, "PLAN.md"),
      '---\ntoolchains: [bun, git]\nobjective: Add math functions\ndepends_on: ["0005-add-math-functions"]\nstatus: todo\n---\n# Add math functions\n',
    )
    expect((await validatePlan(draft)).issues).toEqual([])
    const head = await gitOk(root, ["rev-parse", "HEAD"])

    const report = await refusal(approvePlan({ root, arg: "0004", log: noop }))
    expect(report).toStartWith(
      "refused: copied draft 0005-add-math-functions failed validation — nothing was committed",
    )
    expect(report).toContain("a plan cannot depend on itself")
    // The single cleanup owner unstaged and removed the partial publication.
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await existingPlans(root)).not.toContain("0005-add-math-functions")
    expect(await listDrafts(root)).toEqual(["0004-add-math-functions"])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a renumbered copy that fails validation in the proof checkout is refused before anything is committed",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-proved-invalid")
    await mkdir(join(root, "docs", "plans", "0004-taken"), { recursive: true })
    await sh(root, "git add -A && git commit -qm 'chore: land 0004-taken'")
    const draft = await stageDraft(root, "0004-add-math-functions")
    await declarePreflight(draft, "test -f README.md", 'depends_on: ["0005-add-math-functions"]\n')
    expect((await validatePlan(draft)).issues).toEqual([])
    const head = await gitOk(root, ["rev-parse", "HEAD"])

    const report = await refusal(approvePlan({ root, arg: "0004", log: noop }))
    expect(report).toStartWith(
      "refused: draft 0004-add-math-functions published as 0005-add-math-functions failed validation — nothing was committed",
    )
    expect(report).toContain("a plan cannot depend on itself")
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await listDrafts(root)).toEqual(["0004-add-math-functions"])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a proof-less draft approved on an unborn branch is published as its root commit",
  async () => {
    stagingFor()
    const root = join(fixtureScratchRoot(), `makina-author-unborn-${crypto.randomUUID()}`)
    track(root)
    await mkdir(root, { recursive: true })
    await initTestRepository(root)
    await stageDraft(root, "0001-add-math-functions")

    const report = await approvePlan({ root, arg: "0001", log: noop })
    const oid = (await gitOk(root, ["rev-parse", "HEAD"])).trim()
    expect(report).toStartWith(
      `approved: plan 0001-add-math-functions published at docs/plans/0001-add-math-functions and committed as ${shortOid(oid)}`,
    )
    expect(await gitOk(root, ["rev-list", "--parents", "HEAD"])).toBe(`${oid}\n`)
    expect(await existingPlans(root)).toEqual(["0001-add-math-functions"])
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await listDrafts(root)).toEqual([])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)
