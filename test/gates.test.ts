import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import { gateBlocker, runGates } from "../src/gates.ts"
import { gitOk } from "../src/git.ts"
import { noop } from "../src/noop.ts"
import type { Gate } from "../src/types.ts"
import { failureFingerprint } from "../src/verification.ts"

const SHORT_GATE_TIMEOUT_MS = 30
const ABORT_AFTER_MS = 100
const RED = "\u001b[31m"
const RESET = "\u001b[0m"
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

/** A Git checkout whose `out/` directory is ignored preparation output. */
async function checkout(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "makina-gates-"))
  roots.push(root)
  await gitOk(root, ["init", "-q", "-b", "main"])
  await writeFile(join(root, ".gitignore"), "out/\n")
  await writeFile(join(root, "input"), "original\n")
  await gitOk(root, ["add", ".gitignore"])
  await gitOk(root, [
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-q",
    "-m",
    "test: ignore preparation output",
  ])
  return root
}

/** Abort the returned signal shortly after a gate command has started. */
function abortSoon(): { signal: AbortSignal; reason: Error } {
  const controller = new AbortController()
  const reason = new Error("user stop")
  setTimeout(() => controller.abort(reason), ABORT_AFTER_MS)
  return { signal: controller.signal, reason }
}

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

test("gate progress reports each ordered gate before it runs", async () => {
  const seen: Array<[number, number, string]> = []
  const results = await runGates(
    [
      { name: "first", command: "true" },
      { name: "second", command: "true" },
    ],
    process.cwd(),
    () => undefined,
    { onProgress: (progress) => seen.push([progress.index, progress.total, progress.gate.name]) },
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

const IDENTITY = "git -c user.name=test -c user.email=test@example.invalid"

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
  const failure = results[1]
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

test("an identical reused proof skips preparation, while changed inputs prepare again", async () => {
  const root = await checkout()
  const gate: Gate = {
    name: "focused",
    command: "cat input",
    inputs: ["input"],
    setup: [{ name: "install", command: "mkdir -p out && printf x >> out/setup-runs" }],
  }
  const first = await runGates([gate], root, () => undefined)
  expect(first[0]?.passed).toBe(true)
  expect(first[0]?.reused).toBeUndefined()
  const log: string[] = []
  const second = await runGates([gate], root, (message) => log.push(message))
  expect(second[0]).toMatchObject({ passed: true, reused: true })
  expect(log).toContainEqual(expect.stringContaining("reused host proof"))
  expect(await readFile(join(root, "out", "setup-runs"), "utf8")).toBe("x")
  await writeFile(join(root, "input"), "changed\n")
  const third = await runGates([gate], root, () => undefined)
  expect(third[0]?.passed).toBe(true)
  expect(third[0]?.reused).toBeUndefined()
  expect(await readFile(join(root, "out", "setup-runs"), "utf8")).toBe("xx")
})

test("failures differing only in printed timing repeat their fingerprint", async () => {
  const root = await checkout()
  const gate: Gate = { name: "suite", command: "cat report; exit 1" }
  const runWith = async (report: string) => {
    await writeFile(join(root, "report"), report)
    return runGates([gate], root, () => undefined)
  }
  const first = await runWith(
    [
      `${RED}(fail) adds [12.34ms]${RESET}`,
      "expected 3, received 4",
      "Ran 120 tests across 1 file. [1.23s]",
      "at 2026-10-20T12:34:56.789Z 12:34:56 (450 ms)",
      "",
    ].join("\n"),
  )
  const retimed = await runWith(
    [
      "(fail) adds [98.7ms]",
      "expected 3, received 4",
      "Ran 120 tests across 1 file. [4.5s]",
      "at 2026-10-21T01:02:03.004Z 01:02:03 (7 ms)",
      "",
    ].join("\n"),
  )
  expect(retimed[0]?.output).toContain("[98.7ms]")
  expect(gateBlocker(retimed, first[0]?.fingerprint)).toContain("Repeated identical gate failure")
  const different = await runWith(
    "(fail) adds [12.34ms]\nexpected 3, received 5\nRan 120 tests across 1 file. [1.23s]\n",
  )
  expect(gateBlocker(different, first[0]?.fingerprint)).toBeUndefined()
})

test("failure fingerprints keep counts and file locations distinct", () => {
  expect(failureFingerprint("a.ts:12:34 failed")).not.toBe(failureFingerprint("a.ts:12:35 failed"))
  expect(failureFingerprint("3 pass\n1 fail")).not.toBe(failureFingerprint("4 pass\n1 fail"))
  expect(failureFingerprint("took 5ms")).toBe(failureFingerprint("took 17 ms"))
})
