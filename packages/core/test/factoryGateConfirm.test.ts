import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { checkoutState } from "../src/checkoutSnapshot.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import { runArchitectScope } from "../src/factoryArchitect.ts"
import { confirmFailures } from "../src/factoryGateConfirm.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
import { runGatesApplyingFixes } from "../src/gateFix.ts"
import { UnrestoredCheckoutError } from "../src/unrestoredCheckoutError.ts"
import { removeFixtures } from "./execution.ts"
import { checkout, gatesDirectories } from "./gatesFixtures.ts"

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

test("confirmFailures bypasses cache and preserves violation and output when confirmation mutates checkout", async () => {
  const worktree = await checkout()
  const pass = await checkoutState(worktree)
  await mkdir(join(worktree, "out"), { recursive: true })
  await writeFile(join(worktree, "out", "mutate"), "1\n")
  const gates = [
    { name: "dirty-on-recheck", command: "test -f out/mutate && echo dirty >> input; exit 1" },
  ]
  const deps = confirmationDeps(worktree)
  const initial = [
    { name: "dirty-on-recheck", passed: false, output: "initial fail", durationMs: 5 },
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
    expect(confirmed.results[0]?.output).toContain(
      "The host ran this gate a second time on the same tree and it failed again.",
    )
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

test("a passing confirmation cannot invalidate an earlier declared input", async () => {
  const worktree = await checkout()
  await mkdir(join(worktree, "out"))
  await writeFile(join(worktree, "out", "dep"), "original")
  const pass = await checkoutState(worktree)
  const gates = [
    { name: "first", command: "grep -q original out/dep", inputs: ["out/dep"] },
    {
      name: "second",
      command:
        "if test -f out/retry; then echo changed > out/dep; else touch out/retry; exit 1; fi",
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
})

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
