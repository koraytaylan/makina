/** Recovery refusals that leave every checkout and checkpoint unchanged. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { acquireLock } from "../src/checkpointLock.ts"
import { MERGED_AS_KEY } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { withFrontmatter } from "../src/planFrontmatter.ts"
import { recoverFactoryRun } from "../src/recover.ts"
import { verifyFactoryRunRecovery } from "../src/recoverVerify.ts"
import { EXECUTABLE_MODE, removeFixtures } from "./execution.ts"
import {
  CONFLICT_REFUSAL,
  completedFixture,
  fixture,
  RECOVERY_TEST_TIMEOUT_MS,
  REL,
  recoveryDirectories,
  SLUG,
} from "./recoverFixture.ts"
import { required } from "./required.ts"

/** The refusal a kind must name; every other kind only has to refuse. */
const SPECIFIC_REFUSALS: Readonly<Partial<Record<string, RegExp>>> = { conflict: CONFLICT_REFUSAL }

setDefaultTimeout(RECOVERY_TEST_TIMEOUT_MS)
afterEach(() => removeFixtures(recoveryDirectories.splice(0)))

test.each(["base", "plan", "task", "conflict", "completion", "ownership", "active"])(
  "refuses unsafe %s recovery before changing any checkout or checkpoint",
  async (kind) => {
    const h = await fixture()
    if (kind === "base") {
      await writeFile(join(h.root, REL, "STATUS.md"), "user work\n")
    }
    if (kind === "plan") {
      await writeFile(join(h.path, "user.txt"), "keep\n")
    }
    if (kind === "task") {
      await writeFile(join(h.taskPath, "user.txt"), "keep\n")
    }
    if (kind === "conflict") {
      await writeFile(join(h.taskPath, "implementation.ts"), "keep\n")
      await commitAll(h.taskPath, "chore: fixture")
      await writeFile(join(h.root, "implementation.ts"), "different\n")
      await commitAll(h.root, "chore: fixture")
    }
    if (kind === "completion") {
      required(h.checkpoint.tasks.a, "h checkpoint tasks a").landingOid = "not-a-commit"
    }
    if (kind === "ownership") {
      h.checkpoint.integrationWorktree = h.root
    }
    if (kind === "active") {
      h.checkpoint.phase = "running"
    }
    await saveCheckpoint(h.root, h.checkpoint)
    const before = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
    const head = await revParse(h.path, "HEAD")
    const taskHead = await revParse(h.taskPath, "HEAD")
    const refusal = recoverFactoryRun(h.root, "4")
    await expect(refusal).rejects.toThrow(SPECIFIC_REFUSALS[kind])
    expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(before)
    expect(await revParse(h.path, "HEAD")).toBe(head)
    expect(await revParse(h.taskPath, "HEAD")).toBe(taskHead)
  },
)

test("refuses recovery over a plan record hidden by a self-ignoring nested .gitignore", async () => {
  const h = await fixture()
  // `*` ignores both the forged file and the .gitignore itself, so a plain status shows nothing.
  await mkdir(join(h.root, REL, "hidden"))
  await writeFile(join(h.root, REL, "hidden/.gitignore"), "*\n")
  await writeFile(join(h.root, REL, "hidden/forged.txt"), "forged\n")
  expect((await gitOk(h.root, ["status", "--porcelain", "--", REL])).trim()).toBe("")
  const before = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  const head = await revParse(h.path, "HEAD")
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    "refused: recovery requires clean published plan records",
  )
  expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(before)
  expect(await revParse(h.path, "HEAD")).toBe(head)
})

/** Recovery refusals that guard foreign or hijacked checkouts, each with its exact message. */
const OWNERSHIP_REFUSALS: [
  string,
  (h: Awaited<ReturnType<typeof fixture>>) => Promise<string> | string,
][] = [
  [
    "a root checkout on a non-base branch",
    async (h) => {
      await gitOk(h.root, ["switch", "-q", "-c", "elsewhere"])
      return "refused: recovery must run on the saved, configured base branch"
    },
  ],
  [
    "a saved base branch that differs from the configured base",
    (h) => {
      h.checkpoint.baseBranch = "main"
      return "refused: recovery must run on the saved, configured base branch"
    },
  ],
  [
    "a published completion landed off the base",
    async (h) => {
      const record = join(h.root, REL, "tasks/0101-a.md")
      await writeFile(
        record,
        withFrontmatter(await readFile(record, "utf8"), {
          [MERGED_AS_KEY]: JSON.stringify(h.oldHead),
        }),
      )
      await commitAll(h.root, "chore: fixture")
      return `refused: landing ${h.oldHead} of completed task a is not on the base`
    },
  ],
  [
    "a pending task branch checked out outside its factory checkout",
    async (h) => {
      await gitOk(h.root, ["worktree", "remove", "--force", h.taskPath])
      await gitOk(h.root, ["worktree", "prune"])
      const foreign = join(slugDir(h.root, SLUG), "foreign")
      await gitOk(h.root, [
        "worktree",
        "add",
        foreign,
        required(h.checkpoint.tasks.b, "h checkpoint tasks b").branch,
      ])
      return `refused: owned branch ${required(h.checkpoint.tasks.b, "h checkpoint tasks b").branch} is checked out outside its factory checkout`
    },
  ],
  [
    "a saved task checkout outside factory ownership",
    (h) => {
      required(h.checkpoint.tasks.b, "h checkpoint tasks b").worktree = h.root
      return "refused: saved task b is outside factory ownership"
    },
  ],
  [
    "a saved task branch outside factory ownership",
    (h) => {
      required(h.checkpoint.tasks.b, "h checkpoint tasks b").branch = "develop"
      return "refused: saved task b is outside factory ownership"
    },
  ],
]

test.each(OWNERSHIP_REFUSALS)(
  "refuses recovery over %s without changing any checkout or checkpoint",
  async (_kind, arrange) => {
    const h = await fixture()
    const refusal = await arrange(h)
    await saveCheckpoint(h.root, h.checkpoint)
    const before = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
    const rootHead = await revParse(h.root, "HEAD")
    const head = await revParse(h.path, "HEAD")
    const taskBranch = `refs/heads/makina/${SLUG}/b`
    const taskHead = await revParse(h.root, taskBranch)
    await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(refusal)
    expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(before)
    expect(await revParse(h.root, "HEAD")).toBe(rootHead)
    expect(await revParse(h.path, "HEAD")).toBe(head)
    expect(await revParse(h.root, taskBranch)).toBe(taskHead)
    expect(
      (await readdir(slugDir(h.root, SLUG))).filter((name) => name.startsWith("recovery-")),
    ).toEqual([])
  },
)

test("a checkout changed between admission and its rewrite stops recovery before it is moved", async () => {
  const h = await fixture()
  // A real smudge filter is the seam: advancing the integration checkout writes the recovered
  // files through it, and it edits the pending task checkout after recovery admitted it clean.
  const filter = join(slugDir(h.root, SLUG), "smudge")
  const target = JSON.stringify(join(h.taskPath, "user.txt"))
  await writeFile(filter, `#!/bin/sh\nprintf 'edited during recovery\\n' > ${target}\ncat\n`)
  await chmod(filter, EXECUTABLE_MODE)
  await gitOk(h.root, ["config", "filter.seam.smudge", filter])
  await mkdir(join(h.root, ".git", "info"), { recursive: true })
  await writeFile(join(h.root, ".git", "info", "attributes"), "* filter=seam\n")
  const before = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  const taskHead = await revParse(h.taskPath, "HEAD")
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    `refused: checkout changed during recovery: ${h.taskPath}`,
  )
  expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(before)
  expect(await revParse(h.taskPath, "HEAD")).toBe(taskHead)
  expect(await readFile(join(h.taskPath, "user.txt"), "utf8")).toBe("edited during recovery\n")
})

test("a live run lock prevents recovery", async () => {
  const h = await fixture()
  const release = await acquireLock(h.root, SLUG)
  try {
    await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow("appears active")
  } finally {
    await release()
  }
})

test("a clean checkout with an unresolved Git operation is not mutated", async () => {
  const h = await fixture()
  const marker = (
    await gitOk(h.taskPath, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "CHERRY_PICK_HEAD",
    ])
  ).trim()
  await writeFile(marker, `${h.oldHead}\n`)
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow("unresolved Git operation")
  expect((await loadCheckpoint(h.root, SLUG))?.base).toBe(h.checkpoint.base)
  expect(await revParse(h.path, "HEAD")).toBe(h.oldHead)
})

test("repair acceptance pins resumable integration edits while recovery refuses to move them", async () => {
  const h = await completedFixture()
  expect(await recoverFactoryRun(h.root, "4")).toContain("Recovered")
  await verifyFactoryRunRecovery(h.root, SLUG)
  const head = await revParse(h.path, "HEAD")
  await writeFile(join(h.path, "unaccepted.ts"), "resumable work\n")
  await verifyFactoryRunRecovery(h.root, SLUG)
  expect(await revParse(h.path, "HEAD")).toBe(head)
  expect(await readFile(join(h.path, "unaccepted.ts"), "utf8")).toBe("resumable work\n")
  const state = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  await writeFile(join(h.root, "base.ts"), "advance the base\n")
  await commitAll(h.root, "chore: fixture")
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    "holds resumable interrupted integration edits; resume implementation to preserve them",
  )
  expect(await revParse(h.path, "HEAD")).toBe(head)
  expect(await readFile(join(h.path, "unaccepted.ts"), "utf8")).toBe("resumable work\n")
  expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(state)
})

test("refused recovery with refreshAmendments leaves amendment budgets unchanged on disk", async () => {
  const h = await fixture()
  h.checkpoint.tasks.a = {
    ...h.checkpoint.tasks.a,
    amendmentAttempts: 2,
    toolchainAmendments: 1,
  }
  await saveCheckpoint(h.root, h.checkpoint)
  await gitOk(h.root, ["switch", "-q", "-c", "elsewhere"])
  const before = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  await expect(recoverFactoryRun(h.root, "4", { refreshAmendments: true })).rejects.toThrow(
    "refused: recovery must run on the saved, configured base branch",
  )
  expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(before)
})
