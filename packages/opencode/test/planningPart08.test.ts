import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath } from "node:fs/promises"
import { join } from "node:path"
import { liveApprovals } from "@makina/core/approvalControl.ts"
import { APPROVE_COMMAND_NAME, PLAN_COMMAND_NAME } from "@makina/core/commandText.ts"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { PROVIDER_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { statusClean } from "@makina/core/gitStatus.ts"
import type { Planning } from "@makina/core/planning.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import type { PlanBrief } from "@makina/core/planningTypes.ts"
import { assignEnv, captureEnv } from "@makina/core/test/env.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { mathRepository } from "@makina/core/test/planFixture.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import type { Info, ToolContext } from "@opencode/plugin/promise/tool"
import { setupMakina } from "../src/plugin.ts"
import { PlanningApi } from "./planningApi.ts"
import { signal } from "./planningApiState.ts"
import { pluginRegistry, withPluginHooks } from "./pluginHooks.ts"

const TEST_TIMEOUT_MS = 30_000
const WAIT_ATTEMPTS = 400
const WAIT_INTERVAL_MS = 50
const roots: string[] = []
const planners: Planning[] = []
const briefs: PlanBrief[] = [
  { slug: "math-core", objective: "Provide integer addition", dependsOn: [] },
  { slug: "math-ui", objective: "Display the addition result", dependsOn: ["math-core"] },
]

const restoreEnv = captureEnv(["XDG_STATE_HOME"])
let stateHome = ""

// Planning worktrees, records and approval locks live under a private state home, never the user's.
// Resolved so worktree path checks hold behind a symlinked fixture root.
beforeEach(async () => {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  stateHome = await realpath(await mkdtemp(join(fixtureScratchRoot(), "planning-state-")))
  assignEnv("XDG_STATE_HOME", stateHome)
})

afterEach(async () => {
  await Promise.all(planners.splice(0).map((planner) => planner.dispose()))
  // Walking the state home also removes its planning worktrees' build directories.
  await removeFixtures([...roots.splice(0), stateHome])
  restoreEnv()
})

async function fixture(concurrency = 1): Promise<string> {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const root = await mkdtemp(join(fixtureScratchRoot(), "planning-test-"))
  roots.push(root)
  await mathRepository(
    root,
    `base_branch = "main"\nconcurrency = ${concurrency}\n[models]\narchitect = "test/architect#high"\nreviewer = "test/reviewer#medium"\n[caps]\nplan_critic_iterations = 2\nintegration_review_iterations = 2\n`,
  )
  return root
}

async function executeRegisteredPlan(
  tools: Map<string, Info>,
  sessionId: string,
  input: unknown,
  requestSignal: AbortSignal,
): Promise<unknown> {
  const tool = tools.get("plan")
  if (!tool) {
    throw new Error("planning tool was not registered")
  }
  const output = await tool.execute(input, {
    [SESSION_ID_FIELD]: sessionId,
    signal: requestSignal,
  } as ToolContext)
  if (typeof output.content !== "string") {
    throw new Error("expected JSON tool content")
  }
  const result = JSON.parse(output.content) as { ok: boolean; result?: unknown; error?: string }
  if (!result.ok) {
    throw new Error(result.error)
  }
  return result.result
}

/** Poll until a background outcome is observable, failing the test instead of hanging. */
async function waitFor(condition: () => boolean, attempts = WAIT_ATTEMPTS): Promise<void> {
  if (!(await pollUntil(condition, { attempts, intervalMs: WAIT_INTERVAL_MS }))) {
    throw new Error("timed out waiting for a background outcome")
  }
}

async function pluginFixture(root: string, api = new PlanningApi(root)) {
  const { context, tools, commands } = pluginRegistry({
    session: api,
    model: {
      list: () =>
        Promise.resolve({
          data: [
            {
              enabled: true,
              [PROVIDER_ID_KEY]: "test",
              id: "architect",
              variants: [{ id: "high" }],
            },
            {
              enabled: true,
              [PROVIDER_ID_KEY]: "test",
              id: "reviewer",
              variants: [{ id: "medium" }],
            },
          ],
        }),
    },
  })
  const dispose = await setupMakina(withPluginHooks(context).context)
  api.planner = {
    execute: (sessionId, input, requestSignal) =>
      executeRegisteredPlan(tools, sessionId, input, requestSignal),
  }
  return { api, tools, commands, dispose }
}

test(
  "registered commands and nested tools complete the planning and approval lifecycle",
  async () => {
    const root = await fixture()
    const wired = await pluginFixture(root)
    try {
      const command = wired.commands.get(PLAN_COMMAND_NAME)
      const approve = wired.commands.get(APPROVE_COMMAND_NAME)
      if (!(command && approve)) {
        throw new Error("planning commands were not registered")
      }
      await command.execute({
        [SESSION_ID_FIELD]: "main",
        prompt: { text: "Build math" },
        delivery: "steer",
      } as never)
      expect(wired.api.prompts[0]).toContain("planning orchestrator IN THIS MAIN CONVERSATION")
      await executeRegisteredPlan(
        wired.tools,
        "main",
        { action: "discover", objective: "Build math" },
        signal(),
      )
      const result = (await executeRegisteredPlan(
        wired.tools,
        "main",
        { action: "author", slug: "math-tools", plans: [briefs[0]] },
        signal(),
      )) as { branch: string }
      expect(result.branch).toBe("plans/math-tools")
      await approve.execute({
        [SESSION_ID_FIELD]: "main",
        prompt: { text: "plans/math-tools" },
        delivery: "steer",
      } as never)
      // The command returns after admission; the verified report arrives when the approval settles.
      expect(
        wired.api.milestones.some((notice) =>
          String(notice.text).includes(
            "Makina plan approval started for plans/math-tools; /makina-stop cancels it before anything more lands, and the report will arrive in this conversation when it settles.",
          ),
        ),
      ).toBe(true)
      // The settled outcome is a non-resuming notice, not another model turn.
      const settled = () =>
        wired.api.milestones.find((notice) => String(notice.description).includes("squash-merged"))
      await waitFor(() => settled() !== undefined)
      expect(settled()).toMatchObject({ resume: false, delivery: "steer" })
      expect(settled()?.description).toContain("squash-merged 1 plan(s) into main")
      expect(wired.api.prompts.some((text) => text.includes("squash-merged"))).toBe(false)
      expect(await liveApprovals(root)).toEqual([])
      expect(await statusClean(root)).toBe(true)
      expect(
        await readFile(join(root, "docs", "plans", "0001-math-core", "PLAN.md"), "utf8"),
      ).toContain("objective:")
    } finally {
      await wired.dispose()
    }
  },
  TEST_TIMEOUT_MS,
)

test(
  "worktree plugin tools route main-chat and nested packet actions to the admitting owner",
  async () => {
    const root = await fixture()
    const origin = await pluginFixture(root)
    const worktree = await pluginFixture(root, origin.api)
    try {
      await executeRegisteredPlan(
        origin.tools,
        "main",
        { action: "discover", objective: "Build math" },
        signal(),
      )
      const result = (await executeRegisteredPlan(
        worktree.tools,
        "main",
        { action: "author", slug: "math-tools", plans: [briefs[0]] },
        signal(),
      )) as { reviewedCommit: string }
      const [record] = await listPlanningRecords(root)
      expect(record.readyOid).toBe(result.reviewedCommit)
      expect(await statusClean(record.directory)).toBe(true)
      for (const session of origin.api.sessions.values()) {
        expect(session.permissions).toContainEqual({
          action: "execute",
          resource: "*",
          effect: "allow",
        })
      }
      for (const session of [...origin.api.sessions.values()].filter((candidate) =>
        candidate.title.startsWith("Architect: 000"),
      )) {
        expect(session.permissions).toContainEqual({
          action: "makina_plan",
          resource: "*",
          effect: "allow",
        })
      }
      expect(
        await readFile(
          join(record.directory, "docs/plans/0001-math-core/tasks/0101-addition.md"),
          "utf8",
        ),
      ).toContain("[INV-1]")
      const packet = [...origin.api.sessions.values()].find((session) =>
        session.title.startsWith("Reviewer packet author:"),
      )
      if (!packet) {
        throw new Error("nested packet author was not admitted")
      }
      await expect(
        executeRegisteredPlan(worktree.tools, "unbound-session", { action: "packet" }, signal()),
      ).rejects.toThrow("not authorized")
      await expect(
        executeRegisteredPlan(worktree.tools, packet.id, { action: "checkpoint" }, signal()),
      ).rejects.toThrow("not authorized")
    } finally {
      await worktree.dispose()
      await origin.dispose()
    }
  },
  TEST_TIMEOUT_MS,
)
