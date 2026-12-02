import { describe, expect, test } from "bun:test"
import { doublingBackoffMs, RETRY_BACKOFF_CEILING_MS } from "@makina/core/backoff.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { promptAndExtract } from "@makina/core/promptTurn.ts"
import { finishRoleSession } from "@makina/core/roleFinish.ts"
import { spawnSession } from "@makina/core/roleSpawn.ts"
import { roleMilestone, takeActivityWarnings } from "@makina/core/sessionActivity.ts"
import { isSessionLostError } from "@makina/core/sessionFailure.ts"
import { SessionLostError } from "@makina/core/sessionLostError.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { SessionTurnError } from "@makina/core/sessionTurnError.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"
import { Fake } from "./fakeSessionApi.ts"
import { HTTP_STATUS, setupApi, spawnOptions } from "./sessionsHarness.ts"

describe("session-loss classification", () => {
  test("cyclic cause chains terminate without a stack overflow", () => {
    const self: Record<string, unknown> = { message: "boom" }
    self.cause = self
    const first: Record<string, unknown> = { message: "first" }
    const second: Record<string, unknown> = { message: "second", cause: first }
    first.cause = second
    expect(isSessionLostError(self)).toBe(false)
    expect(isSessionLostError(first)).toBe(false)
    const marked: Record<string, unknown> = { message: "outer" }
    marked.cause = { _tag: "SessionNotFoundError", cause: marked }
    expect(isSessionLostError(marked)).toBe(true)
  })

  test("a deeply nested acyclic marker is still found", () => {
    const depth = 10_000
    let error: unknown = new Error("Session.NotFoundError: deleted")
    for (let index = 0; index < depth; index += 1) {
      error = { message: `wrap ${index}`, cause: error }
    }
    expect(isSessionLostError(error)).toBe(true)
  })

  test("only sentences about the session itself are free-text session loss", () => {
    for (const message of [
      "Session not found: ses_1",
      "session ses_1 not found",
      "Session was not found",
      "session ses_1 was deleted",
      "Session no longer exists",
      "Session.NotFoundError: ses_1",
    ]) {
      expect(isSessionLostError(new Error(message))).toBe(true)
    }
    expect(isSessionLostError({ _tag: "SessionNotFoundError" })).toBe(true)
    for (const value of [
      { message: "session.failed: Model not found: x/y" },
      new Error("Session ses_1: model x not found"),
      { status: 404, message: "session prompt failed: file not found" },
      new Error("session prompt failed: file does not exist"),
      new Error("Agent not found for session"),
      new Error("tool browser_open failed: upstream SessionNotFoundError for remote tab"),
      { name: "ToolError", message: "remote Session.NotFound while opening tab" },
      { _tag: "UpstreamSessionNotFoundError" },
      { code: "SessionNotFoundError: remote tab" },
    ]) {
      expect(isSessionLostError(value)).toBe(false)
    }
  })

  test("a permanent 404 that merely mentions a session is a terminal turn failure", async () => {
    const api = new Fake()
    api.prompt = () =>
      Promise.reject({ status: 404, message: "session prompt failed: file not found" })
    const failure = await promptAndExtract(api, "s1", "do a thing", {
      retries: 3,
      backoffMs: 1,
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SessionTurnError)
    expect(failure).not.toBeInstanceOf(SessionLostError)
    expect((failure as Error).message).toBe(
      "session.failed (HTTP 404): session prompt failed: file not found",
    )
  })
})

describe("host error diagnostics", () => {
  test("exhausted transient retries keep a tagged provider failure's status and message", async () => {
    const api = new Fake()
    api.prompt = () =>
      Promise.reject({ status: HTTP_STATUS.unavailable, message: "unavailable", body: "secret" })
    const failure = (await promptAndExtract(api, "s1", "do a thing", {
      retries: 1,
      backoffMs: 1,
    }).catch((error: unknown) => error)) as Error
    expect(failure.message).toBe(
      "session failed after 1 transient retries: session.failed (HTTP 503): unavailable",
    )
    expect(failure.message).not.toContain("[object Object]")
    expect(failure.message).not.toContain("secret")
  })

  test("activity warnings and interruption failures format tagged host objects", async () => {
    const api = {
      modelGrammar: OPENCODE_MODEL_GRAMMAR,
      synthetic: () => Promise.reject({ type: "provider.overloaded", message: "busy" }),
      interrupt: () => Promise.reject({ status: HTTP_STATUS.unavailable, message: "down" }),
    } as unknown as SessionApi
    await roleMilestone(api, "parent", "started")
    expect(takeActivityWarnings(api, "parent")).toEqual(["provider.overloaded: busy"])
    await expect(finishRoleSession(api, "parent", "child")).rejects.toThrow(
      "cannot confirm interruption of a role session: session.failed (HTTP 503): down",
    )
  })
})

describe("prompt retry backoff", () => {
  test("doubles per retry and stops growing at the cap", () => {
    const backoffMs = 1000
    expect(doublingBackoffMs(backoffMs, 1)).toBe(backoffMs)
    expect(doublingBackoffMs(backoffMs, 2)).toBe(backoffMs * 2)
    const lastRetry = 10
    expect(doublingBackoffMs(backoffMs, lastRetry)).toBe(RETRY_BACKOFF_CEILING_MS)
    const overflowingRetry = 40
    expect(doublingBackoffMs(backoffMs, overflowingRetry)).toBe(RETRY_BACKOFF_CEILING_MS)
  })
})

test("a failed removal is reported alongside, never instead of, the setup error", async () => {
  const cleared: string[] = []
  const failure = (await spawnSession(
    setupApi({
      remove: () => Promise.reject(new Error("remove timed out")),
      clearEnvironment: ({ sessionID }: { [SESSION_ID_FIELD]: string }) => {
        cleared.push(sessionID)
        return Promise.resolve()
      },
    }),
    spawnOptions,
  ).catch((error: unknown) => error)) as AggregateError
  // The environment is still disposed after the removal failure.
  expect(cleared).toEqual(["child"])
  expect(failure).toBeInstanceOf(AggregateError)
  expect(failure.message).toContain("did not move to /wt")
  expect((failure.cause as Error).message).toContain("did not move to /wt")
  expect(failure.errors.map((error: Error) => error.message)).toEqual([
    "refused: role child child did not move to /wt",
    "remove timed out",
  ])
})

test("an environment disposal failure cannot mask the setup error", async () => {
  const failure = (await spawnSession(
    setupApi({ clearEnvironment: () => Promise.reject(new Error("clear failed")) }),
    spawnOptions,
  ).catch((error: unknown) => error)) as AggregateError
  expect(failure.message).toContain("did not move to /wt")
  expect(failure.errors.at(-1)).toMatchObject({ message: "clear failed" })
})

test("setup session loss stays detectable when removal also fails", async () => {
  const failure = await spawnSession(
    setupApi({
      get: (input: { [SESSION_ID_FIELD]: string }) => {
        if (input.sessionID === "child") {
          return Promise.reject(new Error("Session.NotFoundError: child deleted"))
        }
        return Promise.resolve({})
      },
      remove: () => Promise.reject(new Error("remove timed out")),
    }),
    spawnOptions,
  ).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(AggregateError)
  expect(isSessionLostError(failure)).toBe(true)
})

test("a clean cleanup rethrows the setup session loss unchanged", async () => {
  const failure = await spawnSession(
    setupApi({
      get: (input: { [SESSION_ID_FIELD]: string }) => {
        if (input.sessionID === "child") {
          return Promise.reject(new Error("Session.NotFoundError: child deleted"))
        }
        return Promise.resolve({})
      },
      remove: () => Promise.reject(new Error("Session.NotFoundError: already gone")),
    }),
    spawnOptions,
  ).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(SessionLostError)
  // The move step's host loss is wrapped once, by spawnSession, keeping the host diagnostic as cause.
  expect((failure as Error).message).toBe("a role session disappeared during setup")
  expect((failure as Error).cause).toMatchObject({
    message: "Session.NotFoundError: child deleted",
  })
})
