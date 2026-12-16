import { expect, setSystemTime, test } from "bun:test"
import { chmod, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { MAKINA_VERIFICATION_TEST_ENV_KEY } from "../src/externalKeys.ts"
import { failedExecution, failureFingerprint, type GateExecution } from "../src/gateFingerprint.ts"
import { runGates } from "../src/gates.ts"
import { gitOk } from "../src/git.ts"
import { DEFAULT_GATE_TIMEOUT_MS } from "../src/runShell.ts"
import type { Gate } from "../src/types.ts"
import {
  architectVerificationRules,
  bindVerification,
  clearVerification,
  roleVerification,
  verificationShellRestricted,
} from "../src/verification.ts"
import { observeVerification, verificationActivity } from "../src/verificationRegistry.ts"
import { withEnv } from "./env.ts"
import { EXECUTABLE_MODE, scratchDirectories } from "./execution.ts"
import { checkoutFixture, fixture, SHORT_PROOF_TIMEOUT_MS } from "./verificationFixtures.ts"

const scratch = scratchDirectories("makina-proof-")

test("a queued proof and its setup expire independently of progress, and cancellation ends activity immediately", () => {
  const id = "bounded"
  const start = Date.now()
  const setup = { name: "prepare", command: "true", timeoutMs: SHORT_PROOF_TIMEOUT_MS }
  const gate = { name: "run", command: "true", setup: [setup] }
  const step = {
    index: 1,
    total: 1,
    phase: "setup" as const,
    gate,
    step: setup.name,
    command: setup.command,
  }
  const controller = new AbortController()
  bindVerification(id, "/repo", [gate])
  try {
    setSystemTime(start)
    const policy = roleVerification(id)
    Reflect.deleteProperty(policy, "activity")
    using observer = observeVerification(roleVerification(id, gate.name), controller.signal)
    observer.onProgress({ ...step, kind: "wait" })
    const admitted = start + DEFAULT_GATE_TIMEOUT_MS
    setSystemTime(admitted - 1)
    expect(verificationActivity(id).phase).toBe("queued")
    setSystemTime(admitted)
    expect(verificationActivity(id).phase).toBeUndefined()
    observer.onRunning({ ...step, kind: "start" })
    const running = verificationActivity(id)
    expect(running.phase).toBe("running")
    setSystemTime(admitted + SHORT_PROOF_TIMEOUT_MS - 1)
    observer.onProgress({ ...step, kind: "output", output: "new output" })
    const progressed = verificationActivity(id)
    expect(progressed.revision).toBeGreaterThan(running.revision)
    setSystemTime(admitted + SHORT_PROOF_TIMEOUT_MS)
    observer.onProgress({ ...step, kind: "output", output: "too late" })
    expect(verificationActivity(id)).toEqual({ revision: progressed.revision, phase: undefined })
    observer.onRunning({ ...step, kind: "start", phase: "gate", step: gate.name })
    expect(verificationActivity(id).phase).toBe("running")
    controller.abort()
    expect(verificationActivity(id).phase).toBeUndefined()
  } finally {
    clearVerification(id)
    setSystemTime()
  }
})

/** Runs of the undeclared-input gate across its three distinct checkout states. */
const EXPECTED_CHECKOUT_RUNS = 3
test("architect verification authority allows all gates and imposes no tool restrictions", () => {
  const gates: Gate[] = [{ name: "heavy", command: "true", scope: "integration" }]
  bindVerification("exempt-architect", "/repo", gates, true)
  try {
    expect(verificationShellRestricted("exempt-architect")).toBe(false)
    expect(roleVerification("exempt-architect", "heavy").gates).toEqual(gates)
    expect(architectVerificationRules()).toEqual([{ action: "*", resource: "*", effect: "allow" }])
  } finally {
    clearVerification("exempt-architect")
  }
})

test("a refusal names a bounded catalog, not every gate the role may request", () => {
  const gates: Gate[] = Array.from({ length: 12 }, (_unused, index) => ({
    name: `gate-${index}`,
    command: "true",
    scope: "task",
  }))
  bindVerification("many-gates", "/repo", gates)
  try {
    expect(() => roleVerification("many-gates", "absent")).toThrow(
      "this role may request: gate-0, gate-1, gate-2, gate-3, gate-4, gate-5, gate-6, gate-7 and 4 more",
    )
  } finally {
    clearVerification("many-gates")
  }
})

test("developers, host gates, and reviewers share one proof for identical inputs", async () => {
  const h = await fixture(scratch)
  bindVerification("cache-developer", h.root, [h.gate])
  try {
    expect(roleVerification("cache-developer").gates.map((gate) => gate.name)).toEqual(["focused"])
    const policy = roleVerification("cache-developer", "focused")
    expect((await runGates(policy.gates, policy.directory, () => undefined))[0]?.output).toContain(
      "original",
    )
    expect((await h.run())[0]?.output).toContain("Reused host proof")
    expect((await h.run())[0]?.passed).toBe(true)
    expect(await h.count()).toBe("x")
    expect(() => roleVerification("cache-developer", "unbound")).toThrow("not an approved")
    expect(() => roleVerification("cache-developer", "focused; false")).toThrow("not an approved")
    // The refusal names the catalog the role may request, so it never guesses a gate to run.
    expect(() => roleVerification("cache-developer", "unbound")).toThrow(
      "this role may request: focused",
    )
  } finally {
    clearVerification("cache-developer")
  }
  expect(() => roleVerification("cache-developer")).toThrow("only to active")
})

test("input edits, additions, deletions, permissions, and command changes invalidate proofs", async () => {
  const h = await fixture(scratch)
  await h.run()
  await writeFile(join(h.root, "unrelated"), "not an input")
  await h.run()
  expect(await h.count()).toBe("x")
  await writeFile(join(h.root, "input"), "changed")
  await h.run()
  await writeFile(join(h.root, "config"), "added")
  await h.run()
  await rm(join(h.root, "config"))
  expect((await h.run())[0]?.reused).toBe(true)
  await chmod(join(h.root, "input"), EXECUTABLE_MODE)
  await h.run()
  h.gate.command += "; true"
  await h.run()
  expect(await h.count()).toBe("xxxxx")
})

test("an undeclared closure reuses a pass only for the identical checkout content", async () => {
  const h = await checkoutFixture(scratch)
  try {
    await h.run()
    expect((await h.run())[0]?.reused).toBe(true)
    // Uncommitted, staged and untracked bytes are all part of the key.
    await writeFile(join(h.root, "input"), "edited")
    expect((await h.run())[0]?.reused).toBeUndefined()
    expect((await h.run())[0]?.reused).toBe(true)
    await gitOk(h.root, ["add", "input"])
    await writeFile(join(h.root, "untracked"), "new")
    expect((await h.run())[0]?.reused).toBeUndefined()
    // The first run, then one run per changed checkout.
    expect(await h.count()).toBe(EXPECTED_CHECKOUT_RUNS)
  } finally {
    await h.cleanup()
  }
})

test("a gate that changes its checkout and failed gates always execute rather than reuse evidence", async () => {
  const h = await fixture(scratch)
  h.gate.inputs = undefined
  // The gate writes `runs` into the checkout, so every run judges a changed checkout.
  await h.run()
  await h.run()
  h.gate.inputs = ["input"]
  h.gate.command += "; false"
  expect((await h.run())[0]?.passed).toBe(false)
  expect((await h.run())[0]?.passed).toBe(false)
  expect(await h.count()).toBe("xxxx")
})

test("host environment changes invalidate proofs and timeouts never enter the cache", async () => {
  const h = await fixture(scratch)
  await withEnv({ [MAKINA_VERIFICATION_TEST_ENV_KEY]: "first" }, () => h.run())
  await withEnv({ [MAKINA_VERIFICATION_TEST_ENV_KEY]: "second" }, () => h.run())
  expect(await h.count()).toBe("xx")
  h.gate.command = "printf x >> runs; sleep 60"
  h.gate.timeoutMs = SHORT_PROOF_TIMEOUT_MS
  expect((await h.run())[0]?.timedOut).toBe(true)
  // The deadline may end the command before it writes `runs`, so the repeat proves it executed by not being reused.
  const [repeated] = await h.run()
  expect(repeated?.timedOut).toBe(true)
  expect(repeated?.reused).toBeUndefined()
})

test("concurrent requests coalesce, while input changes during a proof invalidate acceptance", async () => {
  const h = await fixture(scratch)
  await Promise.all([h.run(), h.run()])
  expect(await h.count()).toBe("x")
  h.gate.command = "printf x >> runs; printf mutated > input"
  expect((await h.run())[0]?.passed).toBe(false)
  expect((await h.run())[0]?.passed).toBe(true)
  expect((await h.run())[0]?.output).toContain("Reused host proof")
  expect(await h.count()).toBe("xxx")
})

test("failedExecution appends violations to output and identity basis alike", () => {
  const run: GateExecution = {
    result: { passed: true, output: "gate output (bounded)", timedOut: false },
    basis: "gate header\nfull tail",
  }
  const failed = failedExecution(run, "first violation", "second violation")
  const basis = "gate header\nfull tail\nfirst violation\nsecond violation"
  expect(failed).toEqual({
    result: {
      passed: false,
      output: "gate output (bounded)\nfirst violation\nsecond violation",
      timedOut: false,
      violation: true,
      fingerprint: failureFingerprint(basis),
    },
    basis,
  })
  // Extending an already extended execution keeps one identity for the same violations.
  expect(failedExecution(failedExecution(run, "first violation"), "second violation")).toEqual(
    failed,
  )
})
