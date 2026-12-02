import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { GateExecution } from "../src/gateFingerprint.ts"
import type { GateResult } from "../src/gateResult.ts"
import { runGates } from "../src/gates.ts"
import { gitOk } from "../src/git.ts"
import { commitAll } from "../src/gitTree.ts"
import { noop } from "../src/noop.ts"
import type { Gate } from "../src/types.ts"
import { initTestRepository } from "./execution.ts"

export const SHORT_PROOF_TIMEOUT_MS = 30
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u
export const SHA256_HEX_LENGTH = 64
/** Wrap a bare result as an execution whose rendered output is its identity basis. */
export const execution = (result: GateResult): GateExecution => ({ result, basis: result.output })

export async function fixture(scratch: () => Promise<string>) {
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

/** A committed checkout whose undeclared-input gate counts its runs outside the checkout. */
export async function checkoutFixture(scratch: () => Promise<string>) {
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

export const UNKEYABLE_INPUTS = "Declared verification inputs cannot be keyed: verification input"

/**
 * Run a gate sweep whose declared inputs cannot be keyed and summarize its single
 * result with the gate's execution log, so a test can assert it failed without running.
 */
export async function unkeyableSweep(
  h: Awaited<ReturnType<typeof fixture>>,
  reason = "is a symlink",
) {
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
export function unkeyable(runs: string) {
  return { results: 1, passed: false, unkeyable: true, fingerprinted: true, runs }
}

/** A committed Git checkout whose gate rewrites a tracked file outside its declared inputs. */
export async function gitFixture(scratch: () => Promise<string>) {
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
