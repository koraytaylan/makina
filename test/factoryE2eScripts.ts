import { spyOn } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { REVIEW_ID_KEY } from "../src/externalKeys.ts"
import { architectTaskChecks, taskChecks } from "../src/planChecks.ts"
import { REVIEW_CORRECTION_LEAD } from "../src/prompts.ts"
import type { FactoryConfig, Plan } from "../src/types.ts"
import { sh } from "./execution.ts"
import type { Kind, Script, Scripted, ScriptHandler } from "./factoryE2eFakeSession.ts"
import {
  AMENDMENT_CORRECTION_PREFIX,
  CHECKOUT_PATTERN,
  CHECKOUT_PUNCTUATION,
  checkpointModule,
  MATHMOD_TS,
  MATHOPS_TS,
  REQUIRED_DELEGATE,
  REVIEW_CHECKOUT,
  REVIEW_ID_PATTERN,
  TASK_WORKTREE_PATTERN,
} from "./factoryE2eFixtures.ts"

/** Passes each checkout has made, so a later pass is real work and not the same tree again. */
const PASSES = new Map<string, number>()

/** `source` as a checkout's next pass writes it: its first as given, each later one a revision. */
function revisedSource(worktree: string, source: string): string {
  const pass = (PASSES.get(worktree) ?? 0) + 1
  PASSES.set(worktree, pass)
  return (pass === 1 && source) || `${source}// revision ${pass}\n`
}

export function orchestratorDispatch(
  script: Script,
  prompt: string,
): { kind: Kind; handler: ScriptHandler | undefined } | undefined {
  if (
    !(
      prompt.startsWith("You are the task orchestrator") ||
      prompt.startsWith("Invalid task delegation") ||
      prompt.startsWith("Task orchestration finished")
    )
  ) {
    return undefined
  }
  return {
    kind: "orchestrate",
    handler:
      script.orchestrate ??
      (({ prompt: text }) =>
        JSON.stringify({
          role: REQUIRED_DELEGATE.exec(text)?.[1] ?? "developer",
          instructions: "Follow the approved packet and report actual proof output.",
        })),
  }
}

export function integrationDispatch(
  script: Script,
  prompt: string,
  lastKind: Kind,
): { kind: Kind; handler: ScriptHandler | undefined } | undefined {
  // The verdict retry answers whichever review asked for it in this session.
  if (prompt.startsWith("Your reply was not a valid verdict")) {
    return { kind: lastKind, handler: script[lastKind] }
  }
  if (
    prompt.startsWith("You are the host-authorized plan amendment architect") ||
    prompt.startsWith(AMENDMENT_CORRECTION_PREFIX)
  ) {
    return { kind: "amendment", handler: script.amendment }
  }
  if (prompt.includes("Integration review round")) {
    return { kind: "integrationFix", handler: script.integrationFix }
  }
  if (prompt.startsWith("You are the final integration reviewer")) {
    return { kind: "finalIntegration", handler: script.finalIntegration ?? defaultFinalReview }
  }
  if (
    prompt.includes("You are the factory integration review") ||
    prompt.includes("You are the integration reviewer")
  ) {
    return { kind: "integration", handler: script.integration }
  }
  return undefined
}

/**
 * The catalog line the architect packet `prompt` must carry for the task it
 * names: exactly the gates its makina_verify session is bound to, never the
 * narrower developer task checks.
 * @throws {Error} When the packet names no fixture task, or the fixture cannot tell the two catalogs apart.
 */
export function architectCatalogLine(prompt: string, plan: Plan, config: FactoryConfig): string {
  const task = plan.tasks.find((candidate) => prompt.includes(`# Task ${candidate.file} `))
  if (!task) {
    throw new Error("architect packet names no fixture task")
  }
  const catalog = JSON.stringify(architectTaskChecks(plan, task, config))
  if (catalog === JSON.stringify(taskChecks(task, config))) {
    throw new Error(
      `fixture task ${task.file} does not distinguish architect gates from task checks`,
    )
  }
  return `Configured gates available through makina_verify: ${catalog}.`
}

/** The checkout a packet names — the conversation's worker needs it in text. */
export function checkoutOf(prompt: string): string {
  const checkout = (
    REVIEW_CHECKOUT.exec(prompt)?.[1] ??
    TASK_WORKTREE_PATTERN.exec(prompt)?.[1] ??
    CHECKOUT_PATTERN.exec(prompt)?.[1] ??
    ""
  ).replace(CHECKOUT_PUNCTUATION, "")
  if (!checkout) {
    throw new Error("Test packet did not name a checkout; refusing relative fixture writes")
  }
  return checkout
}

/** The scripted "developer": writes the task's real implementation files. */
export async function devWork(prompt: string): Promise<string> {
  const worktree = checkoutOf(prompt)
  await mkdir(join(worktree, "src"), { recursive: true })
  if (prompt.includes(REVIEW_CORRECTION_LEAD)) {
    await writeFile(
      join(worktree, `closed-${basename(worktree)}`),
      revisedSource(worktree, "closed\n"),
    )
    return "Closed the findings."
  }
  if (prompt.includes("# Task 0101-add-math-functions")) {
    await writeFile(join(worktree, "src", "mathmod.ts"), revisedSource(worktree, MATHMOD_TS))
    const check = await sh(worktree, "bun run checks/verify-mathmod.ts")
    return `Implemented. Ran the Done when: exit ${check.code}. Files changed: src/mathmod.ts.`
  }
  if (prompt.includes("# Task 0102-add-negate-function")) {
    await writeFile(join(worktree, "src", "mathops.ts"), revisedSource(worktree, MATHOPS_TS))
    const check = await sh(worktree, "bun run checks/verify-mathops.ts")
    return `Implemented. Ran the Done when: exit ${check.code}. Files changed: src/mathops.ts.`
  }
  if (prompt.includes("# Task 0103-other")) {
    await writeFile(join(worktree, "src/other.ts"), MATHOPS_TS)
    const check = await sh(worktree, "bun run checks/verify-other.ts")
    return `Implemented other. Done when: exit ${check.code}.`
  }
  return "Implemented."
}

export function verdictReply(
  verdict: string,
  findings: Array<{
    title: string
    severity?: string
    file?: string
    note?: string
    fix?: string
    planRecord?: boolean
  }> = [],
  resolved?: string[],
  reviewId?: string,
): string {
  return `\`\`\`json\n${JSON.stringify({
    verdict,
    findings,
    resolved,
    ...(reviewId !== undefined && { [REVIEW_ID_KEY]: reviewId }),
  })}\n\`\`\``
}

/** Final reviews must echo the host scope receipt embedded in their packet. */
export function finalVerdictReply(
  prompt: string,
  verdict = "ACCEPT",
  findings: unknown[] = [],
): string {
  const id = REVIEW_ID_PATTERN.exec(prompt)?.[1]
  let choice3: Partial<{ [REVIEW_ID_KEY]: string }>
  if (id) {
    choice3 = { [REVIEW_ID_KEY]: id }
  } else {
    choice3 = {}
  }
  return `\`\`\`json\n${JSON.stringify({
    ...choice3,
    verdict,
    findings,
    summary: "Independent final whole-plan review with cross-cutting checks.",
  })}\n\`\`\``
}

/** A correct default final reviewer rejects still-open prior findings. */
export function defaultFinalReview({ prompt }: Scripted): string {
  if (prompt.includes("# Open findings from the prior review")) {
    return finalVerdictReply(prompt, "REJECT", [
      { title: "prior finding remains unresolved", severity: "major" },
    ])
  }
  return finalVerdictReply(prompt)
}

/**
 * Spies the checkpoint save so the first save that marks task `id` done throws, as a crash
 * between the landing record commit and its checkpoint save would; that save and every later one
 * never reach the disk.
 */
export function crashOnLandingSave(id: string) {
  const realSave = checkpointModule.saveCheckpoint
  let crashed = false
  const save = spyOn(checkpointModule, "saveCheckpoint").mockImplementation(
    async (root, checkpoint) => {
      if (crashed) {
        return
      }
      if (checkpoint.tasks[id]?.stage === "done") {
        crashed = true
        throw new Error("simulated crash before the landing checkpoint save")
      }
      await realSave(root, checkpoint)
    },
  )
  return { save, crashed: () => crashed }
}

export const DEVELOP: ScriptHandler = async ({ prompt }) => devWork(prompt)

/** The retired `caps.reviewer_iterations` default; review retries now share `developer_retries`. */
export const LEGACY_REVIEWER_ITERATIONS = 3

export const ACCEPT: ScriptHandler = () => verdictReply("ACCEPT")
