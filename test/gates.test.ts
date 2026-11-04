import { expect, test } from "bun:test"
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { buildDirectory, removeBuildDirectory } from "../src/execution.ts"
import { gateBlocker } from "../src/gateResult.ts"
import { runGates } from "../src/gates.ts"
import { gitOk } from "../src/git.ts"
import { noop } from "../src/noop.ts"
import { mapSequentially } from "../src/sequential.ts"
import type { Gate } from "../src/types.ts"
import { failureFingerprint } from "../src/verification.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const SHORT_GATE_TIMEOUT_MS = 30
const ABORT_AFTER_MS = 100
const RED = "\u001b[31m"
const RESET = "\u001b[0m"
const scratchDirectory = scratchDirectories("makina-gates-")

/** A Git checkout whose `out/` directory is ignored preparation output. */
async function checkout(): Promise<string> {
  const root = await scratchDirectory()
  await initTestRepository(root)
  await writeFile(join(root, ".gitignore"), "out/\n")
  await writeFile(join(root, "input"), "original\n")
  await gitOk(root, ["add", ".gitignore"])
  await gitOk(root, ["commit", "-q", "-m", "test: ignore preparation output"])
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

test("an excused failure continues the sweep, while an unexcused one stops it", async () => {
  const gates: Gate[] = [
    { name: "pre-existing", command: "echo old-defect; exit 1" },
    { name: "charged", command: "echo new-defect; exit 1" },
    { name: "unneeded", command: "echo should-not-run" },
  ]
  const judged: string[] = []
  const results = await runGates(gates, process.cwd(), noop, {
    excuse: async (gate, failure) => {
      judged.push(gate.name)
      if (gate.name !== "pre-existing") {
        return
      }
      return await Promise.resolve({
        passed: true,
        preExisting: true,
        output: `${failure.output}\nexcused`,
      })
    },
  })
  expect(judged).toEqual(["pre-existing", "charged"])
  expect(results.map((result) => [result.passed, result.preExisting])).toEqual([
    [true, true],
    [false, undefined],
  ])
  expect(results[0]?.output).toContain("old-defect")
  expect(results[1]?.output).toContain("new-defect")
})

test("a timeout, a failed setup or a host-detected violation is never offered for excuse", async () => {
  const root = await checkout()
  const gates: Gate[] = [
    { name: "slow", command: "sleep 5", timeoutMs: SHORT_GATE_TIMEOUT_MS },
    { name: "unprepared", command: "true", setup: [{ name: "install", command: "exit 3" }] },
    { name: "mutating", command: "printf changed > input; exit 1" },
  ]
  const offered: string[] = []
  const excuse = (gate: Gate) => {
    offered.push(gate.name)
    return Promise.resolve({ passed: true, output: "excused" })
  }
  // Sequential, so the mutating gate cannot change the checkout under the others.
  const results = await mapSequentially(gates, async (gate) => {
    const [result] = await runGates([gate], root, noop, { rejectCheckoutChanges: true, excuse })
    return result
  })
  expect(offered).toEqual([])
  expect(results.map((result) => result?.passed)).toEqual([false, false, false])
  expect(results[0]?.timedOut).toBe(true)
  expect(results[1]?.preparation).toBe(true)
  expect(results[2]?.violation).toBe(true)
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

test("setup that rewrites a declared input is keyed afresh, while an already prepared gate reuses its lookup", async () => {
  const root = await checkout()
  await mkdir(join(root, "out"))
  await writeFile(join(root, "out", "generated"), "old\n")
  const setup = [{ name: "generate", command: "printf 'new\\n' > out/generated" }]
  const gates: Gate[] = [
    { name: "generated", command: "cat out/generated", inputs: ["out/generated"], setup },
    { name: "plain", command: "cat input", inputs: ["input"], setup },
  ]
  const first = await runGates(gates, root, noop, { rejectCheckoutChanges: true })
  // A digest taken before the setup ran would make the post-execution check fail closed.
  expect(first).toMatchObject([{ passed: true }, { passed: true }])
  expect(first[0]?.output).toContain("new")
  expect(first.map((result) => result.reused)).toEqual([undefined, undefined])
  const second = await runGates(gates, root, noop, { rejectCheckoutChanges: true })
  expect(second).toMatchObject([
    { passed: true, reused: true },
    { passed: true, reused: true },
  ])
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

test.each([
  ["rewrites core.hooksPath", "git config core.hooksPath /x"],
  [
    "writes a hook",
    "printf '#!/bin/sh\\n' > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit",
  ],
  ["writes repository info", "printf 'secret\\n' >> .git/info/exclude"],
  [
    "adds an object alternate",
    "mkdir -p .git/objects/info && printf '%s\\n' \"$PWD/.git/objects\" > .git/objects/info/alternates",
  ],
  ["marks the repository shallow", "git rev-parse HEAD > .git/shallow"],
])("a checked gate that %s in the shared repository fails and names itself", async (_, command) => {
  const root = await checkout()
  // Precreate the directories so only the command's own file write can change the digest.
  await Promise.all(
    ["hooks", "info"].map((path) => mkdir(join(root, ".git", path), { recursive: true })),
  )
  const log: string[] = []
  const [result] = await runGates(
    [{ name: "hooks", command }],
    root,
    (message) => log.push(message),
    {
      rejectCheckoutChanges: true,
    },
  )
  expect(result?.passed).toBe(false)
  expect(result?.output).toContain(
    "gate 'hooks' changed the shared repository config, hooks, info, object alternates or shallow state; gates may write only ignored output.",
  )
  expect(result?.output).not.toContain("Checkout status after the gate")
  expect(result?.fingerprint).toBe(failureFingerprint(result?.output ?? ""))
  expect(log).toContain("gate 'hooks': changed project files or Git state")
})

test("a checked gate tolerates concurrent movement of shared refs", async () => {
  const root = await checkout()
  const [result] = await runGates(
    [
      {
        name: "refs",
        command: "git update-ref refs/remotes/origin/main HEAD && git tag fetched && mkdir -p out",
      },
    ],
    root,
    noop,
    { rejectCheckoutChanges: true },
  )
  expect(result?.passed).toBe(true)
})

const HUGE_LINE_BYTES = 1_048_576
const EURO = "\u20AC"
const EURO_BYTES = 3
/** Enough three-byte scalars to exceed the evidence byte bound at a non-scalar offset. */
const EURO_REPEATS = 30_000
const EURO_RUN = /^\u20AC+$/u
const RETAINED_LINES = 40
const TOTAL_LINES = 100
const MAX_EVIDENCE_BYTES = 65_536
/** Room for the gate header and the omitted-bytes marker around the bounded detail. */
const EVIDENCE_OVERHEAD_BYTES = 256

test("one enormous output line is bounded by bytes and keeps a stable fingerprint", async () => {
  const command = `head -c ${HUGE_LINE_BYTES} /dev/zero | tr '\\0' a; printf '\\342\\202\\254tail'; exit 1`
  const run = async () => (await runGates([{ name: "huge", command }], process.cwd(), noop))[0]
  const first = await run()
  const second = await run()
  const bytes = Buffer.byteLength(first?.output ?? "")
  expect(bytes).toBeLessThanOrEqual(MAX_EVIDENCE_BYTES + EVIDENCE_OVERHEAD_BYTES)
  expect(first?.output).toContain(
    `[${HUGE_LINE_BYTES + Buffer.byteLength(`${EURO}tail`) - MAX_EVIDENCE_BYTES} earlier bytes omitted]`,
  )
  expect(first?.output.endsWith(`${EURO}tail`)).toBe(true)
  expect(first?.output).not.toContain("�")
  expect(first?.fingerprint).toBe(second?.fingerprint ?? "")
  // Identity hashes the line-bounded output before the byte cut, never the truncated evidence.
  expect(first?.fingerprint).toBe(
    failureFingerprint(
      `gate 'huge' (${command}) -> exit 1\n${"a".repeat(HUGE_LINE_BYTES)}${EURO}tail`,
    ),
  )
})

test("byte-truncated failures differing only in timing width repeat their fingerprint", async () => {
  const root = await checkout()
  const gate: Gate = { name: "huge-suite", command: "cat report; exit 1" }
  const runWith = async (duration: string) => {
    // One duration falls in the omitted prefix and one inside the retained byte window.
    const filler = "a".repeat(HUGE_LINE_BYTES)
    await writeFile(join(root, "report"), `${duration} ${filler} ${duration} tail\n`)
    return runGates([gate], root, noop)
  }
  const first = await runWith("12.3ms")
  const wider = await runWith("123.4ms")
  expect(first[0]?.output).toContain("12.3ms tail")
  expect(wider[0]?.output).toContain("123.4ms tail")
  // The truncated evidence itself differs, as its omitted-byte count shifts with the width.
  expect(wider[0]?.output).not.toBe(first[0]?.output ?? "")
  expect(gateBlocker(wider, first[0]?.fingerprint)).toContain("Repeated identical gate failure")
  await writeFile(join(root, "report"), `12.3ms ${"a".repeat(HUGE_LINE_BYTES)} other\n`)
  const different = await runGates([gate], root, noop)
  expect(gateBlocker(different, first[0]?.fingerprint)).toBeUndefined()
})

test("a byte cut inside a multibyte scalar advances to the next scalar boundary", async () => {
  // Three-byte scalars repeated so the byte cut cannot land on a scalar start.
  const command = `for i in $(seq 1 ${EURO_REPEATS}); do printf '\\342\\202\\254'; done; exit 1`
  const [result] = await runGates([{ name: "scalars", command }], process.cwd(), noop)
  const detail = result?.output.split("\n").at(-1) ?? ""
  expect(detail).toMatch(EURO_RUN)
  expect(Buffer.byteLength(detail)).toBeLessThanOrEqual(MAX_EVIDENCE_BYTES)
  expect(Buffer.byteLength(detail)).toBeGreaterThan(MAX_EVIDENCE_BYTES - EURO_BYTES)
})

test("many lines keep the last forty lines, matching the line bound exactly", async () => {
  const [result] = await runGates(
    [{ name: "lines", command: `printf '\\n'; seq 1 ${TOTAL_LINES}; exit 1` }],
    process.cwd(),
    noop,
  )
  const lines = result?.output.split("\n") ?? []
  const firstRetained = TOTAL_LINES - RETAINED_LINES + 1
  expect(lines.slice(1)).toEqual(
    Array.from({ length: RETAINED_LINES }, (_, index) => String(index + firstRetained)),
  )
})
