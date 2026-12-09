import { expect, test } from "bun:test"
import { appendFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { type LiveTaskRetryOutcome, retryLiveTask } from "@makina/core/liveTaskRetry.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import type { ScriptHandler } from "./factoryE2eFakeSession.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { type Harness, harness } from "./factoryE2eHarness.ts"
import { checkoutOf, devWork, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

const TASK = "add-math-functions"
const OTHER_TASK = "0102-add-negate-function"

/** The defect classes each review round reports, in the order the rounds report them. */
const CLASSES = [
  {
    title: "every exported function lacks a usage comment",
    severity: "major",
    file: "src/mathmod.ts:4",
    note: "add() has none",
    fix: "comment every exported function",
  },
  {
    title: "the module has no module doc",
    severity: "major",
    file: "src/mathmod.ts:1",
    note: "no doc comment",
    fix: "document the module",
  },
  {
    title: "the proof is not named",
    severity: "minor",
    file: "src/mathmod.ts:9",
    note: "unnamed",
    fix: "name the proof",
  },
  {
    title: "the module exports an unused helper",
    severity: "minor",
    file: "src/mathmod.ts:12",
    note: "unused",
    fix: "remove the helper",
  },
  {
    title: "the module has no license header",
    severity: "minor",
    file: "src/mathmod.ts:1",
    note: "no header",
    fix: "add the header",
  },
] as const

/** The round that retires the first class, and the id it names in the ledger it saw. */
const RETIRING_ROUND = 3
const RETIRED_CLASS_ID = "L1"

/** The rounds of a run whose second round does not accept: two rejections and the acceptance. */
const KEPT_OPEN_REVIEWS = 3

/** One developer retry, so the architect takeover follows the second rejection. */
const CONFIG_TEXT = `base_branch = "main"
concurrency = 1

[caps]
developer_retries = 1

[[gates]]
name = "unit"
scope = "task"
command = "git diff --check"
`

/** What the scripted run saw: the fix prompts it sent and the review after the retry. */
interface Seen {
  fixes: string[]
  reviewAfterRetry: string
  retried: boolean
  retryOutcome: LiveTaskRetryOutcome | ""
}

/** A run whose task is rejected until its budgets run out, then retried inside the live run. */
async function runLedgerRun(): Promise<{ h: Harness; seen: Seen }> {
  const seen: Seen = { fixes: [], reviewAfterRetry: "", retried: false, retryOutcome: "" }
  const h = await harness(
    "review-ledger-retry",
    "true",
    {
      develop: async ({ prompt }) => {
        if (prompt.includes("Reviewer notes:")) {
          seen.fixes.push(prompt)
          const work = await devWork(prompt)
          await appendFile(join(checkoutOf(prompt), "src", "mathmod.ts"), "// fixed\n")
          return work
        }
        if (prompt.includes(`# Task ${OTHER_TASK}`)) {
          // The failed task is taken back while this task keeps the run live.
          seen.retryOutcome = await retryLiveTask(h.root, PLAN_SLUG, TASK)
          seen.retried = true
        }
        return devWork(prompt)
      },
      takeover: async ({ prompt }) => {
        if (prompt.includes("Reviewer notes:")) {
          seen.fixes.push(prompt)
          await appendFile(join(checkoutOf(prompt), "src", "mathmod.ts"), "// fixed\n")
        }
        return devWork(prompt)
      },
      review: ({ task, ordinal, prompt }) => {
        if (task !== "0101-add-math-functions") {
          return verdictReply("ACCEPT")
        }
        if (seen.retried) {
          seen.reviewAfterRetry = prompt
          return verdictReply("ACCEPT")
        }
        const base = CLASSES[ordinal - 1] ?? CLASSES.at(-1)
        if (base === undefined) {
          return verdictReply("ACCEPT")
        }
        // The fixer's correction turn changes this file, so each finding is about changed code.
        const reported = { ...base, file: "src/mathmod.ts" }
        const resolved: string[] = []
        if (ordinal === RETIRING_ROUND) {
          resolved.push(RETIRED_CLASS_ID)
        }
        return verdictReply("REJECT", [reported], resolved)
      },
    },
    { independent: true, configText: CONFIG_TEXT },
  )
  return { h, seen }
}

test(
  "a failed task keeps its review ledger across a retry, so the next round judges every class still open",
  async () => {
    const { h, seen } = await runLedgerRun()
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    expect(seen.retryOutcome).toBe("retried")
    // The fixer sees every class still open, and only those.
    expect(seen.fixes[0]).toContain(CLASSES[0].title)
    expect(seen.fixes[0]).not.toContain(CLASSES[1].title)
    expect(seen.fixes[1]).toContain(CLASSES[0].title)
    expect(seen.fixes[1]).toContain(CLASSES[1].title)
    expect(seen.fixes[2]).toContain(CLASSES[1].title)
    expect(seen.fixes[2]).toContain(CLASSES[2].title)
    expect(seen.fixes[2]).not.toContain(CLASSES[0].title)
    expect(seen.fixes[3]).toContain(CLASSES[3].title)
    // The retry kept the ledger, so the next round judges the classes still open.
    expect(seen.reviewAfterRetry).toContain("# Review ledger")
    expect(seen.reviewAfterRetry).toContain(CLASSES[1].title)
    expect(seen.reviewAfterRetry).toContain(CLASSES[4].title)
    expect(seen.reviewAfterRetry).not.toContain(CLASSES[0].title)
    // The failure names the classes still open, so the repair reads them.
    const failure = h.logs.find((line) => line.includes("failed —"))
    expect(failure).toContain("defect class")
    expect(failure).toContain(CLASSES[1].title)
    const saved = await loadCheckpoint(h.root, PLAN_SLUG)
    expect(saved?.tasks[TASK]?.reviewLedger).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a later round that rejects and names no finding keeps the classes it did not retire open, and they go to the fixer",
  async () => {
    const fixes: string[] = []
    const ledgers: (string[] | undefined)[] = []
    let reviews = 0
    const fix: ScriptHandler = async ({ prompt }) => {
      if (!prompt.includes("Reviewer notes:")) {
        return devWork(prompt)
      }
      fixes.push(prompt)
      const saved = await loadCheckpoint(h.root, PLAN_SLUG)
      ledgers.push(saved?.tasks[TASK]?.reviewLedger?.map((finding) => finding.title))
      const work = await devWork(prompt)
      await appendFile(join(checkoutOf(prompt), "src", "mathmod.ts"), "// fixed\n")
      return work
    }
    const h = await harness("review-ledger-kept-open", "true", {
      develop: fix,
      takeover: fix,
      review: () => {
        reviews += 1
        if (reviews === 1) {
          return verdictReply("REJECT", [CLASSES[0], CLASSES[1]])
        }
        if (reviews === 2) {
          // The first class is resolved; the second is neither retired nor raised again.
          return verdictReply("REJECT", [], [RETIRED_CLASS_ID])
        }
        return verdictReply("ACCEPT")
      },
    })
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    // The second round did not accept the task: its open class went to the fixer, alone.
    expect(reviews).toBe(KEPT_OPEN_REVIEWS)
    expect(ledgers).toEqual([[CLASSES[0].title, CLASSES[1].title], [CLASSES[1].title]])
    // The packet keeps the earlier failure; the checklist of the latest names the open class only.
    const latest = fixes[1]?.slice(fixes[1].lastIndexOf("## Failure")) ?? ""
    expect(latest).toContain(CLASSES[1].title)
    expect(latest).not.toContain(CLASSES[0].title)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a later round that rejects only over code the task did not change is judged again by a fresh reviewer, not accepted",
  async () => {
    let fixes = 0
    let reviews = 0
    const fix: ScriptHandler = async ({ prompt }) => {
      if (!prompt.includes("Reviewer notes:")) {
        return devWork(prompt)
      }
      fixes += 1
      const work = await devWork(prompt)
      await appendFile(join(checkoutOf(prompt), "src", "mathmod.ts"), "// fixed\n")
      return work
    }
    const h = await harness("review-ledger-untouched-code", "true", {
      develop: fix,
      takeover: fix,
      review: () => {
        reviews += 1
        if (reviews === 1) {
          return verdictReply("REJECT", [CLASSES[0]])
        }
        if (reviews === 2) {
          // The open class is resolved; the one finding cites a line the fix did not touch.
          return verdictReply("REJECT", [CLASSES[1]], [RETIRED_CLASS_ID])
        }
        return verdictReply("ACCEPT")
      },
    })
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    expect(reviews).toBe(KEPT_OPEN_REVIEWS)
    // The dropped finding was never a fix request, and the rejection it came with never an acceptance.
    expect(fixes).toBe(1)
    const logged = (text: string) => h.logs.some((line) => line.includes(text))
    expect(logged("review dropped 1 finding(s) about code the task did not change")).toBe(true)
    // The fresh round is said to follow the host's own drop, with the finding named, not a reviewer that found nothing.
    expect(
      logged(
        `rejected the work, but the host dropped every finding as about code the task did not change since the rejected snapshot (${CLASSES[1].title}, at ${CLASSES[1].file}); the host reviews the same snapshot again with fresh reviewers (1/2)`,
      ),
    ).toBe(true)
    expect(logged("left no finding to fix")).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
