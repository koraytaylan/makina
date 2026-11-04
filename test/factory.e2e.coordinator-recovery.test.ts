import { expect, test } from "bun:test"
import { chmod } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { gitOk } from "../src/git.ts"
import { noop } from "../src/noop.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  READ_ONLY_DIRECTORY_MODE,
  ROLE_SESSION_RECOVERY_BUDGET,
  registerFactoryE2eHooks,
  WRITABLE_DIRECTORY_MODE,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP, devWork } from "./factoryE2eScripts.ts"
import { coordinatorsOf, loseCoordinator } from "./factoryE2eTaskHelpers.ts"

registerFactoryE2eHooks()

test(
  "a lost task coordinator is replaced under the invoking chat without failing its task",
  async () => {
    let lost: string | undefined
    const h = await harness("lost-coordinator", "true", {
      develop: async ({ prompt }) => {
        const reply = await devWork(prompt)
        if (!lost && prompt.includes("# Task 0101-add-math-functions")) {
          lost = loseCoordinator(h.api, "0101-add-math-functions")
        }
        return reply
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    expect(await h.run()).toStartWith("completed:")
    const coordinators = coordinatorsOf(h.api, "0101-add-math-functions")
    expect(coordinators).toHaveLength(2)
    // The replacement nests under the main chat, never under the deleted coordinator.
    expect(coordinators.map((entry) => entry.parentID)).toEqual(["fake-parent", "fake-parent"])
    const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
    expect(task?.transientRetries).toBe(1)
    expect(task?.orchestratorSessionID).not.toBe(lost)
    expect(task?.developerFailureCount ?? 0).toBe(0)
    expect(task?.failureReason).toBeUndefined()
    expect(
      h.api.activity.some((entry) => String(entry.text).includes("Task add-math-functions failed")),
    ).toBe(false)
    expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
      "mark task add-math-functions failed",
    )
    expect(
      h.logs.some((line) => line.includes("starting a fresh coordinator at develop (1/3)")),
    ).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a replacement coordinator whose checkpoint save fails is still finished and untracked",
  async () => {
    let lost: string | undefined
    let replacement: string | undefined
    const h = await harness("replacement-save-failure", "true", {
      develop: async ({ prompt }) => {
        const reply = await devWork(prompt)
        if (!lost && prompt.includes("# Task 0101-add-math-functions")) {
          lost = loseCoordinator(h.api, "0101-add-math-functions")
        }
        return reply
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    const stateDir = join(h.root, ".makina", "factory", "0001-add-math-module")
    const create = h.api.create.bind(h.api)
    h.api.create = async (input) => {
      const created = await create(input)
      if (
        lost &&
        !replacement &&
        String(input?.title).startsWith("Task orchestrator: 0101-add-math-functions")
      ) {
        replacement = created.id
        // The replacement's post-spawn checkpoint save fails while it is tracked but never driven.
        await chmod(stateDir, READ_ONLY_DIRECTORY_MODE)
      }
      return created
    }
    const interrupt = h.api.interrupt.bind(h.api)
    h.api.interrupt = async (input) => {
      if (input.sessionID === replacement) {
        await chmod(stateDir, WRITABLE_DIRECTORY_MODE)
      }
      return interrupt(input)
    }
    try {
      await h.run().catch(noop)
    } finally {
      await chmod(stateDir, WRITABLE_DIRECTORY_MODE)
    }
    if (!replacement) {
      throw new Error("no replacement coordinator was created")
    }
    expect(h.api.interrupted).toContain(replacement)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a reviewer whose post-spawn checkpoint save fails is still finished",
  async () => {
    let reviewer: string | undefined
    const h = await harness("reviewer-save-failure", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const stateDir = join(h.root, ".makina", "factory", "0001-add-math-module")
    const create = h.api.create.bind(h.api)
    h.api.create = async (input) => {
      const created = await create(input)
      if (!reviewer && String(input?.title).startsWith("Reviewer: 0101-add-math-functions")) {
        reviewer = created.id
        // The checkpoint save that records the spawned reviewer fails before its turn.
        await chmod(stateDir, READ_ONLY_DIRECTORY_MODE)
      }
      return created
    }
    const interrupt = h.api.interrupt.bind(h.api)
    h.api.interrupt = async (input) => {
      if (input.sessionID === reviewer) {
        await chmod(stateDir, WRITABLE_DIRECTORY_MODE)
      }
      return interrupt(input)
    }
    try {
      await h.run().catch(noop)
    } finally {
      await chmod(stateDir, WRITABLE_DIRECTORY_MODE)
    }
    if (!reviewer) {
      throw new Error("no reviewer was created")
    }
    expect(h.api.interrupted).toContain(reviewer)
    expect(h.api.promptsOf(reviewer)).toEqual([])
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "coordinator replacement draws from the same task-level session-recovery budget",
  async () => {
    let developers = 0
    const h = await harness("coordinator-recovery-budget", "true", {
      develop: async ({ prompt }) => {
        developers += 1
        if (developers <= ROLE_SESSION_RECOVERY_BUDGET) {
          throw new Error("Session.NotFoundError: developer deleted")
        }
        const reply = await devWork(prompt)
        loseCoordinator(h.api, "0101-add-math-functions")
        return reply
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    expect(await h.run()).toStartWith("failed:")
    expect(coordinatorsOf(h.api, "0101-add-math-functions")).toHaveLength(1)
    const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
    expect(task?.transientRetries).toBe(ROLE_SESSION_RECOVERY_BUDGET)
    expect(task?.stage).toBe("failed")
    expect(task?.developerFailureCount ?? 0).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
