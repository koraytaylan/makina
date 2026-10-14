import { execFile } from "node:child_process"
import { stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { acquireLock, loadCheckpoint, saveCheckpoint, slugDir } from "./checkpoint.ts"
import { parseFactoryConfig, readFactoryConfigText } from "./config.ts"
import { currentBranch, gitOk, repositoryRoot, revParse, statusClean } from "./git.ts"
import { loadPlan } from "./plan.ts"
import { resolvePlanDir } from "./resolvePlanDir.ts"
import type { Checkpoint, Plan } from "./types.ts"

interface RecoveryCheckout {
  path: string
  branch: string
  head: string
  tree: string
}

const TREE_REQUEST_TIMEOUT_MS = 10_000

/** Recover stale run baselines without starting workers or discarding preserved implementation. */
export async function recoverFactoryRun(directory: string, requested: string): Promise<string> {
  const root = await repositoryRoot(directory)
  const plan = await loadPlan(await resolvePlanDir(root, requested))
  if (plan.dir !== join(root, "docs", "plans", plan.slug)) {
    throw new Error("refused: recovery requires the published plan under docs/plans")
  }
  const release = await acquireLock(root, plan.slug)
  try {
    return await recoverLocked(root, plan)
  } finally {
    await release()
  }
}

async function recoverLocked(root: string, plan: Plan): Promise<string> {
  const checkpoint = await loadCheckpoint(root, plan.slug)
  if (!checkpoint) return `No saved run to recover for ${plan.slug}.`
  if (!["failed", "stopped"].includes(checkpoint.phase)) {
    throw new Error(`refused: recovery requires a failed or stopped run, not ${checkpoint.phase}`)
  }
  const config = parseFactoryConfig(await readFactoryConfigText(root))
  if (
    (await currentBranch(root)) !== config.baseBranch ||
    checkpoint.baseBranch !== config.baseBranch
  ) {
    throw new Error("refused: recovery must run on the saved, configured base branch")
  }
  if (
    (
      await gitOk(root, [
        "status",
        "--porcelain",
        "--",
        `docs/plans/${plan.slug}`,
        "docs/plans/STATUS.md",
      ])
    ).trim()
  )
    throw new Error("refused: recovery requires clean published plan records")
  await assertNoGitOperation(root)
  const base = await revParse(root, "HEAD")
  await gitOk(root, ["merge-base", "--is-ancestor", checkpoint.base, base])
  await verifyProgress(root, plan, checkpoint, base)
  const checkouts = await recoveryCheckouts(root, plan, checkpoint, base)
  if (checkpoint.base === base) return `Saved baseline for ${plan.slug} is already current.`
  const backup = join(slugDir(root, plan.slug), `recovery-${crypto.randomUUID()}.json`)
  await writeFile(backup, `${JSON.stringify({ checkpoint, checkouts }, null, 2)}\n`, { flag: "wx" })
  // Preflight every merged tree before moving checkouts; both parents preserve history.
  await checkouts.reduce(async (previous, checkout) => {
    await previous
    await advanceCheckout(checkout, base, checkout.tree)
  }, Promise.resolve())
  checkpoint.base = base
  await saveCheckpoint(root, checkpoint)
  return `Recovered ${plan.slug} at ${base}; preserved task progress and all prior commits; backup: ${backup}; implementation was not started.`
}

async function verifyProgress(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
  base: string,
): Promise<void> {
  const tasks = new Map(plan.tasks.map((task) => [task.id, task]))
  await Promise.all(
    Object.entries(checkpoint.tasks).map(async ([id, progress]) => {
      const task = tasks.get(id)
      if (!task) throw new Error(`refused: saved task ${id} is absent from the published plan`)
      if (progress.stage !== "done") return
      if (task.status !== "done" || !progress.landingOid) {
        throw new Error(`refused: saved completion for ${id} has no matching published completion`)
      }
      await gitOk(root, ["merge-base", "--is-ancestor", progress.landingOid, base])
    }),
  )
  await Promise.all(
    plan.tasks
      .filter((task) => task.status === "done")
      .map(async (task) => {
        if (!task.mergedAs) throw new Error(`refused: completed task ${task.id} has no landing OID`)
        await gitOk(root, ["merge-base", "--is-ancestor", task.mergedAs, base])
      }),
  )
}

function recoveryCheckouts(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
  base: string,
): Promise<RecoveryCheckout[]> {
  const branch = `plan/${plan.slug}`
  const path = join(slugDir(root, plan.slug), "wt", "plan")
  if (
    checkpoint.planBranch !== branch ||
    checkpoint.integrationWorktree !== path ||
    checkpoint.planDir !== `docs/plans/${plan.slug}`
  ) {
    throw new Error("refused: saved integration checkout is outside factory ownership")
  }
  const candidates = [
    { path, branch },
    ...Object.entries(checkpoint.tasks)
      .filter(([, task]) => task.stage !== "done")
      .map(([id, task]) => {
        const expected = {
          path: join(slugDir(root, plan.slug), "wt", id),
          branch: `makina/${plan.slug}/${id}`,
        }
        if (task.worktree !== expected.path || task.branch !== expected.branch) {
          throw new Error(`refused: saved task ${id} is outside factory ownership`)
        }
        return expected
      }),
  ]
  return Promise.all(
    candidates.map(async (checkout) => {
      await assertOwnedCheckout(root, checkout)
      const head = await revParse(checkout.path, "HEAD")
      const tree = await recoveryTree(root, head, base, plan)
      return { ...checkout, head, tree }
    }),
  )
}

/** Refresh this plan's records, then merge base changes without landing preserved task work. */
async function recoveryTree(root: string, head: string, base: string, plan: Plan): Promise<string> {
  const records = await revParse(root, `${base}:docs/plans/${plan.slug}`)
  const aligned = await replaceTree(
    root,
    await revParse(root, `${head}^{tree}`),
    ["docs", "plans", plan.slug],
    records,
  )
  const parent = (
    await gitOk(root, [
      "commit-tree",
      aligned,
      "-p",
      head,
      "-m",
      "fix(factory): refresh recovery records",
    ])
  ).trim()
  return (await gitOk(root, ["merge-tree", "--write-tree", parent, base])).trim().split("\n")[0]!
}

async function replaceTree(
  root: string,
  tree: string,
  path: string[],
  replacement: string,
): Promise<string> {
  const entries = (await gitOk(root, ["ls-tree", "-z", tree])).split("\0").filter(Boolean)
  const name = path[0]!
  const index = entries.findIndex(
    (candidate) => candidate.slice(candidate.indexOf("\t") + 1) === name,
  )
  if (index < 0)
    throw new Error(`refused: preserved checkout has no plan record directory: ${name}`)
  const entry = entries[index]!
  if (!entry.startsWith("040000 tree "))
    throw new Error(`refused: plan record path is not a tree: ${name}`)
  const oid =
    path.length === 1
      ? replacement
      : await replaceTree(root, entry.split("\t")[0]!.split(" ")[2]!, path.slice(1), replacement)
  entries[index] = `040000 tree ${oid}\t${name}`
  return await new Promise<string>((resolve, reject) => {
    const child = execFile(
      "git",
      ["mktree", "-z"],
      { cwd: root, timeout: TREE_REQUEST_TIMEOUT_MS },
      (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout.trim())
      },
    )
    child.stdin?.end(`${entries.join("\0")}\0`)
  })
}

async function assertOwnedCheckout(
  root: string,
  checkout: Pick<RecoveryCheckout, "path" | "branch">,
): Promise<void> {
  const commonArgs = ["rev-parse", "--path-format=absolute", "--git-common-dir"]
  if (
    (await repositoryRoot(checkout.path)) !== checkout.path ||
    (await currentBranch(checkout.path)) !== checkout.branch ||
    !(await statusClean(checkout.path)) ||
    (await gitOk(root, commonArgs)) !== (await gitOk(checkout.path, commonArgs))
  ) {
    throw new Error(
      `refused: checkout is missing, dirty, or outside factory ownership: ${checkout.path}`,
    )
  }
  await assertNoGitOperation(checkout.path)
}

async function assertNoGitOperation(path: string): Promise<void> {
  await Promise.all(
    [
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "rebase-merge",
      "rebase-apply",
      "sequencer",
      "BISECT_LOG",
    ].map(async (marker) => {
      const markerPath = (
        await gitOk(path, ["rev-parse", "--path-format=absolute", "--git-path", marker])
      ).trim()
      const present = await stat(markerPath).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error
          return false
        },
      )
      if (present) throw new Error(`refused: unresolved Git operation in ${path}: ${marker}`)
    }),
  )
}

async function advanceCheckout(
  checkout: RecoveryCheckout,
  base: string,
  tree: string,
): Promise<void> {
  if (
    (await revParse(checkout.path, "HEAD")) !== checkout.head ||
    !(await statusClean(checkout.path))
  ) {
    throw new Error(`refused: checkout changed during recovery: ${checkout.path}`)
  }
  if ((await revParse(checkout.path, "HEAD^{tree}")) === tree) return
  const commit = (
    await gitOk(checkout.path, [
      "commit-tree",
      tree,
      "-p",
      checkout.head,
      "-p",
      base,
      "-m",
      "fix(factory): recover published plan baseline",
    ])
  ).trim()
  await gitOk(checkout.path, ["merge", "--ff-only", commit])
  if (
    (await revParse(checkout.path, "HEAD^{tree}")) !== tree ||
    !(await statusClean(checkout.path))
  ) {
    throw new Error(`recovery verification failed: ${checkout.path}`)
  }
}
