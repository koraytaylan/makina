import { afterEach, expect, test } from "bun:test"
import { realpath } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { buildDirectory, removeBuildDirectory } from "../src/execution.ts"
import { failureFingerprint } from "../src/gateFingerprint.ts"
import { gateBlocker } from "../src/gateResult.ts"
import { runGates } from "../src/gates.ts"
import { gitOk } from "../src/git.ts"
import { noop } from "../src/noop.ts"
import type { Gate } from "../src/types.ts"
import { removeFixtures } from "./execution.ts"
import {
  abortSoon,
  checkout,
  gatesDirectories,
  IDENTITY,
  SHORT_GATE_TIMEOUT_MS,
  scratchDirectory,
} from "./gatesFixtures.ts"

afterEach(() => removeFixtures(gatesDirectories.splice(0)))

test("a failed pipeline stage is never cached as a pass unless the command handles it", async () => {
  const root = await checkout()
  const gate = { name: "tests", command: "false | tee /dev/null" }
  const run = (command = gate.command) =>
    runGates([{ ...gate, command }], root, noop, { rejectCheckoutChanges: true })
  expect(await run()).toMatchObject([{ passed: false }])
  expect(await run()).toMatchObject([{ passed: false }])
  const [handled] = await run("false | cat || echo recovered")
  expect(handled?.passed).toBe(true)
  expect(handled?.output).toContain("recovered")
})

test("ordered gates stop at the first failure and expose timing diagnostics", async () => {
  const log: string[] = []
  const results = await runGates(
    [
      { name: "first", command: "true" },
      { name: "baseline", command: "echo baseline-defect; exit 1" },
      { name: "unneeded", command: "echo should-not-run" },
    ],
    process.cwd(),
    (message) => log.push(message),
  )
  expect(results.map((result) => result.passed)).toEqual([true, false])
  expect(log).toContainEqual(expect.stringContaining("gate 'baseline': started"))
  expect(log).toContainEqual(expect.stringContaining("gate 'baseline': exit 1 after"))
  expect(log.some((message) => message.includes("unneeded"))).toBe(false)
  const failure = results.find((result) => !result.passed)
  expect(gateBlocker(results)).toBeUndefined()
  expect(gateBlocker(results, failure?.fingerprint)).toContain("Repeated identical gate failure")
  expect(gateBlocker(results, "different-failure")).toBeUndefined()
})

test("a failed gate stops the sweep, and the gates after it never run", async () => {
  const gates: Gate[] = [
    { name: "first", command: "echo old-defect; exit 1" },
    { name: "second", command: "echo new-defect; exit 1" },
    { name: "unneeded", command: "echo should-not-run" },
  ]
  const results = await runGates(gates, process.cwd(), noop)
  expect(results.map((result) => result.passed)).toEqual([false])
  expect(results[0]?.output).toContain("old-defect")
  expect(results[0]?.output).not.toContain("new-defect")
})

test("a sweep that continues after a failure runs every gate and reports each failure", async () => {
  const gates: Gate[] = [
    { name: "first", command: "echo old-defect; exit 1" },
    { name: "second", command: "true" },
    { name: "third", command: "echo new-defect; exit 1" },
  ]
  const results = await runGates(gates, process.cwd(), noop, { continueAfterFailure: true })
  expect(results.map((result) => result.passed)).toEqual([false, true, false])
  expect(results[0]?.output).toContain("old-defect")
  expect(results[2]?.output).toContain("new-defect")
})

test("a continuing sweep still stops at a gate that changed the checkout", async () => {
  const root = await checkout()
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  const gates: Gate[] = [
    { name: "failing", command: "exit 1" },
    { name: "mutating", command: "echo changed > input" },
    { name: "unneeded", command: "echo should-not-run" },
  ]
  const log: string[] = []
  const results = await runGates(gates, root, (message) => log.push(message), {
    continueAfterFailure: true,
    rejectCheckoutChanges: true,
  })
  expect(results.map((result) => [result.passed, result.violation === true])).toEqual([
    [false, false],
    [false, true],
  ])
  expect(log.some((message) => message.includes("unneeded"))).toBe(false)
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
})

test("gate progress reports each ordered gate before it runs", async () => {
  const seen: [number, number, string][] = []
  const results = await runGates(
    [
      { name: "first", command: "true" },
      { name: "second", command: "true" },
    ],
    process.cwd(),
    () => undefined,
    {
      onProgress: (progress) => {
        seen.push([progress.index, progress.total, progress.gate.name])
      },
    },
  )
  expect(results.every((result) => result.passed)).toBe(true)
  expect(seen).toEqual([
    [1, 2, "first"],
    [2, 2, "second"],
  ])
})

test("gate timeout is terminal evidence rather than an implementation retry", async () => {
  const results = await runGates(
    [{ name: "hung", command: "sleep 60", timeoutMs: SHORT_GATE_TIMEOUT_MS }],
    process.cwd(),
    () => undefined,
  )
  expect(gateBlocker(results)).toContain("configure a longer timeout_ms")
  expect(results[0]?.timedOut).toBe(true)
  expect(gateBlocker([{ passed: true, output: "ok" }])).toBeUndefined()
})

test("an abort during a gate without declared inputs rejects instead of failing the gate", async () => {
  const { signal, reason } = abortSoon()
  await expect(
    runGates([{ name: "slow", command: "sleep 30" }], process.cwd(), () => undefined, { signal }),
  ).rejects.toBe(reason)
})

test("an abort during preparation rejects instead of failing the gate", async () => {
  const root = await checkout()
  const { signal, reason } = abortSoon()
  const gate: Gate = {
    name: "prepared",
    command: "true",
    setup: [{ name: "install", command: "sleep 30" }],
  }
  await expect(runGates([gate], root, () => undefined, { signal })).rejects.toBe(reason)
})

test.each([
  ["a tag", "git tag prepared", "shared Git ref refs/tags/prepared"],
  ["a branch ref", "git update-ref refs/heads/side HEAD", "shared Git ref refs/heads/side"],
  [
    "the stash",
    `${IDENTITY} add input && ${IDENTITY} stash -q && git stash apply -q && git reset -q`,
    "shared Git ref refs/stash",
  ],
  ["the common config", "git config makina.prepared yes", "shared Git repository config"],
])(
  "preparation that changes %s in the shared repository fails its gate",
  async (_, command, change) => {
    const root = await checkout()
    const gate: Gate = { name: "focused", command: "true", setup: [{ name: "install", command }] }
    const [result] = await runGates([gate], root, () => undefined)
    expect(result?.passed).toBe(false)
    expect(result?.output).toContain(`Preparation 'install' changed ${change}`)
    expect(result?.output).toContain("only ignored dependency/build output is allowed")
    expect(result?.output).not.toContain("project files")
  },
)

test("preparation that advances its own checkout's branch names that shared ref too", async () => {
  const root = await checkout()
  const command = `${IDENTITY} commit -q --no-verify --allow-empty -m 'chore: prepare'`
  const gate: Gate = { name: "focused", command: "true", setup: [{ name: "install", command }] }
  const [result] = await runGates([gate], root, () => undefined)
  expect(result?.passed).toBe(false)
  expect(result?.output).toContain(
    "Preparation 'install' changed project files or checkout Git state; shared Git ref refs/heads/main",
  )
})

test("preparation that registers a detached worktree outside host scratch fails its gate", async () => {
  const root = await checkout()
  const elsewhere = join(await scratchDirectory(), "checkout")
  const command = `git worktree add -q --detach '${elsewhere}'`
  const gate: Gate = { name: "focused", command: "true", setup: [{ name: "install", command }] }
  const [result] = await runGates([gate], root, () => undefined)
  expect(result?.passed).toBe(false)
  expect(result?.output).toContain(
    `Preparation 'install' changed shared Git worktree ${await realpath(elsewhere)}`,
  )
})

test("a concurrent host scratch checkout registered during preparation is not attributed to it", async () => {
  const root = await checkout()
  try {
    const scratch = join(buildDirectory(root), "scratch-concurrent", "approval")
    const command = `git worktree add -q --detach '${scratch}'`
    const gate: Gate = { name: "focused", command: "true", setup: [{ name: "install", command }] }
    const [result] = await runGates([gate], root, () => undefined)
    expect(result?.output).not.toContain("shared Git worktree")
    expect(result?.passed).toBe(true)
  } finally {
    await removeBuildDirectory(root)
  }
})

test("a host scratch checkout rooted at another worktree of the repository is not attributed to preparation", async () => {
  const root = await checkout()
  const linked = join(await scratchDirectory(), "linked")
  await gitOk(root, ["worktree", "add", "-q", "-b", "linked", linked])
  try {
    const scratch = join(buildDirectory(linked), "scratch-review", "batch")
    const command = `git worktree add -q --detach '${scratch}'`
    const gate: Gate = { name: "focused", command: "true", setup: [{ name: "install", command }] }
    const [result] = await runGates([gate], root, () => undefined)
    expect(result?.output).not.toContain("shared Git worktree")
    expect(result?.passed).toBe(true)
  } finally {
    await removeBuildDirectory(linked)
  }
})

test("a detached worktree in a build directory but outside a scratch directory is still reported", async () => {
  const root = await checkout()
  try {
    const leak = join(buildDirectory(root), "not-scratch", "leak")
    const command = `git worktree add -q --detach '${leak}'`
    const gate: Gate = { name: "focused", command: "true", setup: [{ name: "install", command }] }
    const [result] = await runGates([gate], root, () => undefined)
    expect(result?.passed).toBe(false)
    expect(result?.output).toContain(
      `Preparation 'install' changed shared Git worktree ${await realpath(leak)}`,
    )
  } finally {
    await removeBuildDirectory(root)
  }
})

test("preparation writing only ignored output passes without a shared-state violation", async () => {
  const root = await checkout()
  const gate: Gate = {
    name: "focused",
    command: "test -f out/ready",
    setup: [{ name: "install", command: "mkdir -p out && touch out/ready" }],
  }
  const [result] = await runGates([gate], root, () => undefined)
  expect(result?.passed).toBe(true)
})

test.each([
  ["edits a project file", "printf generated >> input", "?? input"],
  ["creates an untracked file", "touch generated.txt", "?? generated.txt"],
  ["stages a change", "git add input", "A  input"],
])("a gate that %s fails, names itself and stops the sweep", async (_, command, status) => {
  const root = await checkout()
  const log: string[] = []
  const results = await runGates(
    [
      { name: "ignored-output", command: "mkdir -p out && touch out/report" },
      { name: "generator", command },
      { name: "unneeded", command: "true" },
    ],
    root,
    (message) => log.push(message),
    { rejectCheckoutChanges: true },
  )
  expect(results.map((result) => result.passed)).toEqual([true, false])
  const [, failure] = results
  expect(failure?.output).toContain(`gate 'generator' (${command}) -> exit 0`)
  expect(failure?.output).toContain("gate 'generator' changed project files or Git state")
  expect(failure?.output).toContain(`Checkout status after the gate:\n${status}`)
  expect(failure?.fingerprint).toBe(failureFingerprint(failure?.output ?? ""))
  expect(log).toContain("gate 'generator': changed project files or Git state")
})

test("without rejectCheckoutChanges a witness action may create project files", async () => {
  const root = await checkout()
  const results = await runGates([{ name: "lockfile", command: "touch bun.lock" }], root, noop)
  expect(results).toMatchObject([{ passed: true }])
})

test("an empty sweep provides no verified final snapshot", async () => {
  const root = await checkout()
  let finalSnapshot: string | undefined = "unreported"
  const results = await runGates([], root, noop, {
    rejectCheckoutChanges: true,
    initialSnapshot: "precomputed-snap",
    onFinalSnapshot: (snap) => {
      finalSnapshot = snap
    },
  })
  expect(results).toEqual([])
  expect(finalSnapshot).toBeUndefined()
})
