import { PARENT_ID_KEY } from "@makina/core/externalKeys.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"

export const SHORT_TURN_TIMEOUT_MS = 20

export const HEARTBEAT_QUEUE_MS = 50

export const HTTP_STATUS = {
  badRequest: 400,
  unauthorized: 401,
  payloadTooLarge: 413,
  requestTimeout: 408,
  rateLimited: 429,
  unavailable: 503,
}

export const CONTEXT_ERROR = {
  type: "provider.invalid-request",
  status: 400,
  message: "The prompt is too long: 2285846, model maximum context length: 1048576",
  response: { body: "do-not-echo-sensitive-response-body" },
}

/** Spawn options shared by the setup-failure tests. */
export const spawnOptions = {
  [PARENT_ID_KEY]: "parent",
  title: "developer",
  directory: "/wt",
  permissions: [],
  model: "test/model",
}

/** A fake host whose child never reaches `/wt`, with per-test capability overrides. */
export const setupApi = (overrides: Record<string, unknown>): SessionApi =>
  ({
    create: () => Promise.resolve({ id: "child" }),
    move: () => Promise.resolve(),
    wait: () => Promise.resolve(),
    get: () => Promise.resolve({ directory: "/parent" }),
    interrupt: () => Promise.resolve(),
    environment: () => Promise.resolve(),
    remove: () => Promise.resolve(),
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    ...overrides,
  }) as unknown as SessionApi
