import type { IntegrationAcceptance } from "./factoryTypes.ts"
import { gitOk, shortOid } from "./git.ts"
import { revParse } from "./gitRepository.ts"
import { diffNameOnly } from "./gitStatus.ts"
import type { FactoryConfig, Plan, Task } from "./types.ts"
import { verificationResult } from "./verificationScope.ts"

/**
 * Build the landing commit of the verified completion commit `integration.head` in `directory`, a
 * host-owned checkout of the run's base, with the configured strategy. The person's checkout is
 * never touched: the commit is moved onto the base branch afterwards (`forwardBase`).
 * @returns The landing commit, the checkout's HEAD.
 * @throws {Error} When Git refuses the merge or the squash's staged paths are not exactly the plan's.
 */
async function mergePlan(options: {
  directory: string
  strategy: FactoryConfig["landStrategy"]
  planBranch: string
  plan: Plan
  runnable: Task[]
  skipped: string[]
  integration: IntegrationAcceptance
  taskLines: string
}): Promise<string> {
  const { directory, strategy, planBranch, plan, runnable, skipped, integration } = options
  // The verified commit is merged, never the branch name, so the landing is exactly what was checked.
  const { head, gates } = integration
  const subject = landingSubject(strategy, plan.slug)
  if (strategy === "merge") {
    await gitOk(directory, ["merge", "--no-ff", head, "-m", subject])
    return await revParse(directory, "HEAD")
  }
  await gitOk(directory, ["merge", "--squash", head])
  await commitSquashedPlan(
    directory,
    { planBranch, head },
    `${subject}\n\nPlan ${plan.relPath} is complete: ${runnable.length} task(s) landed, ${verificationResult(gates.length)}${(skipped.length > 0 && `, ${skipped.length} gated task(s) skipped`) || ""}.\n\nTasks:\n${options.taskLines}\n\nGates:\n${gateLines(gates)}`,
  )
  return await revParse(directory, "HEAD")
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
 * Commit exactly the squash-staged changes of the verified plan `head` in the landing checkout.
 * Unlike `git add -A`, this never sweeps anything else into the landing, and any index drift fails
 * closed before a commit is written.
 * @throws {Error} When the staged paths differ from the plan branch's changes.
 */
async function commitSquashedPlan(
  directory: string,
  landing: { planBranch: string; head: string },
  message: string,
): Promise<void> {
  const { planBranch, head } = landing
  const planPaths = new Set(await diffPaths(directory, ["HEAD", head]))
  const staged = await diffPaths(directory, ["--cached"])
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
      `refusing to land ${planBranch}: the squash index does not match the plan branch${choice5}${choice6} — nothing was landed and the plan branch is preserved`,
    )
  }
  await gitOk(directory, ["commit", "-m", message])
}

/**
 * The landing must reproduce the verified head's tree exactly: the landing checkout was made from
 * the run's base, so either strategy yields that tree, and any difference fails closed before the
 * base branch moves or the landed phase is recorded.
 * @throws {Error} Naming the landing commit and the verified head when their trees differ.
 */
async function assertLandedTree(root: string, landed: string, head: string): Promise<void> {
  const [landedTree, verified] = await Promise.all([
    revParse(root, `${landed}^{tree}`),
    revParse(root, `${head}^{tree}`),
  ])
  if (landedTree !== verified) {
    throw new Error(
      `refused: the landing commit ${shortOid(landed)} does not hold the verified tree of ${shortOid(head)}; nothing was landed and the plan branch is preserved`,
    )
  }
}

export { assertLandedTree, diffPaths, landingSubject, mergePlan }
