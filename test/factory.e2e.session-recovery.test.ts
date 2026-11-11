import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, stopRequestPath } from "../src/checkpoint.ts"
import { MAX_ROLE_SESSION_RECOVERIES } from "../src/factoryRoleSessions.ts"
import { SessionQuotaError } from "../src/sessionQuotaError.ts"
import { SessionTransportError } from "../src/sessionTransportError.ts"
import {
  MATHMOD_TS,
  REVIEWS_WITH_ONE_LOST_SESSION,
  RUN_LOG,
  registerFactoryE2eHooks,
  SCOPE_SESSION_RESTARTS,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, devWork, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("integration reviewer edits invalidate acceptance and require fresh gates and review", async () => {
  const h = await harness("mutating-integration-review", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: async ({ prompt, ordinal }) => {
      if (ordinal === 1) {
        const worktree = checkoutOf(prompt)
        await writeFile(join(worktree, "src/mathmod.ts"), `${MATHMOD_TS}\n// Reviewer edit.\n`)
      }
      return verdictReply("ACCEPT")
    },
    integrationFix: ({ prompt }) => {
      expect(prompt).toContain("Read-only integration reviewer changed the checkout")
      return "Preserved the harmless edit for fresh verification."
    },
  })
  expect(await h.run()).toContain("integration review closed after 2 round(s)")
  const gates = h.logs.filter(
    (line) => line.includes("gate 'unit': started") && line.endsWith("/wt/plan"),
  )
  expect(gates).toHaveLength(2)
  expect(await readFile(join(h.root, "src/mathmod.ts"), "utf8")).toContain("Reviewer edit")
})

test("a vanished integration review session restarts the same round in a fresh session", async () => {
  let reviews = 0
  const h = await harness("lost-integration-review", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () => {
      reviews += 1
      if (reviews === 1) {
        throw new Error("Session.NotFoundError: review session deleted")
      }
      return verdictReply("ACCEPT")
    },
  })
  const report = await h.run()
  expect(report).toStartWith("completed:")
  expect(reviews).toBe(2)
  const recovery = h.logs.filter((line) => line.includes("restarting the round in fresh sessions"))
  expect(recovery).toHaveLength(1)
  // The persisted detail already carries the round prefix; the log must not repeat it.
  expect(recovery[0]).toStartWith(
    `${RUN_LOG}integration round 1: a role session disappeared; restarting the round in fresh sessions (1/`,
  )
  expect(recovery[0]).not.toContain("round 1: round 1:")
  expect(await loadCheckpoint(h.root, "0001-add-math-module")).toMatchObject({
    phase: "landed",
    integration: { rounds: 1, sessionRecoveries: 0 },
  })
})

test("an integration session lost to a requested stop reports the stop instead of a recovery", async () => {
  let fixers = 0
  const h = await harness("stopped-integration-session-loss", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () =>
      verdictReply("REJECT", [{ title: "correct the contract", severity: "major" }]),
    integrationFix: async () => {
      fixers += 1
      // The last in-call replacement is lost to a kill switch whose marker is not yet an abort.
      if (fixers > SCOPE_SESSION_RESTARTS) {
        await writeFile(stopRequestPath(h.root, "0001-add-math-module"), '{"source":"dashboard"}')
      }
      throw new Error("Session.NotFoundError: fixer deleted")
    },
  })
  const report = await h.run()
  expect(fixers).toBe(SCOPE_SESSION_RESTARTS + 1)
  expect(report).toStartWith("stopped safely")
  expect(report).toContain("reason: stop requested from the dashboard")
  expect(report).not.toContain("a role session disappeared")
  expect(h.logs.some((line) => line.includes("restarting the round in fresh sessions"))).toBe(false)
  const integration = (await loadCheckpoint(h.root, "0001-add-math-module"))?.integration
  expect(integration?.sessionRecoveries ?? 0).toBe(0)
  expect(integration?.lastDetail ?? "").not.toContain("a role session disappeared")
})

test("a vanished reviewer session restarts review without spending a review or developer retry", async () => {
  let reviews = 0
  const h = await harness("lost-reviewer-session", "true", {
    develop: DEVELOP,
    review: () => {
      reviews += 1
      if (reviews === 1) {
        throw new Error("Session.NotFoundError: reviewer deleted")
      }
      return verdictReply("ACCEPT")
    },
    integration: ACCEPT,
  })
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
    integration: ACCEPT,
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
    integration: ACCEPT,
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
    integration: ACCEPT,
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
    integration: ACCEPT,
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
    integration: ACCEPT,
  })
  expect(await h.run()).toContain("provider.quota (HTTP 402): insufficient credits")
  const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
  expect(task?.transientRetries).toBe(MAX_ROLE_SESSION_RECOVERIES)
  expect(task?.developerFailureCount ?? 0).toBe(0)
})
