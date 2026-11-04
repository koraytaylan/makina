import { expect, spyOn, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, stopRequestPath } from "../src/checkpoint.ts"
import { acquireLock, LockHeldError } from "../src/checkpointLock.ts"
import { requestStop } from "../src/checkpointStop.ts"
import { pathPresent } from "../src/fsPath.ts"
import { sh } from "./execution.ts"
import { tamper } from "./factoryE2eConflictHelpers.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  MODELS_ALL,
  PLAN_RECORD_PATH,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test(
  "a develop turn that rewrites the task packet cannot land the change",
  async () => {
    const h = await harness("tamper", "bun run checks/verify-mathmod.ts", {
      develop: tamper,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const report = await h.run()
    expect(report).toStartWith("completed:")

    // The landed packet keeps the approved Done when and carries no tamper line:
    // every agent-work commit was preceded by a restore of the plan record.
    const packet = join(
      h.root,
      "docs",
      "plans",
      "0001-add-math-module",
      "tasks",
      "0101-add-math-functions.md",
    )
    const landed = await Bun.file(packet).text()
    expect(landed).not.toContain("TAMPERED")
    expect(landed).toContain("bun run checks/verify-mathmod.ts")
    // The tamper never entered history on any branch.
    const history = await sh(h.root, "git log --all --oneline -S TAMPERED -- docs/plans")
    expect(history.output.trim()).toBe("")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a live run lock refuses before any preflight or execution witness runs", async () => {
  const h = await harness("live-lock-fast-path", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const feasibility = await import("../src/feasibilityAdmission.ts")
  const readiness = spyOn(feasibility, "implementationAdmission")
  const release = await acquireLock(h.root, "0001-add-math-module")
  try {
    const refused = await h.run().then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(refused).toBeInstanceOf(LockHeldError)
    expect((refused as Error).message).toContain("appears active")
    expect(readiness).not.toHaveBeenCalled()
    expect(h.api.prompts).toEqual([])
  } finally {
    readiness.mockRestore()
    await release()
  }
  expect(await h.run()).toStartWith("completed:")
})

test("a setup failure after acquiring the lock releases it for the next run", async () => {
  const h = await harness("admission-lock-release", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const stopPath = stopRequestPath(h.root, "0001-add-math-module")
  await mkdir(join(stopPath, "blocker"), { recursive: true })
  await expect(h.run()).rejects.toThrow()
  expect(await pathPresent(join(h.root, ".makina/factory/0001-add-math-module/run.lock"))).toBe(
    false,
  )
  expect(await loadCheckpoint(h.root, "0001-add-math-module")).toBeUndefined()
  await rm(stopPath, { recursive: true, force: true })
  expect(await h.run()).toStartWith("completed:")
})

test("a plan-record integrity failure at landing persists its cause in the checkpoint", async () => {
  const h = await harness("record-integrity-reason", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const worktree = join(h.root, ".makina/factory/0001-add-math-module/wt/plan")
  const record = h.logs.push.bind(h.logs)
  // The acceptance log is the last host step before the integrity check, so a
  // drift committed here bypasses every earlier repair boundary.
  h.logs.push = (...lines: string[]): number => {
    if (lines.some((line) => line.includes("integration review accepted; landing the plan"))) {
      writeFileSync(join(worktree, PLAN_RECORD_PATH, "ARCHITECTURE.md"), "late drift\n")
      for (const args of [
        ["add", "--", PLAN_RECORD_PATH],
        ["commit", "-qm", "chore: simulate late plan drift"],
      ]) {
        const result = Bun.spawnSync(["git", ...args], { cwd: worktree })
        if (result.exitCode !== 0) {
          throw new Error(`git ${args.join(" ")} failed`)
        }
      }
    }
    return record(...lines)
  }
  const report = await h.run()
  expect(report).toStartWith(`failed: the plan record ${PLAN_RECORD_PATH} changed during the run`)
  expect(report).toContain("ARCHITECTURE.md: changed beyond the factory's status fields")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.phase).toBe("failed")
  expect(checkpoint?.failureReason).toBe(report.slice("failed: ".length))
})

test("a thrown integration failure names the last integration action", async () => {
  let fixes = 0
  const h = await harness(
    "integration-throw-last-action",
    "true",
    {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => verdictReply("REJECT", [{ title: "keep finding", severity: "major" }]),
      integrationFix: async ({ prompt }) => {
        fixes += 1
        if (fixes > 1) {
          throw new Error("fixer unavailable")
        }
        await writeFile(join(checkoutOf(prompt), "docs", "first-fix.md"), "fixed\n")
        return "Fix committed; the host must review again."
      },
    },
    { configText: MODELS_ALL },
  )
  h.config.agentRetries = 1
  h.config.agentRetryBackoffMs = 1
  const rejection = await h.run().then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(rejection).toBeInstanceOf(Error)
  const { message } = rejection as Error
  expect(message).toContain("fixer unavailable")
  // The in-flight round-2 fix pass is the last action, not the settled round 1.
  expect(message).toContain(
    "; last action: round 2: review rejected 1 blocking finding(s) (0 minor recorded); fix pass running",
  )
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.phase).toBe("failed")
  expect(checkpoint?.failureReason).toBe(message)
})

test("a real failure coinciding with a dashboard stop keeps the stop label and names the failure", async () => {
  let fixes = 0
  const h = await harness(
    "integration-throw-during-stop",
    "true",
    {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => verdictReply("REJECT", [{ title: "keep finding", severity: "major" }]),
      integrationFix: async ({ prompt }) => {
        fixes += 1
        if (fixes > 1) {
          await requestStop(h.root, "0001-add-math-module", "dashboard")
          throw new Error("fixer unavailable")
        }
        await writeFile(join(checkoutOf(prompt), "docs", "first-fix.md"), "fixed\n")
        return "Fix committed; the host must review again."
      },
    },
    { configText: MODELS_ALL },
  )
  h.config.agentRetries = 1
  h.config.agentRetryBackoffMs = 1
  const report = await h.run()
  expect(report).toStartWith("stopped safely:")
  const reason =
    "stop requested from the dashboard; concurrent failure: session failed after 1 transient retries: fixer unavailable"
  expect(report).toContain(`reason: ${reason};`)
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.phase).toBe("stopped")
  expect(checkpoint?.stopReason).toBe(reason)
})

test("a real integration review failure coinciding with a dashboard stop is named in the stop cause", async () => {
  const h = await harness(
    "integration-review-throw-during-stop",
    "true",
    {
      develop: DEVELOP,
      review: ACCEPT,
      integration: async () => {
        await requestStop(h.root, "0001-add-math-module", "dashboard")
        throw new Error("reviewer store unavailable")
      },
    },
    { configText: MODELS_ALL },
  )
  h.config.agentRetries = 1
  h.config.agentRetryBackoffMs = 1
  const report = await h.run()
  expect(report).toStartWith("stopped safely after integration review (1 round(s) attempted)")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.phase).toBe("stopped")
  expect(checkpoint?.stopReason).toStartWith(
    "stop requested from the dashboard; concurrent failure: ",
  )
  expect(checkpoint?.stopReason).toContain("reviewer store unavailable")
  expect(report).toContain(`reason: ${checkpoint?.stopReason};`)
})
