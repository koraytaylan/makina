import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { buildDirectory, removeBuildDirectory } from "../src/execution.ts"
import { runExecutionChecks } from "../src/executionWitness.ts"
import { lstatIfPresent } from "../src/fsPath.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { isolatedCheckout } from "../src/lifecycle.ts"
import { guardedCheckout } from "../src/lifecycleProof.ts"
import { noop } from "../src/noop.ts"
import { forEachSequentially } from "../src/sequential.ts"
import type { Gate } from "../src/types.ts"
import { removeFixtures } from "./execution.ts"
import {
  executionChecks,
  fixture,
  INITIAL,
  LIFECYCLE_TEST_TIMEOUT_MS,
  lifecycleDirectories,
  manifest,
  quietWitness,
  scratchDirectory,
} from "./lifecycleFixtures.ts"
import { required } from "./required.ts"

afterEach(() => removeFixtures(lifecycleDirectories.splice(0)))

setDefaultTimeout(LIFECYCLE_TEST_TIMEOUT_MS)

test("a host scratch checkout rooted at another worktree of the repository is not attributed to a witness", async () => {
  const { root } = await fixture()
  const outside = await realpath(await scratchDirectory())
  // Another worktree of the same repository, such as a planning checkout, roots its own scratch.
  const sibling = join(outside, "sibling")
  await gitOk(root, ["worktree", "add", "-q", "--detach", sibling])
  /** A host disposable checkout of `root` that stays registered until `release` runs. */
  const rootDisposable = async () => {
    const hold = Promise.withResolvers<void>()
    const registered = Promise.withResolvers<void>()
    const done = isolatedCheckout(
      root,
      "HEAD",
      async () => {
        registered.resolve()
        await hold.promise
      },
      quietWitness,
    )
    await registered.promise
    return { release: () => hold.resolve(), done }
  }
  let late: Awaited<ReturnType<typeof rootDisposable>> | undefined
  try {
    // Registered before the guard and removed during it.
    const early = await rootDisposable()
    const result = await guardedCheckout(
      sibling,
      "HEAD",
      async () => {
        early.release()
        await early.done
        // Registered during the guard and still registered at its final read.
        late = await rootDisposable()
        return "quiet"
      },
      quietWitness,
    )
    expect(result).toBe("quiet")
  } finally {
    late?.release()
    await late?.done
    await gitOk(root, ["worktree", "remove", "--force", sibling]).catch(() => undefined)
    await removeBuildDirectory(sibling)
  }
})

test("a witness's detached worktree beside host scratch under the shared build root is reported", async () => {
  const { root } = await fixture()
  const directory = buildDirectory(root)
  const leaked = join(directory, "not-scratch", "leak")
  await mkdir(directory, { recursive: true })
  const reported = join(await realpath(directory), "not-scratch", "leak")
  try {
    await expect(
      guardedCheckout(
        root,
        "HEAD",
        (checkout) => gitOk(checkout, ["worktree", "add", "-q", "--detach", leaked]),
        quietWitness,
      ),
    ).rejects.toThrow(`Execution witness changed shared Git state: worktree ${reported}`)
  } finally {
    await gitOk(root, ["worktree", "remove", "--force", leaked]).catch(() => undefined)
    await gitOk(root, ["worktree", "prune"])
    await removeBuildDirectory(root)
  }
})

test("a witness that checks out a branch itself cannot create or reset it unnoticed", async () => {
  const { root } = await fixture()
  await gitOk(root, ["branch", "feature"])
  await writeFile(join(root, "extra.txt"), "advance HEAD past feature\n")
  await commitAll(root, "test: execution contract")
  const feature = await revParse(root, "refs/heads/feature")
  await forEachSequentially(
    [
      ["git checkout -q -B feature", "refs/heads/feature"],
      ["git switch -q -c witness-created", "refs/heads/witness-created"],
    ],
    async ([command, ref]) => {
      const branch: Gate = {
        name: "branch-switch",
        command: required(command, "command"),
        scope: "task",
      }
      const checks = executionChecks().map((check) => {
        if (check.name === "bootstrap-route") {
          return { ...check, actions: [INITIAL, branch] }
        }
        return check
      })
      const plan = await manifest(root, checks)
      await expect(runExecutionChecks(root, plan, () => undefined)).rejects.toThrow(
        `Execution witness changed shared Git state: ref ${ref}`,
      )
    },
  )
  expect(feature).not.toBe(await revParse(root, "HEAD"))
  let directory = ""
  await expect(
    isolatedCheckout(
      root,
      "HEAD",
      async (checkout) => {
        directory = checkout
        await gitOk(checkout, ["switch", "-q", "-c", "unguarded-witness"])
      },
      quietWitness,
    ),
  ).rejects.toThrow(
    "Execution witness checked out branch refs/heads/unguarded-witness in its disposable checkout",
  )
  expect(await lstatIfPresent(directory)).toBeUndefined()
})

test("disposable witness checkouts refuse new history and are removed even when the witness throws", async () => {
  const { root } = await fixture()
  const head = await revParse(root, "HEAD")
  const registered = await gitOk(root, ["worktree", "list", "--porcelain"])
  const settled = async (directory: string) => {
    expect(directory).not.toBe("")
    expect(await lstatIfPresent(directory)).toBeUndefined()
    expect(await gitOk(root, ["worktree", "list", "--porcelain"])).toBe(registered)
    expect(await revParse(root, "HEAD")).toBe(head)
    expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
  }
  let committed = ""
  await expect(
    isolatedCheckout(
      root,
      "HEAD",
      async (directory) => {
        committed = directory
        await gitOk(directory, [
          "commit",
          "-q",
          "--no-verify",
          "--allow-empty",
          "-m",
          "test: add witness history",
        ])
      },
      quietWitness,
    ),
  ).rejects.toThrow("Execution witness changed Git history")
  await settled(committed)
  const failure = new Error("witness failed")
  let thrown = ""
  await expect(
    isolatedCheckout(
      root,
      "HEAD",
      async (directory) => {
        thrown = directory
        await writeFile(join(directory, "scratch.txt"), "partial witness output\n")
        throw failure
      },
      quietWitness,
    ),
  ).rejects.toBe(failure)
  await settled(thrown)
})

test("a successful witness that commits and switches branches reports every violation", async () => {
  const { root } = await fixture()
  const registered = await gitOk(root, ["worktree", "list", "--porcelain"])
  let branched = ""
  const rejected = await isolatedCheckout(
    root,
    "HEAD",
    async (directory) => {
      branched = directory
      await gitOk(directory, ["commit", "-q", "--no-verify", "--allow-empty", "-m", "test: x"])
      await gitOk(directory, ["checkout", "-q", "-b", "witness-branched"])
      return "accepted"
    },
    quietWitness,
  ).catch((error: unknown) => error as Error)
  expect(rejected).toBeInstanceOf(Error)
  expect((rejected as Error).message).toBe(
    "Execution witness changed Git history\nExecution witness checked out branch refs/heads/witness-branched in its disposable checkout",
  )
  await gitOk(root, ["branch", "-D", "witness-branched"])
  expect(await lstatIfPresent(branched)).toBeUndefined()
  expect(await gitOk(root, ["worktree", "list", "--porcelain"])).toBe(registered)
})

test("a disposable checkout names its caller's scope and keeps a failing work's error", async () => {
  const { root } = await fixture()
  await expect(
    isolatedCheckout(
      root,
      "HEAD",
      (directory) => gitOk(directory, ["switch", "-q", "-c", "review-branch"]),
      { onCleanupFailure: noop, scope: "integration review" },
    ),
  ).rejects.toThrow(
    "Integration review checked out branch refs/heads/review-branch in its disposable checkout",
  )
  const failure = new Error("review batch failed")
  const rejected = await isolatedCheckout(
    root,
    "HEAD",
    async (directory) => {
      await gitOk(directory, ["commit", "-q", "--no-verify", "--allow-empty", "-m", "test: x"])
      await gitOk(directory, ["switch", "-q", "-c", "failing-review"])
      throw failure
    },
    { onCleanupFailure: noop, scope: "integration review" },
  ).catch((error: unknown) => error as Error)
  expect(rejected.message).toBe(
    "review batch failed\nIntegration review changed Git history\nIntegration review checked out branch refs/heads/failing-review in its disposable checkout",
  )
  expect(rejected.cause).toBe(failure)
  await gitOk(root, ["branch", "-D", "review-branch", "failing-review"])
})
