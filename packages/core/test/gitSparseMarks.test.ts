/** A sparse checkout's skip-worktree mark hides the deletion of a file its own patterns include, and the host refuses it. */
import { afterEach, describe, expect, test } from "bun:test"
import { access, mkdir, rm, writeFile } from "node:fs/promises"
import { delimiter, join, resolve } from "node:path"
import { checkoutState } from "../src/checkoutSnapshot.ts"
import { gitOk, SPARSE_CHECK_RULES } from "../src/git.ts"
import { diffNameOnly, statusClean, uncommittedPaths } from "../src/gitStatus.ts"
import { commitAll } from "../src/gitTree.ts"
import { hostEnvironment } from "../src/hostEnvironment.ts"
import { reloadSafeRegistry } from "../src/hostRegistry.ts"
import { withEnv } from "./env.ts"
import { initTestRepository, scratchDirectories, sh } from "./execution.ts"
import { programStub } from "./programStub.ts"

const scratch = scratchDirectories("makina-git-sparse-marks-")

/** The variable that holds the programs' search path. */
const PATH_KEY = "PATH"

/** Git's exit status for a command it does not know, which an older Git answers `sparse-checkout check-rules` with. */
const USAGE_EXIT = 129

/** What a stub of Git does to the command that asks which paths a sparse checkout's rules include. */
const UNKNOWN_SUBCOMMAND = `case "$*" in *check-rules*) echo "unknown subcommand" >&2; exit ${USAGE_EXIT};; esac`

/**
 * Whether the Git a test runs answers which paths a sparse checkout's rules include (`sparse-checkout
 * check-rules`, Git 2.41 and newer): an older Git does not know the command and answers a usage error.
 */
const CHECK_RULES_KNOWN =
  (await sh(await scratch(), "git init -q && git sparse-checkout check-rules -z </dev/null"))
    .code !== USAGE_EXIT

/** The memory of a Git that has no such command is forgotten, so one test's stub never reaches the next. */
afterEach(() => {
  reloadSafeRegistry(SPARSE_CHECK_RULES, () => ({ missing: false })).missing = false
})

/** A repository with two files at its top, one in `kept` and one in `other`. */
async function repository(): Promise<string> {
  const root = join(await scratch(), "repository")
  await mkdir(join(root, "kept"), { recursive: true })
  await mkdir(join(root, "other"))
  await initTestRepository(root)
  await writeFile(join(root, "first.txt"), "one\n")
  await writeFile(join(root, "second.txt"), "one\n")
  await writeFile(join(root, "kept", "third.txt"), "one\n")
  await writeFile(join(root, "other", "fourth.txt"), "one\n")
  await commitAll(root, "test: base")
  return root
}

/** A linked checkout of a repository, with a sparse checkout that `patterns` sets and `first.txt` deleted and marked skip-worktree. */
async function hidingCheckout(patterns: readonly string[]): Promise<string> {
  const linked = join(await scratch(), "linked")
  await gitOk(await repository(), ["worktree", "add", "-q", "-b", "linked", linked])
  await gitOk(linked, ["sparse-checkout", "set", ...patterns])
  await rm(join(linked, "first.txt"))
  await gitOk(linked, ["update-index", "--skip-worktree", "--", "first.txt"])
  return linked
}

/** The refusal of `root` for the marked `paths`, whose absence the sparse checkout's own patterns include. */
function refusalOf(root: string, paths: string): string {
  return `refused: the index of ${root} marks ${paths} skip-worktree though the sparse checkout's own patterns include them, so Git reports no deletion there; makina judges no checkout whose index hides a path: bring them back with "git sparse-checkout reapply", and run again`
}

const CONE = ["--cone", "kept"]
const NON_CONE = ["--no-cone", "/*", "!/second.txt"]

describe.skipIf(!CHECK_RULES_KNOWN)(
  "a Git that answers which paths the sparse patterns include",
  () => {
    test.each([
      ["cone", CONE],
      ["non-cone", NON_CONE],
    ])(
      "a deleted file the %s sparse patterns include, marked skip-worktree, is hidden from no status, diff, snapshot or commit: the linked checkout is refused",
      async (_mode, patterns) => {
        const root = await hidingCheckout(patterns)
        const refusal = refusalOf(root, "first.txt")
        await expect(statusClean(root)).rejects.toThrow(refusal)
        await expect(uncommittedPaths(root)).rejects.toThrow(refusal)
        await expect(diffNameOnly(root, ["HEAD"])).rejects.toThrow(refusal)
        await expect(checkoutState(root)).rejects.toThrow(refusal)
        await expect(commitAll(root, "host: accept")).rejects.toThrow(refusal)
      },
    )

    test("the refusal is made from a directory inside the checkout, naming the path as that directory reads it", async () => {
      const root = await hidingCheckout(CONE)
      const inside = join(root, "kept")
      await expect(statusClean(inside)).rejects.toThrow(refusalOf(inside, "../first.txt"))
    })

    test("the refusal's own instruction works: after a reapply the same call answers and tells the truth", async () => {
      const root = await hidingCheckout(CONE)
      await expect(statusClean(root)).rejects.toThrow(refusalOf(root, "first.txt"))
      await gitOk(root, ["sparse-checkout", "reapply"])
      await access(join(root, "first.txt"))
      expect(await statusClean(root)).toBe(true)
      await rm(join(root, "first.txt"))
      expect(await uncommittedPaths(root)).toEqual(["first.txt"])
    })

    test("a check that fails for any other reason fails the call with Git's own failure", async () => {
      const root = await hidingCheckout(CONE)
      const patterns = (
        await gitOk(root, ["rev-parse", "--git-path", "info/sparse-checkout"])
      ).trim()
      await rm(resolve(root, patterns))
      await expect(statusClean(root)).rejects.toThrow(
        "unable to load existing sparse-checkout patterns",
      )
    })
  },
)

test("a file outside the sparse patterns that the sparse checkout itself marked refuses nothing", async () => {
  const root = await hidingCheckout(CONE)
  await gitOk(root, ["update-index", "--no-skip-worktree", "--", "first.txt"])
  await writeFile(join(root, "first.txt"), "one\n")
  expect((await gitOk(root, ["ls-files", "-v", "--", "other"])).trim()).toBe("S other/fourth.txt")
  expect(await statusClean(root)).toBe(true)
  await writeFile(join(root, "second.txt"), "changed\n")
  await commitAll(root, "host: accept")
  expect(await statusClean(root)).toBe(true)
})

test("a main working tree in the same state refuses nothing: its marks are the person's", async () => {
  const root = await repository()
  await gitOk(root, ["sparse-checkout", "set", ...CONE])
  await rm(join(root, "first.txt"))
  await gitOk(root, ["update-index", "--skip-worktree", "--", "first.txt"])
  expect(await statusClean(root)).toBe(true)
})

test("a Git that has no check-rules is not asked again, and judges nothing it cannot see", async () => {
  const root = await hidingCheckout(CONE)
  const log = join(await scratch(), "git-calls")
  const real = (await sh(root, "command -v git")).output.trim()
  const stub = await programStub(
    "git",
    `echo "$*" >> '${log}'\n${UNKNOWN_SUBCOMMAND}\nexec '${real}' "$@"`,
  )
  await withEnv(
    { [PATH_KEY]: `${stub}${delimiter}${hostEnvironment()[PATH_KEY] ?? ""}` },
    async () => {
      expect(await statusClean(root)).toBe(true)
      expect(await statusClean(root)).toBe(true)
    },
  )
  const asked = (await sh(root, `grep -c check-rules '${log}'`)).output.trim()
  expect(asked).toBe("1")
})
