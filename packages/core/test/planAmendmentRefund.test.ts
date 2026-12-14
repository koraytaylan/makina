import { expect, test } from "bun:test"
import { realpath } from "node:fs/promises"
import type { Checkpoint, TaskCheckpoint } from "../src/checkpointTypes.ts"
import {
  MAX_TOOLCHAIN_AMENDMENTS,
  PlanAmendmentBoundaryError,
  refundToolchainAmendment,
} from "../src/planAmendmentEscalation.ts"
import type { Plan } from "../src/types.ts"
import { UnrestoredCheckoutError } from "../src/unrestoredCheckoutError.ts"
import { withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"

const PLAN = "docs/plans/01-x"
const scratch = scratchDirectories("makina-plan-refund-")

test("a toolchain-only amendment past its refund budget leaves the task's one escalation spent", async () => {
  const root = await realpath(await scratch())
  const contract: Plan = {
    dir: `${root}/${PLAN}`,
    relPath: PLAN,
    slug: "01-x",
    dependsOn: [],
    status: "todo",
    scope: "",
    architecture: "",
    tasks: [],
    checks: [{ name: "suite", command: "true" }],
  }
  const previous = { ...contract, toolchains: ["git"] }
  const amended = { ...contract, toolchains: ["git", "bun"] }
  const refund = (
    refunded: number,
    logs: string[],
  ): Promise<{ attempts: number | undefined; refunded: number | undefined }> => {
    const tstate = { amendmentAttempts: 1, toolchainAmendments: refunded } as TaskCheckpoint
    const checkpoint = { slug: "01-x", updatedAt: 0 } as unknown as Checkpoint
    const deps = { root, plan: previous, log: (line: string) => logs.push(line) }
    return refundToolchainAmendment(
      deps as unknown as Parameters<typeof refundToolchainAmendment>[0],
      checkpoint,
      {
        taskId: "0101",
        tstate,
        amended,
      },
    ).then(() => ({ attempts: tstate.amendmentAttempts, refunded: tstate.toolchainAmendments }))
  }
  await withStateHome("makina-refund-", async () => {
    const granted: string[] = []
    expect(await refund(MAX_TOOLCHAIN_AMENDMENTS - 1, granted)).toEqual({
      attempts: 0,
      refunded: MAX_TOOLCHAIN_AMENDMENTS,
    })
    expect(granted).toEqual([
      "task 0101: the amendment only added toolchains, so the task keeps its contract amendment",
    ])
    // The budget of three refunds is spent: the next toolchain-only amendment keeps its escalation.
    const exhausted: string[] = []
    expect(await refund(MAX_TOOLCHAIN_AMENDMENTS, exhausted)).toEqual({
      attempts: 1,
      refunded: MAX_TOOLCHAIN_AMENDMENTS,
    })
    expect(exhausted).toEqual([])
  })
})

test("PlanAmendmentBoundaryError is an UnrestoredCheckoutError", () => {
  const err = new PlanAmendmentBoundaryError("boundary broken")
  expect(err).toBeInstanceOf(UnrestoredCheckoutError)
  expect(err).toBeInstanceOf(PlanAmendmentBoundaryError)
})
