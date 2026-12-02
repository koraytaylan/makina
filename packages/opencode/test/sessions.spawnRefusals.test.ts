import { expect, test } from "bun:test"
import { access } from "node:fs/promises"
import { PARENT_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { finishRoleSession } from "@makina/core/roleFinish.ts"
import { spawnSession } from "@makina/core/roleSpawn.ts"
import { takeActivityWarnings } from "@makina/core/sessionActivity.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"
import { Fake } from "./fakeSessionApi.ts"
import { setupApi, spawnOptions } from "./sessionsHarness.ts"

const MODEL_LESS_PATTERN = /model-less/u

test("refuses a child whose host did not apply its worktree move", async () => {
  const removed: string[] = []
  const api = setupApi({
    remove: ({ sessionID }: { [SESSION_ID_FIELD]: string }) => {
      removed.push(sessionID)
      return Promise.resolve()
    },
  })
  await expect(spawnSession(api, spawnOptions)).rejects.toThrow("did not move")
  expect(removed).toEqual(["child"])
})

test("refuses to spawn a model-less child session", async () => {
  const api = {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    create: async () => ({ id: "x" }),
  } as unknown as SessionApi
  await expect(
    spawnSession(api, {
      [PARENT_ID_KEY]: "s1",
      title: "dev",
      directory: "/wt",
      permissions: [],
      model: "",
    }),
  ).rejects.toThrow(MODEL_LESS_PATTERN)
})

test("refuses a host without environment support before creating a worker", async () => {
  let created = false
  const api = setupApi({
    environment: undefined,
    create: () => {
      created = true
      return Promise.resolve({ id: "child" })
    },
  })
  await expect(spawnSession(api, spawnOptions)).rejects.toThrow("cannot isolate")
  expect(created).toBe(false)
})

test("refuses a host without move support before creating a worker", async () => {
  let created = false
  const api = setupApi({
    move: undefined,
    create: () => {
      created = true
      return Promise.resolve({ id: "child" })
    },
  })
  await expect(spawnSession(api, spawnOptions)).rejects.toThrow(
    "refused: host cannot move role children into their worktrees",
  )
  expect(created).toBe(false)
})

test("optional host capabilities keep their receiver when invoked", async () => {
  class ReceiverHost extends Fake {
    readonly calls: string[] = []
    interrupt(input: { [SESSION_ID_FIELD]: string }): Promise<undefined> {
      this.calls.push(`interrupt:${input.sessionID}`)
      return Promise.resolve(undefined)
    }
    synthetic(input: { [SESSION_ID_FIELD]: string }): Promise<undefined> {
      this.calls.push(`synthetic:${input.sessionID}`)
      return Promise.resolve(undefined)
    }
  }
  const api = new ReceiverHost()
  await finishRoleSession(api, "parent", "child")
  // The finish is announced to the parent before its interrupt, and the parent hears the finish again.
  expect(api.calls).toEqual(["synthetic:parent", "interrupt:child", "synthetic:parent"])
  expect(takeActivityWarnings(api, "parent")).toEqual([])
})

test("environment admission failure removes the child and its private scratch", async () => {
  let scratch = ""
  let removed = false
  const api = setupApi({
    get: () => Promise.resolve({ directory: "/wt" }),
    environment: (input: { variables: Record<string, string> }) => {
      scratch = input.variables.TMPDIR
      return Promise.reject(new Error("environment unavailable"))
    },
    remove: () => {
      removed = true
      return Promise.resolve()
    },
  })
  await expect(spawnSession(api, spawnOptions)).rejects.toThrow("environment unavailable")
  expect(removed).toBe(true)
  expect(scratch).not.toBe("")
  await expect(access(scratch)).rejects.toThrow()
})
