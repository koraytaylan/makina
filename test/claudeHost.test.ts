import { expect, test } from "bun:test"
import { SESSION_ID_FIELD } from "@makina/claude/contract.ts"
import { boundDirectWorkflows } from "@makina/claude/directBinding.ts"
import { createClaudeHost } from "@makina/claude/host.ts"
import { MAX_CONCURRENT_ROLE_PROCESSES } from "@makina/claude/roleProcessAdmission.ts"
import { NOT_THIS_SESSION_REFUSAL } from "@makina/claude/sessionErrors.ts"
import {
  CLAUDE_MODEL_REFERENCE_MAX_CHARS,
  claudeModelRefusal,
  MODEL_EFFORT_SEPARATOR,
  parseClaudeModelReference,
} from "@makina/claude/sessionModel.ts"
import { settleTo } from "@makina/claude/test/claudeBridgeQueueHarness.ts"
import { command, engineConfig } from "@makina/claude/test/claudeLifecycleFixtures.ts"
import { SESSION_ID } from "@makina/claude/test/claudeMcpHarness.ts"
import { toMcpTool } from "@makina/claude/toolMapping.ts"
import {
  APPROVE_COMMAND_NAME,
  IMPLEMENT_COMMAND_NAME,
  INIT_COMMAND_TEXT,
  PLAN_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
} from "@makina/core/commandText.ts"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { errorMessage, isRefusal } from "@makina/core/errorMessage.ts"
import { MAKINA_PERMISSIONS, MAKINA_TOOL_NAMESPACE } from "@makina/core/permissions.ts"
import { planningCoordinator } from "@makina/core/planningPrompts.ts"
import { startMakina } from "@makina/core/plugin.ts"
import type { MakinaTool } from "@makina/core/pluginContract.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { makinaHost } from "@makina/opencode/test/pluginHooks.ts"
import { retainingSessionApi } from "@makina/opencode/test/sessionApi.ts"

const scratch = scratchDirectories("claude-host-")

/** The core commands the engine registers, in registration order: all but those it runs directly. */
const CORE_COMMAND_NAMES = [
  INIT_COMMAND_TEXT.name,
  APPROVE_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT.name,
]

/** Each tool's name with the permission it declares; a tool that declares none is left out. */
function declaredPermissions(
  definitions: Iterable<MakinaTool>,
): { name: string; permission: string }[] {
  const declared: { name: string; permission: string }[] = []
  for (const { name, permission } of definitions) {
    if (permission !== undefined) {
      declared.push({ name, permission })
    }
  }
  return declared
}

function tool(name: string, permission?: MakinaTool["permission"]): MakinaTool {
  return {
    name,
    description: `${name} tool`,
    input: {},
    permission,
    execute: () => Promise.resolve({ content: "{}" }),
  }
}

test("the engine host keeps the session's project directory and refuses a relative one", async () => {
  const root = await scratch()
  expect(createClaudeHost(engineConfig(root, SESSION_ID)).host.directory).toBe(root)
  expect(() => createClaudeHost(engineConfig("relative/dir", SESSION_ID)).host).toThrow(
    "CLAUDE_PROJECT_DIR must be an absolute directory path",
  )
  expect(() => createClaudeHost(engineConfig("", SESSION_ID)).host).toThrow(
    "absolute directory path",
  )
})

test("the model check accepts only <model>#<effort> and refuses every other reference with a Claude refusal", async () => {
  const root = await scratch()
  const { host } = createClaudeHost(engineConfig(root, SESSION_ID))
  const accepted = [
    "sonnet#high",
    "opus#max",
    "claude-sonnet-4-5#low",
    "haiku#medium",
    "fable#high",
  ]
  const results = await Promise.all(accepted.map((value) => host.modelExists(value, root)))
  expect(results).toEqual([true, true, true, true, true])

  const refused = [
    "sonnet",
    "sonnet#turbo",
    "gpt-4o#high",
    "sonnet#high#low",
    "#high",
    "sonnet#",
    "",
    `${"x".repeat(CLAUDE_MODEL_REFERENCE_MAX_CHARS)}#high`,
  ]
  const messages = await Promise.all(
    refused.map((value) => settleTo(host.modelExists(value, root), () => undefined, errorMessage)),
  )
  refused.forEach((value, index) => {
    expect(parseClaudeModelReference(value)).toBeUndefined()
    expect(messages[index]).toBe(claudeModelRefusal(value))
    expect(messages[index]).toContain("Claude Code model reference")
    expect(isRefusal(messages[index] ?? "")).toBe(true)
  })
  expect(messages[0]).toContain(
    `write it as <model>${MODEL_EFFORT_SEPARATOR}<effort>, for example opus${MODEL_EFFORT_SEPARATOR}low, with effort low, medium, high, xhigh or max`,
  )
})

test("the session adapter answers only its own session's directory and reports no model before the mod has reported facts", async () => {
  const root = await scratch()
  const { api } = createClaudeHost(engineConfig(root, SESSION_ID)).host.sessions
  expect(await api.get({ [SESSION_ID_FIELD]: SESSION_ID })).toEqual({
    id: SESSION_ID,
    directory: root,
    model: undefined,
  })
  expect(
    await settleTo(api.get({ [SESSION_ID_FIELD]: "session-2" }), () => undefined, errorMessage),
  ).toBe(NOT_THIS_SESSION_REFUSAL)

  const unbound = createClaudeHost(engineConfig(root)).host.sessions.api
  expect(
    await settleTo(unbound.get({ [SESSION_ID_FIELD]: SESSION_ID }), () => undefined, errorMessage),
  ).toBe(NOT_THIS_SESSION_REFUSAL)
})

test("the core registers every tool before every command, and each keyed tool is named by its MAKINA_PERMISSIONS key", async () => {
  const root = await scratch()
  const session = retainingSessionApi(root, {
    create: () => Promise.resolve({ id: "child" }),
    prompt: () => Promise.resolve(),
  })
  const { host, registrations, tools } = makinaHost(session, root)
  const unload = await withStateHome("claude-host-state-", () =>
    startMakina(host, { log: () => undefined }),
  )
  try {
    const firstCommand = registrations.findIndex((entry) => entry.startsWith("command "))
    expect(firstCommand).toBeGreaterThan(0)
    expect(registrations.slice(0, firstCommand).every((entry) => entry.startsWith("tool "))).toBe(
      true,
    )
    expect(registrations.slice(firstCommand).every((entry) => entry.startsWith("command "))).toBe(
      true,
    )
    const permissions: readonly string[] = Object.values(MAKINA_PERMISSIONS)
    for (const { name, permission } of declaredPermissions(tools.values())) {
      expect(permissions).toContain(permission)
      expect(permission).toBe(`${MAKINA_TOOL_NAMESPACE.name}_${name}`)
    }
  } finally {
    await unload()
  }
})

test("the engine serves the core tools, including verify, and lists every core command it does not run directly for host_status", async () => {
  const root = await scratch()
  const parts = createClaudeHost(engineConfig(root, SESSION_ID))
  const unload = await withStateHome("claude-host-state-", () =>
    startMakina(parts.host, { log: () => undefined }),
  )
  try {
    const served = parts.tools().map((definition) => toMcpTool(definition).name)
    // repair_feedback is left out: its only admission path is the /makina-repair command, which this host does not
    // register.
    expect([...served].sort(compareCodeUnits)).toEqual([
      "config",
      "implement",
      "plan",
      "repair",
      "validate_plan",
      "verify",
      "watch",
    ])
    for (const { name, permission } of declaredPermissions(parts.tools())) {
      expect(permission).toBe(`${MAKINA_TOOL_NAMESPACE.name}_${name}`)
    }
    expect(parts.commands.list().map((entry) => entry.name)).toEqual(CORE_COMMAND_NAMES)
    for (const entry of parts.commands.list()) {
      expect(Object.keys(entry).sort(compareCodeUnits)).toEqual(["description", "name"])
      expect(entry.description.length).toBeGreaterThan(0)
    }
  } finally {
    await unload()
  }
})

test("the engine refuses commands before tools, and a tool set that is unkeyed or repeats a name", async () => {
  const root = await scratch()
  const { host, tools, commands } = createClaudeHost(engineConfig(root, SESSION_ID))
  expect(
    await settleTo(
      host.registerCommands([command(PLAN_COMMAND_NAME)]),
      () => undefined,
      errorMessage,
    ),
  ).toBe("commands registered before tools; the core registers tools first")
  expect(commands.list()).toEqual([])

  const unkeyed = await settleTo(
    host.registerTools([tool("plan", "makina_bogus" as never)]),
    () => undefined,
    errorMessage,
  )
  expect(unkeyed).toBe("tool plan is not keyed by its MAKINA_PERMISSIONS entry")
  const misnamed = await settleTo(
    host.registerTools([tool("plan", MAKINA_PERMISSIONS.repair)]),
    () => undefined,
    errorMessage,
  )
  expect(misnamed).toBe("tool plan is not keyed by its MAKINA_PERMISSIONS entry")
  expect(tools()).toEqual([])

  const repeated = await settleTo(
    host.registerTools([
      tool("plan", MAKINA_PERMISSIONS.plan),
      tool("plan", MAKINA_PERMISSIONS.plan),
    ]),
    () => undefined,
    errorMessage,
  )
  expect(repeated).toBe("tool plan is already registered")
  expect(tools()).toEqual([])

  const installed = await host.registerTools([tool("plan", MAKINA_PERMISSIONS.plan)])
  expect(tools().map((definition) => definition.name)).toEqual(["plan", "verify"])
  expect(await settleTo(host.registerTools([]), () => undefined, errorMessage)).toBe(
    "tool verify is already registered",
  )
  expect(tools().map((definition) => definition.name)).toEqual(["plan", "verify"])
  await installed.dispose()
  expect(tools()).toEqual([])
})

test("the engine's plan tool and planning prompt name direct MCP calls, never the Code Mode wrapper", async () => {
  const root = await scratch()
  const parts = createClaudeHost(engineConfig(root, SESSION_ID))
  const unload = await withStateHome("claude-host-state-", () =>
    startMakina(parts.host, { log: () => undefined }),
  )
  try {
    const plan = parts.tools().find((definition) => definition.name === "plan")
    expect(plan?.description).toContain("Call it directly with its arguments")
    expect(plan?.description).not.toContain("Code Mode")
  } finally {
    await unload()
  }
  expect(planningCoordinator("ship it", "direct")).toContain(
    "Call the planning tool directly with its arguments",
  )
  expect(planningCoordinator("ship it", "direct")).not.toContain("Code Mode")
  expect(planningCoordinator("ship it", "code-mode")).toContain("Code Mode rule")
  expect(planningCoordinator("ship it", "code-mode")).toContain("makina_plan(")
})

test("the Claude host declares its role-process cap as the concurrent subagent ceiling", () => {
  const { host } = createClaudeHost(engineConfig("/repo"))
  expect(host.concurrencyCeiling).toBe(MAX_CONCURRENT_ROLE_PROCESSES)
})

test("the engine binds the core's direct workflows while it is loaded and unbinds them on unload", async () => {
  const root = await scratch()
  const parts = createClaudeHost(engineConfig(root, SESSION_ID))
  const unload = await withStateHome("claude-host-direct-", () =>
    startMakina(parts.host, { log: () => undefined }),
  )
  try {
    expect(boundDirectWorkflows().planningStatus(SESSION_ID)).toBeUndefined()
    const listed = parts.commands.list().map((entry) => entry.name)
    expect(
      [IMPLEMENT_COMMAND_NAME, PLAN_COMMAND_NAME, REPAIR_COMMAND_NAME].filter((name) =>
        listed.includes(name),
      ),
    ).toEqual([])
  } finally {
    await unload()
  }
  expect(() => boundDirectWorkflows()).toThrow(
    "refused: Makina is not loaded in this session, so nothing was started",
  )
})
