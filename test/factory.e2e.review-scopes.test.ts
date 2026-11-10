import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { CROSS_CUTTING_SCOPE_ID } from "../src/taskReviewScopes.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

const TASK = "add-math-functions"
const TASK_PACKET = "0101-add-math-functions"

/** Changed lines one task's change holds, enough for the host to judge it in bounded scopes. */
const CHANGED_LINES = 150

/** The scope id a review packet names, so the reply can be matched to the scope it judged. */
const SCOPE_ID = /"review_id": "([^"]+)"/u

/** The scope id a review packet names. */
function scopeIdOf(prompt: string): string {
  const id = SCOPE_ID.exec(prompt)?.[1]
  if (id === undefined) {
    throw new Error("the review packet named no scope")
  }
  return id
}

/** The lines the task's change holds, so the host's diff has more than one scope. */
function largeSource(): string {
  return Array.from(
    { length: CHANGED_LINES },
    (_unused, index) => `export const v${index} = ${index}`,
  ).join("\n")
}

/** The scope's own defect class, so the fixer is told what that scope found. */
function scopeFinding(scope: string): {
  title: string
  severity: string
  file: string
  note: string
  fix: string
} {
  return {
    title: `scope ${scope} has a defect`,
    severity: "major",
    file: "src/mathmod.ts:1",
    note: `the defect in ${scope}`,
    fix: `close the defect in ${scope}`,
  }
}

/** What the run saw: the fix prompts and the scopes the reviewers judged. */
interface Seen {
  fixes: string[]
  scopes: string[]
  rounds: number
}

/**
 * A run whose task changes more content than one reviewer judges at once: every scope is judged
 * by its own reviewer and every scope's defect class reaches the fixer in the same round.
 */
async function runScopedReview(): Promise<{ h: Awaited<ReturnType<typeof harness>>; seen: Seen }> {
  const seen: Seen = { fixes: [], scopes: [], rounds: 0 }
  /** The implementer's turn: it writes the module, and after a rejection it changes it. */
  const implement = async ({ prompt }: { prompt: string }): Promise<string> => {
    const worktree = checkoutOf(prompt)
    await mkdir(join(worktree, "src"), { recursive: true })
    const rejected = prompt.includes("Reviewer notes:")
    let report = "Wrote the module; Done when exit 0."
    if (rejected) {
      seen.fixes.push(prompt)
      seen.rounds += 1
      report = "Fixed every class; Done when exit 0."
    }
    let revision = ""
    if (rejected) {
      revision = `// fixed ${seen.rounds}\n`
    }
    await writeFile(join(worktree, "src", "mathmod.ts"), `${largeSource()}\n${revision}`)
    return report
  }
  const h = await harness("review-scopes", "true", {
    develop: implement,
    takeover: implement,
    review: ({ task, prompt }) => {
      if (task !== TASK_PACKET) {
        return verdictReply("ACCEPT")
      }
      const scope = scopeIdOf(prompt)
      seen.scopes.push(scope)
      // The first round rejects every scope; the round after the fix accepts.
      const firstRound = seen.scopes.filter((id) => id === "S1").length === 1
      if (!firstRound || scope === CROSS_CUTTING_SCOPE_ID) {
        return verdictReply("ACCEPT", [], undefined, scope)
      }
      return verdictReply("REJECT", [scopeFinding(scope)], undefined, scope)
    },
    integration: ACCEPT,
  })
  return { h, seen }
}

test(
  "a large change is judged in bounded scopes, and every scope's defect class reaches the fixer in one round",
  async () => {
    const { h, seen } = await runScopedReview()
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    // The change was judged in more than one scope, each by its own reviewer.
    expect(seen.scopes.length).toBeGreaterThan(2)
    expect(seen.scopes.at(-1)).toBe(CROSS_CUTTING_SCOPE_ID)
    // Every scope's defect class reached the fixer together, not one scope per round.
    const checklist = seen.fixes.find((prompt) => prompt.includes("scope S1 has a defect"))
    expect(checklist).toBeDefined()
    for (const scope of seen.scopes.filter((id) => id !== CROSS_CUTTING_SCOPE_ID)) {
      expect(checklist).toContain(`scope ${scope} has a defect`)
    }
    const saved = await loadCheckpoint(h.root, PLAN_SLUG)
    expect(saved?.tasks[TASK]?.reviewLedger).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)
