import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadCheckpoint, slugDir } from "../src/checkpoint.ts"
import { errorMessage } from "../src/errorMessage.ts"
import {
  clearRunActivity,
  compactFindings,
  type FactoryDeps,
  finishAfterTurn,
  IntegrationReviewStoppedError,
  implementingArchitectRules,
  interruptedCause,
  isRecoverableRoleSession,
  PRIOR_FINDING_NOTE_LIMIT,
  persistStop,
  promptVerdictWithFormatRetry,
  repairFactoryPlanRecord,
  resolvedOrchestratorModel,
  roleSessionLossLabel,
  roleTurnOptions,
  settled,
  stopCause,
  writeRunActivity,
} from "../src/factoryContext.ts"
import { type FactoryActivity, readFactoryActivity } from "../src/progress.ts"
import { parentAbortCause } from "../src/runControl.ts"
import { type SessionApi, SessionLostError, SessionNoReplyError } from "../src/sessions.ts"
import type { Checkpoint, FactoryConfig } from "../src/types.ts"
import { READ_ONLY_ARCHITECT_DENIED_ACTIONS, readOnlyArchitectRules } from "../src/verification.ts"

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
  // A reason-less abort is worded exactly as an abort before admission is.
  expect(causeFor(new Error(""))).toBe(interruptedCause(parentAbortCause(undefined)))
})

test("the pinned orchestrator model is returned unchanged", () => {
  expect(resolvedOrchestratorModel({ orchestratorModel: "test/orchestrator-model#high" })).toBe(
    "test/orchestrator-model#high",
  )
})

test("an unresolved orchestrator model refuses instead of passing an empty reference", () => {
  const refusal =
    "refused: the orchestrator model was not resolved before dispatch; a role never falls back to a catalog default"
  expect(() => resolvedOrchestratorModel({})).toThrow(refusal)
  expect(() => resolvedOrchestratorModel({ orchestratorModel: "" })).toThrow(refusal)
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
    ].map((action) => ({ action, resource: "*", effect: "deny" as const })),
  )
  expect(READ_ONLY_ARCHITECT_DENIED_ACTIONS).toHaveLength(rules.length - 1)
})

test("implementing architects keep edit authority but never start nested lifecycle runs", () => {
  expect(implementingArchitectRules()).toEqual([
    { action: "*", resource: "*", effect: "allow" },
    ...["makina_implement", "makina_repair", "makina_repair_feedback", "makina_plan"].map(
      (action) => ({ action, resource: "*", effect: "deny" as const }),
    ),
  ])
})

test("a lost role session is worded by how the host lost it", () => {
  expect(roleSessionLossLabel(new SessionNoReplyError("silent"))).toBe(
    "produced no assistant reply",
  )
  expect(roleSessionLossLabel(new SessionLostError("gone"))).toBe("disappeared")
})

test("a persisted stop names its actual cause with the suffix and saves the stopped phase", async () => {
  const root = await mkdtemp(join(tmpdir(), "makina-persist-stop-"))
  try {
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
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a plan-record repair failure names its cause and the preserved plan branch", async () => {
  const root = await mkdtemp(join(tmpdir(), "makina-record-repair-"))
  try {
    // An approved revision that does not exist cannot be inspected, so repair fails.
    const missing = "0000000000000000000000000000000000000000"
    await Bun.$`git init -q -b main && git -c user.email=t@e.invalid -c user.name=test commit -q --allow-empty -m "chore: base"`
      .cwd(root)
      .quiet()
    const deps = {
      root,
      plan: { slug: "record-repair", relPath: "docs/plans/record-repair" },
      log: () => undefined,
    } as unknown as FactoryDeps
    const checkpoint = {
      base: missing,
      planBranch: "plan/record-repair",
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
  } finally {
    await rm(root, { recursive: true, force: true })
  }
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
  const root = await mkdtemp(join(tmpdir(), "makina-activity-order-"))
  try {
    const owner = { root, plan: { slug: "0001-plan" } } as unknown as FactoryDeps
    // A detached reporter snapshot is still in flight when the awaited publication is issued.
    const detached = writeRunActivity(
      owner,
      activitySnapshot("x".repeat(LARGE_LABEL_CHARACTERS), 1),
    )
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
  } finally {
    await rm(root, { recursive: true, force: true })
  }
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
  const turns: unknown[] = []
  return {
    create: () => Promise.resolve({ id: "reviewer" }),
    get: () => Promise.resolve({}),
    remove: () => Promise.resolve(),
    prompt: (input) => {
      prompts.push(input.text)
      turns.push({ id: input.id, type: "user", content: [{ type: "text", text: input.text }] })
      const reply = replies.shift()
      if (reply === undefined) return Promise.reject(new SessionNoReplyError("no scripted reply"))
      turns.push({
        id: `${input.id}-reply`,
        type: "assistant",
        content: [{ type: "text", text: reply }],
      })
      return Promise.resolve({ id: input.id })
    },
    wait: () => Promise.resolve(),
    context: () => Promise.resolve(turns),
  }
}

/** Parse a reply of the form `VERDICT <word>`; anything else is malformed. */
function parseWord(text: string): string | null {
  return text.startsWith("VERDICT ") ? text.slice("VERDICT ".length) : null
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
    expect(result).toBe(verdict === null ? null : verdict.toUpperCase())
    expect(announced).toEqual(verdict === null ? [] : [verdict])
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
    interrupt: () =>
      confirm ? Promise.resolve({}) : Promise.reject(new Error("host interrupt rejected")),
  } as unknown as SessionApi
  return { untracked, deps: { api, untrackSession: (id: string) => untracked.push(id) } }
}

test("a confirmed finish after a turn leaves the turn's outcome to its caller", async () => {
  const { deps, untracked } = finishDeps(true)
  await finishAfterTurn(deps, "parent", "role", { error: new Error("turn failed") })
  await finishAfterTurn(deps, "parent", "role", { value: "report" })
  expect(untracked).toEqual(["role", "role"])
})

test("an unconfirmed finish after a successful turn rethrows the cleanup failure unchanged", async () => {
  const { deps, untracked } = finishDeps(false)
  const failure = await finishAfterTurn(deps, "parent", "role", { value: "report" }).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).not.toBeInstanceOf(AggregateError)
  expect(errorMessage(failure)).toContain("host interrupt rejected")
  expect(untracked).toEqual(["role"])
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
