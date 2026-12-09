import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { CROSS_CUTTING_SCOPE_ID, MAX_SCOPE_CHANGED_LINES } from "@makina/core/taskReviewScopes.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { checkoutOf, verdictReply } from "./factoryE2eScripts.ts"
import { leaveStrayFile, STRAY_FILE } from "./factoryE2eUnrestored.ts"

registerFactoryE2eHooks()

const TASK = "add-math-functions"
const TASK_PACKET = "0101-add-math-functions"

/** The scope whose reviewer changes the checkout it was only to read. */
const EDITING_SCOPE = "S2"

/** Changed lines of the task's change: two full scopes and half of a third. */
const CHANGED_LINES = MAX_SCOPE_CHANGED_LINES * 2 + MAX_SCOPE_CHANGED_LINES / 2

/** Every scope of a round, in code-unit order. */
const ROUND_SCOPES = ["S1", "S2", "S3", CROSS_CUTTING_SCOPE_ID]

/** How long a reviewer waits for the host to return the checkout another reviewer changed. */
const RESTORE_WAIT = { attempts: 600, intervalMs: 5 }

/** The scope id a review packet names, so the reply can be matched to the scope it judged. */
const SCOPE_ID = /"review_id": "(?<id>[^"]+)"/u

/** The scope id a review packet names. */
function scopeIdOf(prompt: string): string {
  const id = SCOPE_ID.exec(prompt)?.groups?.id
  if (id === undefined) {
    throw new Error("the review packet named no scope")
  }
  return id
}

/** The implementer's turn: a module with more changed lines than one reviewer judges. */
async function writeModule({ prompt }: { prompt: string }): Promise<string> {
  const worktree = checkoutOf(prompt)
  await mkdir(join(worktree, "src"), { recursive: true })
  const lines = Array.from(
    { length: CHANGED_LINES },
    (_unused, index) => `export const v${index} = ${index}`,
  )
  await writeFile(join(worktree, "src", "mathmod.ts"), `${lines.join("\n")}\n`)
  return "Wrote the module; Done when exit 0."
}

test(
  "a round that a reviewer's edit ended keeps no scope verdict, so the next run judges every scope again",
  async () => {
    const judged: string[] = []
    const edited = Promise.withResolvers<void>()
    const round: { violated: boolean } = { violated: false }
    const h = await harness("review-scopes-read-only", "true", {
      develop: writeModule,
      takeover: writeModule,
      review: async ({ task, prompt }) => {
        if (task !== TASK_PACKET) {
          return verdictReply("ACCEPT")
        }
        const scope = scopeIdOf(prompt)
        judged.push(scope)
        if (round.violated) {
          return verdictReply("ACCEPT", [], undefined, scope)
        }
        const stray = join(checkoutOf(prompt), STRAY_FILE)
        if (scope === EDITING_SCOPE) {
          // The round's other reviewers are all reading the checkout when the edit lands.
          await pollUntil(() => judged.length === ROUND_SCOPES.length, RESTORE_WAIT)
          await leaveStrayFile(checkoutOf(prompt))
          edited.resolve()
          return verdictReply("ACCEPT", [], undefined, scope)
        }
        // Each delivers once the host has returned the checkout, so its own read-only check passes.
        await edited.promise
        await pollUntil(async () => !(await pathPresent(stray)), RESTORE_WAIT)
        return verdictReply("ACCEPT", [], undefined, scope)
      },
    })
    const first = await h.run()
    expect(first).toStartWith("failed:")
    expect(first).toContain("the host restored the reviewed snapshot")
    expect([...judged].sort(compareCodeUnits)).toEqual(ROUND_SCOPES)
    expect((await loadCheckpoint(h.root, PLAN_SLUG))?.tasks[TASK]?.reviewRound).toBeUndefined()
    round.violated = true
    judged.length = 0
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    expect([...judged].sort(compareCodeUnits)).toEqual(ROUND_SCOPES)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
