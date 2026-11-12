/** A repair whose architect budget is spent ends by asking the user what to amend, never as a plain failure. */
import { expect, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"
import { completeReport } from "./developerReport.ts"
import { scratchDirectories } from "./execution.ts"
import { seededRepairRepository } from "./repairHarness.ts"
import { repairDriverOver, repairSessionHarness } from "./repairSessionHarness.ts"

const scratch = scratchDirectories("makina-repair-questions-")

/** A reviewer REJECT whose one finding proposes a fix the user is asked to accept or change. */
const REJECT_WITH_FINDING = JSON.stringify({
  verdict: "REJECT",
  findings: [
    {
      title: "0009 witness covers one task only",
      file: "docs/plans/0009-stream-protocol-types/PLAN.md",
      fix: "Run every task's check.",
    },
  ],
})

test("a repair whose budget is spent asks the user the reviewer's findings instead of failing", async () => {
  const { root } = await seededRepairRepository(scratch)
  const sessions = repairSessionHarness(root)
  sessions.setWorker((role) => {
    if (role === "architect") {
      return Promise.resolve(completeReport("Repair complete"))
    }
    return Promise.resolve(REJECT_WITH_FINDING)
  })
  const repair = repairDriverOver(root, sessions, {
    ...parseFactoryConfig(""),
    integrationReviewIterations: 1,
  })
  const { signal } = new AbortController()
  try {
    expect(await repair.advance("", signal)).toMatchObject({ stage: "review" })
    const progress = await repair.advance("", signal)
    expect(progress).toMatchObject({ stage: "failed", done: true, outcome: { ok: false } })
    expect(progress.outcome?.questions).toEqual([
      "0009 witness covers one task only in docs/plans/0009-stream-protocol-types/PLAN.md. Proposed fix: Run every task's check. Apply it, or answer differently?",
    ])
    expect(progress.evidence).toContain("The repair needs your answers before it can continue")
    expect(await repair.advance("", signal)).toBe(progress)
    expect(sessions.create).toHaveBeenCalledTimes(2)
  } finally {
    await repair.dispose()
  }
})
