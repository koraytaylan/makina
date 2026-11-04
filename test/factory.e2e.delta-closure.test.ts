import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint } from "../src/checkpoint.ts"
import { MAX_INTEGRATION_PACKET_BYTES } from "../src/integrationPacket.ts"
import {
  assertBoundedPacket,
  boundedReceipt,
  isBoundedReviewPrompt,
} from "./factoryE2eBoundedReview.ts"
import {
  EXHAUSTIVE_BATCHES,
  FACTORY_TEST_TIMEOUT_MS,
  INTEGRATION_SCOPE_ID,
  ROLE_SESSION_RECOVERY_BUDGET,
  RUN_LOG,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import {
  ACCEPT,
  checkoutOf,
  DEVELOP,
  finalVerdictReply,
  verdictReply,
} from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test(
  "integration review sessions that keep vanishing exhaust the checkpointed recovery budget",
  async () => {
    let reviews = 0
    const h = await harness("lost-integration-sessions", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => {
        reviews += 1
        throw new Error("Session.NotFoundError: review session deleted")
      },
    })
    const report = await h.run().catch((error: unknown) => String(error))
    const attempts = ROLE_SESSION_RECOVERY_BUDGET + 1
    expect(report).toContain(
      `role sessions disappeared ${attempts} consecutive times at round 1 after all tasks were accepted`,
    )
    expect(reviews).toBe(attempts)
    const lastAction = `round 1: a role session disappeared again; session recovery exhausted after ${attempts} attempts`
    // The failed run names the exhausted recovery once, never a restart that did not happen.
    expect(report).toContain(`; last action: ${lastAction}`)
    expect(report).not.toContain("restarting the round in fresh sessions")
    expect(await loadCheckpoint(h.root, "0001-add-math-module")).toMatchObject({
      phase: "failed",
      integration: { rounds: 0, sessionRecoveries: attempts, lastDetail: lastAction },
    })
    // Restarts log their in-budget counter; the exhausted attempt logs no over-budget count.
    const recoveryLogs = h.logs.filter((line) => line.includes("a role session disappeared"))
    expect(recoveryLogs).toHaveLength(attempts)
    for (let attempt = 1; attempt <= ROLE_SESSION_RECOVERY_BUDGET; attempt += 1) {
      expect(recoveryLogs[attempt - 1]).toContain(`(${attempt}/${ROLE_SESSION_RECOVERY_BUDGET}): `)
    }
    expect(recoveryLogs.at(-1)).toStartWith(`${RUN_LOG}integration ${lastAction}: `)
    expect(
      h.logs.some((line) => line.includes(`(${attempts}/${ROLE_SESSION_RECOVERY_BUDGET})`)),
    ).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a final delta-closure reviewer that edits the checkout forces a fix and a fresh gate and review cycle",
  async () => {
    let finals = 0
    const fixPrompts: string[] = []
    const h = await harness("mutating-final-review", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ({ ordinal }) => {
        if (ordinal === 1) {
          return verdictReply("REJECT", [{ title: "document the contract", severity: "major" }])
        }
        return verdictReply("ACCEPT")
      },
      integrationFix: async ({ prompt }) => {
        fixPrompts.push(prompt)
        if (fixPrompts.length === 1) {
          await writeFile(join(checkoutOf(prompt), "docs", "contract.md"), "documented\n")
        }
        return "Fix pass finished; the host owns proof and acceptance."
      },
      finalIntegration: async ({ prompt }) => {
        finals += 1
        if (finals === 1) {
          await writeFile(join(checkoutOf(prompt), "docs", "final-reviewer-edit.md"), "edit\n")
        }
        return finalVerdictReply(prompt)
      },
    })
    const report = await h.run()
    expect(report).toStartWith("completed:")
    // The mutated ACCEPT never closed the plan: a blocker fix ran, then fresh
    // gates, a delta review and a second final review accepted the new head.
    expect(fixPrompts).toHaveLength(2)
    expect(fixPrompts[1]).toContain(
      "Read-only final integration reviewer changed the checkout; rerun gates and independent review",
    )
    expect(finals).toBe(2)
    const planGates = h.logs.filter(
      (line) => line.includes("gate 'unit': started") && line.endsWith("/wt/plan"),
    )
    const roundsWithGates = 3
    expect(planGates).toHaveLength(roundsWithGates)
    // The host committed the reviewer's edit only as fix-pass output, which the
    // fresh gates and reviews then verified before it landed.
    expect(await readFile(join(h.root, "docs", "final-reviewer-edit.md"), "utf8")).toBe("edit\n")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an oversized final delta-closure packet is reviewed through the bounded partition with every receipt",
  async () => {
    // Minor-only delta findings let the round reach the final review while their
    // carried notes push its packet past the transport envelope.
    const noteBytes = 1000
    const minorFindings = Math.ceil(MAX_INTEGRATION_PACKET_BYTES / noteBytes) + 1
    const scopes: string[] = []
    let reviews = 0
    const h = await harness("bounded-final-review", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ({ prompt }) => {
        if (isBoundedReviewPrompt(prompt)) {
          assertBoundedPacket(prompt)
          scopes.push(INTEGRATION_SCOPE_ID.exec(prompt)?.[1] ?? "missing-scope")
          return boundedReceipt(prompt)
        }
        reviews += 1
        if (reviews === 1) {
          return verdictReply("REJECT", [{ title: "seed a delta round", severity: "major" }])
        }
        return verdictReply(
          "REJECT",
          Array.from({ length: minorFindings }, (_, index) => ({
            title: `minor observation ${index}`,
            severity: "minor",
            note: "N".repeat(noteBytes),
          })),
        )
      },
      integrationFix: async ({ prompt }) => {
        await writeFile(join(checkoutOf(prompt), "docs", "delta.md"), "delta round\n")
        return "Fix pass finished; the host owns proof and acceptance."
      },
      finalIntegration: () => {
        throw new Error("an oversized final packet must never reach one direct reviewer")
      },
    })
    expect(await h.run()).toStartWith("completed:")
    expect(reviews).toBe(2)
    const evidence = h.logs.filter((line) =>
      line.startsWith(`${RUN_LOG}Integration review evidence:`),
    )
    expect(evidence).toHaveLength(1)
    const batches = Number(EXHAUSTIVE_BATCHES.exec(evidence[0] ?? "")?.[1])
    expect(batches).toBeGreaterThan(1)
    // Every batch and the fresh cross-cutting review returned its own exact receipt.
    expect(scopes.length).toBeGreaterThan(batches)
    expect(new Set(scopes).size).toBe(scopes.length)
    expect(scopes).not.toContain("missing-scope")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a final batch reviewer that dirties only its isolated checkout retries the review without a fix pass",
  async () => {
    const noteBytes = 1000
    const minorFindings = Math.ceil(MAX_INTEGRATION_PACKET_BYTES / noteBytes) + 1
    let reviews = 0
    let dirtied = false
    const fixPrompts: string[] = []
    const h = await harness("dirty-isolated-final-batch", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: async ({ prompt }) => {
        if (isBoundedReviewPrompt(prompt)) {
          if (!dirtied) {
            dirtied = true
            await writeFile(join(checkoutOf(prompt), "batch-reviewer-edit.md"), "edit\n")
          }
          return boundedReceipt(prompt)
        }
        reviews += 1
        if (reviews === 1) {
          return verdictReply("REJECT", [{ title: "seed a delta round", severity: "major" }])
        }
        return verdictReply(
          "REJECT",
          Array.from({ length: minorFindings }, (_, index) => ({
            title: `minor observation ${index}`,
            severity: "minor",
            note: "N".repeat(noteBytes),
          })),
        )
      },
      integrationFix: async ({ prompt }) => {
        fixPrompts.push(prompt)
        await writeFile(join(checkoutOf(prompt), "docs", "delta.md"), "delta round\n")
        return "Fix pass finished; the host owns proof and acceptance."
      },
    })
    expect(await h.run()).toStartWith("completed:")
    expect(dirtied).toBe(true)
    // Only the seeded delta finding paid for a fix pass; the dirty batch checkout did not.
    expect(fixPrompts).toHaveLength(1)
    expect(fixPrompts.join("\n")).not.toContain("Read-only final integration reviewer")
    expect(
      h.logs.filter((line) =>
        line.endsWith("review produced no valid verdict; retrying without a code change"),
      ),
    ).toHaveLength(1)
    expect(await Bun.file(join(h.root, "batch-reviewer-edit.md")).exists()).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("unrecoverable landing evidence is refused before admitting a resumed run", async () => {
  const h = await harness("record-repair-error", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () => verdictReply("REJECT"),
    integrationFix: () => "No edits.",
  })
  h.config.integrationReviewIterations = 1
  expect(await h.run()).toStartWith("failed: integration review")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  if (!checkpoint) {
    throw new Error("missing fixture checkpoint")
  }
  checkpoint.tasks["add-math-functions"].landingOid = undefined
  await saveCheckpoint(h.root, checkpoint)
  expect(await h.run()).toContain("saved completion for add-math-functions has no landing OID")
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("failed")
  expect(
    await Bun.file(join(h.root, ".makina/factory/0001-add-math-module/run.lock")).exists(),
  ).toBe(false)
})
