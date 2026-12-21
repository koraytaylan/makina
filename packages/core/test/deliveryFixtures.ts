/**
 * Repositories for the tests of a delivered request's settlement: a local repository whose base
 * holds a plan's approval commit, the plan branch (in its integration checkout) one task commit
 * ahead of it, a bare remote holding the base and the plan branch, and a second clone that plays
 * the forge's side, merging the plan as a merge commit, a squash or a rebase.
 */
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { checkoutState } from "../src/checkoutSnapshot.ts"
import { integrationWorktreePath, planBranchName } from "../src/checkpoint.ts"
import { migrateLocalSettings } from "../src/factoryLocalSettings.ts"
import { git, gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { type RemoteFixture, remoteFixture } from "./gitRemoteFixtures.ts"

/** The plan every settlement test delivers. */
const DELIVERED_SLUG = "0001-widget"

/** The base branch of every fixture. */
const BASE = "main"

/** A plan whose finished head was pushed to the remote as its request's branch. */
interface DeliveredPlan extends RemoteFixture {
  readonly slug: string
  /** The plan's approval commit on the local base. */
  readonly approval: string
  /** The plan branch's head, as makina pushed it. */
  readonly head: string
  /** The plan's integration checkout. */
  readonly worktree: string
}

/** The ways a forge merges a request into the remote base. */
type MergeMethod = "merge" | "squash" | "rebase"

/** Commit `content` as `file` in `cwd` and answer the commit. */
async function commitFile(cwd: string, file: string, content: string): Promise<string> {
  await writeFile(join(cwd, file), `${content}\n`)
  return commitAll(cwd, `test: ${content}`)
}

/**
 * A repository on `main` whose base (with makina's ignore rules committed) is on the bare remote,
 * an approval commit on the local base only, and the plan branch one task ahead of it in the
 * plan's integration checkout, pushed to the remote as its branch and as GitHub's head ref of
 * pull request `pull`.
 */
async function deliveredPlan(pull = 1): Promise<DeliveredPlan> {
  const fixture = await remoteFixture()
  const { root, remote } = fixture
  await migrateLocalSettings(root)
  const base = await revParse(root, "HEAD")
  await gitOk(root, ["push", "-q", remote, BASE])
  const approval = await commitFile(root, "approval.txt", `approve ${DELIVERED_SLUG}`)
  const worktree = integrationWorktreePath(root, DELIVERED_SLUG)
  await mkdir(dirname(worktree), { recursive: true })
  const branch = planBranchName(DELIVERED_SLUG)
  await gitOk(root, ["worktree", "add", "-q", "-b", branch, worktree, BASE])
  const head = await commitFile(worktree, "task.txt", "task")
  await gitOk(root, ["push", "-q", remote, `${head}:refs/heads/${branch}`])
  await gitOk(root, ["push", "-q", remote, `${head}:refs/pull/${pull}/head`])
  return { ...fixture, base, slug: DELIVERED_SLUG, approval, head, worktree }
}

/** A clone of the remote that acts as the forge, with a pinned identity and no signing. */
async function forgeClone(fixture: RemoteFixture, name = "forge"): Promise<string> {
  const clone = join(fixture.parent, name)
  await gitOk(fixture.parent, ["clone", "-q", "--branch", BASE, fixture.remote, clone])
  await gitOk(clone, ["config", "user.email", "forge@example.invalid"])
  await gitOk(clone, ["config", "user.name", "forge"])
  await gitOk(clone, ["config", "commit.gpgsign", "false"])
  return clone
}

/** Another person's change merged on the remote base first, so a squash or rebase makes new commits. */
async function foreignChange(clone: string): Promise<string> {
  const commit = await commitFile(clone, "other.txt", "someone else's change")
  await gitOk(clone, ["push", "-q", "origin", `HEAD:refs/heads/${BASE}`])
  return commit
}

/**
 * Commit `content` as `file` on the remote base from the clone {@link mergeOnForge} made: a later
 * change by someone else; the new remote base.
 */
async function changeOnForge(
  fixture: RemoteFixture,
  file: string,
  content: string,
): Promise<string> {
  const clone = join(fixture.parent, "forge")
  const commit = await commitFile(clone, file, content)
  await gitOk(clone, ["push", "-q", "origin", `HEAD:refs/heads/${BASE}`])
  return commit
}

/** Merge the plan branch (or `ref` on the remote) into the remote base by `method`; the new remote base. */
async function mergeOnForge(
  fixture: RemoteFixture & Pick<DeliveredPlan, "slug">,
  method: MergeMethod,
  ref = `refs/heads/${planBranchName(fixture.slug)}`,
): Promise<string> {
  const clone = await forgeClone(fixture)
  await foreignChange(clone)
  await gitOk(clone, ["fetch", "-q", "origin", `${ref}:refs/merging`])
  if (method === "merge") {
    await gitOk(clone, ["merge", "-q", "--no-ff", "-m", "Merge the request", "refs/merging"])
  } else if (method === "squash") {
    await gitOk(clone, ["merge", "-q", "--squash", "refs/merging"])
    await commitAll(clone, "Squash the request")
  } else {
    await gitOk(clone, ["cherry-pick", `${fixture.base}..refs/merging`])
  }
  await gitOk(clone, ["push", "-q", "origin", `HEAD:refs/heads/${BASE}`])
  return revParse(clone, "HEAD")
}

/**
 * Push a commit a person added to the request on the forge: on top of the plan branch, to the
 * branch and to the request's head ref; the new head.
 */
async function pushToRequest(fixture: DeliveredPlan, pull = 1): Promise<string> {
  const clone = await forgeClone(fixture, "contributor")
  const branch = planBranchName(fixture.slug)
  await gitOk(clone, ["checkout", "-q", "-b", "work", `origin/${branch}`])
  const head = await commitFile(clone, "review.txt", "a reviewer's fix")
  await gitOk(clone, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`])
  await gitOk(clone, ["push", "-q", "origin", `HEAD:refs/pull/${pull}/head`])
  return head
}

/**
 * Everything a refusal must leave as it was: the checkout's HEAD, branch and content, the index
 * entries, both diffs and every ref.
 */
async function repositoryState(root: string): Promise<string> {
  const reads = await Promise.all([
    checkoutState(root).then((state) => JSON.stringify(state)),
    gitOk(root, ["ls-files", "--stage", "-z"]),
    gitOk(root, ["diff", "--cached", "--binary"]),
    gitOk(root, ["diff", "--binary"]),
    gitOk(root, ["for-each-ref", "--format=%(refname) %(objectname)"]),
  ])
  return reads.join("\0")
}

/** Whether `ancestor` is reachable from `descendant`. */
async function reaches(root: string, descendant: string, ancestor: string): Promise<boolean> {
  return (await git(root, ["merge-base", "--is-ancestor", ancestor, descendant])).code === 0
}

export type { DeliveredPlan, MergeMethod }
export {
  BASE,
  changeOnForge,
  commitFile,
  DELIVERED_SLUG,
  deliveredPlan,
  foreignChange,
  forgeClone,
  mergeOnForge,
  pushToRequest,
  reaches,
  repositoryState,
}
