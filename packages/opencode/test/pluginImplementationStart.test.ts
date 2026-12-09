/** `/makina-implement <plan>` starts the run itself: what the person is told and each fail-closed start. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { join } from "node:path"
import { backgroundRunKey, backgroundRunOutcome } from "@makina/core/backgroundRun.ts"
import { IMPLEMENT_COMMAND_NAME, STOP_PLAN_COMMAND_TEXT } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import type { ImplementDependencies } from "@makina/core/pluginContract.ts"
import { implementingLine, startPlanRun } from "@makina/core/pluginImplementStart.ts"
import { UNLOADING_REFUSAL } from "@makina/core/pluginImplementTool.ts"
import { PluginLifetime } from "@makina/core/pluginLifetime.ts"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import { eventually } from "./pluginImplementationScenarios.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

const STATE_PATH = ".makina/factory/0001-result/state.json"

/** The displayed text of every notice the parent conversation was shown, in order. */
function told(api: CommandSessions): string[] {
  return api.notices
    .filter((notice) => notice.sessionID === "parent")
    .map((notice) => String(notice.description))
}

/**
 * Dependencies of a start that reaches nothing but its conversation, its log and its lifetime: every
 * start below ends before a run is admitted, so no other capability is read.
 */
function bareDependencies(
  api: CommandSessions,
  lifetime: PluginLifetime,
  log: (message: string) => void,
): ImplementDependencies {
  return { api, log, lifetime } as unknown as ImplementDependencies
}

function typedImplement(api: CommandSessions, text: string) {
  return command(api).then(({ command: implement, dispose }) => ({
    dispose,
    run: () =>
      implement.execute({
        [SESSION_ID_FIELD]: "parent",
        prompt: { text: `/${IMPLEMENT_COMMAND_NAME} ${text}` },
        delivery: "steer",
      } as never),
  }))
}

test("a start that settles without a run is told after the line that announced it, and changes nothing", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  const { run } = await command(api, false).then(({ command: implement }) => ({
    run: () =>
      implement.execute({
        [SESSION_ID_FIELD]: "parent",
        prompt: { text: `/${IMPLEMENT_COMMAND_NAME} 1` },
        delivery: "steer",
      } as never),
  }))
  await run()
  await api.waitForNoticeContaining("Makina factory refused to start:")
  const shown = told(api)
  // The host's own preflight milestones come between the announcement and the refusal.
  expect(shown[0]).toBe(`Implementing ${RESULT_SLUG}; /${STOP_PLAN_COMMAND_TEXT.name} 1 stops it.`)
  expect(shown.at(-1)).toBe(
    "Makina factory refused to start: developer/reviewer/architect model test/chosen is unavailable; select an available main-chat model or developer/reviewer/architect override",
  )
  expect(api.parentPrompts).toEqual([])
  expect(api.children).toEqual([])
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
  expect(await Bun.file(join(root, STATE_PATH)).exists()).toBe(false)
})

test("the command needs no prompt admission: with it unavailable the run still starts", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  api.failAdmission = true
  const { run } = await typedImplement(api, "1")
  await run()
  expect(told(api)).toEqual([implementingLine(RESULT_SLUG)])
  expect(
    await eventually(() => backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG)) !== undefined),
  ).toBe(true)
  expect(await backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toContain(
    "completed: plan 0001-result",
  )
})

test("a command sent to an unloaded plugin is refused and starts nothing", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { run, dispose } = await typedImplement(api, "1")
  await dispose()
  await run()
  expect(told(api)).toHaveLength(1)
  expect(told(api)[0]).toStartWith("Makina implementation refused:")
  expect(api.parentPrompts).toEqual([])
  expect(api.children).toEqual([])
  expect(await Bun.file(join(root, STATE_PATH)).exists()).toBe(false)
})

test("a start whose plugin is unloading says so and starts nothing", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const lifetime = new PluginLifetime()
  lifetime.end()
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  await startPlanRun(
    bareDependencies(api, lifetime, () => undefined),
    {
      sessionId: "parent",
      root,
      plan: "1",
    },
  )
  expect(told(api)).toEqual([UNLOADING_REFUSAL])
  expect(api.children).toEqual([])
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
  expect(await Bun.file(join(root, STATE_PATH)).exists()).toBe(false)
})

test("a start that throws is logged and told as a refusal, never rejected", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const lifetime = new PluginLifetime()
  const logged: string[] = []
  let reads = 0
  // The start reads its lifetime once; the tool it runs reads it again and finds it gone.
  const dependencies = {
    api,
    log: (message: string) => logged.push(message),
    get lifetime(): PluginLifetime {
      reads += 1
      if (reads > 1) {
        throw new Error("refused: the lifetime is unavailable")
      }
      return lifetime
    },
  } as unknown as ImplementDependencies
  await startPlanRun(dependencies, { sessionId: "parent", root, plan: "1" })
  await lifetime.settled()
  await api.waitForNoticeContaining("Makina implementation refused:")
  expect(told(api)).toEqual([
    implementingLine(RESULT_SLUG),
    "Makina implementation refused: the lifetime is unavailable",
  ])
  expect(logged).toEqual([
    `implementation start of ${RESULT_SLUG} failed: refused: the lifetime is unavailable`,
  ])
  expect(api.children).toEqual([])
  expect(await Bun.file(join(root, STATE_PATH)).exists()).toBe(false)
})
