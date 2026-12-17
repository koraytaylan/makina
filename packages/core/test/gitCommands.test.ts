import { afterEach, expect, test } from "bun:test"
import { mkdir, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Writable } from "node:stream"
import { compareCodeUnits } from "../src/compare.ts"
import { fixtureScratchRoot } from "../src/execution.ts"
import { TMPDIR_KEY } from "../src/externalKeys.ts"
import { pathPresent } from "../src/fsPath.ts"
import { acquireAll, git, gitOk } from "../src/git.ts"
import { exitStatus, feedInput } from "../src/gitProcessSettle.ts"
import { branchHead, gitCommonDir, revParse } from "../src/gitRepository.ts"
import { diffNameOnly, hasStagedChanges, uncommittedPaths } from "../src/gitStatus.ts"
import { commitAll, showIfPresent, writeBlob } from "../src/gitTree.ts"
import { runCleanupSteps } from "../src/gitWorktree.ts"
import { noop } from "../src/noop.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { withEnv } from "./env.ts"
import { initTestRepository, removeFixtures } from "./execution.ts"
import {
  DESCENDANT_HOLD_SECONDS,
  gitDirectories,
  LARGE_INPUT_BYTES,
  MISSING_OBJECT,
  repository,
  SETTLE_BOUND_MS,
  SHORT_GIT_TIMEOUT_MS,
  scratchDirectory,
} from "./gitFixtures.ts"
import { pollUntil } from "./timing.ts"

afterEach(() => removeFixtures(gitDirectories.splice(0)))

/** Calls made in one process, enough to outlast the garbage collection of earlier children. */
const REPEATED_GIT_CALLS = 12
/** A full object id, newline-terminated, as `rev-parse` prints it. */
const OBJECT_ID_LINE = /^[0-9a-f]{40}\n$/u

test("repeated Git calls keep their output across garbage collection", async () => {
  // Bun on macOS closed a collected child's passed output descriptors, so a later call's output failed with EBADF.
  const { root } = await repository()
  await forEachSequentially(Array.from({ length: REPEATED_GIT_CALLS }), async () => {
    expect(await gitOk(root, ["rev-parse", "HEAD"])).toMatch(OBJECT_ID_LINE)
    Bun.gc(true)
  })
})

test("a Git call keeps its output out of the system temporary directory", async () => {
  const { root } = await repository()
  const fileAsDirectory = join(await scratchDirectory(), "not-a-directory")
  await writeFile(fileAsDirectory, "")
  const head = await withEnv({ [TMPDIR_KEY]: fileAsDirectory }, () =>
    gitOk(root, ["rev-parse", "HEAD"]),
  )
  expect(head).toMatch(OBJECT_ID_LINE)
})

test("a Git invocation failure names its arguments and directory", async () => {
  const missing = join(fixtureScratchRoot(), "makina-git-missing-directory")
  const failure = git(missing, ["status", "--porcelain"])
  await expect(failure).rejects.toThrow(`git status --porcelain failed in ${missing}`)
  await expect(failure).rejects.toHaveProperty("cause")
})

test("a failing Git exit with no diagnostics still names its exit code", async () => {
  const { root } = await repository()
  await expect(gitOk(root, ["diff", "--quiet", "HEAD", "--", "tracked.txt"])).resolves.toBe("")
  await writeFile(join(root, "tracked.txt"), "changed\n")
  await expect(gitOk(root, ["diff", "--quiet", "HEAD", "--", "tracked.txt"])).rejects.toThrow(
    `git diff --quiet HEAD -- tracked.txt failed in ${root}: exit 1`,
  )
})

test("Git closing its pipe silently settles a pending write without masking other input failures", async () => {
  const stdin = new Writable({ write: noop })
  const input = feedInput(stdin, "unread")
  const status = () =>
    exitStatus({
      command: "git",
      cwd: ".",
      code: 0,
      signal: null,
      timedOut: false,
      inputPending: input.pending(),
      inputError: input.error(),
    })
  expect(status).toThrow("input was not delivered")
  stdin.destroy()
  await input.settled
  expect(stdin.writableFinished).toBe(false)
  expect(status()).toBe(0)
  stdin.emit("error", new Error("write failed"))
  expect(status).toThrow("write failed")
})

test("git input that Git exits without reading is not an error; its exit status decides", async () => {
  const { root } = await repository()
  const input = "x".repeat(LARGE_INPUT_BYTES)
  const result = await git(root, ["rev-parse", "HEAD"], { input })
  expect(result.code).toBe(0)
  expect(result.stdout.trim()).toBe(
    await gitOk(root, ["rev-parse", "HEAD"]).then((out) => out.trim()),
  )
  expect((await git(root, ["cat-file", "-e", MISSING_OBJECT], { input })).code).not.toBe(0)
})

test("a Git call settles on its own exit even while a descendant still holds its output", async () => {
  const { root } = await repository()
  // The alias's shell exits at once, leaving a background sleep that inherited Git's output:
  // a pipe would stay open until the sleep ends, but the reaped exit decides completion.
  const alias = `alias.held=!sleep ${DESCENDANT_HOLD_SECONDS} & printf done`
  const started = performance.now()
  const result = await git(root, ["-c", alias, "held"])
  expect(performance.now() - started).toBeLessThan(SETTLE_BOUND_MS)
  expect(result).toEqual({ code: 0, stdout: "done", stderr: "" })
})

for (const code of [0, 1]) {
  test(`Git exit ${code} leaves no descendant able to write to the checkout`, async () => {
    const { root } = await repository()
    const marker = join(root, "late")
    const alias = `alias.held=!(trap "" TERM; sleep 0.2; echo late > late) & exit ${code}`
    expect((await git(root, ["-c", alias, "held"])).code).toBe(code)
    expect(await pollUntil(() => pathPresent(marker), { attempts: 10, intervalMs: 50 })).toBe(false)
  })
}

test("a bounded git invocation rejects with a timeout instead of waiting for a held lock", async () => {
  const { root } = await repository()
  // Git waits for this ref's lock without limit, in its own process and on nothing it reads.
  await writeFile(join(root, ".git", "refs", "heads", "held.lock"), "")
  const waiting = ["-c", "core.filesRefLockTimeout=-1", "update-ref", "refs/heads/held", "HEAD"]
  await expect(git(root, waiting, { timeoutMs: SHORT_GIT_TIMEOUT_MS })).rejects.toThrow(
    `git ${waiting.join(" ")} timed out after ${SHORT_GIT_TIMEOUT_MS}ms in ${root}`,
  )
})

test("a Git call given no input reads a closed standard input, so a command that reads one ends at once", async () => {
  const { root } = await repository()
  const started = performance.now()
  const result = await git(root, ["cat-file", "--batch"], { timeoutMs: SETTLE_BOUND_MS })
  expect(performance.now() - started).toBeLessThan(SETTLE_BOUND_MS)
  expect(result).toEqual({ code: 0, stdout: "", stderr: "" })
})

test("every linked worktree reports one absolute common Git directory, refused outside a repository", async () => {
  const { root, scratch } = await repository()
  const linked = join(scratch, "linked")
  await gitOk(root, ["worktree", "add", "-q", "-b", "linked", linked])
  const common = await realpath(join(root, ".git"))
  expect(await realpath(await gitCommonDir(root))).toBe(common)
  expect(await realpath(await gitCommonDir(linked))).toBe(common)
  expect(await gitCommonDir(linked)).toBe(await gitCommonDir(root))
  expect((await gitCommonDir(root)).endsWith("\n")).toBe(false)
  const outside = await scratchDirectory()
  await expect(gitCommonDir(outside)).rejects.toThrow("--git-common-dir failed in")
})

test("a branch head resolves through refs/heads, never a same-named tag, and refuses a missing branch", async () => {
  const { root } = await repository()
  const base = await revParse(root, "HEAD")
  await gitOk(root, ["branch", "plan/shadowed"])
  await gitOk(root, ["commit", "-q", "--allow-empty", "-m", "test: tagged"])
  const tagged = await revParse(root, "HEAD")
  await gitOk(root, ["tag", "plan/shadowed", tagged])
  expect(await branchHead(root, "plan/shadowed")).toBe(base)
  await expect(branchHead(root, "plan/absent")).rejects.toThrow(
    "refused: no local branch refs/heads/plan/absent",
  )
})

test("an optional revision read separates an absent path from a failing read, and blobs round-trip", async () => {
  const { root } = await repository()
  expect(await showIfPresent(root, "HEAD", "tracked.txt")).toBe("base\n")
  expect(await showIfPresent(root, "HEAD", "absent.txt")).toBeUndefined()
  // A missing revision is a Git failure, never an absent path.
  await expect(showIfPresent(root, MISSING_OBJECT, "tracked.txt")).rejects.toThrow()
  const blob = await writeBlob(root, "written\n")
  expect(await gitOk(root, ["cat-file", "blob", blob])).toBe("written\n")
})

test("cleanup steps run in order and each failure is reported without skipping the rest", async () => {
  const events: string[] = []
  await runCleanupSteps(
    [
      ["first", () => Promise.resolve(events.push("first"))],
      ["second", () => Promise.reject(new Error("second broke"))],
      ["third", () => Promise.resolve(events.push("third"))],
    ],
    (step, error) => events.push(`${step} failed: ${(error as Error).message}`),
  )
  expect(events).toEqual(["first", "second failed: second broke", "third"])
})

test("acquireAll releases every acquired resource and rethrows the first failure when any acquisition fails", async () => {
  const released: string[] = []
  const first = new Error("first")
  const release = (value: string) => {
    released.push(value)
    if (value === "b") {
      return Promise.reject(new Error("release failure is tolerated"))
    }
    return Promise.resolve()
  }
  await expect(
    acquireAll(
      [
        Promise.resolve("a"),
        Promise.reject(first),
        Promise.resolve("b"),
        Promise.reject(new Error("second")),
      ],
      release,
    ),
  ).rejects.toBe(first)
  expect(released).toEqual(["a", "b"])
  released.length = 0
  const acquired = await acquireAll([Promise.resolve("x"), Promise.resolve("y")], release)
  expect(acquired).toEqual(["x", "y"])
  expect(released).toEqual([])
})

test("diffNameOnly keeps whitespace and newline filenames literal and honors extra flags", async () => {
  const { root } = await repository()
  const odd = " spaced\nname.txt"
  await writeFile(join(root, odd), "odd\n")
  await gitOk(root, ["add", "--", odd])
  await gitOk(root, ["mv", "tracked.txt", "moved.txt"])
  const staged = await diffNameOnly(root, ["--cached", "--no-renames", "HEAD"])
  expect(staged.toSorted(compareCodeUnits)).toEqual(
    [odd, "moved.txt", "tracked.txt"].toSorted(compareCodeUnits),
  )
  expect(await diffNameOnly(root, ["--cached", "--diff-filter=U"])).toEqual([])
})

test("hasStagedChanges reports only index changes under the named path", async () => {
  const { root } = await repository()
  await mkdir(join(root, "record"))
  await writeFile(join(root, "record", "PLAN.md"), "plan\n")
  expect(await hasStagedChanges(root, "record")).toBe(false)
  await writeFile(join(root, "tracked.txt"), "changed\n")
  await gitOk(root, ["add", "tracked.txt"])
  expect(await hasStagedChanges(root, "record")).toBe(false)
  await gitOk(root, ["add", "--", "record"])
  expect(await hasStagedChanges(root, "record")).toBe(true)
})

test("uncommitted paths are listed NUL-delimited, untracked and spaced names included", async () => {
  const root = await scratchDirectory()
  await initTestRepository(root)
  await writeFile(join(root, "tracked.ts"), "one\n")
  await commitAll(root, "test: tracked baseline")
  await writeFile(join(root, "tracked.ts"), "two\n")
  await writeFile(join(root, "new file é.ts"), "new\n")
  await mkdir(join(root, "nested"), { recursive: true })
  await writeFile(join(root, "nested", "inner.ts"), "inner\n")
  const listed = await uncommittedPaths(root)
  expect(listed.toSorted(compareCodeUnits)).toEqual(
    ["new file é.ts", "nested/inner.ts", "tracked.ts"].toSorted(compareCodeUnits),
  )
})
