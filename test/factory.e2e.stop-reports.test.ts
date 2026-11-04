import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, stopRequestPath } from "../src/checkpoint.ts"
import { requestStop } from "../src/checkpointStop.ts"
import { STOP_PLAN_COMMAND_TEXT } from "../src/commandText.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, devWork, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test(
  "a stop report names the cause and the last integration action",
  async () => {
    let fixes = 0
    const h = await harness("stop-reason", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => verdictReply("REJECT", [{ title: "keep finding", severity: "major" }]),
      integrationFix: async ({ prompt }) => {
        fixes += 1
        // A legacy timestamp-only marker still stops the run, but is not credited to the dashboard.
        await writeFile(stopRequestPath(h.root, "0001-add-math-module"), "now\n")
        await writeFile(join(checkoutOf(prompt), "docs", `stop-fix-${fixes}.md`), "fixed\n")
        return "Fix committed; the host must review again."
      },
    })
    h.config.integrationReviewIterations = 2
    const report = await h.run()
    expect(report).toContain("stopped safely after integration review")
    expect(report).toContain("reason: stop requested from an unidentified source")
    expect(report).toContain("last action: round 1: review rejected 1 blocking finding(s)")
    expect(report).toContain("the plan is not landed")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    expect(checkpoint?.phase).toBe("stopped")
    expect(checkpoint?.stopReason).toBe("stop requested from an unidentified source")
    expect(checkpoint?.integration?.lastDetail).toContain("review rejected 1 blocking finding(s)")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a task-boundary stop names the cause and the unlanded plan state",
  async () => {
    const h = await harness("stop-reason-task", "true", {
      develop: async ({ prompt }) => {
        // A chat stop is recorded as such, never credited to the dashboard.
        await requestStop(h.root, "0001-add-math-module", "chat")
        return devWork(prompt)
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    const report = await h.run()
    expect(report).toContain("stopped safely:")
    expect(report).toContain(`reason: stop requested from /${STOP_PLAN_COMMAND_TEXT.name}`)
    expect(report).not.toContain("dashboard")
    expect(report).toContain("in-flight role work was interrupted")
    expect(report).not.toContain("finished before stopping")
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.stopReason).toBe(
      `stop requested from /${STOP_PLAN_COMMAND_TEXT.name}`,
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a stop at an integration round boundary does not consume a round",
  async () => {
    let fixes = 0
    const h = await harness("stop-round-boundary", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ({ ordinal }) => {
        if (ordinal === 1) {
          return verdictReply("REJECT", [{ title: "real blocker", severity: "blocker" }])
        }
        return verdictReply("ACCEPT")
      },
      integrationFix: async ({ prompt }) => {
        fixes += 1
        await writeFile(join(checkoutOf(prompt), "docs", "boundary-fix.md"), "fixed\n")
        // The fix pass completes; the next round observes the stop before any gate runs.
        await requestStop(h.root, "0001-add-math-module", "dashboard")
        return "Fixed."
      },
    })
    const stopped = await h.run()
    expect(stopped).toStartWith("stopped safely after integration review (1 round(s) attempted;")
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.integration?.rounds).toBe(1)
    const resumed = await h.run()
    expect(resumed).toStartWith("completed:")
    expect(resumed).toContain("integration review closed after 2 round(s)")
    expect(fixes).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a fixer session lost at a kill-switch stop is not replaced after the stop",
  async () => {
    const h = await harness("stop-lost-fixer", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => verdictReply("REJECT", [{ title: "real blocker", severity: "blocker" }]),
      integrationFix: async () => {
        await requestStop(h.root, "0001-add-math-module", "dashboard")
        throw new Error("Session.NotFoundError: integration fixer deleted")
      },
    })
    expect(await h.run()).toStartWith("stopped safely")
    expect(
      h.api.created.filter((entry) =>
        String(entry.title).startsWith("Architect: integration fixes"),
      ),
    ).toHaveLength(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
