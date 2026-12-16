import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { delimiter, dirname, join } from "node:path"
import { shellQuote } from "../src/execution.ts"
import { PATH_KEY } from "../src/externalKeys.ts"
import { lstatIfPresent } from "../src/fsPath.ts"
import { gitOk } from "../src/git.ts"
import { listWorktrees, parseWorktreeListing, withDisposableWorktree } from "../src/gitWorktree.ts"
import { hostEnvironment } from "../src/hostEnvironment.ts"
import { withEnv } from "./env.ts"
import { removeFixtures, sh } from "./execution.ts"
import { gitDirectories, repository } from "./gitFixtures.ts"
import { programStub } from "./programStub.ts"

afterEach(() => removeFixtures(gitDirectories.splice(0)))

test("a disposable checkout refuses an occupied directory and preserves its files", async () => {
  const { root, scratch } = await repository()
  await mkdir(scratch)
  const personal = join(scratch, "personal.txt")
  await writeFile(personal, "personal\n")

  await expect(
    withDisposableWorktree(root, { ref: "HEAD", directory: scratch }, () =>
      Promise.reject(new Error("work should not run")),
    ),
  ).rejects.toThrow(`disposable checkout path already exists: ${scratch}`)
  expect(await readFile(personal, "utf8")).toBe("personal\n")
})

test("a disposable checkout refuses a path already registered to a missing worktree", async () => {
  const { root, scratch } = await repository()
  const offline = join(dirname(scratch), "offline")
  await gitOk(root, ["worktree", "add", "-q", "-b", "personal", scratch])
  await writeFile(join(scratch, "tracked.txt"), "staged\n")
  await gitOk(scratch, ["add", "tracked.txt"])
  await rename(scratch, offline)
  const before = await listWorktrees(root)

  await expect(
    withDisposableWorktree(root, { ref: "HEAD", directory: scratch }, () =>
      Promise.reject(new Error("work should not run")),
    ),
  ).rejects.toThrow(`disposable checkout path is already registered: ${scratch}`)
  expect(await listWorktrees(root)).toBe(before)
  await rename(offline, scratch)
  expect(await gitOk(scratch, ["show", ":tracked.txt"])).toBe("staged\n")
})

test("a disposable add that fails after registering leaves no checkout or registration", async () => {
  const { root, scratch } = await repository()
  const before = await listWorktrees(root)
  const git = shellQuote((await sh(root, "command -v git")).output.trim())
  const stub = await programStub(
    "git",
    [
      'case "$*" in',
      `  *"worktree add --detach "*) ${git} "$@" || exit`,
      `    rm -rf ${shellQuote(scratch)}`,
      "    echo 'injected failure after registration' >&2; exit 1 ;;",
      "esac",
      `exec ${git} "$@"`,
    ].join("\n"),
  )

  await withEnv(
    { [PATH_KEY]: `${stub}${delimiter}${hostEnvironment()[PATH_KEY] ?? ""}` },
    async () => {
      await expect(
        withDisposableWorktree(root, { ref: "HEAD", directory: scratch }, () =>
          Promise.reject(new Error("work should not run")),
        ),
      ).rejects.toThrow("injected failure after registration")
    },
  )

  expect(await listWorktrees(root)).toBe(before)
  expect(await lstatIfPresent(scratch)).toBeUndefined()
})

test("a disposable checkout removes its missing registration and preserves another checkout's staged changes", async () => {
  const { root, scratch } = await repository()
  const personal = join(dirname(scratch), "personal")
  const offline = join(dirname(scratch), "offline")
  await gitOk(root, ["worktree", "add", "-q", "-b", "personal", personal])
  await writeFile(join(personal, "tracked.txt"), "staged\n")
  await gitOk(personal, ["add", "tracked.txt"])
  await rename(personal, offline)

  await withDisposableWorktree(root, { ref: "HEAD", directory: scratch }, async (directory) => {
    await rm(directory, { recursive: true })
  })

  const worktrees = parseWorktreeListing(await listWorktrees(root))
  expect(worktrees).toContainEqual({
    path: personal,
    branch: "refs/heads/personal",
    prunable: true,
  })
  expect(worktrees.map(({ path }) => path)).not.toContain(scratch)
  await rename(offline, personal)
  expect(await gitOk(personal, ["show", ":tracked.txt"])).toBe("staged\n")
})
