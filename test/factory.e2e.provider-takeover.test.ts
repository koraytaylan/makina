import { expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { INVOKING_SESSION_ID_KEY, SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { runFactory } from "../src/factory.ts"
import { gitOk } from "../src/git.ts"
import { noop } from "../src/noop.ts"
import { loadPlan } from "../src/plan.ts"
import { failedReport } from "./developerReport.ts"
import { FakeApi } from "./factoryE2eFakeApi.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  PLAN_RECORD_PATH,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"
import { approvedCheckFixture, shellFreeWork } from "./factoryE2eTaskHelpers.ts"
import { neutralView } from "./neutralSession.ts"

registerFactoryE2eHooks()

const STEP_LIMIT = 7
const STEP_LIMIT_FAILURE = "role turn spent its 2 model steps without reporting"

test.each([
  [
    "a provider rejection",
    {
      type: "provider.invalid-request",
      status: 400,
      message: "provider rejected the request",
    },
  ],
  ["a developer past its step limit", { type: "unknown", message: STEP_LIMIT_FAILURE }],
])("%s transfers directly to the architect without wasting developer retries", async (_, error) => {
  const h = await harness("provider-developer-failure", "true", {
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
        .some(
          (prompt) =>
            prompt.startsWith("You are the factory developer") && prompt.includes("# Task 0101"),
        )
    ) {
      return [
        ...messages,
        {
          type: "idle",
          id: "terminal-provider-error",
          outcome: "failed",
          error,
        },
      ]
    }
    return messages
  })
  try {
    expect(await h.run()).toStartWith("completed:")
    // The escalated failure history names the missing report rather than leaving it empty.
    const takeover = h.api.prompts.find((prompt) =>
      prompt.startsWith("You are the task architect taking over implementation"),
    )
    expect(takeover).toContain(
      "Worker report and diagnosis:\nNo implementation reply was available.\nHost evidence:",
    )
    expect(takeover).toContain(error.message)
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Developer: 0101")),
    ).toHaveLength(1)
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
    ).toHaveLength(1)
    expect(
      h.api.created.filter((entry) => String(entry.title).startsWith("Reviewer: 0101")),
    ).toHaveLength(1)
  } finally {
    stub.mockRestore()
  }
})

const CONTENT_FILTER_ERROR = {
  type: "provider.content-filter",
  message: "Provider blocked the response",
}

/** Fail the first developer session of task 0101 with `error`, as the host reports a terminal provider outcome. */
function failFirstDeveloper(h: Awaited<ReturnType<typeof harness>>, error: unknown, times: number) {
  const context = h.api.context.bind(h.api)
  const failing = new Set<string>()
  return spyOn(h.api, "context").mockImplementation(async (input) => {
    const messages = await context(input)
    const prompted = h.api
      .promptsOf(input.sessionID)
      .some(
        (prompt) =>
          prompt.startsWith("You are the factory developer") && prompt.includes("# Task 0101"),
      )
    if (prompted && (failing.has(input.sessionID) || failing.size < times)) {
      failing.add(input.sessionID)
      return [
        ...messages,
        { type: "idle", id: `terminal-${input.sessionID}`, outcome: "failed", error },
      ]
    }
    return messages
  })
}

test(
  "a developer blocked by the provider's content filter gets a fresh developer, not the architect",
  async () => {
    const h = await harness("content-filter-developer", "true", {
      develop: DEVELOP,
      takeover: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const stub = failFirstDeveloper(h, CONTENT_FILTER_ERROR, 1)
    try {
      expect(await h.run()).toStartWith("completed:")
      const developers = h.api.created.filter((entry) =>
        String(entry.title).startsWith("Developer: 0101"),
      )
      expect(developers).toHaveLength(2)
      expect(
        h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
      ).toHaveLength(0)
      const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks[
        "add-math-functions"
      ]
      expect(task?.developerFailureCount).toBe(1)
      expect(task?.architectTakenOver).toBeFalsy()
      expect(task?.developerFailures?.[0]?.evidence).toContain("provider.content-filter")
    } finally {
      stub.mockRestore()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a content filter that keeps blocking the developer ends in the architect takeover once the retry budget is spent",
  async () => {
    const h = await harness("content-filter-budget", "true", {
      develop: DEVELOP,
      takeover: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    h.config.developerRetries = 1
    const stub = failFirstDeveloper(h, CONTENT_FILTER_ERROR, Number.MAX_SAFE_INTEGER)
    try {
      expect(await h.run()).toStartWith("completed:")
      expect(
        h.api.created.filter((entry) => String(entry.title).startsWith("Developer: 0101")),
      ).toHaveLength(2)
      expect(
        h.api.created.filter((entry) => String(entry.title).startsWith("Architect: 0101")),
      ).toHaveLength(1)
      const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks[
        "add-math-functions"
      ]
      expect(task?.architectTakenOver).toBe(true)
      expect(task?.developerFailureCount).toBe(2)
    } finally {
      stub.mockRestore()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "only a developer's session carries the step limit",
  async () => {
    const h = await harness("developer-step-limit", "true", {
      develop: () => failedReport("Needs an architect", ["Read the packet"], ["outside touches"]),
      takeover: ({ prompt }) => shellFreeWork(prompt),
      review: ACCEPT,
      integration: ACCEPT,
    })
    h.config.developerSteps = STEP_LIMIT
    expect(await h.run()).toStartWith("completed:")
    const limitOf = (title: string) => {
      const index = h.api.created.findIndex((entry) => String(entry.title).startsWith(title))
      const id = `child-${index + 1}`
      return h.api.environments.find((entry) => entry[SESSION_ID_FIELD] === id)?.stepLimit
    }
    expect(limitOf("Developer: 0101")).toBe(STEP_LIMIT)
    expect(limitOf("Architect: 0101")).toBeUndefined()
    expect(limitOf("Reviewer: 0101")).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("failed baseline feasibility refuses before dispatch or repository mutation", async () => {
  const root = await approvedCheckFixture()
  const plan = await loadPlan(join(root, PLAN_RECORD_PATH))
  plan.relPath = PLAN_RECORD_PATH
  plan.preflightChecks = [{ name: "budget", command: "test 24 -ge 31" }]
  plan.architecture += `\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n${plan.tasks.map((task) => `| ${task.id} | Sidebar minimum from source | Compare outer frame to required columns | budget |`).join("\n")}\n`
  const api = new FakeApi({})
  const head = await gitOk(root, ["rev-parse", "HEAD"])
  const result = await runFactory({
    api: neutralView(api),
    root,
    plan,
    config: parseFactoryConfig('base_branch="main"'),
    [INVOKING_SESSION_ID_KEY]: "fake-parent",
    toolCalling: "code-mode",
    log: noop,
  })
  expect(result).toContain("refused: Plan feasibility failed")
  expect(api.created).toEqual([])
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
  expect(await loadCheckpoint(root, plan.slug)).toBeUndefined()
})

test(
  "architect takeover reports with diagnostic catalogs reach host proofs and land without another retry",
  async () => {
    const h = await harness("architect-context-report", "bun run checks/verify-mathmod.ts", {
      develop: () =>
        failedReport(
          "Implementation needs architect ownership",
          ["Inspected API"],
          ["Missing implementation"],
        ),
      takeover: async ({ prompt }) => {
        const report = await shellFreeWork(prompt)
        return `Configured diagnostic catalog: [{"name":"true","command":"true"}]; not verification evidence.\n\`\`\`json\n${report}\n\`\`\``
      },
      review: ({ prompt }) => {
        expect(prompt).toContain("mathmod verified")
        expect(prompt).toContain("-> exit 0")
        return verdictReply("ACCEPT")
      },
      integration: ACCEPT,
    })
    h.config.developerRetries = 0
    expect(await h.run()).toStartWith("completed:")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    expect(checkpoint?.phase).toBe("landed")
    const task = checkpoint?.tasks["add-math-functions"]
    expect(task?.architectTakenOver).toBe(true)
    expect(task?.developerFailureCount).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)
