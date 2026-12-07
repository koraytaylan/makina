import { expect, test } from "bun:test"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { MAX_ROLE_SESSION_RECOVERIES } from "@makina/core/factoryRoleSessions.ts"
import { SessionQuotaError } from "@makina/core/sessionQuotaError.ts"
import { SessionTransportError } from "@makina/core/sessionTransportError.ts"
import { REVIEWS_WITH_ONE_LOST_SESSION, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP, devWork, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("a vanished reviewer session restarts review without spending a review or developer retry", async () => {
  let reviews = 0
  const h = await harness(
    "lost-reviewer-session",
    "true",
    {
      develop: DEVELOP,
      review: () => {
        reviews += 1
        if (reviews === 1) {
          throw new Error("Session.NotFoundError: reviewer deleted")
        }
        return verdictReply("ACCEPT")
      },
    },
    { secondTask: true },
  )
  const report = await h.run()
  expect(report).toStartWith("completed:")
  // The first task review is lost and retried once; the second task reviews once.
  expect(reviews).toBe(REVIEWS_WITH_ONE_LOST_SESSION)
  const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
  expect(task?.reviewAttempts).toBe(0)
  expect(task?.developerFailureCount ?? 0).toBe(0)
  expect(task?.transientRetries).toBe(1)
})

test("a vanished developer session restarts the stage without spending a developer retry", async () => {
  let developers = 0
  const h = await harness("lost-developer-session", "true", {
    develop: ({ prompt }) => {
      developers += 1
      if (developers === 1) {
        throw new Error("Session.NotFoundError: developer deleted")
      }
      return devWork(prompt)
    },
    review: ACCEPT,
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(developers).toBeGreaterThanOrEqual(2)
  const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
  expect(task?.developerFailureCount ?? 0).toBe(0)
  expect(task?.developerFailures ?? []).toHaveLength(0)
  expect(task?.transientRetries).toBe(1)
  expect(h.logs.some((line) => line.includes("restarting the stage in a fresh session"))).toBe(true)
})

test("a developer turn that lost its provider connection restarts the stage without spending a developer retry", async () => {
  let developers = 0
  const h = await harness("transport-developer-session", "true", {
    develop: ({ prompt }) => {
      developers += 1
      if (developers === 1) {
        throw new SessionTransportError("provider.transport: getaddrinfo EAI_AGAIN host")
      }
      return devWork(prompt)
    },
    review: ACCEPT,
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
  expect(task?.developerFailureCount ?? 0).toBe(0)
  expect(task?.developerFailures ?? []).toHaveLength(0)
  expect(task?.transientRetries).toBe(1)
  expect(
    h.logs.some((line) =>
      line.includes("role session lost its provider connection at develop; restarting the stage"),
    ),
  ).toBe(true)
})

test("a developer turn the provider refused for want of credit restarts the stage without spending a developer retry", async () => {
  let developers = 0
  const h = await harness("quota-developer-session", "true", {
    develop: ({ prompt }) => {
      developers += 1
      if (developers === 1) {
        throw new SessionQuotaError("provider.quota (HTTP 402): in-flight requests")
      }
      return devWork(prompt)
    },
    review: ACCEPT,
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
  expect(task?.developerFailureCount ?? 0).toBe(0)
  expect(task?.developerFailures ?? []).toHaveLength(0)
  expect(task?.transientRetries).toBe(1)
  expect(
    h.logs.some((line) =>
      line.includes(
        "role session was refused by the provider for want of credit at develop; restarting the stage",
      ),
    ),
  ).toBe(true)
})

test("a reviewer the provider refused for want of credit is restarted in a fresh session, not failed", async () => {
  let reviews = 0
  const h = await harness("quota-reviewer-session", "true", {
    develop: DEVELOP,
    review: () => {
      reviews += 1
      if (reviews === 1) {
        throw new SessionQuotaError("provider.quota (HTTP 402): in-flight requests")
      }
      return verdictReply("ACCEPT")
    },
  })
  expect(await h.run()).toStartWith("completed:")
  const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
  expect(task?.reviewAttempts).toBe(0)
  expect(task?.transientRetries).toBe(1)
})

test("a balance that stays exhausted fails the task once its session recoveries are spent", async () => {
  const h = await harness("quota-exhausted-session", "true", {
    develop: () => {
      throw new SessionQuotaError("provider.quota (HTTP 402): insufficient credits")
    },
    review: ACCEPT,
  })
  expect(await h.run()).toContain("provider.quota (HTTP 402): insufficient credits")
  const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
  expect(task?.transientRetries).toBe(MAX_ROLE_SESSION_RECOVERIES)
  expect(task?.developerFailureCount ?? 0).toBe(0)
})
