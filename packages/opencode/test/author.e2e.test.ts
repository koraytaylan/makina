/**
 * Main-chat command admission and backward-compatible legacy draft publication;
 * branch-based worker and approval lifecycles are exercised in planning.test.ts.
 * No model calls, no OpenCode server.
 */
import { describe, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { startPlanAuthor } from "@makina/core/author.ts"
import { replacePlanName } from "@makina/core/authorPlanName.ts"
import { assertDraftsOutsideRepository, draftsDir, listDrafts } from "@makina/core/drafts.ts"
import { INVOKING_SESSION_ID_KEY } from "@makina/core/externalKeys.ts"
import { existingPlans } from "@makina/core/planNumbers.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { assignEnv } from "@makina/core/test/env.ts"
import { sh } from "@makina/core/test/execution.ts"
import {
  AUTHORING_TEST_TIMEOUT_MS,
  fakeAuthorApi,
  registerAuthorFixtures,
  stageDraft,
} from "./authorFixtures.ts"

const { buildRepo, stagingFor } = registerAuthorFixtures()

describe("plan name rewriting", () => {
  test("only whole plan-name tokens are replaced", () => {
    const text =
      "Plan 0002-auth depends on 0002-auth-core and x0002-auth; see docs/plans/0002-auth/PLAN.md."
    expect(replacePlanName(text, "0002-auth", "0005-auth")).toBe(
      "Plan 0005-auth depends on 0002-auth-core and x0002-auth; see docs/plans/0005-auth/PLAN.md.",
    )
  })

  test("replacement text is literal and absent names leave text unchanged", () => {
    expect(replacePlanName("0002-a", "0002-a", "0005-$&")).toBe("0005-$&")
    expect(replacePlanName("nothing here", "0002-a", "0005-a")).toBe("nothing here")
    // Regular-expression metacharacters in the old name match only themselves.
    expect(replacePlanName("0002-a.b and 0002-aXb", "0002-a.b", "0005-c")).toBe(
      "0005-c and 0002-aXb",
    )
  })
})

test("draft staging inside a repository is refused without writing", async () => {
  const root = await buildRepo("unsafe-staging")
  assignEnv("MAKINA_DRAFTS_DIR", join(root, "drafts"))
  // Empty untracked directories never appear in `git status --porcelain`.
  await mkdir(draftsDir(root), { recursive: true })
  await expect(assertDraftsOutsideRepository(root)).rejects.toThrow("outside every repository")
  expect((await sh(root, "git status --porcelain")).output.trim()).toBe("")
})

const AUTHORING_INSTRUCTIONS = [
  "planning orchestrator IN THIS MAIN CONVERSATION",
  "perform preflight YOURSELF",
  "without creating a branch",
  "add integer math functions with a unit suite",
  "highest-level approach",
  "agreed decomposition",
  "Ask the user ONLY",
  "ONE total concurrency budget",
  "squash-merges",
]

test(
  "the command records the planning protocol in the main chat without starting workers or branches",
  async () => {
    stagingFor()
    const root = await buildRepo("handoff")
    const { api, seen } = fakeAuthorApi(root)
    await startPlanAuthor({
      api,
      root,
      [INVOKING_SESSION_ID_KEY]: "main-1",
      toolCalling: "code-mode",
      objective: "add integer math functions with a unit suite",
    })
    expect(seen.sessionID).toBe("main-1")
    expect(seen.delivery).toBe("steer")
    for (const instruction of AUTHORING_INSTRUCTIONS) {
      expect(seen.prompt).toContain(instruction)
    }
    expect(seen.prompt).not.toContain("git commit")
    expect(await existingPlans(root)).toEqual(["0003-existing-thing"])
    const status = await sh(root, "git status --porcelain")
    expect(status.output.trim()).toBe("")
    const log = await sh(root, "git log --oneline")
    expect(log.output.trim().split("\n")).toHaveLength(1)
    expect(await listDrafts(root)).toEqual([])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test("authoring uses the built-in agent without stranding activity in the idle parent inbox", async () => {
  stagingFor()
  const root = await buildRepo("startup")
  const events: string[] = []
  const { api } = fakeAuthorApi(root, () => {
    events.push("admitted")
    return Promise.resolve()
  })
  const observed: SessionApi = {
    ...api,
    synthetic: (input) => {
      events.push(String(input.metadata?.stage))
      return Promise.resolve()
    },
  }
  await startPlanAuthor({
    api: observed,
    root,
    [INVOKING_SESSION_ID_KEY]: "main-1",
    toolCalling: "code-mode",
    objective: "plan",
  })
  expect(events).toEqual(["admitted"])
})

test("rejected main-chat admission creates no child or startup notice", async () => {
  stagingFor()
  const root = await buildRepo("rejected-admission")
  const { api } = fakeAuthorApi(root, () => Promise.reject(new Error("admission failed")))
  const events: string[] = []
  const observed: SessionApi = {
    ...api,
    interrupt: () => {
      events.push("interrupted")
      return Promise.resolve()
    },
    synthetic: (input) => {
      events.push(String(input.metadata?.stage))
      return Promise.resolve()
    },
  }
  await expect(
    startPlanAuthor({
      api: observed,
      root,
      [INVOKING_SESSION_ID_KEY]: "main-1",
      toolCalling: "code-mode",
      objective: "plan",
    }),
  ).rejects.toThrow("admission failed")
  expect(events).toEqual([])
  expect((await sh(root, "git status --porcelain")).output.trim()).toBe("")
})

test(
  "legacy pending drafts remain untouched by the new planning handoff",
  async () => {
    stagingFor()
    const root = await buildRepo("numbering")
    await stageDraft(root, "0004-add-math-functions")
    const { api } = fakeAuthorApi(root, (prompt) => {
      expect(prompt).toContain("Existing external drafts remain untouched")
      return Promise.resolve()
    })
    await startPlanAuthor({
      api,
      root,
      [INVOKING_SESSION_ID_KEY]: "main-1",
      toolCalling: "code-mode",
      objective: "a second plan",
    })
    expect(await listDrafts(root)).toEqual(["0004-add-math-functions"])
  },
  AUTHORING_TEST_TIMEOUT_MS,
)

test(
  "the command's delivery mode rides on the orchestrator prompt",
  async () => {
    stagingFor()
    const root = await buildRepo("delivery")
    const { api, seen } = fakeAuthorApi(root)
    await startPlanAuthor({
      api,
      root,
      [INVOKING_SESSION_ID_KEY]: "main-1",
      toolCalling: "code-mode",
      objective: "a queued plan",
      delivery: "queue",
    })
    expect(seen.delivery).toBe("queue")
  },
  AUTHORING_TEST_TIMEOUT_MS,
)
