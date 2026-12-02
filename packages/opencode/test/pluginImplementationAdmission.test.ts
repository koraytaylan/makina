import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { join } from "node:path"
import { stopRequestPath } from "@makina/core/checkpoint.ts"
import { acquireLock } from "@makina/core/checkpointLock.ts"
import { stopRequestReason } from "@makina/core/checkpointStop.ts"
import {
  IMPLEMENT_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
  SUMMARY_COMMAND_NAME,
} from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { startedRunText } from "@makina/core/pluginImplementTool.ts"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  EXPECTED_ROLE_CHILDREN,
  executeFactory,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

test("the admission notice names the host's own progress view and stop command", () => {
  const started = "Makina implementation started in the background for docs/plans/0001-result; "
  const finished =
    " The verified final report will arrive in this conversation when the run settles."
  expect(startedRunText("docs/plans/0001-result", "code-mode")).toBe(
    `${started}progress stays visible in the Makina dashboard, where the run can be stopped immediately.${finished}`,
  )
  expect(startedRunText("docs/plans/0001-result", "direct")).toBe(
    `${started}progress stays visible in the Makina dashboard pane of an interactive session and in the /${SUMMARY_COMMAND_NAME} text summary, where /${STOP_PLAN_COMMAND_TEXT.name} docs/plans/0001-result stops the run immediately.${finished}`,
  )
})

test("implementation command is recorded before returning and never waits for factory work", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { command: implement } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME} 1` },
    delivery: "queue",
  } as never)
  expect(api.parentPrompts[0]).toStartWith(`/${IMPLEMENT_COMMAND_NAME} 1\n`)
  expect(api.parentPrompts[0]).toContain('call makina_implement exactly once with {"plan":"1"}')
  expect(api.parentPrompts[0]).toContain("do not acknowledge them individually")
  expect(api.parentInputs[0]?.delivery).toBe("queue")
  expect((await api.context({ [SESSION_ID_FIELD]: "parent" }))[0]).toMatchObject({ type: "user" })
  expect(api.children).toEqual([])
  expect(await Bun.file(join(root, ".makina/factory/0001-result/state.json")).exists()).toBe(false)
})

test(`${STOP_PLAN_COMMAND_TEXT.name} writes the kill-switch marker for the requested run`, async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { stop } = await command(api)
  const release = await acquireLock(root, RESULT_SLUG)
  try {
    await stop.execute({
      [SESSION_ID_FIELD]: "parent",
      prompt: { text: `/${STOP_PLAN_COMMAND_TEXT.name} 1` },
      delivery: "steer",
    } as never)
    expect(await stopRequestReason(root, RESULT_SLUG)).toBe(
      `stop requested from /${STOP_PLAN_COMMAND_TEXT.name}`,
    )
    expect(await api.waitForNoticeContaining("Stop requested for 0001-result")).toMatchObject({
      resume: false,
    })
    expect(api.parentPrompts).toEqual([])
  } finally {
    await release()
  }
})

test(`a bare ${STOP_PLAN_COMMAND_TEXT.name} shows its usage without a host lookup or stop marker`, async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { stop } = await command(api)
  // Any session-directory lookup would fail and turn the notice into a stop failure.
  api.failParentLookup = true
  const release = await acquireLock(root, RESULT_SLUG)
  try {
    await stop.execute({
      [SESSION_ID_FIELD]: "parent",
      prompt: { text: `/${STOP_PLAN_COMMAND_TEXT.name}` },
      delivery: "steer",
    } as never)
    expect(
      await api.waitForNoticeContaining(
        `Usage: /${STOP_PLAN_COMMAND_TEXT.name} <plan> — e.g. /${STOP_PLAN_COMMAND_TEXT.name} 1`,
      ),
    ).toMatchObject({ resume: false })
    expect(api.notices.some((notice) => JSON.stringify(notice).includes("stop failed"))).toBe(false)
    expect(api.parentPrompts).toEqual([])
    expect(await Bun.file(stopRequestPath(root, RESULT_SLUG)).exists()).toBe(false)
  } finally {
    await release()
  }
})

test(`${STOP_PLAN_COMMAND_TEXT.name} refuses when no run is active`, async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { stop } = await command(api)
  await stop.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${STOP_PLAN_COMMAND_TEXT.name} 1` },
    delivery: "steer",
  } as never)
  expect(
    await api.waitForNoticeContaining("Makina stop failed: no active Makina run"),
  ).toMatchObject({ resume: false })
  expect(api.parentPrompts).toEqual([])
  expect(await Bun.file(stopRequestPath(root, RESULT_SLUG)).exists()).toBe(false)
})

test("host-managed implementation tool keeps role packets out of the parent and returns a verified report", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { command: implement, tool } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: "1" },
    delivery: "queue",
  } as never)
  const report = await executeFactory(tool)
  expect(api.children).toHaveLength(EXPECTED_ROLE_CHILDREN)
  expect(api.interrupted).toHaveLength(EXPECTED_ROLE_CHILDREN)
  const commands = api.parentPrompts.filter((text) => !text.startsWith("[makina final report"))
  expect(commands).toHaveLength(1)
  expect(commands[0]).toStartWith(`/${IMPLEMENT_COMMAND_NAME} 1\n`)
  expect(report).toContain("completed: plan 0001-result")
  expect(tool.options?.permission).toBe("makina_implement")
  expect(
    api.children
      .filter((child) => !String(child.title).startsWith("Architect:"))
      .every((child) =>
        (child.permissions as Array<{ action: string; effect: string }>).some(
          (rule) => rule.action === "makina_implement" && rule.effect === "deny",
        ),
      ),
  ).toBe(true)
  expect(api.notices.some((notice) => String(notice.text).includes("started on test/chosen"))).toBe(
    true,
  )
  expect(
    api.notices.some((notice) =>
      String(notice.description).includes("result started on test/chosen"),
    ),
  ).toBe(true)
  expect(api.notices.some((notice) => notice.description === "Task result: develop.")).toBe(true)
  expect(api.notices.some((notice) => notice.description === "Task result: review.")).toBe(true)
  expect(
    api.notices.some((notice) => String(notice.description).startsWith("Task result done:")),
  ).toBe(true)
  expect(
    api.notices.every((notice) => notice.resume === false && notice.delivery === "steer"),
  ).toBe(true)
  expect(api.notices.every((notice) => notice.sessionID !== "child-1")).toBe(true)
  expect((await gitOk(root, ["status", "--porcelain"])).trim()).toBe("")
})

test("visible progress during a running factory produces only its final main-chat reply, not deferred acknowledgements", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { command: implement, tool } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: "1" },
    delivery: "steer",
  } as never)
  const report = await executeFactory(tool)
  api.completeMainTurn(report)
  expect(report).toContain("completed: plan 0001-result")
  expect(api.parentReplies).toEqual([report])
  expect(api.parentPrompts.filter((text) => !text.startsWith("[makina final report"))).toHaveLength(
    1,
  )
  expect(
    api.notices.some((notice) => String(notice.description).includes("Final plan gates")),
  ).toBe(true)
  expect(
    api.notices.some((notice) => String(notice.description).startsWith("Task result done:")),
  ).toBe(true)
  expect(
    api.notices.every((notice) => notice.delivery === "steer" && notice.resume === false),
  ).toBe(true)
})

test("a failed final report delivery does not change the verified outcome", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { command: implement, tool } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: "1" },
    delivery: "steer",
  } as never)
  api.failAdmission = true
  const report = await executeFactory(tool)
  expect(api.parentPrompts.filter((text) => !text.startsWith("[makina final report"))).toHaveLength(
    1,
  )
  expect(report).toContain("completed: plan 0001-result")
  expect(report).not.toContain("Makina factory failed")
  expect(await Bun.file(join(root, "docs/plans/0001-result/STATUS.md")).text()).toContain(
    "status: completed",
  )
})

test("disabled inherited models refuse without spawning or mutating the repository", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  const { command: implement, tool } = await command(api, false)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: "1" },
    delivery: "queue",
  } as never)
  const report = await executeFactory(tool)
  expect(api.children).toEqual([])
  expect(report).toStartWith(
    "Makina factory refused to start: developer/reviewer/architect model test/chosen is unavailable",
  )
  expect(report).not.toContain("refused: refused")
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
})
