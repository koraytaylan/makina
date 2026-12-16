import { afterEach, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { parseGate } from "../src/configGates.ts"
import { runGatesApplyingFixes } from "../src/gateFix.ts"
import { gateBlocker } from "../src/gateResult.ts"
import { revParse } from "../src/gitRepository.ts"
import { parsePlanChecks } from "../src/planChecks.ts"
import type { Gate } from "../src/types.ts"
import { removeFixtures } from "./execution.ts"
import { checkout, gatesDirectories, IDENTITY } from "./gatesFixtures.ts"

afterEach(() => removeFixtures(gatesDirectories.splice(0)))

/** A check that `input` holds `fixed`, with a fix that writes it. */
const STYLE: Gate = {
  name: "style",
  command: "grep -qx fixed input",
  fix: "echo fixed > input",
}

/** A sweep log line saying a command started, capturing the gate's name. */
const STARTED = /^gate '(?<name>.+)': started/u

/** A fix value of the wrong type. */
const NON_STRING_FIX = 3

/** The sweep's log lines that say a command started, as `name` only. */
function started(log: readonly string[]): string[] {
  return log.flatMap((line) => {
    const match = STARTED.exec(line)
    return (match && [match.groups?.name ?? ""]) || []
  })
}

test("a failed gate's fix is applied once and the sweep starts again from its first gate", async () => {
  const root = await checkout()
  const log: string[] = []
  const passes: number[] = []
  const { results, fixes } = await runGatesApplyingFixes(
    [{ name: "first", command: "true" }, STYLE, { name: "last", command: "grep -qx fixed input" }],
    root,
    (message) => log.push(message),
    {
      beforePass: () => {
        passes.push(passes.length)
        return Promise.resolve()
      },
    },
  )
  expect(results.map((result) => result.passed)).toEqual([true, true, true])
  expect(fixes).toEqual([{ gate: "style", command: "echo fixed > input" }])
  expect(passes).toHaveLength(2)
  // The first pass stopped at the failed gate; the second judged the fixed tree with every gate.
  expect(started(log)).toEqual(["first", "style", "style (fix)", "first", "style", "last"])
  expect(results[1]?.output).toContain("The host applied this gate's approved fix")
  expect(results[0]?.output).not.toContain("approved fix")
  expect(await readFile(join(root, "input"), "utf8")).toBe("fixed\n")
})

test("a failed gate without a fix is reported as it failed and nothing else runs", async () => {
  const root = await checkout()
  const log: string[] = []
  const { results, fixes } = await runGatesApplyingFixes(
    [{ name: "style", command: "grep -qx fixed input" }],
    root,
    (message) => log.push(message),
  )
  expect(results.map((result) => result.passed)).toEqual([false])
  expect(fixes).toEqual([])
  expect(started(log)).toEqual(["style"])
  expect(await readFile(join(root, "input"), "utf8")).toBe("original\n")
})

test("a fix that does not correct its gate is applied once, never in a loop", async () => {
  const root = await checkout()
  const log: string[] = []
  const { results, fixes } = await runGatesApplyingFixes(
    [{ ...STYLE, fix: "echo still-wrong > input" }],
    root,
    (message) => log.push(message),
  )
  expect(results.map((result) => result.passed)).toEqual([false])
  // The fix ran and the gate still fails: that is the gate's own verdict, for a worker to correct.
  expect(results[0]?.fixRefused).toBeUndefined()
  expect(gateBlocker(results)).toBeUndefined()
  expect(fixes).toHaveLength(1)
  expect(started(log)).toEqual(["style", "style (fix)", "style"])
})

test("a fix command that fails leaves its gate failed with the fix's own output", async () => {
  const root = await checkout()
  const log: string[] = []
  const { results, fixes } = await runGatesApplyingFixes(
    [{ ...STYLE, fix: "echo formatter-crashed; exit 3" }],
    root,
    (message) => log.push(message),
  )
  expect(results).toHaveLength(1)
  expect(results[0]?.passed).toBe(false)
  expect(results[0]?.violation).toBeUndefined()
  expect(results[0]?.fixRefused).toBe(true)
  expect(gateBlocker(results)).toStartWith(
    "The host could not apply a gate's approved fix, which no worker can correct",
  )
  expect(results[0]?.output).toContain("The approved fix of gate 'style' failed")
  expect(results[0]?.output).toContain("formatter-crashed")
  expect(fixes).toEqual([])
  expect(started(log)).toEqual(["style", "style (fix)"])
})

test("a fix that moves HEAD is a host violation and the sweep does not start again", async () => {
  const root = await checkout()
  const head = await revParse(root, "HEAD")
  const log: string[] = []
  const { results, fixes } = await runGatesApplyingFixes(
    [{ ...STYLE, fix: `echo fixed > input && git add input && ${IDENTITY} commit -qm fix` }],
    root,
    (message) => log.push(message),
  )
  expect(results[0]?.passed).toBe(false)
  expect(results[0]?.violation).toBe(true)
  expect(results[0]?.output).toContain("moved HEAD; a fix may only rewrite project files")
  expect(fixes).toEqual([])
  expect(await revParse(root, "HEAD")).not.toBe(head)
  expect(started(log)).toEqual(["style", "style (fix)"])
})

test("a fix that changes shared Git configuration is a host violation", async () => {
  const root = await checkout()
  const { results } = await runGatesApplyingFixes(
    [{ ...STYLE, fix: "echo fixed > input && git config core.hooksPath /nonexistent" }],
    root,
    () => undefined,
  )
  expect(results[0]?.passed).toBe(false)
  expect(results[0]?.violation).toBe(true)
  expect(results[0]?.output).toContain("changed the shared repository config")
})

test("a gate that failed by changing the checkout is never fixed", async () => {
  const root = await checkout()
  const log: string[] = []
  const { results, fixes } = await runGatesApplyingFixes(
    [{ name: "mutating", command: "echo changed > input; exit 1", fix: "echo fixed > input" }],
    root,
    (message) => log.push(message),
    { rejectCheckoutChanges: true },
  )
  expect(results[0]?.violation).toBe(true)
  expect(fixes).toEqual([])
  expect(started(log)).toEqual(["mutating"])
})

test("a failing gate that changes a passed gate's ignored input blocks its approved fix", async () => {
  const root = await checkout()
  const log: string[] = []
  const { results, fixes } = await runGatesApplyingFixes(
    [
      {
        name: "first",
        setup: [{ name: "prepare", command: "mkdir out && cp input out/dep" }],
        command: "cat out/dep",
        inputs: ["out/dep"],
      },
      { ...STYLE, command: "echo changed > out/dep; echo rejected; exit 1" },
    ],
    root,
    (message) => log.push(message),
    { rejectCheckoutChanges: true },
  )
  expect(results[0]?.violation).toBe(true)
  expect(results[0]?.output).toContain("original")
  expect(results[0]?.output).toContain(
    "Declared verification inputs changed during the gate sweep. Run 'first' again",
  )
  expect(results[1]?.passed).toBe(false)
  expect(results[1]?.output).toContain("rejected")
  expect(fixes).toEqual([])
  expect(await readFile(join(root, "input"), "utf8")).toBe("original\n")
})

test("a timed-out gate is never fixed", async () => {
  const root = await checkout()
  const log: string[] = []
  const { results, fixes } = await runGatesApplyingFixes(
    [{ name: "slow", command: "sleep 5", timeoutMs: 30, fix: "echo fixed > input" }],
    root,
    (message) => log.push(message),
  )
  expect(results[0]?.timedOut).toBe(true)
  expect(fixes).toEqual([])
  expect(started(log)).toEqual(["slow"])
})

test("a sweep that keeps going applies every failed gate's fix, then starts again once", async () => {
  const root = await checkout()
  const log: string[] = []
  const settled: string[][] = []
  const { results, fixes } = await runGatesApplyingFixes(
    [
      STYLE,
      { name: "unfixable", command: "true" },
      { name: "marker", command: "test -f marker", fix: "touch marker" },
    ],
    root,
    (message) => log.push(message),
    {
      continueAfterFailure: true,
      settleFixes: (applied) => {
        settled.push(applied.map((fix) => fix.gate))
        return Promise.resolve(undefined)
      },
    },
  )
  expect(results.map((result) => result.passed)).toEqual([true, true, true])
  expect(fixes.map((fix) => fix.gate)).toEqual(["style", "marker"])
  expect(settled).toEqual([["style", "marker"]])
  expect(started(log)).toEqual([
    "style",
    "unfixable",
    "marker",
    "style (fix)",
    "marker (fix)",
    "style",
    "unfixable",
    "marker",
  ])
})

test("fixes the caller refuses to settle fail their gate as a host violation", async () => {
  const root = await checkout()
  const log: string[] = []
  const { results, fixes } = await runGatesApplyingFixes([STYLE], root, (m) => log.push(m), {
    settleFixes: () => Promise.resolve("the fix changed protected plan records"),
  })
  expect(results[0]?.passed).toBe(false)
  expect(results[0]?.violation).toBe(true)
  expect(results[0]?.fixRefused).toBe(true)
  expect(results[0]?.output).toContain("the fix changed protected plan records")
  expect(fixes).toEqual([])
  expect(started(log)).toEqual(["style", "style (fix)"])
})

test("a configured gate and an approved check accept a fix command", () => {
  const raw = { name: "style", command: "fmt --check", fix: "fmt" }
  expect(parseGate(raw, 0)).toEqual({ name: "style", command: "fmt --check", fix: "fmt" })
  expect(parsePlanChecks([raw], "task")).toEqual([{ ...raw, scope: "task" }])
})

test.each([
  ["an empty", ""],
  ["a blank", "   "],
  ["a non-string", NON_STRING_FIX],
  ["a NUL-carrying", "fmt\0--all"],
])("%s fix is refused when the gate is parsed", (_label, fix) => {
  expect(() => parseGate({ name: "style", command: "fmt --check", fix }, 2)).toThrow(
    "factory.toml: gates[2] (style) fix must be a non-empty command without a NUL byte",
  )
})

test.each(["setup_checks", "preflight_checks", "execution_checks[0].actions"])(
  "a fix on a %s entry is refused, because that list judges no work",
  (field) => {
    expect(() =>
      parsePlanChecks([{ name: "prepare", command: "install", fix: "fmt" }], "task", field),
    ).toThrow(`${field}[0] (prepare) cannot declare fix; only checks judge work a fix can correct`)
  },
)

test("a stop during a fix still reconciles its writes and preserves the stop", async () => {
  const root = await checkout()
  const controller = new AbortController()
  const stop = new Error("stop during fix")
  const checked: string[] = []
  await expect(
    runGatesApplyingFixes([STYLE], root, () => undefined, {
      signal: controller.signal,
      onRunning: ({ phase }) => {
        if (phase === "fix") {
          controller.abort(stop)
        }
      },
      checkFix: (fix) => {
        checked.push(fix.gate)
        return Promise.resolve(undefined)
      },
    }),
  ).rejects.toBe(stop)
  expect(checked).toEqual([STYLE.name])
})
