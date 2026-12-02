import type { IntegrationAcceptance } from "./factoryTypes.ts"
import { git, gitOk, shortOid, WITHOUT_HOOKS } from "./git.ts"
import { revParse } from "./gitRepository.ts"
import { diffNameOnly, LOCAL_FACTORY_SETTINGS } from "./gitStatus.ts"
import { noop } from "./noop.ts"
import type { FactoryConfig, Plan, Task } from "./types.ts"

async function mergePlan(options: {
  root: string
  strategy: FactoryConfig["landStrategy"]
  gates: FactoryConfig["gates"]
  planBranch: string
  plan: Plan
  runnable: Task[]
  skipped: string[]
  integration: IntegrationAcceptance
  taskLines: string
}): Promise<void> {
  const { root, strategy, gates, planBranch, plan, runnable, skipped, integration, taskLines } =
    options
  // The verified commit is merged, never the branch name, so the landing is exactly what was checked.
  const { head } = integration
  const subject = landingSubject(strategy, plan.slug)
  if (strategy === "merge") {
    await undoFailedLanding(
      root,
      ["merge", "--abort"],
      gitOk(root, [...WITHOUT_HOOKS, "merge", "--no-ff", head, "-m", subject]),
    )
    return
  }
  await undoFailedLanding(
    root,
    SQUASH_UNDO,
    gitOk(root, [...WITHOUT_HOOKS, "merge", "--squash", head]),
  )
  await commitSquashedPlan(
    root,
    { planBranch, head },
    `${subject}\n\nPlan ${plan.relPath} executed by the makina factory: ${runnable.length} task(s) landed, final plan gates passed${(skipped.length > 0 && `, ${skipped.length} gated task(s) skipped`) || ""}.\n\nTasks:\n${taskLines}\n\nGates:\n${gateLines(gates)}`,
  )
}

/** The subject line of the commit a local landing of plan `slug` writes with `strategy`. */
function landingSubject(strategy: FactoryConfig["landStrategy"], slug: string): string {
  if (strategy === "merge") {
    return `chore: merge plan ${slug}`
  }
  return `chore: land plan ${slug}`
}

/** The gates a landing names, one `- name: command` line each. */
function gateLines(gates: FactoryConfig["gates"]): string {
  return gates.map((gate) => `- ${gate.name}: ${gate.command}`).join("\n")
}

/** Paths a `git diff --name-only` invocation names, with renames split into deletion and addition. */
function diffPaths(root: string, args: string[]): Promise<string[]> {
  return diffNameOnly(root, ["--no-renames", ...args])
}

/**
 * Commit exactly the squash-staged changes of the verified plan `head` in the
 * base checkout. Unlike `git add -A`, this never sweeps untracked or modified
 * local files into the landing; a force-staged local settings file the plan
 * did not change is unstaged while its working copy is kept, and any other
 * index drift fails closed before a commit is written.
 * @throws {Error} When the staged paths differ from the plan branch's changes.
 */
async function commitSquashedPlan(
  root: string,
  landing: { planBranch: string; head: string },
  message: string,
): Promise<void> {
  const { planBranch, head } = landing
  const planPaths = new Set(await diffPaths(root, ["HEAD", head]))
  let staged = await diffPaths(root, ["--cached"])
  if (staged.includes(LOCAL_FACTORY_SETTINGS) && !planPaths.has(LOCAL_FACTORY_SETTINGS)) {
    await gitOk(root, ["restore", "--staged", "--", LOCAL_FACTORY_SETTINGS])
    staged = await diffPaths(root, ["--cached"])
  }
  const stagedPaths = new Set(staged)
  const unexpected = staged.filter((path) => !planPaths.has(path))
  const missing = [...planPaths].filter((path) => !stagedPaths.has(path))
  if (unexpected.length > 0 || missing.length > 0) {
    let choice5: string
    if (unexpected.length > 0) {
      choice5 = `; unexpected staged path(s): ${unexpected.join(", ")}`
    } else {
      choice5 = ""
    }
    let choice6: string
    if (missing.length > 0) {
      choice6 = `; missing plan path(s): ${missing.join(", ")}`
    } else {
      choice6 = ""
    }
    throw new Error(
      `refusing to land ${planBranch}: the squash index does not match the plan branch${choice5}${choice6} — the base checkout keeps the uncommitted squash for inspection and the plan branch is preserved`,
    )
  }
  await undoFailedLanding(
    root,
    SQUASH_UNDO,
    gitOk(root, [...WITHOUT_HOOKS, "commit", "-m", message]),
  )
}

/** Discards a failed squash landing's staged changes; the base checkout was clean before it. */
const SQUASH_UNDO = ["reset", "--merge"]

/**
 * Await one base-landing Git step; when it fails, run `undo` (best effort, its
 * own failure ignored) before rethrowing, so a refused landing never leaves
 * MERGE_HEAD or a staged merge in the user's base checkout. Every landing
 * command runs with hooks disabled, so this covers Git's own refusals.
 */
async function undoFailedLanding(
  root: string,
  undo: string[],
  step: Promise<string>,
): Promise<void> {
  try {
    await step
  } catch (error) {
    await git(root, undo).catch(noop)
    throw error
  }
}

/**
 * The landing must reproduce the verified head's tree exactly: the base was
 * pinned to the run's base before landing, so either strategy yields that
 * tree, and any difference fails closed before the landed phase is recorded.
 * @throws {Error} Naming the landing commit and the verified head when their trees differ.
 */
async function assertLandedTree(root: string, head: string): Promise<void> {
  const [landed, verified] = await Promise.all([
    revParse(root, "HEAD^{tree}"),
    revParse(root, `${head}^{tree}`),
  ])
  if (landed !== verified) {
    const landing = shortOid(await revParse(root, "HEAD"))
    throw new Error(
      `refused: the landing commit ${landing} on the base does not hold the verified tree of ${shortOid(head)}; the landing is left unrecorded for inspection and the plan branch is preserved`,
    )
  }
}

export { assertLandedTree, diffPaths, gateLines, landingSubject, mergePlan }
