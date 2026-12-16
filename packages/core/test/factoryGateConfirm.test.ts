import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { cardGateRows } from "../src/cardGateAgents.ts"
import { checkoutState } from "../src/checkoutSnapshot.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import { runArchitectScope } from "../src/factoryArchitect.ts"
import { confirmFailures } from "../src/factoryGateConfirm.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
import { runGatesApplyingFixes } from "../src/gateFix.ts"
import { UnrestoredCheckoutError } from "../src/unrestoredCheckoutError.ts"
import { removeFixtures } from "./execution.ts"
import { checkout, gatesDirectories, SHORT_GATE_TIMEOUT_MS } from "./gatesFixtures.ts"
import { within } from "./timing.ts"

const gatesModule = await import("../src/gates.ts")

afterEach(() => removeFixtures(gatesDirectories.splice(0)))

const GATE_CONFIRM_SECONDS = 60

function confirmationDeps(worktree: string): FactoryDeps {
  return {
    root: worktree,
    [INVOKING_SESSION_ID_KEY]: "sess",
    config: { ...parseFactoryConfig(""), gateConfirmSeconds: GATE_CONFIRM_SECONDS },
    api: { synthetic: () => Promise.resolve() },
    log: () => undefined,
  } as unknown as FactoryDeps
}

test("confirmation runs despite a stuck chat notice and cancels it before returning", async () => {
  const worktree = await checkout()
  const deps = confirmationDeps(worktree)
  const held = Promise.withResolvers<void>()
  const states: string[] = []
  const rows = cardGateRows(({ state }) => states.push(state))
  let request: AbortSignal | undefined
  deps.api.synthetic = (_input, options) => {
    request = options?.signal
    return held.promise
  }
  const confirmation = confirmFailures(
    deps,
    [{ name: "lint", command: "true" }],
    [{ passed: false, output: "first failure" }],
    { integrationWorktree: worktree, pass: await checkoutState(worktree), rows },
  )
  try {
    const result = await within(confirmation, "gate confirmation before the host replies")
    expect(result.unstable).toEqual(["lint"])
    expect(states).toEqual(["running", "done"])
    expect(request?.aborted).toBe(true)
  } finally {
    held.resolve()
    await within(confirmation, "confirmation cleanup")
  }
})

test("a refused fix stands on an unchanged checkout even when another failure is confirmed", async () => {
  const worktree = await checkout()
  await mkdir(join(worktree, "out"))
  const pass = await checkoutState(worktree)
  const deps = confirmationDeps(worktree)
  const gates = [
    {
      name: "format",
      command:
        "if test -f out/count; then echo retried >> out/count; else echo first > out/count; exit 1; fi",
      fix: "echo rejected; exit 1",
    },
    { name: "lint", command: "if test -f out/lint; then exit 0; fi; touch out/lint; exit 1" },
  ]
  const { results } = await runGatesApplyingFixes(gates, worktree, deps.log, {
    continueAfterFailure: true,
    rejectCheckoutChanges: true,
  })
  const confirmed = await confirmFailures(deps, gates, results, {
    integrationWorktree: worktree,
    pass,
  })
  expect(confirmed.unstable).toEqual(["lint"])
  expect(confirmed.results[0]).toMatchObject({ passed: false, fixRefused: true })
  expect(confirmed.results[0]?.output).toContain("The approved fix of gate 'format' failed")
  expect(await readFile(join(worktree, "out/count"), "utf8")).toBe("first\n")
})

test.each([
  {
    name: "timeout",
    gate: { command: "sleep 5", timeoutMs: SHORT_GATE_TIMEOUT_MS },
    flags: { timedOut: true, terminated: true },
    diagnostic: "gate timed out after",
  },
  {
    name: "setup failure",
    gate: {
      command: "touch out/unprepared",
      setup: [{ name: "prepare", command: "echo preparation-failed; exit 1" }],
    },
    flags: { preparation: true },
    diagnostic: "preparation-failed",
  },
  {
    name: "signal",
    gate: { command: "kill -TERM $$" },
    flags: { terminated: true },
    diagnostic: "gate process killed by SIGTERM",
  },
])(
  "a confirmation ending in a $name keeps both attempts and leaves the gate inconclusive",
  async ({ gate, flags, diagnostic }) => {
    const worktree = await checkout()
    await mkdir(join(worktree, "out"))
    const confirmed = await confirmFailures(
      confirmationDeps(worktree),
      [{ name: "lint", ...gate, setup: gate.setup?.slice() }],
      [{ passed: false, output: "first failure" }],
      { integrationWorktree: worktree, pass: await checkoutState(worktree) },
    )
    const [result] = confirmed.results
    expect(result).toMatchObject({ passed: false, ...flags })
    expect(result?.output).toContain("first failure")
    expect(result?.output).toContain(diagnostic)
    expect(result?.output).toContain("inconclusive")
    expect(result?.output).not.toContain("failed again")
    expect(confirmed.unstable).toEqual([])
    expect(await readdir(join(worktree, "out"))).toEqual([])
  },
)

test("a terminated gate receives neither its approved fix nor a confirmation", async () => {
  const worktree = await checkout()
  await mkdir(join(worktree, "out"))
  const pass = await checkoutState(worktree)
  const deps = confirmationDeps(worktree)
  const gates = [
    { name: "lint", command: "echo run >> out/count; kill -TERM $$", fix: "touch out/fix" },
  ]
  const sweep = await runGatesApplyingFixes(gates, worktree, deps.log)
  const confirmed = await confirmFailures(deps, gates, sweep.results, {
    integrationWorktree: worktree,
    pass,
  })
  expect(confirmed.results[0]).toMatchObject({ passed: false, terminated: true })
  expect(confirmed.results[0]?.output).toContain("gate process killed by SIGTERM")
  expect(await readFile(join(worktree, "out/count"), "utf8")).toBe("run\n")
  expect(await readdir(join(worktree, "out"))).toEqual(["count"])
})

test("a confirmation that changes the checkout keeps both diagnostics and stops later confirmations", async () => {
  const worktree = await checkout()
  const pass = await checkoutState(worktree)
  await mkdir(join(worktree, "out"), { recursive: true })
  await writeFile(join(worktree, "out", "mutate"), "1\n")
  const gates = [
    { name: "dirty-on-recheck", command: "test -f out/mutate && echo dirty >> input; exit 1" },
    { name: "later", command: "touch out/later" },
  ]
  const deps = confirmationDeps(worktree)
  const initial = [
    { name: "dirty-on-recheck", passed: false, output: "initial fail", durationMs: 5 },
    { name: "later", passed: false, output: "later failed" },
  ]
  const spy = spyOn(gatesModule, "runGates")
  try {
    const confirmed = await confirmFailures(deps, gates, initial, {
      integrationWorktree: worktree,
      pass,
    })
    expect(spy.mock.calls[0]?.[3]?.bypassCache).toBe(true)
    expect(confirmed.results[0]).toMatchObject({
      passed: false,
      violation: true,
    })
    expect(confirmed.results[0]?.output).toContain("initial fail")
    expect(confirmed.results[0]?.output).toContain("changed project files or Git state")
    expect(confirmed.results[0]?.output).toContain("inconclusive")
    expect(confirmed.results[1]).toEqual(initial[1])
    expect(await readdir(join(worktree, "out"))).toEqual(["mutate"])
  } finally {
    spy.mockRestore()
  }
})

test("runArchitectScope wraps unconfirmed finishAfterTurn failures in UnrestoredCheckoutError", async () => {
  const worktree = await checkout()
  const deps = {
    root: worktree,
    [INVOKING_SESSION_ID_KEY]: "parent-1",
    plan: { slug: "01-x", relPath: "docs/plans/01-x", toolchains: [], tasks: [], checks: [] },
    config: parseFactoryConfig(""),
    api: {
      modelGrammar: { accepts: () => true },
      create: () => Promise.resolve({ id: "arch-1" }),
      move: () => Promise.resolve(),
      wait: () => Promise.resolve(),
      get: () => Promise.resolve({ directory: worktree }),
      remove: () => Promise.resolve(),
      interrupt: () => Promise.reject(new Error("interrupt refused")),
      environment: () => Promise.resolve(),
      clearEnvironment: () => Promise.resolve(),
    },
    log: () => undefined,
  } as unknown as FactoryDeps
  await expect(
    runArchitectScope(deps, {
      signal: undefined,
      title: "Architect: test",
      directory: worktree,
      permissions: [],
      model: "test/arch",
      turn: () => Promise.resolve("done"),
      onSuccess: (v) => Promise.resolve(v),
      restartable: () => false,
      restartLog: () => "",
    }),
  ).rejects.toBeInstanceOf(UnrestoredCheckoutError)
})

test.each(["true", "false"])(
  "a confirmation ending in %s cannot invalidate an earlier declared input",
  async (verdict) => {
    const worktree = await checkout()
    await mkdir(join(worktree, "out"))
    await writeFile(join(worktree, "out", "dep"), "original")
    const pass = await checkoutState(worktree)
    const gates = [
      { name: "first", command: "grep -q original out/dep", inputs: ["out/dep"] },
      {
        name: "second",
        command: `if test -f out/retry; then echo changed > out/dep; ${verdict}; else touch out/retry; exit 1; fi`,
      },
    ]
    const inputDigests = new Map<number, string>()
    const initial = await gatesModule.runGates(gates, worktree, () => undefined, {
      rejectCheckoutChanges: true,
      inputDigests,
    })
    expect(initial.map((result) => result.passed)).toEqual([true, false])
    const deps = confirmationDeps(worktree)
    const confirmed = await confirmFailures(deps, gates, initial, {
      integrationWorktree: worktree,
      pass,
      inputDigests,
    })
    expect(confirmed.results[0]).toMatchObject({ passed: false, violation: true })
    expect(confirmed.results[0]?.output).toContain("Declared verification inputs changed")
    expect(confirmed.results[1]?.passed).toBe(verdict === "true")
  },
)

test("a passing sweep skips the confirmation checkout scan", async () => {
  const worktree = await checkout()
  const pass = await checkoutState(worktree)
  const reads = spyOn(await import("../src/checkoutSnapshot.ts"), "checkoutState")
  try {
    const initial = [{ passed: true, output: "ok" }]
    const confirmed = await confirmFailures(
      {} as FactoryDeps,
      [{ name: "first", command: "true" }],
      initial,
      {
        integrationWorktree: worktree,
        pass,
      },
    )
    expect(confirmed.results).toEqual(initial)
    expect(reads).not.toHaveBeenCalled()
  } finally {
    reads.mockRestore()
  }
})

test("confirmation prepares shared setup once and preserves the original gate order", async () => {
  const worktree = await checkout()
  const checkoutInfo = { integrationWorktree: worktree, pass: await checkoutState(worktree) }
  const setup = [{ name: "prepare", command: "mkdir -p out && echo prepared >> out/log" }]
  const gates = [
    { name: "first", command: "echo first >> out/log && false", setup },
    { name: "passed", command: "echo passed >> out/log", setup },
    { name: "second", command: "echo second >> out/log && test -f out/retry", setup },
    { name: "third", command: "echo third >> out/log && test -f out/retry", setup },
  ]
  const deps = confirmationDeps(worktree)
  const initial = await gatesModule.runGates(gates, worktree, deps.log, {
    rejectCheckoutChanges: true,
    continueAfterFailure: true,
  })
  expect(initial.map((result) => result.passed)).toEqual([false, true, false, false])
  await writeFile(join(worktree, "out/retry"), "ready")
  const confirmed = await confirmFailures(deps, gates, initial, checkoutInfo)
  expect(confirmed.results.map((result) => result.passed)).toEqual([false, true, true, true])
  expect(confirmed.unstable).toEqual(["second", "third"])
  expect(await readFile(join(worktree, "out/log"), "utf8")).toBe(
    "prepared\nfirst\npassed\nsecond\nthird\nprepared\nfirst\nsecond\nthird\n",
  )
})
