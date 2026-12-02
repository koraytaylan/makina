import { describe, expect, test } from "bun:test"
import { configuredModelRefusal } from "@makina/core/feasibilityModels.ts"
import { finishRoleSession } from "@makina/core/roleFinish.ts"
import { resolveRoleModels, selectedSessionModel } from "@makina/core/roleModels.ts"
import { spawnSession } from "@makina/core/roleSpawn.ts"
import type { ModelGrammar, SessionSpec } from "@makina/core/sessionShapes.ts"
import type { SessionApi, SpawnOptions } from "@makina/core/sessions.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"

/** The session-id field the host API names in camelCase, held as a name so it is not a property key. */
const SESSION_ID_KEY = "sessionID"
/** The parent-id field the host API names in camelCase, held as a name so it is not a property key. */
const PARENT_ID_KEY = "parentID"

/** References the strict test grammar accepts: `ok/<model>`. */
const STRICT_REFERENCE = /^ok\/[a-z]+$/u

/** A host grammar that accepts only `ok/<model>` references, with wording distinct from OpenCode's. */
const STRICT_GRAMMAR: ModelGrammar = {
  accepts: (reference) => STRICT_REFERENCE.test(reference),
  invalid: (label, value) => `refused: ${label} "${value}" is not an ok/<model> reference`,
  unavailable: (role, value) => `refused: test models.${role} = "${value}" is gone`,
}

/** Records every host call so a refusal can be shown to have mutated nothing. */
interface Recorder {
  created: SessionSpec[]
  removed: string[]
  environments: string[]
  operations: string[]
}

function recordingSessionHost(
  overrides: Partial<SessionApi> & { reportedDirectory?: string } = {},
): {
  api: SessionApi
  recorder: Recorder
} {
  const recorder: Recorder = { created: [], removed: [], environments: [], operations: [] }
  const { reportedDirectory = "/wt", ...rest } = overrides
  const api = {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    create: (spec: SessionSpec) => {
      recorder.operations.push("create")
      recorder.created.push(spec)
      return Promise.resolve({ id: `child-${recorder.created.length}` })
    },
    get: () => Promise.resolve({ id: "parent", directory: reportedDirectory, model: undefined }),
    remove: (input: { [SESSION_ID_KEY]: string }) => {
      recorder.removed.push(input[SESSION_ID_KEY])
      return Promise.resolve()
    },
    interrupt: () => Promise.resolve(undefined),
    environment: (input: { [SESSION_ID_KEY]: string }) => {
      recorder.environments.push(input[SESSION_ID_KEY])
      return Promise.resolve()
    },
    ...rest,
  } as unknown as SessionApi
  return { api, recorder }
}

/** Bound for a test that runs the real role environment, which resolves the login-shell PATH. */
const ENVIRONMENT_TEST_TIMEOUT_MS = 30_000

const SPAWN: SpawnOptions = {
  [PARENT_ID_KEY]: "parent",
  title: "developer",
  directory: "/wt",
  permissions: [],
  model: "ok/alpha",
}

/** The host-side effects a refused spawn must leave empty: created, removed and environment-bound sessions. */
function mutations(recorder: Recorder): [string[], string[], string[]] {
  return [recorder.created.map((spec) => spec.title), recorder.removed, recorder.environments]
}

describe("role spawn placement", () => {
  test("a host with neither move nor bindsCheckoutAtCreate is refused before any session is created", async () => {
    const { api, recorder } = recordingSessionHost({ modelGrammar: STRICT_GRAMMAR })
    await expect(spawnSession(api, SPAWN)).rejects.toThrow(
      "refused: host cannot move role children into their worktrees",
    )
    expect(mutations(recorder)).toEqual([[], [], []])
  })

  test("a model the host grammar rejects is refused before any session is created", async () => {
    const { api, recorder } = recordingSessionHost({
      modelGrammar: STRICT_GRAMMAR,
      bindsCheckoutAtCreate: true,
    })
    await expect(spawnSession(api, { ...SPAWN, model: "bad-model" })).rejects.toThrow(
      'refused: role model "bad-model" is not an ok/<model> reference',
    )
    expect(mutations(recorder)).toEqual([[], [], []])
  })

  test("a checkout-binding host whose session reports another directory is refused, and the child is removed", async () => {
    const { api, recorder } = recordingSessionHost({
      bindsCheckoutAtCreate: true,
      reportedDirectory: "/elsewhere",
    })
    const failure = await spawnSession(api, SPAWN).then(
      () => undefined,
      (error: unknown) => error as Error,
    )
    expect(failure?.message).toContain("refused: role child child-1 did not move to /wt")
    expect(recorder.created).toHaveLength(1)
    expect(recorder.removed).toEqual(["child-1"])
    expect(recorder.environments).toEqual([])
  })

  test(
    "a checkout-binding host reporting the requested directory admits the child without a move",
    async () => {
      const { api, recorder } = recordingSessionHost({ bindsCheckoutAtCreate: true })
      const id = await spawnSession(api, SPAWN)
      expect(id).toBe("child-1")
      expect(recorder.created[0]).toMatchObject({
        directory: "/wt",
        model: "ok/alpha",
        parentId: "parent",
      })
      expect(recorder.environments).toEqual(["child-1"])
      await finishRoleSession(api, "parent", id)
    },
    ENVIRONMENT_TEST_TIMEOUT_MS,
  )
})

describe("main-chat and role model refusals", () => {
  test("a main-chat selection with no model is refused rather than falling back to a default", async () => {
    const { api } = recordingSessionHost({ modelGrammar: STRICT_GRAMMAR })
    await expect(selectedSessionModel(api, "parent")).rejects.toThrow(
      "refused: select a model in the main chat; unset Makina roles inherit that selection",
    )
  })

  test("a main-chat selection the host grammar rejects names the host's accepted form", async () => {
    const { api } = recordingSessionHost({
      modelGrammar: STRICT_GRAMMAR,
      get: () => Promise.resolve({ id: "parent", directory: "/wt", model: "anthropic/x" }),
    })
    await expect(selectedSessionModel(api, "parent")).rejects.toThrow(
      'refused: the main chat\'s selected model "anthropic/x" is not an ok/<model> reference; select a valid model in the main chat',
    )
  })

  test("a configured role model the host lacks is refused with the host's own wording and no fallback", async () => {
    const { api } = recordingSessionHost({
      modelGrammar: STRICT_GRAMMAR,
      get: () => Promise.resolve({ id: "parent", directory: "/wt", model: "ok/alpha" }),
    })
    await expect(
      resolveRoleModels({
        api,
        sessionId: "parent",
        roles: ["developer"],
        overrides: { developer: "ok/gone" },
        available: () => Promise.resolve(false),
      }),
    ).rejects.toThrow(configuredModelRefusal("developer", "ok/gone", STRICT_GRAMMAR))
  })

  test("the OpenCode grammar keeps its own refusal wording for a configured model it lacks", () => {
    expect(configuredModelRefusal("reviewer", "test/missing", OPENCODE_MODEL_GRAMMAR)).toBe(
      'refused: factory.toml models.reviewer = "test/missing" is not an available model in this opencode — fix or remove it; the factory never substitutes a model on its own',
    )
  })
})
