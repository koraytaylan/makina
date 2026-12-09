import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { CROSS_CUTTING_SCOPE_ID } from "@makina/core/taskReviewScopes.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { checkoutOf, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

const TASK = "add-math-functions"
const TASK_PACKET = "0101-add-math-functions"

/** Changed lines one task's change holds, enough for the host to judge it in bounded scopes. */
const CHANGED_LINES = 150

/** The scope id a review packet names, so the reply can be matched to the scope it judged. */
const SCOPE_ID = /"review_id": "(?<id>[^"]+)"/u

/** The lead of the host's verdict-format correction, which the same reviewer answers. */
const VERDICT_RETRY_LEAD = "Your reply was not a valid verdict"

/** The scope packets that deliver no verdict before the host reviews the snapshot again. */
const UNDELIVERED_SCOPE_PACKETS = 2

/** The scope packets of two undelivered rounds plus the round that delivered. */
const REVIEWED_SCOPE_PACKETS = UNDELIVERED_SCOPE_PACKETS + 1

/** The scope id a review packet names. */
function scopeIdOf(prompt: string): string {
  const id = SCOPE_ID.exec(prompt)?.groups?.id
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

/** The implementer's turn: it writes the module the reviewers judge. */
async function implement({ prompt }: { prompt: string }): Promise<string> {
  const worktree = checkoutOf(prompt)
  await mkdir(join(worktree, "src"), { recursive: true })
  await writeFile(join(worktree, "src", "mathmod.ts"), largeSource())
  return "Wrote the module; Done when exit 0."
}

test(
  "a cross-cutting reviewer that names another scope still delivers its verdict",
  async () => {
    const seen: string[] = []
    const h = await harness("review-cross-cutting-receipt", "true", {
      develop: implement,
      takeover: implement,
      review: ({ task, prompt }) => {
        if (task !== TASK_PACKET) {
          return verdictReply("ACCEPT")
        }
        const scope = scopeIdOf(prompt)
        seen.push(scope)
        if (scope === CROSS_CUTTING_SCOPE_ID) {
          // The reviewer named the whole-change scope in its own words.
          return verdictReply("ACCEPT", [], undefined, "spans-scopes")
        }
        return verdictReply("ACCEPT", [], undefined, scope)
      },
    })
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    // The cross-cutting scope was judged and its receipt was not held against the verdict.
    expect(seen).toContain(CROSS_CUTTING_SCOPE_ID)
    const saved = await loadCheckpoint(h.root, "0001-add-math-module")
    expect(saved?.tasks[TASK]?.stage).toBe("done")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a scope that delivers no verdict is judged again by a fresh reviewer",
  async () => {
    let firstScopePackets = 0
    const h = await harness("review-scope-delivery-retry", "true", {
      develop: implement,
      takeover: implement,
      review: ({ task, prompt }) => {
        if (task !== TASK_PACKET) {
          return verdictReply("ACCEPT")
        }
        const scope = scopeIdOf(prompt)
        if (scope === "S1") {
          if (!prompt.startsWith(VERDICT_RETRY_LEAD)) {
            firstScopePackets += 1
          }
          if (firstScopePackets === 1) {
            // The first reviewer of this scope answered nothing the host could read.
            return "I could not decide on this scope."
          }
        }
        return verdictReply("ACCEPT", [], undefined, scope)
      },
    })
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    // The scope was judged again by a second reviewer, in the same round.
    expect(firstScopePackets).toBe(2)
    const saved = await loadCheckpoint(h.root, "0001-add-math-module")
    expect(saved?.tasks[TASK]?.stage).toBe("done")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a reviewer whose format correction accepts what its first reply rejected delivers no verdict",
  async () => {
    let firstScopePackets = 0
    const h = await harness("review-correction-flips-rejection", "true", {
      develop: implement,
      takeover: implement,
      review: ({ task, prompt }) => {
        if (task !== TASK_PACKET) {
          return verdictReply("ACCEPT")
        }
        const scope = scopeIdOf(prompt)
        if (scope === "S1" && !prompt.startsWith(VERDICT_RETRY_LEAD)) {
          firstScopePackets += 1
          if (firstScopePackets === 1) {
            // A complete rejection that does not name the scope it judged.
            return verdictReply("REJECT", [
              { title: "Missing bounds check", severity: "major", file: "src/mathmod.ts:10" },
            ])
          }
        }
        // The correction of that reply names the scope and drops the rejection.
        return verdictReply("ACCEPT", [], undefined, scope)
      },
    })
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    // The corrected ACCEPT was not taken: a second reviewer judged the scope.
    expect(firstScopePackets).toBe(2)
    const saved = await loadCheckpoint(h.root, "0001-add-math-module")
    expect(saved?.tasks[TASK]?.stage).toBe("done")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a scope that stays unreviewed makes the host review the same snapshot again",
  async () => {
    let firstScopePackets = 0
    const h = await harness("review-round-delivery-retry", "true", {
      develop: implement,
      takeover: implement,
      review: ({ task, prompt }) => {
        if (task !== TASK_PACKET) {
          return verdictReply("ACCEPT")
        }
        const scope = scopeIdOf(prompt)
        if (scope === "S1") {
          if (!prompt.startsWith(VERDICT_RETRY_LEAD)) {
            firstScopePackets += 1
          }
          if (firstScopePackets <= UNDELIVERED_SCOPE_PACKETS) {
            // The first round's scope and its fresh reviewer both deliver nothing.
            return "I could not decide on this scope."
          }
        }
        return verdictReply("ACCEPT", [], undefined, scope)
      },
    })
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    // The scope was judged by two reviewers in the first round and once in the second.
    expect(firstScopePackets).toBe(REVIEWED_SCOPE_PACKETS)
    expect(
      h.logs.some((line) => line.includes("reviews the same snapshot again with fresh reviewers")),
    ).toBe(true)
    const saved = await loadCheckpoint(h.root, "0001-add-math-module")
    expect(saved?.tasks[TASK]?.stage).toBe("done")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a rejection that cites lines the reviewed snapshot lacks is judged again, not sent to the developer",
  async () => {
    let developTurns = 0
    let rejected = false
    const h = await harness("review-misplaced-finding", "true", {
      develop: ({ task, prompt }) => {
        if (task === TASK_PACKET) {
          developTurns += 1
        }
        return implement({ prompt })
      },
      takeover: implement,
      review: ({ task, prompt }) => {
        if (task !== TASK_PACKET) {
          return verdictReply("ACCEPT")
        }
        const scope = scopeIdOf(prompt)
        if (scope === "S1" && !rejected) {
          rejected = true
          // The module the snapshot holds has 150 lines, so line 999 names other code.
          return verdictReply(
            "REJECT",
            [
              {
                title: "A defect at a line the snapshot does not have",
                severity: "blocker",
                file: "src/mathmod.ts:999",
                note: "The reviewer quoted code past the end of the module.",
                fix: "Remove the quoted code.",
              },
            ],
            undefined,
            scope,
          )
        }
        return verdictReply("ACCEPT", [], undefined, scope)
      },
    })
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    // The developer was never asked to fix a defect the snapshot does not contain.
    expect(developTurns).toBe(1)
    expect(
      h.logs.some((line) => line.includes("cited lines the reviewed snapshot does not have")),
    ).toBe(true)
    const saved = await loadCheckpoint(h.root, "0001-add-math-module")
    expect(saved?.tasks[TASK]?.stage).toBe("done")
  },
  FACTORY_TEST_TIMEOUT_MS,
)
