import { expect, test } from "bun:test"
import { SESSION_ID_FIELD } from "../src/claude/contract.ts"
import {
  CLAUDE_MODEL_REFERENCE_MAX_CHARS,
  claudeModelRefusal,
  createClaudeHost,
  openClaudeHost,
  parseClaudeModelReference,
} from "../src/claude/host.ts"
import { compareCodeUnits } from "../src/compare.ts"
import { errorMessage, isRefusal } from "../src/errorMessage.ts"
import { MAKINA_PERMISSIONS, MAKINA_TOOL_NAMESPACE } from "../src/permissions.ts"
import { planningCoordinator } from "../src/planningPrompts.ts"
import { type MakinaCommand, type MakinaTool, startMakina } from "../src/plugin.ts"
import { withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { makinaHost } from "./pluginHooks.ts"
import { retainingSessionApi } from "./sessionApi.ts"

const scratch = scratchDirectories("claude-host-")

/** The MCP names of the eight tools the engine serves: the core's seven plus makina_verify. */
const ENGINE_TOOL_NAMES = [
  "makina_plan",
  "makina_implement",
  "makina_repair",
  "makina_repair_feedback",
  "makina_config",
  "makina_validate_plan",
  "makina_task",
  "makina_verify",
]

/** The commands the core registers, in registration order. */
const CORE_COMMAND_NAMES = [
  "makina-init",
  "makina-implement",
  "makina-plan",
  "makina-approve",
  "makina-repair",
  "makina-stop-plan",
]

const SESSION_ID = "session-1"
const NOT_THIS_SESSION = "refused: session is not this Claude Code session"

function engineConfig(projectDir: string, sessionId: string | undefined = SESSION_ID) {
  return { projectDir, sessionId, bridgeToken: "bridge-test-credential" }
}

function command(name: string, description = `${name} description`): MakinaCommand {
  return { name, description, execute: () => Promise.resolve() }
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

/** The rejection message of `work`, or undefined when it resolves. */
function rejectionOf(work: Promise<unknown>): Promise<string | undefined> {
  return work.then(
    () => undefined,
    (error: unknown) => errorMessage(error),
  )
}

/** The prompt field the core's compacted-turn and admission calls read; the core names it so. */
const PROMPT_ID_FIELD = "promptID"

test("the engine host keeps the session's project directory and refuses a relative one", async () => {
  const root = await scratch()
  expect(createClaudeHost(engineConfig(root)).host.directory).toBe(root)
  expect(() => createClaudeHost(engineConfig("relative/dir")).host).toThrow(
    "CLAUDE_PROJECT_DIR must be an absolute directory path",
  )
  expect(() => createClaudeHost(engineConfig("")).host).toThrow("absolute directory path")
})

test("the model check accepts only <model>#<effort> and refuses every other reference with a Claude refusal", async () => {
  const root = await scratch()
  const { host } = createClaudeHost(engineConfig(root))
  const accepted = ["sonnet#high", "opus#max", "claude-sonnet-4-5#low", "haiku#medium"]
  const results = await Promise.all(accepted.map((value) => host.modelExists(value, root)))
  expect(results).toEqual([true, true, true, true])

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
    refused.map((value) => rejectionOf(host.modelExists(value, root))),
  )
  refused.forEach((value, index) => {
    expect(parseClaudeModelReference(value)).toBeUndefined()
    expect(messages[index]).toBe(claudeModelRefusal(value))
    expect(messages[index]).toContain("Claude Code model reference")
    expect(isRefusal(messages[index] ?? "")).toBe(true)
  })
})

test("the session adapter answers only its own session's location", async () => {
  const root = await scratch()
  const { api } = openClaudeHost(engineConfig(root)).host.sessions
  expect(await api.get({ [SESSION_ID_FIELD]: SESSION_ID })).toEqual({
    id: SESSION_ID,
    location: { directory: root },
  })
  expect(await rejectionOf(api.get({ [SESSION_ID_FIELD]: "session-2" }))).toBe(NOT_THIS_SESSION)

  const unbound = openClaudeHost({
    projectDir: root,
    sessionId: undefined,
    bridgeToken: "bridge-test-credential",
  }).host.sessions.api
  expect(await rejectionOf(unbound.get({ [SESSION_ID_FIELD]: SESSION_ID }))).toBe(NOT_THIS_SESSION)
})

test("the session adapter refuses every role-session method by name, never resolving silently", async () => {
  const root = await scratch()
  const { api } = openClaudeHost(engineConfig(root)).host.sessions
  const refusals: [string, () => Promise<unknown>][] = [
    ["create", () => api.create({})],
    ["remove", () => api.remove({ [SESSION_ID_FIELD]: SESSION_ID })],
    ["prompt", () => api.prompt({ [SESSION_ID_FIELD]: SESSION_ID, text: "hi" })],
    ["wait", () => api.wait({ [SESSION_ID_FIELD]: SESSION_ID })],
    ["context", () => api.context({ [SESSION_ID_FIELD]: SESSION_ID })],
    [
      "update",
      () => api.update?.({ [SESSION_ID_FIELD]: SESSION_ID, title: "t" }) ?? Promise.resolve(),
    ],
    [
      "move",
      () => api.move?.({ [SESSION_ID_FIELD]: SESSION_ID, directory: root }) ?? Promise.resolve(),
    ],
    [
      "environment",
      () =>
        api.environment?.({ [SESSION_ID_FIELD]: SESSION_ID, variables: {} }) ?? Promise.resolve(),
    ],
    [
      "clearEnvironment",
      () => api.clearEnvironment?.({ [SESSION_ID_FIELD]: SESSION_ID }) ?? Promise.resolve(),
    ],
    [
      "synthetic",
      () => api.synthetic?.({ [SESSION_ID_FIELD]: SESSION_ID, text: "t" }) ?? Promise.resolve(),
    ],
    [
      "interrupt",
      () => api.interrupt?.({ [SESSION_ID_FIELD]: SESSION_ID, resume: false }) ?? Promise.resolve(),
    ],
  ]
  const messages = await Promise.all(refusals.map(([, work]) => rejectionOf(work())))
  refusals.forEach(([method], index) => {
    expect(messages[index]).toBe(
      `refused: the Claude Code engine cannot ${method} sessions yet; role sessions are not available in this engine`,
    )
  })
  expect(() =>
    api.ownsCompactedTurn?.({ [SESSION_ID_FIELD]: SESSION_ID, [PROMPT_ID_FIELD]: "p" }),
  ).toThrow("refused: the Claude Code engine cannot ownsCompactedTurn sessions yet")
  expect(() =>
    api.foreignAdmission?.({ [SESSION_ID_FIELD]: SESSION_ID, [PROMPT_ID_FIELD]: "p" }),
  ).toThrow("refused: the Claude Code engine cannot foreignAdmission sessions yet")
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
    for (const definition of tools.values()) {
      const permission: string | undefined = definition.permission
      if (permission !== undefined) {
        expect(permissions).toContain(permission)
        expect(permission).toBe(`${MAKINA_TOOL_NAMESPACE.name}_${definition.name}`)
      }
    }
  } finally {
    await unload()
  }
})

test("the engine serves the core tools plus makina_verify and lists every core command for host_status", async () => {
  const root = await scratch()
  const parts = openClaudeHost(engineConfig(root))
  const unload = await withStateHome("claude-host-state-", () =>
    startMakina(parts.host, { log: () => undefined }),
  )
  try {
    const served = parts
      .tools()
      .map((definition) => `${MAKINA_TOOL_NAMESPACE.name}_${definition.name}`)
    expect([...served].sort(compareCodeUnits)).toEqual(
      [...ENGINE_TOOL_NAMES].sort(compareCodeUnits),
    )
    for (const definition of parts.tools()) {
      const permission: string | undefined = definition.permission
      if (permission !== undefined) {
        expect(permission).toBe(`${MAKINA_TOOL_NAMESPACE.name}_${definition.name}`)
      }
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
  const { host, tools, commands } = openClaudeHost(engineConfig(root))
  expect(await rejectionOf(host.registerCommands([command("makina-plan")]))).toBe(
    "commands registered before tools; the core registers tools first",
  )
  expect(commands.list()).toEqual([])

  const unkeyed = await rejectionOf(host.registerTools([tool("plan", "makina_bogus" as never)]))
  expect(unkeyed).toBe("tool plan is not keyed by its MAKINA_PERMISSIONS entry")
  const misnamed = await rejectionOf(host.registerTools([tool("plan", MAKINA_PERMISSIONS.task)]))
  expect(misnamed).toBe("tool plan is not keyed by its MAKINA_PERMISSIONS entry")
  expect(tools()).toEqual([])

  const repeated = await rejectionOf(
    host.registerTools([
      tool("plan", MAKINA_PERMISSIONS.plan),
      tool("plan", MAKINA_PERMISSIONS.plan),
    ]),
  )
  expect(repeated).toBe("tool plan is already registered")
  expect(tools()).toEqual([])

  const installed = await host.registerTools([tool("plan", MAKINA_PERMISSIONS.plan)])
  expect(tools().map((definition) => definition.name)).toEqual(["plan", "verify"])
  expect(await rejectionOf(host.registerTools([]))).toBe("tool verify is already registered")
  expect(tools().map((definition) => definition.name)).toEqual(["plan", "verify"])
  await installed.dispose()
  expect(tools()).toEqual([])
})

test("the engine's plan tool and planning prompt name direct MCP calls, never the Code Mode wrapper", async () => {
  const root = await scratch()
  const parts = openClaudeHost(engineConfig(root))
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
})
