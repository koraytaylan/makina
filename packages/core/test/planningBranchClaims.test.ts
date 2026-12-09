/**
 * Planning branch claims, numbering and approval landing against real Git fixtures:
 * unrecorded-branch cleanup, exact branch-name collision detection, and hook-proof
 * approval commits.
 */
import { expect, test } from "bun:test"
import { chmod, mkdir, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fixtureScratchRoot } from "../src/execution.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { approvePlanningBranch } from "../src/planningApproval.ts"
import { claimPlanningBranch, createPlanningBranch } from "../src/planningBranch.ts"
import {
  listPlanningRecords,
  PLANNING_RECORD_EXTENSION,
  planningDirectory,
} from "../src/planningRecords.ts"
import { assignEnv } from "./env.ts"
import { scratchInto, sh } from "./execution.ts"
import { reviewedBatch } from "./planFixture.ts"

import {
  cleanup,
  EXECUTABLE_HOOK_MODE,
  fixture,
  mathCore,
  registerPlanningBranchFixtures,
  TEST_TIMEOUT_MS,
} from "./planningBranchFixture.ts"

registerPlanningBranchFixtures()

/** The mode that lets a test remove a directory it made read-only. */
const WRITABLE_DIRECTORY_MODE = 0o755

test(
  "approval commits without repository hooks and lands exactly the reviewed plan trees",
  async () => {
    const root = await fixture()
    const record = await reviewedBatch(
      await createPlanningBranch(root, "math-tools", "main", [mathCore]),
    )
    // A pre-commit hook that rewrites and re-stages plan files, recording each run.
    const marker = join(root, "..", `hook-ran-${crypto.randomUUID()}`)
    cleanup.push(marker)
    const hooks = join(root, ".git", "hooks")
    await mkdir(hooks, { recursive: true })
    const hook = join(hooks, "pre-commit")
    await writeFile(
      hook,
      `#!/bin/sh\ntouch '${marker}'\nfor file in docs/plans/*/STATUS.md; do [ -f "$file" ] && printf 'hook edit\\n' >> "$file" && git add "$file"; done\nexit 0\n`,
    )
    await chmod(hook, EXECUTABLE_HOOK_MODE)
    await gitOk(root, ["config", "core.hooksPath", hooks])

    const report = await approvePlanningBranch(root, record.branch)
    expect(report).toContain("squash-merged 1 plan(s) into main")
    expect(await Bun.file(marker).exists()).toBe(false)
    const path = `docs/plans/${record.plans[0].slug}`
    expect(await revParse(root, `HEAD:${path}`)).toBe(
      await revParse(root, `${record.readyOid}:${path}`),
    )
    // The same hook does run on a person's own commit, so the approval really bypassed it.
    await sh(root, "git commit -q --allow-empty -m 'chore: hooked'")
    expect(await Bun.file(marker).exists()).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval's squash and fast-forward run no post-merge hook",
  async () => {
    const root = await fixture()
    const record = await reviewedBatch(
      await createPlanningBranch(root, "math-tools", "main", [mathCore]),
    )
    const marker = join(root, "..", `merge-hook-ran-${crypto.randomUUID()}`)
    cleanup.push(marker)
    const hooks = join(root, ".git", "hooks")
    await mkdir(hooks, { recursive: true })
    const hook = join(hooks, "post-merge")
    await writeFile(hook, `#!/bin/sh\ntouch '${marker}'\n`)
    await chmod(hook, EXECUTABLE_HOOK_MODE)
    await gitOk(root, ["config", "core.hooksPath", hooks])

    const report = await approvePlanningBranch(root, record.branch)
    expect(report).toContain("squash-merged 1 plan(s) into main")
    expect(await Bun.file(marker).exists()).toBe(false)
    // The same hook does run on a person's own fast-forward.
    await sh(
      root,
      "git checkout -q -b ahead && git commit -q --allow-empty -m 'chore: ahead' && git checkout -q main && git merge -q --ff-only ahead",
    )
    expect(await Bun.file(marker).exists()).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval accepts a planning home reached through a symlinked state home",
  async () => {
    await mkdir(fixtureScratchRoot(), { recursive: true })
    const real = await realpath(await scratchInto(cleanup, "planning-branch-real-state-")())
    const link = `${real}-link`
    cleanup.push(link)
    await symlink(real, link)
    assignEnv("XDG_STATE_HOME", link)
    const root = await fixture()
    const record = await reviewedBatch(
      await createPlanningBranch(root, "math-tools", "main", [mathCore]),
    )
    expect(record.directory.startsWith(link)).toBe(true)
    expect(await approvePlanningBranch(root, record.branch)).toContain(
      "squash-merged 1 plan(s) into main",
    )
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval refuses a planning checkout whose key directory below the planning home is a symlink",
  async () => {
    const root = await fixture()
    const record = await reviewedBatch(
      await createPlanningBranch(root, "math-tools", "main", [mathCore]),
    )
    const key = dirname(record.directory)
    const moved = join(dirname(dirname(key)), "moved-key")
    await rename(key, moved)
    await symlink(moved, key)
    await expect(approvePlanningBranch(root, record.branch)).rejects.toThrow(
      "is not a canonical path inside the planning home",
    )
    expect(await revParse(root, "HEAD")).toBe(record.baseOid)
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval with a removed planning worktree refuses with a restore instruction that works",
  async () => {
    const root = await fixture()
    const record = await reviewedBatch(
      await createPlanningBranch(root, "math-tools", "main", [mathCore]),
    )
    await rm(record.directory, { recursive: true, force: true })
    await expect(approvePlanningBranch(root, record.branch)).rejects.toThrow(
      `planning checkout ${record.directory} for ${record.branch} is missing; restore it (git worktree prune, then git worktree add ${record.directory} ${record.branch}) before approval`,
    )
    expect(await revParse(root, "HEAD")).toBe(record.baseOid)
    // The named restore steps succeed despite the stale registration and allow approval.
    await gitOk(root, ["worktree", "prune"])
    await gitOk(root, ["worktree", "add", "-q", record.directory, record.branch])
    expect(await approvePlanningBranch(root, record.branch)).toContain(
      "squash-merged 1 plan(s) into main",
    )
  },
  TEST_TIMEOUT_MS,
)

test("a failed record write removes the unrecorded branch and worktree so a retry reuses the name", async () => {
  const root = await fixture()
  const base = planningDirectory(root)
  // Once the worktree is checked out, a directory appears where its record file belongs, so
  // the record's atomic rename fails after the branch and worktree were created. Worktree
  // registration runs without hooks, so a smudge filter (which runs at the checkout's top
  // level) injects the failure instead.
  await writeFile(join(root, ".gitattributes"), "README.md filter=block-record\n")
  await gitOk(root, ["add", ".gitattributes"])
  await gitOk(root, ["commit", "-qm", "chore: filter"])
  await gitOk(root, [
    "config",
    "filter.block-record.smudge",
    `mkdir "$(pwd)${PLANNING_RECORD_EXTENSION}"; cat`,
  ])
  await expect(createPlanningBranch(root, "math-tools", "main", [mathCore])).rejects.toThrow()
  await gitOk(root, ["config", "--unset", "filter.block-record.smudge"])
  expect(await gitOk(root, ["branch", "--list", "plans/*"])).toBe("")
  expect(await gitOk(root, ["worktree", "list", "--porcelain"])).not.toContain(
    join(base, "math-tools"),
  )
  // Neither the worktree nor a temporary record file is left beside the blocking directory.
  expect(await readdir(base)).toEqual([`math-tools${PLANNING_RECORD_EXTENSION}`])

  await rm(join(base, `math-tools${PLANNING_RECORD_EXTENSION}`), { recursive: true })
  const retried = await createPlanningBranch(root, "math-tools", "main", [mathCore])
  expect(retried.branch).toBe("plans/math-tools")
  expect((await listPlanningRecords(root)).map((record) => record.branch)).toEqual([
    "plans/math-tools",
  ])
})

test("a failed cleanup of an unrecorded branch is reported beside the record write's failure", async () => {
  const root = await fixture()
  const worktree = join(planningDirectory(root), "math-tools")
  // As above the smudge filter blocks the record file, and it also leaves a file in a read-only
  // directory of the new worktree, so the cleanup's forced removal of the worktree fails as well.
  await writeFile(join(root, ".gitattributes"), "README.md filter=block-record\n")
  await gitOk(root, ["add", ".gitattributes"])
  await gitOk(root, ["commit", "-qm", "chore: filter"])
  await gitOk(root, [
    "config",
    "filter.block-record.smudge",
    `mkdir "$(pwd)${PLANNING_RECORD_EXTENSION}"; mkdir held; touch held/file; chmod 555 held; cat`,
  ])
  const failure = await createPlanningBranch(root, "math-tools", "main", [mathCore]).then(
    () => undefined,
    (error: unknown) => error,
  )
  await gitOk(root, ["config", "--unset", "filter.block-record.smudge"])
  await chmod(join(worktree, "held"), WRITABLE_DIRECTORY_MODE)
  expect(failure).toBeInstanceOf(AggregateError)
  const [original, cleanupFailure] = (failure as AggregateError).errors
  expect((failure as AggregateError).cause).toBe(original)
  expect((failure as Error).message).toBe((original as Error).message)
  expect((original as NodeJS.ErrnoException).code).toBe("EISDIR")
  expect((cleanupFailure as Error).message).toContain(
    "planning branch plans/math-tools cleanup failed",
  )
  expect((cleanupFailure as Error).message).toContain(worktree)
  // The failed removal skipped no later step: the unrecorded branch is still deleted.
  expect(await gitOk(root, ["branch", "--list", "plans/*"])).toBe("")
})

test("a batch whose plan numbers another process reserved while it was created is refused before authoring", async () => {
  const root = await fixture()
  const rival = await createPlanningBranch(root, "rival", "main", [
    { ...mathCore, slug: "math-other" },
  ])
  const rivalRecord = `${rival.directory}${PLANNING_RECORD_EXTENSION}`
  const held = `${rivalRecord}.held`
  cleanup.push(held)
  // The rival's record is out of sight while this batch numbers its plans, and the smudge filter
  // that runs while this batch's worktree is checked out saves it again, as another process
  // saving its own record between this batch's numbering and its save would.
  await rename(rivalRecord, held)
  await writeFile(join(root, ".gitattributes"), "README.md filter=rival-record\n")
  await gitOk(root, ["add", ".gitattributes"])
  await gitOk(root, ["commit", "-qm", "chore: filter"])
  await gitOk(root, ["config", "filter.rival-record.smudge", `mv '${held}' '${rivalRecord}'; cat`])
  await expect(createPlanningBranch(root, "math-tools", "main", [mathCore])).rejects.toThrow(
    "plan number 0001 was reserved by planning batch plans/rival while plans/math-tools was created",
  )
  await gitOk(root, ["config", "--unset", "filter.rival-record.smudge"])
  // Nothing of the refused batch is left: no record, no worktree and no branch.
  expect((await listPlanningRecords(root)).map((record) => record.branch)).toEqual(["plans/rival"])
  expect(
    await gitOk(root, ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/plans/"]),
  ).toBe("plans/rival\n")
  expect(await gitOk(root, ["worktree", "list", "--porcelain"])).not.toContain(
    join(planningDirectory(root), "math-tools"),
  )
})

test("an existing branch is detected even when a tag shares its name", async () => {
  const root = await fixture()
  const first = await createPlanningBranch(root, "math-tools", "main", [mathCore])
  await gitOk(root, ["tag", first.branch])
  const second = await createPlanningBranch(root, "math-tools", "main", [
    { ...mathCore, slug: "math-ui" },
  ])
  expect(second.branch).toBe("plans/math-tools-2")
  expect(second.plans.map((plan) => plan.slug)).toEqual(["0002-math-ui"])
})

test("a name claimed by another process after the snapshot is skipped, never overwritten", async () => {
  const root = await fixture()
  const baseOid = await revParse(root, "refs/heads/main")
  // Another process claims plans/math-tools after this attempt listed no plans/ branches.
  await gitOk(root, ["update-ref", "refs/heads/plans/math-tools", baseOid])
  expect(await claimPlanningBranch(root, "math-tools", baseOid, new Set())).toBe(
    "plans/math-tools-2",
  )
  expect(await revParse(root, "refs/heads/plans/math-tools")).toBe(baseOid)
  expect(await revParse(root, "refs/heads/plans/math-tools-2")).toBe(baseOid)
})

test("a claim failure other than a taken name propagates without advancing", async () => {
  const root = await fixture()
  const baseOid = await revParse(root, "refs/heads/main")
  // A nested ref makes the bare name impossible to create although it does not exist.
  await gitOk(root, ["update-ref", "refs/heads/plans/math-tools/nested", baseOid])
  await expect(claimPlanningBranch(root, "math-tools", baseOid, new Set())).rejects.toThrow(
    "cannot create planning branch plans/math-tools",
  )
  expect(await gitOk(root, ["branch", "--list", "plans/math-tools-*"])).toBe("")
})

test("a failed attach removes only the branch this attempt claimed", async () => {
  const root = await fixture()
  const baseOid = await revParse(root, "refs/heads/main")
  await gitOk(root, ["update-ref", "refs/heads/plans/math-tools", baseOid])
  // A non-empty directory where the claimed branch's worktree belongs fails the attach.
  const blocked = join(planningDirectory(root), "math-tools-2")
  await mkdir(blocked, { recursive: true })
  await writeFile(join(blocked, "occupied"), "foreign\n")
  await expect(createPlanningBranch(root, "math-tools", "main", [mathCore])).rejects.toThrow()
  expect(await revParse(root, "refs/heads/plans/math-tools")).toBe(baseOid)
  expect((await gitOk(root, ["branch", "--list", "plans/*"])).trim()).toBe("plans/math-tools")
})
