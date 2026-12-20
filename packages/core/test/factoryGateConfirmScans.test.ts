import { afterEach, expect, spyOn, test } from "bun:test"
import { checkoutState } from "../src/checkoutSnapshot.ts"
import { confirmFailures } from "../src/factoryGateConfirm.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
import { removeFixtures } from "./execution.ts"
import { checkout, confirmationDeps, gatesDirectories } from "./gatesFixtures.ts"

afterEach(() => removeFixtures(gatesDirectories.splice(0)))

test("confirmation measures the checkout once before execution and checks it again afterwards", async () => {
  const worktree = await checkout()
  const pass = await checkoutState(worktree)
  const timing = spyOn(await import("../src/journal.ts"), "journalTiming")
  try {
    const confirmed = await confirmFailures(
      confirmationDeps(worktree),
      [{ name: "lint", command: "true" }],
      [{ passed: false, output: "first failure" }],
      { integrationWorktree: worktree, pass },
    )
    expect(confirmed.unstable).toEqual(["lint"])
    const scans = timing.mock.calls.filter(([type]) => type === "checkout.snapshot")
    expect(scans.map((call) => call[3]?.stage)).toEqual(["state", "proof"])
  } finally {
    timing.mockRestore()
  }
})

test("a sweep with only over-budget failures skips the confirmation scan", async () => {
  const worktree = await checkout()
  const pass = await checkoutState(worktree)
  const deps = confirmationDeps(worktree)
  deps.config.gateConfirmSeconds = 0
  const timing = spyOn(await import("../src/journal.ts"), "journalTiming")
  try {
    const confirmed = await confirmFailures(
      deps,
      [{ name: "lint", command: "true" }],
      [{ passed: false, output: "first failure", durationMs: 1 }],
      { integrationWorktree: worktree, pass },
    )
    expect(confirmed.results[0]?.passed).toBe(false)
    expect(confirmed.results[0]?.output).toContain("did not run this gate a second time")
    expect(timing.mock.calls.some(([type]) => type === "checkout.snapshot")).toBe(false)
  } finally {
    timing.mockRestore()
  }
})

test("a passing sweep skips the confirmation checkout scan", async () => {
  const worktree = await checkout()
  const pass = await checkoutState(worktree)
  const reads = spyOn(await import("../src/checkoutSnapshot.ts"), "checkoutState")
  try {
    const initial = [{ passed: true, output: "ok" }]
    const confirmed = await confirmFailures(
      {} as FactoryDeps,
      [{ name: "first", command: "true" }],
      initial,
      {
        integrationWorktree: worktree,
        pass,
      },
    )
    expect(confirmed.results).toEqual(initial)
    expect(reads).not.toHaveBeenCalled()
  } finally {
    reads.mockRestore()
  }
})
