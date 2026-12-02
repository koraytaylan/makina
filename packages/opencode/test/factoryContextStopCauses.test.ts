import { expect, test } from "bun:test"
import { join } from "node:path"
import { loadCheckpoint, planBranchName } from "@makina/core/checkpoint.ts"
import type { Checkpoint } from "@makina/core/checkpointTypes.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { repairFactoryPlanRecord } from "@makina/core/factoryContext.ts"
import { roleSessionLossLabel } from "@makina/core/factoryRoleSessions.ts"
import {
  IntegrationReviewStoppedError,
  interruptedCause,
  persistStop,
  stopCause,
} from "@makina/core/factoryStop.ts"
import type { FactoryDeps } from "@makina/core/factoryTypes.ts"
import { gitOk } from "@makina/core/git.ts"
import { parentAbortCause } from "@makina/core/runControl.ts"
import { SessionLostError } from "@makina/core/sessionLostError.ts"
import { SessionNoReplyError } from "@makina/core/sessionNoReplyError.ts"
import { initTestRepository } from "@makina/core/test/execution.ts"
import { scratch } from "./factoryContextSupport.ts"

test("an interrupted stop cause is the exact prefixed abort reason", () => {
  expect(interruptedCause("plugin unloaded")).toBe("interrupted: plugin unloaded")
})

test("an aborted run's stop cause uses the shared abort-reason wording", () => {
  const causeFor = (reason: unknown): string => {
    const controller = new AbortController()
    controller.abort(reason)
    return stopCause({ signal: controller.signal } as FactoryDeps)
  }
  const marker = "stop requested from the dashboard"
  expect(causeFor(new Error(marker))).toBe(marker)
  expect(causeFor(marker)).toBe(marker)
  expect(causeFor(new Error("plugin unloaded"))).toBe("interrupted: plugin unloaded")
  expect(causeFor("plugin unloaded")).toBe("interrupted: plugin unloaded")
  // An unusable reason is worded exactly as an abort before admission is.
  expect(causeFor({})).toBe(interruptedCause(parentAbortCause({})))
})

test("a lost role session is worded by how the host lost it", () => {
  expect(roleSessionLossLabel(new SessionNoReplyError("silent"))).toBe(
    "produced no assistant reply",
  )
  expect(roleSessionLossLabel(new SessionLostError("gone"))).toBe("disappeared")
})

test("a persisted stop names its actual cause with the suffix and saves the stopped phase", async () => {
  const root = await scratch()
  const controller = new AbortController()
  controller.abort(new Error("tool call cancelled"))
  const deps = {
    root,
    plan: { slug: "persist-stop" },
    signal: controller.signal,
  } as unknown as FactoryDeps
  const checkpoint: Checkpoint = {
    slug: "persist-stop",
    planDir: "plans/persist-stop",
    baseBranch: "main",
    base: "0000000000000000000000000000000000000000",
    phase: "running",
    planBranch: "makina/persist-stop",
    integrationWorktree: join(root, "integration"),
    startedAt: 1,
    updatedAt: 1,
    tasks: {},
  }
  const cause = await persistStop(deps, checkpoint, "; concurrent failure: boom")
  expect(cause).toBe("interrupted: tool call cancelled; concurrent failure: boom")
  expect(cause).toStartWith(interruptedCause("tool call cancelled"))
  expect(checkpoint.phase).toBe("stopped")
  expect(checkpoint.stopReason).toBe(cause)
  const saved = await loadCheckpoint(root, "persist-stop")
  expect(saved?.phase).toBe("stopped")
  expect(saved?.stopReason).toBe(cause)
})

test("a plan-record repair failure names its cause and the preserved plan branch", async () => {
  const root = await scratch()
  // An approved revision that does not exist cannot be inspected, so repair fails.
  const missing = "0000000000000000000000000000000000000000"
  await initTestRepository(root)
  await gitOk(root, ["commit", "-q", "--allow-empty", "-m", "chore: base"])
  const deps = {
    root,
    plan: { slug: "record-repair", relPath: "docs/plans/record-repair" },
    log: () => undefined,
  } as unknown as FactoryDeps
  const checkpoint = {
    base: missing,
    planBranch: planBranchName("record-repair"),
    tasks: {},
  } as unknown as Checkpoint
  const failure = await repairFactoryPlanRecord(deps, checkpoint, root).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(Error)
  const { message, cause } = failure as Error
  expect(message).toStartWith("failed: automatic plan-record repair failed: ")
  expect(message).toEndWith(" — the plan branch plan/record-repair is preserved")
  expect(cause).toBeInstanceOf(Error)
  expect(message).toContain((cause as Error).message)
})

test("an integration stop names itself in logs and persisted failure reasons", () => {
  const stopped = new IntegrationReviewStoppedError()
  expect(stopped).toBeInstanceOf(Error)
  expect(stopped.name).toBe("IntegrationReviewStoppedError")
  expect(errorMessage(stopped)).toBe("integration work stopped: a run stop was requested")
  expect(new IntegrationReviewStoppedError("custom stop").message).toBe("custom stop")
})
