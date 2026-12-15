import { describe, expect, test } from "bun:test"
import { access } from "node:fs/promises"
import { buildDirectory } from "@makina/core/execution.ts"
import { PARENT_ID_KEY, PROVIDER_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { finishRoleSession } from "@makina/core/roleFinish.ts"
import { spawnSession } from "@makina/core/roleSpawn.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { OPENCODE_MODEL_GRAMMAR, parseModelRef } from "../src/modelGrammar.ts"

describe("model id parsing", () => {
  test("keeps the full namespaced model id", () => {
    expect(parseModelRef("openrouter/meta-llama/llama-4#high")).toEqual({
      [PROVIDER_ID_KEY]: "openrouter",
      id: "meta-llama/llama-4",
      variant: "high",
    })
  })
  test("parses provider/model", () => {
    expect(parseModelRef("anthropic/claude-haiku-5.5")).toEqual({
      [PROVIDER_ID_KEY]: "anthropic",
      id: "claude-haiku-5.5",
    })
  })

  test("parses provider/model#variant", () => {
    expect(parseModelRef("anthropic/claude-haiku-5.5#high")).toEqual({
      [PROVIDER_ID_KEY]: "anthropic",
      id: "claude-haiku-5.5",
      variant: "high",
    })
  })

  test("keeps tag characters such as ':' in the model id", () => {
    expect(parseModelRef("ollama-cloud/deepseek-v4.1-flash:1017#max")).toEqual({
      [PROVIDER_ID_KEY]: "ollama-cloud",
      id: "deepseek-v4.1-flash:1017",
      variant: "max",
    })
  })
})

test("spawns a child session with the parsed model ref", async () => {
  let created: Record<string, unknown> | undefined
  let directory = "/parent"
  const operations: string[] = []
  let variables: Record<string, string> = {}
  const api = {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    create: (input?: Record<string, unknown>) =>
      Promise.resolve().then(() => {
        created = input
        operations.push("create")
        return { id: "child-1" }
      }),
    move: (input: { directory: string }) => {
      operations.push("move")
      ;({ directory } = input)
      return Promise.resolve(undefined)
    },
    wait: () => {
      operations.push("wait")
      return Promise.resolve(undefined)
    },
    get: () => {
      operations.push("get")
      return Promise.resolve({ directory })
    },
    interrupt: () => Promise.resolve(undefined),
    environment: (input: { variables: Record<string, string> }) => {
      operations.push("environment")
      ;({ variables } = input)
      return Promise.resolve()
    },
  } as unknown as SessionApi
  const id = await spawnSession(api, {
    [PARENT_ID_KEY]: "s1",
    title: "dev",
    directory: "/wt",
    permissions: [],
    model: "test/m#high",
  })
  expect(id).toBe("child-1")
  expect(operations).toEqual(["get", "create", "move", "wait", "get", "environment"])
  expect(variables.CARGO_TARGET_DIR).toBe(`${buildDirectory("/wt")}/target`)
  // Role shells keep the checkout's target even after a command unsets CARGO_TARGET_DIR.
  expect(variables.CARGO_BUILD_TARGET_DIR).toBe(variables.CARGO_TARGET_DIR)
  // A role that can leave its checkout finds the cargo that keeps each checkout's target apart.
  expect(variables.PATH).toStartWith(`${buildDirectory("/wt")}/cargo-shim:`)
  await access(`${buildDirectory("/wt")}/cargo-shim/cargo`)
  await access(variables.TMPDIR)
  expect(directory).toBe("/wt")
  expect(created).toMatchObject({
    parentId: "s1",
    title: "dev · test/m#high",
    directory: "/wt",
    rules: [],
    model: "test/m#high",
  })
  await finishRoleSession(api, "s1", id)
  await expect(access(variables.TMPDIR)).rejects.toThrow()
})

/** A host that records each session it is asked to create and places it where it is moved. */
function recordingHost(created: string[]): SessionApi {
  let directory = "/parent"
  return {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    create: () => {
      created.push("child-1")
      return Promise.resolve({ id: "child-1" })
    },
    move: (input: { directory: string }) => {
      ;({ directory } = input)
      return Promise.resolve(undefined)
    },
    wait: () => Promise.resolve(undefined),
    get: () => Promise.resolve({ directory }),
    interrupt: () => Promise.resolve(undefined),
    environment: () => Promise.resolve(),
  } as unknown as SessionApi
}

const SIGNALLED_SPAWN = {
  [PARENT_ID_KEY]: "s1",
  title: "dev",
  directory: "/wt",
  permissions: [],
  model: "test/m#high",
}

test("a spawn whose signal is already aborted rejects with its reason and creates no session", async () => {
  const created: string[] = []
  const reason = new Error("batch aborted")
  await expect(
    spawnSession(recordingHost(created), {
      ...SIGNALLED_SPAWN,
      signal: AbortSignal.abort(reason),
    }),
  ).rejects.toBe(reason)
  expect(created).toEqual([])
})

test("a spawn whose signal is not aborted creates its session", async () => {
  const created: string[] = []
  const id = await spawnSession(recordingHost(created), {
    ...SIGNALLED_SPAWN,
    signal: new AbortController().signal,
  })
  expect(id).toBe("child-1")
  expect(created).toEqual(["child-1"])
})

test("an abort landing during createSession removes the newly created child session", async () => {
  const controller = new AbortController()
  const removed: string[] = []
  const reason = new Error("cancelled mid-create")
  const api = {
    ...recordingHost([]),
    create: () => {
      controller.abort(reason)
      return Promise.resolve({ id: "child-aborted" })
    },
    remove: (input: { [SESSION_ID_FIELD]: string }) => {
      removed.push(input[SESSION_ID_FIELD])
      return Promise.resolve()
    },
  } as unknown as SessionApi
  await expect(
    spawnSession(api, {
      ...SIGNALLED_SPAWN,
      signal: controller.signal,
    }),
  ).rejects.toBe(reason)
  expect(removed).toEqual(["child-aborted"])
})

test("a deleted parent session yields a durable parentless replacement child", async () => {
  const created: Record<string, unknown>[] = []
  let directory = ""
  const api = {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    create: (input?: Record<string, unknown>) =>
      Promise.resolve().then(() => {
        created.push(input ?? {})
        return { id: `child-${created.length}` }
      }),
    move: (input: { directory: string }) => {
      ;({ directory } = input)
      return Promise.resolve(undefined)
    },
    wait: () => Promise.resolve(undefined),
    get: (input: { [SESSION_ID_FIELD]: string }) => {
      if (input.sessionID === "lost-parent") {
        return Promise.reject(new Error("Session.NotFoundError: parent deleted"))
      }
      return Promise.resolve({ directory })
    },
    interrupt: () => Promise.resolve(undefined),
    environment: () => Promise.resolve(),
  } as unknown as SessionApi
  const id = await spawnSession(api, {
    [PARENT_ID_KEY]: "lost-parent",
    title: "developer",
    directory: "/wt",
    permissions: [],
    model: "test/model",
  })
  expect(id).toBe("child-1")
  expect(created[0]?.parentId).toBeUndefined()
  expect(created[0]).toMatchObject({ directory: "/wt" })
})

/** A fake host whose parent read succeeds but whose parented create fails with `createFailure`. */
function parentedCreateFailureApi(createFailure: Error): {
  api: SessionApi
  created: Record<string, unknown>[]
} {
  const created: Record<string, unknown>[] = []
  const api = {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    create: (input?: Record<string, unknown>) =>
      Promise.resolve().then(() => {
        created.push(input ?? {})
        if (input?.parentId) {
          throw createFailure
        }
        return { id: `child-${created.length}` }
      }),
    move: () => Promise.resolve(undefined),
    wait: () => Promise.resolve(undefined),
    get: () => Promise.resolve({ directory: lostParentSpawn.directory }),
    interrupt: () => Promise.resolve(undefined),
    environment: () => Promise.resolve(),
  } as unknown as SessionApi
  return { api, created }
}

const lostParentSpawn = {
  [PARENT_ID_KEY]: "racing-parent",
  title: "developer",
  directory: "/wt",
  permissions: [],
  model: "test/model#high",
}

test("a parent lost between the liveness probe and create retries once without a parent", async () => {
  const { api, created } = parentedCreateFailureApi(
    new Error("Session.NotFoundError: parent deleted"),
  )
  const id = await spawnSession(api, lostParentSpawn)
  expect(created).toHaveLength(2)
  expect(created[0]?.parentId).toBe("racing-parent")
  expect(created[1]?.parentId).toBeUndefined()
  const { parentId: _parent, ...replacement } = created[0] ?? {}
  expect(created[1]).toEqual(replacement)
  expect(created[1]).toMatchObject({
    title: "developer · test/model#high",
    directory: "/wt",
    model: "test/model#high",
  })
  expect(id).toBe("child-2")
})

test("a non-loss create failure under a live parent is surfaced without a parentless retry", async () => {
  const { api, created } = parentedCreateFailureApi(new Error("host offline"))
  await expect(spawnSession(api, lostParentSpawn)).rejects.toThrow("host offline")
  expect(created).toHaveLength(1)
})

test("finishing an already-deleted role session does not mask its outcome", async () => {
  const api = {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    interrupt: () => Promise.reject(new Error("Session.NotFoundError: already gone")),
    environment: () => Promise.resolve(),
    clearEnvironment: () => Promise.resolve(),
    synthetic: () => Promise.resolve({}),
  } as unknown as SessionApi
  await expect(finishRoleSession(api, "parent", "deleted-child")).resolves.toBeUndefined()
})
