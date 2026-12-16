import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { failureFingerprint } from "../src/gateFingerprint.ts"
import { gateBlocker } from "../src/gateResult.ts"
import { runGates } from "../src/gates.ts"
import { noop } from "../src/noop.ts"
import { sortedProcessEnvironment } from "../src/proofDigest.ts"
import { registerServiceSecrets } from "../src/serviceSecrets.ts"
import type { Gate } from "../src/types.ts"
import { withEnv } from "./env.ts"
import { removeFixtures } from "./execution.ts"
import {
  checkout,
  EURO,
  EURO_BYTES,
  EURO_REPEATS,
  EURO_RUN,
  EVIDENCE_OVERHEAD_BYTES,
  gatesDirectories,
  HUGE_LINE_BYTES,
  MAX_EVIDENCE_BYTES,
  RED,
  RESET,
  RETAINED_LINES,
  TOTAL_LINES,
} from "./gatesFixtures.ts"

afterEach(() => removeFixtures(gatesDirectories.splice(0)))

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

test.each([0, RETAINED_LINES])(
  "a changed diagnostic at output index %i distinguishes failures with identical tails",
  async (diagnosticIndex) => {
    const root = await checkout()
    const gate: Gate = { name: "suite", command: "cat report; exit 1" }
    const runWith = async (diagnostic: string) => {
      const lines = Array.from({ length: TOTAL_LINES }, () => "shared diagnostic")
      lines[diagnosticIndex] = diagnostic
      await writeFile(join(root, "report"), lines.join("\n"))
      return runGates([gate], root, noop)
    }
    const first = await runWith("first assertion failed [12ms]")
    const different = await runWith("other assertion failed [12ms]")
    expect(different[0]?.fingerprint).not.toBe(first[0]?.fingerprint)
  },
)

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
  // Identity hashes the runner's capture before the presentation cuts.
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

test("many lines keep the first and last forty lines and count the lines between them", async () => {
  const [result] = await runGates(
    [{ name: "lines", command: `printf '\\n'; seq 1 ${TOTAL_LINES}; exit 1` }],
    process.cwd(),
    noop,
  )
  const lines = result?.output.split("\n") ?? []
  const head = Array.from({ length: RETAINED_LINES }, (_, index) => String(index + 1))
  const firstRetained = TOTAL_LINES - RETAINED_LINES + 1
  const tail = Array.from({ length: RETAINED_LINES }, (_, index) => String(index + firstRetained))
  // The gate header comes first, then the head, the omitted count and the tail.
  expect(lines.slice(1)).toEqual([
    ...head,
    `[${TOTAL_LINES - 2 * RETAINED_LINES} lines omitted]`,
    ...tail,
  ])
})

test("a passing filtered suite keeps the named tests its runner printed first", async () => {
  const filtered = Array.from({ length: RETAINED_LINES }, () => "running 0 tests").join("\n")
  const command = `printf 'test seeding::named ... ok\\n%s\\n' '${filtered}'`
  const [result] = await runGates([{ name: "filtered", command }], process.cwd(), noop)
  expect(result?.passed).toBe(true)
  expect(result?.output).toContain("test seeding::named ... ok")
  expect(result?.output.split("\n").at(-1)).toBe("running 0 tests")
})

test("sortedProcessEnvironment keeps host variables but strips Git overrides and registered service secrets", () => {
  const secretKey = "MAKINA_PROOF_TEST_TOKEN"
  const env = Object.fromEntries([
    ["Z_KEEP", "1"],
    ["A_KEEP", "2"],
    ["SHLVL", "3"],
    ["TMPDIR", "/tmp/a"],
    ["OPENCODE_SERVER_PASSWORD", "secret"],
    ["CLAUDE_CODE_SSE_PORT", "99"],
    ["VSCODE_PID", "12"],
    ["GIT_DIR", "/tmp/git"],
    [secretKey, "super-secret"],
  ])
  registerServiceSecrets({ github: { tokenEnv: secretKey, apiUrl: "https://example.invalid" } })
  const keys = sortedProcessEnvironment(env).map(([name]) => name)
  expect(keys).toEqual([
    "A_KEEP",
    "CLAUDE_CODE_SSE_PORT",
    "OPENCODE_SERVER_PASSWORD",
    "SHLVL",
    "TMPDIR",
    "VSCODE_PID",
    "Z_KEEP",
  ])
})

test("a checked proof reruns when a host variable read by the gate changes", async () => {
  const root = await checkout()
  const gate = { name: "host", command: 'test "$OPENCODE_CONFIG" = first' }
  const variable = "OPENCODE_CONFIG"
  const run = (value: string, bypassCache = false) =>
    withEnv({ [variable]: value }, () =>
      runGates([gate], root, noop, { rejectCheckoutChanges: true, bypassCache }),
    )
  expect((await run("first"))[0]?.passed).toBe(true)
  expect((await run("second"))[0]?.passed).toBe(false)
  expect((await run("second", true))[0]?.passed).toBe(false)
})
