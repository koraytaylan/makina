import { expect, test } from "bun:test"
import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, planBranchName, slugDir } from "../src/checkpoint.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { clearRunActivity, writeRunActivity } from "../src/factoryActivity.ts"
import { MAX_SCOPE_SESSION_RESTARTS, runArchitectScope } from "../src/factoryArchitect.ts"
import { repairFactoryPlanRecord, resolvedRoleModel } from "../src/factoryContext.ts"
import { compactFindings, PRIOR_FINDING_NOTE_LIMIT } from "../src/factoryFindings.ts"
import {
  finishAfterTurn,
  isRecoverableRoleSession,
  promptVerdictWithFormatRetry,
  roleSessionLossLabel,
  roleTurnOptions,
  settled,
} from "../src/factoryRoleSessions.ts"
import { developerRules, implementingArchitectRules } from "../src/factoryRoles.ts"
import {
  concurrentFailure,
  IntegrationReviewStoppedError,
  interruptedCause,
  persistStop,
  stopCause,
} from "../src/factoryStop.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
import { gitOk } from "../src/git.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/opencode/modelGrammar.ts"
import { type FactoryActivity, readFactoryActivity } from "../src/progress.ts"
import { parentAbortCause } from "../src/runControl.ts"
import { SessionLostError } from "../src/sessionLostError.ts"
import { SessionNoReplyError } from "../src/sessionNoReplyError.ts"
import type { TranscriptMessage } from "../src/sessionShapes.ts"
import type { SessionApi } from "../src/sessions.ts"
import { SessionTurnError } from "../src/sessionTurnError.ts"
import type { Checkpoint, FactoryConfig, Plan } from "../src/types.ts"
import { READ_ONLY_ARCHITECT_DENIED_ACTIONS, readOnlyArchitectRules } from "../src/verification.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { architectScopeDeps, taskFixture } from "./planFixture.ts"
import { retainingSessionApi } from "./sessionApi.ts"

const scratch = scratchDirectories("makina-factory-context-")

test("an interrupted stop cause is the exact prefixed abort reason", () => {
  expect(interruptedCause("plugin unloaded")).toBe("interrupted: plugin unloaded")
})

test("an aborted run's stop cause uses the shared abort-reason wording", () => {
  const causeFor = (reason: unknown): string => {
    const controller = new AbortController()
    controller.abort(reason)
    return stopCause({ signal: controller.signal } as FactoryDeps)
  }
  const marker = "stop requested from the dashboard"
  expect(causeFor(new Error(marker))).toBe(marker)
  expect(causeFor(marker)).toBe(marker)
  expect(causeFor(new Error("plugin unloaded"))).toBe("interrupted: plugin unloaded")
  expect(causeFor("plugin unloaded")).toBe("interrupted: plugin unloaded")
  // An unusable reason is worded exactly as an abort before admission is.
  expect(causeFor({})).toBe(interruptedCause(parentAbortCause({})))
})

test("the pinned orchestrator model is returned unchanged", () => {
  const config = { models: { orchestrator: "test/orchestrator-model#high" } } as FactoryConfig
  expect(resolvedRoleModel(config, "orchestrator")).toBe("test/orchestrator-model#high")
})

test("an unresolved orchestrator model refuses instead of passing an empty reference", () => {
  const refusal =
    "refused: the orchestrator model was not resolved before dispatch; a role never falls back to a catalog default"
  expect(() => resolvedRoleModel({ models: {} } as FactoryConfig, "orchestrator")).toThrow(refusal)
  expect(() =>
    resolvedRoleModel({ models: { orchestrator: "" } } as FactoryConfig, "orchestrator"),
  ).toThrow(refusal)
})

test("role turn options carry the configured retry policy and exactly the given signal", () => {
  const deps = { config: { agentRetries: 2, agentRetryBackoffMs: 50 } as FactoryConfig }
  const controller = new AbortController()
  expect(roleTurnOptions(deps, controller.signal)).toEqual({
    retries: 2,
    backoffMs: 50,
    signal: controller.signal,
  })
  // An absent scope signal must stay absent rather than fall back to another source.
  expect(roleTurnOptions(deps, undefined).signal).toBeUndefined()
})

test("read-only architects keep verification authority but every side effect is denied after it", () => {
  const rules = readOnlyArchitectRules()
  expect(rules[0]).toEqual({ action: "*", resource: "*", effect: "allow" })
  // Later rules override the allow-all, so each denial must follow it.
  expect(rules.slice(1)).toEqual(
    [
      "edit",
      "subagent",
      "makina_implement",
      "makina_repair",
      "makina_repair_feedback",
      "makina_task",
      "makina_plan",
      "makina_config",
    ]
      .map((action) => ({ action, resource: "*", effect: "deny" as const }))
      // Last of all, nothing outside the reviewed checkout is reached.
      .concat([{ action: "external_directory", resource: "*", effect: "deny" }]),
  )
  expect(READ_ONLY_ARCHITECT_DENIED_ACTIONS).toHaveLength(rules.length - 2)
})

test("implementing architects keep edit authority but never start nested lifecycle runs", () => {
  expect(implementingArchitectRules()).toEqual([
    { action: "*", resource: "*", effect: "allow" },
    ...["makina_implement", "makina_repair", "makina_repair_feedback", "makina_plan"].map(
      (action) => ({ action, resource: "*", effect: "deny" as const }),
    ),
    { action: "external_directory", resource: "*", effect: "deny" },
  ])
})

test("a lost role session is worded by how the host lost it", () => {
  expect(roleSessionLossLabel(new SessionNoReplyError("silent"))).toBe(
    "produced no assistant reply",
  )
  expect(roleSessionLossLabel(new SessionLostError("gone"))).toBe("disappeared")
})

test("a persisted stop names its actual cause with the suffix and saves the stopped phase", async () => {
  const root = await scratch()
  const controller = new AbortController()
  controller.abort(new Error("tool call cancelled"))
  const deps = {
    root,
    plan: { slug: "persist-stop" },
    signal: controller.signal,
  } as unknown as FactoryDeps
  const checkpoint: Checkpoint = {
    slug: "persist-stop",
    planDir: "plans/persist-stop",
    baseBranch: "main",
    base: "0000000000000000000000000000000000000000",
    phase: "running",
    planBranch: "makina/persist-stop",
    integrationWorktree: join(root, "integration"),
    startedAt: 1,
    updatedAt: 1,
    tasks: {},
  }
  const cause = await persistStop(deps, checkpoint, "; concurrent failure: boom")
  expect(cause).toBe("interrupted: tool call cancelled; concurrent failure: boom")
  expect(cause).toStartWith(interruptedCause("tool call cancelled"))
  expect(checkpoint.phase).toBe("stopped")
  expect(checkpoint.stopReason).toBe(cause)
  const saved = await loadCheckpoint(root, "persist-stop")
  expect(saved?.phase).toBe("stopped")
  expect(saved?.stopReason).toBe(cause)
})

test("a plan-record repair failure names its cause and the preserved plan branch", async () => {
  const root = await scratch()
  // An approved revision that does not exist cannot be inspected, so repair fails.
  const missing = "0000000000000000000000000000000000000000"
  await initTestRepository(root)
  await gitOk(root, ["commit", "-q", "--allow-empty", "-m", "chore: base"])
  const deps = {
    root,
    plan: { slug: "record-repair", relPath: "docs/plans/record-repair" },
    log: () => undefined,
  } as unknown as FactoryDeps
  const checkpoint = {
    base: missing,
    planBranch: planBranchName("record-repair"),
    tasks: {},
  } as unknown as Checkpoint
  const failure = await repairFactoryPlanRecord(deps, checkpoint, root).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(Error)
  const { message, cause } = failure as Error
  expect(message).toStartWith("failed: automatic plan-record repair failed: ")
  expect(message).toEndWith(" — the plan branch plan/record-repair is preserved")
  expect(cause).toBeInstanceOf(Error)
  expect(message).toContain((cause as Error).message)
})

/** Units of work in each test activity snapshot. */
const ACTIVITY_UNITS = 3

/** A label large enough that its atomic write finishes well after a small one issued later. */
const LARGE_LABEL_CHARACTERS = 8_000_000

function activitySnapshot(label: string, completed: number): FactoryActivity {
  return {
    stage: "review",
    label,
    completed,
    total: ACTIVITY_UNITS,
    startedAt: 1,
    updatedAt: completed,
    lastProgressAt: completed,
  }
}

test("overlapping activity updates apply in issue order, so a slow earlier snapshot never wins", async () => {
  const root = await scratch()
  const owner = { root, plan: { slug: "0001-plan" } } as unknown as FactoryDeps
  // A detached reporter snapshot is still in flight when the awaited publication is issued.
  const detached = writeRunActivity(owner, activitySnapshot("x".repeat(LARGE_LABEL_CHARACTERS), 1))
  const latest = activitySnapshot("final batch", 2)
  await writeRunActivity(owner, latest)
  await detached
  expect(await readFactoryActivity(root, "0001-plan")).toEqual(latest)
  // A failed update rejects only its caller; the queue keeps applying later updates.
  const activityPath = join(slugDir(root, "0001-plan"), "activity.json")
  await rm(activityPath)
  await mkdir(activityPath)
  await expect(writeRunActivity(owner, latest)).rejects.toThrow()
  await rm(activityPath, { recursive: true })
  const cleared = clearRunActivity(owner)
  const stale = writeRunActivity(owner, activitySnapshot("after clear", ACTIVITY_UNITS))
  await Promise.all([cleared, stale])
  expect((await readFactoryActivity(root, "0001-plan"))?.label).toBe("after clear")
  await clearRunActivity(owner)
  expect(await readFactoryActivity(root, "0001-plan")).toBeUndefined()
})

test("an integration stop names itself in logs and persisted failure reasons", () => {
  const stopped = new IntegrationReviewStoppedError()
  expect(stopped).toBeInstanceOf(Error)
  expect(stopped.name).toBe("IntegrationReviewStoppedError")
  expect(errorMessage(stopped)).toBe("integration work stopped: a run stop was requested")
  expect(new IntegrationReviewStoppedError("custom stop").message).toBe("custom stop")
})

/** A session API whose single conversation answers each prompt with the next scripted reply. */
function scriptedReplies(replies: string[], prompts: string[]): SessionApi {
  const turns: TranscriptMessage[] = []
  return {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    create: () => Promise.resolve({ id: "reviewer" }),
    get: ({ sessionID }) =>
      Promise.resolve({ id: sessionID, directory: undefined, model: undefined }),
    remove: () => Promise.resolve(),
    prompt: (input) => {
      prompts.push(input.text)
      turns.push({ id: input.id ?? "", type: "user", text: input.text })
      const reply = replies.shift()
      if (reply === undefined) {
        return Promise.reject(new SessionNoReplyError("no scripted reply"))
      }
      turns.push({ id: `${input.id}-reply`, type: "assistant", text: reply, finish: "stop" })
      return Promise.resolve({ id: input.id })
    },
    wait: () => Promise.resolve(),
    context: () => Promise.resolve(turns),
  }
}

/** Parse a reply of the form `VERDICT <word>`; anything else is malformed. */
function parseWord(text: string): string | null {
  if (text.startsWith("VERDICT ")) {
    return text.slice("VERDICT ".length)
  }
  return null
}

test.each([
  { replies: ["VERDICT first"], prompts: ["packet"], verdict: "first" },
  { replies: ["malformed", "VERDICT retried"], prompts: ["packet", "retry"], verdict: "retried" },
  { replies: ["malformed", "still malformed"], prompts: ["packet", "retry"], verdict: null },
])(
  "a verdict turn retries the format once and announces only a parsed verdict ($verdict)",
  async ({ replies, prompts, verdict }) => {
    const sent: string[] = []
    const announced: string[] = []
    const result = await promptVerdictWithFormatRetry(
      scriptedReplies([...replies], sent),
      "reviewer",
      {
        packet: "packet",
        retryPacket: "retry",
        options: { retries: 0, backoffMs: 0 },
        parse: parseWord,
        announce: (word) => {
          announced.push(word)
          return Promise.resolve(word.toUpperCase())
        },
      },
    )
    expect(sent).toEqual([...prompts])
    expect(result).toBe(verdict?.toUpperCase() ?? null)
    expect(announced).toEqual([verdict].filter((value) => value !== null))
  },
)

test("a verdict turn propagates a missing reply instead of retrying the format", async () => {
  const sent: string[] = []
  const failure = promptVerdictWithFormatRetry(scriptedReplies([], sent), "reviewer", {
    packet: "packet",
    retryPacket: "retry",
    options: { retries: 0, backoffMs: 0 },
    parse: parseWord,
    announce: (word) => Promise.resolve(word),
  })
  await expect(failure).rejects.toBeInstanceOf(SessionNoReplyError)
  expect(sent).toEqual(["packet"])
})

/** A lone UTF-16 surrogate: a high half not followed by a low half, or a low half not preceded by a high half. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

test("a compacted astral note keeps whole code points and fits its limit with the marker", () => {
  // Every astral character is two code units, so an even cut point would split one without care.
  const note = "😀".repeat(PRIOR_FINDING_NOTE_LIMIT)
  const [compacted] = compactFindings([{ title: "t", severity: "major", note }])
  const kept = compacted?.note ?? ""
  expect(kept.length).toBeLessThanOrEqual(PRIOR_FINDING_NOTE_LIMIT)
  expect(LONE_SURROGATE.test(kept)).toBe(false)
  expect(kept).toEndWith("…")
  expect(kept.slice(0, -1)).toBe("😀".repeat((PRIOR_FINDING_NOTE_LIMIT - 2) / 2))
})

test("a compacted note drops an astral character straddling the cut and keeps one ending on it", () => {
  const cut = PRIOR_FINDING_NOTE_LIMIT - 1
  // The pair occupies code units cut - 1 and cut, so the cut would leave its high half alone.
  const straddling = `${"x".repeat(cut - 1)}😀tail`
  // Shifted one unit left, the same pair ends exactly at the cut and is kept whole.
  const ending = `${"x".repeat(cut - 2)}😀tail`
  const [dropped, kept] = compactFindings([
    { title: "a", severity: "major", note: straddling },
    { title: "b", severity: "major", note: ending },
  ])
  expect(dropped?.note).toBe(`${"x".repeat(cut - 1)}…`)
  expect(kept?.note).toBe(`${"x".repeat(cut - 2)}😀…`)
  expect(kept?.note?.length).toBe(PRIOR_FINDING_NOTE_LIMIT)
})

test("a compacted ASCII note uses the whole limit and a note within it is kept unchanged", () => {
  const long = "x".repeat(PRIOR_FINDING_NOTE_LIMIT + 1)
  const exact = "y".repeat(PRIOR_FINDING_NOTE_LIMIT)
  const [cut, kept] = compactFindings([
    { title: "a", severity: "major", note: long },
    { title: "b", severity: "minor", note: exact },
  ])
  expect(cut?.note).toBe(`${"x".repeat(PRIOR_FINDING_NOTE_LIMIT - 1)}…`)
  expect(kept?.note).toBe(exact)
})

test("settled captures a value, and a rejection as data even when the rejection is undefined", async () => {
  expect(await settled(Promise.resolve("ready"))).toEqual({ value: "ready" })
  const rejected = await settled(Promise.reject(undefined))
  expect("error" in rejected).toBe(true)
  expect("value" in rejected).toBe(false)
})

/** A tracked-session dependency whose host interrupt confirms or rejects every finish. */
function finishDeps(confirm: boolean) {
  const untracked: string[] = []
  const api = {
    interrupt: () => {
      if (confirm) {
        return Promise.resolve({})
      }
      return Promise.reject(new Error("host interrupt rejected"))
    },
  } as unknown as SessionApi
  return { untracked, deps: { api, untrackSession: (id: string) => untracked.push(id) } }
}

test("a confirmed finish after a turn leaves the turn's outcome to its caller", async () => {
  const { deps, untracked } = finishDeps(true)
  await finishAfterTurn(deps, "parent", "role", { error: new Error("turn failed") })
  await finishAfterTurn(deps, "parent", "role", { value: "report" })
  expect(untracked).toEqual(["role", "role"])
})

test("an unconfirmed finish after a successful turn rethrows the cleanup failure and stays tracked", async () => {
  const { deps, untracked } = finishDeps(false)
  const failure = await finishAfterTurn(deps, "parent", "role", { value: "report" }).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).not.toBeInstanceOf(AggregateError)
  expect(errorMessage(failure)).toContain("host interrupt rejected")
  // A session whose finish is unconfirmed may still run, so a later stop must still interrupt it.
  expect(untracked).toEqual([])
})

test("an unconfirmed finish after a failed turn names both causes without a recoverable cause", async () => {
  const { deps } = finishDeps(false)
  const turnError = new SessionLostError("role session vanished")
  const failure = await finishAfterTurn(deps, "parent", "role", { error: turnError }).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(AggregateError)
  const aggregate = failure as AggregateError
  expect(aggregate.errors[0]).toBe(turnError)
  expect(errorMessage(aggregate.errors[1])).toContain("host interrupt rejected")
  expect(aggregate.message).toStartWith("role session vanished\nRole cleanup also failed: ")
  expect(aggregate.message).toContain("host interrupt rejected")
  expect(aggregate.cause).toBeUndefined()
  expect(isRecoverableRoleSession(aggregate)).toBe(false)
})

/** A session host that records spawns and interrupts in one ordered event list. */
function scopeApi(directory: string, events: string[]): SessionApi {
  let spawned = 0
  return retainingSessionApi(directory, {
    create: () => {
      spawned += 1
      events.push(`spawn ${spawned}`)
      return Promise.resolve({ id: `architect-${spawned}` })
    },
    prompt: () => Promise.reject(new Error("the scope's turn is caller-supplied")),
    interrupt: (input) => {
      events.push(`finish ${input.sessionID}`)
      return Promise.resolve({})
    },
  })
}

/** Run-scoped dependencies for an architect scope in a fresh, marker-free plan root. */
async function scopeDeps(events: string[], logs: string[], signal?: AbortSignal) {
  const root = await scratch()
  const deps = architectScopeDeps({
    api: scopeApi(root, events),
    root,
    slug: "01-scope",
    relPath: "docs/plans/01-scope",
    logs,
    signal,
  })
  return { root, deps }
}

/** Scope options whose turn replays `outcomes` in order and records every hook in `events`. */
function scriptedScope(root: string, events: string[], outcomes: unknown[]) {
  return {
    signal: undefined as AbortSignal | undefined,
    title: "Architect: scope",
    directory: root,
    permissions: implementingArchitectRules(),
    model: "provider/architect",
    turn: (sessionId: string) => {
      events.push(`turn ${sessionId}`)
      const outcome = outcomes.shift()
      if (outcome instanceof Error) {
        return Promise.reject(outcome)
      }
      return Promise.resolve(String(outcome))
    },
    onSuccess: (value: string) => {
      events.push(`judge ${value}`)
      return Promise.resolve(value.toUpperCase())
    },
    restartable: (error: unknown) => error instanceof SessionNoReplyError,
    restartLog: (_error: unknown, attempt: number) => `restart ${attempt + 1}`,
    beforeRestart: () => {
      events.push("before restart")
      return Promise.resolve()
    },
  }
}

test("an architect scope finishes each session before judging it and restarts only restartable failures", async () => {
  const events: string[] = []
  const logs: string[] = []
  const { root, deps } = await scopeDeps(events, logs)
  const silent = new SessionNoReplyError("no reply")
  const result = await runArchitectScope(
    deps,
    scriptedScope(root, events, [silent, silent, "report"]),
  )
  expect(result).toBe("REPORT")
  expect(events).toEqual([
    "spawn 1",
    "turn architect-1",
    "finish architect-1",
    "before restart",
    "spawn 2",
    "turn architect-2",
    "finish architect-2",
    "before restart",
    "spawn 3",
    "turn architect-3",
    "finish architect-3",
    "judge report",
  ])
  expect(logs).toEqual(["restart 1", "restart 2"])
})

test("an architect scope bounds restarts and maps only the terminal failure", async () => {
  const events: string[] = []
  const logs: string[] = []
  const { root, deps } = await scopeDeps(events, logs)
  const silent = new SessionNoReplyError("no reply")
  const outcomes = Array.from({ length: MAX_SCOPE_SESSION_RESTARTS + 2 }, () => silent)
  const mapped = new Error("mapped terminal failure")
  const failure = await runArchitectScope(deps, {
    ...scriptedScope(root, events, outcomes),
    onTerminal: (error) => {
      let choice: unknown
      if (error === silent) {
        choice = mapped
      } else {
        choice = error
      }
      return Promise.resolve(choice)
    },
  }).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBe(mapped)
  expect(events.filter((event) => event.startsWith("spawn"))).toHaveLength(
    MAX_SCOPE_SESSION_RESTARTS + 1,
  )
  expect(logs).toHaveLength(MAX_SCOPE_SESSION_RESTARTS)
  // A non-restartable failure ends the scope at once and is thrown unchanged without onTerminal.
  events.length = 0
  const fatal = new Error("fatal turn failure")
  const unchanged = await runArchitectScope(deps, scriptedScope(root, events, [fatal])).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(unchanged).toBe(fatal)
  // The same host keeps numbering sessions after the exhausted scope's spawns.
  const next = `architect-${MAX_SCOPE_SESSION_RESTARTS + 2}`
  expect(events).toEqual([
    `spawn ${MAX_SCOPE_SESSION_RESTARTS + 2}`,
    `turn ${next}`,
    `finish ${next}`,
  ])
})

test("a stop observed before an architect scope spawns its session never spawns one", async () => {
  const events: string[] = []
  const run = new AbortController()
  run.abort(new Error("stop requested from the dashboard"))
  const { root, deps } = await scopeDeps(events, [], run.signal)
  // The run's stop surfaces as the integration stop even when the scope signal is live.
  const stopped = runArchitectScope(deps, scriptedScope(root, events, ["report"]))
  await expect(stopped).rejects.toBeInstanceOf(IntegrationReviewStoppedError)
  // An aborted scope signal (a failed sibling scope) rethrows its own reason first.
  const scope = new AbortController()
  const sibling = new Error("sibling scope failed")
  scope.abort(sibling)
  const cancelled = runArchitectScope(deps, {
    ...scriptedScope(root, events, ["report"]),
    signal: scope.signal,
  })
  await expect(cancelled).rejects.toBe(sibling)
  expect(events).toEqual([])
})

test("a developer of a known task may edit only that task's exact touches, never the plan record", () => {
  const plan = {
    slug: "0001-scope",
    relPath: "docs/plans/0001-scope",
    tasks: [],
  } as unknown as Plan
  const task = taskFixture({ touches: ["src/a.ts", "src/b.ts"] })
  const rules = developerRules(plan, task)
  const edits = rules.filter((rule) => rule.action === "edit")
  expect(edits.filter((rule) => rule.effect === "allow").map((rule) => rule.resource)).toEqual([
    "src/a.ts",
    "src/b.ts",
  ])
  expect(edits).toContainEqual({ action: "edit", resource: "*", effect: "deny" })
  expect(edits.at(-1)).toEqual({
    action: "edit",
    resource: "**/docs/plans/0001-scope/**",
    effect: "deny",
  })
  // Last of all, nothing outside the developer's own checkout is reached.
  expect(rules.at(-1)).toEqual({ action: "external_directory", resource: "*", effect: "deny" })
  // Without a task there is no per-file scope, so the plan-level edit allowance stays.
  expect(developerRules(plan).filter((rule) => rule.action === "edit")).toContainEqual({
    action: "edit",
    resource: "*",
    effect: "allow",
  })
})

test("a turn failure is never stop fallout through the provider error it carries", () => {
  const provider = Object.assign(new Error("aborted upstream"), { name: "AbortError" })
  const turn = new SessionTurnError("provider.invalid-request", { cause: provider })
  expect(concurrentFailure(turn, undefined)).toBe("; concurrent failure: provider.invalid-request")
})
