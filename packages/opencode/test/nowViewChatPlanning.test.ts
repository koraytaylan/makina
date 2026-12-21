/**
 * A planning the chat leads, on the Now view: it says when it waits for its chat, claims no work
 * then, and a stop ends it for good.
 */
import { expect, test } from "bun:test"
import { directWorkflows } from "@makina/core/directWorkflows.ts"
import { requestNamedStop } from "@makina/core/operationStop.ts"
import type { PluginWorkflows } from "@makina/core/pluginContract.ts"
import { neutralView } from "./neutralSession.ts"
import { BATCH_REPAIR, blockWhen, stopRef } from "./nowViewPlanningFixture.ts"
import { cardsOf, viewWhen } from "./nowViewRepairFixture.ts"
import { signal } from "./planningApiState.ts"
import {
  core,
  plannerFor,
  registerDirectPlanningHooks,
  TEST_TIMEOUT_MS,
} from "./planningDirectFixture.ts"

registerDirectPlanningHooks()

test(
  "a chat-led planning between steps waits for its chat, and its stop ends it for good",
  async () => {
    const { root, planner } = await plannerFor()
    const sessionId = crypto.randomUUID()
    await planner.execute(sessionId, { action: "discover", objective: "Build math" }, signal())
    const { view, block } = await blockWhen(root, "Planning · waiting for this chat")
    expect(view.state).toBe("idle")
    expect(block.waits).toBe("this chat's next step continues it")
    expect(block.sentence).toContain("If the chat asked a question, answer it there.")
    await requestNamedStop(root, stopRef(block), "chat")
    expect((await viewWhen(root, (read) => read.blocks.length === 0)).blocks).toEqual([])
    await expect(
      planner.execute(sessionId, { action: "author", slug: "math-tools", plans: [core] }, signal()),
    ).rejects.toThrow("stopped by a person")
    await expect(
      planner.execute(sessionId, { action: "discover", objective: "Build math" }, signal()),
    ).rejects.toThrow("stopped by a person")
  },
  TEST_TIMEOUT_MS,
)

test(
  "a chat-led authoring refused before a branch says why while it waits for the chat",
  async () => {
    const { root, planner } = await plannerFor()
    const sessionId = crypto.randomUUID()
    await planner.execute(sessionId, { action: "discover", objective: "Build math" }, signal())
    await expect(
      planner.execute(sessionId, { action: "author", slug: "math-tools", plans: [] }, signal()),
    ).rejects.toThrow()
    const { block } = await blockWhen(root, "Planning · waiting for this chat")
    expect(block.sentence).toStartWith("The last authoring call failed:")
  },
  TEST_TIMEOUT_MS,
)

test(
  "a chat-led authoring that fails after its branch needs the person and offers the repair",
  async () => {
    const { root, api, planner } = await plannerFor()
    const sessionId = crypto.randomUUID()
    await planner.execute(sessionId, { action: "discover", objective: "Build math" }, signal())
    api.controls.add("failedPreflight")
    await expect(
      planner.execute(sessionId, { action: "author", slug: "math-tools", plans: [core] }, signal()),
    ).rejects.toThrow("Plan feasibility failed")
    const { block } = await blockWhen(root, "Planning failed")
    expect(cardsOf(block)[0]?.actions).toMatchObject([{ kind: "repair", target: BATCH_REPAIR }])
  },
  TEST_TIMEOUT_MS,
)

test(
  "a restating chat has its planning on screen before any discovery, and a stop refuses the hand-back",
  async () => {
    const { root, api, planner } = await plannerFor()
    const direct = directWorkflows(
      {
        api: neutralView(api),
        planning: planner,
        toolCalling: "direct",
        lifetime: { signal: signal(), hold: <T>(work: Promise<T>) => work },
      } as unknown as PluginWorkflows,
      () => Promise.resolve(undefined),
    )
    const sessionId = crypto.randomUUID()
    await direct.requestRestatement({ sessionId, objective: "Build math" })
    const { view, block } = await blockWhen(root, "Planning · waiting for this chat")
    expect(view.state).toBe("idle")
    expect(block.sentence).toContain("This chat restates the goal first.")
    await requestNamedStop(root, stopRef(block), "chat")
    await viewWhen(root, (read) => read.blocks.length === 0)
    const started = await direct.startRestatedPlanning({ sessionId, objective: "Build math" })
    expect(started).toMatchObject({ failed: true })
    expect(started.content).toContain("stopped by a person")
  },
  TEST_TIMEOUT_MS,
)
