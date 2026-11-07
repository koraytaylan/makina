import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { chmod, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { runExecutionChecks, WITNESS_SCOPE } from "../src/executionWitness.ts"
import { verifyRepairFeasibility } from "../src/feasibility.ts"
import { lstatIfPresent } from "../src/fsPath.ts"
import { gitOk } from "../src/git.ts"
import { commitAll } from "../src/gitTree.ts"
import { isolatedCheckout, logCheckoutCleanup } from "../src/lifecycle.ts"
import { guardedCheckout } from "../src/lifecycleProof.ts"
import { noop } from "../src/noop.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/opencode/modelGrammar.ts"
import { replayPlanBlockers } from "../src/planBlockerReplay.ts"
import type { Gate } from "../src/types.ts"
import {
  LOCK_SCRATCH_COMMAND,
  OWNER_ALL,
  removeFixtures,
  UNDELETABLE_ENTRIES,
  unlockScratch,
} from "./execution.ts"
import {
  blockerBehindDependency,
  executionChecks,
  fixture,
  INITIAL,
  LIFECYCLE_TEST_TIMEOUT_MS,
  lifecycleDirectories,
  manifest,
  PROBE,
  quietWitness,
  REL,
  SLUG,
  savedBlocker,
  scratchDirectory,
} from "./lifecycleFixtures.ts"
import { required } from "./required.ts"

afterEach(() => removeFixtures(lifecycleDirectories.splice(0)))

setDefaultTimeout(LIFECYCLE_TEST_TIMEOUT_MS)

test("a failing witness that also changed shared Git state reports both causes", async () => {
  const { root } = await fixture()
  const hook: Gate = {
    name: "hook-then-fail",
    command: `node -e "const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');const common=cp.execSync('git rev-parse --git-common-dir').toString().trim();fs.mkdirSync(path.join(common,'hooks'),{recursive:true});fs.writeFileSync(path.join(common,'hooks','x'),'');process.exit(1)"`,
    scope: "task",
  }
  const checks = executionChecks().map((check) => {
    if (check.name === "bootstrap-route") {
      return { ...check, actions: [INITIAL, hook] }
    }
    return check
  })
  const plan = await manifest(root, checks)
  const rejected = await runExecutionChecks(root, plan, () => undefined).then(
    () => new Error("the failing witness was accepted"),
    (error: unknown) => error as Error,
  )
  expect(rejected.message).toStartWith("Execution lifecycle proof failed:")
  expect(rejected.message).toContain(
    "\nExecution witness also changed shared Git state: repository config, hooks, info, object alternates or shallow state",
  )
  expect(await Bun.file(join(root, ".git/hooks/x")).exists()).toBe(true)
  const failure = new Error("unchanged")
  await expect(
    guardedCheckout(root, "HEAD", () => Promise.reject(failure), quietWitness),
  ).rejects.toBe(failure)
})

test("failed witness scratch cleanup never replaces the witness's result or error", async () => {
  const { root } = await fixture()
  const locked: string[] = []
  // The checkout lives in the scratch directory; an undeletable entry makes its removal fail.
  const lockScratch = async (checkout: string) => {
    const entry = join(dirname(checkout), "locked")
    await mkdir(entry)
    await writeFile(join(entry, "pinned.txt"), "pinned\n")
    await chmod(entry, UNDELETABLE_ENTRIES)
    locked.push(entry)
  }
  // Every failed step is reported, never thrown, so a leaked checkout stays observable.
  const reported: string[] = []
  const onCleanupFailure = logCheckoutCleanup("witness", (line) => reported.push(line))
  const lockedRun = <T>(work: () => Promise<T>) =>
    isolatedCheckout(
      root,
      "HEAD",
      async (checkout) => {
        await lockScratch(checkout)
        return await work()
      },
      { onCleanupFailure, scope: WITNESS_SCOPE },
    )
  try {
    expect(await lockedRun(() => Promise.resolve("witness result"))).toBe("witness result")
    const failure = new Error("witness failed")
    await expect(lockedRun(() => Promise.reject(failure))).rejects.toBe(failure)
    expect(locked).toHaveLength(2)
    expect(reported).toHaveLength(2)
    for (const line of reported) {
      expect(line).toStartWith("witness checkout cleanup could not delete scratch: ")
    }
    // Cleanup still removed each checkout and kept only the scratch it failed to delete.
    const remaining = await Promise.all(
      locked.flatMap((entry) => [
        lstatIfPresent(join(dirname(entry), "lifecycle")),
        lstatIfPresent(join(entry, "pinned.txt")),
      ]),
    )
    expect(remaining.map((info) => info !== undefined)).toEqual([false, true, false, true])
  } finally {
    await Promise.all(
      locked.map(async (entry) => {
        await chmod(entry, OWNER_ALL)
        await rm(dirname(entry), { recursive: true, force: true })
      }),
    )
  }
})

/** Architect action that pins an undeletable entry beside its checkout in the scratch directory. */
const LOCK_SCRATCH: Gate = { name: "lock-scratch", command: LOCK_SCRATCH_COMMAND, scope: "task" }

test("replay and repair witness cleanup failures reach their sinks without changing the proof", async () => {
  const { root } = await fixture()
  const checks = executionChecks().map((check) => {
    if (check.name === "bootstrap-route") {
      return { ...check, actions: [INITIAL, LOCK_SCRATCH] }
    }
    return check
  })
  const plan = await manifest(root, checks)
  await savedBlocker(root)
  const saved = required(await loadCheckpoint(root, SLUG), "await loadCheckpoint root SLUG")
  await writeFile(
    join(
      required(saved.tasks.bootstrap, "saved tasks bootstrap").worktree,
      "tests/bootstrap.test.ts",
    ),
    PROBE,
  )
  await commitAll(
    required(saved.tasks.bootstrap, "saved tasks bootstrap").worktree,
    "test: execution contract",
  )
  const config = parseFactoryConfig('base_branch="main"')
  try {
    const reported: string[] = []
    const onCleanupFailure = logCheckoutCleanup(WITNESS_SCOPE, (line) => reported.push(line))
    const proof = await replayPlanBlockers(root, plan, config, { onCleanupFailure })
    expect(proof).toHaveLength(1)
    expect(proof[0]).toStartWith("Original plan blocker 'bootstrap'")
    expect(reported).toHaveLength(1)
    expect(reported[0]).toStartWith("execution witness checkout cleanup could not delete scratch: ")
    // Repair has no run log, so its witness and replay cleanup failures join its host evidence.
    const evidence = await verifyRepairFeasibility(root, SLUG, {
      modelGrammar: OPENCODE_MODEL_GRAMMAR,
    })
    expect(evidence.at(-2)).toStartWith("Original plan blocker 'bootstrap'")
    const cleanup = required(evidence.at(-1), "evidence at 1").split("\n")
    expect(cleanup[0]).toBe("Disposable checkout cleanup failed (proof results unchanged):")
    expect(cleanup.slice(1)).toHaveLength(2)
    for (const line of cleanup.slice(1)) {
      expect(line).toStartWith("execution witness checkout cleanup could not delete scratch: ")
    }
  } finally {
    await unlockScratch(root)
  }
})

test("a constraint source whose parent an action replaced with a file is named as changed", async () => {
  const { root } = await fixture()
  const source = "src/api.ts"
  await mkdir(join(root, "src"))
  await writeFile(join(root, source), "export const api = 1\n")
  const replace: Gate = {
    name: "replace-parent",
    command: "rm -rf src && printf file > src",
    scope: "task",
  }
  const checks = executionChecks().map((check) => {
    let choice10: Partial<{ actions: Gate[] }>
    if (check.name === "bootstrap-route") {
      choice10 = { actions: [INITIAL, replace] }
    } else {
      choice10 = {}
    }
    return {
      ...check,
      ...choice10,
      constraints: check.tasks.map((task) => ({
        task,
        name: "api-bytes",
        sources: [source],
        checks: [{ name: "baseline-sample", command: check.command }],
      })),
    }
  })
  const plan = await manifest(root, checks)
  await expect(runExecutionChecks(root, plan, () => undefined)).rejects.toThrow(
    `changed constraint sources before they were proven: ${source}`,
  )
})

test("fixture seeding refuses a target reached through a committed link", async () => {
  const { root } = await fixture()
  const outside = await scratchDirectory()
  await symlink(outside, join(root, "tests"))
  const plan = await manifest(root)
  await expect(runExecutionChecks(root, plan, () => undefined)).rejects.toThrow(
    "Execution fixture target traverses a link or special file: tests/bootstrap.test.ts",
  )
  expect(await readdir(outside)).toEqual([])
})

test("an untracked fixture source is refused before any witness seeds it", async () => {
  const { root, plan } = await fixture()
  const source = `${REL}/execution/probe.ts`
  // A warm machine-local copy must never stand in for the tracked plan artifact.
  await gitOk(root, ["rm", "-q", "--cached", "--", source])
  await gitOk(root, ["commit", "-qm", "test: untrack the fixture source"])
  const witnesses: string[] = []
  await expect(
    runExecutionChecks(root, plan, (message) => witnesses.push(message)),
  ).rejects.toThrow(
    `execution check 'bootstrap-route' fixture source '${source}' is absent at baseline 'HEAD'`,
  )
  expect(witnesses).toEqual([])
})

for (const [shape, place, message] of [
  [
    "a committed file at its parent path",
    (root: string) => writeFile(join(root, "tests"), "not a directory\n"),
    "Execution fixture target traverses a non-directory: tests/bootstrap.test.ts",
  ],
  [
    "a committed directory at its own path",
    async (root: string) => {
      await mkdir(join(root, "tests/consumer.test.ts"), { recursive: true })
      await writeFile(join(root, "tests/consumer.test.ts/keep"), "")
    },
    "Execution fixture target is not a regular file: tests/consumer.test.ts",
  ],
] as const) {
  test(`fixture seeding names ${shape} without the checkout path`, async () => {
    const { root } = await fixture()
    await place(root)
    const plan = await manifest(root)
    const failure = runExecutionChecks(root, plan, () => undefined)
    await expect(failure).rejects.toThrow(message)
    await expect(failure).rejects.not.toThrow(root)
    expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
  })
}

/** Settings with one task gate. */
function taskGate(name: string, command: string) {
  const gate = [`name="${name}"`, 'scope="task"', `command="${command}"`]
  return parseFactoryConfig(['base_branch="main"', "[[gates]]", ...gate].join("\n"))
}

test("replay judges a saved branch with the dependency that landed after it forked", async () => {
  const { root } = await fixture()
  const plan = await blockerBehindDependency(root, "landed.txt")
  const saved = required(await loadCheckpoint(root, SLUG), "await loadCheckpoint root SLUG")
  const { worktree } = required(saved.tasks.bootstrap, "saved tasks bootstrap")
  await writeFile(join(worktree, "tests/bootstrap.test.ts"), PROBE)
  await commitAll(worktree, "test: execution contract")
  const config = taskGate("prerequisite", "test -f landed.txt")
  const proof = await replayPlanBlockers(root, plan, config, { onCleanupFailure: noop })
  expect(proof).toHaveLength(1)
  expect(proof[0]).toStartWith("Original plan blocker 'bootstrap': approved actions")
})

test("replay of a branch that conflicts with its dependency reports the restart instead of failing", async () => {
  const { root } = await fixture()
  const plan = await blockerBehindDependency(root, "package.json")
  const config = taskGate("unreachable", "false")
  const proof = await replayPlanBlockers(root, plan, config, { onCleanupFailure: noop })
  expect(proof).toEqual([
    "Original plan blocker 'bootstrap': its branch conflicts with landed dependencies, so the resume restarts it from the plan branch and nothing preserved remains to replay",
  ])
})
