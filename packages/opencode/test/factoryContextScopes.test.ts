import { expect, test } from "bun:test"
import { MAX_SCOPE_SESSION_RESTARTS, runArchitectScope } from "@makina/core/factoryArchitect.ts"
import { developerRules } from "@makina/core/factoryRoles.ts"
import { concurrentFailure, IntegrationReviewStoppedError } from "@makina/core/factoryStop.ts"
import { SessionNoReplyError } from "@makina/core/sessionNoReplyError.ts"
import { SessionTurnError } from "@makina/core/sessionTurnError.ts"
import { taskFixture } from "@makina/core/test/planFixture.ts"
import type { Plan } from "@makina/core/types.ts"
import { scopeDeps, scriptedScope } from "./factoryContextSupport.ts"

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
