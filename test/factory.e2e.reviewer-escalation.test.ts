import { expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { PROVIDER_ID_KEY } from "../src/externalKeys.ts"
import { MAX_TAKEOVER_CORRECTIONS } from "../src/taskRetry.ts"
import { planBlockerReport } from "./developerReport.ts"
import { MODELS_ALL, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP, devWork, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("a missing developer operation is resolved by architect takeover with gates and independent review", async () => {
  const h = await harness("copy-authority", "git diff --check", {
    develop: ({ prompt }) => {
      if (prompt.includes("# Task 0101-")) {
        return planBlockerReport(
          "Exact-copy operation requires shell authority",
          ["Read frozen artifacts"],
          ["No authorized copy tool"],
        )
      }
      return devWork(prompt)
    },
    takeover: ({ prompt }) => {
      expect(prompt).toContain("No authorized copy tool")
      return devWork(prompt)
    },
    review: ACCEPT,
    integration: ACCEPT,
  })
  expect(await h.run()).toStartWith("completed:")
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
  ).toHaveLength(1)
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Reviewer: 010")),
  ).toHaveLength(2)
})

test("exhausted reviewer delivery escalates to architect and still needs a fresh pinned independent reviewer", async () => {
  const h = await harness(
    "review-delivery",
    "git diff --check",
    {
      develop: DEVELOP,
      takeover: ({ prompt }) => {
        expect(prompt).toContain("Independent review session failed")
        return devWork(prompt)
      },
      review: ({ ordinal }) => {
        if (ordinal <= 2) {
          throw new Error("reviewer transport unavailable")
        }
        return verdictReply("ACCEPT")
      },
      integration: ACCEPT,
    },
    { configText: MODELS_ALL },
  )
  h.config.agentRetries = 1
  h.config.agentRetryBackoffMs = 1
  expect(await h.run()).toStartWith("completed:")
  const reviewers = h.api.created.filter((entry) =>
    String(entry.title).startsWith("Reviewer: 0101"),
  )
  expect(reviewers).toHaveLength(2)
  for (const reviewer of reviewers) {
    expect(reviewer.model).toEqual({ [PROVIDER_ID_KEY]: "test", id: "rev-model" })
  }
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
  ).toHaveLength(1)
})

test("an unusable review verdict is reviewed again with a fresh reviewer, not sent to an architect", async () => {
  const h = await harness("unusable-review", "git diff --check", {
    develop: DEVELOP,
    takeover: ({ prompt }) => {
      expect(prompt).toContain("no valid verdict")
      return devWork(prompt)
    },
    review: ({ ordinal }) => {
      if (ordinal <= 2) {
        return "I considered the implementation but have no verdict"
      }
      return verdictReply("ACCEPT")
    },
    integration: ACCEPT,
  })
  expect(await h.run()).toStartWith("completed:")
  // The range the reviewer did not judge was reviewed again by a fresh reviewer.
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Reviewer: 0101")),
  ).toHaveLength(2)
  // A delivery failure is not a defect, so no architect is asked to resolve it.
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
  ).toHaveLength(0)
})

test("an exhausted review delivery reaches one architect resolution and a fresh independent review", async () => {
  const h = await harness("exhausted-review-delivery", "git diff --check", {
    develop: DEVELOP,
    takeover: ({ prompt }) => {
      expect(prompt).toContain("no valid verdict")
      return devWork(prompt)
    },
    review: () => "I considered the implementation but have no verdict",
    integration: ACCEPT,
  })
  const result = await h.run()
  expect(result).toStartWith("failed:")
  // The delivery budget is spent on fresh reviews before an architect is asked to resolve it.
  const reviewers = h.api.created.filter((entry) =>
    String(entry.title).startsWith("Reviewer: 0101"),
  )
  expect(reviewers.length).toBeGreaterThan(2)
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
  ).toHaveLength(1 + MAX_TAKEOVER_CORRECTIONS)
  // The spent budget is durable, so a resume cannot spend it again.
  const saved = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(saved?.tasks["add-math-functions"]?.reviewRecoveries).toBeGreaterThan(0)
})

test("terminal provider review failures retain their real cause through architect escalation without transient retry churn", async () => {
  const h = await harness("provider-context-failure", "true", {
    develop: DEVELOP,
    takeover: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const context = h.api.context.bind(h.api)
  const stub = spyOn(h.api, "context").mockImplementation(async (input) => {
    const messages = await context(input)
    if (
      h.api
        .promptsOf(input.sessionID)
        .some((prompt) => prompt.startsWith("You are the factory reviewer"))
    ) {
      return [
        ...messages,
        {
          type: "idle",
          id: "terminal-provider-error",
          outcome: "failed",
          error: {
            type: "provider.invalid-request",
            status: 400,
            message: "The prompt is too long for the configured context",
          },
        },
      ]
    }
    return messages
  })
  try {
    const result = await h.run()
    expect(result).toContain("provider.invalid-request (HTTP 400)")
    expect(result).toContain("The prompt is too long")
    expect(result).not.toContain("no assistant reply")
    expect(result).not.toContain("transient retries")
    // Each failed review delivery spends one architect correction before the task fails.
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
    ).toHaveLength(1 + MAX_TAKEOVER_CORRECTIONS)
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Reviewer: 0101")),
    ).toHaveLength(2 + MAX_TAKEOVER_CORRECTIONS)
    expect(await Bun.file(join(h.root, "src/mathmod.ts")).exists()).toBe(false)
  } finally {
    stub.mockRestore()
  }
})
