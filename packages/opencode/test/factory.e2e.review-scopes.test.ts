import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { requestStop } from "@makina/core/checkpointStop.ts"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { PRIOR_FINDING_NOTE_LIMIT } from "@makina/core/factoryFindings.ts"
import { noop } from "@makina/core/noop.ts"
import { REVIEWER_SLOTS } from "@makina/core/taskReviewRound.ts"
import { CROSS_CUTTING_SCOPE_ID, MAX_SCOPE_CHANGED_LINES } from "@makina/core/taskReviewScopes.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks, roots } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { checkoutOf, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

const TASK = "add-math-functions"
const TASK_PACKET = "0101-add-math-functions"

/** The scope whose reviewer the stop interrupts, once every other scope of the round delivered. */
const STOPPED_SCOPE = "S2"

/** How long the stopped scope waits for the round's other verdicts to reach the checkpoint. */
const DELIVERY_WAIT = { attempts: 400, intervalMs: 5 }

/** How long the stop waits for the in-flight reviewer to be interrupted. */
const INTERRUPT_WAIT = { attempts: 200, intervalMs: 5 }

/** Changed lines one task's change holds: two full scopes and half of a third. */
const CHANGED_LINES = MAX_SCOPE_CHANGED_LINES * 2 + MAX_SCOPE_CHANGED_LINES / 2

/** Every scope of a round, in code-unit order as the sorted scopes a run saw are. */
const ROUND_SCOPES = ["S1", "S2", "S3", CROSS_CUTTING_SCOPE_ID]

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

/** The lines the task's change holds, so the host's diff has more than one scope. */
function largeSource(lines = CHANGED_LINES): string {
  return Array.from(
    { length: lines },
    (_unused, index) => `export const v${index} = ${index}`,
  ).join("\n")
}

/** The scope's own defect class, so the fixer is told what that scope found. */
function scopeFinding(scope: string): NonNullable<Parameters<typeof verdictReply>[1]>[number] {
  return {
    title: `scope ${scope} has a defect`,
    severity: "major",
    file: "src/mathmod.ts:1",
    note: `the defect in ${scope}`,
    fix: `close the defect in ${scope}`,
  }
}

/** The scopes whose verdicts the task's review round has recorded on the checkpoint. */
async function deliveredScopes(root: string): Promise<string[]> {
  const saved = await loadCheckpoint(root, PLAN_SLUG)
  return Object.keys(saved?.tasks[TASK]?.reviewRound?.verdicts ?? {})
}

/** What the run saw: the fix prompts and the scopes the reviewers judged. */
interface Seen {
  fixes: string[]
  scopes: string[]
  rounds: number
}

/** The implementer's turn: it writes the module, then each fix, which `seen` records so reviewers know the round. */
function implementModule(
  seen: Seen,
  lines = CHANGED_LINES,
): (input: { prompt: string }) => Promise<string> {
  return async ({ prompt }) => {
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
    await writeFile(join(worktree, "src", "mathmod.ts"), `${largeSource(lines)}\n${revision}`)
    return report
  }
}

/** The shared run: its report, what its implementer saw and each scope's packet in the first and the later round. */
interface ScopedRun extends Awaited<ReturnType<typeof harness>> {
  report: string
  seen: Seen
  packets: { first: Map<string, string>; later: Map<string, string> }
}

/**
 * A run whose task changes more than one reviewer judges at once, so each scope has its own reviewer. The first round
 * rejects every range scope, so each defect class reaches the fixer in one round; the round after the fix accepts.
 */
async function runScopedReview(): Promise<ScopedRun> {
  const seen: Seen = { fixes: [], scopes: [], rounds: 0 }
  const packets: ScopedRun["packets"] = { first: new Map(), later: new Map() }
  const h = await harness("review-scopes", "true", {
    develop: implementModule(seen),
    takeover: implementModule(seen),
    review: ({ task, prompt }) => {
      if (task !== TASK_PACKET) {
        return verdictReply("ACCEPT")
      }
      const scope = scopeIdOf(prompt)
      seen.scopes.push(scope)
      if (seen.fixes.length > 0) {
        packets.later.set(scope, prompt)
        return verdictReply("ACCEPT", [], undefined, scope)
      }
      packets.first.set(scope, prompt)
      if (scope === CROSS_CUTTING_SCOPE_ID) {
        return verdictReply("ACCEPT", [], undefined, scope)
      }
      return verdictReply(
        "REJECT",
        [
          scopeFinding(scope),
          {
            title: "shared class",
            file: `src/mathmod.ts:${scope.slice(1)}`,
            fix: `shared fix in ${scope}`,
            note: `${"x".repeat(PRIOR_FINDING_NOTE_LIMIT)} tail in ${scope}`,
          },
        ],
        undefined,
        scope,
      )
    },
  })
  scopedRoots = roots.splice(0)
  const report = await h.run()
  return Object.assign(h, { report, seen, packets })
}

/** The one run both scoped-review tests read; its fixture outlives the per-test cleanup until both have read it. */
let scopedRun: Promise<ScopedRun>
let scopedRoots: string[] = []

beforeAll(() => {
  scopedRun = runScopedReview()
})

afterAll(() => scopedRun.catch(noop).then(() => removeFixtures(scopedRoots)))

test(
  "a large change is judged in bounded scopes, and every scope's defect class reaches the fixer in one round",
  async () => {
    const h = await scopedRun
    expect(h.report, h.logs.join("\n")).toStartWith("completed:")
    // The change was judged in more than one scope, each by its own reviewer.
    expect(h.seen.scopes.length).toBeGreaterThan(2)
    expect(h.seen.scopes).toContain(CROSS_CUTTING_SCOPE_ID)
    // Every scope's defect class reached the fixer together, not one scope per round.
    const checklist = h.seen.fixes.find((prompt) => prompt.includes("scope S1 has a defect"))
    expect(checklist).toBeDefined()
    for (const scope of h.seen.scopes.filter((id) => id !== CROSS_CUTTING_SCOPE_ID)) {
      expect(checklist).toContain(`scope ${scope} has a defect`)
      expect(checklist).toContain(`shared fix in ${scope}`)
      expect(checklist).toContain(`tail in ${scope}`)
      expect(h.packets.later.get("S1")).toContain(`tail in ${scope}`)
    }
    const saved = await loadCheckpoint(h.root, PLAN_SLUG)
    expect(saved?.tasks[TASK]?.reviewLedger).toBeUndefined()
    // The accepted round's delivered verdicts are not kept past its verdict.
    expect(saved?.tasks[TASK]?.reviewRound).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an interrupted review round resumes with the scopes it delivered, and the fixer still receives every scope's defect",
  async () => {
    const seen: Seen = { fixes: [], scopes: [], rounds: 0 }
    let stopped = false
    const judgedWithFixes: { scope: string; fixes: number }[] = []
    const othersDelivered: boolean[] = []
    const h = await harness("review-scopes-resume", "true", {
      develop: implementModule(seen),
      takeover: implementModule(seen),
      review: async ({ task, prompt }) => {
        if (task !== TASK_PACKET) {
          return verdictReply("ACCEPT")
        }
        const scope = scopeIdOf(prompt)
        seen.scopes.push(scope)
        judgedWithFixes.push({ scope, fixes: seen.fixes.length })
        if (!stopped && scope === STOPPED_SCOPE) {
          stopped = true
          // The round's scopes run together: the others deliver while this reviewer is held.
          const others = ["S1", "S3", CROSS_CUTTING_SCOPE_ID]
          const delivered = await pollUntil(
            async () => (await deliveredScopes(h.root)).length === others.length,
            DELIVERY_WAIT,
          )
          othersDelivered.push(delivered)
          const interrupted = h.api.interrupted.length
          await requestStop(h.root, PLAN_SLUG, "dashboard")
          await pollUntil(() => h.api.interrupted.length > interrupted, INTERRUPT_WAIT)
        }
        if (seen.fixes.length > 0 || scope === CROSS_CUTTING_SCOPE_ID) {
          return verdictReply("ACCEPT", [], undefined, scope)
        }
        return verdictReply("REJECT", [scopeFinding(scope)], undefined, scope)
      },
    })
    expect(await h.run()).toStartWith("stopped")
    expect(othersDelivered).toEqual([true])
    const judgedBeforeStop = [...seen.scopes]
    expect([...judgedBeforeStop].sort(compareCodeUnits)).toEqual(ROUND_SCOPES)
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    // Every other scope was delivered before the interrupt and is reused; S2 was interrupted before
    // its verdict was delivered, so only it is judged in the resumed round.
    const resumedRound = judgedWithFixes
      .slice(judgedBeforeStop.length)
      .filter((judged) => judged.fixes === 0)
      .map((judged) => judged.scope)
    expect(resumedRound).toEqual([STOPPED_SCOPE])
    // Their defects still reach the fixer, in the same round as the rest.
    const checklist = seen.fixes.find((prompt) => prompt.includes(scopeFinding("S1").title))
    expect(checklist).toBeDefined()
    for (const scope of judgedBeforeStop.filter((id) => id !== CROSS_CUTTING_SCOPE_ID)) {
      expect(checklist).toContain(`scope ${scope} has a defect`)
    }
    const saved = await loadCheckpoint(h.root, PLAN_SLUG)
    expect(saved?.tasks[TASK]?.reviewRound).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)

/** How often `text` occurs in `packet`. */
function occurrences(packet: string, text: string): number {
  return packet.split(text).length - 1
}

test(
  "a later round shows each scope the changes it holds, and the cross-cutting scope the changes once",
  async () => {
    const h = await scopedRun
    const { first, later } = h.packets
    expect(h.report, h.logs.join("\n")).toStartWith("completed:")
    // A scope's rows name their file once, not on every row.
    expect(first.get("S1")).toContain("==> src/mathmod.ts <==\n1: export const v0 = 0\n2: export")
    expect(occurrences(first.get("S1") ?? "", "src/mathmod.ts:1:")).toBe(0)
    // The fix changed the file's last lines, which only the last scope holds.
    const fix = "+// fixed 1"
    expect([...later.keys()].sort(compareCodeUnits)).toEqual(ROUND_SCOPES)
    expect(later.get("S3")).toContain("Only the hunks your scope holds are shown")
    expect(occurrences(later.get("S3") ?? "", fix)).toBe(1)
    for (const scope of ["S1", "S2"]) {
      expect(later.get(scope)).toContain("None of them touches your scope")
      expect(occurrences(later.get(scope) ?? "", fix)).toBe(0)
      // Every scope still judges every open class.
      expect(later.get(scope)).toContain("- L4: [major] scope S3 has a defect")
    }
    const crossCutting = later.get(CROSS_CUTTING_SCOPE_ID) ?? ""
    expect(crossCutting).toContain("# Changes since the rejected snapshot under review")
    expect(crossCutting).toContain("They are the diff under review above.")
    expect(occurrences(crossCutting, fix)).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

/** Changed lines of a change with more range scopes than reviewers run at once. */
const WIDE_CHANGED_LINES = MAX_SCOPE_CHANGED_LINES * (REVIEWER_SLOTS + 2)

/** How long a held reviewer waits for the round to fill every reviewer slot. */
const FULL_ROUND_WAIT = { attempts: 400, intervalMs: 5 }

test(
  "a round's scopes are judged together, never by more reviewers at once than the reviewer slots",
  async () => {
    const seen: Seen = { fixes: [], scopes: [], rounds: 0 }
    let active = 0
    let peak = 0
    const h = await harness("review-scopes-together", "true", {
      develop: implementModule(seen, WIDE_CHANGED_LINES),
      takeover: implementModule(seen, WIDE_CHANGED_LINES),
      review: async ({ task, prompt }) => {
        if (task !== TASK_PACKET) {
          return verdictReply("ACCEPT")
        }
        const scope = scopeIdOf(prompt)
        seen.scopes.push(scope)
        active += 1
        peak = Math.max(peak, active)
        // Held until the round has every slot taken, which a one-at-a-time round never reaches.
        await pollUntil(() => peak >= REVIEWER_SLOTS, FULL_ROUND_WAIT)
        active -= 1
        return verdictReply("ACCEPT", [], undefined, scope)
      },
    })
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    expect(seen.scopes.length).toBeGreaterThan(REVIEWER_SLOTS)
    expect(peak).toBe(REVIEWER_SLOTS)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
