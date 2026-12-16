import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { realpath, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { compareCodeUnits } from "../src/compare.ts"
import { buildDirectory } from "../src/execution.ts"
import { gitOk } from "../src/git.ts"
import { isolatedCheckout } from "../src/lifecycle.ts"
import { guardedCheckout } from "../src/lifecycleProof.ts"
import {
  type RegisteredWorktree,
  type SharedGitState,
  sharedGitStateChanges,
  sharedHostScratchRoot,
} from "../src/sharedGitState.ts"
import { removeFixtures } from "./execution.ts"
import {
  BUILD_KEY_LENGTH,
  fixture,
  held,
  LIFECYCLE_TEST_TIMEOUT_MS,
  lifecycleDirectories,
  quietWitness,
  SCRATCH_BUILD,
  scratchDirectory,
} from "./lifecycleFixtures.ts"

afterEach(() => removeFixtures(lifecycleDirectories.splice(0)))

setDefaultTimeout(LIFECYCLE_TEST_TIMEOUT_MS)

test("shared Git state comparison never exempts branches first held between the reads", () => {
  const state = (refs: Record<string, string>, checkedOut: string[] = []): SharedGitState => ({
    refs: new Map(Object.entries(refs)),
    worktrees: new Map(checkedOut.map((branch) => [`/worktrees/${branch}`, held(branch)])),
    control: "control",
  })
  // A branch only the guarded checkout (or a worktree beneath it) holds is not owned elsewhere.
  const guarded = "/worktrees/witness"
  const moved = {
    refs: new Map([
      ["refs/heads/main", "a"],
      ["refs/heads/feature", "b"],
      ["refs/heads/created", "c"],
    ]),
    worktrees: new Map([
      ["/worktrees/refs/heads/main", held("refs/heads/main")],
      [guarded, held("refs/heads/feature")],
      [`${guarded}/nested`, held("refs/heads/created")],
    ]),
    control: "control",
  }
  const quiet = state({ "refs/heads/main": "a", "refs/heads/feature": "a" }, ["refs/heads/main"])
  expect(sharedGitStateChanges(quiet, moved, guarded, SCRATCH_BUILD)).toEqual([
    "ref refs/heads/created",
    "ref refs/heads/feature",
    `worktree ${guarded}/nested`,
  ])
  // Branches first held between the reads are never exempt, wherever their worktree lives.
  const unowned = [
    "ref refs/heads/created",
    "ref refs/heads/feature",
    `worktree ${guarded}`,
    `worktree ${guarded}/nested`,
  ]
  expect(sharedGitStateChanges(quiet, moved, "/worktrees/witness-sibling", SCRATCH_BUILD)).toEqual(
    unowned,
  )
  // A host-namespace worktree registered concurrently stays exempt.
  const hostTask = new Map([
    ...quiet.worktrees,
    ["/worktrees/task", held("refs/heads/makina/x/task")],
  ])
  expect(
    sharedGitStateChanges(
      quiet,
      {
        ...quiet,
        refs: new Map([...quiet.refs, ["refs/heads/makina/x/task", "t"]]),
        worktrees: hostTask,
      },
      guarded,
      SCRATCH_BUILD,
    ),
  ).toEqual([])
})

test("a witness cannot exempt a branch by creating it in a new worktree outside its checkout", async () => {
  const { root } = await fixture()
  const registered = await gitOk(root, ["worktree", "list", "--porcelain"])
  const outside = await realpath(await scratchDirectory())
  const elsewhere = join(outside, "evil")
  try {
    await expect(
      guardedCheckout(
        root,
        "HEAD",
        (checkout) => gitOk(checkout, ["worktree", "add", "-q", "-b", "evil", elsewhere]),
        quietWitness,
      ),
    ).rejects.toThrow(
      `Execution witness changed shared Git state: ref refs/heads/evil; worktree ${elsewhere}`,
    )
  } finally {
    await gitOk(root, ["worktree", "remove", "--force", elsewhere]).catch(() => undefined)
    await gitOk(root, ["worktree", "prune"])
    await gitOk(root, ["branch", "-D", "evil"]).catch(() => undefined)
  }
  expect(await gitOk(root, ["worktree", "list", "--porcelain"])).toBe(registered)
})
const SCRATCH_KEY = "a".repeat(BUILD_KEY_LENGTH)
const OTHER_KEY = "b".repeat(BUILD_KEY_LENGTH)
const SCRATCH_DIR = `${SCRATCH_BUILD}/${SCRATCH_KEY}`

function worktreeState(entries: [string, RegisteredWorktree][]): SharedGitState {
  return { refs: new Map(), worktrees: new Map(entries), control: "control" }
}

/** Expected report: added worktrees, then removed ones, each in code-unit order. */
function worktreeReport(added: string[], removed: string[]): string[] {
  return [
    ...added.sort(compareCodeUnits).map((path) => `worktree ${path}`),
    ...removed.sort(compareCodeUnits).map((path) => `removed worktree ${path}`),
  ]
}

/** Two reads around guarded work in `/witness`, with host scratch both kept and impostors. */
function scratchReads(): { before: SharedGitState; after: SharedGitState } {
  const before = worktreeState([
    ["/repo", held("refs/heads/main")],
    ["/user", held("refs/heads/userbr")],
    ["/user-detached", held()],
    ["/task", held("refs/heads/makina/x/task")],
    ["/stale", { stale: true }],
    ["/stale-branch", { branch: "refs/heads/old", stale: true }],
    [`${SCRATCH_DIR}/scratch-a/lifecycle`, held()],
    [`${SCRATCH_BUILD}/${OTHER_KEY}/scratch-d/planning`, held()],
    ["/witness", held()],
  ])
  const after = worktreeState([
    ["/repo", held("refs/heads/main")],
    ["/outside", held()],
    [`${SCRATCH_DIR}/scratch-b/review`, held()],
    [`${SCRATCH_BUILD}/${OTHER_KEY}/scratch-e/batch`, held()],
    [`${SCRATCH_DIR}/scratch-c/branch`, held("refs/heads/sneaky")],
    ...SCRATCH_IMPOSTORS.map((path): [string, RegisteredWorktree] => [path, held()]),
    ["/witness/nested", held()],
  ])
  return { before, after }
}

/** Detached registrations that only resemble host scratch checkouts. */
const SCRATCH_IMPOSTORS = [
  `${SCRATCH_DIR}/beside-scratch`,
  `${SCRATCH_DIR}/scratch-bare`,
  `${SCRATCH_DIR}/scratch-/empty-suffix`,
  `${SCRATCH_BUILD}/not-a-key/scratch-f/escape`,
  `${SCRATCH_BUILD}/scratch-g/unkeyed`,
  `${SCRATCH_BUILD}/${SCRATCH_KEY.toUpperCase()}/scratch-h/upper`,
]
const SCRATCH_REPORTED = [
  ...SCRATCH_IMPOSTORS,
  `${SCRATCH_DIR}/scratch-c/branch`,
  "/outside",
  "/witness/nested",
]
const SCRATCH_REMOVED = ["/user", "/user-detached"]

test("shared Git state comparison reports detached and removed worktrees outside host scratch", () => {
  const { before, after } = scratchReads()
  // The shared build root exempts only detached checkouts inside a per-call scratch-*
  // directory of a 64-hex checkout key, whichever worktree rooted them; the guarded
  // checkout itself (not one beneath it), host namespaces and registrations already
  // stale stay exempt.
  expect(sharedGitStateChanges(before, after, "/witness", SCRATCH_BUILD)).toEqual(
    worktreeReport([...SCRATCH_REPORTED], [...SCRATCH_REMOVED]),
  )
})

test("a witness cannot leak a detached worktree or remove a foreign one unnoticed", async () => {
  const { root } = await fixture()
  const outside = await realpath(await scratchDirectory())
  const detached = join(outside, "detached")
  const user = join(outside, "user")
  try {
    await gitOk(root, ["worktree", "add", "-q", "-b", "userbr", user])
    await expect(
      guardedCheckout(
        root,
        "HEAD",
        async (checkout) => {
          await gitOk(checkout, ["worktree", "add", "-q", "--detach", detached])
          await gitOk(checkout, ["worktree", "remove", "--force", user])
        },
        quietWitness,
      ),
    ).rejects.toThrow(
      `Execution witness changed shared Git state: worktree ${detached}; removed worktree ${user}`,
    )
  } finally {
    await gitOk(root, ["worktree", "remove", "--force", detached]).catch(() => undefined)
    await gitOk(root, ["worktree", "prune"])
  }
})

test("concurrent host disposable checkouts and prunes of stale registrations stay exempt", async () => {
  const { root } = await fixture()
  const outside = await realpath(await scratchDirectory())
  const stale = join(outside, "stale")
  await gitOk(root, ["worktree", "add", "-q", "--detach", stale])
  await rm(stale, { recursive: true, force: true })
  /** A host disposable checkout that stays registered until `release` runs. */
  const hostDisposable = async () => {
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
  // Registered before the guard and disposed during it.
  const early = await hostDisposable()
  let late: Awaited<ReturnType<typeof hostDisposable>> | undefined
  const result = await guardedCheckout(
    root,
    "HEAD",
    async () => {
      early.release()
      await early.done
      expect(await gitOk(root, ["worktree", "list", "--porcelain"])).toContain(stale)
      // Independent Git maintenance can still prune the missing registration.
      await gitOk(root, ["worktree", "prune"])
      // Registered during the guard and still registered at its final read.
      late = await hostDisposable()
      return "quiet"
    },
    quietWitness,
  )
  late?.release()
  await late?.done
  expect(result).toBe("quiet")
  expect(await gitOk(root, ["worktree", "list", "--porcelain"])).not.toContain(stale)
  expect(dirname(await realpath(buildDirectory(root)))).toBe(await sharedHostScratchRoot())
})
