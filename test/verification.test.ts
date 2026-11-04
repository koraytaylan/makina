import { expect, spyOn, test } from "bun:test"
import { chmod, lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { diagnosticsPath } from "../src/diagnostics.ts"
import { MAKINA_VERIFICATION_TEST_ENV_KEY } from "../src/externalKeys.ts"
import type { GateResult } from "../src/gateResult.ts"
import { runGates } from "../src/gates.ts"
import { gitOk } from "../src/git.ts"
import { commitAll } from "../src/gitTree.ts"
import { noop } from "../src/noop.ts"
import { forEachSequentially } from "../src/sequential.ts"
import type { Gate } from "../src/types.ts"
import {
  architectVerificationRules,
  bindVerification,
  clearVerification,
  failedExecution,
  failureFingerprint,
  type GateExecution,
  MAX_CACHED_PROOFS,
  MAX_PERSISTED_PROOFS,
  persistedProofDirectory,
  reusableProof,
  roleVerification,
  verificationBound,
  verificationShellRestricted,
  verifiedGate,
} from "../src/verification.ts"
import { withEnv, withStateHome } from "./env.ts"
import { EXECUTABLE_MODE, initTestRepository, scratchDirectories } from "./execution.ts"

/** The test fills the proof cache twice over real checkouts; bun's 5 s default fails it on a loaded host. */
const PERSISTED_PROOF_TEST_TIMEOUT_MS = 30_000

const scratch = scratchDirectories("makina-proof-")
/** Runs of the undeclared-input gate across its three distinct checkout states. */
const EXPECTED_CHECKOUT_RUNS = 3
/** Filling the persisted bound writes over a thousand proofs. */
const PERSISTED_BOUND_TEST_TIMEOUT_MS = 120_000
const SHORT_PROOF_TIMEOUT_MS = 30
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u
const SHA256_HEX_LENGTH = 64
/** Wrap a bare result as an execution whose rendered output is its identity basis. */
const execution = (result: GateResult): GateExecution => ({ result, basis: result.output })
test("architect verification authority allows all gates and imposes no tool restrictions", () => {
  const gates: Gate[] = [{ name: "heavy", command: "true", scope: "integration" }]
  bindVerification("exempt-architect", "/repo", gates, true)
  try {
    expect(verificationBound("exempt-architect")).toBe(true)
    expect(verificationShellRestricted("exempt-architect")).toBe(false)
    expect(roleVerification("exempt-architect", "heavy").gates).toEqual(gates)
    expect(architectVerificationRules()).toEqual([{ action: "*", resource: "*", effect: "allow" }])
  } finally {
    clearVerification("exempt-architect")
  }
})

async function fixture() {
  const root = await scratch()
  await writeFile(join(root, "input"), "original")
  const gate: Gate = {
    name: "focused",
    command: "printf x >> runs; cat input",
    scope: "task",
    inputs: ["input", "config"],
  }
  return {
    root,
    gate,
    run: () => runGates([gate], root, () => undefined),
    count: () => readFile(join(root, "runs"), "utf8"),
  }
}

test("developers, host gates, and reviewers share one proof for identical inputs", async () => {
  const h = await fixture()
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
  } finally {
    clearVerification("cache-developer")
  }
  expect(verificationBound("cache-developer")).toBe(false)
  expect(() => roleVerification("cache-developer")).toThrow("only to active")
})

test("input edits, additions, deletions, permissions, and command changes invalidate proofs", async () => {
  const h = await fixture()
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

/** A committed checkout whose undeclared-input gate counts its runs outside the checkout. */
async function checkoutFixture() {
  const root = await scratch()
  const runs = `${root}.runs`
  await initTestRepository(root)
  await writeFile(join(root, "input"), "original")
  await commitAll(root, "test: seed the checkout")
  const gate: Gate = { name: "undeclared", command: `printf x >> '${runs}'; cat input` }
  return {
    root,
    gate,
    run: () => runGates([gate], root, noop),
    count: async () => (await readFile(runs, "utf8")).length,
    cleanup: () => rm(runs, { force: true }),
  }
}

test("an undeclared closure reuses a pass only for the identical checkout content", async () => {
  const h = await checkoutFixture()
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
  const h = await fixture()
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

test(
  "a persisted proof survives losing the in-memory cache and a corrupt record is discarded",
  () =>
    withStateHome("makina-proof-state-", async () => {
      const h = await checkoutFixture()
      try {
        await h.run()
        const [record] = await readdir(persistedProofDirectory())
        expect(record).toBeDefined()
        const path = join(persistedProofDirectory(), String(record))
        expect(JSON.parse(await readFile(path, "utf8")).result.passed).toBe(true)
        // Overflowing the in-memory bound forgets this proof; the state home still holds it.
        await forEachSequentially(
          Array.from({ length: MAX_CACHED_PROOFS }, (_, index) => index),
          (index) =>
            verifiedGate({ name: `filler-${index}`, command: "true" }, h.root, () =>
              Promise.resolve(execution({ passed: true, output: "filler" })),
            ),
        )
        expect((await h.run())[0]?.reused).toBe(true)
        await writeFile(path, JSON.stringify({ key: "another key", result: { passed: true } }))
        await forEachSequentially(await readdir(persistedProofDirectory()), async (proof) => {
          if (proof !== record) {
            await rm(join(persistedProofDirectory(), proof))
          }
        })
        await forEachSequentially(
          Array.from({ length: MAX_CACHED_PROOFS }, (_, index) => index + MAX_CACHED_PROOFS),
          (index) =>
            verifiedGate({ name: `filler-${index}`, command: "true" }, h.root, () =>
              Promise.resolve(execution({ passed: true, output: "filler" })),
            ),
        )
        expect((await h.run())[0]?.reused).toBeUndefined()
        expect(await h.count()).toBe(2)
      } finally {
        await h.cleanup()
      }
    }),
  PERSISTED_PROOF_TEST_TIMEOUT_MS,
)

test(
  "persisted proofs are bounded, oldest first",
  () =>
    withStateHome("makina-proof-state-", async () => {
      const h = await checkoutFixture()
      try {
        const gateFor = (index: number): Gate => ({ name: `bounded-${index}`, command: "true" })
        await forEachSequentially(
          Array.from({ length: MAX_PERSISTED_PROOFS + 1 }, (_, index) => index),
          (index) =>
            verifiedGate(gateFor(index), h.root, () =>
              Promise.resolve(execution({ passed: true, output: `proof ${index}` })),
            ),
        )
        expect((await readdir(persistedProofDirectory())).length).toBe(MAX_PERSISTED_PROOFS)
        // Neither is in the in-memory cache any more: only the oldest left the state home.
        expect((await reusableProof(gateFor(0), h.root)).proof).toBeUndefined()
        expect((await reusableProof(gateFor(1), h.root)).proof).toBeDefined()
      } finally {
        await h.cleanup()
      }
    }),
  PERSISTED_BOUND_TEST_TIMEOUT_MS,
)

test("an unwritable state home never fails a passing proof; the persistence failure is recorded", () =>
  withStateHome("makina-proof-state-", async () => {
    const h = await checkoutFixture()
    // A regular file where the proof store belongs makes every persistence attempt fail.
    await mkdir(dirname(persistedProofDirectory()), { recursive: true })
    await writeFile(persistedProofDirectory(), "not a directory")
    try {
      const [result] = await h.run()
      expect(result?.passed).toBe(true)
      expect((await h.run())[0]?.reused).toBe(true)
      expect(await readFile(diagnosticsPath(), "utf8")).toContain("proof persistence failed")
    } finally {
      await h.cleanup()
    }
  }))

test("host environment changes invalidate proofs and timeouts never enter the cache", async () => {
  const h = await fixture()
  await withEnv({ [MAKINA_VERIFICATION_TEST_ENV_KEY]: "first" }, () => h.run())
  await withEnv({ [MAKINA_VERIFICATION_TEST_ENV_KEY]: "second" }, () => h.run())
  expect(await h.count()).toBe("xx")
  h.gate.command = "printf x >> runs; sleep 60"
  h.gate.timeoutMs = SHORT_PROOF_TIMEOUT_MS
  expect((await h.run())[0]?.timedOut).toBe(true)
  expect((await h.run())[0]?.timedOut).toBe(true)
  expect(await h.count()).toBe("xxxx")
})

test("concurrent requests coalesce, while input changes during a proof invalidate acceptance", async () => {
  const h = await fixture()
  await Promise.all([h.run(), h.run()])
  expect(await h.count()).toBe("x")
  h.gate.command = "printf x >> runs; printf mutated > input"
  expect((await h.run())[0]?.passed).toBe(false)
  expect((await h.run())[0]?.passed).toBe(true)
  expect((await h.run())[0]?.output).toContain("Reused host proof")
  expect(await h.count()).toBe("xxx")
})

const UNKEYABLE_INPUTS = "Declared verification inputs cannot be keyed: verification input"

/**
 * Run a gate sweep whose declared inputs cannot be keyed and summarize its single
 * result with the gate's execution log, so a test can assert it failed without running.
 */
async function unkeyableSweep(h: Awaited<ReturnType<typeof fixture>>, reason = "is a symlink") {
  const results = await h.run()
  const output = results[0]?.output ?? ""
  return {
    results: results.length,
    passed: results[0]?.passed,
    unkeyable: output.includes(UNKEYABLE_INPUTS) && output.includes(reason),
    fingerprinted: SHA256_HEX_PATTERN.test(results[0]?.fingerprint ?? ""),
    runs: await h.count().catch(() => ""),
  }
}

/** The summary of an unkeyable sweep after the gate executed `runs` times before it. */
function unkeyable(runs: string) {
  return { results: 1, passed: false, unkeyable: true, fingerprinted: true, runs }
}

test("symlink inputs cannot hide dependencies outside the declared closure", async () => {
  const h = await fixture()
  await symlink(join(h.root, "input"), join(h.root, "config"))
  expect(await unkeyableSweep(h)).toEqual(unkeyable(""))
  // The failure was neither cached nor left pending: removing the link proves it afresh.
  await rm(join(h.root, "config"))
  expect((await h.run())[0]?.passed).toBe(true)
  expect(await h.count()).toBe("x")
})

test("an unkeyable declared input fails the sweep's gate after setup instead of rejecting", async () => {
  const h = await fixture()
  await initTestRepository(h.root)
  await gitOk(h.root, ["add", "input"])
  await gitOk(h.root, ["commit", "-q", "-m", "test: track unkeyable fixture"])
  await mkdir(join(h.root, ".git", "info"), { recursive: true })
  await writeFile(join(h.root, ".git", "info", "exclude"), "config\nsetups\nruns\n")
  await symlink(join(h.root, "input"), join(h.root, "config"))
  h.gate.setup = [{ name: "prepare", command: "printf s >> setups" }]
  expect(await unkeyableSweep(h)).toEqual(unkeyable(""))
  expect(await readFile(join(h.root, "setups"), "utf8")).toBe("s")
})

test("unkeyable inputs fail a direct proof without executing it", async () => {
  const h = await fixture()
  await symlink(join(h.root, "input"), join(h.root, "config"))
  let executed = false
  const result = await verifiedGate(h.gate, h.root, () => {
    executed = true
    return Promise.resolve(execution({ passed: true, output: "ran" }))
  })
  expect(executed).toBe(false)
  expect(result.passed).toBe(false)
  expect(result.output).toStartWith(UNKEYABLE_INPUTS)
})

test("input closure matching includes hidden files and rejects symlink parents", async () => {
  const h = await fixture()
  const other = await fixture()
  await mkdir(join(h.root, "deps"))
  await writeFile(join(h.root, "deps", ".hidden"), "dependency")
  h.gate.inputs = ["input", "deps/**"]
  await h.run()
  await writeFile(join(h.root, "deps", ".hidden"), "changed dependency")
  await h.run()
  expect(await h.count()).toBe("xx")
  await symlink(other.root, join(h.root, "linked"))
  h.gate.inputs = ["linked/input"]
  expect(await unkeyableSweep(h, "traverses a symlink")).toEqual(unkeyable("xx"))
})

test("cancelled callers cannot accept cached evidence or cancel another caller's proof", async () => {
  const h = await fixture()
  let complete: (result: { passed: boolean; output: string }) => void = () => undefined
  let started: () => void = () => undefined
  const active = new Promise<void>((resolve) => {
    started = resolve
  })
  const running = verifiedGate(h.gate, h.root, () => {
    started()
    return new Promise((resolve) => {
      complete = (result) => resolve(execution(result))
    })
  })
  await active
  const controller = new AbortController()
  const waiting = verifiedGate(
    h.gate,
    h.root,
    () => Promise.reject(new Error("must not execute")),
    { signal: controller.signal },
  )
  controller.abort(new Error("cancel waiting proof"))
  await expect(waiting).rejects.toThrow("cancel waiting proof")
  complete({ passed: true, output: "real proof" })
  expect((await running).passed).toBe(true)
  await expect(
    verifiedGate(h.gate, h.root, () => Promise.reject(new Error("must not execute")), {
      signal: controller.signal,
    }),
  ).rejects.toThrow("cancel waiting proof")
})

test("an owner's cancellation never fails a live waiter, which proves the gate itself", async () => {
  const h = await fixture()
  let started: () => void = () => undefined
  const active = new Promise<void>((resolve) => {
    started = resolve
  })
  const owner = new AbortController()
  const running = verifiedGate(
    h.gate,
    h.root,
    () => {
      started()
      return new Promise((resolve) => {
        owner.signal.addEventListener("abort", () =>
          resolve(execution({ passed: false, output: "gate interrupted" })),
        )
      })
    },
    { signal: owner.signal },
  )
  await active
  const waiter = new AbortController()
  const waiting = verifiedGate(
    h.gate,
    h.root,
    () => Promise.resolve(execution({ passed: true, output: "waiter proof" })),
    { signal: waiter.signal },
  )
  owner.abort(new Error("owner cancelled"))
  await expect(running).rejects.toThrow("owner cancelled")
  expect(await waiting).toMatchObject({ passed: true, output: "waiter proof" })
  const reused = await verifiedGate(h.gate, h.root, () =>
    Promise.reject(new Error("must reuse the waiter's proof")),
  )
  expect(reused.reused).toBe(true)
})

test("reusableProof returns its digest, which verifiedGate uses only for the first lookup", async () => {
  const h = await fixture()
  await writeFile(join(h.root, "config"), "settings")
  const miss = await reusableProof(h.gate, h.root)
  expect(miss.proof).toBeUndefined()
  expect(miss.digest).toMatch(SHA256_HEX_PATTERN)
  await symlink(join(h.root, "input"), join(h.root, "linked"))
  expect(await reusableProof({ ...h.gate, inputs: ["linked"] }, h.root)).toEqual({})
  expect(await reusableProof({ ...h.gate, inputs: undefined }, h.root)).toEqual({})
  // A stale precomputed digest is never trusted after execution: the recomputed check fails closed.
  const stale = await verifiedGate(
    h.gate,
    h.root,
    () => Promise.resolve(execution({ passed: true, output: "stale proof" })),
    { precomputedDigest: "0".repeat(SHA256_HEX_LENGTH) },
  )
  expect(stale.passed).toBe(false)
  expect(stale.output).toContain("Declared verification inputs changed during execution")
  const proved = await verifiedGate(
    h.gate,
    h.root,
    () => Promise.resolve(execution({ passed: true, output: "fresh proof" })),
    { precomputedDigest: miss.digest },
  )
  expect(proved).toMatchObject({ passed: true, output: "fresh proof" })
  const hit = await reusableProof(h.gate, h.root)
  expect(hit).toMatchObject({ digest: miss.digest, proof: { passed: true, reused: true } })
})

test("inputs changing under a gate with byte-bounded output keep one failure identity across timing widths", async () => {
  const h = await fixture()
  h.gate.inputs = ["input"]
  // More than the 64 KiB evidence bound on one line, then a duration whose width grows
  // with the input, which this gate also mutates so every run changes its own inputs.
  h.gate.command =
    "head -c 70000 /dev/zero | tr '\\0' a; printf '\\ntook 1'; head -c \"$(wc -c < input)\" /dev/zero | tr '\\0' 0; printf ' ms\\n'; printf grow >> input"
  const [first] = await h.run()
  const [second] = await h.run()
  expect(first?.passed).toBe(false)
  expect(first?.output).toContain("earlier bytes omitted")
  expect(first?.output).toContain("Declared verification inputs changed during execution")
  expect(first?.output).not.toBe(second?.output)
  expect(first?.fingerprint).toMatch(SHA256_HEX_PATTERN)
  expect(second?.fingerprint).toBe(first?.fingerprint)
})

test("a declared input turned into a symlink during execution fails that proof instead of the sweep", async () => {
  const h = await fixture()
  h.gate.inputs = ["input"]
  const result = await verifiedGate(h.gate, h.root, async () => {
    await writeFile(join(h.root, "target"), "original")
    await rm(join(h.root, "input"))
    await symlink("target", join(h.root, "input"))
    return execution({ passed: true, output: "gate evidence" })
  })
  expect(result.passed).toBe(false)
  expect(result.output).toStartWith("gate evidence\n")
  expect(result.output).toContain(
    "Declared verification inputs changed during execution: verification input 'input' is a symlink",
  )
  expect(result.fingerprint).toMatch(SHA256_HEX_PATTERN)
  // The failed proof was never cached: restoring the original input proves it afresh.
  await rm(join(h.root, "input"))
  await writeFile(join(h.root, "input"), "original")
  let executed = false
  const fresh = await verifiedGate(h.gate, h.root, () => {
    executed = true
    return Promise.resolve(execution({ passed: true, output: "fresh proof" }))
  })
  expect(executed).toBe(true)
  expect(fresh).toMatchObject({ passed: true, output: "fresh proof" })
  expect(fresh.reused).toBeUndefined()
})

test("a caller retrying after a pending proof recomputes its digest rather than reusing the precomputed one", async () => {
  const h = await fixture()
  await writeFile(join(h.root, "config"), "settings")
  const { digest } = await reusableProof(h.gate, h.root, { checked: true })
  let complete: (result: { passed: boolean; output: string }) => void = () => undefined
  let started: () => void = () => undefined
  const active = new Promise<void>((resolve) => {
    started = resolve
  })
  const running = verifiedGate(h.gate, h.root, () => {
    started()
    return new Promise((resolve) => {
      complete = (result) => resolve(execution(result))
    })
  })
  await active
  let waiterExecuted = false
  const waiting = verifiedGate(
    h.gate,
    h.root,
    () => {
      waiterExecuted = true
      return Promise.resolve(execution({ passed: true, output: "waiter proof of edited inputs" }))
    },
    { checked: true, precomputedDigest: digest },
  )
  // The owner's proof covers the original inputs; the waiter must notice the edit.
  await writeFile(join(h.root, "config"), "edited")
  complete({ passed: true, output: "owner proof" })
  // The owner observes its inputs changed during execution and fails closed; the checked
  // waiter only waited for it to settle and then proves the edited inputs itself.
  expect((await running).passed).toBe(false)
  expect(await waiting).toMatchObject({ passed: true, output: "waiter proof of edited inputs" })
  expect(waiterExecuted).toBe(true)
})

test("a declared directory input covers edits, additions and deletions beneath it", async () => {
  const h = await fixture()
  await mkdir(join(h.root, "dir", "nested"), { recursive: true })
  await writeFile(join(h.root, "dir", "nested", "file"), "original")
  h.gate.inputs = ["dir"]
  await h.run()
  await h.run()
  expect(await h.count()).toBe("x")
  await writeFile(join(h.root, "dir", "nested", "file"), "edited")
  await h.run()
  expect(await h.count()).toBe("xx")
  await writeFile(join(h.root, "dir", "added"), "new")
  await h.run()
  expect(await h.count()).toBe("xxx")
  await rm(join(h.root, "dir", "added"))
  // Deletion restores the already proven edited state, so its proof is reused.
  expect((await h.run())[0]?.reused).toBe(true)
  await rm(join(h.root, "dir", "nested", "file"))
  await h.run()
  expect(await h.count()).toBe("xxxx")
  await symlink(join(h.root, "input"), join(h.root, "dir", "linked"))
  expect(await unkeyableSweep(h)).toEqual(unkeyable("xxxx"))
})

/** A committed Git checkout whose gate rewrites a tracked file outside its declared inputs. */
async function gitFixture() {
  const root = await scratch()
  await writeFile(join(root, "in.txt"), "input")
  await writeFile(join(root, "out.txt"), "tracked")
  await initTestRepository(root)
  await gitOk(root, ["add", "in.txt", "out.txt"])
  await gitOk(root, ["commit", "-q", "-m", "test: track proof fixture"])
  const gate: Gate = {
    name: "rewrite",
    command: "echo $RANDOM$RANDOM > out.txt",
    inputs: ["in.txt"],
  }
  return { root, gate }
}

test("an unchecked proof never satisfies a checked sweep of the same inputs", async () => {
  const { root, gate } = await gitFixture()
  const [loose] = await runGates([gate], root, noop)
  expect(loose).toMatchObject({ passed: true })
  expect((await runGates([gate], root, noop))[0]?.reused).toBe(true)
  const [strict] = await runGates([gate], root, noop, { rejectCheckoutChanges: true })
  expect(strict?.reused).toBeUndefined()
  expect(strict?.passed).toBe(false)
  expect(strict?.output).toContain("gate 'rewrite' changed project files or Git state")
})

test("a checked proof satisfies later checked and unchecked requests", async () => {
  const h = await fixture()
  const checked = { checked: true }
  const first = await verifiedGate(
    h.gate,
    h.root,
    () => Promise.resolve(execution({ passed: true, output: "strict" })),
    checked,
  )
  expect(first.reused).toBeUndefined()
  const fail = () => Promise.reject(new Error("must reuse the checked proof"))
  expect((await verifiedGate(h.gate, h.root, fail, checked)).reused).toBe(true)
  expect((await verifiedGate(h.gate, h.root, fail)).reused).toBe(true)
})

test("a checked caller waits for a pending unchecked proof, then proves the gate itself", async () => {
  const h = await fixture()
  let complete: (result: { passed: boolean; output: string }) => void = () => undefined
  let started: () => void = () => undefined
  const active = new Promise<void>((resolve) => {
    started = resolve
  })
  const order: string[] = []
  const loose = verifiedGate(h.gate, h.root, () => {
    started()
    return new Promise((resolve) => {
      complete = (result) => resolve(execution(result))
    })
  })
  await active
  const strict = verifiedGate(
    h.gate,
    h.root,
    () => {
      order.push("strict")
      return Promise.resolve(execution({ passed: true, output: "strict proof" }))
    },
    { checked: true },
  )
  await Bun.sleep(SHORT_PROOF_TIMEOUT_MS)
  expect(order).toEqual([])
  order.push("loose settled")
  complete({ passed: true, output: "loose proof" })
  expect((await loose).output).toBe("loose proof")
  expect(await strict).toMatchObject({ passed: true, output: "strict proof" })
  expect(order).toEqual(["loose settled", "strict"])
})

test("an unchecked caller never adopts a pending checked proof's failure, and proves the gate itself", async () => {
  const h = await fixture()
  let complete: (result: GateResult) => void = () => undefined
  let started: () => void = () => undefined
  const active = new Promise<void>((resolve) => {
    started = resolve
  })
  const order: string[] = []
  const strictOutput = "gate 'rewrite' changed project files or Git state"
  const strict = verifiedGate(
    h.gate,
    h.root,
    () => {
      started()
      return new Promise((resolve) => {
        complete = (result) => resolve(execution(result))
      })
    },
    { checked: true },
  )
  await active
  const loose = verifiedGate(h.gate, h.root, () => {
    order.push("loose")
    return Promise.resolve(execution({ passed: true, output: "loose proof", fingerprint: "loose" }))
  })
  await Bun.sleep(SHORT_PROOF_TIMEOUT_MS)
  expect(order).toEqual([])
  order.push("strict settled")
  complete({ passed: false, output: strictOutput, fingerprint: "strict" })
  expect(await strict).toMatchObject({ passed: false, output: strictOutput, fingerprint: "strict" })
  const own = await loose
  expect(own).toMatchObject({ passed: true, output: "loose proof", fingerprint: "loose" })
  expect(own.reused).toBeUndefined()
  expect(order).toEqual(["strict settled", "loose"])
})

test("an unchecked caller reuses a pending checked proof once it passes", async () => {
  const h = await fixture()
  let complete: (result: GateResult) => void = () => undefined
  let started: () => void = () => undefined
  const active = new Promise<void>((resolve) => {
    started = resolve
  })
  const strict = verifiedGate(
    h.gate,
    h.root,
    () => {
      started()
      return new Promise((resolve) => {
        complete = (result) => resolve(execution(result))
      })
    },
    { checked: true },
  )
  await active
  const loose = verifiedGate(h.gate, h.root, () =>
    Promise.reject(new Error("must reuse the checked proof")),
  )
  complete({ passed: true, output: "strict proof" })
  expect((await strict).reused).toBeUndefined()
  expect(await loose).toMatchObject({ passed: true, reused: true })
})

test("the proof cache evicts the least recently used proof, keeping frequently reused ones", async () => {
  const h = await fixture()
  const gateFor = (index: number): Gate => ({ ...h.gate, command: `true # ${index}` })
  const executed: number[] = []
  const prove = (index: number) =>
    verifiedGate(gateFor(index), h.root, () => {
      executed.push(index)
      return Promise.resolve(execution({ passed: true, output: `proof ${index}` }))
    })
  const halfway = MAX_CACHED_PROOFS / 2
  const indexes = Array.from({ length: MAX_CACHED_PROOFS }, (_, index) => index)
  await forEachSequentially(indexes, async (index) => {
    await prove(index)
    if (index === halfway) {
      expect((await prove(0)).reused).toBe(true)
    }
  })
  expect((await prove(0)).reused).toBe(true)
  // One more proof overflows the bound: the oldest proof never read again goes first.
  await prove(MAX_CACHED_PROOFS)
  // Persisted proofs would restore an evicted one; this test observes the in-memory bound.
  await rm(persistedProofDirectory(), { recursive: true, force: true })
  executed.length = 0
  expect((await prove(0)).reused).toBe(true)
  expect((await prove(2)).reused).toBe(true)
  expect((await prove(1)).reused).toBeUndefined()
  expect(executed).toEqual([1])
})

test("an input swapped while its proof key is computed is named by its declared path", async () => {
  const h = await fixture()
  const snapshotEntries = await import("../src/snapshotEntries.ts")
  const swapped = spyOn(snapshotEntries, "hashRegularFile").mockImplementation(async (path) => {
    throw new snapshotEntries.RegularFileMismatchError(path, await lstat(path))
  })
  try {
    const failure = await verifiedGate(h.gate, h.root, () =>
      Promise.reject(new Error("must not execute")),
    )
    expect(failure.passed).toBe(false)
    expect(failure.output).toContain(
      "verification input 'input' changed while its proof key was computed",
    )
    expect(failure.output).not.toContain(h.root)
  } finally {
    swapped.mockRestore()
  }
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
