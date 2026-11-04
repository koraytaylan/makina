import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { BRIDGE_COMMAND_TOOL, MAX_COMMAND_ARGS_LENGTH } from "../src/claude/bridgeProtocol.ts"
import { parseHostCommandResult, parseToolPayload } from "../src/claude/bridgeReplies.ts"
import { commandLabel } from "../src/claude/commandCatalog.ts"
import { runHostCommand } from "../src/claude/commands.ts"
import { NO_PLANS_TEXT } from "../src/claude/dashboardSummary.ts"
import { BRIDGE_DENY_MESSAGE, pluginMcpToolName } from "../src/claude/modSupport.ts"
import { routeCall } from "../src/claude/toolRouter.ts"
import {
  APPROVE_COMMAND_NAME,
  CONFIG_COMMAND_NAME,
  PRODUCT_NAME,
  SUMMARY_COMMAND_NAME,
} from "../src/commandText.ts"
import { loadFactoryConfig } from "../src/config.ts"
import {
  bridgeCommand,
  captureMod,
  configFile,
  engineBridge,
  engineFor,
  modContext,
  passThrough,
  reasonOf,
  repository,
  type ToolCallHandler,
  textOf,
} from "./claudeBridgeHarness.ts"
import { BRIDGE_TEST_TOKEN, signal } from "./claudeMcpHarness.ts"
import { scratchDirectories } from "./execution.ts"
import { pinHermeticGitIdentity } from "./init.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-phase4-host-command-")

test("host_command runs a command through the bridge and returns its text", async () => {
  const root = await repository(scratch)
  const bridge = engineBridge(root)
  expect(textOf(await bridgeCommand(bridge, SUMMARY_COMMAND_NAME, ""))).toBe(NO_PLANS_TEXT)
  expect(textOf(await bridgeCommand(bridge, CONFIG_COMMAND_NAME, "concurrency 2"))).toBe(
    "concurrency set to 2.",
  )
  expect((await loadFactoryConfig(root)).concurrency).toBe(2)
})

test("host_command with a wrong bridge token is unauthorized and runs nothing", async () => {
  const root = await repository(scratch)
  const refused = await bridgeCommand(
    engineBridge(root),
    CONFIG_COMMAND_NAME,
    "concurrency 5",
    "not-the-token",
  )
  expect(reasonOf(refused)).toBe("unauthorized")
  expect(await configFile(root)).toBeUndefined()
})

test("host_command arguments whose text is not a string are invalid-arguments", async () => {
  const root = await repository(scratch)
  const malformed = await routeCall(
    engineBridge(root),
    { tools: () => [], sessionId: undefined, signal: signal() },
    {
      name: BRIDGE_COMMAND_TOOL,
      args: { name: SUMMARY_COMMAND_NAME, args: 5, token: BRIDGE_TEST_TOKEN },
      cancel: signal(),
    },
  )
  expect(malformed.isError).toBe(true)
  expect(parseHostCommandResult(parseToolPayload(malformed))).toMatchObject({
    ok: false,
    reason: "invalid-arguments",
  })
})

test("an over-long host_command argument text is refused naming the command and the limit", async () => {
  const root = await repository(scratch)
  const overLong = "x".repeat(MAX_COMMAND_ARGS_LENGTH + 1)
  expect(await bridgeCommand(engineBridge(root), CONFIG_COMMAND_NAME, overLong)).toEqual({
    ok: false,
    reason: "invalid-arguments",
    message: `refused: ${commandLabel(CONFIG_COMMAND_NAME)} arguments are longer than ${MAX_COMMAND_ARGS_LENGTH} characters; nothing ran`,
  })
})

test("an over-long host_command with a malformed name refuses without echoing the name", async () => {
  const root = await repository(scratch)
  const overLong = "x".repeat(MAX_COMMAND_ARGS_LENGTH + 1)
  expect(await bridgeCommand(engineBridge(root), "Bad Name!", overLong)).toEqual({
    ok: false,
    reason: "invalid-arguments",
    message: `refused: ${PRODUCT_NAME} command arguments are longer than ${MAX_COMMAND_ARGS_LENGTH} characters; nothing ran`,
  })
})

test("an over-long host_command text is named as too long even with an extra key or an empty name", async () => {
  const root = await repository(scratch)
  const overLong = "x".repeat(MAX_COMMAND_ARGS_LENGTH + 1)
  const context = { tools: () => [], sessionId: undefined, signal: signal() }
  const withExtraKey = await routeCall(engineBridge(root), context, {
    name: BRIDGE_COMMAND_TOOL,
    args: { name: CONFIG_COMMAND_NAME, args: overLong, token: BRIDGE_TEST_TOKEN, extra: 1 },
    cancel: signal(),
  })
  expect(parseHostCommandResult(parseToolPayload(withExtraKey))).toEqual({
    ok: false,
    reason: "invalid-arguments",
    message: `refused: ${commandLabel(CONFIG_COMMAND_NAME)} arguments are longer than ${MAX_COMMAND_ARGS_LENGTH} characters; nothing ran`,
  })
  const emptyName = await routeCall(engineBridge(root), context, {
    name: BRIDGE_COMMAND_TOOL,
    args: { name: "", args: overLong, token: BRIDGE_TEST_TOKEN },
    cancel: signal(),
  })
  expect(parseHostCommandResult(parseToolPayload(emptyName))).toEqual({
    ok: false,
    reason: "invalid-arguments",
    message: `refused: ${PRODUCT_NAME} command arguments are longer than ${MAX_COMMAND_ARGS_LENGTH} characters; nothing ran`,
  })
  expect(await configFile(root)).toBeUndefined()
})

test("host_command for a name outside the catalog is refused as unknown-command", async () => {
  const root = await repository(scratch)
  expect(reasonOf(await bridgeCommand(engineBridge(root), APPROVE_COMMAND_NAME, ""))).toBe(
    "unknown-command",
  )
})

test("host_command for a malformed name is refused as unknown-command without echoing the name", async () => {
  const root = await repository(scratch)
  const refused = await bridgeCommand(engineBridge(root), "Bad Name!", "")
  expect(refused).toEqual({
    ok: false,
    reason: "unknown-command",
    message: `${PRODUCT_NAME} command name is malformed`,
  })
  expect(await configFile(root)).toBeUndefined()
})

test("the mod denies a model-origin call to host_command, which no model turn may reach", async () => {
  const root = await repository(scratch)
  const { ctx } = modContext(root, engineFor(engineBridge(root)))
  const toolCall = captureMod().get("tool.call") as ToolCallHandler
  expect(
    await toolCall(ctx, { tool: pluginMcpToolName("makina", BRIDGE_COMMAND_TOOL) }, passThrough),
  ).toEqual({ deny: BRIDGE_DENY_MESSAGE })
})

test("a refusal that echoes control characters from the argument text prints them as spaces", async () => {
  const root = await repository(scratch)
  const result = await runHostCommand(
    { projectDir: root },
    SUMMARY_COMMAND_NAME,
    "\u001bzz\nfake line",
  )
  expect(result).toEqual({
    ok: false,
    reason: "command-failed",
    message: `${commandLabel(SUMMARY_COMMAND_NAME)} did not run: unexpected argument " zz fake line"; usage: /${SUMMARY_COMMAND_NAME} [page]`,
  })
})

test("a successful reply keeps its line breaks and shows control characters in plan titles as spaces", async () => {
  const root = await repository(scratch)
  const plan = join(root, "docs", "plans", "0001-plan")
  await mkdir(join(plan, "tasks"), { recursive: true })
  await writeFile(
    join(plan, "STATUS.md"),
    "# Plan 0001 \u2014 a\u001b[0mb\n- **Status:** Pending.\n- **Progress:** 0/1 tasks.\n- **Outcome:** Pending.\n",
  )
  await writeFile(join(plan, "PLAN.md"), "# Plan\nBuild the widget.\n")
  await writeFile(
    join(plan, "tasks", "0101-widget.md"),
    "---\nid: widget\ntitle: Build widget\nstatus: todo\n---\n",
  )
  const reply = await runHostCommand({ projectDir: root }, SUMMARY_COMMAND_NAME, "")
  if (!reply.ok) {
    throw new Error(`the summary was refused: ${reply.message}`)
  }
  const lines = reply.text.split("\n")
  expect(lines).toHaveLength(2)
  expect(lines[1]).toBe("0001-plan (a [0mb): Pending; run not started; progress 0/1 tasks")
})
