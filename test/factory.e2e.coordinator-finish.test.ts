import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { requestStop } from "../src/checkpointStop.ts"
import { noop } from "../src/noop.ts"
import { INTERRUPT_WAIT, lastBaseSubject } from "./factoryE2eConflictHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, devWork, verdictReply } from "./factoryE2eScripts.ts"
import { pollUntil } from "./timing.ts"

registerFactoryE2eHooks()

test(
  "an unconfirmed coordinator finish stays tracked so a later stop interrupts it again",
  async () => {
    const h = await harness(
      "unconfirmed-coordinator-tracked",
      "true",
      {
        develop: ({ prompt }) => {
          if (!prompt.includes("# Task 0102-")) {
            return devWork(prompt)
          }
          // The independent task runs after 0101 failed with an unconfirmed coordinator finish.
          // The stopped run stops waiting for it, so the test awaits its late write instead.
          const attempts = coordinatorInterrupts
          lateDevelopment = requestStop(h.root, "0001-add-math-module", "dashboard")
            .then(() => pollUntil(() => coordinatorInterrupts > attempts, INTERRUPT_WAIT))
            .then(() => devWork(prompt))
          return lateDevelopment
        },
        review: async ({ prompt }) => {
          if (prompt.includes("0101-add-math-functions")) {
            await writeFile(
              join(checkoutOf(prompt), "src/mathmod.ts"),
              "unverified reviewer edit\n",
            )
          }
          return verdictReply("ACCEPT")
        },
        integration: ACCEPT,
      },
      { independent: true },
    )
    let coordinatorInterrupts = 0
    let lateDevelopment = Promise.resolve("")
    const coordinators = (): string[] =>
      h.api.created.flatMap((entry, index) => {
        if (String(entry.title).startsWith("Task orchestrator: 0101-add-math-functions")) {
          return [`child-${index + 1}`]
        }
        return []
      })
    const interrupt = h.api.interrupt.bind(h.api)
    const stub = spyOn(h.api, "interrupt").mockImplementation((input) => {
      if (!coordinators().includes(input.sessionID)) {
        return interrupt(input)
      }
      coordinatorInterrupts += 1
      return Promise.reject(new Error("coordinator cancellation unavailable"))
    })
    let result: string
    try {
      result = await h.run()
    } finally {
      stub.mockRestore()
      await lateDevelopment.catch(noop)
    }
    expect(result).toStartWith("stopped safely:")
    expect(
      (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]?.stage,
    ).toBe("failed")
    // The drive's own finish was unconfirmed, so the kill switch still targets the coordinator.
    expect(coordinatorInterrupts).toBeGreaterThanOrEqual(2)
    expect(h.logs).toContainEqual(expect.stringContaining("stop interrupt for "))
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("an unconfirmed coordinator finish after a landed task reaches the run instead of acceptance", async () => {
  const h = await harness("unconfirmed-coordinator-landed", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const coordinators = (): string[] =>
    h.api.created.flatMap((entry, index) => {
      if (String(entry.title).startsWith("Task orchestrator: 0101-add-math-functions")) {
        return [`child-${index + 1}`]
      }
      return []
    })
  const interrupt = h.api.interrupt.bind(h.api)
  const stub = spyOn(h.api, "interrupt").mockImplementation((input) => {
    if (coordinators().includes(input.sessionID)) {
      return Promise.reject(new Error("coordinator cancellation unavailable"))
    }
    return interrupt(input)
  })
  let failure: unknown
  try {
    failure = await h.run().then(
      () => undefined,
      (error: unknown) => error,
    )
  } finally {
    stub.mockRestore()
  }
  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).message).toContain(
    "factory workers failed: cannot confirm interruption of a role session",
  )
  expect((failure as Error).message).toContain("coordinator cancellation unavailable")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  // The landing stays recorded, but the run is neither completed nor landed on the base.
  expect(checkpoint?.tasks["add-math-functions"]?.stage).toBe("done")
  expect(checkpoint?.phase).toBe("failed")
  expect(await lastBaseSubject(h.root)).not.toStartWith("chore: land plan")
})

test("reviewer mutation cannot be concealed behind transport failure and architect escalation", async () => {
  const h = await harness("mutating-review-failure", "true", {
    develop: DEVELOP,
    review: async ({ prompt }) => {
      await writeFile(join(checkoutOf(prompt), "src/mathmod.ts"), "unverified reviewer edit\n")
      throw new Error("review delivery failed")
    },
    takeover: DEVELOP,
    integration: ACCEPT,
  })
  h.config.agentRetries = 1
  h.config.agentRetryBackoffMs = 1
  expect(await h.run()).toContain("Read-only task reviewer changed the checkout")
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
  ).toHaveLength(0)
  expect(await Bun.file(join(h.root, "src/mathmod.ts")).exists()).toBe(false)
})

test("failed reviewer cleanup is terminal rather than admitting overlapping architect work", async () => {
  const h = await harness("review-cleanup-failure", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const interrupt = h.api.interrupt.bind(h.api)
  const stub = spyOn(h.api, "interrupt").mockImplementation((input) => {
    if (
      h.api
        .promptsOf(input.sessionID)
        .some((prompt) => prompt.includes("You are the factory reviewer"))
    ) {
      return Promise.reject(new Error("review cleanup unavailable"))
    }
    return interrupt(input)
  })
  try {
    expect(await h.run()).toContain("review cleanup unavailable")
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
    ).toHaveLength(0)
  } finally {
    stub.mockRestore()
  }
})
