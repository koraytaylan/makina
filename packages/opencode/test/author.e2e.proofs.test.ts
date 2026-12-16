import { expect, spyOn, test } from "bun:test"
import { appendFile, chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { approvePlan } from "@makina/core/author.ts"
import { APPROVE_COMMAND_NAME } from "@makina/core/commandText.ts"
import { writeFactoryConfigText } from "@makina/core/config.ts"
import { draftsDir, listDrafts } from "@makina/core/drafts.ts"
import { gitOk, shortOid } from "@makina/core/git.ts"
import { noop } from "@makina/core/noop.ts"
import { existingPlans } from "@makina/core/planNumbers.ts"
import { createPlanningBranch } from "@makina/core/planningBranch.ts"
import { savePlanningRecord } from "@makina/core/planningRecords.ts"
import { sh } from "@makina/core/test/execution.ts"
import {
  AUTHORING_TEST_TIMEOUT_MS,
  declarePreflight,
  EXECUTABLE_HOOK_MODE,
  refusal,
  registerAuthorFixtures,
  stageDraft,
} from "./authorFixtures.ts"

const { buildRepo, stagingFor, track } = registerAuthorFixtures()

test("an invalid gate limit refuses a legacy proof before publishing the draft", async () => {
  stagingFor()
  const root = await buildRepo("legacy-gate-limit")
  const name = "0004-add-math-functions"
  await declarePreflight(await stageDraft(root, name), "git diff --check")
  await writeFactoryConfigText(root, "gate_slots = 0")
  const head = await gitOk(root, ["rev-parse", "HEAD"])
  const status = await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])
  await expect(approvePlan({ root, arg: name, log: noop })).rejects.toThrow(
    "factory.toml: gate_slots must be an integer >= 1",
  )
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
  expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe(status)
  expect(await listDrafts(root)).toEqual([name])
})

test(
  "a number shared by several staged drafts is refused before any write, while a full name still approves",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-ambiguous")
    // A refused selection with nothing staged does not create the staging directory.
    expect(await refusal(approvePlan({ root, arg: "4", log: noop }))).toStartWith(
      "nothing to approve",
    )
    await expect(readdir(draftsDir(root))).rejects.toMatchObject({ code: "ENOENT" })
    await stageDraft(root, "0004-alpha")
    await stageDraft(root, "0004-beta")
    const head = await gitOk(root, ["rev-parse", "HEAD"])
    const report = await refusal(approvePlan({ root, arg: "4", log: noop }))
    expect(report).toBe(
      `several staged drafts match '4' — approve one by name:\n- 0004-alpha\n- 0004-beta\n\nUsage: /${APPROVE_COMMAND_NAME} legacy/<N | name>`,
    )
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await approvePlan({ root, arg: "0004-beta", log: noop })).toContain(
      "approved: plan 0004-beta published",
    )
    expect(await listDrafts(root)).toEqual(["0004-alpha"])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a retained approved batch keeps its number reserved on a checkout that is not its base branch",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-approved-batch")
    const record = await createPlanningBranch(root, "math-batch", "main", [
      { slug: "math-core", objective: "Provide integer addition", dependsOn: [] },
    ])
    expect(record.plans.map((plan) => plan.slug)).toEqual(["0004-math-core"])
    // The batch landed on main; the user now publishes from a branch that lacks it.
    record.approvedOid = (await gitOk(root, ["rev-parse", "HEAD"])).trim()
    await savePlanningRecord(record)
    await gitOk(root, ["switch", "-q", "-c", "feature"])
    await stageDraft(root, "0004-add-math-functions")
    const logged: string[] = []
    const report = await approvePlan({ root, arg: "0004", log: (line) => logged.push(line) })
    expect(report).toContain("approved: plan 0005-add-math-functions")
    expect(logged).toContain(
      `draft 0004-add-math-functions's number is taken by approved planning batch ${record.branch} (0004-math-core) — publishing as 0005-add-math-functions`,
    )
    expect(await existingPlans(root)).toEqual(["0003-existing-thing", "0005-add-math-functions"])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a HEAD that moves while proofs run is refused without publishing on the unproved commit",
  async () => {
    stagingFor()
    const root = await buildRepo("legacy-head-moved")
    const name = "0004-add-math-functions"
    const draft = await stageDraft(root, name)
    await declarePreflight(
      draft,
      `git -C ${JSON.stringify(root)} -c user.name=t -c user.email=t@e.invalid commit -q --allow-empty -m 'chore: moved'`,
    )
    const head = (await gitOk(root, ["rev-parse", "HEAD"])).trim()
    const report = await refusal(approvePlan({ root, arg: "0004", log: noop }))
    expect(report).toStartWith(`refused: HEAD moved from the proved baseline ${shortOid(head)}`)
    expect(await gitOk(root, ["log", "--format=%s", "-1"])).toBe("chore: moved\n")
    expect(await existingPlans(root)).toEqual(["0003-existing-thing"])
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await listDrafts(root)).toEqual([name])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a staged draft changed while proofs run is refused instead of publishing an unproved copy",
  async () => {
    stagingFor()
    const root = await buildRepo("legacy-draft-changed")
    const name = "0004-add-math-functions"
    const draft = await stageDraft(root, name)
    await declarePreflight(
      draft,
      `printf 'Unproved addition.\\n' >> ${JSON.stringify(join(draft, "PLAN.md"))}`,
    )
    const head = await gitOk(root, ["rev-parse", "HEAD"])
    const report = await refusal(approvePlan({ root, arg: "0004", log: noop }))
    expect(report).toBe(
      `refused: the staged copy of ${name} differs from the copy its proofs ran on — nothing was committed; retry approval`,
    )
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await listDrafts(root)).toEqual([name])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a symbolic link staged while proofs run is refused before renumbering writes through it",
  async () => {
    stagingFor()
    const root = await buildRepo("legacy-symlink")
    // 0003 is published, so this draft is renumbered and its markdown rewritten.
    const name = "0003-add-math-functions"
    const draft = await stageDraft(root, name)
    const outside = join(root, "..", `outside-${crypto.randomUUID()}.md`)
    track(outside)
    await writeFile(outside, `outside text naming ${name}\n`)
    // The command splits the draft name so renumbering does not rewrite its own target path.
    await declarePreflight(
      draft,
      `ln -s ${JSON.stringify(outside)} ${JSON.stringify(dirname(draft))}/0003"-add-math-functions/NOTES.md"`,
    )
    const head = await gitOk(root, ["rev-parse", "HEAD"])
    const report = await refusal(approvePlan({ root, arg: "0003-add-math-functions", log: noop }))
    expect(report).toContain("is a symbolic link or special file — nothing was committed")
    expect(await readFile(outside, "utf8")).toBe(`outside text naming ${name}\n`)
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a docs/plans link resolving to the checkout root itself is refused before any copy",
  async () => {
    stagingFor()
    const root = await buildRepo("plans-root-link")
    await sh(
      root,
      "git rm -rq docs/plans && mkdir -p docs && ln -s .. docs/plans && git add docs/plans && git commit -qm 'chore: link plans to the root'",
    )
    const name = "0004-add-math-functions"
    await stageDraft(root, name)
    const head = await gitOk(root, ["rev-parse", "HEAD"])
    const report = await refusal(approvePlan({ root, arg: name, log: noop }))
    expect(report).toContain("refused: docs/plans resolves outside the repository")
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
    expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

const TAMPERED_NAME = "0004-add-math-functions"
const TAMPERED_PLAN = `docs/plans/${TAMPERED_NAME}`

test.each([
  [
    "rewrites the plan",
    `printf 'tampered\\n' >> ${TAMPERED_PLAN}/PLAN.md && git add ${TAMPERED_PLAN}/PLAN.md`,
  ],
  ["adds an unrelated file", "printf 'hook\\n' > hook.txt && git add hook.txt"],
  ["rejects the commit", "exit 1"],
])(
  "a commit hook that %s does not run on the publication commit, which carries exactly the plan",
  async (_label, tamper) => {
    stagingFor()
    const root = await buildRepo("approve-hook-tamper")
    await writeFile(join(root, "notes.txt"), "user work\n")
    await gitOk(root, ["add", "notes.txt"])
    const hooks = join(root, ".git", "hooks")
    await mkdir(hooks, { recursive: true })
    await gitOk(root, ["config", "core.hooksPath", hooks])
    const hook = join(hooks, "pre-commit")
    await writeFile(hook, `#!/bin/sh\n${tamper}\n`)
    await chmod(hook, EXECUTABLE_HOOK_MODE)
    const draft = await stageDraft(root, TAMPERED_NAME)
    const plan = await readFile(join(draft, "PLAN.md"), "utf8")

    const report = await approvePlan({ root, arg: "0004", log: noop })
    expect(report).toContain(`approved: plan ${TAMPERED_NAME}`)
    expect(await gitOk(root, ["show", `HEAD:${TAMPERED_PLAN}/PLAN.md`])).toBe(plan)
    const committed = await gitOk(root, ["show", "--format=", "--name-only", "HEAD"])
    const elsewhere = committed
      .trim()
      .split("\n")
      .filter((path) => !path.startsWith(`${TAMPERED_PLAN}/`))
    expect(elsewhere).toEqual([])
    expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("notes.txt\n")
    expect(await gitOk(root, ["status", "--porcelain", "--", "docs"])).toBe("")
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "a plan rewritten between its staging and the publication commit is undone and nothing is published",
  async () => {
    stagingFor()
    const root = await buildRepo("approve-commit-tamper")
    await stageDraft(root, TAMPERED_NAME)
    const head = await gitOk(root, ["rev-parse", "HEAD"])
    const gitModule = await import("@makina/core/git.ts")
    const original = gitModule.gitOk
    // The commit takes the plan's files as they are in the checkout, so an edit that lands after
    // they were staged is the one way left for it to differ from the validated copy.
    const stub = spyOn(gitModule, "gitOk").mockImplementation(async (cwd, args, options) => {
      if (cwd === root && args[0] === "commit") {
        await appendFile(join(root, TAMPERED_PLAN, "PLAN.md"), "tampered\n")
      }
      return original(cwd, args, options)
    })
    let report: string
    try {
      report = await refusal(approvePlan({ root, arg: "0004", log: noop }))
    } finally {
      stub.mockRestore()
    }
    expect(report).toContain(
      `does not carry exactly the validated plan at ${TAMPERED_PLAN} (its files changed between staging and the commit)`,
    )
    expect(report).toContain("the commit was undone and nothing was published")
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
    expect(await existingPlans(root)).toEqual(["0003-existing-thing"])
    expect(await gitOk(root, ["status", "--porcelain", "--", "docs"])).toBe("")
    expect(await listDrafts(root)).toEqual([TAMPERED_NAME])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)
