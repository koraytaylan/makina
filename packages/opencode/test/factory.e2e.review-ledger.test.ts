import { expect, test } from "bun:test"
import { appendFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { retryLiveTask } from "@makina/core/liveTaskRetry.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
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
  retryOutcome: string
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
