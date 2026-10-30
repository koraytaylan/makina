import { afterEach, expect, test } from "bun:test"
import { realpath, stat } from "node:fs/promises"
import { join } from "node:path"
import { LOOPBACK_HOST } from "../src/claude/bridgeProtocol.ts"
import { SESSION_ID_FIELD } from "../src/claude/contract.ts"
import { NOT_THIS_SESSION_REFUSAL } from "../src/claude/sessionErrors.ts"
import { claudeModelRefusal } from "../src/claude/sessionModel.ts"
import type { SessionSpec } from "../src/sessionShapes.ts"
import {
  bind,
  checkout,
  createRole,
  engine,
  harness,
  MAIN_SESSION,
  promptedRole,
  refusalOf,
  SONNET_HIGH,
  UNKNOWN_SESSION,
  unbindHarnessRuntime,
} from "./claudeSessionApiHarness.ts"
import { TMP_VARIABLE } from "./env.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("claude-session-api-")
afterEach(unbindHarnessRuntime)

test("a role is reserved at create, with its checkout bound and the tool capability declared", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
  expect(api.bindsCheckoutAtCreate).toBe(true)
  const sessionId = await createRole(api, directory)
  expect(await api.get({ [SESSION_ID_FIELD]: sessionId })).toEqual({
    id: sessionId,
    directory,
    model: SONNET_HIGH,
  })
  expect(h.processes).toHaveLength(0)
  expect(h.registered).toHaveLength(0)
})

test("create refuses every invalid input before it reserves anything", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const plain = await scratch()
  const api = engine(directory, MAIN_SESSION)
  const permissions = [{ action: "allow", resource: "Read", effect: "allow" }]
  const cases: [string, Record<string, unknown>, string][] = [
    [
      "a relative location",
      { title: "t", directory: "relative", model: SONNET_HIGH, rules: permissions },
      "refused: a role session's directory must be an absolute checkout directory",
    ],
    [
      "a directory that is not a Git checkout",
      { title: "t", directory: plain, model: SONNET_HIGH, rules: permissions },
      `refused: role checkout ${plain} is not a usable Git checkout`,
    ],
    [
      "a model outside the grammar",
      { title: "t", directory, model: "sonnet", rules: permissions },
      claudeModelRefusal("sonnet", "a role session's model"),
    ],
    [
      "a model with an unknown effort",
      { title: "t", directory, model: "sonnet#turbo", rules: permissions },
      claudeModelRefusal("sonnet#turbo", "a role session's model"),
    ],
    [
      "permissions that are not rules",
      { title: "t", directory, model: SONNET_HIGH, rules: ["Read"] },
      "refused: role rule 0 must name an action, a resource and an allow or deny effect",
    ],
    [
      "a rule with a key the rules file does not carry",
      {
        title: "t",
        directory,
        model: SONNET_HIGH,
        rules: [{ action: "Read", resource: "/x", effect: "allow", extra: true }],
      },
      "refused: role rule 0 must name an action, a resource and an allow or deny effect",
    ],
    [
      "an empty title",
      { title: " ", directory, model: SONNET_HIGH, rules: permissions },
      "refused: a session title must be a non-empty string",
    ],
  ]
  const messages = await Promise.all(
    cases.map(([, input]) => refusalOf(api.create(input as unknown as SessionSpec))),
  )
  cases.forEach(([, , message], index) => {
    expect(messages[index]).toContain(message)
  })
  expect(h.registered).toHaveLength(0)
  expect(h.processes).toHaveLength(0)
})

test("the main session's get reports its directory and the mod's model facts, and refuses an unknown session", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
  expect(await api.get({ [SESSION_ID_FIELD]: MAIN_SESSION })).toEqual({
    id: MAIN_SESSION,
    directory,
    model: undefined,
  })
  h.facts.value = { model: "opus", effort: "max" }
  expect(await api.get({ [SESSION_ID_FIELD]: MAIN_SESSION })).toEqual({
    id: MAIN_SESSION,
    directory,
    model: "opus#max",
  })
  h.facts.value = { model: "gpt-4o", effort: "max" }
  expect((await api.get({ [SESSION_ID_FIELD]: MAIN_SESSION })).model).toBeUndefined()
  h.facts.value = { model: "opus", effort: undefined }
  expect((await api.get({ [SESSION_ID_FIELD]: MAIN_SESSION })).model).toBeUndefined()
  expect(await refusalOf(api.get({ [SESSION_ID_FIELD]: UNKNOWN_SESSION }))).toBe(
    NOT_THIS_SESSION_REFUSAL,
  )
})

test("an engine without a main session answers no session but its own roles", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const api = engine(directory, undefined)
  expect(await refusalOf(api.get({ [SESSION_ID_FIELD]: MAIN_SESSION }))).toBe(
    NOT_THIS_SESSION_REFUSAL,
  )
})

test("move accepts only the bound checkout and refuses any other directory without moving the role", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const elsewhere = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
  const sessionId = await createRole(api, directory)
  await api.move?.({ [SESSION_ID_FIELD]: sessionId, directory })
  expect(
    await refusalOf(
      api.move?.({ [SESSION_ID_FIELD]: sessionId, directory: elsewhere }) ?? Promise.resolve(),
    ),
  ).toBe(
    `refused: role session ${sessionId} is bound to ${directory} at create and cannot move to ${elsewhere}`,
  )
  expect((await api.get({ [SESSION_ID_FIELD]: sessionId })).directory).toBe(directory)
})

test("environment refuses another checkout or non-string variables and stores neither", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const elsewhere = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
  const sessionId = await createRole(api, directory)
  expect(
    await refusalOf(
      api.environment?.({
        [SESSION_ID_FIELD]: sessionId,
        variables: { [TMP_VARIABLE]: "/x" },
        checkout: elsewhere,
      }) ?? Promise.resolve(),
    ),
  ).toBe(
    `refused: role session ${sessionId} is bound to ${directory}; its environment cannot name ${elsewhere}`,
  )
  expect(
    await refusalOf(
      api.environment?.({
        [SESSION_ID_FIELD]: sessionId,
        variables: { [TMP_VARIABLE]: 1 as unknown as string },
        checkout: directory,
      }) ?? Promise.resolve(),
    ),
  ).toBe(`refused: role session ${sessionId} environment must map names to strings`)
  expect(
    await refusalOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })),
  ).toBe(`refused: role session ${sessionId} has no environment; set it before prompting the role`)
  expect(h.processes).toHaveLength(0)
})

test("the first prompt starts the role lazily with its pinned model, checkout, token and environment", async () => {
  const h = await harness(scratch)
  bind(h)
  const directory = await checkout(scratch)
  const api = engine(directory, MAIN_SESSION)
  const { sessionId, admissionId } = await promptedRole(api, directory, "do it")
  expect(h.processes).toHaveLength(1)
  const [fake] = h.processes
  const spec = fake?.started[0]
  expect(spec?.sessionId).toBe(sessionId)
  expect(spec?.pin).toEqual({ model: "sonnet", effort: "high" })
  expect(spec?.cwd).toBe(await realpath(directory))
  expect(spec?.env).toEqual({ [TMP_VARIABLE]: join(directory, "tmp") })
  expect(spec?.bridge).toEqual({
    url: `http://${LOOPBACK_HOST}:1/mcp`,
    token: `token-${sessionId}`,
  })
  expect(spec?.stateDir).toBe(join(h.stateRoot, sessionId))
  expect(spec?.maskPaths).toEqual([h.stateRoot])
  expect((await stat(join(h.stateRoot, sessionId))).isDirectory()).toBe(true)
  expect(h.registered).toEqual([sessionId])
  expect(fake?.sent).toEqual([{ admissionId, text: "do it" }])
})
